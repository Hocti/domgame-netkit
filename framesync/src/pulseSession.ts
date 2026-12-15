import { systemSessionClock, type CancelTimer, type SessionClock } from './clock.js';
import type { ReliablePort, ReliableTarget } from './startBarrier.js';

export type Tuning = { delayFrames: number; rollbackFrames: number };
export type ScheduledTuning = Tuning & { effectiveFrame: number; sequence: number };

export type PulseMessage = {
	t: 'n';
	sequence: number;
	effectiveFrame: number;
	delayFrames: number;
	rollbackFrames: number;
	hashFrame: number;
	stateHash: number;
	pings: Record<string, number>;
	pairwise: Record<string, Record<string, number>>;
};
export type BeatMessage = { t: 'b'; sequence: number; frame: number; pings: Record<string, number> };
export type GoneMessage = { t: 'x'; peerId: string };
export type ProbeMessage = { t: 'q'; sequence: number };
export type ProbeReplyMessage = { t: 'o'; sequence: number };
export type PulseControlMessage = PulseMessage | BeatMessage | GoneMessage | ProbeMessage | ProbeReplyMessage;

export type PulseSessionOptions<State> = {
	port: ReliablePort;
	isHost: boolean;
	hostId: string;
	peerIds: readonly string[];
	/** Peers whose link the auto-tuner covers. Default all; a peer that only watches waits for nobody. */
	tunedPeerIds?: readonly string[];
	stage: () => 'init' | 'ready' | 'running';
	hashState: (state: State) => number;
	initialTuning: Tuning;
	frameDurationMs: number;
	clock?: SessionClock;
	pulseMs?: number;
	/** How often every peer's round trip is measured, and shown to be there. Default `pulseMs`. */
	probeMs?: number;
	/** How long a peer may be silent before {@link PulseSession.onContact} reports it. Default 2000. */
	interruptedMs?: number;
	pulseLeadFrames?: number;
	peerTimeoutMs?: number;
	handshakeTimeoutMs?: number;
	maxTuningFrames?: number;
};

type Rtt = { srtt: number; rttvar: number };
/** A round trip this long is an outage being waited out, not the latency of the link. */
const OUTAGE_SAMPLE_MS = 2000;

type AutoTrack = { value: number; streak: number };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Delay-first tuning from Jacobson-Karels RTT statistics. */
export function delayFirstTuning(srttMs: number, rttvarMs: number, frameDurationMs: number, maxFrames: number): Tuning {
	if (
		![srttMs, rttvarMs, frameDurationMs, maxFrames].every(Number.isFinite) ||
		frameDurationMs <= 0 ||
		maxFrames < 1
	) {
		throw new RangeError('delayFirstTuning requires finite non-negative RTT values and positive frame limits.');
	}
	const needed = Math.ceil((Math.max(0, srttMs) / 2 + 2 * Math.max(0, rttvarMs)) / frameDurationMs) + 1;
	const delaySoftCap = Math.max(1, Math.floor(maxFrames * (2 / 3)));
	const delayFrames = clamp(needed, 1, delaySoftCap);
	const rollbackFrames = clamp(needed - delayFrames, 0, maxFrames - delayFrames);
	return { delayFrames, rollbackFrames };
}

/**
 * Host-authored tuning, heartbeat, RTT and same-frame hash comparison.
 *
 * The game injects its state hash and snapshot callback. The protocol never imports a simulation,
 * transport, room, renderer or game type.
 */
export class PulseSession<State> {
	private readonly port: ReliablePort;
	private isHost: boolean;
	private hostId: string;
	private readonly peerIds: string[];
	private readonly tunedPeerIds: ReadonlySet<string>;
	private readonly stage: () => 'init' | 'ready' | 'running';
	private readonly hashState: (state: State) => number;
	private readonly frameDurationMs: number;
	private readonly clock: SessionClock;
	private readonly pulseMs: number;
	private readonly probeMs: number;
	private readonly interruptedMs: number;
	private readonly pulseLeadFrames: number;
	private readonly peerTimeoutMs: number;
	private readonly handshakeTimeoutMs: number;
	private readonly maxTuningFrames: number;
	private cancelTimer: CancelTimer | undefined;
	private delayFramesValue: number;
	private rollbackFramesValue: number;
	private pending: ScheduledTuning | null = null;
	private sequence = 0;
	private lastPulseAt: number;
	private lastTickAt: number;
	private lastProbeAt: number;
	/** Silence before this is this machine's own: it was not running to hear anybody. */
	private listeningFrom: number;
	private readonly interrupted = new Set<string>();
	/** Round trips begun before this, per peer, were held up by an outage. */
	private readonly outageUntil = new Map<string, number>();
	private readonly aliveAt = new Map<string, number>();
	private readonly gone = new Set<string>();
	private readonly rtt = new Map<string, Rtt>();
	private peerPings: Record<string, number> = {};
	private readonly sentAt = new Map<number, number>();
	private probeSequence = 0;
	private readonly probeSentAt = new Map<string, number>();
	private pairwiseRows: Record<string, Record<string, number>> = {};
	private autoDelayValue = false;
	private autoRollbackValue = false;
	private readonly autoWant: { delay?: AutoTrack; rollback?: AutoTrack } = {};
	private snapshotFn?: () => { frame: number; state: State };
	private wantedHash: { frame: number; hash: number } | null = null;
	private onTuningCallback?: (tuning: ScheduledTuning) => void;
	private onPeerLostCallback?: (id: string, wasHost: boolean) => void;
	private onContactCallback?: (id: string, inContact: boolean) => void;
	private onActivityCallback?: (id: string, at: number) => void;
	private onHashCallback?: (frame: number, mine: number, theirs: number) => void;

	constructor(options: PulseSessionOptions<State>) {
		this.port = options.port;
		this.isHost = options.isHost;
		this.hostId = options.hostId;
		this.peerIds = [...options.peerIds];
		this.tunedPeerIds = new Set(options.tunedPeerIds ?? options.peerIds);
		this.stage = options.stage;
		this.hashState = options.hashState;
		this.frameDurationMs = options.frameDurationMs;
		this.clock = options.clock ?? systemSessionClock;
		this.pulseMs = options.pulseMs ?? 5000;
		this.probeMs = options.probeMs ?? this.pulseMs;
		this.interruptedMs = options.interruptedMs ?? 2000;
		this.pulseLeadFrames = options.pulseLeadFrames ?? 60;
		this.peerTimeoutMs = options.peerTimeoutMs ?? this.pulseMs * 2 + 2000;
		this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 60000;
		this.maxTuningFrames = options.maxTuningFrames ?? 30;
		this.delayFramesValue = options.initialTuning.delayFrames;
		this.rollbackFramesValue = options.initialTuning.rollbackFrames;
		const now = this.clock.wallNow();
		for (const id of this.peerIds) this.aliveAt.set(id, now);
		this.lastPulseAt = now;
		this.lastTickAt = now;
		this.lastProbeAt = now;
		this.listeningFrom = now;
		this.cancelTimer = this.clock.repeat(() => this.tick(), Math.min(this.pulseMs, this.probeMs));
		if (this.isHost) this.publishPulse();
	}

	get delayFrames(): number {
		return this.delayFramesValue;
	}

	get rollbackFrames(): number {
		return this.rollbackFramesValue;
	}

	get autoDelay(): boolean {
		return this.autoDelayValue;
	}

	get autoRollback(): boolean {
		return this.autoRollbackValue;
	}

	/** Adopt a transport-authoritative host change while preserving the running pulse timeline. */
	adoptHost(hostId: string): void {
		if (!this.peerIds.includes(hostId) || this.gone.has(hostId))
			throw new Error('PulseSession: new host is not active.');
		this.hostId = hostId;
		this.isHost = hostId === this.port.selfId;
		this.pending = null;
		this.lastPulseAt = this.clock.wallNow();
		if (this.isHost) this.publishPulse();
	}

	snapshot(callback: () => { frame: number; state: State }): void {
		this.snapshotFn = callback;
	}

	onTuning(callback: (tuning: ScheduledTuning) => void): void {
		this.onTuningCallback = callback;
	}

	onPeerLost(callback: (id: string, wasHost: boolean) => void): void {
		this.onPeerLostCallback = callback;
	}

	/**
	 * A peer in a running match has gone silent, or is heard again. Silence past `peerTimeoutMs` ends
	 * in {@link onPeerLost} instead.
	 */
	onContact(callback: (id: string, inContact: boolean) => void): void {
		this.onContactCallback = callback;
	}

	/** How long ago this peer was last heard, leaving out time this machine itself was not running. */
	silentMs(id: string): number {
		const heard = Math.max(this.aliveAt.get(id) ?? 0, this.listeningFrom);
		return Math.max(0, this.clock.wallNow() - heard);
	}

	get timeoutMs(): number {
		return this.peerTimeoutMs;
	}

	onActivity(callback: (id: string, at: number) => void): void {
		this.onActivityCallback = callback;
	}

	onHashMismatch(callback: (frame: number, mine: number, theirs: number) => void): void {
		this.onHashCallback = callback;
	}

	noteAlive(id: string): void {
		if (!this.gone.has(id)) this.aliveAt.set(id, this.clock.wallNow());
	}

	setTuning(tuning: Partial<Tuning>): void {
		if (!this.isHost) return;
		const delayFrames = boundedFrame(tuning.delayFrames, this.delayFramesValue, this.maxTuningFrames);
		const rollbackFrames = boundedFrame(tuning.rollbackFrames, this.rollbackFramesValue, this.maxTuningFrames);
		if (delayFrames === this.delayFramesValue && rollbackFrames === this.rollbackFramesValue && !this.pending)
			return;
		this.publishPulse(delayFrames, rollbackFrames);
	}

	setAutoTuning(options: { delay?: boolean; rollback?: boolean }): void {
		if (!this.isHost) return;
		if (options.delay !== undefined) {
			this.autoDelayValue = options.delay;
			this.autoWant.delay = undefined;
		}
		if (options.rollback !== undefined) {
			this.autoRollbackValue = options.rollback;
			this.autoWant.rollback = undefined;
		}
	}

	pings(): Readonly<Record<string, number>> {
		if (!this.isHost) return this.peerPings;
		const result: Record<string, number> = {};
		for (const [id, value] of this.rtt) result[id] = Math.round(value.srtt);
		return result;
	}

	pairwisePings(): Readonly<Record<string, Readonly<Record<string, number>>>> {
		return this.pairwiseRows;
	}

	/** Apply scheduled tuning and compare any pending host hash at this exact frame. */
	advanceFrame(frame: number): void {
		if (this.pending && frame >= this.pending.effectiveFrame) {
			this.delayFramesValue = this.pending.delayFrames;
			this.rollbackFramesValue = this.pending.rollbackFrames;
			this.pending = null;
		}
		if (this.wantedHash) this.checkHash();
	}

	/** Decode and apply a pulse/beat/gone packet. */
	receive(from: string, data: Uint8Array): boolean {
		const message = decodePulseMessage(data);
		if (!message) return false;
		this.noteAlive(from);
		if (message.t === 'n' && from === this.hostId && !this.isHost) this.takePulse(message, from);
		else if (message.t === 'b' && this.isHost) {
			this.onActivityCallback?.(from, this.clock.monotonicNow());
			this.sampleRtt(from, message.sequence);
			this.pairwiseRows = { ...this.pairwiseRows, [from]: message.pings };
		} else if (message.t === 'x' && from === this.hostId && !this.isHost) this.declareGone(message.peerId);
		else if (message.t === 'q') this.send(from, { t: 'o', sequence: message.sequence });
		else if (message.t === 'o') this.sampleProbe(from, message.sequence);
		return true;
	}

	dropPeer(id: string): void {
		this.gone.add(id);
		this.rtt.delete(id);
		this.interrupted.delete(id);
	}

	/**
	 * Host only: tell every machine a peer is out, whatever told this one (a timeout, the room's
	 * own membership, the peer saying so). One author for the ruling is what lets every machine
	 * stop waiting for that peer on the same word.
	 */
	announceGone(id: string): void {
		if (this.isHost) this.send('all', { t: 'x', peerId: id });
	}

	tick(): void {
		const now = this.clock.wallNow();
		const asleep = now - this.lastTickAt;
		if (asleep > this.peerTimeoutMs) this.lastPulseAt = now;
		if (asleep > this.interruptedMs) this.listeningFrom = now;
		this.lastTickAt = now;
		this.checkLiveness();
		this.checkContact();
		if (now - this.lastProbeAt >= this.probeMs) {
			this.lastProbeAt = now;
			this.probePeers();
		}
		if (now - this.lastPulseAt < this.pulseMs) return;
		this.lastPulseAt = now;
		if (this.isHost) {
			const next = this.nextTuning();
			this.publishPulse(next.delayFrames, next.rollbackFrames);
		}
	}

	private checkContact(): void {
		if (this.stage() !== 'running') return;
		for (const id of this.peerIds) {
			if (id === this.port.selfId || this.gone.has(id)) continue;
			const out = this.silentMs(id) >= this.interruptedMs;
			if (out === this.interrupted.has(id)) continue;
			if (out) this.interrupted.add(id);
			else this.interrupted.delete(id);
			this.onContactCallback?.(id, !out);
		}
	}

	dispose(): void {
		this.cancelTimer?.();
		this.cancelTimer = undefined;
		this.rtt.clear();
		this.sentAt.clear();
		this.probeSentAt.clear();
		this.snapshotFn = undefined;
	}

	private nextTuning(): Tuning {
		let delayFrames = this.delayFramesValue;
		let rollbackFrames = this.rollbackFramesValue;
		if (!this.autoDelayValue && !this.autoRollbackValue) return { delayFrames, rollbackFrames };
		const worst = this.worstPeer();
		if (!worst) return { delayFrames, rollbackFrames };
		const wanted = delayFirstTuning(worst.srtt, worst.rttvar, this.frameDurationMs, this.maxTuningFrames);
		// With prediction off and held off, nothing covers what the delay leaves: it takes all of it.
		const alone = !this.autoRollbackValue && rollbackFrames === 0;
		const delayWanted = alone
			? Math.min(this.maxTuningFrames, wanted.delayFrames + wanted.rollbackFrames)
			: wanted.delayFrames;
		if (this.autoDelayValue) delayFrames = this.hysteresis('delay', delayWanted, delayFrames);
		// A delay set by hand leaves its own remainder for prediction to cover, not the tuner's.
		const rollbackWanted = this.autoDelayValue
			? wanted.rollbackFrames
			: Math.max(
					0,
					Math.min(
						this.maxTuningFrames - delayFrames,
						wanted.delayFrames + wanted.rollbackFrames - delayFrames
					)
				);
		if (this.autoRollbackValue) rollbackFrames = this.hysteresis('rollback', rollbackWanted, rollbackFrames);
		return { delayFrames, rollbackFrames };
	}

	private worstPeer(): Rtt | null {
		let worst: Rtt | null = null;
		for (const [id, value] of this.rtt) {
			if (this.gone.has(id) || !this.tunedPeerIds.has(id)) continue;
			if (!worst || value.srtt > worst.srtt) worst = value;
		}
		return worst;
	}

	private hysteresis(key: 'delay' | 'rollback', wanted: number, current: number): number {
		if (Math.abs(wanted - current) < 1) {
			this.autoWant[key] = undefined;
			return current;
		}
		// Two readings on the same side of the current value in a row, and the move is to the one
		// nearer it: a jittery link that wants 25, then 26, then 23 still gets moved, cautiously.
		const previous = this.autoWant[key];
		const sameSide = !!previous && Math.sign(previous.value - current) === Math.sign(wanted - current);
		const next = { value: wanted, streak: sameSide ? previous!.streak + 1 : 1 };
		this.autoWant[key] = next;
		if (next.streak < 2) return current;
		return wanted > current ? Math.min(wanted, previous!.value) : Math.max(wanted, previous!.value);
	}

	private sampleRtt(from: string, sequence: number): void {
		const sent = this.sentAt.get(sequence);
		if (sent !== undefined) this.sampleFrom(from, sent);
	}

	private sampleFrom(from: string, sent: number): void {
		if (sent < (this.outageUntil.get(from) ?? Number.NEGATIVE_INFINITY)) return;
		const now = this.clock.monotonicNow();
		const sample = now - sent;
		if (sample > OUTAGE_SAMPLE_MS) {
			this.outageUntil.set(from, now);
			return;
		}
		const previous = this.rtt.get(from);
		this.rtt.set(
			from,
			previous
				? {
						rttvar: previous.rttvar + 0.25 * (Math.abs(previous.srtt - sample) - previous.rttvar),
						srtt: previous.srtt + 0.125 * (sample - previous.srtt),
					}
				: { srtt: sample, rttvar: sample / 2 }
		);
	}

	private probePeers(): void {
		const sequence = ++this.probeSequence;
		const now = this.clock.monotonicNow();
		for (const id of this.peerIds) {
			if (id === this.port.selfId || this.gone.has(id)) continue;
			this.probeSentAt.set(`${sequence}:${id}`, now);
			this.send(id, { t: 'q', sequence });
		}
		for (const key of this.probeSentAt.keys()) {
			const oldSequence = Number(key.slice(0, key.indexOf(':')));
			if (oldSequence <= sequence - 4) this.probeSentAt.delete(key);
		}
	}

	private sampleProbe(from: string, sequence: number): void {
		const key = `${sequence}:${from}`;
		const sent = this.probeSentAt.get(key);
		if (sent === undefined) return;
		this.probeSentAt.delete(key);
		this.sampleFrom(from, sent);
		this.pairwiseRows = { ...this.pairwiseRows, [this.port.selfId]: { ...this.pings() } };
	}

	private publishPulse(delayFrames = this.delayFramesValue, rollbackFrames = this.rollbackFramesValue): void {
		if (!this.isHost) return;
		const snapshot = this.snapshotFn?.();
		const effectiveFrame = (snapshot?.frame ?? 0) + this.pulseLeadFrames;
		const sequence = ++this.sequence;
		this.lastPulseAt = this.clock.wallNow();
		this.pending = { effectiveFrame, delayFrames, rollbackFrames, sequence };
		this.onTuningCallback?.(this.pending);
		this.sentAt.set(sequence, this.clock.monotonicNow());
		for (const old of this.sentAt.keys()) if (old <= sequence - 4) this.sentAt.delete(old);
		this.send('all', {
			t: 'n',
			sequence,
			effectiveFrame,
			delayFrames,
			rollbackFrames,
			hashFrame: snapshot?.frame ?? -1,
			stateHash: snapshot ? this.hashState(snapshot.state) : 0,
			pings: { ...this.pings() },
			pairwise: { ...this.pairwiseRows, [this.port.selfId]: { ...this.pings() } },
		});
	}

	private takePulse(message: PulseMessage, from: string): void {
		this.onActivityCallback?.(from, this.clock.monotonicNow());
		if (message.sequence > this.sequence) {
			this.sequence = message.sequence;
			this.pending = {
				effectiveFrame: message.effectiveFrame,
				delayFrames: message.delayFrames,
				rollbackFrames: message.rollbackFrames,
				sequence: message.sequence,
			};
			this.onTuningCallback?.(this.pending);
		}
		if (message.hashFrame >= 0) this.wantedHash = { frame: message.hashFrame, hash: message.stateHash };
		this.peerPings = message.pings;
		this.pairwiseRows = message.pairwise;
		this.checkHash();
		this.send(from, { t: 'b', sequence: this.sequence, frame: this.currentFrame(), pings: { ...this.pings() } });
	}

	private checkHash(): void {
		const wanted = this.wantedHash;
		if (!wanted) return;
		const snapshot = this.snapshotFn?.();
		if (!snapshot || snapshot.frame < wanted.frame) return;
		this.wantedHash = null;
		if (snapshot.frame > wanted.frame) return;
		const mine = this.hashState(snapshot.state);
		if (mine !== wanted.hash) this.onHashCallback?.(wanted.frame, mine, wanted.hash);
	}

	private currentFrame(): number {
		return this.snapshotFn?.().frame ?? 0;
	}

	private checkLiveness(): void {
		const timeout = this.stage() === 'running' ? this.peerTimeoutMs : this.handshakeTimeoutMs;
		for (const id of this.peerIds) {
			if (id === this.port.selfId || this.gone.has(id) || this.silentMs(id) <= timeout) continue;
			if (!this.isHost && id !== this.hostId) continue;
			this.declareGone(id);
		}
	}

	private declareGone(id: string): void {
		if (this.gone.has(id)) return;
		this.dropPeer(id);
		this.onPeerLostCallback?.(id, id === this.hostId);
	}

	private send(to: ReliableTarget, message: PulseControlMessage): void {
		this.port.send(to, encoder.encode(JSON.stringify(message)));
	}
}

export function decodePulseMessage(data: Uint8Array): PulseControlMessage | undefined {
	let value: unknown;
	try {
		value = JSON.parse(decoder.decode(data));
	} catch {
		return undefined;
	}
	if (!isRecord(value) || typeof value.t !== 'string') return undefined;
	if (value.t === 'b') {
		return uint(value.sequence) && uint(value.frame) && isNumberRecord(value.pings)
			? { t: 'b', sequence: value.sequence, frame: value.frame, pings: value.pings }
			: undefined;
	}
	if (value.t === 'x') return typeof value.peerId === 'string' ? { t: 'x', peerId: value.peerId } : undefined;
	if (value.t === 'q' || value.t === 'o')
		return uint(value.sequence) ? { t: value.t, sequence: value.sequence } : undefined;
	if (value.t !== 'n') return undefined;
	if (
		!uint(value.sequence) ||
		!uint(value.effectiveFrame) ||
		!uint(value.delayFrames) ||
		!uint(value.rollbackFrames) ||
		!safeInteger(value.hashFrame) ||
		!safeInteger(value.stateHash) ||
		!isNumberRecord(value.pings) ||
		!isNumberMatrix(value.pairwise)
	)
		return undefined;
	return {
		t: 'n',
		sequence: value.sequence,
		effectiveFrame: value.effectiveFrame,
		delayFrames: value.delayFrames,
		rollbackFrames: value.rollbackFrames,
		hashFrame: value.hashFrame,
		stateHash: value.stateHash,
		pings: value.pings,
		pairwise: value.pairwise,
	};
}

function boundedFrame(value: number | undefined, fallback: number, max: number): number {
	return value !== undefined && Number.isFinite(value) ? clamp(Math.round(value), 0, max) : fallback;
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function uint(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0;
}

function safeInteger(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNumberRecord(value: unknown): value is Record<string, number> {
	return (
		isRecord(value) && Object.values(value).every((entry) => typeof entry === 'number' && Number.isFinite(entry))
	);
}

function isNumberMatrix(value: unknown): value is Record<string, Record<string, number>> {
	return isRecord(value) && Object.values(value).every(isNumberRecord);
}
