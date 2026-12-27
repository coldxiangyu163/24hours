import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { viteWorkspace } from '../viteWorkspace';

it('leaves ordinary checkout paths and default dependency resolution alone', () => {
  const root = join(tmpdir(), 'demo with 空格', 'packages', 'renderer');
  expect(viteWorkspace(root)).toEqual({ root, plugins: [] });
});

it('preserves linked package identity and removes only the temporary workspace link on process exit', () => {
  const temp = mkdtempSync(join(tmpdir(), '24h-vite-'));
  try {
    const repo = join(temp, '工程 #1');
    const dependency = join(repo, 'node_modules', '.store', 'dependency');
    const pkg = join(repo, 'packages', 'renderer');
    const linked = join(pkg, 'node_modules', 'dependency');
    mkdirSync(dependency, { recursive: true });
    mkdirSync(join(pkg, 'node_modules'), { recursive: true });
    writeFileSync(join(dependency, 'index.js'), 'export default 123;');
    symlinkSync(dependency, linked, 'junction');
    const utility = pathToFileURL(join(import.meta.dirname, '../viteWorkspace.ts')).href;
    const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { viteWorkspace } from ${JSON.stringify(utility)};
      import { resolve } from 'node:path';
      const { root, plugins, resolve: config } = viteWorkspace(process.argv[1]);
      const normal = name => name.replaceAll('\\\\', '/');
      const path = normal(resolve(root, 'node_modules/dependency/index.js'));
      const module = await plugins[0].resolveId.call({ resolve: () => ({ id: path }) }, 'dependency');
      console.log(JSON.stringify({ root, path: module.id, preserve: config.preserveSymlinks,
        expected: normal(resolve(root, '../../node_modules/.store/dependency/index.js')) }));
    `, pkg], { encoding: 'utf8', env: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp } });
    const out = JSON.parse(result);
    expect(out.root).not.toContain('#');
    expect(out.preserve).toBe(true);
    expect(out.path).toBe(out.expected);
    expect(existsSync(out.root)).toBe(false);
    expect(readFileSync(join(linked, 'index.js'), 'utf8')).toBe('export default 123;');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
