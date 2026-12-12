import { CORS, makeRouter } from '../server/router.ts';
import { RedisStore, upstashCall } from '../src/store.ts';

/**
 * The server on a request-scoped serverless platform. Functions there share no memory between
 * requests, so the store must be a shared one: set `KV_REST_API_URL` / `KV_REST_API_TOKEN` (or
 * Upstash's own `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`). Without them every call
 * but `/api/health` answers 503.
 */
const url = process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL;
const token = process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN;

const route = makeRouter({
	store: url && token ? new RedisStore(upstashCall(url, token)) : undefined,
	requireSharedStore: true,
});

async function handle(req: Request): Promise<Response> {
	const reply = await route({
		method: req.method,
		url: req.url,
		body: req.method === 'POST' ? await req.text() : '',
		// The platform's proxy terminates the connection and always rewrites this header.
		remote: req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || '?',
	});
	if (!reply)
		return new Response('netsignal\n', { headers: { 'content-type': 'text/plain; charset=utf-8', ...CORS } });
	return new Response(reply.body, { status: reply.status, headers: { 'content-type': reply.type, ...CORS } });
}

export const GET = handle;
export const POST = handle;
export const OPTIONS = (): Response => new Response(null, { status: 204, headers: CORS });
