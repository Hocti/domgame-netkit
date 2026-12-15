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
		// No DOM anywhere in this package — it is JSON over `fetch`, a map and a clock — so the
		// tests run in plain node, same call as netlobby makes and for the same reason.
		return { test: { ...vitestBase, environment: 'node' } };
	}

	if (command === 'build') {
		return {
			build: {
				lib: {
					entry: 'src/index.ts',
					name: 'NetSignal',
					formats: ['es', 'iife'],
					fileName: (format) => (format === 'es' ? repo.module : repo.unpkg).replace(/^\.\/dist\//, ''),
				},
				// Zero runtime dependencies on purpose. Nothing to mark external.
				rollupOptions: { output: { banner: () => banner } },
				sourcemap: true,
				emptyOutDir: true,
			},
		};
	}

	return {};
});
