import { afterEach, describe, expect, it, vi } from 'vitest';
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
	transferHost: true,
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

	async join(
		token = `token-for-player-${this.next}`,
		connectTimeoutMs = 400,
		rejectHostIdentity = false
	): Promise<P2pLobby> {
		const disconnectGraceMs = 60;
		const name = `m${this.next++}`;
		const lobby = new P2pLobby({
			name,
			identityToken: token,
			rejectHostIdentity,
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
	it('refuses a guest with the host’s private identity before adding them', async () => {
		const w = world();
		const host = await w.join('shared-browser-token', 400, true);
		const sameBrowser = await w.join('shared-browser-token');
		const guest = await w.join();
		const room = await host.createRoom({ name: 'den', maxMembers: 4 });
		await expect(sameBrowser.joinRoom(room.id)).rejects.toMatchObject({ code: 'own_room' });
		expect(host.room?.members).toHaveLength(1);
		await guest.joinRoom(room.id);
		expect(host.room?.members).toHaveLength(2);
	});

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

	it('says when the list can no longer be reached, and when it can', async () => {
		const w = world();
		const host = await w.join();
		const said: boolean[] = [];
		const off = host.onListed((listed) => said.push(listed));
		expect(host.listed).toBeNull();
		const room = await host.createRoom({ name: 'den', maxMembers: 2 });
		expect(host.listed).toBe(true);
		const entry = w.rendezvous.rooms.get(room.id)!;
		entry.onReachable!(false);
		expect(host.listed).toBe(false);
		entry.onReachable!(true);
		off();
		entry.onReachable!(false);
		expect(said).toEqual([false, true]);
		await host.leaveRoom();
		expect(host.listed).toBeNull();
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
		expect(closed[0]).toEqual({ reason: 'timeout' });
		expect(host.room!.members).toHaveLength(1);
	});

	it('asks for the password before the host hears of the player', async () => {
		const w = world();
		const host = await w.join();
		const guest = await w.join();
		const room = await host.createRoom({ name: 'den', maxMembers: 4, password: 'sesame' });
		expect(await guest.listRooms()).toMatchObject([{ id: room.id, locked: true }]);
		const asked = vi.spyOn(w.rendezvous.rooms.get(room.id)!, 'onOffer');
		await expect(guest.joinRoom(room.id)).rejects.toMatchObject({ code: 'wrong_password' });
		await expect(guest.joinRoom(room.id, { password: 'please' })).rejects.toMatchObject({ code: 'wrong_password' });
		expect(asked).not.toHaveBeenCalled();
		await guest.joinRoom(room.id, { password: 'sesame' });
		expect(JSON.stringify(guest.room)).not.toContain('sesame');
	});

	it('lists a private room nowhere, and lets in whoever knows its id', async () => {
		const w = world();
		const host = await w.join();
		const guest = await w.join();
		const room = await host.createRoom({ name: 'den', maxMembers: 4, visibility: 'private' });
		expect(await guest.listRooms()).toEqual([]);
		await guest.joinRoom(room.id);
		await waitFor(() => host.room!.members.length === 2);
	});

	it('passes on that too many passwords were tried', async () => {
		const w = world();
		const guest = await w.join();
		vi.spyOn(w.rendezvous, 'join').mockRejectedValue(
			Object.assign(new Error('wait a while'), { code: 'too_many_tries' })
		);
		await expect(guest.joinRoom('any')).rejects.toMatchObject({ code: 'too_many_tries' });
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
});

describe('handing a room to another member', () => {
	type Told = { changed: string[]; joined: string[]; left: string[]; closed: number; errors: string[] };
	const listen = (l: P2pLobby): Told => {
		const told: Told = { changed: [], joined: [], left: [], closed: 0, errors: [] };
		l.on('hostChanged', (e) => told.changed.push(e.id));
		l.on('memberJoin', (m) => told.joined.push(m.id));
		l.on('memberLeave', (m) => told.left.push(m.id));
		l.on('roomClosed', () => told.closed++);
		l.on('error', (e) => told.errors.push(e.message));
		return told;
	};
	const room4 = async (w: World, opts: { password?: string } = {}) => {
		const all = [await w.join(), await w.join(), await w.join()];
		const room = await all[0]!.createRoom({
			name: 'den',
			maxMembers: 4,
			data: { map: 'ice' },
			password: opts.password,
		});
		for (const l of all.slice(1)) await l.joinRoom(room.id, opts);
		await waitFor(() => all.every((l) => l.room?.members.length === 3));
		return all as [P2pLobby, P2pLobby, P2pLobby];
	};

	it('moves everybody, with their data, and lets the old host leave', async () => {
		const w = world();
		const [host, next, third] = await room4(w);
		await third.setSelfData({ seat: 'red' });
		await waitFor(() => next.room!.members[2]!.data.seat === 'red');
		const oldId = host.room!.id;
		const order = host.room!.members.map((m) => m.id);
		const told = [host, next, third].map(listen);

		await host.transferHost(next.self!.id);
		await waitFor(() => told.every((t) => t.changed.length === 1));
		for (const l of [host, next, third]) {
			expect(l.room).toMatchObject({ name: 'den', hostId: next.self!.id, data: { map: 'ice' }, joinable: true });
			expect(l.room!.id).toBe(oldId);
			expect(l.room!.members.map((m) => m.id)).toEqual(order);
			expect(l.room!.members[2]!.data).toEqual({ seat: 'red' });
		}
		expect((await third.listRooms()).map((r) => r.id)).toEqual([oldId]);
		expect(w.rendezvous.rooms.get(oldId)!.info.hostName).toBe('m2');

		await host.leaveRoom();
		await waitFor(() => next.room!.members.length === 2 && third.room!.members.length === 2);
		await next.setRoomData({ map: 'lava' });
		await waitFor(() => third.room!.data.map === 'lava');
		expect(told.map((t) => [t.joined, t.closed, t.errors])).toEqual([
			[[], 0, []],
			[[], 0, []],
			[[], 0, []],
		]);
		expect(told[1]!.left).toEqual([host.self!.id]);

		const late = await w.join();
		await late.joinRoom(next.room!.id);
		await waitFor(() => third.room!.members.length === 3);
	});

	it('carries messages between everyone afterwards', async () => {
		const w = world();
		const [host, next, third] = await room4(w);
		await host.transferHost(third.self!.id);
		await waitFor(() => next.room!.hostId === third.self!.id);
		const got: string[] = [];
		next.on('message', (m) => got.push(`${m.from}:${m.data[0]}`));
		host.send(next.self!.id, Ch.input, new Uint8Array([1]), 'reliable');
		third.send('all', Ch.input, new Uint8Array([2]), 'unreliable');
		await waitFor(() => got.length === 2);
		expect(got.sort()).toEqual([`${host.self!.id}:1`, `${third.self!.id}:2`].sort());
	});

	it('keeps the password and the bans', async () => {
		const w = world();
		const [host, next, third] = await room4(w, { password: 'sesame' });
		await host.kick(third.self!.id, undefined, { ban: true });
		await waitFor(() => third.room === null && next.room!.members.length === 2);
		await host.transferHost(next.self!.id);
		const id = next.room!.id;
		await expect(third.joinRoom(id, { password: 'sesame' })).rejects.toMatchObject({ code: 'banned' });
		const late = await w.join();
		await expect(late.joinRoom(id)).rejects.toMatchObject({ code: 'wrong_password' });
		await late.joinRoom(id, { password: 'sesame' });
		expect(w.rendezvous.rooms.get(id)!.info.password).toBe('sesame');
	});

	it('keeps a private room private', async () => {
		const w = world();
		const host = await w.join();
		const next = await w.join();
		const { id } = await host.createRoom({ name: 'den', maxMembers: 4, visibility: 'private' });
		await next.joinRoom(id);
		expect([host.visibility, next.visibility]).toEqual(['private', null]);
		await host.transferHost(next.self!.id);
		expect([host.visibility, next.visibility]).toEqual([null, 'private']);
		await host.leaveRoom();
		expect(await host.listRooms()).toEqual([]);
		await host.joinRoom(id);
	});

	it('takes the listing back when the next host is gone before it runs the room', async () => {
		const w = world();
		const [host, next, third] = await room4(w);
		const id = host.room!.id;
		const release = vi.spyOn(w.rendezvous, 'adopt');
		const hub = (host as unknown as { hub: { carry(): unknown } }).hub;
		const carry = hub.carry.bind(hub);
		hub.carry = () => {
			w.rtc.cut('m1', 'm2');
			return carry();
		};
		await expect(host.transferHost(next.self!.id)).rejects.toMatchObject({ code: 'no_such_peer' });
		expect(release).toHaveBeenCalledTimes(1);
		await host.setRoomData({ map: 'lava' });
		await waitFor(() => third.room!.data.map === 'lava');
		expect(w.rendezvous.rooms.get(id)!.info).toMatchObject({ hostName: 'm1', data: { map: 'lava' } });
		const late = await w.join();
		await late.joinRoom(id);
	});

	it('changes nothing when the next host cannot reach somebody, and says who', async () => {
		const w = world();
		const [host, next, third] = await room4(w);
		w.rtc.block('m2', 'm3');
		const told = [host, next, third].map(listen);
		const id = host.room!.id;
		await expect(host.transferHost(next.self!.id)).rejects.toMatchObject({
			code: 'peer_unreachable',
			peer: third.self!.id,
		});
		await host.setRoomData({ map: 'lava' });
		await waitFor(() => third.room!.data.map === 'lava' && next.room!.data.map === 'lava');
		expect(host.room).toMatchObject({ id, hostId: host.self!.id });
		expect(told.map((t) => [t.changed, t.left, t.closed])).toEqual([
			[[], [], 0],
			[[], [], 0],
			[[], [], 0],
		]);
		expect([...w.rendezvous.rooms.keys()]).toEqual([id]);

		w.rtc.unblock('m2', 'm3');
		await host.transferHost(next.self!.id);
		await waitFor(() => third.room!.hostId === next.self!.id);
	});

	it('does not lose what a member writes while the room is moving', async () => {
		const w = world();
		const [host, next, third] = await room4(w);
		const given = host.transferHost(next.self!.id);
		let n = 0;
		const writing = setInterval(() => void third.setSelfData({ n: String(++n) }).catch(() => {}), 3);
		await given;
		await sleep(40);
		clearInterval(writing);
		await waitFor(() => [host, next, third].every((l) => l.room!.members[2]!.data.n === String(n)));
	});

	it('is over when the chosen member leaves first, and only the host may start one', async () => {
		const w = world();
		const [host, next, third] = await room4(w);
		await expect(third.transferHost(next.self!.id)).rejects.toMatchObject({ code: 'not_host' });
		w.rtc.block('m2', 'm3');
		const given = host.transferHost(next.self!.id);
		const failed = expect(given).rejects.toMatchObject({ code: 'no_such_peer' });
		await sleep(10);
		await next.leaveRoom();
		await failed;
		await host.transferHost(third.self!.id);
		expect(third.room!.hostId).toBe(third.self!.id);
	});

	it('can be handed back, and leaves no connection behind', async () => {
		const w = world();
		const [host, next, third] = await room4(w);
		await host.transferHost(next.self!.id);
		await waitFor(() => third.room!.hostId === next.self!.id);
		await next.transferHost(host.self!.id);
		await waitFor(() => [host, next, third].every((l) => l.room?.hostId === host.self!.id));
		await host.leaveRoom();
		await waitFor(() => next.room === null && third.room === null);
		await waitFor(() => w.rtc.liveConnections() === 0);
		expect(w.rendezvous.rooms.size).toBe(0);
	});
});
