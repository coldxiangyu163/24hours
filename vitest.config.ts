import { defineConfig } from 'vitest/config';
import { viteWorkspace } from './packages/renderer/viteWorkspace.ts';

const workspace = viteWorkspace(import.meta.dirname, import.meta.dirname);

export default defineConfig({
  ...workspace,
  test: {
    include: ['packages/*/test/**/*.test.ts', 'packages/*/src/**/*.test.ts'],
    environment: 'node',
    // Avoid default 5000ms timeout flakes on shared Linux/macOS/Windows CI runners running real Git/PTY/shell integration tests.
    testTimeout: 20_000,
    // Pins a Linux navigator identity so macOS / Windows runners never leak host platform defaults.
    // Avoid resolving the temporary workspace link back to a URL containing a fragment.
    setupFiles: [workspace.root === import.meta.dirname ? './vitest.setup.ts' : 'vitest.setup.ts'],
  },
});
