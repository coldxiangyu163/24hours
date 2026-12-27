import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  MAX_MERGE_COMMIT_SUBJECT_LENGTH,
  type MergePreviewResponse,
  type MergeTaskResponse,
  type TaskDetailResponse,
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
  const repoDir = makeTempDir('24h-merge-msg-repo-');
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

describe('Merge Gate recommended & custom commit messages', () => {
  it('returns recommendedCommitMessage & commitMessageHint in merge-preview and uses recommended single-line message by default on merge', async () => {
    const dataDir = makeTempDir('24h-merge-msg-data-');
    const repoDir = initTempGitRepo();
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Commit Msg Repo',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: true,
      verifyCommands: [],
    });

    const noisyTitle =
      '帮我赶紧把登录回调修一下，顺便把所有边界情况和超长说明也写清楚谢谢！！！\n第二行补充说明不要污染提交历史';
    const task = daemon.store.createTask(ws.id, { title: noisyTitle })!;
    const ensured = await daemon.gitManager.ensureTaskWorktree(ws, task);

    // Commit on task branch with a clean technical commit subject
    writeFileSync(join(ensured.worktreePath, 'auth.ts'), 'export const fixed = true;\n', 'utf8');
    git(ensured.worktreePath, ['add', 'auth.ts']);
    git(ensured.worktreePath, ['commit', '-m', 'fix(auth): preserve callback query params']);
    const headSha = git(ensured.worktreePath, ['rev-parse', 'HEAD']);

    // 1. merge-preview surfaces concise single-line recommendedCommitMessage & non-blocking hint
    const previewRes = await fetch(`${daemon.url}${API_ROUTES.taskMergePreview(ws.id, task.id)}`);
    expect(previewRes.status).toBe(200);
    const { preview } = (await previewRes.json()) as MergePreviewResponse;
    expect(preview.recommendedCommitMessage).toBe(
      `Merge ${ensured.branchName}: fix(auth): preserve callback query params`,
    );
    expect(preview.recommendedCommitMessage!.length).toBeLessThanOrEqual(
      MAX_MERGE_COMMIT_SUBJECT_LENGTH,
    );
    expect(preview.recommendedCommitMessage).not.toContain('\n');
    expect(preview.recommendedCommitMessage).not.toContain(task.id);
    expect(preview.commitMessageHint).not.toBeNull();
    expect(preview.commitMessageHint?.reasons).toEqual(
      expect.arrayContaining(['multiline', 'colloquial']),
    );

    // 2. Rejects blank or control-character commitMessage with 400 VALIDATION_ERROR without mutating Git
    const blankRes = await fetch(`${daemon.url}${API_ROUTES.taskMerge(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHeadSha: headSha,
        confirmHumanApproval: true,
        commitMessage: '   \n\t  ',
      }),
    });
    expect(blankRes.status).toBe(400);
    const blankJson = (await blankRes.json()) as { error?: { code?: string } };
    expect(blankJson.error?.code).toBe('VALIDATION_ERROR');

    const ctrlRes = await fetch(`${daemon.url}${API_ROUTES.taskMerge(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHeadSha: headSha,
        confirmHumanApproval: true,
        commitMessage: 'feat: bad\u0000byte',
      }),
    });
    expect(ctrlRes.status).toBe(400);

    // 3. Stale SHA binding remains strictly enforced
    const staleShaRes = await fetch(`${daemon.url}${API_ROUTES.taskMerge(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHeadSha: 'deadbeef1234',
        confirmHumanApproval: true,
      }),
    });
    expect(staleShaRes.status).toBe(409);

    // 4. Merging without commitMessage writes exact recommended single-line technical subject locally
    const mergeRes = await fetch(`${daemon.url}${API_ROUTES.taskMerge(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHeadSha: headSha,
        strategy: 'merge',
        confirmHumanApproval: true,
        cleanupWorktree: true,
      }),
    });
    expect(mergeRes.status).toBe(200);
    const merged = (await mergeRes.json()) as MergeTaskResponse;
    expect(merged.result.ok).toBe(true);
    expect(merged.result.pushed).toBe(false);

    const actualCommitBody = git(repoDir, ['log', '-1', '--format=%B']);
    expect(actualCommitBody).toBe(preview.recommendedCommitMessage);
    expect(actualCommitBody).not.toContain('\n');
    expect(actualCommitBody).not.toContain(task.id);

    // Merging a candidate is distinct from checking the resulting merge
    // commit. Later events and workspace changes must not rewrite history.
    for (let i = 0; i < 105; i++) daemon.store.addTaskEvent({
      workspaceId: ws.id, taskId: task.id, type: 'comment', actor: 'user', summary: 'Follow-up ' + i,
    });
    daemon.store.updateWorkspace(ws.id, { verifyCommands: [{ id: 'new-check', name: 'New check', command: 'exit 1' }] });
    const detail = await (await fetch(daemon.url + API_ROUTES.task(ws.id, task.id))).json() as TaskDetailResponse;
    expect(detail.events.some(event => event.type === 'merged')).toBe(false);
    expect(detail.mergeReceipt).toMatchObject({
      headSha, mergedSha: merged.result.mergedSha, targetBranch: 'main', targetBefore: preview.targetSha,
      sourceBranch: ensured.branchName, strategy: 'merge', pushed: false,
      checks: { verification: 'not_configured', review: 'unrecorded', requirements: 0 },
    });
    expect(detail.mergeReceipt!.headSha).not.toBe(detail.mergeReceipt!.mergedSha);
  });

  it('preserves valid custom multi-line commitMessage on squash merge and leaves ff-only unaffected', async () => {
    const dataDir = makeTempDir('24h-merge-custom-data-');
    const repoDir = initTempGitRepo();
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Custom Msg Repo',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: true,
      verifyCommands: [],
    });

    // Task A: custom multi-line squash commit message
    const taskA = daemon.store.createTask(ws.id, { title: 'Support custom commit message' })!;
    const worktreeA = await daemon.gitManager.ensureTaskWorktree(ws, taskA);
    writeFileSync(join(worktreeA.worktreePath, 'custom.ts'), 'export const a = 1;\n', 'utf8');
    git(worktreeA.worktreePath, ['add', 'custom.ts']);
    git(worktreeA.worktreePath, ['commit', '-m', 'feat: add custom module']);
    const headShaA = git(worktreeA.worktreePath, ['rev-parse', 'HEAD']);

    const customMultiline =
      'feat(merge): support custom merge commit message\r\n\r\nAllows human inline editing before local merge.';
    const mergeARes = await fetch(`${daemon.url}${API_ROUTES.taskMerge(ws.id, taskA.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHeadSha: headShaA,
        strategy: 'squash',
        commitMessage: customMultiline,
        confirmHumanApproval: true,
        cleanupWorktree: true,
      }),
    });
    expect(mergeARes.status).toBe(200);
    const mergedA = (await mergeARes.json()) as MergeTaskResponse;
    expect(mergedA.result.ok).toBe(true);
    expect(mergedA.result.pushed).toBe(false);
    expect(git(repoDir, ['log', '-1', '--format=%B'])).toBe(
      'feat(merge): support custom merge commit message\n\nAllows human inline editing before local merge.',
    );

    // Task B: ff-only merge succeeds without creating a merge commit
    const taskB = daemon.store.createTask(ws.id, { title: 'Fast-forward task' })!;
    const worktreeB = await daemon.gitManager.ensureTaskWorktree(ws, taskB);
    writeFileSync(join(worktreeB.worktreePath, 'ff.ts'), 'export const b = 2;\n', 'utf8');
    git(worktreeB.worktreePath, ['add', 'ff.ts']);
    git(worktreeB.worktreePath, ['commit', '-m', 'chore: fast-forward commit']);
    const headShaB = git(worktreeB.worktreePath, ['rev-parse', 'HEAD']);

    const mergeBRes = await fetch(`${daemon.url}${API_ROUTES.taskMerge(ws.id, taskB.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHeadSha: headShaB,
        strategy: 'ff-only',
        confirmHumanApproval: true,
        cleanupWorktree: true,
      }),
    });
    expect(mergeBRes.status).toBe(200);
    const mergedB = (await mergeBRes.json()) as MergeTaskResponse;
    expect(mergedB.result.ok).toBe(true);
    expect(mergedB.result.mergedSha).toBe(headShaB);
    const detail = await (await fetch(daemon.url + API_ROUTES.task(ws.id, taskB.id))).json() as TaskDetailResponse;
    expect(detail.mergeReceipt).toMatchObject({ strategy: 'ff-only', headSha: headShaB, mergedSha: headShaB });
    expect(git(repoDir, ['log', '-1', '--format=%s'])).toBe('chore: fast-forward commit');
  });
});
