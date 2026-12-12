import { afterAll, describe, expect, it } from 'vitest';
import {
	MemoryStore,
	PostgresStore,
	RedisStore,
	migratePostgres,
	neonHttpCall,
	type SignalStore,
} from '../src/store.ts';
import type { StoredRoom } from '../src/types.ts';
import { fakeRedis } from './fakeRedis.ts';

function room(id: string, game: string, expires: number): StoredRoom {
	return {
		id,
		game,
		name: id,
		hostName: 'host',
		players: 1,
		maxPlayers: 4,
		joinable: true,
		locked: false,
		data: {},
		created: 0,
		updated: 0,
		expires,
	};
}

/** Every store must pass this; what it does not check is where two stores will disagree. */
function conformance(name: string, make: (now: () => number) => SignalStore | Promise<SignalStore>): void {
	describe(name, () => {
		it("lists a game's live rooms and nobody else's", async () => {
			let t = 1000;
			const s = await make(() => t);
			await s.putRoom(room('a', 'g1', 2000));
			await s.putRoom(room('b', 'g1', 3000));
			await s.putRoom(room('c', 'g2', 3000));
			expect((await s.listRooms('g1')).map((r) => r.id).sort()).toEqual(['a', 'b']);
			expect(await s.countRooms('g1')).toBe(2);
			t = 2000;
			expect((await s.listRooms('g1')).map((r) => r.id)).toEqual(['b']);
			expect(await s.getRoom('a')).toBeNull();
			expect(await s.countRooms('g1')).toBe(1);
		});

		it('replaces a room put twice and forgets a dropped one', async () => {
			const s = await make(() => 0);
			await s.putRoom(room('a', 'g', 100));
			await s.putRoom({ ...room('a', 'g', 200), players: 3 });
			expect((await s.listRooms('g')).map((r) => r.players)).toEqual([3]);
			await s.dropRoom('g', 'a');
			expect(await s.listRooms('g')).toEqual([]);
			expect(await s.getRoom('a')).toBeNull();
		});

		it('hands offers out once, oldest first, and drops a stale mailbox', async () => {
			let t = 0;
			const s = await make(() => t);
			expect(await s.pushOffer('a', { id: 'o1', name: 'x', sdp: '1', at: 0 }, 100)).toBe(1);
			expect(await s.pushOffer('a', { id: 'o2', name: 'y', sdp: '2', at: 0 }, 100)).toBe(2);
			expect(await s.pushOffer('a', { id: 'o3', name: 'z', sdp: '3', at: 0 }, 100)).toBe(3);
			await s.popNewestOffer('a');
			expect((await s.takeOffers('a', 1)).map((o) => o.id)).toEqual(['o1']);
			expect((await s.takeOffers('a', 8)).map((o) => o.id)).toEqual(['o2']);
			expect(await s.takeOffers('a', 8)).toEqual([]);
			await s.pushOffer('a', { id: 'o4', name: 'x', sdp: '4', at: 0 }, 100);
			t = 100;
			expect(await s.takeOffers('a', 8)).toEqual([]);
		});

		it('gives an answer to exactly one reader, and not after it expired', async () => {
			let t = 0;
			const s = await make(() => t);
			expect(await s.takeAnswer('a', 'o1')).toBeNull();
			await s.putAnswer('a', 'o1', { sdp: 'answer' }, 100);
			expect(await s.takeAnswer('a', 'o1')).toEqual({ sdp: 'answer' });
			expect(await s.takeAnswer('a', 'o1')).toBeNull();
			await s.putAnswer('a', 'o2', { refused: 'full' }, 100);
			t = 100;
			expect(await s.takeAnswer('a', 'o2')).toBeNull();
		});
	});
}

conformance('MemoryStore', (now) => new MemoryStore(now));
conformance('RedisStore', (now) => new RedisStore(fakeRedis(now), { now }));

/**
 * Postgres needs a real database: set `NETSIGNAL_TEST_DATABASE_URL` to a Neon branch to run it.
 * Every case gets tables of its own, dropped afterwards.
 */
const testDatabase = process.env.NETSIGNAL_TEST_DATABASE_URL;
if (testDatabase) {
	const sql = neonHttpCall(testDatabase);
	const prefixes: string[] = [];
	afterAll(async () => {
		for (const p of prefixes)
			for (const table of ['rooms', 'offers', 'answers']) await sql(`DROP TABLE IF EXISTS ${p}${table}`, []);
	});
	conformance('PostgresStore', async (now) => {
		const prefix = `t${Math.random().toString(36).slice(2, 10)}_`;
		prefixes.push(prefix);
		await migratePostgres(sql, prefix);
		return new PostgresStore(sql, { prefix, now });
	});
} else describe.skip('PostgresStore (set NETSIGNAL_TEST_DATABASE_URL)', () => it('needs a database', () => {}));

describe('neonHttpCall', () => {
	it("posts one statement to the endpoint's api host and answers its rows", async () => {
		const sent: { url: string; init: RequestInit }[] = [];
		const fetchFn = (async (url: string, init: RequestInit) => {
			sent.push({ url, init });
			return new Response(JSON.stringify({ rows: [['42']] }), { status: 200 });
		}) as unknown as typeof fetch;
		const url = 'postgresql://u:pw@ep-x-1.c-2.us-east-1.aws.neon.tech/db?sslmode=require';
		expect(await neonHttpCall(url, fetchFn)('select $1', [41])).toEqual([['42']]);
		expect(sent[0]!.url).toBe('https://api.c-2.us-east-1.aws.neon.tech/sql');
		expect((sent[0]!.init.headers as Record<string, string>)['Neon-Connection-String']).toBe(url);
		expect(JSON.parse(sent[0]!.init.body as string)).toEqual({ query: 'select $1', params: [41] });
	});

	it('says what Postgres said, and never the connection string', async () => {
		const fetchFn = (async () =>
			new Response(JSON.stringify({ message: 'relation "x" does not exist' }), {
				status: 400,
			})) as unknown as typeof fetch;
		const call = neonHttpCall('postgresql://u:secret@ep-x.aws.neon.tech/db', fetchFn);
		await expect(call('select 1', [])).rejects.toThrow('postgres 400: relation "x" does not exist');
		await expect(call('select 1', [])).rejects.not.toThrow(/secret/);
	});
});
