import { defineConfig } from 'vite';
import { viteWorkspace } from './viteWorkspace.ts';
import { rendererChunks } from './rendererChunks.ts';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const workspace = viteWorkspace(import.meta.dirname);

export default defineConfig({
  ...workspace,
  plugins: [...workspace.plugins, react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: false,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: rendererChunks,
        },
      },
    },
  },
});
