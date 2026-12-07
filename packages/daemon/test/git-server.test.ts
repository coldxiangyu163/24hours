import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  API_ROUTES,
  type MergePreviewResponse,
  type MergeTaskResponse,
  type VerifyTaskResponse,
} from '@24hours/shared';
import { execFileCapture } from '../src/execUtil.js';
import { GitManager } from '../src/gitManager.js';
import type { PtyManager } from '../src/ptyManager.js';
import {
  DaemonStore,
  openDaemonDatabase,
  startDaemonServer,
  type DaemonDatabase,
  type DaemonServerHandle,
} from '../src/index.js';

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initTempGitRepo(): string {
  const repoDir = makeTempDir('24h-git-');
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@24hours.local']);
  git(repoDir, ['config', 'user.name', '24hours Test']);
  writeFileSync(join(repoDir, 'README.md'), '# Demo Repo\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'Initial commit']);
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

describe('Cross-platform GitManager worktree, verify, and SHA-bound human merge gate', () => {
  it('creates isolated worktree without dirtying main checkout, verifies, rejects SHA mismatch, and merges locally without pushing', async () => {
    const dataDir = makeTempDir('24h-git-data-');
    const repoDir = initTempGitRepo();

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Git Repo',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: true,
      verifyCommands: [],
    });

    const task = daemon.store.createTask(ws.id, { title: 'Add feature file' })!;

    // 1. Provision isolated worktree under .24hours/worktrees/...
    const ensured = await daemon.gitManager.ensureTaskWorktree(ws, task);
    expect(existsSync(ensured.worktreePath)).toBe(true);
    expect(ensured.worktreePath).toContain('.24hours');
    expect(ensured.branchName).toMatch(/^24h\//);

    // Main checkout MUST remain 100% clean (thanks to .git/info/exclude)
    expect(git(repoDir, ['status', '--porcelain'])).toBe('');

    // 2. Make a commit inside the isolated worktree
    writeFileSync(join(ensured.worktreePath, 'feature.txt'), 'hello from lane\n', 'utf8');
    git(ensured.worktreePath, ['add', 'feature.txt']);
    git(ensured.worktreePath, ['commit', '-m', 'Add feature.txt']);
    const laneHeadSha = git(ensured.worktreePath, ['rev-parse', 'HEAD']);

    // Main repo still doesn't have feature.txt yet
    expect(existsSync(join(repoDir, 'feature.txt'))).toBe(false);

    // 3. Verify with empty verifyCommands -> passes cleanly bound to laneHeadSha
    const verifyEmptyRes = await fetch(`${daemon.url}${API_ROUTES.taskVerify(ws.id, task.id)}`, {
      method: 'POST',
    });
    expect(verifyEmptyRes.status).toBe(200);
    const verifyEmpty = (await verifyEmptyRes.json()) as VerifyTaskResponse;
    expect(verifyEmpty.result.passed).toBe(true);
    expect(verifyEmpty.result.headSha).toBe(laneHeadSha);
    expect(verifyEmpty.task.verifiedSha).toBe(laneHeadSha);

    // 4. Add real verifyCommands (including timeout check) and verify again
    daemon.store.updateWorkspace(ws.id, {
      verifyCommands: [{ id: 'check1', name: 'Feature Exists', command: 'test -f feature.txt' }],
    });
    const verifyCmdRes = await fetch(`${daemon.url}${API_ROUTES.taskVerify(ws.id, task.id)}`, {
      method: 'POST',
    });
    expect(verifyCmdRes.status).toBe(200);
    const verifyCmd = (await verifyCmdRes.json()) as VerifyTaskResponse;
    expect(verifyCmd.result.passed).toBe(true);
    expect(verifyCmd.result.steps).toHaveLength(1);
    expect(verifyCmd.result.steps[0].passed).toBe(true);

    // 5. Merge preview
    const previewRes = await fetch(`${daemon.url}${API_ROUTES.taskMergePreview(ws.id, task.id)}`);
    expect(previewRes.status).toBe(200);
    const { preview } = (await previewRes.json()) as MergePreviewResponse;
    expect(preview.headSha).toBe(laneHeadSha);
    expect(preview.aheadCount).toBe(1);
    expect(preview.shaMatchesVerification).toBe(true);
    expect(preview.hasMainRepoChanges).toBe(false);
    expect(preview.hasWorktreeChanges).toBe(false);
    expect(preview.filesChanged.some((f) => f.path === 'feature.txt')).toBe(true);

    // 6. Fail-closed merge checks:
    // (a) Missing confirmHumanApproval: true -> 400
    const noApprovalRes = await fetch(`${daemon.url}${API_ROUTES.taskMerge(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHeadSha: laneHeadSha,
        confirmHumanApproval: false,
      }),
    });
    expect(noApprovalRes.status).toBe(400);

    // (b) Wrong expectedHeadSha -> 409 SHA_MISMATCH
    const badShaRes = await fetch(`${daemon.url}${API_ROUTES.taskMerge(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHeadSha: '0000000000000000000000000000000000000000',
        confirmHumanApproval: true,
      }),
    });
    expect(badShaRes.status).toBe(409);
    const badShaErr = (await badShaRes.json()) as { error: { code: string } };
    expect(badShaErr.error.code).toBe('SHA_MISMATCH');

    // (c) Dirty main repo -> 409 MAIN_REPO_DIRTY
    writeFileSync(join(repoDir, 'dirty.tmp'), 'dirty', 'utf8');
    const dirtyRes = await fetch(`${daemon.url}${API_ROUTES.taskMerge(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHeadSha: laneHeadSha,
        confirmHumanApproval: true,
      }),
    });
    expect(dirtyRes.status).toBe(409);
    const dirtyErr = (await dirtyRes.json()) as { error: { code: string } };
    expect(dirtyErr.error.code).toBe('MAIN_REPO_DIRTY');
    rmSync(join(repoDir, 'dirty.tmp'));

    // 7. Valid human-approved SHA-bound local merge with worktree cleanup
    const mergeRes = await fetch(`${daemon.url}${API_ROUTES.taskMerge(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHeadSha: laneHeadSha,
        strategy: 'merge',
        cleanupWorktree: true,
        confirmHumanApproval: true,
      }),
    });
    expect(mergeRes.status).toBe(200);
    const merged = (await mergeRes.json()) as MergeTaskResponse;
    expect(merged.result.ok).toBe(true);
    expect(merged.result.pushed).toBe(false);
    expect(merged.result.worktreeCleaned).toBe(true);
    expect(merged.task.status).toBe('done');
    expect(merged.task.mergedSha).toBeTruthy();

    // Feature file is now on main locally!
    expect(readFileSync(join(repoDir, 'feature.txt'), 'utf8')).toBe('hello from lane\n');
    expect(existsSync(ensured.worktreePath)).toBe(false);
  });

  it('kills timed-out verifyCommands process trees cleanly', async () => {
    const dataDir = makeTempDir('24h-vtimeout-data-');
    const repoDir = initTempGitRepo();

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Timeout Repo',
      repoPath: repoDir,
      worktreeEnabled: false,
      verifyCommands: [{ id: 'hang', name: 'Slow Step', command: 'sleep 10', timeoutMs: 250 }],
    });
    const task = daemon.store.createTask(ws.id, { title: 'Test verify timeout' })!;

    const { result } = await daemon.gitManager.verifyTask(ws, task);
    expect(result.passed).toBe(false);
    expect(result.steps[0].timedOut).toBe(true);
    expect(result.steps[0].durationMs).toBeLessThan(3_000);
  });
});

describe('Git task transfer safety', () => {
  let database: DaemonDatabase | undefined;

  afterEach(() => {
    database?.close();
    database = undefined;
  });

  async function taskCheckout(repoPath = initTempGitRepo()) {
    database = openDaemonDatabase(':memory:');
    const store = new DaemonStore(database);
    const gitManager = new GitManager(store);
    const workspace = store.createWorkspace({ name: 'Source', repoPath });
    const task = store.createTask(workspace.id, { title: 'Transfer this task' })!;
    const checkout = await gitManager.ensureTaskWorktree(workspace, task);
    return { store, gitManager, workspace, ...checkout };
  }

  function removalGuard(onScan?: () => void): Pick<PtyManager, 'withWorktreeRemovalLock'> {
    return {
      async withWorktreeRemovalLock(_paths, verify, remove) {
        if (!await verify()) return;
        onScan?.();
        await remove(() => true);
      },
    };
  }

  function gitlinkRepo() {
    const repoDir = initTempGitRepo();
    const gitlinkPath = process.platform === 'win32' ? 'deps/local project' : 'deps/local\tproject\nµ';
    const commit = git(repoDir, ['rev-parse', 'HEAD']);
    git(repoDir, ['update-index', '--add', '--cacheinfo', '160000', commit, gitlinkPath]);
    git(repoDir, ['commit', '-m', 'Track a submodule path']);
    return { repoDir, gitlinkPath };
  }

  it.each(['assume-unchanged', 'skip-worktree'])('rejects a file hidden by %s', async (flag) => {
    const repoDir = initTempGitRepo();
    const filename = process.platform === 'win32' ? 'tracked.txt' : 'tracked\ns entry.txt';
    writeFileSync(join(repoDir, filename), 'committed\n');
    git(repoDir, ['add', '--', filename]);
    git(repoDir, ['commit', '-m', 'Add a tracked file']);
    const { gitManager, workspace, task, worktreePath } = await taskCheckout(repoDir);
    await expect(gitManager.checkTaskTransfer(workspace, task)).resolves.toMatchObject({
      checkedHeadSha: git(repoDir, ['rev-parse', 'HEAD']),
    });

    git(worktreePath, ['update-index', `--${flag}`, '--', filename]);
    writeFileSync(join(worktreePath, filename), 'hidden changes\n');
    expect(git(worktreePath, ['status', '--porcelain'])).toBe('');
    await expect(gitManager.checkTaskTransfer(workspace, task)).rejects.toMatchObject({
      code: 'TASK_TRANSFER_HAS_CODE_CHANGES',
      details: { reason: 'unverifiable' },
    });
  });

  it('checks the actual checkout root for a workspace in a Git subdirectory', async () => {
    const repoDir = initTempGitRepo();
    const subdir = join(repoDir, 'src');
    mkdirSync(subdir);
    writeFileSync(join(subdir, 'app.txt'), 'tracked\n');
    git(repoDir, ['add', 'src']);
    git(repoDir, ['commit', '-m', 'Add a workspace subdirectory']);
    const { gitManager, workspace, task, worktreePath, branchName } = await taskCheckout(subdir);
    const headSha = git(repoDir, ['rev-parse', 'HEAD']);
    const check = await gitManager.checkTaskTransfer(workspace, task);
    expect(check).toMatchObject({
      worktreePaths: [realpathSync.native(worktreePath)],
      cleanupPath: realpathSync.native(worktreePath),
      cleanupGitDir: realpathSync.native(git(worktreePath, ['rev-parse', '--absolute-git-dir'])),
      checkedHeadSha: headSha,
      defaultSha: headSha,
    });
    await expect(gitManager.checkTaskTransfer(workspace, { ...task, worktreePath: join(worktreePath, 'src') }))
      .rejects.toMatchObject({ details: { reason: 'unverifiable' } });

    await gitManager.removeTransferredWorktree(workspace, task, check, removalGuard());
    expect(existsSync(worktreePath)).toBe(false);
    expect(git(repoDir, ['rev-parse', `refs/heads/${branchName}`])).toBe(headSha);
  });

  it('retains a checkout containing an attachment on an archived task in another workspace', async () => {
    const { store, gitManager, workspace, task, worktreePath } = await taskCheckout();
    const other = store.createWorkspace({ name: 'Archive', repoPath: initTempGitRepo() });
    const path = join(worktreePath, 'README.md');
    const archived = store.createTask(other.id, {
      title: 'Archived reference',
      attachments: [{ id: 'archive-attachment', path, name: 'README.md', kind: 'file' }],
    })!;
    store.updateTask(other.id, archived.id, { archived: true });
    const check = await gitManager.checkTaskTransfer(workspace, task);

    await gitManager.removeTransferredWorktree(workspace, task, check, removalGuard());
    expect(readFileSync(path, 'utf8')).toBe('# Demo Repo\n');
  });

  it.skipIf(process.platform === 'win32').each(['attachment', 'workspace'])(
    'retains a checkout which an external %s path traverses through symlinks',
    async (reference) => {
      const repoDir = initTempGitRepo();
      const outside = makeTempDir('24h-git-outside-');
      const child = join(outside, 'child');
      mkdirSync(child);
      writeFileSync(join(outside, 'notes.txt'), 'outside the worktree\n');
      symlinkSync(child, join(repoDir, 'external'), 'dir');
      git(repoDir, ['add', 'external']);
      git(repoDir, ['commit', '-m', 'Add a tracked directory symlink']);
      const { store, gitManager, workspace, task, worktreePath } = await taskCheckout(repoDir);
      const aliases = makeTempDir('24h-git-aliases-');
      const alias = join(aliases, 'alias');
      symlinkSync(`${relative(aliases, worktreePath)}/external/..`, alias, 'dir');
      const path = join(alias, 'notes.txt');
      expect(realpathSync.native(path)).toBe(realpathSync.native(join(outside, 'notes.txt')));
      let referenceId: string;
      if (reference === 'attachment') {
        referenceId = store.createTask(workspace.id, {
          title: 'Linked notes',
          attachments: [{ id: 'linked-attachment', path, name: 'notes.txt', kind: 'file' }],
        })!.id;
      } else {
        referenceId = store.createWorkspace({ name: 'Alias workspace', repoPath: alias }).id;
      }
      const check = await gitManager.checkTaskTransfer(workspace, task);

      await gitManager.removeTransferredWorktree(workspace, task, check, removalGuard());
      expect(readFileSync(path, 'utf8')).toBe('outside the worktree\n');

      if (reference === 'attachment') store.deleteTask(workspace.id, referenceId);
      else store.deleteWorkspace(referenceId);
      await gitManager.removeTransferredWorktree(workspace, task, check, removalGuard());
      expect(existsSync(worktreePath)).toBe(false);
    },
  );

  it('cleans up when unrelated attachment paths are missing or cyclic', async () => {
    const { store, gitManager, workspace, task, worktreePath } = await taskCheckout();
    const outside = makeTempDir('24h-git-unrelated-');
    const loop = join(outside, 'loop');
    if (process.platform !== 'win32') symlinkSync('loop', loop);
    store.createTask(workspace.id, {
      title: 'Unrelated references',
      attachments: [
        { id: 'missing-attachment', path: join(outside, 'missing', 'file.txt'), name: 'missing.txt', kind: 'file' },
        { id: 'loop-attachment', path: join(loop, 'file.txt'), name: 'loop.txt', kind: 'file' },
      ],
    });
    const check = await gitManager.checkTaskTransfer(workspace, task);

    await gitManager.removeTransferredWorktree(workspace, task, check, removalGuard());
    expect(existsSync(worktreePath)).toBe(false);
  });

  it('retains a checkout when it gains a commit during the cleanup occupancy check', async () => {
    const { gitManager, workspace, task, worktreePath, branchName } = await taskCheckout();
    const check = await gitManager.checkTaskTransfer(workspace, task);

    await expect(gitManager.removeTransferredWorktree(workspace, task, check, removalGuard(() => {
      git(worktreePath, ['commit', '--allow-empty', '-m', 'Just committed']);
      git(workspace.repoPath, ['merge', '--ff-only', branchName]);
    }))).rejects.toThrow('changed before cleanup');
    expect(git(worktreePath, ['log', '-1', '--format=%s'])).toBe('Just committed');
  });

  it.each(['dirty', 'unverifiable'])('rechecks a %s worktree after the cleanup occupancy check', async (reason) => {
    const { gitManager, workspace, task, worktreePath } = await taskCheckout();
    const check = await gitManager.checkTaskTransfer(workspace, task);
    const file = join(worktreePath, 'README.md');

    await expect(gitManager.removeTransferredWorktree(workspace, task, check, removalGuard(() => {
      if (reason === 'unverifiable') git(worktreePath, ['update-index', '--skip-worktree', 'README.md']);
      writeFileSync(file, 'late edit\n');
    }))).rejects.toMatchObject({ details: { reason } });
    expect(readFileSync(file, 'utf8')).toBe('late edit\n');
  });

  it.each(['Git recheck', 'final process scan'])('retains ignored files created during the %s', async (phase) => {
    const { gitManager, workspace, task, worktreePath } = await taskCheckout();
    git(workspace.repoPath, ['config', 'core.excludesFile', join(workspace.repoPath, '.git', 'extra-excludes')]);
    writeFileSync(join(workspace.repoPath, '.git', 'extra-excludes'), 'notes.local\n');
    const check = await gitManager.checkTaskTransfer(workspace, task);
    const note = join(worktreePath, 'notes.local');
    const writeNote = () => writeFileSync(note, 'local note\n');
    if (phase === 'Git recheck') {
      gitManager.setGitRunner(async (cwd, args, timeoutMs) => {
        const result = await execFileCapture('git', args, { cwd, timeoutMs });
        if (cwd === check.cleanupPath && args[0] === 'status') writeNote();
        return result;
      });
    }

    await gitManager.removeTransferredWorktree(
      workspace, task, check, removalGuard(phase === 'final process scan' ? writeNote : undefined),
    );
    expect(readFileSync(note, 'utf8')).toBe('local note\n');
  });

  it('preserves a gitlink that gains local files during the final ignored-file scan', async () => {
    const { repoDir, gitlinkPath } = gitlinkRepo();
    const { gitManager, workspace, task, worktreePath } = await taskCheckout(repoDir);
    const check = await gitManager.checkTaskTransfer(workspace, task);
    const note = join(worktreePath, gitlinkPath, 'local note.txt');
    let occupancyChecked = false;
    gitManager.setGitRunner(async (cwd, args, timeoutMs) => {
      const result = await execFileCapture('git', args, { cwd, timeoutMs });
      if (occupancyChecked && cwd === check.cleanupPath && args[0] === 'ls-files' && args.includes('--ignored')) {
        writeFileSync(note, 'local work\n');
      }
      return result;
    });

    const guard = removalGuard(() => { occupancyChecked = true; });
    await expect(gitManager.removeTransferredWorktree(workspace, task, check, guard))
      .rejects.toMatchObject({ details: { reason: 'dirty' } });
    expect(git(worktreePath, ['status', '--porcelain', '--ignore-submodules=none'])).toBe('');
    expect(readFileSync(note, 'utf8')).toBe('local work\n');

    gitManager.setGitRunner();
    rmSync(note);
    await gitManager.removeTransferredWorktree(workspace, task, check, removalGuard());
    expect(existsSync(worktreePath)).toBe(false);
  });

  it('fails closed when a gitlink directory is replaced with a file', async () => {
    const { repoDir, gitlinkPath } = gitlinkRepo();
    const { gitManager, workspace, task, worktreePath } = await taskCheckout(repoDir);
    const path = join(worktreePath, gitlinkPath);
    rmSync(path, { recursive: true });
    writeFileSync(path, 'local data\n');

    await expect(gitManager.checkTaskTransfer(workspace, task))
      .rejects.toMatchObject({ details: { reason: 'unverifiable' } });
    expect(readFileSync(path, 'utf8')).toBe('local data\n');
  });

  it('preserves a Git metadata attachment added during the final cleanup check', async () => {
    const { store, gitManager, workspace, task, worktreePath } = await taskCheckout();
    const check = await gitManager.checkTaskTransfer(workspace, task);
    const path = join(check.cleanupGitDir!, 'HEAD');
    const pane = workspace.panes[0];
    const handoff = {
      workspaceId: workspace.id,
      toPaneId: pane.id,
      toRole: pane.role,
      kind: 'assign' as const,
      message: 'Inspect the checkout',
      attachments: [{ id: 'gitdir-attachment', path, name: 'HEAD', kind: 'file' as const }],
    };
    let occupancyChecked = false;
    let handoffId: string | undefined;
    gitManager.setGitRunner(async (cwd, args, timeoutMs) => {
      const result = await execFileCapture('git', args, { cwd, timeoutMs });
      if (occupancyChecked && cwd === check.cleanupPath && args[0] === 'ls-files' && args.includes('--ignored')) {
        handoffId = store.createHandoff(handoff).id;
      }
      return result;
    });

    const guard = removalGuard(() => { occupancyChecked = true; });
    await gitManager.removeTransferredWorktree(workspace, task, check, guard);
    expect(handoffId).toBeDefined();
    expect(existsSync(path)).toBe(true);

    gitManager.setGitRunner();
    store.updateHandoff(handoffId!, { deliveryStatus: 'cancelled' });
    store.createHandoff({ ...handoff, deliveryStatus: 'failed' });
    await gitManager.removeTransferredWorktree(workspace, task, check, removalGuard());
    expect(existsSync(worktreePath)).toBe(false);
    expect(existsSync(path)).toBe(false);
  });
});

describe('HTTP Bearer authToken & Desktop-only API boundary', () => {
  it('enforces authToken on REST & WS while keeping /api/health open and disabling Web UI serving', async () => {
    const dataDir = makeTempDir('24h-auth-data-');

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      authToken: 'super-secret-token',
      enablePatrolScheduler: false,
    });
    handles.push(daemon);

    // /api/health stays accessible
    const healthRes = await fetch(`${daemon.url}${API_ROUTES.HEALTH}`);
    expect(healthRes.status).toBe(200);

    // Protected REST route rejects without token
    const unauthRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`);
    expect(unauthRes.status).toBe(401);

    // Protected REST route succeeds with Bearer token
    const authRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      headers: { Authorization: 'Bearer super-secret-token' },
    });
    expect(authRes.status).toBe(200);

    // WS rejects without token
    const wsBase = daemon.url.replace(/^http/, 'ws') + API_ROUTES.WS;
    await expect(
      new Promise<void>((resolve, reject) => {
        const badWs = new WebSocket(wsBase);
        badWs.once('open', () => {
          badWs.close();
          resolve();
        });
        badWs.once('error', reject);
      }),
    ).rejects.toThrow();

    // WS rejects legacy ?token= query parameter (no secrets in URLs)
    await expect(
      new Promise<void>((resolve, reject) => {
        const queryWs = new WebSocket(`${wsBase}?token=super-secret-token`);
        queryWs.once('open', () => {
          queryWs.close();
          resolve();
        });
        queryWs.once('error', reject);
      }),
    ).rejects.toThrow();

    // WS accepts Authorization: Bearer header
    await new Promise<void>((resolve, reject) => {
      const okWs = new WebSocket(wsBase, {
        headers: { Authorization: 'Bearer super-secret-token' },
      });
      okWs.once('open', () => {
        okWs.close();
        resolve();
      });
      okWs.once('error', reject);
    });

    // Web UI SPA serving is disabled: non-/api routes return 404 WEB_UI_DISABLED
    const rootRes = await fetch(`${daemon.url}/`);
    expect(rootRes.status).toBe(404);
    const rootJson = (await rootRes.json()) as { error?: { code?: string } };
    expect(rootJson.error?.code).toBe('WEB_UI_DISABLED');

    const assetRes = await fetch(`${daemon.url}/assets/app.js`);
    expect(assetRes.status).toBe(404);

    const spaRouteRes = await fetch(`${daemon.url}/workspaces/demo/board`);
    expect(spaRouteRes.status).toBe(404);
  });
});
