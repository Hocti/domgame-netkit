import type { AnnounceReq, AnnounceRes, DropRes, RoomsRes } from './protocol.ts';
import { MemoryStore, type DirStore } from './store.ts';
import {
	DEFAULT_POLICY,
	DirError,
	type DirPolicy,
	type DirRoom,
	type GameId,
	type RoomAddress,
	type StoredRoom,
} from './types.ts';

/**
 * The directory's rules, with no idea how a request reached it.
 *
 * Everything that decides *what the directory does* lives here — minting ids, checking a secret,
 * resolving an address, expiring a listing, capping a game. `server/router.ts` is HTTP, `api/` is
 * a serverless wrapper, and both are thin on purpose, because a rule that lives in a transport is
 * a rule the other transport does not have. Same reasoning as netlobby's `RoomDirectory`, which
 * is shared between its loopback adapter and its WebSocket server for exactly this reason.
 */
export class Registry {
	readonly policy: DirPolicy;
	private readonly store: DirStore;
	private readonly now: () => number;

	// Plain assignment, not parameter properties — node runs the CLI's TypeScript strip-only and
	// rejects those, and this file is on that path. Same trap as netlobby's server files.
	constructor(opts: RegistryOpts = {}) {
		this.policy = { ...DEFAULT_POLICY, ...opts.policy };
		this.now = opts.now ?? Date.now;
		// The default store is handed *this* clock, or a test's fake one would stamp `expires` in
		// one epoch and the store would judge it against another.
		this.store = opts.store ?? new MemoryStore(this.now);
	}

	/**
	 * List one game's rooms. `game` is required by {@link RoomsRes}'s contract and by the caller;
	 * there is deliberately no "everything" query on the player-facing path.
	 *
	 * Sorted newest-announcement-first and then by name, so two clients asking the same directory
	 * the same question get the same order — the room list screen sorts locally on top of this,
	 * but an unstable base order makes an unsorted column jump about between refreshes.
	 */
	async list(game: GameId, max = 200): Promise<RoomsRes> {
		const rooms = (await this.store.list(game))
			.sort((a, b) => b.since - a.since || a.name.localeCompare(b.name))
			.slice(0, Math.max(1, Math.min(1000, max)))
			.map(publicView);
		return { rooms, now: this.now(), ttlMs: this.policy.ttlMs };
	}

	/**
	 * First announce or refresh, decided by whether `id` and `secret` are both present *and* still
	 * name a live room.
	 *
	 * A refresh naming an expired room is answered as a **fresh announce with a new id**, not as an
	 * error. That is the case a host hits after its own network hiccuped for longer than one TTL,
	 * and the useful thing to do about it is to put the room back — a host that had to notice a
	 * `no_such_room`, mint new state and retry would be a host that mostly does not, and the room
	 * quietly stops being listed while the player sits in it believing otherwise.
	 *
	 * `remote` is the address the request arrived from, and it is what fills in an announcement
	 * that named no host. See {@link resolveUrl}.
	 */
	async announce(req: AnnounceReq, remote: string): Promise<AnnounceRes> {
		const now = this.now();
		const existing = req.id && req.secret ? await this.store.get(req.game, req.id) : null;

		if (existing) {
			// A live id with the wrong secret is the one case that is genuinely an error: somebody
			// is trying to edit a room that is not theirs, and answering with a new id would tell
			// them it worked.
			if (existing.secret !== req.secret) {
				throw new DirError('not_yours', 'that room belongs to another host', 403);
			}
			const room: StoredRoom = {
				...existing,
				...fields(req),
				url: this.resolveUrl(req.address, remote),
				seen: now,
				expires: now + this.policy.ttlMs,
			};
			await this.store.put(room);
			return this.reply(room);
		}

		await this.evictIfFull(req.game);

		const room: StoredRoom = {
			id: mintId(),
			secret: mintSecret(),
			game: req.game,
			...fields(req),
			url: this.resolveUrl(req.address, remote),
			since: now,
			seen: now,
			expires: now + this.policy.ttlMs,
		};
		await this.store.put(room);
		return this.reply(room);
	}

	/** Voluntary removal. Idempotent — dropping a room that has already expired is a success. */
	async drop(game: GameId, id: string, secret: string): Promise<DropRes> {
		const room = await this.store.get(game, id);
		if (!room) return { dropped: false };
		if (room.secret !== secret) throw new DirError('not_yours', 'that room belongs to another host', 403);
		await this.store.drop(game, id);
		return { dropped: true };
	}

	async games(): Promise<GameId[]> {
		return this.store.games();
	}

	/** Every game's rooms, for the control page. Secrets are stripped by {@link publicView}. */
	async everything(): Promise<{ game: GameId; rooms: DirRoom[] }[]> {
		const games = (await this.store.games()).sort();
		const out: { game: GameId; rooms: DirRoom[] }[] = [];
		for (const game of games) out.push({ game, rooms: (await this.list(game, 1000)).rooms });
		return out;
	}

	async sweep(): Promise<number> {
		return this.store.sweep(this.now());
	}

	/**
	 * The address a player is handed.
	 *
	 * **The default is the address the announcement came from**, and that is the feature: a host
	 * behind a home router cannot discover its own public address, but the far side of that router
	 * saw exactly where the packet came from. The host supplies the port, which no one else can
	 * know, and the directory supplies the address, which the host cannot.
	 *
	 * An explicit `host` overrides it, for the two cases where the inference is wrong: a DNS name
	 * the host would rather players saw, and an announcement made on behalf of a different machine.
	 *
	 * Note what this does *not* promise: that the resulting address is reachable. Nothing here can
	 * know whether the host forwarded that port, and a directory that tried to check would be a
	 * directory that port-scans its own users. The player finds out by pressing Join.
	 */
	private resolveUrl(address: RoomAddress, remote: string): string {
		const host = address.host ?? normaliseRemote(remote);
		const scheme = address.scheme ?? 'ws';
		// A bare IPv6 address has to be bracketed or the port reads as another group of the address.
		const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
		return `${scheme}://${bracketed}:${address.port}`;
	}

	/**
	 * Keep one game from filling the directory. The oldest *refresh* goes first, not the oldest
	 * room: a room that has been up for hours and is still heartbeating is alive, and a room
	 * announced a minute ago that has gone quiet is the one nobody can join.
	 */
	private async evictIfFull(game: GameId): Promise<void> {
		const live = await this.store.list(game);
		const over = live.length - this.policy.maxRoomsPerGame + 1;
		if (over <= 0) return;
		const doomed = live.sort((a, b) => a.seen - b.seen).slice(0, over);
		for (const r of doomed) await this.store.drop(game, r.id);
	}

	private reply(room: StoredRoom): AnnounceRes {
		return {
			room: publicView(room),
			secret: room.secret,
			heartbeatMs: this.policy.heartbeatMs,
			ttlMs: this.policy.ttlMs,
		};
	}
}

export type RegistryOpts = {
	store?: DirStore;
	policy?: Partial<DirPolicy>;
	/** Injectable clock, so a test can expire a listing without waiting a minute for it. */
	now?: () => number;
};

/** The fields a host owns and may change on any refresh. `id`, `secret`, `since` are not among them. */
function fields(req: AnnounceReq): Omit<DirRoom, 'id' | 'game' | 'url' | 'since' | 'seen'> {
	return {
		name: req.name,
		hostName: req.hostName,
		players: req.players,
		maxPlayers: req.maxPlayers,
		locked: req.locked ?? false,
		state: req.state ?? 'lobby',
		data: req.data ?? {},
	};
}

/** Strip the host's half. The only function that turns a {@link StoredRoom} into a listable row —
 *  so there is one place to check when asking "can a secret leak into a response". */
function publicView(room: StoredRoom): DirRoom {
	const { secret, expires, ...rest } = room;
	void secret;
	void expires;
	return rest;
}

/**
 * `::ffff:203.0.113.7` is how a dual-stack listener reports an IPv4 client, and handing that back
 * as a connect address gives a URL half of everything refuses to parse. Unwrap it to the v4 form
 * it actually is.
 */
export function normaliseRemote(remote: string): string {
	const trimmed = remote.trim();
	const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(trimmed);
	return mapped ? mapped[1]! : trimmed;
}

/** Public, so it appears in logs and URLs; short enough to read out loud when debugging. */
function mintId(): string {
	return random(8);
}

/**
 * The host's credential. 128 bits from the platform CSPRNG where there is one.
 *
 * The fallback exists because this package has no dependencies and must run wherever it is
 * dropped; it is weaker, and the thing it protects is a listing on a noticeboard rather than an
 * account. Every runtime this actually targets — node 19+, bun, every browser, every edge runtime
 * — has `crypto.getRandomValues`, so the fallback is a guard against a surprise, not a design.
 */
function mintSecret(): string {
	return random(22);
}

const ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function random(len: number): string {
	const bytes = new Uint8Array(len);
	const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => void } }).crypto;
	if (c?.getRandomValues) c.getRandomValues(bytes);
	else for (let i = 0; i < len; i++) bytes[i] = Math.floor(Math.random() * 256);
	let out = '';
	for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
	return out;
}
