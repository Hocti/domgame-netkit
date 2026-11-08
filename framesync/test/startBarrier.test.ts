import { describe, expect, it } from 'vitest';
import {
	StartBarrier,
	type CancelTimer,
	type ReliablePort,
	type SessionClock,
	type ValueCodec,
} from '../src/index.js';

type Config = { seed: string; localPad: number };

const codec: ValueCodec<Config> = {
	encode: (value) => value,
	decode(value) {
		if (!value || typeof value !== 'object') return undefined;
		const config = value as Partial<Config>;
		return typeof config.seed === 'string' && Number.isInteger(config.localPad)
			? { seed: config.seed, localPad: config.localPad! }
			: undefined;
	},
};

class ManualClock implements SessionClock {
	private callbacks = new Set<() => void>();
	wallNow(): number {
		return 0;
	}
	monotonicNow(): number {
		return 0;
	}
	repeat(callback: () => void): CancelTimer {
		this.callbacks.add(callback);
		return () => this.callbacks.delete(callback);
	}
	tick(): void {
		for (const callback of [...this.callbacks]) callback();
	}
}

function room(ids: string[], clock: SessionClock): Record<string, ReliablePort> {
	const receivers = new Map<string, (from: string, data: Uint8Array) => void>();
	const ports: Record<string, ReliablePort> = {};
	for (const id of ids) {
		ports[id] = {
			selfId: id,
			send(to, data) {
				for (const target of to === 'all' ? ids.filter((peer) => peer !== id) : [to]) {
					receivers.get(target)?.(id, data.slice());
				}
			},
		};
		Object.assign(ports[id]!, {
			listen(callback: (from: string, data: Uint8Array) => void) {
				receivers.set(id, callback);
			},
		});
	}
	void clock;
	return ports;
}

describe('StartBarrier', () => {
	it('waits for every loaded peer and adopts host config while preserving local fields', () => {
		const clock = new ManualClock();
		const ports = room(['A', 'B'], clock);
		const host = new StartBarrier({
			port: ports.A!,
			isHost: true,
			hostId: 'A',
			peerIds: ['A', 'B'],
			config: { seed: 'host', localPad: 0 },
			codec,
			clock,
		});
		const guest = new StartBarrier({
			port: ports.B!,
			isHost: false,
			hostId: 'A',
			peerIds: ['A', 'B'],
			codec,
			clock,
			adopt: (config) => ({ ...config, localPad: 3 }),
		});
		(ports.A as ReliablePort & { listen(cb: (from: string, data: Uint8Array) => void): void }).listen((from, data) =>
			host.receive(from, data)
		);
		(ports.B as ReliablePort & { listen(cb: (from: string, data: Uint8Array) => void): void }).listen((from, data) =>
			guest.receive(from, data)
		);

		const started: string[] = [];
		host.onStart(() => started.push('A'));
		guest.onStart(() => started.push('B'));
		host.declareReady();
		expect(guest.config).toEqual({ seed: 'host', localPad: 3 });
		expect(started).toEqual([]);
		guest.declareReady();
		expect(started.sort()).toEqual(['A', 'B']);
	});

	it('repeats init for a late receiver and rejects malformed config atomically', () => {
		const clock = new ManualClock();
		const ports = room(['A', 'B'], clock);
		const host = new StartBarrier({
			port: ports.A!,
			isHost: true,
			hostId: 'A',
			peerIds: ['A', 'B'],
			config: { seed: 'host', localPad: 0 },
			codec,
			clock,
		});
		(ports.A as ReliablePort & { listen(cb: (from: string, data: Uint8Array) => void): void }).listen((from, data) =>
			host.receive(from, data)
		);
		host.declareReady();

		const guest = new StartBarrier({
			port: ports.B!,
			isHost: false,
			hostId: 'A',
			peerIds: ['A', 'B'],
			codec,
			clock,
		});
		(ports.B as ReliablePort & { listen(cb: (from: string, data: Uint8Array) => void): void }).listen((from, data) =>
			guest.receive(from, data)
		);
		expect(guest.receive('A', new TextEncoder().encode('{"t":"i","cfg":{"seed":4}}'))).toBe(false);
		expect(guest.config).toBeUndefined();
		clock.tick();
		expect(guest.config).toEqual({ seed: 'host', localPad: 0 });
	});

	it('does not wait for a peer removed during the barrier', () => {
		const clock = new ManualClock();
		const ports = room(['A', 'B'], clock);
		const host = new StartBarrier({
			port: ports.A!,
			isHost: true,
			hostId: 'A',
			peerIds: ['A', 'B'],
			config: { seed: 'host', localPad: 0 },
			codec,
			clock,
		});
		host.declareReady();
		host.dropPeer('B');
		expect(host.stage).toBe('running');
	});

	it('does not start a host that is still loading when its last guest drops out', () => {
		const clock = new ManualClock();
		const ports = room(['A', 'B'], clock);
		const host = new StartBarrier({ port: ports.A!, isHost: true, hostId: 'A', peerIds: ['A', 'B'], config: { seed: 'host', localPad: 0 }, codec, clock });
		host.dropPeer('B');
		expect(host.stage).not.toBe('running');
		host.declareReady();
		expect(host.stage).toBe('running');
	});

	it('reports bounded loading progress to the host without marking the guest ready', () => {
		const clock = new ManualClock();
		const ports = room(['A', 'B'], clock);
		const host = new StartBarrier({ port: ports.A!, isHost: true, hostId: 'A', peerIds: ['A', 'B'], config: { seed: 's', localPad: 0 }, codec, clock });
		const guest = new StartBarrier({ port: ports.B!, isHost: false, hostId: 'A', peerIds: ['A', 'B'], codec, clock });
		(ports.A as ReliablePort & { listen(cb: (from: string, data: Uint8Array) => void): void }).listen((from, data) => host.receive(from, data));
		(ports.B as ReliablePort & { listen(cb: (from: string, data: Uint8Array) => void): void }).listen((from, data) => guest.receive(from, data));
		const seen: [string, number][] = [];
		host.onProgress((id, progress) => seen.push([id, progress]));
		host.declareReady();
		guest.reportProgress(42.4);
		expect(seen).toEqual([['B', 42]]);
		expect(host.stage).toBe('ready');
	});
});
