import { Pipe } from './pipe.ts';

/** How long a channel may take to close in good order. */
const CLOSING_MS = 1000;

export type LineDeps = {
	/** How long a connection that cannot be replaced may be out of contact. */
	graceMs: number;
	/** The same for one that can. */
	resumeMs(): number;
	release(pc: RTCPeerConnection): void;
	/** Out of contact, or in contact again. */
	onContact(inContact: boolean): void;
	/** Over: the far end closed it, or was out of contact for too long. */
	onEnd(why?: 'timeout'): void;
};

/**
 * One player's connection to the hub, for longer than one `RTCPeerConnection` may last.
 *
 * A far end that leaves closes its connection, and that ends the line at once. A network that
 * fails closes nothing: the browser reports `disconnected` after about five seconds and `failed`
 * ten seconds later, with the channel still open. A line with a {@link key} outlives that for a
 * while, until the path works again or a replacement connection opens.
 */
export class Line {
	readonly pipe: Pipe;
	/** What a replacement has to present. Null: there can be none. */
	key: string | null = null;
	private readonly deps: LineDeps;
	private pc: RTCPeerConnection;
	private next: RTCPeerConnection | null = null;
	private deadline: ReturnType<typeof setTimeout> | undefined;
	private met: boolean;
	private ended = false;
	private silent = false;
	private readonly ending = new AbortController();

	constructor(pc: RTCPeerConnection, channel: RTCDataChannel, deps: LineDeps) {
		this.deps = deps;
		this.pc = pc;
		this.met = pc.connectionState === 'connected';
		this.pipe = new Pipe(channel);
		this.pipe.onLost = () => {
			// A far end that is already on the replacement lets go of this one.
			if (this.next && this.pipe.resumable) this.lose();
			else this.end();
		};
		this.watch();
	}

	get over(): boolean {
		return this.ended;
	}

	/** Over because the far end was out of contact for too long. */
	get timedOut(): boolean {
		return this.silent;
	}

	/** Aborted when the line is over. */
	get signal(): AbortSignal {
		return this.ending.signal;
	}

	get connection(): RTCPeerConnection {
		return this.pc;
	}

	get inContact(): boolean {
		return !this.ended && this.deadline === undefined;
	}

	holds(pc: RTCPeerConnection): boolean {
		return pc === this.pc || pc === this.next;
	}

	/** From here on this line can outlive its connection. Both ends have to have agreed. */
	allow(key: string): void {
		this.key = key;
		this.pipe.resumable = true;
	}

	/** A connection on its way to replacing this one. An earlier one that has not made it is dropped. */
	expect(pc: RTCPeerConnection): void {
		const before = this.next;
		this.next = pc;
		if (before) this.deps.release(before);
	}

	/** The replacement did not come up. */
	giveUp(pc: RTCPeerConnection): void {
		if (this.next !== pc) return;
		this.next = null;
		this.deps.release(pc);
	}

	/** The replacement is open: carry on over it. */
	take(pc: RTCPeerConnection, channel: RTCDataChannel): void {
		if (this.ended || this.next !== pc) return;
		const old = this.pc;
		this.pc = pc;
		this.next = null;
		this.watch();
		this.pipe.replace(channel);
		this.deps.release(old);
		this.regain();
	}

	end(why?: 'timeout'): void {
		if (this.ended) return;
		const { pc, next } = this;
		const release = (): void => this.deps.release(pc);
		const heard = this.inContact;
		this.ended = true;
		this.silent = why === 'timeout';
		clearTimeout(this.deadline);
		this.ending.abort();
		if (next) this.deps.release(next);
		// Closing the connection at once would cut off the last thing said over it.
		this.pipe.close(release);
		if (heard) setTimeout(release, CLOSING_MS);
		else release();
		this.deps.onEnd(why);
	}

	private watch(): void {
		const { pc } = this;
		pc.onconnectionstatechange = () => {
			const state = pc.connectionState;
			if (state === 'connected') {
				this.met = true;
				this.regain();
			} else if (state === 'disconnected') this.lose();
			else if (state === 'failed' && this.met && this.key) this.lose();
			else if (state === 'failed' || state === 'closed') this.end();
		};
	}

	private lose(): void {
		if (this.ended || this.deadline !== undefined) return;
		this.deadline = setTimeout(() => this.end('timeout'), this.key ? this.deps.resumeMs() : this.deps.graceMs);
		this.deps.onContact(false);
	}

	private regain(): void {
		if (this.deadline === undefined) return;
		clearTimeout(this.deadline);
		this.deadline = undefined;
		this.deps.onContact(true);
	}
}

//the key=========================================================================

/**
 * What the two ends of a connection say about replacing it, as one attribute of the session
 * description. Browsers skip attributes they do not know, and so does a server that passes the
 * description on.
 *
 * - `new <key>`: this player's line may be replaced by whoever presents this key.
 * - `again <key>`: this is the replacement.
 * - `yes`: the host holds lines open.
 */
const ATTRIBUTE = /^a=x-domgame-line:(new|again|yes)(?: ([0-9a-f]{32}))?\r?\n/m;

export type LineOffer = { say: 'new' | 'again'; key: string } | { say: 'yes' };

export function writeLine(sdp: string, offer: LineOffer | null): string {
	if (!offer) return sdp;
	const line = `a=x-domgame-line:${offer.say}${'key' in offer ? ` ${offer.key}` : ''}\r\n`;
	// Attributes of the whole session come before the first media section.
	const at = sdp.search(/^m=/m);
	return at < 0 ? sdp + line : sdp.slice(0, at) + line + sdp.slice(at);
}

/** The description without the attribute, and what the attribute said. */
export function readLine(sdp: string): { sdp: string; line: LineOffer | null } {
	const m = ATTRIBUTE.exec(sdp);
	if (!m) return { sdp, line: null };
	const say = m[1] as 'new' | 'again' | 'yes';
	const rest = sdp.replace(m[0], '');
	if (say === 'yes') return { sdp: rest, line: { say } };
	return { sdp: rest, line: m[2] ? { say, key: m[2] } : null };
}

export function newKey(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
