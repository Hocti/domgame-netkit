import { describe, expect, it } from 'vitest';
import { clientAddress, makeRouter, MAX_BODY_BYTES } from '../server/router.ts';
import { ROUTES } from '../src/protocol.ts';

const announce = {
	game: 'game-a',
	name: 'room one',
	hostName: 'peter',
	address: { port: 8787 },
	players: 1,
	maxPlayers: 4,
};

/** Every reply is JSON; parse once so the assertions read like the API rather than like HTTP. */
async function call<T>(
	route: ReturnType<typeof makeRouter>,
	method: string,
	url: string,
	body: unknown = undefined,
	remote = '203.0.113.7'
): Promise<(T & { status: number }) | null> {
	const reply = await route({ method, url, body: body === undefined ? '' : JSON.stringify(body), remote });
	return reply ? ({ status: reply.status, ...(JSON.parse(reply.body) as T) } as T & { status: number }) : null;
}

describe('router', () => {
	it('announces, then lists what it announced', async () => {
		const route = makeRouter();
		const res = (await call<{ room: { url: string } }>(route, 'POST', `${ROUTES.announce}?v=1`, announce))!;
		expect(res.status).toBe(200);
		expect(res.room.url).toBe('ws://203.0.113.7:8787');

		const list = (await call<{ rooms: unknown[] }>(route, 'GET', `${ROUTES.rooms}?v=1&game=game-a`))!;
		expect(list.rooms).toHaveLength(1);
	});

	it('refuses a list with no game, rather than answering with every game', async () => {
		const route = makeRouter();
		const res = (await call<{ error: { code: string } }>(route, 'GET', `${ROUTES.rooms}?v=1`))!;
		expect(res.status).toBe(400);
		expect(res.error.code).toBe('bad_request');
	});

	it('refuses a client speaking another protocol version', async () => {
		const route = makeRouter();
		const res = (await call<{ error: { code: string } }>(route, 'GET', `${ROUTES.rooms}?v=99&game=game-a`))!;
		expect(res.error.code).toBe('unsupported');
	});

	it('rejects an announcement with no port — the one thing it cannot infer', async () => {
		const route = makeRouter();
		const res = (await call<{ error: { code: string; message: string } }>(route, 'POST', `${ROUTES.announce}?v=1`, {
			...announce,
			address: {},
		}))!;
		expect(res.status).toBe(400);
		expect(res.error.message).toContain('port');
	});

	// The limits live in the router so that every entry point — node, bun, serverless — has them.
	it('refuses a body larger than any announcement could be', async () => {
		const route = makeRouter();
		const reply = (await route({
			method: 'POST',
			url: `${ROUTES.announce}?v=1`,
			body: JSON.stringify({ ...announce, name: 'x'.repeat(MAX_BODY_BYTES) }),
			remote: '203.0.113.7',
		}))!;
		expect(reply.status).toBe(413);
		expect(JSON.parse(reply.body).error.code).toBe('too_large');
	});

	it('limits one address, and only that address', async () => {
		const route = makeRouter({ requestsPerMinute: 3 });
		const list = (remote: string) =>
			call<{ error?: { code: string } }>(route, 'GET', `${ROUTES.rooms}?v=1&game=game-a`, undefined, remote);
		for (let i = 0; i < 3; i++) expect((await list('203.0.113.7'))!.status).toBe(200);
		const refused = (await list('203.0.113.7'))!;
		expect(refused.status).toBe(429);
		expect(refused.error!.code).toBe('rate_limited');
		expect((await list('203.0.113.8'))!.status).toBe(200);
	});

	it('turns a non-JSON body into a 400 rather than a crash', async () => {
		const route = makeRouter();
		const reply = await route({
			method: 'POST',
			url: `${ROUTES.announce}?v=1`,
			body: 'not json',
			remote: '203.0.113.7',
		});
		expect(reply?.status).toBe(400);
	});

	it('answers the wrong method with 405, not with a room', async () => {
		const route = makeRouter();
		const res = (await call<Record<string, unknown>>(route, 'GET', `${ROUTES.announce}?v=1`))!;
		expect(res.status).toBe(405);
	});

	it('hides /api/state unless control is on', async () => {
		const off = (await call<{ error: { code: string } }>(makeRouter(), 'GET', `${ROUTES.state}?v=1`))!;
		expect(off.status).toBe(403);
		expect(off.error.code).toBe('disabled');

		const on = (await call<{ games: unknown[] }>(makeRouter({ control: true }), 'GET', `${ROUTES.state}?v=1`))!;
		expect(on.status).toBe(200);
		expect(on.games).toEqual([]);
	});

	it('returns null for a path it does not own, so the caller can serve a page there', async () => {
		const route = makeRouter();
		expect(await route({ method: 'GET', url: '/', body: '', remote: '?' })).toBeNull();
	});

	it('404s an unknown /api/ path instead of handing it to the page server', async () => {
		const route = makeRouter();
		const res = (await call<Record<string, unknown>>(route, 'GET', '/api/nonsense?v=1'))!;
		expect(res.status).toBe(404);
	});

	it('never leaks the secret into a listing, only into the announce reply', async () => {
		const route = makeRouter();
		const res = (await call<{ secret: string }>(route, 'POST', `${ROUTES.announce}?v=1`, announce))!;
		const raw = await route({ method: 'GET', url: `${ROUTES.rooms}?v=1&game=game-a`, body: '', remote: '?' });
		expect(res.secret).toBeTruthy();
		expect(raw!.body).not.toContain(res.secret);
	});
});

describe('clientAddress', () => {
	it('ignores x-forwarded-for by default — the header is client-supplied', () => {
		// Trusting it on a directly-exposed server would let anyone list a room at any address.
		expect(clientAddress({ 'x-forwarded-for': '198.51.100.9' }, '203.0.113.7')).toBe('203.0.113.7');
	});

	it('takes the first hop when the deployment says the proxy rewrites it', () => {
		expect(clientAddress({ 'x-forwarded-for': '198.51.100.9, 10.0.0.1' }, '10.0.0.1', true)).toBe('198.51.100.9');
	});

	it('falls back to the socket when the header is absent or empty', () => {
		expect(clientAddress({}, '203.0.113.7', true)).toBe('203.0.113.7');
		expect(clientAddress({ 'x-forwarded-for': '' }, '203.0.113.7', true)).toBe('203.0.113.7');
	});
});
