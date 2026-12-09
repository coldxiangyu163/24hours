import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'packages/*/src/**/*.test.ts'],
    environment: 'node',
    // Avoid default 5000ms timeout flakes on shared Linux/macOS/Windows CI runners running real Git/PTY/shell integration tests.
    testTimeout: 20_000,
    // Pins a Linux navigator identity so macOS / Windows runners never leak host platform defaults.
    setupFiles: ['./vitest.setup.ts'],
  },
});
