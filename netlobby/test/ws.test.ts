import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type Socket } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { ServerHub, type ServerHubOpts } from '../src/hub/hub';
import { WsSocket } from '../server/wsframe';
import { Ch, PRESETS, WsLobby, type INetLobby } from '../src/index';
import { runConformance, type Harness } from './conformance';

/**
 * The same assertions as the loopback suite, over a **real** WebSocket connection to a real
 * server — hand-rolled framing, JSON control traffic, binary payloads, the lot.
 *
 * This is where the abstraction earns its keep. Development happens against the in-process
 * adapter because it is instant and deterministic, but the thing that ships talks over a socket,
 * and only running one suite against both proves they agree. It runs headless in node, so it is
 * CI-cheap: no browser, no manual steps.
 */

const started: { server: Server; hub: ServerHub }[] = [];

/** A server on an ephemeral port, so tests never collide with a dev server someone left running. */
async function startServer(
	opts: ServerHubOpts = {}
): Promise<{ url: string; hub: ServerHub; stop: () => Promise<void> }> {
	const hub = new ServerHub(opts);
	const server = createServer((_, res) => res.writeHead(404).end());
	server.on('upgrade', (req, socket, head) => {
		const ws = WsSocket.accept(req, socket, head);
		if (ws) hub.attach(ws, 'test');
		else socket.destroy();
	});
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
	const port = (server.address() as { port: number }).port;
	started.push({ server, hub });
	return {
		url: `ws://127.0.0.1:${port}`,
		hub,
		stop: () =>
			new Promise<void>((r) => {
				hub.close();
				server.close(() => r());
			}),
	};
}

afterAll(async () => {
	for (const { server, hub } of started) {
		hub.close();
		await new Promise<void>((r) => server.close(() => r()));
	}
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Poll until `done()` or the deadline. Beats a fixed sleep whenever the wait is variable. */
async function waitFor(done: () => boolean, timeoutMs = 8000): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (!done() && Date.now() < end) await sleep(20);
}

function wsHarness(opts: ServerHubOpts = {}): () => Promise<Harness> {
	return async () => {
		const { url, stop } = await startServer(opts);
		const expectedCaps = new ServerHub(opts).caps;
		const made: INetLobby[] = [];
		const tokens = new Map<INetLobby, string>();
		const connect = async (name: string, identityToken: string): Promise<INetLobby> => {
			const l = new WsLobby(url, { name, identityToken, requestTimeoutMs: 4000 });
			await l.init();
			made.push(l);
			tokens.set(l, identityToken);
			return l;
		};
		return {
			name: 'websocket',
			expectedCaps,
			async make(n) {
				const out: INetLobby[] = [];
				for (let i = 0; i < n; i++) out.push(await connect(`p${i + 1}`, `identity-token-of-p${i + 1}`));
				return out;
			},
			// A real reconnect: the old socket closes, a new one opens and gets a new peer id from the
			// server. Only the token carries over — which is precisely what a restarted game keeps.
			async reconnect(peer) {
				const token = tokens.get(peer)!;
				const name = peer.self?.name ?? 'again';
				peer.dispose();
				await sleep(25);
				return connect(name, token);
			},
			// Real sockets, real time: there is no queue to drain, so settling is just waiting
			// long enough for anything in flight to land. Kept small — the tests configure no
			// latency, so this is only covering event-loop turnaround.
			settle: () => sleep(25),
			async teardown() {
				for (const l of made) l.dispose();
				await stop();
			},
		};
	};
}

describe('websocket (relay, unreliable emulated)', () => {
	runConformance(wsHarness({ seed: 'ws-conformance' }));
});

describe('websocket (honest relay, reliable-only)', () => {
	// `--honest` is what a public deployment runs: no pretending to be UDP. The contract must not
	// change just because the transport got worse.
	runConformance(wsHarness({ seed: 'ws-honest', honest: true }));
});

describe('websocket transport specifics', () => {
	/**
	 * The unforwarded-port case, made deterministic: something accepts the TCP connection and then
	 * says nothing, so the upgrade never completes. Without a deadline `init` would wait for the OS.
	 */
	async function silentServer(): Promise<{ url: string; stop: () => Promise<void> }> {
		const sockets: Socket[] = [];
		const server = createTcpServer((s) => sockets.push(s));
		await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
		const port = (server.address() as { port: number }).port;
		return {
			url: `ws://127.0.0.1:${port}`,
			stop: () =>
				new Promise<void>((r) => {
					for (const s of sockets) s.destroy();
					server.close(() => r());
				}),
		};
	}

	it('gives up on a handshake that never completes, with a message a player can act on', async () => {
		const { url, stop } = await silentServer();
		const lobby = new WsLobby(url, { name: 'a', handshakeTimeoutMs: 150 });
		const t0 = Date.now();
		await expect(lobby.init()).rejects.toMatchObject({
			code: 'transport',
			message: expect.stringContaining('no answer'),
		});
		expect(Date.now() - t0).toBeLessThan(2000);
		lobby.dispose();
		await stop();
	});

	it('a dispose while connecting rejects the pending init instead of leaving it hanging', async () => {
		const { url, stop } = await silentServer();
		const lobby = new WsLobby(url, { name: 'a', handshakeTimeoutMs: 0 });
		const pending = lobby.init();
		setTimeout(() => lobby.dispose(), 50);
		await expect(pending).rejects.toMatchObject({ code: 'transport' });
		await stop();
	});

	/**
	 * A lobby client is *silent while it waits*, which is most of the time it exists: sitting in a
	 * waiting room for someone else to press Ready sends nothing at all. The server cannot tell
	 * that apart from a dead socket, so it reaps idle connections — and before the keepalive
	 * existed, it reaped exactly the people who were being patient. The player saw "Lost
	 * connection to the server" the next time they pressed anything.
	 */
	it('keeps a silent connection alive past the server idle timeout', async () => {
		const { url, hub, stop } = await startServer({ seed: 'idle', idleTimeoutMs: 300 });
		const a = new WsLobby(url, { name: 'a', keepaliveMs: 60 });
		await a.init();
		const room = await a.createRoom({ name: 'r', maxMembers: 4 });

		const fatal: string[] = [];
		a.on('error', (e) => {
			if (e.fatal) fatal.push(e.message);
		});

		// Well past the window, and not one request in it — only the heartbeat.
		await sleep(900);
		expect(hub.reapIdle()).toEqual([]);
		expect(fatal).toEqual([]);
		// Still a working connection, not just an un-reaped socket.
		expect((await a.getRoomDetail(room.id)).id).toBe(room.id);

		a.dispose();
		await stop();
	});

	/**
	 * The half the keepalive above cannot cover: a tab whose timers are throttled to once a minute
	 * (every background tab in every browser) sends its heartbeat far too late to prove anything.
	 * The server's own ping is answered by the client's WebSocket implementation, not by its
	 * JavaScript, so it comes back on time from a tab that is asleep, busy or mid-GC — which is
	 * what lets the idle window be seconds instead of minutes.
	 */
	it('keeps a connection with no application heartbeat at all alive, on pongs alone', async () => {
		const { url, hub, stop } = await startServer({ seed: 'ping', idleTimeoutMs: 400, pingIntervalMs: 80 });
		const a = new WsLobby(url, { name: 'a', keepaliveMs: 0 }); // nothing app-level ever sent
		await a.init();

		const fatal: string[] = [];
		a.on('error', (e) => {
			if (e.fatal) fatal.push(e.message);
		});

		await sleep(1200); // three times the window
		expect(fatal).toEqual([]);
		expect(hub.reapIdle()).toEqual([]);

		a.dispose();
		await stop();
	});

	/**
	 * And the case both heartbeats exist for: a machine that is *there* but no longer answering —
	 * the host who alt-tabbed into a hung game, or whose wifi card dropped without the socket ever
	 * closing. Nothing arrives, not even a pong, so the connection is reaped and its room is freed
	 * rather than being left in the list as a room nobody can join.
	 */
	it('still reaps a connection that has genuinely stopped answering', async () => {
		const { url, hub, stop } = await startServer({ seed: 'idle2', idleTimeoutMs: 300, pingIntervalMs: 80 });
		const a = new WsLobby(url, { name: 'a', keepaliveMs: 0 });
		const b = new WsLobby(url, { name: 'b' }); // a bystander, only ever browsing the list
		await a.init();
		await b.init();
		await a.createRoom({ name: 'r', maxMembers: 4 });
		await sleep(30);
		expect(await b.listRooms()).toHaveLength(1);

		// `freeze` is the closest thing to a hung machine there is: the socket stays open and
		// everything through it stops, in both directions — no close frame, no pong, no goodbye.
		hub.freeze(a.self!.id, true);

		await sleep(700);
		// The room went with the connection, which is the whole point: a room whose only member is
		// a dead socket is the zombie room the reaper exists to clear.
		expect(await b.listRooms()).toEqual([]);

		a.dispose();
		b.dispose();
		await stop();
	});

	it('carries binary payloads intact, including bytes that look like framing', async () => {
		const { url, stop } = await startServer({ seed: 'bytes' });
		const a = new WsLobby(url, { name: 'a' });
		const b = new WsLobby(url, { name: 'b' });
		await a.init();
		await b.init();
		const room = await a.createRoom({ name: 'r', maxMembers: 4 });
		await b.joinRoom(room.id);

		const got: number[][] = [];
		b.on('message', (m) => got.push([...m.data]));

		// 0x00/0xff/0x81/0x88 are opcode and length bytes in the WebSocket framing underneath —
		// if masking or length handling were wrong, these are the ones that would corrupt.
		const nasty = new Uint8Array([0, 255, 0x81, 0x88, 0x7e, 0x7f, 126, 127, 10, 13]);
		a.send('all', Ch.input, nasty, 'unreliable');
		a.send('all', Ch.control, new Uint8Array(600).fill(0xab), 'reliable');
		await sleep(60);

		expect(got[0]).toEqual([...nasty]);
		expect(got[1]).toHaveLength(600);
		expect(got[1]!.every((v) => v === 0xab)).toBe(true);
		a.dispose();
		b.dispose();
		await stop();
	});

	// Generous timeout on purpose: 120 reliable packets through a 5%-loss preset take seconds,
	// because each simulated retransmit delays everything queued behind it. That is the point of
	// the test, so the budget has to accommodate it rather than the other way round.
	it('drops unreliable traffic under a lossy preset but never reliable traffic', { timeout: 30_000 }, async () => {
		const { url, stop } = await startServer({ seed: 'ws-loss', impair: PRESETS.bad });
		const a = new WsLobby(url, { name: 'a' });
		const b = new WsLobby(url, { name: 'b' });
		await a.init();
		await b.init();
		const room = await a.createRoom({ name: 'r', maxMembers: 4 });
		await b.joinRoom(room.id);

		const unreliable: number[] = [];
		const reliable: number[] = [];
		b.on('message', (m) => (m.ch === Ch.input ? unreliable : reliable).push(m.data[0]!));

		for (let i = 0; i < 120; i++) {
			a.send('all', Ch.input, new Uint8Array([i]), 'unreliable');
			a.send('all', Ch.control, new Uint8Array([i]), 'reliable');
		}
		// Waiting on the outcome rather than on a stopwatch, because the reliable path's delay is
		// *cumulative*: a simulated retransmit pushes the ordering clamp forward, so every packet
		// behind it waits too. That is head-of-line blocking, faithfully — and the reason
		// per-frame input must never share a channel with anything else.
		await waitFor(() => reliable.length === 120);
		await sleep(200); // let any stragglers on the unreliable path land too

		expect(unreliable.length).toBeLessThan(120); // the point: TCP underneath, UDP behaviour on top
		expect(unreliable.length).toBeGreaterThan(20);
		expect(reliable).toEqual([...Array(120).keys()]); // in order, none missing
		a.dispose();
		b.dispose();
		await stop();
	});

	it('a frozen peer goes silent without closing — the case that exercises timeouts', async () => {
		const { url, hub, stop } = await startServer({ seed: 'freeze' });
		const a = new WsLobby(url, { name: 'a' });
		const b = new WsLobby(url, { name: 'b', requestTimeoutMs: 300 });
		await a.init();
		await b.init();
		const room = await a.createRoom({ name: 'r', maxMembers: 4 });
		await b.joinRoom(room.id);
		await sleep(30);

		let received = 0;
		b.on('message', () => received++);
		hub.freeze(b.self!.id, true);

		a.send('all', Ch.input, new Uint8Array([1]), 'unreliable');
		await sleep(80);
		expect(received).toBe(0); // silent...
		expect(a.room!.members).toHaveLength(2); // ...but still a member; nobody was told anything

		// And its own requests hang rather than fail fast, which is exactly why netcode needs its
		// own timeout rather than trusting the transport to report a dead peer.
		await expect(b.setSelfData({ ready: '1' })).rejects.toMatchObject({ code: 'transport' });

		hub.freeze(b.self!.id, false);
		a.send('all', Ch.input, new Uint8Array([2]), 'unreliable');
		await sleep(80);
		expect(received).toBe(1);

		a.dispose();
		b.dispose();
		await stop();
	});

	it('reports a peer its own declared friend list, and it is editable after connecting', async () => {
		const { url, hub, stop } = await startServer({ seed: 'friends' });
		const a = new WsLobby(url, { name: 'a', friends: ['p999'] });
		const b = new WsLobby(url, { name: 'b' });
		await a.init();
		await b.init();

		// Declared at hello time.
		expect(await a.getFriends()).toEqual(['p999']);
		// Nobody declared any friends for b.
		expect(await b.getFriends()).toEqual([]);

		// The control page can only pair two peers up *after* both have connected and it knows
		// their ids — that's the whole reason this is a separate settable, not just `hello`.
		hub.setFriends(b.self!.id, [a.self!.id]);
		expect(await b.getFriends()).toEqual([a.self!.id]);
		// a's own list is untouched by setting b's.
		expect(await a.getFriends()).toEqual(['p999']);

		a.dispose();
		b.dispose();
		await stop();
	});

	it('reaps a connection that has gone silent, cleaning up its room like a normal disconnect', async () => {
		// A generous idleTimeoutMs so the automatic timer (which ticks at most every 10s) cannot
		// possibly fire mid-test; the test drives reapIdle() itself with a synthetic "now" instead
		// of waiting out a real timeout.
		const { url, hub, stop } = await startServer({ seed: 'reap', idleTimeoutMs: 3_600_000 });
		const a = new WsLobby(url, { name: 'a' });
		await a.init();
		await a.createRoom({ name: 'r', maxMembers: 4 });
		expect(hub.snapshot().rooms).toHaveLength(1);

		const stale = hub.reapIdle(Date.now() + 2 * 3_600_000);
		expect(stale).toEqual([a.self!.id]);

		// Reaped through the same socket-close path a real disconnect takes: the peer is forgotten
		// and, being the room's only member, the room goes with it — no second "peer vanished"
		// code path to keep in sync with the normal one.
		await waitFor(() => hub.snapshot().peers.length === 0);
		expect(hub.snapshot().rooms).toHaveLength(0);

		await stop();
	});

	it('hosts a single room and refuses a second, when the server was started for one match', async () => {
		// What a game hosting its own match runs (`maxRooms: 1`). The point of enforcing it on the
		// server rather than in the game's UI is this test's second half: the refusal has to hold
		// for a client that never saw that UI.
		const { url, hub, stop } = await startServer({ maxRooms: 1 });
		const host = new WsLobby(url, { name: 'host' });
		const other = new WsLobby(url, { name: 'other' });
		await host.init();
		await other.init();

		await host.createRoom({ name: 'the match', maxMembers: 4 });
		expect(hub.snapshot().rooms).toHaveLength(1);

		await expect(other.createRoom({ name: 'mine too', maxMembers: 4 })).rejects.toThrow(/single room/);
		expect(hub.snapshot().rooms).toHaveLength(1);

		// The one room is still there to be found and joined — a single-room server is not a
		// closed one, it is a server with nothing to browse.
		const rooms = await other.listRooms();
		expect(rooms).toHaveLength(1);
		await other.joinRoom(rooms[0]!.id);
		expect(other.room?.members).toHaveLength(2);

		host.dispose();
		other.dispose();
		await stop();
	});

	it('frees the single-room slot once that room is empty again', async () => {
		// Otherwise a host that left could never host again without restarting the process.
		const { url, hub, stop } = await startServer({ maxRooms: 1 });
		const a = new WsLobby(url, { name: 'a' });
		await a.init();
		await a.createRoom({ name: 'first', maxMembers: 4 });
		await a.leaveRoom();
		await waitFor(() => hub.snapshot().rooms.length === 0);

		await expect(a.createRoom({ name: 'second', maxMembers: 4 })).resolves.toBeDefined();
		a.dispose();
		await stop();
	});

	it('refuses a client speaking the wrong protocol version', async () => {
		const { url, stop } = await startServer({});
		const ws = new WebSocket(url);
		ws.binaryType = 'arraybuffer';
		const closed = new Promise<string>((resolve) => {
			ws.onmessage = (e) => resolve(String(e.data));
		});
		await new Promise<void>((r) => (ws.onopen = () => r()));
		ws.send(JSON.stringify({ t: 'hello', v: 999, name: 'ancient' }));

		// Loudly, with the versions named. A protocol that silently half-works is far worse to
		// debug than one that refuses.
		const msg = JSON.parse(await closed);
		expect(msg).toMatchObject({ t: 'err', code: 'unsupported', fatal: true });
		expect(msg.message).toContain('999');
		ws.close();
		await stop();
	});

	/**
	 * A raw client, so the test sees every frame the server sends rather than what `WsLobby` chose
	 * to keep — the password must be in none of them, whatever is asked.
	 */
	async function rawClient(
		url: string,
		name: string
	): Promise<{ frames: string[]; ask: (msg: object) => Promise<any>; close: () => void }> {
		const ws = new WebSocket(url);
		const frames: string[] = [];
		const waiting = new Map<number, (v: unknown) => void>();
		let welcome!: () => void;
		const welcomed = new Promise<void>((r) => (welcome = r));
		ws.onmessage = (e) => {
			if (typeof e.data !== 'string') return;
			frames.push(e.data);
			const msg = JSON.parse(e.data);
			if (msg.t === 'welcome') welcome();
			if (msg.t === 'res') waiting.get(msg.rid)?.(msg);
		};
		await new Promise<void>((r) => (ws.onopen = () => r()));
		ws.send(JSON.stringify({ t: 'hello', v: 1, name }));
		await welcomed;
		let rid = 1;
		return {
			frames,
			ask: (msg) =>
				new Promise((resolve) => {
					const id = rid++;
					waiting.set(id, resolve);
					ws.send(JSON.stringify({ ...msg, rid: id }));
				}),
			close: () => ws.close(),
		};
	}

	it('never sends a room password to anyone, members included', async () => {
		const { url, hub, stop } = await startServer({ seed: 'pw-wire' });
		const secret = 'pw-that-must-stay-on-the-server';
		const host = await rawClient(url, 'host');
		const guest = await rawClient(url, 'guest');
		const created = await host.ask({ t: 'createRoom', opts: { name: 'r', maxMembers: 4, password: secret } });
		expect(created).toMatchObject({ ok: true, value: { locked: true } });
		const id = created.value.id as string;

		expect(await guest.ask({ t: 'listRooms' })).toMatchObject({ ok: true, value: [{ id, locked: true }] });
		expect(await guest.ask({ t: 'roomDetail', id })).toMatchObject({ ok: true, value: { locked: true } });
		// What used to happen: the client compared, so a client that skipped the comparison was in.
		expect(await guest.ask({ t: 'joinRoom', id })).toMatchObject({ ok: false, code: 'wrong_password' });
		expect(await guest.ask({ t: 'joinRoom', id, password: 'guess' })).toMatchObject({
			ok: false,
			code: 'wrong_password',
		});
		expect(await guest.ask({ t: 'joinRoom', id, password: secret })).toMatchObject({ ok: true });
		await sleep(25);

		for (const f of [...host.frames, ...guest.frames]) expect(f).not.toContain(secret);
		// The control page is a client of the server too.
		expect(JSON.stringify(hub.snapshot())).not.toContain(secret);
		host.close();
		guest.close();
		await stop();
	});

	it('a banned client that reconnects is refused by the server, not by the host', async () => {
		// What used to happen: every connection got a fresh peer id, the ban list in room data named
		// the old one, and pressing Join again walked straight back in.
		const { url, stop } = await startServer({ seed: 'ban-reconnect' });
		const token = 'a-token-that-outlives-the-socket';
		const a = new WsLobby(url, { name: 'a', identityToken: 'the-host-has-one-too' });
		const b = new WsLobby(url, { name: 'b', identityToken: token });
		await a.init();
		await b.init();
		const room = await a.createRoom({ name: 'r', maxMembers: 4 });
		await b.joinRoom(room.id);
		const oldId = b.self!.id;
		await a.kick(oldId, 'griefing', { ban: true });
		b.dispose();

		const b2 = new WsLobby(url, { name: 'b, again', identityToken: token });
		await b2.init();
		expect(b2.self!.id).not.toBe(oldId);
		await expect(b2.joinRoom(room.id)).rejects.toMatchObject({ code: 'banned' });
		// Refused before it was admitted — the host never had to see it and kick it again.
		expect(a.room!.members.map((m) => m.id)).toEqual([a.self!.id]);
		a.dispose();
		b2.dispose();
		await stop();
	});

	it('a ban against a client with no identity token lasts as long as its connection', async () => {
		// The documented floor, not a feature: with nothing that outlives the socket to go on, the
		// socket is what gets banned. A client that wants its bans to stick has to bring a token.
		const { url, stop } = await startServer({ seed: 'ban-no-token' });
		const a = new WsLobby(url, { name: 'a' });
		const b = new WsLobby(url, { name: 'b' });
		await a.init();
		await b.init();
		const room = await a.createRoom({ name: 'r', maxMembers: 4 });
		await b.joinRoom(room.id);
		await a.kick(b.self!.id, undefined, { ban: true });
		await sleep(25);
		await expect(b.joinRoom(room.id)).rejects.toMatchObject({ code: 'banned' });

		b.dispose();
		const b2 = new WsLobby(url, { name: 'b' });
		await b2.init();
		await expect(b2.joinRoom(room.id)).resolves.toMatchObject({ id: room.id });
		a.dispose();
		b2.dispose();
		await stop();
	});
});
