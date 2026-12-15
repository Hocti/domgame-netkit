import type { RoomSnapshot } from '../rooms.ts';
import { NetError, type PeerId, type RoomDetail } from '../types.ts';
import type { HandoverMsg, RoomListing } from '../ws/protocol.ts';
import { newKey, readLine, writeLine } from './line.ts';
import { gathered, LOBBY_CHANNEL, type GuestLink } from './link.ts';

/** A member's open connection to the machine that is about to become the host. */
export type Way = {
	pc: RTCPeerConnection;
	channel: RTCDataChannel;
	/** What replaces this connection later; null when the next host holds no lines open. */
	key: string | null;
};

export type HandoverDeps = {
	selfId(): PeerId;
	room(): RoomDetail | null;
	signal(to: PeerId, m: HandoverMsg): void;
	guestLink(): GuestLink;
	connection(): RTCPeerConnection;
	release(pc: RTCPeerConnection): void;
	/** Next host: this member's line may be replaced under this key. */
	holdLine(link: GuestLink, key: string): void;
	/** This machine makes and holds lines that outlive a connection. */
	resumes(): boolean;
	gatherMs: number;
	connectMs: number;
	/** Host: everything the next host needs to carry the room on. */
	snapshot(): RoomSnapshot;
	/** Next host: run the room from here. `live` tells everyone else to come over. */
	takeOver(room: RoomSnapshot, links: Map<PeerId, GuestLink>, listing: RoomListing | null, live: () => void): void;
	/** Everyone else: the next host is running the room, over this connection. */
	move(way: Way): void;
};

/**
 * Handing a room whose server is the host's own page to another member.
 *
 * Nothing changes hands until it is known to work. The host names its successor, the successor
 * opens a connection to every other member through the room as it still is, and only when all of
 * them are open does the host send the room's contents and everyone move at once. A member the
 * successor cannot reach fails the handover while the old room is untouched.
 *
 * ```
 * host      → others     next       accept a connection from this member
 * host      → successor  prepare
 * successor ↔ others     offer / answer
 * successor → host       ready, or failed and who could not be reached
 * host      → successor  take       the room: data, members, password, bans, its place on the list
 * successor → others     live       come over
 * host      → all        cancel     at any point before `take`
 * ```
 *
 * A message is obeyed only from the one who may send it: the room's host, or the successor it named.
 */
export class Handover {
	private readonly deps: HandoverDeps;
	private successor: PeerId | null = null;
	private way: Way | null = null;
	private links = new Map<PeerId, GuestLink>();
	private readonly answers = new Map<PeerId, (sdp: string) => void>();
	private awaited: { step: 'ready' | 'live'; done: PromiseWithResolvers<void> } | null = null;
	/** Bumped by {@link reset}, so work started for a handover that was called off stops. */
	private turn = 0;

	constructor(deps: HandoverDeps) {
		this.deps = deps;
	}

	/** The host is in the middle of handing over: nobody new may come in. */
	get giving(): boolean {
		return this.awaited !== null;
	}

	/** Host: have `target` connect to everyone. Rejects with `peer_unreachable` and nothing changed. */
	async prepare(target: PeerId, listed: boolean): Promise<void> {
		const { deps } = this;
		const known = new Set(deps.room()!.members.map((m) => m.id));
		this.successor = target;
		for (const id of this.others()) if (id !== target) deps.signal(id, { step: 'next', id: target });
		deps.signal(target, { step: 'prepare', listed });
		try {
			await this.wait('ready', deps.connectMs + 2 * deps.gatherMs + MARGIN_MS);
			if (deps.room()?.members.some((m) => !known.has(m.id)))
				throw new NetError('transport', 'somebody joined in the meantime');
		} catch (err) {
			this.cancel();
			throw err;
		}
	}

	/** Host, after {@link prepare}: give the room away. Resolves once the successor runs it. */
	async commit(listing: RoomListing | null): Promise<void> {
		this.deps.signal(this.successor!, { step: 'take', room: this.deps.snapshot(), listing });
		try {
			await this.wait('live', TAKE_MS);
		} catch (err) {
			this.cancel();
			throw err;
		}
	}

	onSignal(from: PeerId, m: HandoverMsg): void {
		const fromHost = from === this.deps.room()?.hostId;
		const fromNext = from === this.successor;
		switch (m.step) {
			case 'next':
				if (!fromHost) return;
				this.reset();
				this.successor = m.id;
				return;
			case 'prepare':
				if (fromHost) void this.reachAll(from, m.listed);
				return;
			case 'offer':
				if (fromNext) void this.answer(from, m.sdp);
				return;
			case 'answer':
				return this.answers.get(from)?.(m.sdp);
			case 'ready':
				if (fromNext) this.settle('ready');
				return;
			case 'failed':
				if (fromNext)
					this.fail(new NetError('peer_unreachable', 'a player cannot be reached', { peer: m.peer }));
				return;
			case 'take': {
				if (!fromHost || !this.links.size) return;
				const { links } = this;
				const others = this.others();
				this.links = new Map();
				this.reset();
				this.deps.takeOver(m.room, links, m.listing, () => {
					// The old host last: it closes the old room once it has moved itself.
					for (const id of others) if (id !== from) this.deps.signal(id, { step: 'live' });
					this.deps.signal(from, { step: 'live' });
				});
				return;
			}
			case 'live': {
				const way = this.way;
				if (!fromNext || !way) return;
				this.way = null;
				this.deps.move(way);
				this.settle('live');
				this.reset();
				return;
			}
			case 'cancel':
				if (fromHost) this.reset();
		}
	}

	/** A member left the room: a handover to them is over. */
	onLeave(id: PeerId): void {
		if (id === this.successor) this.fail(new NetError('no_such_peer', 'they left the room', { peer: id }));
	}

	/** Forget the handover and let go of everything opened for it. */
	reset(): void {
		this.turn++;
		this.fail(new NetError('cancelled', 'called off'));
		this.successor = null;
		if (this.way) this.deps.release(this.way.pc);
		this.way = null;
		for (const link of this.links.values()) link.drop();
		this.links.clear();
		this.answers.clear();
	}

	private cancel(): void {
		for (const id of this.others()) this.deps.signal(id, { step: 'cancel' });
		this.reset();
	}

	private others(): PeerId[] {
		const self = this.deps.selfId();
		return (this.deps.room()?.members ?? []).map((m) => m.id).filter((id) => id !== self);
	}

	private wait(step: 'ready' | 'live', ms: number): Promise<void> {
		const done = Promise.withResolvers<void>();
		this.awaited = { step, done };
		const timer = setTimeout(() => done.reject(new NetError('no_answer', 'they did not answer')), ms);
		return done.promise.finally(() => {
			clearTimeout(timer);
			this.awaited = null;
		});
	}

	private settle(step: 'ready' | 'live'): void {
		if (this.awaited?.step === step) this.awaited.done.resolve();
	}

	private fail(err: NetError): void {
		this.awaited?.done.reject(err);
	}

	//the successor=================================================================

	private async reachAll(host: PeerId, listed: boolean): Promise<void> {
		this.reset();
		const turn = this.turn;
		const ids = this.others();
		const reached = await Promise.allSettled(ids.map((id) => this.reach(id, listed && this.deps.resumes())));
		if (turn !== this.turn) return;
		const here = new Set(this.others());
		const missed = ids.find((id, i) => reached[i]!.status === 'rejected' && here.has(id));
		if (missed) {
			this.reset();
			this.deps.signal(host, { step: 'failed', peer: missed });
			return;
		}
		this.deps.signal(host, { step: 'ready' });
	}

	private async reach(id: PeerId, resumes: boolean): Promise<void> {
		const link = this.deps.guestLink();
		this.links.set(id, link);
		const answer = new Promise<string>((resolve) => this.answers.set(id, resolve));
		await link.pc.setLocalDescription(await link.pc.createOffer());
		await gathered(link.pc, this.deps.gatherMs, true);
		link.expect();
		this.deps.signal(id, {
			step: 'offer',
			sdp: writeLine(link.pc.localDescription?.sdp ?? '', resumes ? { say: 'yes' } : null),
		});
		// `opened` cannot resolve before the answer is in; it is here for its rejection.
		const { sdp, line } = readLine(await Promise.race([answer, link.opened.then(() => '')]));
		if (resumes && line?.say === 'new') this.deps.holdLine(link, line.key);
		await link.pc.setRemoteDescription({ type: 'answer', sdp });
		await link.opened;
	}

	//everyone else=================================================================

	private async answer(from: PeerId, sdp: string): Promise<void> {
		const turn = this.turn;
		const pc = this.deps.connection();
		const channel = pc.createDataChannel('lobby', LOBBY_CHANNEL);
		if (this.way) this.deps.release(this.way.pc);
		const offer = readLine(sdp);
		const key = this.deps.resumes() && offer.line?.say === 'yes' ? newKey() : null;
		this.way = { pc, channel, key };
		try {
			await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
			await pc.setLocalDescription(await pc.createAnswer());
			await gathered(pc, this.deps.gatherMs, true);
			const answer = writeLine(pc.localDescription?.sdp ?? '', key ? { say: 'new', key } : null);
			if (turn === this.turn) this.deps.signal(from, { step: 'answer', sdp: answer });
		} catch {
			// The successor's own deadline reports it.
		}
	}
}

/** For the messages about connecting to travel, on top of connecting itself. */
const MARGIN_MS = 2_000;
/** How long a successor that is connected to everyone has to start running the room. */
const TAKE_MS = 10_000;
