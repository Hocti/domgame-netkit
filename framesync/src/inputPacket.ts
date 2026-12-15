export type FixedInputCodec<Input> = {
	/** Exact encoded width of one input value. */
	readonly bytes: number;
	encode(input: Input, output: Uint8Array, offset: number): void;
	/** Return undefined when the bytes do not describe a valid input. */
	decode(data: Uint8Array, offset: number): Input | undefined;
};

export type EncodeInputPacketOptions<Input> = {
	headFrame: number;
	/** Seat indices represented by every row, in row order. */
	slots: readonly number[];
	/** Oldest to newest; the last row is `headFrame`. */
	frames: readonly (readonly Input[])[];
	codec: FixedInputCodec<Input>;
};

export type DecodeInputPacketOptions<Input> = {
	codec: FixedInputCodec<Input>;
	/** Valid slot indices are `0..maxSlots-1`. */
	maxSlots: number;
	/** Reject packets larger than the transport can carry. */
	maxBytes?: number;
};

export type DecodedInputPacket<Input> = {
	headFrame: number;
	slots: number[];
	/** Oldest to newest; the last row is `headFrame`. */
	frames: Input[][];
};

const HEADER_BYTES = 6;

/** Number of bytes required before any input rows. */
export function inputPacketHeaderBytes(slotCount: number): number {
	return HEADER_BYTES + slotCount;
}

export function encodeInputPacket<Input>(options: EncodeInputPacketOptions<Input>): Uint8Array {
	const { headFrame, slots, frames, codec } = options;
	assertSafeUint32(headFrame, 'headFrame');
	assertByteCount(codec.bytes, 'codec.bytes');
	if (slots.length < 1 || slots.length > 255) throw new RangeError('slots must contain 1..255 entries.');
	if (frames.length < 1 || frames.length > 255 || frames.length > headFrame + 1) {
		throw new RangeError('frames must contain 1..255 rows ending at headFrame.');
	}
	const seen = new Set<number>();
	for (const slot of slots) {
		if (!Number.isInteger(slot) || slot < 0 || slot > 255 || seen.has(slot)) {
			throw new RangeError('slots must be unique byte-sized indices.');
		}
		seen.add(slot);
	}
	for (const row of frames) {
		if (row.length !== slots.length) throw new RangeError('every input row must match slots.length.');
	}

	const output = new Uint8Array(HEADER_BYTES + slots.length + frames.length * slots.length * codec.bytes);
	new DataView(output.buffer).setUint32(0, headFrame);
	output[4] = frames.length;
	output[5] = slots.length;
	output.set(slots, HEADER_BYTES);
	let offset = HEADER_BYTES + slots.length;
	for (const row of frames) {
		for (const input of row) {
			codec.encode(input, output, offset);
			offset += codec.bytes;
		}
	}
	return output;
}

/** Decode peer-controlled bytes. Invalid packets return undefined and never partially apply. */
export function decodeInputPacket<Input>(
	data: Uint8Array,
	options: DecodeInputPacketOptions<Input>
): DecodedInputPacket<Input> | undefined {
	const { codec, maxSlots } = options;
	if (!Number.isSafeInteger(maxSlots) || maxSlots < 1 || maxSlots > 256) return undefined;
	if (!Number.isSafeInteger(codec.bytes) || codec.bytes < 1 || codec.bytes > 255) return undefined;
	if (data.length < HEADER_BYTES || (options.maxBytes !== undefined && data.length > options.maxBytes))
		return undefined;

	const headFrame = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0);
	const frameCount = data[4]!;
	const slotCount = data[5]!;
	if (frameCount === 0 || slotCount === 0 || frameCount > headFrame + 1) return undefined;
	const expected = HEADER_BYTES + slotCount + frameCount * slotCount * codec.bytes;
	if (data.length !== expected) return undefined;

	const slots: number[] = [];
	const seen = new Set<number>();
	for (let index = 0; index < slotCount; index++) {
		const slot = data[HEADER_BYTES + index]!;
		if (slot >= maxSlots || seen.has(slot)) return undefined;
		seen.add(slot);
		slots.push(slot);
	}

	let offset = HEADER_BYTES + slotCount;
	const frames: Input[][] = [];
	for (let frame = 0; frame < frameCount; frame++) {
		const row: Input[] = [];
		for (let slot = 0; slot < slotCount; slot++) {
			const input = codec.decode(data, offset);
			if (input === undefined) return undefined;
			row.push(input);
			offset += codec.bytes;
		}
		frames.push(row);
	}
	return { headFrame, slots, frames };
}

export type RedundancyOptions = {
	unreliable: boolean;
	slotCount: number;
	inputBytes: number;
	maxPacketBytes: number;
	delayFrames: number;
	rollbackFrames: number;
	reliableFrames?: number;
	minimumUnreliableFrames?: number;
	marginFrames?: number;
	/**
	 * Frames the slowest receiver has not acknowledged yet — or, on a reliable transport, frames
	 * never put on it. A datagram is never retransmitted, so every one of them rides again until
	 * it is: what repairs a burst longer than the fixed window, and a link that loses one way only.
	 */
	backlogFrames?: number;
};

/** Choose a resend horizon from live tuning without exceeding one transport packet. */
export function inputRedundancy(options: RedundancyOptions): number {
	const {
		unreliable,
		slotCount,
		inputBytes,
		maxPacketBytes,
		delayFrames,
		rollbackFrames,
		reliableFrames = 2,
		minimumUnreliableFrames = 8,
		marginFrames = 2,
		backlogFrames = 0,
	} = options;
	if (
		![
			slotCount,
			inputBytes,
			maxPacketBytes,
			delayFrames,
			rollbackFrames,
			reliableFrames,
			minimumUnreliableFrames,
			marginFrames,
			backlogFrames,
		].every(Number.isSafeInteger) ||
		slotCount < 1 ||
		inputBytes < 1 ||
		maxPacketBytes < 1 ||
		delayFrames < 0 ||
		rollbackFrames < 0 ||
		reliableFrames < 1 ||
		minimumUnreliableFrames < 1 ||
		marginFrames < 0 ||
		backlogFrames < 0
	) {
		throw new RangeError('redundancy options must be non-negative safe integers with positive sizes.');
	}
	// A reliable transport loses nothing, so the backlog there is the frames never put on it.
	if (!unreliable) return clampFrameCount(Math.max(reliableFrames, backlogFrames));
	const bytesPerFrame = slotCount * inputBytes;
	const headerBytes = inputPacketHeaderBytes(slotCount);
	const byBytes = Math.floor((maxPacketBytes - headerBytes) / bytesPerFrame);
	if (byBytes < 1) throw new RangeError('maxPacketBytes cannot hold one input frame.');
	const wanted = Math.max(minimumUnreliableFrames, delayFrames + rollbackFrames + marginFrames, backlogFrames);
	return Math.max(1, Math.min(255, Math.floor(wanted), byBytes));
}

function assertSafeUint32(value: number, label: string): void {
	if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
		throw new RangeError(`${label} must be an unsigned 32-bit integer.`);
	}
}

function assertByteCount(value: number, label: string): void {
	if (!Number.isSafeInteger(value) || value < 1 || value > 255) {
		throw new RangeError(`${label} must be 1..255.`);
	}
}

function clampFrameCount(value: number): number {
	return Number.isFinite(value) ? Math.max(1, Math.min(255, Math.floor(value))) : 1;
}
