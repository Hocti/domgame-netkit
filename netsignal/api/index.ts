import { CORS, makeRouter } from '../server/router.ts';
import { PostgresStore, RedisStore, neonHttpCall, upstashCall } from '../src/store.ts';

/**
 * The server on a request-scoped serverless platform. Functions there share no memory between
 * requests, so the store must be a shared one — either:
 *
 * - Postgres on Neon: `DATABASE_URL`, its tables made once with `pnpm migrate:postgres`;
 * - Redis on Upstash: `KV_REST_API_URL` / `KV_REST_API_TOKEN` (or `UPSTASH_REDIS_REST_URL` /
 *   `UPSTASH_REDIS_REST_TOKEN`), which wins when both are set.
 *
 * Without either, every call but `/api/health` answers 503.
 */
const redisUrl = process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL;
const redisToken = process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN;
const database = process.env.DATABASE_URL;

const route = makeRouter({
	store:
		redisUrl && redisToken
			? new RedisStore(upstashCall(redisUrl, redisToken))
			: database
				? new PostgresStore(neonHttpCall(database))
				: undefined,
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
