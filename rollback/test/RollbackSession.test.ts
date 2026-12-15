// Proves the engine, not a game — a fake `Simulatable` deliberately unrelated to any game. Each
// "frame" of state is a running total plus a small seeded wobble per seat's input, so two runs
// fed genuinely different input sequences are guaranteed to diverge (nothing here could pass by
// coincidence), while a rewind-and-resim that ends up using the *same* inputs a straight run
// would have used is guaranteed to land on the same total.
import { describe, it, expect, vi } from 'vitest';
import { RollbackSession, type Simulatable } from '../src/index';

type CounterState = { tick: number; total: number; log: number[] };
type CounterInput = number; // this frame's contribution for one seat

/** `wobble` exists so a genuine divergence (different inputs) is detectable even when the two
 *  raw sums would coincidentally match — it's not physically meaningful, just a mixing function. */
function wobble(n: number): number {
	return ((n * 2654435761) >>> 0) % 7;
}

class Counter implements Simulatable<CounterState, CounterInput> {
	fullState: CounterState | undefined;
	constructor(startTick = 0) {
		this.fullState = { tick: startTick, total: 0, log: [] };
	}
	processFrame(inputs: readonly CounterInput[]): CounterState {
		const prev = this.fullState!;
		const sum = inputs.reduce((a, b) => a + b, 0);
		const total = prev.total + sum + wobble(sum + prev.tick);
		this.fullState = { tick: prev.tick + 1, total, log: [...prev.log, total] };
		return this.fullState;
	}
	restore(state: CounterState): void {
		this.fullState = state;
	}
}

const IDLE = 0;

describe('RollbackSession', () => {
	it('a two-seat match with everything confirmed on time never predicts and matches a hand-run reference', () => {
		const sim = new Counter();
		const session = new RollbackSession({
			sim,
			seats: 2,
			startFrame: 0,
			idleInput: IDLE,
			isCpu: () => false,
			maxRollbackFrames: 4,
		});
		const reference = new Counter();
		for (let f = 1; f <= 20; f++) {
			const a = f % 3;
			const b = (f * 5) % 4;
			session.setLocalInput(0, f, a);
			session.receiveRemoteInput(1, f, b);
			const result = session.advance();
			expect(result.stalled).toBe(false);
			reference.processFrame([a, b]);
		}
		expect(sim.fullState).toEqual(reference.fullState);
	});

	it('stalls (does not advance) once currentFrame would run further ahead of confirmed input than maxRollbackFrames allows', () => {
		const sim = new Counter();
		const session = new RollbackSession({
			sim,
			seats: 2,
			startFrame: 0,
			idleInput: IDLE,
			isCpu: () => false,
			maxRollbackFrames: 0, // lockstep: nothing may ever be guessed
		});
		session.setLocalInput(0, 1, 5);
		// seat 1's input for frame 1 never arrives — must stall forever, not guess.
		for (let i = 0; i < 5; i++) expect(session.advance()).toEqual({ stalled: true });
		expect(sim.fullState!.tick).toBe(0);
	});

	it('a late-arriving input rewinds and resimulates to the same result as if it had been on time', () => {
		// Run A: seat 1's frame-3 input arrives *after* frames 3 and 4 have already been guessed.
		const late = new Counter();
		const lateSession = new RollbackSession({
			sim: late,
			seats: 2,
			startFrame: 0,
			idleInput: IDLE,
			isCpu: () => false,
			maxRollbackFrames: 6,
		});
		const seat1Inputs: Record<number, number> = { 1: 2, 2: 4, 3: 6, 4: 1, 5: 3 };
		for (let f = 1; f <= 5; f++) {
			lateSession.setLocalInput(0, f, f); // seat 0 always on time
			if (f !== 3) lateSession.receiveRemoteInput(1, f, seat1Inputs[f]!); // seat 1's frame 3 withheld
			lateSession.advance();
		}
		expect(late.fullState!.tick).toBe(5); // ran ahead on a guess for frame 3, within the rollback budget
		// Now frame 3's real input finally arrives, one frame late. Frame 6 itself arrives on
		// time for both seats, same as the reference run below — the only difference between the
		// two runs is frame 3's timing, which is exactly what this test is isolating.
		lateSession.receiveRemoteInput(1, 3, seat1Inputs[3]!);
		lateSession.setLocalInput(0, 6, 6);
		lateSession.receiveRemoteInput(1, 6, 6);
		lateSession.advance(); // frame 6 — but reconcile() runs first and corrects frames 3..5

		// Run B: the same match, on a perfect link — everything arrives on time.
		const onTime = new Counter();
		const onTimeSession = new RollbackSession({
			sim: onTime,
			seats: 2,
			startFrame: 0,
			idleInput: IDLE,
			isCpu: () => false,
			maxRollbackFrames: 6,
		});
		for (let f = 1; f <= 6; f++) {
			onTimeSession.setLocalInput(0, f, f);
			onTimeSession.receiveRemoteInput(1, f, f === 6 ? 6 : seat1Inputs[f]!);
			onTimeSession.advance();
		}

		expect(late.fullState).toEqual(onTime.fullState);
	});

	it('a correctly-guessed input is not resimulated (no wasted rewind)', () => {
		const sim = new Counter();
		const restoreSpy = vi.fn();
		const wrapped: Simulatable<CounterState, CounterInput> = {
			get fullState() {
				return sim.fullState;
			},
			processFrame: (i) => sim.processFrame(i),
			restore: (s) => {
				restoreSpy();
				sim.restore(s);
			},
		};
		const session = new RollbackSession({
			sim: wrapped,
			seats: 1,
			startFrame: 0,
			idleInput: 7, // predict() repeats "last known", which will be exactly 7 every time
			isCpu: () => false,
			maxRollbackFrames: 3,
		});
		session.setLocalInput(0, 1, 7);
		session.advance(); // frame 1: confirmed, no guess yet
		// Frame 2 onward: nothing confirms in time, so every step guesses "repeat last known" (7)
		// — and every guess turns out right once the real value (also 7) eventually arrives.
		session.advance(); // guesses 7 for frame 2
		session.setLocalInput(0, 2, 7); // confirms it — matches the guess exactly
		session.advance(); // reconcile() sees frame 2 is predicted+now-confirmed+equal → skip resim
		expect(restoreSpy).not.toHaveBeenCalled();
	});

	it('a CPU seat is never predicted and never blocks the stall check', () => {
		const sim = new Counter();
		const session = new RollbackSession({
			sim,
			seats: 2,
			startFrame: 0,
			idleInput: IDLE,
			isCpu: (s) => s === 1,
			maxRollbackFrames: 0, // lockstep — would stall forever if seat 1 were ever waited on
		});
		for (let f = 1; f <= 5; f++) {
			session.setLocalInput(0, f, f);
			// seat 1 (CPU) never gets any input at all
			const result = session.advance();
			expect(result.stalled).toBe(false);
		}
		expect(sim.fullState!.tick).toBe(5);
	});

	it('a dropped seat holds its last input and stops blocking the stall check', () => {
		const sim = new Counter();
		const session = new RollbackSession({
			sim,
			seats: 2,
			startFrame: 0,
			idleInput: IDLE,
			isCpu: () => false,
			maxRollbackFrames: 0,
		});
		session.setLocalInput(0, 1, 1);
		session.receiveRemoteInput(1, 1, 9);
		expect(session.advance().stalled).toBe(false);

		session.setLocalInput(0, 2, 2);
		expect(session.advance()).toEqual({ stalled: true }); // seat 1's frame 2 never came
		session.dropSeat(1);
		const result = session.advance();
		expect(result.stalled).toBe(false);
		if (!result.stalled) expect(result.frame).toBe(2);
	});

	it('setMaxRollbackFrames moves the budget mid-match — this is how a live match ever turns rollback on at all', () => {
		// `net/rollbackDriver.ts`'s whole reason to exist: `MatchSession.rollbackFrames` starts at
		// 0 and only ever moves later, via a pulse — a session built with a fixed budget could
		// never actually predict in real play, since the real number isn't known until well after
		// construction.
		const sim = new Counter();
		const session = new RollbackSession({
			sim,
			seats: 2,
			startFrame: 0,
			idleInput: IDLE,
			isCpu: () => false,
			maxRollbackFrames: 0,
		});
		session.setLocalInput(0, 1, 1);
		// seat 1's frame-1 input withheld — at budget 0 this must stall, same as lockstep.
		expect(session.advance()).toEqual({ stalled: true });

		session.setMaxRollbackFrames(3);
		expect(session.rollbackBudget).toBe(3);
		const result = session.advance(); // now allowed to guess
		expect(result.stalled).toBe(false);
	});

	it('stateAt reflects a later correction, not the value first simulated at that frame', () => {
		const sim = new Counter();
		const session = new RollbackSession({
			sim,
			seats: 2,
			startFrame: 0,
			idleInput: IDLE,
			isCpu: () => false,
			maxRollbackFrames: 5,
		});
		session.setLocalInput(0, 1, 1);
		// seat 1's frame-1 input withheld — frame 1 gets simulated on a guess.
		session.advance();
		const guessed = session.stateAt(1);
		expect(guessed).toBeDefined();

		session.setLocalInput(0, 2, 2);
		session.advance();
		session.receiveRemoteInput(1, 1, 99); // the guess was wrong
		session.setLocalInput(0, 3, 3);
		session.advance(); // reconcile() runs first and corrects frame 1 (and everything after it)

		expect(session.stateAt(1)).not.toEqual(guessed);
	});

	it('exposes the latest contiguous confirmed state separately from newer prediction', () => {
		const sim = new Counter();
		const session = new RollbackSession({
			sim,
			seats: 2,
			startFrame: 0,
			idleInput: IDLE,
			isCpu: () => false,
			maxRollbackFrames: 3,
		});
		session.setLocalInput(0, 1, 2);
		session.receiveRemoteInput(1, 1, 5);
		session.advance();
		const confirmedOne = session.confirmedState();

		// Frame 2 is allowed to run, but the missing remote input makes it speculative.
		session.setLocalInput(0, 2, 3);
		session.advance();
		expect(session.frame).toBe(2);
		expect(session.confirmedFrame).toBe(1);
		expect(session.confirmedState()).toEqual(confirmedOne);

		// Once frame 2's real input arrives, the exposed state advances with the frontier.
		session.receiveRemoteInput(1, 2, 7);
		session.setLocalInput(0, 3, 1);
		session.receiveRemoteInput(1, 3, 1);
		session.advance();
		expect(session.confirmedFrame).toBe(3);
		expect(session.confirmedState()).toEqual(session.stateAt(3));
	});

	it('never uses an out-of-order future input as the prediction basis for a gap', () => {
		const sim = new Counter();
		const predict = vi.fn((last: number | undefined, framesAhead: number) => {
			expect(framesAhead).toBeGreaterThanOrEqual(1);
			return last ?? IDLE;
		});
		const session = new RollbackSession({
			sim,
			seats: 2,
			startFrame: 0,
			idleInput: IDLE,
			isCpu: () => false,
			maxRollbackFrames: 4,
			predict,
		});
		// Frame 3 reaches us first. It is stored, but it cannot be "last known" for frame 1.
		session.receiveRemoteInput(1, 3, 99);
		session.setLocalInput(0, 1, 1);
		session.advance();
		expect(predict).toHaveBeenLastCalledWith(undefined, 1);

		session.receiveRemoteInput(1, 1, 4);
		session.setLocalInput(0, 2, 2);
		session.advance();
		// The missing frame is now based on frame 1; frame 3 remains unusable until frame 2 lands.
		expect(predict).toHaveBeenLastCalledWith(4, 1);
	});

	it('stateAt returns undefined once a frame has aged out of the kept window', () => {
		const sim = new Counter();
		const session = new RollbackSession({
			sim,
			seats: 1,
			startFrame: 0,
			idleInput: IDLE,
			isCpu: () => false,
			maxRollbackFrames: 2,
		});
		for (let f = 1; f <= 10; f++) {
			session.setLocalInput(0, f, f);
			session.advance();
		}
		expect(session.stateAt(10)).toBeDefined();
		expect(session.stateAt(1)).toBeUndefined(); // long past maxRollbackFrames + slack behind
	});

	it('recovers from a retained checkpoint and replays buffered inputs to the former tip', () => {
		const sim = new Counter();
		const session = new RollbackSession({
			sim,
			seats: 1,
			startFrame: 0,
			idleInput: IDLE,
			isCpu: () => false,
			maxRollbackFrames: 6,
		});
		const reference = new Counter();
		let checkpoint!: CounterState;
		for (let frame = 1; frame <= 5; frame++) {
			session.setLocalInput(0, frame, frame);
			session.advance();
			const expected = reference.processFrame([frame]);
			if (frame === 2) checkpoint = expected;
		}

		// Pretend this peer's retained state diverged while its confirmed input rows stayed valid.
		const corrupt = { ...checkpoint, total: checkpoint.total + 1000 };
		expect(session.recoverFrom(2, corrupt)?.total).not.toBe(reference.fullState!.total);
		expect(session.recoverFrom(2, checkpoint)).toEqual(reference.fullState);
		expect(sim.fullState).toEqual(reference.fullState);
	});

	it('a resimulation that rewinds behind a dropped seat replays the input it really sent, not its held input', () => {
		// Seat 1 is confirmed to frame 6 and then dropped; seat 2 is late, and its frames 4–6 arrive
		// after the drop and contradict the guess. The rewind to 4 must replay seat 1's real 4 and
		// 5 — every peer that did not need that rewind kept them, so anything else is a divergence.
		const sim = new Counter();
		const session = new RollbackSession({ sim, seats: 3, startFrame: 0, idleInput: IDLE, isCpu: () => false, maxRollbackFrames: 4 });
		const a = (f: number) => f % 3;
		const b = (f: number) => (f * 7) % 5;
		const c = (f: number) => (f * 3) % 4 + 1;
		for (let f = 1; f <= 6; f++) {
			session.setLocalInput(0, f, a(f));
			session.receiveRemoteInput(1, f, b(f));
			if (f <= 3) session.receiveRemoteInput(2, f, c(f));
			expect(session.advance().stalled).toBe(false);
		}
		session.dropSeat(1);
		for (let f = 4; f <= 6; f++) session.receiveRemoteInput(2, f, c(f));
		session.setLocalInput(0, 7, a(7));
		session.receiveRemoteInput(2, 7, c(7));
		expect(session.advance().stalled).toBe(false); // reconciles 4–6, then simulates 7

		const reference = new Counter();
		for (let f = 1; f <= 6; f++) reference.processFrame([a(f), b(f), c(f)]);
		expect(session.stateAt(6)).toEqual(reference.fullState);
	});
});
