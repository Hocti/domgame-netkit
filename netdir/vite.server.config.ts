import { defineConfig } from 'vite';

/**
 * The node-only half, built twice over.
 *
 * The main build (`vite.config.ts`) is the **client** — it must stay free of node builtins,
 * because it ships inside a browser bundle. This one emits the two server entries:
 *
 *  - **`router`** — the request handler with no runtime attached. Deliberately separate from
 *    `create`, because a serverless deployment (`api/index.ts`) wants exactly this and must not
 *    drag `node:http` in behind it.
 *  - **`create`** — `createNetdirServer()`, for an application that wants to run a directory
 *    in-process, or for anything that would otherwise re-implement the listen loop.
 *
 * `server/main.ts` still runs straight from source on a bare machine; this is the same code with
 * the types taken off, for callers that cannot compile TypeScript themselves.
 */
export default defineConfig({
	build: {
		lib: {
			entry: { router: 'server/router.ts', server: 'server/create.ts' },
			formats: ['es', 'cjs'],
			fileName: (format, name) => `${name}.${format === 'es' ? 'mjs' : 'cjs'}`,
		},
		rollupOptions: { external: [/^node:/] },
		outDir: 'dist',
		// The client build runs first and this must not delete it.
		emptyOutDir: false,
		sourcemap: true,
		target: 'node20',
		minify: false,
	},
});
