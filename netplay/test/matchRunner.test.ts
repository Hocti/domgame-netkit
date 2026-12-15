// `MatchRunner` — the frame loop every game shares — driven by a fake wall clock, with the tally
// game standing in for a real simulation. What is pinned here is the loop's contract with its
// caller: how many frames a tick owes, when a frame is presented, what a stall does to the
// accumulator, step mode, hard jumps, history, and that two networked runners stay one match.
import { describe, expect, it, vi } from 'vitest';
import { MatchRunner, MatchSession, seatOwners, type MatchObserver, type MatchRunnerHooks } from '../src/index.js';
import { room, Tally, tallyCfg, tallyGame, type TallyConfig, type TallyInput, type TallyState } from './fixtures.js';

const FRAME_S = 1 / 60;
const FRAME_MS = 1000 / 60;

type Runner = MatchRunner<TallyState, TallyInput, Tally, TallyConfig>;

/** A runner over a fresh tally, a wall clock the test moves, and a log of presented frames. */
function rig(hooks: Partial<MatchRunnerHooks<TallyState, TallyInput>> = {}, seats = 2) {
	const clock = { now: 1 };
	const presented: number[] = [];
	const runner: Runner = new MatchRunner({
		frameSeconds: FRAME_S,
		present: (state) => {
			presented.push(state.tick);
			return false;
		},
		now: () => clock.now,
		...hooks,
	});
	runner.game = new Tally(seats);
	/** One tick of the game's loop, `ms` after the previous one. */
	const tick = (ms: number, sample: () => readonly TallyInput[] = () => [1, 1]) => {
		clock.now += ms;
		return runner.advance(sample);
	};
	return { runner, clock, presented, tick };
}

/** Two networked runners over a synchronous in-memory link, started. */
function pairOfRunners(initialTuning?: { inputDelay: number; rollbackFrames: number }, observer?: MatchObserver) {
	const { links } = room(['A', 'B']);
	const owners = seatOwners(['A', 'B'], 0);
	const clock = { now: 1 };
	const machines = (['A', 'B'] as const).map((id, seat) => {
		const session = new MatchSession({
			game: tallyGame,
			link: links[id]!,
			isHost: id === 'A',
			hostId: 'A',
			peerIds: ['A', 'B'],
			owners,
			config: tallyCfg('runner'),
			initialTuning,
			observer: id === 'B' ? observer : undefined,
		});
		const runner: Runner = new MatchRunner({
			frameSeconds: FRAME_S,
			present: () => false,
			now: () => clock.now,
			observer: id === 'B' ? observer : undefined,
		});
		runner.session = session;
		runner.game = new Tally(2);
		runner.wire(session);
		session.onStart(() => runner.start());
		return { id, seat, runner, session, sample: () => [0, 1].map((s) => (s === seat ? (s + 1) * 2 : 0)) };
	});
	return { machines, clock };
}

describe('MatchRunner, playing alone', () => {
	it('runs one frame per elapsed frame of wall clock and presents each one', () => {
		const sample = vi.fn(() => [1, 2]);
		const { runner, presented, tick } = rig();
		expect(tick(0, sample)).toBe('running'); // the first tick only starts the clock
		expect(runner.game!.fullState.tick).toBe(0);
		tick(FRAME_MS * 3, sample);
		expect(runner.game!.fullState.tick).toBe(3);
		expect(sample).toHaveBeenCalledTimes(3); // sampled per frame that runs, not per tick
		expect(presented).toEqual([1, 2, 3]);
		expect(runner.game!.fullState.totals).toEqual([3, 6]);
	});

	it('snaps a jittered delta to a whole frame, and never repays more than a quarter second', () => {
		const { runner, tick } = rig();
		tick(0);
		tick(FRAME_MS - 1); // a millisecond early — still one frame, not zero
		expect(runner.game!.fullState.tick).toBe(1);
		tick(10_000); // a debugger pause is not 600 frames
		expect(runner.game!.fullState.tick).toBe(1 + 15);
	});

	it('stops the loop when present() says the match is over', () => {
		const { runner, tick } = rig({ present: (state) => state.tick === 2 });
		tick(0);
		expect(tick(FRAME_MS * 5)).toBe('finished');
		expect(runner.game!.fullState.tick).toBe(2);
	});

	it('step mode hands out exactly the frames it is asked for', () => {
		const onStepModeChange = vi.fn();
		const stepCredit = vi.fn();
		const { runner, tick } = rig({ onStepModeChange, observer: { stepCredit } });
		tick(0);
		runner.toggleStepMode();
		expect(runner.stepping).toBe(true);
		expect(onStepModeChange).toHaveBeenCalledWith(true);
		tick(FRAME_MS * 10);
		expect(runner.game!.fullState.tick).toBe(0);
		runner.stepOnce();
		tick(FRAME_MS * 10);
		expect(runner.game!.fullState.tick).toBe(1);
		expect(stepCredit).toHaveBeenLastCalledWith(true, 0);
		runner.toggleStepMode();
		tick(0);
		tick(FRAME_MS);
		expect(runner.game!.fullState.tick).toBe(2); // and back to the clock, with nothing owed
	});

	it('history playback freezes the loop, and resuming branches from the inspected frame', () => {
		const records: { frame: number; state: TallyState }[] = [];
		let cursor = -1;
		const history = {
			record(r: { frame: number; state: TallyState }) {
				records.length = cursor + 1;
				records.push(r);
				cursor = records.length - 1;
			},
			stepBack: () => (cursor > 0 ? records[--cursor] : undefined),
			stepForward: () => (cursor < records.length - 1 ? records[++cursor] : undefined),
			truncateAfter(frame: number) {
				while (records.length && records.at(-1)!.frame > frame) records.pop();
				cursor = records.length - 1;
			},
		};
		const onJump = vi.fn();
		const { runner, tick } = rig({ onJump });
		runner.history = history;
		tick(0);
		tick(FRAME_MS * 4);
		expect(runner.moveInHistory(-1)).toBe(true);
		expect(runner.game!.fullState.tick).toBe(3);
		expect(onJump).toHaveBeenCalledWith(runner.game!.fullState);
		expect(tick(FRAME_MS * 4)).toBe('inspecting');
		expect(runner.game!.fullState.tick).toBe(3);
		runner.resumeFromHistory();
		expect(records.length).toBe(3);
		tick(0);
		tick(FRAME_MS);
		expect(runner.game!.fullState.tick).toBe(4);
	});
});

describe('MatchRunner, networked', () => {
	it('holds frame 0 until the host says go, then keeps both machines on one match', () => {
		const { machines, clock } = pairOfRunners();
		const [a, b] = machines;
		expect(a!.runner.advance(a!.sample)).toBe('handshake');
		a!.session.declareReady();
		expect(a!.runner.started).toBe(false); // the guest has not acked yet
		b!.session.declareReady();
		expect(a!.runner.started && b!.runner.started).toBe(true);
		for (let i = 0; i < 120; i++) {
			clock.now += FRAME_MS;
			for (const m of machines) m.runner.advance(m.sample);
		}
		expect(a!.runner.game!.fullState.tick).toBeGreaterThan(100);
		expect(b!.runner.game!.fullState.tick).toBe(a!.runner.game!.fullState.tick);
		expect(b!.runner.game!.fullState).toEqual(a!.runner.game!.fullState);
		for (const m of machines) m.runner.dispose();
	});

	it('a stall says whose input is missing, and the catch-up afterwards is capped', () => {
		const stalling = vi.fn();
		const { machines, clock } = pairOfRunners(undefined, { stalling });
		const [a, b] = machines;
		a!.session.declareReady();
		b!.session.declareReady();
		clock.now += FRAME_MS;
		a!.runner.advance(a!.sample);
		b!.runner.advance(b!.sample);
		// A goes quiet for a second; B runs out of buffered input and waits.
		for (let i = 0; i < 60; i++) {
			clock.now += FRAME_MS;
			b!.runner.advance(b!.sample);
		}
		const stuckAt = b!.runner.game!.fullState.tick;
		expect(stalling).toHaveBeenCalled();
		expect(stalling.mock.lastCall![1]).toContain('seat 0 (A');
		// A comes back: B gets one tick's worth plus at most the capped backlog, not a second of
		// fast-forward.
		clock.now += FRAME_MS;
		for (let i = 0; i < 8; i++) a!.runner.advance(a!.sample);
		b!.runner.advance(b!.sample);
		expect(b!.runner.game!.fullState.tick - stuckAt).toBeLessThanOrEqual(5);
		for (const m of machines) m.runner.dispose();
	});

	it('arms rollback once the budget is above zero and still converges', () => {
		const { machines, clock } = pairOfRunners({ inputDelay: 2, rollbackFrames: 4 });
		for (const m of machines) m.session.declareReady();
		for (let i = 0; i < 90; i++) {
			clock.now += FRAME_MS;
			for (const m of machines) m.runner.advance(m.sample);
		}
		const [a, b] = machines;
		expect((a!.runner as unknown as { rollbackDriver?: unknown }).rollbackDriver).toBeDefined();
		expect(b!.runner.game!.fullState.tick).toBe(a!.runner.game!.fullState.tick);
		expect(b!.runner.game!.fullState).toEqual(a!.runner.game!.fullState);
		for (const m of machines) m.runner.dispose();
	});

	it('replicates the host’s step mode, and ignores a guest asking for it', () => {
		const { machines, clock } = pairOfRunners();
		const [a, b] = machines;
		for (const m of machines) m.session.declareReady();
		b!.runner.toggleStepMode();
		expect(a!.runner.stepping || b!.runner.stepping).toBe(false);
		a!.runner.toggleStepMode();
		expect(a!.runner.stepping && b!.runner.stepping).toBe(true);
		const before = [a!.runner.game!.fullState.tick, b!.runner.game!.fullState.tick];
		a!.runner.stepOnce();
		for (let i = 0; i < 3; i++) {
			clock.now += FRAME_MS;
			for (const m of machines) m.runner.advance(m.sample);
		}
		expect([a!.runner.game!.fullState.tick, b!.runner.game!.fullState.tick]).toEqual(before.map((t) => t + 1));
		for (const m of machines) m.runner.dispose();
	});

	it('offers the confirmed state to a pause sync, and a hard jump drops the rollback timeline', () => {
		const { machines, clock } = pairOfRunners({ inputDelay: 2, rollbackFrames: 4 });
		for (const m of machines) m.session.declareReady();
		const [a] = machines;
		// Only A runs: B's inputs never arrive, so A predicts ahead of its confirmed frontier.
		for (let i = 0; i < 4; i++) {
			clock.now += FRAME_MS;
			a!.runner.advance(a!.sample);
		}
		const driver = (a!.runner as unknown as { rollbackDriver: { confirmedFrame: number } }).rollbackDriver;
		expect(a!.runner.game!.fullState.tick).toBeGreaterThan(driver.confirmedFrame);
		a!.session.requestPause(a!.runner.game!.fullState.tick);
		// The host lands on its own confirmed frame, not the speculative tip it was rendering.
		expect(a!.runner.game!.fullState.tick).toBe(driver.confirmedFrame);
		expect((a!.runner as unknown as { rollbackDriver?: unknown }).rollbackDriver).toBeUndefined();
		for (const m of machines) m.runner.dispose();
	});
});
