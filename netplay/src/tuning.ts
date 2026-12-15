// Every number the match protocol runs on, in one place. **tuning** marks the ones worth moving.
//
// Most are wire-level facts that every machine must agree on (the pulse period, the redundancy,
// the history-digest window) and so are constants of the protocol rather than options of one
// session: two builds that differ here are two protocols. The live input delay and prediction
// window start from {@link INPUT_DELAY} / {@link ROLLBACK_FRAMES} and are then moved by the host's
// pulse — see `MatchSession`'s pulse section.
import { delayFirstTuning } from '@domgame-netkit/framesync';

/**
 * Frames between sampling a controller and the frame it applies to. **tuning**
 *
 * The whole cost of lockstep, paid up front and evenly: with a delay of 3, a peer's input for
 * frame F left their machine at frame F−3, so a link under ~50 ms never stalls anybody. Lower is
 * crisper and stalls more often; rollback is what lets it go to zero.
 *
 * This is the value a match *starts* on. The live one is `MatchSession.inputDelay`, which
 * the host may move mid-match — see the pulse section.
 */
export const INPUT_DELAY = 3;

/**
 * How many frames of prediction the rollback engine is allowed. **tuning**
 *
 * Zero means "no prediction": delay-based lockstep. A game's `RollbackDriver` is armed the first
 * frame the pulse raises it above zero — the pulse is *how* a number like this one is allowed to
 * change mid-match.
 */
export const ROLLBACK_FRAMES = 0;

/**
 * How often the host republishes the tuning — and therefore how often every machine proves it is
 * still there. **tuning**
 */
export const PULSE_MS = 5000;

/**
 * Frames of notice a tuning change is given before it takes effect.
 *
 * One second at 60 Hz: comfortably longer than any plausible input delay, so nobody is asked to
 * change the schedule for a frame they have already sampled for, and short enough that a change
 * made by hand in the dev panel is visible while you are still looking at it.
 */
export const PULSE_LEAD = 60;

/**
 * Silence that means a machine is gone.
 *
 * Two missed pulses plus a margin. Deliberately **not** built out of input packets: a peer whose
 * tab is frozen stops sending input *and* stops simulating, which is indistinguishable from a peer
 * that is merely stalled waiting for somebody else — which is why the match used to sit there
 * forever with one player not moving. A heartbeat on the reliable channel is a different claim
 * ("this machine is running") and is the one that can be timed out.
 */
export const PEER_TIMEOUT_MS = PULSE_MS * 2 + 2000;

/** How often each machine measures every other one, on the reliable channel. **tuning** */
export const PROBE_MS = 1000;

/** How long a machine may be silent before players are told: two probes, and every input packet. */
export const INTERRUPTED_MS = 2000;

/**
 * A stall with a seated machine silent for this long is waiting for that machine's network. A
 * resync would not reach it, and would cost everybody a jump over rows that are only late.
 */
export const STALL_SILENT_MS = 1000;

/**
 * The same question, asked far more patiently, before the match is `running` — see
 * `MatchSession.checkLiveness`.
 *
 * A peer that has not acked yet has never sent a beat at all (it has no session, sometimes no
 * screen, to send one from), so "silent" is the normal state of a peer that is merely still
 * loading — a Pixi renderer, a backgrounded tab a browser has throttled or fully frozen, a slow
 * disk. None of that is "gone", and {@link PEER_TIMEOUT_MS}'s ~12 s — sized for a *running* match,
 * where every machine already has a pulse to answer — was being reached routinely and starting
 * the match without a player who was still on their way in. A machine that actually left is caught
 * immediately and separately, by the room's own membership diff (the game watching members), so
 * this timeout's only remaining job pre-`running` is a peer that is connected but not yet
 * answering — which can afford to wait.
 */
export const HANDSHAKE_TIMEOUT_MS = 60000;

/**
 * How often the host says its pause sync again while somebody has still not acked it.
 *
 * A pause is the one exchange in this file with no clock behind it — every machine has stopped
 * simulating, so the frame loop that drives everything else has stopped too. One dropped `sync`,
 * or one that lands on a machine a beat before it adopts this host, used to leave every player
 * looking at a Resume button that said "Synchronising players…" for the rest of the match.
 */
export const PAUSE_SYNC_RETRY_MS = 1500;

/**
 * Never force the match onto one frame more often than this. **tuning**
 *
 * A resync is a hard jump, and a hard jump that keeps happening is worse than the stall it is
 * repairing: every machine loses its buffered inputs and pays another visible hitch. Five seconds
 * is long enough that a repair which did not work shows up in the log as a *series* of resyncs,
 * which is the evidence that the fault is not one lost packet, and short enough that a match which
 * really is stuck is moving again before a player has decided the game has crashed.
 */
export const RESYNC_COOLDOWN_MS = 5000;

/**
 * How many frames of input each packet repeats. **tuning**
 *
 * A datagram transport gets 8 — three consecutive losses at 60 Hz is a link that has already
 * failed, and the frames are two bytes each. A transport that is really TCP gets 2, because it
 * retransmits by itself and the redundancy would only make the head-of-line stall longer.
 */
export const REDUNDANCY_UDP = 8;
export const REDUNDANCY_TCP = 2;

/**
 * Default ceiling for {@link autoTuning}'s two numbers — {@link REDUNDANCY_UDP}, the one other number
 * already bounding how many frames of history the protocol keeps, so this reads it rather than
 * repeating it.
 */
export const MAX_TUNING_FRAMES = REDUNDANCY_UDP;

/**
 * How many frames of this machine's own recent history ride on every input packet, as a two-byte
 * hash each. **tuning**
 *
 * The same eight frames the packet already repeats its *inputs* for, which is the point: a receiver
 * that can repair a dropped input from this packet can check the same span of history with it, and
 * the two windows staying equal means one number describes both. Twenty extra bytes.
 */
export const HISTORY_DIGEST_FRAMES = REDUNDANCY_UDP;

/**
 * How many frame hashes to keep. Comfortably more than {@link HISTORY_DIGEST_FRAMES} so that a peer
 * running the legal `inputDelay` frames behind this one still overlaps the window it is sent.
 */
export const HISTORY_KEPT_FRAMES = 64;

//frame-advantage regulation=====================================================
//
// **Nothing in lockstep makes two machines run the same frame at the same moment, and by default
// they do not.** A machine may simulate frame F as soon as it holds everybody's input for F, and
// with an input delay of `d` a peer's input for F left their machine when they were on F−d. So one
// machine is allowed to sit up to `d` frames ahead of another, indefinitely, and which one that is
// is decided by nothing more principled than whose frame loop happened to get scheduled first.
//
// That is not a desync — every machine still computes the identical frame F from the identical
// inputs — and at 60 Hz a three-frame offset is 50 ms of wall clock nobody can see. It is still
// worth removing, for a reason that is not cosmetic: **the machine that is ahead is holding no
// buffer at all.** It is by definition sitting at the edge of what has arrived, so every packet
// that is a millisecond late stalls it, while the machine behind has the entire cushion the input
// delay was supposed to split between them and never stalls at all. Evening the two out gives each
// of them half the margin instead of one of them all of it.
//
// **The measurement is the hard part, and it is already on the wire.** "My frame minus the newest
// frame I have heard about from you" over-reports this machine's lead by exactly the transit time,
// which on a real link is most of the number. But the relay envelope carries the sender's *whole*
// watermark row — their head *and* their view of ours — so both machines' inflated estimates are
// available on both machines, and they are inflated by the same amount in opposite directions.
// Half their difference is the true skew, with transit cancelled out; this is GGPO's `timesync` and
// it is the reason no new field had to be added to the packet.

/**
 * Frames of lead worth correcting. **tuning**
 *
 * One, because the lead that matters is small. A machine riding the edge of what has arrived is
 * held there by its own stalls at about `delay − transit` frames — under two on any link the delay
 * is sized for — so a threshold of two never fired in exactly the case it exists for: measured on
 * a 40 ms link at delay 4, the leading machine waited on 96 % of its frames and the other on none;
 * at one it waits on under 2 %. Under rollback the same lead decides who does the predicting, and
 * at two the leading machine re-simulated every correction while its peer re-simulated nothing.
 * Lower than one and the estimate's own noise starts trading holds back and forth on a jittery link.
 */
export const HOLD_THRESHOLD = 1;

/**
 * Frames between two corrections. One frame of pause every third of a second is well under what a
 * player perceives, and still closes a full input-delay's worth of lead within a couple of seconds.
 */
export const HOLD_INTERVAL = 20;

/** How fast the skew estimate follows the samples — slow, because a single sample is mostly jitter. */
export const SKEW_SMOOTHING = 0.1;

/**
 * Ceiling for both tuning numbers as far as a *player-facing* control is concerned (a host's
 * tuning sliders and the pulse's auto-tuner alike) — deliberately separate from
 * {@link MAX_TUNING_FRAMES}, which has no reason to move just because a UI wants a rounder number.
 */
export const UI_MAX_TUNING_FRAMES = 30;

/**
 * The auto-tuner's algorithm — a pure function of one peer's round-trip statistics, so it can be
 * tested against synthetic RTT/jitter samples without a wired-up match. See
 * `MatchSession.setAutoTuning` for where it is actually driven from.
 *
 * `srttMs`/`rttvarMs` are that peer's smoothed round-trip time and its variance (Jacobson-Karels —
 * the same smoothing TCP itself uses, and this file already calls the reliable channel "TCP"
 * informally, so this is a continuation of that idea rather than a new one). Callers pass the
 * *worst* peer's numbers, not an average of everyone's: the match already waits for the slowest
 * link (every frame is held until every peer's input has arrived), so the tuning should be sized
 * for that link, not a link nobody is actually as slow as.
 */
export function autoTuning(
	srttMs: number,
	rttvarMs: number,
	max: number = MAX_TUNING_FRAMES,
	frameMs: number = 1000 / 60
): { delayFrame: number; rollbackFrames: number } {
	const tuning = delayFirstTuning(srttMs, rttvarMs, frameMs, max);
	return { delayFrame: tuning.delayFrames, rollbackFrames: tuning.rollbackFrames };
}

/**
 * A stall this long is not the wire being late — it is the match being stuck. **tuning**
 *
 * Well past anything the input delay, a dropped packet or a GC pause can produce at 60 Hz: a
 * second and a half is 90 frames of nobody moving, which no healthy link ever costs. Reaching it
 * is what triggers the stuck report and the forced resync that follows it
 * (`MatchSession.noteStalled`).
 */
export const STALL_STUCK_MS = 1500;
