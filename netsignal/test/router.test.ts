import { describe, expect, it } from 'vitest';
import { makeRouter, type RouterOpts } from '../server/router.ts';
import type { AnswerRes, HostRes, JoinRes, RoomsRes } from '../src/protocol.ts';
import { roomIdOf } from '../src/rendezvous.ts';

const ROOM = {
	name: 'room',
	hostName: 'ann',
	players: 1,
	maxPlayers: 4,
	joinable: true,
	locked: false,
	data: { map: 'x' },
};

function world(opts: RouterOpts = {}) {
	let t = 1_000_000;
	const route = makeRouter({ now: () => t, requestsPerMinute: 0, ...opts });
	const call = async <T>(method: string, url: string, body?: unknown, remote = 'a'): Promise<{ status: number; body: T }> => {
		const reply = (await route({
			method,
			url,
			body: body === undefined ? '' : JSON.stringify(body),
			remote,
		}))!;
		return { status: reply.status, body: JSON.parse(reply.body) as T };
	};
	return { call, advance: (ms: number) => (t += ms) };
}

describe('router', () => {
	it('lists a hosted room without its secret, and drops it when the host stops refreshing', async () => {
		const w = world();
		const host = (await w.call<HostRes>('POST', '/api/host', { game: 'g', room: ROOM })).body;
		expect(host.id).toBe(await roomIdOf(host.secret));
		const list = (await w.call<RoomsRes>('GET', '/api/rooms?game=g')).body;
		expect(list.rooms).toHaveLength(1);
		expect(list.rooms[0]).toMatchObject({ id: host.id, name: 'room', data: { map: 'x' } });
		expect(JSON.stringify(list)).not.toContain(host.secret);
		expect((await w.call<RoomsRes>('GET', '/api/rooms?game=other')).body.rooms).toEqual([]);

		w.advance(60_000);
		await w.call('POST', '/api/host', { game: 'g', secret: host.secret, room: { ...ROOM, players: 2 } });
		w.advance(60_000);
		expect((await w.call<RoomsRes>('GET', '/api/rooms?game=g')).body.rooms[0]?.players).toBe(2);
		w.advance(90_000);
		expect((await w.call<RoomsRes>('GET', '/api/rooms?game=g')).body.rooms).toEqual([]);
	});

	it('gives an expired room its id back when the host announces again', async () => {
		const w = world();
		const host = (await w.call<HostRes>('POST', '/api/host', { game: 'g', room: ROOM })).body;
		w.advance(200_000);
		const again = (await w.call<HostRes>('POST', '/api/host', { game: 'g', secret: host.secret, room: ROOM })).body;
		expect(again.id).toBe(host.id);
		expect((await w.call<RoomsRes>('GET', '/api/rooms?game=g')).body.rooms).toHaveLength(1);
	});

	it('carries one offer to the host and one answer back', async () => {
		const w = world();
		const host = (await w.call<HostRes>('POST', '/api/host', { game: 'g', room: ROOM })).body;
		const join = (await w.call<JoinRes>('POST', '/api/join', { game: 'g', id: host.id, name: 'bob', sdp: 'OFFER' }))
			.body;
		const path = `/api/answer?id=${host.id}&offer=${join.offer}`;
		expect((await w.call<AnswerRes>('GET', path)).body.answer).toBeNull();

		const poll = (await w.call<HostRes>('POST', '/api/host', { game: 'g', secret: host.secret })).body;
		expect(poll.offers).toEqual([{ id: join.offer, name: 'bob', sdp: 'OFFER' }]);
		expect((await w.call<HostRes>('POST', '/api/host', { game: 'g', secret: host.secret })).body.offers).toEqual(
			[]
		);

		await w.call('POST', '/api/answer', {
			game: 'g',
			secret: host.secret,
			offer: join.offer,
			answer: { sdp: 'ANSWER' },
		});
		expect((await w.call<AnswerRes>('GET', path)).body.answer).toEqual({ sdp: 'ANSWER' });
		// The player may not have received that reply, so it is there to be read again for a while.
		expect((await w.call<AnswerRes>('GET', path)).body.answer).toEqual({ sdp: 'ANSWER' });
		w.advance(16_000);
		expect((await w.call<AnswerRes>('GET', path)).body.answer).toBeNull();
	});

	it("refuses a join to a room that is gone, to another game's room, and to a full mailbox", async () => {
		const w = world({ maxPendingOffers: 2 });
		const host = (await w.call<HostRes>('POST', '/api/host', { game: 'g', room: ROOM })).body;
		expect((await w.call('POST', '/api/join', { game: 'g', id: 'aaaaaaaaaa', name: '', sdp: 'x' })).status).toBe(
			404
		);
		expect((await w.call('POST', '/api/join', { game: 'other', id: host.id, name: '', sdp: 'x' })).status).toBe(
			404
		);
		for (let i = 0; i < 2; i++)
			expect((await w.call('POST', '/api/join', { game: 'g', id: host.id, name: '', sdp: 'x' })).status).toBe(
				200
			);
		expect((await w.call('POST', '/api/join', { game: 'g', id: host.id, name: '', sdp: 'x' })).status).toBe(429);
		const poll = (await w.call<HostRes>('POST', '/api/host', { game: 'g', secret: host.secret })).body;
		expect(poll.offers).toHaveLength(2);
	});

	it('does not hand a stale offer to the host', async () => {
		const w = world();
		const host = (await w.call<HostRes>('POST', '/api/host', { game: 'g', room: ROOM })).body;
		await w.call('POST', '/api/join', { game: 'g', id: host.id, name: '', sdp: 'x' });
		w.advance(44_000);
		await w.call('POST', '/api/join', { game: 'g', id: host.id, name: 'late', sdp: 'y' });
		w.advance(2_000);
		const poll = (await w.call<HostRes>('POST', '/api/host', { game: 'g', secret: host.secret })).body;
		expect(poll.offers.map((o) => o.name)).toEqual(['late']);
	});

	it('only the holder of the secret can answer for or drop a room', async () => {
		const w = world();
		const host = (await w.call<HostRes>('POST', '/api/host', { game: 'g', room: ROOM })).body;
		const other = (await w.call<HostRes>('POST', '/api/host', { game: 'g', room: ROOM })).body;
		await w.call('POST', '/api/drop', { game: 'g', secret: other.secret });
		expect((await w.call<RoomsRes>('GET', '/api/rooms?game=g')).body.rooms.map((r) => r.id)).toEqual([host.id]);
		expect((await w.call('POST', '/api/host', { game: 'other', secret: host.secret, room: ROOM })).status).toBe(
			403
		);
	});

	it('rejects malformed input', async () => {
		const w = world();
		expect((await w.call('GET', '/api/rooms')).status).toBe(400);
		expect((await w.call('POST', '/api/host', { game: 'g', room: { ...ROOM, maxPlayers: 0 } })).status).toBe(400);
		expect((await w.call('POST', '/api/host', { game: 'g', secret: 'short', room: ROOM })).status).toBe(400);
		expect((await w.call('POST', '/api/join', { game: 'g', id: 'NOPE', sdp: 'x' })).status).toBe(400);
		expect((await w.call('GET', '/api/rooms?game=g&v=9')).status).toBe(400);
		expect((await w.call('GET', '/api/nothing')).status).toBe(404);
		const big = { game: 'g', id: 'aaaaaaaaaa', name: '', sdp: 'x'.repeat(70_000) };
		expect((await w.call('POST', '/api/join', big)).status).toBe(413);
	});

	it('limits one address and leaves a path that is not the API to the caller', async () => {
		const route = makeRouter({ requestsPerMinute: 2 });
		const get = () => route({ method: 'GET', url: '/api/rooms?game=g', body: '', remote: 'a' });
		expect((await get())!.status).toBe(200);
		expect((await get())!.status).toBe(200);
		expect((await get())!.status).toBe(429);
		expect((await route({ method: 'GET', url: '/api/rooms?game=g', body: '', remote: 'b' }))!.status).toBe(200);
		expect(await route({ method: 'GET', url: '/', body: '', remote: 'a' })).toBeNull();
	});

	it('refuses to serve from a process-local store when a shared one is required', async () => {
		const w = world({ requireSharedStore: true });
		expect((await w.call('GET', '/api/rooms?game=g')).status).toBe(503);
		expect((await w.call<{ ok: boolean; store: string }>('GET', '/api/health')).body).toMatchObject({
			ok: false,
			store: 'memory',
		});
	});

	const LOCKED = { ...ROOM, password: 'hunter2' };
	const joinWith = (w: ReturnType<typeof world>, id: string, password?: string, remote?: string) =>
		w.call<{ offer?: string; error?: { code: string } }>(
			'POST',
			'/api/join',
			{ game: 'g', id, name: 'bob', sdp: 'offer', password },
			remote
		);

	it('passes nothing to the host before the password is right, and shows nobody what it is', async () => {
		const w = world();
		const host = (await w.call<HostRes>('POST', '/api/host', { game: 'g', room: LOCKED })).body;
		const list = (await w.call<RoomsRes>('GET', '/api/rooms?game=g')).body;
		expect(list.rooms[0]?.locked).toBe(true);
		expect(Object.keys(list.rooms[0]!)).not.toEqual(expect.arrayContaining(['lock']));
		expect(JSON.stringify(list)).not.toContain('hunter2');

		const offers = async () =>
			(await w.call<HostRes>('POST', '/api/host', { game: 'g', secret: host.secret })).body.offers;
		expect((await joinWith(w, host.id)).body.error?.code).toBe('wrong_password');
		expect((await joinWith(w, host.id, 'guess')).body.error?.code).toBe('wrong_password');
		expect(await offers()).toEqual([]);
		expect((await joinWith(w, host.id, 'hunter2')).status).toBe(200);
		expect(await offers()).toHaveLength(1);
	});

	it('asks nobody for the password of a room that takes nobody', async () => {
		const w = world();
		for (const [room, why] of [
			[{ ...LOCKED, joinable: false }, 'room_locked'],
			[{ ...LOCKED, joinable: false, players: LOCKED.maxPlayers }, 'room_full'],
		] as const) {
			const { id } = (await w.call<HostRes>('POST', '/api/host', { game: 'g', room })).body;
			expect((await joinWith(w, id)).body.error).toMatchObject({ code: 'refused', message: why });
			expect((await joinWith(w, id, 'guess')).body.error).toMatchObject({ code: 'refused', message: why });
			expect((await joinWith(w, id, 'hunter2')).status).toBe(200);
		}
	});

	it('stops an address that keeps guessing, even once it guesses right, and nobody else', async () => {
		const w = world();
		const { id } = (await w.call<HostRes>('POST', '/api/host', { game: 'g', room: LOCKED })).body;
		// Asking without a password is not a guess.
		for (let i = 0; i < 10; i++) await joinWith(w, id);
		for (let i = 0; i < 5; i++) expect((await joinWith(w, id, `${i}`)).body.error?.code).toBe('wrong_password');
		expect((await joinWith(w, id, 'hunter2')).body.error?.code).toBe('too_many_tries');
		expect((await joinWith(w, id, 'hunter2', 'b')).status).toBe(200);
	});

	it('stops everybody once many addresses guess, and lets them try again later', async () => {
		const w = world({ maxRoomTries: 3, triesMs: 60_000 });
		const { id } = (await w.call<HostRes>('POST', '/api/host', { game: 'g', room: LOCKED })).body;
		// One customer's IPv6 addresses are one address.
		for (let i = 0; i < 6; i++) await joinWith(w, id, 'x', `2001:db8:1:1::${i}`);
		expect((await joinWith(w, id, 'hunter2', 'b')).body.error?.code).toBe('too_many_tries');
		w.advance(60_000);
		expect((await joinWith(w, id, 'hunter2', 'b')).status).toBe(200);
	});

	it('keeps a private room out of the list and open to whoever knows its id', async () => {
		const w = world();
		const { id } = (await w.call<HostRes>('POST', '/api/host', { game: 'g', room: { ...ROOM, private: true } })).body;
		expect((await w.call<RoomsRes>('GET', '/api/rooms?game=g')).body.rooms).toEqual([]);
		expect((await joinWith(w, id)).status).toBe(200);
	});
});
