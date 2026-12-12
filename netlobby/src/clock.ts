export type Task = () => void;

/**
 * The two-method surface everything scheduling-related depends on. It exists so the impairment
 * engine can serve both worlds without knowing which it is in: unit tests drive a virtual clock
 * where a 250 ms link costs no real time, and the dev server drives a real one. One engine, so a
 * scenario tuned by hand in a browser reproduces exactly in a test.
 */
export interface Clock {
	now(): number;
	at(delayMs: number, fn: Task): void;
}

/** Wall-clock implementation, for the dev server. */
export class RealClock implements Clock {
	private timers = new Set<ReturnType<typeof setTimeout>>();
	private stopped = false;

	now(): number {
		return Date.now();
	}

	at(delayMs: number, fn: Task): void {
		if (this.stopped) return;
		// No timer for "now": a browser slows a hidden page's timers to one a second, and a hub
		// running in such a page would hold every packet it relays for that long.
		if (delayMs <= 0) {
			queueMicrotask(() => {
				if (!this.stopped) fn();
			});
			return;
		}
		const t = setTimeout(() => {
			this.timers.delete(t);
			fn();
		}, delayMs);
		this.timers.add(t);
	}

	/** Cancel everything pending — without this a shutting-down server keeps the process alive. */
	stop(): void {
		this.stopped = true;
		for (const t of this.timers) clearTimeout(t);
		this.timers.clear();
	}
}

/**
 * A virtual clock. Time only moves when a scheduled task is due, so a ten-minute match with a
 * 250 ms link plays out in milliseconds of real time — and plays out *identically* every run,
 * which is the point. Wall-clock tests of netcode are slow and flaky; these are neither.
 *
 * ## Why it auto-advances by default
 *
 * The conformance suite (test/conformance.ts) has to read the same for every adapter — a plain
 * `await lobby.createRoom(...)`. If callers had to interleave `clock.advance(n)` between awaits,
 * the loopback tests would look nothing like the WebSocket or Steam ones and would stop being
 * evidence that the adapters behave alike.
 *
 * So in auto mode the clock pumps itself: one macrotask per virtual timestamp, jumping straight
 * to whenever the next task is due. A macrotask per step (rather than a tight loop) is what lets
 * the promise chains woken by each task run before time moves again.
 *
 * Pass `{ auto: false }` for the opposite need — a rollback test that wants to step time by hand
 * and inspect the world between steps.
 */
export class VirtualClock implements Clock {
	private t = 0;
	private seq = 0;
	/** Kept sorted by (at, seq); seq breaks ties so same-instant tasks stay FIFO. */
	private q: { at: number; seq: number; fn: Task }[] = [];
	private pumping = false;
	private stopped = false;

	readonly auto: boolean;

	constructor(opts: { auto?: boolean } = {}) {
		this.auto = opts.auto ?? true;
	}

	now(): number {
		return this.t;
	}

	get pending(): number {
		return this.q.length;
	}

	/** Run `fn` after `delayMs` of virtual time. A delay of 0 still defers to the next step. */
	at(delayMs: number, fn: Task): void {
		if (this.stopped) return;
		const at = this.t + Math.max(0, delayMs);
		const item = { at, seq: this.seq++, fn };
		// Linear insert: queues here hold a handful of in-flight packets, never thousands.
		let i = this.q.length;
		while (i > 0 && (this.q[i - 1]!.at > at || (this.q[i - 1]!.at === at && this.q[i - 1]!.seq > item.seq))) i--;
		this.q.splice(i, 0, item);
		this.kick();
	}

	/** Manual mode: move time forward by `ms`, running everything that comes due. */
	advance(ms: number): void {
		const until = this.t + ms;
		while (this.q.length > 0 && this.q[0]!.at <= until) this.step();
		this.t = until;
	}

	/**
	 * Manual mode: run until nothing is scheduled. `maxSteps` guards against a task that keeps
	 * rescheduling itself — an infinite loop here would hang the test runner with no clue why.
	 */
	runAll(maxSteps = 100_000): void {
		let n = 0;
		while (this.q.length > 0) {
			if (++n > maxSteps)
				throw new Error(`VirtualClock.runAll exceeded ${maxSteps} steps — a task is rescheduling itself`);
			this.step();
		}
	}

	/** Stop the pump and drop everything in flight. Called from `dispose()`. */
	stop(): void {
		this.stopped = true;
		this.q.length = 0;
	}

	/** Run every task due at the earliest pending timestamp, moving `now` to it. */
	private step(): void {
		const first = this.q[0];
		if (!first) return;
		this.t = first.at;
		while (this.q.length > 0 && this.q[0]!.at === this.t) this.q.shift()!.fn();
	}

	private kick(): void {
		if (!this.auto || this.pumping || this.stopped) return;
		this.pumping = true;
		setTimeout(() => this.pump(), 0);
	}

	private pump(): void {
		this.pumping = false;
		if (this.stopped || this.q.length === 0) return;
		this.step();
		this.kick();
	}
}
