/**
 * Seeded PRNG (sfc32), the same generator the rest of the monorepo uses — copied rather than
 * imported because a `libs/` package may not depend on `packages/`, and because this library
 * must stay standalone.
 *
 * Every random decision the network simulation makes — which packet drops, how much jitter, what
 * order things arrive in — comes from one of these. That is the whole reason it exists: a desync
 * found under "150 ms, 5% loss, seed 91af" has to be reproducible on demand, or it cannot be
 * debugged. Never reach for `Math.random()` in the impairment path.
 */

/** Four 32-bit words — JSON- and structured-clone-safe, so a run can be saved and replayed. */
export type RngState = [number, number, number, number];

function hashSeed(seed: string): RngState {
	let h1 = 1779033703;
	let h2 = 3144134277;
	let h3 = 1013904242;
	let h4 = 2773480762;
	for (let i = 0; i < seed.length; i++) {
		const k = seed.charCodeAt(i);
		h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
		h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
		h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
		h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
	}
	h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
	h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
	h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
	h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
	return [(h1 ^ h2 ^ h3 ^ h4) | 0, (h2 ^ h1) | 0, (h3 ^ h1) | 0, (h4 ^ h1) | 0];
}

export class Rng {
	readonly seed: string;
	private s: RngState;

	constructor(seed: string) {
		this.seed = seed;
		this.s = hashSeed(seed);
		for (let i = 0; i < 12; i++) this.next(); // sfc32 needs a warm-up before it mixes well
	}

	/** Next float in [0, 1). */
	next(): number {
		const s = this.s;
		const t = (((s[0]! + s[1]!) | 0) + s[3]!) | 0;
		s[3] = (s[3]! + 1) | 0;
		s[0] = s[1]! ^ (s[1]! >>> 9);
		s[1] = (s[2]! + (s[2]! << 3)) | 0;
		s[2] = ((s[2]! << 21) | (s[2]! >>> 11)) + t;
		s[2] |= 0;
		return (t >>> 0) / 4294967296;
	}

	/** Uniform in [lo, hi). */
	range(lo: number, hi: number): number {
		return lo + this.next() * (hi - lo);
	}

	/** True with probability `pct` given in percent (0..100). */
	chancePct(pct: number): boolean {
		return pct > 0 && this.next() * 100 < pct;
	}

	save(): RngState {
		return [...this.s] as RngState;
	}

	load(s: RngState): void {
		this.s = [...s] as RngState;
	}
}
