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
  DaemonStore,
  ensureGitShim,
  GIT_SHIM_BLOCK_EXIT_CODE,
  GIT_SHIM_BLOCK_MESSAGE,
  GIT_SHIM_POSIX_MARKER,
  GIT_SHIM_WINDOWS_MARKER,
  isGitPushBlockingEnabled,
  LATEST_SCHEMA_VERSION,
  openDaemonDatabase,
  parseGitSubcommand,
  resolveRealGitPath,
  startDaemonServer,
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

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Git push PATH shim: pure option/subcommand parser and blocking truth table', () => {
  it('parses Git global options, bundled short flags, inline aliases, and informational flags accurately', () => {
    const blockedCases: string[][] = [
      ['push'],
      ['push', '--no-verify', 'origin', 'main'],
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
      ['-c', 'alias.sh=!git -C . push origin main', 'sh'],
      ['send-pack', '/tmp/bare', 'HEAD:refs/heads/main'],
    ];

    for (const args of blockedCases) {
      expect(parseGitSubcommand(args).blocked, `Expected blocked: ${args.join(' ')}`).toBe(true);
    }

    // --config-env alias referencing an env var set to push
    expect(
      parseGitSubcommand(['--config-env=alias.p=MY_ALIAS', 'p'], { MY_ALIAS: 'push --tags' })
        .blocked,
    ).toBe(true);

    const allowedCases: string[][] = [
      ['status'],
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
      ['-c', 'alias.p=push', '-c', 'alias.p=status', 'p'],
      ['-c', 'alias.safe=!echo push', 'safe'],
      ['hash-object', '--stdin'],
    ];

    for (const args of allowedCases) {
      expect(parseGitSubcommand(args).blocked, `Expected allowed: ${args.join(' ')}`).toBe(false);
    }
  });

  it('implements the exact blocking env truth table', () => {
    expect(isGitPushBlockingEnabled({ [HOOK_ENV_VARS.BLOCK_GIT_PUSH]: '0', [HOOK_ENV_VARS.PANE_ID]: 'p1' })).toBe(false);
    expect(isGitPushBlockingEnabled({ [HOOK_ENV_VARS.BLOCK_GIT_PUSH]: '1' })).toBe(true);
    expect(isGitPushBlockingEnabled({ [HOOK_ENV_VARS.PANE_ID]: 'p1' })).toBe(true);
    expect(isGitPushBlockingEnabled({ [HOOK_ENV_VARS.PANE_ID]: 'p1', [HOOK_ENV_VARS.BLOCK_PUSH]: '1' })).toBe(true);
    expect(isGitPushBlockingEnabled({ [HOOK_ENV_VARS.PANE_ID]: 'p1', [HOOK_ENV_VARS.BLOCK_PUSH]: '0' })).toBe(false);
    expect(isGitPushBlockingEnabled({})).toBe(false);
  });
});

describe('Git push PATH shim: dual POSIX + Node runtime matrix, anti-recursion, hooks & toggle', () => {
  it('blocks full push/send-pack/alias matrix and passes through regular git + stdin cleanly in BOTH POSIX git and node git-shim.mjs', () => {
    const dataDir = makeTempDir('24h-shim-matrix-');
    const bareRemote = makeTempDir('24h-shim-bare-');
    const workRepo = initTempGitRepo('main');
    realGit(bareRemote, ['init', '--bare']);
    realGit(workRepo, ['remote', 'add', 'origin', bareRemote]);

    const shim = ensureGitShim(dataDir, { isElectron: true });
    expect(existsSync(shim.posixShimPath)).toBe(true);
    expect(existsSync(shim.windowsShimPath)).toBe(true);
    expect(existsSync(shim.nodeShimPath)).toBe(true);
    expect(shim.realGitPath).toBeTruthy();

    // Verify POSIX shim syntax via `sh -n` and Windows .cmd wrapper structure
    const shSyntax = spawnSync('/bin/sh', ['-n', shim.posixShimPath], { encoding: 'utf8' });
    expect(shSyntax.status, shSyntax.stderr).toBe(0);
    expect(readFileSync(shim.posixShimPath, 'utf8')).toContain(GIT_SHIM_POSIX_MARKER);

    const winCmd = readFileSync(shim.windowsShimPath, 'utf8');
    expect(winCmd).toContain(GIT_SHIM_WINDOWS_MARKER);
    expect(winCmd).toContain('ELECTRON_RUN_AS_NODE=1');
    expect(winCmd).toContain('git-shim.mjs');
    expect(winCmd).toContain('exit /b %ERRORLEVEL%');

    const runners: Array<{
      name: string;
      run: (args: string[], env: NodeJS.ProcessEnv, input?: string | Buffer) => ReturnType<typeof spawnSync>;
    }> = [
      {
        name: 'posix-shim',
        run: (args, env, input) =>
          spawnSync(shim.posixShimPath, args, { cwd: workRepo, env, input, encoding: 'utf8' }),
      },
      {
        name: 'node-shim',
        run: (args, env, input) =>
          spawnSync(process.execPath, [shim.nodeShimPath, ...args], {
            cwd: workRepo,
            env,
            input,
            encoding: 'utf8',
          }),
      },
    ];

    const blockedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${shim.binDir}:${process.env.PATH ?? ''}`,
      [HOOK_ENV_VARS.PANE_ID]: 'pane_dev_test',
      [HOOK_ENV_VARS.BLOCK_GIT_PUSH]: '1',
      [HOOK_ENV_VARS.BLOCK_PUSH]: '1',
      [HOOK_ENV_VARS.REAL_GIT]: shim.realGitPath,
      MY_PUSH_ALIAS: 'push --no-verify',
    };

    const blockedInvocations: string[][] = [
      ['push', 'origin', 'main'],
      ['push', '--no-verify', 'origin', 'main'],
      ['-C', workRepo, 'push', 'origin', 'main'],
      [`-C${workRepo}`, 'push', 'origin', 'main'],
      ['-c', 'foo=bar', '--no-pager', 'push', 'origin', 'main'],
      ['-c', 'core.hooksPath=/dev/null', 'push', '--no-verify', 'origin', 'main'],
      ['--git-dir', join(workRepo, '.git'), '--work-tree', workRepo, 'push', 'origin', 'main'],
      ['--config-env', 'foo.bar=MY_PUSH_ALIAS', 'push', 'origin', 'main'],
      ['--config-env=alias.ep=MY_PUSH_ALIAS', 'ep', 'origin', 'main'],
      ['--attr-source', 'HEAD', 'push', 'origin', 'main'],
      ['-PC', workRepo, 'push', 'origin', 'main'],
      [`-pC${workRepo}`, 'push', 'origin', 'main'],
      ['-c', 'alias.p=push', 'p', 'origin', 'main'],
      ['-calias.p=push', 'p', 'origin', 'main'],
      ['-Pc', 'alias.p=push', 'p', 'origin', 'main'],
      ['-c', 'alias.sh=!git push origin main', 'sh'],
      ['-c', `alias.shc=!git -C ${workRepo} push origin main`, 'shc'],
      ['send-pack', bareRemote, 'HEAD:refs/heads/main'],
    ];

    for (const runner of runners) {
      for (const args of blockedInvocations) {
        const res = runner.run(args, blockedEnv);
        expect(res.status, `[${runner.name}] expected 126 for: ${args.join(' ')}`).toBe(
          GIT_SHIM_BLOCK_EXIT_CODE,
        );
        expect(String(res.stderr), `[${runner.name}] stderr for: ${args.join(' ')}`).toContain(
          GIT_SHIM_BLOCK_MESSAGE,
        );
      }

      // Bare remote remains untouched
      expect(realGit(bareRemote, ['branch'])).toBe('');

      // Transparent pass-through: status, commit with spaces/Chinese, empty message arg, log, diff, rev-parse, help push, --version, hash-object --stdin
      expect(runner.run(['status', '--short'], blockedEnv).status).toBe(0);
      expect(runner.run(['--version'], blockedEnv).status).toBe(0);
      expect(runner.run(['help', 'push'], blockedEnv).status).toBe(0);
      expect(runner.run(['diff'], blockedEnv).status).toBe(0);
      expect(runner.run(['rev-parse', 'HEAD'], blockedEnv).status).toBe(0);
      expect(runner.run(['-c', 'alias.p=push', '-c', 'alias.p=status', 'p'], blockedEnv).status).toBe(0);

      const zhMsg = `含空格与中文 提交 (${runner.name})`;
      const commitRes = runner.run(['commit', '--allow-empty', '-m', zhMsg], blockedEnv);
      expect(commitRes.status, String(commitRes.stderr)).toBe(0);
      const logRes = runner.run(['log', '-1', '--format=%s'], blockedEnv);
      expect(logRes.status).toBe(0);
      expect(String(logRes.stdout).trim()).toBe(zhMsg);

      // Empty string argument "" is preserved verbatim (never dropped!)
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
      const hashRes = runner.run(['hash-object', '--stdin'], blockedEnv, 'hello stdin payload\n');
      expect(hashRes.status).toBe(0);
      expect(String(hashRes.stdout).trim()).toBe(expectedHash);
    }

    // Anti-recursion tests: unset TWENTYFOUR_REAL_GIT, duplicate binDir + symlinked binDir + nested host shim dir in PATH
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

    // Also test resolveRealGitPath directly skipping symlink + host shim + poisoned REAL_GIT
    const resolvedReal = resolveRealGitPath(
      antiLoopEnv.PATH,
      shim.binDir,
      { ...antiLoopEnv, [HOOK_ENV_VARS.REAL_GIT]: shim.posixShimPath },
    );
    expect(resolvedReal).toBe(shim.realGitPath);

    for (const runner of runners) {
      // Unset TWENTYFOUR_REAL_GIT + symlinked/duplicated/host shims -> resolves real git with zero recursion
      const vRes = runner.run(['--version'], antiLoopEnv);
      expect(vRes.status, `[${runner.name}] anti-loop --version`).toBe(0);
      expect(String(vRes.stdout)).toContain('git version');

      // Poisoned TWENTYFOUR_REAL_GIT pointing back to self shim -> rejected, falls back cleanly
      const poisonedRes = runner.run(['--version'], {
        ...antiLoopEnv,
        [HOOK_ENV_VARS.REAL_GIT]: shim.posixShimPath,
      });
      expect(poisonedRes.status).toBe(0);
      expect(String(poisonedRes.stdout)).toContain('git version');
    }

    // External env (no TWENTYFOUR_BLOCK_GIT_PUSH and no TWENTYFOUR_PANE_ID) transparently allows push even when binDir is on PATH!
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

  it('preserves repo .git/hooks/pre-commit and .husky hooks while blocking push, and allows push when blockGitPush=false', async () => {
    const dataDir = makeTempDir('24h-husky-data-');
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

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Husky Guard WS',
      repoPath: workRepo,
      worktreeEnabled: false,
    });
    expect(ws.blockGitPush).toBe(true);

    // Clear any legacy GIT_CONFIG_* inherited from an outer self-hosted 24hours pane
    const savedGitConfigEnv: Record<string, string | undefined> = {};
    for (const key of Object.keys(process.env)) {
      if (
        key === 'GIT_CONFIG_COUNT' ||
        key.startsWith('GIT_CONFIG_KEY_') ||
        key.startsWith('GIT_CONFIG_VALUE_')
      ) {
        savedGitConfigEnv[key] = process.env[key];
        delete process.env[key];
      }
    }

    try {
      const pane = ws.panes[0]!;
      const blockedEnv = daemon.ptyManager.buildPaneEnvForTest(pane);
      expect(blockedEnv[HOOK_ENV_VARS.BLOCK_GIT_PUSH]).toBe('1');
      expect(blockedEnv[HOOK_ENV_VARS.BLOCK_PUSH]).toBe('1');
      expect(blockedEnv.GIT_CONFIG_COUNT).toBeUndefined();

      // Commit runs .husky/pre-commit cleanly!
      writeFileSync(join(workRepo, 'feature.txt'), 'husky feature\n', 'utf8');
      execFileSync('git', ['add', 'feature.txt'], { cwd: workRepo, env: blockedEnv });
      execFileSync('git', ['commit', '-m', 'Add feature with husky hook'], {
        cwd: workRepo,
        env: blockedEnv,
      });
      expect(readFileSync(huskyMarker, 'utf8').trim()).toBe('husky-ok');

      // Push is hard-blocked even with --no-verify
      const blockedPush = spawnSync('git', ['push', '--no-verify', 'origin', 'main'], {
        cwd: workRepo,
        env: blockedEnv,
        encoding: 'utf8',
      });
      expect(blockedPush.status).toBe(126);
      expect(blockedPush.stderr).toContain(GIT_SHIM_BLOCK_MESSAGE);
      expect(realGit(bareRemote, ['branch'])).toBe('');

      // PATCH /api/workspaces/:id -> blockGitPush: false persists and allows pushing to local bare remote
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

      const allowedPush = spawnSync('git', ['push', 'origin', 'main'], {
        cwd: workRepo,
        env: allowedEnv,
        encoding: 'utf8',
      });
      expect(allowedPush.status, allowedPush.stderr).toBe(0);
      expect(realGit(bareRemote, ['branch'])).toContain('main');

      // Re-enabling blockGitPush via PATCH persists back to true
      const reEnableRes = await fetch(`${daemon.url}${API_ROUTES.workspace(ws.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ blockGitPush: true }),
      });
      expect(reEnableRes.status).toBe(200);
      const { workspace: reEnabledWs } = (await reEnableRes.json()) as { workspace: WorkspaceConfig };
      expect(reEnabledWs.blockGitPush).toBe(true);
      expect(daemon.ptyManager.buildPaneEnvForTest(pane)[HOOK_ENV_VARS.BLOCK_GIT_PUSH]).toBe('1');
    } finally {
      for (const [key, value] of Object.entries(savedGitConfigEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('prevents untrusted .24hours/workspace.json with only blockGitPush:false from silently disabling guardrail until trusted', async () => {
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

    // 1. inspect-repo flags disablesBlockGitPush=true on Repo 1, false/clean on Repo 2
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

    // 2. Creating Repo 1 without trustRepoConfig keeps blockGitPush=true and repoConfigTrusted=false!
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

    // 3. Explicit trust-config { trust: true } applies blockGitPush=false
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

    // 4. Revoking trust { trust: false } re-locks blockGitPush=true and restores summary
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
    migrated.close();

    // Idempotent reopen
    const reopened = openDaemonDatabase(dbPath);
    expect(reopened.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    reopened.close();
  });
});
