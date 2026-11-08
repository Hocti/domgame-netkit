/// <reference types="vitest/config" />
import { defineConfig } from 'vitest/config';
import { vitestBase } from '@mono/configs/vitest.base';

export default defineConfig({ test: { ...vitestBase, environment: 'node' } });
