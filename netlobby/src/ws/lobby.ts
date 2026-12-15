import { BaseLobby } from '../baseLobby';
import { RtcMesh, type RtcFactory, type RtcLink } from '../rtc/mesh';
import {
	NetError,
	type Channel,
	type CreateRoomOpts,
	type INetLobby,
	type JoinRoomOpts,
	type KickOpts,
	type ListRoomsOpts,
	type NetCaps,
	type Off,
	type PeerId,
	type RoomBrief,
	type RoomDetail,
	type RoomId,
	type SelfInfo,
	type SendMode,
	type SendTarget,
} from '../types';
import {
	PROTOCOL_VERSION,
	decodeData,
	decodeText,
	encodeData,
	encodeText,
	type C2S,
	type HandoverMsg,
	type ReqId,
	type S2C,
	type S2CEvent,
} from './protocol';

/**
 * {@link INetLobby} over a WebSocket, talking to `server/main.ts`, with an **optional WebRTC fast
 * lane** underneath it.
 *
 * Uses the platform `WebSocket`, which exists in browsers, in node 24 and in bun — so the same
 * adapter serves the browser demo *and* the conformance suite running headless in vitest. That
 * second use is the valuable one: it means the WebSocket transport is held to exactly the same
 * assertions as the in-process one, in CI, without a browser.
 *
 * ## Two lanes, one interface
 *
 * Pass {@link WsLobbyOpts.rtc} and this becomes a hybrid transport:
 *
 * | | carried by | |
 * | --- | --- | --- |
 * | `reliable` | always the WebSocket | ordered, never lost, head-of-line blocks |
 * | `unreliable` | an `RTCDataChannel` **if one is open to that peer**, else the WebSocket | may be lost, reordered, duplicated |
 *
 * The game never learns which. It asks for one of two lanes — "slow and certain" or "fast and
 * lossy" — exactly as it does on Steam, and the choice of wire underneath each is made per peer,
 * per packet, here. A room can be half direct and half relayed at the same time; that is the
 * normal state of a mesh on the real internet, not a failure mode, and nothing above this line
 * has to have a case for it.
 *
 * The signalling to set the channel up travels over the same WebSocket, so there is no second
 * server to run and no second address to configure. Once a channel opens, that peer's `unreliable`
 * traffic stops passing through the server entirely.
 *
 * ## Why `caps.unreliable` is true the moment RTC is *asked for*
 *
 * Not when a channel actually opens. `caps` is read once, when a match is being set up, to decide
 * things like how many frames of redundant input to pack — and a link can be direct at that
 * moment and relayed a minute later, or the other way round. Budgeting for the lossy case and
 * getting the reliable one is a little wasted bandwidth; budgeting for the reliable case and
 * getting the lossy one drops inputs. Only one of those is recoverable, so the pessimistic answer
 * is the honest one.
 *
 * `caps.topology` stays whatever the server reported — `'relay'` — for the same reason in the
 * opposite direction: a *partial* mesh must not be told to peers as a mesh, because the one
 * optimisation that reads it (having a peer forward another peer's packet) is a shortcut on a
 * real mesh and a detour on everything else.
 */
export class WsLobby extends BaseLobby implements INetLobby {
	private ws: LobbySocket | null = null;
	private nextRid: ReqId = 1;
	private readonly pending = new Map<ReqId, Pending>();
	private _caps: NetCaps = OFFLINE_CAPS;

	private keepaliveTimer: ReturnType<typeof setInterval> | null = null;

	private mesh: RtcMesh | null = null;
	private readonly linkCbs = new Set<(e: { id: PeerId; link: RtcLink }) => void>();
	private readonly linkState = new Map<PeerId, RtcLink>();

	private readonly url: string;
	private readonly opts: WsLobbyOpts;

	// Plain assignments, not parameter properties — see the note in server/wsframe.ts.
	constructor(url: string, opts: WsLobbyOpts) {
		super();
		this.url = url;
		this.opts = opts;
	}

	/**
	 * Everything false until the server says otherwise. A UI reading caps before {@link init} is
	 * asking "what can I do right now", and the honest answer while disconnected is "nothing".
	 */
	get caps(): NetCaps {
		return this._caps;
	}

	init(): Promise<SelfInfo> {
		if (this.disposed) return Promise.reject(new NetError('not_ready', 'lobby disposed', { fatal: true }));
		if (this._self) return Promise.resolve(this._self);

		return new Promise((resolve, reject) => {
			const ws = this.opts.socket?.() ?? webSocket(this.url);
			ws.binaryType = 'arraybuffer';
			this.ws = ws;

			// A port nobody forwarded does not refuse: the SYN vanishes and the OS retries for
			// anywhere between twenty seconds and two minutes before the socket errors. A player
			// staring at "connecting…" for that long assumes the game has hung. So the handshake
			// — TCP, upgrade, `hello`, `welcome` — gets one deadline, and missing it is an ordinary
			// transport failure with a message that says what probably happened.
			const deadline = this.opts.handshakeTimeoutMs ?? 10_000;
			let timer: ReturnType<typeof setTimeout> | null = null;
			const fail = (message: string): void => {
				if (timer) clearTimeout(timer);
				timer = null;
				reject(new NetError('transport', message, { fatal: true }));
			};
			if (deadline > 0)
				timer = setTimeout(() => {
					timer = null;
					if (this._self) return;
					fail(
						`no answer from ${this.url} within ${Math.round(deadline / 1000)} s — is the address right, and the port open?`
					);
					// After rejecting, so the close that follows finds the promise already settled.
					ws.onclose = null;
					ws.close();
					if (this.ws === ws) this.ws = null;
				}, deadline);

			ws.onopen = () =>
				this.sendText({
					t: 'hello',
					v: PROTOCOL_VERSION,
					name: this.opts.name,
					avatarUrl: this.opts.avatarUrl,
					friends: this.opts.friends,
					token: this.opts.identityToken,
					id: this.opts.peerId,
				});
			ws.onerror = () => fail(`cannot reach ${this.url}`);
			ws.onclose = (e) => {
				this.stopKeepalive();
				this.failAllPending('connection closed');
				if (!this._self) fail(`connection to ${this.url} closed before handshake`);
				// The close code is the difference between "the server shut down" (1001), "it hung
				// up on us" (1006, which is what the idle reaper's `destroy()` looks like) and a
				// clean goodbye — carry it so whoever reports this to the player can say which.
				else
					this.emitError({
						code: 'transport',
						message: `connection closed (code ${e?.code ?? '?'}${e?.reason ? `: ${e.reason}` : ''})`,
						fatal: true,
					});
			};
			ws.onmessage = (e) => {
				if (typeof e.data === 'string') {
					const msg = decodeText<S2C>(e.data);
					if (!msg) return;
					if (msg.t === 'welcome') {
						if (msg.v !== PROTOCOL_VERSION)
							return fail(`server speaks protocol ${msg.v}, this client speaks ${PROTOCOL_VERSION}`);
						this._self = { id: msg.id, name: this.opts.name, avatarUrl: this.opts.avatarUrl };
						// Before caps are published: `startMesh` decides whether there is a fast lane at
						// all, and that answer is what makes `caps.unreliable` true.
						this.startMesh();
						this._caps = this.mesh ? { ...msg.caps, unreliable: true } : msg.caps;
						this.startKeepalive();
						if (msg.room) this.apply(msg.room, []);
						if (timer) clearTimeout(timer);
						timer = null;
						resolve(this._self);
						return;
					}
					this.onServerMessage(msg);
				} else if (e.data instanceof ArrayBuffer) {
					const d = decodeData(new Uint8Array(e.data));
					if (d) this.emitMessage({ from: d.peer, ch: d.ch, data: d.payload, mode: d.mode });
				}
			};
		});
	}

	dispose(): void {
		if (this.disposed) return;
		this.stopKeepalive();
		this.failAllPending('lobby disposed');
		// Before the socket goes: the mesh's parting `bye` to each peer travels over it, and it
		// saves every one of them from waiting out a connect deadline on someone already gone.
		this.mesh?.dispose();
		this.mesh = null;
		this.linkCbs.clear();
		this.linkState.clear();
		this.ws?.close();
		this.ws = null;
		this.teardown();
	}

	//the fast lane=================================================================

	/**
	 * True when this connection has a WebRTC fast lane to attempt. False in node and bun (no
	 * `RTCPeerConnection`), and false when the caller did not ask for one — in both cases every
	 * `unreliable` send simply goes down the WebSocket, which is a working client, not a broken one.
	 */
	get rtcEnabled(): boolean {
		return this.mesh !== null;
	}

	/**
	 * Which lane this peer's `unreliable` traffic is taking **right now**.
	 *
	 * Deliberately not on {@link INetLobby} and deliberately not a `peerState` event: this is
	 * diagnostics, for an overlay that wants to tell a player why their ping is what it is. Putting
	 * it in the shared contract would oblige every adapter to have an answer, and Steam's honest
	 * answer is that it does not expose one.
	 */
	linkOf(id: PeerId): RtcLink {
		return this.mesh?.linkOf(id) ?? 'none';
	}

	/** The direct connection to a peer, for reading its statistics. */
	connectionTo(id: PeerId): RTCPeerConnection | undefined {
		return this.mesh?.connectionOf(id);
	}

	/** Every peer in the room and its current lane, for a diagnostics table. */
	links(): { id: PeerId; link: RtcLink }[] {
		const self = this._self?.id;
		return (this._room?.members ?? [])
			.filter((m) => m.id !== self)
			.map((m) => ({ id: m.id, link: this.linkOf(m.id) }));
	}

	/** Fires whenever one peer changes lane. Same {@link Off} convention as `on()`. */
	onLink(cb: (e: { id: PeerId; link: RtcLink }) => void): Off {
		this.linkCbs.add(cb);
		return () => {
			this.linkCbs.delete(cb);
		};
	}

	private startMesh(): void {
		const rtc = this.opts.rtc;
		if (!rtc || !this._self || !RtcMesh.supported(rtc.factory)) return;
		const selfId = this._self.id;
		this.mesh = new RtcMesh({
			selfId,
			iceServers: rtc.iceServers,
			connectTimeoutMs: rtc.connectTimeoutMs,
			retryMs: rtc.retryMs,
			maxRetries: rtc.maxRetries,
			maxQueuedBytes: rtc.maxQueuedBytes,
			disconnectGraceMs: rtc.disconnectGraceMs,
			factory: rtc.factory,
			// Signalling rides the control socket that is already open. No second server, no second
			// address in the connect form, and nothing to configure that can be configured wrongly.
			sendSignal: (to, sig) => this.sendText({ t: 'sig', to, sig }),
			// Arrives as an ordinary message. Nothing above can tell it came off a datachannel, which
			// is the entire contract of this class.
			onData: (from, ch, data) => this.emitMessage({ from, ch, data, mode: 'unreliable' }),
			onLink: (id, link) => {
				this.linkState.set(id, link);
				for (const cb of this.linkCbs) {
					try {
						cb({ id, link });
					} catch {
						// one bad diagnostics listener must not disturb the transport
					}
				}
			},
		});
	}

	/**
	 * Point the mesh at the room's current membership. Called after every snapshot, and idempotent,
	 * so there is no diffing to get wrong and no path on which a member is missed.
	 */
	private syncMesh(): void {
		if (!this.mesh) return;
		const self = this._self?.id;
		const ids = (this._room?.members ?? []).map((m) => m.id).filter((id) => id !== self);
		this.mesh.setPeers(ids);
		const live = new Set(ids);
		for (const id of [...this.linkState.keys()]) if (!live.has(id)) this.linkState.delete(id);
	}

	protected override apply(room: RoomDetail | null | undefined, events: readonly S2CEvent[]): void {
		super.apply(room, events);
		this.syncMesh();
	}

	/**
	 * Tell the server we are still here, because a lobby client is otherwise silent for as long as
	 * it is *waiting* — which is most of the time it exists.
	 *
	 * The server reaps connections that have sent nothing (`ServerHub.reapIdle`), and it cannot do
	 * otherwise: a socket whose far end has vanished looks exactly like one whose far end is
	 * patient. Sitting in a waiting room for the other player to press Ready sent nothing at all,
	 * so the reaper took the connection and the next press reported a lost connection — the fault
	 * of a missing heartbeat, not of the network.
	 *
	 * Belt and braces, not the primary mechanism: the server also pings, and a pong comes back from
	 * a throttled background tab on time because no JavaScript of ours is involved (see
	 * `src/hub/conn.ts`). This still matters for a server backend that cannot ping, and it is the
	 * one heartbeat that proves the *application* is alive rather than just the socket.
	 */
	private startKeepalive(): void {
		const every = this.opts.keepaliveMs ?? 15_000;
		if (every <= 0 || this.keepaliveTimer) return;
		this.keepaliveTimer = setInterval(() => {
			if (this.disposed || this.ws?.readyState !== 1) return;
			this.sendText({ t: 'keepalive' });
		}, every);
		// Node/bun only: a heartbeat must never be the reason a process refuses to exit.
		(this.keepaliveTimer as { unref?: () => void }).unref?.();
	}

	private stopKeepalive(): void {
		if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
		this.keepaliveTimer = null;
	}

	//rooms=========================================================================

	listRooms(opts: ListRoomsOpts = {}): Promise<RoomBrief[]> {
		return this.request<RoomBrief[]>((rid) => ({
			t: 'listRooms',
			rid,
			filters: opts.filters as never,
			max: opts.max,
		}));
	}

	getRoomDetail(id: RoomId): Promise<RoomDetail> {
		return this.request<RoomDetail>((rid) => ({ t: 'roomDetail', rid, id }));
	}

	createRoom(opts: CreateRoomOpts): Promise<RoomDetail> {
		return this.request<RoomDetail>((rid) => ({ t: 'createRoom', rid, opts }));
	}

	joinRoom(id: RoomId, opts: JoinRoomOpts = {}): Promise<RoomDetail> {
		return this.request<RoomDetail>((rid) => ({ t: 'joinRoom', rid, id, password: opts.password }));
	}

	async leaveRoom(): Promise<void> {
		await this.request((rid) => ({ t: 'leaveRoom', rid }));
	}

	//shared state==================================================================

	async setRoomData(patch: Record<string, string | null>): Promise<void> {
		await this.request((rid) => ({ t: 'setRoomData', rid, patch }));
	}

	async setSelfData(patch: Record<string, string | null>): Promise<void> {
		await this.request((rid) => ({ t: 'setSelfData', rid, patch }));
	}

	async setJoinable(v: boolean): Promise<void> {
		await this.request((rid) => ({ t: 'setJoinable', rid, v }));
	}

	//administration================================================================

	async kick(id: PeerId, reason?: string, opts: KickOpts = {}): Promise<void> {
		await this.request((rid) => ({ t: 'kick', rid, target: id, reason, ban: opts.ban }));
	}

	async transferHost(id: PeerId): Promise<void> {
		await this.request((rid) => ({ t: 'transferHost', rid, target: id }));
	}

	//messaging=====================================================================

	send(to: SendTarget, ch: Channel, data: Uint8Array, mode: SendMode): void {
		if (this.disposed) return;
		const limit = mode === 'unreliable' ? this._caps.maxUnreliableBytes : this._caps.maxReliableBytes;
		if (data.byteLength > limit) {
			// Refused on this side too, not only by the server: the caller finds out in the same
			// turn it made the mistake, and the bad packet never reaches the wire. Checked against
			// the mode *asked for*, so a datagram-sized budget stays a budget even on the hop where
			// the packet happens to be relayed over TCP.
			this.emitError({
				code: 'msg_too_large',
				message: `${data.byteLength} bytes exceeds the ${mode} limit of ${limit}`,
				fatal: false,
			});
			return;
		}

		// The fast lane, decided per recipient. Half the room being direct and half relayed is the
		// ordinary state of a mesh, so there is no all-or-nothing here — each peer takes whichever
		// wire it has right now, and the caller is told about none of it.
		if (mode === 'unreliable' && this.mesh) {
			if (to !== 'all') {
				if (this.mesh.send(to, ch, data)) return;
			} else {
				const self = this._self?.id;
				for (const m of this._room?.members ?? []) {
					if (m.id === self) continue;
					// Addressed individually rather than as `'all'`, or the server would send a second
					// copy to the peers that already took the direct path.
					if (!this.mesh.send(m.id, ch, data)) this.relay(m.id, ch, data, mode);
				}
				return;
			}
		}
		this.relay(to, ch, data, mode);
	}

	/** One step of a handover to one member, past a server that does not look inside. */
	signalHandover(to: PeerId, m: HandoverMsg): void {
		this.sendText({ t: 'sig', to, sig: { k: 'host', m } });
	}

	private relay(to: SendTarget, ch: Channel, data: Uint8Array, mode: SendMode): void {
		if (this.ws?.readyState !== 1) return;
		this.ws.send(encodeData(to, ch, mode, data));
	}

	async invite(): Promise<string | null> {
		return this._room?.id ?? null;
	}

	/**
	 * My own dev-server-declared friend list (§12.4 of the multiplayer UI plan) — the stand-in for
	 * Steam's local friend list. Not part of {@link INetLobby}: a Steam adapter has its own,
	 * synchronous, `steam_api`-backed source and never asks the server for it.
	 */
	getFriends(): Promise<PeerId[]> {
		return this.request<PeerId[]>((rid) => ({ t: 'getFriends', rid }));
	}

	//internals=====================================================================

	private onServerMessage(msg: S2C): void {
		switch (msg.t) {
			case 'room':
				return this.apply(msg.room, []);
			case 'ev': {
				const { t: _t, ...ev } = msg;
				return this.apply(undefined, [ev]);
			}
			case 'sig':
				// Ignored outright when there is no mesh — a peer that offered us a direct path we
				// cannot take will time out and relay to us instead, which is the correct outcome and
				// needs no reply.
				if (msg.sig.k === 'host') return this.opts.onHandover?.(msg.from, msg.sig.m);
				return this.mesh?.onSignal(msg.from, msg.sig);
			case 'err':
				return this.emitError({ code: msg.code, message: msg.message, peer: msg.peer, fatal: msg.fatal });
			case 'res': {
				const p = this.pending.get(msg.rid);
				if (!p) return;
				this.pending.delete(msg.rid);
				clearTimeout(p.timer);
				if (msg.ok) p.resolve(msg.value);
				else p.reject(new NetError(msg.code, msg.message, { peer: msg.peer }));
				return;
			}
		}
	}

	private request<T>(make: (rid: ReqId) => C2S): Promise<T> {
		if (this.disposed) return Promise.reject(new NetError('not_ready', 'lobby disposed', { fatal: true }));
		if (!this.ws || this.ws.readyState !== 1) return Promise.reject(new NetError('not_ready', 'not connected'));

		const rid = this.nextRid++;
		return new Promise<T>((resolve, reject) => {
			// Without this a frozen server leaves every call hanging forever, and the game shows a
			// spinner with no way out. A rejection at least reaches the UI.
			const timer = setTimeout(() => {
				this.pending.delete(rid);
				reject(new NetError('transport', `request timed out after ${this.timeout}ms`));
			}, this.timeout);
			this.pending.set(rid, { resolve: resolve as (v: unknown) => void, reject, timer });
			this.sendText(make(rid));
		});
	}

	private get timeout(): number {
		return this.opts.requestTimeoutMs ?? 10_000;
	}

	private failAllPending(why: string): void {
		for (const [, p] of this.pending) {
			clearTimeout(p.timer);
			p.reject(new NetError('transport', why, { fatal: true }));
		}
		this.pending.clear();
	}

	private sendText(msg: C2S): void {
		if (this.ws?.readyState === 1) this.ws.send(encodeText(msg));
	}
}

type Pending = { resolve: (v: unknown) => void; reject: (e: unknown) => void; timer: ReturnType<typeof setTimeout> };

/**
 * Turns on the WebRTC fast lane. Every field is optional — `rtc: {}` is a complete, working
 * request for "go direct if you can", and everything below is tuning.
 */
export type WsLobbyRtcOpts = {
	/**
	 * STUN lets two peers discover their public address; TURN relays for the pairs no amount of
	 * STUN can join. Empty (the default) still works on a LAN and between many home connections,
	 * and everything it cannot reach falls back to the WebSocket — so the practical effect of
	 * omitting TURN is "some players are relayed", not "some players cannot play".
	 */
	iceServers?: readonly RTCIceServer[];
	/** How long one attempt may take before the peer is written off to the relay. Default 8 s. */
	connectTimeoutMs?: number;
	/** Wait before retrying a peer whose direct path failed. `0` disables retrying. Default 20 s. */
	retryMs?: number;
	/** Attempts after the first. Default 2. */
	maxRetries?: number;
	/** Drop rather than queue once a channel is this far behind. Default 64 KiB. */
	maxQueuedBytes?: number;
	/** How long an open path may stay `disconnected` before it is rebuilt. Default 4 s. */
	disconnectGraceMs?: number;
	/** Test seam: build the peer connection some other way. Lets the suite run a mesh in node. */
	factory?: RtcFactory;
};

/**
 * What {@link WsLobby} needs from its connection: the part of `WebSocket` it uses. Anything that
 * carries ordered, reliable text and binary messages can stand in — an `RTCDataChannel`, or a
 * pipe to a hub in the same page.
 */
export type LobbySocket = {
	binaryType: string;
	/** `1` while open, as on a `WebSocket`. */
	readonly readyState: number;
	onopen: (() => void) | null;
	onerror: (() => void) | null;
	onclose: ((e: { code?: number; reason?: string }) => void) | null;
	onmessage: ((e: { data: unknown }) => void) | null;
	send(data: string | Uint8Array<ArrayBuffer>): void;
	close(): void;
};

/** `WebSocket` is a {@link LobbySocket} in everything but the `this` its handler types declare. */
function webSocket(url: string): LobbySocket {
	return new WebSocket(url) as unknown as LobbySocket;
}

export type WsLobbyOpts = {
	name: string;
	/** Connect over this instead of a `WebSocket` to the url. */
	socket?: () => LobbySocket;
	/** Ask the hub for this peer id. Granted only by a hub run with `clientIds`. */
	peerId?: string;
	/** What `P2pLobby` members say to each other while the room changes hands. */
	onHandover?: (from: PeerId, m: HandoverMsg) => void;
	avatarUrl?: string;
	requestTimeoutMs?: number;
	/**
	 * How long {@link WsLobby.init} waits for the whole handshake (socket open, `welcome`) before
	 * giving up. Default 10 s; `0` waits for the OS, which on an unforwarded port can be minutes.
	 * To give up sooner on the player's say-so, `dispose()` the lobby: a pending `init` rejects.
	 */
	handshakeTimeoutMs?: number;
	friends?: PeerId[];
	/**
	 * Who this client is for a ban (`caps.bans`), across connections: a server that is told to
	 * ban this client refuses any later connection presenting the same token to that room.
	 *
	 * Generate it once (`crypto.randomUUID()` is plenty), keep it wherever the app keeps its
	 * settings, and pass it on every connect. It is a secret between this client and the server —
	 * the server never repeats it — but not a credential: losing it costs nothing but a fresh
	 * identity, which is also exactly how a determined player gets round a ban. 16–128 characters;
	 * anything else, or nothing, and a ban covers this one connection only.
	 */
	identityToken?: string;
	/** How often to say "still here"; `0` disables it. See {@link WsLobby.startKeepalive}. */
	keepaliveMs?: number;
	/**
	 * Omit for a pure relay connection — every `unreliable` send goes over the WebSocket, which is
	 * what the simulated-Steam dev server wants (its whole job is to *emulate* a lossy lane, and a
	 * real direct channel would route around the emulation).
	 */
	rtc?: WsLobbyRtcOpts;
};

const OFFLINE_CAPS: NetCaps = {
	listRooms: false,
	roomMetadata: false,
	invite: false,
	kick: false,
	passwords: false,
	bans: false,
	transferHost: false,
	hostAutoMigrate: false,
	unreliable: false,
	maxReliableBytes: 0,
	maxUnreliableBytes: 0,
	nativeRtt: false,
	maxMembers: 0,
	topology: 'relay',
};
