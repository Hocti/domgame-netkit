import { describe, expect, it } from 'vitest';
import { decodeInputRelay, encodeInputRelay, inputRelayHeaderBytes } from '../src/index.js';

describe('input relay envelope', () => {
	it('round-trips origin, ack watermarks and an opaque inner packet', () => {
		const bytes = encodeInputRelay({
			originPeer: 1,
			timeline: 7,
			watermarks: [14, 9, -1],
			payload: new Uint8Array([3, 4, 5]),
		});
		expect(bytes.length).toBe(inputRelayHeaderBytes(3) + 3);
		expect(decodeInputRelay(bytes, { peerCount: 3, maxBytes: 1200 })).toEqual({
			originPeer: 1,
			timeline: 7,
			watermarks: [14, 9, -1],
			digest: undefined,
			payload: new Uint8Array([3, 4, 5]),
		});
	});

	// The whole point of the digest: a receiver reads each hash's frame number off `headFrame` and
	// the array length, so the numbers have to survive the round trip exactly or every comparison
	// downstream is made against the wrong frame.
	it('carries a history digest, and costs exactly the bytes it is budgeted', () => {
		const hashes = [0x0000, 0xffff, 0x1234, 0xabcd];
		const bytes = encodeInputRelay({
			originPeer: 0,
			timeline: 0,
			watermarks: [40, 38],
			digest: { headFrame: 40, hashes },
			payload: new Uint8Array([7, 7]),
		});
		expect(bytes.length).toBe(inputRelayHeaderBytes(2, hashes.length) + 2);
		expect(decodeInputRelay(bytes, { peerCount: 2, maxBytes: 1200 })).toEqual({
			originPeer: 0,
			timeline: 0,
			watermarks: [40, 38],
			digest: { headFrame: 40, hashes },
			payload: new Uint8Array([7, 7]),
		});
	});

	it('rejects malformed/version-mismatched data atomically', () => {
		const valid = encodeInputRelay({
			originPeer: 0,
			timeline: 0,
			watermarks: [2, -1],
			payload: new Uint8Array([7]),
		});
		const wrongVersion = valid.slice();
		wrongVersion[1] = 99;
		const wrongPeers = valid.slice();
		wrongPeers[3] = 3;
		// A digest count byte that claims more frames than the packet actually carries must not be
		// read past the end of the buffer, nor be allowed to eat the payload.
		const overlongDigest = valid.slice();
		overlongDigest[4] = 8;
		expect(decodeInputRelay(wrongVersion, { peerCount: 2 })).toBeUndefined();
		expect(decodeInputRelay(wrongPeers, { peerCount: 2 })).toBeUndefined();
		expect(decodeInputRelay(overlongDigest, { peerCount: 2 })).toBeUndefined();
		expect(decodeInputRelay(valid.subarray(0, valid.length - 1), { peerCount: 2 })).toBeUndefined();
	});

	// A digest naming frames before zero is the one field that can be self-contradictory rather
	// than merely truncated, and it arrives from a peer.
	it('rejects a digest that would describe frames before the match began', () => {
		const bytes = encodeInputRelay({
			originPeer: 0,
			timeline: 0,
			watermarks: [1, 1],
			digest: { headFrame: 1, hashes: [1, 2] },
			payload: new Uint8Array([7]),
		});
		const view = new DataView(bytes.buffer);
		view.setUint32(inputRelayHeaderBytes(2), 0); // headFrame 0, still claiming two frames
		expect(decodeInputRelay(bytes, { peerCount: 2 })).toBeUndefined();
	});
});
