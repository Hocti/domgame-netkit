import {
	DirError,
	type DirErrorCode,
	type DirRoom,
	type GameId,
	type RoomAnnounce,
	type RoomId,
	type RoomSecret,
} from './types.ts';

/**
 * The wire protocol: **plain HTTP with JSON bodies**, and nothing else.
 *
 * netlobby's server is a WebSocket because it carries a match. This one is not, and the reason is
 * worth writing down because it looks like an inconsistency:
 *
 *  1. **A directory is request/response.** Announce, refresh, list, drop. There is no stream of
 *     events to push and no ordering to preserve, so a socket would buy nothing but a liveness
 *     signal — and the TTL in {@link DirPolicy} already provides one.
 *  2. **Request-scoped hosting.** Vercel and every other serverless platform can run this and
 *     cannot run a long-lived socket. Being deployable on the free tier of something is the
 *     difference between a directory existing and a directory being a plan.
 *  3. **It is inspectable with `curl`.** A player can check whether their room is listed without
 *     the game running, and so can whoever is debugging why it is not.
 *
 * Versioned by {@link PROTOCOL_VERSION}, sent as a query parameter on every request. An old client
 * is told plainly that it is old; a protocol that silently half-works is far worse to debug than
 * one that refuses.
 */
export const PROTOCOL_VERSION = 1;

/** Where the endpoints live under whatever base URL the directory is deployed at. */
export const ROUTES = {
	/** `POST` — first announce (no `id`) or refresh (with `id` + `secret`). */
	announce: '/api/announce',
	/** `POST` — remove a listing early, rather than waiting out its TTL. */
	drop: '/api/drop',
	/** `GET ?game=<id>` — the room list for one game. The one endpoint a player calls. */
	rooms: '/api/rooms',
	/** `GET` — liveness and counts, safe to expose. */
	health: '/api/health',
	/** `GET` — everything, every game, plus the store's own numbers. Control page only. */
	state: '/api/state',
} as const;

//requests========================================================================

/**
 * `POST /api/announce`
 *
 * One endpoint for both "list my room" and "my room is still here", because they carry the same
 * fields and splitting them would mean two ways to get the room's state wrong. The presence of
 * `id`/`secret` is what tells them apart — and a refresh naming a room that has already expired is
 * answered as a *fresh* announce with a new id, so a host that was briefly unreachable comes back
 * rather than failing forever.
 */
export type AnnounceReq = RoomAnnounce & {
	/** Absent on the first announce; the directory mints one. */
	id?: RoomId;
	/** Required whenever `id` is present, and only ever known to the host. */
	secret?: RoomSecret;
};

export type AnnounceRes = {
	room: DirRoom;
	/** The host's private half — returned on the **first** announce and on every refresh, so a
	 *  host that lost it (a reconnect, a restarted process holding the id) is not locked out. */
	secret: RoomSecret;
	/** How soon to announce again. Read this rather than hardcoding — the policy is the server's. */
	heartbeatMs: number;
	/** How long the listing survives with no refresh at all. */
	ttlMs: number;
};

/** `POST /api/drop` — voluntary removal. Idempotent: dropping a room that is gone is a success. */
export type DropReq = { game: GameId; id: RoomId; secret: RoomSecret };
export type DropRes = { dropped: boolean };

/**
 * `GET /api/rooms?game=<id>&max=<n>`
 *
 * `game` is **required**, and a request without it is a `bad_request` rather than "everything".
 * One directory serves many games; a client that forgets to say which one is a client that would
 * show its players somebody else's rooms, and defaulting to all of them is how that ships.
 */
export type RoomsRes = {
	rooms: DirRoom[];
	/** The directory's clock, so a client can age rows without trusting its own. */
	now: number;
	ttlMs: number;
};

export type HealthRes = {
	ok: true;
	v: number;
	/** Live room count across every game. */
	rooms: number;
	games: number;
	now: number;
};

/** Everything, for the control page. Includes no {@link RoomSecret}. */
export type StateRes = {
	v: number;
	now: number;
	policy: { ttlMs: number; heartbeatMs: number; maxRoomsPerGame: number };
	games: { game: GameId; rooms: DirRoom[] }[];
};

export type ErrorRes = { error: { code: DirErrorCode; message: string } };

//shapes==========================================================================

/** A parsed, validated announce — what {@link parseAnnounce} guarantees to the registry. */
export function parseAnnounce(body: unknown): AnnounceReq {
	const b = asObject(body);
	const address = asObject(b.address);
	const port = Number(address.port);
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw badRequest('address.port must be a port number');
	const scheme = address.scheme === 'wss' ? 'wss' : 'ws';
	return {
		game: str(b.game, 'game', 64),
		name: str(b.name, 'name', 80),
		hostName: str(b.hostName, 'hostName', 48),
		address: {
			port,
			// An empty string is not a host and must not become `ws://:8787` — treat it as absent,
			// which is also what a form field the player left alone produces.
			host:
				typeof address.host === 'string' && address.host.trim() ? address.host.trim().slice(0, 255) : undefined,
			scheme,
		},
		players: clampInt(b.players, 0, 1024, 0),
		maxPlayers: clampInt(b.maxPlayers, 1, 1024, 2),
		locked: b.locked === true,
		state: b.state === 'playing' ? 'playing' : 'lobby',
		data: asStringMap(b.data),
		id: typeof b.id === 'string' && b.id ? b.id.slice(0, 64) : undefined,
		secret: typeof b.secret === 'string' && b.secret ? b.secret.slice(0, 128) : undefined,
	};
}

export function parseDrop(body: unknown): DropReq {
	const b = asObject(body);
	return { game: str(b.game, 'game', 64), id: str(b.id, 'id', 64), secret: str(b.secret, 'secret', 128) };
}

//validation helpers==============================================================
//
// Hand-rolled rather than a schema library, because "zero runtime dependencies" is the rule that
// lets someone drop this folder on a bare box and run it. It is forty lines; a dependency that
// has to be installed before the server starts is a different kind of cost.

const badRequest = (message: string): DirError => new DirError('bad_request', message, 400);

function asObject(v: unknown): Record<string, unknown> {
	if (typeof v !== 'object' || v === null || Array.isArray(v)) throw badRequest('expected a JSON object');
	return v as Record<string, unknown>;
}

function str(v: unknown, field: string, max: number): string {
	if (typeof v !== 'string' || !v.trim()) throw badRequest(`${field} is required`);
	return v.trim().slice(0, max);
}

function clampInt(v: unknown, lo: number, hi: number, fallback: number): number {
	const n = Math.floor(Number(v));
	if (!Number.isFinite(n)) return fallback;
	return Math.min(hi, Math.max(lo, n));
}

/**
 * `data` is passed through verbatim, so it is also the one field a caller could use to make the
 * directory hold something large on their behalf. Bounded on both axes, and non-string values are
 * dropped rather than stringified — `[object Object]` in a room row helps nobody.
 */
function asStringMap(v: unknown): Record<string, string> {
	if (typeof v !== 'object' || v === null || Array.isArray(v)) return {};
	const out: Record<string, string> = {};
	let n = 0;
	for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
		if (typeof val !== 'string') continue;
		if (++n > 32) break;
		out[k.slice(0, 40)] = val.slice(0, 200);
	}
	return out;
}
