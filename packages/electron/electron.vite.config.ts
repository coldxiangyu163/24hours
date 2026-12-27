import { resolve } from 'node:path';
import { viteWorkspace } from '../renderer/viteWorkspace.ts';
import { rendererChunks } from '../renderer/rendererChunks.ts';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const workspace = viteWorkspace(import.meta.dirname);
const rendererRoot = resolve(workspace.root, '../renderer');

export default defineConfig({
  main: {
    ...workspace,
    build: {
      // The root app.asar layout packages workspace modules separately. Bundle
      // these dependencies and their runtime dependency trees into the main output.
      externalizeDeps: {
        exclude: ['electron-updater', 'semver'],
      },
      outDir: resolve(workspace.root, 'out/main'),
      rollupOptions: {
        cwd: workspace.root,
        input: resolve(workspace.root, 'src/main/index.ts'),
      },
    },
  },
  preload: {
    ...workspace,
    build: {
      externalizeDeps: {
        exclude: ['@24hours/shared'],
      },
      outDir: resolve(workspace.root, 'out/preload'),
      rollupOptions: {
        cwd: workspace.root,
        input: resolve(workspace.root, 'src/preload/index.ts'),
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
        },
      },
    },
  },
  renderer: {
    ...workspace,
    root: rendererRoot,
    plugins: [...workspace.plugins, react(), tailwindcss()],
    build: {
      outDir: resolve(workspace.root, 'out/renderer'),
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
