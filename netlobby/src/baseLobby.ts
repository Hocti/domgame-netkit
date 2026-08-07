import { Emitter } from './emitter';
import type { NetErrorInfo, NetEventName, NetEvents, Off, RoomDetail, SelfInfo } from './types';
import type { S2CEvent } from './ws/protocol';

/**
 * The half of an adapter that has nothing to do with transport: hold the current view, emit
 * events, and honour the ordering rule.
 *
 * That rule is the reason this is shared rather than written twice — **the room snapshot is
 * applied before the events describing the change**, so inside a `memberJoin` handler `room`
 * already contains the joiner. It is easy to state and easy to get subtly wrong in each adapter
 * independently, and a UI built against one adapter's ordering would then misbehave on another.
 */
export abstract class BaseLobby {
	protected readonly ev = new Emitter<NetEvents>();
	protected _self: SelfInfo | null = null;
	protected _room: RoomDetail | null = null;
	protected disposed = false;

	get self(): SelfInfo | null {
		return this._self;
	}

	get room(): RoomDetail | null {
		return this._room;
	}

	on<K extends NetEventName>(ev: K, cb: (payload: NetEvents[K]) => void): Off {
		return this.ev.on(ev, cb);
	}

	/** Snapshot first, then the events — see the class comment. */
	protected apply(room: RoomDetail | null | undefined, events: readonly S2CEvent[]): void {
		if (this.disposed) return;
		if (room !== undefined) this._room = room;
		for (const e of events) this.applyEvent(e);
	}

	protected applyEvent(e: S2CEvent): void {
		if (this.disposed) return;
		switch (e.ev) {
			case 'memberJoin':
				return this.ev.emit('memberJoin', e.member);
			case 'memberLeave':
				return this.ev.emit('memberLeave', { id: e.id, reason: e.reason });
			case 'roomDataChanged':
				return this.ev.emit('roomDataChanged', e.data);
			case 'memberDataChanged':
				return this.ev.emit('memberDataChanged', e.member);
			case 'hostChanged':
				return this.ev.emit('hostChanged', { id: e.id });
			case 'peerState':
				return this.ev.emit('peerState', { id: e.id, state: e.state, rttMs: e.rttMs });
			case 'roomClosed':
				return this.ev.emit('roomClosed', { reason: e.reason });
		}
	}

	protected emitMessage(m: NetEvents['message']): void {
		if (!this.disposed) this.ev.emit('message', m);
	}

	protected emitError(info: NetErrorInfo): void {
		if (!this.disposed) this.ev.emit('error', info);
	}

	protected teardown(): void {
		this.disposed = true;
		this._room = null;
		this._self = null;
		this.ev.clear();
	}
}
