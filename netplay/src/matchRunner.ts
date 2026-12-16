// The frame loop of a match, minus everything a player sees.
//
// A game screen does two unrelated jobs. One is presentation — draw the state, play its sounds,
// show the score, open a pause menu. The other is deciding *which frame to run next and with what
// inputs*: a fixed-timestep accumulator, local vs lockstep vs rollback advance, stalls and their
// catch-up, holding a frame to give a lead back, step mode, local history scrubbing, the snapshot a
// pause sync and a checkpoint read, recovery from one, and dropping a peer from both input gates.
// The second job is the same for every deterministic game on this framework, and it is this class.
//
// **Driven, never driving.** The runner owns no clock: the game's frame loop calls
// {@link MatchRunner.advance} once per tick and the runner works out from the wall-clock gap how
// many simulated frames that tick owes. It must be fed by a clock that keeps running when the
// browser withholds `requestAnimationFrame` (a hidden tab, an unfocused or occluded window) — a
// networked peer that stops running stops sending, which stalls everyone else. Input is sampled
// through a callback, once per simulated frame, so the runner never learns what a controller is.
//
// **Without a session** it is a machine playing by itself: sample, step, present. **With one**, the
// inputs a frame is stepped with come from the session, and a frame whose inputs have not all
// arrived is not stepped at all. Nothing the game presents ever learns which of the two it is in.
import type { Simulatable } from '@domgame-netkit/rollback';
import type { MatchConfigShape } from './matchGame.js';
import type { MatchSession } from './matchSession.js';
import type { MatchObserver } from './observer.js';
import { RollbackDriver, type TickedState } from './rollbackDriver.js';

/**
 * requestAnimationFrame-style timestamps jitter by a millisecond or two even on a steady display.
 * Fed raw into the accumulator that shows up as 0 steps on one tick and 2 on the next — a visible
 * one-frame stutter every few seconds. Snapping a delta that is already within this many seconds
 * of a whole number of frames removes the jitter without hiding a real hitch (a genuinely long
 * frame is far outside the window and still catches up normally).
 */
const SNAP = 0.002;

/** The longest wall-clock gap one tick may repay, in seconds — a debugger pause is not 900 frames. */
const MAX_TICK_SECONDS = 0.25;

/**
 * How many frames the accumulator may hold while a networked match is waiting on somebody.
 *
 * A stall does not consume the accumulator, so a two-second hitch would otherwise be repaid as two
 * seconds of fast-forward the moment the input lands — every player jumping across the field at
 * once. Capping it drops those frames instead, which is what every peer wants: the match
 * resumes where it is, not where it would have been.
 */
const MAX_STALL_CATCHUP_FRAMES = 4;

/**
 * A machine that only watches holds nobody up, so nobody waits for it when it loses time: it stays
 * behind for the rest of the match. Once it is this far behind what has arrived, it runs faster.
 */
const WATCH_BEHIND_FRAMES = 30;
/** One extra frame a tick for every this many it is behind, so the last of it is hardly seen. */
const WATCH_FRAMES_PER_EXTRA = 60;
const MAX_WATCH_EXTRA_FRAMES = 8;

/**
 * How many confirmed frames are kept so a late checkpoint can still be compared — see
 * {@link MatchRunner.confirmedStates}. Two seconds at 60 Hz, which is far more round trip than a
 * playable match has, and a generous multiple of the host's 180-frame checkpoint interval.
 */
const CONFIRMED_KEPT = 120;

/** What the runner drives: a `rollback` simulation whose state names its own frame as `tick`. */
export type RunnableGame<State extends TickedState, Input> = Simulatable<State, Input>;

/**
 * The part of a frame-history store the runner uses — structurally `modelstategame`'s
 * `FrameHistory`, which a game passes in directly. Local, developer-only: a networked timeline
 * belongs to the session and the rollback engine, not to an inspector.
 */
export interface FrameHistoryPort<State, Input> {
	record(record: { frame: number; state: State; inputs?: readonly Input[] }): unknown;
	stepBack(): { state: State } | undefined;
	stepForward(): { state: State } | undefined;
	truncateAfter(frame: number): void;
}

/**
 * What one {@link MatchRunner.advance} call did, i.e. what the caller should draw.
 *
 * - `'running'` — zero or more frames ran; draw the live state.
 * - `'inspecting'` — history playback owns the displayed frame; draw it, nothing advanced.
 * - `'handshake'` — no game yet, or the host has not said go; there is nothing to draw.
 * - `'finished'` — {@link MatchRunnerHooks.present} asked to stop (the match ended and the game is
 *   navigating away); draw nothing more this tick.
 */
export type MatchRunnerStep = 'running' | 'inspecting' | 'handshake' | 'finished';

/** What the game tells the runner, and what the runner calls back with. */
export type MatchRunnerHooks<State extends TickedState, Input> = {
	/** Length of one simulated frame, in seconds. */
	frameSeconds: number;
	/**
	 * A frame is confirmed — it will never be re-simulated. Present the things a rollback could not
	 * undo (sound, results, writes to shared state). Return `true` to stop this tick's loop: the
	 * match is over and the game is leaving. Called with the confirmed state, which under rollback
	 * may be a few frames behind the newest simulated one.
	 */
	present(confirmed: State): boolean;
	/**
	 * Every simulated frame, speculative ones included, with the local inputs it was sampled with —
	 * a dev probe's hook. Not for presentation: see {@link present}.
	 */
	onFrame?(state: State, local: readonly Input[]): void;
	/** A hard jump replaced the game's state (pause sync, load, resync, history step). Re-present
	 *  it from scratch — and do not replay the one-shot effects of the frame it landed on. */
	onJump?(state: State): void;
	/** A rollback recovery corrected the timeline in place; `state` is the corrected live tip. */
	onRecovered?(state: State): void;
	/** Step mode went on or off — from this machine's own toggle or the host's replicated one. */
	onStepModeChange?(on: boolean): void;
	/**
	 * Which seats the simulation drives itself (CPU seats), for the rollback engine. Defaults to
	 * the session's own answer: a seat no machine owns.
	 */
	isCpuSeat?(seat: number): boolean;
	/** Developer tooling — see `observer.ts`. */
	observer?: MatchObserver;
	/** Wall clock in ms. Defaults to `performance.now()`. */
	now?(): number;
};

export class MatchRunner<
	State extends TickedState,
	Input,
	Game extends RunnableGame<State, Input> = RunnableGame<State, Input>,
	Config extends MatchConfigShape = MatchConfigShape,
> {
	/** The simulation. Unset until the game has built it — on a guest, not until `init` lands. */
	game?: Game;
	/**
	 * The networked match, or undefined when this machine is playing by itself. The runner owns
	 * it once handed one: {@link dispose} disposes it.
	 */
	session?: MatchSession<Config, Input>;
	/** Local developer frame history (F10/F11-style scrubbing). Never set for a session. */
	history?: FrameHistoryPort<State, Input>;

	private readonly hooks: MatchRunnerHooks<State, Input>;
	private readonly observer: MatchObserver;
	private readonly step: number;
	private readonly now: () => number;
	private acc = 0;
	private lastTime = 0;
	/** Networked only: false until the host's `start`. */
	private live = false;
	/** The match does not advance by itself; {@link grantSteps} hands out frames. */
	private stepMode = false;
	/** Frames granted in step mode and not run yet. */
	private stepCredit = 0;
	/** True while history playback owns the displayed frame and the loop is stopped. */
	private historyPlayback = false;
	/**
	 * `rollback`'s live wiring. `undefined` means the lockstep path runs — built lazily, the first
	 * frame `session.rollbackFrames` is observed above 0, because it starts at 0 for every match and
	 * only a pulse can raise it. Once built it stays alive until a hard jump replaces its timeline;
	 * {@link advance} keeps its budget synced every frame, including back down to 0.
	 */
	private rollbackDriver?: RollbackDriver<State, Input>;
	/**
	 * The last {@link CONFIRMED_KEPT} confirmed frames, newest last.
	 *
	 * **Without this the host's periodic desync check never runs in lockstep.** A checkpoint names
	 * the frame the host was on when it sent it, and by the time it lands this machine has moved on
	 * — so the checkpoint compare is deferred to the frame it names, and dropped the moment this
	 * machine is past that frame with nothing able to answer for it. Under rollback
	 * `RollbackDriver.stateAt` answers; in lockstep there is no retained history at all, so this is
	 * it. Stores the object the simulation returned, not a copy: `processFrame` produces a fresh
	 * state each frame.
	 */
	private readonly confirmedStates = new Map<number, State>();
	/** The newest confirmed frame handed to {@link MatchRunnerHooks.present}, or −1 before the first. */
	private presentedTo = -1;

	constructor(hooks: MatchRunnerHooks<State, Input>) {
		this.hooks = hooks;
		this.observer = hooks.observer ?? {};
		this.step = hooks.frameSeconds;
		this.now = hooks.now ?? (() => performance.now());
	}

	/** Has the networked match started? Always false offline, where it is never asked. */
	get started(): boolean {
		return this.live;
	}

	/** Is the match stopped between frames? */
	get stepping(): boolean {
		return this.stepMode;
	}

	/** Is history playback holding the displayed frame? */
	get inspectingHistory(): boolean {
		return this.historyPlayback;
	}

	/** True when this machine may decide what frame everybody is on — offline, or the host. */
	get drivesFrames(): boolean {
		return !this.session || this.session.isHostMachine;
	}

	/**
	 * Register the runner's half of a session's callbacks: the confirmed snapshot a pause sync and
	 * the pulse hash read, hard jumps, checkpoint recovery, and replicated step mode. The game
	 * registers the rest (pause UI, peer loss, desync banner, `onStart` → {@link start}).
	 */
	wire(session: MatchSession<Config, Input>): void {
		// A rollback render may be a few frames ahead by design. The pulse hash and a pause sync
		// must name a state every peer can independently reconstruct, never that speculative tip.
		session.snapshot(() => {
			const confirmed = this.rollbackDriver?.confirmedState();
			return confirmed
				? { frame: confirmed.tick, state: confirmed }
				: { frame: this.game!.fullState!.tick, state: this.game!.fullState! };
		});
		// The host's frame, arriving as a whole state: a jump forwards or backwards, and the one
		// moment in the match where this machine's simulation is overwritten rather than advanced.
		session.onSync((_frame, state) => {
			// The host lands here too, on the state it just published — under rollback that is its
			// newest *confirmed* frame, several behind what it is rendering, so this is a real jump.
			// `afterJump` is owed either way: the session has replaced this machine's input timeline.
			if (state !== null) this.game!.restore(state as State);
			this.afterJump();
		});
		// Some deliberately minimal adapters (tests, spectator-like stubs) expose only the rest.
		session.configureRecovery?.({
			stateAt: (frame) => {
				if (this.rollbackDriver) {
					// The host compares against its *confirmed* state. A frame past this machine's
					// confirmed frontier may still hold a guess, and comparing a guess reads as a desync
					// and forces a match-wide resync for nothing — so decline until it is confirmed;
					// the checkpoint compare is held and asked again each frame.
					if (frame > this.rollbackDriver.confirmedFrame) return undefined;
					const retained = this.rollbackDriver.stateAt(frame);
					if (retained) return retained;
				}
				if (this.game?.fullState?.tick === frame) return this.game.fullState;
				return this.confirmedStates.get(frame);
			},
			// The boolean tells the session whether the input timeline survived — only the replay
			// path leaves it intact; every other outcome is a hard jump.
			recover: (checkpoint, reason) => {
				if (reason === 'recovery') {
					const recovered = this.rollbackDriver?.recoverFrom(checkpoint.frame, checkpoint.state as State);
					if (recovered) {
						// The driver still owns the corrected timeline. Presentation is refreshed at its
						// former tip without replaying one-shot effects from the repaired frames.
						this.hooks.onRecovered?.(recovered);
						return true;
					}
				}
				this.game!.restore(checkpoint.state as State);
				this.afterJump();
				return false;
			},
		});
		session.onStepMode((on) => this.applyStepMode(on));
		session.onStep((n) => this.grantSteps(n));
	}

	/** The host said go: frame 0 exists, and the clock starts now, not when the screen mounted. */
	start(): void {
		this.live = true;
		this.lastTime = 0;
	}

	/**
	 * One tick of the game's frame loop: run however many frames the wall clock owes.
	 *
	 * `sample` is called once per frame that is actually about to run, and returns every seat's
	 * local input (seats this machine does not drive may hold anything; only owned seats are read).
	 */
	advance(sample: () => readonly Input[]): MatchRunnerStep {
		const game = this.game;
		if (!game) return 'handshake';
		// History playback inspects a frozen local timeline. Until it is resumed no clock time or
		// controller input may silently replace the frame being inspected.
		if (this.historyPlayback) return 'inspecting';

		// The pulse rides on this loop rather than on a timer of its own, because a timer in a
		// background tab is throttled to a crawl and the pulse is what proves this machine is alive.
		// Before the `live` check on purpose: the handshake is exactly when a peer can vanish.
		this.session?.tick();

		// Nobody has said go yet: hold frame 0 rather than running ahead of everyone.
		if (this.session && !this.live) return 'handshake';

		if (this.session) {
			if (!this.rollbackDriver && this.session.rollbackFrames > 0) {
				const session = this.session;
				this.rollbackDriver = new RollbackDriver<State, Input>(
					session,
					game,
					session.seatCount,
					this.hooks.isCpuSeat ? (seat) => this.hooks.isCpuSeat!(seat) : (seat) => session.isCpuSeat(seat)
				);
				// The frame the driver starts from already ran, and was presented, on the lockstep path.
				this.presentedTo = Math.max(this.presentedTo, game.fullState!.tick);
			}
			this.rollbackDriver?.syncBudget();
		}

		// fixed-timestep accumulator, fed a de-jittered delta (see SNAP)
		const now = this.now();
		// The raw gap, before it is clamped — a clamped delta is exactly the evidence of a hitch.
		// Skipped on the tick `lastTime` was reset (a pause, a hard jump, the first tick), where the
		// gap is an artefact of the reset rather than a stutter.
		if (this.session && this.lastTime !== 0) this.observer.hitch?.(now - this.lastTime);
		if (this.lastTime === 0) this.lastTime = now;
		let dt = Math.min(MAX_TICK_SECONDS, (now - this.lastTime) / 1000);
		this.lastTime = now;
		const steps = Math.round(dt / this.step);
		if (steps >= 1 && Math.abs(dt - steps * this.step) < SNAP) dt = steps * this.step;
		// In step mode the clock hands out nothing — a granted step does. The accumulator is emptied
		// rather than left to fill, or turning stepping off would repay every second spent stopped
		// as a second of fast-forward.
		if (this.stepMode) this.acc = 0;
		else this.acc += dt + this.watchCatchUp() * this.step;

		while (this.stepMode ? this.stepCredit > 0 : this.acc >= this.step) {
			// Give a lead back, a frame at a time: this machine is running ahead of somebody and is
			// therefore the one holding no input buffer, so it is the one every late packet stalls.
			if (this.session?.holdFrame()) {
				this.acc -= this.step;
				continue;
			}
			const local = sample();
			let state: State;
			if (this.rollbackDriver) {
				// The predicting path: the driver samples, sends (still through the session) and
				// simulates in one call.
				const resimulated = this.rollbackDriver.stats.resimulatedFrames;
				const result = this.rollbackDriver.advance(local);
				const corrected = this.rollbackDriver.stats.resimulatedFrames - resimulated;
				if (corrected > 0) this.observer.rolledBack?.(corrected);
				this.observer.waiting?.(result === 'stall');
				if (result === 'stall') {
					// Input that arrived during the stall may have confirmed frames without ending it —
					// presented before the stall is reported, because a stall that has gone on too long
					// answers with a hard jump that replaces this timeline.
					if (this.commitPresentation(game.fullState!)) return 'finished';
					// A rollback stall is the tip running further ahead of the slowest seat than the
					// budget allows, so the row being waited for is the first unconfirmed one.
					this.noteStall(this.rollbackDriver.confirmedFrame);
					break;
				}
				state = result;
			} else {
				let inputs: readonly Input[] = local;
				if (this.session) {
					const frame = game.fullState!.tick;
					this.session.sendLocalInput(frame, local);
					// The one line that makes this a *shared* match: a frame nobody has all the inputs
					// for is a frame that has not happened yet, anywhere.
					if (!this.session.have(frame)) {
						this.noteStall(frame);
						break;
					}
					inputs = this.session.inputsFor(frame);
					this.session.forget(frame - 1);
				}
				state = game.processFrame(inputs);
			}
			// A granted step is spent only once the frame is really going to run — a step that was
			// waiting on somebody else's input must still be owed when it arrives.
			if (this.stepMode) {
				this.stepCredit--;
				this.observer.stepCredit?.(true, this.stepCredit);
			} else this.acc -= this.step;
			// A frame really ran, which is the only proof a stall is over.
			if (this.session) {
				this.observer.progress?.();
				this.session.noteProgress();
			}
			this.history?.record({ frame: state.tick, state, inputs: local });
			this.hooks.onFrame?.(state, local);
			if (this.commitPresentation(state)) return 'finished';
		}
		// Everyone keeps sending on their own clock, stalled or not — see `MatchSession.flush`.
		this.session?.flush();
		const maxCatchUp = this.step * MAX_STALL_CATCHUP_FRAMES;
		if (this.acc > maxCatchUp) this.acc = maxCatchUp;
		return 'running';
	}

	/** Extra frames this tick owes for a watcher that has fallen behind. */
	private watchCatchUp(): number {
		const { session } = this;
		if (!session || session.ownedSeats.length > 0) return 0;
		const behind = session.framesReady - session.inputDelay;
		if (behind < WATCH_BEHIND_FRAMES) return 0;
		return Math.min(MAX_WATCH_EXTRA_FRAMES, Math.ceil(behind / WATCH_FRAMES_PER_EXTRA));
	}

	/** Measure the wait (observer), and let the session break it if it never ends by itself. */
	private noteStall(frame: number): void {
		const session = this.session!;
		if (this.observer.stalling) this.observer.stalling(frame, session.waitingOn(frame));
		session.noteStalled(frame);
	}

	/**
	 * Present only once a frame is non-speculative. The game still draws the newest state, so
	 * movement stays responsive; only what a rollback cannot undo waits for the confirmed frontier.
	 *
	 * **Every confirmed frame, in order, exactly once.** One late packet can confirm several frames
	 * in a single step, and a frame's one-shot facts (a score, the match ending) live on that frame
	 * alone — handing over only the newest would silently skip them.
	 */
	private commitPresentation(state: State): boolean {
		const driver = this.rollbackDriver;
		if (!driver) return this.presentConfirmed(state);
		for (let frame = this.presentedTo + 1; frame <= driver.confirmedFrame; frame++) {
			const confirmed = driver.stateAt(frame);
			if (confirmed && this.presentConfirmed(confirmed)) return true;
		}
		return false;
	}

	private presentConfirmed(confirmed: State): boolean {
		this.presentedTo = confirmed.tick;
		// This frame will never be re-simulated, so its hash is a fact about the match rather than
		// about this machine's current guess — exactly what may be compared against another machine.
		this.session?.noteFrame(confirmed.tick, confirmed);
		this.rememberConfirmed(confirmed);
		return this.hooks.present(confirmed);
	}

	/** Keep the retained window at {@link CONFIRMED_KEPT} frames — see {@link confirmedStates}. */
	private rememberConfirmed(state: State): void {
		if (!this.session || this.confirmedStates.has(state.tick)) return;
		this.confirmedStates.set(state.tick, state);
		for (const frame of this.confirmedStates.keys()) {
			if (frame > state.tick - CONFIRMED_KEPT) break; // insertion order is frame order
			this.confirmedStates.delete(frame);
		}
	}

	//pause, peers=============================================================

	/** The game paused or resumed. A stopped match is not a stalled one, and a resumed one must not
	 *  repay the time it spent stopped. */
	pauseChanged(paused: boolean): void {
		this.observer.settled?.();
		if (!paused) this.lastTime = 0;
	}

	/** A machine is out: stop waiting for it in both gates — the session's and the driver's. */
	dropPeer(id: string): void {
		this.session?.dropPeer(id);
		this.rollbackDriver?.dropPeer(id);
	}

	//hard jumps================================================================

	/**
	 * Everything a hard jump has to put straight, wherever the jump came from. Then
	 * {@link MatchRunnerHooks.onJump} re-presents the state.
	 */
	afterJump(): void {
		const state = this.game!.fullState!;
		// Whatever this machine was waiting for, it is not waiting for it any more.
		this.observer.settled?.();
		this.session?.noteProgress();
		// Every retained frame describes a timeline this jump has just replaced. Comparing across the
		// jump would report a divergence the jump itself is the repair for.
		this.confirmedStates.clear();
		// The session has just discarded the input timeline under this state. The old driver owns
		// history and predictions for the old timeline; carrying it across would make its next
		// reconciliation restore the wrong world.
		this.rollbackDriver = undefined;
		this.presentedTo = state.tick;
		this.acc = 0;
		this.lastTime = 0;
		this.hooks.onJump?.(state);
	}

	/**
	 * The game replaced its own state by hand (a developer's state load). Online the host publishes
	 * it to everybody — the same hard jump a pause's resync performs.
	 *
	 * The caller checks first: only when {@link drivesFrames}, and never while the session is paused
	 * (a pause has a sync of its own in flight and must not have a second one fighting it).
	 */
	commitLoad(): void {
		const state = this.game!.fullState!;
		this.session?.publishLoad(state.tick, state);
		this.afterJump();
	}

	//step mode=================================================================
	//
	// Online, stepping is the host's: every machine obeys the same replicated message (see
	// `MatchSession`'s step-mode section), so a guest's request is ignored here.

	toggleStepMode(): void {
		if (!this.drivesFrames) return;
		if (this.session) {
			this.session.requestStepMode(!this.stepMode);
			return; // applied through the session's own callback, so host and guest take one path
		}
		this.applyStepMode(!this.stepMode);
	}

	/** Run exactly one more frame, turning step mode on if it was off. */
	stepOnce(): void {
		if (!this.drivesFrames) return;
		if (this.session) {
			this.session.requestStep(1);
			return;
		}
		if (!this.stepMode) this.applyStepMode(true);
		this.grantSteps(1);
	}

	private applyStepMode(on: boolean): void {
		this.stepMode = on;
		this.stepCredit = 0;
		this.acc = 0;
		this.lastTime = 0;
		this.observer.stepCredit?.(on, 0);
		this.hooks.onStepModeChange?.(on);
	}

	private grantSteps(n: number): void {
		this.stepCredit += n;
		this.observer.stepCredit?.(this.stepMode, this.stepCredit);
	}

	//local history=============================================================

	/** Step the displayed frame through {@link history}; the loop stops until {@link resumeFromHistory}. */
	moveInHistory(direction: -1 | 1): boolean {
		const record = direction < 0 ? this.history?.stepBack() : this.history?.stepForward();
		if (!record) return false;
		this.historyPlayback = true;
		this.game!.restore(record.state);
		this.afterJump();
		return true;
	}

	/**
	 * Abandon the inspected frame's old future and resume the ordinary loop from it. A branch
	 * operation, not a one-frame step.
	 */
	resumeFromHistory(): void {
		const frame = this.game!.fullState!.tick;
		this.history?.truncateAfter(frame);
		this.historyPlayback = false;
		this.stepMode = false;
		this.stepCredit = 0;
		this.acc = 0;
		this.lastTime = 0;
		this.observer.stepCredit?.(false, 0);
	}

	/** The match is over for this machine: dispose the session (its transport subscription and
	 *  timers) and drop every retained timeline. */
	dispose(): void {
		this.session?.dispose();
		this.session = undefined;
		this.rollbackDriver = undefined;
		this.confirmedStates.clear();
	}
}
