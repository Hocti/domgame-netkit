/**
 * A WebRTC stand-in, so the hybrid transport can be held to the same conformance suite as every
 * other adapter — headless, in node, in CI, with no browser and no STUN server.
 *
 * It implements only what {@link RtcMesh} actually touches, which is a small enough surface to be
 * worth being honest about: `createDataChannel` with `negotiated: true`, offer/answer, the three
 * state fields the mesh reads, and a datachannel that carries `ArrayBuffer`s. There is no ICE —
 * the handshake here completes on the descriptions alone, so nothing depends on candidate timing.
 *
 * What it is *for* is the two behaviours a real network has and a happy-path mock does not:
 *
 *  - {@link FakeRtcWorld.block} — this pair will never connect, no matter how long they wait.
 *    That is the symmetric-NAT case, and it is the one that has to end in the relay fallback
 *    rather than in a hung match.
 *  - {@link FakeRtcWorld.cut} — an open channel dies mid-session. The lane must go back to the
 *    relay without the game above noticing anything but a change in latency.
 */
import type { RtcFactory } from '../src/rtc/mesh';

export class FakeRtcWorld {
	/** Every packet that took a direct channel — the proof that traffic bypassed the server. */
	direct = 0;

	private readonly pcs = new Map<string, FakePc>();
	private readonly blocked = new Set<string>();
	private next = 1;

	/**
	 * A factory for one machine. Owner labels exist only so a test can say "these two can never
	 * reach each other" — the mesh itself never sees them.
	 */
	factoryFor(owner: string): RtcFactory {
		return (config) => {
			const pc = new FakePc(this, owner, `fake${this.next++}`, config);
			this.pcs.set(pc.key, pc);
			return pc as unknown as RTCPeerConnection;
		};
	}

	/** These two machines can never establish a direct path. Both directions, like a real NAT. */
	block(a: string, b: string): void {
		this.blocked.add(pair(a, b));
	}

	unblock(a: string, b: string): void {
		this.blocked.delete(pair(a, b));
	}

	/** Break every open channel between these two, as a route flap or a sleeping laptop would. */
	cut(a: string, b: string): void {
		this.block(a, b);
		for (const pc of this.pcs.values()) {
			if (!pc.other) continue;
			if (pair(pc.owner, pc.other.owner) === pair(a, b)) pc.fail();
		}
	}

	/**
	 * The pair stops hearing each other without either end closing: a cable pulled, a tab killed.
	 * Connections they make from here on work.
	 */
	stall(a: string, b: string): void {
		this.turn(a, b, 'connected', 'disconnected');
	}

	/** The stalled connections carry on, and what a reliable channel was given meanwhile arrives. */
	heal(a: string, b: string): void {
		this.turn(a, b, 'disconnected', 'connected');
	}

	private turn(a: string, b: string, from: RTCPeerConnectionState, to: RTCPeerConnectionState): void {
		const all = [...this.pcs.values()].filter(
			(pc) => pc.other && pair(pc.owner, pc.other.owner) === pair(a, b) && pc.connectionState === from
		);
		for (const pc of all) pc.connectionState = to;
		for (const pc of all) {
			pc.onconnectionstatechange?.();
			if (to === 'connected') pc.channel?._flush();
		}
	}

	/** Peer connections still alive, so a test can assert the mesh really does clean up after itself. */
	liveConnections(): number {
		return [...this.pcs.values()].filter((p) => p.connectionState !== 'closed').length;
	}

	_get(key: string): FakePc | undefined {
		return this.pcs.get(key);
	}

	_allowed(a: string, b: string): boolean {
		return !this.blocked.has(pair(a, b));
	}
}

const pair = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** A `setTimeout(0)` stands in for "a network round trip, but instantly" — enough to keep every
 *  callback asynchronous, which is where ordering bugs in the mesh would hide. */
const soon = (fn: () => void): void => {
	const t = setTimeout(fn, 0);
	(t as { unref?: () => void }).unref?.();
};

/** A description with the lines an invite is made of; the ufrag says which fake it came from. */
const describe = (key: string, setup: string): string =>
	[
		'v=0',
		`a=ice-ufrag:${key}`,
		'a=ice-pwd:abcdefghijklmnopqrstuv',
		`a=fingerprint:sha-256 ${Array(32).fill('AB').join(':')}`,
		`a=setup:${setup}`,
		'a=candidate:1 1 udp 2113937151 192.168.1.20 50000 typ host',
		'',
	].join('\r\n');

class FakePc {
	readonly key: string;
	readonly owner: string;
	other: FakePc | null = null;

	signalingState: RTCSignalingState = 'stable';
	/** Nothing to gather: a fake description is complete the moment it exists. */
	iceGatheringState: RTCIceGatheringState = 'complete';
	connectionState: RTCPeerConnectionState = 'new';
	remoteDescription: { type: string; sdp: string } | null = null;
	localDescription: { type: string; sdp: string } | null = null;

	onicecandidate: ((e: RTCPeerConnectionIceEvent) => void) | null = null;
	onconnectionstatechange: (() => void) | null = null;

	channel: FakeChannel | null = null;

	private readonly world: FakeRtcWorld;
	private readonly config: RTCConfiguration;

	constructor(world: FakeRtcWorld, owner: string, key: string, config: RTCConfiguration = {}) {
		this.world = world;
		this.owner = owner;
		this.key = key;
		this.config = config;
	}

	getConfiguration(): RTCConfiguration {
		return this.config;
	}

	createDataChannel(label: string, init: RTCDataChannelInit = {}): FakeChannel {
		this.channel = new FakeChannel(this.world, this, label, init.maxRetransmits === undefined);
		return this.channel;
	}

	createOffer(): Promise<{ type: string; sdp: string }> {
		return Promise.resolve({ type: 'offer', sdp: describe(this.key, 'actpass') });
	}

	createAnswer(): Promise<{ type: string; sdp: string }> {
		return Promise.resolve({ type: 'answer', sdp: describe(this.key, 'active') });
	}

	setLocalDescription(d: { type: string; sdp: string }): Promise<void> {
		this.localDescription = d;
		if (d.type === 'offer') this.signalingState = 'have-local-offer';
		if (d.type === 'answer') this.signalingState = 'stable';
		return Promise.resolve();
	}

	setRemoteDescription(d: { type: string; sdp: string }): Promise<void> {
		this.remoteDescription = d;
		const peer = this.world._get(/a=ice-ufrag:(\S+)/.exec(d.sdp)?.[1] ?? '');
		if (peer) {
			this.other = peer;
			peer.other = this;
		}
		if (d.type === 'offer') this.signalingState = 'have-remote-offer';
		// The offerer learning the answer is the last step of the handshake on both sides, so this
		// is where the pair either comes up or is quietly never going to.
		if (d.type === 'answer') {
			this.signalingState = 'stable';
			if (peer) soon(() => this.settle(peer));
		}
		return Promise.resolve();
	}

	addIceCandidate(): Promise<void> {
		return Promise.resolve();
	}

	/** A blocked pair does nothing at all — no failure event, no answer, just silence, which is
	 *  precisely what makes the mesh's own deadline the thing under test. */
	private settle(peer: FakePc): void {
		if (this.connectionState === 'closed' || peer.connectionState === 'closed') return;
		if (!this.world._allowed(this.owner, peer.owner)) return;
		for (const pc of [this, peer]) {
			pc.connectionState = 'connected';
			pc.onconnectionstatechange?.();
			pc.channel?._open();
		}
	}

	fail(): void {
		if (this.connectionState === 'closed') return;
		this.connectionState = 'failed';
		this.onconnectionstatechange?.();
		this.channel?._close();
		this.other?.fail();
	}

	close(): void {
		const heard = this.connectionState !== 'disconnected';
		this.connectionState = 'closed';
		this.channel?._close();
		// The far end learns of it, as it does from a real connection's teardown.
		if (heard) soon(() => this.other?.channel?._close());
	}
}

class FakeChannel {
	readyState: RTCDataChannelState = 'connecting';
	binaryType = 'blob';
	bufferedAmount = 0;

	onopen: (() => void) | null = null;
	onclose: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onmessage: ((e: MessageEvent) => void) | null = null;

	readonly label: string;
	private readonly world: FakeRtcWorld;
	private readonly pc: FakePc;
	private readonly reliable: boolean;
	private readonly held: ArrayBuffer[] = [];

	constructor(world: FakeRtcWorld, pc: FakePc, label: string, reliable: boolean) {
		this.reliable = reliable;
		this.world = world;
		this.pc = pc;
		this.label = label;
	}

	send(data: Uint8Array): void {
		if (this.readyState !== 'open') throw new Error('channel is not open');
		const far = this.pc.other?.channel;
		if (!far || far.readyState !== 'open') return;
		// A copy, and asynchronous: a channel that delivered synchronously into the sender's own
		// stack would hide every re-entrancy bug this suite exists to catch.
		const buf = data.slice().buffer as ArrayBuffer;
		if (this.pc.connectionState === 'disconnected') {
			if (this.reliable) this.held.push(buf);
			return;
		}
		this.world.direct++;
		soon(() => far.onmessage?.({ data: buf } as MessageEvent));
	}

	_flush(): void {
		for (const buf of this.held.splice(0)) this.send(new Uint8Array(buf));
	}

	close(): void {
		this._close();
		if (this.pc.connectionState !== 'disconnected') soon(() => this.pc.other?.channel?._close());
	}

	_open(): void {
		if (this.readyState !== 'connecting') return;
		this.readyState = 'open';
		this.onopen?.();
	}

	_close(): void {
		if (this.readyState === 'closed') return;
		this.readyState = 'closed';
		this.onclose?.();
	}
}
