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

	private readonly opts: { maxMembers: number; roomIdPrefix?: string; maxRooms?: number };

	// Plain assignment, not a parameter property — see the note in server/wsframe.ts: node's
	// strip-only TypeScript support rejects those, and this file is on the dev server's path.
	constructor(opts: { maxMembers: number; roomIdPrefix?: string; maxRooms?: number }) {
		this.opts = opts;
	}

	//peers=========================================================================

	addPeer(id: PeerId, name: string, avatarUrl?: string): void {
		this.peers.set(id, { id, name, avatarUrl, roomId: null, data: {} });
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
				this.opts.maxRooms === 1 ? 'this server hosts a single room' : `this server hosts at most ${this.opts.maxRooms} rooms`
			);
		}
		const room: DirRoom = {
			id: `${this.opts.roomIdPrefix ?? 'room'}-${this.nextRoom++}`,
			name: opts.name,
			maxMembers: opts.maxMembers,
			visibility: opts.visibility ?? 'public',
			joinable: true,
			data: { ...(opts.data ?? {}) },
			hostId: from,
			members: [from],
		};
		this.rooms.set(room.id, room);
		p.roomId = room.id;
		const view = this.view(room);
		return { room: view, notices: [{ to: from, room: view, events: [] }] };
	}

	join(from: PeerId, id: RoomId): { room: RoomDetail; notices: Notice[] } {
		const p = this.peer(from);
		if (p.roomId) throw new NetError('already_in_room', 'leave the current room first');
		const room = this.roomOrThrow(id);
		if (!room.joinable) throw new NetError('room_locked', 'room is not accepting joiners');
		if (room.members.length >= room.maxMembers) throw new NetError('room_full', 'room is full');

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

	setJoinable(from: PeerId, v: boolean): Notice[] {
		const room = this.roomOf(from);
		if (room.hostId !== from) throw new NetError('not_host', 'only the host may lock the room');
		room.joinable = v;
		return this.toAll(room, (to) => ({ to, room: this.view(room), events: [] }));
	}

	kick(from: PeerId, target: PeerId): Notice[] {
		const room = this.roomOf(from);
		if (room.hostId !== from) throw new NetError('not_host', 'only the host may kick');
		if (target === from) throw new NetError('unsupported', 'cannot kick yourself');
		if (!room.members.includes(target)) {
			throw new NetError('no_such_peer', `${target} is not in this room`, { peer: target });
		}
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

	//views=========================================================================

	brief(room: DirRoom): RoomBrief {
		return {
			id: room.id,
			name: room.name,
			memberCount: room.members.length,
			maxMembers: room.maxMembers,
			joinable: room.joinable,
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
export type Notice = { to: PeerId; room: RoomDetail | null; events: S2CEvent[] };

type DirPeer = { id: PeerId; name: string; avatarUrl?: string; roomId: RoomId | null; data: Record<string, string> };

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
};

function applyPatch(target: Record<string, string>, patch: Record<string, string | null>): void {
	for (const [k, v] of Object.entries(patch)) {
		if (v === null) delete target[k];
		else target[k] = v;
	}
}

function matchFilter(value: string | undefined, f: RoomFilter): boolean {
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
