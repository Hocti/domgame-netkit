import type { WsHandlers, WsLike } from '../hub/conn.ts';
import type { LobbySocket } from '../ws/lobby.ts';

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

type Frame = { text: string } | { binary: Uint8Array<ArrayBuffer> };

function sendFramed(ch: RTCDataChannel, kind: typeof TEXT | typeof BINARY, body: Uint8Array): void {
	for (let at = 0; ; at += CHUNK) {
		const last = at + CHUNK >= body.length;
		const out = new Uint8Array(1 + Math.min(CHUNK, body.length - at));
		out[0] = last ? kind : MORE;
		out.set(body.subarray(at, at + CHUNK), 1);
		ch.send(out);
		if (last) return;
	}
}

function reader(deliver: (frame: Frame) => void): (data: unknown) => void {
	let parts: Uint8Array[] = [];
	return (data) => {
		if (!(data instanceof ArrayBuffer) || data.byteLength < 1) return;
		const bytes = new Uint8Array(data);
		parts.push(bytes.subarray(1));
		if (bytes[0] === MORE) return;
		const whole = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
		let at = 0;
		for (const p of parts) {
			whole.set(p, at);
			at += p.length;
		}
		parts = [];
		deliver(bytes[0] === TEXT ? { text: new TextDecoder().decode(whole) } : { binary: whole });
	};
}

/** The hub's end of a player's data channel. */
export function channelAsHubSocket(ch: RTCDataChannel): WsLike {
	let handlers: WsHandlers = {};
	let closed = false;
	const shut = (): void => {
		if (closed) return;
		closed = true;
		try {
			ch.close();
		} catch {
			/* already gone */
		}
		handlers.close?.();
	};
	ch.binaryType = 'arraybuffer';
	const read = reader((f) => ('text' in f ? handlers.text?.(f.text) : handlers.binary?.(f.binary)));
	ch.onmessage = (e) => read(e.data);
	ch.onclose = shut;
	ch.onerror = shut;
	const send = (kind: typeof TEXT | typeof BINARY, body: Uint8Array): void => {
		if (closed || ch.readyState !== 'open') return;
		try {
			sendFramed(ch, kind, body);
		} catch {
			shut();
		}
	};
	return {
		on: (h) => {
			handlers = h;
		},
		sendText: (s) => send(TEXT, new TextEncoder().encode(s)),
		sendBinary: (b) => send(BINARY, b),
		close: shut,
		destroy: shut,
		get isClosed() {
			return closed;
		},
	};
}

/** A player's end of the data channel to the hub. The channel must already be open. */
export function channelAsLobbySocket(ch: RTCDataChannel): LobbySocket {
	let closed = false;
	const socket: LobbySocket = {
		binaryType: 'arraybuffer',
		get readyState() {
			return !closed && ch.readyState === 'open' ? 1 : 3;
		},
		onopen: null,
		onerror: null,
		onclose: null,
		onmessage: null,
		send(data) {
			if (closed || ch.readyState !== 'open') return;
			try {
				if (typeof data === 'string') sendFramed(ch, TEXT, new TextEncoder().encode(data));
				else sendFramed(ch, BINARY, data);
			} catch {
				shut();
			}
		},
		close: () => shut(),
	};
	const shut = (): void => {
		if (closed) return;
		closed = true;
		try {
			ch.close();
		} catch {
			/* already gone */
		}
		socket.onclose?.({ code: 1006 });
	};
	ch.binaryType = 'arraybuffer';
	const read = reader((f) => socket.onmessage?.({ data: 'text' in f ? f.text : f.binary.buffer }));
	ch.onmessage = (e) => read(e.data);
	ch.onclose = shut;
	ch.onerror = shut;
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
