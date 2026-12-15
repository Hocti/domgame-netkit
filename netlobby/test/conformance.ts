import { describe, expect, it } from 'vitest';
import { Ch, type INetLobby, type NetCaps, type NetEventName, type NetEvents } from '../src/index';

/**
 * One suite, every adapter.
 *
 * This file is the reason the abstraction is worth having. Almost all development happens
 * against the in-process loopback adapter, but the thing that ships runs on Steam — so the only
 * defence against "works on the mock, breaks on Steam" is a single set of assertions that every
 * transport has to satisfy. Any behaviour a test here relies on is, by definition, part of the
 * contract; anything it does not check is a place two adapters may quietly disagree.
 *
 * Add an adapter → write ten lines of {@link Harness} → run this. Nothing else.
 */
export type Harness = {
	name: string;
	/** Exact post-init capability vector promised by this adapter configuration. */
	expectedCaps: NetCaps;
	/** `n` independent "machines", each already `init()`ed. */
	make(n: number): Promise<INetLobby[]>;
	/** Wait until nothing is in flight. Virtual time for loopback; a real delay for a socket. */
	settle(): Promise<void>;
	/**
	 * Dispose `peer` and return a **new connection for the same person** — new peer id, same
	 * identity — already `init()`ed. What a kicked player restarting the game looks like, and so
	 * what a ban (`caps.bans`) has to survive. Omit it and the ban case is skipped.
	 */
	reconnect?(peer: INetLobby): Promise<INetLobby>;
	teardown(): Promise<void> | void;
};

/** Wait for one event, with a real-time guard so a missing event fails instead of hanging. */
function once<K extends NetEventName>(l: INetLobby, ev: K, timeoutMs = 2000): Promise<NetEvents[K]> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			off();
			reject(new Error(`timed out waiting for "${ev}"`));
		}, timeoutMs);
		const off = l.on(ev, (payload) => {
			clearTimeout(timer);
			off();
			resolve(payload);
		});
	});
}

/** Collect every occurrence of an event until the returned reader is called. */
function collect<K extends NetEventName>(l: INetLobby, ev: K): () => NetEvents[K][] {
	const seen: NetEvents[K][] = [];
	l.on(ev, (p) => seen.push(p));
	return () => seen;
}

const bytes = (...v: number[]): Uint8Array => new Uint8Array(v);

export function runConformance(makeHarness: () => Promise<Harness> | Harness): void {
	// The harness name is resolved lazily, so a broken adapter fails inside a test rather than
	// while vitest is still collecting files (where the error has no useful context).
	describe('INetLobby conformance', () => {
		/** Boilerplate every case shares: build a world, run the case, always tear down. */
		async function withPeers<T>(n: number, fn: (peers: INetLobby[], h: Harness) => Promise<T>): Promise<T> {
			const h = await makeHarness();
			const peers = await h.make(n);
			try {
				return await fn(peers, h);
			} finally {
				await h.teardown();
			}
		}

		it('init reports a stable identity', async () => {
			await withPeers(2, async ([a, b], h) => {
				expect(a!.self).not.toBeNull();
				expect(a!.self!.id).toBeTruthy();
				expect(a!.self!.id).not.toBe(b!.self!.id);
				expect(a!.room).toBeNull();
				expect(a!.caps).toEqual(h.expectedCaps);
				expect(b!.caps).toEqual(h.expectedCaps);
			});
		});

		it('creating a room makes the creator the host', async () => {
			await withPeers(1, async ([a]) => {
				const room = await a!.createRoom({ name: 'r', maxMembers: 4 });
				expect(room.hostId).toBe(a!.self!.id);
				expect(room.members).toHaveLength(1);
				expect(room.members[0]!.isHost).toBe(true);
				expect(room.joinable).toBe(true);
				// The live view must agree with what create() resolved to — a UI binds to one of
				// them and reads the other, and they cannot disagree.
				expect(a!.room?.id).toBe(room.id);
			});
		});

		it('lists rooms and honours metadata filters', async () => {
			await withPeers(2, async ([a, b], h) => {
				if (!a!.caps.listRooms) return;
				await a!.createRoom({ name: 'r', maxMembers: 4, data: { mode: 'versus', v: '2' } });
				await h.settle();

				const all = await b!.listRooms();
				expect(all.some((r) => r.data.mode === 'versus')).toBe(true);
				expect(all.find((r) => r.data.mode === 'versus')?.joinable).toBe(true);

				expect(await b!.listRooms({ filters: [{ key: 'mode', value: 'versus' }] })).toHaveLength(1);
				expect(await b!.listRooms({ filters: [{ key: 'mode', value: 'coop' }] })).toHaveLength(0);
				expect(await b!.listRooms({ filters: [{ key: 'v', value: '1', cmp: 'gt' }] })).toHaveLength(1);
				expect(await b!.listRooms({ filters: [{ key: 'mode', value: 'coop', cmp: 'ne' }] })).toHaveLength(1);
				expect(await b!.listRooms({ filters: [{ key: 'v', value: '3', cmp: 'lt' }] })).toHaveLength(1);
				expect(
					await b!.listRooms({
						filters: [
							{ key: 'v', value: '3', cmp: 'lt' },
							{ key: 'mode', value: 'coop' },
						],
					})
				).toHaveLength(0);
				// A key nobody wrote: 'eq'/'ne' compare against undefined, 'lt'/'gt' never match it.
				expect(await b!.listRooms({ filters: [{ key: 'nope', value: 'x', cmp: 'ne' }] })).toHaveLength(1);
				expect(await b!.listRooms({ filters: [{ key: 'nope', value: '1', cmp: 'gt' }] })).toHaveLength(0);
			});
		});

		it('joining notifies the host and both see the same membership', async () => {
			await withPeers(2, async ([a, b]) => {
				const room = await a!.createRoom({ name: 'r', maxMembers: 4 });
				const joined = once(a!, 'memberJoin');
				await b!.joinRoom(room.id);
				const who = await joined;

				expect(who.id).toBe(b!.self!.id);
				// The snapshot lands before the event: a handler that reads `room` must already
				// see the joiner, or every UI has to re-query on every notification.
				expect(a!.room!.members.map((m) => m.id).sort()).toEqual([a!.self!.id, b!.self!.id].sort());
				expect(b!.room!.members).toHaveLength(2);
				expect(b!.room!.hostId).toBe(a!.self!.id);
			});
		});

		it('refuses to over-fill or enter a locked room', async () => {
			await withPeers(3, async ([a, b, c], h) => {
				const room = await a!.createRoom({ name: 'r', maxMembers: 2 });
				await b!.joinRoom(room.id);
				await h.settle();
				await expect(c!.joinRoom(room.id)).rejects.toMatchObject({ code: 'room_full' });

				// Already in a room: creating a second one must be refused, not silently swap the
				// room out from under a game that is mid-lobby.
				await expect(a!.createRoom({ name: 'x', maxMembers: 4 })).rejects.toMatchObject({
					code: 'already_in_room',
				});
				await expect(b!.joinRoom(room.id)).rejects.toMatchObject({ code: 'already_in_room' });

				await a!.setJoinable(false);
				await h.settle();
				await expect(c!.joinRoom(room.id)).rejects.toMatchObject({ code: 'room_locked' });
			});
		});

		it('room metadata is host-only and reaches everyone', async () => {
			await withPeers(2, async ([a, b]) => {
				const room = await a!.createRoom({ name: 'r', maxMembers: 4 });
				await b!.joinRoom(room.id);

				const changed = once(b!, 'roomDataChanged');
				await a!.setRoomData({ rules: 'fast', stale: 'x' });
				expect((await changed).rules).toBe('fast');
				expect(b!.room!.data.rules).toBe('fast');

				const cleared = once(b!, 'roomDataChanged');
				await a!.setRoomData({ stale: null });
				expect((await cleared).stale).toBeUndefined();

				await expect(b!.setRoomData({ rules: 'slow' })).rejects.toMatchObject({ code: 'not_host' });
			});
		});

		it('member metadata is writable by its owner and visible to all', async () => {
			await withPeers(2, async ([a, b]) => {
				const room = await a!.createRoom({ name: 'r', maxMembers: 4 });
				await b!.joinRoom(room.id);

				const changed = once(a!, 'memberDataChanged');
				await b!.setSelfData({ ready: '1', seats: '2' });
				const m = await changed;

				expect(m.id).toBe(b!.self!.id);
				expect(m.data.ready).toBe('1');
				expect(a!.room!.members.find((x) => x.id === b!.self!.id)!.data.seats).toBe('2');
			});
		});

		it('delivers messages to one peer and to the whole room', async () => {
			await withPeers(3, async ([a, b, c], h) => {
				const room = await a!.createRoom({ name: 'r', maxMembers: 4 });
				await b!.joinRoom(room.id);
				await c!.joinRoom(room.id);
				await h.settle();

				const atB = collect(b!, 'message');
				const atC = collect(c!, 'message');
				const backAtA = collect(a!, 'message');

				a!.send(b!.self!.id, Ch.control, bytes(1, 2, 3), 'reliable');
				a!.send('all', Ch.input, bytes(9), 'unreliable');
				await h.settle();

				// A transport with no unreliable channel silently upgrades rather than failing —
				// slower, never broken — so assert against what the caps promised.
				const expectedMode = a!.caps.unreliable ? 'unreliable' : 'reliable';
				const reliableAtB = atB().filter((m) => m.ch === Ch.control);
				const unreliableAtB = atB().filter((m) => m.ch === Ch.input);

				// Both arrive, but **the order between them is deliberately not asserted**. The two
				// modes are two lanes, and no transport here promises ordering across them: on Steam
				// they are separate channels, and on the hybrid transport the unreliable one is a
				// direct datachannel while the reliable one goes via the relay — so the later packet
				// routinely lands first, by an entire server hop. A suite that pinned this would be
				// pinning an accident of the single-socket adapters, and would fail the moment a
				// transport got the fast lane it was designed for.
				expect(reliableAtB.map((m) => [...m.data])).toEqual([[1, 2, 3]]);
				expect(unreliableAtB.map((m) => [...m.data])).toEqual([[9]]);
				expect(reliableAtB[0]!.from).toBe(a!.self!.id);
				expect(unreliableAtB[0]!.mode).toBe(expectedMode);
				expect(atC().map((m) => [...m.data])).toEqual([[9]]);
				// 'all' means everyone else — echoing to the sender would double every input.
				expect(backAtA()).toHaveLength(0);
			});
		});

		it('rejects an oversized message instead of dropping it silently', async () => {
			await withPeers(2, async ([a, b], h) => {
				const room = await a!.createRoom({ name: 'r', maxMembers: 4 });
				await b!.joinRoom(room.id);
				await h.settle();

				const got = collect(b!, 'message');
				const errored = once(a!, 'error');
				a!.send('all', Ch.input, new Uint8Array(a!.caps.maxUnreliableBytes + 1), 'unreliable');

				expect((await errored).code).toBe('msg_too_large');
				await h.settle();
				expect(got()).toHaveLength(0);
			});
		});

		it('a sender may reuse its buffer between frames', async () => {
			await withPeers(2, async ([a, b], h) => {
				const room = await a!.createRoom({ name: 'r', maxMembers: 4 });
				await b!.joinRoom(room.id);
				await h.settle();

				const got = collect(b!, 'message');
				const scratch = new Uint8Array([1]);
				a!.send('all', Ch.input, scratch, 'unreliable');
				scratch[0] = 2; // next frame overwrites the same buffer
				a!.send('all', Ch.input, scratch, 'unreliable');
				await h.settle();

				// If the transport kept a view instead of a copy, both would read 2 — a bug that
				// only appears once latency delays the first packet past the second write.
				expect(got().map((m) => m.data[0])).toEqual([1, 2]);
			});
		});

		it('kick removes the target and tells both sides why', async () => {
			await withPeers(2, async ([a, b]) => {
				const room = await a!.createRoom({ name: 'r', maxMembers: 4 });
				await b!.joinRoom(room.id);

				const closed = once(b!, 'roomClosed');
				const left = once(a!, 'memberLeave');
				await a!.kick(b!.self!.id, 'afk');

				expect((await closed).reason).toBe('kicked');
				expect(await left).toMatchObject({ id: b!.self!.id, reason: 'kicked' });
				expect(b!.room).toBeNull();
				expect(a!.room!.members).toHaveLength(1);
			});
		});

		it('a room password is checked by the transport and never leaves it', async () => {
			await withPeers(3, async ([a, b, c], h) => {
				if (!a!.caps.passwords) {
					// Refused, not dropped: a room opened without the lock its host asked for is the
					// one outcome worse than an error.
					await expect(
						a!.createRoom({ name: 'r', maxMembers: 4, password: 'hunter2' })
					).rejects.toMatchObject({
						code: 'unsupported',
					});
					return;
				}
				const secret = 'hunter2-correct-horse';
				const room = await a!.createRoom({
					name: 'r',
					maxMembers: 4,
					password: secret,
					data: { mode: 'versus' },
				});
				await h.settle();
				expect(room.locked).toBe(true);
				expect(a!.room!.locked).toBe(true);

				// Everything a non-member can see says "locked" and nothing more.
				const detail = await b!.getRoomDetail(room.id);
				expect(detail.locked).toBe(true);
				expect(JSON.stringify(detail)).not.toContain(secret);
				if (b!.caps.listRooms) {
					const brief = (await b!.listRooms()).find((r) => r.id === room.id)!;
					expect(brief.locked).toBe(true);
					expect(JSON.stringify(brief)).not.toContain(secret);
				}

				// Refused by whatever holds the room — the joining client has nothing to compare.
				await expect(b!.joinRoom(room.id)).rejects.toMatchObject({ code: 'wrong_password' });
				await expect(b!.joinRoom(room.id, { password: 'hunter2' })).rejects.toMatchObject({
					code: 'wrong_password',
				});
				expect(a!.room!.members).toHaveLength(1);
				expect(b!.room).toBeNull();

				const joined = once(a!, 'memberJoin');
				await b!.joinRoom(room.id, { password: secret });
				await joined;
				await h.settle();
				expect(b!.room!.locked).toBe(true);
				// Not even a member is told it — knowing the way in is not the same as being in.
				expect(JSON.stringify(b!.room)).not.toContain(secret);

				// The ordinary refusals still win over a password question: a full room is full,
				// whatever the joiner typed.
				await a!.setJoinable(false);
				await h.settle();
				await expect(c!.joinRoom(room.id, { password: 'nope' })).rejects.toMatchObject({ code: 'room_locked' });

				// An open room ignores a stray password rather than refusing the joiner.
				await b!.leaveRoom();
				const open = await b!.createRoom({ name: 'open', maxMembers: 4 });
				expect(open.locked).toBe(false);
				await c!.joinRoom(open.id, { password: 'anything' });
				expect(c!.room!.id).toBe(open.id);
			});
		});

		it('a ban outlives the connection it was issued against', async () => {
			await withPeers(3, async ([a, b, c], h) => {
				const room = await a!.createRoom({ name: 'r', maxMembers: 4 });
				await b!.joinRoom(room.id);
				await c!.joinRoom(room.id);
				await h.settle();
				if (!a!.caps.kick || !h.reconnect) return;

				const kicked = once(b!, 'roomClosed');
				await a!.kick(b!.self!.id, 'griefing', { ban: true });
				expect((await kicked).reason).toBe('kicked');
				const oldId = b!.self!.id;
				const again = await h.reconnect(b!);
				expect(again.self!.id).not.toBe(oldId); // a new connection, which is the whole point

				if (!a!.caps.bans) {
					// Where the transport cannot hold a ban the kick still happened, and the game's own
					// list is the only thing that would keep them out.
					await again.joinRoom(room.id);
					expect(again.room!.id).toBe(room.id);
					return;
				}
				await expect(again.joinRoom(room.id)).rejects.toMatchObject({ code: 'banned' });

				// The ban belongs to the room, not to the host who issued it.
				if (!a!.caps.hostAutoMigrate) return;
				const changed = once(c!, 'hostChanged');
				await a!.leaveRoom();
				expect((await changed).id).toBe(c!.self!.id);
				await h.settle();
				await expect(again.joinRoom(room.id)).rejects.toMatchObject({ code: 'banned' });
				expect(c!.room!.members).toHaveLength(1);
			});
		});

		it('a kick without a ban lets the player straight back in', async () => {
			await withPeers(2, async ([a, b], h) => {
				const room = await a!.createRoom({ name: 'r', maxMembers: 4 });
				await b!.joinRoom(room.id);
				await h.settle();
				if (!a!.caps.kick) return;

				await a!.kick(b!.self!.id);
				await h.settle();
				expect(b!.room).toBeNull();
				const back = once(a!, 'memberJoin');
				await b!.joinRoom(room.id);
				expect((await back).id).toBe(b!.self!.id);
			});
		});

		it('host transfer moves authority', async () => {
			await withPeers(2, async ([a, b], h) => {
				const room = await a!.createRoom({ name: 'r', maxMembers: 4 });
				await b!.joinRoom(room.id);
				if (!a!.caps.transferHost) return;

				const changed = once(b!, 'hostChanged');
				await a!.transferHost(b!.self!.id);
				expect((await changed).id).toBe(b!.self!.id);
				await h.settle();

				expect(b!.room!.hostId).toBe(b!.self!.id);
				expect(b!.room!.members.find((m) => m.id === b!.self!.id)!.isHost).toBe(true);
				// Authority actually moved, not just the label.
				await expect(a!.setRoomData({ k: 'v' })).rejects.toMatchObject({ code: 'not_host' });
				await b!.setRoomData({ k: 'v' });
			});
		});

		it('leaving voluntarily is not reported as the room closing', async () => {
			await withPeers(2, async ([a, b], h) => {
				const room = await a!.createRoom({ name: 'r', maxMembers: 4 });
				await b!.joinRoom(room.id);
				await h.settle();

				const closedOnSelf = collect(b!, 'roomClosed');
				const left = once(a!, 'memberLeave');
				await b!.leaveRoom();

				expect(await left).toMatchObject({ id: b!.self!.id, reason: 'quit' });
				await h.settle();
				// A UI that navigates away on `roomClosed` must not also receive it for the exit
				// it just performed itself.
				expect(closedOnSelf()).toHaveLength(0);
				expect(b!.room).toBeNull();
			});
		});

		it('the room survives the host leaving when the transport migrates', async () => {
			await withPeers(3, async ([a, b, c], h) => {
				const room = await a!.createRoom({ name: 'r', maxMembers: 4 });
				await b!.joinRoom(room.id);
				await c!.joinRoom(room.id);
				await h.settle();
				if (!a!.caps.hostAutoMigrate) return;

				const changed = once(b!, 'hostChanged');
				await a!.leaveRoom();
				const next = await changed;

				expect(next.id).toBe(b!.self!.id); // oldest remaining member inherits
				await h.settle();
				expect(b!.room!.members).toHaveLength(2);
				expect(c!.room!.hostId).toBe(b!.self!.id);
			});
		});

		it('dispose leaves the room and stops delivering', async () => {
			await withPeers(2, async ([a, b], h) => {
				const room = await a!.createRoom({ name: 'r', maxMembers: 4 });
				await b!.joinRoom(room.id);
				await h.settle();

				const left = once(a!, 'memberLeave');
				b!.dispose();
				await left;
				await h.settle();

				expect(a!.room!.members).toHaveLength(1);
				b!.dispose(); // idempotent
			});
		});
	});
}
