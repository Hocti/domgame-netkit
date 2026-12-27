import {
	parseAnswer,
	parseDrop,
	parseGame,
	parseHost,
	parseJoin,
	parseOfferId,
	parseRoomId,
	parseTurn,
	PROTOCOL_VERSION,
	ROUTES,
	type HealthRes,
	type TurnRes,
} from '../src/protocol.ts';
import { Rendezvous, type RendezvousOpts } from '../src/rendezvous.ts';
import { SignalError } from '../src/types.ts';

/**
 * The server as one function from a request to a reply, with no runtime attached. The node CLI
 * and the serverless handler both wrap this and nothing else, so they cannot drift.
 */
export function makeRouter(opts: RouterOpts = {}): SignalRouter {
	const rendezvous = opts.rendezvous ?? new Rendezvous(opts);
	const perMinute = opts.requestsPerMinute ?? 600;
	const seen = new Map<string, number>();
	let windowStart = Date.now();

	const route: SignalRouter = async (req) => {
		const { pathname, query } = split(req.url);
		if (!pathname.startsWith('/api/')) return null;
		if (req.body.length > MAX_BODY_BYTES)
			return fail(new SignalError('too_large', `a request body may not exceed ${MAX_BODY_BYTES} bytes`, 413));
		const now = Date.now();
		if (now - windowStart >= 60_000) {
			seen.clear();
			windowStart = now;
		}
		const count = (seen.get(req.remote) ?? 0) + 1;
		seen.set(req.remote, count);
		if (perMinute > 0 && count > perMinute)
			return fail(
				new SignalError('rate_limited', 'too many requests from this address — try again in a minute', 429)
			);

		const asked = Number(query.get('v') ?? PROTOCOL_VERSION);
		if (asked !== PROTOCOL_VERSION)
			return fail(
				new SignalError('unsupported', `protocol ${asked} — this server speaks ${PROTOCOL_VERSION}`, 400)
			);

		try {
			if (pathname === ROUTES.health) {
				const body: HealthRes = {
					ok: rendezvous.store.shared || !opts.requireSharedStore,
					v: PROTOCOL_VERSION,
					now,
					store: rendezvous.store.shared ? 'shared' : 'memory',
				};
				return ok(body);
			}
			// A process-local store on a request-scoped platform accepts a room and forgets it by the
			// next request. Refusing is the only answer that does not look like an empty lobby.
			if (opts.requireSharedStore && !rendezvous.store.shared)
				return fail(new SignalError('unavailable', 'this server has no shared store configured', 503));

			switch (pathname) {
				case ROUTES.player:
					if (req.method !== 'POST') return notAllowed();
					return ok({ id: crypto.randomUUID() });
				case ROUTES.rooms:
					if (req.method !== 'GET') return notAllowed();
					if (query.has('id'))
						return ok(await rendezvous.lookup(parseGame(query.get('game')), parseRoomId(query.get('id'))));
					return ok(await rendezvous.list(parseGame(query.get('game'))));
				case ROUTES.host:
					if (req.method !== 'POST') return notAllowed();
					return ok(await rendezvous.host(parseHost(json(req.body))));
				case ROUTES.drop:
					if (req.method !== 'POST') return notAllowed();
					return ok(await rendezvous.drop(parseDrop(json(req.body))));
				case ROUTES.join:
					if (req.method !== 'POST') return notAllowed();
					return ok(await rendezvous.join(parseJoin(json(req.body)), req.remote));
				case ROUTES.turn: {
					if (!opts.turn) return fail(new SignalError('unavailable', 'TURN is disabled', 404));
					if (req.method !== 'POST') return notAllowed();
					if (!req.origin || !opts.turn.origins.has(req.origin) || req.remote === '?')
						return fail(new SignalError('forbidden', 'TURN is not available for this request', 403));
					await rendezvous.authorizeTurn(parseTurn(json(req.body)), req.remote);
					return ok(await opts.turn.issue());
				}
				case ROUTES.answer:
					if (req.method === 'POST') return ok(await rendezvous.answer(parseAnswer(json(req.body))));
					if (req.method === 'GET')
						return ok(
							await rendezvous.takeAnswer(parseRoomId(query.get('id')), parseOfferId(query.get('offer')))
						);
					return notAllowed();
				default:
					return fail(new SignalError('bad_request', 'no such endpoint', 404));
			}
		} catch (err) {
			return fail(err);
		}
	};

	route.rendezvous = rendezvous;
	return route;
}

export type SignalRouter = {
	(req: SignalRequest): Promise<Reply | null>;
	rendezvous: Rendezvous;
};

export type SignalRequest = {
	method: string;
	/** Path and query; a full URL works too. */
	url: string;
	/** Raw body, `''` for a GET. */
	body: string;
	/** The client's address, for the rate limit and for counting wrong passwords. */
	remote: string;
	/** Browser origin supplied by the HTTP adapter. */
	origin?: string;
};

export type Reply = { status: number; type: string; body: string };

export const MAX_BODY_BYTES = 64 * 1024;

export type RouterOpts = RendezvousOpts & {
	rendezvous?: Rendezvous;
	/** API requests one address may make in a minute; `0` is no limit. Default 600: a host collecting
	 *  offers makes 24, and several players share one address behind a NAT. */
	requestsPerMinute?: number;
	/** Answer 503 instead of serving from a process-local store. Set on a serverless deployment. */
	requireSharedStore?: boolean;
	turn?: { origins: ReadonlySet<string>; issue(): Promise<TurnRes> };
};

export const CORS: Record<string, string> = {
	'access-control-allow-origin': '*',
	'access-control-allow-headers': 'content-type',
	'access-control-allow-methods': 'GET, POST, OPTIONS',
	'access-control-max-age': '86400',
};

export function signalHeaders(
	url: string,
	origin: string | undefined,
	turn: RouterOpts['turn']
): Record<string, string> {
	if (split(url).pathname !== ROUTES.turn) return CORS;
	const headers = { ...CORS };
	headers['cache-control'] = 'no-store';
	headers.vary = 'Origin';
	if (origin && turn?.origins.has(origin)) headers['access-control-allow-origin'] = origin;
	else delete headers['access-control-allow-origin'];
	return headers;
}

const ok = (value: unknown): Reply => ({ status: 200, type: 'application/json', body: JSON.stringify(value) });

const notAllowed = (): Reply => fail(new SignalError('bad_request', 'wrong method for this endpoint', 405));

function fail(err: unknown): Reply {
	const e =
		err instanceof SignalError
			? err
			: new SignalError('unavailable', err instanceof Error ? err.message : String(err), 500);
	const status = e.status >= 400 && e.status <= 599 ? e.status : 400;
	return { status, type: 'application/json', body: JSON.stringify({ error: { code: e.code, message: e.message } }) };
}

function json(body: string): unknown {
	if (!body) return {};
	try {
		return JSON.parse(body);
	} catch {
		throw new SignalError('bad_request', 'body is not JSON', 400);
	}
}

function split(url: string): { pathname: string; query: URLSearchParams } {
	const u = new URL(url, 'http://signal.invalid');
	return { pathname: u.pathname, query: u.searchParams };
}
