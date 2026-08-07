import type { Clock } from './clock.ts';
import type { Rng } from './rng.ts';
import type { SendMode } from './types.ts';

/**
 * How bad one directed link is. Applied per (from → to) pair and per direction, because the
 * interesting failures are asymmetric: one player whose upstream is fine and downstream is not
 * behaves very differently from one who is simply far away.
 *
 * The same engine serves the in-process loopback adapter and (later) the WebSocket dev server,
 * so a scenario tuned in a browser reproduces exactly in a unit test.
 */
export type LinkImpair = {
	/** Base one-way delay. */
	latencyMs: number;
	/** Peak deviation from the base. Wanders (see the random walk below) instead of resampling. */
	jitterMs: number;
	/** Percent of unreliable packets dropped outright. Reliable packets are never dropped. */
	lossPct: number;
	/** Percent of unreliable packets held back extra so they arrive out of order. */
	reorderPct: number;
	/** Percent of unreliable packets delivered twice. Real UDP does this; netcode must tolerate it. */
	dupPct: number;
};

export const PERFECT: LinkImpair = { latencyMs: 0, jitterMs: 0, lossPct: 0, reorderPct: 0, dupPct: 0 };

/**
 * Everyday presets. `awful` is not a worst case for its own sake — it is roughly what a
 * congested home connection to another country looks like, and the netcode is expected to
 * survive it (badly, but without desyncing or deadlocking).
 */
export const PRESETS = {
	perfect: PERFECT,
	lan: { latencyMs: 5, jitterMs: 1, lossPct: 0, reorderPct: 0, dupPct: 0 },
	good: { latencyMs: 40, jitterMs: 8, lossPct: 1, reorderPct: 0.5, dupPct: 0 },
	bad: { latencyMs: 150, jitterMs: 40, lossPct: 5, reorderPct: 3, dupPct: 0.5 },
	awful: { latencyMs: 250, jitterMs: 100, lossPct: 15, reorderPct: 10, dupPct: 2 },
} as const satisfies Record<string, LinkImpair>;

export type PresetName = keyof typeof PRESETS;

type LinkState = {
	/** Current jitter offset — a random walk, so consecutive packets are correlated like real ones. */
	jitter: number;
	/** Latest scheduled arrival on the reliable path — arrival times only ever move forward. */
	lastReliableAt: number;
	/**
	 * Reliable deliveries awaiting their due time, in send order.
	 *
	 * Ordering is enforced *here* rather than by the scheduler, and that distinction matters. The
	 * obvious implementation — compute a monotonically increasing arrival time and hand each one
	 * to `setTimeout` — quietly breaks under a real clock: the delay handed to the timer is
	 * `arrival - now`, and `now` drifts forward between calls, so a later packet can end up with a
	 * *shorter* delay and overtake an earlier one. That produced exactly one out-of-order reliable
	 * packet in 120 under a lossy preset, which is the kind of bug that would surface much later
	 * as an unexplainable desync.
	 */
	queue: { at: number; deliver: () => void }[];
};

/**
 * Turns "send this now" into "arrive at some time, maybe, maybe twice".
 *
 * The two modes take genuinely different paths, and getting that split wrong is the classic way
 * to build a simulator that lies:
 *
 * | | `unreliable` (UDP) | `reliable` (TCP) |
 * |---|---|---|
 * | drop | yes | **never** — modelled as a retransmit delay instead |
 * | reorder | yes | **never** — arrival times are clamped to stay monotonic |
 * | duplicate | yes | never |
 * | latency / jitter | yes | yes |
 */
export class Impairer {
	private readonly links = new Map<string, LinkState>();
	private readonly overrides = new Map<string, LinkImpair>();

	/** Applies to every link that has no override. */
	base: LinkImpair;

	private readonly clock: Clock;
	private readonly rng: Rng;

	// Plain assignments, not parameter properties — see the note in server/wsframe.ts.
	constructor(clock: Clock, rng: Rng, base: LinkImpair = PERFECT) {
		this.clock = clock;
		this.rng = rng;
		this.base = { ...base };
	}

	/** Impairment for one directed link, overriding {@link base}. Pass null to clear. */
	setLink(from: string, to: string, im: LinkImpair | null): void {
		const k = key(from, to);
		if (im) this.overrides.set(k, { ...im });
		else this.overrides.delete(k);
	}

	impairFor(from: string, to: string): LinkImpair {
		return this.overrides.get(key(from, to)) ?? this.base;
	}

	/** Forget per-link random-walk state (e.g. a peer left and its id may be reused). */
	forget(peer: string): void {
		for (const k of [...this.links.keys()]) if (k.startsWith(`${peer}>`) || k.endsWith(`>${peer}`)) this.links.delete(k);
		for (const k of [...this.overrides.keys()]) if (k.startsWith(`${peer}>`) || k.endsWith(`>${peer}`)) this.overrides.delete(k);
	}

	/**
	 * Schedule `deliver` according to this link's impairment. Returns false when the packet was
	 * dropped (unreliable only), which callers use for statistics — not for retrying.
	 */
	dispatch(from: string, to: string, mode: SendMode, deliver: () => void): boolean {
		const im = this.impairFor(from, to);
		const st = this.linkState(from, to);

		// Random walk, clamped to ±jitterMs: consecutive packets on a real link have similar
		// delays, and independent uniform samples would scramble ordering far more than reality.
		if (im.jitterMs > 0) {
			st.jitter = clamp(st.jitter + this.rng.range(-1, 1) * im.jitterMs * 0.5, -im.jitterMs, im.jitterMs);
		} else {
			st.jitter = 0;
		}
		let delay = Math.max(0, im.latencyMs + st.jitter);

		if (mode === 'unreliable') {
			if (this.rng.chancePct(im.lossPct)) return false;
			if (this.rng.chancePct(im.reorderPct)) {
				// Enough extra delay to actually overtake the following packets, which is the
				// point — a "reorder" that still arrives first has tested nothing.
				delay += this.rng.range(im.latencyMs * 0.5 + 10, im.latencyMs * 1.5 + 30);
			}
			this.clock.at(delay, deliver);
			if (this.rng.chancePct(im.dupPct)) this.clock.at(delay + this.rng.range(0, 15), deliver);
			return true;
		}

		// Reliable: a "lost" packet costs a retransmit round trip rather than vanishing. The delay
		// is cumulative by design — everything queued behind it waits too, which is precisely the
		// head-of-line blocking a reliable stream really has.
		if (this.rng.chancePct(im.lossPct)) delay += Math.max(1, im.latencyMs) * 2;
		const now = this.clock.now();
		const at = Math.max(now + delay, st.lastReliableAt);
		st.lastReliableAt = at;
		const item = { at, deliver };
		st.queue.push(item);
		this.clock.at(at - now, () => this.drainThrough(st, item));
		return true;
	}

	/**
	 * Deliver the queue up to and including `item`, oldest first.
	 *
	 * Keyed on the item rather than on a time comparison, which is the second half of the ordering
	 * story. Comparing `queue[0].at <= now` looks equivalent and is not: a real timer may fire a
	 * fraction of a millisecond early, the comparison then rejects its own item, and the queue
	 * stalls until some later timer happens to sweep it up — with the last packet never arriving
	 * at all. Every item is guaranteed delivery by its own timer this way, and anything still
	 * ahead of it goes first.
	 */
	private drainThrough(st: LinkState, item: LinkState['queue'][number]): void {
		const i = st.queue.indexOf(item);
		if (i < 0) return; // an earlier timer already swept this one up
		for (const d of st.queue.splice(0, i + 1)) d.deliver();
	}

	private linkState(from: string, to: string): LinkState {
		const k = key(from, to);
		let st = this.links.get(k);
		if (!st) this.links.set(k, (st = { jitter: 0, lastReliableAt: 0, queue: [] }));
		return st;
	}
}

const key = (from: string, to: string): string => `${from}>${to}`;
const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), hi);
