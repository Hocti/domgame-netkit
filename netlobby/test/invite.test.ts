import { afterEach, describe, expect, it } from 'vitest';
import { P2pLobby, decodeInvite, inviteInLink, inviteLink, turnIceServer } from '../src/index';
import { candidateLines, encodeInvite, fromSdp, toSdp, type Invite } from '../src/p2p/invite';
import { FakeRendezvous } from './fakeRendezvous';
import { FakeRtcWorld } from './fakeRtc';

const CHROME_OFFER = [
	'v=0',
	'o=- 90410170790114458 2 IN IP4 127.0.0.1',
	's=-',
	't=0 0',
	'a=group:BUNDLE 0',
	'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
	'c=IN IP4 0.0.0.0',
	'a=candidate:1397269386 1 udp 2113937151 4fd29180-c767-47d4-b0ec-a2fbd8c4861a.local 32902 typ host generation 0 network-cost 999',
	'a=candidate:2 1 udp 1677729535 203.0.113.9 41000 typ srflx raddr 0.0.0.0 rport 0 generation 0',
	'a=candidate:3 1 udp 1677729534 2001:db8::7 41001 typ srflx raddr :: rport 0 generation 0',
	'a=candidate:4 1 tcp 1518280447 192.168.1.4 9 typ host tcptype active generation 0',
	'a=candidate:5 1 udp 33562623 198.51.100.2 51000 typ relay raddr 203.0.113.9 rport 41000',
	'a=ice-ufrag:hLWC',
	'a=ice-pwd:XVr+cxTj/GEIJcE5keG4PZ1l',
	'a=fingerprint:sha-256 58:46:5A:CC:E4:C3:17:FA:C9:3D:FD:F3:7D:3E:43:B6:66:4C:27:7B:9D:AA:07:E7:C0:EB:B5:81:C2:22:1F:60',
	'a=setup:actpass',
	'a=mid:0',
	'',
].join('\r\n');

const invite = (): Invite => ({ kind: 'invite', game: 7, room: 'u1', hostName: '阿明', ...fromSdp(CHROME_OFFER) });

describe('invite codes', () => {
	it('carry a real description there and back, small enough for a QR code', () => {
		const code = encodeInvite(invite());
		expect(code.length).toBeLessThan(260);
		expect(decodeInvite(code)).toEqual({
			...invite(),
			candidates: invite().candidates.map((c) =>
				c.address.includes('::') ? { ...c, address: '2001:db8:0:0:0:0:0:7' } : c
			),
		});
		expect(invite().candidates.map((c) => c.type)).toEqual(['srflx', 'srflx', 'relay', 'host']);
		const sdp = toSdp(invite());
		expect(sdp).toContain('a=ice-ufrag:hLWC\r\n');
		expect(fromSdp(sdp)).toEqual(fromSdp(CHROME_OFFER));
		expect(candidateLines(invite())[0]).toMatch(/^candidate:1 1 udp \d+ 203\.0\.113\.9 41000 typ srflx raddr/);
	});

	it('are read out of a link, and through the line breaks a chat puts in', () => {
		const code = encodeInvite(invite());
		const link = inviteLink('https://play.example/tank/index.html?x=1#old', code);
		expect(link).toBe(`https://play.example/tank/index.html#join=${code}`);
		expect(inviteInLink(link)).toBe(code);
		expect(inviteInLink('https://play.example/')).toBeNull();
		expect(decodeInvite(`Come and play! ${link}\n`)).toMatchObject({ hostName: '阿明' });
		expect(decodeInvite(` ${code.slice(0, 40)}\n${code.slice(40)} `)).toMatchObject({ room: 'u1' });
	});

	it('refuse text that is cut short, changed, or something else', () => {
		const code = encodeInvite(invite());
		for (const bad of [
			'',
			'hello',
			code.slice(0, -3),
			code.replace(code[20]!, code[20] === 'A' ? 'B' : 'A'),
			'!!!',
		])
			expect(() => decodeInvite(bad), bad).toThrowError(expect.objectContaining({ code: 'bad_invite' }));
	});
});

const lobbies: P2pLobby[] = [];
const rtc = { world: new FakeRtcWorld() };

async function lobby(name: string, opts: Partial<ConstructorParameters<typeof P2pLobby>[0]> = {}): Promise<P2pLobby> {
	const l = new P2pLobby({ name, game: 'g@1', factory: rtc.world.factoryFor(name), connectTimeoutMs: 80, ...opts });
	lobbies.push(l);
	await l.init();
	return l;
}

afterEach(() => {
	for (const l of lobbies.splice(0)) l.dispose();
	rtc.world = new FakeRtcWorld();
});

describe('a room reached by invite alone', () => {
	it('lists nothing, and takes one guest per invite', async () => {
		const host = await lobby('host');
		const a = await lobby('a');
		const b = await lobby('b');
		expect(host.caps.listRooms).toBe(false);
		expect(await a.listRooms()).toEqual([]);
		await host.createRoom({ name: 'den', maxMembers: 4 });

		const forA = await host.createInvite();
		const forB = await host.createInvite();
		const fromB = await b.answerInvite(forB.code);
		const fromA = await a.answerInvite(forA.code);
		expect(fromA.hostName).toBe('host');
		expect(await host.acceptReply(fromA.code)).toEqual({ name: 'a' });
		expect((await fromA.joined).name).toBe('den');
		await host.acceptReply(fromB.code);
		await fromB.joined;
		expect(host.room!.members.map((m) => m.name)).toEqual(['host', 'a', 'b']);

		await expect(host.acceptReply(fromA.code)).rejects.toMatchObject({ code: 'invite_used' });
	});

	it('works for a listed room too, and asks an invited guest for no password', async () => {
		const host = await lobby('host', { rendezvous: new FakeRendezvous() });
		const guest = await lobby('guest');
		await host.createRoom({ name: 'den', maxMembers: 4, password: 'secret' });
		const reply = await guest.answerInvite((await host.createInvite()).code);
		await host.acceptReply(reply.code);
		expect((await reply.joined).locked).toBe(true);
	});

	it('gives a new room a new id, so a guest does not take it for the last one', async () => {
		const host = await lobby('host');
		const first = await host.createRoom({ name: 'den', maxMembers: 4 });
		await host.leaveRoom();
		expect((await host.createRoom({ name: 'den', maxMembers: 4 })).id).not.toBe(first.id);
	});

	it('tells the host when the two machines cannot meet, and the host can invite again', async () => {
		const host = await lobby('host');
		const guest = await lobby('guest', { inviteTimeoutMs: 150 });
		await host.createRoom({ name: 'den', maxMembers: 4 });
		rtc.world.block('host', 'guest');
		const reply = await guest.answerInvite((await host.createInvite()).code);
		const outcome = reply.joined.catch((e: unknown) => e);
		await expect(host.acceptReply(reply.code)).rejects.toMatchObject({ code: 'peer_unreachable' });
		expect(await outcome).toMatchObject({ code: 'peer_unreachable' });
		expect(guest.room).toBeNull();
		await host.createInvite();
	});

	it('refuses the wrong kind of code, another game, and an invite while full or closed', async () => {
		const host = await lobby('host');
		const guest = await lobby('guest');
		const stranger = await lobby('stranger', { game: 'g@2' });
		await expect(host.createInvite()).rejects.toMatchObject({ code: 'no_room' });
		await host.createRoom({ name: 'den', maxMembers: 2 });
		const { code } = await host.createInvite();
		await expect(host.acceptReply(code)).rejects.toMatchObject({ code: 'bad_invite' });
		await expect(stranger.answerInvite(code)).rejects.toMatchObject({ code: 'wrong_game' });
		await host.setJoinable(false);
		await expect(host.createInvite()).rejects.toMatchObject({ code: 'room_locked' });
		await host.setJoinable(true);
		const reply = await guest.answerInvite(code);
		await host.acceptReply(reply.code);
		await reply.joined;
		await expect(host.createInvite()).rejects.toMatchObject({ code: 'room_full' });
	});

	it('lets a guest stop waiting, and cleans up on both sides', async () => {
		const host = await lobby('host');
		const guest = await lobby('guest');
		await host.createRoom({ name: 'den', maxMembers: 4 });
		const open = await host.createInvite();
		const reply = await guest.answerInvite(open.code);
		const outcome = reply.joined.catch((e: unknown) => e);
		await guest.leaveRoom();
		expect(await outcome).toMatchObject({ code: 'cancelled' });
		open.cancel();
		await expect(host.acceptReply(reply.code)).rejects.toMatchObject({ code: 'invite_used' });
		expect(rtc.world.liveConnections()).toBe(0);
	});

	it('reads the relay settings for every connection', async () => {
		const seen: number[] = [];
		const servers: RTCIceServer[] = [];
		const make = rtc.world.factoryFor('host');
		const host = await lobby('host', {
			iceServers: () => servers,
			factory: (cfg) => {
				seen.push(cfg.iceServers!.length);
				return make(cfg);
			},
		});
		await host.createRoom({ name: 'den', maxMembers: 4 });
		await host.createInvite();
		servers.push({ urls: 'turn:relay.example' });
		await host.createInvite();
		expect(seen).toEqual([0, 1]);
	});
});

describe('a TURN relay as typed', () => {
	const typed = (url: string, username = 'u', credential = 'p') => turnIceServer({ url, username, credential })?.urls;
	it('becomes an ICE server', () => {
		expect(typed(' relay.example:3478 ')).toEqual([
			'turn:relay.example:3478?transport=udp',
			'turn:relay.example:3478?transport=tcp',
		]);
		expect(typed('turns:relay.example')).toEqual(['turns:relay.example?transport=tcp']);
		expect(typed('turn:relay.example?transport=tcp')).toEqual(['turn:relay.example?transport=tcp']);
	});
	it('or nothing, when it cannot be one', () => {
		for (const url of ['', 'https://relay.example', 'stun:relay.example', 'relay example'])
			expect(typed(url)).toBeUndefined();
		expect(typed('relay.example', '')).toBeUndefined();
		expect(typed('relay.example', 'u', '')).toBeUndefined();
	});
});
