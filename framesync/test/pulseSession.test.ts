import { describe, expect, it } from 'vitest';
import { delayFirstTuning, decodePulseMessage } from '../src/index.js';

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
