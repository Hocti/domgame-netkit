import { VirtualClock } from '../clock';
import { Impairer, PERFECT, type LinkImpair } from '../impair';
import { Rng } from '../rng';
import {
	NetError,
	type CreateRoomOpts,
	type LeaveReason,
	type ListRoomsOpts,
	type MemberInfo,
	type NetCaps,
	type PeerId,
	type RoomBrief,
	type RoomDetail,
	type RoomFilter,
	type RoomId,
	type RoomVisibility,
	type SendMode,
	type Channel,
} from '../types';
import { LoopbackLobby } from './lobby';

/**
 * Everything an in-process world needs: the rooms, who is in them, and a simulated network
 * between them. Several {@link LoopbackLobby} instances attach to one hub and then behave — from
 * the game's point of view — exactly like separate machines.
 *
 * This is the adapter the conformance suite and every rollback test run against. It exists so
 * that "four players, 150 ms, 5% loss, one of them freezes at frame 900" is a unit test that
 * finishes in milliseconds and gives the same answer every time, instead of three browsers and
 * a stopwatch.
 *
 * ## What it fakes, and what it does not
 *
 * It fakes *time* and *the network*. It does not fake the interface: room ownership, host
 * migration, metadata replication, size limits and error codes all behave the way a real
 * transport must, which is what makes a test here evidence about Steam.
 *
 * One deliberate simplification: each notification carries a whole {@link RoomDetail} snapshot
 * rather than a delta. Real transports send deltas, but the *observable* interface is identical,
 * and it removes a class of incremental-merge bugs from the test harness itself — a harness that
 * can desync is worse than no harness.
 */
export class LoopbackHub {
	readonly clock: VirtualClock;
	readonly rng: Rng;
	readonly impair: Impairer;
	readonly caps: NetCaps;

	private readonly peers = new Map<PeerId, HubPeer>();
	private readonly rooms = new Map<RoomId, HubRoom>();
	private nextPeer = 1;
	private nextRoom = 1;

	constructor(opts: LoopbackHubOpts = {}) {
		this.clock = opts.clock ?? new VirtualClock({ auto: opts.autoClock ?? true });
		this.rng = new Rng(opts.seed ?? 'netlobby');
		this.impair = new Impairer(this.clock, this.rng, opts.impair ?? PERFECT);
		const topology = opts.topology ?? 'mesh';
		this.caps = {
			listRooms: true,
			roomMetadata: true,
			invite: true,
			kick: true,
			transferHost: true,
			hostAutoMigrate: true,
			// Switchable so the "transport has no unreliable channel" fallback — the one a plain
			// WebSocket server forces — gets exercised without needing a WebSocket server.
			unreliable: opts.unreliable ?? true,
			maxReliableBytes: opts.maxReliableBytes ?? 512 * 1024,
			// Not a made-up number: it is the safe single-datagram payload, and enforcing it here
			// is the whole reason a packet that is too big for Steam fails in a unit test instead
			// of in someone's living room.
			maxUnreliableBytes: opts.maxUnreliableBytes ?? 1200,
			nativeRtt: true,
			maxMembers: opts.maxMembers ?? 4,
			topology,
		};
	}

	/** Add a machine to this world. */
	createPeer(opts: { name: string; avatarUrl?: string } = { name: 'player' }): LoopbackLobby {
		const id = `peer-${this.nextPeer++}`;
		const lobby = new LoopbackLobby(this, id, opts.name, opts.avatarUrl);
		this.peers.set(id, { id, name: opts.name, avatarUrl: opts.avatarUrl, lobby, roomId: null, data: {} });
		return lobby;
	}

	/** Every peer currently attached — for a control panel or a test assertion. */
	peerIds(): PeerId[] {
		return [...this.peers.keys()];
	}

	roomIds(): RoomId[] {
		return [...this.rooms.keys()];
	}

	//lifecycle=====================================================================

	detach(id: PeerId): void {
		this.leaveRoom(id, 'quit');
		this.peers.delete(id);
		this.impair.forget(id);
	}

	/** Drop the whole world. Safe to call twice. */
	dispose(): void {
		for (const p of [...this.peers.values()]) p.lobby.dispose();
		this.peers.clear();
		this.rooms.clear();
		this.clock.stop();
	}

	//rooms=========================================================================

	async listRooms(from: PeerId, opts: ListRoomsOpts = {}): Promise<RoomBrief[]> {
		this.peer(from);
		await this.roundTrip(from);
		const out: RoomBrief[] = [];
		for (const r of this.rooms.values()) {
			if (r.visibility === 'private') continue;
			if (opts.filters && !opts.filters.every((f) => matchFilter(r.data[f.key], f))) continue;
			out.push(this.brief(r));
			if (opts.max && out.length >= opts.max) break;
		}
		return out;
	}

	async getRoomDetail(from: PeerId, id: RoomId): Promise<RoomDetail> {
		this.peer(from);
		await this.roundTrip(from);
		return this.detail(this.roomOrThrow(id));
	}

	async createRoom(from: PeerId, opts: CreateRoomOpts): Promise<RoomDetail> {
		const p = this.peer(from);
		if (p.roomId) throw new NetError('already_in_room', 'leave the current room first');
		if (opts.maxMembers < 1 || opts.maxMembers > this.caps.maxMembers) {
			throw new NetError('unsupported', `maxMembers must be 1..${this.caps.maxMembers}`);
		}
		const room: HubRoom = {
			id: `room-${this.nextRoom++}`,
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
		await this.notifySelf(from, room);
		return this.detail(room);
	}

	async joinRoom(from: PeerId, id: RoomId): Promise<RoomDetail> {
		const p = this.peer(from);
		if (p.roomId) throw new NetError('already_in_room', 'leave the current room first');
		const room = this.roomOrThrow(id);
		if (!room.joinable) throw new NetError('room_locked', 'room is not accepting joiners');
		if (room.members.length >= room.maxMembers) throw new NetError('room_full', 'room is full');

		room.members.push(from);
		p.roomId = room.id;
		p.data = {};

		const me = this.member(room, from);
		for (const other of room.members) {
			if (other === from) continue;
			this.notify(from, other, room, (l) => {
				l._memberJoin(me);
				l._peerState(from, 'connected', this.rtt(other, from));
			});
			// ...and I learn about each of them, so `peerState` is symmetric — a game that only
			// listens on one side would otherwise silently miss half its peers.
			this.notify(from, from, room, (l) => l._peerState(other, 'connected', this.rtt(from, other)));
		}
		await this.notifySelf(from, room);
		return this.detail(room);
	}

	leaveRoom(from: PeerId, reason: LeaveReason = 'quit'): void {
		const p = this.peers.get(from);
		if (!p?.roomId) return;
		const room = this.rooms.get(p.roomId);
		p.roomId = null;
		p.data = {};
		if (!room) return;

		room.members = room.members.filter((m) => m !== from);
		// The leaver's own view empties either way, but only an *involuntary* exit is an event:
		// telling someone "the room closed" right after they pressed Leave is noise, and a UI
		// that navigates on `roomClosed` would fight the navigation it just performed itself.
		const wasPushedOut = reason !== 'quit';
		this.clock.at(0, () => {
			const lobby = this.peers.get(from)?.lobby;
			if (!lobby) return;
			lobby._roomSnapshot(null);
			if (wasPushedOut) lobby._roomClosed(reason);
		});

		if (room.members.length === 0) {
			this.rooms.delete(room.id);
			return;
		}

		// Host migration is the transport's job here (caps.hostAutoMigrate), matching a Steam
		// lobby: the oldest remaining member takes over rather than the room dying.
		const hostLeft = room.hostId === from;
		if (hostLeft) room.hostId = room.members[0]!;

		for (const other of room.members) {
			this.notify(from, other, room, (l) => {
				l._memberLeave(from, reason);
				l._peerState(from, 'lost');
				if (hostLeft) l._hostChanged(room.hostId);
			});
		}
	}

	//shared state==================================================================

	async setRoomData(from: PeerId, patch: Record<string, string | null>): Promise<void> {
		const room = this.roomOf(from);
		if (room.hostId !== from) throw new NetError('not_host', 'only the host may write room data');
		applyPatch(room.data, patch);
		await this.broadcastRoomData(from, room);
	}

	async setSelfData(from: PeerId, patch: Record<string, string | null>): Promise<void> {
		const room = this.roomOf(from);
		const p = this.peer(from);
		applyPatch(p.data, patch);
		const me = this.member(room, from);
		await this.broadcast(from, room, (l) => l._memberDataChanged(me));
	}

	async setJoinable(from: PeerId, v: boolean): Promise<void> {
		const room = this.roomOf(from);
		if (room.hostId !== from) throw new NetError('not_host', 'only the host may lock the room');
		room.joinable = v;
		await this.broadcast(from, room, () => {});
	}

	//administration================================================================

	async kick(from: PeerId, target: PeerId, reason?: string): Promise<void> {
		const room = this.roomOf(from);
		if (room.hostId !== from) throw new NetError('not_host', 'only the host may kick');
		if (target === from) throw new NetError('unsupported', 'cannot kick yourself');
		if (!room.members.includes(target)) throw new NetError('no_such_peer', `${target} is not in this room`, { peer: target });
		void reason;
		this.leaveRoom(target, 'kicked');
		await this.oneWay(from, from);
	}

	async transferHost(from: PeerId, target: PeerId): Promise<void> {
		const room = this.roomOf(from);
		if (room.hostId !== from) throw new NetError('not_host', 'only the host may hand over');
		if (!room.members.includes(target)) throw new NetError('no_such_peer', `${target} is not in this room`, { peer: target });
		room.hostId = target;
		await this.broadcast(from, room, (l) => l._hostChanged(target));
	}

	//messaging=====================================================================

	send(from: PeerId, to: PeerId | 'all', ch: Channel, data: Uint8Array, mode: SendMode): void {
		const room = this.roomOf(from);
		const effective: SendMode = this.caps.unreliable ? mode : 'reliable';

		// The size limit follows the mode the *caller asked for*, not the one actually used.
		// On a reliable-only transport an "unreliable" send is quietly upgraded, and checking the
		// reliable limit (512 KB) would let a packet grow past what a single datagram can hold —
		// working perfectly here and dropping on Steam, which is the exact failure this whole
		// simulator exists to catch. A budget you can only exceed in production is no budget.
		const limit = mode === 'unreliable' ? this.caps.maxUnreliableBytes : this.caps.maxReliableBytes;
		if (data.byteLength > limit) {
			throw new NetError('msg_too_large', `${data.byteLength} bytes exceeds the ${mode} limit of ${limit}`);
		}

		const targets = to === 'all' ? room.members.filter((m) => m !== from) : [to];
		for (const t of targets) {
			if (!room.members.includes(t)) {
				this.peer(from).lobby._error({ code: 'no_such_peer', message: `${t} is not in this room`, peer: t, fatal: false });
				continue;
			}
			// Copied here, not at the call site: the interface promises callers may reuse one
			// scratch buffer every frame, and a delayed packet holding a live view of that buffer
			// would deliver whatever the sender wrote *next* — a bug that only shows up under lag.
			const copy = data.slice();
			this.impair.dispatch(from, t, effective, () => {
				this.peers.get(t)?.lobby._message({ from, ch, data: copy, mode: effective });
			});
		}
	}

	//views=========================================================================

	brief(room: HubRoom): RoomBrief {
		return {
			id: room.id,
			name: room.name,
			memberCount: room.members.length,
			maxMembers: room.maxMembers,
			data: { ...room.data },
		};
	}

	detail(room: HubRoom): RoomDetail {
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

	member(room: HubRoom, id: PeerId): MemberInfo {
		const p = this.peer(id);
		return { id, name: p.name, avatarUrl: p.avatarUrl, isHost: room.hostId === id, data: { ...p.data } };
	}

	//internals=====================================================================

	private peer(id: PeerId): HubPeer {
		const p = this.peers.get(id);
		if (!p) throw new NetError('not_ready', `unknown peer ${id}`, { peer: id, fatal: true });
		return p;
	}

	private roomOrThrow(id: RoomId): HubRoom {
		const r = this.rooms.get(id);
		if (!r) throw new NetError('room_gone', `no room ${id}`);
		return r;
	}

	private roomOf(from: PeerId): HubRoom {
		const p = this.peer(from);
		if (!p.roomId) throw new NetError('no_room', 'not in a room');
		return this.roomOrThrow(p.roomId);
	}

	private rtt(a: PeerId, b: PeerId): number {
		return this.impair.impairFor(a, b).latencyMs + this.impair.impairFor(b, a).latencyMs;
	}

	/**
	 * Push a fresh room snapshot to one peer, then run `extra` for the events that go with it.
	 * Always reliable and always ordered, so a later snapshot can never overtake an earlier one.
	 * A peer talking to itself has no network in between, so that link is instant.
	 */
	private notify(from: PeerId, to: PeerId, room: HubRoom, extra: (l: LoopbackLobby) => void): void {
		const deliver = () => {
			const lobby = this.peers.get(to)?.lobby;
			if (!lobby) return;
			lobby._roomSnapshot(this.rooms.has(room.id) ? this.detail(room) : null);
			extra(lobby);
		};
		if (from === to) this.clock.at(0, deliver);
		else this.impair.dispatch(from, to, 'reliable', deliver);
	}

	private notifySelf(from: PeerId, room: HubRoom): Promise<void> {
		return new Promise((resolve) => {
			this.notify(from, from, room, () => resolve());
		});
	}

	private async broadcast(from: PeerId, room: HubRoom, extra: (l: LoopbackLobby) => void): Promise<void> {
		for (const m of room.members) if (m !== from) this.notify(from, m, room, extra);
		await this.notifySelf(from, room);
		extra(this.peer(from).lobby);
	}

	private broadcastRoomData(from: PeerId, room: HubRoom): Promise<void> {
		const snapshot = { ...room.data };
		return this.broadcast(from, room, (l) => l._roomDataChanged(snapshot));
	}

	/** One one-way hop of the base link, for operations with no counterpart peer. */
	private oneWay(from: PeerId, to: PeerId): Promise<void> {
		return new Promise((resolve) => {
			this.impair.dispatch(from, to, 'reliable', resolve);
		});
	}

	/**
	 * Request out, answer back — what a query against a directory costs. `'hub'` is a stand-in
	 * peer id for the directory itself, so the configured link impairment applies to lookups too
	 * (a room list on a bad connection should feel slow, not instant).
	 */
	private async roundTrip(from: PeerId): Promise<void> {
		await this.oneWay(from, HUB);
		await this.oneWay(HUB, from);
	}
}

export type LoopbackHubOpts = {
	seed?: string;
	impair?: LinkImpair;
	/** Share a clock between hubs, or supply a manual one. */
	clock?: VirtualClock;
	autoClock?: boolean;
	maxMembers?: number;
	unreliable?: boolean;
	maxReliableBytes?: number;
	maxUnreliableBytes?: number;
	topology?: 'mesh' | 'relay';
};

type HubPeer = {
	id: PeerId;
	name: string;
	avatarUrl?: string;
	lobby: LoopbackLobby;
	roomId: RoomId | null;
	data: Record<string, string>;
};

type HubRoom = {
	id: RoomId;
	name: string;
	maxMembers: number;
	visibility: RoomVisibility;
	joinable: boolean;
	data: Record<string, string>;
	hostId: PeerId;
	/** Join order — index 0 is who inherits the room if the host leaves. */
	members: PeerId[];
};

/** Stand-in peer id for the room directory, so a lookup pays a link cost like everything else. */
const HUB = 'hub';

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
