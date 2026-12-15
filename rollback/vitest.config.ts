import { defineConfig } from 'vitest/config';

// Pure simulation logic, no DOM anywhere in this package — plain node is both correct and
// faster than a browser-like test environment.
export default defineConfig({ test: { environment: 'node', include: ['test/**/*.test.ts'] } });
