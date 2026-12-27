import { afterEach, describe, expect, it } from 'vitest';
import { roomInLink, roomLink, SignalClient } from '@domgame-netkit/netsignal';
import { createSignalServer, type SignalServer } from '@domgame-netkit/netsignal/server';
import { Ch, P2pLobby, type NetEvents, type Rendezvous } from '../src/index';
import { FakeRtcWorld } from './fakeRtc';

/**
 * The lobby against the real rendezvous: `netsignal`'s server over HTTP and its client, with only
 * the peer connections faked. What this pins is the seam between the two packages.
 */
let server: SignalServer | undefined;
const lobbies: P2pLobby[] = [];

afterEach(async () => {
	for (const l of lobbies.splice(0)) l.dispose();
	await server?.close();
	server = undefined;
});

/** Between two requests for the list: the server limits how often one address may ask. */
const LIST_MS = 200;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(done: () => boolean | Promise<boolean>, everyMs = 10): Promise<void> {
	const end = Date.now() + 20_000;
	while (!(await done())) {
		if (Date.now() > end) throw new Error('condition not met in time');
		await sleep(everyMs);
	}
}

describe('p2p lobby over a netsignal server', () => {
	it.each(['public', 'private'] as const)(
		'joins a reopened %s room with its original invite link',
		async (visibility) => {
			server = await createSignalServer({ port: 0, pollMs: 20 });
			const rtc = new FakeRtcWorld();
			const make = async (name: string, fixedRoomKey?: string) => {
				const lobby = new P2pLobby({
					name,
					rendezvous: new SignalClient(server!.url, 'test-game', { fixedRoomKey }),
					factory: rtc.factoryFor(name),
				});
				lobbies.push(lobby);
				await lobby.init();
				return lobby;
			};
			const key = crypto.randomUUID();
			const first = await make('first', key);
			const original = await first.createRoom({ name: 'den', maxMembers: 2, visibility, fixedId: true });
			const invite = roomLink('https://game.example/', original.id);
			first.dispose();

			const host = await make('reopened', key);
			const reopened = await host.createRoom({ name: 'new den', maxMembers: 2, visibility, fixedId: true });
			expect(reopened.id).toBe(original.id);
			const guest = await make('guest');
			const joined = await guest.joinRoom(roomInLink(invite)!);
			expect(joined.members.map((member) => member.name)).toContain('reopened');
			const replacementKey = crypto.randomUUID();
			await host.changeAccess({ rotate: true, replacementKey });
			const rotated = host.room!.id;
			expect(rotated).not.toBe(original.id);
			await host.leaveRoom();
			const next = await make('next', replacementKey);
			expect((await next.createRoom({ name: 'next', maxMembers: 2, visibility, fixedId: true })).id).toBe(
				rotated
			);
		}
	);

	it('rotates a live private invite, keeps members and enforces new access at the hub and the listing', async () => {
		server = await createSignalServer({ port: 0, pollMs: 20 });
		const rtc = new FakeRtcWorld();
		const make = async (name: string) => {
			const l = new P2pLobby({
				name,
				rendezvous: new SignalClient(server!.url, 'doors'),
				factory: rtc.factoryFor(name),
			});
			lobbies.push(l);
			await l.init();
			return l;
		};
		const host = await make('host'),
			guest = await make('guest'),
			other = await make('other');
		const room = await host.createRoom({ name: 'house', maxMembers: 5, visibility: 'private' });
		expect(await guest.listRooms()).toEqual([]);
		expect((await guest.lookupRoom(room.id))?.name).toBe('house');
		await guest.joinRoom(room.id);
		await expect(guest.changeAccess({ rotate: true })).rejects.toMatchObject({ code: 'not_host' });
		await host.changeAccess({ visibility: 'public', password: 'new' });
		await waitFor(() => guest.room?.id !== room.id);
		const id = host.room!.id;
		expect(guest.room?.id).toBe(id);
		expect(await other.lookupRoom(room.id)).toBeNull();
		expect((await other.listRooms())[0]?.locked).toBe(true);
		await expect(other.joinRoom(id)).rejects.toMatchObject({ code: 'wrong_password' });
		await other.joinRoom(id, { password: 'new' });
		await host.setJoinable(false);
		await waitFor(async () => !(await other.lookupRoom(id))?.joinable, LIST_MS);
		await host.changeAccess({ password: '' });
		await host.setJoinable(true);
		await waitFor(async () => (await other.lookupRoom(id))?.locked === false, LIST_MS);
		expect(host.room?.members).toHaveLength(3);
	});

	it('adds optional TURN to both sides of a signalled connection', async () => {
		const origin = 'https://game.example';
		const relay = { urls: 'turn:relay.example', username: 'user', credential: 'password' };
		server = await createSignalServer({
			port: 0,
			pollMs: 20,
			turn: { origins: new Set([origin]), issue: async () => ({ iceServers: [relay], ttl: 3600 }) },
		});
		const rtc = new FakeRtcWorld();
		const configs = new Map<string, RTCConfiguration>();
		const make = async (name: string): Promise<P2pLobby> => {
			const rendezvous = new SignalClient(server!.url, 'turn-test', {
				fetch: (input, init) => {
					const headers = new Headers(init?.headers);
					headers.set('origin', origin);
					return fetch(input, { ...init, headers });
				},
			});
			const factory = rtc.factoryFor(name);
			const lobby = new P2pLobby({
				name,
				rendezvous,
				iceServers: [{ urls: 'stun:stun.example' }],
				factory: (config = {}) => {
					if (!configs.has(name)) configs.set(name, config);
					return factory(config);
				},
			});
			lobbies.push(lobby);
			await lobby.init();
			return lobby;
		};
		const host = await make('host');
		const guest = await make('guest');
		const room = await host.createRoom({ name: 'TURN', maxMembers: 2, password: 'friend' });
		await guest.joinRoom(room.id, { password: 'friend' });
		for (const config of [configs.get('host'), configs.get('guest')]) {
			expect(config?.iceServers).toEqual([{ urls: 'stun:stun.example' }, relay]);
			expect(config?.iceTransportPolicy).toBeUndefined();
		}
	});

	it('hosts, lists, joins, plays and closes through HTTP signalling', { timeout: 30_000 }, async () => {
		server = await createSignalServer({ port: 0, pollMs: 20 });
		const rtc = new FakeRtcWorld();
		const make = async (name: string): Promise<P2pLobby> => {
			const rendezvous: Rendezvous = new SignalClient(server!.url, 'test-game');
			const lobby = new P2pLobby({ name, rendezvous, factory: rtc.factoryFor(name) });
			lobbies.push(lobby);
			await lobby.init();
			return lobby;
		};
		const host = await make('ann');
		const guest = await make('bob');
		const other = new SignalClient(server.url, 'another-game');

		const room = await host.createRoom({ name: 'den', maxMembers: 2, password: 'sesame', data: { map: 'ice' } });
		const listed = await guest.listRooms();
		expect(listed).toEqual([
			{
				id: room.id,
				name: 'den',
				memberCount: 1,
				maxMembers: 2,
				joinable: true,
				locked: true,
				data: { map: 'ice' },
			},
		]);
		expect(await other.list()).toEqual([]);

		await expect(guest.joinRoom(room.id, { password: 'wrong' })).rejects.toMatchObject({ code: 'wrong_password' });
		await guest.joinRoom(room.id, { password: 'sesame' });
		expect(guest.room!.members.map((m) => m.name).sort()).toEqual(['ann', 'bob']);
		await waitFor(async () => (await guest.listRooms())[0]?.memberCount === 2, LIST_MS);
		expect((await guest.listRooms())[0]!.joinable).toBe(false);

		const got: NetEvents['message'][] = [];
		host.on('message', (m) => got.push(m));
		guest.send('all', Ch.control, new Uint8Array([1, 2, 3]), 'reliable');
		await waitFor(() => got.length === 1);
		expect([...got[0]!.data]).toEqual([1, 2, 3]);

		const closed: NetEvents['roomClosed'][] = [];
		guest.on('roomClosed', (e) => closed.push(e));
		await host.leaveRoom();
		await waitFor(() => closed.length === 1);
		await waitFor(async () => (await guest.listRooms()).length === 0, LIST_MS);
		await expect(guest.joinRoom(room.id)).rejects.toMatchObject({ code: 'room_gone' });
	});
});
