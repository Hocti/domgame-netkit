import { afterEach, describe, expect, it, vi } from 'vitest';
import { directoryBaseUrl, listRooms, RoomListing } from '../src/client.ts';
import { makeRouter } from '../server/router.ts';
import { DirError } from '../src/types.ts';

/**
 * Point `fetch` straight at the router.
 *
 * No socket, no port, no waiting — and, more to the point, the client is tested against the very
 * code that will answer it in production rather than against a hand-written mock that agrees with
 * whatever the client currently does.
 */
function serve(route = makeRouter(), remote = '203.0.113.7'): { calls: number } {
	const state = { calls: 0 };
	vi.stubGlobal('fetch', async (url: string, init?: { method?: string; body?: string }) => {
		state.calls++;
		const reply = await route({
			method: init?.method ?? 'GET',
			url: String(url),
			body: init?.body ?? '',
			remote,
		});
		if (!reply) return new Response('netdir', { status: 200, headers: { 'content-type': 'text/plain' } });
		return new Response(reply.body, { status: reply.status, headers: { 'content-type': reply.type } });
	});
	return state;
}

const BASE = 'http://dir.example';

const announce = {
	game: 'game-a',
	name: 'room one',
	hostName: 'peter',
	address: { port: 8787 },
	players: 1,
	maxPlayers: 4,
};

afterEach(() => vi.unstubAllGlobals());

describe('directoryBaseUrl', () => {
	it('accepts the host:port a person actually reads out', () => {
		expect(directoryBaseUrl('example.com:9000')).toBe('http://example.com:9000');
		expect(directoryBaseUrl('  127.0.0.1:9000/ ')).toBe('http://127.0.0.1:9000');
	});

	it('keeps a scheme that was given, because a hosted directory is https-only', () => {
		expect(directoryBaseUrl('https://rooms.example.app')).toBe('https://rooms.example.app');
	});

	it('keeps a path, so a directory can live under one', () => {
		expect(directoryBaseUrl('https://example.app/rooms')).toBe('https://example.app/rooms');
	});

	it('answers null for something that cannot be an address', () => {
		expect(directoryBaseUrl('')).toBeNull();
		expect(directoryBaseUrl('   ')).toBeNull();
	});
});

describe('RoomListing', () => {
	it('announces, appears in the list, and drops on stop', async () => {
		serve();
		const listing = new RoomListing(BASE, announce);
		const room = await listing.start();
		expect(room.url).toBe('ws://203.0.113.7:8787');

		expect((await listRooms(BASE, { game: 'game-a' })).rooms).toHaveLength(1);

		await listing.stop();
		expect((await listRooms(BASE, { game: 'game-a' })).rooms).toHaveLength(0);
	});

	it('a stop that lands while the first announce is in flight still takes the room off the list', async () => {
		serve();
		const listing = new RoomListing(BASE, announce);
		const starting = listing.start();
		await listing.stop(); // the player left before the directory answered
		await starting;
		expect((await listRooms(BASE, { game: 'game-a' })).rooms).toHaveLength(0);
	});

	it('pushes an update immediately rather than waiting for the next beat', async () => {
		serve();
		const listing = new RoomListing(BASE, announce);
		await listing.start();
		await listing.update({ players: 3, state: 'playing' });

		const row = (await listRooms(BASE, { game: 'game-a' })).rooms[0]!;
		expect(row.players).toBe(3);
		expect(row.state).toBe('playing');
		await listing.stop();
	});

	it('keeps the same id across refreshes', async () => {
		serve();
		const listing = new RoomListing(BASE, announce);
		const first = await listing.start();
		await listing.refresh();
		expect(listing.room!.id).toBe(first.id);
		await listing.stop();
	});

	it('survives a refresh failure instead of throwing into the match', async () => {
		// A directory that blinks must not take the room down with it: everyone already in the
		// room is unaffected, and the listing comes back on the next beat.
		serve();
		const seen: Error[] = [];
		const listing = new RoomListing(BASE, announce, { onError: (e) => seen.push(e) });
		await listing.start();

		vi.stubGlobal('fetch', async () => {
			throw new TypeError('network down');
		});
		await expect(listing.refresh()).resolves.toBeUndefined();
		expect(listing.lastError).toBeInstanceOf(DirError);
		expect(seen).toHaveLength(1);

		serve();
		await listing.refresh();
		expect(listing.lastError).toBeNull();
		await listing.stop();
	});

	it('throws from start(), because the player pressed a button that said "list my room"', async () => {
		vi.stubGlobal('fetch', async () => {
			throw new TypeError('network down');
		});
		await expect(new RoomListing(BASE, announce).start()).rejects.toThrow(/could not reach/);
	});

	// A firewall that drops instead of refusing leaves `fetch` waiting for minutes, and the panel
	// that asked showing "busy" for as long.
	it('gives up on a directory that never answers, and says how long it waited', async () => {
		vi.stubGlobal(
			'fetch',
			(_url: string, init?: { signal?: AbortSignal }) =>
				new Promise((_resolve, reject) =>
					init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))
				)
		);
		await expect(listRooms(BASE, { game: 'game-a', timeoutMs: 30 })).rejects.toThrow(/did not answer within/);
		await expect(new RoomListing(BASE, announce, { timeoutMs: 30 }).start()).rejects.toThrow(
			/did not answer within/
		);
	});

	it('sends an update that landed while a heartbeat was in flight, instead of waiting a beat', async () => {
		const route = makeRouter();
		const state = serve(route);
		const listing = new RoomListing(BASE, announce);
		await listing.start();
		const heartbeat = listing.refresh();
		await listing.update({ players: 3 });
		await heartbeat;
		expect((await listRooms(BASE, { game: 'game-a' })).rooms[0]!.players).toBe(3);
		expect(state.calls).toBeGreaterThanOrEqual(3);
		await listing.stop();
	});

	it('reports a URL that answers but is not a directory, rather than a parse error', async () => {
		vi.stubGlobal('fetch', async () => new Response('<html>hello</html>', { status: 200 }));
		await expect(listRooms(BASE, { game: 'game-a' })).rejects.toThrow(/not a room directory/);
	});

	it('surfaces the directory’s own sentence for a refusal', async () => {
		serve();
		await expect(listRooms(BASE, { game: '' })).rejects.toThrow(/game is required/);
	});
});

describe('listRooms', () => {
	it('asks for one game and gets only that game', async () => {
		serve();
		await new RoomListing(BASE, announce).start();
		await new RoomListing(BASE, { ...announce, game: 'game-b', name: 'room two' }).start();

		expect((await listRooms(BASE, { game: 'game-a' })).rooms.map((r) => r.name)).toEqual(['room one']);
		expect((await listRooms(BASE, { game: 'game-b' })).rooms.map((r) => r.name)).toEqual(['room two']);
	});
});
