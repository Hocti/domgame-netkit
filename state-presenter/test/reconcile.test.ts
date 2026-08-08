import { describe, expect, it } from 'vitest';
import { reconcile } from '../src/index.js';

type Particle = { id: string; type: string; x: number };

describe('reconcile', () => {
	it('keeps the same state id on the same display id', () => {
		const next: Particle[] = [{ id: 'spark-1', type: 'spark', x: 2 }];
		expect(reconcile([{ id: 'spark-1', type: 'spark', x: 1 }], next, [{ displayId: 'view-1', stateId: 'spark-1', type: 'spark' }], [])).toEqual([
			{ kind: 'keep', displayId: 'view-1', state: next[0] },
		]);
	});

	it('retargets compatible pooled and removed views before creating', () => {
		const next: Particle[] = [
			{ id: 'spark-2', type: 'spark', x: 2 },
			{ id: 'smoke-2', type: 'smoke', x: 3 },
			{ id: 'ring-1', type: 'ring', x: 4 },
		];
		expect(
			reconcile(
				[{ id: 'smoke-1', type: 'smoke', x: 0 }],
				next,
				[{ displayId: 'live-smoke', stateId: 'smoke-1', type: 'smoke' }],
				[{ displayId: 'pool-spark', type: 'spark', hiddenAt: 1 }]
			).map((operation) => operation.kind)
		).toEqual(['retarget', 'retarget', 'create']);
	});

	it('hides removed views and destroys expired or excess pooled views', () => {
		const operations = reconcile(
			[{ id: 'old', type: 'spark', x: 0 }],
			[],
			[{ displayId: 'live', stateId: 'old', type: 'spark' }],
			[
				{ displayId: 'expired', type: 'spark', hiddenAt: 0 },
				{ displayId: 'excess', type: 'spark', hiddenAt: 95 },
				{ displayId: 'keep', type: 'spark', hiddenAt: 99 },
			],
			{ now: 100, poolTtl: 50, maxPoolSize: 2 }
		);
		expect(operations).toContainEqual({ kind: 'hide', displayId: 'live', previousStateId: 'old', type: 'spark', hiddenAt: 100 });
		expect(operations.filter((operation) => operation.kind === 'destroy').map((operation) => operation.displayId)).toEqual(['expired']);
	});

	it('rejects duplicate state ids', () => {
		expect(() => reconcile([], [{ id: 'x', type: 'a' }, { id: 'x', type: 'a' }], [], [])).toThrow(/unique/);
	});
});
