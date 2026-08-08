import { describe, expect, it } from 'vitest';
import { FrameHistory } from '../src/FrameHistory';

describe('FrameHistory storage', () => {
	it('walks backward and forward without exposing its stored states', () => {
		const history = new FrameHistory<{ value: number }, number>({ capacity: 3 });
		for (let frame = 0; frame < 4; frame++) {
			history.record({ frame, state: { value: frame }, inputs: [frame] });
		}

		expect(history.exportRecords().map((value) => value.frame)).toEqual([1, 2, 3]);
		expect(history.stepBack()?.frame).toBe(2);
		const old = history.current()!;
		old.state.value = 99;
		expect(history.current()?.state.value).toBe(2);
		expect(history.stepForward()?.frame).toBe(3);
		expect(history.stepForward()).toBeUndefined();
	});

	it('truncates the abandoned future before recording a new branch', () => {
		const history = new FrameHistory<{ branch: string }>({ capacity: 10 });
		for (let frame = 0; frame <= 4; frame++) history.record({ frame, state: { branch: 'old' } });

		history.seek(2);
		history.truncateAfter();
		history.record({ frame: 3, state: { branch: 'new' } });

		expect(history.exportRecords()).toEqual([
			{ frame: 0, state: { branch: 'old' } },
			{ frame: 1, state: { branch: 'old' } },
			{ frame: 2, state: { branch: 'old' } },
			{ frame: 3, state: { branch: 'new' } },
		]);
	});

	it('validates imported timelines and applies capacity', () => {
		const history = new FrameHistory<{ value: number }>({ capacity: 2 });
		history.importRecords([
			{ frame: 3, state: { value: 3 } },
			{ frame: 4, state: { value: 4 } },
			{ frame: 5, state: { value: 5 } },
		]);
		expect(history.exportRecords().map((value) => value.frame)).toEqual([4, 5]);
		expect(() =>
			history.importRecords([
				{ frame: 2, state: { value: 2 } },
				{ frame: 2, state: { value: 3 } },
			])
		).toThrow(/strictly increasing/);
	});
});
