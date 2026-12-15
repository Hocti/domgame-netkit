// Lays out dist/vercel/: the handler bundled into one file, plus the two files Vercel reads.
// Deploying a built folder keeps the platform's own TypeScript step out of it.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = new URL('../dist/vercel/', import.meta.url);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
	root,
	configFile: false,
	logLevel: 'warn',
	build: {
		lib: { entry: 'api/index.ts', formats: ['es'], fileName: () => 'index.mjs' },
		rollupOptions: { external: [/^node:/] },
		outDir: 'dist/vercel/api',
		emptyOutDir: true,
		target: 'node22',
		minify: false,
	},
});

writeFileSync(new URL('package.json', out), JSON.stringify({ private: true, type: 'module' }, null, '\t'));
writeFileSync(
	new URL('vercel.json', out),
	JSON.stringify(
		{
			$schema: 'https://openapi.vercel.sh/vercel.json',
			rewrites: [{ source: '/(.*)', destination: '/api/index' }],
			functions: { 'api/index.mjs': { memory: 128, maxDuration: 10 } },
		},
		null,
		'\t'
	)
);
