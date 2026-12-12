export type InputRelayEnvelope = {
	/** Index into the session's immutable peer roster. */
	originPeer: number;
	/**
	 * Which input timeline the packet belongs to, as one byte. A hard jump (pause sync, resync,
	 * load, migration) re-founds every machine's input rows; a datagram still in flight from before
	 * it describes rows that no longer exist, and a receiver that took it would hold input its
	 * sender is about to sample again, differently. Compared for equality only, so it may wrap.
	 */
	timeline: number;
	/** Origin's newest contiguous input frame known for every peer — an acknowledgement. */
	watermarks: number[];
	/**
	 * The origin's own recent history, as a short hash per frame — oldest first, the last one being
	 * `headFrame`. Optional: a session that does not hash its frames simply omits it.
	 *
	 * **Why it rides here rather than in a message of its own.** Two machines running one simulation
	 * only ever *notice* they have diverged when something compares them, and the two comparisons
	 * that already existed are both too coarse to act on: the pulse hashes one frame every five
	 * seconds, and a periodic checkpoint carries a whole state and so cannot be sent often. Neither
	 * answers "which frame did it start at", which is the only question worth asking, because a
	 * simulation that diverges at frame F is identical at F−1 and the difference between those two
	 * frames is the bug. A couple of bytes per frame on a packet that is already going out every
	 * frame answers it exactly, for free, and needs no reply.
	 *
	 * Two bytes is deliberate. A collision is 1-in-65536 *per frame*, and a real divergence is
	 * permanent — every later frame differs too — so the first mismatch is caught essentially at
	 * once even though any single frame's hash is not proof on its own.
	 */
	digest?: { headFrame: number; hashes: readonly number[] };
	/** The unchanged game/input packet payload. */
	payload: Uint8Array;
};

const MAGIC = 0xf1;
/** Bumped when the timeline byte was added after the digest's frame count. */
const VERSION = 3;
const FIXED_BYTES = 6;
const DIGEST_HEADER_BYTES = 4;
const DIGEST_HASH_BYTES = 2;

export function inputRelayHeaderBytes(peerCount: number, digestFrames = 0): number {
	assertByte(peerCount, 'peerCount');
	assertByte(digestFrames, 'digestFrames');
	return FIXED_BYTES + peerCount * 4 + digestBytes(digestFrames);
}

function digestBytes(frames: number): number {
	return frames === 0 ? 0 : DIGEST_HEADER_BYTES + frames * DIGEST_HASH_BYTES;
}

/** Wrap a game-independent input packet with origin, ack watermarks and a history digest. */
export function encodeInputRelay(envelope: InputRelayEnvelope): Uint8Array {
	assertByte(envelope.originPeer, 'originPeer');
	assertByte(envelope.timeline, 'timeline');
	if (envelope.watermarks.length < 1 || envelope.watermarks.length > 255) {
		throw new RangeError('watermarks must contain 1..255 peers.');
	}
	if (envelope.originPeer >= envelope.watermarks.length) throw new RangeError('originPeer is outside watermarks.');
	if (envelope.payload.length < 1 || envelope.payload.length > 0xffff) {
		throw new RangeError('payload must contain 1..65535 bytes.');
	}
	const digest = envelope.digest;
	const hashCount = digest ? digest.hashes.length : 0;
	assertByte(hashCount, 'digest.hashes.length');
	if (digest && hashCount > 0) {
		if (!Number.isSafeInteger(digest.headFrame) || digest.headFrame < 0 || digest.headFrame > 0xffffffff) {
			throw new RangeError('digest.headFrame must be an unsigned 32-bit integer.');
		}
		if (hashCount > digest.headFrame + 1) throw new RangeError('digest cannot describe frames before zero.');
	}
	const watermarkBytes = envelope.watermarks.length * 4;
	const output = new Uint8Array(FIXED_BYTES + watermarkBytes + digestBytes(hashCount) + envelope.payload.length);
	output[0] = MAGIC;
	output[1] = VERSION;
	output[2] = envelope.originPeer;
	output[3] = envelope.watermarks.length;
	output[4] = hashCount;
	output[5] = envelope.timeline;
	const view = new DataView(output.buffer);
	for (let index = 0; index < envelope.watermarks.length; index++) {
		const value = envelope.watermarks[index]!;
		if (!Number.isSafeInteger(value) || value < -1 || value > 0xffffffff - 1) {
			throw new RangeError('watermarks must be -1 or unsigned 32-bit frame numbers.');
		}
		view.setUint32(FIXED_BYTES + index * 4, value + 1);
	}
	let offset = FIXED_BYTES + watermarkBytes;
	if (digest && hashCount > 0) {
		view.setUint32(offset, digest.headFrame);
		offset += DIGEST_HEADER_BYTES;
		for (const hash of digest.hashes) {
			view.setUint16(offset, hash & 0xffff);
			offset += DIGEST_HASH_BYTES;
		}
	}
	output.set(envelope.payload, offset);
	return output;
}

/** Invalid peer-controlled bytes return undefined without exposing a partial payload. */
export function decodeInputRelay(
	data: Uint8Array,
	options: { peerCount: number; maxBytes?: number }
): InputRelayEnvelope | undefined {
	if (!Number.isSafeInteger(options.peerCount) || options.peerCount < 1 || options.peerCount > 255) return undefined;
	if (data.length < FIXED_BYTES || (options.maxBytes !== undefined && data.length > options.maxBytes))
		return undefined;
	if (data[0] !== MAGIC || data[1] !== VERSION || data[3] !== options.peerCount) return undefined;
	const originPeer = data[2]!;
	const hashCount = data[4]!;
	if (originPeer >= options.peerCount) return undefined;
	const digestOffset = FIXED_BYTES + options.peerCount * 4;
	const payloadOffset = digestOffset + digestBytes(hashCount);
	if (data.length <= payloadOffset) return undefined;
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const watermarks: number[] = [];
	for (let index = 0; index < options.peerCount; index++) {
		watermarks.push(view.getUint32(FIXED_BYTES + index * 4) - 1);
	}
	let digest: InputRelayEnvelope['digest'];
	if (hashCount > 0) {
		const headFrame = view.getUint32(digestOffset);
		if (hashCount > headFrame + 1) return undefined;
		const hashes: number[] = [];
		for (let index = 0; index < hashCount; index++) {
			hashes.push(view.getUint16(digestOffset + DIGEST_HEADER_BYTES + index * DIGEST_HASH_BYTES));
		}
		digest = { headFrame, hashes };
	}
	return { originPeer, timeline: data[5]!, watermarks, digest, payload: data.slice(payloadOffset) };
}

function assertByte(value: number, label: string): void {
	if (!Number.isSafeInteger(value) || value < 0 || value > 255) throw new RangeError(`${label} must be a byte.`);
}
