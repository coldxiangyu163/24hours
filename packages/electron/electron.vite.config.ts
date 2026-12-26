import { resolve } from 'node:path';
import { rendererChunks } from '../renderer/rendererChunks.ts';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const rendererRoot = resolve(__dirname, '../renderer');

export default defineConfig({
  main: {
    build: {
      // The root app.asar layout packages workspace modules separately. Bundle
      // these dependencies and their runtime dependency trees into the main output.
      externalizeDeps: {
        exclude: ['electron-updater', 'semver'],
      },
      outDir: 'out/main',
      rollupOptions: {
        input: resolve(__dirname, 'src/main/index.ts'),
      },
    },
  },
  preload: {
    build: {
      externalizeDeps: {
        exclude: ['@24hours/shared'],
      },
      outDir: 'out/preload',
      rollupOptions: {
        input: resolve(__dirname, 'src/preload/index.ts'),
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
        },
      },
    },
  },
  renderer: {
    root: rendererRoot,
    plugins: [react(), tailwindcss()],
    build: {
      outDir: resolve(__dirname, 'out/renderer'),
      emptyOutDir: true,
      minify: true,
      rolldownOptions: {
        input: resolve(rendererRoot, 'index.html'),
        output: {
          codeSplitting: {
            groups: rendererChunks,
          },
        },
      },
    },
  },
});
