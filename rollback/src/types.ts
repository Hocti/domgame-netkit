// The one contract this whole package rests on. Deliberately not `packages/modelstategame`'s own
// `StateGame` — this package lives under `libs/`, and `libs/` may not import `packages/` (see
// `docs/NEXT_STEPS.md`'s locked decisions). Matching `StateGame`'s method names/shapes exactly is
// what lets a game already built on `StateGame` (`PongGame`, for one) satisfy this interface
// structurally, with no wrapper class — the game wires the two together, this package never
// imports the game's own base class.

/**
 * A frame-based simulation this package can predict and rewind.
 *
 * `S` is the whole simulated state (must be a plain, hashable/quantized value — this package
 * treats it as opaque and never inspects it) and `I` is one seat's input for one frame.
 */
export interface Simulatable<S, I> {
	readonly fullState: S | undefined;
	/** Advance one frame with every seat's input for it, in seat order. Returns the new state. */
	processFrame(inputs: readonly I[]): S;
	/**
	 * Rewind to an earlier snapshot — synchronous and silent (no event, no side effect). A
	 * rollback that has to `await` or that fires a listener per rewound frame is not fast enough
	 * to run several times inside one rendered frame.
	 */
	restore(state: S): void;
}

/** Guesses a seat's input for a frame nobody has confirmed yet. Defaults to "repeat the last
 *  confirmed input" (`RollbackSession`'s own default) — this type exists so a game can override
 *  it later; nothing in this package ships a fancier strategy today. */
export type PredictFn<I> = (lastKnown: I | undefined, framesAhead: number) => I;
