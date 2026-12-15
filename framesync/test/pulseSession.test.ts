import { describe, expect, it } from 'vitest';
import { delayFirstTuning, decodePulseMessage, PulseSession, type SessionClock } from '../src/index.js';

describe('pulse protocol', () => {
	it('tunes delay first from RTT and jitter', () => {
		expect(delayFirstTuning(60, 0, 1000 / 60, 8)).toEqual({ delayFrames: 3, rollbackFrames: 0 });
		expect(delayFirstTuning(60, 20, 1000 / 60, 8)).toEqual({ delayFrames: 5, rollbackFrames: 1 });
		expect(delayFirstTuning(5000, 5000, 1000 / 60, 30)).toEqual({ delayFrames: 20, rollbackFrames: 10 });
	});

	it('rejects malformed peer-controlled pulse bytes atomically', () => {
		const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
		expect(decodePulseMessage(bytes({ t: 'n', sequence: 1 }))).toBeUndefined();
		expect(decodePulseMessage(bytes({ t: 'b', sequence: -1, frame: 2 }))).toBeUndefined();
		expect(decodePulseMessage(bytes({ t: 'x', peerId: 4 }))).toBeUndefined();
		expect(decodePulseMessage(new Uint8Array([255]))).toBeUndefined();
	});
});

/** Machines on one hand-turned clock, every message held until the test lets it through. */
function machines(ids: string[], opts: { probeMs?: number; peerTimeoutMs?: number } = {}) {
	let now = 1000;
	const clock: SessionClock = { wallNow: () => now, monotonicNow: () => now, repeat: () => () => {} };
	const sessions = new Map<string, PulseSession<number>>();
	const held: (() => void)[] = [];
	const net = { open: true };
	const events: string[] = [];
	let stage: 'ready' | 'running' = 'running';
	for (const id of ids) {
		const session = new PulseSession<number>({
			port: {
				selfId: id,
				send: (to, data) => {
					for (const other of ids)
						if (other !== id && (to === 'all' || to === other))
							held.push(() => sessions.get(other)!.receive(id, data));
				},
			},
			isHost: id === ids[0],
			hostId: ids[0]!,
			peerIds: ids,
			stage: () => stage,
			hashState: (state) => state,
			initialTuning: { delayFrames: 3, rollbackFrames: 0 },
			frameDurationMs: 1000 / 60,
			clock,
			pulseMs: 5000,
			...opts,
		});
		session.onContact((peer, ok) => events.push(`${id}: ${peer} ${ok ? 'back' : 'silent'}`));
		session.onPeerLost((peer) => events.push(`${id}: ${peer} lost`));
		sessions.set(id, session);
	}
	const deliver = (): void => {
		while (net.open && held.length) held.shift()!();
	};
	return {
		sessions,
		events,
		net,
		setStage: (next: typeof stage) => (stage = next),
		/** Every machine's loop, every 100 ms. A message takes 50. */
		run: (ms: number, asleep: string[] = []) => {
			for (let t = 0; t < ms; t += 100) {
				now += 50;
				deliver();
				now += 50;
				for (const [id, session] of sessions) if (!asleep.includes(id)) session.tick();
			}
		},
	};
}

describe('silence', () => {
	it('is told once, and once when it is over', () => {
		const m = machines(['a', 'b', 'c'], { probeMs: 1000, peerTimeoutMs: 20_000 });
		m.run(6000);
		expect(m.events).toEqual([]);
		m.net.open = false;
		m.run(900);
		expect(m.events).toEqual([]);
		m.run(6600);
		expect(m.events.toSorted()).toEqual(
			['a: b', 'a: c', 'b: a', 'b: c', 'c: a', 'c: b'].map((who) => `${who} silent`)
		);
		expect(m.sessions.get('a')!.silentMs('b')).toBeGreaterThan(7000);
		m.events.length = 0;
		m.net.open = true;
		m.run(1000);
		expect(m.events).toHaveLength(6);
		expect(m.events.every((e) => e.endsWith('back'))).toBe(true);
		expect(m.sessions.get('a')!.silentMs('b')).toBeLessThan(1200);
	});

	it('ends in the ruling as soon as the time is up', () => {
		const m = machines(['a', 'b'], { probeMs: 1000, peerTimeoutMs: 7000 });
		m.run(6000);
		m.net.open = false;
		m.run(5500);
		expect(m.events).toEqual(['a: b silent', 'b: a silent']);
		m.run(2000);
		expect(m.events.slice(2)).toEqual(['a: b lost', 'b: a lost']);
	});

	it('is not held against the others by a machine that was itself asleep', () => {
		const m = machines(['a', 'b'], { probeMs: 1000, peerTimeoutMs: 7000 });
		m.run(3000);
		m.net.open = false;
		m.run(5000, ['b']);
		m.run(200);
		expect(m.events).toEqual(['a: b silent']);
	});

	it('is nothing to report before the match runs', () => {
		const m = machines(['a', 'b'], { probeMs: 1000 });
		m.setStage('ready');
		m.net.open = false;
		m.run(10_000);
		expect(m.events).toEqual([]);
	});
});

describe('the round trip', () => {
	it('is measured as often as asked', () => {
		const m = machines(['a', 'b'], { probeMs: 1000 });
		m.run(1500);
		expect(m.sessions.get('b')!.pings()).toEqual({});
		expect(m.sessions.get('a')!.pings().b).toBeGreaterThan(0);
	});

	it('does not take an outage for a slow link', () => {
		const m = machines(['a', 'b'], { probeMs: 1000, peerTimeoutMs: 20_000 });
		m.run(8000);
		const before = m.sessions.get('a')!.pings().b!;
		m.net.open = false;
		m.run(9000);
		m.net.open = true;
		m.run(500);
		expect(m.sessions.get('a')!.pings().b).toBeLessThanOrEqual(before + 5);
	});
});
