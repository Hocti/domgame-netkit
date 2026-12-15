import { VirtualClock } from '../clock';
import { Impairer, PERFECT, type LinkImpair } from '../impair';
import { Rng } from '../rng';
import { RoomDirectory, type Notice } from '../rooms';
import {
	NetError,
	type Channel,
	type CreateRoomOpts,
	type JoinRoomOpts,
	type KickOpts,
	type LeaveReason,
	type ListRoomsOpts,
	type NetCaps,
	type PeerId,
	type RoomBrief,
	type RoomDetail,
	type RoomId,
	type SendMode,
} from '../types';
import type { S2CEvent } from '../ws/protocol';
import { LoopbackLobby } from './lobby';

/**
 * Several {@link LoopbackLobby} peers in one process, over a virtual clock and a simulated
 * network. From the game's point of view they are separate machines.
 *
 * This is what the conformance suite and every rollback test run against. It exists so that
 * "four players, 150 ms, 5% loss, one freezes at frame 900" is a unit test finishing in
 * milliseconds with the same answer every time, instead of three browsers and a stopwatch.
 *
 * The room rules themselves are **not** here — they live in {@link RoomDirectory}, shared with
 * the WebSocket server, so the two transports cannot drift apart on who is host, who sees what,
 * and in what order. This class only decides *when* each notice arrives.
 */
export class LoopbackHub {
	readonly clock: VirtualClock;
	readonly rng: Rng;
	readonly impair: Impairer;
	readonly caps: NetCaps;

	private readonly dir: RoomDirectory;
	private readonly lobbies = new Map<PeerId, LoopbackLobby>();
	private nextPeer = 1;

	constructor(opts: LoopbackHubOpts = {}) {
		this.clock = opts.clock ?? new VirtualClock({ auto: opts.autoClock ?? true });
		this.rng = new Rng(opts.seed ?? 'netlobby');
		this.impair = new Impairer(this.clock, this.rng, opts.impair ?? PERFECT);
		this.dir = new RoomDirectory({ maxMembers: opts.maxMembers ?? 4 });
		this.caps = {
			listRooms: true,
			roomMetadata: true,
			invite: true,
			kick: true,
			// Switchable so a game's fallback for a transport that cannot hold a password or a ban
			// (Steam's lobbies) runs in a unit test, same idea as `unreliable` below.
			passwords: opts.passwords ?? true,
			bans: opts.bans ?? true,
			transferHost: true,
			hostAutoMigrate: true,
			// Switchable so the "transport has no unreliable channel" fallback — the one a plain
			// WebSocket server forces — gets exercised without needing a WebSocket server.
			unreliable: opts.unreliable ?? true,
			// Steam's own limit for SendType.Reliable, so the two adapters refuse the same things.
			maxReliableBytes: opts.maxReliableBytes ?? 1024 * 1024,
			// Not a made-up number either: 1200 bytes is Steam's own unreliable-send limit, and
			// enforcing it here is why a packet too big for Steam fails in a unit test instead of
			// in someone's living room.
			maxUnreliableBytes: opts.maxUnreliableBytes ?? 1200,
			nativeRtt: true,
			maxMembers: opts.maxMembers ?? 4,
			topology: opts.topology ?? 'mesh',
		};
	}

	/**
	 * Add a machine to this world. Every call is a new connection with a new id; pass the same
	 * `identity` twice to model one person reconnecting — what a ban (`caps.bans`) is keyed on,
	 * exactly as `WsLobbyOpts.identityToken` is on the WebSocket server.
	 */
	createPeer(opts: { name: string; avatarUrl?: string; identity?: string } = { name: 'player' }): LoopbackLobby {
		const id = `peer-${this.nextPeer++}`;
		const lobby = new LoopbackLobby(this, id, opts.name, opts.avatarUrl);
		this.lobbies.set(id, lobby);
		this.dir.addPeer(id, opts.name, opts.avatarUrl, opts.identity);
		return lobby;
	}

	peerIds(): PeerId[] {
		return this.dir.peerIds();
	}

	roomIds(): RoomId[] {
		return this.dir.roomIds();
	}

	//lifecycle=====================================================================

	detach(id: PeerId): void {
		const notices = this.dir.removePeer(id, 'quit');
		this.lobbies.delete(id);
		void this.deliver(id, notices);
		this.impair.forget(id);
	}

	/** Drop the whole world. Safe to call twice. */
	dispose(): void {
		for (const l of [...this.lobbies.values()]) l.dispose();
		this.lobbies.clear();
		this.clock.stop();
	}

	//rooms=========================================================================

	async listRooms(from: PeerId, opts: ListRoomsOpts = {}): Promise<RoomBrief[]> {
		this.assertPeer(from);
		await this.roundTrip(from);
		return this.dir.list(opts);
	}

	async getRoomDetail(from: PeerId, id: RoomId): Promise<RoomDetail> {
		this.assertPeer(from);
		await this.roundTrip(from);
		return this.dir.detail(id);
	}

	async createRoom(from: PeerId, opts: CreateRoomOpts): Promise<RoomDetail> {
		// Refused rather than dropped: a room created without the lock its host asked for is open
		// to everyone while the host believes it is closed — the one outcome worse than an error.
		if (opts.password && !this.caps.passwords) {
			throw new NetError('unsupported', 'this transport does not check room passwords');
		}
		const { room, notices } = this.dir.create(from, opts);
		await this.deliver(from, notices);
		return room;
	}

	async joinRoom(from: PeerId, id: RoomId, opts: JoinRoomOpts = {}): Promise<RoomDetail> {
		const { room, notices } = this.dir.join(from, id, opts.password);
		await this.deliver(from, notices);
		return room;
	}

	leaveRoom(from: PeerId, reason: LeaveReason = 'quit'): Promise<void> {
		return this.deliver(from, this.dir.leave(from, reason));
	}

	//shared state==================================================================

	setRoomData(from: PeerId, patch: Record<string, string | null>): Promise<void> {
		return this.deliver(from, this.dir.setRoomData(from, patch));
	}

	setSelfData(from: PeerId, patch: Record<string, string | null>): Promise<void> {
		return this.deliver(from, this.dir.setSelfData(from, patch));
	}

	setJoinable(from: PeerId, v: boolean): Promise<void> {
		return this.deliver(from, this.dir.setJoinable(from, v));
	}

	//administration================================================================

	kick(from: PeerId, target: PeerId, reason?: string, opts: KickOpts = {}): Promise<void> {
		void reason;
		return this.deliver(from, this.dir.kick(from, target, this.caps.bans && opts.ban === true));
	}

	transferHost(from: PeerId, target: PeerId): Promise<void> {
		return this.deliver(from, this.dir.transferHost(from, target));
	}

	//messaging=====================================================================

	send(from: PeerId, to: PeerId | 'all', ch: Channel, data: Uint8Array, mode: SendMode): void {
		this.assertPeer(from);
		const effective: SendMode = this.caps.unreliable ? mode : 'reliable';

		// The size limit follows the mode the *caller asked for*, not the one actually used. On a
		// reliable-only transport an "unreliable" send is quietly upgraded, and checking the
		// reliable limit would let a packet grow past what one datagram can hold — working
		// perfectly here and dropping on Steam, which is the exact failure this simulator exists
		// to catch. A budget you can only exceed in production is no budget.
		const limit = mode === 'unreliable' ? this.caps.maxUnreliableBytes : this.caps.maxReliableBytes;
		if (data.byteLength > limit) {
			throw new NetError('msg_too_large', `${data.byteLength} bytes exceeds the ${mode} limit of ${limit}`);
		}

		const targets = to === 'all' ? this.dir.othersInRoom(from) : [to];
		for (const t of targets) {
			if (!this.dir.isTogether(from, t)) {
				this.lobbies
					.get(from)
					?._error({ code: 'no_such_peer', message: `${t} is not in this room`, peer: t, fatal: false });
				continue;
			}
			// Copied here, not at the call site: the interface promises callers may reuse one
			// scratch buffer every frame, and a delayed packet holding a live view of that buffer
			// would deliver whatever the sender wrote *next* — a bug only visible under lag.
			const copy = data.slice();
			this.impair.dispatch(from, t, effective, () => {
				this.lobbies.get(t)?._message({ from, ch, data: copy, mode: effective });
			});
		}
	}

	//delivery======================================================================

	/**
	 * Send each notice down its own link and resolve once the *actor's* own copy has landed.
	 *
	 * Resolving on the actor's notice rather than immediately is what makes `await createRoom()`
	 * mean "my view is up to date", which every caller assumes. A peer talking to itself has no
	 * network in between, so that link is instant.
	 */
	private deliver(from: PeerId, notices: readonly Notice[]): Promise<void> {
		return new Promise((resolve) => {
			let sawSelf = false;
			for (const n of notices) {
				const events = n.events.map((e) => this.withRtt(n.to, e));
				const run = (): void => {
					this.lobbies.get(n.to)?._apply(n.room, events);
					if (n.to === from) resolve();
				};
				if (n.to === from) {
					sawSelf = true;
					this.clock.at(0, run);
				} else {
					this.impair.dispatch(from, n.to, 'reliable', run);
				}
			}
			if (!sawSelf) this.clock.at(0, resolve);
		});
	}

	/** The directory has no idea what a link costs; this hub does, so it fills the number in. */
	private withRtt(to: PeerId, e: S2CEvent): S2CEvent {
		if (e.ev !== 'peerState' || e.state === 'lost') return e;
		return { ...e, rttMs: this.impair.impairFor(to, e.id).latencyMs + this.impair.impairFor(e.id, to).latencyMs };
	}

	private assertPeer(from: PeerId): void {
		if (!this.dir.hasPeer(from))
			throw new NetError('not_ready', `unknown peer ${from}`, { peer: from, fatal: true });
	}

	/**
	 * Request out, answer back — what a query against a directory costs. `HUB` is a stand-in peer
	 * id for the directory itself, so the configured impairment applies to lookups too (a room
	 * list on a bad connection should feel slow, not instant).
	 */
	private async roundTrip(from: PeerId): Promise<void> {
		await new Promise<void>((r) => this.impair.dispatch(from, HUB, 'reliable', r));
		await new Promise<void>((r) => this.impair.dispatch(HUB, from, 'reliable', r));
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
	/** `caps.passwords`. Default true; false behaves like a Steam lobby (no join password). */
	passwords?: boolean;
	/** `caps.bans`. Default true; false behaves like a Steam lobby (a kick lasts one connection). */
	bans?: boolean;
};

const HUB = 'hub';
