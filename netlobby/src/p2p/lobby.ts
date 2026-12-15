import { BaseLobby } from '../baseLobby.ts';
import { ServerHub } from '../hub/hub.ts';
import { matchFilter, type RoomSnapshot } from '../rooms.ts';
import { RtcMesh, type RtcFactory } from '../rtc/mesh.ts';
import {
	NetError,
	type Channel,
	type CreateRoomOpts,
	type INetLobby,
	type JoinRoomOpts,
	type KickOpts,
	type ListRoomsOpts,
	type NetCaps,
	type NetErrorCode,
	type NetEventName,
	type NetEvents,
	type Off,
	type PeerId,
	type RoomBrief,
	type RoomDetail,
	type RoomId,
	type SelfInfo,
	type SendMode,
	type SendTarget,
} from '../types.ts';
import { WsLobby, type LobbySocket } from '../ws/lobby.ts';
import { Handover } from './handover.ts';
import { candidateLines, decodeInvite, encodeInvite, fromSdp, gameTag, toSdp, type Invite } from './invite.ts';
import { gathered, LOBBY_CHANNEL, type GuestLink } from './link.ts';
import { channelAsHubSocket, channelAsLobbySocket, socketPair } from './sockets.ts';

/** What a rendezvous says about a listed room. */
export type RendezvousRoomInfo = {
	name: string;
	hostName: string;
	players: number;
	maxPlayers: number;
	joinable: boolean;
	locked: boolean;
	data: Record<string, string>;
};

export type RendezvousOffer = { id: string; name: string; sdp: string };
export type RendezvousAnswer = { sdp: string } | { refused: string };

/**
 * The only server a {@link P2pLobby} needs: somewhere to list a room, and to pass one WebRTC
 * offer and its answer between a player and a host that cannot reach each other yet. It carries
 * no game traffic and holds no connection open, so plain HTTP on a request-scoped platform is
 * enough — `netsignal`'s `SignalClient` is this shape.
 *
 * A rejected `join` may carry a `code`: `room_gone`, `refused` (with the host's reason as the
 * message) and `timeout` are understood; anything else is reported as a transport failure.
 */
export interface Rendezvous {
	list(signal?: AbortSignal): Promise<(RendezvousRoomInfo & { id: string })[]>;
	host(
		room: RendezvousRoomInfo,
		handlers: {
			onOffer(offer: RendezvousOffer): Promise<RendezvousAnswer>;
			onError?(err: Error): void;
		}
	): Promise<{ readonly id: string; update(room: RendezvousRoomInfo): void; close(): Promise<void> }>;
	join(id: string, sdp: string, opts?: { name?: string; signal?: AbortSignal }): Promise<string>;
}

export type P2pLobbyOpts = {
	name: string;
	avatarUrl?: string;
	/** Who this player is for a ban — see `WsLobbyOpts.identityToken`. */
	identityToken?: string;
	/**
	 * Absent: rooms are listed nowhere, and the only way into one is an invite passed along by hand
	 * ({@link P2pLobby.createInvite}).
	 */
	rendezvous?: Rendezvous;
	/** The game and version an invite is for. A lobby refuses an invite made under another one. */
	game?: string;
	/**
	 * STUN lets two players behind ordinary home routers find a direct path. Without TURN, a
	 * player behind a symmetric NAT cannot reach a host at all — there is no relay to fall back on.
	 * A function is read for every connection, so a relay set in the meantime is used by the next.
	 */
	iceServers?: readonly RTCIceServer[] | (() => readonly RTCIceServer[]);
	/** The largest room this machine will host. Default 8. */
	maxMembers?: number;
	/** How long a direct connection may take to open. Default 15 s. */
	connectTimeoutMs?: number;
	/** How long a guest waits for the host to be handed its reply to an invite. Default 20 min. */
	inviteTimeoutMs?: number;
	/** How long to collect network candidates before sending what there is. Default 3 s. */
	gatherTimeoutMs?: number;
	/**
	 * How long a connection may stay `disconnected` before it is treated as gone. Default 4 s. The
	 * browser itself takes half a minute to call it `failed`, which is far too long to leave a
	 * player in a room whose host has vanished.
	 */
	disconnectGraceMs?: number;
	/** Room data worth listing. Default: values of at most 256 characters, 32 keys. */
	listedData?: (data: Readonly<Record<string, string>>) => Record<string, string>;
	/** Test seam: build peer connections some other way. */
	factory?: RtcFactory;
};

/** One guest's way into a room, to be sent to them by hand. */
export type OpenInvite = { readonly code: string; cancel(): void };

/** A guest's half of an invite: the code the host needs back, and the room once it has it. */
export type InviteAnswer = {
	readonly code: string;
	readonly hostName: string;
	readonly joined: Promise<RoomDetail>;
};

/** How many unanswered invites a room keeps; the oldest goes first. */
const MAX_INVITES = 16;
/** How often a waiting guest sends to the host's addresses again. See {@link P2pLobby.answerInvite}. */
const KNOCK_MS = 10_000;
/** How long after a handover the members have to come over to the new host. */
const MOVE_MS = 8_000;

type Hosting = Awaited<ReturnType<Rendezvous['host']>>;

const EVENTS: NetEventName[] = [
	'message',
	'memberJoin',
	'memberLeave',
	'roomDataChanged',
	'memberDataChanged',
	'hostChanged',
	'peerState',
	'roomClosed',
	'error',
];

/**
 * {@link INetLobby} with no game server: **the host's own page is the room server**, and every
 * other player holds a WebRTC data channel to it.
 *
 * Creating a room starts a {@link ServerHub} in this page and lists the room on a
 * {@link Rendezvous}. Joining leaves an offer there, takes the host's answer, and from then on
 * speaks the ordinary lobby protocol to the host's hub over the channel — the same room rules,
 * passwords, bans and member data as the WebSocket relay, because it is the same code. Players
 * also try a direct fast lane to each other; a pair that cannot have one is relayed by the host.
 *
 * The {@link Rendezvous} can be done without: an invite ({@link createInvite}) is the host's half of
 * the WebRTC handshake as text, the guest's reply ({@link answerInvite}) is the other half, and the
 * players carry both to each other themselves. One invite admits one guest.
 *
 * What follows from the host being the server: the room ends when the host leaves
 * (`roomClosed`, reason `hostClosed`). To leave without ending it, the host first hands the room to
 * another member ({@link transferHost}), whose page then is the server.
 */
export class P2pLobby extends BaseLobby implements INetLobby {
	private readonly opts: P2pLobbyOpts;
	private inner: WsLobby | null = null;
	private innerOffs: Off[] = [];
	private hub: ServerHub | null = null;
	private hosting: Hosting | null = null;
	/** The id of a room that is listed nowhere. */
	private unlistedId = '';
	/** Unanswered invites, by the ICE ufrag a reply names. */
	private readonly invites = new Map<string, GuestLink>();
	private readonly connections = new Set<RTCPeerConnection>();
	private joining: AbortController | null = null;
	/** The connection to the host, while that is another machine. */
	private uplink: RTCPeerConnection | null = null;
	private readonly handover: Handover<Hosting>;
	/** The room is changing hands: what is written to it waits for the new host. */
	private moving: Promise<void> | null = null;

	constructor(opts: P2pLobbyOpts) {
		super();
		this.opts = opts;
		this.handover = new Handover({
			selfId: () => this._self!.id,
			room: () => this.room,
			signal: (to, m) => this.inner?.signalHandover(to, m),
			guestLink: () => this.guestLink(),
			connection: () => this.connection(),
			release: (pc) => this.release(pc),
			gatherMs: opts.gatherTimeoutMs ?? 3000,
			connectMs: opts.connectTimeoutMs ?? 15_000,
			snapshot: () => this.hub!.carry(),
			list: () => this.list(this.room!),
			unlist: (listing) => void listing.close(),
			takeOver: (room, links, listing, live) => this.takeOver(room, links, listing, live),
			move: ({ pc, channel }) => {
				this.watch(pc, () => channel.close());
				this.move(channelAsLobbySocket(channel), pc);
			},
		});
	}

	static supported(factory?: RtcFactory): boolean {
		return RtcMesh.supported(factory);
	}

	get caps(): NetCaps {
		const ready = this._self !== null;
		return {
			listRooms: ready && this.opts.rendezvous !== undefined,
			roomMetadata: ready,
			invite: ready,
			kick: ready,
			passwords: ready,
			bans: ready,
			transferHost: ready,
			hostAutoMigrate: false,
			unreliable: ready,
			maxReliableBytes: ready ? 1024 * 1024 : 0,
			maxUnreliableBytes: ready ? 1200 : 0,
			nativeRtt: false,
			maxMembers: ready ? this.maxMembers : 0,
			topology: 'relay',
		};
	}

	override get self(): SelfInfo | null {
		return this.inner?.self ?? this._self;
	}

	override get room(): RoomDetail | null {
		return this.inner?.room ?? null;
	}

	private get maxMembers(): number {
		return this.opts.maxMembers ?? 8;
	}

	async init(): Promise<SelfInfo> {
		if (this.disposed) throw new NetError('not_ready', 'lobby disposed', { fatal: true });
		if (!P2pLobby.supported(this.opts.factory))
			throw new NetError('unsupported', 'this browser has no WebRTC', { fatal: true });
		this._self ??= { id: `c${randomId()}`, name: this.opts.name, avatarUrl: this.opts.avatarUrl };
		return this._self;
	}

	dispose(): void {
		if (this.disposed) return;
		this.endSession();
		this.teardown();
	}

	//rooms=========================================================================

	async listRooms(opts: ListRoomsOpts = {}): Promise<RoomBrief[]> {
		this.requireReady();
		if (!this.opts.rendezvous) return [];
		let rooms: Awaited<ReturnType<Rendezvous['list']>>;
		try {
			rooms = await this.opts.rendezvous.list();
		} catch (err) {
			throw asNetError(err);
		}
		const out: RoomBrief[] = [];
		for (const r of rooms) {
			if (opts.filters && !opts.filters.every((f) => matchFilter(r.data[f.key], f))) continue;
			out.push({
				id: r.id,
				name: r.name,
				memberCount: r.players,
				maxMembers: r.maxPlayers,
				joinable: r.joinable,
				locked: r.locked,
				data: r.data,
			});
			if (opts.max && out.length >= opts.max) break;
		}
		return out;
	}

	async getRoomDetail(id: RoomId): Promise<RoomDetail> {
		const room = this.room;
		if (room?.id === id) return room;
		// From outside, a room is what its listing says: the members are known only to the hub.
		const listed = (await this.listRooms()).find((r) => r.id === id);
		if (!listed) throw new NetError('room_gone', 'that room is no longer open');
		const { memberCount: _memberCount, ...brief } = listed;
		return { ...brief, members: [], hostId: '' };
	}

	async createRoom(opts: CreateRoomOpts): Promise<RoomDetail> {
		const self = this.requireIdle();
		const hub = this.openHub();
		try {
			this.hosting = await this.list({
				name: opts.name,
				members: [self],
				maxMembers: opts.maxMembers,
				joinable: true,
				locked: Boolean(opts.password),
				data: opts.data ?? {},
			});
			if (this.hub !== hub) throw new NetError('cancelled', 'called off');
			const pair = socketPair();
			hub.attach(pair.server, 'local');
			const inner = this.adopt(() => pair.client);
			await inner.init();
			const room = await inner.createRoom(opts);
			this.publish();
			return room;
		} catch (err) {
			this.endSession();
			throw asNetError(err);
		}
	}

	async joinRoom(id: RoomId, opts: JoinRoomOpts = {}): Promise<RoomDetail> {
		const self = this.requireIdle();
		const { rendezvous } = this.opts;
		if (!rendezvous) throw new NetError('room_gone', 'a room that is not listed takes an invite');
		return this.entering(async (pc, abort) => {
			const channel = pc.createDataChannel('lobby', LOBBY_CHANNEL);
			await pc.setLocalDescription(await pc.createOffer());
			await gathered(pc, this.opts.gatherTimeoutMs ?? 3000);
			const answer = await rendezvous.join(id, pc.localDescription?.sdp ?? '', {
				name: self.name,
				signal: abort.signal,
			});
			await pc.setRemoteDescription({ type: 'answer', sdp: answer });
			await opened(channel, this.opts.connectTimeoutMs ?? 15_000, abort.signal);
			return this.enter(pc, channel, id, opts);
		});
	}

	//invites=======================================================================

	/**
	 * Host: a way in for one guest, as text to send them. It stays good while the room is open and
	 * this page is; their reply goes to {@link acceptReply}.
	 */
	async createInvite(): Promise<OpenInvite> {
		const room = this.inRoom().room!;
		const hub = this.hub;
		if (!hub) throw new NetError('not_host', 'only the host can invite');
		if (!room.joinable || this.handover.giving)
			throw new NetError('room_locked', 'the room is not taking players');
		if (room.members.length >= room.maxMembers) throw new NetError('room_full', 'the room is full');
		const link = this.guestLink();
		try {
			await link.pc.setLocalDescription(await link.pc.createOffer());
			await gathered(link.pc, this.opts.gatherTimeoutMs ?? 3000);
			if (this.hub !== hub) throw new NetError('cancelled', 'called off');
			const local = fromSdp(link.pc.localDescription?.sdp ?? '');
			const [oldest] = this.invites;
			if (oldest && this.invites.size >= MAX_INVITES) oldest[1].drop();
			this.invites.set(local.ufrag, link);
			return {
				code: encodeInvite({
					kind: 'invite',
					game: gameTag(this.opts.game ?? ''),
					room: room.id,
					hostName: this._self!.name,
					...local,
				}),
				cancel: () => {
					if (this.invites.get(local.ufrag) === link) link.drop();
				},
			};
		} catch (err) {
			link.drop();
			throw asNetError(err);
		}
	}

	/** Host: let in the guest who sent this back. Resolves once they are connected. */
	async acceptReply(text: string): Promise<{ name: string }> {
		const reply = decodeInvite(text);
		if (reply.kind !== 'reply') throw new NetError('bad_invite', 'that is an invite, not the reply to one');
		const link = this.invites.get(reply.to);
		if (!link || !this.hub) throw new NetError('invite_used', 'no open invite matches that reply');
		this.invites.delete(reply.to);
		this.hub.attach(link.socket, reply.name, { invited: true });
		link.expect();
		try {
			await link.pc.setRemoteDescription({ type: 'answer', sdp: toSdp(reply) });
		} catch (err) {
			link.drop();
			throw asNetError(err);
		}
		await link.opened;
		return { name: reply.name };
	}

	/**
	 * Guest: take up an invite. The returned `code` has to reach the host; `joined` settles when it
	 * has and the two machines have met, or when they could not. {@link leaveRoom} calls it off.
	 */
	async answerInvite(text: string): Promise<InviteAnswer> {
		const self = this.requireIdle();
		const invite = decodeInvite(text);
		if (invite.kind !== 'invite') throw new NetError('bad_invite', 'that is a reply, not an invite');
		if (invite.game !== gameTag(this.opts.game ?? ''))
			throw new NetError('wrong_game', 'that invite is for another game or version');
		const answered = Promise.withResolvers<string>();
		const joined = this.entering(async (pc, abort) => {
			const channel = pc.createDataChannel('lobby', LOBBY_CHANNEL);
			await pc.setRemoteDescription({ type: 'offer', sdp: toSdp(invite) });
			await pc.setLocalDescription(await pc.createAnswer());
			await gathered(pc, this.opts.gatherTimeoutMs ?? 3000);
			answered.resolve(
				encodeInvite({
					kind: 'reply',
					to: invite.ufrag,
					name: self.name,
					...fromSdp(pc.localDescription?.sdp ?? ''),
				})
			);
			const stop = this.knock(pc, invite);
			try {
				await opened(channel, this.opts.inviteTimeoutMs ?? 20 * 60_000, abort.signal);
			} finally {
				stop();
			}
			return this.enter(pc, channel, invite.room, {});
		});
		joined.catch(answered.reject);
		return { code: await answered.promise, hostName: invite.hostName, joined };
	}

	async leaveRoom(): Promise<void> {
		// The host's leaving is the room closing. Telling the hub first would have it name a new
		// host a moment before every connection drops.
		if (!this.hub) await this.inner?.leaveRoom().catch(() => {});
		this.endSession();
	}

	//shared state==================================================================

	async setRoomData(patch: Record<string, string | null>): Promise<void> {
		await this.moving;
		await this.inRoom().setRoomData(patch);
	}

	async setSelfData(patch: Record<string, string | null>): Promise<void> {
		await this.moving;
		await this.inRoom().setSelfData(patch);
	}

	async setJoinable(v: boolean): Promise<void> {
		await this.moving;
		await this.inRoom().setJoinable(v);
	}

	async kick(id: PeerId, reason?: string, opts?: KickOpts): Promise<void> {
		await this.moving;
		await this.inRoom().kick(id, reason, opts);
	}

	/**
	 * Host: make another member's machine the room's server. Members, their data, the password and
	 * the bans go with it; the room gets a new id. It takes as long as the next host needs to
	 * connect to everyone, and rejects with `peer_unreachable` (naming who) when it cannot reach
	 * somebody: the room then stays where it is. Once resolved, this machine is an ordinary member
	 * and may leave. Meant for between matches: messages sent while the members move may be lost.
	 */
	async transferHost(id: PeerId): Promise<void> {
		const { room } = this.inRoom();
		const hub = this.hub;
		if (!hub || !room) throw new NetError('not_host', 'only the host may hand over');
		if (id === this._self!.id) return;
		if (!room.members.some((m) => m.id === id))
			throw new NetError('no_such_peer', `${id} is not in this room`, { peer: id });
		if (this.handover.giving) throw new NetError('already_in_room', 'the room is being handed over already');
		await this.handover.prepare(id, this.hosting !== null);
		const given = this.handover.commit();
		this.hold(given);
		await given;
		await this.moving;
		if (this.hub || !this.inner) throw new NetError('transport', 'the room was lost on the way');
	}

	send(to: SendTarget, ch: Channel, data: Uint8Array, mode: SendMode): void {
		this.inner?.send(to, ch, data, mode);
	}

	async invite(): Promise<string | null> {
		return this.room?.id ?? null;
	}

	/** Which lane each peer's unreliable traffic takes right now — diagnostics only. */
	links(): ReturnType<WsLobby['links']> {
		return this.inner?.links() ?? [];
	}

	//internals=====================================================================

	private requireReady(): SelfInfo {
		if (this.disposed || !this._self) throw new NetError('not_ready', 'call init() first');
		return this._self;
	}

	private requireIdle(): SelfInfo {
		const self = this.requireReady();
		if (this.inner || this.hub || this.joining)
			throw new NetError('already_in_room', 'leave the current room first');
		return self;
	}

	private inRoom(): WsLobby {
		if (!this.inner?.room) throw new NetError('no_room', 'not in a room');
		return this.inner;
	}

	private listed(data: Readonly<Record<string, string>>): Record<string, string> {
		if (this.opts.listedData) return this.opts.listedData(data);
		return Object.fromEntries(
			Object.entries(data)
				.filter(([k, v]) => k.length <= 64 && v.length <= 256)
				.slice(0, 32)
		);
	}

	private iceServers(): RTCIceServer[] {
		const { iceServers = [] } = this.opts;
		return [...(typeof iceServers === 'function' ? iceServers() : iceServers)];
	}

	private openHub(): ServerHub {
		const hub = new ServerHub({
			honest: true,
			maxRooms: 1,
			maxMembers: this.maxMembers,
			listRooms: false,
			clientIds: true,
			roomId: () => this.hosting?.id ?? this.unlistedId,
			// A data channel has no ping frame, so liveness is the client's own keepalive.
			idleTimeoutMs: 50_000,
		});
		this.hub = hub;
		this.unlistedId = `u${randomId()}`;
		return hub;
	}

	/** List a room this machine runs. `null` without a rendezvous. */
	private async list(room: Listed): Promise<Hosting | null> {
		const hosting = await this.opts.rendezvous?.host(this.listing(room), {
			onOffer: (offer) => this.accept(offer),
			onError: (err) => this.emitError({ code: 'transport', message: err.message, fatal: false }),
		});
		return hosting ?? null;
	}

	private listing(room: Listed): RendezvousRoomInfo {
		return {
			name: room.name,
			hostName: this._self!.name,
			players: room.members.length,
			maxPlayers: room.maxMembers,
			joinable: room.joinable && room.members.length < room.maxMembers,
			locked: room.locked,
			data: this.listed(room.data),
		};
	}

	//handing the room over=========================================================

	/** This machine runs the room from here. */
	private takeOver(
		room: RoomSnapshot,
		links: Map<PeerId, GuestLink>,
		listing: Hosting | null,
		live: () => void
	): void {
		const self = this._self!.id;
		this.hosting = listing;
		const hub = this.openHub();
		hub.restore(room, self, MOVE_MS);
		const members = new Set(room.members.map((m) => m.id));
		for (const [id, link] of links) {
			if (members.has(id)) hub.attach(link.socket, 'handover', { as: id });
			else link.drop();
		}
		const pair = socketPair();
		hub.attach(pair.server, 'local', { as: self });
		live();
		this.move(pair.client, null);
	}

	private hold(until: Promise<void>): void {
		const moving = until.catch(() => {}).finally(() => {
			if (this.moving === moving) this.moving = null;
		});
		this.moving = moving;
	}

	private move(socket: LobbySocket, uplink: RTCPeerConnection | null): void {
		this.hold(this.changeHost(socket, uplink));
	}

	/** Leave the old host's hub for the new one, which already counts this machine a member. */
	private async changeHost(socket: LobbySocket, uplink: RTCPeerConnection | null): Promise<void> {
		// What the old room says from here on is about it emptying.
		for (const off of this.innerOffs) off();
		const old = this.inner!;
		const next = this.client(() => socket);
		await next.init().catch(() => {});
		if (this.inner !== old) {
			next.dispose();
			return;
		}
		if (!next.room) {
			next.dispose();
			this.endSession();
			this.ev.emit('roomClosed', { reason: 'hostClosed' });
			return;
		}
		const before = { uplink: this.uplink, hub: uplink ? this.hub : null, hosting: uplink ? this.hosting : null };
		const guests = before.hub ? [...this.connections].filter((pc) => pc !== uplink) : [];
		if (uplink) {
			this.hub = null;
			this.hosting = null;
		}
		const mine = memberData(old.room, this._self!.id);
		this.use(next);
		this.uplink = uplink;
		const stale = changes(memberData(next.room, this._self!.id), mine);
		if (stale) void next.setSelfData(stale).catch(() => {});
		this.publish();
		this.ev.emit('hostChanged', { id: next.room.hostId });

		// The next host keeps its old connection until everybody has followed: the call to do so
		// travels over it. The old host keeps its hub until they have all gone.
		const hub = this.hub;
		if (hub && !uplink) await until(() => hub.awaiting === 0, MOVE_MS);
		old.dispose();
		if (before.uplink) this.release(before.uplink);
		if (!before.hub) return;
		void before.hosting?.close();
		await until(() => before.hub!.connected === 0, MOVE_MS);
		before.hub.close();
		for (const pc of guests) this.release(pc);
	}

	/** Run one way of joining: one at a time, undone if it fails, and stopped by {@link endSession}. */
	private async entering(
		run: (pc: RTCPeerConnection, abort: AbortController) => Promise<RoomDetail>
	): Promise<RoomDetail> {
		const abort = new AbortController();
		this.joining = abort;
		try {
			return await run(this.connection(), abort);
		} catch (err) {
			const failure = abort.signal.aborted ? new NetError('cancelled', 'called off') : asNetError(err);
			if (this.joining === abort) this.endSession();
			throw failure;
		} finally {
			if (this.joining === abort) this.joining = null;
		}
	}

	/** The channel to the host is open: speak the lobby protocol over it and walk into the room. */
	private async enter(
		pc: RTCPeerConnection,
		channel: RTCDataChannel,
		id: RoomId,
		opts: JoinRoomOpts
	): Promise<RoomDetail> {
		const inner = this.adopt(() => channelAsLobbySocket(channel));
		this.uplink = pc;
		this.watch(pc, () => channel.close());
		await inner.init();
		return inner.joinRoom(id, opts);
	}

	/**
	 * Keep sending to the host while it waits for the reply. A browser stops trying an address that
	 * stays silent for a quarter of a minute, and a home router then closes the way in that those
	 * packets had opened — but a reply carried by hand takes minutes. Naming the address again, as a
	 * candidate it has not seen, makes the browser try it again.
	 */
	private knock(pc: RTCPeerConnection, host: Invite): () => void {
		let round = 0;
		const timer = setInterval(() => {
			round++;
			for (const candidate of candidateLines(host, round))
				void pc.addIceCandidate({ candidate, sdpMid: '0' }).catch(() => {});
		}, KNOCK_MS);
		return () => clearInterval(timer);
	}

	private connection(): RTCPeerConnection {
		const cfg: RTCConfiguration = { iceServers: this.iceServers() };
		const pc = this.opts.factory ? this.opts.factory(cfg) : new RTCPeerConnection(cfg);
		this.connections.add(pc);
		return pc;
	}

	/** Call `dead` once the connection is gone, or has been out of contact for too long. */
	private watch(pc: RTCPeerConnection, dead: () => void): void {
		let grace: ReturnType<typeof setTimeout> | undefined;
		pc.onconnectionstatechange = () => {
			clearTimeout(grace);
			const state = pc.connectionState;
			if (state === 'failed' || state === 'closed') dead();
			else if (state === 'disconnected')
				grace = setTimeout(() => {
					if (this.connections.has(pc) && pc.connectionState === 'disconnected') dead();
				}, this.opts.disconnectGraceMs ?? 4000);
		};
	}

	private release(pc: RTCPeerConnection): void {
		this.connections.delete(pc);
		pc.onconnectionstatechange = null;
		try {
			pc.close();
		} catch {
			/* already gone */
		}
	}

	/** A lobby client over a connection to a hub. */
	private client(socket: () => LobbySocket): WsLobby {
		return new WsLobby('p2p', {
			name: this.opts.name,
			avatarUrl: this.opts.avatarUrl,
			identityToken: this.opts.identityToken,
			peerId: this._self?.id,
			socket,
			rtc: { iceServers: this.iceServers(), factory: this.opts.factory },
			onHandover: (from, m) => this.handover.onSignal(from, m),
		});
	}

	private adopt(socket: () => LobbySocket): WsLobby {
		const inner = this.client(socket);
		this.use(inner);
		return inner;
	}

	/** Make this client the lobby's, and pass everything it reports upward. */
	private use(inner: WsLobby): void {
		this.inner = inner;
		const forward = <K extends NetEventName>(name: K): Off =>
			inner.on(name, (payload: NetEvents[K]) => this.relay(inner, name, payload));
		this.innerOffs = EVENTS.map(forward);
	}

	private relay<K extends NetEventName>(inner: WsLobby, name: K, payload: NetEvents[K]): void {
		if (this.inner !== inner) return;
		if (name === 'error' && (payload as NetEvents['error']).fatal) {
			// The channel to the host is gone, and the host was the room.
			const wasInRoom = inner.room !== null;
			this.endSession();
			if (wasInRoom) this.ev.emit('roomClosed', { reason: 'hostClosed' });
			return;
		}
		if (name === 'roomClosed') {
			this.endSession();
			this.ev.emit(name, payload);
			return;
		}
		if (name === 'memberLeave') this.handover.onLeave((payload as NetEvents['memberLeave']).id);
		this.ev.emit(name, payload);
		if (this.hosting && name !== 'message' && name !== 'peerState') this.publish();
	}

	/** Keep the listing in step with the room. */
	private publish(): void {
		const room = this.inner?.room;
		if (room && this._self) this.hosting?.update(this.listing(room));
	}

	/** A player's offer arrived: answer it and hand their channel to the hub. */
	private async accept(offer: RendezvousOffer): Promise<RendezvousAnswer> {
		const hub = this.hub;
		const room = this.inner?.room;
		if (!hub || !room) return { refused: 'room_gone' };
		if (!room.joinable || this.handover.giving) return { refused: 'room_locked' };
		if (room.members.length >= room.maxMembers) return { refused: 'room_full' };

		const { pc, socket, expect, drop } = this.guestLink();
		expect();
		try {
			await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
			await pc.setLocalDescription(await pc.createAnswer());
			await gathered(pc, this.opts.gatherTimeoutMs ?? 3000);
			if (this.hub !== hub) throw new Error('room closed');
			hub.attach(socket, offer.name);
			return { sdp: pc.localDescription?.sdp ?? '' };
		} catch {
			drop();
			return { refused: 'error' };
		}
	}

	/** A connection for one player to reach the hub by. */
	private guestLink(): GuestLink {
		const pc = this.connection();
		const channel = pc.createDataChannel('lobby', LOBBY_CHANNEL);
		const socket = channelAsHubSocket(channel);
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		// Nobody waits for a guest who came through the rendezvous: they report their own failure.
		promise.catch(() => {});
		let deadline: ReturnType<typeof setTimeout> | undefined;
		const link: GuestLink = {
			pc,
			socket,
			opened: promise,
			expect: () => {
				deadline = setTimeout(() => {
					if (channel.readyState !== 'open') link.drop();
				}, this.opts.connectTimeoutMs ?? 15_000);
			},
			drop: () => {
				clearTimeout(deadline);
				for (const [key, open] of this.invites) if (open === link) this.invites.delete(key);
				reject(unreachable('the guest'));
				socket.destroy();
				this.release(pc);
			},
		};
		channel.onopen = () => resolve();
		const onClose = channel.onclose;
		channel.onclose = (e) => {
			onClose?.call(channel, e);
			link.drop();
		};
		this.watch(pc, link.drop);
		return link;
	}

	/** Leave whatever this lobby is in or on its way into, and release everything it held. */
	private endSession(): void {
		this.joining?.abort();
		this.joining = null;
		for (const off of this.innerOffs) off();
		this.innerOffs = [];
		this.handover.reset();
		this.inner?.dispose();
		this.inner = null;
		this.uplink = null;
		void this.hosting?.close();
		this.hosting = null;
		this.hub?.close();
		this.hub = null;
		for (const link of [...this.invites.values()]) link.drop();
		for (const pc of [...this.connections]) this.release(pc);
	}
}

type Listed = Pick<RoomDetail, 'name' | 'maxMembers' | 'joinable' | 'locked' | 'data'> & {
	members: readonly unknown[];
};

function memberData(room: RoomDetail | null, id: PeerId): Readonly<Record<string, string>> {
	return room?.members.find((m) => m.id === id)?.data ?? {};
}

/** The patch that turns `from` into `to`, or null when they are the same. */
function changes(
	from: Readonly<Record<string, string>>,
	to: Readonly<Record<string, string>>
): Record<string, string | null> | null {
	const patch: Record<string, string | null> = {};
	for (const key of Object.keys(from)) if (!(key in to)) patch[key] = null;
	for (const [key, value] of Object.entries(to)) if (from[key] !== value) patch[key] = value;
	return Object.keys(patch).length ? patch : null;
}

async function until(done: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 30));
}

function randomId(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(8));
	return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const KNOWN: Record<string, NetErrorCode> = {
	room_gone: 'room_gone',
	room_full: 'room_full',
	room_locked: 'room_locked',
};

function asNetError(err: unknown): NetError {
	if (err instanceof NetError) return err;
	const e = err as { code?: string; message?: string };
	const message = e?.message ?? String(err);
	if (e?.code === 'refused') return new NetError(KNOWN[message] ?? 'transport', `the host refused: ${message}`);
	if (e?.code === 'timeout') return new NetError('no_answer', 'the host did not answer');
	return new NetError(KNOWN[e?.code ?? ''] ?? 'transport', message);
}

function unreachable(who: string): NetError {
	return new NetError('peer_unreachable', `no direct path to ${who} — a firewall or router is in the way`);
}

function opened(channel: RTCDataChannel, timeoutMs: number, signal: AbortSignal): Promise<void> {
	if (channel.readyState === 'open') return Promise.resolve();
	return new Promise((resolve, reject) => {
		const finish = (err?: NetError): void => {
			clearTimeout(timer);
			channel.onopen = channel.onclose = null;
			signal.removeEventListener('abort', onAbort);
			if (err) reject(err);
			else resolve();
		};
		const failed = (): void => finish(unreachable('the host'));
		const onAbort = (): void => finish(new NetError('cancelled', 'called off'));
		const timer = setTimeout(failed, timeoutMs);
		channel.onopen = () => finish();
		channel.onclose = failed;
		signal.addEventListener('abort', onAbort, { once: true });
	});
}
