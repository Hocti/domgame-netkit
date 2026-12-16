// Where `rollback` actually plugs into a running match. `MatchSession.have()`/`inputsFor()` are
// the delay-based lockstep's two questions, and this file is what a frame loop (`MatchRunner`)
// asks instead once rollback is armed.
//
// `MatchSession` keeps every bit of the wire protocol it already had — redundancy, the packet
// format, resend — this file never touches it beyond reading `partialRowFor` (already-decoded
// per-seat-per-frame input, whatever has arrived so far) and still calling `sendLocalInput` so
// this machine's own input keeps going out exactly as it always has. The only thing that changes
// is what decides whether, and with which inputs, this frame gets simulated.
//
// **Why the budget is read every call, not once at construction:** `MatchSession.rollbackFrames`
// starts at 0 and only ever moves later, via the pulse (`PULSE_LEAD` ≈ 1s notice before it takes
// effect) — it is usually *not* already nonzero at the moment a match's frame loop starts. A
// driver that only checked it once at construction could never predict in real play, so the loop
// keeps this alive across the whole match once built and calls `syncBudget()` every frame.
//
// **One row, two names.** A session row `f` is the input that turns state `f` into state `f + 1`.
// `RollbackSession` numbers an input by the state it produces, so row `f` is its frame `f + 1` —
// and that `+ 1` appears in this file and nowhere else. Because both paths read the same row for the
// same transition, a machine may arm prediction a frame earlier or later than its peers and still
// compute the identical match.
//
// **Game-agnostic.** The simulation is anything `rollback` can drive (`Simulatable`) whose state
// names its own frame as `tick` — 0 at kick-off, +1 per simulated frame, frozen while paused — and
// the idle input comes from the session's `MatchGame`.
import { RollbackSession, type RollbackStats, type Simulatable } from '@domgame-netkit/rollback';
import type { MatchConfigShape } from './matchGame.js';
import type { MatchSession } from './matchSession.js';

/** The frame-numbered state every rollback-driven game keeps: `tick` is 0 at kick-off, +1 per
 *  simulated frame, and frozen while paused. */
export type TickedState = { readonly tick: number };

export class RollbackDriver<State extends TickedState, Input> {
	private readonly session: RollbackSession<State, Input>;
	private readonly startFrame: number;
	private readonly idle: Input;

	constructor(
		private readonly match: MatchSession<MatchConfigShape, Input>,
		private readonly game: Simulatable<State, Input>,
		seats: number,
		isCpu: (seat: number) => boolean
	) {
		this.startFrame = game.fullState!.tick;
		this.idle = match.game.idleInput;
		this.session = new RollbackSession<State, Input>({
			sim: game,
			seats,
			startFrame: this.startFrame,
			idleInput: this.idle,
			isCpu,
			maxRollbackFrames: match.rollbackFrames,
			predict: match.game.predictInput?.bind(match.game),
			inputsEqual: match.game.inputsEqual?.bind(match.game),
		});

		// A live arm is not a new match. The lockstep path has already sampled real input for the
		// delay-sized window ahead, and RollbackSession is first-write-wins, so those rows are
		// imported before anything else is written; inventing idle there would eat a real button
		// press. Frame zero is the one place idle is invented: no controller was read before it. A
		// hard jump's `MatchSession.refound` has already materialised its agreed idle rows.
		for (let row = this.startFrame; row < this.startFrame + match.inputDelay; row++) {
			const inputs = match.partialRowFor(row);
			for (let seat = 0; seat < seats; seat++) {
				const input = inputs?.[seat];
				if (input !== undefined) this.session.receiveRemoteInput(seat, row + 1, input);
				else if (this.startFrame === 0) this.session.receiveRemoteInput(seat, row + 1, this.idle);
			}
		}
		for (const id of match.droppedPeers) this.dropPeer(id);
	}

	/** Apply the MatchSession's machine-level disconnect ruling to every seat it owned. */
	dropPeer(id: string): void {
		for (const seat of this.match.seatsForPeer(id)) this.session.dropSeat(seat);
	}

	/** The latest non-speculative state. See `RollbackSession.confirmedState`. */
	confirmedState(): State | undefined {
		return this.session.confirmedState();
	}

	get confirmedFrame(): number {
		return this.session.confirmedFrame;
	}

	/** What prediction has cost so far — see `RollbackSession.stats`. */
	get stats(): Readonly<RollbackStats> {
		return this.session.stats;
	}

	/** A retained frame's corrected state, for diagnostics and same-frame verification. */
	stateAt(frame: number): State | undefined {
		return this.session.stateAt(frame);
	}

	/** Restore a confirmed checkpoint and replay the retained inputs to the former live tip. */
	recoverFrom(frame: number, state: State): State | undefined {
		return this.session.recoverFrom(frame, state);
	}

	/** Call once per rendered frame, before {@link advance} — keeps the live budget in step with
	 *  whatever `MatchSession`'s pulse has most recently applied. Safe every call: a no-op unless
	 *  the number actually changed. */
	syncBudget(): void {
		if (this.session.rollbackBudget !== this.match.rollbackFrames)
			this.session.setMaxRollbackFrames(this.match.rollbackFrames);
	}

	/**
	 * One call per simulated frame — sample, send, maybe simulate, in that order, the same shape
	 * the lockstep path has. Returns the new state, or `'stall'` exactly where
	 * the old path would have `break`ed out of its loop instead.
	 */
	advance(local: readonly Input[]): State | 'stall' {
		const tick = this.game.fullState!.tick;
		// Unchanged from the lockstep path: `MatchSession` still owns sampling-ahead-by-delay and
		// putting the packet on the wire.
		this.match.sendLocalInput(tick, local);
		const head = tick + this.match.inputDelay;

		// Every seat is read back from the session's rows, this machine's own included: what went
		// on the wire is the one record every machine shares, and the session decides which row a
		// sample lands in (a delay that has just moved fills or skips rows).
		//
		// Re-read from the first unconfirmed row every call, not from a ratchet: a row polled before
		// its packet arrived would otherwise never be read again. And from there rather than from a
		// window sized by the current tuning — a budget that has just been lowered leaves the tip
		// further ahead of the confirmed frontier than the new numbers describe, and rows the window
		// no longer reached were never handed over at all. `receiveRemoteInput` is first-write-wins,
		// so repeating a known row costs nothing.
		for (let row = Math.max(this.startFrame, this.session.confirmedFrame); row <= head; row++) {
			const inputs = this.match.partialRowFor(row);
			if (!inputs) continue;
			for (let seat = 0; seat < inputs.length; seat++) {
				const input = inputs[seat];
				if (input !== undefined) this.session.receiveRemoteInput(seat, row + 1, input);
			}
		}

		const result = this.session.advance();
		// Unlike lockstep, rollback needs a small past window; it does not need an unbounded
		// MatchSession map. Keep exactly the oldest row the engine could still revisit.
		this.match.forget(this.session.earliestRetainedFrame - 1);
		return result.stalled ? 'stall' : result.state;
	}
}
