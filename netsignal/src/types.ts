export type GameId = string;
export type RoomId = string;

/** What a host says about its room. `data` is opaque to the server and handed back verbatim. */
export type RoomInfo = {
	name: string;
	hostName: string;
	players: number;
	maxPlayers: number;
	/** False while the host takes no new members (a match is running, the room is full). */
	joinable: boolean;
	/** The room asks for a password. With no {@link password} given here, the host checks it alone. */
	locked: boolean;
	/** Checked before a player's offer reaches the host, so neither learns the other's address. */
	password?: string;
	/** Kept out of every list: whoever knows its id can join it. */
	private?: boolean;
	data: Record<string, string>;
};

/** A room as everybody sees it. */
export type SignalRoom = Omit<RoomInfo, 'password' | 'private'> & {
	id: RoomId;
	game: GameId;
	created: number;
	updated: number;
};

export type StoredRoom = SignalRoom & {
	expires: number;
	/** Credential for the current opening of a reusable room. */
	lease?: string;
	private?: boolean;
	/** A hash of the room's password. */
	lock?: string;
};

/** What owns a listing. Whoever is given it can carry the same room on (`SignalClient.adopt`). */
export type Listing = { id: RoomId; secret: string };

/** One player's request to connect: a complete WebRTC offer, waiting for the host to collect it. */
export type Offer = {
	id: string;
	name: string;
	sdp: string;
};

/** The host's reply to one offer: its own description, or the reason there is none. */
export type Answer = { sdp: string } | { refused: string };

export type SignalPolicy = {
	/** A room nobody has refreshed for this long is gone. */
	ttlMs: number;
	/** How often a host should refresh its room. */
	heartbeatMs: number;
	/** How often a host that is accepting players should collect offers. */
	pollMs: number;
	/** An offer nobody collected, or an answer nobody read, is dropped after this long. */
	offerTtlMs: number;
	maxRoomsPerGame: number;
	/** Offers waiting on one room. More than this and a join is refused as busy. */
	maxPendingOffers: number;
	/** Passwords one address may try on one room before it has to wait. */
	maxTries: number;
	/** Passwords everybody together may try on one room. */
	maxRoomTries: number;
	/** How long tries are counted for, from the first. */
	triesMs: number;
};

export const DEFAULT_POLICY: SignalPolicy = {
	ttlMs: 90_000,
	heartbeatMs: 30_000,
	pollMs: 2_500,
	offerTtlMs: 45_000,
	maxRoomsPerGame: 500,
	maxPendingOffers: 16,
	maxTries: 5,
	maxRoomTries: 100,
	triesMs: 10 * 60_000,
};

export type SignalErrorCode =
	| 'bad_request'
	| 'unsupported'
	| 'too_large'
	| 'rate_limited'
	| 'forbidden'
	| 'room_gone'
	| 'wrong_password'
	| 'too_many_tries'
	| 'busy'
	| 'full'
	| 'refused'
	| 'timeout'
	| 'unavailable'
	| 'network';

export class SignalError extends Error {
	readonly code: SignalErrorCode;
	/** The HTTP status this travels as; 0 when it never reached a server. */
	readonly status: number;

	constructor(code: SignalErrorCode, message: string, status = 400) {
		super(message);
		this.name = 'SignalError';
		this.code = code;
		this.status = status;
	}
}
