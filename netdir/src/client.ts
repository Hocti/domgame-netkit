import {
	PROTOCOL_VERSION,
	ROUTES,
	type AnnounceRes,
	type ErrorRes,
	type HealthRes,
	type RoomsRes,
} from './protocol.ts';
import { DirError, type DirRoom, type GameId, type RoomAnnounce } from './types.ts';

/**
 * The two things anyone does with a directory: **read the list**, and **keep your room on it**.
 *
 * `fetch` and timers, nothing else — it runs in a browser tab, in Electron's renderer, in node and
 * in bun without a branch. The server half of this package is never imported from here, which is
 * what keeps `node:http` out of a game's bundle.
 */

/**
 * Turn whatever the player typed into a base URL.
 *
 * The field they fill in says `host:port`, because that is what a person reading out an address
 * says, so a bare `example.com:9000` has to work. A full URL works too and wins — someone who
 * pasted `https://rooms.example.com` meant it, and forcing `http` on them would break a deployment
 * that is only reachable over TLS (which is every serverless one).
 *
 * Returns null for input that cannot be an address, so a caller can say so before opening a
 * request that would fail obscurely.
 */
export function directoryBaseUrl(input: string): string | null {
	const raw = input.trim().replace(/\/+$/, '');
	if (!raw) return null;
	const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
	try {
		const url = new URL(withScheme);
		if (!url.hostname) return null;
		return `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname}`;
	} catch {
		return null;
	}
}

/**
 * How long one request may take before it is given up on. A directory answers in milliseconds;
 * one that has not answered in this long is an address that swallows packets (a closed port
 * behind a firewall that drops rather than refuses), and `fetch` alone would wait on it for
 * minutes with the panel that asked still showing "busy".
 */
export const REQUEST_TIMEOUT_MS = 8000;

export type RequestOpts = {
	/** Abort the request — a room list screen that has been left must not hold a socket open. */
	signal?: AbortSignal;
	/** Override {@link REQUEST_TIMEOUT_MS}. */
	timeoutMs?: number;
};

export type ListOpts = RequestOpts & {
	game: GameId;
	max?: number;
};

/**
 * Fetch one game's rooms.
 *
 * `game` is not optional and is not defaulted anywhere in this package: one directory carries
 * several games, and a client that forgets to filter shows its players rooms they cannot join,
 * running a build they do not have.
 */
export async function listRooms(base: string, opts: ListOpts): Promise<RoomsRes> {
	const url = `${base}${ROUTES.rooms}?v=${PROTOCOL_VERSION}&game=${encodeURIComponent(opts.game)}${
		opts.max ? `&max=${opts.max}` : ''
	}`;
	return request<RoomsRes>(url, { method: 'GET', signal: opts.signal, timeoutMs: opts.timeoutMs });
}

export async function health(base: string, opts: RequestOpts = {}): Promise<HealthRes> {
	return request<HealthRes>(`${base}${ROUTES.health}?v=${PROTOCOL_VERSION}`, { method: 'GET', ...opts });
}

export type RoomListingOpts = {
	/** Handed every refresh failure after the first announce — see {@link RoomListing.refresh}. */
	onError?: (err: Error) => void;
	/** Override {@link REQUEST_TIMEOUT_MS} for this listing's requests. */
	timeoutMs?: number;
};

/**
 * A live listing: announced once, refreshed on a timer, removed when you say so.
 *
 * The timer is the point. A directory's liveness model is a TTL (see {@link DirPolicy}), so a
 * host that announces and then goes quiet vanishes — which is right, and which means the announce
 * cannot be a one-shot call at the top of a function. This object owns the interval, survives a
 * failed refresh, and picks the interval up from the server's own answer rather than guessing it.
 */
export class RoomListing {
	/** The row as the directory last confirmed it, including the address it resolved. */
	room: DirRoom | null = null;
	/** The most recent refresh failure, or null. Never thrown — see {@link onError}. */
	lastError: Error | null = null;

	private readonly base: string;
	private announce: RoomAnnounce;
	private secret: string | null = null;
	private timer: ReturnType<typeof setInterval> | undefined;
	private stopped = false;
	private inFlight = false;
	/** The announcement changed while a request was in flight, so that request is already stale. */
	private dirty = false;
	private readonly onError: ((err: Error) => void) | undefined;
	private readonly timeoutMs: number | undefined;

	constructor(base: string, announce: RoomAnnounce, opts: RoomListingOpts = {}) {
		this.base = base;
		this.announce = announce;
		this.onError = opts.onError;
		this.timeoutMs = opts.timeoutMs;
	}

	/**
	 * Announce for the first time and start the heartbeat.
	 *
	 * This one *does* throw: the player pressed a button that said "list my room", and a directory
	 * that is unreachable or refusing is something they have to be told about there and then.
	 * Everything after it does not — see {@link refresh}.
	 */
	async start(): Promise<DirRoom> {
		const res = await this.send();
		// Stopped while the first announce was in flight: `stop` could not drop a room whose id it
		// did not have yet, and starting the heartbeat now would keep it listed with nothing left
		// to clear the interval. Drop it instead.
		if (this.stopped) {
			await this.drop();
			return res.room;
		}
		this.timer = setInterval(() => void this.refresh(), Math.max(5_000, res.heartbeatMs));
		// A host is not a browser tab that may be throttled into uselessness; still, an interval
		// that keeps a node process alive on its own is a process that will not exit.
		this.timer.unref?.();
		return res.room;
	}

	/**
	 * Update what the listing says — players joined, the match started, the room was renamed.
	 *
	 * Merged into the announcement and pushed immediately rather than waiting for the next beat,
	 * because "3/4 players" going stale for twenty seconds is exactly the thing that makes a room
	 * list feel broken. Failures are swallowed the same way a heartbeat's are.
	 */
	async update(patch: Partial<RoomAnnounce>): Promise<void> {
		this.announce = { ...this.announce, ...patch };
		if (this.stopped) return;
		this.dirty = true;
		await this.refresh();
	}

	/**
	 * One heartbeat. **Never throws** — a directory that blinks must not take the match down with
	 * it, and the room keeps working for everyone already in it whether or not it is listed. The
	 * failure is recorded on {@link lastError} and handed to `onError` for a UI that wants to show
	 * "not listed right now" without treating it as fatal.
	 */
	async refresh(): Promise<void> {
		if (this.stopped || this.inFlight) return;
		this.inFlight = true;
		try {
			// Again for as long as an update landed mid-request: the one in flight was built before it.
			do {
				this.dirty = false;
				await this.send();
			} while (this.dirty && !this.stopped);
			this.lastError = null;
		} catch (err) {
			this.lastError = err instanceof Error ? err : new Error(String(err));
			this.onError?.(this.lastError);
		} finally {
			this.inFlight = false;
		}
	}

	/**
	 * Stop refreshing and ask the directory to forget the room now.
	 *
	 * The `drop` is best-effort: the TTL removes the listing anyway, so a failure here costs at
	 * most one minute of a room that is no longer there — not worth making the player wait for, and
	 * not worth an error message about.
	 */
	async stop(): Promise<void> {
		if (this.stopped) return;
		this.stopped = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		await this.drop();
	}

	private async drop(): Promise<void> {
		const id = this.room?.id;
		if (!id || !this.secret) return;
		try {
			await request(`${this.base}${ROUTES.drop}?v=${PROTOCOL_VERSION}`, {
				method: 'POST',
				body: JSON.stringify({ game: this.announce.game, id, secret: this.secret }),
				timeoutMs: this.timeoutMs,
			});
		} catch {
			/* the TTL is the backstop, and it is a short one */
		}
	}

	private async send(): Promise<AnnounceRes> {
		const res = await request<AnnounceRes>(`${this.base}${ROUTES.announce}?v=${PROTOCOL_VERSION}`, {
			method: 'POST',
			body: JSON.stringify({ ...this.announce, id: this.room?.id, secret: this.secret ?? undefined }),
			timeoutMs: this.timeoutMs,
		});
		this.room = res.room;
		this.secret = res.secret;
		return res;
	}
}

//plumbing========================================================================

type Req = RequestOpts & { method: 'GET' | 'POST'; body?: string };

/**
 * One request, with the error shape unwrapped.
 *
 * A directory answers a refusal with a JSON `{ error: { code, message } }` and a real status code,
 * so the message a caller shows is the server's own sentence rather than "HTTP 403" — which is
 * the difference between a player learning that their build is too old and a player filing a bug.
 */
async function request<T>(url: string, req: Req): Promise<T> {
	const timeoutMs = req.timeoutMs ?? REQUEST_TIMEOUT_MS;
	const deadline = AbortSignal.timeout(timeoutMs);
	let res: Response;
	let text: string;
	try {
		res = await fetch(url, {
			method: req.method,
			body: req.body,
			headers: req.body ? { 'content-type': 'application/json' } : undefined,
			signal: req.signal ? AbortSignal.any([req.signal, deadline]) : deadline,
		});
		// Inside the same deadline: a server that sends headers and then stalls is no more use.
		text = await res.text();
	} catch (err) {
		if (deadline.aborted) {
			throw new DirError(
				'bad_request',
				`the room directory at ${origin(url)} did not answer within ${Math.round(timeoutMs / 1000)} s — is the address right, and the port open?`,
				0,
				{ cause: err }
			);
		}
		// A network-level failure has no status and no body; `fetch` is also deliberately vague
		// about the cause, so this is the one place a generic sentence is the honest one.
		throw new DirError('bad_request', `could not reach the room directory at ${origin(url)}`, 0, { cause: err });
	}
	let parsed: unknown = null;
	try {
		parsed = text ? JSON.parse(text) : null;
	} catch {
		/* handled below — a non-JSON body from a non-directory URL is the common case */
	}
	if (!res.ok) {
		const e = (parsed as ErrorRes | null)?.error;
		throw new DirError(
			e?.code ?? 'bad_request',
			e?.message ?? `the room directory answered ${res.status}`,
			res.status
		);
	}
	if (parsed === null) {
		// A 200 with no JSON means the address is a web server but not this one — the single most
		// likely mistake when typing an address by hand, and worth naming as such.
		throw new DirError('bad_request', `${origin(url)} answered, but it is not a room directory`, res.status);
	}
	return parsed as T;
}

function origin(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}
