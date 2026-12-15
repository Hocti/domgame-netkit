// The one thing the match layer needs to be told about the game it is carrying.
//
// Everything in `MatchSession` — the start handshake, the pulse, pausing, checkpoints, resync, the
// input packet, rollback — is the same for every deterministic game. What differs is small and
// fixed: how long a frame is, what "nobody pressed anything" looks like, how one seat's input fits
// on the wire, how to check that the host's match config survived the trip, and how to fingerprint
// a state. A game hands those over once, as a `MatchGame`, and imports the rest unchanged.
import type { FixedInputCodec, ValueCodec } from '@domgame-netkit/framesync';

/**
 * The part of a match config the match layer reads — nothing else is ever looked at.
 *
 * - `seed` is authored by the host and travels in `init`; a guest never rolls its own. Every
 *   random draw in a simulation should be derived from it, never streamed.
 * - `players[i].controllerIndex` is the one field that is **not** shared: a pad index only means
 *   something on the machine it is plugged into, so a guest keeps its own when it adopts the
 *   host's config. `-1` means "no local controller drives this seat".
 */
export type MatchConfigShape = {
	seed?: string;
	players: readonly { controllerIndex: number }[];
};

/**
 * What a game supplies so the match layer can carry it.
 *
 * `Config` is what the lobby decided (rules, seats, venue), sent once by the host. `Input` is one
 * seat's input for one frame — it must already be quantised (integers, booleans): two machines can
 * only agree on what they can encode exactly.
 */
export interface MatchGame<Config extends MatchConfigShape, Input> {
	/** Length of one simulated frame, in milliseconds. Drives the auto-tuner's frame maths. */
	readonly frameMs: number;
	/**
	 * A seat that sent nothing. Used for the bootstrap frames before the first sample, for a
	 * dropped seat with no history, and as rollback's starting guess.
	 */
	readonly idleInput: Input;
	/** One seat's input as a fixed number of bytes inside `framesync`'s input packet. */
	readonly inputCodec: FixedInputCodec<Input>;
	/**
	 * Validates the host's `init` config as it arrives. Return `undefined` for anything malformed:
	 * a guest that starts a match from a half-valid config is a desync nobody can see.
	 */
	readonly configCodec: ValueCodec<Config>;
	/**
	 * A fingerprint of one simulation state, identical on every machine for identical states.
	 *
	 * Compared across the wire by the pulse, by checkpoints and by the per-frame history digest
	 * that rides on every input packet (only its low 16 bits there), so it must be canonical — key
	 * order, `-0`, float noise must not change it — and every machine in a match must run the same
	 * function. The game owns it because the game owns the state's shape.
	 */
	hashState(state: unknown): number;
	/**
	 * Optional: how a simulation state crosses the wire in a checkpoint (pause sync, resync,
	 * recovery). Defaults to sending the state object as it is.
	 */
	readonly stateCodec?: ValueCodec<unknown>;
	/**
	 * Optional: a fingerprint of the static data the simulation reads (character tables, level
	 * geometry). Two machines with different data can agree on every input and still diverge; a
	 * checkpoint carrying this lets the mismatch be named instead of debugged.
	 */
	modelHash?(): string;
	/**
	 * Optional: rollback's guess for a seat whose input has not arrived, `framesAhead` frames past
	 * the last one that did. Defaults to that last input again. Worth giving for an input with a
	 * one-frame part: a button that means "pressed this frame" should not be guessed pressed twice.
	 * A guess only affects what is shown until the real input is in, so machines may differ in it.
	 */
	predictInput?(last: Input | undefined, framesAhead: number): Input;
	/** Optional: whether a guess was right. Defaults to comparing the inputs as JSON. */
	inputsEqual?(a: Input, b: Input): boolean;
	/** Optional: one input as short text for stuck reports and an observer's packet view. */
	describeInput?(input: Input): string;
}

/** `describeInput` with a fallback, so diagnostics never have to ask whether a game supplied one. */
export function describeMatchInput<Input>(game: MatchGame<MatchConfigShape, Input>, input: Input): string {
	if (game.describeInput) return game.describeInput(input);
	try {
		return JSON.stringify(input) ?? String(input);
	} catch {
		return String(input);
	}
}
