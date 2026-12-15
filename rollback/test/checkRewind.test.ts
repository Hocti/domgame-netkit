import { describe, expect, it } from 'vitest';
import { checkRewind, type Simulatable } from '../src/index';

type State = { tick: number; x: number };

/** A dot that is pushed about. `twist` breaks it the way a real game breaks. */
class Dot implements Simulatable<State, number> {
	fullState: State = { tick: 0, x: 0 };
	private runs = 0;
	constructor(private readonly twist: 'none' | 'counts-runs' | 'edits-state' = 'none') {}
	processFrame(inputs: readonly number[]): State {
		this.runs++;
		const last = this.fullState;
		const push = inputs.reduce((sum, i) => sum + i, 0);
		if (this.twist === 'edits-state' && last.tick === 20) last.x++;
		this.fullState = {
			tick: last.tick + 1,
			x: last.x + push + (this.twist === 'counts-runs' && last.tick === 20 ? this.runs : 0),
		};
		return this.fullState;
	}
	restore(state: State): void {
		this.fullState = state;
	}
}

const check = (sim: Dot) =>
	checkRewind({ sim, inputs: (f) => [f % 3, f % 5], hash: (s) => `${s.tick}:${s.x}`, frames: 60, depth: 6 });

describe('checkRewind', () => {
	it('passes a simulation that is a function of its state and inputs', () => {
		const sim = new Dot();
		expect(check(sim)).toBeNull();
		expect(sim.fullState.tick).toBe(60);
	});

	it('names the first frame that comes out differently the second time', () => {
		expect(check(new Dot('counts-runs'))).toEqual({ kind: 'diverged', frame: 21 });
	});

	it('names a frame whose state was changed after it was handed out', () => {
		expect(check(new Dot('edits-state'))).toEqual({ kind: 'mutated', frame: 20 });
	});
});
