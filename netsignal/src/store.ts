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
	/** Refresh only while the stored room still belongs to this opening. */
	refreshRoom(room: StoredRoom, lease: string): Promise<void>;
	/** Null when unknown or expired. */
	getRoom(id: RoomId): Promise<StoredRoom | null>;
	listRooms(game: GameId): Promise<StoredRoom[]>;
	countRooms(game: GameId): Promise<number>;
	dropRoom(game: GameId, id: RoomId, lease?: string): Promise<void>;
	/** Appends and answers how many are now waiting. */
	pushOffer(room: RoomId, offer: QueuedOffer, ttlMs: number): Promise<number>;
	/** Removes the offer just pushed, when the mailbox turned out to be over its limit. */
	popNewestOffer(room: RoomId): Promise<void>;
	/** Removes and returns up to `max` waiting offers, oldest first. */
	takeOffers(room: RoomId, max: number): Promise<QueuedOffer[]>;
	putAnswer(room: RoomId, offer: string, answer: Answer, ttlMs: number): Promise<void>;
	/** Removes and returns the answer, or null when the host has not replied yet. */
	takeAnswer(room: RoomId, offer: string): Promise<Answer | null>;
	/** Adds one under `key` and answers how many there are. All are forgotten `windowMs` after the first. */
	countTry(key: string, windowMs: number): Promise<number>;
	forgetTries(key: string): Promise<void>;
}

export class MemoryStore implements SignalStore {
	readonly shared = false;
	private readonly rooms = new Map<RoomId, StoredRoom>();
	private readonly boxes = new Map<RoomId, { offers: QueuedOffer[]; expires: number }>();
	private readonly answers = new Map<string, { answer: Answer; expires: number }>();
	private readonly tries = new Map<string, { n: number; expires: number }>();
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
		for (const [k, c] of this.tries) if (c.expires <= now) this.tries.delete(k);
	}

	async putRoom(room: StoredRoom): Promise<void> {
		this.sweep();
		this.rooms.set(room.id, room);
	}

	async refreshRoom(room: StoredRoom, lease: string): Promise<void> {
		if (this.rooms.get(room.id)?.lease === lease) this.rooms.set(room.id, room);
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

	async dropRoom(game: GameId, id: RoomId, lease?: string): Promise<void> {
		const room = this.rooms.get(id);
		if (room?.game === game && room.lease === lease) this.rooms.delete(id);
		this.boxes.delete(lease ?? id);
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

	async countTry(key: string, windowMs: number): Promise<number> {
		this.sweep();
		const c = this.tries.get(key) ?? { n: 0, expires: this.now() + windowMs };
		c.n++;
		this.tries.set(key, c);
		return c.n;
	}

	async forgetTries(key: string): Promise<void> {
		this.tries.delete(key);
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
		if (room.lease) return this.writeLeasedRoom(room);
		const now = this.now();
		const ttl = Math.max(1, room.expires - now);
		await Promise.all([
			this.call('SET', this.room(room.id), JSON.stringify(room), 'PX', ttl),
			this.call('ZADD', this.index(room.game), room.expires, room.id),
			this.call('ZREMRANGEBYSCORE', this.index(room.game), '-inf', now),
		]);
	}

	async refreshRoom(room: StoredRoom, lease: string): Promise<void> {
		await this.writeLeasedRoom(room, lease);
	}

	private async writeLeasedRoom(room: StoredRoom, expectedLease = ''): Promise<void> {
		const now = this.now();
		await this.call(
			'EVAL',
			`
			if ARGV[1] ~= '' then
				local old = redis.call('GET', KEYS[1])
				if not old or cjson.decode(old).lease ~= ARGV[1] then return end
			end
			redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
			redis.call('ZADD', KEYS[2], ARGV[4], ARGV[5])
			redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', ARGV[6])
		`,
			2,
			this.room(room.id),
			this.index(room.game),
			expectedLease,
			JSON.stringify(room),
			Math.max(1, room.expires - now),
			room.expires,
			room.id,
			now
		);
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

	async dropRoom(game: GameId, id: RoomId, lease?: string): Promise<void> {
		if (!lease) {
			await Promise.all([this.call('DEL', this.room(id), this.box(id)), this.call('ZREM', this.index(game), id)]);
			return;
		}
		await this.call(
			'EVAL',
			`
			local old = redis.call('GET', KEYS[1])
			if old then
				local room = cjson.decode(old)
				if room.lease == ARGV[1] and room.game == ARGV[2] then
					redis.call('DEL', KEYS[1])
					redis.call('ZREM', KEYS[2], ARGV[3])
				end
			end
			redis.call('DEL', KEYS[3])
		`,
			3,
			this.room(id),
			this.index(game),
			this.box(lease),
			lease,
			game,
			id
		);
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

	async countTry(key: string, windowMs: number): Promise<number> {
		await this.call('SET', `${this.prefix}try:${key}`, 0, 'PX', windowMs, 'NX');
		return Number(await this.call('INCR', `${this.prefix}try:${key}`));
	}

	async forgetTries(key: string): Promise<void> {
		await this.call('DEL', `${this.prefix}try:${key}`);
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

/**
 * One SQL statement with `$1…` parameters, answering its rows as arrays of text (null for NULL).
 * Declared here so the package needs no Postgres driver: `neonHttpCall` is one `fetch`.
 */
export type SqlCall = (query: string, params: readonly (string | number)[]) => Promise<(string | null)[][]>;

/** The tables `PostgresStore` reads, one statement each. */
function postgresSchema(p: string): string[] {
	return [
		`CREATE TABLE IF NOT EXISTS ${p}rooms (id text PRIMARY KEY, game text NOT NULL, body text NOT NULL, expires bigint NOT NULL)`,
		`CREATE INDEX IF NOT EXISTS ${p}rooms_game ON ${p}rooms (game, expires)`,
		`CREATE TABLE IF NOT EXISTS ${p}offers (seq bigserial PRIMARY KEY, room text NOT NULL, body text NOT NULL, expires bigint NOT NULL)`,
		`CREATE INDEX IF NOT EXISTS ${p}offers_room ON ${p}offers (room, seq)`,
		`CREATE TABLE IF NOT EXISTS ${p}answers (room text NOT NULL, offer text NOT NULL, body text NOT NULL, expires bigint NOT NULL, PRIMARY KEY (room, offer))`,
		`CREATE TABLE IF NOT EXISTS ${p}tries (key text PRIMARY KEY, n integer NOT NULL, expires bigint NOT NULL)`,
	];
}

/** `sql`, making the tables when the first statement to need one finds it missing. */
function withTables(sql: SqlCall, prefix: string): SqlCall {
	return async (query, params) => {
		try {
			return await sql(query, params);
		} catch (err) {
			if (!/relation .* does not exist/.test(String(err))) throw err;
		}
		for (const statement of postgresSchema(prefix)) await sql(statement, []);
		return sql(query, params);
	};
}

function checkedPrefix(prefix: string): string {
	if (!/^[a-z_][a-z0-9_]*$/.test(prefix))
		throw new Error(`table prefix "${prefix}" must be lower-case letters, digits and _`);
	return prefix;
}

/**
 * Rooms, mailbox offers and answers as rows stamped with the rendezvous' own expiry. Every read
 * filters on it; writes sweep what has expired as they go, since nothing else ever would. Each
 * method is one statement — one round trip. The tables are made on first use.
 */
export class PostgresStore implements SignalStore {
	readonly shared = true;
	private readonly sql: SqlCall;
	private readonly now: () => number;
	private readonly rooms: string;
	private readonly offers: string;
	private readonly answers: string;
	private readonly tries: string;

	constructor(sql: SqlCall, opts: { prefix?: string; now?: () => number } = {}) {
		this.now = opts.now ?? Date.now;
		const p = checkedPrefix(opts.prefix ?? 'netsignal_');
		this.sql = withTables(sql, p);
		this.rooms = `${p}rooms`;
		this.offers = `${p}offers`;
		this.answers = `${p}answers`;
		this.tries = `${p}tries`;
	}

	async putRoom(room: StoredRoom): Promise<void> {
		await this.sql(
			`WITH swept AS (DELETE FROM ${this.rooms} WHERE expires <= $5 AND id <> $1),
			stale AS (DELETE FROM ${this.offers} WHERE expires <= $5)
			INSERT INTO ${this.rooms} (id, game, body, expires) VALUES ($1, $2, $3, $4)
			ON CONFLICT (id) DO UPDATE SET game = EXCLUDED.game, body = EXCLUDED.body, expires = EXCLUDED.expires`,
			[room.id, room.game, JSON.stringify(room), room.expires, this.now()]
		);
	}

	async refreshRoom(room: StoredRoom, lease: string): Promise<void> {
		await this.sql(`UPDATE ${this.rooms} SET body = $2, expires = $3 WHERE id = $1 AND body::json->>'lease' = $4`, [
			room.id,
			JSON.stringify(room),
			room.expires,
			lease,
		]);
	}

	async getRoom(id: RoomId): Promise<StoredRoom | null> {
		const rows = await this.sql(`SELECT body FROM ${this.rooms} WHERE id = $1 AND expires > $2`, [id, this.now()]);
		return parse<StoredRoom>(rows[0]?.[0]);
	}

	async listRooms(game: GameId): Promise<StoredRoom[]> {
		const rows = await this.sql(`SELECT body FROM ${this.rooms} WHERE game = $1 AND expires > $2`, [
			game,
			this.now(),
		]);
		return rows.flatMap((row) => parse<StoredRoom>(row[0]) ?? []);
	}

	async countRooms(game: GameId): Promise<number> {
		const rows = await this.sql(`SELECT count(*) FROM ${this.rooms} WHERE game = $1 AND expires > $2`, [
			game,
			this.now(),
		]);
		return Number(rows[0]?.[0]) || 0;
	}

	async dropRoom(game: GameId, id: RoomId, lease?: string): Promise<void> {
		await this.sql(
			`WITH box AS (DELETE FROM ${this.offers} WHERE room = $4)
			DELETE FROM ${this.rooms} WHERE id = $1 AND game = $2 AND COALESCE(body::json->>'lease', '') = $3`,
			[id, game, lease ?? '', lease ?? id]
		);
	}

	async pushOffer(room: RoomId, offer: QueuedOffer, ttlMs: number): Promise<number> {
		const now = this.now();
		const rows = await this.sql(
			`WITH gone AS (DELETE FROM ${this.offers} WHERE room = $1 AND expires <= $3),
			kept AS (UPDATE ${this.offers} SET expires = $4 WHERE room = $1 AND expires > $3 RETURNING 1),
			added AS (INSERT INTO ${this.offers} (room, body, expires) VALUES ($1, $2, $4))
			SELECT count(*) + 1 FROM kept`,
			[room, JSON.stringify(offer), now, now + ttlMs]
		);
		return Number(rows[0]?.[0]) || 1;
	}

	async popNewestOffer(room: RoomId): Promise<void> {
		await this.sql(`DELETE FROM ${this.offers} WHERE seq = (SELECT max(seq) FROM ${this.offers} WHERE room = $1)`, [
			room,
		]);
	}

	async takeOffers(room: RoomId, max: number): Promise<QueuedOffer[]> {
		const rows = await this.sql(
			`DELETE FROM ${this.offers} WHERE seq IN (
				SELECT seq FROM ${this.offers} WHERE room = $1 AND expires > $2 ORDER BY seq LIMIT $3 FOR UPDATE SKIP LOCKED
			) RETURNING seq, body`,
			[room, this.now(), max]
		);
		return rows.sort((a, b) => Number(a[0]) - Number(b[0])).flatMap((row) => parse<QueuedOffer>(row[1]) ?? []);
	}

	async putAnswer(room: RoomId, offer: string, answer: Answer, ttlMs: number): Promise<void> {
		const now = this.now();
		await this.sql(
			`WITH swept AS (DELETE FROM ${this.answers} WHERE expires <= $4 AND NOT (room = $1 AND offer = $2))
			INSERT INTO ${this.answers} (room, offer, body, expires) VALUES ($1, $2, $3, $5)
			ON CONFLICT (room, offer) DO UPDATE SET body = EXCLUDED.body, expires = EXCLUDED.expires`,
			[room, offer, JSON.stringify(answer), now, now + ttlMs]
		);
	}

	async takeAnswer(room: RoomId, offer: string): Promise<Answer | null> {
		const rows = await this.sql(
			`DELETE FROM ${this.answers} WHERE room = $1 AND offer = $2 RETURNING body, expires`,
			[room, offer]
		);
		const row = rows[0];
		return row && Number(row[1]) > this.now() ? parse<Answer>(row[0]) : null;
	}

	async countTry(key: string, windowMs: number): Promise<number> {
		const now = this.now();
		const rows = await this.sql(
			`WITH swept AS (DELETE FROM ${this.tries} WHERE expires <= $2 AND key <> $1)
			INSERT INTO ${this.tries} AS t (key, n, expires) VALUES ($1, 1, $3)
			ON CONFLICT (key) DO UPDATE SET
				n = CASE WHEN t.expires <= $2 THEN 1 ELSE t.n + 1 END,
				expires = CASE WHEN t.expires <= $2 THEN EXCLUDED.expires ELSE t.expires END
			RETURNING n`,
			[key, now, now + windowMs]
		);
		return Number(rows[0]?.[0]) || 1;
	}

	async forgetTries(key: string): Promise<void> {
		await this.sql(`DELETE FROM ${this.tries} WHERE key = $1`, [key]);
	}
}

/**
 * A {@link SqlCall} over Neon's HTTP SQL endpoint: one POST per statement, no driver. The
 * connection string is a database URL from the Neon console or `neon connection-string`.
 */
export function neonHttpCall(connectionString: string, fetchFn: typeof fetch = fetch): SqlCall {
	const endpoint = `https://${new URL(connectionString).hostname.replace(/^[^.]+\./, 'api.')}/sql`;
	return async (query, params) => {
		const res = await fetchFn(endpoint, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'Neon-Connection-String': connectionString,
				'Neon-Raw-Text-Output': 'true',
				'Neon-Array-Mode': 'true',
			},
			body: JSON.stringify({ query, params }),
		});
		const reply = (await res.json().catch(() => ({}))) as { rows?: (string | null)[][]; message?: string };
		if (!res.ok) throw new Error(`postgres ${res.status}${reply.message ? `: ${reply.message}` : ''}`);
		return reply.rows ?? [];
	};
}
