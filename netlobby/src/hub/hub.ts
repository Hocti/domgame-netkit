import { RealClock } from '../clock.ts';
import { Impairer, PERFECT, PRESETS, type LinkImpair, type PresetName } from '../impair.ts';
import { Rng } from '../rng.ts';
import { RoomDirectory, type Notice, type RoomSnapshot } from '../rooms.ts';
import { NetError, type NetCaps, type PeerId, type RoomBrief, type RoomDetail, type SendMode } from '../types.ts';

type ResValue = RoomDetail | RoomBrief[] | PeerId[];
import {
	PROTOCOL_VERSION,
	decodeData,
	decodeText,
	encodeData,
	encodeText,
	type C2S,
	type PeerSignal,
	type S2C,
	type S2CEvent,
} from '../ws/protocol.ts';
import type { WsLike } from './conn.ts';

/**
 * The server-side world: connections, the shared {@link RoomDirectory}, and a simulated network
 * laid over a real one.
 *
 * ## Why a TCP server pretends to lose packets
 *
 * Everything here really travels over WebSocket, which is TCP — nothing is ever truly lost. The
 * point is the opposite of realism: the game must be developed against a transport that behaves
 * like the one it ships on. So in dev mode the server reports `unreliable: true` and the
 * impairment engine drops, reorders and duplicates anything sent unreliably, exactly as Steam's
 * UDP path would. Run it with `--honest` for a public relay and it stops pretending: no
 * impairment, `unreliable: false`, and the netcode takes the reliable-only path for real.
 *
 * ## One hop of impairment, not two
 *
 * A packet from p1 to p2 physically goes p1 → server → p2, but impairment is applied **once**,
 * keyed on the logical pair (p1, p2). Charging both hops would make a configured 50 ms behave as
 * 100 and stop the numbers matching what Steam's direct connection would give.
 */
export class ServerHub {
	readonly clock = new RealClock();
	readonly rng: Rng;
	readonly impair: Impairer;
	readonly caps: NetCaps;

	private readonly dir: RoomDirectory;
	private readonly conns = new Map<PeerId, Conn>();
	/** Members of a {@link restore}d room not connected yet, and the signalling waiting for them. */
	private readonly kept = new Map<PeerId, S2C[]>();
	private keptTimer?: ReturnType<typeof setTimeout>;
	private nextPeer = 1;
	readonly stats = { sent: 0, dropped: 0, bytes: 0 };

	readonly opts: ServerHubOpts;
	private readonly idleTimeoutMs: number;
	private readonly pingIntervalMs: number;
	private reapTimer?: ReturnType<typeof setInterval>;

	constructor(opts: ServerHubOpts = {}) {
		this.opts = opts;
		this.rng = new Rng(opts.seed ?? String(Date.now()));
		this.impair = new Impairer(this.clock, this.rng, opts.impair ?? PERFECT);
		this.dir = new RoomDirectory({
			maxMembers: opts.maxMembers ?? 4,
			maxRooms: opts.maxRooms,
			roomId: opts.roomId,
			rejectHostIdentity: opts.rejectHostIdentity,
		});
		const honest = opts.honest ?? false;
		// A socket can die without ever firing `close` (a killed process, a dropped wifi card on a
		// dev machine). Left alone that leaves a room nobody can rejoin, which §12.2 calls out as
		// the thing that "開開埋埋好易堆一堆殭屍房" — easy to accumulate during exactly this kind of
		// development. `kill()` below reuses the *normal* close path, so a reaped peer is cleaned up
		// exactly like a peer that closed on its own — no second code path to keep in sync.
		//
		// **The server asks; it does not wait to be told.** This window used to be 150 s because the
		// only proof of life was the client's own `keepalive` message, and a browser throttles a
		// background tab's timers to roughly once a minute — so anything shorter reaped the *other*
		// tab of whoever was testing two clients on one machine, while they were looking at the
		// first one. The hub now sends a protocol-level ping every {@link pingIntervalMs} instead,
		// and the pong comes back without the far end's JavaScript running at all (see `conn.ts`) —
		// so a throttled tab is no longer indistinguishable from a dead one, and the window can be
		// what it should have been all along: three missed pings.
		this.pingIntervalMs = opts.pingIntervalMs ?? 10_000;
		this.idleTimeoutMs = opts.idleTimeoutMs ?? Math.max(30_000, this.pingIntervalMs * 3 + 5_000);
		if (this.idleTimeoutMs > 0) {
			const tick = Math.max(200, Math.min(this.pingIntervalMs, this.idleTimeoutMs / 2));
			this.reapTimer = setInterval(() => this.sweep(), tick);
			this.reapTimer.unref?.();
		}
		this.caps = {
			listRooms: opts.listRooms ?? true,
			roomMetadata: true,
			invite: true,
			kick: true,
			// Both held by `RoomDirectory`, which only this process can read: the password is checked
			// and the ban list consulted before a join is admitted, so a modified client changes
			// neither. See `NetCaps.passwords` / `NetCaps.bans` for where each one stops.
			passwords: true,
			bans: true,
			transferHost: true,
			hostAutoMigrate: true,
			unreliable: !honest,
			maxReliableBytes: 1024 * 1024,
			// Enforced even here, where TCP would happily carry more: a budget you can only exceed
			// in production is no budget. See the same rule in the loopback hub.
			maxUnreliableBytes: 1200,
			nativeRtt: true,
			maxMembers: opts.maxMembers ?? 4,
			topology: 'relay',
		};
	}

	//connections===================================================================

	/**
	 * Take over a freshly upgraded socket. The peer exists only once it says `hello`. `invited`: the
	 * host handed this connection its way in, so the room's password is not asked for. `as`: it is
	 * this member of a {@link restore}d room, and takes the place kept for them.
	 */
	attach(ws: WsLike, remote: string, opts: { invited?: boolean; as?: PeerId } = {}): void {
		let id: PeerId | null = null;
		const handleText = (s: string): void => {
			const msg = decodeText<C2S>(s);
			if (!msg) return;
			if (msg.t === 'hello') {
				if (id) return;
				if (msg.v !== PROTOCOL_VERSION) {
					// Refuse loudly. A protocol that silently half-works is far worse to debug
					// than one that says "you are version 1, I speak 2".
					this.sendTo(ws, {
						t: 'err',
						code: 'unsupported',
						message: `protocol ${msg.v} — this server speaks ${PROTOCOL_VERSION}`,
						fatal: true,
					});
					ws.close(1002);
					return;
				}
				// Untrusted JSON: a `friends` that is not an array, or a `name` that is not a string,
				// would otherwise throw below or travel on to every other peer in this shape.
				const name = typeof msg.name === 'string' ? msg.name.slice(0, MAX_NAME_LENGTH) : '';
				const avatarUrl =
					typeof msg.avatarUrl === 'string' && msg.avatarUrl.length <= MAX_AVATAR_URL_LENGTH
						? msg.avatarUrl
						: undefined;
				const friends = Array.isArray(msg.friends)
					? msg.friends.filter((f): f is string => typeof f === 'string')
					: [];
				// Anything that is not a plausible token is treated as no token: the peer is then
				// banned by connection, which is the weaker ban, never a wrong one.
				const token =
					typeof msg.token === 'string' &&
					msg.token.length >= MIN_TOKEN_LENGTH &&
					msg.token.length <= MAX_TOKEN_LENGTH
						? msg.token
						: undefined;
				const wanted =
					this.opts.clientIds &&
					typeof msg.id === 'string' &&
					CLIENT_ID.test(msg.id) &&
					!this.conns.has(msg.id)
						? msg.id
						: undefined;
				const back = opts.as !== undefined ? this.kept.get(opts.as) : undefined;
				id = back ? opts.as! : (wanted ?? `p${this.nextPeer++}`);
				const now = Date.now();
				this.conns.set(id, {
					id,
					ws,
					name,
					remote,
					frozen: false,
					away: false,
					since: now,
					lastSeen: now,
					friends,
				});
				if (!back) {
					this.dir.addPeer(id, name, avatarUrl, token, opts.invited);
					this.sendTo(ws, { t: 'welcome', v: PROTOCOL_VERSION, id, caps: this.caps });
					return;
				}
				this.kept.delete(id);
				this.dir.claimPeer(id, name, avatarUrl, token);
				const room = this.dir.detail(this.dir.roomIds()[0]!);
				this.sendTo(ws, { t: 'welcome', v: PROTOCOL_VERSION, id, caps: this.caps, room });
				for (const msg of back) this.sendTo(ws, msg);
				return;
			}
			if (!id) return; // anything before hello is ignored
			const c = this.conns.get(id);
			if (c) c.lastSeen = Date.now();
			// A keepalive is only ever the frame itself — `lastSeen` above is the whole point of
			// it, and it carries no `rid`, so it must not reach `onRequest` (which would answer a
			// request that was never made).
			if (msg.t === 'keepalive') return;
			// Signalling carries no `rid` either, and routing it through `onRequest` would answer
			// a call nobody made. It is a forward, not a request.
			if (msg.t === 'sig') return this.onSignal(id, msg.to, msg.sig);
			this.onRequest(id, msg);
		};
		ws.on({
			text: (s) => {
				// Network input. Under node a throw here is an uncaught exception, and when a player's
				// game hosts this server that process is their Electron main process — so a malformed
				// message must cost the sender its message, never everyone their server.
				try {
					handleText(s);
				} catch (err) {
					console.warn(`[netlobby] dropped a malformed message from ${id ?? remote}:`, err);
				}
			},
			binary: (b) => {
				if (!id) return;
				const c = this.conns.get(id);
				if (c) c.lastSeen = Date.now();
				this.onData(id, b);
			},
			// The answer to our own ping, and the one kind of proof of life that does not depend on
			// the client having any working code left — see `conn.ts`.
			pong: () => {
				if (!id) return;
				const c = this.conns.get(id);
				if (c) c.lastSeen = Date.now();
			},
			close: (why) => {
				if (!id) return;
				const gone = id;
				id = null;
				this.conns.delete(gone);
				this.route(gone, this.dir.removePeer(gone, why ?? 'quit'));
				this.impair.forget(gone);
			},
		});
	}

	changeDoor(...args: Parameters<RoomDirectory['changeDoor']>): void {
		this.route(args[0], this.dir.changeDoor(...args));
	}

	/** The room of a hub that runs one, to be carried on by another machine. */
	carry(): RoomSnapshot {
		return this.dir.snapshot(this.dir.roomIds()[0]!);
	}

	/**
	 * Run a room another hub gave up ({@link carry}). Every member keeps their place and data until
	 * they connect ({@link attach} with `as`); who has not by `graceMs` has left.
	 */
	restore(snapshot: RoomSnapshot, hostId: PeerId, graceMs: number): void {
		this.dir.restore(snapshot, hostId);
		for (const m of snapshot.members) this.kept.set(m.id, []);
		this.keptTimer = setTimeout(() => {
			for (const id of [...this.kept.keys()]) {
				this.kept.delete(id);
				this.route(id, this.dir.removePeer(id, 'timeout'));
			}
		}, graceMs);
	}

	/** How many members of a {@link restore}d room are still to connect. */
	get awaiting(): number {
		return this.kept.size;
	}

	get connected(): number {
		return this.conns.size;
	}

	socketOf(id: PeerId): WsLike | undefined {
		return this.conns.get(id)?.ws;
	}

	/**
	 * Tell the rest of the room that the member on this connection is out of contact, or back. How
	 * long they may stay away is the caller's to judge meanwhile.
	 */
	note(ws: WsLike, state: 'unstable' | 'connected'): void {
		const conn = [...this.conns.values()].find((c) => c.ws === ws);
		if (!conn) return;
		const { id } = conn;
		conn.away = state === 'unstable';
		conn.lastSeen = Date.now();
		for (const room of this.dir.roomIds()) {
			const { members } = this.dir.detail(room);
			if (!members.some((m) => m.id === id)) continue;
			for (const m of members) if (m.id !== id) this.reply(m.id, { t: 'ev', ev: 'peerState', id, state });
		}
	}

	/** Peers currently connected, for the control page. */
	snapshot(): ControlState {
		return {
			caps: this.caps,
			base: this.impair.base,
			stats: { ...this.stats },
			peers: [...this.conns.values()].map((c) => ({
				id: c.id,
				name: c.name,
				remote: c.remote,
				frozen: c.frozen,
				uptimeSec: Math.round((Date.now() - c.since) / 1000),
				room: this.dir.roomIds().find((r) => this.dir.detail(r).members.some((m) => m.id === c.id)) ?? null,
				friends: [...c.friends],
			})),
			rooms: this.dir.roomIds().map((r) => this.dir.detail(r)),
			links: this.linkMatrix(),
		};
	}

	//control panel=================================================================

	setBase(im: LinkImpair): void {
		this.impair.base = { ...im };
	}

	setPreset(name: PresetName): void {
		this.setBase(PRESETS[name]);
	}

	setLink(from: PeerId, to: PeerId, im: LinkImpair | null): void {
		this.impair.setLink(from, to, im);
	}

	/**
	 * Overwrite `id`'s declared friend list — how the control page fakes a friend relationship
	 * post-connect, since two dev-server peers cannot know each other's id before they connect.
	 */
	setFriends(id: PeerId, friends: PeerId[]): void {
		const c = this.conns.get(id);
		if (c) c.friends = [...friends];
	}

	getFriends(id: PeerId): PeerId[] {
		return [...(this.conns.get(id)?.friends ?? [])];
	}

	/** Cut the socket — what alt-F4 looks like from the other side. */
	kill(id: PeerId): void {
		this.conns.get(id)?.ws.destroy();
	}

	/**
	 * Keep the socket open but stop all traffic in both directions — a hung machine or a pulled
	 * cable. Nastier than {@link kill} and far more valuable: only this exercises the netcode's
	 * timeout path, because a killed peer announces itself and a frozen one never does.
	 *
	 * A frozen peer is not pinged and therefore ages out of {@link reapIdle} like any other silent
	 * connection. That is deliberate and is what a real hung machine does — the freeze lasts as
	 * long as the idle window, not forever.
	 */
	freeze(id: PeerId, v: boolean): void {
		const c = this.conns.get(id);
		if (c) c.frozen = v;
	}

	close(): void {
		if (this.reapTimer) clearInterval(this.reapTimer);
		clearTimeout(this.keptTimer);
		for (const c of [...this.conns.values()]) c.ws.close(1001);
		this.conns.clear();
		this.clock.stop();
	}

	/**
	 * One beat of the liveness loop: ask everyone whether they are still there, then reap whoever
	 * has not answered in far too long.
	 *
	 * Ping *after* reaping would be the same thing one tick later; pinging first is what makes the
	 * very first sweep after a connect harmless — a peer that has said nothing since `hello` has
	 * still only been quiet for a moment, and its pong is already on the way.
	 */
	private sweep(): void {
		this.pingAll();
		this.reapIdle();
	}

	/** Ping every connection that has been quiet for at least one interval. */
	pingAll(now = Date.now()): void {
		for (const c of this.conns.values()) {
			if (c.frozen || c.ws.isClosed) continue; // a frozen peer is *meant* to look dead
			if (now - c.lastSeen < this.pingIntervalMs) continue;
			c.ws.ping?.();
		}
	}

	/**
	 * Kill any connection that has sent nothing — not a request, not a pong, not a data frame — in
	 * `idleTimeoutMs`. Exposed (not just wired to the internal timer) so tests can drive it with a
	 * synthetic clock instead of waiting out a real window.
	 */
	reapIdle(now = Date.now()): PeerId[] {
		const stale: PeerId[] = [];
		for (const c of this.conns.values()) {
			if (!c.away && now - c.lastSeen > this.idleTimeoutMs) stale.push(c.id);
		}
		for (const id of stale) this.kill(id);
		return stale;
	}

	//requests======================================================================

	private onRequest(from: PeerId, msg: C2S): void {
		// The request's own trip to the directory costs a hop, so a room list on a bad connection
		// feels slow rather than instant.
		this.hop(from, HUB, 'reliable', () => {
			if (!this.conns.has(from)) return;
			try {
				const { value, notices } = this.apply(from, msg);
				this.route(from, notices, () => this.reply(from, { t: 'res', rid: rid(msg), ok: true, value }));
			} catch (e) {
				const err = e instanceof NetError ? e : new NetError('transport', String(e));
				this.reply(from, {
					t: 'res',
					rid: rid(msg),
					ok: false,
					code: err.code,
					message: err.message,
					peer: err.peer,
				});
			}
		});
	}

	private apply(from: PeerId, msg: C2S): { value?: ResValue; notices: Notice[] } {
		switch (msg.t) {
			case 'listRooms':
				return { value: this.dir.list({ filters: msg.filters, max: msg.max }), notices: [] };
			case 'roomDetail':
				return { value: this.dir.detail(msg.id), notices: [] };
			case 'createRoom': {
				const r = this.dir.create(from, msg.opts);
				return { value: r.room, notices: r.notices };
			}
			case 'joinRoom': {
				const r = this.dir.join(from, msg.id, msg.password);
				return { value: r.room, notices: r.notices };
			}
			case 'leaveRoom':
				return { notices: this.dir.leave(from, 'quit') };
			case 'setRoomData':
				return { notices: this.dir.setRoomData(from, msg.patch) };
			case 'setSelfData':
				return { notices: this.dir.setSelfData(from, msg.patch) };
			case 'setJoinable':
				return { notices: this.dir.setJoinable(from, msg.v) };
			case 'kick':
				return { notices: this.dir.kick(from, msg.target, msg.ban === true) };
			case 'transferHost':
				return { notices: this.dir.transferHost(from, msg.target) };
			case 'getFriends':
				return { value: this.getFriends(from), notices: [] };
			default:
				throw new NetError('unsupported', `unknown request ${(msg as { t: string }).t}`);
		}
	}

	/**
	 * Deliver each notice down its own logical link. The actor's own copy rides the directory
	 * link so that it is ordered ahead of the reply — by the time `res` lands, the client's view
	 * is already current, which is what makes `await createRoom()` mean what callers assume.
	 */
	private route(from: PeerId, notices: readonly Notice[], then?: () => void): void {
		let selfSeen = false;
		for (const n of notices) {
			const payload: S2C[] = [{ t: 'room', room: n.room }, ...n.events.map((e) => ({ t: 'ev', ...e }) as S2C)];
			if (n.to === from) {
				selfSeen = true;
				this.hop(HUB, from, 'reliable', () => {
					for (const p of payload) this.reply(from, p);
					then?.();
				});
			} else {
				this.hop(from, n.to, 'reliable', () => {
					for (const p of payload) this.reply(n.to, p);
				});
			}
		}
		if (!selfSeen && then) this.hop(HUB, from, 'reliable', then);
	}

	//signalling====================================================================

	/**
	 * Forward one WebRTC signalling blob between two members of the same room, without looking
	 * inside it. That opacity is deliberate: the day the handshake grows a field, only the two
	 * clients change, and this server — possibly an old one, possibly someone else's — keeps
	 * working.
	 *
	 * Undeliverable blobs are dropped in silence rather than answered with an error. The handshake
	 * has its own deadline and falls back to this relay when it expires, so an error here would
	 * only be a second, noisier way of saying what the timeout already says — and on a peer that
	 * has just left, the *expected* outcome.
	 *
	 * Note what this does **not** do: nothing that follows travels through here. Once the channel
	 * opens, the game's packets go peer-to-peer and this server never sees them again, which is
	 * the entire reason the fast lane exists.
	 */
	private onSignal(from: PeerId, to: PeerId, sig: PeerSignal): void {
		if (!this.dir.isTogether(from, to)) return;
		const msg: S2C = { t: 'sig', from, sig };
		const kept = this.kept.get(to);
		if (kept) kept.push(msg);
		else this.hop(from, to, 'reliable', () => this.reply(to, msg));
	}

	//data==========================================================================

	private onData(from: PeerId, buf: Uint8Array): void {
		const d = decodeData(buf);
		if (!d) return;
		const effective: SendMode = this.caps.unreliable ? d.mode : 'reliable';
		const limit = d.mode === 'unreliable' ? this.caps.maxUnreliableBytes : this.caps.maxReliableBytes;
		if (d.payload.byteLength > limit) {
			this.reply(from, {
				t: 'err',
				code: 'msg_too_large',
				message: `${d.payload.byteLength} bytes exceeds the ${d.mode} limit of ${limit}`,
				fatal: false,
			});
			return;
		}

		const targets = d.peer === 'all' ? this.dir.othersInRoom(from) : [d.peer];
		for (const to of targets) {
			if (!this.dir.isTogether(from, to)) {
				this.reply(from, {
					t: 'err',
					code: 'no_such_peer',
					message: `${to} is not in this room`,
					peer: to,
					fatal: false,
				});
				continue;
			}
			const frame = encodeData(from, d.ch, effective, d.payload);
			this.hop(from, to, effective, () => this.conns.get(to)?.ws.sendBinary(frame), frame.byteLength);
		}
	}

	//plumbing======================================================================

	/** Schedule one delivery through the impairment engine, respecting freeze in both directions. */
	private hop(from: PeerId, to: PeerId, mode: SendMode, run: () => void, bytes = 0): void {
		if (this.isFrozen(from) || this.isFrozen(to)) {
			this.stats.dropped++;
			return;
		}
		const ok = this.impair.dispatch(from, to, mode, () => {
			// Re-check on arrival: a peer can freeze or vanish while a packet is in flight, which
			// is exactly the window a timeout bug hides in.
			if (this.isFrozen(to)) {
				this.stats.dropped++;
				return;
			}
			this.stats.sent++;
			this.stats.bytes += bytes;
			run();
		});
		if (!ok) this.stats.dropped++;
	}

	private isFrozen(id: PeerId): boolean {
		return id !== HUB && (this.conns.get(id)?.frozen ?? false);
	}

	private reply(to: PeerId, msg: S2C): void {
		const c = this.conns.get(to);
		if (c && !c.ws.isClosed) c.ws.sendText(encodeText(msg));
	}

	private sendTo(ws: WsLike, msg: S2C): void {
		if (!ws.isClosed) ws.sendText(encodeText(msg));
	}

	private linkMatrix(): LinkRow[] {
		const ids = [...this.conns.keys()];
		const out: LinkRow[] = [];
		for (const from of ids) {
			for (const to of ids) {
				if (from === to) continue;
				out.push({ from, to, impair: this.impair.impairFor(from, to) });
			}
		}
		return out;
	}
}

const HUB = 'hub';
/** Caps on what a `hello` may ask every other peer to store and display. */
const MAX_NAME_LENGTH = 64;
/** Never the shape of a hub-assigned id (`p1`), so a chosen id cannot collide with a later one. */
const CLIENT_ID = /^c[A-Za-z0-9_-]{7,31}$/;
const MAX_AVATAR_URL_LENGTH = 2048;
/** An identity token shorter than this is too guessable to ban by; longer is a memory lever. */
const MIN_TOKEN_LENGTH = 16;
const MAX_TOKEN_LENGTH = 128;

const rid = (m: C2S): number => ('rid' in m ? m.rid : 0);

export type ServerHubOpts = {
	seed?: string;
	impair?: LinkImpair;
	maxMembers?: number;
	/**
	 * Cap on how many rooms may exist at once. Absent means no cap, which is what a relay wants.
	 *
	 * **`1` is the interesting value**, and it is what a game hosting its own match should pass:
	 * the server exists to carry one room, so there is no room list to browse, a joiner goes
	 * straight into the only room there is, and nobody who reaches the port can open a second one
	 * beside it. Enforcing that in the game's UI instead would constrain only the copy of the game
	 * that ships with it — the socket is open to anything.
	 */
	maxRooms?: number;
	/** Public-relay mode: no pretending to be UDP, no impairment controls. */
	honest?: boolean;
	/** A public deployment may want room codes only, so the list cannot be scraped. */
	listRooms?: boolean;
	/**
	 * Kill a connection that has sent nothing for this long. `0` disables reaping *and* the pings.
	 * Defaults to three ping intervals plus slack.
	 */
	idleTimeoutMs?: number;
	/** How often to ping a quiet connection. Default 10 s. */
	pingIntervalMs?: number;
	/** Name the next room — see `RoomDirectoryOpts.roomId`. */
	roomId?: () => string;
	/**
	 * Let a client keep the peer id it asks for in `hello`. For a hub one player runs for their own
	 * room, where each client already has an id that the rest of its session uses. A shared relay
	 * leaves this off: ids there are the server's to hand out.
	 */
	clientIds?: boolean;
	rejectHostIdentity?: boolean;
};

type Conn = {
	id: PeerId;
	ws: WsLike;
	name: string;
	remote: string;
	frozen: boolean;
	since: number;
	lastSeen: number;
	/** Out of contact, by {@link ServerHub.note}: not reaped. */
	away: boolean;
	/** Dev-server make-believe friend list — see the note on `C2S['hello']`. */
	friends: PeerId[];
};

export type LinkRow = { from: PeerId; to: PeerId; impair: LinkImpair };

export type ControlState = {
	caps: NetCaps;
	base: LinkImpair;
	stats: { sent: number; dropped: number; bytes: number };
	peers: {
		id: PeerId;
		name: string;
		remote: string;
		frozen: boolean;
		uptimeSec: number;
		room: string | null;
		friends: PeerId[];
	}[];
	rooms: unknown[];
	links: LinkRow[];
};

export type { S2CEvent };
