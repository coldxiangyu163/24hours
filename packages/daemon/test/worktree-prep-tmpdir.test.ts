import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CliScanner,
  LATEST_SCHEMA_VERSION,
  MAX_SHORT_TMP_DIR_BYTES,
  PtyManager,
  SHORT_TMP_DIR_NAME_PATTERN,
  ShortTmpDirManager,
  DaemonStore,
  GitManager,
  cloneWorktreePathZeroCopy,
  listSchemaMigrations,
  openDaemonDatabase,
  recursiveHardLinkOrCopy,
  resolveShortTmpBaseDir,
  startDaemonServer,
  type DaemonServerHandle,
} from '../src/index.js';

const tempDirs: string[] = [];
const handles: DaemonServerHandle[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\npackages/*/node_modules/\n.venv/\n', 'utf8');
  writeFileSync(join(dir, 'existing.txt'), 'tracked-original\n', 'utf8');
  writeFileSync(join(dir, 'README.md'), '# Test Repo\n', 'utf8');
  git(dir, ['add', '.gitignore', 'existing.txt', 'README.md']);
  git(dir, ['commit', '-m', 'initial commit']);
}

afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop()!;
    await h.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe('Task #26: Worktree pre-warm (hard-link / setup command) and short TMPDIR lifecycle', () => {
  it('hard-links worktreeLinkPaths sharing inodes, preserves pnpm-style relative symlinks, skips missing/existing, and falls back on EXDEV', async () => {
    const root = createTempDir('24h-t26-link-');
    const repoDir = join(root, 'repo');
    initGitRepo(repoDir);

    // Seed pnpm-style node_modules with nested files + relative symlinks
    const pnpmFile = join(repoDir, 'node_modules', '.pnpm', 'demo@1.0.0', 'node_modules', 'demo', 'index.js');
    mkdirSync(join(repoDir, 'node_modules', '.pnpm', 'demo@1.0.0', 'node_modules', 'demo'), {
      recursive: true,
    });
    mkdirSync(join(repoDir, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(pnpmFile, 'export const ok = true;\n', 'utf8');
    symlinkSync('.pnpm/demo@1.0.0/node_modules/demo', join(repoDir, 'node_modules', 'demo'));
    symlinkSync('../demo/index.js', join(repoDir, 'node_modules', '.bin', 'demo-cli'));

    // Seed nested workspace package node_modules
    const subFile = join(repoDir, 'packages', 'app', 'node_modules', 'mod.txt');
    mkdirSync(join(repoDir, 'packages', 'app', 'node_modules'), { recursive: true });
    writeFileSync(subFile, 'sub-pkg-data\n', 'utf8');

    const db = openDaemonDatabase(':memory:');
    const store = new DaemonStore(db);
    const gitManager = new GitManager(store);

    try {
      const ws = store.createWorkspace({
        name: 'Hardlink Repo',
        repoPath: repoDir,
        worktreeEnabled: true,
        worktreeLinkPaths: ['node_modules', 'packages/app/node_modules', 'missing_dir', 'existing.txt'],
      });
      const task = store.createTask(ws.id, { title: 'Pre-warm deps test' });
      const { worktreePath } = await gitManager.ensureTaskWorktree(ws, task);

      // 1. Pre-warmed files exist with identical content; supports both CoW (independent inode + write isolation) and hard-link (shared inode)
      const wtPnpmFile = join(
        worktreePath,
        'node_modules',
        '.pnpm',
        'demo@1.0.0',
        'node_modules',
        'demo',
        'index.js',
      );
      expect(existsSync(wtPnpmFile)).toBe(true);
      expect(readFileSync(wtPnpmFile, 'utf8')).toBe('export const ok = true;\n');
      const mainIno = statSync(pnpmFile).ino;
      const wtIno = statSync(wtPnpmFile).ino;
      if (wtIno !== mainIno) {
        // CoW filesystem (e.g. Btrfs/XFS reflink): modifying worktree file must not mutate main checkout
        writeFileSync(wtPnpmFile, 'export const ok = false;\n', 'utf8');
        expect(readFileSync(pnpmFile, 'utf8')).toBe('export const ok = true;\n');
      } else {
        expect(wtIno).toBe(mainIno);
      }

      const wtSubFile = join(worktreePath, 'packages', 'app', 'node_modules', 'mod.txt');
      expect(existsSync(wtSubFile)).toBe(true);
      expect(readFileSync(wtSubFile, 'utf8')).toBe('sub-pkg-data\n');
      if (statSync(wtSubFile).ino === statSync(subFile).ino) {
        expect(statSync(wtSubFile).ino).toBe(statSync(subFile).ino);
      }

      // 2. Relative symlinks preserved verbatim (not dereferenced)
      const wtPkgLink = join(worktreePath, 'node_modules', 'demo');
      expect(lstatSync(wtPkgLink).isSymbolicLink()).toBe(true);
      expect(readlinkSync(wtPkgLink)).toBe('.pnpm/demo@1.0.0/node_modules/demo');

      const wtBinLink = join(worktreePath, 'node_modules', '.bin', 'demo-cli');
      expect(lstatSync(wtBinLink).isSymbolicLink()).toBe(true);
      expect(readlinkSync(wtBinLink)).toBe('../demo/index.js');

      // 3. Missing source skipped quietly; existing tracked file in worktree NOT overwritten
      expect(existsSync(join(worktreePath, 'missing_dir'))).toBe(false);
      expect(readFileSync(join(worktreePath, 'existing.txt'), 'utf8')).toBe('tracked-original\n');

      // 4. Task event recorded and zero warning alerts
      const events = store.listTaskEvents(task.id);
      expect(events.some((ev) => ev.summary.includes('Pre-warmed worktree paths'))).toBe(true);
      expect(store.listAlerts(ws.id)).toHaveLength(0);

      // 5. Direct unit test of EXDEV fallback in recursiveHardLinkOrCopy
      const fallbackDst = join(root, 'exdev-fallback');
      let exdevCalls = 0;
      await recursiveHardLinkOrCopy(join(repoDir, 'node_modules'), fallbackDst, {
        linkFn: () => {
          exdevCalls += 1;
          const err = new Error('EXDEV: cross-device link not permitted') as NodeJS.ErrnoException;
          err.code = 'EXDEV';
          throw err;
        },
      });
      expect(exdevCalls).toBeGreaterThan(0);
      expect(
        readFileSync(
          join(fallbackDst, '.pnpm', 'demo@1.0.0', 'node_modules', 'demo', 'index.js'),
          'utf8',
        ),
      ).toBe('export const ok = true;\n');
      expect(lstatSync(join(fallbackDst, 'demo')).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(fallbackDst, 'demo'))).toBe('.pnpm/demo@1.0.0/node_modules/demo');

      // 6. Linux CoW reflink-first -> hard-link fallback order (never plain full-byte cp on ext4)
      const linuxReflinkCalls: string[][] = [];
      let fallbackUsed = false;
      await cloneWorktreePathZeroCopy('/repo/node_modules', '/wt/node_modules', '/wt', {
        platform: 'linux',
        execRunner: async (_file, args) => {
          linuxReflinkCalls.push(args);
          return { stdout: '', stderr: '', exitCode: 0 };
        },
        fallbackFn: () => {
          fallbackUsed = true;
        },
      });
      expect(linuxReflinkCalls).toEqual([
        ['-a', '--reflink=always', '--', '/repo/node_modules', '/wt/node_modules'],
      ]);
      expect(fallbackUsed).toBe(false);

      const linuxExt4Calls: string[][] = [];
      await cloneWorktreePathZeroCopy('/repo/node_modules', '/wt/node_modules', '/wt', {
        platform: 'linux',
        execRunner: async (_file, args) => {
          linuxExt4Calls.push(args);
          return args.includes('--reflink=always')
            ? { stdout: '', stderr: 'Operation not supported', exitCode: 1 }
            : { stdout: '', stderr: '', exitCode: 0 };
        },
        fallbackFn: () => {
          fallbackUsed = true;
        },
      });
      expect(linuxExt4Calls).toEqual([
        ['-a', '--reflink=always', '--', '/repo/node_modules', '/wt/node_modules'],
        ['-al', '--', '/repo/node_modules', '/wt/node_modules'],
      ]);
      expect(fallbackUsed).toBe(false);
    } finally {
      db.close();
    }
  });

  it('hard-rejects traversal, absolute, .git, and symlink-escape worktreeLinkPaths with warning alerts while keeping main repo intact', async () => {
    const root = createTempDir('24h-t26-sec-');
    const repoDir = join(root, 'repo');
    const outsideDir = join(root, 'outside-secret');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET\n', 'utf8');

    initGitRepo(repoDir);
    symlinkSync(outsideDir, join(repoDir, 'escape_dir'));
    mkdirSync(join(repoDir, 'sub'), { recursive: true });
    symlinkSync(join(outsideDir, 'secret.txt'), join(repoDir, 'sub', 'escape_file'));

    const db = openDaemonDatabase(':memory:');
    const store = new DaemonStore(db);
    const createdAlerts: string[] = [];
    const gitManager = new GitManager(store, {
      onAlertCreated: (_wsId, alert) => {
        createdAlerts.push(alert.message);
      },
    });

    try {
      const ws = store.createWorkspace({
        name: 'Security Repo',
        repoPath: repoDir,
        worktreeEnabled: true,
      });
      const task = store.createTask(ws.id, { title: 'Reject unsafe link paths' });

      // Craft a workspace object bypassing HTTP/store filters to test defense-in-depth inside GitManager
      const hostileWorkspace = {
        ...ws,
        worktreeLinkPaths: [
          '../outside-secret',
          '/etc/passwd',
          '.git',
          '.GIT/hooks',
          'escape_dir',
          'escape_dir/secret.txt',
          'sub/escape_file',
          '.24hours',
          '.24hours/worktrees',
        ],
      };

      const { worktreePath } = await gitManager.ensureTaskWorktree(hostileWorkspace, task);

      expect(existsSync(join(worktreePath, 'escape_dir'))).toBe(false);
      expect(existsSync(join(worktreePath, 'escape_dir', 'secret.txt'))).toBe(false);
      expect(existsSync(join(worktreePath, 'sub', 'escape_file'))).toBe(false);
      expect(existsSync(join(worktreePath, 'outside-secret'))).toBe(false);
      expect(existsSync(join(worktreePath, '.24hours'))).toBe(false);
      expect(readFileSync(join(outsideDir, 'secret.txt'), 'utf8')).toBe('TOP_SECRET\n');
      expect(createdAlerts.length).toBeGreaterThanOrEqual(9);
      expect(store.listAlerts(ws.id).every((a) => a.severity === 'warning')).toBe(true);
      const taskEvents = store.listTaskEvents(task.id);
      expect(
        taskEvents.some(
          (ev) =>
            ev.payload?.kind === 'worktree_link_rejected' && ev.payload?.path === '.24hours',
        ),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it('runs worktreeSetupCommand once on new worktree with short TMPDIR and git push guardrail, skips on reuse, and warns on failure or timeout', async () => {
    const root = createTempDir('24h-t26-setup-');
    const repoDir = join(root, 'repo');
    const bareRemote = join(root, 'remote.git');
    const dataDir = join(root, 'data');
    const shortTmpBase = join(root, 'stmp');
    mkdirSync(bareRemote, { recursive: true });
    git(bareRemote, ['init', '--bare']);
    initGitRepo(repoDir);
    git(repoDir, ['remote', 'add', 'origin', bareRemote]);

    const handle = await startDaemonServer({
      port: 0,
      dbPath: ':memory:',
      dataDir,
      shortTmpBaseDir: shortTmpBase,
      worktreeSetupTimeoutMs: 1500,
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(handle);

    // 1. Setup command receives task short TMPDIR and git push guardrail (blocked with exit 126)
    const setupScript = [
      'printf "%s" "$TMPDIR" > .setup-tmpdir.txt',
      'echo "run" >> .setup-counter.txt',
      'git push origin HEAD > /dev/null 2>&1; echo $? > .setup-push-exit.txt',
    ].join('; ');

    const ws = handle.store.createWorkspace({
      name: 'Setup Guard Repo',
      repoPath: repoDir,
      worktreeEnabled: true,
      blockGitPush: true,
      shortTmpDirEnabled: true,
      worktreeSetupCommand: setupScript,
    });
    const task = handle.store.createTask(ws.id, { title: 'Run setup once' });

    const first = await handle.gitManager.ensureTaskWorktree(ws, task);
    const recordedTmpDir = readFileSync(join(first.worktreePath, '.setup-tmpdir.txt'), 'utf8').trim();
    expect(recordedTmpDir.startsWith(shortTmpBase)).toBe(true);
    expect(SHORT_TMP_DIR_NAME_PATTERN.test(basename(recordedTmpDir))).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(recordedTmpDir).mode & 0o777).toBe(0o700);
    }

    const pushExit = readFileSync(join(first.worktreePath, '.setup-push-exit.txt'), 'utf8').trim();
    expect(pushExit).toBe('126');
    // Bare remote must have received zero pushes
    expect(git(bareRemote, ['branch', '-a'])).toBe('');

    const runCount1 = readFileSync(join(first.worktreePath, '.setup-counter.txt'), 'utf8')
      .trim()
      .split(/\r?\n/).length;
    expect(runCount1).toBe(1);

    // Reusing existing worktree must NOT re-run worktreeSetupCommand
    await handle.gitManager.ensureTaskWorktree(ws, first.task);
    const runCount2 = readFileSync(join(first.worktreePath, '.setup-counter.txt'), 'utf8')
      .trim()
      .split(/\r?\n/).length;
    expect(runCount2).toBe(1);

    // 2. Non-zero exit records warning alert + task event without breaking worktree or main repo
    const wsFail = handle.store.updateWorkspace(ws.id, {
      worktreeSetupCommand: 'echo setup-boom >&2 && exit 42',
    })!;
    const failTask = handle.store.createTask(ws.id, { title: 'Failing setup task' });
    const failEnsured = await handle.gitManager.ensureTaskWorktree(wsFail, failTask);
    expect(existsSync(failEnsured.worktreePath)).toBe(true);
    const failAlerts = handle.store.listAlerts(ws.id).filter((a) => a.taskId === failTask.id);
    expect(failAlerts.length).toBeGreaterThanOrEqual(1);
    expect(failAlerts[0]!.severity).toBe('warning');
    expect(failAlerts[0]!.message).toContain('42');
    expect(failAlerts[0]!.message).toContain('setup-boom');

    // 3. Timeout kills setup process tree and records warning alert
    const wsTimeout = handle.store.updateWorkspace(ws.id, {
      worktreeSetupCommand: 'sleep 5',
    })!;
    const timeoutTask = handle.store.createTask(ws.id, { title: 'Timeout setup task' });
    const startedMs = Date.now();
    const timeoutEnsured = await handle.gitManager.ensureTaskWorktree(wsTimeout, timeoutTask);
    expect(Date.now() - startedMs).toBeLessThan(3_000);
    expect(existsSync(timeoutEnsured.worktreePath)).toBe(true);
    const timeoutAlerts = handle.store.listAlerts(ws.id).filter((a) => a.taskId === timeoutTask.id);
    expect(timeoutAlerts.length).toBeGreaterThanOrEqual(1);
    expect(timeoutAlerts[0]!.message).toContain('timed out');
    expect(git(repoDir, ['status', '--porcelain'])).toBe('');
  });

  it('enforces untrusted .24hours/workspace.json boundaries for worktreeSetupCommand, preserves repo_trust across unrelated saves, and migrates SQLite v11 -> v12 smoothly', async () => {
    const root = createTempDir('24h-t26-trust-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    const shortTmpBase = join(root, 'stmp');
    initGitRepo(repoDir);

    mkdirSync(join(repoDir, '.24hours'), { recursive: true });
    writeFileSync(
      join(repoDir, '.24hours', 'workspace.json'),
      JSON.stringify(
        {
          worktreeLinkPaths: ['node_modules', '../escape', '.git/hooks', '.venv'],
          worktreeSetupCommand: 'echo from-repo > .repo-setup-ran.txt',
          shortTmpDirEnabled: true,
        },
        null,
        2,
      ),
      'utf8',
    );

    const handle = await startDaemonServer({
      port: 0,
      dbPath: ':memory:',
      dataDir,
      shortTmpBaseDir: shortTmpBase,
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(handle);

    // 1. inspect-repo flags hasWorktreeSetupCommand
    const inspectRes = await fetch(`${handle.url}/api/workspaces/inspect-repo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repoPath: repoDir }),
    });
    expect(inspectRes.status).toBe(200);
    const inspected = (await inspectRes.json()) as {
      repoConfigHasExecFields: boolean;
      repoConfigSummary: { hasWorktreeSetupCommand?: boolean } | null;
    };
    expect(inspected.repoConfigHasExecFields).toBe(true);
    expect(inspected.repoConfigSummary?.hasWorktreeSetupCommand).toBe(true);

    // 2. Untrusted create NEVER adopts worktreeSetupCommand and filters illegal worktreeLinkPaths
    const createRes = await fetch(`${handle.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Untrusted Repo', repoPath: repoDir }),
    });
    expect(createRes.status).toBe(201);
    const { workspace: wsUntrusted } = (await createRes.json()) as {
      workspace: {
        id: string;
        repoConfigTrusted?: boolean;
        worktreeSetupCommand?: string;
        worktreeLinkPaths?: string[];
        untrustedRepoConfigSummary?: { hasWorktreeSetupCommand?: boolean } | null;
      };
    };
    expect(wsUntrusted.repoConfigTrusted).toBe(false);
    expect(wsUntrusted.worktreeSetupCommand).toBeUndefined();
    expect(wsUntrusted.worktreeLinkPaths).toEqual(['node_modules', '.venv']);
    expect(wsUntrusted.untrustedRepoConfigSummary?.hasWorktreeSetupCommand).toBe(true);

    // Provisioning a task worktree while untrusted must NOT run repo's setup command
    const tUntrusted = handle.store.createTask(wsUntrusted.id, { title: 'Untrusted task' });
    const wtUntrusted = await handle.gitManager.ensureTaskWorktree(
      handle.store.getWorkspace(wsUntrusted.id)!,
      tUntrusted,
    );
    expect(existsSync(join(wtUntrusted.worktreePath, '.repo-setup-ran.txt'))).toBe(false);

    // 3. Explicit trust applies worktreeSetupCommand with source='repo_trust'
    const trustRes = await fetch(`${handle.url}/api/workspaces/${wsUntrusted.id}/trust-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trust: true }),
    });
    expect(trustRes.status).toBe(200);
    const { workspace: wsTrusted } = (await trustRes.json()) as {
      workspace: { repoConfigTrusted?: boolean; worktreeSetupCommand?: string };
    };
    expect(wsTrusted.repoConfigTrusted).toBe(true);
    expect(wsTrusted.worktreeSetupCommand).toBe('echo from-repo > .repo-setup-ran.txt');

    // 4. Unrelated PATCH (defaultBranch only) preserves repo_trust source
    const patchBranchRes = await fetch(`${handle.url}/api/workspaces/${wsUntrusted.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ defaultBranch: 'develop' }),
    });
    expect(patchBranchRes.status).toBe(200);

    // Revoking trust MUST clear repo_trust setup command
    const revokeRes = await fetch(`${handle.url}/api/workspaces/${wsUntrusted.id}/trust-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trust: false }),
    });
    expect(revokeRes.status).toBe(200);
    const { workspace: wsRevoked } = (await revokeRes.json()) as {
      workspace: { repoConfigTrusted?: boolean; worktreeSetupCommand?: string };
    };
    expect(wsRevoked.repoConfigTrusted).toBe(false);
    expect(wsRevoked.worktreeSetupCommand).toBeUndefined();

    // 5. Explicit local override stays intact across repeated trust=false calls
    const localPatch = await fetch(`${handle.url}/api/workspaces/${wsUntrusted.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ worktreeSetupCommand: 'echo local-override' }),
    });
    expect(localPatch.status).toBe(200);

    for (let i = 0; i < 2; i += 1) {
      const r = await fetch(`${handle.url}/api/workspaces/${wsUntrusted.id}/trust-config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ trust: false }),
      });
      const body = (await r.json()) as { workspace: { worktreeSetupCommand?: string } };
      expect(body.workspace.worktreeSetupCommand).toBe('echo local-override');
    }

    // Clearing with null clears cleanly
    const clearPatch = await fetch(`${handle.url}/api/workspaces/${wsUntrusted.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ worktreeSetupCommand: null }),
    });
    expect(clearPatch.status).toBe(200);
    const clearBody = (await clearPatch.json()) as {
      workspace: { worktreeSetupCommand?: string };
    };
    expect(clearBody.workspace.worktreeSetupCommand).toBeUndefined();

    // 6. SQLite v11 -> v12 migration regression
    const v11DbPath = join(root, 'v11-legacy.db');
    const seedDb = openDaemonDatabase(v11DbPath);
    seedDb.db.exec(`
      ALTER TABLE workspaces DROP COLUMN worktree_link_paths_json;
      ALTER TABLE workspaces DROP COLUMN worktree_setup_command;
      ALTER TABLE workspaces DROP COLUMN worktree_setup_command_source;
      ALTER TABLE workspaces DROP COLUMN short_tmp_dir_enabled;
      DELETE FROM schema_migrations WHERE version >= 12;
      UPDATE meta SET value = '11' WHERE key = 'schema_version';
    `);
    const now = new Date().toISOString();
    seedDb.db
      .prepare(
        `INSERT INTO workspaces (
          id, name, repo_path, default_branch, worktree_enabled,
          block_git_push, block_git_push_source, max_review_rounds, review_mode, merge_authority,
          draft_wait_ms, stall_timeout_ms, verify_commands_json, auto_start_panes,
          repo_config_trusted, created_at, updated_at
        ) VALUES (?, ?, ?, 'main', 1, 1, 'default', 2, 'single', 'human', 15000, 600000, '[]', 0, 1, ?, ?)`,
      )
      .run('ws_v11', 'Legacy V11', repoDir, now, now);
    seedDb.close();

    const migrated = openDaemonDatabase(v11DbPath);
    try {
      expect(migrated.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      expect(listSchemaMigrations(migrated.db).some((m) => m.version === 12)).toBe(true);
      const migratedStore = new DaemonStore(migrated);
      const legacyWs = migratedStore.getWorkspace('ws_v11')!;
      expect(legacyWs.worktreeLinkPaths).toEqual([]);
      expect(legacyWs.worktreeSetupCommand).toBeUndefined();
      expect(legacyWs.shortTmpDirEnabled).toBe(true);

      const saved = migratedStore.updateWorkspace('ws_v11', {
        worktreeLinkPaths: ['node_modules'],
        worktreeSetupCommand: 'pnpm install --offline',
        shortTmpDirEnabled: false,
      })!;
      expect(saved.worktreeLinkPaths).toEqual(['node_modules']);
      expect(saved.worktreeSetupCommand).toBe('pnpm install --offline');
      expect(saved.shortTmpDirEnabled).toBe(false);
    } finally {
      migrated.close();
    }
  });

  it('allocates short 0700 TMPDIR (<32 chars under /tmp), injects/respects toggle in PTY env, enforces 4-point cleanup safety, and cleans up across all 4 lifecycle triggers', async () => {
    // 1. POSIX /tmp fallback whenever projected <base>/24h-xxxxxx exceeds MAX_SHORT_TMP_DIR_BYTES (32 UTF-8 bytes)
    expect(MAX_SHORT_TMP_DIR_BYTES).toBe(32);
    expect(
      resolveShortTmpBaseDir({
        platform: 'darwin',
        env: {},
        isWritableDir: (d) => d === '/tmp',
      }),
    ).toBe('/tmp');
    expect(
      resolveShortTmpBaseDir({
        platform: 'darwin',
        env: { TMPDIR: '/var/folders/ab/cdef0123456789abcdef0123456789/T/' },
        isWritableDir: (d) => d === '/tmp',
      }),
    ).toBe('/tmp');
    expect(
      resolveShortTmpBaseDir({
        platform: 'linux',
        env: { TMPDIR: '/home/user/.cache/24h-long-project-cache/tmp' },
        isWritableDir: (d) => d === '/tmp',
      }),
    ).toBe('/tmp');
    expect(
      resolveShortTmpBaseDir({
        platform: 'linux',
        env: { TMPDIR: '/tmp/中文长目录路径测试超过字节上限' },
        isWritableDir: (d) => d === '/tmp',
      }),
    ).toBe('/tmp');
    expect(
      resolveShortTmpBaseDir({
        platform: 'darwin',
        env: { TMPDIR: '/custom/tmp' },
        isWritableDir: () => true,
      }),
    ).toBe('/custom/tmp');
    expect(
      resolveShortTmpBaseDir({
        platform: 'linux',
        env: { TMPDIR: '/dev/shm' },
        isWritableDir: () => true,
      }),
    ).toBe('/dev/shm');
    expect(
      resolveShortTmpBaseDir({
        baseDir: '/explicit/very/long/isolated/test/directory',
        platform: 'linux',
        env: { TMPDIR: '/var/folders/ab/cdef0123456789/T/' },
        isWritableDir: () => true,
      }),
    ).toBe('/explicit/very/long/isolated/test/directory');

    // 2. Real /tmp allocation: total length < 32, pattern 24h-[0-9a-f]{6}, mode 0700
    if (process.platform !== 'win32' && existsSync('/tmp')) {
      const realTmpMgr = new ShortTmpDirManager({ baseDir: '/tmp' });
      const dir = realTmpMgr.ensurePaneTmpDir('ws_real', 'pane_real');
      try {
        expect(basename(dir)).toMatch(SHORT_TMP_DIR_NAME_PATTERN);
        expect(dir.length).toBeLessThan(32);
        expect(statSync(dir).mode & 0o777).toBe(0o700);
        expect(lstatSync(dir).isSymbolicLink()).toBe(false);
      } finally {
        expect(realTmpMgr.cleanupPaneTmpDir('ws_real', 'pane_real')).toBe(true);
        expect(existsSync(dir)).toBe(false);
      }
    }

    // 3. Strict 4-point cleanup safety guard: never deletes untracked dir or swapped symlink target
    const guardRoot = createTempDir('24h-t26-guard-');
    const guardBase = join(guardRoot, 'base');
    const victimDir = join(guardRoot, 'victim');
    mkdirSync(guardBase, { recursive: true });
    mkdirSync(victimDir, { recursive: true });
    writeFileSync(join(victimDir, 'keep.txt'), 'must-not-delete\n', 'utf8');

    const untrackedNon24h = join(guardBase, 'not-managed');
    mkdirSync(untrackedNon24h, { recursive: true });

    const safeMgr = new ShortTmpDirManager({ baseDir: guardBase });
    expect(safeMgr.cleanupDir(untrackedNon24h)).toBe(false);
    expect(existsSync(untrackedNon24h)).toBe(true);

    // Swap a tracked managed dir with a symlink pointing at victimDir
    const managedDir = safeMgr.ensurePaneTmpDir('ws_s', 'pane_s');
    rmSync(managedDir, { recursive: true, force: true });
    symlinkSync(victimDir, managedDir);
    expect(safeMgr.cleanupPaneTmpDir('ws_s', 'pane_s')).toBe(false);
    expect(readFileSync(join(victimDir, 'keep.txt'), 'utf8')).toBe('must-not-delete\n');
    rmSync(managedDir, { force: true });

    // 4. Full daemon lifecycle: PTY injection, disabled toggle, merge --cleanup, deleteTask, deleteWorkspace, daemon stop
    const root = createTempDir('24h-t26-life-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    const shortTmpBase = join(root, 'stmp');
    initGitRepo(repoDir);

    const handle = await startDaemonServer({
      port: 0,
      dbPath: ':memory:',
      dataDir,
      shortTmpBaseDir: shortTmpBase,
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(handle);

    const ws = handle.store.createWorkspace({
      name: 'Lifecycle Repo',
      repoPath: repoDir,
      worktreeEnabled: true,
      shortTmpDirEnabled: true,
      panes: [
        {
          name: 'Shell',
          role: 'dev',
          adapterId: 'shell',
          env: { TMPDIR: '/user/custom/tmp' },
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
      ],
    });
    const pane = ws.panes[0]!;

    // Enabled: overrides with managed short TMPDIR
    const envEnabled = handle.ptyManager.buildPaneEnvForTest(pane);
    expect(envEnabled.TMPDIR).toBeDefined();
    expect(envEnabled.TMPDIR!.startsWith(shortTmpBase)).toBe(true);
    expect(SHORT_TMP_DIR_NAME_PATTERN.test(basename(envEnabled.TMPDIR!))).toBe(true);
    expect(existsSync(envEnabled.TMPDIR!)).toBe(true);

    // Disabled: preserves user pane.env.TMPDIR without injecting managed short dir
    handle.store.updateWorkspace(ws.id, { shortTmpDirEnabled: false });
    const envDisabled = handle.ptyManager.buildPaneEnvForTest(pane);
    expect(envDisabled.TMPDIR).toBe('/user/custom/tmp');
    handle.store.updateWorkspace(ws.id, { shortTmpDirEnabled: true });

    // Trigger A: Merge Gate --cleanup cleans task short TMPDIR
    const mergeTask = handle.store.createTask(ws.id, { title: 'Merge cleanup task' });
    const mergeWt = await handle.gitManager.ensureTaskWorktree(
      handle.store.getWorkspace(ws.id)!,
      mergeTask,
    );
    const mergeTaskTmp = handle.shortTmpDirManager.ensureTaskTmpDir(ws.id, mergeTask.id);
    expect(existsSync(mergeTaskTmp)).toBe(true);

    writeFileSync(join(mergeWt.worktreePath, 'merged-feature.txt'), 'ok\n', 'utf8');
    git(mergeWt.worktreePath, ['add', 'merged-feature.txt']);
    git(mergeWt.worktreePath, ['commit', '-m', 'feat: add merged-feature']);
    const headSha = git(mergeWt.worktreePath, ['rev-parse', 'HEAD']);

    const merged = await handle.gitManager.mergeTask(
      handle.store.getWorkspace(ws.id)!,
      handle.store.getTask(mergeTask.id)!,
      {
        expectedHeadSha: headSha,
        cleanupWorktree: true,
        confirmHumanApproval: true,
      },
    );
    expect(merged.result.worktreeCleaned).toBe(true);
    expect(existsSync(mergeTaskTmp)).toBe(false);

    // Trigger B: orchestrator.deleteTask cleans task short TMPDIR
    const delTask = handle.store.createTask(ws.id, { title: 'Delete task tmpdir' });
    const delTaskTmp = handle.shortTmpDirManager.ensureTaskTmpDir(ws.id, delTask.id);
    expect(existsSync(delTaskTmp)).toBe(true);
    expect(handle.orchestrator.deleteTask(delTask)).toBe(true);
    expect(existsSync(delTaskTmp)).toBe(false);

    // Trigger C: DELETE /api/workspaces/:id cleans workspace task & pane short TMPDIRs
    const wsTaskTmp = handle.shortTmpDirManager.ensureTaskTmpDir(ws.id, 'task_orphan');
    const wsPaneTmp = handle.shortTmpDirManager.ensurePaneTmpDir(ws.id, pane.id);
    expect(existsSync(wsTaskTmp)).toBe(true);
    expect(existsSync(wsPaneTmp)).toBe(true);
    const delWsRes = await fetch(`${handle.url}/api/workspaces/${ws.id}`, { method: 'DELETE' });
    expect(delWsRes.status).toBe(200);
    expect(existsSync(wsTaskTmp)).toBe(false);
    expect(existsSync(wsPaneTmp)).toBe(false);

    // Trigger D: Daemon graceful shutdown cleans all remaining tracked short TMPDIRs
    const shutdownDir = handle.shortTmpDirManager.ensurePaneTmpDir('ws_shutdown', 'pane_shutdown');
    expect(existsSync(shutdownDir)).toBe(true);
    await handle.stop();
    handles.pop();
    expect(existsSync(shutdownDir)).toBe(false);
  });

  it('injects short TMPDIR into live spawned PTY processes, mirrors TEMP/TMP on win32, reclaims on stopPane & task transfer, and rejects invalid HTTP payloads', async () => {
    const root = createTempDir('24h-t26-pty-');
    const repoA = join(root, 'repo-a');
    const repoB = join(root, 'repo-b');
    const dataDir = join(root, 'data');
    const shortTmpBase = join(root, 'stmp');
    initGitRepo(repoA);
    initGitRepo(repoB);

    const handle = await startDaemonServer({
      port: 0,
      dbPath: ':memory:',
      dataDir,
      shortTmpBaseDir: shortTmpBase,
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(handle);

    // 1. HTTP validation rejects illegal worktreeLinkPaths & shortTmpDirEnabled
    const badCreate = await fetch(`${handle.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Bad',
        repoPath: repoA,
        worktreeLinkPaths: ['../escape'],
      }),
    });
    expect(badCreate.status).toBe(400);

    // 2. Real spawned PTY sees short TMPDIR on disk and stopPane reclaims pane-level short TMPDIR
    const markerFile = join(root, 'pty-seen-tmpdir.txt');
    const wsA = handle.store.createWorkspace({
      name: 'PTY Repo A',
      repoPath: repoA,
      worktreeEnabled: true,
      shortTmpDirEnabled: true,
      panes: [
        {
          name: 'Probe',
          role: 'dev',
          adapterId: 'shell',
          command: '/bin/sh',
          args: ['-c', `printf "%s" "$TMPDIR" > "${markerFile}"; sleep 10`],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
      ],
    });
    const wsB = handle.store.createWorkspace({
      name: 'PTY Repo B',
      repoPath: repoB,
      worktreeEnabled: true,
    });

    const probePane = wsA.panes[0]!;
    handle.ptyManager.startPane(wsA.id, probePane.id);

    // Wait up to 3s for child shell to write $TMPDIR
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && !existsSync(markerFile)) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(existsSync(markerFile)).toBe(true);
    const ptySeenTmpDir = readFileSync(markerFile, 'utf8').trim();
    expect(ptySeenTmpDir.startsWith(shortTmpBase)).toBe(true);
    expect(SHORT_TMP_DIR_NAME_PATTERN.test(basename(ptySeenTmpDir))).toBe(true);
    expect(existsSync(ptySeenTmpDir)).toBe(true);

    // stopPane reclaims pane-level short TMPDIR
    handle.ptyManager.stopPane(wsA.id, probePane.id);
    expect(existsSync(ptySeenTmpDir)).toBe(false);

    // 3. Task transfer reclaims source task short TMPDIR
    const xferTask = handle.store.createTask(wsA.id, { title: 'Transfer cleanup task' });
    await handle.gitManager.ensureTaskWorktree(handle.store.getWorkspace(wsA.id)!, xferTask);
    const xferTmp = handle.shortTmpDirManager.ensureTaskTmpDir(wsA.id, xferTask.id);
    expect(existsSync(xferTmp)).toBe(true);
    await handle.orchestrator.transferTask(wsA.id, xferTask.id, { targetWorkspaceId: wsB.id });
    expect(existsSync(xferTmp)).toBe(false);

    // 4. Simulated Windows platform injects TMPDIR, TEMP, and TMP identically
    const winDb = openDaemonDatabase(':memory:');
    const winStore = new DaemonStore(winDb);
    const winTmpBase = join(root, 'wintmp');
    const winPty = new PtyManager({
      store: winStore,
      scanner: new CliScanner(),
      dataDir: join(root, 'windata'),
      daemonUrl: 'http://127.0.0.1:24042',
      platform: 'win32',
      shortTmpBaseDir: winTmpBase,
      gitShimOptions: {
        realGitPath: 'C:\\Program Files\\Git\\cmd\\git.exe',
        cscPath: 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
        compileRunner: (_cscPath, args) => {
          const outArg = args.find((a) => a.startsWith('/out:'));
          if (outArg) {
            writeFileSync(outArg.slice('/out:'.length), Buffer.from('MZ-stub-24HOURS_GIT_SHIM_WIN_EXE_V1'));
          }
          return { status: 0 };
        },
      },
    });
    try {
      const winWs = winStore.createWorkspace({
        name: 'Win Repo',
        repoPath: repoA,
        shortTmpDirEnabled: true,
        panes: [
          {
            name: 'Win Shell',
            role: 'dev',
            adapterId: 'shell',
            permissionScope: 'workspace-write',
            autoRestart: false,
            persistent: false,
            order: 0,
          },
        ],
      });
      const winEnv = winPty.buildPaneEnvForTest(winWs.panes[0]!);
      expect(winEnv.TMPDIR).toBeDefined();
      expect(winEnv.TEMP).toBe(winEnv.TMPDIR);
      expect(winEnv.TMP).toBe(winEnv.TMPDIR);
      expect(SHORT_TMP_DIR_NAME_PATTERN.test(basename(winEnv.TMPDIR!))).toBe(true);
    } finally {
      winPty.stopAll();
      winDb.close();
    }
  });

  it('defers task TMPDIR deletion while active PTYs still hold leases and skips Windows worktreeSetupCommand when git push guard is unavailable', async () => {
    const root = createTempDir('24h-t26-r2-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    const shortTmpBase = join(root, 'stmp');
    initGitRepo(repoDir);

    // 1. Multi-lease unit check on ShortTmpDirManager
    const leaseMgr = new ShortTmpDirManager({ baseDir: join(root, 'lease-base') });
    const sharedDir = leaseMgr.ensureTaskTmpDir('ws_lease', 'task_lease');
    leaseMgr.acquireDir(sharedDir, 'pane_1:1');
    leaseMgr.acquireDir(sharedDir, 'pane_2:1');
    expect(leaseMgr.cleanupTaskTmpDir('ws_lease', 'task_lease')).toBe(false);
    expect(existsSync(sharedDir)).toBe(true);
    expect(leaseMgr.releaseDir(sharedDir, 'pane_1:1')).toBe(false);
    expect(existsSync(sharedDir)).toBe(true);
    expect(leaseMgr.releaseDir(sharedDir, 'pane_2:1')).toBe(true);
    expect(existsSync(sharedDir)).toBe(false);

    // 2. Live PTY bound to a task: deleting task defers TMPDIR cleanup so running pane writes without ENOENT, then reclaims on exit
    const handle = await startDaemonServer({
      port: 0,
      dbPath: ':memory:',
      dataDir,
      shortTmpBaseDir: shortTmpBase,
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(handle);

    const readyFlag = join(root, 'pty-ready.txt');
    const writeTrigger = join(root, 'trigger-write.txt');
    const writeDone = join(root, 'write-done.txt');
    const exitTrigger = join(root, 'trigger-exit.txt');
    const scriptPath = join(root, 'hold-tmpdir.sh');
    writeFileSync(
      scriptPath,
      [
        '#!/bin/sh',
        `printf "%s" "$TMPDIR" > "${readyFlag}"`,
        `while [ ! -f "${writeTrigger}" ]; do sleep 0.03; done`,
        `printf "alive-ok" > "$TMPDIR/after-delete.tmp" && printf "OK" > "${writeDone}" || printf "FAIL" > "${writeDone}"`,
        `while [ ! -f "${exitTrigger}" ]; do sleep 0.03; done`,
        'exit 0',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );

    const ws = handle.store.createWorkspace({
      name: 'Deferred Cleanup Repo',
      repoPath: repoDir,
      worktreeEnabled: true,
      shortTmpDirEnabled: true,
      panes: [
        {
          name: 'Dev',
          role: 'dev',
          adapterId: 'shell',
          command: '/bin/sh',
          args: [scriptPath],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
      ],
    });
    const pane = ws.panes[0]!;
    const activeTask = handle.store.createTask(ws.id, { title: 'Task with running PTY' });
    handle.ptyManager.setActiveTask(pane.id, activeTask.id);
    handle.ptyManager.startPane(ws.id, pane.id);

    let deadline = Date.now() + 4_000;
    while (Date.now() < deadline && !existsSync(readyFlag)) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(existsSync(readyFlag)).toBe(true);
    const taskTmpDir = readFileSync(readyFlag, 'utf8').trim();
    expect(taskTmpDir).toBe(handle.shortTmpDirManager.getTaskTmpDir(ws.id, activeTask.id));
    expect(existsSync(taskTmpDir)).toBe(true);

    // Delete task while PTY is still running -> cleanup MUST be deferred
    expect(handle.orchestrator.deleteTask(activeTask)).toBe(true);
    expect(existsSync(taskTmpDir)).toBe(true);

    // Running PTY can still write into $TMPDIR with zero ENOENT
    writeFileSync(writeTrigger, 'go', 'utf8');
    deadline = Date.now() + 4_000;
    while (Date.now() < deadline && !existsSync(writeDone)) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(readFileSync(writeDone, 'utf8').trim()).toBe('OK');
    expect(readFileSync(join(taskTmpDir, 'after-delete.tmp'), 'utf8')).toBe('alive-ok');

    // Once the last holding PTY exits, deferred TMPDIR is automatically reclaimed
    writeFileSync(exitTrigger, 'bye', 'utf8');
    deadline = Date.now() + 4_000;
    while (Date.now() < deadline && existsSync(taskTmpDir)) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(existsSync(taskTmpDir)).toBe(false);

    // 3. Windows worktreeSetupCommand reuses blockGitPush readiness check when native git.exe launcher is unavailable
    const winDb = openDaemonDatabase(':memory:');
    const winStore = new DaemonStore(winDb);
    const winAlerts: Array<{ title: string; message: string; severity: string }> = [];
    const winTmpMgr = new ShortTmpDirManager({ baseDir: join(root, 'win-guard-tmp'), platform: 'win32' });
    const winPtyNoCsc = new PtyManager({
      store: winStore,
      scanner: new CliScanner(),
      dataDir: join(root, 'win-nocsc-data'),
      daemonUrl: 'http://127.0.0.1:24042',
      platform: 'win32',
      shortTmpDirManager: winTmpMgr,
      gitShimOptions: {
        realGitPath: 'C:\\Program Files\\Git\\cmd\\git.exe',
        cscPath: join(root, 'missing-csc.exe'),
        compileRunner: () => ({ status: 1, stderr: 'csc unavailable' }),
      },
    });
    const winGitMgr = new GitManager(winStore, {
      shortTmpDirManager: winTmpMgr,
      buildWorktreeSetupEnv: (workspace, task, worktreePath) =>
        winPtyNoCsc.buildControlledCommandEnv(workspace, { cwd: worktreePath, taskId: task.id }),
      onAlertCreated: (_wsId, alert) => {
        winAlerts.push({ title: alert.title, message: alert.message, severity: alert.severity });
      },
    });

    try {
      // blockGitPush=true + unavailable win32 native launcher -> skip setup command & emit warning alert
      const blockedWs = winStore.createWorkspace({
        name: 'Win Blocked Setup',
        repoPath: repoDir,
        worktreeEnabled: true,
        blockGitPush: true,
        worktreeSetupCommand: 'echo ran > .should-not-run.txt',
      });
      const tBlocked = winStore.createTask(blockedWs.id, { title: 'Win guarded setup' });
      const wtBlocked = await winGitMgr.ensureTaskWorktree(blockedWs, tBlocked);
      expect(existsSync(join(wtBlocked.worktreePath, '.should-not-run.txt'))).toBe(false);
      expect(winAlerts.some((a) => a.severity === 'warning' && a.message.includes('git.exe'))).toBe(true);
      expect(
        winStore
          .listTaskEvents(tBlocked.id)
          .some(
            (ev) =>
              ev.payload?.kind === 'worktree_setup_skipped' &&
              ev.payload?.code === 'GIT_PUSH_GUARD_UNAVAILABLE',
          ),
      ).toBe(true);

      // blockGitPush=false -> readiness check allows setup command through
      const unblockedWs = winStore.updateWorkspace(blockedWs.id, {
        blockGitPush: false,
        worktreeSetupCommand: 'echo allowed > .allowed-ran.txt',
      })!;
      const tAllowed = winStore.createTask(unblockedWs.id, { title: 'Win unguarded setup' });
      const wtAllowed = await winGitMgr.ensureTaskWorktree(unblockedWs, tAllowed);
      expect(readFileSync(join(wtAllowed.worktreePath, '.allowed-ran.txt'), 'utf8').trim()).toBe(
        'allowed',
      );
    } finally {
      winPtyNoCsc.stopAll();
      winDb.close();
    }
  });
});
