import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'packages/*/src/**/*.test.ts'],
    environment: 'node',
    // Pins a Linux navigator identity so macOS / Windows runners never leak host platform defaults.
    setupFiles: ['./vitest.setup.ts'],
  },
});
