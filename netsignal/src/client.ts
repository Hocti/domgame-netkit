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
	type TurnReq,
	type TurnRes,
} from './protocol.ts';
import {
	DEFAULT_POLICY,
	SignalError,
	type Answer,
	type Listing,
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
/** The longest pause between two attempts at something that keeps failing. */
const MAX_BACKOFF_MS = 15_000;
/** How often a host told to {@link Hosting.watch} collects offers. */
const WATCH_POLL_MS = 800;
/** Refreshes that fail in a row before the server counts as out of reach. One is an ordinary blip. */
const UNREACHABLE_AFTER = 2;
const TURN_TIMEOUT_MS = 3000;

type CachedTurn = { iceServers: RTCIceServer[]; refreshAt: number };

export type SignalClientOpts = {
	fetch?: typeof fetch;
	/** Persistent opaque key for this host's fixed rooms. Generate it from secure random data. */
	fixedRoomKey?: string;
	/** One request's deadline. Default {@link REQUEST_TIMEOUT_MS}. */
	timeoutMs?: number;
};

export type HostHandlers = {
	/** A player wants in. Resolve with this machine's description, or a refusal. */
	onOffer(offer: Offer): Promise<Answer>;
	/** A refresh failed. The hosting keeps trying; this is for telling the player. */
	onError?(err: SignalError): void;
	/**
	 * False after two refreshes in a row failed: new players may not find the room. True once the
	 * server answers again, and the room is listed as before.
	 */
	onReachable?(reachable: boolean): void;
};

export type JoinOpts = {
	name?: string;
	password?: string;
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
	private fixedRoomKey?: string;
	private readonly fetchFn: typeof fetch;
	private readonly timeoutMs: number;
	private guestTurn?: { id: RoomId; password?: string; value: CachedTurn };

	constructor(base: string, game: string, opts: SignalClientOpts = {}) {
		this.base = base.replace(/\/+$/, '');
		this.game = game;
		this.fixedRoomKey = opts.fixedRoomKey;
		this.fetchFn = opts.fetch ?? ((...args) => fetch(...args));
		this.timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
	}

	async health(signal?: AbortSignal): Promise<HealthRes> {
		return this.request<HealthRes>('GET', ROUTES.health, undefined, signal);
	}

	/** Issue a public player ID. The game persists it for later connections. */
	async issuePlayerId(signal?: AbortSignal): Promise<string> {
		const { id } = await this.request<{ id: string }>('POST', ROUTES.player, {}, signal);
		return id;
	}

	/** A known code is required even for a private listing. Older servers may ignore the query. */
	async lookup(id: RoomId, signal?: AbortSignal): Promise<SignalRoom | null> {
		const res = await this.request<RoomsRes>(
			'GET',
			`${ROUTES.rooms}?game=${encodeURIComponent(this.game)}&id=${encodeURIComponent(id)}`,
			undefined,
			signal
		);
		return res.rooms.find((r) => r.id === id) ?? null;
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

	/** Optional TURN servers for joining a room. */
	async turnForJoin(id: RoomId, password?: string, signal?: AbortSignal): Promise<RTCIceServer[]> {
		const cached = this.guestTurn;
		if (cached?.id === id && cached.password === password && cached.value.refreshAt > Date.now())
			return cached.value.iceServers;
		const value = await this.turn({ game: this.game, id, password }, signal);
		if (!value) return [];
		this.guestTurn = { id, password, value };
		return value.iceServers;
	}

	/** @internal A failed or disabled broker leaves the caller's existing ICE servers in use. */
	async turn(req: TurnReq, signal?: AbortSignal): Promise<CachedTurn | undefined> {
		const timeout = AbortSignal.timeout(TURN_TIMEOUT_MS);
		const started = Date.now();
		try {
			const { iceServers, ttl } = await this.request<TurnRes>(
				'POST',
				ROUTES.turn,
				req,
				signal ? AbortSignal.any([signal, timeout]) : timeout
			);
			if (Array.isArray(iceServers) && iceServers.length && Number.isFinite(ttl) && ttl > 0)
				return { iceServers, refreshAt: started + ttl * 1000 - Math.min(60_000, ttl * 100) };
		} catch (err) {
			signal?.throwIfAborted();
			if (err instanceof SignalError && ['wrong_password', 'too_many_tries', 'refused'].includes(err.code))
				throw err;
		}
	}

	/** Open a room and keep it listed until the returned {@link Hosting} is closed. */
	async host(
		room: RoomInfo,
		handlers: HostHandlers,
		opts: { fixedId?: boolean; replacementKey?: string } = {}
	): Promise<Hosting> {
		const fixedRoomKey = opts.fixedId ? (opts.replacementKey ?? this.fixedRoomKey) : undefined;
		if (opts.fixedId && !fixedRoomKey) throw new SignalError('unsupported', 'A fixed room ID requires a host key.');
		const first = await this.request<HostRes>('POST', ROUTES.host, {
			game: this.game,
			room,
			fixedRoomKey,
		} satisfies HostReq);
		if (fixedRoomKey && !first.secret.includes('.')) {
			await this.request('POST', ROUTES.drop, { game: this.game, secret: first.secret }, undefined, true).catch(
				() => {}
			);
			throw new SignalError('unsupported', 'This server does not support fixed room IDs.');
		}
		if (opts.fixedId && opts.replacementKey) this.fixedRoomKey = opts.replacementKey;
		return new Hosting(this, first, room, handlers);
	}

	/** Carry on a room another machine listed and {@link Hosting.release}d, under the same id. */
	adopt(listing: Listing, room: RoomInfo, handlers: HostHandlers): Hosting {
		const policy = DEFAULT_POLICY;
		const hosting = new Hosting(this, { ...listing, v: PROTOCOL_VERSION, policy, offers: [] }, room, handlers);
		hosting.refresh();
		return hosting;
	}

	/**
	 * Leave an offer for a room and wait for the host's answer. Resolves with its description. Once
	 * the offer is left, a request that fails is asked again until the deadline: the host may
	 * already have answered.
	 */
	async join(id: RoomId, sdp: string, opts: JoinOpts = {}): Promise<string> {
		const res = await this.request<JoinRes>(
			'POST',
			ROUTES.join,
			{ game: this.game, id, name: opts.name ?? '', sdp, password: opts.password },
			opts.signal
		);
		const deadline = Date.now() + (opts.timeoutMs ?? res.policy.offerTtlMs);
		const path = `${ROUTES.answer}?id=${id}&offer=${res.offer}`;
		for (let failures = 0; ;) {
			await sleep(failures ? backoff(ANSWER_POLL_MS, failures) : ANSWER_POLL_MS, opts.signal);
			try {
				const { answer } = await this.request<AnswerRes>('GET', path, undefined, opts.signal);
				failures = 0;
				if (answer) {
					if ('refused' in answer) throw new SignalError('refused', answer.refused, 403);
					return answer.sdp;
				}
			} catch (err) {
				if (!passing(err) || Date.now() >= deadline) throw err;
				failures++;
			}
			if (Date.now() >= deadline) throw new SignalError('timeout', 'the host did not answer', 0);
		}
	}

	/** @internal `parting`: the page may be closing, and the request has to outlive it. */
	async request<T>(
		method: 'GET' | 'POST',
		path: string,
		body?: unknown,
		signal?: AbortSignal,
		parting = false
	): Promise<T> {
		const sep = path.includes('?') ? '&' : '?';
		const timeout = AbortSignal.timeout(this.timeoutMs);
		let res: Response;
		try {
			res = await this.fetchFn(`${this.base}${path}${sep}v=${PROTOCOL_VERSION}`, {
				method,
				// A closing page has no time for a preflight, and plain text needs none.
				headers:
					body === undefined ? undefined : { 'content-type': parting ? 'text/plain' : 'application/json' },
				keepalive: parting,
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
	private failures = 0;
	private watchUntil = 0;
	private relay?: CachedTurn;
	private relayRequest?: Promise<RTCIceServer[]>;
	private readonly onOnline = (): void => {
		if (this.failures) this.schedule(0);
	};
	private readonly onPageHide = (e: Event): void => {
		if (!(e as PageTransitionEvent).persisted) void this.close();
	};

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
		if (typeof addEventListener !== 'function') return;
		addEventListener('online', this.onOnline);
		addEventListener('pagehide', this.onPageHide);
	}

	/** Optional TURN servers for accepting connections as the host. */
	async turnForHost(): Promise<RTCIceServer[]> {
		if (this.closed) return [];
		if (this.relay && this.relay.refreshAt > Date.now()) return this.relay.iceServers;
		return (this.relayRequest ??= this.client
			.turn({ game: this.client.game, id: this.id, secret: this.secret })
			.then((value) => {
				this.relay = value;
				return value?.iceServers ?? [];
			})
			.finally(() => {
				this.relayRequest = undefined;
			}));
	}

	/** Replace what the list says about this room. Sent at once. */
	update(room: RoomInfo): void {
		if (this.closed || same(room, this.room)) return;
		this.room = room;
		this.refresh();
	}

	/** @internal Say everything about the room again, at once. */
	refresh(): void {
		this.dirty = true;
		this.schedule(0);
	}

	/**
	 * Collect offers quickly for the next `ms`, joinable or not: a player who lost their connection
	 * is about to ask for a new one.
	 */
	watch(ms: number): void {
		if (this.closed) return;
		this.watchUntil = Date.now() + ms;
		this.schedule(0);
	}

	/** Take the room off the list. Also done when the page closes: the request outlives it. */
	async close(): Promise<void> {
		if (this.closed) return;
		this.release();
		try {
			const body = { game: this.client.game, secret: this.secret };
			await this.client.request('POST', ROUTES.drop, body, undefined, true);
		} catch {
			// the record expires by itself
		}
	}

	/** Stop looking after the room and leave it listed, for the machine that {@link SignalClient.adopt}s it. */
	release(): Listing {
		this.closed = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		if (typeof removeEventListener === 'function') {
			removeEventListener('online', this.onOnline);
			removeEventListener('pagehide', this.onPageHide);
		}
		return { id: this.id, secret: this.secret };
	}

	private schedule(delay?: number): void {
		if (this.closed) return;
		if (this.timer) clearTimeout(this.timer);
		const untilHeartbeat = Math.max(0, this.announcedAt + this.policy.heartbeatMs - Date.now());
		const poll =
			Date.now() < this.watchUntil
				? Math.min(WATCH_POLL_MS, this.policy.pollMs)
				: this.room.joinable
					? this.policy.pollMs
					: Infinity;
		const wait =
			delay ?? (this.failures ? backoff(this.policy.pollMs, this.failures) : Math.min(poll, untilHeartbeat));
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
			const back = this.failures >= UNREACHABLE_AFTER;
			this.failures = 0;
			if (back) this.handlers.onReachable?.(true);
			this.deliver(res.offers);
		} catch (err) {
			this.failures++;
			if (announce) this.dirty = true;
			if (err instanceof SignalError) this.handlers.onError?.(err);
			if (this.failures === UNREACHABLE_AFTER) this.handlers.onReachable?.(false);
		} finally {
			this.busy = false;
			this.schedule(this.dirty && !this.failures ? 0 : undefined);
		}
	}

	private deliver(offers: readonly Offer[]): void {
		for (const offer of offers) void this.answer(offer);
	}

	/** The offer has left the server, so a reply that cannot be posted is posted again while it can still be read. */
	private async answer(offer: Offer): Promise<void> {
		const deadline = Date.now() + this.policy.offerTtlMs;
		const answer = await this.handlers.onOffer(offer).catch((): Answer => ({ refused: 'error' }));
		for (let failures = 0; !this.closed;) {
			try {
				await this.client.request('POST', ROUTES.answer, {
					game: this.client.game,
					secret: this.secret,
					offer: offer.id,
					answer,
				});
				return;
			} catch (err) {
				if (passing(err) && Date.now() < deadline) {
					await sleep(backoff(ANSWER_POLL_MS, ++failures));
					continue;
				}
				if (err instanceof SignalError) this.handlers.onError?.(err);
				return;
			}
		}
	}
}

/** A failure that says nothing about the request itself: the same one may work in a moment. */
function passing(err: unknown): boolean {
	return (
		err instanceof SignalError &&
		(err.code === 'network' || err.code === 'unavailable' || err.code === 'rate_limited')
	);
}

/** Doubling from `base`, and never in step with the other players a server outage cut off. */
function backoff(base: number, failures: number): number {
	return Math.min(MAX_BACKOFF_MS, base * 2 ** Math.min(failures - 1, 10)) * (0.5 + Math.random() / 2);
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
