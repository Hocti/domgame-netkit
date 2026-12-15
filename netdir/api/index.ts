import { clientAddress, makeRouter } from '../server/router.ts';
import { KvStore, MemoryStore, type KvBackend } from '../src/store.ts';

/**
 * The directory on a **request-scoped serverless platform** — Vercel, and anything shaped like it.
 *
 * This is the whole reason the protocol is HTTP rather than a WebSocket: a platform whose
 * functions live for one request cannot hold a socket open, and being deployable on a free tier is
 * the difference between a room directory existing and a room directory being a plan.
 *
 * ## The one thing that must be configured
 *
 * **A serverless function does not share memory with the next invocation.** With the default
 * {@link MemoryStore}, every announce lands in a map that the next request will never see, and the
 * room list is permanently empty — a failure that looks exactly like "nothing is announcing".
 * So a deployment must supply a KV backend, and this file refuses to pretend otherwise: with no
 * `KV_REST_API_URL` configured it serves, logs the reason loudly, and answers every list with
 * nothing, rather than appearing to work in a preview deployment with one warm instance.
 *
 * ## Deploying
 *
 * ```
 * vercel env add KV_REST_API_URL          # Upstash/Vercel KV REST endpoint
 * vercel env add KV_REST_API_TOKEN
 * vercel deploy
 * ```
 *
 * `vercel.json` beside this file routes every path here. Players then use the deployment's own
 * URL as their directory address — `https://rooms.example.vercel.app` — and because it is HTTPS,
 * a host announcing from a browser build works with no mixed-content problem.
 */

/**
 * `x-forwarded-for` is **trusted here**, and must be: the platform's proxy is what terminates the
 * connection, so the socket address is always the proxy's and the header is always rewritten by
 * it. This is the deployment `clientAddress`'s `trustProxy` exists for — and note that the same
 * setting on a directly-exposed server would let anyone list a room at any address they liked.
 */
const TRUST_PROXY = true;

/**
 * Upstash's REST API is Redis over `fetch`, which is the shape {@link KvBackend} was cut to. Four
 * closures, no SDK, and the zero-dependency rule survives the serverless deployment too.
 */
function upstash(url: string, token: string): KvBackend {
	const call = async (...cmd: (string | number)[]): Promise<unknown> => {
		const res = await fetch(url, {
			method: 'POST',
			headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
			body: JSON.stringify(cmd),
		});
		if (!res.ok) throw new Error(`kv ${res.status}`);
		return ((await res.json()) as { result?: unknown }).result ?? null;
	};
	return {
		get: async (key) => (await call('GET', key)) as string | null,
		set: async (key, value, ttlSec) => void (await call('SET', key, value, 'EX', ttlSec)),
		del: async (key) => void (await call('DEL', key)),
		scan: async (prefix) => {
			// SCAN rather than KEYS: KEYS blocks the server for the length of the keyspace, and a
			// directory shared by several games is exactly where that keyspace stops being small.
			const out: string[] = [];
			let cursor = '0';
			do {
				const page = (await call('SCAN', cursor, 'MATCH', `${prefix}*`, 'COUNT', 500)) as [string, string[]];
				cursor = page?.[0] ?? '0';
				out.push(...(page?.[1] ?? []));
			} while (cursor !== '0' && out.length < 5000);
			return out;
		},
	};
}

const kvUrl = process.env.KV_REST_API_URL;
const kvToken = process.env.KV_REST_API_TOKEN;

if (!kvUrl || !kvToken) {
	console.error(
		'[netdir] KV_REST_API_URL / KV_REST_API_TOKEN are not set. Serverless functions share no memory ' +
			'between requests, so announcements will be accepted and immediately forgotten. Configure a KV backend.'
	);
}

const route = makeRouter({
	store: kvUrl && kvToken ? new KvStore(upstash(kvUrl, kvToken)) : new MemoryStore(),
	// No control page on a public deployment: `/api/state` has no authentication and is not
	// getting any (see `RouterOpts.control`). Run the CLI with `--control` when you want to look.
	control: false,
});

const CORS: Record<string, string> = {
	'access-control-allow-origin': '*',
	'access-control-allow-headers': 'content-type',
	'access-control-allow-methods': 'GET, POST, OPTIONS',
	'access-control-max-age': '86400',
};

/** The standard web handler — what Vercel, Netlify and every edge runtime hand a function. */
export default async function handler(req: Request): Promise<Response> {
	if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
	const headers = Object.fromEntries(req.headers.entries());
	const reply = await route({
		method: req.method,
		url: req.url,
		body: req.method === 'POST' ? await req.text() : '',
		remote: clientAddress(headers, '?', TRUST_PROXY),
	});
	if (!reply) {
		return new Response('netdir room directory\n', {
			status: 200,
			headers: { 'content-type': 'text/plain; charset=utf-8', ...CORS },
		});
	}
	return new Response(reply.body, { status: reply.status, headers: { 'content-type': reply.type, ...CORS } });
}
