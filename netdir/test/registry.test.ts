import { describe, expect, it } from 'vitest';
import { Registry } from '../src/registry.ts';
import { MemoryStore } from '../src/store.ts';
import { DirError } from '../src/types.ts';
import type { AnnounceReq } from '../src/protocol.ts';

/** A minimal valid announcement, so each test only writes the field it is about. */
function req(over: Partial<AnnounceReq> = {}): AnnounceReq {
	return {
		game: 'game-a',
		name: "peter's room",
		hostName: 'peter',
		address: { port: 8787 },
		players: 1,
		maxPlayers: 4,
		locked: false,
		state: 'lobby',
		data: {},
		...over,
	};
}

/** A clock the test drives, so a TTL can expire without the test waiting a minute for it. */
function clock(start = 1_000_000) {
	let t = start;
	return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('Registry — announcing', () => {
	it('mints an id and a secret on the first announce, and lists the room', async () => {
		const reg = new Registry();
		const res = await reg.announce(req(), '203.0.113.7');

		expect(res.room.id).toBeTruthy();
		expect(res.secret).toBeTruthy();
		expect(res.room.name).toBe("peter's room");

		const list = await reg.list('game-a');
		expect(list.rooms).toHaveLength(1);
		expect(list.rooms[0]!.id).toBe(res.room.id);
	});

	it('never puts the secret in a listing', async () => {
		const reg = new Registry();
		const res = await reg.announce(req(), '203.0.113.7');
		const listed = (await reg.list('game-a')).rooms[0]!;

		expect(JSON.stringify(listed)).not.toContain(res.secret);
		expect(listed).not.toHaveProperty('secret');
		expect(listed).not.toHaveProperty('expires');
	});

	it('refreshes in place rather than duplicating, and keeps the original id', async () => {
		const c = clock();
		const reg = new Registry({ now: c.now });
		const first = await reg.announce(req(), '203.0.113.7');

		c.advance(5000);
		const again = await reg.announce(
			{ ...req({ players: 3 }), id: first.room.id, secret: first.secret },
			'203.0.113.7'
		);

		expect(again.room.id).toBe(first.room.id);
		expect(again.room.players).toBe(3);
		expect(again.room.since).toBe(first.room.since); // "up for N minutes" must not reset
		expect(again.room.seen).toBeGreaterThan(first.room.seen);
		expect((await reg.list('game-a')).rooms).toHaveLength(1);
	});

	it('refuses a refresh with the wrong secret', async () => {
		const reg = new Registry();
		const first = await reg.announce(req(), '203.0.113.7');

		await expect(
			reg.announce({ ...req({ name: 'stolen' }), id: first.room.id, secret: 'nope' }, '198.51.100.1')
		).rejects.toThrow(DirError);
		expect((await reg.list('game-a')).rooms[0]!.name).toBe("peter's room");
	});

	it('re-announces as a new room when the old listing has already expired', async () => {
		// The case a host hits after its own network was out for longer than one TTL. Answering
		// `no_such_room` would leave the room silently unlisted while the player sits in it.
		const c = clock();
		const reg = new Registry({ now: c.now, policy: { ttlMs: 10_000 } });
		const first = await reg.announce(req(), '203.0.113.7');

		c.advance(11_000);
		const again = await reg.announce({ ...req(), id: first.room.id, secret: first.secret }, '203.0.113.7');

		expect(again.room.id).not.toBe(first.room.id);
		expect((await reg.list('game-a')).rooms).toHaveLength(1);
	});
});

describe('Registry — the address a player is handed', () => {
	it('fills the host in from where the announcement came from', async () => {
		const reg = new Registry();
		const res = await reg.announce(req({ address: { port: 8787 } }), '203.0.113.7');
		expect(res.room.url).toBe('ws://203.0.113.7:8787');
	});

	it('lets an explicit host win over the inferred one', async () => {
		const reg = new Registry();
		const res = await reg.announce(req({ address: { port: 8787, host: 'play.example.com' } }), '203.0.113.7');
		expect(res.room.url).toBe('ws://play.example.com:8787');
	});

	it('unwraps an IPv4-mapped IPv6 remote', async () => {
		const reg = new Registry();
		const res = await reg.announce(req(), '::ffff:203.0.113.7');
		expect(res.room.url).toBe('ws://203.0.113.7:8787');
	});

	it('brackets a real IPv6 remote so the port is not read as part of the address', async () => {
		const reg = new Registry();
		const res = await reg.announce(req(), '2001:db8::1');
		expect(res.room.url).toBe('ws://[2001:db8::1]:8787');
		expect(new URL(res.room.url).port).toBe('8787');
	});

	it('honours the wss scheme, which is what a browser-hosted room needs', async () => {
		const reg = new Registry();
		const res = await reg.announce(
			req({ address: { port: 443, scheme: 'wss', host: 'play.example.com' } }),
			'203.0.113.7'
		);
		expect(res.room.url).toBe('wss://play.example.com:443');
	});
});

describe('Registry — games are separate directories', () => {
	it('never shows one game the other game’s rooms', async () => {
		const reg = new Registry();
		await reg.announce(req({ game: 'game-a', name: 'ping' }), '203.0.113.7');
		await reg.announce(req({ game: 'game-b', name: 'other' }), '203.0.113.8');

		expect((await reg.list('game-a')).rooms.map((r) => r.name)).toEqual(['ping']);
		expect((await reg.list('game-b')).rooms.map((r) => r.name)).toEqual(['other']);
		expect((await reg.list('chess')).rooms).toEqual([]);
	});

	it('scopes a secret to its own game, so an id cannot be reused across them', async () => {
		const reg = new Registry();
		const a = await reg.announce(req({ game: 'game-a' }), '203.0.113.7');
		// Same id, same secret, different game: there is no such room, so this is a fresh announce.
		const b = await reg.announce({ ...req({ game: 'game-b' }), id: a.room.id, secret: a.secret }, '203.0.113.7');
		expect(b.room.id).not.toBe(a.room.id);
	});
});

describe('Registry — expiry and removal', () => {
	it('drops a listing that stopped refreshing', async () => {
		const c = clock();
		const reg = new Registry({ now: c.now, policy: { ttlMs: 10_000 } });
		await reg.announce(req(), '203.0.113.7');
		expect((await reg.list('game-a')).rooms).toHaveLength(1);

		c.advance(10_001);
		expect((await reg.list('game-a')).rooms).toHaveLength(0);
	});

	it('drops on request, and is idempotent about it', async () => {
		const reg = new Registry();
		const res = await reg.announce(req(), '203.0.113.7');

		expect(await reg.drop('game-a', res.room.id, res.secret)).toEqual({ dropped: true });
		expect(await reg.drop('game-a', res.room.id, res.secret)).toEqual({ dropped: false });
		expect((await reg.list('game-a')).rooms).toHaveLength(0);
	});

	it('refuses a drop with the wrong secret', async () => {
		const reg = new Registry();
		const res = await reg.announce(req(), '203.0.113.7');
		await expect(reg.drop('game-a', res.room.id, 'nope')).rejects.toThrow(DirError);
		expect((await reg.list('game-a')).rooms).toHaveLength(1);
	});

	it('sweeps expired rooms out of the store, not merely out of the answers', async () => {
		const c = clock();
		const store = new MemoryStore(c.now);
		const reg = new Registry({ now: c.now, store, policy: { ttlMs: 10_000 } });
		await reg.announce(req(), '203.0.113.7');

		c.advance(10_001);
		// `list` filters, so the room is already invisible; the point here is that nothing is left
		// behind for it. A directory whose store only grows is one that falls over in a week.
		expect(await reg.sweep()).toBe(1);
		expect(await reg.sweep()).toBe(0);
	});

	it('evicts the least recently refreshed room when a game is at its cap', async () => {
		const c = clock();
		const reg = new Registry({ now: c.now, policy: { maxRoomsPerGame: 2, ttlMs: 60_000 } });
		const a = await reg.announce(req({ name: 'a' }), '203.0.113.1');
		c.advance(1000);
		await reg.announce(req({ name: 'b' }), '203.0.113.2');
		c.advance(1000);
		await reg.announce(req({ name: 'c' }), '203.0.113.3');

		const names = (await reg.list('game-a')).rooms.map((r) => r.name);
		expect(names).toHaveLength(2);
		expect(names).not.toContain('a');
		void a;
	});
});
