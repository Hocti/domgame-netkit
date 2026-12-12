import { defineConfig } from 'vite';

/** The node-side entries: `router` (no runtime attached) and `server` (node:http). */
export default defineConfig({
	build: {
		lib: {
			entry: { router: 'server/router.ts', server: 'server/create.ts' },
			formats: ['es'],
			fileName: (_format, name) => `${name}.mjs`,
		},
		rollupOptions: { external: [/^node:/] },
		outDir: 'dist',
		emptyOutDir: false,
		sourcemap: true,
		target: 'node22',
		minify: false,
	},
});
