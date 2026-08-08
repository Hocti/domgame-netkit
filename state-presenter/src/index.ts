export type StateObject = { id: string; type: string };

export type LiveView = {
	displayId: string;
	stateId: string;
	type: string;
};

export type PooledView = {
	displayId: string;
	type: string;
	hiddenAt: number;
};

export type PresentationOperation<State extends StateObject> =
	| { kind: 'keep'; displayId: string; state: State }
	| { kind: 'retarget'; displayId: string; previousStateId?: string; state: State }
	| { kind: 'hide'; displayId: string; previousStateId: string; type: string; hiddenAt: number }
	| { kind: 'create'; state: State }
	| { kind: 'destroy'; displayId: string; type: string };

export type ReconcileOptions = {
	now?: number;
	poolTtl?: number;
	maxPoolSize?: number;
};

/**
 * Produce a side-effect-free presentation plan. Adapters own actual Pixi/DOM/plain objects;
 * this library only decides identity preservation, compatible reuse, hiding, and eviction.
 */
export function reconcile<State extends StateObject>(
	previousStateObjects: readonly State[],
	nextStateObjects: readonly State[],
	liveViews: readonly LiveView[],
	pool: readonly PooledView[],
	options: ReconcileOptions = {}
): PresentationOperation<State>[] {
	assertUnique(previousStateObjects, 'previous state');
	assertUnique(nextStateObjects, 'next state');
	const now = options.now ?? Date.now();
	const ttl = options.poolTtl ?? Number.POSITIVE_INFINITY;
	const maxPoolSize = options.maxPoolSize ?? Number.POSITIVE_INFINITY;
	if (!Number.isFinite(now) || Number.isNaN(ttl) || Number.isNaN(maxPoolSize) || ttl < 0 || maxPoolSize < 0)
		throw new RangeError('Invalid presentation pool options.');

	const operations: PresentationOperation<State>[] = [];
	const liveByState = new Map(liveViews.map((view) => [view.stateId, view]));
	const removedLive = liveViews.filter(
		(view) => !nextStateObjects.some((state) => state.id === view.stateId && state.type === view.type)
	);
	const expiredPool = pool.filter((view) => now - view.hiddenAt >= ttl);
	const reusable = pool.filter((view) => now - view.hiddenAt < ttl);
	const usedDisplayIds = new Set<string>();

	for (const state of nextStateObjects) {
		const same = liveByState.get(state.id);
		if (same && same.type === state.type) {
			usedDisplayIds.add(same.displayId);
			operations.push({ kind: 'keep', displayId: same.displayId, state });
			continue;
		}
		const pooledIndex = reusable.findIndex((view) => view.type === state.type && !usedDisplayIds.has(view.displayId));
		const removedIndex = removedLive.findIndex((view) => view.type === state.type && !usedDisplayIds.has(view.displayId));
		const candidate = pooledIndex >= 0 ? reusable.splice(pooledIndex, 1)[0] : removedIndex >= 0 ? removedLive.splice(removedIndex, 1)[0] : undefined;
		if (candidate) {
			usedDisplayIds.add(candidate.displayId);
			operations.push({
				kind: 'retarget',
				displayId: candidate.displayId,
				...('stateId' in candidate ? { previousStateId: candidate.stateId } : {}),
				state,
			});
		} else operations.push({ kind: 'create', state });
	}

	for (const view of removedLive) {
		if (!usedDisplayIds.has(view.displayId)) {
			operations.push({ kind: 'hide', displayId: view.displayId, previousStateId: view.stateId, type: view.type, hiddenAt: now });
		}
	}

	for (const view of expiredPool) operations.push({ kind: 'destroy', displayId: view.displayId, type: view.type });
	const idlePool = reusable.sort((a, b) => a.hiddenAt - b.hiddenAt);
	const excess = Math.max(0, idlePool.length - maxPoolSize);
	for (let index = 0; index < idlePool.length; index++) {
		const view = idlePool[index]!;
		if (index < excess) operations.push({ kind: 'destroy', displayId: view.displayId, type: view.type });
	}
	return operations;
}

function assertUnique(values: readonly StateObject[], label: string): void {
	const ids = new Set<string>();
	for (const value of values) {
		if (!value.id || !value.type || ids.has(value.id)) throw new TypeError(`${label} ids and types must be non-empty and ids unique.`);
		ids.add(value.id);
	}
}
