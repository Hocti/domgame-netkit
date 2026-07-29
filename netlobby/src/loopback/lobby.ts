import { Emitter } from '../emitter';
import {
	NetError,
	type Channel,
	type CreateRoomOpts,
	type INetLobby,
	type LeaveReason,
	type ListRoomsOpts,
	type MemberInfo,
	type NetCaps,
	type NetErrorInfo,
	type NetEventName,
	type NetEvents,
	type NetMessage,
	type Off,
	type PeerId,
	type PeerState,
	type RoomBrief,
	type RoomDetail,
	type RoomId,
	type SelfInfo,
	type SendMode,
	type SendTarget,
} from '../types';
import type { LoopbackHub } from './hub';

/**
 * One machine's view of a {@link LoopbackHub} world. Everything public here is the plain
 * {@link INetLobby} contract; the `_`-prefixed methods are how the hub pushes state in and are
 * not part of the interface.
 *
 * Ordering guarantee worth relying on in tests: the room snapshot is applied *before* the events
 * that describe the change, so inside a `memberJoin` handler `lobby.room` already contains the
 * new member. A real transport has to offer the same, or every UI ends up re-querying.
 */
export class LoopbackLobby implements INetLobby {
	private readonly ev = new Emitter<NetEvents>();
	private _self: SelfInfo | null = null;
	private _room: RoomDetail | null = null;
	private disposed = false;

	constructor(
		private readonly hub: LoopbackHub,
		readonly id: PeerId,
		private readonly name: string,
		private readonly avatarUrl?: string
	) {}

	get caps(): NetCaps {
		return this.hub.caps;
	}

	get self(): SelfInfo | null {
		return this._self;
	}

	get room(): RoomDetail | null {
		return this._room;
	}

	async init(): Promise<SelfInfo> {
		this.assertLive();
		this._self = { id: this.id, name: this.name, avatarUrl: this.avatarUrl };
		return this._self;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.hub.detach(this.id);
		this._room = null;
		this._self = null;
		this.ev.clear();
	}

	//rooms=========================================================================

	listRooms(opts?: ListRoomsOpts): Promise<RoomBrief[]> {
		return this.guard(() => this.hub.listRooms(this.id, opts));
	}

	getRoomDetail(id: RoomId): Promise<RoomDetail> {
		return this.guard(() => this.hub.getRoomDetail(this.id, id));
	}

	createRoom(opts: CreateRoomOpts): Promise<RoomDetail> {
		return this.guard(() => this.hub.createRoom(this.id, opts));
	}

	joinRoom(id: RoomId): Promise<RoomDetail> {
		return this.guard(() => this.hub.joinRoom(this.id, id));
	}

	async leaveRoom(): Promise<void> {
		this.assertLive();
		this.hub.leaveRoom(this.id, 'quit');
	}

	//shared state==================================================================

	setRoomData(patch: Record<string, string | null>): Promise<void> {
		return this.guard(() => this.hub.setRoomData(this.id, patch));
	}

	setSelfData(patch: Record<string, string | null>): Promise<void> {
		return this.guard(() => this.hub.setSelfData(this.id, patch));
	}

	setJoinable(v: boolean): Promise<void> {
		return this.guard(() => this.hub.setJoinable(this.id, v));
	}

	//administration================================================================

	kick(id: PeerId, reason?: string): Promise<void> {
		return this.guard(() => this.hub.kick(this.id, id, reason));
	}

	transferHost(id: PeerId): Promise<void> {
		return this.guard(() => this.hub.transferHost(this.id, id));
	}

	//messaging=====================================================================

	send(to: SendTarget, ch: Channel, data: Uint8Array, mode: SendMode): void {
		if (this.disposed) return;
		try {
			this.hub.send(this.id, to, ch, data, mode);
		} catch (e) {
			// Documented contract: `send` is fire-and-forget, so a failure is an `error` event
			// rather than an exception nobody is positioned to catch on a 60 Hz code path.
			this._error(e instanceof NetError ? e.toInfo() : { code: 'transport', message: String(e), fatal: false });
		}
	}

	async invite(): Promise<string | null> {
		this.assertLive();
		// No overlay to open, so hand back something a human can paste. Steam returns null here
		// because it has already shown its own invite UI.
		return this._room?.id ?? null;
	}

	on<K extends NetEventName>(ev: K, cb: (payload: NetEvents[K]) => void): Off {
		return this.ev.on(ev, cb);
	}

	//hub-facing (not part of INetLobby)============================================

	_roomSnapshot(room: RoomDetail | null): void {
		if (this.disposed) return;
		this._room = room;
	}

	_message(m: NetMessage): void {
		if (!this.disposed) this.ev.emit('message', m);
	}

	_memberJoin(m: MemberInfo): void {
		if (!this.disposed) this.ev.emit('memberJoin', m);
	}

	_memberLeave(id: PeerId, reason: LeaveReason): void {
		if (!this.disposed) this.ev.emit('memberLeave', { id, reason });
	}

	_roomDataChanged(data: Readonly<Record<string, string>>): void {
		if (!this.disposed) this.ev.emit('roomDataChanged', data);
	}

	_memberDataChanged(m: MemberInfo): void {
		if (!this.disposed) this.ev.emit('memberDataChanged', m);
	}

	_hostChanged(id: PeerId): void {
		if (!this.disposed) this.ev.emit('hostChanged', { id });
	}

	_peerState(id: PeerId, state: PeerState, rttMs?: number): void {
		if (!this.disposed) this.ev.emit('peerState', { id, state, rttMs });
	}

	_roomClosed(reason: LeaveReason): void {
		if (!this.disposed) this.ev.emit('roomClosed', { reason });
	}

	_error(info: NetErrorInfo): void {
		if (!this.disposed) this.ev.emit('error', info);
	}

	//internals=====================================================================

	private assertLive(): void {
		if (this.disposed) throw new NetError('not_ready', 'lobby disposed', { fatal: true });
	}

	/** Turns a synchronous throw from the hub into a rejected promise, so every failure path
	 * reaches callers the same way — `await` or `.catch`, never a mix. */
	private async guard<T>(fn: () => Promise<T>): Promise<T> {
		this.assertLive();
		return fn();
	}
}
