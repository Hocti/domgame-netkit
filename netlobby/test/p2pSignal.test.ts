import { afterEach, describe, expect, it } from 'vitest';
import { SignalClient } from '@domgame-netkit/netsignal';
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
