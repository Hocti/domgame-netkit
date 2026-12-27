import type { AnswerReq, DropReq, HostReq, HostRes, JoinReq, JoinRes, RoomsRes, TurnReq } from './protocol.ts';
import { PROTOCOL_VERSION } from './protocol.ts';
import { MemoryStore, type SignalStore } from './store.ts';
import {
	DEFAULT_POLICY,
	SignalError,
	type Answer,
	type SignalPolicy,
	type SignalRoom,
	type StoredRoom,
} from './types.ts';

export type RendezvousOpts = Partial<SignalPolicy> & {
	store?: SignalStore;
	now?: () => number;
};

/** How long an answer can be read again: the reply that carried it may not have arrived. */
const REREAD_MS = 15_000;

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** Random rooms hash their secret. Reusable rooms carry their id in a store-validated lease. */
export async function roomIdOf(secret: string): Promise<string> {
	const separator = secret.indexOf('.');
	if (separator !== -1) return secret.slice(0, separator);
	return hashId(secret);
}

async function hashId(value: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
	let bits = 0n;
	for (let i = 0; i < 7; i++) bits = (bits << 8n) | BigInt(digest[i]!);
	let id = '';
	for (let i = 0; i < 10; i++) id = BASE32[Number((bits >> BigInt(i * 5)) & 31n)] + id;
	return id;
}

/** Salted with the room's id, so equal passwords of two rooms do not look equal. */
async function lockOf(id: string, password: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${id}\n${password}`));
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** An IPv6 customer holds a whole /64, so that is what counts as one address. */
function caller(remote: string): string {
	return remote.includes(':') && !remote.includes('.') ? remote.split(':').slice(0, 4).join(':') : remote;
}

function token(bytes: number): string {
	const raw = crypto.getRandomValues(new Uint8Array(bytes));
	return btoa(String.fromCharCode(...raw))
		.replaceAll('+', '-')
		.replaceAll('/', '_')
		.replaceAll('=', '');
}

/** The rules: who may write what, what expires when. No I/O of its own beyond the store. */
export class Rendezvous {
	readonly policy: SignalPolicy;
	readonly store: SignalStore;
	private readonly now: () => number;

	constructor(opts: RendezvousOpts = {}) {
		this.now = opts.now ?? Date.now;
		this.store = opts.store ?? new MemoryStore(this.now);
		this.policy = {
			ttlMs: opts.ttlMs ?? DEFAULT_POLICY.ttlMs,
			heartbeatMs: opts.heartbeatMs ?? DEFAULT_POLICY.heartbeatMs,
			pollMs: opts.pollMs ?? DEFAULT_POLICY.pollMs,
			offerTtlMs: opts.offerTtlMs ?? DEFAULT_POLICY.offerTtlMs,
			maxRoomsPerGame: opts.maxRoomsPerGame ?? DEFAULT_POLICY.maxRoomsPerGame,
			maxPendingOffers: opts.maxPendingOffers ?? DEFAULT_POLICY.maxPendingOffers,
			maxTries: opts.maxTries ?? DEFAULT_POLICY.maxTries,
			maxRoomTries: opts.maxRoomTries ?? DEFAULT_POLICY.maxRoomTries,
			triesMs: opts.triesMs ?? DEFAULT_POLICY.triesMs,
		};
	}

	async lookup(game: string, id: string): Promise<RoomsRes> {
		const room = await this.store.getRoom(id);
		return { v: PROTOCOL_VERSION, now: this.now(), rooms: room?.game === game ? [publicView(room)] : [] };
	}

	async list(game: string): Promise<RoomsRes> {
		const now = this.now();
		const rooms = (await this.store.listRooms(game))
			.filter((r) => !r.private)
			.map(publicView)
			.sort((a, b) => b.created - a.created);
		return { v: PROTOCOL_VERSION, now, rooms };
	}

	async host(req: HostReq): Promise<HostRes> {
		const now = this.now();
		const fixedRoomKey = !req.secret && req.room ? req.fixedRoomKey : undefined;
		const secret =
			req.secret ??
			(fixedRoomKey
				? `${await hashId(JSON.stringify([req.game, req.room?.private === true, fixedRoomKey]))}.${token(24)}`
				: token(24));
		const id = await roomIdOf(secret);
		const lease = secret.includes('.') ? secret : undefined;
		const known = req.room || lease ? await this.store.getRoom(id) : null;
		if (lease && !fixedRoomKey) this.checkLease(known, req.game, lease);
		if (req.room) {
			if (known && known.game !== req.game)
				throw new SignalError('forbidden', 'that room belongs to another game', 403);
			if (!known && (await this.store.countRooms(req.game)) >= this.policy.maxRoomsPerGame)
				throw new SignalError('full', 'this server is listing as many rooms as it will', 503);
			const { password, ...info } = req.room;
			const room: StoredRoom = {
				...info,
				lock: password === undefined ? undefined : await lockOf(id, password),
				id,
				game: req.game,
				lease,
				created: fixedRoomKey ? now : (known?.created ?? now),
				updated: now,
				expires: now + this.policy.ttlMs,
			};
			if (req.secret && lease) await this.store.refreshRoom(room, lease);
			else await this.store.putRoom(room);
		}
		const fresh = now - this.policy.offerTtlMs;
		const offers = (await this.store.takeOffers(lease ?? id, this.policy.maxPendingOffers))
			.filter((o) => o.at > fresh)
			.map(({ id: offer, name, sdp }) => ({ id: offer, name, sdp }));
		return { v: PROTOCOL_VERSION, id, secret, policy: this.policy, offers };
	}

	async drop(req: DropReq): Promise<{ ok: true }> {
		const id = await roomIdOf(req.secret);
		await this.store.dropRoom(req.game, id, req.secret.includes('.') ? req.secret : undefined);
		return { ok: true };
	}

	private checkLease(room: StoredRoom | null, game: string, lease: string): void {
		if (room?.lease !== lease || room.game !== game)
			throw new SignalError('room_gone', 'that room is no longer open', 404);
	}

	/** `remote`: where the request came from, for counting wrong passwords. */
	async join(req: JoinReq, remote: string): Promise<JoinRes> {
		const room = await this.store.getRoom(req.id);
		if (!room || room.game !== req.game) throw new SignalError('room_gone', 'that room is no longer open', 404);
		if (room.lock) await this.unlock(room, room.lock, req.password, remote);
		const offer = token(12);
		const waiting = await this.store.pushOffer(
			room.lease ?? req.id,
			{ id: offer, name: req.name, sdp: req.sdp, at: this.now() },
			this.policy.offerTtlMs
		);
		if (waiting > this.policy.maxPendingOffers) {
			await this.store.popNewestOffer(room.lease ?? req.id);
			throw new SignalError('busy', 'too many players are trying to join that room — try again', 429);
		}
		return { v: PROTOCOL_VERSION, offer, policy: this.policy };
	}

	async authorizeTurn(req: TurnReq, remote: string): Promise<void> {
		const room = await this.store.getRoom(req.id);
		if (!room || room.game !== req.game) throw new SignalError('room_gone', 'that room is no longer open', 404);
		if ('secret' in req) {
			const ownsRoom = room.lease
				? req.secret === room.lease
				: !req.secret.includes('.') && (await roomIdOf(req.secret)) === room.id;
			if (!ownsRoom) throw new SignalError('forbidden', 'only the host can issue this request', 403);
		} else if (room.lock) {
			await this.unlock(room, room.lock, req.password, remote);
		} else if (room.locked) {
			throw new SignalError('forbidden', 'the room requires host authorization', 403);
		}

		// Shared counters apply across all serverless instances and all game IDs.
		const hour = 60 * 60_000;
		if (
			(await this.store.countTry(`turn:ip:${caller(remote)}`, hour)) > 32 ||
			(await this.store.countTry(`turn:room:${room.id}`, hour)) > 80 ||
			(await this.store.countTry('turn:total', hour)) > 250
		) {
			throw new SignalError('rate_limited', 'TURN credential limit reached', 429);
		}
	}

	/** Counted before it is compared: many guesses sent at once get no more tries than one by one. */
	private async unlock(room: StoredRoom, lock: string, password: string | undefined, remote: string): Promise<void> {
		const { id } = room;
		if (password === undefined) throw locked(room, 'that room asks for a password');
		const { maxTries, maxRoomTries, triesMs } = this.policy;
		const own = `${id} ${caller(remote)}`;
		const allowed =
			(await this.store.countTry(own, triesMs)) <= maxTries &&
			(await this.store.countTry(id, triesMs)) <= maxRoomTries;
		if (!allowed) throw new SignalError('too_many_tries', 'too many wrong passwords — try again later', 429);
		if ((await lockOf(id, password)) !== lock) throw locked(room, 'wrong password');
		await this.store.forgetTries(own);
	}

	async answer(req: AnswerReq): Promise<{ ok: true }> {
		const id = await roomIdOf(req.secret);
		if (req.secret.includes('.')) this.checkLease(await this.store.getRoom(id), req.game, req.secret);
		await this.store.putAnswer(id, req.offer, req.answer, this.policy.offerTtlMs);
		return { ok: true };
	}

	async takeAnswer(id: string, offer: string): Promise<{ v: number; answer: Answer | null }> {
		const answer = await this.store.takeAnswer(id, offer);
		if (answer) await this.store.putAnswer(id, offer, answer, REREAD_MS);
		return { v: PROTOCOL_VERSION, answer };
	}
}

function publicView(room: StoredRoom): SignalRoom {
	const { expires: _expires, lock: _lock, private: _private, lease: _lease, ...rest } = room;
	return rest;
}

/** Nobody is asked for the password of a room that would not take them. */
function locked(room: StoredRoom, message: string): SignalError {
	if (room.joinable) return new SignalError('wrong_password', message, 403);
	return new SignalError('refused', room.players < room.maxPlayers ? 'room_locked' : 'room_full', 403);
}
