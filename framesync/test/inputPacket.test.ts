import { describe, expect, it } from 'vitest';
import { decodeInputPacket, encodeInputPacket, inputRedundancy, type FixedInputCodec } from '../src/index.js';

type Input = { axis: number; pressed: boolean };

const codec: FixedInputCodec<Input> = {
	bytes: 2,
	encode(input, output, offset) {
		output[offset] = input.axis + 8;
		output[offset + 1] = input.pressed ? 1 : 0;
	},
	decode(data, offset) {
		const axis = data[offset]!;
		const button = data[offset + 1]!;
		if (axis > 16 || button > 1) return undefined;
		return { axis: axis - 8, pressed: button === 1 };
	},
};

describe('redundant input packets', () => {
	it('round-trips multiple slots and frames', () => {
		const packet = encodeInputPacket({
			headFrame: 12,
			slots: [0, 3],
			frames: [
				[
					{ axis: -2, pressed: false },
					{ axis: 4, pressed: true },
				],
				[
					{ axis: 1, pressed: true },
					{ axis: 0, pressed: false },
				],
			],
			codec,
		});

		expect(decodeInputPacket(packet, { codec, maxSlots: 4, maxBytes: 1200 })).toEqual({
			headFrame: 12,
			slots: [0, 3],
			frames: [
				[
					{ axis: -2, pressed: false },
					{ axis: 4, pressed: true },
				],
				[
					{ axis: 1, pressed: true },
					{ axis: 0, pressed: false },
				],
			],
		});
	});

	it('rejects malformed data atomically', () => {
		const valid = encodeInputPacket({
			headFrame: 2,
			slots: [0],
			frames: [[{ axis: 0, pressed: false }]],
			codec,
		});
		const duplicate = new Uint8Array([0, 0, 0, 2, 1, 2, 0, 0, 8, 0, 8, 0]);
		const badInput = valid.slice();
		badInput[7] = 25;

		expect(decodeInputPacket(valid.subarray(0, valid.length - 1), { codec, maxSlots: 2 })).toBeUndefined();
		expect(decodeInputPacket(duplicate, { codec, maxSlots: 2 })).toBeUndefined();
		expect(decodeInputPacket(badInput, { codec, maxSlots: 2 })).toBeUndefined();
		expect(decodeInputPacket(valid, { codec, maxSlots: 2, maxBytes: valid.length - 1 })).toBeUndefined();
	});

	it('sizes unreliable redundancy from tuning and the byte cap', () => {
		expect(
			inputRedundancy({
				unreliable: true,
				slotCount: 4,
				inputBytes: 2,
				maxPacketBytes: 74,
				delayFrames: 30,
				rollbackFrames: 30,
			})
		).toBe(8);
		expect(
			inputRedundancy({
				unreliable: true,
				slotCount: 1,
				inputBytes: 2,
				maxPacketBytes: 1200,
				delayFrames: 30,
				rollbackFrames: 30,
			})
		).toBe(62);
		// Unacknowledged frames ride again until they are acknowledged — up to the byte cap, never past it.
		const backlog = {
			unreliable: true,
			slotCount: 1,
			inputBytes: 2,
			maxPacketBytes: 1200,
			delayFrames: 2,
			rollbackFrames: 4,
		};
		expect(inputRedundancy(backlog)).toBe(8);
		expect(inputRedundancy({ ...backlog, backlogFrames: 40 })).toBe(40);
		expect(inputRedundancy({ ...backlog, backlogFrames: 9000 })).toBe(255);
		expect(inputRedundancy({ ...backlog, maxPacketBytes: 74, backlogFrames: 9000 })).toBe(33);
		// A reliable transport repeats nothing — but a frame that never went out still has to go.
		expect(inputRedundancy({ ...backlog, unreliable: false, backlogFrames: 5 })).toBe(5);
		expect(
			inputRedundancy({
				unreliable: false,
				slotCount: 4,
				inputBytes: 2,
				maxPacketBytes: 10,
				delayFrames: 30,
				rollbackFrames: 30,
			})
		).toBe(2);
		expect(() =>
			inputRedundancy({
				unreliable: true,
				slotCount: 4,
				inputBytes: 2,
				maxPacketBytes: 10,
				delayFrames: 0,
				rollbackFrames: 0,
			})
		).toThrow(/cannot hold one input frame/);
	});
});
