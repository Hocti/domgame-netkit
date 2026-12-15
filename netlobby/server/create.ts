import { createServer, type IncomingMessage } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import type { LinkImpair, PresetName } from '../src/impair.ts';
import { ServerHub, type ServerHubOpts } from '../src/hub/hub.ts';
import { WsSocket } from './wsframe.ts';

/**
 * The netlobby server as a **library**, not a command.
 *
 * `main.ts` is one caller of this; the other is an application that wants to *be* the server. A
 * desktop build already has a node runtime sitting there doing nothing, so it can host the room
 * its own player is in and let everyone else connect to it — no deployment, no third party, and
 * the exact same protocol, rooms and signalling as the hosted relay. Same code, so a bug fixed in
 * one is fixed in the other, and a game tested against a local host is tested against production.
 *
 * ```ts
 * const server = await createNetlobbyServer({ port: 0, honest: true });
 * // → connect a client to server.url; server.close() when done
 * ```
 *
 * Node only: it uses `node:http` and the hand-rolled framing in `wsframe.ts`. Bun's own socket
 * path lives in `main.ts` for the reason `conn.ts` explains, and shares {@link makeRouter} with
 * this so the two runtimes cannot drift on the control API.
 */
export async function createNetlobbyServer(opts: NetlobbyServerOpts = {}): Promise<NetlobbyServer> {
	const host = opts.host ?? '127.0.0.1';
	const hub = new ServerHub(opts);
	const route = makeRouter(hub, opts);

	const server = createServer(async (req, res) => {
		const url = new URL(req.url ?? '/', 'http://localhost');
		const r = await route(url.pathname, req.method === 'POST' ? await readBody(req) : '');
		res.writeHead(r.status, { 'content-type': r.type });
		res.end(r.body);
	});

	server.on('upgrade', (req, socket, head) => {
		const ws = WsSocket.accept(req, socket, head);
		if (!ws) {
			socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
			socket.destroy();
			return;
		}
		hub.attach(ws, req.socket.remoteAddress ?? '?');
	});

	// Port 0 asks the OS for a free one — the right default for an app that hosts its own server,
	// where a fixed port is a collision waiting to happen with a second copy of the same app.
	await new Promise<void>((resolve, reject) => {
		const fail = (e: Error): void => reject(e);
		server.once('error', fail);
		server.listen(opts.port ?? 8787, host, () => {
			server.off('error', fail);
			resolve();
		});
	});

	const addr = server.address();
	const port = typeof addr === 'object' && addr ? addr.port : (opts.port ?? 8787);

	return {
		hub,
		port,
		host,
		url: `ws://${host}:${port}`,
		httpUrl: `http://${host}:${port}`,
		close: () =>
			new Promise<void>((resolve) => {
				hub.close();
				server.close(() => resolve());
				// A socket that refuses to die must not keep the process (or the app's quit) waiting.
				setTimeout(resolve, 500).unref();
			}),
	};
}

/**
 * One request router for both runtimes — the control API is fiddly enough that a node copy and a
 * bun copy of it would be guaranteed to drift.
 */
export function makeRouter(hub: ServerHub, opts: NetlobbyServerOpts): (pathname: string, body: string) => Promise<Reply> {
	// The control surface is a debugging tool with no authentication whatsoever, so anything
	// reachable from outside a dev machine simply does not have one. Better absent than guarded by
	// a flag someone can flip.
	const control = opts.control ?? !(opts.honest ?? false);
	const staticDir = opts.staticDir ?? defaultStaticDir();

	return async function route(pathname: string, body: string): Promise<Reply> {
		const asJson = (v: unknown, status = 200): Reply => ({ status, type: 'application/json', body: JSON.stringify(v) });

		if (pathname.startsWith('/api/')) {
			if (!control) return asJson({ error: 'control API disabled' }, 403);
			if (pathname === '/api/state') return asJson(hub.snapshot());

			let parsed: Record<string, unknown> = {};
			try {
				parsed = JSON.parse(body || '{}');
			} catch {
				/* an unparseable body just means an empty one */
			}
			switch (pathname) {
				case '/api/preset':
					hub.setPreset(parsed.name as PresetName);
					return asJson(hub.snapshot());
				case '/api/base':
					hub.setBase(parsed.impair as LinkImpair);
					return asJson(hub.snapshot());
				case '/api/link':
					hub.setLink(parsed.from as string, parsed.to as string, (parsed.impair as LinkImpair | null) ?? null);
					return asJson(hub.snapshot());
				case '/api/peer': {
					const id = parsed.id as string;
					if (parsed.action === 'kill') hub.kill(id);
					else if (parsed.action === 'freeze') hub.freeze(id, true);
					else if (parsed.action === 'unfreeze') hub.freeze(id, false);
					return asJson(hub.snapshot());
				}
				case '/api/friends':
					hub.setFriends(parsed.id as string, (parsed.friends as string[] | undefined) ?? []);
					return asJson(hub.snapshot());
				default:
					return asJson({ error: 'no such endpoint' }, 404);
			}
		}

		if (!control || !staticDir) return { status: 200, type: 'text/plain', body: 'netlobby relay\n' };

		const rel = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
		const file = join(staticDir, rel === '/' ? 'control.html' : rel);
		try {
			return { status: 200, type: TYPES[extname(file)] ?? 'application/octet-stream', body: await readFile(file) };
		} catch {
			return { status: 404, type: 'text/plain', body: 'not found' };
		}
	};
}

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

/**
 * Where `control.html` sits when this file is being run from source. A bundled copy has no such
 * neighbour, which is why this may answer null and why the router treats that as "no control
 * page" rather than as an error — an embedded server has no use for one anyway.
 */
function defaultStaticDir(): string | null {
	try {
		return new URL('.', import.meta.url).pathname;
	} catch {
		return null;
	}
}

async function readBody(req: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const c of req) chunks.push(c as Buffer);
	return Buffer.concat(chunks).toString('utf8');
}

export type Reply = { status: number; type: string; body: string | Uint8Array };

export type NetlobbyServerOpts = ServerHubOpts & {
	/** `0` asks the OS for a free port — the right answer for an app hosting its own. Default 8787. */
	port?: number;
	/** Default `127.0.0.1`. Use `0.0.0.0` to accept players from the LAN or through a port forward. */
	host?: string;
	/** Serve the control page and its unauthenticated API. Defaults to the opposite of `honest`. */
	control?: boolean;
	/** Where `control.html` lives. Null and absent both mean "no control page". */
	staticDir?: string | null;
};

export type NetlobbyServer = {
	/** What a client connects to. */
	url: string;
	httpUrl: string;
	port: number;
	host: string;
	/** The live world, for a host that wants to inspect or administer its own rooms. */
	hub: ServerHub;
	close(): Promise<void>;
};
