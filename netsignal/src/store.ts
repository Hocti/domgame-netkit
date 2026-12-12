import type { Answer, GameId, Offer, RoomId, StoredRoom } from './types.ts';

/** An offer as it waits in a room's mailbox. `at` lets a stale one be dropped on collection. */
export type QueuedOffer = Offer & { at: number };

/**
 * Where rooms and mailboxes sit. Async throughout because the deployment this exists for is a
 * request-scoped function, where the only memory that outlives a request belongs to a shared
 * service.
 */
export interface SignalStore {
	/** False for a store that lives in one process: on a serverless platform that is no store. */
	readonly shared: boolean;
	putRoom(room: StoredRoom): Promise<void>;
	/** Null when unknown or expired. */
	getRoom(id: RoomId): Promise<StoredRoom | null>;
	listRooms(game: GameId): Promise<StoredRoom[]>;
	countRooms(game: GameId): Promise<number>;
	dropRoom(game: GameId, id: RoomId): Promise<void>;
	/** Appends and answers how many are now waiting. */
	pushOffer(room: RoomId, offer: QueuedOffer, ttlMs: number): Promise<number>;
	/** Removes the offer just pushed, when the mailbox turned out to be over its limit. */
	popNewestOffer(room: RoomId): Promise<void>;
	/** Removes and returns up to `max` waiting offers, oldest first. */
	takeOffers(room: RoomId, max: number): Promise<QueuedOffer[]>;
	putAnswer(room: RoomId, offer: string, answer: Answer, ttlMs: number): Promise<void>;
	/** Removes and returns the answer, or null when the host has not replied yet. */
	takeAnswer(room: RoomId, offer: string): Promise<Answer | null>;
}

export class MemoryStore implements SignalStore {
	readonly shared = false;
	private readonly rooms = new Map<RoomId, StoredRoom>();
	private readonly boxes = new Map<RoomId, { offers: QueuedOffer[]; expires: number }>();
	private readonly answers = new Map<string, { answer: Answer; expires: number }>();
	private readonly now: () => number;

	/** `now` must be the clock that stamped `expires`. */
	constructor(now: () => number = Date.now) {
		this.now = now;
	}

	private sweep(): void {
		const now = this.now();
		for (const [id, r] of this.rooms) if (r.expires <= now) this.rooms.delete(id);
		for (const [id, b] of this.boxes) if (b.expires <= now) this.boxes.delete(id);
		for (const [k, a] of this.answers) if (a.expires <= now) this.answers.delete(k);
	}

	async putRoom(room: StoredRoom): Promise<void> {
		this.sweep();
		this.rooms.set(room.id, room);
	}

	async getRoom(id: RoomId): Promise<StoredRoom | null> {
		const r = this.rooms.get(id);
		return r && r.expires > this.now() ? r : null;
	}

	async listRooms(game: GameId): Promise<StoredRoom[]> {
		const now = this.now();
		return [...this.rooms.values()].filter((r) => r.game === game && r.expires > now);
	}

	async countRooms(game: GameId): Promise<number> {
		return (await this.listRooms(game)).length;
	}

	async dropRoom(_game: GameId, id: RoomId): Promise<void> {
		this.rooms.delete(id);
		this.boxes.delete(id);
	}

	async pushOffer(room: RoomId, offer: QueuedOffer, ttlMs: number): Promise<number> {
		this.sweep();
		const box = this.boxes.get(room) ?? { offers: [], expires: 0 };
		box.offers.push(offer);
		box.expires = this.now() + ttlMs;
		this.boxes.set(room, box);
		return box.offers.length;
	}

	async popNewestOffer(room: RoomId): Promise<void> {
		this.boxes.get(room)?.offers.pop();
	}

	async takeOffers(room: RoomId, max: number): Promise<QueuedOffer[]> {
		const box = this.boxes.get(room);
		if (!box || box.expires <= this.now()) return [];
		return box.offers.splice(0, max);
	}

	async putAnswer(room: RoomId, offer: string, answer: Answer, ttlMs: number): Promise<void> {
		this.answers.set(`${room} ${offer}`, { answer, expires: this.now() + ttlMs });
	}

	async takeAnswer(room: RoomId, offer: string): Promise<Answer | null> {
		const key = `${room} ${offer}`;
		const a = this.answers.get(key);
		this.answers.delete(key);
		return a && a.expires > this.now() ? a.answer : null;
	}
}

/**
 * One Redis command, sent however the deployment reaches its Redis — Upstash's REST endpoint is
 * exactly this shape, and so is any client's `sendCommand`. Declared here so the package needs no
 * client library.
 */
export type RedisCall = (...command: (string | number)[]) => Promise<unknown>;

/**
 * Rooms are `SET … PX` under their id, indexed per game in a sorted set scored by expiry, so a
 * list is one range read and one multi-get. A mailbox is a list; an answer is a key read once.
 * A host that is only collecting offers costs one command.
 */
export class RedisStore implements SignalStore {
	readonly shared = true;
	private readonly call: RedisCall;
	private readonly prefix: string;
	private readonly now: () => number;

	constructor(call: RedisCall, opts: { prefix?: string; now?: () => number } = {}) {
		this.call = call;
		this.prefix = opts.prefix ?? 'netsignal:';
		this.now = opts.now ?? Date.now;
	}

	private room(id: RoomId): string {
		return `${this.prefix}room:${id}`;
	}

	private index(game: GameId): string {
		return `${this.prefix}idx:${encodeURIComponent(game)}`;
	}

	private box(id: RoomId): string {
		return `${this.prefix}box:${id}`;
	}

	private answer(id: RoomId, offer: string): string {
		return `${this.prefix}ans:${id}:${offer}`;
	}

	async putRoom(room: StoredRoom): Promise<void> {
		const now = this.now();
		const ttl = Math.max(1, room.expires - now);
		await Promise.all([
			this.call('SET', this.room(room.id), JSON.stringify(room), 'PX', ttl),
			this.call('ZADD', this.index(room.game), room.expires, room.id),
			this.call('ZREMRANGEBYSCORE', this.index(room.game), '-inf', now),
		]);
	}

	async getRoom(id: RoomId): Promise<StoredRoom | null> {
		const room = parse<StoredRoom>(await this.call('GET', this.room(id)));
		return room && room.expires > this.now() ? room : null;
	}

	async listRooms(game: GameId): Promise<StoredRoom[]> {
		const now = this.now();
		const ids = (await this.call('ZRANGEBYSCORE', this.index(game), `(${now}`, '+inf')) as string[] | null;
		if (!ids?.length) return [];
		const raws = (await this.call('MGET', ...ids.map((id) => this.room(id)))) as (string | null)[];
		const out: StoredRoom[] = [];
		for (const raw of raws) {
			const room = parse<StoredRoom>(raw);
			if (room && room.game === game && room.expires > now) out.push(room);
		}
		return out;
	}

	async countRooms(game: GameId): Promise<number> {
		return Number(await this.call('ZCOUNT', this.index(game), `(${this.now()}`, '+inf')) || 0;
	}

	async dropRoom(game: GameId, id: RoomId): Promise<void> {
		await Promise.all([this.call('DEL', this.room(id), this.box(id)), this.call('ZREM', this.index(game), id)]);
	}

	async pushOffer(room: RoomId, offer: QueuedOffer, ttlMs: number): Promise<number> {
		const n = Number(await this.call('RPUSH', this.box(room), JSON.stringify(offer)));
		await this.call('PEXPIRE', this.box(room), ttlMs);
		return n;
	}

	async popNewestOffer(room: RoomId): Promise<void> {
		await this.call('RPOP', this.box(room));
	}

	async takeOffers(room: RoomId, max: number): Promise<QueuedOffer[]> {
		const raws = (await this.call('LPOP', this.box(room), max)) as string[] | null;
		const out: QueuedOffer[] = [];
		for (const raw of raws ?? []) {
			const offer = parse<QueuedOffer>(raw);
			if (offer) out.push(offer);
		}
		return out;
	}

	async putAnswer(room: RoomId, offer: string, answer: Answer, ttlMs: number): Promise<void> {
		await this.call('SET', this.answer(room, offer), JSON.stringify(answer), 'PX', ttlMs);
	}

	async takeAnswer(room: RoomId, offer: string): Promise<Answer | null> {
		return parse<Answer>(await this.call('GETDEL', this.answer(room, offer)));
	}
}

function parse<T>(raw: unknown): T | null {
	if (typeof raw !== 'string' || !raw) return null;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return null;
	}
}

/** A {@link RedisCall} over Upstash's REST API: one POST per command, no SDK. */
export function upstashCall(url: string, token: string, fetchFn: typeof fetch = fetch): RedisCall {
	return async (...command) => {
		const res = await fetchFn(url, {
			method: 'POST',
			headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
			body: JSON.stringify(command),
		});
		if (!res.ok) throw new Error(`redis ${res.status}`);
		return ((await res.json()) as { result?: unknown }).result ?? null;
	};
}
