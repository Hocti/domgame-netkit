import { BaseLobby } from '../baseLobby';
import {
	NetError,
	type Channel,
	type CreateRoomOpts,
	type INetLobby,
	type JoinRoomOpts,
	type KickOpts,
	type ListRoomsOpts,
	type NetCaps,
	type NetErrorInfo,
	type NetMessage,
	type PeerId,
	type RoomBrief,
	type RoomDetail,
	type RoomId,
	type SelfInfo,
	type SendMode,
	type SendTarget,
} from '../types';
import type { S2CEvent } from '../ws/protocol';
import type { LoopbackHub } from './hub';

/**
 * One machine's view of a {@link LoopbackHub} world. Everything public is the plain
 * {@link INetLobby} contract; the `_`-prefixed methods are how the hub pushes state in.
 */
export class LoopbackLobby extends BaseLobby implements INetLobby {
	readonly id: PeerId;
	private readonly hub: LoopbackHub;
	private readonly name: string;
	private readonly avatarUrl?: string;

	// Plain assignments, not parameter properties — see the note in server/wsframe.ts.
	constructor(hub: LoopbackHub, id: PeerId, name: string, avatarUrl?: string) {
		super();
		this.hub = hub;
		this.id = id;
		this.name = name;
		this.avatarUrl = avatarUrl;
	}

	get caps(): NetCaps {
		return this.hub.caps;
	}

	async init(): Promise<SelfInfo> {
		this.assertLive();
		this._self = { id: this.id, name: this.name, avatarUrl: this.avatarUrl };
		return this._self;
	}

	dispose(): void {
		if (this.disposed) return;
		this.hub.detach(this.id);
		this.teardown();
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

	joinRoom(id: RoomId, opts?: JoinRoomOpts): Promise<RoomDetail> {
		return this.guard(() => this.hub.joinRoom(this.id, id, opts));
	}

	leaveRoom(): Promise<void> {
		return this.guard(() => this.hub.leaveRoom(this.id));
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

	kick(id: PeerId, reason?: string, opts?: KickOpts): Promise<void> {
		return this.guard(() => this.hub.kick(this.id, id, reason, opts));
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
			this.emitError(
				e instanceof NetError ? e.toInfo() : { code: 'transport', message: String(e), fatal: false }
			);
		}
	}

	async invite(): Promise<string | null> {
		this.assertLive();
		// No overlay to open, so hand back something a human can paste. Steam returns null here
		// because it has already shown its own invite UI.
		return this._room?.id ?? null;
	}

	//hub-facing (not part of INetLobby)============================================

	_apply(room: RoomDetail | null | undefined, events: readonly S2CEvent[]): void {
		this.apply(room, events);
	}

	_message(m: NetMessage): void {
		this.emitMessage(m);
	}

	_error(info: NetErrorInfo): void {
		this.emitError(info);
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
