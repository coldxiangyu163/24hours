import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SOURCE_SCRIPT = resolve(import.meta.dirname, '../../../scripts/24hours.sh');

const PACKAGES: ReadonlyArray<{ name: string; outSubdir: 'dist' | 'out'; artifact: string }> = [
  { name: 'shared', outSubdir: 'dist', artifact: 'index.js' },
  { name: 'daemon', outSubdir: 'dist', artifact: 'index.js' },
  { name: 'cli', outSubdir: 'dist', artifact: 'index.js' },
  { name: 'renderer', outSubdir: 'dist', artifact: 'index.html' },
  { name: 'electron', outSubdir: 'out', artifact: 'main/index.js' },
];

const tempDirs: string[] = [];

function createFixtureRepo(): { repoRoot: string; binDir: string; startLogPath: string; buildLogPath: string } {
  const base = mkdtempSync(join(tmpdir(), '24h-sh-test-'));
  tempDirs.push(base);

  const repoRoot = join(base, 'repo');
  const binDir = join(base, 'bin');
  const startLogPath = join(base, 'start-args.log');
  const buildLogPath = join(base, 'build.log');

  mkdirSync(join(repoRoot, 'scripts'), { recursive: true });
  mkdirSync(join(repoRoot, 'build'), { recursive: true });
  mkdirSync(binDir, { recursive: true });

  copyFileSync(SOURCE_SCRIPT, join(repoRoot, 'scripts', '24hours.sh'));
  chmodSync(join(repoRoot, 'scripts', '24hours.sh'), 0o755);

  writeFileSync(
    join(repoRoot, 'scripts', 'start-desktop.mjs'),
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(startLogPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(Number(process.env.STUB_START_EXIT ?? '0'));
`,
    'utf8',
  );

  writeFileSync(
    join(binDir, 'pnpm'),
    `#!/usr/bin/env bash
echo "$*" >> ${JSON.stringify(buildLogPath)}
exit 0
`,
    'utf8',
  );
  chmodSync(join(binDir, 'pnpm'), 0o755);

  const srcTime = new Date(1_700_000_000_000);
  const outTime = new Date(1_700_000_060_000);

  writeFileSync(join(repoRoot, 'build', 'icon.png'), 'png', 'utf8');
  utimesSync(join(repoRoot, 'build', 'icon.png'), srcTime, srcTime);

  for (const pkg of PACKAGES) {
    const srcFile = join(repoRoot, 'packages', pkg.name, 'src', 'entry.ts');
    const outFile = join(repoRoot, 'packages', pkg.name, pkg.outSubdir, pkg.artifact);
    mkdirSync(resolve(srcFile, '..'), { recursive: true });
    mkdirSync(resolve(outFile, '..'), { recursive: true });
    writeFileSync(srcFile, 'export {};\n', 'utf8');
    writeFileSync(outFile, '// compiled\n', 'utf8');
    utimesSync(srcFile, srcTime, srcTime);
    utimesSync(outFile, outTime, outTime);
  }

  return { repoRoot, binDir, startLogPath, buildLogPath };
}

function runScript(
  repoRoot: string,
  binDir: string,
  args: string[],
  extraEnv: Record<string, string> = {},
) {
  return spawnSync('bash', [join(repoRoot, 'scripts', '24hours.sh'), ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      ...extraEnv,
    },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('scripts/24hours.sh stale build warning', () => {
  it('stays quiet when compiled dist/ and out/ artifacts are newer than sources and build/icon.*', () => {
    const { repoRoot, binDir } = createFixtureRepo();
    const res = runScript(repoRoot, binDir, ['restart']);
    expect(res.status).toBe(0);
    expect(res.stderr).not.toContain('WARNING');
    expect(res.stderr).not.toContain('--build');
  });

  it('warns on stale packages/*/src, stale build/icon.*, and missing artifacts without altering exit codes', () => {
    const { repoRoot, binDir } = createFixtureRepo();
    const future = new Date(1_700_000_120_000);

    // 1. Newer daemon source -> warns on start without --build
    const daemonSrc = join(repoRoot, 'packages', 'daemon', 'src', 'entry.ts');
    utimesSync(daemonSrc, future, future);
    const staleStart = runScript(repoRoot, binDir, ['start']);
    expect(staleStart.status).toBe(0);
    expect(staleStart.stderr).toContain('WARNING');
    expect(staleStart.stderr).toContain('packages/daemon/src');
    expect(staleStart.stderr).toContain('--build');

    // Preserves launcher exit code even when warning is emitted
    const exitPreserve = runScript(repoRoot, binDir, ['start'], { STUB_START_EXIT: '23' });
    expect(exitPreserve.status).toBe(23);
    expect(exitPreserve.stderr).toContain('WARNING');

    // Reset daemonSrc, test newer build/icon.png -> warns on restart --ui
    const past = new Date(1_700_000_000_000);
    utimesSync(daemonSrc, past, past);
    utimesSync(join(repoRoot, 'build', 'icon.png'), future, future);
    const iconRestartUi = runScript(repoRoot, binDir, ['restart', '--ui']);
    expect(iconRestartUi.status).toBe(0);
    expect(iconRestartUi.stderr).toContain('build/icon.*');
    expect(iconRestartUi.stderr).toContain('--build');

    // Missing out/ dir -> warns that packages/electron/out is missing
    rmSync(join(repoRoot, 'packages', 'electron', 'out'), { recursive: true, force: true });
    const missingOut = runScript(repoRoot, binDir, ['restart']);
    expect(missingOut.status).toBe(0);
    expect(missingOut.stderr).toContain('packages/electron/out missing');
    expect(missingOut.stderr).toContain('--build');
  });

  it('warns on start --ui and restart --ui when embedded @24hours/daemon or @24hours/cli builds are stale or missing', () => {
    const { repoRoot, binDir } = createFixtureRepo();
    const future = new Date(1_700_000_120_000);
    utimesSync(join(repoRoot, 'packages', 'daemon', 'src', 'entry.ts'), future, future);

    for (const args of [
      ['start', '--ui'],
      ['restart', '--ui'],
    ]) {
      const res = runScript(repoRoot, binDir, args, { STUB_START_EXIT: '17' });
      expect(res.status).toBe(17);
      expect(res.stderr).toContain('WARNING');
      expect(res.stderr).toContain('packages/daemon/src');
      expect(res.stderr).toContain('--build');
    }

    const past = new Date(1_700_000_000_000);
    utimesSync(join(repoRoot, 'packages', 'daemon', 'src', 'entry.ts'), past, past);
    utimesSync(join(repoRoot, 'packages', 'cli', 'src', 'entry.ts'), future, future);
    const staleCliUi = runScript(repoRoot, binDir, ['start', '--ui']);
    expect(staleCliUi.status).toBe(0);
    expect(staleCliUi.stderr).toContain('packages/cli/src');
    expect(staleCliUi.stderr).toContain('--build');

    rmSync(join(repoRoot, 'packages', 'cli', 'dist'), { recursive: true, force: true });
    const missingCliUi = runScript(repoRoot, binDir, ['start', '--ui']);
    expect(missingCliUi.status).toBe(0);
    expect(missingCliUi.stderr).toContain('packages/cli/dist missing');
    expect(missingCliUi.stderr).toContain('--build');
  });

  it('skips stale-build warning when --build is explicitly passed', () => {
    const { repoRoot, binDir } = createFixtureRepo();
    const future = new Date(1_700_000_120_000);
    utimesSync(join(repoRoot, 'packages', 'daemon', 'src', 'entry.ts'), future, future);

    const res = runScript(repoRoot, binDir, ['restart', '--build']);
    expect(res.status).toBe(0);
    expect(res.stderr).not.toContain('WARNING');
    expect(res.stdout).toContain('Building all packages');
  });
});

describe('scripts/24hours.sh macOS Bash 3.2 compatibility and set -u empty-array safety', () => {
  it('avoids Bash 4+ builtins (mapfile, readarray, namerefs, associative arrays) and passes bash -n', () => {
    const source = readFileSync(SOURCE_SCRIPT, 'utf8');
    const codeLines = source
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');

    expect(codeLines).not.toMatch(/\bmapfile\b/);
    expect(codeLines).not.toMatch(/\breadarray\b/);
    expect(codeLines).not.toMatch(/\b(?:local|declare|typeset)\s+-[a-zA-Z]*[nA]\b/);

    const syntax = spawnSync('bash', ['-n', SOURCE_SCRIPT], { encoding: 'utf8' });
    expect(syntax.status, syntax.stderr).toBe(0);
  });

  it('handles stop, start --fg, logs, and status cleanly with empty and populated PID arrays under set -euo pipefail', () => {
    const { repoRoot, binDir, startLogPath } = createFixtureRepo();
    const isolatedTmp = mkdtempSync(join(tmpdir(), '24h-sh-logs-'));
    tempDirs.push(isolatedTmp);

    // Stub curl so `status` never contacts a real host daemon
    writeFileSync(join(binDir, 'curl'), '#!/usr/bin/env bash\nexit 7\n', 'utf8');
    chmodSync(join(binDir, 'curl'), 0o755);

    const isolatedEnv = {
      TMPDIR: isolatedTmp,
      TWENTYFOUR_PORT: '1',
    };

    // 1. Empty PID arrays across stop (--ui / --daemon / all) and status
    for (const args of [['stop'], ['stop', '--ui'], ['stop', '--daemon'], ['status'], ['logs']]) {
      const res = runScript(repoRoot, binDir, args, isolatedEnv);
      expect(res.status, `args=${args.join(' ')} stderr=${res.stderr}`).toBe(0);
      expect(res.stderr).not.toContain('unbound variable');
      expect(res.stderr).not.toContain('command not found');
    }

    // 2. Empty flags array on `start --fg` passes zero extra arguments (no stray empty string)
    const fgStart = runScript(repoRoot, binDir, ['start', '--fg'], isolatedEnv);
    expect(fgStart.status, fgStart.stderr).toBe(0);
    expect(readFileSync(startLogPath, 'utf8').trim()).toBe('[]');

    // 3. Populated PID lines (including blank lines and trailing line without newline) are parsed by `status`
    const realRepoRoot = realpathSync(repoRoot);
    writeFileSync(
      join(binDir, 'ps'),
      `#!/usr/bin/env bash
printf '  42001 node %s/packages/daemon/dist/index.js\\n' ${JSON.stringify(realRepoRoot)}
printf '\\n'
printf '  42002 %s/packages/electron/out/main/index.js\\n' ${JSON.stringify(realRepoRoot)}
printf '  42003 %s/node_modules/electron/dist/electron --type=renderer' ${JSON.stringify(realRepoRoot)}
`,
      'utf8',
    );
    chmodSync(join(binDir, 'ps'), 0o755);

    const populatedStatus = runScript(repoRoot, binDir, ['status'], isolatedEnv);
    expect(populatedStatus.status, populatedStatus.stderr).toBe(0);
    expect(populatedStatus.stdout).toContain('Daemon PIDs:   42001');
    expect(populatedStatus.stdout).toContain('Electron PIDs: 42002 42003');
  });
});
