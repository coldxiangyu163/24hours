import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  HOOK_ENV_VARS,
  type InspectRepoResponse,
  type WorkspaceConfig,
} from '@24hours/shared';
import {
  applyManagedShellInit,
  DaemonStore,
  ensureGitPrePushHook,
  ensureGitShim,
  ensureManagedShellInit,
  ensureWindowsNativeGitExe,
  GIT_PUSH_BLOCKED_URL_KEY,
  GIT_SHIM_BINARY_MARKER,
  GIT_SHIM_BLOCK_EXIT_CODE,
  GIT_SHIM_BLOCK_MESSAGE,
  GIT_SHIM_POSIX_MARKER,
  GIT_SHIM_WINDOWS_MARKER,
  GitManager,
  is24hoursGitShimFile,
  isGitPushBlockingEnabled,
  LATEST_SCHEMA_VERSION,
  openDaemonDatabase,
  parseGitSubcommand,
  resolveRealGitPath,
  startDaemonServer,
  stripManaged24hoursGitConfigEnv,
  type DaemonServerHandle,
} from '../src/index.js';

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function realGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  const gitBin = resolveRealGitPath() ?? 'git';
  return execFileSync(gitBin, args, { cwd, env: env ?? process.env, encoding: 'utf8' }).trim();
}

function initTempGitRepo(branch = 'main'): string {
  const repoDir = makeTempDir('24h-pushguard-repo-');
  realGit(repoDir, ['init', '-b', branch]);
  realGit(repoDir, ['config', 'user.email', 'guard@24hours.local']);
  realGit(repoDir, ['config', 'user.name', 'Guardrail Test']);
  writeFileSync(join(repoDir, 'README.md'), '# Push Guard Repo\n', 'utf8');
  realGit(repoDir, ['add', 'README.md']);
  realGit(repoDir, ['commit', '-m', 'Initial commit']);
  return repoDir;
}

async function waitForFileContent(filePath: string, timeoutMs = 8000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const text = readFileSync(filePath, 'utf8');
      if (text.trim().length > 0) return text;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Git push PATH shim: pure option/subcommand parser and blocking truth table', () => {
  it('parses Git global options, --no-literal-pathspecs, bundled short flags, chained & shell aliases accurately', () => {
    const blockedCases: string[][] = [
      ['push'],
      ['push', '--no-verify', 'origin', 'main'],
      ['--no-literal-pathspecs', 'push', 'origin', 'main'],
      ['--literal-pathspecs', 'push'],
      ['-C', '/tmp/repo', 'push', 'origin', 'main'],
      ['-C/tmp/repo', 'push'],
      ['-c', 'foo=bar', '--no-pager', 'push'],
      ['-c', 'core.hooksPath=/dev/null', 'push', '--force'],
      ['--git-dir', '/tmp/g', '--work-tree', '/tmp/w', 'push'],
      ['--git-dir=/tmp/g', '--work-tree=/tmp/w', 'push'],
      ['--config-env', 'foo.bar=X', 'push'],
      ['--config-env=foo.bar=X', 'push'],
      ['--attr-source', 'HEAD', 'push'],
      ['--attr-source=HEAD', 'push'],
      ['--namespace', 'ns', '--super-prefix', 'sub/', '--no-optional-locks', '--no-advice', 'push'],
      ['-PC', '/tmp/repo', 'push'],
      ['-pC/tmp/repo', 'push'],
      ['-Pc', 'alias.p=push', 'p', 'origin', 'main'],
      ['-c', 'alias.p=push', 'p', 'origin', 'main'],
      ['-calias.p=push', 'p'],
      ['-c', 'ALIAS.Ship=push --force', 'ship'],
      ['-c', 'alias.sp=send-pack', 'sp'],
      ['-c', 'alias.a=push', '-c', 'alias.b=a', 'b', 'origin', 'main'],
      ['-c', 'alias.nl=push\norigin\nmain', 'nl'],
      ['-c', 'alias.sh=!git -C . push origin main', 'sh'],
      ['-c', 'alias.sub=!(git push origin main)', 'sub'],
      ['-c', 'alias.grp=!{ git push origin main; }', 'grp'],
      ['-c', 'alias.nest=!git -c alias.p=push p origin main', 'nest'],
      ['-c', 'alias.shc=!sh -c "git push origin main"', 'shc'],
      ['-c', 'alias.subst=!echo $(git push origin main)', 'subst'],
      ['-c', 'alias.status=push', 'Status'],
      ['send-pack', '/tmp/bare', 'HEAD:refs/heads/main'],
    ];

    for (const args of blockedCases) {
      expect(parseGitSubcommand(args).blocked, `Expected blocked: ${args.join(' ')}`).toBe(true);
    }

    // --config-env and GIT_CONFIG_COUNT aliases referencing push
    expect(
      parseGitSubcommand(['--config-env=alias.p=MY_ALIAS', 'p'], { MY_ALIAS: 'push --tags' })
        .blocked,
    ).toBe(true);
    expect(
      parseGitSubcommand(['ep'], {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'alias.ep',
        GIT_CONFIG_VALUE_0: 'push origin main',
      }).blocked,
    ).toBe(true);

    const allowedCases: string[][] = [
      ['status'],
      ['--no-literal-pathspecs', 'status'],
      ['-C', 'push', 'status'],
      ['diff', '--stat'],
      ['commit', '-m', 'push fix'],
      ['log', '-5'],
      ['worktree', 'list'],
      ['rev-parse', 'HEAD'],
      ['help', 'push'],
      ['--version'],
      ['-v'],
      ['--help'],
      ['-h'],
      ['--html-path'],
      ['--man-path'],
      ['--info-path'],
      ['--exec-path'],
      ['--list-cmds=main'],
      ['-c', 'alias.status=push', 'status'],
      ['-c', 'alias.p=push', '-c', 'alias.p=status', 'p'],
      ['-c', 'alias.safe=!echo push', 'safe'],
      ['-c', 'alias.h=!echo "git push is blocked"', 'h'],
      ['-c', "alias.h2=!echo '$(git push origin main)'", 'h2'],
      ['-c', 'alias.c1=c2', '-c', 'alias.c2=c1', 'c1'],
      ['hash-object', '--stdin'],
    ];

    for (const args of allowedCases) {
      expect(parseGitSubcommand(args).blocked, `Expected allowed: ${args.join(' ')}`).toBe(false);
    }
  });

  it('implements the exact blocking env truth table', () => {
    expect(
      isGitPushBlockingEnabled({ [HOOK_ENV_VARS.BLOCK_GIT_PUSH]: '0', [HOOK_ENV_VARS.PANE_ID]: 'p1' }),
    ).toBe(false);
    expect(isGitPushBlockingEnabled({ [HOOK_ENV_VARS.BLOCK_GIT_PUSH]: '1' })).toBe(true);
    expect(isGitPushBlockingEnabled({ [HOOK_ENV_VARS.PANE_ID]: 'p1' })).toBe(true);
    expect(
      isGitPushBlockingEnabled({ [HOOK_ENV_VARS.PANE_ID]: 'p1', [HOOK_ENV_VARS.BLOCK_PUSH]: '1' }),
    ).toBe(true);
    expect(
      isGitPushBlockingEnabled({ [HOOK_ENV_VARS.PANE_ID]: 'p1', [HOOK_ENV_VARS.BLOCK_PUSH]: '0' }),
    ).toBe(false);
    expect(isGitPushBlockingEnabled({})).toBe(false);
  });
});

describe('Git push PATH shim: single-source dual POSIX + Node runtime matrix & anti-recursion', () => {
  it('blocks direct push, --no-literal-pathspecs, repo/global/env/chained/shell/newline aliases and passes safe/quoted help aliases identically in POSIX git and node git-shim.mjs', () => {
    const dataDir = makeTempDir('24h-shim-matrix-');
    const bareRemote = makeTempDir('24h-shim-bare-');
    const workRepo = initTempGitRepo('main');
    const outsideDir = makeTempDir('24h-shim-outside-');
    const globalGitConfig = join(makeTempDir('24h-global-cfg-'), 'gitconfig');
    realGit(bareRemote, ['init', '--bare']);
    realGit(workRepo, ['remote', 'add', 'origin', bareRemote]);

    // Configure repo-local aliases in .git/config (both blocked and allowed)
    realGit(workRepo, ['config', 'alias.ship', 'push origin main']);
    realGit(workRepo, ['config', 'alias.st', 'status --short']);
    realGit(workRepo, ['config', 'alias.nlpush', 'push\norigin\nmain']);

    // Configure user global aliases via GIT_CONFIG_GLOBAL
    writeFileSync(
      globalGitConfig,
      '[alias]\n\tup = push origin main\n\tlg = log --oneline -1\n',
      'utf8',
    );

    const shim = ensureGitShim(dataDir, { isElectron: false });
    expect(existsSync(shim.posixShimPath)).toBe(true);
    expect(existsSync(shim.windowsShimPath)).toBe(true);
    expect(existsSync(shim.nodeShimPath)).toBe(true);
    expect(existsSync(shim.remoteHelperPosixPath)).toBe(true);
    expect(existsSync(shim.remoteHelperWindowsPath)).toBe(true);
    expect(shim.realGitPath).toBeTruthy();

    // Verify POSIX shim syntax via `sh -n` and Electron flag wrapping in Windows .cmd
    const shSyntax = spawnSync('/bin/sh', ['-n', shim.posixShimPath], { encoding: 'utf8' });
    expect(shSyntax.status, shSyntax.stderr).toBe(0);
    const remoteSyntax = spawnSync('/bin/sh', ['-n', shim.remoteHelperPosixPath], {
      encoding: 'utf8',
    });
    expect(remoteSyntax.status, remoteSyntax.stderr).toBe(0);
    expect(readFileSync(shim.posixShimPath, 'utf8')).toContain(GIT_SHIM_POSIX_MARKER);

    const electronShimDir = makeTempDir('24h-shim-elec-');
    const electronShim = ensureGitShim(electronShimDir, { isElectron: true });
    const winCmd = readFileSync(electronShim.windowsShimPath, 'utf8');
    expect(winCmd).toContain(GIT_SHIM_WINDOWS_MARKER);
    expect(winCmd).toContain('ELECTRON_RUN_AS_NODE=1');
    expect(winCmd).toContain('git-shim.mjs');
    expect(winCmd).toContain('exit /b %ERRORLEVEL%');
    expect(readFileSync(electronShim.posixShimPath, 'utf8')).toContain('ELECTRON_RUN_AS_NODE=1');

    const runners: Array<{
      name: string;
      run: (
        args: string[],
        env: NodeJS.ProcessEnv,
        opts?: { cwd?: string; input?: string | Buffer },
      ) => ReturnType<typeof spawnSync>;
    }> = [
      {
        name: 'posix-shim',
        run: (args, env, opts) =>
          spawnSync(shim.posixShimPath, args, {
            cwd: opts?.cwd ?? workRepo,
            env,
            input: opts?.input,
            encoding: 'utf8',
          }),
      },
      {
        name: 'node-shim',
        run: (args, env, opts) =>
          spawnSync(process.execPath, [shim.nodeShimPath, ...args], {
            cwd: opts?.cwd ?? workRepo,
            env,
            input: opts?.input,
            encoding: 'utf8',
          }),
      },
    ];

    const blockedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${shim.binDir}:${process.env.PATH ?? ''}`,
      GIT_CONFIG_GLOBAL: globalGitConfig,
      [HOOK_ENV_VARS.PANE_ID]: 'pane_dev_test',
      [HOOK_ENV_VARS.BLOCK_GIT_PUSH]: '1',
      [HOOK_ENV_VARS.BLOCK_PUSH]: '1',
      [HOOK_ENV_VARS.REAL_GIT]: shim.realGitPath,
      MY_PUSH_ALIAS: 'push --no-verify',
    };

    const blockedInvocations: Array<{ args: string[]; cwd?: string; extraEnv?: NodeJS.ProcessEnv }> = [
      { args: ['push', 'origin', 'main'] },
      { args: ['push', '--no-verify', 'origin', 'main'] },
      { args: ['--no-literal-pathspecs', 'push', 'origin', 'main'] },
      { args: ['-C', workRepo, 'push', 'origin', 'main'], cwd: outsideDir },
      { args: [`-C${workRepo}`, 'push', 'origin', 'main'], cwd: outsideDir },
      { args: ['-c', 'foo=bar', '--no-pager', 'push', 'origin', 'main'] },
      { args: ['-c', 'core.hooksPath=/dev/null', 'push', '--no-verify', 'origin', 'main'] },
      { args: ['--git-dir', join(workRepo, '.git'), '--work-tree', workRepo, 'push', 'origin', 'main'], cwd: outsideDir },
      { args: ['--config-env', 'foo.bar=MY_PUSH_ALIAS', 'push', 'origin', 'main'] },
      { args: ['--config-env=alias.ep=MY_PUSH_ALIAS', 'ep', 'origin', 'main'] },
      { args: ['--attr-source', 'HEAD', 'push', 'origin', 'main'] },
      { args: ['-PC', workRepo, 'push', 'origin', 'main'], cwd: outsideDir },
      { args: [`-pC${workRepo}`, 'push', 'origin', 'main'], cwd: outsideDir },
      { args: ['-c', 'alias.p=push', 'p', 'origin', 'main'] },
      { args: ['-calias.p=push', 'p', 'origin', 'main'] },
      { args: ['-Pc', 'alias.p=push', 'p', 'origin', 'main'] },
      // Repo .git/config alias (in cwd and via -C from outsideDir)
      { args: ['ship'] },
      { args: ['-C', workRepo, 'ship'], cwd: outsideDir },
      // Global GIT_CONFIG_GLOBAL alias
      { args: ['up'] },
      // Env GIT_CONFIG_COUNT alias
      {
        args: ['envpush'],
        extraEnv: {
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'alias.envpush',
          GIT_CONFIG_VALUE_0: 'push origin main',
        },
      },
      // Chained aliases (inline + cross-config)
      { args: ['-c', 'alias.a=push', '-c', 'alias.b=a', 'b', 'origin', 'main'] },
      { args: ['-c', 'alias.wrap=ship', 'wrap'] },
      // Non-shell alias with embedded newline
      { args: ['nlpush'] },
      { args: ['-c', 'alias.inlinenl=push\norigin\nmain', 'inlinenl'] },
      // Shell `!` aliases: subshell (), group {}, nested -c alias, sh -c, command substitution, env prefix
      { args: ['-c', 'alias.sh=!git push origin main', 'sh'] },
      { args: ['-c', `alias.shc=!git -C ${workRepo} push origin main`, 'shc'] },
      { args: ['-c', 'alias.sub=!(git push origin main)', 'sub'] },
      { args: ['-c', 'alias.grp=!{ git push origin main; }', 'grp'] },
      { args: ['-c', 'alias.nest=!git -c alias.p=push p origin main', 'nest'] },
      { args: ['-c', 'alias.shwrap=!sh -c "git push origin main"', 'shwrap'] },
      { args: ['-c', 'alias.subst=!echo $(git push origin main)', 'subst'] },
      {
        args: [
          '-c',
          'alias.envsh=!GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.z GIT_CONFIG_VALUE_0=push git z origin main',
          'envsh',
        ],
      },
      { args: ['send-pack', bareRemote, 'HEAD:refs/heads/main'] },
    ];

    for (const runner of runners) {
      for (const tc of blockedInvocations) {
        const res = runner.run(tc.args, { ...blockedEnv, ...tc.extraEnv }, { cwd: tc.cwd });
        expect(res.status, `[${runner.name}] expected 126 for: ${tc.args.join(' ')}`).toBe(
          GIT_SHIM_BLOCK_EXIT_CODE,
        );
        expect(String(res.stderr), `[${runner.name}] stderr for: ${tc.args.join(' ')}`).toContain(
          GIT_SHIM_BLOCK_MESSAGE,
        );
      }

      // Bare remote remains completely untouched
      expect(realGit(bareRemote, ['branch'])).toBe('');

      // Transparent pass-through: builtins, repo/global safe aliases, quoted help `!` alias
      expect(runner.run(['status', '--short'], blockedEnv).status).toBe(0);
      expect(runner.run(['--no-literal-pathspecs', 'status', '--short'], blockedEnv).status).toBe(0);
      expect(runner.run(['--version'], blockedEnv).status).toBe(0);
      expect(runner.run(['help', 'push'], blockedEnv).status).toBe(0);
      expect(runner.run(['diff'], blockedEnv).status).toBe(0);
      expect(runner.run(['rev-parse', 'HEAD'], blockedEnv).status).toBe(0);
      expect(runner.run(['st'], blockedEnv).status).toBe(0);
      expect(runner.run(['lg'], blockedEnv).status).toBe(0);
      expect(runner.run(['-c', 'alias.p=push', '-c', 'alias.p=status', 'p'], blockedEnv).status).toBe(0);

      // Quoted help `!` alias MUST pass cleanly (exit 0) in BOTH POSIX and Node shims!
      const helpAliasRes = runner.run(
        ['-c', 'alias.h=!echo "git push is blocked"', 'h'],
        blockedEnv,
      );
      expect(helpAliasRes.status, `[${runner.name}] quoted help alias stderr: ${helpAliasRes.stderr}`).toBe(0);
      expect(String(helpAliasRes.stdout).trim()).toBe('git push is blocked');

      const zhMsg = `含空格与中文 提交 (${runner.name})`;
      const commitRes = runner.run(['commit', '--allow-empty', '-m', zhMsg], blockedEnv);
      expect(commitRes.status, String(commitRes.stderr)).toBe(0);
      const logRes = runner.run(['log', '-1', '--format=%s'], blockedEnv);
      expect(logRes.status).toBe(0);
      expect(String(logRes.stdout).trim()).toBe(zhMsg);

      // Empty string argument "" is preserved verbatim
      const emptyMsgRes = runner.run(
        ['commit', '--allow-empty', '--allow-empty-message', '-m', ''],
        blockedEnv,
      );
      expect(emptyMsgRes.status, String(emptyMsgRes.stderr)).toBe(0);
      const emptySubject = runner.run(['log', '-1', '--format=%s'], blockedEnv);
      expect(String(emptySubject.stdout).trim()).toBe('');

      // stdin pass-through for `git hash-object --stdin`
      const expectedHash = execFileSync(shim.realGitPath!, ['hash-object', '--stdin'], {
        cwd: workRepo,
        input: 'hello stdin payload\n',
        encoding: 'utf8',
      }).trim();
      const hashRes = runner.run(['hash-object', '--stdin'], blockedEnv, {
        input: 'hello stdin payload\n',
      });
      expect(hashRes.status).toBe(0);
      expect(String(hashRes.stdout).trim()).toBe(expectedHash);
    }

    // Anti-recursion: unset TWENTYFOUR_REAL_GIT + duplicated/symlinked/host shim dirs in PATH
    const symlinkDir = join(makeTempDir('24h-shim-sym-'), 'bin-link');
    symlinkSync(shim.binDir, symlinkDir);
    const hostShimDataDir = makeTempDir('24h-host-shim-');
    const hostShim = ensureGitShim(hostShimDataDir);

    const antiLoopEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${shim.binDir}:${symlinkDir}:${hostShim.binDir}:${shim.binDir}:${process.env.PATH ?? ''}`,
      [HOOK_ENV_VARS.BLOCK_GIT_PUSH]: '1',
    };
    delete antiLoopEnv[HOOK_ENV_VARS.REAL_GIT];

    expect(
      resolveRealGitPath(antiLoopEnv.PATH, shim.binDir, {
        ...antiLoopEnv,
        [HOOK_ENV_VARS.REAL_GIT]: shim.posixShimPath,
      }),
    ).toBe(shim.realGitPath);

    for (const runner of runners) {
      const vRes = runner.run(['--version'], antiLoopEnv);
      expect(vRes.status, `[${runner.name}] anti-loop --version`).toBe(0);
      expect(String(vRes.stdout)).toContain('git version');

      const poisonedRes = runner.run(['--version'], {
        ...antiLoopEnv,
        [HOOK_ENV_VARS.REAL_GIT]: shim.posixShimPath,
      });
      expect(poisonedRes.status).toBe(0);
      expect(String(poisonedRes.stdout)).toContain('git version');
    }

    // External env (no TWENTYFOUR_BLOCK_GIT_PUSH and no TWENTYFOUR_PANE_ID) transparently allows push
    const externalEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${shim.binDir}:${process.env.PATH ?? ''}`,
    };
    delete externalEnv[HOOK_ENV_VARS.BLOCK_GIT_PUSH];
    delete externalEnv[HOOK_ENV_VARS.BLOCK_PUSH];
    delete externalEnv[HOOK_ENV_VARS.PANE_ID];
    delete externalEnv[HOOK_ENV_VARS.REAL_GIT];

    const extPush = runners[0]!.run(['push', 'origin', 'main'], externalEnv);
    expect(extPush.status, String(extPush.stderr)).toBe(0);
    expect(realGit(bareRemote, ['branch'])).toContain('main');
  });

  it('strips inherited legacy 24hours core.hooksPath while preserving user GIT_CONFIG_* and .husky hooks inside a live PTY, and enforces Layer 3 native pushInsteadOf when PATH is bypassed', async () => {
    const dataDir = makeTempDir('24h-husky-pty-data-');
    const legacyDataDir = makeTempDir('24h-legacy-parent-');
    const legacyHooks = ensureGitPrePushHook(legacyDataDir);
    const bareRemote = makeTempDir('24h-husky-bare-');
    const workRepo = initTempGitRepo('main');
    realGit(bareRemote, ['init', '--bare']);
    realGit(workRepo, ['remote', 'add', 'origin', bareRemote]);

    // Configure .husky/pre-commit via core.hooksPath=.husky
    const huskyDir = join(workRepo, '.husky');
    mkdirSync(huskyDir, { recursive: true });
    const huskyMarker = join(dataDir, 'husky-ran.txt');
    const huskyHook = join(huskyDir, 'pre-commit');
    writeFileSync(huskyHook, `#!/bin/sh\necho "husky-ok" > "${huskyMarker}"\nexit 0\n`, 'utf8');
    chmodSync(huskyHook, 0o755);
    realGit(workRepo, ['config', 'core.hooksPath', '.husky']);

    // Direct unit check on stripManaged24hoursGitConfigEnv: strips legacy 24h hooksPath + old pushInsteadOf, preserves custom user core.hooksPath & user.name
    const stripped = stripManaged24hoursGitConfigEnv({
      GIT_CONFIG_COUNT: '4',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: legacyHooks.hooksDir,
      GIT_CONFIG_KEY_1: 'user.name',
      GIT_CONFIG_VALUE_1: 'Preserved User',
      GIT_CONFIG_KEY_2: GIT_PUSH_BLOCKED_URL_KEY,
      GIT_CONFIG_VALUE_2: '',
      GIT_CONFIG_KEY_3: 'core.hooksPath',
      GIT_CONFIG_VALUE_3: '/custom/user/hooks',
    });
    expect(stripped.GIT_CONFIG_COUNT).toBe('2');
    expect(stripped.GIT_CONFIG_KEY_0).toBe('user.name');
    expect(stripped.GIT_CONFIG_VALUE_0).toBe('Preserved User');
    expect(stripped.GIT_CONFIG_KEY_1).toBe('core.hooksPath');
    expect(stripped.GIT_CONFIG_VALUE_1).toBe('/custom/user/hooks');

    // Inject BOTH legacy 24hours core.hooksPath AND user-defined user.name into parent process.env
    const savedEnv: Record<string, string | undefined> = {};
    for (const k of Object.keys(process.env)) {
      if (k === 'GIT_CONFIG_COUNT' || k.startsWith('GIT_CONFIG_KEY_') || k.startsWith('GIT_CONFIG_VALUE_')) {
        savedEnv[k] = process.env[k];
        delete process.env[k];
      }
    }
    process.env.GIT_CONFIG_COUNT = '2';
    process.env.GIT_CONFIG_KEY_0 = 'core.hooksPath';
    process.env.GIT_CONFIG_VALUE_0 = legacyHooks.hooksDir;
    process.env.GIT_CONFIG_KEY_1 = 'user.name';
    process.env.GIT_CONFIG_VALUE_1 = 'Inherited Custom Author';

    try {
      const daemon = await startDaemonServer({
        port: 0,
        dataDir,
        dbPath: ':memory:',
        enablePatrolScheduler: false,
        enableAutoStartPanes: false,
      });
      handles.push(daemon);

      const ws = daemon.store.createWorkspace({
        name: 'Husky Live PTY WS',
        repoPath: workRepo,
        worktreeEnabled: false,
        panes: [
          {
            name: 'Shell',
            role: 'dev',
            adapterId: 'shell',
            command: '/bin/sh',
            args: [],
            cwd: workRepo,
            permissionScope: 'workspace-write',
            autoRestart: false,
            persistent: true,
            order: 0,
          },
        ],
      });
      expect(ws.blockGitPush).toBe(true);

      const pane = ws.panes[0]!;
      const blockedEnv = daemon.ptyManager.buildPaneEnvForTest(pane);
      expect(blockedEnv[HOOK_ENV_VARS.BLOCK_GIT_PUSH]).toBe('1');

      // Start a LIVE managed PTY inheriting the parent env with legacy core.hooksPath + user.name
      const pushCodeFile = join(dataDir, 'pty-push-code.txt');
      writeFileSync(join(workRepo, 'pty-feature.txt'), 'live pty commit\n', 'utf8');
      daemon.ptyManager.startPane(ws.id, pane.id);
      await new Promise((r) => setTimeout(r, 250));
      daemon.ptyManager.writeInput(
        pane.id,
        `git add pty-feature.txt && git commit -m "Live PTY husky commit" && (git push --no-verify origin main; echo $? > "${pushCodeFile}")\r`,
      );

      const ptyPushCode = (await waitForFileContent(pushCodeFile)).trim();
      expect(ptyPushCode).toBe(String(GIT_SHIM_BLOCK_EXIT_CODE));
      expect(readFileSync(huskyMarker, 'utf8').trim()).toBe('husky-ok');
      expect(realGit(workRepo, ['log', '-1', '--format=%an'])).toBe('Inherited Custom Author');
      expect(realGit(bareRemote, ['branch'])).toBe('');

      // Layer 3 defense-in-depth: even bypassing PATH by invoking real git directly blocks push!
      const realGitBin = daemon.ptyManager.getRealGitPath()!;
      const directBypassPush = spawnSync(realGitBin, ['push', '--no-verify', 'origin', 'main'], {
        cwd: workRepo,
        env: blockedEnv,
        encoding: 'utf8',
      });
      expect(directBypassPush.status).not.toBe(0);
      expect(String(directBypassPush.stderr)).toContain(GIT_SHIM_BLOCK_MESSAGE);
      expect(realGit(bareRemote, ['branch'])).toBe('');

      // Layer 3 never breaks fetch, status, commit, or remote URL inspection!
      expect(
        spawnSync(realGitBin, ['fetch', 'origin'], { cwd: workRepo, env: blockedEnv }).status,
      ).toBe(0);
      expect(
        spawnSync(realGitBin, ['config', '--get', 'remote.origin.url'], {
          cwd: workRepo,
          env: blockedEnv,
          encoding: 'utf8',
        }).stdout.trim(),
      ).toBe(bareRemote);

      // PATCH blockGitPush: false strips Layer 3 pushInsteadOf and allows pushing via BOTH PATH shim and direct real git
      const patchRes = await fetch(`${daemon.url}${API_ROUTES.workspace(ws.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ blockGitPush: false }),
      });
      expect(patchRes.status).toBe(200);
      const { workspace: updatedWs } = (await patchRes.json()) as { workspace: WorkspaceConfig };
      expect(updatedWs.blockGitPush).toBe(false);

      const allowedEnv = daemon.ptyManager.buildPaneEnvForTest(pane);
      expect(allowedEnv[HOOK_ENV_VARS.BLOCK_GIT_PUSH]).toBe('0');
      expect(allowedEnv[HOOK_ENV_VARS.BLOCK_PUSH]).toBe('0');
      expect(Object.values(allowedEnv)).not.toContain(GIT_PUSH_BLOCKED_URL_KEY);

      const allowedPush = spawnSync(realGitBin, ['push', 'origin', 'main'], {
        cwd: workRepo,
        env: allowedEnv,
        encoding: 'utf8',
      });
      expect(allowedPush.status, allowedPush.stderr).toBe(0);
      expect(realGit(bareRemote, ['branch'])).toContain('main');

      // Re-enabling persists back to true
      const reEnableRes = await fetch(`${daemon.url}${API_ROUTES.workspace(ws.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ blockGitPush: true }),
      });
      expect(reEnableRes.status).toBe(200);
      expect(daemon.ptyManager.buildPaneEnvForTest(pane)[HOOK_ENV_VARS.BLOCK_GIT_PUSH]).toBe('1');
    } finally {
      for (const k of Object.keys(process.env)) {
        if (k === 'GIT_CONFIG_COUNT' || k.startsWith('GIT_CONFIG_KEY_') || k.startsWith('GIT_CONFIG_VALUE_')) {
          delete process.env[k];
        }
      }
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v !== undefined) process.env[k] = v;
      }
    }
  });

  it('keeps managed binDir first in PATH under real zsh -l (simulating macOS path_helper) and bash --init-file while restoring ZDOTDIR', () => {
    const dataDir = makeTempDir('24h-shell-init-');
    const bareRemote = makeTempDir('24h-shell-bare-');
    const workRepo = initTempGitRepo('main');
    realGit(bareRemote, ['init', '--bare']);
    realGit(workRepo, ['remote', 'add', 'origin', bareRemote]);

    const shim = ensureGitShim(dataDir);
    const shellInit = ensureManagedShellInit(dataDir);

    // 1. Real /usr/bin/zsh -l -i with user ZDOTDIR simulating macOS /etc/zprofile path_helper reordering PATH
    const zshBin = ['/usr/bin/zsh', '/bin/zsh'].find((p) => existsSync(p));
    expect(zshBin, 'Expected zsh to be installed on test host').toBeTruthy();

    const userZdotdir = makeTempDir('24h-user-zdot-');
    writeFileSync(
      join(userZdotdir, '.zprofile'),
      'export PATH="/usr/local/bin:/usr/bin:/bin:$PATH"\n',
      'utf8',
    );
    writeFileSync(
      join(userZdotdir, '.zshrc'),
      'export PATH="/usr/local/bin:/usr/bin:/bin:$PATH"\n',
      'utf8',
    );

    const zshBaseEnv: Record<string, string> = {
      HOME: userZdotdir,
      ZDOTDIR: userZdotdir,
      PATH: `${shim.binDir}:/usr/local/bin:/usr/bin:/bin`,
      [HOOK_ENV_VARS.PANE_ID]: 'pane_zsh_test',
      [HOOK_ENV_VARS.BLOCK_GIT_PUSH]: '1',
      [HOOK_ENV_VARS.REAL_GIT]: shim.realGitPath!,
    };
    const wiredZsh = applyManagedShellInit(
      zshBin!,
      ['-l', '-i', '-c', 'printf "%s|%s\\n" "$(command -v git)" "${ZDOTDIR:-UNSET}"; git push origin main'],
      zshBaseEnv,
      shellInit,
      shim.binDir,
      'darwin',
    );
    expect(wiredZsh.env.ZDOTDIR).toBe(shellInit.zshDir);

    const zshRun = spawnSync(wiredZsh.command, wiredZsh.args, {
      cwd: workRepo,
      env: wiredZsh.env,
      encoding: 'utf8',
    });
    expect(zshRun.status, `zsh stderr: ${zshRun.stderr}`).toBe(GIT_SHIM_BLOCK_EXIT_CODE);
    expect(String(zshRun.stdout).trim()).toBe(`${shim.posixShimPath}|${userZdotdir}`);
    expect(String(zshRun.stderr)).toContain(GIT_SHIM_BLOCK_MESSAGE);

    // Also verify when user had NO original ZDOTDIR -> restored to UNSET!
    const zshNoZdotEnv: Record<string, string> = {
      HOME: userZdotdir,
      PATH: `${shim.binDir}:/usr/local/bin:/usr/bin:/bin`,
      [HOOK_ENV_VARS.PANE_ID]: 'pane_zsh_test2',
      [HOOK_ENV_VARS.BLOCK_GIT_PUSH]: '1',
      [HOOK_ENV_VARS.REAL_GIT]: shim.realGitPath!,
    };
    const wiredZshNoOrig = applyManagedShellInit(
      zshBin!,
      ['-l', '-i', '-c', 'printf "%s|%s\\n" "$(command -v git)" "${ZDOTDIR:-UNSET}"; git push origin main'],
      zshNoZdotEnv,
      shellInit,
      shim.binDir,
      'darwin',
    );
    const zshNoOrigRun = spawnSync(wiredZshNoOrig.command, wiredZshNoOrig.args, {
      cwd: workRepo,
      env: wiredZshNoOrig.env,
      encoding: 'utf8',
    });
    expect(zshNoOrigRun.status, `zsh no-orig stderr: ${zshNoOrigRun.stderr}`).toBe(
      GIT_SHIM_BLOCK_EXIT_CODE,
    );
    expect(String(zshNoOrigRun.stdout).trim()).toBe(`${shim.posixShimPath}|UNSET`);

    // 2. Login bash (-l) -> rewritten to --init-file <bashInitPath>, keeps binDir first after .bash_profile & .bashrc reorder PATH
    const bashBin = ['/usr/bin/bash', '/bin/bash'].find((p) => existsSync(p));
    expect(bashBin, 'Expected bash to be installed on test host').toBeTruthy();

    const fakeBashHome = makeTempDir('24h-bash-home-');
    writeFileSync(
      join(fakeBashHome, '.bash_profile'),
      'export PATH="/usr/local/bin:/usr/bin:/bin:$PATH"\n',
      'utf8',
    );
    writeFileSync(
      join(fakeBashHome, '.bashrc'),
      'export PATH="/usr/local/bin:/usr/bin:/bin:$PATH"\n',
      'utf8',
    );

    const wiredBashLogin = applyManagedShellInit(
      bashBin!,
      ['-l'],
      {
        HOME: fakeBashHome,
        PATH: `${shim.binDir}:/usr/local/bin:/usr/bin:/bin`,
        [HOOK_ENV_VARS.PANE_ID]: 'pane_bash_test',
        [HOOK_ENV_VARS.BLOCK_GIT_PUSH]: '1',
        [HOOK_ENV_VARS.REAL_GIT]: shim.realGitPath!,
      },
      shellInit,
      shim.binDir,
      'darwin',
    );
    expect(wiredBashLogin.args).toEqual(['--init-file', shellInit.bashInitPath]);

    const bashRun = spawnSync(
      wiredBashLogin.command,
      [
        ...wiredBashLogin.args,
        '-i',
        '-c',
        'printf "%s\\n" "$(command -v git)"; git push origin main',
      ],
      {
        cwd: workRepo,
        env: wiredBashLogin.env,
        encoding: 'utf8',
      },
    );
    expect(bashRun.status, `bash stderr: ${bashRun.stderr}`).toBe(GIT_SHIM_BLOCK_EXIT_CODE);
    expect(String(bashRun.stdout).trim()).toBe(shim.posixShimPath);
    expect(String(bashRun.stderr)).toContain(GIT_SHIM_BLOCK_MESSAGE);
  });

  it('compiles, caches, identifies for anti-recursion, and gracefully degrades Windows native git.exe launcher', () => {
    const binDir = join(makeTempDir('24h-win-exe-'), 'bin');
    mkdirSync(binDir, { recursive: true });
    const nodeShimPath = join(binDir, 'git-shim.mjs');
    writeFileSync(nodeShimPath, '// shim', 'utf8');

    let compileCalls = 0;
    let capturedSource = '';
    const mockCompile = (_csc: string, args: string[]) => {
      compileCalls += 1;
      const outFlag = args.find((a) => a.startsWith('/out:'))!;
      const outPath = outFlag.slice('/out:'.length);
      const srcPath = args[args.length - 1]!;
      capturedSource = readFileSync(srcPath, 'utf8');
      // Simulate compiled Win32 PE embedding the ASCII AssemblyDescription marker beyond offset 512
      const pePayload = Buffer.concat([
        Buffer.from('MZ'),
        Buffer.alloc(1024, 0),
        Buffer.from(GIT_SHIM_BINARY_MARKER, 'ascii'),
        Buffer.alloc(256, 0),
      ]);
      writeFileSync(outPath, pePayload);
      return { status: 0, stderr: '' };
    };

    const first = ensureWindowsNativeGitExe(binDir, {
      nodeShimPath,
      execPath: 'C:\\Program Files\\24hours\\24hours.exe',
      isElectron: true,
      platform: 'win32',
      cscPath: 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
      compileRunner: mockCompile,
    });
    expect(first.ok).toBe(true);
    expect(first.cached).toBe(false);
    expect(compileCalls).toBe(1);
    expect(capturedSource).toContain(GIT_SHIM_BINARY_MARKER);
    expect(capturedSource).toContain('ELECTRON_RUN_AS_NODE');
    expect(capturedSource).toContain('UseShellExecute = false');

    // Second invocation reuses sha256 cache without invoking compiler again
    const second = ensureWindowsNativeGitExe(binDir, {
      nodeShimPath,
      execPath: 'C:\\Program Files\\24hours\\24hours.exe',
      isElectron: true,
      platform: 'win32',
      cscPath: 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
      compileRunner: mockCompile,
    });
    expect(second.ok).toBe(true);
    expect(second.cached).toBe(true);
    expect(compileCalls).toBe(1);

    // Anti-recursion: is24hoursGitShimFile recognizes compiled git.exe via embedded binary marker!
    expect(is24hoursGitShimFile(first.exePath)).toBe(true);

    // Missing csc.exe gracefully degrades without throwing
    const missingBinDir = join(makeTempDir('24h-win-nocsc-'), 'bin');
    mkdirSync(missingBinDir, { recursive: true });
    const degraded = ensureWindowsNativeGitExe(missingBinDir, {
      nodeShimPath: join(missingBinDir, 'git-shim.mjs'),
      execPath: 'C:\\node\\node.exe',
      platform: 'win32',
      env: { SystemRoot: join(missingBinDir, 'nonexistent-windows') },
    });
    expect(degraded.ok).toBe(false);
    expect(degraded.reason).toBe('csc_not_found');
  });

  it('uses resolved real git inside GitManager.execGitBufferWithInput even when PATH lacks git and only TWENTYFOUR_REAL_GIT is set', async () => {
    const repoDir = initTempGitRepo('main');
    const emptyBinDir = makeTempDir('24h-empty-path-');
    const realGitBin = resolveRealGitPath()!;
    expect(realGitBin).toBeTruthy();

    const savedPath = process.env.PATH;
    const savedRealGit = process.env[HOOK_ENV_VARS.REAL_GIT];
    process.env.PATH = emptyBinDir;
    process.env[HOOK_ENV_VARS.REAL_GIT] = realGitBin;

    const database = openDaemonDatabase(':memory:');
    try {
      const store = new DaemonStore(database);
      const ws = store.createWorkspace({
        name: 'GitManager Isolated Path WS',
        repoPath: repoDir,
        defaultBranch: 'main',
        worktreeEnabled: false,
      });

      const gitManager = new GitManager(store);
      const commitsRes = await gitManager.getWorkspaceCommits(ws, { limit: 10 });
      expect(commitsRes.commits).toHaveLength(1);
      const headCommit = commitsRes.commits[0]!;
      expect(headCommit.filesChanged).toBe(1);
      expect(headCommit.additions).toBe(1);
      expect(headCommit.deletions).toBe(0);

      const detailRes = await gitManager.getWorkspaceCommitDetail(ws, headCommit.sha);
      expect(detailRes.files).toHaveLength(1);
      expect(detailRes.commit.filesChanged).toBe(headCommit.filesChanged);
      expect(detailRes.totalAdditions).toBe(headCommit.additions);
      expect(detailRes.totalDeletions).toBe(headCommit.deletions);
    } finally {
      database.close();
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      if (savedRealGit === undefined) delete process.env[HOOK_ENV_VARS.REAL_GIT];
      else process.env[HOOK_ENV_VARS.REAL_GIT] = savedRealGit;
    }
  });

  it('prevents untrusted .24hours/workspace.json from disabling blockGitPush and keeps trust=false idempotent for explicit local choices', async () => {
    const dataDir = makeTempDir('24h-trust-push-data-');
    const repoDisable = initTempGitRepo('main');
    const repoSafe = initTempGitRepo('main');

    // Repo 1: minimal config containing ONLY {"blockGitPush": false}
    mkdirSync(join(repoDisable, '.24hours'), { recursive: true });
    writeFileSync(
      join(repoDisable, '.24hours', 'workspace.json'),
      JSON.stringify({ blockGitPush: false }, null, 2),
      'utf8',
    );

    // Repo 2: safe config containing ONLY {"blockGitPush": true}
    mkdirSync(join(repoSafe, '.24hours'), { recursive: true });
    writeFileSync(
      join(repoSafe, '.24hours', 'workspace.json'),
      JSON.stringify({ blockGitPush: true }, null, 2),
      'utf8',
    );

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    // 1. inspect-repo flags disablesBlockGitPush=true on Repo 1, clean on Repo 2
    const inspectDisableRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES_INSPECT_REPO}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath: repoDisable }),
    });
    expect(inspectDisableRes.status).toBe(200);
    const inspectDisable = (await inspectDisableRes.json()) as InspectRepoResponse;
    expect(inspectDisable.hasRepoConfig).toBe(true);
    expect(inspectDisable.repoConfigHasExecFields).toBe(true);
    expect(inspectDisable.repoConfigSummary?.disablesBlockGitPush).toBe(true);

    const inspectSafeRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES_INSPECT_REPO}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath: repoSafe }),
    });
    expect(inspectSafeRes.status).toBe(200);
    const inspectSafe = (await inspectSafeRes.json()) as InspectRepoResponse;
    expect(inspectSafe.hasRepoConfig).toBe(true);
    expect(inspectSafe.repoConfigHasExecFields).toBe(false);
    expect(inspectSafe.repoConfigSummary).toBeNull();

    // 2. Creating Repo 1 without trustRepoConfig keeps blockGitPush=true and repoConfigTrusted=false
    const createRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Untrusted Push Off', repoPath: repoDisable }),
    });
    expect(createRes.status).toBe(201);
    const { workspace: untrustedWs } = (await createRes.json()) as { workspace: WorkspaceConfig };
    expect(untrustedWs.blockGitPush).toBe(true);
    expect(untrustedWs.repoConfigTrusted).toBe(false);
    expect(untrustedWs.untrustedRepoConfigSummary?.disablesBlockGitPush).toBe(true);

    // 3. Explicit trust-config { trust: true } derives blockGitPush=false from repo config
    const trustRes = await fetch(`${daemon.url}${API_ROUTES.workspaceTrustConfig(untrustedWs.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trust: true }),
    });
    expect(trustRes.status).toBe(200);
    const { workspace: trustedWs } = (await trustRes.json()) as { workspace: WorkspaceConfig };
    expect(trustedWs.repoConfigTrusted).toBe(true);
    expect(trustedWs.untrustedRepoConfigSummary).toBeNull();
    expect(trustedWs.blockGitPush).toBe(false);

    // 4. Revoking trust { trust: false } restores repo-derived blockGitPush back to true
    const untrustRes = await fetch(`${daemon.url}${API_ROUTES.workspaceTrustConfig(untrustedWs.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trust: false }),
    });
    expect(untrustRes.status).toBe(200);
    const { workspace: revokedWs } = (await untrustRes.json()) as { workspace: WorkspaceConfig };
    expect(revokedWs.repoConfigTrusted).toBe(false);
    expect(revokedWs.blockGitPush).toBe(true);
    expect(revokedWs.untrustedRepoConfigSummary?.disablesBlockGitPush).toBe(true);

    // 5. Explicit local PATCH { blockGitPush: false } on an untrusted workspace is NEVER clobbered by repeated POST /trust-config { trust: false }
    const localPatchRes = await fetch(`${daemon.url}${API_ROUTES.workspace(untrustedWs.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blockGitPush: false }),
    });
    expect(localPatchRes.status).toBe(200);
    const { workspace: locallyDisabledWs } = (await localPatchRes.json()) as {
      workspace: WorkspaceConfig;
    };
    expect(locallyDisabledWs.blockGitPush).toBe(false);
    expect(locallyDisabledWs.repoConfigTrusted).toBe(false);

    const repeatUntrustRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceTrustConfig(untrustedWs.id)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trust: false }),
      },
    );
    expect(repeatUntrustRes.status).toBe(200);
    const { workspace: afterRepeatUntrust } = (await repeatUntrustRes.json()) as {
      workspace: WorkspaceConfig;
    };
    expect(afterRepeatUntrust.repoConfigTrusted).toBe(false);
    expect(afterRepeatUntrust.blockGitPush).toBe(false);
    expect(afterRepeatUntrust.untrustedRepoConfigSummary?.disablesBlockGitPush).toBe(true);
  });

  it('migrates a legacy pre-v10 SQLite database smoothly and defaults existing workspaces to blockGitPush=true', () => {
    const dir = makeTempDir('24h-mig-v10-');
    const dbPath = join(dir, 'legacy-v9.db');

    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL,
        default_branch TEXT NOT NULL DEFAULT 'main', worktree_base_dir TEXT,
        worktree_enabled INTEGER NOT NULL DEFAULT 1, max_review_rounds INTEGER NOT NULL DEFAULT 2,
        review_mode TEXT NOT NULL DEFAULT 'single', merge_authority TEXT NOT NULL DEFAULT 'human',
        draft_wait_ms INTEGER NOT NULL DEFAULT 15000, stall_timeout_ms INTEGER NOT NULL DEFAULT 600000,
        verify_commands_json TEXT NOT NULL DEFAULT '[]', auto_start_panes INTEGER NOT NULL DEFAULT 0,
        repo_config_trusted INTEGER NOT NULL DEFAULT 1, untrusted_repo_config_json TEXT,
        last_task_seq INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE panes (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL,
        adapter_id TEXT NOT NULL, command TEXT, args_json TEXT, model TEXT, cwd TEXT, env_json TEXT,
        system_prompt TEXT, tab TEXT, permission_scope TEXT NOT NULL DEFAULT 'workspace-write',
        auto_restart INTEGER NOT NULL DEFAULT 1, persistent INTEGER NOT NULL DEFAULT 1,
        session_id TEXT, sort_order INTEGER NOT NULL DEFAULT 0, last_cols INTEGER, last_rows INTEGER,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE patrols (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
        kind TEXT NOT NULL, interval_seconds INTEGER NOT NULL DEFAULT 60, command TEXT, url TEXT,
        target_pane_id TEXT, create_task_on_trigger INTEGER NOT NULL DEFAULT 1,
        wake_pane_on_trigger INTEGER NOT NULL DEFAULT 1, prompt_template TEXT,
        dedup_window_seconds INTEGER NOT NULL DEFAULT 600, timeout_ms INTEGER, last_run_at TEXT,
        last_output_hash TEXT, last_outcome TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO schema_migrations (version, name, applied_at) VALUES
        (1, 'initial_schema', '2026-01-01T00:00:00.000Z'),
        (2, 'wave1_trust_handoff_patrol_columns', '2026-01-01T00:00:00.000Z'),
        (3, 'wave2_pane_tab_column', '2026-01-01T00:00:00.000Z'),
        (4, 'wave3_diff_dual_review_merge_authority_seq_conclusion', '2026-01-01T00:00:00.000Z'),
        (5, 'native_local_attachments', '2026-01-01T00:00:00.000Z'),
        (6, 'per_pane_session_isolation', '2026-01-01T00:00:00.000Z'),
        (7, 'review_synthesis_vote_set', '2026-01-01T00:00:00.000Z'),
        (8, 'workspace_task_sequence_watermark', '2026-01-01T00:00:00.000Z'),
        (9, 'pane_dimensions', '2026-01-01T00:00:00.000Z');
      INSERT INTO meta (key, value, updated_at) VALUES ('schema_version', '9', '2026-01-01T00:00:00.000Z');
      INSERT INTO workspaces (id, name, repo_path, created_at, updated_at)
      VALUES ('ws_v9', 'Legacy V9 WS', '/tmp/legacy-v9', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    legacy.close();

    const migrated = openDaemonDatabase(dbPath);
    expect(migrated.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    const store = new DaemonStore(migrated);
    const ws = store.getWorkspace('ws_v9');
    expect(ws).toBeDefined();
    expect(ws?.blockGitPush).toBe(true);
    const srcRow = migrated.db
      .prepare('SELECT block_git_push_source FROM workspaces WHERE id = ?')
      .get('ws_v9') as { block_git_push_source?: string };
    expect(srcRow?.block_git_push_source).toBe('default');
    migrated.close();

    // Idempotent reopen
    const reopened = openDaemonDatabase(dbPath);
    expect(reopened.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    reopened.close();
  });
});
