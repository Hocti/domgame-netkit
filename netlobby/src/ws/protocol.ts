import type { RoomSnapshot } from '../rooms.ts';
import type {
	CreateRoomOpts,
	LeaveReason,
	MemberInfo,
	NetCaps,
	NetErrorCode,
	PeerId,
	PeerState,
	RoomBrief,
	RoomDetail,
	RoomFilter,
	RoomId,
	SendMode,
} from '../types.ts';

/**
 * The wire protocol between a browser (or node) client and the dev/relay server.
 *
 * Two frame kinds, split the way the transport itself splits:
 *
 *  - **text frames are JSON control traffic** — room CRUD, metadata, membership. Low frequency,
 *    so readability beats density; being able to watch these in devtools is worth more than the
 *    bytes.
 *  - **binary frames are peer payloads** — the game's own bytes with a four-byte header. This is
 *    the hot path, and keeping it binary forces the game to deal in bytes from day one, exactly
 *    as Steam will make it.
 *
 * Everything is versioned by {@link PROTOCOL_VERSION}. An old client must be told plainly that it
 * is old; a protocol that silently half-works is far worse to debug than one that refuses.
 */
export const PROTOCOL_VERSION = 1;

//binary data frames==============================================================

export const FRAME_DATA = 0x01;

const MODE_BYTE: Record<SendMode, number> = { unreliable: 0, reliable: 1 };
const MODE_NAME: SendMode[] = ['unreliable', 'reliable'];

/**
 * `[kind:u8][channel:u8][mode:u8][idLen:u8][peerId ascii][payload]`
 *
 * The id is the *target* on the way up and the *sender* on the way down — one layout, two
 * directions, so there is a single encoder to get wrong. `'all'` is a legal target and travels
 * as the literal string, which keeps broadcast out of the header's bit budget.
 */
// `Uint8Array<ArrayBuffer>`, not plain `Uint8Array`: the default is `ArrayBufferLike`, which
// includes SharedArrayBuffer and so cannot be handed to `WebSocket.send`.
export function encodeData(
	peer: PeerId | 'all',
	ch: number,
	mode: SendMode,
	payload: Uint8Array
): Uint8Array<ArrayBuffer> {
	const id = new TextEncoder().encode(peer);
	if (id.length > 255) throw new Error('peer id too long for the wire format');
	const out = new Uint8Array(4 + id.length + payload.length);
	out[0] = FRAME_DATA;
	out[1] = ch & 0xff;
	out[2] = MODE_BYTE[mode];
	out[3] = id.length;
	out.set(id, 4);
	out.set(payload, 4 + id.length);
	return out;
}

export const FRAME_FAST = 0x02;

/**
 * `[kind:u8][channel:u8][payload]` — the fast lane's frame, for an `RTCDataChannel`.
 *
 * No peer id and no mode: a datachannel already names both ends, and everything on it is
 * unreliable by construction. Those three bytes are saved sixty times a second per peer, which is
 * the one place in this protocol where a header's size is worth thinking about at all.
 */
export function encodeFast(ch: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(2 + payload.length);
	out[0] = FRAME_FAST;
	out[1] = ch & 0xff;
	out.set(payload, 2);
	return out;
}

export function decodeFast(buf: Uint8Array): { ch: number; payload: Uint8Array } | null {
	if (buf.length < 2 || buf[0] !== FRAME_FAST) return null;
	// A copy, not a view: the caller keeps this past the lifetime of the receive buffer.
	return { ch: buf[1]!, payload: buf.slice(2) };
}

export type DecodedData = { peer: string; ch: number; mode: SendMode; payload: Uint8Array };

export function decodeData(buf: Uint8Array): DecodedData | null {
	if (buf.length < 4 || buf[0] !== FRAME_DATA) return null;
	const idLen = buf[3]!;
	if (buf.length < 4 + idLen) return null;
	return {
		ch: buf[1]!,
		mode: MODE_NAME[buf[2]!] ?? 'unreliable',
		peer: new TextDecoder().decode(buf.subarray(4, 4 + idLen)),
		// A copy, not a view: the caller keeps this past the lifetime of the receive buffer.
		payload: buf.slice(4 + idLen),
	};
}

//text control frames=============================================================

/** Correlates a request with its reply. Client-generated, unique per connection. */
export type ReqId = number;

/**
 * WebRTC signalling, carried opaquely by the server between two members of one room.
 *
 * It lives in this file rather than next to the mesh because it *is* wire format — the server has
 * to be able to say what it is willing to forward, even though it never looks inside. Forwarding
 * it blind is the point: the day the handshake needs another field, only the two clients change.
 *
 * The server is signalling, not a participant. Once the channel is open its packets stop passing
 * through it entirely, which is the whole reason for the fast lane.
 */
export type RtcSignal =
	| { k: 'offer'; sdp: string }
	| { k: 'answer'; sdp: string }
	| { k: 'ice'; cand: RTCIceCandidateInit }
	/** "I have gone" — saves the far end from waiting out its connect deadline. */
	| { k: 'bye' };

/** What owns a room's place on a rendezvous. Whoever is given it can look after the same room. */
export type RoomListing = { id: RoomId; secret: string };

/** One step of handing a player-hosted room to another member — see `p2p/handover.ts`. */
export type HandoverMsg =
	| { step: 'next'; id: PeerId }
	| { step: 'prepare'; listed: boolean }
	| { step: 'offer'; sdp: string }
	| { step: 'answer'; sdp: string }
	| { step: 'ready' }
	| { step: 'failed'; peer: PeerId }
	| { step: 'take'; room: RoomSnapshot; listing: RoomListing | null }
	| { step: 'live' }
	| { step: 'cancel' };

/** Everything two members of a room say to each other past the server's understanding. */
export type PeerSignal = RtcSignal | { k: 'host'; m: HandoverMsg };

export type C2S =
	// `friends` is dev-server-only make-believe (§12.4 of the multiplayer UI plan): a list of peer
	// ids this connection declares as friends, standing in for Steam's local friend list so the
	// friend-lock join path has something to compare against without a real Steam session.
	//
	// `token` is the client's identity for a ban (`WsLobbyOpts.identityToken`). It is a secret
	// between this client and the server: the server never repeats it to anyone, so it cannot be
	// read off a member list and presented by someone else.
	//
	// `id` asks for a peer id of the client's choosing. Only a hub run with `clientIds` grants it.
	| { t: 'hello'; v: number; name: string; avatarUrl?: string; friends?: PeerId[]; token?: string; id?: PeerId }
	| { t: 'listRooms'; rid: ReqId; filters?: RoomFilter[]; max?: number }
	| { t: 'roomDetail'; rid: ReqId; id: RoomId }
	| { t: 'createRoom'; rid: ReqId; opts: CreateRoomOpts }
	| { t: 'joinRoom'; rid: ReqId; id: RoomId; password?: string }
	| { t: 'leaveRoom'; rid: ReqId }
	| { t: 'setRoomData'; rid: ReqId; patch: Record<string, string | null> }
	| { t: 'setSelfData'; rid: ReqId; patch: Record<string, string | null> }
	| { t: 'setJoinable'; rid: ReqId; v: boolean }
	| { t: 'kick'; rid: ReqId; target: PeerId; reason?: string; ban?: boolean }
	| { t: 'transferHost'; rid: ReqId; target: PeerId }
	/** My own declared friend list — mirrors Steam's `getFriends()`, self only, never someone else's. */
	| { t: 'getFriends'; rid: ReqId }
	/**
	 * Forward this signalling blob to `to`, who must be in my room. No `rid` and no reply: the
	 * handshake it belongs to has its own deadline, and a per-blob acknowledgement would only
	 * duplicate it. A blob that cannot be delivered is dropped silently, exactly like a lost ICE
	 * candidate on a real network — which is a case the handshake already has to survive.
	 */
	| { t: 'sig'; to: PeerId; sig: PeerSignal }
	/**
	 * "I am still here." No `rid` and no reply — the server's only interest is that a frame
	 * arrived at all, which is what its idle reaper measures (`ServerHub.reapIdle`).
	 *
	 * Needed because a lobby is *quiet by design*: a client sitting in a waiting room watching for
	 * someone else to ready up sends nothing for as long as that takes, which is exactly what
	 * "this connection is dead" looks like from the server. Without this the reaper cannot tell
	 * a patient player from a crashed one.
	 */
	| { t: 'keepalive' };

export type S2CEvent =
	| { ev: 'memberJoin'; member: MemberInfo }
	| { ev: 'memberLeave'; id: PeerId; reason: LeaveReason }
	| { ev: 'roomDataChanged'; data: Record<string, string> }
	| { ev: 'memberDataChanged'; member: MemberInfo }
	| { ev: 'hostChanged'; id: PeerId }
	| { ev: 'peerState'; id: PeerId; state: PeerState; rttMs?: number }
	| { ev: 'roomClosed'; reason: LeaveReason };

export type S2C =
	/** `room`: the one this connection is already a member of, when it resumed a place kept for it. */
	| { t: 'welcome'; v: number; id: PeerId; caps: NetCaps; room?: RoomDetail }
	| { t: 'res'; rid: ReqId; ok: true; value?: RoomDetail | RoomBrief[] | PeerId[] | null }
	| { t: 'res'; rid: ReqId; ok: false; code: NetErrorCode; message: string; peer?: PeerId }
	/**
	 * A whole room snapshot, always sent *before* the events describing the change. Deltas would
	 * be smaller, but this traffic is rare and the ordering guarantee is what UI code binds to —
	 * inside a `memberJoin` handler, `room` must already contain the joiner.
	 */
	| { t: 'room'; room: RoomDetail | null }
	| ({ t: 'ev' } & S2CEvent)
	/** The other half of `C2S['sig']`, with the sender named instead of the recipient. */
	| { t: 'sig'; from: PeerId; sig: PeerSignal }
	| { t: 'err'; code: NetErrorCode; message: string; peer?: PeerId; fatal: boolean };

export const encodeText = (m: C2S | S2C): string => JSON.stringify(m);

export function decodeText<T>(s: string): T | null {
	try {
		return JSON.parse(s) as T;
	} catch {
		return null;
	}
}
