import { describe, expect, it } from 'vitest';
import {
	CheckpointSession,
	decodeCheckpoint,
	encodeCheckpoint,
	type ReliablePort,
	type ValueCodec,
} from '../src/index.js';

type State = { tick: number; value: number };
const codec: ValueCodec<State> = {
	encode: (state) => state,
	decode(value) {
		const state = value as Partial<State> | null;
		return state && Number.isSafeInteger(state.tick) && typeof state.value === 'number'
			? { tick: state.tick!, value: state.value }
			: undefined;
	},
};
const hash = (state: State) => state.tick * 31 + state.value;

function room(ids: string[]): { ports: Record<string, ReliablePort>; listen(id: string, cb: (from: string, data: Uint8Array) => void): void } {
	const listeners = new Map<string, (from: string, data: Uint8Array) => void>();
	const ports: Record<string, ReliablePort> = {};
	for (const id of ids) {
		ports[id] = {
			selfId: id,
			send(to, data) {
				for (const target of to === 'all' ? ids.filter((peer) => peer !== id) : [to]) listeners.get(target)?.(id, data.slice());
			},
		};
	}
	return { ports, listen: (id, cb) => listeners.set(id, cb) };
}

describe('CheckpointSession', () => {
	it('compares equal confirmed state without restoring it', () => {
		const world = room(['A', 'B']);
		const host = new CheckpointSession({ port: world.ports.A!, isHost: true, hostId: 'A', codec, hashState: hash, modelHash: () => 'm1', term: () => 2, timeline: () => 0 });
		const guest = new CheckpointSession({ port: world.ports.B!, isHost: false, hostId: 'A', codec, hashState: hash, modelHash: () => 'm1', term: () => 2, timeline: () => 0 });
		world.listen('A', (from, data) => host.receive(from, data));
		world.listen('B', (from, data) => guest.receive(from, data));
		const matched: number[] = [];
		const recovered: State[] = [];
		guest.configure({ stateAt: () => ({ tick: 10, value: 4 }), onMatch: (frame) => matched.push(frame), onRecover: (cp) => recovered.push(cp.state) });
		host.publish('periodic', { frame: 10, state: { tick: 10, value: 4 }, timeline: 0, watermarks: [10, 10], tuning: { delayFrames: 2, rollbackFrames: 3 } });
		expect(matched).toEqual([10]);
		expect(recovered).toEqual([]);
	});

	it('requests and applies a validated recovery after mismatch', () => {
		const world = room(['A', 'B']);
		const host = new CheckpointSession({ port: world.ports.A!, isHost: true, hostId: 'A', codec, hashState: hash, modelHash: () => 'm1', term: () => 0, timeline: () => 0 });
		const guest = new CheckpointSession({ port: world.ports.B!, isHost: false, hostId: 'A', codec, hashState: hash, modelHash: () => 'm1', term: () => 0, timeline: () => 0 });
		world.listen('A', (from, data) => host.receive(from, data));
		world.listen('B', (from, data) => guest.receive(from, data));
		const recovered: State[] = [];
		guest.configure({ stateAt: () => ({ tick: 5, value: 999 }), onRecover: (cp) => recovered.push(cp.state) });
		host.publish('periodic', { frame: 5, state: { tick: 5, value: 7 }, timeline: 0, watermarks: [5, 5], tuning: { delayFrames: 1, rollbackFrames: 2 } });
		expect(recovered).toEqual([{ tick: 5, value: 7 }]);
	});

	// A periodic checkpoint names the frame the *host* was on when it sent it, and the packet had to
	// travel, so the receiver is essentially never holding that frame when it lands. Reading "I
	// cannot compare that frame" as "I am out of sync" turned the health check into a recovery
	// request every time — a hard jump onto a frame the machine had already left.
	it('waits for the frame it names instead of demanding a recovery it cannot justify', () => {
		const world = room(['A', 'B']);
		const host = new CheckpointSession({ port: world.ports.A!, isHost: true, hostId: 'A', codec, hashState: hash, modelHash: () => 'm1', term: () => 0, timeline: () => 0 });
		const guest = new CheckpointSession({ port: world.ports.B!, isHost: false, hostId: 'A', codec, hashState: hash, modelHash: () => 'm1', term: () => 0, timeline: () => 0 });
		world.listen('A', (from, data) => host.receive(from, data));
		world.listen('B', (from, data) => guest.receive(from, data));
		const matched: number[] = [];
		const recovered: State[] = [];
		let held: State | undefined;
		guest.configure({
			stateAt: (frame) => (held?.tick === frame ? held : undefined),
			onMatch: (frame) => matched.push(frame),
			onRecover: (cp) => recovered.push(cp.state),
		});
		host.publish('periodic', { frame: 9, state: { tick: 9, value: 4 }, timeline: 0, watermarks: [9, 9], tuning: { delayFrames: 2, rollbackFrames: 0 } });
		expect(recovered).toEqual([]);
		expect(matched).toEqual([]);

		held = { tick: 9, value: 4 };
		guest.advanceFrame(9);
		expect(matched).toEqual([9]);
		expect(recovered).toEqual([]);
	});

	// `JSON.stringify(Infinity)` is `null`: the guest would hash a different state and refuse the
	// checkpoint, with nothing on either machine to say why. The author is the one who can know.
	it('refuses to publish a state that does not survive its own encoding, and says so', () => {
		const world = room(['A', 'B']);
		const host = new CheckpointSession({ port: world.ports.A!, isHost: true, hostId: 'A', codec, hashState: hash, modelHash: () => 'm1', term: () => 0, timeline: () => 0 });
		const sent: Uint8Array[] = [];
		world.listen('B', (_from, data) => sent.push(data));
		const reasons: string[] = [];
		host.configure({ stateAt: () => undefined, onRecover: () => {}, onInvalid: (reason) => reasons.push(reason) });

		host.publish('resync', { frame: 4, state: { tick: 4, value: Infinity }, timeline: 1, watermarks: [4, 4], tuning: { delayFrames: 2, rollbackFrames: 0 } });
		expect(sent).toEqual([]);
		expect(reasons).toHaveLength(1);
		expect(reasons[0]).toContain('frame 4');

		host.publish('resync', { frame: 4, state: { tick: 4, value: 7 }, timeline: 1, watermarks: [4, 4], tuning: { delayFrames: 2, rollbackFrames: 0 } });
		expect(sent).toHaveLength(1);
	});

	// A hard jump re-founds the match: frame 9 on the new timeline is not the frame 9 the old
	// checkpoint described, and comparing the two reads as a desync that asks for another jump.
	it('never compares a periodic checkpoint across a timeline change', () => {
		const world = room(['A', 'B']);
		let guestTimeline = 0;
		const host = new CheckpointSession({ port: world.ports.A!, isHost: true, hostId: 'A', codec, hashState: hash, modelHash: () => 'm1', term: () => 0, timeline: () => 0 });
		const guest = new CheckpointSession({ port: world.ports.B!, isHost: false, hostId: 'A', codec, hashState: hash, modelHash: () => 'm1', term: () => 0, timeline: () => guestTimeline });
		const requests: number[] = [];
		world.listen('A', () => requests.push(1));
		world.listen('B', (from, data) => guest.receive(from, data));
		const mismatched: number[] = [];
		let held: State | undefined;
		guest.configure({
			stateAt: (frame) => (held?.tick === frame ? held : undefined),
			onMismatch: (frame) => mismatched.push(frame),
			onRecover: (cp) => {
				guestTimeline = cp.timeline;
			},
		});

		// Deferred on timeline 0, then the match jumps to timeline 1 before the frame comes round.
		host.publish('periodic', { frame: 9, state: { tick: 9, value: 4 }, timeline: 0, watermarks: [9, 9], tuning: { delayFrames: 2, rollbackFrames: 0 } });
		host.publish('resync', { frame: 6, state: { tick: 6, value: 1 }, timeline: 1, watermarks: [6, 6], tuning: { delayFrames: 2, rollbackFrames: 0 } });
		expect(guestTimeline).toBe(1);
		held = { tick: 9, value: 99 };
		guest.advanceFrame(9);

		// And one still in flight from the old timeline when the jump landed is not even held.
		host.publish('periodic', { frame: 9, state: { tick: 9, value: 4 }, timeline: 0, watermarks: [9, 9], tuning: { delayFrames: 2, rollbackFrames: 0 } });
		guest.advanceFrame(9);
		expect(mismatched).toEqual([]);
		expect(requests).toEqual([]);
	});

	it('keeps a deferred compare while the speculative tip is past it but the frame is not yet confirmed', () => {
		// Under rollback `advanceFrame` is fed the tip, which runs ahead of the confirmed frontier;
		// the frame the host named becomes answerable only a few frames after the tip passed it.
		const world = room(['A', 'B']);
		const host = new CheckpointSession({ port: world.ports.A!, isHost: true, hostId: 'A', codec, hashState: hash, modelHash: () => 'm1', term: () => 0, timeline: () => 0 });
		const guest = new CheckpointSession({ port: world.ports.B!, isHost: false, hostId: 'A', codec, hashState: hash, modelHash: () => 'm1', term: () => 0, timeline: () => 0 });
		world.listen('A', (from, data) => host.receive(from, data));
		world.listen('B', (from, data) => guest.receive(from, data));
		const matched: number[] = [];
		let confirmed: State | undefined;
		guest.configure({ stateAt: (frame) => (confirmed?.tick === frame ? confirmed : undefined), onMatch: (frame) => matched.push(frame), onRecover: () => {} });
		host.publish('periodic', { frame: 9, state: { tick: 9, value: 4 }, timeline: 0, watermarks: [9, 9], tuning: { delayFrames: 2, rollbackFrames: 4 } });
		guest.advanceFrame(11);
		guest.advanceFrame(12);
		confirmed = { tick: 9, value: 4 };
		guest.advanceFrame(13);
		expect(matched).toEqual([9]);
	});

	it('gives up on a deferred compare once the frame is behind it and nothing retains it', () => {
		const world = room(['A', 'B']);
		const host = new CheckpointSession({ port: world.ports.A!, isHost: true, hostId: 'A', codec, hashState: hash, modelHash: () => 'm1', term: () => 0, timeline: () => 0 });
		const guest = new CheckpointSession({ port: world.ports.B!, isHost: false, hostId: 'A', codec, hashState: hash, modelHash: () => 'm1', term: () => 0, timeline: () => 0 });
		world.listen('A', (from, data) => host.receive(from, data));
		world.listen('B', (from, data) => guest.receive(from, data));
		const recovered: State[] = [];
		guest.configure({ stateAt: () => undefined, onRecover: (cp) => recovered.push(cp.state) });
		host.publish('periodic', { frame: 9, state: { tick: 9, value: 4 }, timeline: 0, watermarks: [9, 9], tuning: { delayFrames: 2, rollbackFrames: 0 } });
		guest.advanceFrame(12);
		guest.advanceFrame(13);
		// Dropped, not held for ever and not escalated: the next pulse names a newer frame.
		expect(recovered).toEqual([]);
	});

	it('rejects a tampered state/model/term before recovery', () => {
		const checkpoint = { frame: 3, state: { tick: 3, value: 2 }, stateHash: hash({ tick: 3, value: 2 }), modelHash: 'm', term: 1, timeline: 0, watermarks: [3], tuning: { delayFrames: 1, rollbackFrames: 0 } };
		const bytes = encodeCheckpoint('recovery', checkpoint, codec);
		expect(decodeCheckpoint(bytes, codec)?.checkpoint).toEqual(checkpoint);
		const wire = JSON.parse(new TextDecoder().decode(bytes));
		wire.state.value = 8;
		const tampered = new TextEncoder().encode(JSON.stringify(wire));
		const world = room(['A', 'B']);
		const guest = new CheckpointSession({ port: world.ports.B!, isHost: false, hostId: 'A', codec, hashState: hash, modelHash: () => 'm', term: () => 1, timeline: () => 0 });
		const invalid: string[] = [];
		guest.configure({ stateAt: () => undefined, onRecover: () => expect.fail('must not recover'), onInvalid: (reason) => invalid.push(reason) });
		expect(guest.receive('A', tampered)).toBe(true);
		expect(invalid).toEqual(['state hash mismatch']);
	});
});
