/**
 * The contract every transport implements. Nothing in this file knows about frames, inputs,
 * prediction or rollback — that all lives one layer up. This layer answers exactly two
 * questions: *who is in the room*, and *get these bytes to that peer*.
 *
 * Three rules shaped everything here:
 *
 *  1. **Bytes, not objects.** `send()` takes a `Uint8Array`. Steam's P2P layer is bytes with a
 *     hard per-datagram size limit; an interface that quietly `JSON.stringify`d for you would
 *     let a game grow a 4 KB per-frame packet that works perfectly on a local mock and silently
 *     drops on Steam. Encoding is the caller's problem, on purpose.
 *  2. **Capabilities, not optional methods.** Adapters genuinely differ (see {@link NetCaps}).
 *     They declare what they can do so UI can hide what is impossible, instead of finding out
 *     from a rejected promise.
 *  3. **Shared lobby state is metadata, not messages.** Ready flags, rules, chosen characters
 *     belong in {@link INetLobby.setRoomData} / {@link INetLobby.setSelfData}. Steam replicates
 *     lobby data to joiners for free and reports changes; re-implementing that over messages
 *     means writing a replication protocol *and* getting a different one on every adapter.
 */

/** Stable identity of one machine. Steam: steamId64 as a decimal string. */
export type PeerId = string;
export type RoomId = string;

/** Unsubscribe handle returned by every `on(...)`. */
export type Off = () => void;

//messaging=======================================================================

export type Channel = number;

/**
 * The channel split is not cosmetic. A reliable stream head-of-line blocks: one lost packet
 * stalls everything behind it. Per-frame input must never share a queue with a chat line or a
 * lobby announcement, or a single drop freezes every player at once.
 */
export const Ch = {
	/** Per-frame input. Unreliable, tiny, never retransmitted — the next packet carries it again. */
	input: 0,
	/** Announcements and barriers: match start, parameter changes, disconnect rulings, state hashes. */
	control: 1,
	/** Chat and anything large. Kept off {@link Ch.control} so a big payload cannot delay a barrier. */
	bulk: 2,
	/**
	 * Voice. Its own lane for the same reason input has one: it is a steady unreliable stream
	 * whose packets are worthless the moment they are late, and it must never be queued behind —
	 * or ahead of — a barrier or a chat line. Off {@link Ch.bulk} in particular: a large payload
	 * there would stall speech behind a file.
	 */
	voice: 3,
} as const;

/**
 * Two lanes: `reliable` is slow and certain, `unreliable` is fast and lossy.
 *
 * **There is no ordering between them.** Sending reliably and then unreliably says nothing about
 * which arrives first, and adapters routinely deliver the second one first — Steam carries them
 * on separate channels, and the hybrid WebSocket+WebRTC transport puts the unreliable lane on a
 * direct datachannel while the reliable one still goes through the relay, so the later packet
 * beats the earlier one by a whole server hop. Order holds *within* a lane and channel, and code
 * that needs one packet to be seen after another must put both on the same one.
 */
export type SendMode = 'reliable' | 'unreliable';

/** A specific peer, or every other member of the room. */
export type SendTarget = PeerId | 'all';

export type NetMessage = {
	from: PeerId;
	ch: Channel;
	data: Uint8Array;
	mode: SendMode;
};

//identity & membership===========================================================

export type SelfInfo = {
	id: PeerId;
	name: string;
	avatarUrl?: string;
};

export type MemberInfo = {
	id: PeerId;
	name: string;
	avatarUrl?: string;
	isHost: boolean;
	/**
	 * Per-member key/value state, replicated to everyone in the room. This is where "I am ready",
	 * "I want 2 seats", "I picked red" go. A member may only write its own.
	 */
	data: Readonly<Record<string, string>>;
};

//rooms===========================================================================

export type RoomVisibility = 'public' | 'friends' | 'private';

/** What a room listing shows, without pulling the full member list for every result. */
export type RoomBrief = {
	id: RoomId;
	name: string;
	memberCount: number;
	maxMembers: number;
	/** Whether the host currently accepts new members. List rows must not guess from metadata. */
	joinable: boolean;
	data: Readonly<Record<string, string>>;
};

export type RoomDetail = Omit<RoomBrief, 'memberCount' | 'joinable'> & {
	members: readonly MemberInfo[];
	hostId: PeerId;
	/** False once the host locks the room (match in progress). */
	joinable: boolean;
};

export type RoomFilterCmp = 'eq' | 'ne' | 'lt' | 'gt';

/** Compared against the room's own metadata. Steam's lobby search needs filters — an unfiltered
 * query returns every lobby of the app worldwide, so `listRooms()` without these is not useful. */
export type RoomFilter = { key: string; value: string; cmp?: RoomFilterCmp };

export type ListRoomsOpts = {
	filters?: readonly RoomFilter[];
	max?: number;
	/** Prefer geographically near rooms where the transport can tell (Steam distance filter). */
	nearOnly?: boolean;
};

export type CreateRoomOpts = {
	name: string;
	maxMembers: number;
	visibility?: RoomVisibility;
	data?: Record<string, string>;
};

//connection state & errors=======================================================

/**
 * `unstable` is the interesting one: the session is alive but late or lossy. A game needs to
 * distinguish "waiting for a slow peer" (show a spinner, keep predicting) from `lost`
 * (declare them disconnected and carry on without them).
 */
export type PeerState = 'connecting' | 'connected' | 'unstable' | 'lost';

/** Why someone is no longer in the room. The UI copy *and* the netcode's reaction differ per case. */
export type LeaveReason = 'quit' | 'kicked' | 'timeout' | 'hostClosed' | 'error';

export type NetErrorCode =
	| 'not_ready'
	| 'no_room'
	| 'already_in_room'
	| 'room_full'
	| 'room_gone'
	| 'room_locked'
	| 'not_host'
	| 'no_such_peer'
	| 'msg_too_large'
	| 'peer_unreachable'
	| 'transport'
	| 'unsupported';

/** Plain-object form — this is what crosses electron's contextBridge, where a class cannot. */
export type NetErrorInfo = {
	code: NetErrorCode;
	message: string;
	peer?: PeerId;
	/** True when the session cannot continue and the game should tear down and return to a menu. */
	fatal: boolean;
};

export class NetError extends Error implements NetErrorInfo {
	readonly code: NetErrorCode;
	readonly peer?: PeerId;
	readonly fatal: boolean;

	constructor(code: NetErrorCode, message: string, opts: { peer?: PeerId; fatal?: boolean } = {}) {
		super(message);
		this.name = 'NetError';
		this.code = code;
		this.peer = opts.peer;
		this.fatal = opts.fatal ?? false;
	}

	/** For the IPC / worker boundary, where the class itself does not survive. */
	toInfo(): NetErrorInfo {
		return { code: this.code, message: this.message, peer: this.peer, fatal: this.fatal };
	}
}

//capabilities====================================================================

/**
 * What this adapter can actually do. Read it, do not probe: a UI that hides a Kick button it
 * cannot honour is better than one that shows it and throws.
 */
export type NetCaps = {
	/** Steam ✓, loopback/mock ✓, WebRTC ✗ until a signalling directory exists. */
	listRooms: boolean;
	roomMetadata: boolean;
	/** Steam opens the friends overlay; others hand back a room code to share. */
	invite: boolean;
	kick: boolean;
	transferHost: boolean;
	/** The transport picks a new host by itself when the old one leaves (Steam lobbies do). */
	hostAutoMigrate: boolean;
	/**
	 * False on a plain-WebSocket transport. The netcode still works — it sends input reliably
	 * instead — but head-of-line blocking makes stalls far more common, and the redundant-input
	 * scheme should shrink to 1 frame because TCP already retransmits.
	 */
	unreliable: boolean;
	maxReliableBytes: number;
	/**
	 * Must fit one datagram. ~1200 is the safe number; exceeding it is an error, not a silent drop.
	 *
	 * This limit is checked against the mode the caller **asked for**, even on a transport that
	 * upgrades unreliable sends to reliable. Letting a packet grow past a datagram just because
	 * today's transport happens to be TCP is how a game that runs perfectly in the browser starts
	 * dropping input on Steam — so the budget stays enforced everywhere, including where it does
	 * not technically have to.
	 */
	maxUnreliableBytes: number;
	/** The transport reports round-trip time itself; otherwise the layer above measures its own. */
	nativeRtt: boolean;
	maxMembers: number;
	/**
	 * `mesh` = packets go peer-to-peer (Steam, WebRTC). `relay` = everything passes through a
	 * server that only pretends to be a mesh.
	 *
	 * This leaks physical reality on purpose, because one optimisation depends on it: having peer
	 * A forward B's packet to C is a shortcut on a mesh and a detour on a relay (four hops instead
	 * of two). The layer above reads this to decide, so hiding it would make that optimisation
	 * silently harmful on half the adapters.
	 */
	topology: 'mesh' | 'relay';
};

//events==========================================================================

export type NetEvents = {
	message: NetMessage;
	memberJoin: MemberInfo;
	memberLeave: { id: PeerId; reason: LeaveReason };
	roomDataChanged: Readonly<Record<string, string>>;
	memberDataChanged: MemberInfo;
	hostChanged: { id: PeerId };
	peerState: { id: PeerId; state: PeerState; rttMs?: number };
	roomClosed: { reason: LeaveReason };
	error: NetErrorInfo;
};

export type NetEventName = keyof NetEvents;

//the interface===================================================================

export interface INetLobby {
	readonly caps: NetCaps;
	/** Null until {@link init} resolves. */
	readonly self: SelfInfo | null;
	/** Null outside a room. Kept live — members, data and host are always current, so UI can bind to it. */
	readonly room: RoomDetail | null;

	init(): Promise<SelfInfo>;
	/** Idempotent. Leaves any room, drops every listener, releases the transport. */
	dispose(): void;

	//rooms
	listRooms(opts?: ListRoomsOpts): Promise<RoomBrief[]>;
	getRoomDetail(id: RoomId): Promise<RoomDetail>;
	createRoom(opts: CreateRoomOpts): Promise<RoomDetail>;
	joinRoom(id: RoomId): Promise<RoomDetail>;
	leaveRoom(): Promise<void>;

	//shared state (see the file header: this is where lobby state belongs)
	/** Host only. A null value deletes the key. */
	setRoomData(patch: Record<string, string | null>): Promise<void>;
	/** Anyone, for their own member data. A null value deletes the key. */
	setSelfData(patch: Record<string, string | null>): Promise<void>;
	/** Host only. False = no new joiners (match in progress). */
	setJoinable(v: boolean): Promise<void>;

	//administration
	kick(id: PeerId, reason?: string): Promise<void>;
	transferHost(id: PeerId): Promise<void>;

	//messaging
	/**
	 * Fire-and-forget by design — there is no send-completion promise, because on the hot path
	 * (60 packets a second) nobody would await it. Failures surface as an `error` event.
	 *
	 * `data` is copied before it leaves, so callers may reuse one scratch buffer every frame.
	 */
	send(to: SendTarget, ch: Channel, data: Uint8Array, mode: SendMode): void;

	/** Resolves to a shareable room code, or null when the transport handled it natively (Steam overlay). */
	invite(to?: PeerId): Promise<string | null>;

	on<K extends NetEventName>(ev: K, cb: (payload: NetEvents[K]) => void): Off;
}
