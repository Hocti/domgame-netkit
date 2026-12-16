// The online match itself: the start handshake, and then nothing but input, forever.
//
// Everything before it — rooms, seats, rules, characters, the venue — is replicated *lobby state*,
// a key/value bag that arrives whenever it arrives. A match is the opposite kind of thing: every
// machine must run the identical simulation from the identical first frame, and there is no
// "eventually" about it.
//
// **The start is a three-step handshake, all of it reliable (TCP, or Steam's reliable channel).**
// Anything less does not survive one dropped packet at the worst possible moment:
//
//  1. **`init`, host → everyone.** The whole match in one message: the seed, the rules, the seat
//     list, the venue. Not "everyone rebuilds it from room data" — two peers that each derive a
//     seed, or read room data one write apart, are already playing different matches. There is one
//     author of the initial state and it is the host.
//  2. **`ready`, everyone → host.** Sent *after* that peer has actually built the game and put its
//     view on screen. This is the step that cannot be replaced by a timer: a machine still loading
//     is a machine that will start its clock late and spend the match a dozen frames behind.
//  3. **`start`, host → everyone.** Only once every seat's machine has acked. Now frame 0 exists.
//
// **After that, the only thing that ever goes out is input** — `MatchChannel.input`, unreliable,
// asked for as a datagram on the transports that have one (Steam, WebRTC) and quietly sent
// reliably on the ones that do not (the dev server, any plain WebSocket — `MatchLink.unreliableOk`
// says which, and a game may turn datagrams off by saying false). A datagram is never
// retransmitted: each packet carries the last few frames again, so a drop is repaired by the
// packet already on its way rather than by a round trip nobody can afford.
//
// **And the same input always goes reliably too.** With datagrams on, every row is also sent once
// on the reliable channel (`sendReliable`), so a row every datagram lost still arrives — late,
// but certainly. Whichever copy lands first is the row; a prediction it contradicts is rolled
// back and re-simulated from it, exactly as for a datagram that was merely late.
//
// **What this is not: rollback.** Frame F is simulated when every peer's input for F has arrived,
// and until then the match waits. That is delay-based lockstep — correct, synchronised, and
// exactly as laggy as the worst link. `RollbackDriver` (`rollbackDriver.ts`) replaces the waiting
// with prediction, and it plugs in *here*: {@link MatchSession.have} and
// {@link MatchSession.inputsFor} are the two questions an engine with prediction answers
// differently, and nothing outside this file asks anything else.
//
// **Game-agnostic.** Everything game-specific — frame length, idle input, the wire codecs, the
// state hash — arrives as a `MatchGame` (`matchGame.ts`); everything a developer tool wants to see
// leaves through an optional `MatchObserver` (`observer.ts`). This file holds no global state.
//
// **And one thing that is neither input nor handshake: the pulse.** Every {@link PULSE_MS} the
// host republishes the tuning every machine runs on — see the *pulse* section below. It is the
// answer to two questions at once, which is why it is one message rather than two: what the
// numbers are, and who is still there.
import {
	StartBarrier,
	CheckpointSession,
	decodeInputPacket,
	decodeInputRelay,
	encodeInputPacket,
	encodeInputRelay,
	inputPacketHeaderBytes,
	inputRedundancy,
	inputRelayHeaderBytes,
	PulseSession,
	systemSessionClock,
	type SessionClock,
	type CheckpointReason,
	type ConfirmedCheckpoint,
} from '@domgame-netkit/framesync';
import { MatchChannel, type MatchLink } from './link.js';
import { describeMatchInput, type MatchConfigShape, type MatchGame } from './matchGame.js';
import type { MatchObserver, MatchPacketInfo } from './observer.js';
import {
	HANDSHAKE_TIMEOUT_MS,
	HISTORY_DIGEST_FRAMES,
	HISTORY_KEPT_FRAMES,
	HOLD_INTERVAL,
	HOLD_THRESHOLD,
	INPUT_DELAY,
	INTERRUPTED_MS,
	PAUSE_SYNC_RETRY_MS,
	PEER_TIMEOUT_MS,
	PROBE_MS,
	PULSE_LEAD,
	PULSE_MS,
	REDUNDANCY_TCP,
	REDUNDANCY_UDP,
	RESYNC_COOLDOWN_MS,
	ROLLBACK_FRAMES,
	SKEW_SMOOTHING,
	STALL_SILENT_MS,
	STALL_STUCK_MS,
	UI_MAX_TUNING_FRAMES,
} from './tuning.js';

const CH_INPUT = MatchChannel.input;
const CH_CONTROL = MatchChannel.control;
const CH_BULK = MatchChannel.bulk;

/** Own samples kept behind the oldest one still being repeated — see `MatchSession.encode`. */
const SENT_SLACK_FRAMES = 32;
/** Ten minutes at 60 Hz. No peer gets that far ahead by playing, so a packet that says so is wrong. */
const MAX_ROWS_AHEAD = 36_000;

/** "I have stopped, at my frame `f`." Anyone may send it; see {@link MatchSession.requestPause}. */
type PauseMsg = { t: 'p'; f: number };
/** Host → all: pause on the embedded, validated confirmed checkpoint. */
type SyncMsg = { t: 'y'; f: number; by: string; cp: number[] };
/** → host: I am at frame `f` and my state is the one you sent. */
type SyncAckMsg = { t: 'a'; f: number };
/** Host → all: everyone acked; the match is one match again and resume is unlocked. */
type SyncedMsg = { t: 'g' };
/** Pauser or host → all: go. */
type ResumeMsg = { t: 'u' };
/** Host → all: the match does / does not advance by itself any more (step mode). */
type StepModeMsg = { t: 'm'; on: boolean };
/** Host → all: run `n` more frames, then stop again (a step). */
type StepMsg = { t: 'e'; n: number };
/** Anyone → all: I am out of this match — see {@link MatchSession.declareLeaving}. */
type LeftMsg = { t: 'l' };
/**
 * → host: I have been stuck this long and cannot get out — see {@link MatchSession.requestResync}.
 *
 * `'z'` rather than the obvious `'r'`: **`{t:'r'}` is already the start barrier's ready ack**
 * (`framesync`'s `StartBarrierMessage`), and `MatchSession.receive` offers every control packet to
 * the barrier first — so an `'r'` here would be decoded as a ready, swallowed, and never reach the
 * host as a request at all. The channel is shared by four protocols; the letters are one namespace.
 */
type ResyncMsg = { t: 'z'; why: string };
type ControlMsg = PauseMsg | SyncMsg | SyncAckMsg | SyncedMsg | ResumeMsg | StepModeMsg | StepMsg | LeftMsg | ResyncMsg;

/**
 * Why a machine is out of the match: it said so on its way out ({@link MatchSession.declareLeaving}),
 * or it stopped answering the pulse and was ruled gone.
 */
export type PeerLostReason = 'left' | 'timeout';

/** How one other machine is doing right now — for a connection indicator. See {@link MatchSession.peerStats}. */
export type PeerStats = {
	/** Smoothed round trip, once measured. */
	pingMs?: number;
	/** Not heard for {@link INTERRUPTED_MS} or more. */
	interrupted: boolean;
	silentMs: number;
	/** At this much silence the machine is ruled out of the match. */
	timeoutMs: number;
	/** Frames this machine runs ahead of it, smoothed; negative when behind. */
	framesAhead: number;
	/** This machine's input rows it has not acknowledged. */
	framesUnacked: number;
};

/** What every machine knows about the pause it is sitting in — see {@link MatchSession.pause}. */
export type PauseInfo = {
	/** Peer id of whoever asked. One answer everywhere: the host's `sync` settles a tie. */
	by: string;
	/** The frame that peer was on when they asked. */
	frame: number;
	/** Did this machine ask? Only the pauser and the host may resume. */
	self: boolean;
	/** The frame every machine has been forced onto, or −1 until the host's state has landed. */
	syncedAt: number;
	/** Every machine has confirmed it is holding the host's state. Until then, nobody may resume. */
	ready: boolean;
};

export type SessionStage =
	/** Waiting for the host's `init` (the host itself is never here). */
	| 'init'
	/** Have the match, view is up, ack sent — waiting for the host to say go. */
	| 'ready'
	/** Frame 0 onwards. */
	| 'running';

export type MatchSessionOpts<Config extends MatchConfigShape, Input> = {
	/**
	 * The game being carried — frame length, idle input, wire codecs. Everything game-specific the
	 * session needs comes through here; see `matchGame.ts`.
	 */
	game: MatchGame<Config, Input>;
	link: MatchLink;
	isHost: boolean;
	/**
	 * Every machine in the frozen roster, this one included. The host waits for an ack from each;
	 * a guest uses it for nothing but the host's id.
	 */
	peerIds: readonly string[];
	hostId: string;
	/**
	 * Who drives each entry of `config.players`, by peer id — `null` for a CPU seat, whose
	 * input never travels at all (the simulation drives it from state, off the shared seed).
	 * Parallel to the players array and in the same order on every machine, which is what makes a
	 * slot index a thing two peers can name to each other.
	 */
	owners: readonly (string | null)[];
	/**
	 * This machine's own `matchConfigFrom` result. On the host it is the match. On a guest it is
	 * consulted for exactly one field — see {@link MatchSession.adopt}.
	 */
	config: Config;
	clock?: SessionClock;
	initialTuning?: { inputDelay: number; rollbackFrames: number };
	/**
	 * Which knobs the host's auto-tuner drives from the start. Default: the delay is automatic and
	 * the prediction stays where `initialTuning` put it. Ignored on a guest.
	 */
	autoTuning?: { delay?: boolean; rollback?: boolean };
	term?: () => number;
	/**
	 * How long a machine may be silent in a running match before it is out of it. Default
	 * {@link PEER_TIMEOUT_MS}. Longer where the transport gets a player back after an outage
	 * (`P2pLobby`'s `resumeMs`), and the same on every machine.
	 */
	peerTimeoutMs?: number;
	/** Optional developer tooling — see `observer.ts`. The session behaves identically without. */
	observer?: MatchObserver;
};

/**
 * A frame's state as text — truncated, because the point of printing it is comparing two machines'
 * states by eye, and an untruncated game state can be several thousand characters that no console
 * keeps.
 */
function safeJson(state: unknown, max = 1200): string {
	let text: string;
	try {
		text = JSON.stringify(state) ?? String(state);
	} catch {
		return '<not serialisable>';
	}
	return text.length > max ? `${text.slice(0, max)}… (${text.length} chars)` : text;
}

/**
 * A fresh match seed, for a host whose config arrived without one. Not part of any simulation:
 * the host authors it once and every guest adopts it from `init` (never rolls its own), so all it
 * has to be is different from the last match's.
 */
function freshSeed(): string {
	return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

export class MatchSession<Config extends MatchConfigShape = MatchConfigShape, Input = unknown> {
	/** The game this session carries — see `matchGame.ts`. */
	readonly game: MatchGame<Config, Input>;
	private readonly link: MatchLink;
	private readonly observer: MatchObserver;
	/** Frames given back by {@link holdFrame} so far — the observer's `held` number. */
	private heldFrames = 0;
	private isHost: boolean;
	private hostId: string;
	private termValue: number;
	private readonly peerIds: string[];
	private readonly owners: (string | null)[];
	private readonly peerIndex: number;
	/** Newest row held *contiguously* for each peer's seats, by peer index. Sent on every packet,
	 *  where it is an acknowledgement: the sender repeats everything past it. */
	private readonly watermarks: number[];
	/** Newest head row heard from each peer, gaps or not — how far that machine has got. */
	private readonly heads: number[];
	/** Each peer's own watermark row, as last heard: `ackMatrix[p][q]` is what `p` holds of `q`. */
	private readonly ackMatrix: number[][];
	private readonly relayedHead = new Map<number, number>();
	/** Seat indices by peer index. */
	private readonly slotsByPeer: number[][];
	/**
	 * Which re-founded input timeline this machine is on. Authored by the host with every hard jump
	 * and adopted from its checkpoint; a datagram naming another one is from before a jump and is
	 * dropped — see `InputRelayEnvelope.timeline`.
	 */
	private timeline = 0;
	/** This machine's own samples by row, kept until every peer has acknowledged them: the rows a
	 *  packet repeats. Separate from {@link frames}, which forgets a row as soon as it is simulated. */
	private readonly sent = new Map<number, Input[]>();
	/** The first row this machine sampled on this timeline. Rows before it are idle by agreement
	 *  and are never put on the wire. */
	private sentFrom: number;
	/** Rows before this have been simulated and forgotten; one arriving late is refused. */
	private floor = 0;
	/** The newest of this machine's rows that has actually gone out. Several frames can run in one
	 *  tick and only the newest packet is flushed, so "sampled" is not "sent". */
	private wiredTo: number;
	private readonly clock: SessionClock;
	private readonly barrier: StartBarrier<Config>;
	private readonly pulse: PulseSession<unknown>;
	private readonly checkpoints: CheckpointSession<unknown>;
	private lastCheckpointFrame = -1;
	/** This machine's own view of the roster — the source of its controller indices. */
	private readonly localConfig: Config;
	/** The newest input packet, kept so a stalled machine can keep repeating it — see {@link flush}. */
	private packet: Uint8Array | null = null;
	/** Something a packet reports (an acknowledgement, a peer's) has moved since {@link packet} was built. */
	private packetStale = false;
	/** Peers that left mid-match; their slots stop being waited for — see {@link dropPeer}. */
	private readonly gone = new Set<string>();

	/**
	 * Input by row, then by slot. **Row `f` is what turns state `f` into state `f + 1`** — the
	 * lockstep loop reads it while the game is on frame `f`, and `RollbackDriver` hands it to its
	 * engine as frame `f + 1`. Sparse in both directions: a row appears when its first packet
	 * lands, and a slot appears when its owner's does.
	 */
	private readonly frames = new Map<number, (Input | undefined)[]>();
	/** The slots this machine fills, i.e. the indices of its own seats. */
	private readonly localSlots: number[];
	/** The newest frame this machine has sampled and sent. */
	private sentTo = -1;
	/** The newest of this machine's rows already sent on the reliable channel — see {@link sendReliable}. */
	private reliableTo = -1;
	/** The frame the simulation is on, as of the last `sendLocalInput` — the only thing this file
	 *  knows about where the game actually is, and enough to size a hard jump for the log. */
	private liveFrame = -1;
	/** Last input seen from each slot, so a peer that vanishes leaves a moving seat, not a stall. */
	private readonly lastSeen = new Map<number, Input>();
	/** This machine's own confirmed history, as the two-byte hashes that go out on every packet —
	 *  see {@link noteFrame} and `InputRelayEnvelope.digest`. */
	private readonly frameHashes = new Map<number, number>();
	/** Newest frame in {@link frameHashes}. */
	private digestHead = -1;
	/** Peers currently known to be running a different simulation, so one divergence is reported
	 *  once rather than sixty times a second for the rest of the match. */
	private readonly diverged = new Set<string>();
	/** Smoothed frames of lead over each peer, by peer index — see the regulation section above. */
	private readonly skew: number[] = [];
	/** Frames since the last correction, so one is never taken twice in a row. */
	private sinceHold = 0;

	private offMessage: () => void;

	/** The pause everyone is sitting in, or null while the match is running. */
	private _pause: PauseInfo | null = null;
	/** Host only: who has confirmed the resync — the same shape as {@link acked}, and as deliberate. */
	private readonly synced = new Set<string>();
	/** Host only: cancels {@link armPauseRetry}'s timer, or undefined when no sync is outstanding. */
	private pauseRetry?: () => void;
	private onPauseCb?: (info: PauseInfo | null) => void;
	private onSyncCb?: (frame: number, state: unknown) => void;
	private snapshotFn?: () => { frame: number; state: unknown };

	/** Which frame the loop is currently refusing to run, or −1 while the match is moving. The
	 *  frame, not a flag: a stall that moves on to the next frame is a *new* stall rather than a
	 *  longer one, and only the second kind is a match that has stopped. */
	private stalledFrame = -1;
	/** When that frame first went unsatisfied. Meaningless while {@link stalledFrame} is −1. */
	private stalledSince = 0;
	/** When the last forced resync went out, host or guest — {@link RESYNC_COOLDOWN_MS}. */
	private lastResyncAt = Number.NEGATIVE_INFINITY;
	/** A retained frame's state, as `configureRecovery` supplies it — the stuck report reads the
	 *  frames either side of the one it could not run through this. */
	private stateAtFn?: (frame: number) => unknown;

	private onPeerLostCb?: (id: string, wasHost: boolean, why: PeerLostReason) => void;
	private onConnectionCb?: (id: string, state: 'interrupted' | 'resumed') => void;
	private onDesyncCb?: (frame: number, mine: number, theirs: number) => void;
	private onTuningCb?: (inputDelay: number, rollbackFrames: number) => void;

	//step mode — host-driven, replicated, and off unless a developer turned it on
	private _stepMode = false;
	private onStepModeCb?: (on: boolean) => void;
	private onStepCb?: (n: number) => void;

	constructor(opts: MatchSessionOpts<Config, Input>) {
		this.game = opts.game;
		this.link = opts.link;
		this.observer = opts.observer ?? {};
		this.isHost = opts.isHost;
		this.hostId = opts.hostId;
		this.termValue = opts.term?.() ?? 0;
		this.clock = opts.clock ?? systemSessionClock;
		this.peerIds = [...opts.peerIds];
		this.owners = [...opts.owners];
		this.peerIndex = Math.max(0, this.peerIds.indexOf(this.link.selfId));
		this.slotsByPeer = this.peerIds.map((id) => this.owners.flatMap((owner, seat) => (owner === id ? [seat] : [])));
		this.localConfig = opts.config;
		// **The seed is the first thing that has to be true.** A simulation that falls back to a
		// random seed for a config without one is right for a local match and a silent desync here —
		// every machine would roll its own and play a different first frame. The host is the one
		// author of it (the game's start code stamps it); stamping it again here is belt and braces
		// on the one field nothing downstream can check.
		const hostConfig = opts.isHost ? { ...opts.config, seed: opts.config.seed || freshSeed() } : undefined;
		this.barrier = new StartBarrier({
			port: {
				selfId: this.link.selfId,
				send: (to, data) => this.link.send(to, CH_CONTROL, data, true),
			},
			isHost: opts.isHost,
			hostId: opts.hostId,
			peerIds: opts.peerIds,
			config: hostConfig,
			codec: opts.game.configCodec,
			adopt: (config) => this.adopt(config),
			clock: opts.clock,
		});
		this.pulse = new PulseSession({
			port: {
				selfId: this.link.selfId,
				send: (to, data) => this.link.send(to, CH_CONTROL, data, true),
			},
			isHost: opts.isHost,
			hostId: opts.hostId,
			peerIds: opts.peerIds,
			tunedPeerIds: opts.peerIds.filter((id) => this.owners.includes(id)),
			stage: () => this.barrier.stage,
			hashState: (state) => this.game.hashState(state),
			initialTuning: {
				delayFrames: opts.initialTuning?.inputDelay ?? INPUT_DELAY,
				rollbackFrames: opts.initialTuning?.rollbackFrames ?? ROLLBACK_FRAMES,
			},
			frameDurationMs: opts.game.frameMs,
			clock: opts.clock,
			pulseMs: PULSE_MS,
			probeMs: PROBE_MS,
			interruptedMs: INTERRUPTED_MS,
			pulseLeadFrames: PULSE_LEAD,
			peerTimeoutMs: opts.peerTimeoutMs ?? PEER_TIMEOUT_MS,
			handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
			maxTuningFrames: UI_MAX_TUNING_FRAMES,
		});
		this.pulse.onTuning((tuning) => {
			this.observer.tuning?.({
				inputDelay: tuning.delayFrames,
				rollbackFrames: tuning.rollbackFrames,
				effectiveAt: tuning.effectiveFrame,
				seq: tuning.sequence,
			});
			this.onTuningCb?.(tuning.delayFrames, tuning.rollbackFrames);
		});
		this.pulse.setAutoTuning({ delay: true, ...opts.autoTuning });
		this.pulse.onActivity((id, at) => this.observer.peerActivity?.(id, at));
		this.pulse.onContact((id, inContact) => this.onConnectionCb?.(id, inContact ? 'resumed' : 'interrupted'));
		this.pulse.onPeerLost((id) => this.declareGone(id));
		this.pulse.onHashMismatch((frame, mine, theirs) => {
			this.observer.pulseMismatch?.(frame, mine, theirs);
			this.onDesyncCb?.(frame, mine, theirs);
		});
		this.checkpoints = new CheckpointSession({
			port: {
				selfId: this.link.selfId,
				send: (to, data) => this.link.send(to, CH_BULK, data, true),
			},
			isHost: opts.isHost,
			hostId: opts.hostId,
			codec: opts.game.stateCodec ?? { encode: (state) => state, decode: (state) => state },
			hashState: (state) => this.game.hashState(state),
			modelHash: () => opts.game.modelHash?.() ?? '',
			term: () => this.termValue,
			timeline: () => this.timeline,
			clock: opts.clock,
		});
		this.checkpoints.configure({
			stateAt: (frame) => {
				const snapshot = this.snapshotFn?.();
				return snapshot?.frame === frame ? snapshot.state : undefined;
			},
			onRecover: (checkpoint) => this.applyCheckpoint(checkpoint),
			onInvalid: (reason) => this.checkpointRejected(reason),
		});
		this.localSlots = this.owners.flatMap((o, i) => (o === this.link.selfId ? [i] : []));
		this.offMessage = this.link.onMessage((from, ch, data) => this.receive(from, ch, data));
		// The first `inputDelay` rows have no sample behind them — nobody's controller was read
		// that long ago. Everyone agrees they are idle, so nobody has to send them.
		const agreed = this.inputDelay - 1;
		for (let f = 0; f <= agreed; f++)
			this.frames.set(
				f,
				this.owners.map(() => this.game.idleInput)
			);
		this.sentTo = agreed;
		this.sentFrom = agreed + 1;
		this.wiredTo = agreed;
		this.reliableTo = agreed;
		this.watermarks = this.peerIds.map(() => agreed);
		this.heads = this.peerIds.map(() => agreed);
		this.ackMatrix = this.peerIds.map(() => this.peerIds.map(() => agreed));
		this.observer.attached?.(this);
	}

	get stage(): SessionStage {
		return this.barrier.stage;
	}

	/** Does this machine author the match? Everything that decides a frame is gated on it. */
	get isHostMachine(): boolean {
		return this.isHost;
	}

	/** The match every peer is playing, or null on a guest whose `init` has not landed yet. */
	get config(): Config | null {
		return this.barrier.config ?? null;
	}

	/** Which seat indices this machine owns — `rollback`'s driver needs this to know which
	 *  seats it submits input *for*, as opposed to receiving over the wire. */
	get ownedSeats(): readonly number[] {
		return this.localSlots;
	}

	/** Every seat owned by one machine. `RollbackDriver` uses this to make the session's
	 * machine-level disconnect ruling apply to all of that machine's seats. */
	seatsForPeer(id: string): readonly number[] {
		return this.owners.flatMap((owner, seat) => (owner === id ? [seat] : []));
	}

	/** How many seats the match has — the length of `owners`, CPU seats included. */
	get seatCount(): number {
		return this.owners.length;
	}

	/** A seat no machine drives (`owners[seat] === null`): its input never travels, the simulation
	 *  drives it from state. `MatchRunner` hands this to `RollbackDriver` as its `isCpu`. */
	isCpuSeat(seat: number): boolean {
		return this.owners[seat] === null;
	}

	/** Machine ids already ruled absent by this session. A rollback driver may be created after
	 * such a ruling, so it must inherit this fact instead of beginning to predict them again. */
	get droppedPeers(): readonly string[] {
		return [...this.gone];
	}

	/**
	 * Fires with the match every peer will play — on the host at once, on a guest when `init`
	 * lands. The screen builds the game from it and *then* calls {@link declareReady}, in that
	 * order, which is the whole point of step 2.
	 */
	onConfig(cb: (cfg: Config) => void): void {
		this.barrier.onConfig(cb);
	}

	onStart(cb: () => void): void {
		this.barrier.onStart(cb);
	}

	//the handshake==============================================================

	/**
	 * "My assets are loaded, my view is up, I can be given frame 0." Step 2.
	 *
	 * The host's own ack goes through the same counter as everyone else's — it is not exempt from
	 * being ready, it just has no packet to send to itself. Publishing `init` happens here too, and
	 * not a moment earlier, so the machine that authored the match is not the one holding it up.
	 */
	declareReady(): void {
		this.barrier.declareReady();
	}

	/**
	 * The host's match with this machine's own controllers put back into it.
	 *
	 * `controllerIndex` is the one field of a match config that is **not** shared and must not be:
	 * a pad index means something only on the machine it is plugged into. Everything else — the
	 * seed, the rules, the venue, who is on which team, every per-seat option — comes from the
	 * host verbatim, because two peers that each derived it are two peers playing two matches.
	 */
	private adopt(hostCfg: Config): Config {
		return {
			...hostCfg,
			players: hostCfg.players.map((p, i) => ({
				...p,
				controllerIndex: this.localConfig.players[i]?.controllerIndex ?? -1,
			})),
		} as Config;
	}

	//pause======================================================================
	//
	// **Pausing a networked match is not "stop drawing".** N machines are running one simulation
	// between them, so stopping is a decision every one of them has to take, at the same frame,
	// and coming back is a decision that may not be taken until they are provably back in step.
	// Four steps, and each exists because the obvious shortcut is wrong:
	//
	//  1. **The pauser stops at once and says so** — `pause`, reliably, carrying *its own frame
	//     number*. Stopping immediately is the whole point (a pause that waits a round trip is a
	//     pause that lets two more goals in), and the frame number is what makes it a fact about
	//     the match rather than about one screen.
	//  2. **Everyone else stops the instant it lands**, wherever they happen to be. They are within
	//     {@link INPUT_DELAY} frames of the pauser, some ahead, some behind — a peer *ahead* is why
	//     "everybody simulate forward to the pause frame" cannot be the answer.
	//  3. **The host publishes the frame** — `sync`: one frame number and the whole state at it.
	//     Everyone jumps there, forwards or backwards; a hard restore does both, which is exactly
	//     why the sync is a state and not an instruction. That is the "強跳到那frame" step, and it
	//     is also free desync repair: whatever had drifted is gone.
	//  4. **Resume waits for the acks.** The host counts every machine in and then says so
	//     (`synced`); only then may the pauser or the host send `resume`. Resuming before that
	//     would restart N machines from N different frames — the exact thing steps 1–3 exist to
	//     prevent, undone in one button press.
	//
	// **The one placeholder is in step 3:** the host publishes *its own* newest confirmed frame, not
	// the pauser's, because lockstep cannot re-simulate a frame it has already left. With rollback
	// the host could rewind to the pauser's frame and publish that instead — see {@link syncFrame} —
	// and the machine that pressed pause would stop seeing its own screen twitch a few frames
	// backwards. Nothing else about the protocol would change.

	/** The pause every machine is in, or null. */
	get pause(): PauseInfo | null {
		return this._pause;
	}

	/**
	 * Fires whenever the pause changes: entering one, its `ready` flipping, and leaving it (null).
	 * One callback rather than three because the screen's answer to all of them is "render what
	 * {@link pause} now says".
	 */
	onPauseChange(cb: (info: PauseInfo | null) => void): void {
		this.onPauseCb = cb;
	}

	/** Apply a hard-jump timeline: restore the state, and reset any timeline-owned machinery with
	 * it. The host is called too, on the very state it published — see {@link publishSync}. */
	onSync(cb: (frame: number, state: unknown) => void): void {
		this.onSyncCb = cb;
	}

	/**
	 * How the host reads this machine's newest **confirmed** frame, for step 3.
	 *
	 * Confirmed is not a hope: lockstep only ever simulates a frame every peer's input has arrived
	 * for, so whatever `fullState` holds is a frame every machine could have computed identically.
	 * That is what makes it publishable as the truth rather than as one machine's opinion.
	 */
	snapshot(fn: () => { frame: number; state: unknown }): void {
		this.snapshotFn = fn;
		this.pulse.snapshot(fn);
	}

	/**
	 * Stop, now, and tell everyone. `frame` is this machine's current one.
	 *
	 * Locally first, then the wire — not the other way round. On a transport that delivers within
	 * the same turn (a shared-process link, and a busy loopback socket comes close) the host's
	 * `sync` can come back *before* the send returns, and a machine that had not recorded its own
	 * pause yet would adopt the host's frame as the one it asked for. The order is not a style
	 * choice: "I stopped" has to be true before it is announced.
	 */
	requestPause(frame: number): void {
		if (this.barrier.stage !== 'running' || this._pause) return;
		this.enterPause(this.link.selfId, frame);
		this.sendControl('all', { t: 'p', f: frame });
	}

	/** Only the person who stopped the match, and the host, may start it again. */
	mayResume(): boolean {
		return !!this._pause && (this._pause.self || this.isHost);
	}

	/** Go — refused until every machine has confirmed the resync (step 4). */
	requestResume(): void {
		if (!this._pause?.ready || !this.mayResume()) return;
		this.sendControl('all', { t: 'u' });
		this.leavePause();
	}

	private enterPause(by: string, frame: number): void {
		if (this._pause) return; // first one wins locally; the host's `sync` settles who it was
		this._pause = { by, frame, self: by === this.link.selfId, syncedAt: -1, ready: false };
		this.synced.clear();
		this.onPauseCb?.(this._pause);
		if (this.isHost) this.publishSync(by);
	}

	private leavePause(): void {
		if (!this._pause) return;
		this._pause = null;
		this.synced.clear();
		this.clearPauseRetry();
		this.onPauseCb?.(null);
	}

	/**
	 * The frame the whole match will be forced onto.
	 *
	 * Today: the host's own, because it is the newest frame the host can prove. **With rollback
	 * this becomes the pauser's frame** — the host rewinds to it, re-simulates nothing (a paused
	 * match has no frames to redo) and publishes that state, so the machine that pressed pause
	 * never moves. Everything downstream already takes the frame number from the message, so this
	 * one line is the whole change.
	 */
	private syncFrame(pausedAt: number): { frame: number; state: unknown } | null {
		void pausedAt;
		return this.snapshotFn?.() ?? null;
	}

	/** Host only, step 3. */
	private publishSync(by: string): void {
		if (!this.isHost || !this._pause) return;
		const snap = this.syncFrame(this._pause.frame);
		if (!snap) return; // no state yet — the screen has not handed one over
		const timeline = this.timeline + 1;
		const checkpoint = this.checkpoints.prepare('pause', this.checkpointAt(snap.frame, snap.state, timeline));
		if (!checkpoint) return;
		// Land on it *before* publishing it, for the same reason `requestPause` does: an ack can
		// come back inside `sendControl`, and an ack for a frame this machine has not recorded as
		// its own sync frame yet is an ack it would throw away — and then wait forever for.
		//
		// On its own state, and that is not the no-op it looks like: `snapshotFn` answers with the
		// newest *confirmed* frame, which under rollback is several frames behind what this machine
		// is rendering. A host that published a frame and then carried on from a later one would be
		// the one machine in the match not standing where it just told everybody to stand.
		this.applySync(snap.frame, by, this.inputDelay, snap.state, timeline);
		this.sendControl('all', { t: 'y', f: snap.frame, by, cp: [...checkpoint] });
		this.confirmSync(this.link.selfId);
		// A sync that never completes is a pause nobody may ever leave, and the message that carries
		// it can be dropped, arrive at a machine that has not yet adopted this host, or be rejected
		// for a roster term that is one membership event out of date. All of those are transient, so
		// the answer is to say it again rather than to sit there — see {@link pauseRetry}.
		this.armPauseRetry();
	}

	/**
	 * Re-publish an unfinished pause sync until every machine has acked it.
	 *
	 * Deliberately its own timer and not the frame loop: a paused screen is not simulating, so
	 * nothing is driving {@link tick} — the very state this has to dig the match out of.
	 */
	private armPauseRetry(): void {
		if (this.pauseRetry) return;
		this.pauseRetry = this.clock.repeat(() => {
			if (!this.isHost || !this._pause || this._pause.ready) {
				this.clearPauseRetry();
				return;
			}
			this.synced.clear();
			this.publishSync(this._pause.by);
		}, PAUSE_SYNC_RETRY_MS);
	}

	private clearPauseRetry(): void {
		this.pauseRetry?.();
		this.pauseRetry = undefined;
	}

	/**
	 * Land on `frame`, and re-found the input buffer there.
	 *
	 * The buffer has to be rebuilt, not kept: after a jump the frames on either side of it were
	 * sampled against a world that no longer exists, and a peer that jumped *forwards* never sent
	 * some of them at all — everyone else would wait for input that is never coming. So every
	 * machine does the same thing off the same message: throw the buffer away, and treat the first
	 * {@link INPUT_DELAY} frames as idle for everybody, exactly as the start of the match does.
	 * Three frames of ignored input at the moment a pause lifts is not something a hand can time.
	 */
	private applySync(frame: number, by: string, delay: number, state: unknown, timeline: number): void {
		if (!this._pause) this.enterPause(by, frame);
		if (!this._pause) return;
		this._pause = { ...this._pause, by, syncedAt: frame };
		this.refound(frame, delay, timeline);
		// The state and its input timeline are one atomic hard jump. In particular, a rollback
		// driver rebuilt by `onSync` must see the freshly re-founded idle rows, not the history it
		// is about to replace.
		this.onSyncCb?.(frame, state);
		this.onPauseCb?.(this._pause);
	}

	/**
	 * Throw the input buffer away and re-found it at `frame` — the second half of every hard jump.
	 *
	 * `delay` is the **host's**, carried in the message that caused the jump, and that is the one
	 * place in this file where one machine's copy of the number would not do: the first `delay`
	 * frames after a jump are the ones everybody agrees are idle and therefore nobody sends. Two
	 * machines that filled a different number of them would leave one of them waiting for input the
	 * other had already decided did not need sending.
	 */
	private refound(frame: number, delay: number, timeline: number): void {
		this.timeline = timeline;
		this.frames.clear();
		this.lastSeen.clear();
		// Every recorded hash describes a timeline this jump has just replaced. Comparing across the
		// jump would report a divergence that the jump itself is the repair for.
		this.frameHashes.clear();
		this.digestHead = -1;
		this.diverged.clear();
		const agreed = frame + delay - 1;
		for (let f = frame; f <= agreed; f++)
			this.frames.set(
				f,
				this.owners.map(() => this.game.idleInput)
			);
		this.floor = frame;
		this.sentTo = agreed;
		this.sentFrom = agreed + 1;
		this.wiredTo = agreed;
		this.reliableTo = agreed;
		this.sent.clear();
		this.packet = null;
		// Every machine re-founds on the same rows, so every machine holds, and has been heard to
		// hold, exactly those.
		this.watermarks.fill(agreed);
		this.heads.fill(agreed);
		for (const row of this.ackMatrix) row.fill(agreed);
		this.relayedHead.clear();
	}

	/** Host only, step 4: one machine is holding the published frame. */
	private confirmSync(peer: string): void {
		if (!this.isHost || !this._pause || this._pause.ready) return;
		this.synced.add(peer);
		if (!this.peerIds.every((id) => this.synced.has(id) || this.gone.has(id))) return;
		this.sendControl('all', { t: 'g' });
		this.markReady();
	}

	private markReady(): void {
		if (!this._pause || this._pause.ready) return;
		this._pause = { ...this._pause, ready: true };
		this.clearPauseRetry();
		this.onPauseCb?.(this._pause);
	}

	//the pulse: tuning, and who is still there=================================
	//
	// **One reliable message every {@link PULSE_MS}, host → everyone, saying two things at once.**
	//
	//  * *The numbers.* The input delay and the prediction window are not constants of the build —
	//    they are properties of the *link*, and a link changes while people are playing. So the
	//    host publishes them, and it publishes them **with the frame they take effect on**
	//    (`at`, {@link PULSE_LEAD} frames out). A number that changed "now" would change at a
	//    different moment on every machine, which is precisely the class of difference this whole
	//    file exists to keep out of the simulation.
	//  * *Who is still there.* Every guest answers with a `beat`. A machine that stops answering
	//    for {@link PEER_TIMEOUT_MS} (running) or {@link HANDSHAKE_TIMEOUT_MS} (still handshaking —
	//    see {@link MatchSession.checkLiveness}) is gone — and this is the only thing in the
	//    protocol that can say so. **Input silence cannot**: a peer waiting on somebody else's
	//    packet also sends no input and is perfectly healthy, so a timeout built on input would
	//    either fire on a healthy peer or (as it did) never fire at all — the frozen tab that
	//    everyone politely waited on forever while its seat sat still.
	//
	// The host is the one authority on both halves, for the same reason it authors the match: two
	// machines that each decided a third was gone, one of them wrongly, are two machines running
	// two different simulations. A guest only ever *reports* (its beat) and *obeys* (`gone`); the
	// one thing it decides for itself is that the **host** has gone quiet, because there is nobody
	// else left to be told that by.
	//
	// A tuning change is safe to apply late, and that is worth saying because it looks like it
	// should not be: `at` schedules *this machine's own* sampling, and every packet names the frame
	// it is for, so a peer that applies a new delay a moment late has sent nothing wrong — it has
	// only sent it early or late. The one place the number must be agreed exactly is re-founding
	// the buffer after a jump (see {@link refound}), and that is why the host's delay travels
	// inside the `sync` and `load` messages rather than being read from each machine's own copy.

	/** Frames between sampling and effect, right now. Moves only on the host's pulse. */
	get inputDelay(): number {
		return this.pulse.delayFrames;
	}

	/** Frames of prediction the engine is allowed. */
	get rollbackFrames(): number {
		return this.pulse.rollbackFrames;
	}

	/**
	 * Host only: publish new numbers, effective {@link PULSE_LEAD} frames from now.
	 *
	 * Refused on a guest rather than sent and ignored — a guest that could re-tune the match would
	 * be a second author of it.
	 */
	setTuning(t: { inputDelay?: number; rollbackFrames?: number }): void {
		this.pulse.setTuning({ delayFrames: t.inputDelay, rollbackFrames: t.rollbackFrames });
	}

	/** Is the delay frame being computed by the auto-tuner right now, rather than set by hand? */
	get autoDelay(): boolean {
		return this.pulse.autoDelay;
	}

	/** Is the predict frame (rollback frames) being computed by the auto-tuner right now? */
	get autoRollback(): boolean {
		return this.pulse.autoRollback;
	}

	/**
	 * Host only: hand one or both knobs to the auto-tuner (see {@link autoTuning}), or take them
	 * back. Refused on a guest for the same reason {@link setTuning} is — a guest that could flip
	 * this would be a second author of the match's tuning.
	 */
	setAutoTuning(opts: { delay?: boolean; rollback?: boolean }): void {
		this.pulse.setAutoTuning(opts);
	}

	/**
	 * Fires whenever a pulse agrees on new numbers — {@link PULSE_LEAD} frames before they take
	 * effect, not after. A host-facing panel wants to show what the tuner is about to do, not make
	 * someone wait a second to find out; {@link inputDelay}/{@link rollbackFrames} answer a
	 * different question — what has actually taken effect.
	 */
	onTuning(cb: (inputDelay: number, rollbackFrames: number) => void): void {
		this.onTuningCb = cb;
	}

	/**
	 * Every known peer's smoothed RTT in ms, host and guests alike.
	 *
	 * Only the host ever measures a round trip (the pulse/beat exchange is host ↔ each guest, never
	 * guest ↔ guest), so a guest's answer here is whatever the host's own map last said in a pulse
	 * — see {@link PulseMsg}'s `p` field. Both read the same shape so a caller (a room panel's
	 * ping column) never has to ask which machine it is running on.
	 */
	pings(): Readonly<Record<string, number>> {
		return this.pulse.pings();
	}

	/**
	 * A machine is out of the match. `wasHost` because losing the host is a different problem, and
	 * `why` because "Bob lost connection" and "Bob left the match" are different things to be told.
	 * `id` may be this machine's own: it was silent for too long, and the others went on without it.
	 */
	onPeerLost(cb: (id: string, wasHost: boolean, why: PeerLostReason) => void): void {
		this.onPeerLostCb = cb;
	}

	/**
	 * A machine has gone silent, or is heard again — for telling the players what they are waiting
	 * for. It is still in the match: {@link onPeerLost} is what says it is not, and no `resumed`
	 * comes before that.
	 */
	onConnection(cb: (id: string, state: 'interrupted' | 'resumed') => void): void {
		this.onConnectionCb = cb;
	}

	/** Undefined for this machine itself and for one that is not, or no longer, in the match. */
	peerStats(id: string): PeerStats | undefined {
		const peer = this.peerIds.indexOf(id);
		if (peer < 0 || peer === this.peerIndex || this.gone.has(id)) return undefined;
		const silentMs = this.pulse.silentMs(id);
		const seated = this.slotsByPeer[peer]!.length > 0 && this.localSlots.length > 0;
		return {
			pingMs: this.pulse.pings()[id],
			interrupted: silentMs >= INTERRUPTED_MS,
			silentMs,
			timeoutMs: this.pulse.timeoutMs,
			framesAhead: this.skew[peer] ?? 0,
			framesUnacked: seated ? Math.max(0, this.sentTo - this.ackMatrix[peer]![this.peerIndex]!) : 0,
		};
	}

	/**
	 * How many frames past the live one could run at once, every seat's input being in. A machine
	 * that plays is never far from zero; one that only watches may have fallen behind.
	 */
	get framesReady(): number {
		let ready = Number.POSITIVE_INFINITY;
		for (let peer = 0; peer < this.peerIds.length; peer++)
			if (this.slotsByPeer[peer]!.length > 0 && !this.gone.has(this.peerIds[peer]!))
				ready = Math.min(ready, this.watermarks[peer]!);
		return Number.isFinite(ready) ? Math.max(0, ready - this.liveFrame) : 0;
	}

	/**
	 * Drive the pulse. **Called from the game loop, once per rendered frame** — and by a fallback
	 * timer, which is not the same thing and is why both exist.
	 *
	 * `setInterval` cannot be the clock here: the main thread's timers are throttled to about 1 Hz
	 * in a background tab and to once a *minute* after five of them, so on the one machine that is
	 * not in front — i.e. one of any two windows — the host would stop pulsing and everybody would
	 * time each other out while playing perfectly well. The frame loop does not have that problem
	 * because it is deliberately not `requestAnimationFrame` either (`src/clock.ts`). The timer
	 * stays as a floor for the moments the loop is not running at all: the handshake, a screen
	 * transition, a match that has not been handed a snapshot yet.
	 */
	tick(): void {
		this.pulse.tick();
		if (!this.isHost) return;
		const snapshot = this.snapshotFn?.();
		if (!snapshot || snapshot.frame < this.lastCheckpointFrame + 180) return;
		this.publishCheckpoint('periodic', snapshot.frame, snapshot.state);
	}

	/** Fires the first time this machine's state stops matching the host's — see {@link checkHash}. */
	onDesync(cb: (frame: number, mine: number, theirs: number) => void): void {
		this.onDesyncCb = cb;
	}

	private declareGone(id: string, why: PeerLostReason = 'timeout'): void {
		if (this.gone.has(id)) return;
		const wasHost = id === this.hostId;
		this.dropPeer(id);
		this.observer.peerLost?.(id, why, [...this.gone]);
		this.onPeerLostCb?.(id, wasHost, why);
	}

	/**
	 * Adopt a transport-selected successor and re-found the match from its confirmed checkpoint.
	 * The old host must already have been dropped from the active roster/input gate.
	 */
	migrateHost(hostId: string): boolean {
		if (!hostId || hostId === this.hostId || this.gone.has(hostId) || !this.peerIds.includes(hostId)) return false;
		this.hostId = hostId;
		this.isHost = hostId === this.link.selfId;
		this.termValue++;
		this.pulse.adoptHost(hostId);
		this.checkpoints.adoptHost(hostId);
		if (!this.isHost) return true;
		const snapshot = this.snapshotFn?.();
		if (!snapshot) return true;
		// The successor also adopts the confirmed state it publishes; otherwise guests would
		// re-found while the new host continued on its former speculative timeline.
		this.jump('migration', snapshot.frame, snapshot.state, () => this.onSyncCb?.(snapshot.frame, snapshot.state));
		// An inherited authority also inherits whatever exchange was in flight when it took over. A
		// pause whose sync was the *old* host's job is otherwise a pause with no author left: every
		// machine has stopped, nobody has acked, and `ready` — the one thing that unlocks Resume —
		// can never flip. Saying it again is the same step 3 the pauser's `pause` normally triggers,
		// and it goes after the migration checkpoint so it names the timeline everyone just adopted.
		if (this._pause && !this._pause.ready) {
			this.synced.clear();
			this.publishSync(this._pause.by);
		}
		return true;
	}

	//step frame mode===========================================================
	//
	// Stopping the match between frames is a **developer** control, and online it is the host's
	// alone — the same rule as every other thing that decides what frame everybody is on. It is
	// deliberately *not* the pause protocol: a pause stops the world and then resyncs it, which is
	// the opposite of what stepping wants. Here the machines stay exactly as synchronised as they
	// were, they simply stop being handed frames to run.
	//
	// That works with no extra agreement because of the delay: every machine samples for frame
	// F+`inputDelay` as it runs frame F, so N machines each stepping one frame keep feeding each
	// other exactly as they do at 60 Hz — only slower. Nobody has to be told which frame to be on,
	// because nobody ever leaves the frame they were on.

	/** Is the match stopped between frames? Replicated, so it is the same answer on every machine. */
	get stepMode(): boolean {
		return this._stepMode;
	}

	/** Host only: step mode on or off. Applied locally first, then announced — see {@link requestPause}. */
	requestStepMode(on: boolean): void {
		if (!this.isHost || on === this._stepMode) return;
		this.applyStepMode(on);
		this.sendControl('all', { t: 'm', on });
	}

	/** Host only: everybody runs `n` more frames. Turns stepping on if it was off. */
	requestStep(n = 1): void {
		if (!this.isHost) return;
		if (!this._stepMode) this.requestStepMode(true);
		this.onStepCb?.(n);
		this.sendControl('all', { t: 'e', n });
	}

	onStepMode(cb: (on: boolean) => void): void {
		this.onStepModeCb = cb;
	}

	/** Fires with the number of frames to run — see {@link requestStep}. */
	onStep(cb: (n: number) => void): void {
		this.onStepCb = cb;
	}

	private applyStepMode(on: boolean): void {
		this._stepMode = on;
		this.observer.stepMode?.(on);
		this.onStepModeCb?.(on);
	}

	/**
	 * Host only: everybody hold this state, at this frame (a developer's state load).
	 *
	 * The same hard jump the pause's `sync` performs, minus the pause: the state is the message,
	 * so a machine that was ahead and one that was behind both land on it, and the input buffer is
	 * re-founded underneath them for the reasons {@link refound} gives. Loading a hand-edited state
	 * into a running match is exactly what makes "does *this* frame produce the result I expect"
	 * a question two machines can be asked at once.
	 */
	publishLoad(frame: number, state: unknown): void {
		if (!this.isHost) return;
		this.jump('load', frame, state);
	}

	/** Host only: publish a confirmed frame for every machine to compare its own against. */
	publishCheckpoint(reason: 'periodic', frame: number, state: unknown): void {
		if (!this.isHost) return;
		this.lastCheckpointFrame = Math.max(this.lastCheckpointFrame, frame);
		this.checkpoints.publish(reason, this.checkpointAt(frame, state, this.timeline));
	}

	private checkpointAt(frame: number, state: unknown, timeline: number) {
		return {
			frame,
			state,
			timeline,
			watermarks: this.watermarks,
			tuning: { delayFrames: this.inputDelay, rollbackFrames: this.rollbackFrames },
		};
	}

	/**
	 * Host only: put every machine, this one included, on `state` at `frame` — a new input timeline.
	 *
	 * In this order, and each step for a reason. **Built first**: a state that cannot be published
	 * must leave this machine where everybody else still is, not alone on a timeline nobody will
	 * follow it to. **Landed on before it is sent**: a link that delivers inside the send call would
	 * otherwise be answered about a frame this machine had not adopted yet.
	 */
	private jump(
		reason: Exclude<CheckpointReason, 'periodic'>,
		frame: number,
		state: unknown,
		land?: () => void
	): boolean {
		const timeline = this.timeline + 1;
		const checkpoint = this.checkpoints.prepare(reason, this.checkpointAt(frame, state, timeline));
		if (!checkpoint) return false;
		this.lastCheckpointFrame = Math.max(this.lastCheckpointFrame, frame);
		this.refound(frame, this.inputDelay, timeline);
		land?.();
		this.link.send('all', CH_BULK, checkpoint, true);
		return true;
	}

	private checkpointRejected(reason: string): void {
		if (this.observer.checkpointRejected) this.observer.checkpointRejected(reason);
		else console.warn(`[netplay] checkpoint rejected: ${reason}`);
	}

	configureRecovery(options: {
		stateAt: (frame: number) => unknown;
		/**
		 * Apply the checkpoint. Return **true** only when the timeline was replayed *in place* — a
		 * rollback recovery, which keeps every buffered input row and re-simulates them. Anything
		 * else is a hard jump onto a frame this machine had already left, and the buffer under it
		 * has to go with it; see the `onRecover` body.
		 */
		recover: (checkpoint: ConfirmedCheckpoint<unknown>, reason: CheckpointReason) => boolean | void;
		prune?: (frame: number) => void;
	}): void {
		this.stateAtFn = options.stateAt;
		this.checkpoints.configure({
			stateAt: options.stateAt,
			onMatch: options.prune,
			// A peer that found itself out of step used to be answered privately, with the newest
			// checkpoint this machine happened to have retained — a frame in the *host's past* that
			// the host does not move onto. The asker jumps backwards alone, and if it lands further
			// back than the input packets still repeat, neither machine can satisfy the other again:
			// both sit stalled for the rest of the match. Answering with a match-wide resync instead
			// costs the same one hard jump and cannot strand anybody.
			// Answered even when the resync is refused by its cooldown: one has just gone out, and
			// the private reply the library would fall back to is the jump that strands the asker.
			onRequest: () => {
				this.forceResync('peer asked to be repaired');
				return true;
			},
			// Two different facts, and only the first is a bug in the *simulation*: a confirmed frame
			// that disagreed, and a checkpoint this machine would not even accept (a stale roster
			// term, a build mismatch, a corrupted packet). Both are silent by design otherwise, and
			// both have taken a long time to diagnose for exactly that reason.
			onMismatch: (frame, mine, theirs) => this.observer.checkpointMismatch?.(frame, mine, theirs),
			onInvalid: (reason) => this.checkpointRejected(reason),
			onRecover: (checkpoint, reason) => {
				// Where this machine actually was, read before the restore moves it: the distance back
				// to the checkpoint is the size of the pause the player is about to see.
				const here = this.liveFrame;
				// A recovery *the game can replay* deliberately keeps the buffered input timeline: it
				// restores the confirmed checkpoint and re-simulates those rows to its former tip.
				// Pause/load/migration are hard timeline changes, so they always re-found it.
				if (reason !== 'recovery')
					this.refound(checkpoint.frame, checkpoint.tuning.delayFrames, checkpoint.timeline);
				const replayed = options.recover(checkpoint, reason) === true;
				// …and so is a recovery the game could *not* replay (no rollback engine armed, or the
				// checkpoint has aged out of the one that is). It restored a frame this machine had
				// already passed, and `forget` has long since dropped that frame's input row — without
				// re-founding, `have()` can never be satisfied again and the match stalls for good,
				// with every peer waiting on a machine that is waiting on them.
				if (reason === 'recovery' && !replayed)
					this.refound(checkpoint.frame, checkpoint.tuning.delayFrames, checkpoint.timeline);
				// A recovery is a repair and therefore a fault report; the other reasons are somebody
				// having asked for a hard jump, which is only worth a line because it looks identical.
				if (reason === 'recovery')
					this.observer.recovered?.(checkpoint.frame, Math.max(0, here - checkpoint.frame), replayed);
				else this.observer.jumped?.(reason, checkpoint.frame);
			},
		});
	}

	private applyCheckpoint(checkpoint: ConfirmedCheckpoint<unknown>): void {
		this.refound(checkpoint.frame, checkpoint.tuning.delayFrames, checkpoint.timeline);
		this.onSyncCb?.(checkpoint.frame, checkpoint.state);
	}

	//the stuck-match fallback===================================================
	//
	// **Every repair above this point is aimed at a fault somebody noticed. This one is aimed at the
	// faults nobody did.** The protocol has several ways to wait — for a peer's input, for a pause
	// sync, for a checkpoint — and each of them is correct on its own; what none of them can see is
	// that the *combination* has stopped moving. Two machines each politely waiting for the other is
	// not an error state to any of them, and it is the state the match was found sitting in.
	//
	// So one watchdog, on the one fact that means the match has stopped: **a frame the loop wanted
	// to run and would not, for longer than any healthy link can explain** ({@link STALL_STUCK_MS}). When it fires it does two things, in this order and for two different
	// audiences:
	//
	//  1. **Says what it saw** — the frame, the seat that is missing, who owns it and how far behind
	//     they are, every peer's watermark, the input rows and the state either side. That report is
	//     for whoever reads the console afterwards, and it is printed *before* the repair because
	//     the repair destroys the evidence.
	//  2. **Forces a resync** — the whole match onto one confirmed frame, the same hard jump a pause
	//     performs, which is what a player was previously doing by hand with pause → resume. The
	//     host does it; a guest asks the host to, because a machine that re-founded its own timeline
	//     alone is exactly how the deadlock is *created* (see `CheckpointReason`).
	//
	// It is rate-limited ({@link RESYNC_COOLDOWN_MS}) rather than one-shot: a repair that did not
	// work must be visible as a repeating line in the log, and a match that recovers must be able to
	// be repaired again an hour later.

	/**
	 * "The loop wanted `frame` and could not have it." Called every stalled frame; only the first
	 * one starts the clock.
	 */
	noteStalled(frame: number): void {
		if (this.barrier.stage !== 'running' || this._pause || this._stepMode) return;
		const now = this.clock.wallNow();
		if (frame !== this.stalledFrame) {
			this.stalledFrame = frame;
			this.stalledSince = now;
			return;
		}
		if (now - this.stalledSince < STALL_STUCK_MS) return;
		// Restart the measurement whether or not the resync is actually taken: a cooled-down attempt
		// that is refused must wait the full window again rather than re-fire on the very next frame.
		this.stalledSince = now;
		if (this.seatedPeerSilent()) return;
		if (now - this.lastResyncAt < RESYNC_COOLDOWN_MS) return;
		this.observer.stuck?.(this.stuckReport(frame));
		this.requestResync('stuck');
	}

	private seatedPeerSilent(): boolean {
		return this.peerIds.some(
			(id, peer) =>
				peer !== this.peerIndex &&
				!this.gone.has(id) &&
				this.slotsByPeer[peer]!.length > 0 &&
				this.pulse.silentMs(id) >= STALL_SILENT_MS
		);
	}

	/** A frame really ran — whatever the match was waiting for, it is not waiting any more. */
	noteProgress(): void {
		this.stalledFrame = -1;
	}

	/**
	 * Put every machine back on one confirmed frame, now.
	 *
	 * On the host that is {@link forceResync}. On a guest it is a request, because the frame the
	 * match lands on has to be one frame chosen by one machine — a guest that re-founded itself is
	 * a guest alone in the past, which is the fault this exists to repair rather than a repair.
	 */
	requestResync(why: string): boolean {
		if (this.barrier.stage !== 'running') return false;
		if (this.isHost) return this.forceResync(why);
		const now = this.clock.wallNow();
		if (now - this.lastResyncAt < RESYNC_COOLDOWN_MS) return false;
		this.lastResyncAt = now;
		this.sendControl(this.hostId, { t: 'z', why });
		return true;
	}

	/**
	 * Host only: publish this machine's newest confirmed frame as the frame *everybody* is on,
	 * including this one.
	 *
	 * The local half is not a formality and must not be skipped. `snapshotFn` answers with the
	 * newest **confirmed** frame, which under rollback is several behind what the host is rendering,
	 * and the input buffer under it has to be re-founded on the host too — a host that published a
	 * frame and carried on from a later one would be the one machine in the match not standing where
	 * it just told everybody to stand, and the guests would immediately be waiting on it again.
	 */
	forceResync(why: string, urgent = false): boolean {
		if (!this.isHost || this.barrier.stage !== 'running') return false;
		const snap = this.snapshotFn?.();
		if (!snap) return false;
		const now = this.clock.wallNow();
		// The cooldown is for repairs that might not have worked. A roster change is a fact, and the
		// jump that follows it is owed however recently another one went out.
		if (!urgent && now - this.lastResyncAt < RESYNC_COOLDOWN_MS) return false;
		this.lastResyncAt = now;
		if (!this.jump('resync', snap.frame, snap.state, () => this.onSyncCb?.(snap.frame, snap.state))) return false;
		this.observer.resynced?.(why, snap.frame);
		this.noteProgress();
		return true;
	}

	/**
	 * What this machine could see at the moment it gave up — see the section header.
	 *
	 * Deliberately built here rather than by an observer: every number in it is private to this class,
	 * and the alternative (exposing the input buffer, the watermarks and the ack matrix as public
	 * accessors so a logger could reach them) would put the match's internals on its API for the
	 * benefit of one console line.
	 */
	stuckReport(frame: number): string {
		const lines: string[] = [];
		const name = (index: number) => this.peerIds[index] ?? `#${index}`;
		lines.push(`  frame ${frame} · self ${this.link.selfId}${this.isHost ? ' (host)' : ` · host ${this.hostId}`}`);
		lines.push(`  waiting on: ${this.waitingOn(frame)}`);
		lines.push(
			`  delay ${this.inputDelay}, rollback ${this.rollbackFrames}, my head ${this.sentTo}, live frame ${this.liveFrame}` +
				`, advantage ${this.frameAdvantage.toFixed(1)}`
		);
		lines.push(
			`  timeline ${this.timeline} · heads: ${this.heads.map((head, i) => `${name(i)}=${head}`).join(' ')}`
		);
		lines.push(`  held unbroken to: ${this.watermarks.map((mark, i) => `${name(i)}=${mark}`).join(' ')}`);
		// Their view of everyone, not just of us: a peer whose row is stale about a *third* machine
		// is a different fault from one that has stopped hearing this one.
		for (let peer = 0; peer < this.peerIds.length; peer++) {
			if (peer === this.peerIndex) continue;
			lines.push(
				`  ${name(peer)} sees: ${this.ackMatrix[peer]!.map((head, i) => `${name(i)}=${head}`).join(' ')}`
			);
		}
		const pings = this.pings();
		if (Object.keys(pings).length)
			lines.push(
				`  rtt: ${Object.entries(pings)
					.map(([id, ms]) => `${id}=${ms}ms`)
					.join(' ')}`
			);
		if (this.gone.size) lines.push(`  ruled gone: ${[...this.gone].join(', ')}`);
		// The frames either side of the one that would not run: the row that is short a seat, and the
		// row before it that was complete. Two rows is what makes "this seat stopped arriving here"
		// readable; a longer window is noise.
		for (let f = frame - 1; f <= frame + 1; f++) {
			const row = this.frames.get(f);
			if (!row) {
				lines.push(`  inputs ${f}: —`);
				continue;
			}
			lines.push(
				`  inputs ${f}: ${row.map((ip, slot) => `s${slot}=${ip ? describeMatchInput(this.game, ip) : '·'}`).join(' ')}`
			);
		}
		for (let f = frame - 1; f <= frame; f++) {
			const state = this.stateAtFn?.(f);
			if (state === undefined) continue;
			lines.push(`  state ${f} (hash ${this.game.hashState(state)}): ${safeJson(state)}`);
		}
		return lines.join('\n');
	}

	//the frame loop=============================================================

	/**
	 * Record this machine's sample for the frame it is about to simulate.
	 *
	 * `inputs` is the full per-player array the local adapter produced; only this machine's own
	 * slots are read out of it, because every other slot in it is a seat we do not drive. What
	 * gets recorded is not `frame` but `frame + INPUT_DELAY`: that offset *is* the netcode. It is
	 * what gives every peer's packet a few frames of flight time before anyone needs it, and it is
	 * what rollback later trades away for prediction.
	 */
	sendLocalInput(frame: number, inputs: readonly Input[]): void {
		if (this.barrier.stage !== 'running' || this._pause) return;
		this.observer.frame?.(frame, this.frameAdvantage, this.heldFrames);
		this.liveFrame = frame;
		this.pulse.advanceFrame(frame);
		// The host's periodic checkpoint names a frame in its own past; this is where this machine
		// offers the frame it is holding so that compare can finally be made — see
		// `CheckpointSession.advanceFrame` for why it must not be made on arrival instead.
		this.checkpoints.advanceFrame(frame);
		const at = frame + this.inputDelay;
		// Also what makes a *shortened* delay safe: those frames were sampled for already, and a
		// second sample of the same frame would overwrite a packet that is on its way out.
		if (at <= this.sentTo) return;
		const from = this.sentTo + 1;
		this.sentTo = at;
		// An active machine normally owns at least one human seat. If a roster contains a
		// CPU-only machine, it still participates in control barriers but has no input packet.
		if (this.localSlots.length === 0) return;
		// A *lengthened* delay moves the schedule out and leaves rows behind it that no sample was
		// ever taken for. This sample fills them: a row nobody owns is a row no machine can complete,
		// and every machine — this one included — would wait on it until the stuck watchdog fired.
		const sample = this.localSlots.map((i) => inputs[i] ?? this.game.idleInput);
		for (let row = from; row <= at; row++) {
			this.put(row, this.localSlots, sample);
			this.sent.set(row, sample);
		}
		this.watermarks[this.peerIndex] = at;
		this.heads[this.peerIndex] = at;
		this.packet = this.encode(at);
	}

	/**
	 * Put the current packet on the wire. Called once per *rendered* frame — the "everyone runs
	 * their own timer and keeps sending" half of the design — and deliberately not once per
	 * simulated frame.
	 *
	 * The difference only shows up in the case that matters: a machine waiting for somebody else
	 * simulates nothing at all, and if sending were tied to simulating it would also fall silent.
	 * Two peers each waiting on the other would then wait forever over a packet that was dropped
	 * once. Repeating the same packet costs ~74 bytes and removes the whole failure mode.
	 */
	flush(): void {
		if (this.barrier.stage !== 'running' || this._pause || !this.packet || this.localSlots.length === 0) return;
		// Encoded again rather than repeated byte for byte: a stalled machine samples nothing new, but
		// what it has *received* since still moves, and the acknowledgement on this packet is how the
		// machine it is waiting on learns what to send again.
		if (this.packetStale) this.packet = this.encode(this.sentTo);
		this.link.send('all', CH_INPUT, this.packet, false);
		this.wiredTo = this.sentTo;
		this.sendReliable();
	}

	/**
	 * Every row not yet sent reliably, once, on the reliable channel — the backbone under the
	 * datagrams. Nothing to do when datagrams are off: then every packet already goes reliably.
	 *
	 * Sent as many packets as the byte cap needs, oldest rows first, so a backlog after a raised
	 * delay still arrives whole.
	 */
	private sendReliable(): void {
		if (!this.link.unreliableOk || this.sentTo <= this.reliableTo) return;
		const slots = this.localSlots;
		const room =
			this.link.maxUnreliableBytes -
			inputRelayHeaderBytes(this.peerIds.length, HISTORY_DIGEST_FRAMES) -
			inputPacketHeaderBytes(slots.length);
		const perPacket = Math.max(1, Math.min(255, Math.floor(room / (slots.length * this.game.inputCodec.bytes))));
		let from = Math.max(this.sentFrom, this.reliableTo + 1);
		while (from <= this.sentTo) {
			const head = Math.min(this.sentTo, from + perPacket - 1);
			const frames: Input[][] = [];
			for (let f = from; f <= head; f++) {
				const row = this.sent.get(f);
				if (!row) break;
				frames.push(row);
			}
			if (frames.length === head - from + 1) {
				const payload = encodeInputPacket({ headFrame: head, slots, frames, codec: this.game.inputCodec });
				const out = encodeInputRelay({
					originPeer: this.peerIndex,
					timeline: this.timeline & 0xff,
					watermarks: this.watermarks,
					digest: this.historyDigest(),
					payload,
				});
				this.link.send('all', CH_INPUT, out, true);
			}
			from = head + 1;
		}
		this.reliableTo = this.sentTo;
	}

	/**
	 * "I have simulated `frame`, and this is what it looks like." Called once per **confirmed**
	 * frame — never a speculative one, or a rollback correction would turn this machine's own
	 * honest guess into a divergence report about somebody else.
	 *
	 * Kept as the same two bytes that go on the wire rather than the full hash, so that what is
	 * compared locally and what is compared across the wire are the identical number.
	 */
	noteFrame(frame: number, state: unknown): void {
		if (frame < 0 || this.frameHashes.has(frame)) return; // first write wins — a confirmed frame is final
		this.frameHashes.set(frame, this.game.hashState(state) & 0xffff);
		this.digestHead = Math.max(this.digestHead, frame);
		for (const f of this.frameHashes.keys())
			if (f < this.digestHead - HISTORY_KEPT_FRAMES) this.frameHashes.delete(f);
	}

	/**
	 * The newest unbroken run of this machine's own frame hashes, as the wire carries it.
	 *
	 * Unbroken matters: the receiver reads the frame numbers off `headFrame` and the array length
	 * rather than from the packet, so a hole in the middle would silently shift every hash after it
	 * onto the wrong frame and report a divergence that is not there.
	 */
	private historyDigest(): { headFrame: number; hashes: number[] } | undefined {
		if (this.digestHead < 0) return undefined;
		const hashes: number[] = [];
		for (let f = this.digestHead; f > this.digestHead - HISTORY_DIGEST_FRAMES && f >= 0; f--) {
			const hash = this.frameHashes.get(f);
			if (hash === undefined) break;
			hashes.unshift(hash);
		}
		return hashes.length ? { headFrame: this.digestHead, hashes } : undefined;
	}

	/**
	 * Check a peer's recent history against this machine's own, over whatever frames both have.
	 *
	 * Reported at the **first** frame that differs, which is the only one worth having: a divergence
	 * is permanent, so every frame after it differs too and the last one says nothing about the
	 * cause. One line per episode, and one more when the two agree again (which happens whenever a
	 * checkpoint recovery has done its job — proof the repair worked, rather than an assumption).
	 */
	private compareHistory(peer: string, digest: { headFrame: number; hashes: readonly number[] }): void {
		let compared = 0;
		let at = -1;
		let mine = 0;
		let theirs = 0;
		for (let i = 0; i < digest.hashes.length; i++) {
			const frame = digest.headFrame - digest.hashes.length + 1 + i;
			const own = this.frameHashes.get(frame);
			if (own === undefined) continue; // not simulated here yet, or already aged out
			compared++;
			if (own === digest.hashes[i] || at >= 0) continue;
			at = frame;
			mine = own;
			theirs = digest.hashes[i]!;
		}
		if (!compared) return; // no overlap — says nothing either way
		if (at < 0) {
			if (this.diverged.delete(peer)) this.observer.historyRejoined?.(peer, digest.headFrame);
			return;
		}
		if (this.diverged.has(peer)) return;
		this.diverged.add(peer);
		this.observer.historyMismatch?.(peer, at, mine, theirs);
		this.onDesyncCb?.(at, mine, theirs);
	}

	/**
	 * Is every peer's input for `frame` in? Lockstep's one question — see this file's header for
	 * what a rollback engine does with it instead.
	 */
	have(frame: number): boolean {
		const row = this.frames.get(frame);
		const ok = !!row && this.owners.every((o, i) => o === null || this.gone.has(o) || row[i] !== undefined);
		this.observer.waiting?.(!ok);
		return ok;
	}

	/**
	 * Who this machine is waiting for at `frame`, in words — the one thing a stall report has to
	 * say and the one thing `have()`'s boolean cannot.
	 *
	 * Each missing seat is named with the machine that owes it *and how far behind that machine
	 * is*: its newest sent frame against the frame being waited for. That difference is the whole
	 * diagnosis. A peer sitting several frames back is a slow or stalled sender, and the fault is on
	 * their machine; a peer whose head is already past this frame has sent it and it was lost or is
	 * still in flight, and the fault is on the wire.
	 */
	waitingOn(frame: number): string {
		const row = this.frames.get(frame);
		const missing = this.owners.flatMap((owner, slot) => {
			if (owner === null || this.gone.has(owner) || row?.[slot] !== undefined) return [];
			const head = this.heads[this.peerIds.indexOf(owner)] ?? -1;
			return [`seat ${slot} (${owner}, sent to ${head}, ${frame - head} behind)`];
		});
		return missing.length ? missing.join('; ') : 'nothing — the accumulator, not the wire';
	}

	/**
	 * The frame's inputs, one per player. A CPU slot gets an idle input it will never read (the
	 * simulation drives those itself, from state), and a departed peer's slot
	 * gets whatever they were last doing rather than a hole.
	 */
	inputsFor(frame: number): Input[] {
		const row = this.frames.get(frame);
		return this.owners.map((_, i) => row?.[i] ?? this.lastSeen.get(i) ?? this.game.idleInput);
	}

	/**
	 * `rollback`'s own seam onto this file's protocol — everything else (redundancy, the
	 * packet format, resend) stays exactly as it is. Row shape matches `inputsFor`'s per-slot
	 * indexing, but `undefined` is left alone rather than filled in: a rollback session needs to
	 * tell "no real input for this seat/frame yet" apart from "here it is", which `have`/
	 * `inputsFor`'s all-or-nothing lockstep gate has no reason to.
	 */
	partialRowFor(frame: number): readonly (Input | undefined)[] | undefined {
		return this.frames.get(frame);
	}

	/**
	 * One packet's worth of evidence about who is running ahead of whom.
	 *
	 * Both machines over-report their own lead by the transit time, in opposite directions, so half
	 * the difference of the two estimates is the real skew and the transit cancels — see the
	 * regulation section above for why this needs no field of its own on the wire.
	 */
	private measureSkew(peer: number, theirHead: number, theirWatermarks: readonly number[]): void {
		const mineHere = this.sentTo;
		const theirsHere = this.heads[peer]!;
		const mineThere = theirWatermarks[this.peerIndex];
		// Before either machine has sent anything there is no lead to measure.
		if (mineThere === undefined || mineHere < this.sentFrom || theirHead < this.sentFrom) return;
		const sample = (mineHere - theirsHere - (theirHead - mineThere)) / 2;
		const previous = this.skew[peer] ?? sample;
		this.skew[peer] = previous + SKEW_SMOOTHING * (sample - previous);
	}

	/**
	 * How many frames ahead of the peer furthest behind this machine is running, smoothed.
	 *
	 * Antisymmetric by construction: whatever this reports on one machine, the other reports the
	 * negative of. That is what makes {@link holdFrame} safe — two machines can never both decide
	 * they are the one that should wait.
	 */
	get frameAdvantage(): number {
		let worst = 0;
		for (let peer = 0; peer < this.peerIds.length; peer++) {
			if (peer === this.peerIndex || this.gone.has(this.peerIds[peer]!)) continue;
			worst = Math.max(worst, this.skew[peer] ?? 0);
		}
		return worst;
	}

	/**
	 * "Sit this frame out." Asked once per frame the loop is about to run; a `true` costs one frame
	 * of wall clock and no simulated frame, which is how a lead is given back.
	 *
	 * Answering `true` also holds back this machine's *input* by a frame, and that is safe for the
	 * same reason the correction is wanted at all: it is only ever answered by the machine that is
	 * at least {@link HOLD_THRESHOLD} frames ahead, whose peers are correspondingly far from needing
	 * the input it is about to delay.
	 */
	holdFrame(): boolean {
		if (this.barrier.stage !== 'running' || this._pause || this._stepMode) return false;
		this.sinceHold++;
		if (this.frameAdvantage < HOLD_THRESHOLD || this.sinceHold < HOLD_INTERVAL) return false;
		this.sinceHold = 0;
		this.heldFrames++;
		// This machine has just given back exactly one frame to everybody. Said to the estimate at
		// once: left to the smoothing it would still read as a lead a third of a second later, and be
		// corrected a second time.
		for (let peer = 0; peer < this.skew.length; peer++) if (this.skew[peer] !== undefined) this.skew[peer]! -= 1;
		this.observer.frameHeld?.(this.heldFrames);
		return true;
	}

	/** Frames behind us are never looked at again — lockstep has no rollback buffer to keep. */
	forget(before: number): void {
		for (let f = this.floor; f < before; f++) this.frames.delete(f);
		if (before > this.floor) this.floor = before;
	}

	/**
	 * A machine left mid-match. Its slots stop being waited for and keep doing whatever they were
	 * last seen doing.
	 *
	 * Deliberately **not** a barrier: a peer that is gone never acks one, and a barrier that waits
	 * for them deadlocks the whole match. Handing those seats to an AI is the game's business;
	 * leaving them is honest in the meantime, and it never hangs.
	 *
	 * **Half-handled, knowingly:** this stops a departed peer's *input* being waited for, and
	 * nothing more — no host promotion, no resimulation. A *host's* departure is the caller's to
	 * decide: {@link migrateHost} onto a transport-selected successor, or end the match — so this
	 * method never needs to know it just lost its host, only that a peer did. A member of the room
	 * who is not in this match is nobody to it.
	 */
	dropPeer(id: string): void {
		if (this.gone.has(id) || !this.peerIds.includes(id)) return;
		this.gone.add(id);
		this.barrier.dropPeer(id);
		this.pulse.dropPeer(id);
		// A host that vanished during the handshake would otherwise leave everyone waiting for a
		// `start` that has no author left.
		if (this.isHost) {
			// …and the same during a pause: a machine that left never acks the resync, and a resume
			// that waits for it waits forever.
			this.confirmSync(this.link.selfId);
		}
		// The pauser leaving would otherwise leave everyone stopped with nobody allowed to start
		// them again; the host inherits the right to resume.
		if (this._pause?.by === id && this.isHost) this._pause = { ...this._pause, self: true };
		if (!this.isHost || id === this.link.selfId) return;
		// **One ruling, one frame.** Every machine holds a different amount of the departed peer's
		// input — whatever happened to reach it — and each learns of the departure at a moment of its
		// own, so "stop waiting and hold the last input" freezes that seat on a different frame on
		// every machine. The host therefore says it for everyone, and then puts the match on one
		// confirmed frame: after the jump the seat is idle everywhere, from the same frame.
		this.pulse.announceGone(id);
		if (this.barrier.stage === 'running' && !this._pause) this.forceResync(`${id} is gone`, true);
	}

	/**
	 * "I am out of this match" — said out loud, once, on the way out.
	 *
	 * A player who leaves the match is not leaving the *room*: the pause menu's End game and a
	 * result-screen exit both put them back on a lobby screen they are still a member of. So the
	 * membership diff every other departure is spotted by (the game screen's room watch) never fires,
	 * and the only thing left to notice is the heartbeat going quiet — twelve seconds during which
	 * every remaining machine sits waiting for input from somebody who has closed the game screen.
	 * One reliable byte on the way out turns that into nothing at all.
	 */
	declareLeaving(): void {
		if (this.gone.has(this.link.selfId)) return;
		this.sendControl('all', { t: 'l' });
	}

	dispose(): void {
		this.barrier.dispose();
		this.pulse.dispose();
		this.offMessage();
		this.offMessage = () => {};
		this.frames.clear();
		this._pause = null;
		this.synced.clear();
		this.clearPauseRetry();
		this.observer.disposed?.(this);
	}

	//wire=======================================================================

	private sendControl(to: 'all' | string, msg: ControlMsg): void {
		this.link.send(to, CH_CONTROL, new TextEncoder().encode(JSON.stringify(msg)), true);
	}

	private receive(from: string, ch: number, data: Uint8Array): void {
		// The link carries the whole room, and the room may hold machines that are not in this match.
		if (!this.peerIds.includes(from)) return;
		if (ch === CH_INPUT) {
			// A disconnect ruling is authoritative for the rest of this match. An already-buffered
			// packet from that machine must not revive one of its seats on just one peer.
			if (this.gone.has(from)) return;
			this.pulse.noteAlive(from);
			this.decode(from, data);
			return;
		}
		if (ch === CH_BULK) {
			this.checkpoints.receive(from, data);
			return;
		}
		if (ch !== CH_CONTROL) return;
		// Anything arriving on the control channel is proof its sender is running. The generic
		// start barrier owns init/ready/start and atomically rejects malformed configs.
		this.pulse.noteAlive(from);
		if (this.barrier.receive(from, data)) return;
		if (this.pulse.receive(from, data)) return;
		let msg: ControlMsg;
		try {
			msg = JSON.parse(new TextDecoder().decode(data)) as ControlMsg;
		} catch {
			return; // a malformed control packet is not worth taking a match down for
		}
		if (msg.t === 'p') {
			// Anybody may stop the match — that is what makes it a pause and not a host command.
			this.enterPause(from, msg.f);
		} else if (msg.t === 'y' && from === this.hostId && !this.isHost) {
			if (!Array.isArray(msg.cp) || !msg.cp.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255))
				return;
			if (!this._pause) this.enterPause(msg.by, msg.f);
			const applied = this.checkpoints.receiveResult(from, Uint8Array.from(msg.cp));
			if (applied === 'recovered') {
				if (this._pause) this._pause = { ...this._pause, by: msg.by, syncedAt: msg.f };
				this.onPauseCb?.(this._pause);
				this.sendControl(this.hostId, { t: 'a', f: msg.f });
			} else {
				// Not acked, so the host will say it again ({@link armPauseRetry}) — but a sync that
				// keeps being refused is a stuck pause with a reason, and the reason belongs in the
				// console rather than in a Resume button that says "Synchronising players…" forever.
				if (this.observer.pauseSyncRefused) this.observer.pauseSyncRefused(msg.f, applied);
				else console.warn(`[netplay] pause sync at frame ${msg.f} not applied: ${applied}`);
			}
		} else if (msg.t === 'a' && this.isHost) {
			if (this._pause && msg.f === this._pause.syncedAt) this.confirmSync(from);
		} else if (msg.t === 'g' && from === this.hostId && !this.isHost) {
			this.markReady();
		} else if (msg.t === 'u') {
			// Checked, not assumed: `send` reaches every member, and a machine that was neither the
			// pauser nor the host restarting the match is the one thing this whole exchange is for.
			if (this._pause && (from === this._pause.by || from === this.hostId)) this.leavePause();
		} else if (msg.t === 'm' && from === this.hostId && !this.isHost) {
			this.applyStepMode(msg.on);
		} else if (msg.t === 'e' && from === this.hostId && !this.isHost) {
			if (!this._stepMode) this.applyStepMode(true);
			this.onStepCb?.(msg.n);
		} else if (msg.t === 'l') {
			// Nobody's permission needed and nobody's ruling to make: this is that machine reporting
			// about itself, which is the one thing a peer is always the authority on.
			this.declareGone(from, 'left');
		} else if (msg.t === 'z' && this.isHost) {
			// A guest cannot repair itself — see {@link requestResync}. The cooldown inside
			// `forceResync` is what stops four stuck machines asking four times for one jump.
			this.forceResync(`${from} was stuck: ${String(msg.why).slice(0, 40)}`);
		}
	}

	/**
	 * One input packet: the newest frame plus the {@link redundancy} before it, for this machine's
	 * slots only.
	 *
	 *     u32 head frame · u8 frame count · u8 slot count · u8[] slot indices
	 *     · then (frame count × slot count) inputs of `game.inputCodec.bytes` each, oldest first
	 *
	 * The input width is the game's (`MatchGame.inputCodec`). A two-byte input (two −4…4 axes a
	 * nibble each, two buttons a bit each) for four seats over eight frames is 74 bytes, well inside the 1200-byte datagram budget, which is a hard limit and not
	 * a target. A wider input simply buys fewer redundant frames: {@link redundancyFor} sizes it.
	 */
	private encode(head: number): Uint8Array {
		const slots = this.localSlots;
		// Every row the slowest receiver has not acknowledged rides again, within the byte cap — and
		// never a row this machine did not sample: the rows before `sentFrom` are idle by agreement,
		// and a row it has let go of must not be invented as idle for somebody still waiting on it.
		// On a transport that drops nothing, "not acknowledged" is simply "not sent yet".
		const acked = this.link.unreliableOk ? this.ackedThrough() : this.wiredTo;
		const wanted = Math.max(this.sentFrom, head - this.redundancyFor(slots.length, head - acked) + 1);
		const frames: Input[][] = [];
		let first = head + 1;
		for (let f = head; f >= wanted && this.sent.has(f); f--) frames.unshift(this.sent.get((first = f))!);
		const payload = encodeInputPacket({ headFrame: head, slots, frames, codec: this.game.inputCodec });
		// Acknowledged rows are kept a while longer: a raised delay or budget widens the window back.
		for (const f of this.sent.keys()) {
			if (f >= Math.min(first, acked + 1, this.reliableTo + 1) - SENT_SLACK_FRAMES) break;
			this.sent.delete(f);
		}
		this.ackMatrix[this.peerIndex] = [...this.watermarks];
		this.packetStale = false;
		const out = encodeInputRelay({
			originPeer: this.peerIndex,
			timeline: this.timeline & 0xff,
			watermarks: this.watermarks,
			digest: this.historyDigest(),
			payload,
		});
		if (this.observer.packetSent)
			this.observer.packetSent(
				packetInfo('me', head, frames.length, slots, frames.at(-1) ?? [], out.length, (ip) =>
					describeMatchInput(this.game, ip)
				)
			);
		return out;
	}

	/**
	 * The newest of this machine's rows that every peer still in the match holds unbroken.
	 *
	 * Only machines with a seat are asked: an acknowledgement rides on an input packet, and a
	 * machine with no seat sends none.
	 */
	private ackedThrough(): number {
		let acked = this.sentTo;
		for (let peer = 0; peer < this.peerIds.length; peer++) {
			if (peer === this.peerIndex || this.gone.has(this.peerIds[peer]!) || this.slotsByPeer[peer]!.length === 0)
				continue;
			acked = Math.min(acked, this.ackMatrix[peer]![this.peerIndex]!);
		}
		return acked;
	}

	/** The resend horizon follows the active delay/prediction budget, while the wire cap remains
	 * absolute. A fixed eight-frame packet becomes insufficient as soon as the host raises either
	 * slider; the byte calculation also keeps future 8-seat games below Steam's 1200-byte limit. */
	private redundancyFor(slotCount: number, backlogFrames: number): number {
		return inputRedundancy({
			unreliable: this.link.unreliableOk,
			slotCount,
			inputBytes: this.game.inputCodec.bytes,
			maxPacketBytes:
				this.link.maxUnreliableBytes - inputRelayHeaderBytes(this.peerIds.length, HISTORY_DIGEST_FRAMES),
			delayFrames: this.inputDelay,
			rollbackFrames: this.rollbackFrames,
			reliableFrames: REDUNDANCY_TCP,
			minimumUnreliableFrames: REDUNDANCY_UDP,
			backlogFrames: Math.max(0, backlogFrames),
		});
	}

	private decode(from: string, data: Uint8Array): void {
		const relay = decodeInputRelay(data, {
			peerCount: this.peerIds.length,
			maxBytes: this.link.maxUnreliableBytes,
		});
		if (!relay) return;
		// From before a hard jump: it describes rows this machine has re-founded since.
		if (relay.timeline !== (this.timeline & 0xff)) return;
		const originId = this.peerIds[relay.originPeer];
		if (!originId || this.gone.has(originId)) return;
		// Its own packet, come back round the mesh.
		if (relay.originPeer === this.peerIndex) return;
		// A packet speaks for the machine that sent it — or, on a mesh, arrives from the one peer
		// designated to carry that origin's packets on. From anybody else it is one machine putting
		// input in another's mouth, which the origin byte alone would let any peer do.
		const carrier = this.peerIds[(relay.originPeer + 1) % this.peerIds.length];
		if (from !== originId && !(this.link.topology === 'mesh' && from === carrier)) return;
		// Before the inputs, and whether or not they turn out to be usable: the digest is about the
		// sender's own past, so a packet whose input rows are all redundant repeats still carries a
		// fresh answer to "are we still running the same match".
		if (relay.digest) this.compareHistory(originId, relay.digest);
		const packet = decodeInputPacket(relay.payload, {
			codec: this.game.inputCodec,
			maxSlots: this.owners.length,
			maxBytes: this.link.maxUnreliableBytes - inputRelayHeaderBytes(this.peerIds.length),
		});
		if (!packet || packet.headFrame > this.floor + MAX_ROWS_AHEAD) return;
		this.heads[relay.originPeer] = Math.max(this.heads[relay.originPeer]!, packet.headFrame);
		// An acknowledgement only ever grows on one timeline, so a datagram that was overtaken on
		// the way must not take one back.
		const acks = this.ackMatrix[relay.originPeer]!;
		for (let peer = 0; peer < acks.length; peer++) {
			// Nobody holds a row of this machine's that it has not sent: believing it would stop the
			// row from ever being sent again.
			const ack =
				peer === this.peerIndex ? Math.min(relay.watermarks[peer]!, this.sentTo) : relay.watermarks[peer]!;
			if (ack <= acks[peer]!) continue;
			acks[peer] = ack;
			if (peer === this.peerIndex) this.packetStale = true;
		}
		this.measureSkew(relay.originPeer, packet.headFrame, relay.watermarks);
		// A peer may only fill the slots it owns. Not paranoia about cheating — this is what
		// stops one machine's stale roster from writing over another seat's input and desyncing
		// everyone quietly instead of loudly. Keep -1 markers so a valid sibling slot in the same
		// packet retains the pre-extraction first-write behaviour.
		const slots = packet.slots.map((slot) => (this.owners[slot] === originId ? slot : -1));
		const firstFrame = packet.headFrame - packet.frames.length + 1;
		for (let i = 0; i < packet.frames.length; i++) this.put(firstFrame + i, slots, packet.frames[i]!);
		this.advanceWatermark(relay.originPeer);
		if (this.observer.packetReceived)
			this.observer.packetReceived(
				packetInfo(
					from === originId ? originId : `${originId} via ${from}`,
					packet.headFrame,
					packet.frames.length,
					slots,
					packet.frames.at(-1) ?? [],
					data.length,
					(ip) => describeMatchInput(this.game, ip)
				)
			);
		// Exactly one designated carrier adds a second mesh path. Forwarding on a relay would add
		// two server hops, and forwarding forwarded packets would form a broadcast loop.
		if (
			this.link.topology === 'mesh' &&
			from === originId &&
			this.link.selfId === carrier &&
			this.relayedHead.get(relay.originPeer) !== packet.headFrame
		) {
			this.relayedHead.set(relay.originPeer, packet.headFrame);
			this.link.send('all', CH_INPUT, data, false);
		}
	}

	/** First write wins: a redundant copy of a frame already held says the same thing, and a
	 *  packet that overtook its predecessor must not be undone by it arriving late. */
	private put(frame: number, slots: readonly number[], ips: readonly Input[]): void {
		if (frame < this.floor) return; // simulated and forgotten: nothing will ever read it
		let row = this.frames.get(frame);
		if (!row) this.frames.set(frame, (row = this.owners.map(() => undefined)));
		for (let i = 0; i < slots.length; i++) {
			const s = slots[i]!;
			if (s < 0 || row[s] !== undefined) continue;
			row[s] = ips[i]!;
			this.lastSeen.set(s, ips[i]!);
		}
	}

	/** Move a peer's acknowledgement up over every row now held unbroken for all of its seats. */
	private advanceWatermark(peer: number): void {
		const slots = this.slotsByPeer[peer]!;
		if (slots.length === 0) return;
		let mark = Math.max(this.watermarks[peer]!, this.floor - 1);
		for (;;) {
			const row = this.frames.get(mark + 1);
			if (!row || !slots.every((slot) => row[slot] !== undefined)) break;
			mark++;
		}
		if (mark === this.watermarks[peer]) return;
		this.watermarks[peer] = mark;
		this.packetStale = true;
	}
}

/**
 * One packet, in the shape an observer is handed — see {@link MatchPacketInfo}.
 *
 * Built from what was actually encoded or decoded rather than re-read from the buffer afterwards,
 * because "what did I put on the wire" and "what do I hold now" are different questions and it is
 * the first one that answers "why is that seat not moving".
 */
function packetInfo<Input>(
	from: string,
	head: number,
	frames: number,
	slots: readonly number[],
	ips: readonly (Input | undefined)[],
	bytes: number,
	describe: (input: Input) => string
): MatchPacketInfo {
	return {
		at: performance.now(),
		from,
		frame: head,
		frames,
		slots: [...slots],
		inputs: slots.map((s, i) => {
			const ip = ips[i];
			return `s${s}: ${ip !== undefined ? describe(ip) : '—'}`;
		}),
		bytes,
	};
}

/**
 * Who drives each entry of the match config's `players`, in that array's own order.
 *
 * Human seats first, in the order the lobby lists them, then the CPU roster — and the game's own
 * config builder must lay out `players` in exactly the same order, because the two lists index each
 * other and every machine has to agree on both. Kept beside the session rather than inside it so
 * that the one line tying the two together is visible.
 *
 * **This rests on every peer seeing the room's members in the same order**, and it is worth naming
 * because it is invisible until it breaks: a slot index is what one machine says to another about
 * a seat, so two peers ordering the roster differently would each fill the other's seat. A lobby
 * server that sends its member list as one server-side array in join order satisfies it by
 * construction; any other transport has to be checked against it rather than assumed to.
 */
export function seatOwners(seatMemberIds: readonly string[], cpuCount: number): (string | null)[] {
	return [...seatMemberIds, ...Array.from({ length: cpuCount }, () => null)];
}
