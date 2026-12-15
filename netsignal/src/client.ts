import {
	PROTOCOL_VERSION,
	ROUTES,
	type AnswerRes,
	type ErrorRes,
	type HealthRes,
	type HostReq,
	type HostRes,
	type JoinRes,
	type RoomsRes,
} from './protocol.ts';
import {
	DEFAULT_POLICY,
	SignalError,
	type Answer,
	type Offer,
	type RoomId,
	type RoomInfo,
	type SignalErrorCode,
	type SignalPolicy,
	type SignalRoom,
} from './types.ts';

export const REQUEST_TIMEOUT_MS = 8000;
/** How often a joining player asks whether the host has answered. */
const ANSWER_POLL_MS = 700;

export type SignalClientOpts = {
	fetch?: typeof fetch;
	/** One request's deadline. Default {@link REQUEST_TIMEOUT_MS}. */
	timeoutMs?: number;
};

export type HostHandlers = {
	/** A player wants in. Resolve with this machine's description, or a refusal. */
	onOffer(offer: Offer): Promise<Answer>;
	/** A refresh failed. The hosting keeps trying; this is for telling the player. */
	onError?(err: SignalError): void;
};

export type JoinOpts = {
	name?: string;
	signal?: AbortSignal;
	/** Give up waiting for the host after this long. Default: the server's offer lifetime. */
	timeoutMs?: number;
};

/** Turn what a player typed into a base URL, or null when it cannot be one. */
export function signalBaseUrl(input: string): string | null {
	const raw = input.trim().replace(/\/+$/, '');
	if (!raw) return null;
	try {
		const url = new URL(/^https?:/i.test(raw) ? raw : `https://${raw}`);
		if (!url.hostname) return null;
		return `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname}`;
	} catch {
		return null;
	}
}

/**
 * The two sides of a rendezvous: keep a room listed and collect the offers left for it, or read
 * the list and leave an offer. `fetch` and timers only.
 */
export class SignalClient {
	readonly base: string;
	readonly game: string;
	private readonly fetchFn: typeof fetch;
	private readonly timeoutMs: number;

	constructor(base: string, game: string, opts: SignalClientOpts = {}) {
		this.base = base.replace(/\/+$/, '');
		this.game = game;
		this.fetchFn = opts.fetch ?? ((...args) => fetch(...args));
		this.timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
	}

	async health(signal?: AbortSignal): Promise<HealthRes> {
		return this.request<HealthRes>('GET', ROUTES.health, undefined, signal);
	}

	async list(signal?: AbortSignal): Promise<SignalRoom[]> {
		const res = await this.request<RoomsRes>(
			'GET',
			`${ROUTES.rooms}?game=${encodeURIComponent(this.game)}`,
			undefined,
			signal
		);
		return res.rooms;
	}

	/** Open a room and keep it listed until the returned {@link Hosting} is closed. */
	async host(room: RoomInfo, handlers: HostHandlers): Promise<Hosting> {
		const first = await this.request<HostRes>('POST', ROUTES.host, { game: this.game, room } satisfies HostReq);
		return new Hosting(this, first, room, handlers);
	}

	/** Leave an offer for a room and wait for the host's answer. Resolves with its description. */
	async join(id: RoomId, sdp: string, opts: JoinOpts = {}): Promise<string> {
		const res = await this.request<JoinRes>(
			'POST',
			ROUTES.join,
			{ game: this.game, id, name: opts.name ?? '', sdp },
			opts.signal
		);
		const deadline = Date.now() + (opts.timeoutMs ?? res.policy.offerTtlMs);
		const path = `${ROUTES.answer}?id=${id}&offer=${res.offer}`;
		for (;;) {
			await sleep(ANSWER_POLL_MS, opts.signal);
			const { answer } = await this.request<AnswerRes>('GET', path, undefined, opts.signal);
			if (answer) {
				if ('refused' in answer) throw new SignalError('refused', answer.refused, 403);
				return answer.sdp;
			}
			if (Date.now() >= deadline) throw new SignalError('timeout', 'the host did not answer', 0);
		}
	}

	/** @internal */
	async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
		const sep = path.includes('?') ? '&' : '?';
		const timeout = AbortSignal.timeout(this.timeoutMs);
		let res: Response;
		try {
			res = await this.fetchFn(`${this.base}${path}${sep}v=${PROTOCOL_VERSION}`, {
				method,
				headers: body === undefined ? undefined : { 'content-type': 'application/json' },
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			});
		} catch (err) {
			if (signal?.aborted) throw err;
			throw new SignalError('network', `cannot reach ${this.base}`, 0);
		}
		let parsed: unknown = null;
		try {
			parsed = await res.json();
		} catch {
			// handled below: a reply that is not JSON is not this server
		}
		if (!res.ok) {
			const e = (parsed as ErrorRes | null)?.error;
			throw new SignalError(
				(e?.code as SignalErrorCode) ?? 'unavailable',
				e?.message ?? `HTTP ${res.status}`,
				res.status
			);
		}
		if (parsed === null)
			throw new SignalError('unavailable', `${this.base} is not a signalling server`, res.status);
		return parsed as T;
	}
}

/**
 * A listed room. Refreshes on the server's heartbeat, and collects offers on its faster poll
 * interval for as long as the room is joinable — a room that takes nobody costs one request per
 * heartbeat.
 */
export class Hosting {
	readonly id: RoomId;
	private readonly client: SignalClient;
	private readonly secret: string;
	private readonly handlers: HostHandlers;
	private policy: SignalPolicy = DEFAULT_POLICY;
	private room: RoomInfo;
	private dirty = false;
	private announcedAt = Date.now();
	private timer: ReturnType<typeof setTimeout> | null = null;
	private busy = false;
	private closed = false;

	/** @internal */
	constructor(client: SignalClient, first: HostRes, room: RoomInfo, handlers: HostHandlers) {
		this.client = client;
		this.id = first.id;
		this.secret = first.secret;
		this.room = room;
		this.handlers = handlers;
		this.policy = first.policy;
		this.deliver(first.offers);
		this.schedule();
	}

	/** Replace what the list says about this room. Sent at once. */
	update(room: RoomInfo): void {
		if (this.closed || same(room, this.room)) return;
		this.room = room;
		this.dirty = true;
		this.schedule(0);
	}

	/** Take the room off the list. `keepalive` lets the request outlive a closing page. */
	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		try {
			await this.client.request('POST', ROUTES.drop, { game: this.client.game, secret: this.secret });
		} catch {
			// the record expires by itself
		}
	}

	private schedule(delay?: number): void {
		if (this.closed) return;
		if (this.timer) clearTimeout(this.timer);
		const untilHeartbeat = Math.max(0, this.announcedAt + this.policy.heartbeatMs - Date.now());
		const wait = delay ?? (this.room.joinable ? Math.min(this.policy.pollMs, untilHeartbeat) : untilHeartbeat);
		this.timer = setTimeout(() => void this.tick(), wait);
		(this.timer as { unref?: () => void }).unref?.();
	}

	private async tick(): Promise<void> {
		if (this.closed) return;
		if (this.busy) return this.schedule(50);
		this.busy = true;
		const announce = this.dirty || Date.now() - this.announcedAt >= this.policy.heartbeatMs;
		this.dirty = false;
		try {
			const res = await this.client.request<HostRes>('POST', ROUTES.host, {
				game: this.client.game,
				secret: this.secret,
				room: announce ? this.room : undefined,
			} satisfies HostReq);
			if (announce) this.announcedAt = Date.now();
			this.policy = res.policy;
			this.deliver(res.offers);
		} catch (err) {
			if (announce) this.dirty = true;
			if (err instanceof SignalError) this.handlers.onError?.(err);
		} finally {
			this.busy = false;
			this.schedule();
		}
	}

	private deliver(offers: readonly Offer[]): void {
		for (const offer of offers) {
			void this.handlers
				.onOffer(offer)
				.catch((): Answer => ({ refused: 'error' }))
				.then((answer) => {
					if (this.closed) return;
					return this.client.request('POST', ROUTES.answer, {
						game: this.client.game,
						secret: this.secret,
						offer: offer.id,
						answer,
					});
				})
				.catch((err) => {
					if (err instanceof SignalError) this.handlers.onError?.(err);
				});
		}
	}
}

function same(a: RoomInfo, b: RoomInfo): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(signal!.reason);
		};
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}
