import { cloudflareTurn } from '../server/cloudflareTurn.ts';
import { makeRouter, signalHeaders } from '../server/router.ts';
import { PostgresStore, RedisStore, neonHttpCall, upstashCall } from '../src/store.ts';

/**
 * The server on a request-scoped serverless platform. Functions there share no memory between
 * requests, so the store must be a shared one — either:
 *
 * - Postgres on Neon: `DATABASE_URL`; its tables are made on first use;
 * - Redis on Upstash: `KV_REST_API_URL` / `KV_REST_API_TOKEN` (or `UPSTASH_REDIS_REST_URL` /
 *   `UPSTASH_REDIS_REST_TOKEN`), which wins when both are set.
 *
 * Without either, every call but `/api/health` answers 503.
 */
const redisUrl = process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL;
const redisToken = process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN;
const database = process.env.DATABASE_URL;
const turn = cloudflareTurn(process.env.TURN_KEY_ID, process.env.TURN_KEY_API_TOKEN, process.env.TURN_ALLOWED_ORIGINS);

const route = makeRouter({
	store:
		redisUrl && redisToken
			? new RedisStore(upstashCall(redisUrl, redisToken))
			: database
				? new PostgresStore(neonHttpCall(database))
				: undefined,
	requireSharedStore: true,
	turn,
});

async function handle(req: Request): Promise<Response> {
	const origin = req.headers.get('origin') ?? undefined;
	const headers = signalHeaders(req.url, origin, turn);
	const forwarded = req.headers.get('x-vercel-forwarded-for') ?? req.headers.get('x-forwarded-for');
	const reply = await route({
		method: req.method,
		url: req.url,
		body: req.method === 'POST' ? await req.text() : '',
		// The platform's proxy terminates the connection and always rewrites this header.
		remote: forwarded?.split(',')[0]?.trim() || '?',
		origin,
	});
	if (!reply)
		return new Response('netsignal\n', { headers: { 'content-type': 'text/plain; charset=utf-8', ...headers } });
	return new Response(reply.body, { status: reply.status, headers: { 'content-type': reply.type, ...headers } });
}

export const GET = handle;
export const POST = handle;
export const OPTIONS = (req: Request): Response =>
	new Response(null, { status: 204, headers: signalHeaders(req.url, req.headers.get('origin') ?? undefined, turn) });
