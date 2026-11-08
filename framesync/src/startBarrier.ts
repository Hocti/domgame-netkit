import { systemSessionClock, type CancelTimer, type SessionClock } from './clock.js';

export type ReliableTarget = string | 'all';

/** The reliable byte lane needed by the start barrier. */
export interface ReliablePort {
	readonly selfId: string;
	send(to: ReliableTarget, data: Uint8Array): void;
}

/** Game-owned conversion at the public library boundary. */
export interface ValueCodec<Value> {
	encode(value: Value): unknown;
	decode(value: unknown): Value | undefined;
}

export type StartBarrierMessage<Config> =
	| { t: 'i'; cfg: Config }
	| { t: 'r' }
	| { t: 's' }
	| { t: 'j'; progress: number };

export type StartBarrierStage = 'init' | 'ready' | 'running';

export type StartBarrierOptions<Config> = {
	port: ReliablePort;
	isHost: boolean;
	hostId: string;
	peerIds: readonly string[];
	/** Required on the host; ignored on guests until the host's init lands. */
	config?: Config;
	codec: ValueCodec<Config>;
	/** Restore machine-local fields after adopting the host-authored config. */
	adopt?: (hostConfig: Config) => Config;
	clock?: SessionClock;
	initResendMs?: number;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Host-authored prepare/ready/start barrier for a deterministic frame session.
 *
 * The class owns only the reliable control exchange. Loading the game view remains the caller's
 * responsibility: call {@link declareReady} only after that work is complete.
 */
export class StartBarrier<Config> {
	private readonly port: ReliablePort;
	private readonly isHost: boolean;
	private readonly hostId: string;
	private readonly peerIds: string[];
	private readonly codec: ValueCodec<Config>;
	private readonly adopt: (config: Config) => Config;
	private readonly clock: SessionClock;
	private readonly initResendMs: number;
	private readonly acked = new Set<string>();
	private readonly gone = new Set<string>();
	private cancelPublish: CancelTimer | undefined;
	private configValue: Config | undefined;
	private stageValue: StartBarrierStage;
	private onConfigCallback?: (config: Config) => void;
	private onStartCallback?: () => void;
	private onProgressCallback?: (peerId: string, progress: number) => void;

	constructor(options: StartBarrierOptions<Config>) {
		this.port = options.port;
		this.isHost = options.isHost;
		this.hostId = options.hostId;
		this.peerIds = [...options.peerIds];
		this.codec = options.codec;
		this.adopt = options.adopt ?? ((value) => value);
		this.clock = options.clock ?? systemSessionClock;
		this.initResendMs = options.initResendMs ?? 400;
		this.configValue = this.isHost ? options.config : undefined;
		if (this.isHost && this.configValue === undefined) {
			throw new Error('StartBarrier: host requires config.');
		}
		this.stageValue = this.isHost ? 'ready' : 'init';
	}

	get stage(): StartBarrierStage {
		return this.stageValue;
	}

	get config(): Config | undefined {
		return this.configValue;
	}

	onConfig(callback: (config: Config) => void): void {
		this.onConfigCallback = callback;
		if (this.configValue !== undefined) callback(this.configValue);
	}

	onStart(callback: () => void): void {
		this.onStartCallback = callback;
		if (this.stageValue === 'running') callback();
	}

	/** Host-facing loading progress, normally reported every two seconds after the first two. */
	onProgress(callback: (peerId: string, progress: number) => void): void {
		this.onProgressCallback = callback;
	}

	reportProgress(progress: number): void {
		if (this.isHost || this.stageValue !== 'ready' || !Number.isFinite(progress)) return;
		this.send(this.hostId, { t: 'j', progress: Math.max(0, Math.min(100, Math.round(progress))) });
	}

	/** Caller has loaded the game view and can accept frame zero. */
	declareReady(): void {
		if (this.stageValue !== 'ready') return;
		if (!this.isHost) {
			this.send(this.hostId, { t: 'r' });
			return;
		}
		this.publish();
		this.ack(this.port.selfId);
	}

	/** Decode and apply a start-protocol packet. Returns false for unrelated/malformed bytes. */
	receive(from: string, data: Uint8Array): boolean {
		const message = decodeStartBarrierMessage(data, this.codec);
		if (!message) return false;
		if (message.t === 'i' && from === this.hostId && !this.isHost) {
			if (this.configValue !== undefined) return true;
			this.configValue = this.adopt(message.cfg);
			this.stageValue = 'ready';
			this.onConfigCallback?.(this.configValue);
			return true;
		}
		if (message.t === 'r' && this.isHost) {
			this.ack(from);
			return true;
		}
		if (message.t === 's' && from === this.hostId && !this.isHost) {
			this.start();
			return true;
		}
		if (message.t === 'j' && this.isHost && this.peerIds.includes(from)) {
			this.onProgressCallback?.(from, message.progress);
			return true;
		}
		return true;
	}

	dropPeer(id: string): void {
		if (this.gone.has(id)) return;
		this.gone.add(id);
		// Only re-check: the host's own ack is `declareReady`'s to give. Acking self here would start
		// the match on a host still loading, the moment its last guest dropped out.
		if (this.isHost) this.maybeStart();
	}

	dispose(): void {
		this.stopPublishing();
		this.onConfigCallback = undefined;
		this.onStartCallback = undefined;
		this.onProgressCallback = undefined;
	}

	private publish(): void {
		if (this.cancelPublish || this.configValue === undefined) return;
		const send = (): void => this.send('all', { t: 'i', cfg: this.configValue! });
		send();
		this.cancelPublish = this.clock.repeat(send, this.initResendMs);
	}

	private ack(peer: string): void {
		if (!this.isHost || this.stageValue === 'running') return;
		this.acked.add(peer);
		this.maybeStart();
	}

	private maybeStart(): void {
		if (!this.isHost || this.stageValue === 'running') return;
		if (!this.peerIds.every((id) => this.acked.has(id) || this.gone.has(id))) return;
		this.send('all', { t: 's' });
		this.start();
	}

	private start(): void {
		if (this.stageValue === 'running') return;
		this.stageValue = 'running';
		this.stopPublishing();
		this.onStartCallback?.();
	}

	private stopPublishing(): void {
		this.cancelPublish?.();
		this.cancelPublish = undefined;
	}

	private send(to: ReliableTarget, message: StartBarrierMessage<Config>): void {
		this.port.send(to, encodeStartBarrierMessage(message, this.codec));
	}
}

export function encodeStartBarrierMessage<Config>(
	message: StartBarrierMessage<Config>,
	codec: ValueCodec<Config>
): Uint8Array {
	const wire = message.t === 'i' ? { t: 'i', cfg: codec.encode(message.cfg) } : message;
	return encoder.encode(JSON.stringify(wire));
}

export function decodeStartBarrierMessage<Config>(
	data: Uint8Array,
	codec: ValueCodec<Config>
): StartBarrierMessage<Config> | undefined {
	let value: unknown;
	try {
		value = JSON.parse(decoder.decode(data));
	} catch {
		return undefined;
	}
	if (!isRecord(value) || typeof value.t !== 'string') return undefined;
	if (value.t === 'r' || value.t === 's') return { t: value.t };
	if (value.t === 'j') {
		return typeof value.progress === 'number' && Number.isFinite(value.progress) && value.progress >= 0 && value.progress <= 100
			? { t: 'j', progress: value.progress }
			: undefined;
	}
	if (value.t !== 'i') return undefined;
	const config = codec.decode(value.cfg);
	return config === undefined ? undefined : { t: 'i', cfg: config };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}
