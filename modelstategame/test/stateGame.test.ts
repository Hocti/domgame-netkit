import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QuickSLStateController, StateGame } from '../src/StateGame';

type S = { tick: number; v: number };
type C = { step: number };
type I = { add: number };

/** A minimal well-behaved subclass: clones first, mutates the clone, returns it. */
class Counter extends StateGame<S, C, I> {
	async initState(): Promise<{ state: S; const: C }> {
		return { state: { tick: 0, v: 0 }, const: { step: 1 } };
	}
	processFrameInner(inputs: readonly I[]): S {
		const next = { ...this.fullState! };
		next.tick++;
		for (const i of inputs) next.v += i.add * this.fullConst!.step;
		return next;
	}
}

let game: Counter;

beforeEach(async () => {
	game = new Counter();
	const init = await game.initState();
	await game.fullJump(init.state, init.const);
});

describe('StateGame base', () => {
	it('advances and stores the returned state', () => {
		game.processFrame([{ add: 2 }, { add: 3 }]);
		expect(game.fullState).toEqual({ tick: 1, v: 5 });
	});

	it('never mutates the state a previous frame returned', () => {
		const before = game.processFrame([{ add: 1 }]);
		const snapshot = { ...before };
		game.processFrame([{ add: 1 }]);
		expect(before).toEqual(snapshot);
	});

	it('throws rather than silently running with no state', () => {
		expect(() => new Counter().processFrame([])).toThrow('no state');
	});
});

describe('restore', () => {
	it('is synchronous and silent — rollback re-runs frames nobody should see', () => {
		const seen = vi.fn();
		game.on('StateJump', seen);
		game.processFrame([{ add: 5 }]);
		const snap = { ...game.fullState! };
		game.processFrame([{ add: 5 }]);

		game.restore(snap); // no await
		expect(game.fullState).toEqual({ tick: 1, v: 5 });
		expect(seen).not.toHaveBeenCalled();
	});

	it('re-running the same inputs after a restore reproduces the state exactly', () => {
		for (let i = 0; i < 10; i++) game.processFrame([{ add: i }]);
		const snap = { ...game.fullState! };
		for (let i = 0; i < 8; i++) game.processFrame([{ add: i }]);
		const after = { ...game.fullState! };

		game.restore(snap);
		for (let i = 0; i < 8; i++) game.processFrame([{ add: i }]);
		expect(game.fullState).toEqual(after);
	});

	it('stateJump is the loud counterpart — it does emit', async () => {
		const seen = vi.fn();
		game.on('StateJump', seen);
		await game.stateJump({ tick: 9, v: 9 });
		expect(seen).toHaveBeenCalledTimes(1);
	});
});

describe('QuickSLStateController', () => {
	it('saves and reloads a named slot', () => {
		const ctl = new QuickSLStateController<S, C, I>(game);
		game.processFrame([{ add: 4 }]);
		ctl.saveState('f5');
		game.processFrame([{ add: 4 }]);
		expect(game.fullState!.v).toBe(8);

		expect(ctl.loadState('f5')).toBe(true);
		expect(game.fullState).toEqual({ tick: 1, v: 4 });
	});

	it('reports an empty slot instead of silently doing nothing', () => {
		const ctl = new QuickSLStateController<S, C, I>(game);
		expect(ctl.hasState('never-saved')).toBe(false);
		expect(ctl.loadState('never-saved')).toBe(false);
	});

	it('a loaded state is a copy — running on does not corrupt the slot', () => {
		const ctl = new QuickSLStateController<S, C, I>(game);
		ctl.saveState('f5');
		ctl.loadState('f5');
		game.processFrame([{ add: 7 }]);
		ctl.loadState('f5');
		expect(game.fullState).toEqual({ tick: 0, v: 0 });
	});
});
