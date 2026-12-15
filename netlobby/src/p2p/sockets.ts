import type { WsHandlers, WsLike } from '../hub/conn.ts';
import type { LobbySocket } from '../ws/lobby.ts';
import { Pipe } from './pipe.ts';

/** The hub's end of a player's data channel. */
export function channelAsHubSocket(ch: RTCDataChannel): WsLike {
	const pipe = new Pipe(ch);
	const socket = pipeAsHubSocket(pipe, () => pipe.close());
	pipe.onLost = () => socket.destroy();
	return socket;
}

/** A player's end of the data channel to the hub. The channel must already be open. */
export function channelAsLobbySocket(ch: RTCDataChannel): LobbySocket {
	const pipe = new Pipe(ch);
	const socket = pipeAsLobbySocket(pipe, () => pipe.close());
	pipe.onLost = () => socket.close();
	return socket;
}

/** `end` closes the pipe. Whoever made the pipe closes the socket when it is lost. */
export function pipeAsHubSocket(pipe: Pipe, end: () => void): WsLike {
	let handlers: WsHandlers = {};
	let closed = false;
	const shut = (why?: 'timeout'): void => {
		if (closed) return;
		closed = true;
		end();
		handlers.close?.(why);
	};
	pipe.onText = (s) => handlers.text?.(s);
	pipe.onBinary = (b) => handlers.binary?.(b);
	return {
		on: (h) => {
			handlers = h;
		},
		sendText: (s) => pipe.sendText(s),
		sendBinary: (b) => pipe.sendBinary(b),
		close: () => shut(),
		destroy: shut,
		get isClosed() {
			return closed;
		},
	};
}

/** See {@link pipeAsHubSocket}. */
export function pipeAsLobbySocket(pipe: Pipe, end: () => void): LobbySocket {
	let closed = false;
	const socket: LobbySocket = {
		binaryType: 'arraybuffer',
		get readyState() {
			return pipe.open ? 1 : 3;
		},
		onopen: null,
		onerror: null,
		onclose: null,
		onmessage: null,
		send: (data) => (typeof data === 'string' ? pipe.sendText(data) : pipe.sendBinary(data)),
		close() {
			if (closed) return;
			closed = true;
			end();
			socket.onclose?.({ code: 1006 });
		},
	};
	pipe.onText = (data) => socket.onmessage?.({ data });
	pipe.onBinary = (bytes) => socket.onmessage?.({ data: bytes.buffer });
	queueMicrotask(() => socket.onopen?.());
	return socket;
}

/** Both ends of a connection that never leaves the page: the host's own seat at its hub. */
export function socketPair(): { client: LobbySocket; server: WsLike } {
	let handlers: WsHandlers = {};
	let closed = false;
	const shut = (): void => {
		if (closed) return;
		closed = true;
		queueMicrotask(() => {
			handlers.close?.();
			client.onclose?.({ code: 1000 });
		});
	};
	const client: LobbySocket = {
		binaryType: 'arraybuffer',
		get readyState() {
			return closed ? 3 : 1;
		},
		onopen: null,
		onerror: null,
		onclose: null,
		onmessage: null,
		send(data) {
			if (closed) return;
			const copy = typeof data === 'string' ? data : data.slice();
			queueMicrotask(() => {
				if (closed) return;
				if (typeof copy === 'string') handlers.text?.(copy);
				else handlers.binary?.(copy);
			});
		},
		close: shut,
	};
	const toClient = (data: string | ArrayBuffer): void => {
		if (closed) return;
		queueMicrotask(() => {
			if (!closed) client.onmessage?.({ data });
		});
	};
	const server: WsLike = {
		on: (h) => {
			handlers = h;
		},
		sendText: (s) => toClient(s),
		sendBinary: (b) => toClient(b.slice().buffer),
		close: shut,
		destroy: shut,
		get isClosed() {
			return closed;
		},
	};
	queueMicrotask(() => client.onopen?.());
	return { client, server };
}
