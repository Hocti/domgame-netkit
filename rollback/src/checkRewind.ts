import type { Simulatable } from './types.js';

export type RewindCheckOpts<S, I> = {
	sim: Simulatable<S, I>;
	/** Every seat's input for a frame, counted from 0. Make it busy: an idle match finds nothing. */
	inputs: (frame: number) => readonly I[];
	/** The game's own state fingerprint — what its machines compare online. */
	hash: (state: S) => number | string;
	frames: number;
	/** How far back every frame rewinds. Default 8. */
	depth?: number;
};

/**
 * - `diverged`: running the same frame again from the same state gave another one. Something
 *   outside the state decides it: a random stream, the clock, a cache the rewind does not restore.
 * - `mutated`: a state already handed out was changed afterwards, so it no longer is the frame it
 *   is kept as.
 */
export type RewindFault = { kind: 'diverged' | 'mutated'; frame: number };

/**
 * Whether a simulation can be rolled back at all, on one machine and with no network. Every frame
 * is followed by a rewind of `depth` frames and the same inputs again, and every state on the way
 * has to come out as it did the first time. Returns the first fault, or null.
 *
 * Meant for a game's own tests: the same fault online is a desync on somebody else's machine,
 * minutes after the frame that caused it.
 */
export function checkRewind<S, I>(opts: RewindCheckOpts<S, I>): RewindFault | null {
	const { sim, inputs, hash } = opts;
	const depth = opts.depth ?? 8;
	if (sim.fullState === undefined) throw new Error('checkRewind: sim has no state yet');
	type Kept = { frame: number; state: S; hash: number | string; row: readonly I[] };
	let kept: Kept[] = [{ frame: 0, state: sim.fullState, hash: hash(sim.fullState), row: [] }];
	for (let frame = 1; frame <= opts.frames; frame++) {
		const row = inputs(frame - 1);
		const state = sim.processFrame(row);
		kept.push({ frame, state, hash: hash(state), row });
		if (kept.length > depth + 1) kept = kept.slice(-depth - 1);

		const [base, ...rest] = kept as [Kept, ...Kept[]];
		for (const past of kept) if (hash(past.state) !== past.hash) return { kind: 'mutated', frame: past.frame };
		sim.restore(base.state);
		for (const past of rest) {
			past.state = sim.processFrame(past.row);
			if (hash(past.state) !== past.hash) return { kind: 'diverged', frame: past.frame };
		}
	}
	return null;
}
