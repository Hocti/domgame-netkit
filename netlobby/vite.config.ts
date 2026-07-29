/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import { vitestBase } from '@mono/configs/vitest.base';
import repo from './package.json' with { type: 'json' };

const compiled = new Date().toUTCString().replace(/GMT/g, 'UTC');
const banner = `/*!
 * ${repo.name} - v${repo.version}
 * By ${repo.author}
 * Compiled ${compiled}
 *
 * ${repo.name} is licensed under the MIT license.
 * http://www.opensource.org/licenses/mit-license
 */`;

export default defineConfig(({ command, mode }) => {
	if (mode === 'test' || process.env.VITEST) {
		// This library touches no DOM at all — it is bytes, timers and bookkeeping — so its
		// tests run in plain node. Overriding `environment` here (rather than in the shared
		// base) keeps happy-dom out of the way for the one package that never needs it.
		return { test: { ...vitestBase, environment: 'node' } };
	}

	if (command === 'build') {
		return {
			build: {
				lib: {
					entry: 'src/index.ts',
					name: 'NetLobby',
					formats: ['es', 'iife'],
					fileName: (format) => (format === 'es' ? repo.module : repo.unpkg).replace(/^\.\/dist\//, ''),
				},
				// Zero runtime dependencies on purpose: an adapter for a new transport should be
				// able to depend on this and nothing else. Nothing to mark external.
				rollupOptions: { output: { banner: () => banner } },
				sourcemap: true,
				emptyOutDir: true,
			},
		};
	}

	// No `dev` script yet — the browser demo arrives with the WebSocket dev server (P2).
	return {};
});
