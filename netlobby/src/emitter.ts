import type { Off } from './types';

/**
 * Minimal typed event emitter. Deliberately not a dependency: this library ships with zero
 * runtime deps so that an adapter for a new transport can depend on it and nothing else.
 */
export class Emitter<E extends Record<string, unknown>> {
	private readonly map = new Map<keyof E, Set<(p: never) => void>>();

	on<K extends keyof E>(ev: K, cb: (payload: E[K]) => void): Off {
		let set = this.map.get(ev);
		if (!set) this.map.set(ev, (set = new Set()));
		set.add(cb as (p: never) => void);
		return () => {
			set!.delete(cb as (p: never) => void);
		};
	}

	emit<K extends keyof E>(ev: K, payload: E[K]): void {
		const set = this.map.get(ev);
		if (!set || set.size === 0) return;
		// Snapshot: a listener is allowed to unsubscribe (or subscribe) from inside its own
		// callback — a `roomClosed` handler tearing down its own listeners is the normal case.
		for (const cb of [...set]) (cb as (p: E[K]) => void)(payload);
	}

	clear(): void {
		this.map.clear();
	}
}
