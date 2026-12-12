import type { WsHandlers, WsLike } from '../src/hub/conn.ts';

/**
 * {@link WsLike} over bun's native WebSocket server. Bun handles the handshake and framing, so
 * this is only plumbing — the interesting code is in `wsframe.ts`, which has to do both by hand
 * for node.
 *
 * Typed structurally rather than against `bun-types`: the package must stay dependency-free, and
 * the surface used here is three methods wide.
 */
type BunSocket = {
	send(data: string | Uint8Array): number;
	ping?: (data?: string | Uint8Array) => number;
	close(code?: number, reason?: string): void;
	terminate?: () => void;
	readyState: number;
	data: unknown;
};

export class BunWs implements WsLike {
	private handlers: WsHandlers = {};
	private closed = false;
	private readonly ws: BunSocket;

	constructor(ws: BunSocket) {
		this.ws = ws;
	}

	on(h: WsHandlers): void {
		this.handlers = h;
	}

	sendText(s: string): void {
		if (!this.closed) this.ws.send(s);
	}

	sendBinary(b: Uint8Array): void {
		if (!this.closed) this.ws.send(b);
	}

	/** Only present on bun ≥ 1.1; without it the hub falls back to ordinary traffic (see `conn.ts`). */
	ping(): void {
		if (!this.closed) this.ws.ping?.();
	}

	close(code = 1000): void {
		if (this.closed) return;
		this.closed = true;
		this.ws.close(code);
		this.handlers.close?.();
	}

	destroy(): void {
		if (this.closed) return;
		this.closed = true;
		// `terminate` skips the close handshake, which is the point: a killed peer should look
		// like a yanked cable, not a polite goodbye.
		if (this.ws.terminate) this.ws.terminate();
		else this.ws.close(1006);
		this.handlers.close?.();
	}

	get isClosed(): boolean {
		return this.closed;
	}

	//called by the bun server callbacks=============================================

	_message(data: string | Uint8Array | ArrayBuffer): void {
		if (this.closed) return;
		if (typeof data === 'string') this.handlers.text?.(data);
		else this.handlers.binary?.(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
	}

	_pong(): void {
		if (!this.closed) this.handlers.pong?.();
	}

	_closed(): void {
		if (this.closed) return;
		this.closed = true;
		this.handlers.close?.();
	}
}
