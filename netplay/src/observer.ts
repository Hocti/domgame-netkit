// What the match layer tells a watcher, and the only direction that is safe.
//
// A game's developer tooling — a packet view, an anomaly log, a tuning panel — wants to see what
// the running match is doing. The match must never learn that such a tool exists, let alone wait
// on it, so every hook here is optional, fire-and-forget, and called with plain values. A session
// or runner built without an observer behaves identically; it is merely silent.
//
// One interface for both halves (`MatchSession` and `MatchRunner`) because the tooling that wants
// one wants the other: a stall is measured by the runner and explained by the session.
import type { CheckpointReason } from '@domgame-netkit/framesync';
import type { MatchConfigShape } from './matchGame.js';
import type { MatchSession, PeerLostReason } from './matchSession.js';

/** One input packet, decoded far enough to read. Built only when an observer asks for it. */
export type MatchPacketInfo = {
	/** `performance.now()` when it went out or came in. */
	at: number;
	/** Who sent it: `'me'` for the outgoing one, `'<origin> via <carrier>'` for a gossiped one. */
	from: string;
	/** The newest frame it carries. */
	frame: number;
	/** How many frames of redundancy are in it. */
	frames: number;
	/** Which seats it speaks for. A slot the sender does not own is `-1`. */
	slots: number[];
	/** The head frame's inputs, one line per slot, already formatted (`MatchGame.describeInput`). */
	inputs: string[];
	bytes: number;
};

/** The tuning every machine runs on, as the host last published it. */
export type MatchTuningInfo = {
	inputDelay: number;
	rollbackFrames: number;
	/** The frame it takes (or took) effect on. */
	effectiveAt: number;
	/** The pulse's sequence number. */
	seq: number;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- an observer watches any game
type AnySession = MatchSession<MatchConfigShape, any>;

export interface MatchObserver {
	//session lifecycle
	/** A session was constructed with this observer — the last thing its constructor does. */
	attached?(session: AnySession): void;
	/** That session was disposed — the last thing `dispose` does. */
	disposed?(session: AnySession): void;

	//the wire
	packetSent?(packet: MatchPacketInfo): void;
	packetReceived?(packet: MatchPacketInfo): void;

	//the pulse
	/** A pulse agreed on new numbers — before they take effect, not after. */
	tuning?(tuning: MatchTuningInfo): void;
	/** Proof of life from a peer, at the session clock's time. */
	peerActivity?(id: string, at: number): void;
	/** A machine is out of the match. `gone` is every machine ruled out so far, this one included. */
	peerLost?(id: string, why: PeerLostReason, gone: readonly string[]): void;

	//the frame
	/** This machine sampled for `frame`. `advantage` is its smoothed lead in frames; `held` the
	 *  frames it has given back so far — see `MatchSession.holdFrame`. */
	frame?(frame: number, advantage: number, held: number): void;
	/** A frame was held to give a lead back; `held` is the running total. */
	frameHeld?(held: number): void;
	/** Is the loop waiting for somebody's input right now? Asked every frame. */
	waiting?(waiting: boolean): void;
	/** Step mode was turned on or off (replicated from the host). */
	stepMode?(on: boolean): void;

	//faults — every one of these is something going wrong
	/** The pulse's state hash disagreed with the host's. */
	pulseMismatch?(frame: number, mine: number, theirs: number): void;
	/** A periodic checkpoint disagreed with this machine's state at the same frame. */
	checkpointMismatch?(frame: number, mine: number, theirs: number): void;
	/** A checkpoint this machine would not even accept. Without this hook it is `console.warn`ed. */
	checkpointRejected?(reason: string): void;
	/** A peer's per-frame history digest first differed at `frame`. */
	historyMismatch?(peer: string, frame: number, mine: number, theirs: number): void;
	/** …and that peer agrees again. */
	historyRejoined?(peer: string, frame: number): void;
	/** A guest could not apply the host's pause sync. Without this hook it is `console.warn`ed. */
	pauseSyncRefused?(frame: number, result: string): void;
	/** A recovery checkpoint was applied; `discarded` is how many frames this machine lost. */
	recovered?(frame: number, discarded: number, replayed: boolean): void;
	/** A hard timeline change that was *asked* for: a pause sync, a load, a migration. */
	jumped?(reason: CheckpointReason, frame: number): void;
	/** The host forced every machine onto one confirmed frame. */
	resynced?(why: string, frame: number): void;
	/** A stall went stuck. The report is everything this machine could see; printed before the
	 *  resync that repairs it, because the repair destroys the evidence. */
	stuck?(report: string): void;

	//the runner (MatchRunner)
	/** The runner was not called for `ms` — this machine's own stutter, not the wire's. Reported
	 *  for every gap, small or large; deciding what counts as a hitch is the observer's job. */
	hitch?(ms: number): void;
	/** The loop wanted `frame` and could not have it; `waitingOn` says whose input is missing.
	 *  Called every stalled frame. */
	stalling?(frame: number, waitingOn: string): void;
	/** A frame really ran — the only proof a stall is over. */
	progress?(): void;
	/** The match stopped for a reason of its own (a pause, a jump): an open stall is not one. */
	settled?(): void;
	/** A wrong guess was corrected: `frames` frames were re-simulated before this one ran. */
	rolledBack?(frames: number): void;
	/** Step mode and the frames still owed by it, whenever either changes in the runner. */
	stepCredit?(on: boolean, credit: number): void;
}
