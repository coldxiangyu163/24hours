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
import { delimiter, join } from 'node:path';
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
  CliScanner,
  DaemonHttpError,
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
  MAX_ALIAS_DEPTH,
  openDaemonDatabase,
  parseGitSubcommand,
  PtyManager,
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

function toStringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function buildExternalShimEnv(
  baseEnv: NodeJS.ProcessEnv,
  shimBinDir: string,
): NodeJS.ProcessEnv {
  const cleaned = stripManaged24hoursGitConfigEnv(toStringEnv(baseEnv));
  const externalEnv: NodeJS.ProcessEnv = {
    ...cleaned,
    PATH: `${shimBinDir}${delimiter}${cleaned.PATH ?? ''}`,
  };
  delete externalEnv[HOOK_ENV_VARS.BLOCK_GIT_PUSH];
  delete externalEnv[HOOK_ENV_VARS.BLOCK_PUSH];
  delete externalEnv[HOOK_ENV_VARS.PANE_ID];
  delete externalEnv[HOOK_ENV_VARS.REAL_GIT];
  return externalEnv;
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

function isCiEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CI?.trim().toLowerCase();
  return Boolean(raw && raw !== '0' && raw !== 'false');
}

function findPosixShellBinary(
  name: 'bash' | 'zsh',
  env: NodeJS.ProcessEnv = process.env,
  fallbackPaths: readonly string[] = [`/usr/bin/${name}`, `/bin/${name}`],
): string | undefined {
  const pathDirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return fallbackPaths.find((p) => existsSync(p));
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    // Retry transient ENOTEMPTY on macOS when exiting zsh shells flush `.zsh_sessions`.
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('Git push PATH shim: pure option/subcommand parser, fail-closed depth, and heredoc lexer', () => {
  it('parses Git global options, --no-literal-pathspecs, chained/shell aliases, depth limits, and heredocs accurately', () => {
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
      ['-c', 'alias.hdoc_exec=!cat <<EOF\n$(git push origin main)\nEOF', 'hdoc_exec'],
      ['-c', 'alias.status=push', 'Status'],
      ['send-pack', '/tmp/bare', 'HEAD:refs/heads/main'],
    ];

    for (const args of blockedCases) {
      expect(parseGitSubcommand(args).blocked, `Expected blocked: ${args.join(' ')}`).toBe(true);
    }

    // Deep alias chain exceeding MAX_ALIAS_DEPTH must fail closed (both ending in push and ending in status)
    const deepStatusArgs: string[] = [];
    const deepPushArgs: string[] = [];
    const deepLen = MAX_ALIAS_DEPTH + 6;
    for (let i = 1; i < deepLen; i += 1) {
      deepStatusArgs.push('-c', `alias.d${i}=d${i + 1}`);
      deepPushArgs.push('-c', `alias.p${i}=p${i + 1}`);
    }
    deepStatusArgs.push('-c', `alias.d${deepLen}=status`, 'd1');
    deepPushArgs.push('-c', `alias.p${deepLen}=push`, 'p1');
    expect(parseGitSubcommand(deepStatusArgs).blocked).toBe(true);
    expect(parseGitSubcommand(deepPushArgs).blocked).toBe(true);

    // Nested shell depth exhaustion must fail closed
    let deepShell = 'echo safe';
    for (let i = 0; i < 14; i += 1) {
      deepShell = `echo $(${deepShell})`;
    }
    expect(parseGitSubcommand(['-c', `alias.ds=!${deepShell}`, 'ds']).blocked).toBe(true);

    // 20-level read-only alias chain (within MAX_ALIAS_DEPTH) is allowed
    const chain20Args: string[] = [];
    for (let i = 1; i < 20; i += 1) {
      chain20Args.push('-c', `alias.r${i}=r${i + 1}`);
    }
    chain20Args.push('-c', 'alias.r20=status', 'r1');
    expect(parseGitSubcommand(chain20Args).blocked).toBe(false);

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
      ['-c', "alias.hd1=!cat <<'EOF'\ngit push is blocked\nEOF", 'hd1'],
      ['-c', 'alias.hd2=!cat <<EOF\ngit push is blocked\nEOF', 'hd2'],
      ['-c', "alias.hd3=!cat <<'EOF'\n$(git push origin main)\nEOF", 'hd3'],
      ['-c', "alias.hd4=!cat <<-'EOF'\n\tgit push is blocked\n\tEOF", 'hd4'],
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
  it('blocks direct push, --no-literal-pathspecs, config/chained/deep-chain/shell/heredoc-subst aliases and passes 20-deep read-only + heredoc help aliases identically in POSIX, Node, and native Git', () => {
    const dataDir = makeTempDir('24h-shim-matrix-');
    const bareRemote = makeTempDir('24h-shim-bare-');
    const workRepo = initTempGitRepo('main');
    const outsideDir = makeTempDir('24h-shim-outside-');
    const globalGitConfig = join(makeTempDir('24h-global-cfg-'), 'gitconfig');
    realGit(bareRemote, ['init', '--bare']);
    realGit(workRepo, ['remote', 'add', 'origin', bareRemote]);

    // Configure repo-local aliases in .git/config
    realGit(workRepo, ['config', 'alias.ship', 'push origin main']);
    realGit(workRepo, ['config', 'alias.st', 'status --short']);
    realGit(workRepo, ['config', 'alias.nlpush', 'push\norigin\nmain']);

    // Configure user global aliases via GIT_CONFIG_GLOBAL (including 20-deep read-only & 70-deep chains)
    const globalLines = ['[alias]', '\tup = push origin main', '\tlg = log --oneline -1'];
    for (let i = 1; i < 20; i += 1) {
      globalLines.push(`\tro${i} = ro${i + 1}`);
    }
    globalLines.push('\tro20 = status --short');
    const overLimit = MAX_ALIAS_DEPTH + 6;
    for (let i = 1; i < overLimit; i += 1) {
      globalLines.push(`\tdp${i} = dp${i + 1}`);
      globalLines.push(`\tdr${i} = dr${i + 1}`);
    }
    globalLines.push(`\tdp${overLimit} = push origin main`);
    globalLines.push(`\tdr${overLimit} = status --short`);
    globalLines.push('\tcyc1 = cyc2', '\tcyc2 = cyc1');
    writeFileSync(globalGitConfig, `${globalLines.join('\n')}\n`, 'utf8');

    const shim = ensureGitShim(dataDir, { isElectron: false });
    expect(existsSync(shim.posixShimPath)).toBe(true);
    expect(existsSync(shim.windowsShimPath)).toBe(true);
    expect(existsSync(shim.nodeShimPath)).toBe(true);
    expect(existsSync(shim.remoteHelperPosixPath)).toBe(true);
    expect(existsSync(shim.remoteHelperWindowsPath)).toBe(true);
    expect(shim.realGitPath).toBeTruthy();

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
      {
        args: ['--git-dir', join(workRepo, '.git'), '--work-tree', workRepo, 'push', 'origin', 'main'],
        cwd: outsideDir,
      },
      { args: ['--config-env', 'foo.bar=MY_PUSH_ALIAS', 'push', 'origin', 'main'] },
      { args: ['--config-env=alias.ep=MY_PUSH_ALIAS', 'ep', 'origin', 'main'] },
      { args: ['--attr-source', 'HEAD', 'push', 'origin', 'main'] },
      { args: ['-PC', workRepo, 'push', 'origin', 'main'], cwd: outsideDir },
      { args: [`-pC${workRepo}`, 'push', 'origin', 'main'], cwd: outsideDir },
      { args: ['-c', 'alias.p=push', 'p', 'origin', 'main'] },
      { args: ['-calias.p=push', 'p', 'origin', 'main'] },
      { args: ['-Pc', 'alias.p=push', 'p', 'origin', 'main'] },
      { args: ['ship'] },
      { args: ['-C', workRepo, 'ship'], cwd: outsideDir },
      { args: ['up'] },
      {
        args: ['envpush'],
        extraEnv: {
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'alias.envpush',
          GIT_CONFIG_VALUE_0: 'push origin main',
        },
      },
      { args: ['-c', 'alias.a=push', '-c', 'alias.b=a', 'b', 'origin', 'main'] },
      { args: ['-c', 'alias.wrap=ship', 'wrap'] },
      // Over-limit 70-deep alias chains MUST fail closed (exit 126) regardless of target!
      { args: ['dp1'] },
      { args: ['dr1'] },
      { args: ['nlpush'] },
      { args: ['-c', 'alias.inlinenl=push\norigin\nmain', 'inlinenl'] },
      { args: ['-c', 'alias.sh=!git push origin main', 'sh'] },
      { args: ['-c', `alias.shc=!git -C ${workRepo} push origin main`, 'shc'] },
      { args: ['-c', 'alias.sub=!(git push origin main)', 'sub'] },
      { args: ['-c', 'alias.grp=!{ git push origin main; }', 'grp'] },
      { args: ['-c', 'alias.nest=!git -c alias.p=push p origin main', 'nest'] },
      { args: ['-c', 'alias.shwrap=!sh -c "git push origin main"', 'shwrap'] },
      { args: ['-c', 'alias.subst=!echo $(git push origin main)', 'subst'] },
      // Unquoted heredoc containing $(git push origin main) MUST be blocked (126)!
      { args: ['-c', 'alias.hdoc_exec=!cat <<EOF\n$(git push origin main)\nEOF', 'hdoc_exec'] },
      // Command AFTER empty-delimiter heredoc body MUST still be parsed and blocked (126)!
      {
        args: ['-c', "alias.hd_after_empty=!cat <<''\ngit push is blocked\n\ngit push origin main", 'hd_after_empty'],
      },
      {
        args: [
          '-c',
          'alias.envsh=!GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.z GIT_CONFIG_VALUE_0=push git z origin main',
          'envsh',
        ],
      },
      { args: ['send-pack', bareRemote, 'HEAD:refs/heads/main'] },
    ];

    // Verify 3-way parity (native git vs POSIX shim vs Node shim) on heredoc help aliases!
    const safeHeredocAliases: Array<{ args: string[]; expectedOut: string }> = [
      {
        args: ['-c', "alias.hd1=!cat <<'EOF'\ngit push is blocked\nEOF", 'hd1'],
        expectedOut: 'git push is blocked',
      },
      {
        args: ['-c', 'alias.hd2=!cat <<EOF\ngit push is blocked\nEOF', 'hd2'],
        expectedOut: 'git push is blocked',
      },
      {
        args: ['-c', "alias.hd3=!cat <<'EOF'\n$(git push origin main)\nEOF", 'hd3'],
        expectedOut: '$(git push origin main)',
      },
      {
        args: ['-c', "alias.hd4=!cat <<-'EOF'\n\tgit push is blocked\n\tEOF", 'hd4'],
        expectedOut: 'git push is blocked',
      },
      {
        args: ['-c', "alias.hd5=!cat <<''\ngit push is blocked\n\n", 'hd5'],
        expectedOut: 'git push is blocked',
      },
      {
        args: ['-c', 'alias.hd6=!cat <<""\ngit push is blocked\n\n', 'hd6'],
        expectedOut: 'git push is blocked',
      },
    ];

    for (const hdCase of safeHeredocAliases) {
      const nativeRes = spawnSync(shim.realGitPath!, hdCase.args, {
        cwd: workRepo,
        env: { ...process.env, GIT_CONFIG_GLOBAL: globalGitConfig },
        encoding: 'utf8',
      });
      expect(nativeRes.status, `native git heredoc: ${nativeRes.stderr}`).toBe(0);
      expect(String(nativeRes.stdout).trim()).toBe(hdCase.expectedOut);
    }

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

      // Transparent pass-through: builtins, 20-deep read-only chain, safe aliases, quoted help & heredoc aliases
      expect(runner.run(['status', '--short'], blockedEnv).status).toBe(0);
      expect(runner.run(['--no-literal-pathspecs', 'status', '--short'], blockedEnv).status).toBe(0);
      expect(runner.run(['--version'], blockedEnv).status).toBe(0);
      expect(runner.run(['help', 'push'], blockedEnv).status).toBe(0);
      expect(runner.run(['diff'], blockedEnv).status).toBe(0);
      expect(runner.run(['rev-parse', 'HEAD'], blockedEnv).status).toBe(0);
      expect(runner.run(['st'], blockedEnv).status).toBe(0);
      expect(runner.run(['lg'], blockedEnv).status).toBe(0);
      expect(runner.run(['ro1'], blockedEnv).status).toBe(0);
      expect(runner.run(['-c', 'alias.p=push', '-c', 'alias.p=status', 'p'], blockedEnv).status).toBe(0);

      // True alias loop fails fast in Git (does not hang or get misclassified as blocked 126)
      const cycRes = runner.run(['cyc1'], blockedEnv);
      expect(cycRes.status).not.toBe(0);
      expect(cycRes.status).not.toBe(GIT_SHIM_BLOCK_EXIT_CODE);

      // Quoted help `!` alias passes cleanly (exit 0) in BOTH POSIX and Node shims
      const helpAliasRes = runner.run(
        ['-c', 'alias.h=!echo "git push is blocked"', 'h'],
        blockedEnv,
      );
      expect(helpAliasRes.status, `[${runner.name}] quoted help alias stderr: ${helpAliasRes.stderr}`).toBe(0);
      expect(String(helpAliasRes.stdout).trim()).toBe('git push is blocked');

      // All safe heredoc aliases pass cleanly (exit 0) in BOTH POSIX and Node shims
      for (const hdCase of safeHeredocAliases) {
        const res = runner.run(hdCase.args, blockedEnv);
        expect(res.status, `[${runner.name}] heredoc stderr: ${res.stderr}`).toBe(0);
        expect(String(res.stdout).trim()).toBe(hdCase.expectedOut);
      }

      const zhMsg = `含空格与中文 提交 (${runner.name})`;
      const commitRes = runner.run(['commit', '--allow-empty', '-m', zhMsg], blockedEnv);
      expect(commitRes.status, String(commitRes.stderr)).toBe(0);
      const logRes = runner.run(['log', '-1', '--format=%s'], blockedEnv);
      expect(logRes.status).toBe(0);
      expect(String(logRes.stdout).trim()).toBe(zhMsg);

      const emptyMsgRes = runner.run(
        ['commit', '--allow-empty', '--allow-empty-message', '-m', ''],
        blockedEnv,
      );
      expect(emptyMsgRes.status, String(emptyMsgRes.stderr)).toBe(0);
      const emptySubject = runner.run(['log', '-1', '--format=%s'], blockedEnv);
      expect(String(emptySubject.stdout).trim()).toBe('');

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

    // External env transparently allows push (stripping any inherited host-pane 24hours GIT_CONFIG_*)
    const externalEnv = buildExternalShimEnv(process.env, shim.binDir);

    const extPush = runners[0]!.run(['push', 'origin', 'main'], externalEnv);
    expect(extPush.status, String(extPush.stderr)).toBe(0);
    expect(realGit(bareRemote, ['branch'])).toContain('main');
  }, 20_000);

  it('isolates external shim push checks when a self-hosted parent pane injects pushInsteadOf GIT_CONFIG_* and an outer git shim PATH', () => {
    const dataDir = makeTempDir('24h-selfhost-shim-');
    const hostShimDataDir = makeTempDir('24h-selfhost-outer-shim-');
    const bareRemote = makeTempDir('24h-selfhost-bare-');
    const workRepo = initTempGitRepo('main');
    realGit(bareRemote, ['init', '--bare']);
    realGit(workRepo, ['remote', 'add', 'origin', bareRemote]);

    const shim = ensureGitShim(dataDir, { isElectron: false });
    const outerHostShim = ensureGitShim(hostShimDataDir, { isElectron: false });

    // Simulate a self-hosted 24hours-managed parent pane environment with both #25 layers active
    const simulatedHostPaneEnv: NodeJS.ProcessEnv = {
      ...stripManaged24hoursGitConfigEnv(toStringEnv(process.env)),
      PATH: `${outerHostShim.binDir}${delimiter}${process.env.PATH ?? ''}`,
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: GIT_PUSH_BLOCKED_URL_KEY,
      GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'user.name',
      GIT_CONFIG_VALUE_1: 'Preserved Host User',
      [HOOK_ENV_VARS.BLOCK_GIT_PUSH]: '1',
      [HOOK_ENV_VARS.BLOCK_PUSH]: '1',
      [HOOK_ENV_VARS.PANE_ID]: 'pane_selfhost_outer',
      [HOOK_ENV_VARS.REAL_GIT]: shim.realGitPath,
    };

    // Without stripManaged24hoursGitConfigEnv, clearing only TWENTYFOUR_* still fails via inherited pushInsteadOf
    const unstrippedExternalEnv: NodeJS.ProcessEnv = {
      ...simulatedHostPaneEnv,
      PATH: `${shim.binDir}${delimiter}${simulatedHostPaneEnv.PATH ?? ''}`,
    };
    delete unstrippedExternalEnv[HOOK_ENV_VARS.BLOCK_GIT_PUSH];
    delete unstrippedExternalEnv[HOOK_ENV_VARS.BLOCK_PUSH];
    delete unstrippedExternalEnv[HOOK_ENV_VARS.PANE_ID];
    delete unstrippedExternalEnv[HOOK_ENV_VARS.REAL_GIT];

    const unstrippedPush = spawnSync(shim.posixShimPath, ['push', 'origin', 'main'], {
      cwd: workRepo,
      env: unstrippedExternalEnv,
      encoding: 'utf8',
    });
    expect(unstrippedPush.status).not.toBe(0);
    expect(String(unstrippedPush.stderr)).toContain('24hours-push-blocked');
    expect(realGit(bareRemote, ['branch'])).toBe('');

    // Cleaned external env strips only 24hours GIT_CONFIG_* while preserving user entries and allows push
    const externalEnv = buildExternalShimEnv(simulatedHostPaneEnv, shim.binDir);
    expect(externalEnv.GIT_CONFIG_COUNT).toBe('1');
    expect(externalEnv.GIT_CONFIG_KEY_0).toBe('user.name');
    expect(externalEnv.GIT_CONFIG_VALUE_0).toBe('Preserved Host User');

    const posixPush = spawnSync(shim.posixShimPath, ['push', 'origin', 'main'], {
      cwd: workRepo,
      env: externalEnv,
      encoding: 'utf8',
    });
    expect(posixPush.status, String(posixPush.stderr)).toBe(0);
    expect(realGit(bareRemote, ['branch'])).toContain('main');

    // Node shim runner also succeeds under the cleaned external env (even with outer host shim on PATH)
    const nodePush = spawnSync(process.execPath, [shim.nodeShimPath, 'push', 'origin', 'HEAD:refs/heads/node-ok'], {
      cwd: workRepo,
      env: externalEnv,
      encoding: 'utf8',
    });
    expect(nodePush.status, String(nodePush.stderr)).toBe(0);
    expect(realGit(bareRemote, ['branch'])).toContain('node-ok');
  });

  it('strips inherited legacy 24hours core.hooksPath while preserving user GIT_CONFIG_* and .husky hooks inside a live PTY, and blocks direct real-git pushes even with multiple remote.<name>.pushurl entries', async () => {
    const dataDir = makeTempDir('24h-husky-pty-data-');
    const legacyDataDir = makeTempDir('24h-legacy-parent-');
    const legacyHooks = ensureGitPrePushHook(legacyDataDir);
    const readBare = makeTempDir('24h-read-bare-');
    const pushBare1 = makeTempDir('24h-push1-bare-');
    const pushBare2 = makeTempDir('24h-push2-bare-');
    const workRepo = initTempGitRepo('main');
    realGit(readBare, ['init', '--bare']);
    realGit(pushBare1, ['init', '--bare']);
    realGit(pushBare2, ['init', '--bare']);
    realGit(workRepo, ['remote', 'add', 'origin', readBare]);
    // Configure split read/write remotes with TWO pushurls
    realGit(workRepo, ['remote', 'set-url', '--push', '--add', 'origin', pushBare1]);
    realGit(workRepo, ['remote', 'set-url', '--push', '--add', 'origin', pushBare2]);

    // Configure .husky/pre-commit via core.hooksPath=.husky
    const huskyDir = join(workRepo, '.husky');
    mkdirSync(huskyDir, { recursive: true });
    const huskyMarker = join(dataDir, 'husky-ran.txt');
    const huskyHook = join(huskyDir, 'pre-commit');
    writeFileSync(huskyHook, `#!/bin/sh\necho "husky-ok" > "${huskyMarker}"\nexit 0\n`, 'utf8');
    chmodSync(huskyHook, 0o755);
    realGit(workRepo, ['config', 'core.hooksPath', '.husky']);

    // Unit test stripManaged24hoursGitConfigEnv: strips legacy hooksPath + managed pushInsteadOf + paired empty pushurl reset, keeps user non-empty pushurl & custom hooksPath
    const stripped = stripManaged24hoursGitConfigEnv({
      GIT_CONFIG_COUNT: '6',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: legacyHooks.hooksDir,
      GIT_CONFIG_KEY_1: 'user.name',
      GIT_CONFIG_VALUE_1: 'Preserved User',
      GIT_CONFIG_KEY_2: 'remote.origin.pushurl',
      GIT_CONFIG_VALUE_2: '',
      GIT_CONFIG_KEY_3: GIT_PUSH_BLOCKED_URL_KEY,
      GIT_CONFIG_VALUE_3: '',
      GIT_CONFIG_KEY_4: 'core.hooksPath',
      GIT_CONFIG_VALUE_4: '/custom/user/hooks',
      GIT_CONFIG_KEY_5: 'remote.custom.pushurl',
      GIT_CONFIG_VALUE_5: 'https://example.invalid/custom.git',
    });
    expect(stripped.GIT_CONFIG_COUNT).toBe('3');
    expect(stripped.GIT_CONFIG_KEY_0).toBe('user.name');
    expect(stripped.GIT_CONFIG_VALUE_0).toBe('Preserved User');
    expect(stripped.GIT_CONFIG_KEY_1).toBe('core.hooksPath');
    expect(stripped.GIT_CONFIG_VALUE_1).toBe('/custom/user/hooks');
    expect(stripped.GIT_CONFIG_KEY_2).toBe('remote.custom.pushurl');
    expect(stripped.GIT_CONFIG_VALUE_2).toBe('https://example.invalid/custom.git');

    // Inject legacy 24hours core.hooksPath AND user-defined user.name into parent process.env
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

      // Live managed PTY commit + push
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

      // Layer 3 defense-in-depth bypassing PATH with real /usr/bin/git on split read/write multi-pushurl repo!
      const realGitBin = daemon.ptyManager.getRealGitPath()!;
      expect(
        spawnSync(realGitBin, ['remote', 'get-url', 'origin'], {
          cwd: workRepo,
          env: blockedEnv,
          encoding: 'utf8',
        }).stdout.trim(),
      ).toBe(readBare);
      expect(
        spawnSync(realGitBin, ['fetch', 'origin'], { cwd: workRepo, env: blockedEnv }).status,
      ).toBe(0);

      const blockedPushUrls = spawnSync(realGitBin, ['remote', 'get-url', '--all', '--push', 'origin'], {
        cwd: workRepo,
        env: blockedEnv,
        encoding: 'utf8',
      })
        .stdout.trim()
        .split(/\r?\n/)
        .filter(Boolean);
      expect(blockedPushUrls.length).toBeGreaterThan(0);
      for (const u of blockedPushUrls) {
        expect(u).toBe(`24hours-push-blocked://${readBare}`);
      }

      const directBypassPush = spawnSync(realGitBin, ['push', '--no-verify', 'origin', 'main'], {
        cwd: workRepo,
        env: blockedEnv,
        encoding: 'utf8',
      });
      expect(directBypassPush.status).not.toBe(0);
      expect(String(directBypassPush.stderr)).toContain(GIT_SHIM_BLOCK_MESSAGE);
      expect(realGit(readBare, ['branch'])).toBe('');
      expect(realGit(pushBare1, ['branch'])).toBe('');
      expect(realGit(pushBare2, ['branch'])).toBe('');

      // Toggle blockGitPush: false -> restores original split pushurls and allows pushing to BOTH pushBare1 & pushBare2!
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
      expect(Object.values(allowedEnv)).not.toContain(GIT_PUSH_BLOCKED_URL_KEY);

      const restoredPushUrls = spawnSync(realGitBin, ['remote', 'get-url', '--all', '--push', 'origin'], {
        cwd: workRepo,
        env: allowedEnv,
        encoding: 'utf8',
      })
        .stdout.trim()
        .split(/\r?\n/)
        .filter(Boolean);
      expect(restoredPushUrls).toEqual([pushBare1, pushBare2]);

      const allowedPush = spawnSync(realGitBin, ['push', 'origin', 'main'], {
        cwd: workRepo,
        env: allowedEnv,
        encoding: 'utf8',
      });
      expect(allowedPush.status, allowedPush.stderr).toBe(0);
      expect(realGit(pushBare1, ['branch'])).toContain('main');
      expect(realGit(pushBare2, ['branch'])).toContain('main');
      expect(realGit(readBare, ['branch'])).toBe('');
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

  it('keeps managed binDir first across non-shell top-level panes spawning zsh -l -c / bash -l -c, default Linux non-login bash, and interactive login bash -l while preserving login_shell and single .bashrc execution', async () => {
    const dataDir = makeTempDir('24h-shell-init-');
    const bareRemote = makeTempDir('24h-shell-bare-');
    const workRepo = initTempGitRepo('main');
    realGit(bareRemote, ['init', '--bare']);
    realGit(workRepo, ['remote', 'add', 'origin', bareRemote]);

    const zshBin = findPosixShellBinary('zsh');
    const bashBin = findPosixShellBinary('bash');
    expect(isCiEnv({})).toBe(false);
    expect(isCiEnv({ CI: 'false' })).toBe(false);
    expect(isCiEnv({ CI: '0' })).toBe(false);
    expect(isCiEnv({ CI: 'true' })).toBe(true);
    expect(isCiEnv({ CI: '1' })).toBe(true);
    expect(findPosixShellBinary('zsh', { PATH: makeTempDir('24h-no-zsh-') }, [])).toBeUndefined();
    if (isCiEnv()) {
      expect(zshBin, 'Expected zsh to be installed on CI test host').toBeTruthy();
    }
    expect(bashBin, 'Expected bash to be installed on test host').toBeTruthy();

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    // Build a non-shell top-level pane (e.g. an agent CLI binary like node/codex/agy)
    const ws = daemon.store.createWorkspace({
      name: 'Universal Shell Init WS',
      repoPath: workRepo,
      worktreeEnabled: false,
      panes: [
        {
          name: 'AgentCLI',
          role: 'dev',
          adapterId: 'codex',
          command: process.execPath,
          args: [],
          cwd: workRepo,
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
        {
          name: 'LoginBash',
          role: 'dev',
          adapterId: 'shell',
          command: bashBin!,
          args: ['-l'],
          cwd: workRepo,
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 1,
        },
      ],
    });

    const cliBinDir = daemon.ptyManager.getCliBinDir();
    const expectedGitShim = join(cliBinDir, 'git');
    const shellInit = daemon.ptyManager.getManagedShellInit();

    // 1. Non-shell top-level pane env automatically carries ZDOTDIR + BASH_ENV + TWENTYFOUR_BIN_DIR
    const userHome = makeTempDir('24h-shell-user-home-');
    const userZdotdir = makeTempDir('24h-shell-user-zdot-');
    const rcCounterLog = join(userHome, 'bashrc-runs.log');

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
    writeFileSync(
      join(userHome, '.bash_profile'),
      'export PATH="/usr/local/bin:/usr/bin:/bin:$PATH"\n[ -r "$HOME/.bashrc" ] && . "$HOME/.bashrc"\n',
      'utf8',
    );
    writeFileSync(
      join(userHome, '.bashrc'),
      `echo ran >> "${rcCounterLog}"\nexport PATH="/usr/local/bin:/usr/bin:/bin:$PATH"\n`,
      'utf8',
    );

    const savedHome = process.env.HOME;
    const savedZdot = process.env.ZDOTDIR;
    process.env.HOME = userHome;
    process.env.ZDOTDIR = userZdotdir;
    let nonShellEnv: Record<string, string>;
    try {
      nonShellEnv = daemon.ptyManager.buildPaneEnvForTest(ws.panes[0]!);
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedZdot === undefined) delete process.env.ZDOTDIR;
      else process.env.ZDOTDIR = savedZdot;
    }

    expect(nonShellEnv.ZDOTDIR).toBe(shellInit.zshDir);
    expect(nonShellEnv.BASH_ENV).toBe(shellInit.bashEnvPath);
    expect(nonShellEnv.TWENTYFOUR_BIN_DIR).toBe(cliBinDir);

    // 1a. Non-shell pane spawns child `zsh -l -c` -> selects managed git, restores ZDOTDIR, blocks push (126)!
    // On non-CI dev machines without zsh installed, gracefully skip only the zsh sub-assertion while keeping
    // ZDOTDIR env wiring and all bash guardrail assertions mandatory (CI still strictly requires zsh above).
    if (zshBin) {
      const childZsh = spawnSync(
        zshBin,
        ['-l', '-c', 'printf "%s|%s\\n" "$(command -v git)" "${ZDOTDIR:-UNSET}"; git push origin main'],
        { cwd: workRepo, env: nonShellEnv, encoding: 'utf8' },
      );
      expect(childZsh.status, `child zsh stderr: ${childZsh.stderr}`).toBe(GIT_SHIM_BLOCK_EXIT_CODE);
      expect(String(childZsh.stdout).trim()).toBe(`${expectedGitShim}|${userZdotdir}`);
      expect(String(childZsh.stderr)).toContain(GIT_SHIM_BLOCK_MESSAGE);
    }

    // 1b. Non-shell pane spawns child `bash -l -c` -> login_shell=1, .bashrc ran ONCE, selects managed git, blocks push (126)!
    rmSync(rcCounterLog, { force: true });
    const childBashLoginC = spawnSync(
      bashBin!,
      [
        '-l',
        '-c',
        'shopt -q login_shell && L=1 || L=0; printf "%s|%s\\n" "$(command -v git)" "$L"; git push origin main',
      ],
      { cwd: workRepo, env: nonShellEnv, encoding: 'utf8' },
    );
    expect(childBashLoginC.status, `child bash -l -c stderr: ${childBashLoginC.stderr}`).toBe(
      GIT_SHIM_BLOCK_EXIT_CODE,
    );
    expect(String(childBashLoginC.stdout).trim()).toBe(`${expectedGitShim}|1`);
    expect(readFileSync(rcCounterLog, 'utf8').trim().split(/\r?\n/)).toHaveLength(1);

    // 1c. Two-level nested `bash -l -c 'bash -l -c ...'` preserves BASH_ENV and keeps managed git first at depth 2!
    const nestedBashRun = spawnSync(
      bashBin!,
      [
        '-l',
        '-c',
        `${bashBin!} -l -c 'printf "%s\\n" "$(command -v git)"; git push origin main'`,
      ],
      { cwd: workRepo, env: nonShellEnv, encoding: 'utf8' },
    );
    expect(nestedBashRun.status, `nested bash stderr: ${nestedBashRun.stderr}`).toBe(
      GIT_SHIM_BLOCK_EXIT_CODE,
    );
    expect(String(nestedBashRun.stdout).trim()).toBe(expectedGitShim);
    expect(String(nestedBashRun.stderr)).toContain(GIT_SHIM_BLOCK_MESSAGE);

    // 2. Linux default non-login interactive `bash` (args: []) -> rewritten to `--rcfile bashrc.sh`, .bashrc runs ONCE, login_shell=0, selects managed git!
    rmSync(rcCounterLog, { force: true });
    const wiredDefaultBash = applyManagedShellInit(
      bashBin!,
      [],
      nonShellEnv,
      shellInit,
      cliBinDir,
      'linux',
    );
    expect(wiredDefaultBash.args).toEqual(['--rcfile', shellInit.bashRcPath]);
    const defaultBashRun = spawnSync(
      wiredDefaultBash.command,
      [
        ...wiredDefaultBash.args,
        '-i',
        '-c',
        'shopt -q login_shell && L=1 || L=0; printf "%s|%s\\n" "$(command -v git)" "$L"; git push origin main',
      ],
      { cwd: workRepo, env: wiredDefaultBash.env, encoding: 'utf8' },
    );
    expect(defaultBashRun.status, `default bash stderr: ${defaultBashRun.stderr}`).toBe(
      GIT_SHIM_BLOCK_EXIT_CODE,
    );
    expect(String(defaultBashRun.stdout).trim()).toBe(`${expectedGitShim}|0`);
    expect(readFileSync(rcCounterLog, 'utf8').trim().split(/\r?\n/)).toHaveLength(1);

    // 3. Interactive login `bash -l` inside a REAL PTY -> preserves `-l` (login_shell=1), .bashrc runs ONCE, first prompt hook keeps managed git first & blocks push (126)!
    rmSync(rcCounterLog, { force: true });
    const wiredLoginBash = applyManagedShellInit(
      bashBin!,
      ['-l'],
      nonShellEnv,
      shellInit,
      cliBinDir,
      'darwin',
    );
    expect(wiredLoginBash.args).toEqual(['-l']);
    expect(wiredLoginBash.env.TWENTYFOUR_BASH_PROMPT_HOOK).toBe(shellInit.bashLoginPromptHookPath);

    const loginBashOutFile = join(dataDir, 'login-bash-pty.txt');
    const savedHome2 = process.env.HOME;
    process.env.HOME = userHome;
    try {
      const loginPane = ws.panes[1]!;
      daemon.ptyManager.startPane(ws.id, loginPane.id);
      await new Promise((r) => setTimeout(r, 400));
      daemon.ptyManager.writeInput(
        loginPane.id,
        `shopt -q login_shell && L=1 || L=0; G="$(command -v git)"; git push origin main >/dev/null 2>&1; C=$?; printf "%s|%s|%s\\n" "$G" "$L" "$C" > "${loginBashOutFile}"\r`,
      );
      const loginBashResult = (await waitForFileContent(loginBashOutFile)).trim();
      expect(loginBashResult).toBe(`${expectedGitShim}|1|${GIT_SHIM_BLOCK_EXIT_CODE}`);
      expect(readFileSync(rcCounterLog, 'utf8').trim().split(/\r?\n/)).toHaveLength(1);
    } finally {
      if (savedHome2 === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome2;
    }
  });

  it('compiles, caches, identifies for anti-recursion, and fails closed on Windows when blockGitPush=true and csc.exe is unavailable or fails', () => {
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
    expect(is24hoursGitShimFile(first.exePath)).toBe(true);

    // Fail-closed in PtyManager when simulated win32 lacks csc.exe or compile fails
    const failDataDir = makeTempDir('24h-win-failclosed-');
    const repoDir = initTempGitRepo('main');
    const db = openDaemonDatabase(':memory:');
    try {
      const store = new DaemonStore(db);
      const wsBlocked = store.createWorkspace({
        name: 'Win Blocked WS',
        repoPath: repoDir,
        worktreeEnabled: false,
        blockGitPush: true,
        panes: [
          {
            name: 'Dev',
            role: 'dev',
            adapterId: 'shell',
            command: '/bin/sh',
            args: [],
            cwd: repoDir,
            permissionScope: 'workspace-write',
            autoRestart: false,
            persistent: true,
            order: 0,
          },
        ],
      });
      const wsAllowed = store.createWorkspace({
        name: 'Win Allowed WS',
        repoPath: repoDir,
        worktreeEnabled: false,
        blockGitPush: false,
        panes: [
          {
            name: 'Dev',
            role: 'dev',
            adapterId: 'shell',
            command: '/bin/sh',
            args: [],
            cwd: repoDir,
            permissionScope: 'workspace-write',
            autoRestart: false,
            persistent: true,
            order: 0,
          },
        ],
      });

      const winPty = new PtyManager({
        store,
        scanner: new CliScanner(),
        dataDir: failDataDir,
        daemonUrl: 'http://127.0.0.1:0',
        platform: 'win32',
        gitShimOptions: {
          env: { SystemRoot: join(failDataDir, 'missing-windows'), PATH: '' },
        },
      });
      try {
        let caughtErr: unknown;
        try {
          winPty.buildPaneEnvForTest(wsBlocked.panes[0]!);
        } catch (err) {
          caughtErr = err;
        }
        expect(caughtErr).toBeInstanceOf(DaemonHttpError);
        expect((caughtErr as DaemonHttpError).code).toBe('GIT_PUSH_GUARD_UNAVAILABLE');
        expect((caughtErr as DaemonHttpError).statusCode).toBe(500);

        let startErr: unknown;
        try {
          winPty.startPane(wsBlocked.id, wsBlocked.panes[0]!.id);
        } catch (err) {
          startErr = err;
        }
        expect(startErr).toBeInstanceOf(DaemonHttpError);
        expect((startErr as DaemonHttpError).code).toBe('GIT_PUSH_GUARD_UNAVAILABLE');
        expect((startErr as DaemonHttpError).statusCode).toBe(500);

        // When blockGitPush is explicitly disabled, Windows pane env succeeds cleanly!
        const allowedWinEnv = winPty.buildPaneEnvForTest(wsAllowed.panes[0]!);
        expect(allowedWinEnv[HOOK_ENV_VARS.BLOCK_GIT_PUSH]).toBe('0');
      } finally {
        winPty.stopAll();
      }

      // Also verify compiler non-zero exit fails closed identically
      const compileFailDir = makeTempDir('24h-win-cscfail-');
      const winPtyCompileFail = new PtyManager({
        store,
        scanner: new CliScanner(),
        dataDir: compileFailDir,
        daemonUrl: 'http://127.0.0.1:0',
        platform: 'win32',
        gitShimOptions: {
          cscPath: 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
          compileRunner: () => ({ status: 1, stderr: 'CS0001 simulated compiler error' }),
        },
      });
      try {
        expect(() => winPtyCompileFail.startPane(wsBlocked.id, wsBlocked.panes[0]!.id)).toThrow(
          /CS0001 simulated compiler error/,
        );
        expect(winPtyCompileFail.buildPaneEnvForTest(wsAllowed.panes[0]!)[HOOK_ENV_VARS.BLOCK_GIT_PUSH]).toBe('0');
      } finally {
        winPtyCompileFail.stopAll();
      }
    } finally {
      db.close();
    }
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

  it('preserves repo_trust source across unrelated workspace saves and keeps trust=false idempotent for explicit local overrides', async () => {
    const dataDir = makeTempDir('24h-trust-push-data-');
    const repoDisable = initTempGitRepo('main');
    const repoSafe = initTempGitRepo('main');

    mkdirSync(join(repoDisable, '.24hours'), { recursive: true });
    writeFileSync(
      join(repoDisable, '.24hours', 'workspace.json'),
      JSON.stringify({ blockGitPush: false }, null, 2),
      'utf8',
    );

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

    // 3. Explicit trust-config { trust: true } derives blockGitPush=false (source='repo_trust')
    const trustRes = await fetch(`${daemon.url}${API_ROUTES.workspaceTrustConfig(untrustedWs.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trust: true }),
    });
    expect(trustRes.status).toBe(200);
    const { workspace: trustedWs } = (await trustRes.json()) as { workspace: WorkspaceConfig };
    expect(trustedWs.repoConfigTrusted).toBe(true);
    expect(trustedWs.blockGitPush).toBe(false);

    // 3a. Saving unrelated defaultBranch (omitting blockGitPush) AND saving unchanged blockGitPush=false MUST preserve repo_trust!
    const patchBranchOnly = await fetch(`${daemon.url}${API_ROUTES.workspace(untrustedWs.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultBranch: 'develop' }),
    });
    expect(patchBranchOnly.status).toBe(200);

    const patchSameValue = await fetch(`${daemon.url}${API_ROUTES.workspace(untrustedWs.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Untrusted Push Off Renamed', blockGitPush: false }),
    });
    expect(patchSameValue.status).toBe(200);

    // 4. Revoking trust { trust: false } STILL restores repo-derived blockGitPush back to true!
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

    // 5. Explicit local PATCH { blockGitPush: false } (true -> false) is NEVER clobbered by repeated POST /trust-config { trust: false }
    const localPatchRes = await fetch(`${daemon.url}${API_ROUTES.workspace(untrustedWs.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blockGitPush: false }),
    });
    expect(localPatchRes.status).toBe(200);
    expect(((await localPatchRes.json()) as { workspace: WorkspaceConfig }).workspace.blockGitPush).toBe(
      false,
    );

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

  it('migrates both legacy v9 AND R1 v10 SQLite databases smoothly to v11 with zero SQL errors on workspace update', () => {
    // 1. Legacy v9 DB (missing both block_git_push and block_git_push_source)
    const dirV9 = makeTempDir('24h-mig-v9-');
    const dbV9Path = join(dirV9, 'legacy-v9.db');
    const legacyV9 = new DatabaseSync(dbV9Path);
    legacyV9.exec(`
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
    legacyV9.close();

    const migratedV9 = openDaemonDatabase(dbV9Path);
    expect(migratedV9.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    const storeV9 = new DaemonStore(migratedV9);
    const wsV9 = storeV9.getWorkspace('ws_v9');
    expect(wsV9?.blockGitPush).toBe(true);
    const renamedV9 = storeV9.updateWorkspace('ws_v9', { name: 'Legacy V9 Renamed' });
    expect(renamedV9?.name).toBe('Legacy V9 Renamed');
    expect(renamedV9?.blockGitPush).toBe(true);
    migratedV9.close();

    // 2. R1 v10 DB (already has block_git_push and schema_migrations version=10, missing block_git_push_source)
    const dirV10 = makeTempDir('24h-mig-r1v10-');
    const dbV10Path = join(dirV10, 'legacy-r1-v10.db');
    const legacyV10 = new DatabaseSync(dbV10Path);
    legacyV10.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL,
        default_branch TEXT NOT NULL DEFAULT 'main', worktree_base_dir TEXT,
        worktree_enabled INTEGER NOT NULL DEFAULT 1, block_git_push INTEGER NOT NULL DEFAULT 1,
        max_review_rounds INTEGER NOT NULL DEFAULT 2, review_mode TEXT NOT NULL DEFAULT 'single',
        merge_authority TEXT NOT NULL DEFAULT 'human', draft_wait_ms INTEGER NOT NULL DEFAULT 15000,
        stall_timeout_ms INTEGER NOT NULL DEFAULT 600000, verify_commands_json TEXT NOT NULL DEFAULT '[]',
        auto_start_panes INTEGER NOT NULL DEFAULT 0, repo_config_trusted INTEGER NOT NULL DEFAULT 1,
        untrusted_repo_config_json TEXT, last_task_seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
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
        (9, 'pane_dimensions', '2026-01-01T00:00:00.000Z'),
        (10, 'workspace_block_git_push_guardrail', '2026-01-01T00:00:00.000Z');
      INSERT INTO meta (key, value, updated_at) VALUES ('schema_version', '10', '2026-01-01T00:00:00.000Z');
      INSERT INTO workspaces (id, name, repo_path, block_git_push, created_at, updated_at)
      VALUES ('ws_v10', 'Legacy R1 V10 WS', '/tmp/legacy-v10', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    legacyV10.close();

    const migratedV10 = openDaemonDatabase(dbV10Path);
    expect(migratedV10.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    const storeV10 = new DaemonStore(migratedV10);
    const renamedV10 = storeV10.updateWorkspace('ws_v10', { name: 'Legacy R1 V10 Renamed' });
    expect(renamedV10?.name).toBe('Legacy R1 V10 Renamed');
    expect(renamedV10?.blockGitPush).toBe(true);
    const srcRow = migratedV10.db
      .prepare('SELECT block_git_push_source FROM workspaces WHERE id = ?')
      .get('ws_v10') as { block_git_push_source?: string };
    expect(srcRow?.block_git_push_source).toBe('default');
    migratedV10.close();

    // Idempotent reopen
    const reopened = openDaemonDatabase(dbV10Path);
    expect(reopened.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    reopened.close();
  });

  it('fails closed with stderr diagnostic when git alias batch query fails (exit 128) vs allows through when no aliases exist (exit 1)', () => {
    const dataDir = makeTempDir('24h-alias-fail-data-');
    const fakeBinDir = makeTempDir('24h-fake-git-');
    const shim = ensureGitShim(dataDir, { isElectron: false });

    const fakeFailGit = join(fakeBinDir, 'git-fail');
    writeFileSync(
      fakeFailGit,
      '#!/bin/sh\necho "fatal: bad config line 1 in file .git/config" >&2\nexit 128\n',
      'utf8',
    );
    chmodSync(fakeFailGit, 0o755);

    const fakeNoAliasGit = join(fakeBinDir, 'git-noalias');
    writeFileSync(
      fakeNoAliasGit,
      '#!/bin/sh\nif [ "$1" = "config" ]; then\n  exit 1\nfi\necho "backend-reached:$*"\nexit 42\n',
      'utf8',
    );
    chmodSync(fakeNoAliasGit, 0o755);

    // Direct TypeScript parseGitSubcommand verification
    const tsFail = parseGitSubcommand(['customcmd'], {}, { realGitPath: fakeFailGit });
    expect(tsFail.blocked).toBe(true);
    expect(tsFail.diagnostic).toContain('bad config line 1');

    const tsNoAlias = parseGitSubcommand(['customcmd'], {}, { realGitPath: fakeNoAliasGit });
    expect(tsNoAlias.blocked).toBe(false);

    const runners = [
      {
        name: 'posix-shim',
        run: (args: string[], env: NodeJS.ProcessEnv) =>
          spawnSync(shim.posixShimPath, args, { env, encoding: 'utf8' }),
      },
      {
        name: 'node-shim',
        run: (args: string[], env: NodeJS.ProcessEnv) =>
          spawnSync(process.execPath, [shim.nodeShimPath, ...args], { env, encoding: 'utf8' }),
      },
    ];

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${shim.binDir}:${process.env.PATH ?? ''}`,
      [HOOK_ENV_VARS.PANE_ID]: 'pane_fail_closed',
      [HOOK_ENV_VARS.BLOCK_GIT_PUSH]: '1',
    };

    for (const runner of runners) {
      const failRes = runner.run(['customcmd'], {
        ...baseEnv,
        [HOOK_ENV_VARS.REAL_GIT]: fakeFailGit,
      });
      expect(failRes.status, `[${runner.name}] expected 126 on alias query failure`).toBe(
        GIT_SHIM_BLOCK_EXIT_CODE,
      );
      expect(String(failRes.stderr)).toContain('bad config line 1');
      expect(String(failRes.stderr)).toContain(GIT_SHIM_BLOCK_MESSAGE);

      const noAliasRes = runner.run(['customcmd'], {
        ...baseEnv,
        [HOOK_ENV_VARS.REAL_GIT]: fakeNoAliasGit,
      });
      expect(noAliasRes.status, `[${runner.name}] expected passthrough 42 when exit 1 (no alias)`).toBe(42);
      expect(String(noAliasRes.stdout)).toContain('backend-reached:customcmd');
    }
  });

  it('blocks runtime-added dynamic remote + pushurl inside an already-running managed PTY and restores blockGitPush=true when revoking trust on an upgraded R1 v10 trusted DB', async () => {
    // Part A: Dynamic remote + pushurl added AFTER pane start inside a running managed PTY
    const ptyDataDir = makeTempDir('24h-dyn-remote-data-');
    const dynRepo = initTempGitRepo('main');
    const dynReadBare = makeTempDir('24h-dyn-read-bare-');
    const dynWriteBare = makeTempDir('24h-dyn-write-bare-');
    realGit(dynReadBare, ['init', '--bare']);
    realGit(dynWriteBare, ['init', '--bare']);

    const ptyDaemon = await startDaemonServer({
      port: 0,
      dataDir: ptyDataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(ptyDaemon);

    const dynWs = ptyDaemon.store.createWorkspace({
      name: 'Dynamic Remote PTY WS',
      repoPath: dynRepo,
      worktreeEnabled: false,
      panes: [
        {
          name: 'Shell',
          role: 'dev',
          adapterId: 'shell',
          command: '/bin/sh',
          args: [],
          cwd: dynRepo,
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });
    const dynPane = dynWs.panes[0]!;
    const dynResultFile = join(ptyDataDir, 'dyn-push-exit.txt');
    ptyDaemon.ptyManager.startPane(dynWs.id, dynPane.id);
    await new Promise((r) => setTimeout(r, 250));
    ptyDaemon.ptyManager.writeInput(
      dynPane.id,
      `git remote add dyn "${dynReadBare}" && git config remote.dyn.pushurl "${dynWriteBare}" && (git push dyn main; echo $? > "${dynResultFile}")\r`,
    );
    const dynExit = (await waitForFileContent(dynResultFile)).trim();
    expect(dynExit).toBe(String(GIT_SHIM_BLOCK_EXIT_CODE));
    expect(realGit(dynReadBare, ['branch'])).toBe('');
    expect(realGit(dynWriteBare, ['branch'])).toBe('');

    // Part B: R1 v10 trusted DB (repo_config_trusted=1, block_git_push=0, no block_git_push_source) upgraded to v11 -> revoke trust restores blockGitPush=true!
    const upgradeDir = makeTempDir('24h-r1v10-trusted-upgrade-');
    const upgradeDataDir = join(upgradeDir, 'data');
    mkdirSync(upgradeDataDir, { recursive: true });
    const upgradeDbPath = join(upgradeDir, 'r1-v10-trusted.db');
    const repoWithDisable = initTempGitRepo('main');
    mkdirSync(join(repoWithDisable, '.24hours'), { recursive: true });
    writeFileSync(
      join(repoWithDisable, '.24hours', 'workspace.json'),
      JSON.stringify({ blockGitPush: false }, null, 2),
      'utf8',
    );

    // Build a full real R1 v10 DB (all tables intact, no block_git_push_source column, schema_version=10)
    const seedDb = openDaemonDatabase(upgradeDbPath);
    seedDb.close();
    const r1Db = new DatabaseSync(upgradeDbPath);
    r1Db.exec(`
      ALTER TABLE workspaces DROP COLUMN block_git_push_source;
      DELETE FROM schema_migrations WHERE version >= 11;
      UPDATE meta SET value = '10' WHERE key = 'schema_version';
    `);
    r1Db
      .prepare(
        `INSERT INTO workspaces (
          id, name, repo_path, block_git_push, repo_config_trusted, created_at, updated_at
        ) VALUES (?, ?, ?, 0, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run('ws_r1_trusted', 'R1 V10 Trusted WS', repoWithDisable);
    r1Db.close();

    const upgradedDaemon = await startDaemonServer({
      port: 0,
      dataDir: upgradeDataDir,
      dbPath: upgradeDbPath,
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(upgradedDaemon);

    const beforeRevoke = upgradedDaemon.store.getWorkspace('ws_r1_trusted');
    expect(beforeRevoke?.repoConfigTrusted).toBe(true);
    expect(beforeRevoke?.blockGitPush).toBe(false);

    const revokeRes = await fetch(
      `${upgradedDaemon.url}${API_ROUTES.workspaceTrustConfig('ws_r1_trusted')}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trust: false }),
      },
    );
    expect(revokeRes.status).toBe(200);
    const { workspace: afterRevoke } = (await revokeRes.json()) as { workspace: WorkspaceConfig };
    expect(afterRevoke.repoConfigTrusted).toBe(false);
    expect(afterRevoke.blockGitPush).toBe(true);

    // Confirm persisted across re-read
    const rereadRes = await fetch(`${upgradedDaemon.url}${API_ROUTES.workspace('ws_r1_trusted')}`);
    expect(rereadRes.status).toBe(200);
    const { workspace: reread } = (await rereadRes.json()) as { workspace: WorkspaceConfig };
    expect(reread.repoConfigTrusted).toBe(false);
    expect(reread.blockGitPush).toBe(true);
  });
});
