import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@context-loom/core': path.resolve(__dirname, 'packages/core/src/index.ts'),
      '@context-loom/codecs': path.resolve(__dirname, 'packages/codecs/src/index.ts'),
      '@context-loom/pi-extension': path.resolve(__dirname, 'packages/pi-extension/src/index.ts'),
      '@context-loom/proxy': path.resolve(__dirname, 'packages/proxy/src/index.ts'),
    },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    environment: 'node',
  },
});
