// Renderer-side contract for the real Steam adapter. The Steam SDK is deliberately not loaded
// here: these tests prove the JSON IPC boundary that lets game code use it as an INetLobby.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptySnapshot, type SteamBridge, type SteamNetBridge, type SteamNetEvent, type SteamNetRoom } from 'steam_api';
import { SteamLobby, createSteamLobby } from '../src/index';

type TestWindow = Window & { __STEAM_API__?: Partial<SteamBridge> };
const win = () => window as TestWindow;

const room = (): SteamNetRoom => ({
	id: 'lobby-1',
	name: 'Friday friends',
	maxMembers: 4,
	joinable: true,
	hostId: '1',
	data: { mode: 'classic' },
	members: [
		{ id: '1', name: 'Host', isHost: true, data: { ready: 'true' } },
		{ id: '2', name: 'Guest', isHost: false, data: { ready: 'false' } },
	],
});

function bridge(): { api: SteamNetBridge; fire(event: SteamNetEvent): void } {
	let listener: ((event: SteamNetEvent) => void) | undefined;
	const api: SteamNetBridge = {
		init: vi.fn(async () => ({ id: '1', name: 'Host' })),
		listRooms: vi.fn(async () => [
			{
				id: 'lobby-1',
				name: 'Friday friends',
				maxMembers: 4,
				memberCount: 2,
				joinable: true,
				data: { mode: 'classic' },
			},
		]),
		getRoom: vi.fn(async () => room()),
		createRoom: vi.fn(async () => room()),
		joinRoom: vi.fn(async () => room()),
		leaveRoom: vi.fn(async () => {}),
		setRoomData: vi.fn(async () => {}),
		setSelfData: vi.fn(async () => {}),
		setJoinable: vi.fn(async () => {}),
		transferHost: vi.fn(async () => {}),
		invite: vi.fn(async () => null),
		takeJoinRequest: vi.fn(async () => null),
		send: vi.fn(async () => {}),
		onEvent: (cb) => {
			listener = cb;
			return () => (listener = undefined);
		},
	};
	return { api, fire: (event) => listener?.(event) };
}

afterEach(() => {
	delete win().__STEAM_API__;
});

describe('SteamLobby', () => {
	it('maps the main-process JSON bridge to an INetLobby room and byte message', async () => {
		const fake = bridge();
		win().__STEAM_API__ = { query: async () => emptySnapshot(480), net: fake.api };
		const lobby = createSteamLobby();
		expect(lobby).toBeInstanceOf(SteamLobby);
		const seen = vi.fn();
		lobby!.on('message', seen);

		await lobby!.init();
		await lobby!.joinRoom('lobby-1');
		expect(lobby!.self).toEqual({ id: '1', name: 'Host' });
		expect(lobby!.room?.members).toHaveLength(2);
		expect(lobby!.caps).toEqual({
			listRooms: true,
			roomMetadata: true,
			invite: true,
			kick: false,
			passwords: false,
			bans: false,
			transferHost: true,
			hostAutoMigrate: true,
			unreliable: true,
			maxReliableBytes: 1199,
			maxUnreliableBytes: 1199,
			nativeRtt: true,
			maxMembers: 8,
			topology: 'mesh',
		});

		fake.fire({ type: 'message', from: '2', ch: 0, data: [8, 9], mode: 'unreliable' });
		expect(seen).toHaveBeenCalledWith({ from: '2', ch: 0, data: new Uint8Array([8, 9]), mode: 'unreliable' });

		lobby!.send('2', 1, new Uint8Array([3, 4]), 'reliable');
		await vi.waitFor(() => expect(fake.api.send).toHaveBeenCalledWith('2', 1, [3, 4], 'reliable'));
	});

	it('refuses to open a room with a password it would not check', async () => {
		const fake = bridge();
		win().__STEAM_API__ = { query: async () => emptySnapshot(480), net: fake.api };
		const lobby = createSteamLobby()!;
		await lobby.init();
		await expect(lobby.createRoom({ name: 'locked', maxMembers: 4, password: 'pong' })).rejects.toMatchObject({
			code: 'unsupported',
		});
		expect(lobby.room).toBeNull();
	});

	it("passes the game's own lobby protocol tag to every list and create", async () => {
		const fake = bridge();
		win().__STEAM_API__ = { query: async () => emptySnapshot(480), net: fake.api };
		const lobby = createSteamLobby({ protocol: 'some-game-v2' })!;
		await lobby.init();
		await lobby.listRooms();
		await lobby.createRoom({ name: 'r', maxMembers: 2 });
		expect(fake.api.listRooms).toHaveBeenCalledWith({ protocol: 'some-game-v2' });
		expect(fake.api.createRoom).toHaveBeenCalledWith(expect.objectContaining({ protocol: 'some-game-v2' }));
	});

	it('turns main-process lobby snapshots into normal member and host events', async () => {
		const fake = bridge();
		win().__STEAM_API__ = { query: async () => emptySnapshot(480), net: fake.api };
		const lobby = createSteamLobby()!;
		const host = vi.fn();
		const memberData = vi.fn();
		lobby.on('hostChanged', host);
		lobby.on('memberDataChanged', memberData);
		await lobby.init();
		await lobby.joinRoom('lobby-1');

		const next = room();
		next.hostId = '2';
		next.members[0].isHost = false;
		next.members[1].isHost = true;
		next.members[1].data.ready = 'true';
		fake.fire({ type: 'room', room: next });

		expect(host).toHaveBeenCalledWith({ id: '2' });
		expect(memberData).toHaveBeenCalledWith(
			expect.objectContaining({ id: '2', isHost: true, data: { ready: 'true' } })
		);
	});
});
