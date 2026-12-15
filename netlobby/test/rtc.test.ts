import { createServer, type Server } from 'node:http';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ServerHub, type ServerHubOpts } from '../src/hub/hub';
import { WsSocket } from '../server/wsframe';
import { Ch, WsLobby, type INetLobby } from '../src/index';
import { runConformance, type Harness } from './conformance';
import { FakeRtcWorld } from './fakeRtc';

/**
 * The hybrid transport: a WebSocket for everything reliable, a WebRTC datachannel for the fast
 * lane, and an automatic fallback to the socket for every peer that cannot have one.
 *
 * The whole point of this file is the last clause. A mesh that works when the network is friendly
 * is not the hard part — the hard part is that a room where one pair is direct and another pair is
 * relayed has to be completely ordinary, invisible above the transport, and has to survive a
 * direct path appearing or vanishing in the middle of a match. So the conformance suite runs over
 * a mesh that comes up, and then the cases below take that mesh apart in the three ways a real
 * network does.
 */

const started: { server: Server; hub: ServerHub }[] = [];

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

async function waitFor(done: () => boolean, timeoutMs = 4000): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (!done() && Date.now() < end) await sleep(10);
}

/** {@link waitFor} while the clock stands still. */
async function waitForTurns(done: () => boolean, turns = 300): Promise<void> {
	for (let i = 0; i < turns && !done(); i++) await sleep(10);
}

const bytes = (...v: number[]): Uint8Array => new Uint8Array(v);

/** Three peers on one server, each with its own fake WebRTC stack, all already in one room. */
async function world(
	opts: { peers?: number; connectTimeoutMs?: number; retryMs?: number; graceMs?: number[] } = {}
): Promise<{
	rtc: FakeRtcWorld;
	hub: ServerHub;
	peers: WsLobby[];
	roomId: string;
	stop: () => Promise<void>;
}> {
	const rtc = new FakeRtcWorld();
	const { url, hub, stop } = await startServer({ seed: 'rtc' });
	const peers: WsLobby[] = [];
	const names = ['a', 'b', 'c', 'd'];
	for (let i = 0; i < (opts.peers ?? 2); i++) {
		const l = new WsLobby(url, {
			name: names[i]!,
			requestTimeoutMs: 4000,
			// Short, because the fallback path is what most of these tests are waiting on.
			rtc: {
				factory: rtc.factoryFor(names[i]!),
				connectTimeoutMs: opts.connectTimeoutMs ?? 300,
				retryMs: opts.retryMs ?? 0,
				disconnectGraceMs: opts.graceMs?.[i],
			},
		});
		await l.init();
		peers.push(l);
	}
	const room = await peers[0]!.createRoom({ name: 'r', maxMembers: 4 });
	for (const p of peers.slice(1)) await p.joinRoom(room.id);
	return {
		rtc,
		hub,
		peers,
		roomId: room.id,
		stop: async () => {
			for (const p of peers) p.dispose();
			await stop();
		},
	};
}

/** Every peer sees a direct path to every other. */
const allDirect = (peers: WsLobby[]): boolean =>
	peers.every((p) => p.links().every((l) => l.link === 'rtc')) &&
	peers.every((p) => p.links().length === peers.length - 1);

//the contract====================================================================

function rtcHarness(): () => Promise<Harness> {
	return async () => {
		const rtc = new FakeRtcWorld();
		const { url, stop } = await startServer({ seed: 'rtc-conformance' });
		const made: INetLobby[] = [];
		return {
			name: 'websocket + webrtc',
			expectedCaps: {
				listRooms: true,
				roomMetadata: true,
				invite: true,
				kick: true,
				passwords: true,
				bans: true,
				transferHost: true,
				hostAutoMigrate: true,
				unreliable: true,
				maxReliableBytes: 1024 * 1024,
				maxUnreliableBytes: 1200,
				nativeRtt: true,
				maxMembers: 4,
				topology: 'relay',
			},
			async make(n) {
				for (let i = 0; i < n; i++) {
					const name = `p${i + 1}`;
					const l = new WsLobby(url, {
						name,
						requestTimeoutMs: 4000,
						rtc: { factory: rtc.factoryFor(name), connectTimeoutMs: 1000, retryMs: 0 },
					});
					await l.init();
					made.push(l);
				}
				return made;
			},
			// Longer than the plain WebSocket harness's 25 ms: settling here has to cover a
			// handshake as well as a round trip, or half the suite would silently be testing the
			// fallback path instead of the mesh.
			settle: () => sleep(60),
			async teardown() {
				for (const l of made) l.dispose();
				await stop();
			},
		};
	};
}

describe('websocket + webrtc (hybrid)', () => {
	runConformance(rtcHarness());
});

//the fallback====================================================================

describe('hybrid transport specifics', () => {
	it('reports unreliable the moment a fast lane is asked for, not when one opens', async () => {
		const w = await world();
		try {
			// True immediately after init — before any handshake has had time to finish, and true
			// even for a peer that will turn out to be permanently relayed. See the class comment on
			// WsLobby: this number is read once, to size a redundancy budget, and the pessimistic
			// answer is the only safe one.
			expect(w.peers[0]!.caps.unreliable).toBe(true);
			expect(w.peers[0]!.rtcEnabled).toBe(true);
			// A partial mesh must never present itself as a mesh — the packet-forwarding shortcut
			// that reads this would become a detour for every relayed pair.
			expect(w.peers[0]!.caps.topology).toBe('relay');
		} finally {
			await w.stop();
		}
	});

	it('opens a direct path and stops routing input through the server', async () => {
		const w = await world();
		try {
			await waitFor(() => allDirect(w.peers));
			expect(w.peers[0]!.linkOf(w.peers[1]!.self!.id)).toBe('rtc');

			const got: number[][] = [];
			w.peers[1]!.on('message', (m) => got.push([...m.data]));

			const before = w.hub.stats.sent;
			const direct = w.rtc.direct;
			for (let i = 0; i < 5; i++) w.peers[0]!.send('all', Ch.input, bytes(i), 'unreliable');
			await waitFor(() => got.length === 5);

			expect(got).toEqual([[0], [1], [2], [3], [4]]);
			expect(w.rtc.direct - direct).toBe(5);
			// The measurement that matters: the relay carried none of it.
			expect(w.hub.stats.sent).toBe(before);
		} finally {
			await w.stop();
		}
	});

	it('falls back to the relay when no direct path is possible', async () => {
		const w = await world();
		try {
			// Set before either side gets a chance: this pair will never connect, and will never be
			// told why — exactly what a symmetric NAT looks like from inside the browser.
			w.rtc.block('a', 'b');
			await waitFor(() => w.peers[0]!.linkOf(w.peers[1]!.self!.id) === 'none', 2000);

			const got: number[][] = [];
			w.peers[1]!.on('message', (m) => got.push([...m.data]));
			w.peers[0]!.send('all', Ch.input, bytes(7), 'unreliable');
			await waitFor(() => got.length === 1);

			expect(got).toEqual([[7]]);
			expect(w.rtc.direct).toBe(0);
			// Still advertised as lossy, because from the game's side nothing has changed: it asked
			// for the fast lane and got the best one available.
			expect(w.peers[0]!.caps.unreliable).toBe(true);
		} finally {
			await w.stop();
		}
	});

	it('returns to the relay when an open channel dies mid-session', async () => {
		const w = await world();
		try {
			await waitFor(() => allDirect(w.peers));

			const got: number[][] = [];
			w.peers[1]!.on('message', (m) => got.push([...m.data]));
			const lanes: string[] = [];
			w.peers[0]!.onLink((e) => lanes.push(e.link));

			w.rtc.cut('a', 'b');
			await waitFor(() => w.peers[0]!.linkOf(w.peers[1]!.self!.id) === 'none');
			expect(lanes.at(-1)).toBe('none');

			// The half of this that matters to a player: the match carries on.
			w.peers[0]!.send('all', Ch.input, bytes(8), 'unreliable');
			await waitFor(() => got.length === 1);
			expect(got).toEqual([[8]]);
		} finally {
			await w.stop();
		}
	});

	it('relays for as long as an open path is out of contact, and goes back to it', async () => {
		const w = await world();
		try {
			await waitFor(() => allDirect(w.peers));
			const got: number[][] = [];
			w.peers[1]!.on('message', (m) => got.push([...m.data]));

			w.rtc.stall('a', 'b');
			expect(w.peers[0]!.linkOf(w.peers[1]!.self!.id)).toBe('connecting');
			w.peers[0]!.send('all', Ch.input, bytes(1), 'unreliable');
			await waitFor(() => got.length === 1);
			expect(got).toEqual([[1]]);

			const direct = w.rtc.direct;
			w.rtc.heal('a', 'b');
			expect(allDirect(w.peers)).toBe(true);
			w.peers[0]!.send('all', Ch.input, bytes(2), 'unreliable');
			await waitFor(() => got.length === 2);
			expect(w.rtc.direct).toBe(direct + 1);
		} finally {
			await w.stop();
		}
	});

	it('answers a peer that lost the path while this end still believes in it', async () => {
		const w = await world({ graceMs: [40, 60_000], retryMs: 30 });
		try {
			await waitFor(() => allDirect(w.peers));
			expect(w.peers[0]!.self!.id < w.peers[1]!.self!.id).toBe(true);
			w.rtc.stall('a', 'b');
			await waitFor(() => allDirect(w.peers));
			const direct = w.rtc.direct;
			w.peers[1]!.send('all', Ch.input, bytes(3), 'unreliable');
			expect(w.rtc.direct).toBe(direct + 1);
		} finally {
			await w.stop();
		}
	});

	it('does not hold losing a path that worked against the peer, however often it happens', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const w = await world({ retryMs: 30 });
		try {
			for (let i = 0; i < 4; i++) {
				await waitForTurns(() => allDirect(w.peers));
				expect(allDirect(w.peers)).toBe(true);
				vi.setSystemTime(Date.now() + 60_000);
				w.rtc.cut('a', 'b');
				expect(allDirect(w.peers)).toBe(false);
				w.rtc.unblock('a', 'b');
			}
		} finally {
			vi.useRealTimers();
			await w.stop();
		}
	});

	it('looks for a direct path again when the network comes back', async () => {
		const page = new EventTarget();
		vi.stubGlobal('addEventListener', page.addEventListener.bind(page));
		vi.stubGlobal('removeEventListener', page.removeEventListener.bind(page));
		const w = await world({ connectTimeoutMs: 50 });
		try {
			await waitFor(() => allDirect(w.peers));
			w.rtc.cut('a', 'b');
			await sleep(100);
			expect(allDirect(w.peers)).toBe(false);
			w.rtc.unblock('a', 'b');
			page.dispatchEvent(new Event('online'));
			await waitFor(() => allDirect(w.peers));
			expect(allDirect(w.peers)).toBe(true);
		} finally {
			vi.unstubAllGlobals();
			await w.stop();
		}
	});

	it('serves a room that is half direct and half relayed', async () => {
		const w = await world({ peers: 3 });
		try {
			// a↔c cannot connect; a↔b and b↔c can. Nothing above the transport is told which is which.
			w.rtc.block('a', 'c');
			await waitFor(
				() =>
					w.peers[0]!.linkOf(w.peers[1]!.self!.id) === 'rtc' &&
					w.peers[0]!.linkOf(w.peers[2]!.self!.id) === 'none',
				2000
			);

			const atB: number[][] = [];
			const atC: number[][] = [];
			w.peers[1]!.on('message', (m) => atB.push([...m.data]));
			w.peers[2]!.on('message', (m) => atC.push([...m.data]));

			// One call, two different wires underneath it.
			w.peers[0]!.send('all', Ch.input, bytes(4, 2), 'unreliable');
			await waitFor(() => atB.length === 1 && atC.length === 1);

			expect(atB).toEqual([[4, 2]]);
			expect(atC).toEqual([[4, 2]]);
		} finally {
			await w.stop();
		}
	});

	it('sends exactly one copy to a peer that has both wires', async () => {
		const w = await world();
		try {
			await waitFor(() => allDirect(w.peers));
			const got: number[][] = [];
			w.peers[1]!.on('message', (m) => got.push([...m.data]));

			// The bug this guards: broadcasting as 'all' over the socket *and* over the channel, so
			// every direct peer receives every input twice. It looks harmless in a chat log and
			// desyncs a rollback netcode.
			w.peers[0]!.send('all', Ch.input, bytes(1), 'unreliable');
			await sleep(150);
			expect(got).toEqual([[1]]);
		} finally {
			await w.stop();
		}
	});

	it('keeps reliable traffic on the socket even with a direct path open', async () => {
		const w = await world();
		try {
			await waitFor(() => allDirect(w.peers));
			const got: { data: number[]; mode: string }[] = [];
			w.peers[1]!.on('message', (m) => got.push({ data: [...m.data], mode: m.mode }));

			const direct = w.rtc.direct;
			w.peers[0]!.send(w.peers[1]!.self!.id, Ch.control, bytes(3), 'reliable');
			await waitFor(() => got.length === 1);

			expect(got[0]!.data).toEqual([3]);
			expect(got[0]!.mode).toBe('reliable');
			// An unordered, zero-retransmit channel cannot carry something that must not be lost.
			expect(w.rtc.direct).toBe(direct);
		} finally {
			await w.stop();
		}
	});

	it('tears the mesh down when a member leaves, and when the lobby is disposed', async () => {
		const w = await world({ peers: 3 });
		try {
			await waitFor(() => allDirect(w.peers));
			await w.peers[2]!.leaveRoom();
			await waitFor(() => w.peers[0]!.links().length === 1);
			expect(w.peers[0]!.links().map((l) => l.link)).toEqual(['rtc']);

			for (const p of w.peers) p.dispose();
			await waitFor(() => w.rtc.liveConnections() === 0);
			expect(w.rtc.liveConnections()).toBe(0);
		} finally {
			await w.stop();
		}
	});

	it('a peer with no WebRTC at all still plays, over the relay', async () => {
		const rtc = new FakeRtcWorld();
		const { url, stop } = await startServer({ seed: 'mixed-runtime' });
		// `b` is a node client, or a browser with WebRTC disabled: no `rtc` option at all. `a` will
		// offer, hear nothing back, time out, and relay — with no error reaching either game.
		const a = new WsLobby(url, {
			name: 'a',
			rtc: { factory: rtc.factoryFor('a'), connectTimeoutMs: 200, retryMs: 0 },
		});
		const b = new WsLobby(url, { name: 'b' });
		try {
			await a.init();
			await b.init();
			expect(b.rtcEnabled).toBe(false);
			expect(b.caps.unreliable).toBe(true); // the dev server emulates a lossy lane on its own

			const room = await a.createRoom({ name: 'r', maxMembers: 4 });
			await b.joinRoom(room.id);

			const errors: unknown[] = [];
			a.on('error', (e) => errors.push(e));
			await waitFor(() => a.linkOf(b.self!.id) === 'none', 2000);

			const got: number[][] = [];
			b.on('message', (m) => got.push([...m.data]));
			a.send('all', Ch.input, bytes(5), 'unreliable');
			await waitFor(() => got.length === 1);

			expect(got).toEqual([[5]]);
			// A path that cannot exist is not an error, and the game must never be told about it.
			expect(errors).toEqual([]);
		} finally {
			a.dispose();
			b.dispose();
			await stop();
		}
	});
});
