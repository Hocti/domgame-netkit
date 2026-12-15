import { describe, expect, it } from 'vitest';
import { KvStore, MemoryStore, type DirStore, type KvBackend } from '../src/store.ts';
import { Registry } from '../src/registry.ts';
import type { StoredRoom } from '../src/types.ts';

/**
 * A `KvBackend` over a `Map`, with real TTL semantics.
 *
 * The point of testing `KvStore` against this rather than against a live Redis is that the
 * contract being checked is *this package's* — key layout, what a scan has to return, that an
 * expired key behaves as absent. A real Redis would test Redis.
 */
function fakeKv(now: () => number): KvBackend & { size(): number } {
	const map = new Map<string, { value: string; expires: number }>();
	const live = (k: string): string | null => {
		const e = map.get(k);
		if (!e) return null;
		if (e.expires <= now()) {
			map.delete(k);
			return null;
		}
		return e.value;
	};
	return {
		get: async (key) => live(key),
		set: async (key, value, ttlSec) => void map.set(key, { value, expires: now() + ttlSec * 1000 }),
		del: async (key) => void map.delete(key),
		scan: async (prefix) => [...map.keys()].filter((k) => k.startsWith(prefix) && live(k) !== null),
		size: () => map.size,
	};
}

function clock(start = 1_000_000) {
	let t = start;
	return { now: () => t, advance: (ms: number) => (t += ms) };
}

/** One suite, both stores — the same reason netlobby runs one conformance suite over every
 *  adapter. Anything checked here is the contract; anything not checked is where they will
 *  quietly disagree, and this is a seam where "works in the CLI, empty on Vercel" is the bug. */
function conformance(name: string, make: (now: () => number) => DirStore): void {
	describe(`DirStore conformance — ${name}`, () => {
		const room = (over: Partial<StoredRoom> = {}): StoredRoom => ({
			id: 'r1',
			game: 'game-a',
			name: 'room',
			hostName: 'peter',
			url: 'ws://203.0.113.7:8787',
			players: 1,
			maxPlayers: 4,
			locked: false,
			state: 'lobby',
			data: {},
			since: 1_000_000,
			seen: 1_000_000,
			secret: 'sssh',
			expires: 1_060_000,
			...over,
		});

		it('round-trips a room', async () => {
			const c = clock();
			const store = make(c.now);
			await store.put(room());
			expect((await store.get('game-a', 'r1'))?.name).toBe('room');
		});

		it('answers null for an expired room without needing a sweep', async () => {
			const c = clock();
			const store = make(c.now);
			await store.put(room());
			c.advance(60_001);
			expect(await store.get('game-a', 'r1')).toBeNull();
			expect(await store.list('game-a')).toEqual([]);
		});

		it('keeps games in separate namespaces', async () => {
			const c = clock();
			const store = make(c.now);
			await store.put(room({ id: 'r1', game: 'game-a' }));
			await store.put(room({ id: 'r1', game: 'game-b' }));
			expect(await store.list('game-a')).toHaveLength(1);
			expect(await store.list('game-b')).toHaveLength(1);
			expect((await store.games()).sort()).toEqual(['game-a', 'game-b']);
		});

		it('replaces on put rather than accumulating', async () => {
			const c = clock();
			const store = make(c.now);
			await store.put(room({ players: 1 }));
			await store.put(room({ players: 3 }));
			const all = await store.list('game-a');
			expect(all).toHaveLength(1);
			expect(all[0]!.players).toBe(3);
		});

		it('drops', async () => {
			const c = clock();
			const store = make(c.now);
			await store.put(room());
			await store.drop('game-a', 'r1');
			expect(await store.get('game-a', 'r1')).toBeNull();
		});
	});
}

conformance('MemoryStore', (now) => new MemoryStore(now));
conformance('KvStore', (now) => new KvStore(fakeKv(now), { now }));

describe('KvStore', () => {
	it('keeps the secret out of the key, so enumerating keys enumerates nothing useful', async () => {
		const c = clock();
		const kv = fakeKv(c.now);
		const reg = new Registry({ now: c.now, store: new KvStore(kv, { now: c.now }) });
		const res = await reg.announce(
			{ game: 'game-a', name: 'r', hostName: 'p', address: { port: 8787 }, players: 1, maxPlayers: 4 },
			'203.0.113.7'
		);
		const keys = await kv.scan('netdir:');
		expect(keys).toHaveLength(1);
		expect(keys[0]).not.toContain(res.secret);
		expect(keys[0]).toContain(res.room.id);
	});

	it('escapes a game id, so a colon in one cannot forge a key in another', async () => {
		const c = clock();
		const kv = fakeKv(c.now);
		const store = new KvStore(kv, { now: c.now });
		await store.put({
			id: 'r1',
			game: 'game-a:evil',
			name: 'r',
			hostName: 'p',
			url: 'ws://x:1',
			players: 0,
			maxPlayers: 2,
			locked: false,
			state: 'lobby',
			data: {},
			since: c.now(),
			seen: c.now(),
			secret: 's',
			expires: c.now() + 60_000,
		});
		expect(await store.list('game-a')).toEqual([]);
		expect(await store.list('game-a:evil')).toHaveLength(1);
		expect(await store.games()).toEqual(['game-a:evil']);
	});

	it('lets the backend expire keys — sweep has nothing to do and says so', async () => {
		const store = new KvStore(fakeKv(() => Date.now()));
		expect(await store.sweep()).toBe(0);
	});
});
