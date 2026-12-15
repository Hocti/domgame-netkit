import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { WsHandlers, WsLike } from '../src/hub/conn.ts';

/**
 * A minimal RFC 6455 server: handshake, frames, ping/pong, close. About a hundred lines, and
 * they buy something worth having — **the server has no dependencies at all**, so hosting it is
 * `node server/main.ts` (or `bun server/main.ts`) on a fresh machine with nothing installed.
 * That matters because the plan is for other people to run their own copy.
 *
 * Deliberately not implemented: extensions (permessage-deflate), because our payloads are a few
 * hundred bytes of already-dense binary and compressing them would cost more than it saves.
 */

/**
 * RFC 6455's magic string. Easy to mistype and impossible to notice by reading: a wrong one
 * still produces a plausible-looking base64 accept value, the handshake still "completes" on the
 * server, and only the client rejects it — with no useful error. {@link wsAccept} is exercised
 * against the RFC's own test vector in test/wsframe.test.ts for exactly that reason.
 */
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** `Sec-WebSocket-Accept` for a given `Sec-WebSocket-Key`. Exported so it can be tested. */
export function wsAccept(key: string): string {
	return createHash('sha1')
		.update(key + GUID)
		.digest('base64');
}

const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

/** Anything larger is a bug or an attack; either way the connection should not survive it. */
const MAX_MESSAGE = 2 * 1024 * 1024;

export class WsSocket implements WsLike {
	private buf: Buffer = Buffer.alloc(0);
	private fragments: Buffer[] = [];
	private fragmentOp = 0;
	private closed = false;
	private handlers: WsHandlers = {};

	private readonly socket: Duplex;

	// Note the plain field assignment rather than a TypeScript parameter property: node runs this
	// file with *strip-only* type removal, which rejects parameter properties outright. Every
	// file reachable from `server/main.ts` has to stay inside that subset, or the "download it
	// and run it, no install" promise breaks on node while still working under bun and vitest.
	private constructor(socket: Duplex) {
		this.socket = socket;
		socket.on('data', (chunk: Buffer) => this.onData(chunk));
		socket.on('error', () => this.destroy());
		socket.on('close', () => this.destroy());
	}

	/**
	 * Complete the HTTP upgrade and take over the socket. Returns null when the request is not a
	 * valid WebSocket handshake — the caller should answer 400 and move on.
	 */
	static accept(req: IncomingMessage, socket: Duplex, head: Buffer): WsSocket | null {
		const key = req.headers['sec-websocket-key'];
		if (typeof key !== 'string' || (req.headers.upgrade ?? '').toLowerCase() !== 'websocket') return null;

		const accept = wsAccept(key);
		socket.write(
			'HTTP/1.1 101 Switching Protocols\r\n' +
				'Upgrade: websocket\r\n' +
				'Connection: Upgrade\r\n' +
				`Sec-WebSocket-Accept: ${accept}\r\n\r\n`
		);
		// This is a latency simulator; Nagle would quietly add latency of its own on top of the
		// numbers being simulated. `Duplex` does not declare it, but the upgrade socket is a
		// net.Socket in both node and bun.
		(socket as Duplex & { setNoDelay?: (v: boolean) => void }).setNoDelay?.(true);

		const ws = new WsSocket(socket);
		if (head?.length) ws.onData(head);
		return ws;
	}

	on(h: WsHandlers): void {
		this.handlers = h;
	}

	sendText(s: string): void {
		this.send(OP_TEXT, Buffer.from(s, 'utf8'));
	}

	sendBinary(b: Uint8Array): void {
		this.send(OP_BINARY, Buffer.from(b.buffer, b.byteOffset, b.byteLength));
	}

	/** RFC 6455 ping. The reply comes back without the far end's JavaScript running — see `conn.ts`. */
	ping(): void {
		this.send(OP_PING, Buffer.alloc(0));
	}

	close(code = 1000): void {
		if (this.closed) return;
		const body = Buffer.alloc(2);
		body.writeUInt16BE(code, 0);
		this.send(OP_CLOSE, body);
		this.destroy();
	}

	/** Cut the socket without a close frame — how the control page simulates a crashed client. */
	destroy(): void {
		if (this.closed) return;
		this.closed = true;
		this.socket.destroy();
		this.handlers.close?.();
	}

	get isClosed(): boolean {
		return this.closed;
	}

	//framing=======================================================================

	private send(opcode: number, payload: Buffer): void {
		if (this.closed || !this.socket.writable) return;
		const len = payload.length;
		let header: Buffer<ArrayBuffer>;
		if (len < 126) {
			header = Buffer.alloc(2);
			header[1] = len;
		} else if (len < 65536) {
			header = Buffer.alloc(4);
			header[1] = 126;
			header.writeUInt16BE(len, 2);
		} else {
			header = Buffer.alloc(10);
			header[1] = 127;
			header.writeBigUInt64BE(BigInt(len), 2);
		}
		header[0] = 0x80 | opcode; // server frames are never fragmented and never masked
		this.socket.write(Buffer.concat([header, payload]));
	}

	private onData(chunk: Buffer): void {
		if (this.closed) return;
		this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
		// Loop rather than recurse: several small frames routinely arrive in one TCP read.
		while (!this.closed && this.readFrame()) {
			/* keep going */
		}
	}

	/** Consume one frame if a whole one is buffered. Returns false when more bytes are needed. */
	private readFrame(): boolean {
		const b = this.buf;
		if (b.length < 2) return false;

		const fin = (b[0]! & 0x80) !== 0;
		const opcode = b[0]! & 0x0f;
		const masked = (b[1]! & 0x80) !== 0;
		let len = b[1]! & 0x7f;
		let off = 2;

		if (len === 126) {
			if (b.length < 4) return false;
			len = b.readUInt16BE(2);
			off = 4;
		} else if (len === 127) {
			if (b.length < 10) return false;
			const big = b.readBigUInt64BE(2);
			if (big > BigInt(MAX_MESSAGE)) return this.fail(1009);
			len = Number(big);
			off = 10;
		}

		let mask: Buffer | undefined;
		if (masked) {
			if (b.length < off + 4) return false;
			mask = b.subarray(off, off + 4);
			off += 4;
		}
		if (b.length < off + len) return false;

		const payload = Buffer.from(b.subarray(off, off + len)); // copy: `this.buf` gets replaced
		if (mask) for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i & 3]!;
		this.buf = b.subarray(off + len);

		switch (opcode) {
			case OP_PING:
				this.send(OP_PONG, payload);
				return true;
			case OP_PONG:
				this.handlers.pong?.();
				return true;
			case OP_CLOSE:
				this.close(1000);
				return false;
			case OP_CONT:
			case OP_TEXT:
			case OP_BINARY: {
				if (opcode !== OP_CONT) {
					this.fragments = [];
					this.fragmentOp = opcode;
				}
				this.fragments.push(payload);
				const total = this.fragments.reduce((n, f) => n + f.length, 0);
				if (total > MAX_MESSAGE) return this.fail(1009);
				if (!fin) return true;

				const whole = this.fragments.length === 1 ? this.fragments[0]! : Buffer.concat(this.fragments);
				this.fragments = [];
				if (this.fragmentOp === OP_TEXT) this.handlers.text?.(whole.toString('utf8'));
				else this.handlers.binary?.(new Uint8Array(whole));
				return true;
			}
			default:
				return this.fail(1002); // reserved opcode
		}
	}

	private fail(code: number): false {
		this.close(code);
		return false;
	}
}
