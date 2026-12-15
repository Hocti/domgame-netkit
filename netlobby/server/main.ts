import { PRESETS, type PresetName } from '../src/impair.ts';
import { BunWs } from './bunws.ts';
import { ServerHub } from '../src/hub/hub.ts';
import { createNetlobbyServer, makeRouter, type NetlobbyServerOpts } from './create.ts';

/**
 * The netlobby dev server, as a command.
 *
 *   bun server/main.ts             # or: node server/main.ts
 *   node server/main.ts --port 8787 --preset bad --seed repro-42
 *   node server/main.ts --honest   # public-relay mode: no impairment, no control page
 *
 * Runs from source on node 24+ and on bun, with **no dependencies at all** — the point being
 * that someone can download this folder onto a bare machine and run their own.
 *
 * Everything of substance lives in `create.ts`, which is also what an application embeds when it
 * wants to *be* the server rather than connect to one. This file is argument parsing, a banner,
 * and bun's socket path — the last because bun's `node:http` does not flush raw writes on an
 * upgraded socket (see `conn.ts`), so the two runtimes differ in the bottom inch and nowhere else.
 */

type Args = { port: number; preset: PresetName; seed?: string; honest: boolean; maxMembers: number; host: string };

function parseArgs(argv: string[]): Args {
	const get = (name: string): string | undefined => {
		const i = argv.indexOf(`--${name}`);
		return i >= 0 ? argv[i + 1] : undefined;
	};
	const preset = (get('preset') ?? 'perfect') as PresetName;
	if (!(preset in PRESETS)) {
		console.error(`unknown preset "${preset}" — one of: ${Object.keys(PRESETS).join(', ')}`);
		process.exit(1);
	}
	return {
		port: Number(get('port') ?? 8787),
		preset,
		seed: get('seed'),
		honest: argv.includes('--honest'),
		maxMembers: Number(get('max-members') ?? 4),
		host: get('host') ?? '127.0.0.1',
	};
}

const args = parseArgs(process.argv.slice(2));

const hubOpts: NetlobbyServerOpts = {
	seed: args.seed,
	impair: args.honest ? undefined : PRESETS[args.preset],
	maxMembers: args.maxMembers,
	honest: args.honest,
	port: args.port,
	host: args.host,
};

function banner(): void {
	const where = `${args.host}:${args.port}`;
	const runtime = isBun ? 'bun' : 'node';
	console.log(`netlobby ${args.honest ? 'relay (honest)' : 'dev server'} → ws://${where}   [${runtime}]`);
	if (!args.honest) {
		console.log(`  control page  → http://${where}/`);
		console.log(`  preset        → ${args.preset}   (unreliable emulated over TCP)`);
	}
	if (args.seed) console.log(`  seed          → ${args.seed}`);
}

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

if (isBun) {
	// Bun's own server: it does the handshake and framing, so `wsframe.ts` is unused here, and so
	// is `createNetlobbyServer`. Only the router is shared — which is the part that would drift.
	const hub = new ServerHub(hubOpts);
	const route = makeRouter(hub, hubOpts);
	const Bun = (globalThis as unknown as { Bun: BunRuntime }).Bun;
	const server = Bun.serve({
		port: args.port,
		hostname: args.host,
		async fetch(req: Request, srv: { upgrade(r: Request, o?: { data?: unknown }): boolean }) {
			if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
				if (srv.upgrade(req, { data: {} })) return undefined;
				return new Response('upgrade failed', { status: 400 });
			}
			const url = new URL(req.url);
			const r = await route(url.pathname, req.method === 'POST' ? await req.text() : '');
			return new Response(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.type } });
		},
		websocket: {
			open(ws: BunServerSocket) {
				const wrapped = new BunWs(ws);
				(ws.data as { conn?: BunWs }).conn = wrapped;
				hub.attach(wrapped, String(ws.remoteAddress ?? '?'));
			},
			message(ws: BunServerSocket, msg: string | Uint8Array) {
				(ws.data as { conn?: BunWs }).conn?._message(msg);
			},
			// The reply to `ServerHub`'s liveness ping — see `conn.ts` for why it is a protocol
			// frame rather than an application message.
			pong(ws: BunServerSocket) {
				(ws.data as { conn?: BunWs }).conn?._pong();
			},
			close(ws: BunServerSocket) {
				(ws.data as { conn?: BunWs }).conn?._closed();
			},
		},
	});
	banner();
	process.on('SIGINT', () => {
		hub.close();
		server.stop?.(true);
		process.exit(0);
	});
} else {
	const server = await createNetlobbyServer(hubOpts);
	banner();

	const shutdown = (): void => {
		void server.close().then(() => process.exit(0));
		// A stuck socket must not stop the process from dying; ctrl-C means ctrl-C.
		setTimeout(() => process.exit(0), 500).unref();
	};
	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);
}

// Structural types for bun's runtime API — declared here rather than depending on `bun-types`,
// because this package ships with no dependencies at all.
type BunServerSocket = {
	data: unknown;
	remoteAddress?: string;
	send(d: string | Uint8Array): number;
	ping?: (d?: string | Uint8Array) => number;
	close(code?: number, reason?: string): void;
	terminate?: () => void;
	readyState: number;
};
type BunRuntime = {
	serve(o: {
		port: number;
		hostname: string;
		fetch: (req: Request, srv: { upgrade(r: Request, o?: { data?: unknown }): boolean }) => Promise<Response | undefined>;
		websocket: {
			open(ws: BunServerSocket): void;
			message(ws: BunServerSocket, msg: string | Uint8Array): void;
			pong(ws: BunServerSocket, data?: Uint8Array): void;
			close(ws: BunServerSocket): void;
		};
	}): { stop?: (force?: boolean) => void };
};
