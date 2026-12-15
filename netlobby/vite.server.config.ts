import { defineConfig } from 'vite';

/**
 * A second, node-only build: the server as something an application can `require`.
 *
 * The main build (`vite.config.ts`) is the client — it must stay free of node builtins, so the
 * server cannot ride along in it. This one exists purely so an Electron main process can host a
 * lobby in-process without shipping a TypeScript toolchain: `server/main.ts` still runs straight
 * from source on a bare machine, and this is the same code with the types taken off.
 *
 * Both formats are emitted because both callers exist: `require` for a CommonJS electron main,
 * `import` for anything modern.
 */
export default defineConfig({
	build: {
		lib: {
			entry: 'server/create.ts',
			formats: ['es', 'cjs'],
			fileName: (format) => (format === 'es' ? 'server.mjs' : 'server.cjs'),
		},
		// Node's own modules, and nothing else — this package has no dependencies to externalise.
		rollupOptions: { external: [/^node:/] },
		outDir: 'dist',
		// The client build runs first and this must not delete it.
		emptyOutDir: false,
		sourcemap: true,
		target: 'node20',
		minify: false,
	},
});
