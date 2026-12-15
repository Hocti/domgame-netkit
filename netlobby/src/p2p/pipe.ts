/**
 * A data channel carries one message of a few hundred kilobytes at most, and a checkpoint can be
 * larger. Everything therefore travels as binary frames of at most {@link CHUNK} bytes behind a
 * one-byte tag, and the far end puts a split message back together. The channel is ordered and
 * reliable, so the pieces of one message arrive in a row.
 */
const CHUNK = 48 * 1024;
const TEXT = 0;
const BINARY = 1;
const MORE = 2;
/** `[tag][u32 messages received]`. The far end may forget that many. Resumable pipes only. */
const ACK = 3;
/** The same, and the first thing said on a replacement channel: go on from here. */
const RESUME = 4;

/** Far above anything the lobby sends. A far end that never finishes a message is cut off. */
const MAX_MESSAGE = 8 * 1024 * 1024;
/** How much unacknowledged traffic is kept to send again. Beyond it the oldest is forgotten. */
const MAX_KEPT = 4 * 1024 * 1024;
const ACK_EVERY = 32;
const ACK_BYTES = 256 * 1024;

type Kind = typeof TEXT | typeof BINARY;

/**
 * Whole messages over a data channel, and, when both ends agreed on it ({@link resumable}), over
 * the channel that replaces it: each end counts what it received, so after {@link replace} every
 * message sent before, during and after the change arrives once and in order.
 */
export class Pipe {
	/** Both ends count and acknowledge. Settled before anything is sent. */
	resumable = false;
	onText: (text: string) => void = () => {};
	onBinary: (bytes: Uint8Array<ArrayBuffer>) => void = () => {};
	/** The channel closed or broke. Not called for {@link close}. */
	onLost: () => void = () => {};

	private channel!: RTCDataChannel;
	private closed = false;
	/** False on a replacement channel until the far end has said where to go on from. */
	private live = true;
	private parts: Uint8Array[] = [];
	private size = 0;
	private received = 0;
	private acked = 0;
	private unackedBytes = 0;
	/** Messages sent and not known to have arrived; `kept[0]` is number `forgotten`. */
	private readonly kept: { kind: Kind; body: Uint8Array }[] = [];
	private keptBytes = 0;
	private forgotten = 0;

	constructor(channel: RTCDataChannel) {
		this.use(channel);
	}

	get open(): boolean {
		return !this.closed && (this.resumable || this.channel.readyState === 'open');
	}

	sendText(text: string): void {
		this.send(TEXT, new TextEncoder().encode(text));
	}

	sendBinary(bytes: Uint8Array): void {
		this.send(BINARY, bytes);
	}

	/** Go on over this channel, which has just opened. The one before it is let go of unread. */
	replace(channel: RTCDataChannel): void {
		this.unhook();
		this.use(channel);
		this.live = false;
		this.count(RESUME);
	}

	/** What was sent still goes out; `then` is called when the channel has closed. */
	close(then: () => void = () => {}): void {
		if (this.closed) return;
		this.closed = true;
		this.unhook();
		this.kept.length = 0;
		if (this.channel.readyState === 'closed') return then();
		this.channel.onclose = then;
		this.channel.close();
	}

	private use(channel: RTCDataChannel): void {
		this.channel = channel;
		this.parts = [];
		this.size = 0;
		channel.binaryType = 'arraybuffer';
		channel.onmessage = (e) => this.read(e.data);
		channel.onclose = channel.onerror = () => this.onLost();
	}

	private unhook(): void {
		this.channel.onmessage = this.channel.onclose = this.channel.onerror = null;
	}

	private send(kind: Kind, body: Uint8Array): void {
		if (this.closed) return;
		if (this.resumable) {
			this.kept.push({ kind, body });
			this.keptBytes += body.length;
			while (this.keptBytes > MAX_KEPT) this.forget();
		}
		if (this.live) this.put(kind, body);
	}

	private put(kind: Kind, body: Uint8Array): void {
		for (let at = 0; ; at += CHUNK) {
			const last = at + CHUNK >= body.length;
			const out = new Uint8Array(1 + Math.min(CHUNK, body.length - at));
			out[0] = last ? kind : MORE;
			out.set(body.subarray(at, at + CHUNK), 1);
			if (!this.write(out) || last) return;
		}
	}

	private write(frame: Uint8Array<ArrayBuffer>): boolean {
		if (this.channel.readyState !== 'open') return false;
		try {
			this.channel.send(frame);
			return true;
		} catch {
			// Half a message may be out: nothing that follows on this channel would make sense.
			this.live = false;
			this.onLost();
			return false;
		}
	}

	private count(tag: typeof ACK | typeof RESUME): void {
		this.acked = this.received;
		this.unackedBytes = 0;
		const frame = new Uint8Array(5);
		frame[0] = tag;
		new DataView(frame.buffer).setUint32(1, this.received);
		this.write(frame);
	}

	private read(data: unknown): void {
		if (!(data instanceof ArrayBuffer) || data.byteLength < 1) return;
		const bytes = new Uint8Array(data);
		const tag = bytes[0]!;
		if (tag === ACK || tag === RESUME) {
			if (this.resumable && bytes.length === 5) this.heard(tag, new DataView(data).getUint32(1));
			return;
		}
		if (tag > MORE) return;
		this.parts.push(bytes.subarray(1));
		this.size += bytes.length - 1;
		if (this.size > MAX_MESSAGE) return this.onLost();
		if (tag === MORE) return;

		const whole = new Uint8Array(this.size);
		let at = 0;
		for (const p of this.parts) {
			whole.set(p, at);
			at += p.length;
		}
		this.parts = [];
		this.size = 0;
		if (this.resumable) {
			this.received++;
			this.unackedBytes += whole.length;
			if (this.received - this.acked >= ACK_EVERY || this.unackedBytes >= ACK_BYTES) this.count(ACK);
		}
		if (tag === TEXT) this.onText(new TextDecoder().decode(whole));
		else this.onBinary(whole);
	}

	private heard(tag: typeof ACK | typeof RESUME, arrived: number): void {
		if (arrived > this.forgotten + this.kept.length) return;
		if (tag === RESUME && arrived < this.forgotten) {
			this.resumable = false;
			return this.onLost();
		}
		while (this.forgotten < arrived) this.forget();
		if (tag === ACK) return;
		this.live = true;
		for (const { kind, body } of this.kept) this.put(kind, body);
	}

	private forget(): void {
		this.keptBytes -= this.kept.shift()!.body.length;
		this.forgotten++;
	}
}
