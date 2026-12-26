import { createServer, type IncomingMessage } from 'node:http';
import { MAX_BODY_BYTES, makeRouter, signalHeaders, type RouterOpts, type SignalRouter } from './router.ts';

export type SignalServerOpts = RouterOpts & {
	port?: number;
	host?: string;
	/** Read the client address from `x-forwarded-for`. Only behind a proxy that always sets it. */
	trustProxy?: boolean;
};

export type SignalServer = {
	router: SignalRouter;
	port: number;
	url: string;
	close(): Promise<void>;
};

/** The signalling server over `node:http` — for a VPS, a dev machine, or a test. */
export async function createSignalServer(opts: SignalServerOpts = {}): Promise<SignalServer> {
	const host = opts.host ?? '127.0.0.1';
	const router = makeRouter(opts);

	const server = createServer(async (req, res) => {
		const url = req.url ?? '/';
		const origin = req.headers.origin;
		const headers = signalHeaders(url, origin, opts.turn);
		if (req.method === 'OPTIONS') {
			res.writeHead(204, headers);
			res.end();
			return;
		}
		const forwarded = opts.trustProxy
			? String(req.headers['x-forwarded-for'] ?? '')
					.split(',')[0]
					?.trim()
			: '';
		const reply = await router({
			method: req.method ?? 'GET',
			url,
			origin,
			body: req.method === 'POST' ? await readBody(req) : '',
			remote: forwarded || req.socket.remoteAddress || '?',
		});
		if (!reply) {
			res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', ...headers });
			res.end('netsignal\n');
			return;
		}
		res.writeHead(reply.status, { 'content-type': reply.type, ...headers });
		res.end(reply.body);
	});

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(opts.port ?? 9100, host, () => {
			server.off('error', reject);
			resolve();
		});
	});

	const addr = server.address();
	const port = typeof addr === 'object' && addr ? addr.port : (opts.port ?? 9100);
	return {
		router,
		port,
		url: `http://${host}:${port}`,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}

async function readBody(req: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		// One byte over is enough for the router to refuse it; the rest is not read.
		if (size > MAX_BODY_BYTES + 1) break;
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks).toString('utf8');
}
