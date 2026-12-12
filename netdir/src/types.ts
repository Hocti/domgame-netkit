/**
 * What a directory holds, and what the two sides of it say to each other.
 *
 * The whole model is one sentence: **a host announces an address, a player reads the list and
 * connects to that address.** Nothing about the match, the lobby protocol or the game's own rules
 * appears here, and nothing ever should — the day this file learns what a "seat" is, the directory
 * has stopped being an address book and become a second, worse lobby server.
 */

/**
 * Which game a room belongs to. One directory serves many games at once, so **every** query
 * carries this and rooms of other games are invisible rather than merely uninteresting.
 *
 * Use something stable and unlikely to collide — a slug you own (`"example.my-game"`), not `"game"`.
 * It is compared verbatim: no normalisation, no case folding, because a directory that quietly
 * merged `MyGame` and `mygame` would be one that quietly split them the day someone fixed the case.
 */
export type GameId = string;

/** A room's public id, minted by the directory on first announce. Safe to show and to log. */
export type RoomId = string;

/**
 * The host's private half of that id, minted with it and **never listed**.
 *
 * It is what makes "refresh my listing" and "delete my listing" different from "delete anyone's".
 * There is no account system here and there is not going to be one: a directory is a noticeboard,
 * and the only thing it has to get right is that a stranger cannot take your pin out of it.
 */
export type RoomSecret = string;

/** Where the room actually is, as far as a joining player is concerned. */
export type RoomAddress = {
	/**
	 * The port the host's own server is listening on. Always required — the directory can infer an
	 * address, but it cannot infer a port.
	 */
	port: number;
	/**
	 * The host or IP to connect to. **Omit it** and the directory fills in the address the
	 * announcement arrived from, which is the useful case: a player behind a home router does not
	 * know their own public address, and the one thing a server on the far side of that router can
	 * see for certain is where the packet came from.
	 *
	 * Give it explicitly when the announcement and the game traffic take different paths — a
	 * dedicated box announcing on behalf of a machine beside it, or a DNS name you want players to
	 * see instead of a number.
	 */
	host?: string;
	/** URL scheme for the address the player is handed. Defaults to `ws`. */
	scheme?: 'ws' | 'wss';
};

/** Everything a host says about its room. Sent on the first announce and on every refresh. */
export type RoomAnnounce = {
	game: GameId;
	/** Room title, as a player reads it in the list. */
	name: string;
	/** Who is running it. Display only; the directory never checks it against anything. */
	hostName: string;
	address: RoomAddress;
	players: number;
	maxPlayers: number;
	/** True when a password is needed. The password itself must never leave the host machine. */
	locked?: boolean;
	/** `'playing'` rooms stay listed — a player wants to see that a match is in progress. */
	state?: 'lobby' | 'playing';
	/**
	 * Passed through untouched and handed back verbatim in the listing: mode, level, region, build
	 * version, whatever the game's own room row wants. The directory never interprets a key of it.
	 *
	 * Keep it small. It is replicated to every listing request, and it is not a message channel.
	 */
	data?: Record<string, string>;
};

/** One row of the list, as a player receives it. Never carries a {@link RoomSecret}. */
export type DirRoom = {
	id: RoomId;
	game: GameId;
	name: string;
	hostName: string;
	/** Resolved address, ready to connect to: `ws://203.0.113.7:8787`. */
	url: string;
	players: number;
	maxPlayers: number;
	locked: boolean;
	state: 'lobby' | 'playing';
	data: Record<string, string>;
	/** Epoch ms of the first announce — "up for 12 minutes" comes from this. */
	since: number;
	/** Epoch ms of the most recent refresh. */
	seen: number;
};

/** A row plus the half the host keeps. The store's shape; never sent to a listing client. */
export type StoredRoom = DirRoom & { secret: RoomSecret; expires: number };

/**
 * How long a listing survives without a refresh, and how often the host should send one.
 *
 * This is the entire liveness model, and it is a TTL rather than a live socket **on purpose**: a
 * request-scoped serverless platform cannot hold a connection open, and being deployable on one
 * was worth more than removing a dead room the instant it dies. The cost is bounded and visible —
 * a host that crashes stays listed for up to `ttlMs`, and the player who presses Join on it gets a
 * connection refusal rather than a room, which is a case every client has to handle anyway.
 */
export type DirPolicy = {
	/** Default 60 s. A listing older than this is gone whether or not anything swept it. */
	ttlMs: number;
	/** Default 20 s — three tries inside one TTL, so a single lost request is not a disappearance. */
	heartbeatMs: number;
	/** Hard cap on rooms per game, oldest-refreshed evicted first. Default 500. */
	maxRoomsPerGame: number;
};

export const DEFAULT_POLICY: DirPolicy = { ttlMs: 60_000, heartbeatMs: 20_000, maxRoomsPerGame: 500 };

/** A failure with a message already fit to show, and a code a caller can branch on. */
export class DirError extends Error {
	readonly code: DirErrorCode;
	readonly status: number;

	constructor(code: DirErrorCode, message: string, status = 400, options?: ErrorOptions) {
		super(message, options);
		this.name = 'DirError';
		this.code = code;
		this.status = status;
	}
}

export type DirErrorCode =
	/** The body was not the shape this endpoint takes. */
	| 'bad_request'
	/** No such room id, or it has already expired. */
	| 'no_such_room'
	/** The id exists but the secret does not match it. */
	| 'not_yours'
	/** This game already has `maxRoomsPerGame` live rooms. */
	| 'full'
	/** The control API is switched off on this deployment. */
	| 'disabled'
	/** The client speaks a protocol version this directory does not. */
	| 'unsupported'
	/** The request body is larger than any announcement could be. */
	| 'too_large'
	/** This address has sent more requests than the directory allows it in a minute. */
	| 'rate_limited';
