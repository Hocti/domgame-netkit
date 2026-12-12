import { parseAnnounce, parseDrop, PROTOCOL_VERSION, ROUTES, type StateRes } from '../src/protocol.ts';
import { Registry, type RegistryOpts } from '../src/registry.ts';
import { DirError } from '../src/types.ts';

/**
 * The directory as **one function from a request to a reply**, with no runtime attached.
 *
 * Everything that can serve it wraps this and nothing else: `create.ts` over `node:http`,
 * `main.ts`'s bun branch over `Bun.serve`, `api/index.ts` over a serverless handler. That is not
 * tidiness — it is the only way three deployments of the same directory cannot drift, and drift
 * here is the failure mode where a room is listed on the VPS build and invisible on the hosted
 * one for a reason nobody can reproduce.
 *
 * It takes strings and returns a status, a content type and a body. No `Request`, no `Response`:
 * those are three different classes across the runtimes this has to run on, and the moment one of
 * them appears in this signature, one of the deployments stops compiling.
 */
export function makeRouter(opts: RouterOpts = {}): DirRouter {
	const registry = opts.registry ?? new Registry(opts);
	// The control surface has no authentication whatsoever — it is a debugging tool. So anything
	// reachable from outside a trusted network simply does not have one, rather than having one
	// behind a flag somebody can flip. Same call netlobby's server makes, for the same reason.
	const control = opts.control ?? false;
	const perMinute = opts.requestsPerMinute ?? 240;
	/** Requests this minute, by client address. Swept whenever the window turns over. */
	const seen = new Map<string, number>();
	let windowStart = Date.now();

	const route: DirRouter = async (req) => {
		const { pathname, query } = split(req.url);
		if (pathname.startsWith('/api/')) {
			// Here rather than in each entry point: a limit that only one runtime enforces is a
			// limit a deployment loses by moving house.
			if (req.body.length > MAX_BODY_BYTES)
				return fail(new DirError('too_large', `a request body may not exceed ${MAX_BODY_BYTES} bytes`, 413));
			const now = Date.now();
			if (now - windowStart >= 60_000) {
				seen.clear();
				windowStart = now;
			}
			const count = (seen.get(req.remote) ?? 0) + 1;
			seen.set(req.remote, count);
			if (perMinute > 0 && count > perMinute)
				return fail(
					new DirError('rate_limited', 'too many requests from this address — try again in a minute', 429)
				);
		}

		// The version is a query parameter rather than a header so that `curl` and a browser
		// address bar can both send it, and so that a misconfigured proxy cannot strip it.
		const asked = Number(query.get('v') ?? PROTOCOL_VERSION);
		if (Number.isFinite(asked) && asked !== PROTOCOL_VERSION) {
			return fail(
				new DirError('unsupported', `protocol ${asked} — this directory speaks ${PROTOCOL_VERSION}`, 400)
			);
		}

		try {
			switch (pathname) {
				case ROUTES.rooms: {
					if (req.method !== 'GET') return notAllowed();
					const game = query.get('game');
					if (!game)
						return fail(new DirError('bad_request', 'game is required — a directory serves several', 400));
					return ok(await registry.list(game, Number(query.get('max')) || undefined));
				}
				case ROUTES.announce: {
					if (req.method !== 'POST') return notAllowed();
					return ok(await registry.announce(parseAnnounce(json(req.body)), req.remote));
				}
				case ROUTES.drop: {
					if (req.method !== 'POST') return notAllowed();
					const d = parseDrop(json(req.body));
					return ok(await registry.drop(d.game, d.id, d.secret));
				}
				case ROUTES.health: {
					if (req.method !== 'GET') return notAllowed();
					const games = await registry.games();
					let rooms = 0;
					for (const g of games) rooms += (await registry.list(g, 1000)).rooms.length;
					return ok({ ok: true, v: PROTOCOL_VERSION, rooms, games: games.length, now: Date.now() });
				}
				case ROUTES.state: {
					if (!control) return fail(new DirError('disabled', 'the control API is switched off here', 403));
					if (req.method !== 'GET') return notAllowed();
					const body: StateRes = {
						v: PROTOCOL_VERSION,
						now: Date.now(),
						policy: registry.policy,
						games: await registry.everything(),
					};
					return ok(body);
				}
				default:
					if (pathname.startsWith('/api/')) return fail(new DirError('bad_request', 'no such endpoint', 404));
					return null; // not ours — the caller may serve the control page here
			}
		} catch (err) {
			return fail(err);
		}
	};

	route.registry = registry;
	route.control = control;
	return route;
}

export type DirRouter = {
	(req: DirRequest): Promise<Reply | null>;
	/** The live world, for a host that wants to inspect its own directory without an HTTP call. */
	registry: Registry;
	control: boolean;
};

export type DirRequest = {
	method: string;
	/** Path and query. A full URL works too; only the path and query are read. */
	url: string;
	/** Raw request body, `''` for a GET. */
	body: string;
	/**
	 * Who the request came from, and the reason this parameter exists at all: it is what fills in
	 * an announcement that named no host (see `Registry.resolveUrl`). Behind a proxy this must be
	 * the *client's* address, not the proxy's — see `clientAddress`.
	 */
	remote: string;
};

export type Reply = { status: number; type: string; body: string };

/**
 * The largest request body the directory reads. An announcement is a few hundred bytes; anything
 * past this is not one. A streaming entry point should stop reading at this size too, so that the
 * refusal costs it nothing — `create.ts` does.
 */
export const MAX_BODY_BYTES = 64 * 1024;

export type RouterOpts = RegistryOpts & {
	/** Bring your own, when something outside also wants to read or administer it. */
	registry?: Registry;
	/**
	 * How many API requests one client address may make in a minute. Default 240 — a host's
	 * heartbeat is three, and a player refreshing the list every second is sixty. `0` switches the
	 * limit off. Counted in this process's memory, so it holds on a long-lived server and is only
	 * a courtesy on a request-scoped platform, where the platform's own limit is the real one.
	 */
	requestsPerMinute?: number;
	/** Serve `/api/state` and, by extension, make the control page useful. Default **false**. */
	control?: boolean;
};

/**
 * The client's address, as seen through however many proxies are in front of this.
 *
 * Every serverless platform and every reverse proxy puts the real client in `x-forwarded-for` and
 * makes the socket's own address its own. Getting this wrong is not a small bug here: the address
 * is what a host's room is *listed at*, so a directory that trusted the socket would list every
 * room behind it at the proxy's address and send every player to the proxy.
 *
 * `trustProxy` is off by default and must stay that way, because the header is client-supplied:
 * anyone can announce a room at any address they like by setting it. Turn it on only where
 * something in front is guaranteed to overwrite it — which is exactly the case on Vercel and
 * behind an nginx that sets it itself.
 */
export function clientAddress(
	headers: Record<string, string | string[] | undefined>,
	socketAddress: string,
	trustProxy = false
): string {
	if (!trustProxy) return socketAddress;
	const raw = headers['x-forwarded-for'] ?? headers['X-Forwarded-For'];
	const first = (Array.isArray(raw) ? raw[0] : raw)?.split(',')[0]?.trim();
	return first || socketAddress;
}

//plumbing========================================================================

const ok = (value: unknown): Reply => ({ status: 200, type: 'application/json', body: JSON.stringify(value) });

const notAllowed = (): Reply => fail(new DirError('bad_request', 'wrong method for this endpoint', 405));

function fail(err: unknown): Reply {
	const e =
		err instanceof DirError
			? err
			: new DirError('bad_request', err instanceof Error ? err.message : String(err), 400);
	// A network-level status of 0 has no meaning over HTTP; it only ever comes from the client's
	// own `fetch` wrapper, and reaching here with one would emit an unsendable response.
	const status = e.status >= 400 && e.status <= 599 ? e.status : 400;
	return { status, type: 'application/json', body: JSON.stringify({ error: { code: e.code, message: e.message } }) };
}

function json(body: string): unknown {
	if (!body) return {};
	try {
		return JSON.parse(body);
	} catch {
		throw new DirError('bad_request', 'body is not JSON', 400);
	}
}

function split(url: string): { pathname: string; query: URLSearchParams } {
	// A base is required for a relative URL and is thrown away; the runtimes differ over whether
	// they hand this function a path or a whole URL, and both have to work.
	const u = new URL(url, 'http://directory.invalid');
	return { pathname: u.pathname, query: u.searchParams };
}
