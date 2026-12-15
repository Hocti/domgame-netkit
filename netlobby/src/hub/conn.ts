/**
 * The only thing {@link ServerHub} needs from a socket. Two implementations sit behind it:
 *
 *  - {@link WsSocket} (`wsframe.ts`) — a hand-rolled RFC 6455 server over `node:http`'s upgrade
 *    event. Zero dependencies, which is what makes `node server/main.ts` work on a bare machine.
 *  - {@link BunWs} (`bunws.ts`) — a thin wrapper over bun's native WebSocket server.
 *
 * The second exists because bun's `node:http` compatibility does not flush raw writes on an
 * upgraded socket, so the hand-rolled path completes the handshake and then silently goes
 * nowhere. Rather than fight that, each runtime uses the path it is actually good at; the hub
 * above cannot tell the difference, and the conformance suite covers both by covering the hub.
 */
export type WsHandlers = {
	text?: (s: string) => void;
	binary?: (b: Uint8Array) => void;
	/** A pong frame came back — the far end is alive. See {@link WsLike.ping}. */
	pong?: () => void;
	/** `timeout`: it went silent, rather than being closed by the far end. */
	close?: (why?: 'timeout') => void;
};

export interface WsLike {
	on(h: WsHandlers): void;
	sendText(s: string): void;
	sendBinary(b: Uint8Array): void;
	/**
	 * Send a protocol-level ping frame, if this backend can.
	 *
	 * Worth having its own method rather than reusing the app-level `keepalive` message: RFC 6455
	 * pings are answered by the *client's own WebSocket implementation*, with no JavaScript
	 * involved. That is the whole value of it — a browser throttles a background tab's timers to
	 * roughly once a minute, so a keepalive the page has to send itself cannot be relied on to be
	 * prompt, while a pong is. It also answers from a tab that is busy, blocked or mid-GC, which is
	 * the state a hung client is actually in.
	 *
	 * Optional because a backend may not expose it; {@link ServerHub} falls back to counting
	 * ordinary traffic when it is absent.
	 */
	ping?(): void;
	close(code?: number): void;
	/** Cut the connection with no close frame — how the control page simulates a crashed client. */
	destroy(why?: 'timeout'): void;
	readonly isClosed: boolean;
}
