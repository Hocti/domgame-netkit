import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { createNetdirServer } from './create.ts';
import { clientAddress, makeRouter } from './router.ts';

/**
 * The room directory, as a command.
 *
 *   node server/main.ts                       # or: bun server/main.ts
 *   node server/main.ts --port 9000 --host 0.0.0.0 --control
 *   node server/main.ts --ttl 120 --heartbeat 40
 *
 * Runs **straight from source on node 24+ and on bun, with no dependencies and no build step** —
 * the point being that someone can download this folder onto a bare machine, run one line, and be
 * the directory their friends' games announce to.
 *
 * Everything of substance is in `router.ts`. This file is argument parsing, a banner, and bun's
 * own serve loop — which exists because bun's `Bun.serve` is genuinely nicer than `node:http` and
 * costs nine lines, not because anything below it differs.
 */

type Args = {
	port: number;
	host: string;
	control: boolean;
	ttlMs: number;
	heartbeatMs: number;
	maxRooms: number;
	trustProxy: boolean;
};

function parseArgs(argv: string[]): Args {
	const get = (name: string): string | undefined => {
		const i = argv.indexOf(`--${name}`);
		return i >= 0 ? argv[i + 1] : undefined;
	};
	const secs = (name: string, fallback: number): number => {
		const v = get(name);
		if (v === undefined) return fallback;
		const n = Number(v);
		if (!Number.isFinite(n) || n <= 0) {
			console.error(`--${name} must be a number of seconds`);
			process.exit(1);
		}
		return Math.round(n * 1000);
	};
	return {
		port: Number(get('port') ?? 9000),
		host: get('host') ?? '127.0.0.1',
		control: argv.includes('--control'),
		ttlMs: secs('ttl', 60_000),
		heartbeatMs: secs('heartbeat', 20_000),
		maxRooms: Number(get('max-rooms') ?? 500),
		trustProxy: argv.includes('--trust-proxy'),
	};
}

const args = parseArgs(process.argv.slice(2));

const opts = {
	host: args.host,
	port: args.port,
	control: args.control,
	trustProxy: args.trustProxy,
	policy: { ttlMs: args.ttlMs, heartbeatMs: args.heartbeatMs, maxRoomsPerGame: args.maxRooms },
};

function banner(port: number): void {
	const where = `${args.host}:${port}`;
	console.log(`netdir room directory → http://${where}   [${isBun ? 'bun' : 'node'}]`);
	console.log(`  hosts announce to  → http://${where}/api/announce`);
	console.log(`  players list with  → http://${where}/api/rooms?game=<id>`);
	console.log(
		`  listing lives for  → ${Math.round(args.ttlMs / 1000)}s, refreshed every ${Math.round(args.heartbeatMs / 1000)}s`
	);
	if (args.control) console.log(`  control page       → http://${where}/`);
	else console.log('  control page       → off (pass --control to serve it)');
	if (args.host === '127.0.0.1') {
		// The single most common "why is nothing being listed" — the directory is up and nobody
		// else's machine can reach it. Worth saying at every launch rather than in a FAQ.
		console.log('  note: bound to loopback — pass --host 0.0.0.0 to accept other machines');
	}
}

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

if (isBun) {
	const route = makeRouter(opts);
	const staticDir = new URL('.', import.meta.url).pathname;
	const Bun = (globalThis as unknown as { Bun: BunRuntime }).Bun;
	const CORS: Record<string, string> = {
		'access-control-allow-origin': '*',
		'access-control-allow-headers': 'content-type',
		'access-control-allow-methods': 'GET, POST, OPTIONS',
	};
	const server = Bun.serve({
		port: args.port,
		hostname: args.host,
		async fetch(req: Request, srv: { requestIP?: (r: Request) => { address: string } | null }) {
			if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
			const socketAddress = srv.requestIP?.(req)?.address ?? '?';
			const headers = Object.fromEntries(req.headers.entries());
			const reply = await route({
				method: req.method,
				url: req.url,
				body: req.method === 'POST' ? await req.text() : '',
				remote: clientAddress(headers, socketAddress, args.trustProxy),
			});
			if (reply)
				return new Response(reply.body, {
					status: reply.status,
					headers: { 'content-type': reply.type, ...CORS },
				});
			if (!args.control)
				return new Response('netdir room directory\n', {
					headers: { 'content-type': 'text/plain; charset=utf-8', ...CORS },
				});
			const pathname = new URL(req.url).pathname;
			const file = join(staticDir, pathname === '/' ? 'control.html' : pathname.replace(/^\/+/, ''));
			try {
				const type = extname(file) === '.html' ? 'text/html; charset=utf-8' : 'application/octet-stream';
				return new Response(await readFile(file, 'utf8'), { headers: { 'content-type': type, ...CORS } });
			} catch {
				return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain', ...CORS } });
			}
		},
	});
	const sweeper = setInterval(() => void route.registry.sweep(), 30_000);
	sweeper.unref?.();
	banner(args.port);
	process.on('SIGINT', () => {
		server.stop?.(true);
		process.exit(0);
	});
} else {
	const server = await createNetdirServer(opts);
	banner(server.port);

	const shutdown = (): void => {
		void server.close().then(() => process.exit(0));
		// A stuck socket must not stop the process from dying; ctrl-C means ctrl-C.
		setTimeout(() => process.exit(0), 500).unref();
	};
	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);
}

/** Structural types for bun's runtime API — declared here rather than depending on `bun-types`,
 *  because this package ships with no dependencies at all. */
type BunRuntime = {
	serve(o: {
		port: number;
		hostname: string;
		fetch: (req: Request, srv: { requestIP?: (r: Request) => { address: string } | null }) => Promise<Response>;
	}): { stop?: (force?: boolean) => void };
};
