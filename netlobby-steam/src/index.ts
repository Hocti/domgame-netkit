// The reusable Steam implementation of netlobby's transport contract. Steam FFI itself stays in
// the Electron main process (steam_api/node); this renderer-side adapter only maps JSON IPC
// snapshots/events to INetLobby. Web builds never import an SDK and simply cannot construct it.
import type {
	Channel,
	CreateRoomOpts,
	INetLobby,
	ListRoomsOpts,
	MemberInfo,
	NetCaps,
	NetEventName,
	NetEvents,
	Off,
	RoomBrief,
	RoomDetail,
	SendMode,
	SendTarget,
	SelfInfo,
} from '@domgame-netkit/netlobby';
import { NetError } from '@domgame-netkit/netlobby';
import {
	steamNetBridge,
	type SteamNetEvent,
	type SteamNetMember,
	type SteamNetRoom,
	type SteamNetRoomBrief,
} from 'steam_api';

const CAPS: NetCaps = {
	listRooms: true,
	roomMetadata: true,
	invite: true,
	// Steamworks itself has no kick-lobby-member call. A host can close the lobby to joins or
	// transfer ownership, but pretending that is kick would leave the other peer connected.
	kick: false,
	// A Steam lobby has no join password and no ban list of its own. The game keeps both in lobby
	// data and checks them in the client — a lock on an honest client only (see `NetCaps`).
	passwords: false,
	bans: false,
	transferHost: true,
	hostAutoMigrate: true,
	unreliable: true,
	// steam_api owns one byte for the channel because ISteamNetworkingSockets (unlike Messages)
	// exposes no nChannel send argument in steamworks-ffi-node 0.10.4.
	maxReliableBytes: 1199,
	maxUnreliableBytes: 1199,
	nativeRtt: true,
	maxMembers: 8,
	topology: 'mesh',
};

function asError(err: unknown): NetError {
	return err instanceof NetError ? err : new NetError('transport', err instanceof Error ? err.message : String(err));
}

function member(m: SteamNetMember): MemberInfo {
	return { id: m.id, name: m.name, isHost: m.isHost, data: m.data };
}

function room(room: SteamNetRoom): RoomDetail {
	return {
		id: room.id,
		name: room.name,
		maxMembers: room.maxMembers,
		data: room.data,
		members: room.members.map(member),
		hostId: room.hostId,
		joinable: room.joinable,
		locked: false,
	};
}

function brief(value: SteamNetRoomBrief): RoomBrief {
	return {
		id: value.id,
		name: value.name,
		memberCount: value.memberCount,
		maxMembers: value.maxMembers,
		joinable: value.joinable,
		locked: false,
		data: value.data,
	};
}

function matches(value: RoomBrief, opts?: ListRoomsOpts): boolean {
	for (const filter of opts?.filters ?? []) {
		const actual = value.data[filter.key] ?? '';
		const cmp = filter.cmp ?? 'eq';
		if (cmp === 'eq' && actual !== filter.value) return false;
		if (cmp === 'ne' && actual === filter.value) return false;
		if (cmp === 'lt' && !(Number(actual) < Number(filter.value))) return false;
		if (cmp === 'gt' && !(Number(actual) > Number(filter.value))) return false;
	}
	return true;
}

/** What a game tells the Steam adapter about itself. */
export type SteamLobbyOptions = {
	/**
	 * The game's own lobby tag — e.g. `'my-game-v3'`, bumped whenever its wire format changes.
	 * Lobbies are created carrying it and only lobbies carrying it are listed, so two games (or
	 * two incompatible builds of one) sharing an appid never see each other. Omitted, steam_api's
	 * neutral default applies, which only keeps unrelated apps' lobbies out.
	 */
	protocol?: string;
};

/** A live Steam lobby. Construct only through {@link createSteamLobby}. */
export class SteamLobby implements INetLobby {
	readonly caps = CAPS;
	private selfInfo: SelfInfo | null = null;
	private liveRoom: RoomDetail | null = null;
	private readonly listeners = new Map<NetEventName, Set<(event: never) => void>>();
	private offBridge: (() => void) | undefined;

	constructor(private readonly options: SteamLobbyOptions = {}) {}

	get self(): SelfInfo | null {
		return this.selfInfo;
	}

	get room(): RoomDetail | null {
		return this.liveRoom;
	}

	async init(): Promise<SelfInfo> {
		const bridge = steamNetBridge();
		if (!bridge) throw new NetError('not_ready', 'Steam networking is unavailable.');
		this.offBridge ??= bridge.onEvent((event) => this.fromSteam(event));
		try {
			this.selfInfo = await bridge.init();
			return this.selfInfo;
		} catch (err) {
			throw asError(err);
		}
	}

	dispose(): void {
		this.offBridge?.();
		this.offBridge = undefined;
		// The main-process service owns native lifetime; leaving asynchronously is best effort.
		void steamNetBridge()
			?.leaveRoom()
			.catch(() => {});
		this.setRoom(null);
		this.selfInfo = null;
		this.listeners.clear();
	}

	async listRooms(opts?: ListRoomsOpts): Promise<RoomBrief[]> {
		try {
			const values = (await this.bridge().listRooms({ protocol: this.options.protocol }))
				.map(brief)
				.filter((value) => matches(value, opts));
			return opts?.max === undefined ? values : values.slice(0, Math.max(0, opts.max));
		} catch (err) {
			throw asError(err);
		}
	}

	async getRoomDetail(id: string): Promise<RoomDetail> {
		try {
			return room(await this.bridge().getRoom(id));
		} catch (err) {
			throw asError(err);
		}
	}

	async createRoom(opts: CreateRoomOpts): Promise<RoomDetail> {
		// Refused rather than dropped: a room opened without the lock its host asked for is open to
		// everyone while the host believes it is closed. `caps.passwords` is false, so a game that
		// wants a lock here keeps it in lobby data and checks it itself.
		if (opts.password) throw new NetError('unsupported', 'a Steam lobby does not check room passwords');
		try {
			const value = await this.bridge().createRoom({
				name: opts.name,
				maxMembers: opts.maxMembers,
				visibility: opts.visibility ?? 'public',
				data: opts.data ?? {},
				protocol: this.options.protocol,
			});
			const next = room(value);
			this.setRoom(next);
			return next;
		} catch (err) {
			throw asError(err);
		}
	}

	async joinRoom(id: string): Promise<RoomDetail> {
		try {
			const next = room(await this.bridge().joinRoom(id));
			this.setRoom(next);
			return next;
		} catch (err) {
			throw asError(err);
		}
	}

	async leaveRoom(): Promise<void> {
		try {
			await this.bridge().leaveRoom();
			this.setRoom(null);
		} catch (err) {
			throw asError(err);
		}
	}

	async setRoomData(patch: Record<string, string | null>): Promise<void> {
		try {
			await this.bridge().setRoomData(patch);
		} catch (err) {
			throw asError(err);
		}
	}

	async setSelfData(patch: Record<string, string | null>): Promise<void> {
		try {
			await this.bridge().setSelfData(patch);
		} catch (err) {
			throw asError(err);
		}
	}

	async setJoinable(joinable: boolean): Promise<void> {
		try {
			await this.bridge().setJoinable(joinable);
		} catch (err) {
			throw asError(err);
		}
	}

	async kick(_id: string, _reason?: string): Promise<void> {
		throw new NetError('unsupported', 'Steam lobbies do not support kicking a member through this transport.');
	}

	async transferHost(id: string): Promise<void> {
		try {
			await this.bridge().transferHost(id);
		} catch (err) {
			throw asError(err);
		}
	}

	send(to: SendTarget, ch: Channel, data: Uint8Array, mode: SendMode): void {
		// The bridge copies `number[]` across IPC. The caller may immediately reuse its scratch
		// packet just as INetLobby promises it may.
		void this.bridge()
			.send(to, ch, [...data], mode)
			.catch((err) => this.emit('error', asError(err).toInfo()));
	}

	async invite(to?: string): Promise<string | null> {
		try {
			return await this.bridge().invite(to);
		} catch (err) {
			throw asError(err);
		}
	}

	/** Steam's pending invite queue survives the gap before the renderer is ready. */
	async takeJoinRequest(): Promise<string | null> {
		try {
			return await this.bridge().takeJoinRequest();
		} catch (err) {
			throw asError(err);
		}
	}

	on<K extends NetEventName>(event: K, cb: (payload: NetEvents[K]) => void): Off {
		const set = this.listeners.get(event) ?? new Set();
		set.add(cb as (event: never) => void);
		this.listeners.set(event, set);
		return () => set.delete(cb as (event: never) => void);
	}

	private bridge() {
		const bridge = steamNetBridge();
		if (!bridge) throw new NetError('not_ready', 'Steam networking is unavailable.');
		return bridge;
	}

	private emit<K extends NetEventName>(event: K, payload: NetEvents[K]): void {
		for (const cb of this.listeners.get(event) ?? []) (cb as (value: NetEvents[K]) => void)(payload);
	}

	private fromSteam(event: SteamNetEvent): void {
		if (event.type === 'room') this.setRoom(event.room ? room(event.room) : null);
		else if (event.type === 'message')
			this.emit('message', {
				from: event.from,
				ch: event.ch,
				data: new Uint8Array(event.data),
				mode: event.mode,
			});
		else if (event.type === 'peer') this.emit('peerState', event);
		else if (event.type === 'joinRequested') {
			// transport.ts listens on the same bridge and owns the cross-screen direct-join flow.
		} else this.emit('error', { code: 'transport', message: event.message, peer: event.peer, fatal: event.fatal });
	}

	private setRoom(next: RoomDetail | null): void {
		const previous = this.liveRoom;
		this.liveRoom = next;
		if (!previous && next) {
			for (const value of next.members) this.emit('memberJoin', value);
			this.emit('roomDataChanged', next.data);
			return;
		}
		if (previous && !next) {
			this.emit('roomClosed', { reason: 'quit' });
			return;
		}
		if (!previous || !next) return;
		if (previous.hostId !== next.hostId) this.emit('hostChanged', { id: next.hostId });
		if (JSON.stringify(previous.data) !== JSON.stringify(next.data)) this.emit('roomDataChanged', next.data);
		const oldMembers = new Map(previous.members.map((value) => [value.id, value]));
		const newMembers = new Map(next.members.map((value) => [value.id, value]));
		for (const [id, value] of newMembers) {
			const old = oldMembers.get(id);
			if (!old) this.emit('memberJoin', value);
			else if (
				JSON.stringify(old.data) !== JSON.stringify(value.data) ||
				old.name !== value.name ||
				old.isHost !== value.isHost
			)
				this.emit('memberDataChanged', value);
		}
		for (const id of oldMembers.keys()) if (!newMembers.has(id)) this.emit('memberLeave', { id, reason: 'quit' });
	}
}

/** `undefined` outside a live Steam shell; used by transport.ts to hide that impossible row. */
export function createSteamLobby(options: SteamLobbyOptions = {}): SteamLobby | undefined {
	return steamNetBridge() ? new SteamLobby(options) : undefined;
}
