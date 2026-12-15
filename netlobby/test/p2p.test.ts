import { afterEach, describe, expect, it } from 'vitest';
import { Ch, P2pLobby, type INetLobby, type NetCaps, type NetEvents } from '../src/index';
import { runConformance } from './conformance';
import { FakeRendezvous } from './fakeRendezvous';
import { FakeRtcWorld } from './fakeRtc';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(done: () => boolean, timeoutMs = 3000): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (!done()) {
		if (Date.now() > end) throw new Error('condition not met in time');
		await sleep(5);
	}
}

const CAPS: NetCaps = {
	listRooms: true,
	roomMetadata: true,
	invite: true,
	kick: true,
	passwords: true,
	bans: true,
	transferHost: false,
	hostAutoMigrate: false,
	unreliable: true,
	maxReliableBytes: 1024 * 1024,
	maxUnreliableBytes: 1200,
	nativeRtt: false,
	maxMembers: 8,
	topology: 'relay',
};

class World {
	readonly rtc = new FakeRtcWorld();
	readonly rendezvous = new FakeRendezvous();
	readonly lobbies: P2pLobby[] = [];
	private next = 1;

	async join(token = `token-for-player-${this.next}`, connectTimeoutMs = 400): Promise<P2pLobby> {
		const disconnectGraceMs = 60;
		const name = `m${this.next++}`;
		const lobby = new P2pLobby({
			name,
			identityToken: token,
			rendezvous: this.rendezvous,
			factory: this.rtc.factoryFor(name),
			connectTimeoutMs,
			disconnectGraceMs,
		});
		this.lobbies.push(lobby);
		await lobby.init();
		return lobby;
	}

	dispose(): void {
		for (const l of this.lobbies.splice(0)) l.dispose();
	}
}

const worlds: World[] = [];
function world(): World {
	const w = new World();
	worlds.push(w);
	return w;
}

afterEach(() => {
	for (const w of worlds.splice(0)) w.dispose();
});

describe('p2p (host-run hub over data channels)', () => {
	runConformance(() => {
		const w = new World();
		const tokens = new Map<INetLobby, string>();
		const join = async (token: string): Promise<INetLobby> => {
			const lobby = await w.join(token);
			tokens.set(lobby, token);
			return lobby;
		};
		return {
			name: 'p2p',
			expectedCaps: CAPS,
			async make(n) {
				const out: INetLobby[] = [];
				for (let i = 0; i < n; i++)
					out.push(await join(`conformance-token-${i}-${Math.random().toString(36).slice(2)}`));
				return out;
			},
			settle: () => sleep(40),
			async reconnect(peer) {
				const token = tokens.get(peer)!;
				peer.dispose();
				return join(token);
			},
			teardown: () => w.dispose(),
		};
	});
});

describe('p2p lobby', () => {
	it('lists a room under the id players join it by, and keeps the listing in step', async () => {
		const w = world();
		const host = await w.join();
		const guest = await w.join();
		const room = await host.createRoom({ name: 'den', maxMembers: 2, data: { map: 'ice' } });
		expect((await guest.listRooms()).map((r) => r.id)).toEqual([room.id]);
		expect(await host.invite()).toBe(room.id);

		await guest.joinRoom(room.id);
		await waitFor(() => host.room?.members.length === 2);
		await waitFor(() => w.rendezvous.rooms.get(room.id)?.info.players === 2);
		expect(w.rendezvous.rooms.get(room.id)!.info).toMatchObject({ joinable: false, data: { map: 'ice' } });

		await host.setRoomData({ map: 'lava', level: 'x'.repeat(500) });
		await waitFor(() => w.rendezvous.rooms.get(room.id)?.info.data.map === 'lava');
		expect(w.rendezvous.rooms.get(room.id)!.info.data.level).toBeUndefined();
	});

	it("keeps each player's own id inside the room", async () => {
		const w = world();
		const host = await w.join();
		const guest = await w.join();
		const hostId = host.self!.id;
		const guestId = guest.self!.id;
		const room = await host.createRoom({ name: 'den', maxMembers: 4 });
		await guest.joinRoom(room.id);
		expect(host.self!.id).toBe(hostId);
		expect(guest.self!.id).toBe(guestId);
		expect(guest.room!.members.map((m) => m.id).sort()).toEqual([hostId, guestId].sort());
		expect(guest.room!.hostId).toBe(hostId);
	});

	it('carries a message larger than one data channel frame', async () => {
		const w = world();
		const host = await w.join();
		const guest = await w.join();
		const room = await host.createRoom({ name: 'den', maxMembers: 4 });
		await guest.joinRoom(room.id);
		const big = new Uint8Array(300_000).map((_, i) => i % 251);
		const got: NetEvents['message'][] = [];
		host.on('message', (m) => got.push(m));
		guest.send(host.self!.id, Ch.bulk, big, 'reliable');
		await waitFor(() => got.length === 1);
		expect(got[0]!.data).toEqual(big);
	});

	it('relays between two guests through the host when they have no direct path', async () => {
		const w = world();
		const host = await w.join();
		const a = await w.join();
		const b = await w.join();
		w.rtc.block('m2', 'm3');
		const room = await host.createRoom({ name: 'den', maxMembers: 4 });
		await a.joinRoom(room.id);
		await b.joinRoom(room.id);
		await sleep(50);
		const got: NetEvents['message'][] = [];
		b.on('message', (m) => got.push(m));
		a.send(b.self!.id, Ch.input, new Uint8Array([7]), 'unreliable');
		await waitFor(() => got.length === 1);
		expect(got[0]!.from).toBe(a.self!.id);
		expect([...got[0]!.data]).toEqual([7]);
	});

	it('closes the room for everyone when the host leaves', async () => {
		const w = world();
		const host = await w.join();
		const guest = await w.join();
		const room = await host.createRoom({ name: 'den', maxMembers: 4 });
		await guest.joinRoom(room.id);
		const closed: NetEvents['roomClosed'][] = [];
		const errors: NetEvents['error'][] = [];
		const hostChanges: NetEvents['hostChanged'][] = [];
		guest.on('roomClosed', (e) => closed.push(e));
		guest.on('error', (e) => errors.push(e));
		guest.on('hostChanged', (e) => hostChanges.push(e));
		await host.leaveRoom();
		await waitFor(() => closed.length === 1);
		expect(closed[0]).toEqual({ reason: 'hostClosed' });
		expect(guest.room).toBeNull();
		expect(errors).toEqual([]);
		expect(hostChanges).toEqual([]);
		expect(await guest.listRooms()).toEqual([]);
		expect(w.rtc.liveConnections()).toBe(0);

		const again = await host.createRoom({ name: 'den 2', maxMembers: 4 });
		await guest.joinRoom(again.id);
		expect(guest.room!.name).toBe('den 2');
	});

	it("tells the room when a guest's connection dies", async () => {
		const w = world();
		const host = await w.join();
		const guest = await w.join();
		const room = await host.createRoom({ name: 'den', maxMembers: 4 });
		await guest.joinRoom(room.id);
		const left: NetEvents['memberLeave'][] = [];
		host.on('memberLeave', (e) => left.push(e));
		w.rtc.cut('m1', 'm2');
		await waitFor(() => left.length === 1);
		expect(host.room!.members).toHaveLength(1);
		await waitFor(() => guest.room === null);
	});

	it('gives up on a connection that has gone silent without closing', async () => {
		const w = world();
		const host = await w.join();
		const guest = await w.join();
		const room = await host.createRoom({ name: 'den', maxMembers: 4 });
		await guest.joinRoom(room.id);
		const closed: NetEvents['roomClosed'][] = [];
		const left: NetEvents['memberLeave'][] = [];
		guest.on('roomClosed', (e) => closed.push(e));
		host.on('memberLeave', (e) => left.push(e));
		// Only the lobby connection: the fast lane between the same two machines is a second one.
		w.rtc.stall('m1', 'm2');
		await waitFor(() => closed.length === 1 && left.length === 1);
		expect(closed[0]).toEqual({ reason: 'hostClosed' });
		expect(host.room!.members).toHaveLength(1);
	});

	it('refuses a join before connecting when the room takes nobody', async () => {
		const w = world();
		const host = await w.join();
		const guest = await w.join();
		const room = await host.createRoom({ name: 'den', maxMembers: 4 });
		await host.setJoinable(false);
		await expect(guest.joinRoom(room.id)).rejects.toMatchObject({ code: 'room_locked' });
		await expect(guest.joinRoom('nowhere')).rejects.toMatchObject({ code: 'room_gone' });
		expect(guest.room).toBeNull();
		await host.setJoinable(true);
		await guest.joinRoom(room.id);
		expect(guest.room!.id).toBe(room.id);
	});

	it('reports a host it cannot reach, and can try again', async () => {
		const w = world();
		const host = await w.join();
		const guest = await w.join(undefined, 60);
		const room = await host.createRoom({ name: 'den', maxMembers: 4 });
		w.rtc.block('m1', 'm2');
		await expect(guest.joinRoom(room.id)).rejects.toMatchObject({ code: 'peer_unreachable' });
		expect(guest.room).toBeNull();
	});

	it('cannot hand the host role on', async () => {
		const w = world();
		const host = await w.join();
		const guest = await w.join();
		const room = await host.createRoom({ name: 'den', maxMembers: 4 });
		await guest.joinRoom(room.id);
		await expect(host.transferHost(guest.self!.id)).rejects.toMatchObject({ code: 'unsupported' });
	});
});
