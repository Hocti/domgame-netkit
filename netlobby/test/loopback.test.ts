import { describe, expect, it } from 'vitest';
import { runConformance, type Harness } from './conformance';
import { Ch, LoopbackHub, PRESETS, VirtualClock, type INetLobby, type LoopbackHubOpts } from '../src/index';

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** Give the virtual clock as many macrotasks as it needs to run everything in flight. */
async function drain(hub: LoopbackHub): Promise<void> {
	for (let i = 0; i < 20_000 && hub.clock.pending > 0; i++) await tick();
	await tick();
}

function loopbackHarness(opts: LoopbackHubOpts = {}): Harness {
	const hub = new LoopbackHub(opts);
	const identities = new Map<INetLobby, string>();
	return {
		name: 'loopback',
		expectedCaps: hub.caps,
		async make(n) {
			const out: INetLobby[] = [];
			for (let i = 0; i < n; i++) {
				const identity = `person-${i + 1}`;
				const l = hub.createPeer({ name: `p${i + 1}`, identity });
				identities.set(l, identity);
				await l.init();
				out.push(l);
			}
			return out;
		},
		async reconnect(peer) {
			const identity = identities.get(peer)!;
			const name = peer.self?.name ?? 'again';
			peer.dispose();
			await drain(hub);
			const l = hub.createPeer({ name, identity });
			identities.set(l, identity);
			await l.init();
			return l;
		},
		settle: () => drain(hub),
		teardown: () => hub.dispose(),
	};
}

/** Two peers in one room, ready to shout at each other. */
async function pair(hub: LoopbackHub): Promise<[INetLobby, INetLobby]> {
	const a = hub.createPeer({ name: 'a' });
	const b = hub.createPeer({ name: 'b' });
	await a.init();
	await b.init();
	const room = await a.createRoom({ name: 'r', maxMembers: 4 });
	await b.joinRoom(room.id);
	await drain(hub);
	return [a, b];
}

// The same suite, twice, against two very different worlds. The second is what a plain
// WebSocket relay looks like — no unreliable channel, everything through a server — and it must
// pass unchanged, because "the transport is worse" is not allowed to mean "the contract differs".
describe('loopback (mesh, unreliable available)', () => {
	runConformance(() => loopbackHarness({ seed: 'conformance' }));
});

describe('loopback (relay, reliable-only)', () => {
	runConformance(() => loopbackHarness({ seed: 'conformance', unreliable: false, topology: 'relay' }));
});

// What a Steam lobby can and cannot promise about who gets in: no join password, no ban beyond the
// connection. The contract for that world is "refuse the password, perform the kick" — and the
// suite runs here so a game's fallback path for it has a transport to be tested against.
describe('loopback (no transport-held password or ban)', () => {
	runConformance(() => loopbackHarness({ seed: 'conformance', passwords: false, bans: false }));
});

describe('impairment', () => {
	it('drops unreliable packets but never reliable ones', async () => {
		const hub = new LoopbackHub({
			seed: 'loss',
			impair: { latencyMs: 20, jitterMs: 5, lossPct: 50, reorderPct: 0, dupPct: 0 },
		});
		const [a, b] = await pair(hub);
		const unreliable: number[] = [];
		const reliable: number[] = [];
		b.on('message', (m) => (m.ch === Ch.input ? unreliable : reliable).push(m.data[0]!));

		for (let i = 0; i < 200; i++) {
			a.send('all', Ch.input, new Uint8Array([i]), 'unreliable');
			a.send('all', Ch.control, new Uint8Array([i]), 'reliable');
		}
		await drain(hub);

		// ~50% loss: assert the shape, not an exact count, so the test does not become a
		// change-detector for the generator.
		expect(unreliable.length).toBeGreaterThan(40);
		expect(unreliable.length).toBeLessThan(160);
		// Reliable is the whole point of the split: a lost packet costs time, never data.
		expect(reliable).toEqual([...Array(200).keys()]);
		hub.dispose();
	});

	it('reorders unreliable traffic while keeping reliable traffic in order', async () => {
		const hub = new LoopbackHub({
			seed: 'order',
			impair: { latencyMs: 60, jitterMs: 20, lossPct: 0, reorderPct: 40, dupPct: 0 },
		});
		const [a, b] = await pair(hub);
		const unreliable: number[] = [];
		const reliable: number[] = [];
		b.on('message', (m) => (m.ch === Ch.input ? unreliable : reliable).push(m.data[0]!));

		for (let i = 0; i < 120; i++) {
			a.send('all', Ch.input, new Uint8Array([i]), 'unreliable');
			a.send('all', Ch.control, new Uint8Array([i]), 'reliable');
		}
		await drain(hub);

		const sorted = (xs: number[]): boolean => xs.every((v, i) => i === 0 || xs[i - 1]! <= v);
		expect(unreliable).toHaveLength(120);
		expect(sorted(unreliable)).toBe(false); // arrival order really is scrambled
		expect(sorted(reliable)).toBe(true);
		hub.dispose();
	});

	it('duplicates unreliable packets, because real UDP does', async () => {
		const hub = new LoopbackHub({
			seed: 'dup',
			impair: { latencyMs: 10, jitterMs: 0, lossPct: 0, reorderPct: 0, dupPct: 30 },
		});
		const [a, b] = await pair(hub);
		let count = 0;
		b.on('message', () => count++);

		for (let i = 0; i < 100; i++) a.send('all', Ch.input, new Uint8Array([i]), 'unreliable');
		await drain(hub);

		// Netcode must be idempotent per (peer, frame); this is what proves the simulator will
		// actually exercise that.
		expect(count).toBeGreaterThan(100);
		hub.dispose();
	});

	it('applies impairment per directed link', async () => {
		const hub = new LoopbackHub({ seed: 'links' });
		const [a, b] = await pair(hub);
		hub.impair.setLink(a.self!.id, b.self!.id, {
			latencyMs: 100,
			jitterMs: 0,
			lossPct: 0,
			reorderPct: 0,
			dupPct: 0,
		});
		hub.impair.setLink(b.self!.id, a.self!.id, {
			latencyMs: 10,
			jitterMs: 0,
			lossPct: 0,
			reorderPct: 0,
			dupPct: 0,
		});

		let atB = -1;
		let atA = -1;
		b.on('message', () => (atB = hub.clock.now()));
		a.on('message', () => (atA = hub.clock.now()));

		const t0 = hub.clock.now();
		a.send('all', Ch.input, new Uint8Array([1]), 'unreliable');
		b.send('all', Ch.input, new Uint8Array([2]), 'unreliable');
		await drain(hub);

		// Asymmetry is the case that matters: one player with a bad uplink is not the same
		// problem as one who is simply far away, and the simulator has to tell them apart.
		expect(atB - t0).toBe(100);
		expect(atA - t0).toBe(10);
		hub.dispose();
	});

	it('is reproducible from its seed', async () => {
		const run = async (): Promise<number[]> => {
			const hub = new LoopbackHub({ seed: 'repro-42', impair: PRESETS.bad });
			const [a, b] = await pair(hub);
			const got: number[] = [];
			b.on('message', (m) => got.push(m.data[0]!));
			for (let i = 0; i < 150; i++) a.send('all', Ch.input, new Uint8Array([i]), 'unreliable');
			await drain(hub);
			hub.dispose();
			return got;
		};

		// The reason every random decision goes through a seeded Rng: a desync found under
		// "bad network, seed repro-42" has to be replayable, or it cannot be debugged.
		expect(await run()).toEqual(await run());
	});
});

describe('virtual clock', () => {
	it('holds time still in manual mode', async () => {
		const clock = new VirtualClock({ auto: false });
		const hub = new LoopbackHub({ clock });
		const a = hub.createPeer({ name: 'a' });
		await a.init();

		let done = false;
		const p = a.createRoom({ name: 'r', maxMembers: 2 }).then(() => (done = true));
		await tick();
		expect(done).toBe(false); // nothing happens until time is told to move

		clock.runAll();
		await p;
		expect(done).toBe(true);
		hub.dispose();
	});

	it('refuses to spin forever on a self-rescheduling task', () => {
		const clock = new VirtualClock({ auto: false });
		const repeat = (): void => clock.at(1, repeat);
		repeat();
		// Better a loud failure than a test run that hangs with no explanation.
		expect(() => clock.runAll(50)).toThrow(/exceeded 50 steps/);
	});
});
