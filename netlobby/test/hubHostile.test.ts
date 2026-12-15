import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServerHub } from '../src/hub/hub';
import type { WsHandlers, WsLike } from '../src/hub/conn';
import { PROTOCOL_VERSION } from '../src/ws/protocol';

/** A socket that records what the hub sends and lets the test speak as the client. */
function fakeSocket(): { ws: WsLike; say: (msg: unknown) => void; sent: unknown[] } {
	let handlers: WsHandlers = {};
	const sent: unknown[] = [];
	const ws: WsLike = {
		on: (h: WsHandlers) => {
			handlers = h;
		},
		sendText: (s: string) => {
			sent.push(JSON.parse(s));
		},
		sendBinary: () => {},
		close: () => {},
		destroy: () => {},
		isClosed: false,
	};
	return { ws, sent, say: (msg) => handlers.text?.(JSON.stringify(msg)) };
}

describe('ServerHub — hostile input', () => {
	const hubs: ServerHub[] = [];
	afterEach(() => {
		for (const h of hubs.splice(0)) h.close();
		vi.restoreAllMocks();
	});

	it('survives a hello whose fields have the wrong types, and admits it with safe defaults', () => {
		const hub = new ServerHub();
		hubs.push(hub);
		const { ws, say, sent } = fakeSocket();
		hub.attach(ws, 'test');
		expect(() =>
			say({ t: 'hello', v: PROTOCOL_VERSION, name: { evil: true }, friends: 5, avatarUrl: 7 })
		).not.toThrow();
		expect(sent).toContainEqual(expect.objectContaining({ t: 'welcome' }));
		const peer = hub.snapshot().peers[0]!;
		expect(peer.name).toBe('');
		expect(peer.friends).toEqual([]);
	});

	it('caps an oversized name', () => {
		const hub = new ServerHub();
		hubs.push(hub);
		const { ws, say } = fakeSocket();
		hub.attach(ws, 'test');
		say({ t: 'hello', v: PROTOCOL_VERSION, name: 'x'.repeat(10_000) });
		expect(hub.snapshot().peers[0]!.name.length).toBeLessThanOrEqual(64);
	});

	it('does not let a malformed request escape the socket handler', () => {
		const hub = new ServerHub();
		hubs.push(hub);
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { ws, say } = fakeSocket();
		hub.attach(ws, 'test');
		say({ t: 'hello', v: PROTOCOL_VERSION, name: 'a' });
		expect(() => say({ t: 'create', rid: 1, opts: null })).not.toThrow();
		expect(() => say({ t: 'sig', to: null, sig: undefined })).not.toThrow();
	});

	it('treats a malformed identity token as none, rather than banning by it', () => {
		const hub = new ServerHub();
		hubs.push(hub);
		const { ws, say, sent } = fakeSocket();
		hub.attach(ws, 'test');
		expect(() => say({ t: 'hello', v: PROTOCOL_VERSION, name: 'a', token: { evil: true } })).not.toThrow();
		expect(sent).toContainEqual(expect.objectContaining({ t: 'welcome' }));
	});
});
