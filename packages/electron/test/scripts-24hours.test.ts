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

function writeStub(binDir: string, name: string, body: string): void {
  const path = join(binDir, name);
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`, 'utf8');
  chmodSync(path, 0o755);
}

function createFixtureRepo(): {
  repoRoot: string;
  binDir: string;
  startLogPath: string;
  buildLogPath: string;
  systemdLogPath: string;
} {
  const base = mkdtempSync(join(tmpdir(), '24h-sh-test-'));
  tempDirs.push(base);

  const repoRoot = join(base, 'repo');
  const binDir = join(base, 'bin');
  const startLogPath = join(base, 'start-args.log');
  const buildLogPath = join(base, 'build.log');
  const systemdLogPath = join(base, 'systemctl.log');

  mkdirSync(join(repoRoot, 'scripts'), { recursive: true });
  mkdirSync(join(repoRoot, 'build'), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(startLogPath, '', 'utf8');
  writeFileSync(systemdLogPath, '', 'utf8');

  copyFileSync(SOURCE_SCRIPT, join(repoRoot, 'scripts', '24hours.sh'));
  chmodSync(join(repoRoot, 'scripts', '24hours.sh'), 0o755);

  writeFileSync(
    join(repoRoot, 'scripts', 'start-desktop.mjs'),
    `import { appendFileSync } from 'node:fs';
if (process.env.STUB_LIFECYCLE_LOG) appendFileSync(process.env.STUB_LIFECYCLE_LOG, 'launcher\\n');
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

  // Every lifecycle test uses isolated process, network and user-service commands.
  writeStub(binDir, 'ps', 'exit 0');
  writeStub(binDir, 'curl', `[[ "\${STUB_HEALTH_READY:-0}" == "1" ]] || exit 7
printf '{"ok":true}\\n'`);
  writeStub(binDir, 'uname', 'printf "%s\\n" "${STUB_PLATFORM:-Linux}"');
  writeStub(binDir, 'systemctl', `
printf '%s\\n' "$*" >> "$(dirname "$0")/../systemctl.log"
[[ "$1" == "--user" ]] || exit 2
case "$2" in
  show)
    if [[ -z "\${STUB_SYSTEMD_PROPERTIES:-}" ]]; then
      echo 'Failed to connect to bus' >&2
      exit 1
    fi
    printf '%s\\n' "$STUB_SYSTEMD_PROPERTIES"
    ;;
  start|stop|restart) exit "\${STUB_SYSTEMD_EXIT:-0}" ;;
  *) exit 2 ;;
esac`);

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

  return { repoRoot, binDir, startLogPath, buildLogPath, systemdLogPath };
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
    timeout: 10_000,
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      TWENTYFOUR_SYSTEMD_UNIT: '24hours-daemon.service',
      TWENTYFOUR_SYSTEMD_HEALTH_TIMEOUT_S: '2',
      STUB_HEALTH_READY: '0',
      STUB_LIFECYCLE_LOG: '',
      STUB_SYSTEMD_PROPERTIES: '',
      STUB_SYSTEMD_EXIT: '0',
      STUB_PLATFORM: 'Linux',
      ...extraEnv,
    },
  });
}

function systemdProperties(repoRoot: string, overrides: Record<string, string> = {}): string {
  return Object.entries({
    LoadState: 'loaded',
    WorkingDirectory: repoRoot,
    UnitFileState: 'enabled',
    ActiveState: 'active',
    MainPID: '42001',
    ...overrides,
  })
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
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

  it('recognizes macOS Electron processes: the npm Electron.app and the renamed 24hours.app', () => {
    const { repoRoot, binDir } = createFixtureRepo();
    const isolatedTmp = mkdtempSync(join(tmpdir(), '24h-sh-mac-'));
    tempDirs.push(isolatedTmp);
    const realRepoRoot = realpathSync(repoRoot);
    // macOS 的路径是 electron/dist/Electron.app/…，原来只认 Linux 的小写路径，重启窗口时找不到旧窗口
    writeFileSync(
      join(binDir, 'ps'),
      `#!/usr/bin/env bash
printf '  43001 %s/node_modules/.pnpm/electron@45.4.1/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron .\\n' ${JSON.stringify(realRepoRoot)}
printf '  43002 %s/packages/electron/node_modules/.cache/24hours-app/24hours.app/Contents/MacOS/Electron .\\n' ${JSON.stringify(realRepoRoot)}
printf '  43003 /Applications/Other.app/Contents/MacOS/Electron .\\n'
`,
      'utf8',
    );
    chmodSync(join(binDir, 'ps'), 0o755);

    const res = runScript(repoRoot, binDir, ['status'], { TMPDIR: isolatedTmp, TWENTYFOUR_PORT: '1' });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('Electron PIDs: 43001 43002');
  });
});

describe('scripts/24hours.sh systemd user services and relative daemon paths', () => {
  it.each(['start', 'stop', 'restart'])('routes %s through the current repo user service', (cmd) => {
    for (const scope of [[], ['--daemon']]) {
      const { repoRoot, binDir, startLogPath, systemdLogPath } = createFixtureRepo();
      const unit = '24hours-test.service';
      const properties: Record<string, string> = cmd === 'start'
        ? { UnitFileState: scope.length === 0 ? 'enabled' : 'enabled-runtime', ActiveState: 'inactive', MainPID: '0' }
        : { UnitFileState: 'disabled', ActiveState: cmd === 'restart' ? 'activating' : 'active' };
      const res = runScript(repoRoot, binDir, [cmd, ...scope], {
        TWENTYFOUR_SYSTEMD_UNIT: unit,
        STUB_SYSTEMD_PROPERTIES: systemdProperties(`${repoRoot}/./`, properties),
        STUB_HEALTH_READY: cmd !== 'stop' && scope.length === 0 ? '1' : '0',
      });
      expect(res.status, res.stderr).toBe(0);
      const calls = readFileSync(systemdLogPath, 'utf8').trim().split('\n');
      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatch(/^--user show /);
      expect(calls[0]).toContain(`-- ${unit}`);
      expect(calls[1]).toBe(`--user ${cmd} -- ${unit}`);
      expect(readFileSync(startLogPath, 'utf8').trim()).toBe(
        cmd !== 'stop' && scope.length === 0 ? '["--electron-only","--detach"]' : '',
      );
    }
  });

  it('waits for daemon health after systemd restart before launching Electron', () => {
    const { repoRoot, binDir, startLogPath, systemdLogPath } = createFixtureRepo();
    writeStub(binDir, 'curl', `
log="$(dirname "$0")/../systemctl.log"
[[ "$*" == *"Authorization: Bearer fixture-token"* && "$*" == *"http://127.0.0.1:1/api/health" ]] || exit 2
case "$(grep -c '^health:' "$log" || true)" in
  0) echo 'health:unreachable' >> "$log"; exit 7 ;;
  1) echo 'health:unready' >> "$log"; printf '{"ok":false}\\n' ;;
  *) echo 'health:ready' >> "$log"; printf '{"ok": true}\\n' ;;
esac`);
    const res = runScript(repoRoot, binDir, ['restart'], {
      STUB_SYSTEMD_PROPERTIES: systemdProperties(repoRoot),
      STUB_LIFECYCLE_LOG: systemdLogPath,
      TWENTYFOUR_HOST: '127.0.0.1',
      TWENTYFOUR_PORT: '1',
      TWENTYFOUR_AUTH_TOKEN: 'fixture-token',
      TWENTYFOUR_SYSTEMD_HEALTH_TIMEOUT_S: '5',
    });
    expect(res.status, res.stderr).toBe(0);
    const events = readFileSync(systemdLogPath, 'utf8').trim().split('\n');
    expect(events[0]).toMatch(/^--user show /);
    expect(events.slice(1)).toEqual([
      '--user restart -- 24hours-daemon.service',
      'health:unreachable',
      'health:unready',
      'health:ready',
      'launcher',
    ]);
    expect(readFileSync(startLogPath, 'utf8').trim()).toBe('["--electron-only","--detach"]');
  });

  it('fails without launching Electron when systemd daemon health times out', () => {
    const { repoRoot, binDir, startLogPath, systemdLogPath } = createFixtureRepo();
    writeStub(binDir, 'curl', `
echo 'health:unreachable' >> "$(dirname "$0")/../systemctl.log"
exit 7`);
    const res = runScript(repoRoot, binDir, ['restart'], {
      STUB_SYSTEMD_PROPERTIES: systemdProperties(repoRoot),
      STUB_LIFECYCLE_LOG: systemdLogPath,
      TWENTYFOUR_SYSTEMD_HEALTH_TIMEOUT_S: '1',
    });
    expect(res.status, res.stderr).toBe(1);
    expect(res.stderr).toContain('Daemon did not become healthy');
    expect(res.stderr).toContain('within 1s');
    expect(readFileSync(startLogPath, 'utf8')).toBe('');
    const events = readFileSync(systemdLogPath, 'utf8').trim().split('\n');
    expect(events[1]).toBe('--user restart -- 24hours-daemon.service');
    expect(events.length).toBeGreaterThan(2);
    expect(events.slice(2).every((event) => event === 'health:unreachable')).toBe(true);
  });

  it.each([
    ['active', '42001', '42001'],
    ['inactive', '0', '(not running)'],
    ['reloading', 'invalid', '(not running)'],
  ])('reports systemd state %s and valid MainPID', (state, mainPid, expectedPids) => {
    const { repoRoot, binDir, systemdLogPath } = createFixtureRepo();
    const res = runScript(repoRoot, binDir, ['status'], {
      STUB_SYSTEMD_PROPERTIES: systemdProperties(repoRoot, { ActiveState: state, MainPID: mainPid }),
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`Daemon PIDs:   ${expectedPids}`);
    expect(res.stdout).toContain(`Daemon service: 24hours-daemon.service (systemd --user, ${state})`);
    expect(readFileSync(systemdLogPath, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('falls back quietly for unrelated or unmanaged units and an unavailable user bus', () => {
    const { repoRoot, binDir, startLogPath, systemdLogPath } = createFixtureRepo();
    const otherRoot = `${repoRoot}-other`;
    mkdirSync(otherRoot);
    for (const properties of [
      systemdProperties(otherRoot),
      systemdProperties(repoRoot, { LoadState: 'not-found' }),
      systemdProperties(repoRoot, { UnitFileState: 'disabled', ActiveState: 'inactive' }),
      '',
    ]) {
      writeFileSync(startLogPath, '', 'utf8');
      writeFileSync(systemdLogPath, '', 'utf8');
      const res = runScript(repoRoot, binDir, ['restart', '--daemon'], {
        STUB_SYSTEMD_PROPERTIES: properties,
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stderr).toBe('');
      const calls = readFileSync(systemdLogPath, 'utf8').trim().split('\n');
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatch(/^--user show /);
      expect(readFileSync(startLogPath, 'utf8').trim()).toBe('["--daemon-only","--detach"]');
    }
  });

  it('preserves UI-only, foreground and non-Linux lifecycle commands', () => {
    const { repoRoot, binDir, startLogPath, systemdLogPath } = createFixtureRepo();
    const env = { STUB_SYSTEMD_PROPERTIES: systemdProperties(repoRoot) };
    for (const args of [
      ['start', '--ui'], ['stop', '--ui'], ['restart', '--ui'],
      ['start', '--fg'], ['restart', '--daemon', '--fg'],
    ]) {
      const res = runScript(repoRoot, binDir, args, env);
      expect(res.status, res.stderr).toBe(0);
    }
    const darwin = runScript(repoRoot, binDir, ['restart', '--daemon'], { ...env, STUB_PLATFORM: 'Darwin' });
    expect(darwin.status, darwin.stderr).toBe(0);
    expect(readFileSync(systemdLogPath, 'utf8')).toBe('');
    expect(readFileSync(startLogPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))).toEqual([
      ['--electron-only', '--detach'],
      ['--electron-only', '--detach'],
      [],
      ['--daemon-only'],
      ['--daemon-only', '--detach'],
    ]);
  });

  it('propagates a failing systemd restart without invoking the standalone launcher', () => {
    const { repoRoot, binDir, startLogPath } = createFixtureRepo();
    const res = runScript(repoRoot, binDir, ['restart'], {
      STUB_SYSTEMD_PROPERTIES: systemdProperties(repoRoot),
      STUB_SYSTEMD_EXIT: '23',
    });
    expect(res.status).toBe(23);
    expect(readFileSync(startLogPath, 'utf8')).toBe('');
  });

  it.each(['Linux', 'Darwin'])('matches relative daemon entrypoints only in the current repo on %s', (platform) => {
    const { repoRoot, binDir } = createFixtureRepo();
    const realRoot = realpathSync(repoRoot);
    const otherRoot = `${realRoot}-other`;
    mkdirSync(otherRoot);
    writeStub(binDir, 'ps', `printf '%s\\n' \\
  '42001 node packages/daemon/dist/index.js' \\
  '42002 /usr/bin/node --enable-source-maps ./packages/daemon/dist/index.js' \\
  '42003 node packages/daemon/dist/index.js' \\
  '42004 node packages/daemon/dist/index.js' \\
  '42005 node other.js packages/daemon/dist/index.js' \\
  '42006 node packages/daemon/dist/index.js.old' \\
  '42007 vim packages/daemon/dist/index.js'`);
    writeStub(binDir, 'readlink', `
case "$2" in
  /proc/42001/cwd|/proc/42002/cwd|/proc/42005/cwd|/proc/42006/cwd|/proc/42007/cwd) printf '%s\\n' "$STUB_REPO_CWD" ;;
  /proc/42003/cwd) printf '%s\\n' "$STUB_OTHER_CWD" ;;
  /proc/*/cwd) exit 1 ;;
  *) command -p readlink "$@" ;;
esac`);
    writeStub(binDir, 'lsof', `
case "$3" in
  42001|42002|42005|42006|42007) printf 'p%s\\nfcwd\\nn%s\\n' "$3" "$STUB_REPO_CWD" ;;
  42003) printf 'p%s\\nfcwd\\nn%s\\n' "$3" "$STUB_OTHER_CWD" ;;
  *) exit 1 ;;
esac`);
    const res = runScript(repoRoot, binDir, ['status'], {
      STUB_PLATFORM: platform,
      STUB_REPO_CWD: realRoot,
      STUB_OTHER_CWD: otherRoot,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.split('\n').find((line) => line.startsWith('  Daemon PIDs:'))).toBe(
      '  Daemon PIDs:   42001 42002',
    );
  });
});
