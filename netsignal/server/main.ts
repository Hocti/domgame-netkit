import { createSignalServer } from './create.ts';

/**
 *   node server/main.ts
 *   node server/main.ts --port 9100 --host 0.0.0.0 --trust-proxy
 *
 * Runs straight from source on node 24+, no dependencies, no build step. One process, so the
 * in-memory store is a real store here.
 */
const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
	const i = argv.indexOf(`--${name}`);
	return i >= 0 ? argv[i + 1] : undefined;
};

const server = await createSignalServer({
	port: Number(arg('port') ?? 9100),
	host: arg('host') ?? '127.0.0.1',
	trustProxy: argv.includes('--trust-proxy'),
});
console.log(`netsignal listening on ${server.url}`);
