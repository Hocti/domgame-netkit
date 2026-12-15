// Framework-neutral deterministic state machine base.
import EventEmitter from 'eventemitter3';

/**
 * The shape a game's constants take when the game loads them through `ModelLibrary` — intersect
 * it into your own const type (`type MyConst = constTypeBase & { … }`) if you do.
 *
 * `StateGame` itself does **not** require it. It never reads `fullConst`; only the game's own
 * `processFrameInner` does, so constraining the type parameter would buy nothing and would cost
 * every model-free game a `modelIds` field it has no use for.
 */
export type constTypeBase = {
	modelIds: string[];
};

export interface IStateGameBase<stateType, constType, UserInput> extends EventEmitter {
	fullState: stateType | undefined;
	fullConst: constType | undefined;
	stateJump(fullState: stateType): Promise<void>;
	fullJump(fullState: stateType, fc: constType): Promise<void>;
	restore(fullState: stateType): void;
	processFrame(inputs: readonly UserInput[], timeRate?: number): stateType;
}

/**
 * A frame-based game whose whole simulation is `newState = f(previousState, inputs)`.
 *
 * Two things live here and nowhere else: `fullState`, everything that changes during a match and
 * therefore has to be snapshotted; and `fullConst`, everything decided once when the match starts.
 * A subclass implements {@link processFrameInner} and touches nothing else — no renderer, no
 * audio, no clock. That restriction is the whole point: it is what makes a match replayable from
 * a seed, and what lets a rollback layer re-run frames without anything noticing.
 *
 * Inputs are a **dense array indexed by seat**, not a keyed record. Seats are `0..n-1` already,
 * and iteration order over a `Record` is a classic source of cross-machine divergence.
 */
export abstract class StateGame<stateType, constType, UserInput> extends EventEmitter
	implements IStateGameBase<stateType, constType, UserInput>
{
	public fullState: stateType | undefined;
	public fullConst: constType | undefined;

	/**
	 * Replace the state and tell everyone — for a save-file load or a debug jump, where the UI
	 * *should* react. Rollback wants {@link restore} instead.
	 */
	public async stateJump(fullState: stateType): Promise<void> {
		this.fullState = fullState;
		await this.afterFullJump();
		this.emit('StateJump');
	}

	public async fullJump(fullState: stateType, fc: constType): Promise<void> {
		this.fullState = fullState;
		this.fullConst = fc;
		await this.afterFullJump();
		this.emit('ConstantJump');
		this.emit('StateJump');
	}

	/**
	 * Rewind to a snapshot: synchronous, and silent.
	 *
	 * Rollback re-simulates up to a dozen frames within one display frame. It cannot await a
	 * promise per frame, and it must not emit — a listener that redraws (or plays a sound) on
	 * every state change would fire a dozen times for frames the player never sees.
	 * {@link stateJump} is the loud version, kept for save/load.
	 */
	public restore(fullState: stateType): void {
		this.fullState = fullState;
	}

	protected async afterFullJump(): Promise<void> {}

	abstract initState(...args: unknown[]): Promise<{ state: stateType; const: constType }>;

	/**
	 * Advance one fixed step. Returns the new state, which is also stored on `fullState`.
	 *
	 * `timeRate` is a presentation-side slow-motion knob; a deterministic simulation must leave
	 * it at 1 (a variable rate means the two machines no longer share a frame).
	 */
	public processFrame(inputs: readonly UserInput[] = [], timeRate = 1): stateType {
		if (!this.fullState) throw new Error('no state');
		this.fullState = this.processFrameInner(inputs, timeRate);
		this.emit('StateUpdate', this.fullState);
		return this.fullState;
	}

	/**
	 * The simulation. Must **return a new state object and leave the previous one untouched** —
	 * a rollback buffer holds references to old frames and would otherwise see them change under
	 * it. The cheap way to honour that while still writing plain mutating physics code is to
	 * clone once at the top (`quantizeDeep` from `utils/state` clones and rounds in one pass) and
	 * mutate the copy.
	 */
	abstract processFrameInner(inputs: readonly UserInput[], timeRate: number): stateType;
}

/**
 * A read-side view of a running {@link StateGame} — what a renderer, a HUD, or a save-slot
 * manager holds. It never advances the game; it observes it and can push a state back in.
 */
export class StateController<stateType, constType, UserInput> {
	public game: IStateGameBase<stateType, constType, UserInput>;

	constructor(_game: IStateGameBase<stateType, constType, UserInput>) {
		this.game = _game;
		this.game.on('StateUpdate', this.stateUpdated.bind(this));
		this.game.on('ConstantUpdate', this.constUpdate.bind(this));
	}

	public stateUpdated(): void {} // for override

	public constUpdate(): void {} // for override

	public fullUpdated(): void {} // for override

	public getState(): stateType {
		if (!this.game.fullState) throw new Error('no state');
		return this.game.fullState;
	}

	public importState(state: stateType, clone = true): void {
		void this.game.stateJump(clone ? this.clone(state) : state);
	}

	/**
	 * How a snapshot is copied. The default is a JSON round-trip, which is correct for any state
	 * that is legal to snapshot at all; a game that quantises its floats should override this
	 * with `quantizeDeep` so a saved state matches what the simulation itself would have produced.
	 */
	public clone(state: stateType): stateType {
		return JSON.parse(JSON.stringify(state)) as stateType;
	}

	public exportState(): stateType {
		return this.clone(this.getState());
	}
}

/** A {@link StateController} with named save slots, serialised to JSON strings. */
export class QuickSLStateController<stateType, constType, UserInput> extends StateController<
	stateType,
	constType,
	UserInput
> {
	public stateID = 'default';

	private savedStates: Record<string, string> = {};

	/** Snapshot the live state into `slot`, returning the JSON that was stored. */
	public saveState(slot: string = this.stateID): string {
		const json = this.exportJSONState();
		this.savedStates[slot] = json;
		return json;
	}

	/** Restore `slot` if it holds anything; returns whether it did. */
	public loadState(slot: string = this.stateID): boolean {
		const json = this.savedStates[slot];
		if (json === undefined) return false;
		this.importJSONState(json);
		return true;
	}

	public hasState(slot: string = this.stateID): boolean {
		return this.savedStates[slot] !== undefined;
	}

	public importJSONState(json: string): void {
		this.importState(this.fromJSON(json), false);
	}

	public exportJSONState(): string {
		return this.toJSON(this.getState());
	}

	public toJSON(state: stateType): string {
		return JSON.stringify(state);
	}

	public fromJSON(json: string): stateType {
		return JSON.parse(json) as stateType;
	}
}
