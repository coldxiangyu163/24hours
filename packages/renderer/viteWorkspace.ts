import { mkdtempSync, realpathSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import type { Plugin } from 'vite';

const normalizePath = (path: string) => path.replaceAll('\\', '/');

// Vite treats # and ? in absolute filenames as URL delimiters, including when
// resolving font URLs in CSS. Only these checkouts need a temporary alias.
export function viteWorkspace(packageRoot: string, workspace = resolve(packageRoot, '../..')) {
  if (!/[#?]/.test(workspace)) return { root: packageRoot, plugins: [] };

  const source = realpathSync(workspace);
  const tempRoot = realpathSync(tmpdir());
  if (/[#?]/.test(tempRoot)) throw new Error('Choose a temporary directory without # or ? for the Vite build.');
  const temp = mkdtempSync(join(tempRoot, '24hours-vite-'));
  const alias = join(temp, 'workspace');
  try {
    symlinkSync(source, alias, 'junction');
  } catch (error) {
    rmdirSync(temp);
    throw error;
  }
  // The Electron builds share this alias. Closing the first bundle is too early.
  process.once('exit', () => {
    try { unlinkSync(alias); rmdirSync(temp); } catch { /* Already cleaned by the host. */ }
  });

  const from = normalizePath(source) + '/';
  const to = normalizePath(alias) + '/';
  const packages: Plugin = {
    name: '24hours:workspace-packages',
    enforce: 'pre',
    async resolveId(specifier, importer, options) {
      if (!/^[\w@]/.test(specifier)) return;
      const result = await this.resolve(specifier, importer, { ...options, skipSelf: true });
      if (!result || result.external) return result;
      // Vitest can hand us the physical path of its own runtime.
      if (result.id.startsWith(from)) return { ...result, id: to + result.id.slice(from.length) };
      if (!result.id.startsWith(to) || /[?#\0]/.test(result.id)) return result;
      // Keep pnpm's actual package locations for nested dependencies and shared
      // chunks, but spell them under the same URL-safe workspace root.
      const file = normalizePath(realpathSync(result.id));
      return file.startsWith(from) ? { ...result, id: to + file.slice(from.length) } : result;
    },
  };
  return {
    root: join(alias, relative(workspace, packageRoot)),
    resolve: { preserveSymlinks: true },
    plugins: [packages],
  };
}
