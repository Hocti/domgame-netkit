import { systemSessionClock, type SessionClock } from './clock.js';
import type { ReliablePort, ReliableTarget, ValueCodec } from './startBarrier.js';
import type { Tuning } from './pulseSession.js';

/**
 * Why a confirmed state is being published.
 *
 * `'recovery'` and `'resync'` are the two repairs, and the difference between them is *who moves*.
 * A recovery is aimed at one machine that disagreed and leaves everyone else where they are — safe
 * only where the receiver can replay its retained inputs back to its former tip. A resync is
 * match-wide: the author re-founds its own timeline on the state it publishes, so every machine,
 * the author included, lands on the same frame with the same input schedule. That is the one repair
 * that cannot strand anybody, and it is what a stall that has gone on too long is answered with.
 */
export type CheckpointReason = 'periodic' | 'recovery' | 'resync' | 'pause' | 'load' | 'migration';

export type ConfirmedCheckpoint<State> = {
	frame: number;
	state: State;
	stateHash: number;
	modelHash: string;
	term: number;
	/**
	 * Which input timeline the checkpoint is on. A checkpoint that moves the match (every reason
	 * but `'periodic'`) carries the number of the timeline it *starts*, and a receiver adopts it —
	 * the author's number, never a count of its own, so a machine that missed a jump cannot drift.
	 */
	timeline: number;
	watermarks: readonly number[];
	tuning: Tuning;
};

export type CheckpointSessionOptions<State> = {
	port: ReliablePort;
	isHost: boolean;
	hostId: string;
	codec: ValueCodec<State>;
	hashState: (state: State) => number;
	modelHash: () => string;
	term: () => number;
	/** The timeline this machine is on, so a periodic checkpoint about another one is not compared. */
	timeline: () => number;
	clock?: SessionClock;
	requestCooldownMs?: number;
};

export type CheckpointReceiveResult =
	| 'unhandled'
	| 'ignored'
	| 'invalid'
	| 'matched'
	/** A periodic checkpoint held until this machine reaches its frame — see {@link CheckpointSession.advanceFrame}. */
	| 'deferred'
	| 'requested'
	| 'recovered';

type CheckpointWire = {
	t: 'cp';
	reason: CheckpointReason;
	frame: number;
	state: unknown;
	stateHash: number;
	modelHash: string;
	term: number;
	timeline: number;
	watermarks: number[];
	delayFrames: number;
	rollbackFrames: number;
};
type RequestWire = { t: 'cr'; frame: number };

/** How far past a deferred periodic checkpoint's frame this machine may run before the compare
 *  is abandoned — generous next to any rollback window, and a newer checkpoint supersedes it anyway. */
const PERIODIC_HOLD_FRAMES = 240;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Reliable confirmed-state compare/request/recovery protocol. */
export class CheckpointSession<State> {
	private readonly port: ReliablePort;
	private isHost: boolean;
	private hostId: string;
	private readonly codec: ValueCodec<State>;
	private readonly hashState: (state: State) => number;
	private readonly modelHash: () => string;
	private readonly term: () => number;
	private readonly timeline: () => number;
	private readonly clock: SessionClock;
	private readonly requestCooldownMs: number;
	private latest: ConfirmedCheckpoint<State> | null = null;
	/** A periodic checkpoint naming a frame this machine could not answer for yet — see
	 *  {@link advanceFrame}. Only ever one: a newer one supersedes it. */
	private pendingPeriodic: ConfirmedCheckpoint<State> | null = null;
	private lastRequestAt = Number.NEGATIVE_INFINITY;
	private stateAt?: (frame: number) => State | undefined;
	private onMatchCallback?: (frame: number) => void;
	private onRecoverCallback?: (checkpoint: ConfirmedCheckpoint<State>, reason: CheckpointReason) => void;
	private onMismatchCallback?: (frame: number, mine: number, theirs: number) => void;
	private onInvalidCallback?: (reason: string) => void;
	private onRequestCallback?: (from: string, frame: number) => boolean;

	constructor(options: CheckpointSessionOptions<State>) {
		this.port = options.port;
		this.isHost = options.isHost;
		this.hostId = options.hostId;
		this.codec = options.codec;
		this.hashState = options.hashState;
		this.modelHash = options.modelHash;
		this.term = options.term;
		this.timeline = options.timeline;
		this.clock = options.clock ?? systemSessionClock;
		this.requestCooldownMs = options.requestCooldownMs ?? 2000;
	}

	/** Adopt the host chosen by the membership transport for the next authority term. */
	adoptHost(hostId: string): void {
		if (!hostId) throw new Error('CheckpointSession: host id is required.');
		this.hostId = hostId;
		this.isHost = hostId === this.port.selfId;
		this.lastRequestAt = Number.NEGATIVE_INFINITY;
		// Authored by a host that is gone, and about a timeline the successor is about to re-found.
		this.pendingPeriodic = null;
	}

	configure(options: {
		stateAt: (frame: number) => State | undefined;
		onMatch?: (frame: number) => void;
		/**
		 * A confirmed frame compared and did *not* agree — reported the moment it is known, which is
		 * not the moment it is repaired: the recovery is a round trip away and may never arrive.
		 * Separating the two is what makes "how often does this desync" answerable.
		 */
		onMismatch?: (frame: number, mine: number, theirs: number) => void;
		onRecover: (checkpoint: ConfirmedCheckpoint<State>, reason: CheckpointReason) => void;
		onInvalid?: (reason: string) => void;
		/**
		 * Host only: a peer has asked to be repaired. Return **true** to say the owner has answered
		 * it — typically with a match-wide `'resync'` publish, which is the only answer that cannot
		 * strand the asker (see {@link CheckpointReason}).
		 *
		 * Left unset, the fallback below replies privately with the newest retained checkpoint. That
		 * is a frame in the *host's past* and the host does not move onto it, so the asker jumps
		 * backwards alone; if it lands further back than the input packets still repeat, neither
		 * machine can ever satisfy the other again.
		 */
		onRequest?: (from: string, frame: number) => boolean;
	}): void {
		this.stateAt = options.stateAt;
		this.onMatchCallback = options.onMatch;
		this.onMismatchCallback = options.onMismatch;
		this.onRecoverCallback = options.onRecover;
		this.onInvalidCallback = options.onInvalid;
		this.onRequestCallback = options.onRequest;
	}

	/** Host publishes a confirmed snapshot. Pause/load/migration use this same entry point. */
	publish(
		reason: CheckpointReason,
		checkpoint: Omit<ConfirmedCheckpoint<State>, 'stateHash' | 'modelHash' | 'term'>
	): void {
		const data = this.prepare(reason, checkpoint);
		if (data) this.send('all', data);
	}

	/** Build and retain the exact wire checkpoint for embedding in another reliable protocol. */
	prepare(
		reason: CheckpointReason,
		checkpoint: Omit<ConfirmedCheckpoint<State>, 'stateHash' | 'modelHash' | 'term'>
	): Uint8Array | undefined {
		if (!this.isHost) return undefined;
		const complete: ConfirmedCheckpoint<State> = {
			...checkpoint,
			stateHash: this.hashState(checkpoint.state),
			modelHash: this.modelHash(),
			term: this.term(),
		};
		const data = encodeCheckpoint(reason, complete, this.codec);
		// A state that changes on its way through the codec is one every guest would reject, for a
		// hash it cannot reproduce — silently, on machines that cannot know why. Named here instead,
		// on the machine that built it, and not sent.
		const echoed = decodeCheckpoint(data, this.codec)?.checkpoint.state;
		if (echoed === undefined || this.hashState(echoed) !== complete.stateHash) {
			this.onInvalidCallback?.(
				`the state at frame ${checkpoint.frame} does not survive its own wire encoding — it holds a value JSON cannot carry (Infinity, NaN, undefined, a Map); keep simulation state to finite numbers, strings, booleans, null, arrays and plain objects`
			);
			return undefined;
		}
		this.latest = complete;
		return data;
	}

	/** Decode one bulk-channel packet. */
	receive(from: string, data: Uint8Array): boolean {
		return this.receiveResult(from, data) !== 'unhandled';
	}

	/** Decode one packet and report whether it was accepted, compared, or rejected. */
	receiveResult(from: string, data: Uint8Array): CheckpointReceiveResult {
		const request = decodeRequest(data);
		if (request) {
			if (!this.isHost || from === this.port.selfId) return 'ignored';
			if (this.onRequestCallback?.(from, request.frame)) return 'ignored';
			if (this.latest) this.send(from, encodeCheckpoint('recovery', this.latest, this.codec));
			return 'ignored';
		}
		const decoded = decodeCheckpoint(data, this.codec);
		if (!decoded) return 'unhandled';
		if (from !== this.hostId || this.isHost) return 'ignored';
		const invalid = this.validate(decoded.checkpoint);
		if (invalid) {
			this.onInvalidCallback?.(invalid);
			return 'invalid';
		}
		if (decoded.reason === 'periodic') {
			// About a timeline a jump has since replaced: the same frame number is a different frame.
			if (decoded.checkpoint.timeline !== this.timeline()) return 'ignored';
			this.pendingPeriodic = decoded.checkpoint;
			return this.comparePeriodic() ?? 'deferred';
		}
		// Whatever compare was waiting described the timeline this checkpoint is about to replace.
		this.pendingPeriodic = null;
		this.onRecoverCallback?.(decoded.checkpoint, decoded.reason);
		return 'recovered';
	}

	/**
	 * Offer the frame this machine is holding, so a deferred periodic compare can be made.
	 *
	 * A periodic checkpoint names the frame the *host* was on when it sent it, which is essentially
	 * never the frame the receiver is holding when it lands — the packet had to travel. Asking
	 * `stateAt` at that instant therefore answers `undefined` almost every time, and treating "I
	 * could not compare" as "I am out of sync" made every periodic checkpoint request a recovery:
	 * a hard jump back to a frame the machine had already left, whose input rows it had already
	 * forgotten, from which it could never be handed another frame. Both machines then sat waiting
	 * for the other, which is exactly what a pause (or an F4 load) put right, because both re-found
	 * the input timeline.
	 *
	 * So the compare waits for the frame instead, the same deferral `PulseSession.checkHash`
	 * already performs for the pulse hash. Call it once per simulated frame.
	 */
	advanceFrame(frame: number): void {
		const pending = this.pendingPeriodic;
		if (!pending) return;
		if (this.comparePeriodic()) return;
		// Still unanswerable well past it: nothing retains that frame any more, so there is nothing
		// left to compare. Drop it rather than hold it forever — the next pulse names a newer frame.
		// Not dropped the moment `frame` passes it: under rollback `frame` is the speculative tip,
		// and `stateAt` rightly declines to answer until the named frame is confirmed, which can be
		// several frames after the tip went by.
		if (frame > pending.frame + PERIODIC_HOLD_FRAMES) this.pendingPeriodic = null;
	}

	/** The compare itself, or `null` while the frame it names cannot be answered for. */
	private comparePeriodic(): CheckpointReceiveResult | null {
		const pending = this.pendingPeriodic;
		if (!pending) return null;
		const mine = this.stateAt?.(pending.frame);
		if (mine === undefined) return null;
		this.pendingPeriodic = null;
		const hash = this.hashState(mine);
		if (hash === pending.stateHash) {
			this.onMatchCallback?.(pending.frame);
			return 'matched';
		}
		this.onMismatchCallback?.(pending.frame, hash, pending.stateHash);
		this.request(pending.frame);
		return 'requested';
	}

	request(frame: number): boolean {
		if (this.isHost || !Number.isSafeInteger(frame) || frame < 0) return false;
		const now = this.clock.wallNow();
		if (now - this.lastRequestAt < this.requestCooldownMs) return false;
		this.lastRequestAt = now;
		this.send(this.hostId, encoder.encode(JSON.stringify({ t: 'cr', frame } satisfies RequestWire)));
		return true;
	}

	private validate(checkpoint: ConfirmedCheckpoint<State>): string | null {
		if (checkpoint.term !== this.term()) return 'roster term mismatch';
		if (checkpoint.modelHash !== this.modelHash()) return 'model hash mismatch';
		if (this.hashState(checkpoint.state) !== checkpoint.stateHash) return 'state hash mismatch';
		return null;
	}

	private send(to: ReliableTarget, data: Uint8Array): void {
		this.port.send(to, data);
	}
}

export function encodeCheckpoint<State>(
	reason: CheckpointReason,
	checkpoint: ConfirmedCheckpoint<State>,
	codec: ValueCodec<State>
): Uint8Array {
	const wire: CheckpointWire = {
		t: 'cp',
		reason,
		frame: checkpoint.frame,
		state: codec.encode(checkpoint.state),
		stateHash: checkpoint.stateHash,
		modelHash: checkpoint.modelHash,
		term: checkpoint.term,
		timeline: checkpoint.timeline,
		watermarks: [...checkpoint.watermarks],
		delayFrames: checkpoint.tuning.delayFrames,
		rollbackFrames: checkpoint.tuning.rollbackFrames,
	};
	return encoder.encode(JSON.stringify(wire));
}

export function decodeCheckpoint<State>(
	data: Uint8Array,
	codec: ValueCodec<State>
): { reason: CheckpointReason; checkpoint: ConfirmedCheckpoint<State> } | undefined {
	const value = parse(data);
	if (!isRecord(value) || value.t !== 'cp' || !isReason(value.reason)) return undefined;
	if (
		!uint(value.frame) ||
		!safeInteger(value.stateHash) ||
		typeof value.modelHash !== 'string' ||
		!uint(value.term) ||
		!uint(value.timeline) ||
		!Array.isArray(value.watermarks) ||
		!value.watermarks.every((entry) => safeInteger(entry) && entry >= -1) ||
		!uint(value.delayFrames) ||
		!uint(value.rollbackFrames)
	)
		return undefined;
	const state = codec.decode(value.state);
	if (state === undefined) return undefined;
	return {
		reason: value.reason,
		checkpoint: {
			frame: value.frame,
			state,
			stateHash: value.stateHash,
			modelHash: value.modelHash,
			term: value.term,
			timeline: value.timeline,
			watermarks: value.watermarks,
			tuning: { delayFrames: value.delayFrames, rollbackFrames: value.rollbackFrames },
		},
	};
}

function decodeRequest(data: Uint8Array): RequestWire | undefined {
	const value = parse(data);
	return isRecord(value) && value.t === 'cr' && uint(value.frame) ? { t: 'cr', frame: value.frame } : undefined;
}

function parse(data: Uint8Array): unknown {
	try {
		return JSON.parse(decoder.decode(data));
	} catch {
		return undefined;
	}
}

function isReason(value: unknown): value is CheckpointReason {
	return (
		value === 'periodic' ||
		value === 'recovery' ||
		value === 'resync' ||
		value === 'pause' ||
		value === 'load' ||
		value === 'migration'
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeInteger(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value);
}

function uint(value: unknown): value is number {
	return safeInteger(value) && value >= 0;
}
