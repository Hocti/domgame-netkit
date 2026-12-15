import type { AnswerReq, DropReq, HostReq, HostRes, JoinReq, JoinRes, RoomsRes } from './protocol.ts';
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

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/**
 * A room's id is a hash of its secret. That makes ownership checkable with no read: whoever holds
 * the secret is the host, and a host whose record expired gets the same id back by announcing
 * again.
 */
export async function roomIdOf(secret: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret)));
	let bits = 0n;
	for (let i = 0; i < 7; i++) bits = (bits << 8n) | BigInt(digest[i]!);
	let id = '';
	for (let i = 0; i < 10; i++) id = BASE32[Number((bits >> BigInt(i * 5)) & 31n)] + id;
	return id;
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
		};
	}

	async list(game: string): Promise<RoomsRes> {
		const now = this.now();
		const rooms = (await this.store.listRooms(game)).map(publicView).sort((a, b) => b.created - a.created);
		return { v: PROTOCOL_VERSION, now, rooms };
	}

	async host(req: HostReq): Promise<HostRes> {
		const now = this.now();
		const secret = req.secret ?? token(24);
		const id = await roomIdOf(secret);
		if (req.room) {
			const known = await this.store.getRoom(id);
			if (known && known.game !== req.game)
				throw new SignalError('forbidden', 'that room belongs to another game', 403);
			if (!known && (await this.store.countRooms(req.game)) >= this.policy.maxRoomsPerGame)
				throw new SignalError('full', 'this server is listing as many rooms as it will', 503);
			const room: StoredRoom = {
				...req.room,
				id,
				game: req.game,
				created: known?.created ?? now,
				updated: now,
				expires: now + this.policy.ttlMs,
			};
			await this.store.putRoom(room);
		}
		const fresh = now - this.policy.offerTtlMs;
		const offers = (await this.store.takeOffers(id, this.policy.maxPendingOffers))
			.filter((o) => o.at > fresh)
			.map(({ id: offer, name, sdp }) => ({ id: offer, name, sdp }));
		return { v: PROTOCOL_VERSION, id, secret, policy: this.policy, offers };
	}

	async drop(req: DropReq): Promise<{ ok: true }> {
		await this.store.dropRoom(req.game, await roomIdOf(req.secret));
		return { ok: true };
	}

	async join(req: JoinReq): Promise<JoinRes> {
		const room = await this.store.getRoom(req.id);
		if (!room || room.game !== req.game) throw new SignalError('room_gone', 'that room is no longer open', 404);
		const offer = token(12);
		const waiting = await this.store.pushOffer(
			req.id,
			{ id: offer, name: req.name, sdp: req.sdp, at: this.now() },
			this.policy.offerTtlMs
		);
		if (waiting > this.policy.maxPendingOffers) {
			await this.store.popNewestOffer(req.id);
			throw new SignalError('busy', 'too many players are trying to join that room — try again', 429);
		}
		return { v: PROTOCOL_VERSION, offer, policy: this.policy };
	}

	async answer(req: AnswerReq): Promise<{ ok: true }> {
		await this.store.putAnswer(await roomIdOf(req.secret), req.offer, req.answer, this.policy.offerTtlMs);
		return { ok: true };
	}

	async takeAnswer(id: string, offer: string): Promise<{ v: number; answer: Answer | null }> {
		return { v: PROTOCOL_VERSION, answer: await this.store.takeAnswer(id, offer) };
	}
}

function publicView(room: StoredRoom): SignalRoom {
	const { expires: _expires, ...rest } = room;
	return rest;
}
