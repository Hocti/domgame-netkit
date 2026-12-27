import {
	NetError,
	type CreateRoomOpts,
	type LeaveReason,
	type ListRoomsOpts,
	type MemberInfo,
	type PeerId,
	type RoomBrief,
	type RoomDetail,
	type RoomFilter,
	type RoomId,
	type RoomVisibility,
} from './types.ts';
import type { S2CEvent } from './ws/protocol.ts';

/**
 * Room ownership, membership and metadata — with no idea how anything is delivered.
 *
 * Every method returns {@link Notice}s instead of sending them, which is what lets the same
 * implementation sit under the in-process loopback adapter *and* the WebSocket server. One set of
 * rules, so the two transports cannot drift apart in the one place where drift is hardest to
 * notice: who is host, who sees what, and in what order.
 *
 * It is also the module a future WebRTC adapter needs and the relay is not — signalling is room
 * membership plus a way to pass offers around, and that is exactly what lives here.
 */
export class RoomDirectory {
	private readonly peers = new Map<PeerId, DirPeer>();
	private readonly rooms = new Map<RoomId, DirRoom>();
	private nextRoom = 1;

	private readonly opts: RoomDirectoryOpts;

	// Plain assignment, not a parameter property — see the note in server/wsframe.ts: node's
	// strip-only TypeScript support rejects those, and this file is on the dev server's path.
	constructor(opts: RoomDirectoryOpts) {
		this.opts = opts;
	}

	//peers=========================================================================

	/**
	 * `identity` is who this peer *is* for a ban, as opposed to which connection it arrived on —
	 * see `NetCaps.bans`. Absent means the connection is all there is to go on, and a ban
	 * against it lasts exactly as long as the connection does.
	 *
	 * `invited` is the host's own word that this connection may come in: it is not asked for the
	 * room's password.
	 */
	addPeer(id: PeerId, name: string, avatarUrl?: string, identity?: string, invited = false): void {
		// Namespaced, so a client cannot present another connection's id as its token and have a
		// ban against that connection land on itself, or the other way round.
		const banKey = identity ? `k:${identity}` : `c:${id}`;
		this.peers.set(id, { id, name, avatarUrl, banKey, invited, roomId: null, data: {} });
	}

	/** A member kept for by {@link restore} is here: what it says about itself now stands. */
	claimPeer(id: PeerId, name: string, avatarUrl?: string, identity?: string): void {
		const { roomId, data } = this.peer(id);
		this.addPeer(id, name, avatarUrl, identity);
		Object.assign(this.peer(id), { roomId, data });
	}

	/** Leave whatever room they were in, then forget them entirely. */
	removePeer(id: PeerId, reason: LeaveReason = 'quit'): Notice[] {
		const notices = this.leave(id, reason);
		this.peers.delete(id);
		return notices;
	}

	hasPeer(id: PeerId): boolean {
		return this.peers.has(id);
	}

	peerIds(): PeerId[] {
		return [...this.peers.keys()];
	}

	roomIds(): RoomId[] {
		return [...this.rooms.keys()];
	}

	/** Who a `'all'` send should reach: everyone in the sender's room except the sender. */
	othersInRoom(from: PeerId): PeerId[] {
		const room = this.rooms.get(this.peers.get(from)?.roomId ?? '');
		return room ? room.members.filter((m) => m !== from) : [];
	}

	isTogether(a: PeerId, b: PeerId): boolean {
		const ra = this.peers.get(a)?.roomId;
		return !!ra && ra === this.peers.get(b)?.roomId;
	}

	//queries=======================================================================

	list(opts: ListRoomsOpts = {}): RoomBrief[] {
		const out: RoomBrief[] = [];
		for (const r of this.rooms.values()) {
			if (r.visibility === 'private') continue;
			if (opts.filters && !opts.filters.every((f) => matchFilter(r.data[f.key], f))) continue;
			out.push(this.brief(r));
			if (opts.max && out.length >= opts.max) break;
		}
		return out;
	}

	detail(id: RoomId): RoomDetail {
		return this.view(this.roomOrThrow(id));
	}

	//mutations=====================================================================

	create(from: PeerId, opts: CreateRoomOpts): { room: RoomDetail; notices: Notice[] } {
		const p = this.peer(from);
		if (p.roomId) throw new NetError('already_in_room', 'leave the current room first');
		if (opts.maxMembers < 1 || opts.maxMembers > this.opts.maxMembers) {
			throw new NetError('unsupported', `maxMembers must be 1..${this.opts.maxMembers}`);
		}
		// A server hosting the room its own player is in wants exactly one, and wants that enforced
		// *here* rather than by the UI in front of it — the UI only constrains the copy of the game
		// that ships with it, and the socket is open to anything that can reach the port. With
		// `maxRooms: 1`, a stranger who connects to a player's machine can join the room that is
		// there and cannot open another beside it. See `ServerHubOpts.maxRooms`.
		if (this.opts.maxRooms !== undefined && this.rooms.size >= this.opts.maxRooms) {
			throw new NetError(
				'unsupported',
				this.opts.maxRooms === 1
					? 'this server hosts a single room'
					: `this server hosts at most ${this.opts.maxRooms} rooms`
			);
		}
		const password = checkPassword(opts.password);
		const room: DirRoom = {
			id: this.opts.roomId?.() ?? `${this.opts.roomIdPrefix ?? 'room'}-${this.nextRoom++}`,
			name: opts.name,
			maxMembers: opts.maxMembers,
			visibility: opts.visibility ?? 'public',
			joinable: true,
			data: { ...(opts.data ?? {}) },
			hostId: from,
			members: [from],
			password,
			banned: new Set(),
		};
		this.rooms.set(room.id, room);
		p.roomId = room.id;
		const view = this.view(room);
		return { room: view, notices: [{ to: from, room: view, events: [] }] };
	}

	join(from: PeerId, id: RoomId, password?: unknown): { room: RoomDetail; notices: Notice[] } {
		const p = this.peer(from);
		if (p.roomId) throw new NetError('already_in_room', 'leave the current room first');
		const room = this.roomOrThrow(id);
		if (this.opts.rejectHostIdentity && this.peer(room.hostId).banKey === p.banKey)
			throw new NetError('own_room', 'you cannot join your own room');
		// Before anything else, so a banned player is told the one thing that will not change —
		// not "full", which invites them to try again later.
		if (room.banned.has(p.banKey)) throw new NetError('banned', 'you were removed from this room');
		if (!room.joinable) throw new NetError('room_locked', 'room is not accepting joiners');
		if (room.members.length >= room.maxMembers) throw new NetError('room_full', 'room is full');
		// Last, so `wrong_password` means exactly "everything else is fine — try another password",
		// which is what a caller re-prompting on it needs it to mean. The message is fixed text:
		// it reaches the joiner's log, and must not echo what they typed.
		if (
			room.password !== undefined &&
			!p.invited &&
			!sameSecret(typeof password === 'string' ? password : '', room.password)
		) {
			throw new NetError('wrong_password', 'wrong password');
		}

		room.members.push(from);
		p.roomId = room.id;
		p.data = {};

		const view = this.view(room);
		const me = this.member(room, from);
		const notices: Notice[] = [];
		const mine: S2CEvent[] = [];

		for (const other of room.members) {
			if (other === from) continue;
			notices.push({
				to: other,
				room: view,
				events: [
					{ ev: 'memberJoin', member: me },
					{ ev: 'peerState', id: from, state: 'connected' },
				],
			});
			// Symmetric on purpose: I learn about each of them too, so a game that only listens on
			// one side does not silently miss half its peers.
			mine.push({ ev: 'peerState', id: other, state: 'connected' });
		}
		notices.push({ to: from, room: view, events: mine });
		return { room: view, notices };
	}

	leave(from: PeerId, reason: LeaveReason = 'quit'): Notice[] {
		const p = this.peers.get(from);
		if (!p?.roomId) return [];
		const room = this.rooms.get(p.roomId);
		p.roomId = null;
		p.data = {};
		if (!room) return [];

		room.members = room.members.filter((m) => m !== from);

		// The leaver's view empties either way, but only an *involuntary* exit is an event:
		// telling someone "the room closed" right after they pressed Leave is noise, and a UI that
		// navigates on `roomClosed` would fight the navigation it just performed itself.
		const notices: Notice[] = [
			{ to: from, room: null, events: reason === 'quit' ? [] : [{ ev: 'roomClosed', reason }] },
		];

		if (room.members.length === 0) {
			this.rooms.delete(room.id);
			return notices;
		}

		// Host migration belongs to the transport (caps.hostAutoMigrate), matching a Steam lobby:
		// the oldest remaining member takes over rather than the room dying with its host.
		const hostLeft = room.hostId === from;
		if (hostLeft) room.hostId = room.members[0]!;
		const view = this.view(room);

		for (const other of room.members) {
			const events: S2CEvent[] = [
				{ ev: 'memberLeave', id: from, reason },
				{ ev: 'peerState', id: from, state: 'lost' },
			];
			if (hostLeft) events.push({ ev: 'hostChanged', id: room.hostId });
			notices.push({ to: other, room: view, events });
		}
		return notices;
	}

	setRoomData(from: PeerId, patch: Record<string, string | null>): Notice[] {
		const room = this.roomOf(from);
		if (room.hostId !== from) throw new NetError('not_host', 'only the host may write room data');
		applyPatch(room.data, patch);
		const data = { ...room.data };
		return this.toAll(room, (to) => ({ to, room: this.view(room), events: [{ ev: 'roomDataChanged', data }] }));
	}

	setSelfData(from: PeerId, patch: Record<string, string | null>): Notice[] {
		const room = this.roomOf(from);
		applyPatch(this.peer(from).data, patch);
		const member = this.member(room, from);
		return this.toAll(room, (to) => ({ to, room: this.view(room), events: [{ ev: 'memberDataChanged', member }] }));
	}

	/** A local P2P host can replace the invitation without replacing any connected peer. */
	changeDoor(from: PeerId, id: RoomId, visibility: RoomVisibility, password?: string): Notice[] {
		const room = this.roomOf(from);
		if (room.hostId !== from) throw new NetError('not_host', 'only the host may change access');
		if (room.id !== id && this.rooms.has(id)) throw new NetError('already_in_room', 'room id in use');
		room.password = checkPassword(password);
		room.visibility = visibility;
		this.rooms.delete(room.id);
		room.id = id;
		this.rooms.set(id, room);
		for (const member of room.members) this.peer(member).roomId = id;
		return this.setRoomData(from, {});
	}

	setJoinable(from: PeerId, v: boolean): Notice[] {
		const room = this.roomOf(from);
		if (room.hostId !== from) throw new NetError('not_host', 'only the host may lock the room');
		room.joinable = v;
		return this.toAll(room, (to) => ({ to, room: this.view(room), events: [] }));
	}

	/**
	 * With `ban`, the target's identity is refused by {@link join} until the room is gone. The
	 * list belongs to the room, not to its host, so it survives the host leaving or handing over —
	 * and it dies with the room, which is the whole of "for the life of the room".
	 */
	kick(from: PeerId, target: PeerId, ban = false): Notice[] {
		const room = this.roomOf(from);
		if (room.hostId !== from) throw new NetError('not_host', 'only the host may kick');
		if (target === from) throw new NetError('unsupported', 'cannot kick yourself');
		if (!room.members.includes(target)) {
			throw new NetError('no_such_peer', `${target} is not in this room`, { peer: target });
		}
		if (ban) room.banned.add(this.peer(target).banKey);
		return this.leave(target, 'kicked');
	}

	transferHost(from: PeerId, target: PeerId): Notice[] {
		const room = this.roomOf(from);
		if (room.hostId !== from) throw new NetError('not_host', 'only the host may hand over');
		if (!room.members.includes(target)) {
			throw new NetError('no_such_peer', `${target} is not in this room`, { peer: target });
		}
		room.hostId = target;
		return this.toAll(room, (to) => ({ to, room: this.view(room), events: [{ ev: 'hostChanged', id: target }] }));
	}

	//carrying a room to another machine============================================

	snapshot(id: RoomId): RoomSnapshot {
		const { banned, members, hostId: _hostId, ...room } = this.roomOrThrow(id);
		return {
			...room,
			data: { ...room.data },
			banned: [...banned],
			members: members.map((m) => {
				const { name, avatarUrl, data } = this.peer(m);
				return { id: m, name, avatarUrl, data: { ...data } };
			}),
		};
	}

	/** Open a room as it was elsewhere, under a new host, with a place kept for each member. */
	restore(snapshot: RoomSnapshot, hostId: PeerId): void {
		const { members, banned, ...room } = snapshot;
		const { id } = room;
		for (const m of members) {
			this.addPeer(m.id, m.name, m.avatarUrl);
			Object.assign(this.peer(m.id), { roomId: id, data: { ...m.data } });
		}
		this.rooms.set(id, { ...room, hostId, members: members.map((m) => m.id), banned: new Set(banned) });
	}

	//views=========================================================================

	brief(room: DirRoom): RoomBrief {
		return {
			id: room.id,
			name: room.name,
			memberCount: room.members.length,
			maxMembers: room.maxMembers,
			joinable: room.joinable,
			locked: room.password !== undefined,
			data: { ...room.data },
		};
	}

	view(room: DirRoom): RoomDetail {
		return {
			id: room.id,
			name: room.name,
			maxMembers: room.maxMembers,
			data: { ...room.data },
			hostId: room.hostId,
			joinable: room.joinable,
			locked: room.password !== undefined,
			members: room.members.map((m) => this.member(room, m)),
		};
	}

	member(room: DirRoom, id: PeerId): MemberInfo {
		const p = this.peer(id);
		return { id, name: p.name, avatarUrl: p.avatarUrl, isHost: room.hostId === id, data: { ...p.data } };
	}

	//internals=====================================================================

	private toAll(room: DirRoom, make: (to: PeerId) => Notice): Notice[] {
		return room.members.map(make);
	}

	private peer(id: PeerId): DirPeer {
		const p = this.peers.get(id);
		if (!p) throw new NetError('not_ready', `unknown peer ${id}`, { peer: id, fatal: true });
		return p;
	}

	private roomOrThrow(id: RoomId): DirRoom {
		const r = this.rooms.get(id);
		if (!r) throw new NetError('room_gone', `no room ${id}`);
		return r;
	}

	private roomOf(from: PeerId): DirRoom {
		const p = this.peer(from);
		if (!p.roomId) throw new NetError('no_room', 'not in a room');
		return this.roomOrThrow(p.roomId);
	}
}

/**
 * One peer's share of a change: the room as it now stands, plus what happened. The snapshot is
 * listed first because that is the delivery order every adapter must honour — a `memberJoin`
 * handler has to be able to read the new member out of `room` without asking again.
 */
export type RoomDirectoryOpts = {
	maxMembers: number;
	roomIdPrefix?: string;
	maxRooms?: number;
	/** Name the next room, for a host whose room is already known elsewhere under an id. */
	roomId?: () => RoomId;
	rejectHostIdentity?: boolean;
};

/** A whole room, secrets included: what the machine that runs it next has to know. */
export type RoomSnapshot = {
	id: RoomId;
	name: string;
	maxMembers: number;
	visibility: RoomVisibility;
	joinable: boolean;
	data: Record<string, string>;
	password: string | undefined;
	banned: string[];
	members: { id: PeerId; name: string; avatarUrl?: string; data: Record<string, string> }[];
};

export type Notice = { to: PeerId; room: RoomDetail | null; events: S2CEvent[] };

type DirPeer = {
	id: PeerId;
	name: string;
	avatarUrl?: string;
	/** What a ban against this peer records — see {@link RoomDirectory.addPeer}. */
	banKey: string;
	/** Let in by the host itself: no password is asked of it. */
	invited: boolean;
	roomId: RoomId | null;
	data: Record<string, string>;
};

type DirRoom = {
	id: RoomId;
	name: string;
	maxMembers: number;
	visibility: RoomVisibility;
	joinable: boolean;
	data: Record<string, string>;
	hostId: PeerId;
	/** Join order — index 0 inherits the room if the host leaves. */
	members: PeerId[];
	/**
	 * Kept as given, in memory, and never copied into a view. Hashing it here would protect
	 * against nothing that matters: whoever can read this process's memory already *is* the
	 * server, and can let anyone in. What matters is that it never leaves — see {@link view}.
	 */
	password: string | undefined;
	/** Ban keys ({@link DirPeer.banKey}) refused by {@link RoomDirectory.join}. */
	banned: Set<string>;
};

/** Long enough for any passphrase a person types; short enough not to be a memory lever. */
const MAX_PASSWORD_LENGTH = 256;

/** `undefined` for an open room. Untrusted input on the server, so the type is checked too. */
function checkPassword(v: unknown): string | undefined {
	if (v === undefined || v === null || v === '') return undefined;
	if (typeof v !== 'string') throw new NetError('unsupported', 'password must be a string');
	if (v.length > MAX_PASSWORD_LENGTH) {
		throw new NetError('unsupported', `password must be at most ${MAX_PASSWORD_LENGTH} characters`);
	}
	return v;
}

/**
 * Compare without returning early at the first difference. Whether a network timing attack on a
 * game room's password is practical is beside the point; this costs nothing and removes the
 * question.
 */
function sameSecret(a: string, b: string): boolean {
	let diff = a.length ^ b.length;
	for (let i = 0; i < b.length; i++) diff |= (a.charCodeAt(i) || 0) ^ b.charCodeAt(i);
	return diff === 0;
}

function applyPatch(target: Record<string, string>, patch: Record<string, string | null>): void {
	for (const [k, v] of Object.entries(patch)) {
		if (v === null) delete target[k];
		else target[k] = v;
	}
}

export function matchFilter(value: string | undefined, f: RoomFilter): boolean {
	switch (f.cmp ?? 'eq') {
		case 'eq':
			return value === f.value;
		case 'ne':
			return value !== f.value;
		case 'lt':
			return value !== undefined && Number(value) < Number(f.value);
		case 'gt':
			return value !== undefined && Number(value) > Number(f.value);
	}
}
