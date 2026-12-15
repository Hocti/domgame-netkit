import type { PeerId } from '../types';
import { decodeFast, encodeFast, type RtcSignal } from '../ws/protocol';

/**
 * The **fast lane**: one unreliable, unordered `RTCDataChannel` per peer, established over
 * whatever signalling the owner provides.
 *
 * This class deliberately knows nothing about rooms, lobbies or WebSockets. It is handed two
 * functions — "send this blob to that peer" and "here is a blob from that peer" — and in return
 * it reports, per peer, whether there is a direct path right now. Everything about *how* the
 * blobs travel belongs to the caller, which is what lets the same mesh sit under a WebSocket
 * relay today and under something else later.
 *
 * ## Failure is a normal outcome, not an error
 *
 * A significant fraction of real players sit behind a NAT no amount of STUN will punch through.
 * Without a TURN server those peers simply cannot have a direct path, and that is not a bug to
 * report — it is the case the relay fallback exists for. So every failure here (no answer, ICE
 * gave up, the channel closed mid-match) resolves to exactly one observable thing: the link goes
 * back to `'none'` and the caller sends over its slow lane instead. Nothing is thrown, and the
 * game is never told.
 *
 * ## Why the lower id offers
 *
 * Both peers learn about each other from the same room snapshot at the same moment, so both would
 * offer, and two crossed offers ("glare") is the classic way a mesh fails to come up at all.
 * Perfect negotiation solves it with rollback; a fixed rule solves it with one comparison. Since
 * peer ids are already unique and totally ordered, **the lower id offers and the higher id only
 * ever answers** — there is no state in which both sides are the offerer, so there is no glare to
 * recover from.
 *
 * ## Why the channel is negotiated
 *
 * `negotiated: true` means both ends create the channel locally against an agreed id, rather than
 * one end creating it and the other waiting for `ondatachannel`. One less asynchronous step, one
 * less race, and `channel.readyState` is meaningful on both sides from the start.
 */
export class RtcMesh {
	private readonly opts: Required<
		Pick<RtcMeshOpts, 'connectTimeoutMs' | 'retryMs' | 'maxRetries' | 'maxQueuedBytes' | 'disconnectGraceMs'>
	> &
		RtcMeshOpts;
	private readonly links = new Map<PeerId, Link>();
	private disposed = false;
	/** The network is back, possibly another one: what could not be reached before may be now. */
	private readonly onOnline = (): void => {
		for (const [id, link] of [...this.links]) if (link.state === 'none' && !link.pc) this.begin(id);
	};

	constructor(opts: RtcMeshOpts) {
		// Defaults last and read through `??`, not a spread of `opts` over them: a caller forwarding
		// its own optional settings passes `connectTimeoutMs: undefined`, and a spread would let that
		// undefined overwrite the default it was meant to leave alone.
		this.opts = {
			...opts,
			connectTimeoutMs: opts.connectTimeoutMs ?? 8_000,
			retryMs: opts.retryMs ?? 20_000,
			maxRetries: opts.maxRetries ?? 2,
			maxQueuedBytes: opts.maxQueuedBytes ?? 64 * 1024,
			disconnectGraceMs: opts.disconnectGraceMs ?? 4_000,
		};
		if (typeof addEventListener === 'function') addEventListener('online', this.onOnline);
	}

	/**
	 * True when this runtime can attempt WebRTC at all. Node and bun cannot (no `RTCPeerConnection`),
	 * which is not a degraded state — a headless client on the relay is a perfectly good client.
	 */
	static supported(factory?: RtcFactory): boolean {
		return factory !== undefined || typeof RTCPeerConnection !== 'undefined';
	}

	/**
	 * Reconcile the mesh against the room's membership: start connecting to anyone new, tear down
	 * anyone gone. Idempotent, so the caller can hand it every room snapshot without diffing first.
	 */
	setPeers(ids: readonly PeerId[]): void {
		if (this.disposed) return;
		const want = new Set(ids);
		for (const id of [...this.links.keys()]) if (!want.has(id)) this.drop(id, true);
		for (const id of want) if (!this.links.has(id)) this.begin(id);
	}

	/** `'rtc'` only once the channel is actually open — never optimistically. */
	linkOf(id: PeerId): RtcLink {
		return this.links.get(id)?.state ?? 'none';
	}

	connectionOf(id: PeerId): RTCPeerConnection | undefined {
		return this.links.get(id)?.pc;
	}

	/** Every peer currently reachable directly. */
	openPeers(): PeerId[] {
		return [...this.links.entries()].filter(([, l]) => l.state === 'rtc').map(([id]) => id);
	}

	/**
	 * Try to put `data` on the fast lane. **Returns false when it did not go**, which is the whole
	 * interface: the caller's answer to false is to send the same bytes down its slow lane, and it
	 * must not have to ask why.
	 */
	send(to: PeerId, ch: number, data: Uint8Array): boolean {
		const l = this.links.get(to);
		if (!l || l.state !== 'rtc' || !l.channel || l.channel.readyState !== 'open') return false;
		// A backed-up datachannel means the far end (or the path) cannot keep up. On an unreliable
		// lane the right answer is to drop the packet — the next frame carries the input again —
		// rather than queue it and deliver a growing pile of stale inputs once it drains.
		if (l.channel.bufferedAmount > this.opts.maxQueuedBytes) return false;
		try {
			l.channel.send(encodeFast(ch, data));
			return true;
		} catch {
			// A channel can close between the readyState check and the send. Treat it as a miss and
			// let the caller relay this packet; the close handler will re-mark the link.
			return false;
		}
	}

	/** Feed in a signalling blob that arrived for us. Unknown or malformed blobs are ignored. */
	onSignal(from: PeerId, sig: RtcSignal): void {
		if (this.disposed) return;
		void this.handleSignal(from, sig);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (typeof removeEventListener === 'function') removeEventListener('online', this.onOnline);
		for (const id of [...this.links.keys()]) this.drop(id, true);
	}

	//internals=====================================================================

	private isOfferer(peer: PeerId): boolean {
		return this.opts.selfId < peer;
	}

	private begin(peer: PeerId, attempt = 0): void {
		if (this.disposed) return;
		if (!RtcMesh.supported(this.opts.factory)) {
			// Record the peer so `setPeers` does not retry it every snapshot, but leave it at 'none'.
			this.links.set(peer, { state: 'none', attempt, pending: [] });
			return;
		}

		const pc = this.newConnection();
		const channel = pc.createDataChannel(CHANNEL_LABEL, {
			ordered: false,
			maxRetransmits: 0,
			negotiated: true,
			id: CHANNEL_ID,
		});
		channel.binaryType = 'arraybuffer';

		const link: Link = { state: 'connecting', pc, channel, attempt, pending: [] };
		this.links.set(peer, link);
		this.report(peer, 'connecting');

		channel.onopen = () => {
			if (this.links.get(peer) !== link) return;
			clearTimeout(link.timer);
			link.timer = undefined;
			link.state = 'rtc';
			link.openedAt = Date.now();
			this.report(peer, 'rtc');
		};
		// Both mean the same thing to us: the fast lane is gone, go back to the slow one.
		channel.onclose = () => this.lost(peer, link);
		channel.onerror = () => this.lost(peer, link);
		channel.onmessage = (e: MessageEvent) => {
			if (this.links.get(peer) !== link) return;
			const buf = e.data instanceof ArrayBuffer ? new Uint8Array(e.data) : null;
			const d = buf && decodeFast(buf);
			if (d) this.opts.onData(peer, d.ch, d.payload);
		};

		pc.onicecandidate = (e: RTCPeerConnectionIceEvent) => {
			if (this.links.get(peer) !== link || !e.candidate) return;
			this.opts.sendSignal(peer, { k: 'ice', cand: e.candidate.toJSON() });
		};
		pc.onconnectionstatechange = () => {
			if (this.links.get(peer) !== link) return;
			const state = pc.connectionState;
			if (state === 'failed' || state === 'closed') this.lost(peer, link);
			else if (state === 'disconnected' && link.state === 'rtc') {
				// The channel still says it is open, and everything put on it now may go nowhere. The
				// caller's slow lane carries on while ICE looks for the path again.
				link.state = 'connecting';
				link.timer = setTimeout(() => this.lost(peer, link), this.opts.disconnectGraceMs);
				this.report(peer, 'connecting');
			} else if (state === 'connected' && link.openedAt && link.state === 'connecting') {
				clearTimeout(link.timer);
				link.timer = undefined;
				link.state = 'rtc';
				this.report(peer, 'rtc');
			}
		};

		// The deadline is the honest part of this class. ICE can sit in `checking` for a very long
		// time before it admits defeat, and a match must not wait on it — after this, the peer is a
		// relay peer and the game plays on.
		link.timer = setTimeout(() => {
			if (this.links.get(peer) !== link || link.state === 'rtc') return;
			this.lost(peer, link);
		}, this.opts.connectTimeoutMs);
		(link.timer as { unref?: () => void }).unref?.();

		if (this.isOfferer(peer)) void this.offer(peer, link);
	}

	private newConnection(): RTCPeerConnection {
		const cfg: RTCConfiguration = { iceServers: this.opts.iceServers ? [...this.opts.iceServers] : [] };
		return this.opts.factory ? this.opts.factory(cfg) : new RTCPeerConnection(cfg);
	}

	private async offer(peer: PeerId, link: Link): Promise<void> {
		try {
			const offer = await link.pc!.createOffer();
			if (this.links.get(peer) !== link) return;
			await link.pc!.setLocalDescription(offer);
			if (this.links.get(peer) !== link) return;
			this.opts.sendSignal(peer, { k: 'offer', sdp: offer.sdp ?? '' });
		} catch {
			this.lost(peer, link);
		}
	}

	private async handleSignal(from: PeerId, sig: RtcSignal): Promise<void> {
		if (sig.k === 'bye') {
			const l = this.links.get(from);
			if (l) this.lost(from, l);
			return;
		}

		let link = this.links.get(from);
		// An offer may arrive before our own snapshot names the sender — the two travel by different
		// routes. Accept it: the room will confirm them a moment later, and refusing here would cost
		// the whole handshake for a race that resolves itself.
		//
		// A second offer is a new attempt by a peer that has already lost the connection this end
		// still believes in. It belongs to a connection of its own.
		if (sig.k === 'offer' && !this.isOfferer(from) && (!link?.pc || link.described)) {
			// Carry the attempt count over. Otherwise a peer we have already given up on twice gets a
			// fresh budget every time the far end re-offers, and two machines can keep restarting a
			// handshake that is never going to complete.
			if (link) this.teardown(link);
			this.begin(from, link?.attempt ?? 0);
			link = this.links.get(from);
		}
		if (!link?.pc) return;
		const pc = link.pc;

		try {
			if (sig.k === 'offer') {
				// The offerer is decided by id, so an offer arriving at the offerer is a stray from a
				// previous attempt. Answering it would install a description belonging to a dead
				// connection.
				if (this.isOfferer(from)) return;
				link.described = true;
				await pc.setRemoteDescription({ type: 'offer', sdp: sig.sdp });
				if (this.links.get(from) !== link) return;
				const answer = await pc.createAnswer();
				if (this.links.get(from) !== link) return;
				await pc.setLocalDescription(answer);
				if (this.links.get(from) !== link) return;
				this.opts.sendSignal(from, { k: 'answer', sdp: answer.sdp ?? '' });
				await this.flushPending(link);
			} else if (sig.k === 'answer') {
				if (!this.isOfferer(from) || pc.signalingState === 'stable') return;
				await pc.setRemoteDescription({ type: 'answer', sdp: sig.sdp });
				if (this.links.get(from) !== link) return;
				await this.flushPending(link);
			} else {
				// Candidates routinely overtake the description that must be in place before they can
				// be added. Holding them costs a few objects; dropping them costs the connection.
				if (!pc.remoteDescription) link.pending.push(sig.cand);
				else await pc.addIceCandidate(sig.cand).catch(() => {});
			}
		} catch {
			this.lost(from, link);
		}
	}

	private async flushPending(link: Link): Promise<void> {
		// One unusable candidate is normal; the connection lives or dies on the others.
		for (const c of link.pending.splice(0)) await link.pc?.addIceCandidate(c).catch(() => {});
	}

	/** The fast lane for this peer is gone. Fall back now, and maybe try again later. */
	private lost(peer: PeerId, link: Link): void {
		if (this.links.get(peer) !== link) return;
		// A path that worked for a while proves there is one, so losing it is worth trying again at
		// once and is no mark against the peer.
		const proven = link.openedAt !== undefined && Date.now() - link.openedAt >= PROVEN_MS;
		const attempt = proven ? -1 : link.attempt;
		this.teardown(link);
		this.links.set(peer, { state: 'none', attempt: Math.max(0, attempt), pending: [] });
		this.report(peer, 'none');

		if (this.disposed || attempt >= this.opts.maxRetries || this.opts.retryMs <= 0) return;
		// Spaced out on purpose: a peer that failed once usually fails for a structural reason (a
		// NAT that will not open), and hammering it burns CPU on both machines mid-match for a path
		// that is not going to appear.
		const t = setTimeout(
			() => {
				const cur = this.links.get(peer);
				if (!this.disposed && cur && cur.state === 'none' && !cur.pc) this.begin(peer, attempt + 1);
			},
			proven ? Math.min(REGAIN_MS, this.opts.retryMs) : this.opts.retryMs
		);
		(t as { unref?: () => void }).unref?.();
	}

	private drop(peer: PeerId, tellThem: boolean): void {
		const link = this.links.get(peer);
		if (!link) return;
		this.links.delete(peer);
		if (tellThem && link.pc) {
			// Best effort: it saves the far end from waiting out its own deadline on a peer that has
			// already gone. If the signalling path is down too, the deadline still covers us.
			try {
				this.opts.sendSignal(peer, { k: 'bye' });
			} catch {
				/* signalling is already gone; the deadline covers this */
			}
		}
		this.teardown(link);
	}

	private teardown(link: Link): void {
		clearTimeout(link.timer);
		link.timer = undefined;
		if (link.channel) {
			link.channel.onopen = link.channel.onclose = link.channel.onerror = link.channel.onmessage = null;
			try {
				link.channel.close();
			} catch {
				/* already gone */
			}
		}
		if (link.pc) {
			link.pc.onicecandidate = null;
			link.pc.onconnectionstatechange = null;
			try {
				link.pc.close();
			} catch {
				/* already gone */
			}
		}
		link.pc = undefined;
		link.channel = undefined;
		link.pending.length = 0;
	}

	private report(peer: PeerId, state: RtcLink): void {
		if (!this.disposed) this.opts.onLink(peer, state);
	}
}

/** Both ends agree on these, so a `negotiated` channel needs no `ondatachannel` handshake. */
const CHANNEL_LABEL = 'fast';
const CHANNEL_ID = 0;

/** How long a path has to have held to count as one that works between these two machines. */
const PROVEN_MS = 10_000;
/** How soon a path that worked is looked for again. */
const REGAIN_MS = 1_000;

/**
 * `'connecting'` is worth distinguishing from `'none'` for a diagnostics overlay: "still trying"
 * and "gave up, on the relay" look identical from the game's side and are very different to a
 * player wondering why their ping is what it is.
 */
export type RtcLink = 'none' | 'connecting' | 'rtc';

/** Injectable so the conformance suite can run a mesh in node, where WebRTC does not exist. */
export type RtcFactory = (cfg: RTCConfiguration) => RTCPeerConnection;

export type RtcMeshOpts = {
	/** Our own peer id — the mesh compares it against each peer's to decide who offers. */
	selfId: PeerId;
	iceServers?: readonly RTCIceServer[];
	/** How long one attempt may take before the peer is written off to the relay. Default 8 s. */
	connectTimeoutMs?: number;
	/** Wait before retrying a failed peer. `0` disables retrying. Default 20 s. */
	retryMs?: number;
	/** Attempts after the first. Default 2. */
	maxRetries?: number;
	/** Drop rather than queue once the channel is this far behind. Default 64 KiB. */
	maxQueuedBytes?: number;
	/**
	 * How long an open path may stay `disconnected` before it is rebuilt. Default 4 s. The relay
	 * carries its traffic from the first moment.
	 */
	disconnectGraceMs?: number;
	factory?: RtcFactory;

	/** Put this blob in front of `to`, by whatever means the owner has. */
	sendSignal(to: PeerId, sig: RtcSignal): void;
	onData(from: PeerId, ch: number, data: Uint8Array): void;
	onLink(id: PeerId, state: RtcLink): void;
};

type Link = {
	state: RtcLink;
	pc?: RTCPeerConnection;
	channel?: RTCDataChannel;
	timer?: ReturnType<typeof setTimeout>;
	/** ICE candidates that arrived before the description they belong to. */
	pending: RTCIceCandidateInit[];
	/** Which attempt this is, so a peer cannot retry forever. */
	attempt: number;
	/** When the channel opened, once it has. */
	openedAt?: number;
	/** The far end's offer is in: another one is another connection's. */
	described?: boolean;
};
