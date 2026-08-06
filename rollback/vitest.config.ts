/// <reference types="vitest/config" />
import { defineConfig } from 'vitest/config';
import { vitestBase } from '@mono/configs/vitest.base';

// Pure simulation logic, no DOM anywhere in this package — plain node is both correct and
// faster than the workspace's shared happy-dom default.
export default defineConfig({ test: { ...vitestBase, environment: 'node' } });
