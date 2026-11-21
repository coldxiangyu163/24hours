import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  API_ROUTES,
  type MergePreviewResponse,
  type MergeTaskResponse,
  type VerifyTaskResponse,
} from '@24hours/shared';
import { startDaemonServer, type DaemonServerHandle } from '../src/index.js';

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

describe('HTTP Bearer authToken & Static SPA file serving', () => {
  it('enforces authToken on REST & WS while keeping /api/health open and serving static SPA assets', async () => {
    const dataDir = makeTempDir('24h-auth-data-');
    const staticDir = makeTempDir('24h-static-');
    mkdirSync(join(staticDir, 'assets'), { recursive: true });
    writeFileSync(join(staticDir, 'index.html'), '<!doctype html><h1>24hours SPA</h1>', 'utf8');
    writeFileSync(join(staticDir, 'assets', 'app.js'), 'console.log("24h");', 'utf8');

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      authToken: 'super-secret-token',
      staticDir,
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

    // WS accepts ?token= query parameter (for remote browsers)
    await new Promise<void>((resolve, reject) => {
      const okWs = new WebSocket(`${wsBase}?token=super-secret-token`);
      okWs.once('open', () => {
        okWs.close();
        resolve();
      });
      okWs.once('error', reject);
    });

    // Static SPA serving & client-route fallback
    const rootHtml = await fetch(`${daemon.url}/`);
    expect(rootHtml.status).toBe(200);
    expect(rootHtml.headers.get('content-type')).toContain('text/html');
    expect(await rootHtml.text()).toContain('24hours SPA');

    const assetJs = await fetch(`${daemon.url}/assets/app.js`);
    expect(assetJs.status).toBe(200);
    expect(assetJs.headers.get('content-type')).toContain('javascript');

    const spaRoute = await fetch(`${daemon.url}/workspaces/demo/board`);
    expect(spaRoute.status).toBe(200);
    expect(await spaRoute.text()).toContain('24hours SPA');
  });
});
