import { createServer, type IncomingMessage } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { clientAddress, makeRouter, MAX_BODY_BYTES, type DirRouter, type RouterOpts } from './router.ts';

/**
 * The room directory as a **library**, not a command.
 *
 * `main.ts` is one caller of this; the other is an application that wants to run a directory of
 * its own — a community server, a LAN party's one box, a game's own build. Same router, so a
 * client tested against a local directory is tested against the hosted one.
 *
 * ```ts
 * const dir = await createNetdirServer({ port: 9000, host: '0.0.0.0' });
 * console.log(dir.httpUrl); // hand this to the players who will host rooms
 * await dir.close();
 * ```
 *
 * Node only — `node:http`, `node:fs`. The runtime-free half is `netdir/router`, which is what a
 * serverless deployment imports instead.
 */
export async function createNetdirServer(opts: NetdirServerOpts = {}): Promise<NetdirServer> {
	const host = opts.host ?? '127.0.0.1';
	const route = makeRouter(opts);
	const staticDir = opts.staticDir === undefined ? defaultStaticDir() : opts.staticDir;

	// A game in a browser tab is a legitimate client of a public directory, and it is on a different
	// origin by definition. Nothing here is authenticated by a cookie, and the host's secret travels
	// in a body it chose to send, so there is no session for a third-party page to ride — which is
	// what makes a blanket allow the right answer here rather than a shortcut.
	const CORS = {
		'access-control-allow-origin': '*',
		'access-control-allow-headers': 'content-type',
		'access-control-allow-methods': 'GET, POST, OPTIONS',
		'access-control-max-age': '86400',
	};

	const server = createServer((req, res) => {
		// The preflight a browser sends before any cross-origin POST. Without an answer to it,
		// every announce from a web build fails before the announce itself is ever sent.
		if (req.method === 'OPTIONS') {
			res.writeHead(204, CORS);
			res.end();
			return;
		}
		void (async () => {
			try {
				const remote = clientAddress(req.headers, req.socket.remoteAddress ?? '?', opts.trustProxy ?? false);
				const body = req.method === 'POST' ? await readBody(req) : '';
				const reply =
					(await route({ method: req.method ?? 'GET', url: req.url ?? '/', body, remote })) ??
					(await page(staticDir, req.url ?? '/', route));
				res.writeHead(reply.status, { 'content-type': reply.type, ...CORS });
				res.end(reply.body);
			} catch (err) {
				// Reaching here means the request never got as far as the router — an oversized body,
				// a socket that died mid-read. The router itself turns every failure into a reply.
				res.writeHead(400, { 'content-type': 'application/json', ...CORS });
				res.end(JSON.stringify({ error: { code: 'bad_request', message: (err as Error).message } }));
			}
		})();
	});

	await new Promise<void>((resolve, reject) => {
		const fail = (e: Error): void => reject(e);
		server.once('error', fail);
		server.listen(opts.port ?? 9000, host, () => {
			server.off('error', fail);
			resolve();
		});
	});

	const addr = server.address();
	const port = typeof addr === 'object' && addr ? addr.port : (opts.port ?? 9000);

	// The in-memory store needs somebody to take the rubbish out; a KV-backed one expires its own
	// keys and answers 0 here. Unref'd, so a directory embedded in another app never keeps it alive.
	const sweeper = setInterval(() => void route.registry.sweep(), 30_000);
	sweeper.unref?.();

	return {
		router: route,
		port,
		host,
		httpUrl: `http://${host}:${port}`,
		close: () =>
			new Promise<void>((resolve) => {
				clearInterval(sweeper);
				server.close(() => resolve());
				setTimeout(resolve, 500).unref();
			}),
	};
}

/** Serve the control page for anything the router did not claim. */
async function page(
	staticDir: string | null,
	url: string,
	route: DirRouter
): Promise<{ status: number; type: string; body: string }> {
	if (!staticDir || !route.control)
		return { status: 200, type: 'text/plain; charset=utf-8', body: 'netdir room directory\n' };
	const pathname = new URL(url, 'http://directory.invalid').pathname;
	const rel = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
	const file = join(staticDir, rel === '/' ? 'control.html' : rel);
	try {
		return {
			status: 200,
			type: TYPES[extname(file)] ?? 'application/octet-stream',
			body: await readFile(file, 'utf8'),
		};
	} catch {
		return { status: 404, type: 'text/plain; charset=utf-8', body: 'not found' };
	}
}

const TYPES: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript',
	'.css': 'text/css',
};

/**
 * Where `control.html` sits when this file is running from source. A bundled copy has no such
 * neighbour, which is why this may answer null and why that is treated as "no control page"
 * rather than as an error — an embedded directory has no use for one anyway.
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
	let size = 0;
	for await (const c of req) {
		size += (c as Buffer).length;
		// The router refuses a body this large; stopping here means it is never read to the end
		// first, which would be the cheapest denial of service anyone ever wrote.
		if (size > MAX_BODY_BYTES) throw new Error(`a request body may not exceed ${MAX_BODY_BYTES} bytes`);
		chunks.push(c as Buffer);
	}
	return Buffer.concat(chunks).toString('utf8');
}

export type NetdirServerOpts = RouterOpts & {
	/** Default 9000. `0` asks the OS for a free one. */
	port?: number;
	/** Default `127.0.0.1`. Use `0.0.0.0` to accept announcements from other machines. */
	host?: string;
	/**
	 * Read the client's address from `x-forwarded-for`. **Only** where something in front of this
	 * overwrites that header — see `clientAddress`, and note what it costs to get wrong.
	 */
	trustProxy?: boolean;
	/** Where `control.html` lives. Null and absent both mean "no control page". */
	staticDir?: string | null;
};

export type NetdirServer = {
	httpUrl: string;
	port: number;
	host: string;
	router: DirRouter;
	close(): Promise<void>;
};
