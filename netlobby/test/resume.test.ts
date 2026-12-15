import { afterEach, describe, expect, it, vi } from 'vitest';
import { Ch, P2pLobby, type NetEvents } from '../src/index';
import type { ServerHub } from '../src/hub/hub';
import { newKey, readLine, writeLine } from '../src/p2p/line';
import { gathered, pathReport } from '../src/p2p/link';
import { Pipe } from '../src/p2p/pipe';
import { pathOf } from '../src/rtc/path';
import { FakeRendezvous } from './fakeRendezvous';
import { FakeRtcWorld } from './fakeRtc';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(done: () => boolean, timeoutMs = 4000): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (!done()) {
		if (Date.now() > end) throw new Error('condition not met in time');
		await sleep(5);
	}
}

class World {
	readonly rtc = new FakeRtcWorld();
	readonly rendezvous = new FakeRendezvous();
	readonly lobbies: P2pLobby[] = [];

	async join(resumeMs: number | (() => number) = 3000, connectTimeoutMs = 400): Promise<P2pLobby> {
		const name = `m${this.lobbies.length + 1}`;
		const lobby = new P2pLobby({
			name,
			rendezvous: this.rendezvous,
			factory: this.rtc.factoryFor(name),
			connectTimeoutMs,
			disconnectGraceMs: 60,
			resumeMs,
		});
		this.lobbies.push(lobby);
		await lobby.init();
		return lobby;
	}

	/** A host and its guests in one room, everybody seeing everybody. */
	async room(
		guests: number,
		resumeMs?: number | (() => number),
		connectTimeoutMs?: number
	): Promise<{ host: P2pLobby; guests: P2pLobby[] }> {
		const host = await this.join(resumeMs, connectTimeoutMs);
		const room = await host.createRoom({ name: 'r', maxMembers: 4 });
		const all = [];
		for (let i = 0; i < guests; i++) {
			const guest = await this.join(resumeMs, connectTimeoutMs);
			await guest.joinRoom(room.id);
			all.push(guest);
		}
		await waitFor(() => this.lobbies.every((l) => l.room?.members.length === guests + 1));
		return { host, guests: all };
	}
}

const worlds: World[] = [];
const world = (): World => {
	const w = new World();
	worlds.push(w);
	return w;
};

afterEach(() => {
	vi.unstubAllGlobals();
	for (const w of worlds.splice(0)) for (const l of w.lobbies) l.dispose();
});

const heard = (l: P2pLobby): number[] => {
	const got: number[] = [];
	l.on('message', (m) => got.push(m.data[0]!));
	return got;
};
const states = (l: P2pLobby): NetEvents['peerState'][] => {
	const got: NetEvents['peerState'][] = [];
	l.on('peerState', (e) => got.push(e));
	return got;
};
const say = (l: P2pLobby, n: number): void => l.send('all', Ch.control, new Uint8Array([n]), 'reliable');

describe('a player who drops off the network', () => {
	it('comes back over a new connection, with everything said meanwhile, in order', async () => {
		const w = world();
		const { host, guests } = await w.room(1);
		const guest = guests[0]!;
		const [atHost, atGuest] = [heard(host), heard(guest)];
		const left: unknown[] = [];
		host.on('memberLeave', (e) => left.push(e));
		guest.on('roomClosed', (e) => left.push(e));
		const before = w.rtc.liveConnections();

		for (let n = 0; n < 40; n++) (say(host, n), say(guest, n));
		w.rtc.stall('m1', 'm2');
		for (let n = 40; n < 80; n++) (say(host, n), say(guest, n));
		expect(w.rendezvous.watched).toBe(1);
		await waitFor(() => atHost.length === 80 && atGuest.length === 80);
		for (let n = 80; n < 120; n++) (say(host, n), say(guest, n));
		await waitFor(() => atHost.length === 120 && atGuest.length === 120);

		const all = Array.from({ length: 120 }, (_, n) => n);
		expect(atHost).toEqual(all);
		expect(atGuest).toEqual(all);
		expect(left).toEqual([]);
		await waitFor(() => w.rtc.liveConnections() === before);
	});

	it('is reported out of contact and back, to everybody else and to themselves', async () => {
		const w = world();
		const { host, guests } = await w.room(2);
		const [out, other] = guests as [P2pLobby, P2pLobby];
		const seen = [host, out, other].map(states);
		w.rtc.stall('m1', 'm2');
		await waitFor(() => seen.every((s) => s.length === 2));
		const told = (id: string) => [
			{ id, state: 'unstable' },
			{ id, state: 'connected' },
		];
		expect(seen[0]).toEqual(told(out.self!.id));
		expect(seen[1]).toEqual(told(host.self!.id));
		expect(seen[2]).toEqual(told(out.self!.id));
	});

	it('is not judged by the deadline of the connection they first came in on', async () => {
		const w = world();
		const { host, guests } = await w.room(1, 3000, 1200);
		const seen = states(host);
		w.rtc.stall('m1', 'm2');
		await waitFor(() => seen.length === 2);
		await sleep(1200);
		expect(host.room?.members).toHaveLength(2);
		expect(guests[0]!.room).not.toBeNull();
	});

	it('can drop off again and again', async () => {
		const w = world();
		const { host, guests } = await w.room(1);
		const atHost = heard(host);
		for (let round = 0; round < 3; round++) {
			w.rtc.stall('m1', 'm2');
			say(guests[0]!, round);
			await waitFor(() => atHost.length === round + 1);
		}
		expect(atHost).toEqual([0, 1, 2]);
	});

	it('keeps trying while the rendezvous cannot be reached either', async () => {
		const w = world();
		const { host, guests } = await w.room(1);
		const atHost = heard(host);
		w.rendezvous.down = true;
		w.rtc.stall('m1', 'm2');
		say(guests[0]!, 1);
		await sleep(900);
		expect(atHost).toEqual([]);
		w.rendezvous.down = false;
		await waitFor(() => atHost.length === 1);
	});

	it('carries on over the old connection when that heals first', async () => {
		const w = world();
		const { host, guests } = await w.room(1);
		const atHost = heard(host);
		w.rtc.stall('m1', 'm2');
		say(guests[0]!, 1);
		w.rtc.heal('m1', 'm2');
		await waitFor(() => atHost.length === 1);
		await sleep(700);
		say(guests[0]!, 2);
		await waitFor(() => atHost.length === 2);
		expect(w.rendezvous.rooms.size).toBe(1);
	});

	it('loses their place when the time is up, and is told', async () => {
		const w = world();
		const { host, guests } = await w.room(1, 300);
		w.rendezvous.down = true;
		const closed: unknown[] = [];
		const left: unknown[] = [];
		guests[0]!.on('roomClosed', (e) => closed.push(e));
		host.on('memberLeave', (e) => left.push(e.reason));
		w.rtc.stall('m1', 'm2');
		await waitFor(() => host.room?.members.length === 1 && closed.length === 1);
		expect(left).toEqual(['timeout']);
		expect(closed).toEqual([{ reason: 'timeout' }]);
		expect(guests[0]!.room).toBeNull();
		await waitFor(() => w.rtc.liveConnections() === 0);
	});

	it('is waited for as long as the room says when they drop off', async () => {
		const w = world();
		let wait = 3000;
		const { host, guests } = await w.room(1, () => wait);
		const atHost = heard(host);
		w.rtc.stall('m1', 'm2');
		say(guests[0]!, 1);
		await waitFor(() => atHost.length === 1);
		wait = 200;
		w.rendezvous.down = true;
		w.rtc.stall('m1', 'm2');
		await waitFor(() => host.room?.members.length === 1, 600);
	});

	it('is not reaped as idle while they are waited for', async () => {
		const w = world();
		const { host, guests } = await w.room(1, 60_000);
		const { hub } = host as unknown as { hub: ServerHub };
		w.rendezvous.down = true;
		w.rtc.stall('m1', 'm2');
		const later = Date.now() + 55_000;
		expect(hub.reapIdle(later)).not.toContain(guests[0]!.self!.id);
		w.rtc.heal('m1', 'm2');
		expect(hub.reapIdle(Date.now())).toEqual([]);
		expect(hub.reapIdle(later)).toContain(guests[0]!.self!.id);
	});

	it('is gone at once when they leave or close the page', async () => {
		const page = new EventTarget();
		vi.stubGlobal('addEventListener', page.addEventListener.bind(page));
		vi.stubGlobal('removeEventListener', page.removeEventListener.bind(page));
		const w = world();
		const { host } = await w.room(1, 60_000);
		vi.unstubAllGlobals();
		const at = Date.now();
		page.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
		await sleep(30);
		expect(w.rtc.liveConnections()).toBeGreaterThan(0);
		page.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false }));
		await waitFor(() => w.rtc.liveConnections() === 0);
		expect(host.room).toBeNull();
		expect(Date.now() - at).toBeLessThan(500);
	});

	it('can drop off after the room changed hands, too', async () => {
		const w = world();
		const { host, guests } = await w.room(2);
		const [next, other] = guests as [P2pLobby, P2pLobby];
		await host.transferHost(next.self!.id);
		await waitFor(() => other.room?.hostId === next.self!.id && host.room?.hostId === next.self!.id);
		const atNext = heard(next);
		await sleep(50);
		w.rtc.stall('m2', 'm3');
		say(other, 7);
		await waitFor(() => atNext.includes(7));
		expect(next.room?.members).toHaveLength(3);
	});

	it('gets back into a room with a password', async () => {
		const w = world();
		const host = await w.join();
		const room = await host.createRoom({ name: 'r', maxMembers: 4, password: 'sesame' });
		const guest = await w.join();
		await guest.joinRoom(room.id, { password: 'sesame' });
		const got = heard(host);
		w.rtc.stall('m1', 'm2');
		say(guest, 7);
		await waitFor(() => got.includes(7));
		expect(host.room?.members).toHaveLength(2);
	});

	it('is dropped after the short grace by a host that holds no lines', async () => {
		const w = world();
		const host = await w.join(0);
		const room = await host.createRoom({ name: 'r', maxMembers: 4 });
		const guest = await w.join(60_000);
		await guest.joinRoom(room.id);
		const closed: unknown[] = [];
		guest.on('roomClosed', (e) => closed.push(e));
		w.rtc.stall('m1', 'm2');
		await waitFor(() => closed.length === 1 && host.room?.members.length === 1, 1000);
	});
});

//the pipe========================================================================

/** Two channels joined together. What is sent arrives at once, unless the wire is cut. */
function wire(): { a: RTCDataChannel; b: RTCDataChannel; cut: () => void } {
	let whole = true;
	const make = () => ({
		readyState: 'open',
		onmessage: null as ((e: { data: ArrayBuffer }) => void) | null,
		send: (_data: Uint8Array) => {},
		close() {},
	});
	const [a, b] = [make(), make()];
	a.send = (d) => void (whole && b.onmessage?.({ data: d.slice().buffer as ArrayBuffer }));
	b.send = (d) => void (whole && a.onmessage?.({ data: d.slice().buffer as ArrayBuffer }));
	return {
		a: a as unknown as RTCDataChannel,
		b: b as unknown as RTCDataChannel,
		cut: () => (whole = false),
	};
}

describe('a pipe', () => {
	const pair = (): { a: Pipe; b: Pipe; cut: () => void; got: number[] } => {
		const w = wire();
		const a = new Pipe(w.a);
		const b = new Pipe(w.b);
		a.resumable = b.resumable = true;
		const got: number[] = [];
		b.onBinary = (m) => got.push(m.length);
		return { a, b, cut: w.cut, got };
	};

	it('sends again only what did not arrive, whichever end changes over first', () => {
		for (const first of ['a', 'b'] as const) {
			const p = pair();
			p.a.sendBinary(new Uint8Array(100_000));
			p.cut();
			p.a.sendBinary(new Uint8Array(200_000));
			p.a.sendBinary(new Uint8Array(3));
			const next = wire();
			const late: (() => void)[] = [];
			// The end that has not changed over yet cannot read; its channel holds what comes in.
			const order = first === 'a' ? ([p.a, p.b] as const) : ([p.b, p.a] as const);
			const ch = first === 'a' ? ([next.a, next.b] as const) : ([next.b, next.a] as const);
			const held = ch[0].send.bind(ch[0]);
			ch[0].send = (d: unknown) => void late.push(() => held(d as Uint8Array<ArrayBuffer>));
			order[0].replace(ch[0]);
			order[1].replace(ch[1]);
			ch[0].send = held as typeof held;
			for (const send of late) send();
			p.a.sendBinary(new Uint8Array(4));
			expect(p.got).toEqual([100_000, 200_000, 3, 4]);
		}
	});

	it('is lost rather than resumed with a hole in it', () => {
		const p = pair();
		const lost = vi.fn();
		p.a.onLost = lost;
		p.cut();
		for (let i = 0; i < 6; i++) p.a.sendBinary(new Uint8Array(1024 * 1024));
		const next = wire();
		p.a.replace(next.a);
		p.b.replace(next.b);
		expect(lost).toHaveBeenCalled();
		expect(p.got).toEqual([]);
	});

	it('cuts off a far end whose message never ends', () => {
		const w = wire();
		const lost = vi.fn();
		new Pipe(w.b).onLost = lost;
		const more = new Uint8Array(64 * 1024).fill(2);
		for (let i = 0; i < 200 && !lost.mock.calls.length; i++) w.a.send(more);
		expect(lost).toHaveBeenCalled();
	});
});

//the description=================================================================

describe('the line attribute', () => {
	const SDP = 'v=0\r\ns=-\r\na=group:BUNDLE 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\n';

	it('goes in and comes out, leaving the description as it was', () => {
		const key = newKey();
		for (const offer of [{ say: 'new', key }, { say: 'again', key }, { say: 'yes' }] as const) {
			const out = writeLine(SDP, offer);
			expect(out.indexOf('x-domgame-line')).toBeLessThan(out.indexOf('m='));
			expect(readLine(out)).toEqual({ sdp: SDP, line: offer });
		}
		expect(readLine(SDP)).toEqual({ sdp: SDP, line: null });
		expect(writeLine(SDP, null)).toBe(SDP);
	});
});

describe('candidates', () => {
	const pc = (urls: string[]) => ({
		iceGatheringState: 'gathering',
		onicecandidate: null as ((e: { candidate: { candidate: string } | null }) => void) | null,
		getConfiguration: () => ({ iceServers: urls.length ? [{ urls }] : [] }),
	});
	const candidate = (typ: string) => ({ candidate: { candidate: `candidate:1 1 udp 1 1.2.3.4 5 typ ${typ}` } });
	const took = async (urls: string[], types: string[], soon: boolean): Promise<number> => {
		const fake = pc(urls);
		const at = Date.now();
		const done = gathered(fake as unknown as RTCPeerConnection, 600, soon);
		for (const typ of types) fake.onicecandidate?.(candidate(typ));
		await done;
		return Date.now() - at;
	};

	it('are collected until the best kind is in, or to the end for an invite', async () => {
		expect(await took(['stun:s'], ['host', 'srflx'], true)).toBeLessThan(400);
		expect(await took(['stun:s'], ['host'], true)).toBeGreaterThan(550);
		expect(await took(['stun:s', 'turn:t'], ['host', 'srflx'], true)).toBeGreaterThan(550);
		expect(await took(['stun:s', 'turn:t'], ['host', 'relay'], true)).toBeLessThan(400);
		expect(await took(['stun:s'], ['host', 'srflx'], false)).toBeGreaterThan(550);
	});

	it('say why two machines could not meet', () => {
		const sdp = (...types: string[]) => ({
			sdp: types.map((t) => `a=candidate:1 1 udp 1 1.2.3.4 5 typ ${t} raddr 0.0.0.0 rport 0\r\n`).join(''),
		});
		const fake = { localDescription: sdp('srflx', 'host', 'host'), remoteDescription: sdp('relay') };
		expect(pathReport(fake as unknown as RTCPeerConnection, [{ urls: 'stun:s' }])).toEqual({
			turn: false,
			local: ['host', 'srflx'],
			remote: ['relay'],
		});
	});

	it('say how two machines did', async () => {
		const stats = (remoteType: string) =>
			new Map<string, object>([
				['T', { id: 'T', type: 'transport', selectedCandidatePairId: 'P' }],
				[
					'P',
					{
						id: 'P',
						type: 'candidate-pair',
						localCandidateId: 'L',
						remoteCandidateId: 'R',
						currentRoundTripTime: 0.0421,
					},
				],
				['L', { id: 'L', type: 'local-candidate', candidateType: 'host' }],
				['R', { id: 'R', type: 'remote-candidate', candidateType: remoteType }],
			]);
		const read = (type: string) =>
			pathOf({ getStats: async () => stats(type) } as unknown as RTCPeerConnection, 'direct');
		expect(await read('srflx')).toEqual({ via: 'direct', relayed: false, rttMs: 42 });
		expect(await read('relay')).toEqual({ via: 'direct', relayed: true, rttMs: 42 });
	});
});
