// The online match's own protocol: the three-step start handshake, and the input exchange that
// runs for the rest of the match. Two `MatchSession`s over a pair of linked in-memory `MatchLink`s
// — the same port a transport adapter implements over a real socket, so what is exercised here is
// the protocol and not the transport. The game is `fixtures.ts`'s neutral two-byte "stick".
//
// The properties that matter are the ones a match cannot survive being wrong about: nobody starts
// before everybody is ready, everybody starts from the *same* match, a frame is not simulated
// until every peer's input for it exists, and a peer that walks out does not hang the rest.
import { describe, it, expect, vi } from 'vitest';
import {
	MatchChannel,
	MatchSession,
	INPUT_DELAY,
	PAUSE_SYNC_RETRY_MS,
	PULSE_MS,
	MAX_TUNING_FRAMES,
	UI_MAX_TUNING_FRAMES,
	autoTuning,
	seatOwners,
	type MatchLink,
	type MatchPacketInfo,
} from '../src/index.js';
import { encodeInputPacket, encodeInputRelay } from '@domgame-netkit/framesync';
import { ip, room, stickCfg as cfg, stickGame, type StickConfig, type StickInput } from './fixtures.js';

type StickSession = MatchSession<StickConfig, StickInput>;

/** One human seat per machine, in peer order — the ordinary two-player room. */
function pair() {
	const { links, drop } = room(['A', 'B']);
	const owners = seatOwners(['A', 'B'], 0);
	const mk = (id: 'A' | 'B', config: StickConfig) =>
		new MatchSession({
			game: stickGame,
			link: links[id]!,
			isHost: id === 'A',
			hostId: 'A',
			peerIds: ['A', 'B'],
			owners,
			config,
		});
	return { links, drop, mk };
}

/**
 * A room that queues deliveries instead of making them, and hands the queue's control to the
 * test one hop at a time via {@link step}. What the synchronous {@link room} cannot do — let a
 * test control how much wall-clock time (as `performance.now()` reports it) elapses *between* a
 * pulse going out and its beat coming back — this can, which is what the auto-tuner's RTT
 * sampling needs to be exercised with a synthetic round trip rather than a wire.
 */
function deferredRoom(ids: string[]) {
	const boxes = new Map<string, ((from: string, ch: number, data: Uint8Array) => void)[]>();
	const queue: (() => void)[] = [];
	const links: Record<string, MatchLink> = {};
	for (const id of ids) {
		boxes.set(id, []);
		links[id] = {
			selfId: id,
			unreliableOk: true,
			maxUnreliableBytes: 1200,
			send: (to, ch, data) => {
				const targets = to === 'all' ? ids.filter((x) => x !== id) : [to];
				const copy = data.slice();
				for (const t of targets)
					queue.push(() => {
						for (const cb of boxes.get(t) ?? []) cb(id, ch, copy);
					});
			},
			onMessage: (cb) => {
				boxes.get(id)!.push(cb);
				return () => {
					const list = boxes.get(id)!;
					list.splice(list.indexOf(cb), 1);
				};
			},
		};
	}
	// One hop: deliver exactly what is queued right now: a reply provoked by this delivery is
	// queued for the *next* step, not this one — which is the point.
	const step = () => {
		for (const fn of queue.splice(0, queue.length)) fn();
	};
	// All hops until the queue is empty — for setup the test doesn't need to time.
	const drain = () => {
		while (queue.length) step();
	};
	return { links, step, drain };
}

describe('the match start handshake', () => {
	it('nobody starts until everybody has said their view is up', () => {
		const { mk } = pair();
		// Each machine builds its own config first — that is what a game's lobby code produces, and
		// the seeds differ because each machine rolled one. The handshake is what settles it.
		const host = mk('A', cfg('host-seed', 2));
		const guest = mk('B', cfg('guest-seed', 2));
		const started: string[] = [];
		host.onStart(() => started.push('A'));
		guest.onStart(() => started.push('B'));

		let guestGot: StickConfig | null = null;
		guest.onConfig((c) => (guestGot = c));
		expect(guestGot).toBeNull(); // step 1 has not happened yet

		host.declareReady(); // publishes `init` and acks itself
		expect(guestGot).not.toBeNull();
		// The host is ready and has published, but the guest has not acked: still nobody plays.
		expect(started).toEqual([]);
		expect(host.stage).toBe('ready');

		guest.declareReady();
		expect(started.sort()).toEqual(['A', 'B']);
		expect(host.stage).toBe('running');
		expect(guest.stage).toBe('running');
	});

	it('everyone ends up playing the host’s match, with their own controllers still theirs', () => {
		const { mk } = pair();
		const hostCfg = cfg('host-seed', 2);
		const guestCfg = cfg('guest-seed', 2);
		// The guest drives the *second* seat on its own machine.
		guestCfg.players[1]!.controllerIndex = 3;
		const host = mk('A', hostCfg);
		const guest = mk('B', guestCfg);
		host.declareReady();

		// The seed is the byte the whole match derives from: two peers that each kept their own
		// would diverge on the first frame, and no test downstream of that would say why.
		expect(guest.config!.seed).toBe('host-seed');
		// …but a pad index means something only on the machine it is plugged into.
		expect(guest.config!.players[1]!.controllerIndex).toBe(3);
		expect(host.config!.players[1]!.controllerIndex).toBe(-1);
	});

	it('repeats `init` until it is acked, so a peer that was not listening yet still gets it', () => {
		vi.useFakeTimers();
		try {
			const { links, mk } = pair();
			const host = mk('A', cfg('host-seed', 2));
			host.declareReady();
			// The guest's session did not exist when the first copy went out — the real race, since
			// every peer builds its session off the same room-data write rather than at the same
			// instant. Reliable delivery does not help: the packet arrived, at a machine with
			// nowhere to put it.
			const owners = seatOwners(['A', 'B'], 0);
			const late = new MatchSession({
				game: stickGame,
				link: links.B!,
				isHost: false,
				hostId: 'A',
				peerIds: ['A', 'B'],
				owners,
				config: cfg('guest-seed', 2),
			});
			expect(late.config).toBeNull();

			vi.advanceTimersByTime(500);
			expect(late.config!.seed).toBe('host-seed');
			late.declareReady();
			expect(late.stage).toBe('running');

			// And it stops once the match exists, rather than announcing it forever.
			const sent: string[] = [];
			links.B!.onMessage((_from, _ch, data) => sent.push(new TextDecoder().decode(data)));
			vi.advanceTimersByTime(2000);
			expect(sent.filter((text) => text.includes('"t":"i"'))).toEqual([]);
			host.dispose();
			late.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it('a peer that leaves during the handshake is not waited for', () => {
		const { drop, mk } = pair();
		const host = mk('A', cfg('host-seed', 2));
		host.declareReady();
		expect(host.stage).toBe('ready'); // waiting on B

		drop('B');
		host.dropPeer('B');
		expect(host.stage).toBe('running');
	});

	it('gives a peer that has not acked yet far more patience than a running match would — the reported bug: a joiner still loading was declared gone and the host started without it', () => {
		vi.useFakeTimers();
		try {
			const { mk } = pair();
			const host = mk('A', cfg('host-seed', 2));
			const started: string[] = [];
			const lost: string[] = [];
			host.onStart(() => started.push('A'));
			host.onPeerLost((id) => lost.push(id));
			host.declareReady(); // publishes `init`; B never acks — its tab is slow, or frozen, not gone

			// A running match's own liveness window would already have given up on B — that is
			// exactly what used to happen here too, before the handshake got its own, longer one.
			vi.advanceTimersByTime(PULSE_MS * 2 + 3000);
			expect(started).toEqual([]);
			expect(lost).toEqual([]);
			expect(host.stage).toBe('ready');

			// Patience runs out eventually — a peer that truly never arrives cannot hang the host
			// forever either.
			vi.advanceTimersByTime(60000);
			expect(lost).toEqual(['B']);
			expect(started).toEqual(['A']);
			expect(host.stage).toBe('running');
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('the input exchange', () => {
	/** Both peers ready, both running — the state every test below starts from. */
	function running() {
		const { drop, mk } = pair();
		const host = mk('A', cfg('seed', 2));
		const guest = mk('B', cfg('seed', 2));
		host.declareReady();
		guest.declareReady();
		return { host, guest, drop };
	}

	it('holds a frame until every peer’s input for it has arrived, then hands over both', () => {
		const { host, guest } = running();

		// The first `INPUT_DELAY` frames are idle by agreement — nobody's controller was read that
		// long ago, so nothing is sent for them and everyone can step them immediately.
		for (let f = 0; f < INPUT_DELAY; f++) expect(host.have(f)).toBe(true);
		expect(host.have(INPUT_DELAY)).toBe(false);

		// Frame 0's sample applies to frame INPUT_DELAY — that offset *is* the netcode.
		host.sendLocalInput(0, [ip(4), ip(0)]);
		host.flush();
		expect(guest.have(INPUT_DELAY)).toBe(false); // still nothing from B
		guest.sendLocalInput(0, [ip(0), ip(-2, 1, true)]);
		guest.flush();

		for (const s of [host, guest]) {
			expect(s.have(INPUT_DELAY)).toBe(true);
			// Both seats, and identical on both machines — which is the whole property.
			expect(s.inputsFor(INPUT_DELAY)).toEqual([ip(4), ip(-2, 1, true)]);
		}
	});

	it('takes nothing from a packet that claims the impossible, and goes on sending', () => {
		const { links, mk } = pair();
		const host = mk('A', cfg('seed', 2));
		const guest = mk('B', cfg('seed', 2));
		host.declareReady();
		guest.declareReady();
		const claim = (headFrame: number, acked: number): void => {
			const payload = encodeInputPacket({
				headFrame,
				slots: [1],
				frames: [[ip(1)]],
				codec: stickGame.inputCodec,
			});
			const packet = encodeInputRelay({ originPeer: 1, timeline: 0, watermarks: [acked, acked], payload });
			links.B!.send('all', MatchChannel.input, packet, false);
		};
		claim(1_000_000_000, 0);
		expect(host.partialRowFor(1_000_000_000)).toBeUndefined();
		expect(host.frameAdvantage).toBe(0);
		expect(host.peerStats('B')!.framesAhead).toBe(0);

		// "I hold a million of your rows": believed, the host would never send one of them again.
		claim(INPUT_DELAY, 1_000_000);
		host.sendLocalInput(0, [ip(4), ip(0)]);
		expect(host.peerStats('B')!.framesUnacked).toBe(1);
	});

	it('knows how every other machine is doing, and nothing of itself or a stranger', () => {
		const { host, guest, drop } = running();
		expect(host.peerStats('A')).toBeUndefined();
		expect(host.peerStats('nobody')).toBeUndefined();
		host.sendLocalInput(0, [ip(4), ip(0)]);
		expect(host.peerStats('B')).toMatchObject({ interrupted: false, framesUnacked: 1 });
		host.flush();
		guest.sendLocalInput(0, [ip(0), ip(1)]);
		guest.flush();
		expect(host.peerStats('B')).toMatchObject({ interrupted: false, framesUnacked: 0 });
		drop('B');
		host.dropPeer('B');
		expect(host.peerStats('B')).toBeUndefined();
	});

	it('supports explicit 0/0 lockstep without inventing a bootstrap frame', () => {
		const { links } = room(['A', 'B']);
		const owners = seatOwners(['A', 'B'], 0);
		const options = {
			hostId: 'A',
			peerIds: ['A', 'B'],
			owners,
			config: cfg('zero', 2),
			initialTuning: { inputDelay: 0, rollbackFrames: 0 },
		};
		const host = new MatchSession({ game: stickGame, ...options, link: links.A!, isHost: true });
		const guest = new MatchSession({ game: stickGame, ...options, link: links.B!, isHost: false });
		host.declareReady();
		guest.declareReady();
		expect(host.have(0)).toBe(false);
		host.sendLocalInput(0, [ip(2), ip(0)]);
		guest.sendLocalInput(0, [ip(0), ip(-3)]);
		host.flush();
		guest.flush();
		expect(host.inputsFor(0)).toEqual([ip(2), ip(-3)]);
		expect(guest.inputsFor(0)).toEqual([ip(2), ip(-3)]);
	});

	it("ownedSeats and partialRowFor — rollback's own seam, see net/rollbackDriver.ts", () => {
		const { host, guest } = running();
		expect(host.ownedSeats).toEqual([0]);
		expect(guest.ownedSeats).toEqual([1]);

		expect(host.partialRowFor(INPUT_DELAY)).toBeUndefined(); // nothing sent for it yet

		host.sendLocalInput(0, [ip(4), ip(0)]);
		host.flush();
		// The guest has only heard from the host so far — a partial row, seat 1 still a hole —
		// which is exactly what `have()`'s all-or-nothing gate cannot tell apart from "nothing at
		// all" and a rollback session needs to.
		const partial = guest.partialRowFor(INPUT_DELAY);
		expect(partial?.[0]).toEqual(ip(4));
		expect(partial?.[1]).toBeUndefined();
		expect(guest.have(INPUT_DELAY)).toBe(false);

		guest.sendLocalInput(0, [ip(0), ip(-2, 1, true)]);
		guest.flush();
		expect(guest.partialRowFor(INPUT_DELAY)).toEqual([ip(4), ip(-2, 1, true)]);
	});

	it('sends every row on the reliable channel too, so input every datagram lost still arrives', () => {
		const { links } = room(['A', 'B']);
		const sent = { datagrams: 0, reliable: 0 };
		// Every datagram is lost; only the reliable channel gets through.
		const lossy = (link: MatchLink): MatchLink => ({
			...link,
			send: (to, ch, data, reliable) => {
				if (ch === 0) sent[reliable ? 'reliable' : 'datagrams']++;
				if (ch === 0 && !reliable) return;
				link.send(to, ch, data, reliable);
			},
		});
		const options = { hostId: 'A', peerIds: ['A', 'B'], owners: seatOwners(['A', 'B'], 0), config: cfg('seed', 2) };
		const host = new MatchSession({ game: stickGame, ...options, link: lossy(links.A!), isHost: true });
		const guest = new MatchSession({ game: stickGame, ...options, link: lossy(links.B!), isHost: false });
		host.declareReady();
		guest.declareReady();
		for (let f = 0; f < 20; f++) {
			host.sendLocalInput(f, [ip(f % 5), ip(0)]);
			guest.sendLocalInput(f, [ip(0), ip(f % 3)]);
			// The reliable copy goes out on the flush, whether or not anything was sampled since.
			host.flush();
			guest.flush();
		}
		for (let f = INPUT_DELAY; f < INPUT_DELAY + 20; f++) {
			const k = f - INPUT_DELAY;
			expect(guest.inputsFor(f)).toEqual([ip(k % 5), ip(k % 3)]);
			expect(host.inputsFor(f)).toEqual(guest.inputsFor(f));
		}
		expect(sent.datagrams).toBeGreaterThan(0);
		expect(sent.reliable).toBeGreaterThan(0);
	});

	it('sends no second copy when datagrams are off: every packet already goes reliably', () => {
		const { links } = room(['A', 'B']);
		let reliable = 0;
		const counted = (link: MatchLink): MatchLink => ({
			...link,
			unreliableOk: false,
			send: (to, ch, data, r) => {
				if (ch === 0 && r) reliable++;
				link.send(to, ch, data, r);
			},
		});
		const options = { hostId: 'A', peerIds: ['A', 'B'], owners: seatOwners(['A', 'B'], 0), config: cfg('seed', 2) };
		const host = new MatchSession({ game: stickGame, ...options, link: counted(links.A!), isHost: true });
		const guest = new MatchSession({ game: stickGame, ...options, link: counted(links.B!), isHost: false });
		host.declareReady();
		guest.declareReady();
		host.sendLocalInput(0, [ip(1), ip(0)]);
		guest.sendLocalInput(0, [ip(0), ip(2)]);
		host.flush();
		guest.flush();
		expect(host.inputsFor(INPUT_DELAY)).toEqual([ip(1), ip(2)]);
		expect(reliable).toBe(0);
	});

	it('repairs a dropped packet with the next one rather than a retransmission', () => {
		const { host, guest } = running();
		// Frame 0's packet never leaves (no flush) — a datagram nobody will ever ask for again.
		host.sendLocalInput(0, [ip(3), ip(0)]);
		expect(guest.have(INPUT_DELAY)).toBe(false);

		// Frame 1's packet carries frame 0's input again, because every packet repeats the last few.
		host.sendLocalInput(1, [ip(-1), ip(0)]);
		host.flush();
		expect(guest.inputsFor(INPUT_DELAY)[0]).toEqual(ip(3));
		expect(guest.inputsFor(INPUT_DELAY + 1)[0]).toEqual(ip(-1));
	});

	it('scales unreliable redundancy with live delay plus rollback, within the byte cap', () => {
		const { links } = pair();
		let sent: MatchPacketInfo | null = null;
		const base = { game: stickGame, hostId: 'A', peerIds: ['A', 'B'], owners: seatOwners(['A', 'B'], 0) };
		const host = new MatchSession({
			...base,
			link: links.A!,
			isHost: true,
			config: cfg('seed', 2),
			observer: { packetSent: (packet) => (sent = packet) },
		});
		const guest = new MatchSession({ ...base, link: links.B!, isHost: false, config: cfg('seed', 2) });
		host.declareReady();
		guest.declareReady();
		host.setTuning({ inputDelay: 30, rollbackFrames: 30 });
		// Both machines run, so every row is acknowledged as it goes and only the tuning sizes the packet.
		for (let frame = 0; frame <= 140; frame++) {
			for (const session of [host, guest]) {
				session.sendLocalInput(frame, [ip(2), ip(0)]);
				session.flush();
			}
		}
		const packet = sent as MatchPacketInfo | null;
		expect(packet?.frames).toBe(62); // delay + rollback + two-frame safety margin
		expect(packet?.bytes).toBeLessThanOrEqual(1200);
	});

	it('repeats every row a peer has not acknowledged, and stops once it has', () => {
		const { links } = pair();
		let sent: MatchPacketInfo | null = null;
		const base = { game: stickGame, hostId: 'A', peerIds: ['A', 'B'], owners: seatOwners(['A', 'B'], 0) };
		const host = new MatchSession({
			...base,
			link: links.A!,
			isHost: true,
			config: cfg('seed', 2),
			observer: { packetSent: (packet) => (sent = packet) },
		});
		const guest = new MatchSession({ ...base, link: links.B!, isHost: false, config: cfg('seed', 2) });
		host.declareReady();
		guest.declareReady();
		// Forty frames sampled and none of them delivered: a burst five times the fixed window.
		for (let frame = 0; frame < 40; frame++) host.sendLocalInput(frame, [ip(frame % 4), ip(0)]);
		expect((sent as MatchPacketInfo | null)?.frames).toBe(40);
		host.flush();
		// One packet repaired all of it — nothing was lost for good, and nothing had to be asked for.
		for (let frame = 0; frame < 40; frame++)
			expect(guest.partialRowFor(frame + INPUT_DELAY)?.[0]).toEqual(ip(frame % 4));

		// The guest's next packet says so, and the host stops carrying the backlog.
		guest.sendLocalInput(0, [ip(0), ip(1)]);
		guest.flush();
		host.sendLocalInput(40, [ip(0), ip(0)]);
		expect((sent as MatchPacketInfo | null)?.frames).toBe(8);
	});

	it('never sends a row it did not sample — the agreed idle rows stay off the wire', () => {
		const { links } = pair();
		let sent: MatchPacketInfo | null = null;
		const base = { game: stickGame, hostId: 'A', peerIds: ['A', 'B'], owners: seatOwners(['A', 'B'], 0) };
		const host = new MatchSession({
			...base,
			link: links.A!,
			isHost: true,
			config: cfg('seed', 2),
			observer: { packetSent: (packet) => (sent = packet) },
		});
		const guest = new MatchSession({ ...base, link: links.B!, isHost: false, config: cfg('seed', 2) });
		host.declareReady();
		guest.declareReady();
		host.sendLocalInput(0, [ip(1), ip(0)]);
		expect((sent as MatchPacketInfo | null)?.frames).toBe(1);
		host.sendLocalInput(1, [ip(1), ip(0)]);
		expect((sent as MatchPacketInfo | null)?.frames).toBe(2);
	});

	it('drops a datagram left over from before a hard jump', () => {
		const { links } = pair();
		const base = { game: stickGame, hostId: 'A', peerIds: ['A', 'B'], owners: seatOwners(['A', 'B'], 0) };
		const wire: Uint8Array[] = [];
		const tapped: MatchLink = {
			...links.B!,
			send: (to, ch, data, reliable) => {
				if (ch === 0) wire.push(data.slice());
				else links.B!.send(to, ch, data, reliable);
			},
		};
		const host = new MatchSession({ ...base, link: links.A!, isHost: true, config: cfg('seed', 2) });
		const guest = new MatchSession({ ...base, link: tapped, isHost: false, config: cfg('seed', 2) });
		host.snapshot(() => ({ frame: 4, state: { tick: 4 } }));
		host.declareReady();
		guest.declareReady();
		// The guest samples for rows 3…12 on the first timeline; the datagrams are still in flight…
		for (let frame = 0; frame < 10; frame++) {
			guest.sendLocalInput(frame, [ip(0), ip(4)]);
			guest.flush();
		}
		// …when the host puts everybody on frame 4. Rows 7 onward are the guest's to sample again.
		host.publishLoad(4, { tick: 4 });
		for (const datagram of wire.splice(0)) links.B!.send('all', 0, datagram, false);
		expect(host.partialRowFor(4 + INPUT_DELAY)?.[1]).toBeUndefined();
		// What it samples on the new timeline is what counts.
		guest.sendLocalInput(4, [ip(0), ip(-4)]);
		guest.flush();
		for (const datagram of wire.splice(0)) links.B!.send('all', 0, datagram, false);
		expect(host.partialRowFor(4 + INPUT_DELAY)?.[1]).toEqual(ip(-4));
	});

	it('rejects malformed input atomically instead of admitting impossible axes or duplicate seats', () => {
		const { guest } = running();
		const decode = guest as unknown as { decode(from: string, data: Uint8Array): void };
		const invalidAxis = new Uint8Array(9);
		new DataView(invalidAxis.buffer).setUint32(0, INPUT_DELAY);
		invalidAxis.set([1, 1, 0, 9, 0], 4); // one frame/slot; axis nibble 9 is outside -4..4
		decode.decode('A', invalidAxis);
		expect(guest.partialRowFor(INPUT_DELAY)).toBeUndefined();

		const duplicateSlot = new Uint8Array(12);
		new DataView(duplicateSlot.buffer).setUint32(0, INPUT_DELAY);
		duplicateSlot.set([1, 2, 0, 0, 4, 4, 0, 0], 4);
		decode.decode('A', duplicateSlot);
		expect(guest.partialRowFor(INPUT_DELAY)).toBeUndefined();
	});

	it('keeps sending while stalled, which is what stops two peers waiting on each other forever', () => {
		const { host, guest } = running();
		host.sendLocalInput(0, [ip(2), ip(0)]);
		// A stalled machine simulates nothing, so it never reaches a new frame to sample. If
		// sending were tied to simulating it would fall silent here, and so would the other side.
		host.flush();
		host.flush();
		expect(guest.have(INPUT_DELAY)).toBe(false); // B has still sent nothing of its own
		guest.sendLocalInput(0, [ip(0), ip(1)]);
		guest.flush();
		expect(host.have(INPUT_DELAY)).toBe(true);
		expect(guest.have(INPUT_DELAY)).toBe(true);
	});

	it('refuses input for a slot its sender does not own', () => {
		const { links } = pair();
		const owners = seatOwners(['A', 'B'], 0);
		const host = new MatchSession({
			game: stickGame,
			link: links.A!,
			isHost: true,
			hostId: 'A',
			peerIds: ['A', 'B'],
			owners,
			config: cfg('seed', 2),
		});
		host.declareReady();
		// B claiming slot 0 (A's own seat). Not a cheating story: this is what a machine with a
		// stale roster sends, and accepting it would desync everyone quietly instead of loudly.
		const forged = new Uint8Array([0, 0, 0, INPUT_DELAY, 1, 1, 0, 4 + 4, 0]);
		links.B!.send('A', 0, forged, false);
		expect(host.have(INPUT_DELAY)).toBe(false);
	});

	// The origin byte says whose input a packet carries, and any peer can write any byte. Only the
	// sender itself — or, on a mesh, the one peer designated to pass that origin's packets on — is
	// believed about it.
	it('does not let one machine speak for another', () => {
		const ids = ['A', 'B', 'C'];
		const { links } = room(ids);
		const owners = seatOwners(ids, 0);
		const sessions = Object.fromEntries(
			ids.map((id) => [
				id,
				new MatchSession({
					game: stickGame,
					link: { ...links[id]!, topology: 'mesh' as const },
					isHost: id === 'A',
					hostId: 'A',
					peerIds: ids,
					owners,
					config: cfg('seed', 3),
				}),
			])
		) as Record<string, StickSession>;
		for (const id of ids) sessions[id]!.declareReady();

		// A's real packet for row 3, captured off the wire instead of delivered.
		let packet: Uint8Array | undefined;
		const tap = (sessions.A as unknown as { link: MatchLink }).link;
		const send = tap.send;
		tap.send = (to, ch, data, reliable) => (ch === 0 ? void (packet = data.slice()) : send(to, ch, data, reliable));
		sessions.A!.sendLocalInput(0, [ip(4), ip(0), ip(0)]);
		sessions.A!.flush();
		expect(packet).toBeDefined();

		// C is not A's carrier (B is): A's packet arriving from C is not believed…
		links.C!.send('B', 0, packet!, false);
		expect(sessions.B!.partialRowFor(INPUT_DELAY)?.[0]).toBeUndefined();
		// …while the same bytes from B, the designated carrier, are.
		links.B!.send('C', 0, packet!, false);
		expect(sessions.C!.partialRowFor(INPUT_DELAY)?.[0]).toEqual(ip(4));
	});

	it('a peer that leaves mid-match leaves a seat doing what it did, not a stalled match', () => {
		const { host, guest, drop } = running();
		guest.sendLocalInput(0, [ip(0), ip(4)]);
		guest.flush();
		host.sendLocalInput(0, [ip(1), ip(0)]);
		host.flush();
		expect(host.have(INPUT_DELAY)).toBe(true);

		drop('B');
		host.dropPeer('B');
		// Frames B never sent are no longer waited for, and its paddle keeps doing what it was
		// last seen doing rather than snapping to idle. Handing it to an AI is the game's business.
		host.sendLocalInput(1, [ip(1), ip(0)]);
		expect(host.have(INPUT_DELAY + 1)).toBe(true);
		expect(host.inputsFor(INPUT_DELAY + 1)[1]).toEqual(ip(4));
	});

	// Leaving the *match* is not leaving the *room* — the pause menu's End game puts a player back
	// on a lobby screen they are still a member of, so the membership diff that catches every other
	// departure never fires. Without a word on the way out, the only thing left to notice is a
	// heartbeat going quiet, and every remaining machine spends twelve seconds waiting on somebody
	// who has closed the game screen.
	it('a machine leaving the match says so, rather than being waited on until its heartbeat times out', () => {
		const { host, guest } = running();
		const lost: { id: string; wasHost: boolean; why: string }[] = [];
		host.onPeerLost((id, wasHost, why) => lost.push({ id, wasHost, why }));

		guest.declareLeaving();
		expect(lost).toEqual([{ id: 'B', wasHost: false, why: 'left' }]);
		// …and it is a ruling, not a notification: that machine's seats stop being waited for now.
		host.sendLocalInput(0, [ip(1), ip(0)]);
		expect(host.have(INPUT_DELAY)).toBe(true);
	});

	it('takes no notice of a member of the room who is not in the match', () => {
		const { links } = room(['A', 'B', 'C']);
		const owners = seatOwners(['A', 'B'], 0);
		const mk = (id: 'A' | 'B') =>
			new MatchSession({
				game: stickGame,
				link: links[id]!,
				isHost: id === 'A',
				hostId: 'A',
				peerIds: ['A', 'B'],
				owners,
				config: cfg('room', 2),
			});
		const host = mk('A');
		const guest = mk('B');
		guest.onConfig(() => guest.declareReady());
		host.declareReady();
		expect(host.stage).toBe('running');

		const jumps: number[] = [];
		host.snapshot(() => ({ frame: 0, state: {} }));
		host.onSync((frame) => jumps.push(frame));
		links.C!.send('all', 1, new TextEncoder().encode(JSON.stringify({ t: 'p', f: 0 })), true);
		expect(host.pause).toBeNull();
		expect(guest.pause).toBeNull();
		host.dropPeer('C');
		expect(jumps).toEqual([]);
	});

	// The per-frame history digest — a couple of bytes on a packet that was going out anyway, and
	// the only thing in this file that can answer "which frame did we stop agreeing at". The pulse
	// hashes one frame every five seconds and a checkpoint carries a whole state; neither can say
	// that, and it is the only part of the answer the bug is actually in.
	describe('the history digest', () => {
		/** Feed both machines the same frames, except where `mine`/`theirs` disagree. */
		function play(host: StickSession, guest: StickSession, upTo: number, divergeAt = -1) {
			for (let f = 0; f <= upTo; f++) {
				host.noteFrame(f, { tick: f, ball: 1 });
				guest.noteFrame(f, { tick: f, ball: f === divergeAt ? 2 : 1 });
			}
		}

		it('says nothing at all while both machines agree', () => {
			const { host, guest } = running();
			const desyncs: number[] = [];
			host.onDesync((frame) => desyncs.push(frame));
			play(host, guest, 20);
			guest.sendLocalInput(20, [ip(0), ip(1)]);
			guest.flush();
			expect(desyncs).toEqual([]);
		});

		it('reports the first frame that differs, not the newest one', () => {
			const { host, guest } = running();
			const desyncs: { frame: number; mine: number; theirs: number }[] = [];
			host.onDesync((frame, mine, theirs) => desyncs.push({ frame, mine, theirs }));
			// B's frame 16 differs. 17 onwards are identical again here, which a real divergence
			// never is — the point is that the *first* differing frame is what gets named.
			play(host, guest, 20, 16);
			guest.sendLocalInput(20, [ip(0), ip(1)]);
			guest.flush();
			expect(desyncs.map((d) => d.frame)).toEqual([16]);
			expect(desyncs[0]!.mine).not.toBe(desyncs[0]!.theirs);
		});

		it('reports one divergence once, however many packets repeat it', () => {
			const { host, guest } = running();
			let count = 0;
			host.onDesync(() => count++);
			play(host, guest, 20, 16);
			for (let f = 20; f < 24; f++) {
				guest.sendLocalInput(f, [ip(0), ip(1)]);
				guest.flush();
			}
			expect(count).toBe(1);
		});

		it('compares nothing when the two machines have no frames in common', () => {
			const { host, guest } = running();
			const desyncs: number[] = [];
			host.onDesync((frame) => desyncs.push(frame));
			// A is only just starting; B is far ahead and its whole digest is about frames A has
			// never simulated. Silence is the only correct answer — the alternative is an alarm
			// every time one machine is briefly ahead, which is the normal state of lockstep.
			host.noteFrame(0, { tick: 0 });
			for (let f = 90; f <= 100; f++) guest.noteFrame(f, { tick: f });
			guest.sendLocalInput(100, [ip(0), ip(1)]);
			guest.flush();
			expect(desyncs).toEqual([]);
		});
	});

	// Frame-advantage regulation. Nothing in lockstep makes two machines run the same frame at the
	// same moment, and the one that ends up ahead is the one holding no input buffer — so it is the
	// one every late packet stalls, while the machine behind has the whole cushion and never
	// notices. Evening them out gives each half the margin. See `matchSession.ts`'s own section.
	describe('frame-advantage regulation', () => {
		/** Run both machines forward, `lead` frames of head start to A. */
		function race(host: StickSession, guest: StickSession, frames: number, lead: number) {
			for (let f = 0; f < frames; f++) {
				host.sendLocalInput(f + lead, [ip(1), ip(0)]);
				host.flush();
				guest.sendLocalInput(f, [ip(0), ip(1)]);
				guest.flush();
			}
		}

		it('measures nothing at all while the two are level', () => {
			const { host, guest } = running();
			race(host, guest, 40, 0);
			expect(Math.abs(host.frameAdvantage)).toBeLessThan(1);
			expect(host.holdFrame()).toBe(false);
			expect(guest.holdFrame()).toBe(false);
		});

		it('is antisymmetric, so the two machines can never both decide to be the one that waits', () => {
			const { host, guest } = running();
			race(host, guest, 40, 6);
			// A is ahead, so A gives frames back and B never does. This is the property the whole
			// mechanism rests on: if both could hold, the match would simply run slow forever.
			expect(host.frameAdvantage).toBeGreaterThan(0);
			expect(guest.frameAdvantage).toBe(0);
		});

		it('gives a lead back a frame at a time rather than in one visible lurch', () => {
			const { host, guest } = running();
			race(host, guest, 60, 6);
			let held = 0;
			for (let f = 0; f < 60; f++) if (host.holdFrame()) held++;
			// Bounded by the interval, not by how far ahead it is — a correction nobody can see.
			expect(held).toBeGreaterThan(0);
			expect(held).toBeLessThanOrEqual(3);
			expect(guest.holdFrame()).toBe(false);
		});

		it('never holds while stepping — F2 hands out the frames there, and a skipped one is lost', () => {
			const { host, guest } = running();
			race(host, guest, 60, 6);
			host.requestStepMode(true);
			for (let f = 0; f < 60; f++) expect(host.holdFrame()).toBe(false);
			void guest;
		});
	});

	it('survives a full four-seat frame inside the datagram budget', () => {
		const { links } = room(['A', 'B', 'C', 'D']);
		const ids = ['A', 'B', 'C', 'D'];
		const owners = seatOwners(ids, 0);
		const sessions = ids.map(
			(id) =>
				new MatchSession({
					game: stickGame,
					link: links[id]!,
					isHost: id === 'A',
					hostId: 'A',
					peerIds: ids,
					owners,
					config: cfg('seed', 4),
				})
		);
		for (const s of sessions) s.declareReady();
		for (const s of sessions) expect(s.stage).toBe('running');

		const sizes: number[] = [];
		for (const id of ids) links[id]!.onMessage((_f, ch, d) => ch === 0 && sizes.push(d.length));
		for (let f = 0; f < 20; f++) {
			sessions.forEach((s, i) => {
				s.sendLocalInput(
					f,
					owners.map((_, slot) => (slot === i ? ip(f % 5, 0, f % 2 === 0) : ip(0)))
				);
				s.flush();
			});
			for (const s of sessions) expect(s.have(f)).toBe(true);
			// Everyone reads the same frame the same way — the only thing a match actually needs.
			const rows = sessions.map((s) => s.inputsFor(f));
			for (const r of rows) expect(r).toEqual(rows[0]);
		}
		// One seat per machine, eight frames of redundancy: nowhere near the 1200-byte hard cap.
		expect(Math.max(...sizes)).toBeLessThan(1200);
	});
});

// Pausing a networked match — see `matchSession.ts`'s own "pause" section for why each of these
// is a rule rather than a nicety. The shape of the exchange is: whoever pressed it stops at once
// and says so, everybody else stops on arrival wherever they are, the host publishes one frame
// and its state, and resume is refused until every machine has confirmed it is holding that frame.
describe('pausing a networked match', () => {
	/** Two running sessions plus a fake "current frame" the host will publish. */
	function running(hostFrame = 100) {
		const { mk, drop } = pair();
		const host = mk('A', cfg('seed', 2));
		const guest = mk('B', cfg('seed', 2));
		host.declareReady();
		guest.declareReady();
		const state = { tick: hostFrame, marker: 'host' };
		host.snapshot(() => ({ frame: state.tick, state }));
		const applied: { frame: number; state: unknown }[] = [];
		guest.onSync((frame, st) => applied.push({ frame, state: st }));
		return { host, guest, drop, state, applied };
	}

	it('stops the machine that asked immediately, and everybody else on arrival', () => {
		const { host, guest } = running();
		const seen: (string | null)[] = [];
		guest.onPauseChange((i) => seen.push(i ? `pause@${i.frame}` : 'resume'));

		guest.requestPause(97);
		// The pauser does not wait for a round trip to stop — that is the whole point of a pause.
		expect(guest.pause?.self).toBe(true);
		expect(guest.pause?.frame).toBe(97);
		// …and the host, three frames further on, stopped where it was rather than running to 97.
		expect(host.pause).not.toBeNull();
		expect(host.pause?.by).toBe('B');
		expect(seen[0]).toBe('pause@97');
	});

	it('forces everyone onto the host’s frame, in either direction', () => {
		const { host, guest, applied } = running(100);
		guest.requestPause(97); // the guest is *behind*: this is a jump forwards
		expect(applied).toHaveLength(1);
		expect(applied[0]!.frame).toBe(100);
		expect(applied[0]!.state).toMatchObject({ marker: 'host' });
		expect(guest.pause?.syncedAt).toBe(100);
		expect(host.pause?.syncedAt).toBe(100);
	});

	it('re-founds the input buffer at the synced frame, so no peer waits for input nobody sent', () => {
		const { host, guest } = running(100);
		guest.requestPause(97);
		// The frames a jump lands on belong to a world that no longer exists, so both machines
		// agree to treat the first INPUT_DELAY of them as idle — exactly as frame 0 is.
		for (let f = 100; f < 100 + INPUT_DELAY; f++) {
			expect(host.have(f)).toBe(true);
			expect(guest.have(f)).toBe(true);
			expect(guest.inputsFor(f)).toEqual(host.inputsFor(f));
		}
		expect(host.have(100 + INPUT_DELAY)).toBe(false); // …and no further: that one is still to be played
	});

	it('refuses resume until every machine has confirmed the sync, and then only to the pauser or the host', () => {
		const { host, guest } = running();
		guest.requestPause(100);
		// Both acks are in by now (the links deliver synchronously), so this is the *allowed* case.
		expect(guest.pause?.ready).toBe(true);
		expect(guest.mayResume()).toBe(true);
		expect(host.mayResume()).toBe(true); // the host is always allowed to un-stick a match

		guest.requestResume();
		expect(guest.pause).toBeNull();
		expect(host.pause).toBeNull();
	});

	it('a third machine may not restart a match it did not stop', () => {
		const { links } = room(['A', 'B', 'C']);
		const ids = ['A', 'B', 'C'];
		const owners = seatOwners(ids, 0);
		const s = ids.map(
			(id) =>
				new MatchSession({
					game: stickGame,
					link: links[id]!,
					isHost: id === 'A',
					hostId: 'A',
					peerIds: ids,
					owners,
					config: cfg('seed', 3),
				})
		);
		for (const x of s) x.declareReady();
		s[0]!.snapshot(() => ({ frame: 50, state: { tick: 50 } }));

		s[1]!.requestPause(50); // B stopped it
		expect(s[2]!.mayResume()).toBe(false); // C is neither the pauser nor the host
		s[2]!.requestResume();
		expect(s[0]!.pause).not.toBeNull(); // …and nothing happened
		expect(s[1]!.pause).not.toBeNull();

		s[1]!.requestResume();
		for (const x of s) expect(x.pause).toBeNull();
	});

	it('no input goes on the wire while paused — a stopped match has no frames to sample for', () => {
		const { links } = room(['A', 'B']);
		const owners = seatOwners(['A', 'B'], 0);
		const mk2 = (id: 'A' | 'B') =>
			new MatchSession({
				game: stickGame,
				link: links[id]!,
				isHost: id === 'A',
				hostId: 'A',
				peerIds: ['A', 'B'],
				owners,
				config: cfg('seed', 2),
			});
		const host = mk2('A');
		const guest = mk2('B');
		host.declareReady();
		guest.declareReady();
		host.snapshot(() => ({ frame: 100, state: { tick: 100 } }));

		const inputPackets: number[] = [];
		links.B!.onMessage((_from, ch) => {
			if (ch === 0) inputPackets.push(1);
		});
		guest.requestPause(100);
		host.sendLocalInput(200, [ip(4), ip(0)]);
		host.flush();
		expect(inputPackets).toEqual([]);
		// …and the buffer still holds exactly the idle frames the resync seeded, unmoved.
		expect(host.inputsFor(100)).toEqual(host.inputsFor(101));
	});

	it('a machine that leaves mid-pause does not hold the resume hostage', () => {
		const { links, drop } = room(['A', 'B', 'C']);
		const ids = ['A', 'B', 'C'];
		const owners = seatOwners(ids, 0);
		const s = ids.map(
			(id) =>
				new MatchSession({
					game: stickGame,
					link: links[id]!,
					isHost: id === 'A',
					hostId: 'A',
					peerIds: ids,
					owners,
					config: cfg('seed', 3),
				})
		);
		for (const x of s) x.declareReady();
		s[0]!.snapshot(() => ({ frame: 50, state: { tick: 50 } }));
		drop('C'); // C's machine is gone; it will never ack anything again
		s[1]!.requestPause(50);
		expect(s[0]!.pause?.ready).toBe(false); // still waiting for a machine that cannot answer

		s[0]!.dropPeer('C');
		expect(s[0]!.pause?.ready).toBe(true);
	});

	/** A transport-selected successor advances the checkpoint term and replaces the dead host. */
	it('migrates a running match from a confirmed successor checkpoint', () => {
		const { links, drop } = room(['A', 'B', 'C']);
		const ids = ['A', 'B', 'C'];
		const owners = seatOwners(ids, 0);
		const sessions = ids.map(
			(id) =>
				new MatchSession({
					game: stickGame,
					link: links[id]!,
					isHost: id === 'A',
					hostId: 'A',
					peerIds: ids,
					owners,
					config: cfg('seed', 3),
				})
		);
		for (const session of sessions) session.declareReady();
		sessions[1]!.snapshot(() => ({ frame: 50, state: { tick: 50, source: 'B' } }));
		const recovered: unknown[] = [];
		sessions[2]!.onSync((_frame, state) => recovered.push(state));
		drop('A');
		for (const session of sessions.slice(1)) session.dropPeer('A');
		// Guests adopt the transport ruling before the successor's reliable checkpoint arrives.
		expect(sessions[2]!.migrateHost('B')).toBe(true);
		expect(sessions[1]!.migrateHost('B')).toBe(true);
		expect(recovered).toEqual([{ tick: 50, source: 'B' }]);
	});

	// Two ways a pause used to become a room full of people looking at a locked Resume button: the
	// message that carries the sync never landed, and the machine whose job it was to send it left
	// before it did. Neither is a state the protocol can be left sitting in — a pause is the one
	// exchange here with no clock behind it, because every machine has stopped simulating.

	it('says an unacked pause sync again rather than leaving the match wedged', () => {
		vi.useFakeTimers();
		try {
			const { links } = room(['A', 'B']);
			const owners = seatOwners(['A', 'B'], 0);
			const cut = { on: false };
			// A one-way outage on the reliable channel, opened only after the handshake — the sync
			// goes out, nothing receives it, and nothing about that is visible to the sender.
			const hostLink: MatchLink = {
				...links.A!,
				send: (to, ch, data, reliable) => {
					if (cut.on && ch === 1) return;
					links.A!.send(to, ch, data, reliable);
				},
			};
			const mk2 = (id: 'A' | 'B', link: MatchLink) =>
				new MatchSession({
					game: stickGame,
					link,
					isHost: id === 'A',
					hostId: 'A',
					peerIds: ['A', 'B'],
					owners,
					config: cfg('seed', 2),
				});
			const host = mk2('A', hostLink);
			const guest = mk2('B', links.B!);
			host.snapshot(() => ({ frame: 50, state: { tick: 50 } }));
			host.declareReady();
			guest.declareReady();

			cut.on = true;
			guest.requestPause(50);
			expect(host.pause?.ready).toBe(false);
			expect(guest.pause?.syncedAt).toBe(-1); // never heard which frame to hold

			cut.on = false;
			vi.advanceTimersByTime(PAUSE_SYNC_RETRY_MS + 100);
			expect(guest.pause?.syncedAt).toBe(50);
			expect(host.pause?.ready).toBe(true);
			expect(guest.pause?.ready).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it('an inherited host finishes the pause its predecessor never synced', () => {
		const { links, drop } = room(['A', 'B', 'C']);
		const ids = ['A', 'B', 'C'];
		const owners = seatOwners(ids, 0);
		const s = ids.map(
			(id) =>
				new MatchSession({
					game: stickGame,
					link: links[id]!,
					isHost: id === 'A',
					hostId: 'A',
					peerIds: ids,
					owners,
					config: cfg('seed', 3),
				})
		);
		for (const x of s) x.declareReady();
		s[1]!.snapshot(() => ({ frame: 50, state: { tick: 50 } }));
		drop('A'); // the host's machine is gone before anybody asks it for anything
		for (const x of s.slice(1)) x.dropPeer('A');

		s[1]!.requestPause(50);
		expect(s[1]!.pause?.ready).toBe(false); // step 3 has no author left

		// The transport picks B, and every machine adopts it — the guest first, so this is not a
		// test that only works because the successor happened to be told last.
		expect(s[2]!.migrateHost('B')).toBe(true);
		expect(s[1]!.migrateHost('B')).toBe(true);
		expect(s[1]!.pause?.ready).toBe(true);
		expect(s[2]!.pause?.ready).toBe(true);
		expect(s[2]!.pause?.syncedAt).toBe(50);
	});

	it('a silent host leaves a third peer no way to resume — the reason a game ends the match instead', () => {
		vi.useFakeTimers();
		try {
			const { links, drop } = room(['A', 'B', 'C']);
			const ids = ['A', 'B', 'C'];
			const owners = seatOwners(ids, 0);
			const s = ids.map(
				(id) =>
					new MatchSession({
						game: stickGame,
						link: links[id]!,
						isHost: id === 'A',
						hostId: 'A',
						peerIds: ids,
						owners,
						config: cfg('seed', 3),
					})
			);
			for (const x of s) x.declareReady();
			for (const x of s) x.snapshot(() => ({ frame: 50, state: { tick: 50 } }));

			const cLost: { id: string; wasHost: boolean }[] = [];
			s[2]!.onPeerLost((id, wasHost) => cLost.push({ id, wasHost }));

			s[1]!.requestPause(50); // B pauses — not the host
			drop('A'); // A's machine hangs, same as the earlier "silent machine" tests
			vi.advanceTimersByTime(PULSE_MS * 3 + 3000);
			expect(cLost).toEqual([{ id: 'A', wasHost: true }]);

			s[2]!.dropPeer('A'); // the one thing C is allowed to do about it
			expect(s[2]!.mayResume()).toBe(false); // …and it is still not enough
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('the match seed', () => {
	it('is the host’s, reaches every machine in `init`, and is never left to chance', () => {
		// The one field two peers may not each derive. `buildConst` quietly rolls a seed for a
		// config without one — correct for a local match, a silent desync for this one.
		const { mk } = pair();
		const host = mk('A', { ...cfg('', 2), seed: undefined });
		const guest = mk('B', cfg('guest-rolled-its-own', 2));
		let got: StickConfig | null = null;
		guest.onConfig((c) => (got = c));
		host.declareReady();

		const seed = host.config!.seed;
		expect(seed).toBeTruthy(); // stamped rather than sent empty
		expect(got!.seed).toBe(seed); // …and it is the host's, not the guest's own
	});
});

// The pulse — one reliable message every PULSE_MS that says both "these are the numbers" and
// "I am still here". See `matchSession.ts`'s pulse section for why those are one message.
describe('the pulse', () => {
	/** Two running sessions, with the host's frame under the test's control. */
	function running(hostFrame = 0) {
		const { mk, drop } = pair();
		const host = mk('A', cfg('seed', 2));
		const guest = mk('B', cfg('seed', 2));
		const at = { frame: hostFrame };
		host.snapshot(() => ({ frame: at.frame, state: { tick: at.frame } }));
		guest.snapshot(() => ({ frame: at.frame, state: { tick: at.frame } }));
		host.declareReady();
		guest.declareReady();
		return { host, guest, drop, at };
	}

	it('carries the tuning, and it lands on the frame the host named — not on arrival', () => {
		const { host, guest, at } = running(100);
		host.setTuning({ inputDelay: 6, rollbackFrames: 4 });
		// Both machines have been told; neither has moved yet, because the frame has not come.
		expect(host.inputDelay).toBe(INPUT_DELAY);
		expect(guest.inputDelay).toBe(INPUT_DELAY);

		// Both machines run frame `f`: sample, and put the packet on the wire.
		const step = (f: number) => {
			at.frame = f;
			for (const s of [host, guest]) {
				s.sendLocalInput(f, [ip(1), ip(0)]);
				s.flush();
			}
		};

		// A frame before the effective one changes nothing…
		step(150);
		expect(guest.inputDelay).toBe(INPUT_DELAY);
		// …and the effective one (100 + PULSE_LEAD) changes both numbers on both machines.
		step(160);
		expect(host.inputDelay).toBe(6);
		expect(guest.inputDelay).toBe(6);
		expect(guest.rollbackFrames).toBe(4);
		// And from there the sample really is scheduled six frames out, not three: frame 160's
		// sample is for 166, and 167 belongs to the frame after it.
		expect(guest.have(166)).toBe(true);
		expect(guest.have(167)).toBe(false);
		step(161);
		expect(guest.have(167)).toBe(true);
	});

	it('is the host’s alone — a guest cannot re-tune the match', () => {
		const { host, guest, at } = running(10);
		guest.setTuning({ inputDelay: 9 });
		at.frame = 200;
		host.sendLocalInput(200, [ip(0), ip(0)]);
		guest.sendLocalInput(200, [ip(0), ip(0)]);
		expect(host.inputDelay).toBe(INPUT_DELAY);
		expect(guest.inputDelay).toBe(INPUT_DELAY);
	});

	it('times a silent machine out — the frozen tab everybody used to wait for forever', () => {
		vi.useFakeTimers();
		try {
			const { host, guest, drop } = running();
			const lost: string[] = [];
			host.onPeerLost((id) => lost.push(id));
			// B's machine hangs: it is still connected, it simply stops running. No input, no
			// beats, and — this is the point — nothing that any input-based check could tell
			// apart from B waiting politely for A.
			drop('B');
			vi.advanceTimersByTime(PULSE_MS * 3 + 3000);
			expect(lost).toEqual(['B']);
			// And the match goes on: B's slot is no longer waited for.
			host.sendLocalInput(0, [ip(2), ip(0)]);
			expect(host.have(INPUT_DELAY)).toBe(true);
			expect(guest.stage).toBe('running'); // …while B, for its part, has heard nothing
		} finally {
			vi.useRealTimers();
		}
	});

	it('tells a guest its host is gone, which is the one ruling a guest makes for itself', () => {
		vi.useFakeTimers();
		try {
			const { guest, drop } = running();
			const lost: { id: string; wasHost: boolean }[] = [];
			guest.onPeerLost((id, wasHost) => lost.push({ id, wasHost }));
			drop('A');
			vi.advanceTimersByTime(PULSE_MS * 3 + 3000);
			expect(lost).toEqual([{ id: 'A', wasHost: true }]);
		} finally {
			vi.useRealTimers();
		}
	});
});

// The auto-tuner: a pure formula (tested against synthetic RTT/jitter, no match required) plus
// the wiring that samples RTT off the pulse/beat round trip and feeds the formula's answer
// through the same hysteresis-gated path a manual `setTuning` call would take.
describe('the auto-tuning formula', () => {
	it('sizes the delay to half the round trip, plus one frame of headroom, and leaves rollback at 0 while delay alone covers it', () => {
		// srtt 60ms → owd 30ms → 30/16.667 = 1.8 frames, ceil to 2, +1 headroom = 3 — comfortably
		// under the soft cap, so delay absorbs all of it.
		expect(autoTuning(60, 0)).toEqual({ delayFrame: 3, rollbackFrames: 0 });
	});

	it('never asks for less than one delay frame or a negative predict frame', () => {
		expect(autoTuning(0, 0)).toEqual({ delayFrame: 1, rollbackFrames: 0 });
	});

	it('only starts raising rollback once delay alone has climbed to its soft cap and the link still needs more', () => {
		// srtt 60ms, rttvar 20ms: needed = ceil((30 + 40)/16.667) + 1 = 6. The default ceiling (8)
		// gives delay a soft cap of floor(8*2/3) = 5, so delay takes 5 of the 6 and rollback picks
		// up the last 1 — delay is still the number that moved first and moved most.
		expect(autoTuning(60, 20)).toEqual({ delayFrame: 5, rollbackFrames: 1 });
	});

	it('splits the shared ceiling two-thirds to delay, one-third to rollback, once the link needs more than either has to give', () => {
		const { delayFrame, rollbackFrames } = autoTuning(5000, 5000, MAX_TUNING_FRAMES);
		expect(delayFrame).toBe(Math.floor((MAX_TUNING_FRAMES * 2) / 3));
		expect(rollbackFrames).toBe(MAX_TUNING_FRAMES - delayFrame);
		// Both maxed, and nothing left to tune — from here the match can only wait (`have()`).
		expect(delayFrame + rollbackFrames).toBe(MAX_TUNING_FRAMES);
	});

	it('accepts a different ceiling once `rollback` has one of its own, rather than hardcoding 8 twice', () => {
		const { delayFrame, rollbackFrames } = autoTuning(5000, 5000, 30);
		expect(delayFrame).toBe(20); // floor(30 * 2/3)
		expect(rollbackFrames).toBe(10);
	});
});

describe('the auto-tuner, wired into a running match', () => {
	function running() {
		const { links, step, drain } = deferredRoom(['A', 'B']);
		const owners = seatOwners(['A', 'B'], 0);
		const host = new MatchSession({
			game: stickGame,
			link: links.A!,
			isHost: true,
			hostId: 'A',
			peerIds: ['A', 'B'],
			owners,
			config: cfg('seed', 2),
		});
		const guest = new MatchSession({
			game: stickGame,
			link: links.B!,
			isHost: false,
			hostId: 'A',
			peerIds: ['A', 'B'],
			owners,
			config: cfg('seed', 2),
		});
		const at = { frame: 0 };
		host.snapshot(() => ({ frame: at.frame, state: { tick: at.frame } }));
		guest.snapshot(() => ({ frame: at.frame, state: { tick: at.frame } }));
		host.declareReady();
		drain();
		guest.declareReady();
		drain();
		return { host, guest, step, at };
	}

	it('is the host’s alone — a guest handing itself the tuner is refused, same as `setTuning`', () => {
		const { guest } = running();
		guest.setAutoTuning({ delay: true });
		expect(guest.autoDelay).toBe(false);
	});

	it('changes nothing before a single RTT sample exists — an auto-tuner with no data is not a reason to move', () => {
		vi.useFakeTimers();
		const cb = vi.fn();
		try {
			const { host, guest } = running();
			host.setAutoTuning({ delay: true, rollback: true });
			host.onTuning(cb);
			vi.advanceTimersByTime(PULSE_MS); // the first pulse — nobody has beaten yet
			expect(cb).toHaveBeenCalledWith(INPUT_DELAY, 0);
			expect(guest.inputDelay).toBe(INPUT_DELAY);
		} finally {
			vi.useRealTimers();
		}
	});

	it('holds through the first pulse it is wanted on and only moves once a slow peer keeps asking', () => {
		vi.useFakeTimers();
		let nowMs = 0;
		const perf = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
		const seen: number[] = [];
		try {
			const { host, step, at } = running();
			// Automatic by default: nobody has to ask for it.
			expect(host.autoDelay).toBe(true);
			expect(host.autoRollback).toBe(false);
			host.onTuning((d) => seen.push(d));

			// One full pulse/beat round trip, with the test — not the transport — deciding how
			// much time passed in between. A big, sustained jump (800 ms, held steady) is what
			// makes "the auto-tuner moves at all" and "it needs to be asked twice" both checkable
			// without pinning the test to the exact EWMA arithmetic step by step.
			const roundTrip = (rttMs: number) => {
				vi.advanceTimersByTime(PULSE_MS); // host's pulse timer fires `tick()` → publishes
				step(); // …queued delivery to the guest, who replies with a beat…
				nowMs += rttMs;
				step(); // …queued delivery of that beat back to the host, who times it.
				// Run the frame loop far enough past `PULSE_LEAD` that whatever this pulse just
				// published has actually taken effect — otherwise `inputDelay` never becomes the
				// baseline the *next* pulse's hysteresis compares against, same as a real match
				// where the frame loop (not this test) is what makes `applyPending` run.
				at.frame += 61;
				host.sendLocalInput(at.frame, [ip(0), ip(0)]);
			};

			for (let i = 0; i < 6; i++) roundTrip(800);

			// Never on the very first opportunity — the whole point of the hysteresis.
			expect(seen[0]).toBe(INPUT_DELAY);
			expect(seen[1]).toBe(INPUT_DELAY);
			// A link this much slower than the match started on is eventually reflected…
			expect(seen.at(-1)!).toBeGreaterThan(INPUT_DELAY);
			// …and with prediction off, the delay alone covers the link — past the two-thirds of the
			// ceiling it stops at when prediction is there to take the rest.
			expect(seen.at(-1)!).toBeGreaterThan(Math.floor(UI_MAX_TUNING_FRAMES * (2 / 3)));
			// …and never backslides while the measured link keeps getting slower.
			for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]!);
		} finally {
			perf.mockRestore();
			vi.useRealTimers();
		}
	});
});

// Step-frame mode and the state load — the developer controls. Both are the host's, both are
// replicated, and neither is the pause protocol: nothing is resynchronised, the machines are
// simply not handed frames to run.
describe('stepping and loading (dev)', () => {
	function running() {
		const { mk } = pair();
		const host = mk('A', cfg('seed', 2));
		const guest = mk('B', cfg('seed', 2));
		host.snapshot(() => ({ frame: 40, state: { tick: 40 } }));
		host.declareReady();
		guest.declareReady();
		return { host, guest };
	}

	it('turns stepping on for everybody, and hands out frames one at a time', () => {
		const { host, guest } = running();
		const hostSteps: number[] = [];
		const guestSteps: number[] = [];
		host.onStep((n) => hostSteps.push(n));
		guest.onStep((n) => guestSteps.push(n));

		host.requestStepMode(true);
		expect(host.stepMode).toBe(true);
		expect(guest.stepMode).toBe(true);

		host.requestStep(1);
		expect(hostSteps).toEqual([1]);
		expect(guestSteps).toEqual([1]);
	});

	it('refuses a guest’s hand on the frame counter', () => {
		const { host, guest } = running();
		guest.requestStepMode(true);
		guest.requestStep(1);
		expect(host.stepMode).toBe(false);
		expect(guest.stepMode).toBe(false);
	});

	it('F2 turns stepping on if it was off — one key, not two', () => {
		const { host, guest } = running();
		host.requestStep(1);
		expect(host.stepMode).toBe(true);
		expect(guest.stepMode).toBe(true);
	});

	it('publishes a loaded state to every machine and re-founds the input buffer under it', () => {
		const { host, guest } = running();
		const applied: { frame: number; state: unknown }[] = [];
		guest.onSync((frame, state) => applied.push({ frame, state }));

		host.publishLoad(500, { tick: 500, marker: 'edited by hand' });
		expect(applied).toEqual([{ frame: 500, state: { tick: 500, marker: 'edited by hand' } }]);
		// Same rule as a pause's sync: the first `inputDelay` frames after a jump are idle by
		// agreement, and the frame after them is the first one anybody has to send for.
		for (let f = 500; f < 500 + INPUT_DELAY; f++) {
			expect(host.have(f)).toBe(true);
			expect(guest.have(f)).toBe(true);
		}
		expect(host.have(500 + INPUT_DELAY)).toBe(false);
	});

	it('re-founds the buffer before telling a game screen to adopt a hard-jump state', () => {
		const { host, guest } = running();
		let rowsReadyDuringCallback = false;
		guest.onSync((frame) => {
			rowsReadyDuringCallback = guest.have(frame) && guest.have(frame + 1);
		});
		host.publishLoad(500, { tick: 500 });
		expect(rowsReadyDuringCallback).toBe(true);
	});

	it('lands the host on the very state it publishes, not only on its own timeline reset', () => {
		const { host, guest } = running();
		const resets: { frame: number; state: unknown }[] = [];
		host.onSync((frame, synced) => resets.push({ frame, state: synced }));
		guest.requestPause(97);
		// The state matters, and is not the formality it looks like: `snapshot` answers with the
		// newest *confirmed* frame, which under rollback is behind what the host is rendering. A
		// host that published a frame and carried on from a later one would be the one machine in
		// the match not standing where it just told everybody to stand.
		expect(resets).toEqual([{ frame: 40, state: { tick: 40 } }]);
	});
});

// The host's periodic checkpoint — the health check that used to be the illness.
//
// It names the frame the *host* was on when it sent it, which is essentially never the frame the
// receiver is holding when it lands, because the packet had to travel. Reading "I cannot compare
// that frame" as "I am out of sync" made every one of these request a recovery: a hard jump back
// onto a frame this machine had already left, whose input row it had already forgotten, from which
// it could never be handed another frame — both machines then waiting on each other for good, until
// a pause or an F4 load re-founded the timeline and let them out. So the compare waits for the
// frame, the same way the pulse's hash compare already does.
describe('periodic checkpoints', () => {
	/** A running pair, with the guest's frame — and therefore what it can answer for — in the
	 *  test's hand, exactly as `MatchRunner`'s `stateAt` puts it in the simulation's. */
	function running(guestFrame: number) {
		const { mk } = pair();
		const host = mk('A', cfg('seed', 2));
		const guest = mk('B', cfg('seed', 2));
		const at = { frame: guestFrame, state: (f: number) => ({ tick: f }) as unknown };
		host.declareReady();
		guest.declareReady();
		const recovered: { frame: number; reason: string }[] = [];
		const matched: number[] = [];
		guest.configureRecovery({
			stateAt: (frame) => (frame === at.frame ? at.state(frame) : undefined),
			recover: (checkpoint, reason) => {
				recovered.push({ frame: checkpoint.frame, reason });
				return false; // no rollback engine armed — the lockstep path, and a hard jump
			},
			prune: (frame) => matched.push(frame),
		});
		return { host, guest, at, recovered, matched };
	}

	it('does not demand a recovery merely because the frame it names has already gone by', () => {
		const { host, guest, recovered } = running(190);
		host.publishCheckpoint('periodic', 180, { tick: 180 });
		expect(recovered).toEqual([]);
		// …and the frame is dropped rather than held for ever: nothing retains it any more.
		guest.sendLocalInput(191, [ip(0), ip(0)]);
		expect(recovered).toEqual([]);
	});

	it('holds the compare until the frame arrives, then makes it', () => {
		const { host, guest, at, recovered, matched } = running(150);
		host.publishCheckpoint('periodic', 180, { tick: 180 });
		expect(matched).toEqual([]); // nothing to compare against yet

		at.frame = 180;
		guest.sendLocalInput(180, [ip(0), ip(0)]);
		expect(matched).toEqual([180]);
		expect(recovered).toEqual([]);
	});

	it('a real mismatch still recovers — and the input buffer goes with the jump', () => {
		const { host, guest, at, recovered } = running(150);
		host.publishCheckpoint('periodic', 180, { tick: 180 });

		at.frame = 180;
		at.state = () => ({ tick: 180, drifted: true });
		guest.sendLocalInput(180, [ip(0), ip(0)]);
		expect(recovered).toEqual([{ frame: 180, reason: 'recovery' }]);
		// The whole point. A hard jump the game could not replay lands on a frame whose input row
		// was long since forgotten; without re-founding, `have()` can never be satisfied again.
		for (let f = 180; f < 180 + INPUT_DELAY; f++) expect(guest.have(f)).toBe(true);
		expect(guest.have(180 + INPUT_DELAY)).toBe(false);
	});
});
