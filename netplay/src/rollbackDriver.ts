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
// **Game-agnostic.** The simulation is anything `rollback` can drive (`Simulatable`) whose state
// names its own frame as `tick` — 0 at kick-off, +1 per simulated frame, frozen while paused — and
// the idle input comes from the session's `MatchGame`.
import { RollbackSession, type Simulatable } from 'rollback';
import type { MatchConfigShape } from './matchGame';
import type { MatchSession } from './matchSession';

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
		});

		// A live arm is not a new match. The lockstep path may already have sampled real input for
		// the delay-sized future window, and RollbackSession is intentionally first-write-wins.
		// Import that row before adding anything; writing idle first would permanently eat a real
		// button press. Only frame zero is allowed to invent idle bootstrap rows: there genuinely
		// was no earlier controller sample then. A hard jump's `MatchSession.refound` has already
		// materialised its agreed idle rows, so it follows the import path too.
		for (let f = this.startFrame + 1; f < this.startFrame + match.inputDelay; f++) {
			const row = match.partialRowFor(f);
			for (let seat = 0; seat < seats; seat++) {
				const input = row?.[seat];
				if (input !== undefined) this.session.receiveRemoteInput(seat, f, input);
				else if (this.startFrame === 0) this.session.receiveRemoteInput(seat, f, this.idle);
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
		const targetFrame = tick + this.match.inputDelay;
		for (const seat of this.match.ownedSeats)
			this.session.setLocalInput(seat, targetFrame, local[seat] ?? this.idle);

		// A **bounded re-scan**, not a one-shot "highest frame checked" ratchet: a frame polled
		// before its packet has actually arrived would otherwise never be checked again (the
		// packet lands moments later, but nothing re-reads `partialRowFor` for that frame once
		// it's been looked at once), permanently losing input that was only ever briefly late.
		// `receiveRemoteInput` is idempotent — first write wins — so repeating an already-known
		// frame here costs nothing. The window only needs to cover what could plausibly still be
		// outstanding: the rollback budget plus the input delay, with a little slack.
		const lookback = this.match.rollbackFrames + this.match.inputDelay + 2;
		const from = Math.max(this.startFrame + 1, targetFrame - lookback);
		for (let f = from; f <= targetFrame; f++) {
			const row = this.match.partialRowFor(f);
			if (!row) continue;
			row.forEach((input, seat) => {
				if (input !== undefined && !this.match.ownedSeats.includes(seat))
					this.session.receiveRemoteInput(seat, f, input);
			});
		}

		const result = this.session.advance();
		// Unlike lockstep, rollback needs a small past window; it does not need an unbounded
		// MatchSession map. Keep exactly the oldest frame the engine could still revisit.
		this.match.forget(this.session.earliestRetainedFrame);
		return result.stalled ? 'stall' : result.state;
	}
}
