import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSignalServer, type SignalServer } from '../server/create.ts';
import { SignalClient, signalBaseUrl, type Hosting } from '../src/client.ts';
import { SignalError, type Offer } from '../src/types.ts';

const ROOM = { name: 'room', hostName: 'ann', players: 1, maxPlayers: 4, joinable: true, locked: false, data: {} };

let server: SignalServer | undefined;
const hostings: Hosting[] = [];

async function start(opts: { pollMs?: number; heartbeatMs?: number; ttlMs?: number; offerTtlMs?: number } = {}) {
	server = await createSignalServer({ port: 0, pollMs: 20, ...opts });
	return server.url;
}

afterEach(async () => {
	await Promise.all(hostings.splice(0).map((h) => h.close()));
	await server?.close();
	server = undefined;
});

const until = async (cond: () => boolean | Promise<boolean>, ms = 3000): Promise<void> => {
	const end = Date.now() + ms;
	while (!(await cond())) {
		if (Date.now() > end) throw new Error('condition not met in time');
		await new Promise((r) => setTimeout(r, 10));
	}
};

describe('client against a real server', () => {
	it('issues distinct public player UUIDs for new clients', async () => {
		const client = new SignalClient(await start(), 'test');
		const first = await client.issuePlayerId();
		const second = await client.issuePlayerId();
		expect(first).toMatch(/^[0-9a-f-]{36}$/);
		expect(second).toMatch(/^[0-9a-f-]{36}$/);
		expect(first).not.toBe(second);
	});

	it('hosts, lists, joins and answers end to end', async () => {
		const url = await start();
		const seen: Offer[] = [];
		const host = new SignalClient(url, 'g');
		const hosting = await host.host(ROOM, {
			onOffer: async (offer) => {
				seen.push(offer);
				return { sdp: `answer to ${offer.sdp}` };
			},
		});
		hostings.push(hosting);

		const guest = new SignalClient(url, 'g');
		const rooms = await guest.list();
		expect(rooms.map((r) => r.id)).toEqual([hosting.id]);
		expect(await guest.join(hosting.id, 'OFFER', { name: 'bob' })).toBe('answer to OFFER');
		expect(seen).toEqual([{ id: expect.any(String), name: 'bob', sdp: 'OFFER' }]);
	});

	it("passes the host's refusal on as an error", async () => {
		const url = await start();
		const hosting = await new SignalClient(url, 'g').host(ROOM, {
			onOffer: async () => ({ refused: 'room_full' }),
		});
		hostings.push(hosting);
		await expect(new SignalClient(url, 'g').join(hosting.id, 'OFFER')).rejects.toMatchObject({
			code: 'refused',
			message: 'room_full',
		});
	});

	it('publishes an update at once and takes the room off the list on close', async () => {
		const url = await start({ heartbeatMs: 60_000 });
		const client = new SignalClient(url, 'g');
		const hosting = await client.host(ROOM, { onOffer: async () => ({ refused: 'no' }) });
		hosting.update({ ...ROOM, players: 3, joinable: false });
		await until(async () => (await client.list())[0]?.players === 3);
		expect((await client.list())[0]?.joinable).toBe(false);
		await hosting.close();
		expect(await client.list()).toEqual([]);
	});

	it('publishes an update made while a refresh is on its way', async () => {
		const url = await start({ heartbeatMs: 60_000 });
		let onWay = (): void => {};
		const slow: typeof fetch = async (input, init) => {
			if (new URL(String(input)).pathname === '/api/host') onWay();
			const res = await fetch(input, init);
			await new Promise((r) => setTimeout(r, 30));
			return res;
		};
		const client = new SignalClient(url, 'g', { fetch: slow });
		const hosting = await client.host(ROOM, { onOffer: async () => ({ refused: 'no' }) });
		hostings.push(hosting);
		await new Promise<void>((r) => (onWay = r));
		hosting.update({ ...ROOM, players: 4, joinable: false });
		await until(async () => (await client.list())[0]?.players === 4);
	});

	it('keeps a room alive past its lifetime by refreshing it', async () => {
		const url = await start({ ttlMs: 150, heartbeatMs: 40 });
		const client = new SignalClient(url, 'g');
		hostings.push(await client.host({ ...ROOM, joinable: false }, { onOffer: async () => ({ refused: 'no' }) }));
		await new Promise((r) => setTimeout(r, 400));
		expect(await client.list()).toHaveLength(1);
	});

	it('gives up on a host that never answers, and on an aborted join', async () => {
		const url = await start({ pollMs: 60_000, heartbeatMs: 60_000 });
		const client = new SignalClient(url, 'g');
		const hosting = await client.host({ ...ROOM, joinable: false }, { onOffer: async () => ({ refused: 'no' }) });
		hostings.push(hosting);
		await expect(client.join(hosting.id, 'OFFER', { timeoutMs: 50 })).rejects.toMatchObject({ code: 'timeout' });
		const abort = new AbortController();
		const pending = client.join(hosting.id, 'OFFER', { signal: abort.signal });
		abort.abort();
		await expect(pending).rejects.toBeDefined();
	});

	it('reports a server that is not there as a network error', async () => {
		const err = await new SignalClient('http://127.0.0.1:1', 'g').list().catch((e) => e);
		expect(err).toBeInstanceOf(SignalError);
		expect(err.code).toBe('network');
	});
});

/** The real `fetch`, failing whatever `broken` picks as a dropped connection would. */
function flaky(broken: (method: string, path: string) => boolean): typeof fetch {
	return (input, init) => {
		const { pathname } = new URL(String(input));
		if (broken(init?.method ?? 'GET', pathname)) return Promise.reject(new TypeError('fetch failed'));
		return fetch(input, init);
	};
}

describe('a connection that comes and goes', () => {
	it('keeps asking for the answer through failed requests, and gives up at the deadline', async () => {
		const url = await start();
		hostings.push(await new SignalClient(url, 'g').host(ROOM, { onOffer: async () => ({ sdp: 'ANSWER' }) }));
		let failures = 2;
		const asks = flaky((method, path) => method === 'GET' && path === '/api/answer' && failures-- > 0);
		expect(await new SignalClient(url, 'g', { fetch: asks }).join(hostings[0]!.id, 'OFFER')).toBe('ANSWER');

		const never = flaky((method, path) => method === 'GET' && path === '/api/answer');
		await expect(
			new SignalClient(url, 'g', { fetch: never }).join(hostings[0]!.id, 'OFFER', { timeoutMs: 50 })
		).rejects.toMatchObject({ code: 'network' });
	});

	it('reads the answer again when the reply that carried it was lost', async () => {
		const url = await start();
		hostings.push(await new SignalClient(url, 'g').host(ROOM, { onOffer: async () => ({ sdp: 'ANSWER' }) }));
		let lost = 0;
		const loses: typeof fetch = async (input, init) => {
			const res = await fetch(input, init);
			if (!String(input).includes('/api/answer') || lost) return res;
			const { answer } = (await res.clone().json()) as { answer: unknown };
			if (!answer) return res;
			lost++;
			throw new TypeError('connection reset');
		};
		expect(await new SignalClient(url, 'g', { fetch: loses }).join(hostings[0]!.id, 'OFFER')).toBe('ANSWER');
		expect(lost).toBe(1);
	});

	it('posts an answer again: the offer it belongs to is gone from the server', async () => {
		const url = await start();
		let failures = 2;
		const posts = flaky((method, path) => method === 'POST' && path === '/api/answer' && failures-- > 0);
		const host = new SignalClient(url, 'g', { fetch: posts });
		hostings.push(await host.host(ROOM, { onOffer: async () => ({ sdp: 'ANSWER' }) }));
		expect(await new SignalClient(url, 'g').join(hostings[0]!.id, 'OFFER')).toBe('ANSWER');
	});

	it('slows down while the server is away, and says when it is back', async () => {
		const url = await start({ pollMs: 20 });
		let down = false;
		let asked = 0;
		const host = new SignalClient(url, 'g', { fetch: flaky(() => down && ++asked > 0) });
		const said: string[] = [];
		hostings.push(
			await host.host(ROOM, {
				onOffer: async () => ({ refused: 'no' }),
				onReachable: (reachable) => said.push(reachable ? 'back' : 'away'),
			})
		);
		down = true;
		await new Promise((r) => setTimeout(r, 600));
		expect(asked).toBeGreaterThan(2);
		expect(asked).toBeLessThan(10);
		down = false;
		await until(() => said.includes('back'));
		expect(said).toEqual(['away', 'back']);
		expect(await host.list()).toHaveLength(1);
	});

	it('hands a listed room to another machine, under the same id', async () => {
		const url = await start();
		const answers = (by: string) => ({ onOffer: async () => ({ sdp: by }) });
		const old = await new SignalClient(url, 'g').host(ROOM, answers('old'));
		const next = new SignalClient(url, 'g').adopt(old.release(), { ...ROOM, hostName: 'bob' }, answers('new'));
		hostings.push(next);
		const guest = new SignalClient(url, 'g');
		await until(async () => (await guest.list())[0]?.hostName === 'bob');
		expect((await guest.list()).map((r) => r.id)).toEqual([old.id]);
		expect(await guest.join(old.id, 'offer')).toBe('new');
		await next.close();
		expect(await guest.list()).toEqual([]);
	});

	it('watches for offers on a room that takes nobody', async () => {
		const url = await start({ heartbeatMs: 60_000 });
		const hosting = await new SignalClient(url, 'g').host(
			{ ...ROOM, joinable: false },
			{ onOffer: async () => ({ sdp: 'ANSWER' }) }
		);
		hostings.push(hosting);
		hosting.watch(5000);
		expect(await new SignalClient(url, 'g').join(hosting.id, 'OFFER', { timeoutMs: 2500 })).toBe('ANSWER');
	});

	it('takes the room off the list when the page closes, with a request that outlives it', async () => {
		const url = await start();
		const page = new EventTarget();
		vi.stubGlobal('addEventListener', page.addEventListener.bind(page));
		vi.stubGlobal('removeEventListener', page.removeEventListener.bind(page));
		try {
			const sent: RequestInit[] = [];
			const client = new SignalClient(url, 'g', {
				fetch: (input, init) => {
					if (String(input).includes('/api/drop')) sent.push(init!);
					return fetch(input, init);
				},
			});
			await client.host(ROOM, { onOffer: async () => ({ refused: 'no' }) });
			page.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
			expect(sent).toHaveLength(0);
			page.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false }));
			expect(sent[0]).toMatchObject({ keepalive: true, headers: { 'content-type': 'text/plain' } });
			await until(async () => (await client.list()).length === 0);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe('signalBaseUrl', () => {
	it('accepts a bare host and a full url, and refuses nonsense', () => {
		expect(signalBaseUrl('rooms.example.app')).toBe('https://rooms.example.app');
		expect(signalBaseUrl(' http://localhost:9100/ ')).toBe('http://localhost:9100');
		expect(signalBaseUrl('')).toBeNull();
		expect(signalBaseUrl('http://')).toBeNull();
	});
});
