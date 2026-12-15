import { afterEach, describe, expect, it } from 'vitest';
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

describe('signalBaseUrl', () => {
	it('accepts a bare host and a full url, and refuses nonsense', () => {
		expect(signalBaseUrl('rooms.example.app')).toBe('https://rooms.example.app');
		expect(signalBaseUrl(' http://localhost:9100/ ')).toBe('http://localhost:9100');
		expect(signalBaseUrl('')).toBeNull();
		expect(signalBaseUrl('http://')).toBeNull();
	});
});
