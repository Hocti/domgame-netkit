import { afterEach, describe, expect, it, vi } from 'vitest';
import { PingMeter } from '../src/index';
import type { INetLobby, NetEvents, NetMessage } from '../src/index';

type Cb = (payload: never) => void;

/** Two or more rooms' ends on one wire, `oneWayMs` apart. */
function table(names: string[], oneWayMs: number) {
	const listeners = new Map(names.map((id) => [id, new Map<string, Set<Cb>>()]));
	const emit = <K extends keyof NetEvents>(to: string, ev: K, payload: NetEvents[K]) => {
		for (const cb of listeners.get(to)!.get(ev) ?? []) cb(payload as never);
	};
	const ends = names.map((id) => ({
		self: { id, name: id },
		room: { members: names.map((n) => ({ id: n })) },
		send: (to: string, ch: number, data: Uint8Array, mode: NetMessage['mode']) => {
			const copy = data.slice();
			for (const other of names)
				if (other !== id && (to === 'all' || to === other))
					setTimeout(
						() => emit(other, 'message', { from: id, ch: ch as NetMessage['ch'], data: copy, mode }),
						oneWayMs
					);
		},
		on: (ev: string, cb: Cb) => {
			const set = listeners.get(id)!.get(ev) ?? new Set<Cb>();
			listeners.get(id)!.set(ev, set.add(cb));
			return () => set.delete(cb);
		},
	}));
	return { ends: ends as unknown as INetLobby[], emit };
}

afterEach(() => vi.useRealTimers());

describe('PingMeter', () => {
	it('measures the round trip to every member, and forgets one that left', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearInterval', 'performance'] });
		const { ends, emit } = table(['a', 'b', 'c'], 40);
		const meters = ends.map((end) => new PingMeter(end));
		expect(meters[0]!.of('b')).toBeUndefined();
		await vi.advanceTimersByTimeAsync(100);
		expect(meters[0]!.of('b')).toBe(80);
		expect(meters[2]!.of('a')).toBe(80);
		expect(meters[0]!.of('a')).toBeUndefined();

		emit('a', 'memberLeave', { id: 'b', reason: 'quit' });
		expect(meters[0]!.of('b')).toBeUndefined();

		for (const meter of meters) meter.dispose();
		expect(vi.getTimerCount()).toBe(0);
	});

	it('reports lost probes only once due and forgets them on leave', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearInterval', 'performance'] });
		const { ends, emit } = table(['a', 'b', 'silent'], 20);
		const a = new PingMeter(ends[0]!),
			b = new PingMeter(ends[1]!);
		await vi.advanceTimersByTimeAsync(8100);
		expect(a.quality('b')).toEqual({ jitterMs: 0, lossPercent: 0 });
		expect(a.quality('silent').lossPercent).toBe(100);
		emit('a', 'memberLeave', { id: 'silent', reason: 'quit' });
		expect(a.quality('silent').lossPercent).toBeUndefined();
		a.dispose();
		b.dispose();
	});

	it('ignores packets that are not its own', () => {
		const { ends, emit } = table(['a', 'b'], 1);
		const meter = new PingMeter(ends[0]!);
		emit('a', 'message', { from: 'b', ch: 4, data: new Uint8Array(3), mode: 'unreliable' });
		emit('a', 'message', {
			from: 'b',
			ch: 4,
			data: new Uint8Array([1, 255, 255, 1, 1, 1, 1, 1, 1]),
			mode: 'unreliable',
		});
		emit('a', 'message', { from: 'b', ch: 1, data: new Uint8Array(9), mode: 'reliable' });
		expect(meter.of('b')).toBeUndefined();
		meter.dispose();
	});
});
