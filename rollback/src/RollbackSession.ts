// The `advanceFrame()` algorithm from `docs/netplay-rollback-plan.html` §8.2, generic over any
// `Simulatable<S, I>`. What it does, every call to `advance()`:
//
//  1. Reconcile: if a frame that was simulated using a *guess* for some seat has since had that
//     guess confirmed (or contradicted) by real input, rewind to just before it and resimulate
//     forward — using real input wherever it now exists, guessing again wherever it still doesn't.
//  2. Advance one more frame, using real input where confirmed and a guess otherwise — unless
//     doing so would run further ahead of the slowest seat than `maxRollbackFrames` allows, in
//     which case this call does nothing (`{ stalled: true }`).
//
// `maxRollbackFrames = 0` is not a special case anywhere in this file: with it, step 2's stall
// check (`nextFrame - confirmedFrontier() > 0`) only ever lets a frame through once every seat's
// *real* input for it has already arrived, so nothing is ever guessed and this degenerates to
// exactly the delay-based lockstep `MatchSession` already runs — for free, by construction.
import type { PredictFn, Simulatable } from './types';

export type RollbackSessionOpts<S, I> = {
	sim: Simulatable<S, I>;
	/** Total seat count — every array here is indexed `0..seats-1`. */
	seats: number;
	/** The frame `sim.fullState` already represents when this session is constructed (0 for a
	 *  freshly started match). This engine owns the frame counter from here on; it never reads
	 *  one back out of `S`, which stays fully opaque. */
	startFrame: number;
	/** What a CPU seat's row entry is. The simulation drives CPU seats from state, not input, so
	 *  this is never predicted and completeness never waits on it — see `isCpu`. */
	idleInput: I;
	/** Which seats never send input at all (CPU-driven) — those seats are never guessed and never
	 *  block the stall check, matching `docs/netplay-rollback-plan.html` §8.3.8. */
	isCpu: (seat: number) => boolean;
	/** How many frames ahead of the slowest seat's confirmed input this session may run on a
	 *  guess. `0` degenerates to lockstep — see this file's header. The *starting* value only —
	 *  see {@link RollbackSession.setMaxRollbackFrames} to move it mid-match. */
	maxRollbackFrames: number;
	/** Guesses a seat's input for a frame nobody has confirmed yet. Defaults to §8.4's own
	 *  default and (today) only strategy: repeat the seat's last confirmed input. */
	predict?: PredictFn<I>;
	/** Best-effort check used only to skip a resimulation whose guess already matched the real
	 *  input — never used to decide correctness (a false "not equal" just costs one harmless
	 *  extra resimulation). Defaults to a structural JSON compare, which is exact for any plain
	 *  data `I` — every input type in this codebase is exactly that. */
	inputsEqual?: (a: I, b: I) => boolean;
};

/** What `advance()` actually did. `stalled` carries no frame — nothing was simulated this call. */
export type AdvanceResult<S> = { stalled: false; state: S; frame: number } | { stalled: true };

/** Running totals since construction — what prediction has cost so far. */
export type RollbackStats = {
	/** Times a contradicted guess forced a rewind. */
	rollbacks: number;
	/** Frames re-simulated by those rewinds, in total. */
	resimulatedFrames: number;
	/** The deepest single rewind, in frames. */
	maxRollbackDepth: number;
	/** Guesses whose real input has since arrived. */
	guessesChecked: number;
	/** …of which the real input was different. */
	guessesWrong: number;
};

type HistoryEntry<S, I> = {
	state: S;
	usedInputs: I[];
	wasPredicted: boolean[];
};

/** History (and confirmed-input rows) are kept this many frames past `maxRollbackFrames` as a
 *  margin against off-by-one edge cases — cheap insurance, not load-bearing (see the reasoning
 *  in `evict()`). */
const EVICTION_SLACK = 1;

const defaultInputsEqual = <I>(a: I, b: I): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

export class RollbackSession<S, I> {
	private readonly sim: Simulatable<S, I>;
	private readonly seats: number;
	private readonly startFrame: number;
	private readonly idleInput: I;
	private readonly isCpu: (seat: number) => boolean;
	/** Not `readonly` — see {@link setMaxRollbackFrames}. Safe to change between `advance()` calls:
	 *  the stall check and eviction floor both just read whatever is current. */
	private maxRollbackFrames: number;
	/** Never shrink retained history merely because the live budget temporarily drops: a later
	 * increase is allowed between frames and must not discover that its correction window was
	 * already discarded. */
	private maxRetainedRollbackFrames: number;
	private readonly predict: PredictFn<I>;
	private readonly inputsEqual: (a: I, b: I) => boolean;

	private baseState: S;
	private currentFrame: number;

	/** Seats declared gone at runtime (a disconnect) — held like a dropped/CPU seat from here on:
	 *  never predicted, never waited for. One-way, like `MatchSession.dropPeer`. */
	private droppedSeats = new Set<number>();

	private confirmedRows = new Map<number, (I | undefined)[]>();
	/** Per seat: the highest frame confirmed *contiguously* from `startFrame` — the "confirmed
	 *  frontier" the stall check and eviction both read. An out-of-order arrival is still stored
	 *  in `confirmedRows`; it just doesn't move this until the gap before it fills. */
	private confirmedUpTo: number[];
	private lastKnown: (I | undefined)[];
	private lastKnownFrame: number[];

	private history = new Map<number, HistoryEntry<S, I>>();
	/** The oldest simulated frame whose guess has been contradicted since the last reconcile —
	 *  found as each real input lands (see `setConfirmed`), so `reconcile` never has to search. */
	private dirtyFrom: number | null = null;
	private readonly totals: RollbackStats = {
		rollbacks: 0,
		resimulatedFrames: 0,
		maxRollbackDepth: 0,
		guessesChecked: 0,
		guessesWrong: 0,
	};

	constructor(opts: RollbackSessionOpts<S, I>) {
		if (opts.sim.fullState === undefined) throw new Error('RollbackSession: sim has no state yet');
		this.sim = opts.sim;
		this.seats = opts.seats;
		this.startFrame = opts.startFrame;
		this.idleInput = opts.idleInput;
		this.isCpu = opts.isCpu;
		this.maxRollbackFrames = opts.maxRollbackFrames;
		this.maxRetainedRollbackFrames = opts.maxRollbackFrames;
		this.predict = opts.predict ?? ((last) => last ?? this.idleInput);
		this.inputsEqual = opts.inputsEqual ?? defaultInputsEqual;

		this.baseState = opts.sim.fullState;
		this.currentFrame = opts.startFrame;
		this.confirmedUpTo = new Array(this.seats).fill(this.startFrame);
		this.lastKnown = new Array(this.seats).fill(undefined);
		this.lastKnownFrame = new Array(this.seats).fill(-Infinity);
	}

	get frame(): number {
		return this.currentFrame;
	}

	get rollbackBudget(): number {
		return this.maxRollbackFrames;
	}

	get stats(): Readonly<RollbackStats> {
		return this.totals;
	}

	/**
	 * The newest frame which has real, contiguous input from every seat the match still waits
	 * for, capped at the state this session has actually simulated. Presentation code may show a
	 * newer speculative state, but must reserve irreversible work (a result screen, achievement,
	 * or one-shot sound) for this frontier.
	 */
	get confirmedFrame(): number {
		return Math.min(this.currentFrame, this.confirmedFrontier());
	}

	/** The state at {@link confirmedFrame}, including the original starting snapshot. */
	confirmedState(): S | undefined {
		const frame = this.confirmedFrame;
		return frame === this.startFrame ? this.baseState : this.history.get(frame)?.state;
	}

	/**
	 * Move the prediction budget mid-match — the caller's job to decide *when* (this engine has
	 * no idea what "a named future frame" means; `MatchSession`'s pulse already handles that, see
	 * `net/rollbackDriver.ts`). `0` is always safe to drop to: the stall check degrades to
	 * lockstep immediately, exactly as if the session had been built that way from the start.
	 */
	setMaxRollbackFrames(n: number): void {
		this.maxRollbackFrames = n;
		this.maxRetainedRollbackFrames = Math.max(this.maxRetainedRollbackFrames, n);
	}

	/** Oldest input frame a transport must retain for this session to reconcile safely. */
	get earliestRetainedFrame(): number {
		return this.currentFrame - this.maxRetainedRollbackFrames - EVICTION_SLACK;
	}

	/**
	 * A past frame's state as currently known — reflecting any correction a later reconciliation
	 * has since applied, unlike a caller's own point-in-time snapshot of `advance()`'s return
	 * value. `undefined` once the frame has aged out of the kept window (see `evict`) or hasn't
	 * been simulated yet.
	 */
	stateAt(frame: number): S | undefined {
		if (frame === this.startFrame) return this.baseState;
		return this.history.get(frame)?.state;
	}

	/**
	 * Replace one retained confirmed state, then deterministically replay the already-buffered
	 * inputs to the former speculative tip. This is the recovery half of a network checkpoint:
	 * no input row is discarded and no additional controller sample is taken.
	 *
	 * Returns `undefined` when the checkpoint has already aged out or names a future frame. The
	 * caller can then request a newer checkpoint instead of pretending a partial replay worked.
	 */
	recoverFrom(frame: number, state: S): S | undefined {
		if (!Number.isSafeInteger(frame) || frame < this.startFrame || frame > this.currentFrame) return undefined;
		const at = frame === this.startFrame ? undefined : this.history.get(frame);
		if (frame !== this.startFrame && !at) return undefined;

		if (frame === this.startFrame) this.baseState = state;
		else this.history.set(frame, { ...at!, state });
		this.sim.restore(state);
		let recovered = state;
		for (let f = frame + 1; f <= this.currentFrame; f++) {
			const { row, predicted } = this.assembleRow(f);
			recovered = this.sim.processFrame(row);
			this.history.set(f, { state: recovered, usedInputs: row, wasPredicted: predicted });
		}
		// Every frame after the checkpoint was just re-simulated with the inputs now known.
		if (this.dirtyFrom !== null && this.dirtyFrom > frame) this.dirtyFrom = null;
		this.evict();
		return recovered;
	}

	/** A local seat's own input — always immediately "confirmed" from this session's point of
	 *  view, the same call as {@link receiveRemoteInput} makes for a network seat. Which frame to
	 *  call it for (how far ahead of `frame` to sample) is the caller's `inputDelay` policy, not
	 *  this engine's concern — it only ever asks "what do I have for frame F, seat S". */
	setLocalInput(seat: number, frame: number, input: I): void {
		this.setConfirmed(seat, frame, input);
	}

	receiveRemoteInput(seat: number, frame: number, input: I): void {
		this.setConfirmed(seat, frame, input);
	}

	/** A seat is gone — hold its last input like a CPU seat from now on. One-way. */
	dropSeat(seat: number): void {
		if (this.droppedSeats.has(seat)) return;
		this.droppedSeats.add(seat);
		// Frames already simulated on a guess for this seat were guessed by `predict`; from here on
		// they are ruled to hold its last real input instead. The two only coincide for the default
		// predictor, so re-simulate them rather than rely on that.
		for (const [frame, entry] of this.history) if (entry.wasPredicted[seat]) this.markDirty(frame);
	}

	private setConfirmed(seat: number, frame: number, input: I): void {
		if (frame <= this.startFrame) return; // nothing to confirm at/before the starting snapshot
		// A disconnect ruling is final. Late packets can still be in a transport buffer when it is
		// made; accepting one would let machines which received it before the ruling revise a
		// timeline that the others correctly froze at the departed seat's last input.
		if (this.droppedSeats.has(seat)) return;
		let row = this.confirmedRows.get(frame);
		if (!row) this.confirmedRows.set(frame, (row = new Array(this.seats).fill(undefined)));
		if (row[seat] !== undefined) return; // first write wins — same rule `MatchSession.put` uses
		row[seat] = input;
		// The one moment this guess can be checked, so it is checked here and never searched for.
		const simulated = this.history.get(frame);
		if (simulated?.wasPredicted[seat]) {
			this.totals.guessesChecked++;
			if (this.inputsEqual(input, simulated.usedInputs[seat]!)) simulated.wasPredicted[seat] = false;
			else {
				this.totals.guessesWrong++;
				this.markDirty(frame);
			}
		}
		if (frame === this.confirmedUpTo[seat]! + 1) {
			// Only a contiguous input can become the basis for a prediction. An input for F+N may
			// arrive first, but using it to predict the missing F would look into the future (and can
			// give a custom predictor a negative frames-ahead value).
			do {
				this.confirmedUpTo[seat]!++;
				this.lastKnownFrame[seat] = this.confirmedUpTo[seat]!;
				this.lastKnown[seat] = this.confirmedRows.get(this.confirmedUpTo[seat]!)?.[seat];
			} while (this.confirmedRows.get(this.confirmedUpTo[seat]! + 1)?.[seat] !== undefined);
		}
	}

	private confirmedFrontier(): number {
		let min = Number.POSITIVE_INFINITY;
		for (let s = 0; s < this.seats; s++) {
			if (this.isCpu(s) || this.droppedSeats.has(s)) continue;
			min = Math.min(min, this.confirmedUpTo[s]!);
		}
		// No seat left to wait on (all CPU/dropped) — never stalls.
		return Number.isFinite(min) ? min : this.currentFrame + this.maxRollbackFrames + 1;
	}

	/** One rendered frame's worth of work: reconcile, then try to advance once. */
	advance(): AdvanceResult<S> {
		this.reconcile();
		const nextFrame = this.currentFrame + 1;
		if (nextFrame - this.confirmedFrontier() > this.maxRollbackFrames) return { stalled: true };
		const { row, predicted } = this.assembleRow(nextFrame);
		const state = this.sim.processFrame(row);
		this.history.set(nextFrame, { state, usedInputs: row, wasPredicted: predicted });
		this.currentFrame = nextFrame;
		this.evict();
		return { stalled: false, state, frame: nextFrame };
	}

	private markDirty(frame: number): void {
		if (this.dirtyFrom === null || frame < this.dirtyFrom) this.dirtyFrom = frame;
	}

	/** Rewind-and-resim from the oldest contradicted guess — see this file's header. Resimulating
	 *  forward from there corrects every later frame in the same pass. */
	private reconcile(): void {
		const rewindTo = this.dirtyFrom;
		this.dirtyFrom = null;
		if (rewindTo === null || rewindTo > this.currentFrame) return;

		const priorState = rewindTo === this.startFrame + 1 ? this.baseState : this.history.get(rewindTo - 1)?.state;
		// Aged out of the kept window: the stall check makes this unreachable while the budget holds,
		// and a frame that cannot be rewound to is one a checkpoint has to repair instead.
		if (priorState === undefined) return;
		this.sim.restore(priorState);
		for (let f = rewindTo; f <= this.currentFrame; f++) {
			const { row, predicted } = this.assembleRow(f);
			const state = this.sim.processFrame(row);
			this.history.set(f, { state, usedInputs: row, wasPredicted: predicted });
		}
		const depth = this.currentFrame - rewindTo + 1;
		this.totals.rollbacks++;
		this.totals.resimulatedFrames += depth;
		this.totals.maxRollbackDepth = Math.max(this.totals.maxRollbackDepth, depth);
	}

	private assembleRow(frame: number): { row: I[]; predicted: boolean[] } {
		const confirmedRow = this.confirmedRows.get(frame);
		const row: I[] = new Array(this.seats);
		const predicted: boolean[] = new Array(this.seats);
		for (let s = 0; s < this.seats; s++) {
			if (this.isCpu(s)) {
				row[s] = this.idleInput;
				predicted[s] = false;
				continue;
			}
			if (this.droppedSeats.has(s)) {
				// Input the seat really sent before the ruling still counts: a resimulation that
				// rewinds behind the drop must replay it, not the held input, or this machine diverges
				// from every peer that never had to rewind that far.
				row[s] = confirmedRow?.[s] ?? this.lastKnown[s] ?? this.idleInput;
				predicted[s] = false; // nothing will ever "confirm" this later — not a guess to reconcile
				continue;
			}
			const real = confirmedRow?.[s];
			if (real !== undefined) {
				row[s] = real;
				predicted[s] = false;
			} else {
				const framesAhead =
					frame - (this.lastKnownFrame[s] === -Infinity ? this.startFrame : this.lastKnownFrame[s]!);
				row[s] = this.predict(this.lastKnown[s], framesAhead);
				predicted[s] = true;
			}
		}
		return { row, predicted };
	}

	/**
	 * Drop history and confirmed-input rows this far behind that `maxRollbackFrames` could never
	 * reach them again. Safe without a wider margin than {@link EVICTION_SLACK}: the stall check
	 * in {@link advance} never lets `currentFrame` run more than `maxRollbackFrames` ahead of
	 * every seat's confirmed frontier, so by the time a frame is that far behind `currentFrame`,
	 * its own reconciliation already had its chance on an earlier call.
	 */
	private evict(): void {
		const floor = this.earliestRetainedFrame;
		// History is written in frame order and re-simulation overwrites in place, so the map's
		// own order is frame order and the scan can stop at the first frame worth keeping.
		for (const f of this.history.keys()) {
			if (f >= floor) break;
			this.history.delete(f);
		}
		for (const f of this.confirmedRows.keys()) if (f < floor) this.confirmedRows.delete(f);
	}
}
