import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  API_ROUTES,
  HOOK_ENV_VARS,
  type CreateHandoffResponse,
  type MergePreviewResponse,
  type MergeTaskResponse,
  type PaneBufferResponse,
  type RecordReviewResponse,
  type TaskDetailResponse,
  type WsServerEvent,
} from '@24hours/shared';
import { startDaemonServer, type DaemonServerHandle } from '../src/index.js';
import { openDaemonDatabase } from '../src/db.js';
import { DaemonStore } from '../src/store.js';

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
  const repoDir = makeTempDir('24h-w1-wt-');
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@24hours.local']);
  git(repoDir, ['config', 'user.name', '24hours Test']);
  writeFileSync(join(repoDir, 'README.md'), '# Worktree Closure Test\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'Initial commit']);
  return repoDir;
}

async function waitFor<T>(
  check: () => T | Promise<T>,
  predicate: (v: T) => boolean,
  timeoutMs = 5_000,
  intervalMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T = await check();
  while (!predicate(last) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    last = await check();
  }
  return last;
}

function connectWs(url: string): Promise<{ ws: WebSocket; events: WsServerEvent[] }> {
  return new Promise((resolveOpen, reject) => {
    const ws = new WebSocket(url);
    const events: WsServerEvent[] = [];
    ws.on('message', (raw) => {
      try {
        events.push(JSON.parse(raw.toString()) as WsServerEvent);
      } catch {
        // ignore
      }
    });
    ws.once('open', () => resolveOpen({ ws, events }));
    ws.once('error', reject);
  });
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 1 Worktree ↔ Dev ↔ activeTaskId closure & GitManager hardening', () => {
  it('distinguishes abandoned queues, partial submissions and finished writes after abrupt loss', async () => {
    const dataDir = makeTempDir('24h-interrupted-');
    const dbPath = join(dataDir, 'state.db');
    const database = openDaemonDatabase(dbPath);
    const before = new DaemonStore(database);
    const ws = before.createWorkspace({ name: 'Restart', repoPath: initTempGitRepo() });
    const task = before.createTask(ws.id, { title: 'Submission' })!;
    const pane = ws.panes[0]!;
    const insert = (key: string) => before.createHandoff({ workspaceId: ws.id, taskId: task.id,
      toPaneId: pane.id, toRole: pane.role, kind: 'human_note', message: key, synthesisKey: key }).id;
    const ids = ['queued', 'waiting_idle', 'waiting_draft_shield', 'first', 'chunks', 'complete'].map(insert);
    before.updateHandoff(ids[1]!, { deliveryStatus: 'waiting_idle' });
    before.updateHandoff(ids[2]!, { deliveryStatus: 'waiting_draft_shield' });
    for (const id of ids.slice(3)) before.markHandoffWriting(id, true);
    for (const id of ids.slice(4)) before.updateHandoff(id, { deliveryStatus: 'delivered', deliveredAt: new Date().toISOString() });
    before.finishHandoffWrite(ids[5]!);
    database.close(); // No queue cancellation or normal PTY shutdown.
    const daemon = await startDaemonServer({ dataDir, port: 0, dbPath, enableAutoStartPanes: false, enablePatrolScheduler: false });
    handles.push(daemon);
    const { store } = daemon;
    expect(ids.map((id) => store.getHandoff(id)?.deliveryStatus)).toEqual([
      'cancelled', 'cancelled', 'cancelled', 'unconfirmed', 'unconfirmed', 'delivered',
    ]);
    expect(store.getSynthesisDeliveryState(task.id, pane.id, 'queued')).toBe('failed_only');
    expect(store.getSynthesisDeliveryState(task.id, pane.id, 'chunks')).toBe('active_or_delivered');
  });

  it('provisions worktree on dispatch, injects Task/Branch/Worktree context, aligns Dev cwd & activeTaskId, safely releases active PTY on squash merge + branch -D, and excludes custom in-repo worktreeBaseDir', async () => {
    const dataDir = makeTempDir('24h-wt-data-');
    const repoDir = initTempGitRepo();

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Worktree Closure',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: true,
      worktreeBaseDir: '.custom-worktrees',
      verifyCommands: [],
      panes: [
        {
          name: 'Dev',
          role: 'dev',
          adapterId: 'shell',
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
        {
          name: 'Review',
          role: 'review',
          adapterId: 'shell',
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: true,
          order: 1,
        },
      ],
    });

    const devPane = ws.panes[0];
    const reviewPane = ws.panes[1];
    const reviewProcess = daemon.ptyManager.startPane(ws.id, reviewPane.id);
    expect(reviewProcess.pid).toBeGreaterThan(0);
    expect(reviewProcess.cwd).toBe(repoDir);

    // Subscribe to WS to observe activeTaskId broadcast in pty:status
    const { ws: socket, events } = await connectWs(
      daemon.url.replace(/^http/, 'ws') + API_ROUTES.WS,
    );
    socket.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId: ws.id }));
    await new Promise((r) => setTimeout(r, 40));

    const task = daemon.store.createTask(ws.id, { title: 'Implement custom feature' })!;

    // 1. Dispatch task via handoffTask while Dev is stopped (queueIfStopped: true)
    const dispatchRes = await fetch(`${daemon.url}${API_ROUTES.taskHandoff(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        toPaneId: devPane.id,
        kind: 'assign',
        message: 'echo "DISPATCHED_OK"',
        queueIfStopped: true,
        respectDraftShield: false,
      }),
    });
    expect(dispatchRes.status).toBe(200);
    const dispatched = (await dispatchRes.json()) as CreateHandoffResponse;
    expect(dispatched.task.worktreePath).toBeTruthy();
    expect(dispatched.task.branchName).toMatch(/^24h\//);

    const wtPath = dispatched.task.worktreePath!;
    const branchName = dispatched.task.branchName!;
    expect(wtPath).toContain('.custom-worktrees');

    // Explicit Task | Branch | Worktree context + Dev worktree isolation instruction formatted in message
    expect(dispatched.handoff.message).toContain(`Task: ${task.id}`);
    expect(dispatched.handoff.message).toContain(`Branch: ${branchName}`);
    expect(dispatched.handoff.message).toContain(`Worktree: ${wtPath}`);
    expect(dispatched.handoff.message).toContain(`Work ONLY inside ${wtPath}`);
    expect(dispatched.handoff.message).toContain(
      `NEVER modify files in the main repository checkout ${repoDir}`,
    );
    expect(dispatched.handoff.message).toContain(
      `always bind commit.draft({ repo: ${JSON.stringify(wtPath)} })`,
    );
    expect(dispatched.handoff.message).toContain('never omit repo or rely on process.chdir');
    expect(dispatched.handoff.message).toContain('d.only, pre-commit hooks, HEAD reads, and Review handoff');

    // Custom in-repo worktreeBaseDir was added to .git/info/exclude so main repo stays clean!
    const excludeContent = readFileSync(join(repoDir, '.git', 'info', 'exclude'), 'utf8');
    expect(excludeContent).toContain('.custom-worktrees/');
    expect(git(repoDir, ['status', '--porcelain'])).toBe('');

    // The queued worktree determines startup cwd without claiming the pending task.
    expect(daemon.ptyManager.getPaneState(devPane).activeTaskId).toBeUndefined();
    const env = daemon.ptyManager.buildPaneEnvForTest(devPane);
    expect(env[HOOK_ENV_VARS.TASK_ID]).toBeUndefined();
    expect(env[HOOK_ENV_VARS.BRANCH_NAME]).toBeUndefined();
    const startedState = daemon.ptyManager.startPane(ws.id, devPane.id);
    expect(resolve(startedState.cwd)).toBe(resolve(wtPath));
    await waitFor(() => events, (evs) => evs.some((e) => e.type === 'pty:status' &&
      e.paneId === devPane.id && e.state.activeTaskId === task.id && e.state.worktreePath === resolve(wtPath)));

    await daemon.orchestrator.sendToPane(ws.id, devPane.id, {
      text: `echo "WT_ENV:$PWD:$${HOOK_ENV_VARS.TASK_ID}:$${HOOK_ENV_VARS.BRANCH_NAME}"`,
      respectDraftShield: false,
    });

    const buf = await waitFor(
      async () =>
        (await (
          await fetch(`${daemon.url}${API_ROUTES.paneBuffer(ws.id, devPane.id)}?lines=40`)
        ).json()) as PaneBufferResponse,
      (b) => b.lines.join('\n').includes(`:${task.id}:${branchName}`),
    );
    expect(buf.lines.join('\n')).toContain(`:${task.id}:${branchName}`);

    // 3. Commit a change in the isolated worktree
    writeFileSync(join(wtPath, 'work.txt'), 'squash content\n', 'utf8');
    git(wtPath, ['add', 'work.txt']);
    git(wtPath, ['commit', '-m', 'Add work.txt']);
    const headSha = git(wtPath, ['rev-parse', 'HEAD']);

    // 4. Empty verifyCommands -> MergePreview sets verificationOptional: true, canMerge: true, no unverified warning
    const previewRes = await fetch(`${daemon.url}${API_ROUTES.taskMergePreview(ws.id, task.id)}`);
    expect(previewRes.status).toBe(200);
    const { preview } = (await previewRes.json()) as MergePreviewResponse;
    expect(preview.verificationOptional).toBe(true);
    expect(preview.canMerge).toBe(true);
    expect(preview.warnings.some((w) => w.toLowerCase().includes('verification'))).toBe(false);

    // 5. recordReview with omitted headSha resolves live HEAD SHA from task worktree
    const reviewRes = await fetch(`${daemon.url}${API_ROUTES.taskReview(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewerPaneId: reviewPane.id,
        decision: 'approved',
        summary: 'LGTM',
      }),
    });
    expect(reviewRes.status).toBe(200);
    const reviewData = (await reviewRes.json()) as RecordReviewResponse;
    expect(reviewData.verdict.headSha).toBe(headSha);
    expect(reviewData.task.reviewedSha).toBe(headSha);

    daemon.ptyManager.setActiveTask(reviewPane.id, task.id, { worktreePath: wtPath, branchName });
    daemon.ptyManager.writeInput(reviewPane.id, 'review draft', true);
    const reviewing = daemon.ptyManager.reportStatus(ws.id, reviewPane.id, 'waiting_input', 'hook');
    expect(Date.parse(reviewing.draftProtectedUntil!)).toBeGreaterThan(Date.now());

    // While Dev occupies the worktree, even Review's metadata must stay bound.
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'working', 'hook');
    const blocked = await daemon.ptyManager.releaseWorktreeSessions(ws.id, wtPath, repoDir);
    expect(blocked.safeToRemove).toBe(false);
    expect(blocked.warning).toContain(devPane.id);
    expect(blocked.warning).not.toContain(reviewPane.id);
    expect(daemon.ptyManager.getPaneState(reviewPane)).toMatchObject({
      activeTaskId: task.id,
      worktreePath: wtPath,
      pid: reviewProcess.pid,
      cwd: repoDir,
      status: 'waiting_input',
    });

    // 6. Squash merge with cleanupWorktree once Dev PTY is idle inside wtPath!
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'idle', 'hook');
    const mergeRes = await fetch(`${daemon.url}${API_ROUTES.taskMerge(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHeadSha: headSha,
        strategy: 'squash',
        cleanupWorktree: true,
        confirmHumanApproval: true,
      }),
    });
    expect(mergeRes.status).toBe(200);
    const merged = (await mergeRes.json()) as MergeTaskResponse;
    expect(merged.result.ok).toBe(true);
    expect(merged.result.worktreeCleaned).toBe(true);
    expect(merged.result.pushed).toBe(false);
    expect(existsSync(wtPath)).toBe(false);
    await expect(daemon.orchestrator.sendToPane(ws.id, devPane.id, {
      taskId: task.id, kind: 'assign', text: 'late',
    })).rejects.toMatchObject({ code: 'TASK_CLOSED' });
    await expect(daemon.orchestrator.handoffTask(ws.id, task.id, {
      toPaneId: devPane.id, kind: 'review_feedback', message: 'late',
    })).rejects.toMatchObject({ code: 'TASK_CLOSED' });
    expect(existsSync(wtPath)).toBe(false);
    expect(daemon.ptyManager.getPaneState(reviewPane)).toMatchObject({
      pid: reviewProcess.pid,
      cwd: repoDir,
      status: 'waiting_input',
      draftProtectedUntil: reviewing.draftProtectedUntil,
      worktreePath: null,
    });
    const reviewDetached = await waitFor(
      () => events.some((event) =>
        event.type === 'pty:status' && event.paneId === reviewPane.id &&
        event.state.activeTaskId === task.id && event.state.worktreePath === null,
      ),
      (seen) => seen,
    );
    expect(reviewDetached).toBe(true);

    // Squash merge MUST have deleted temporary branch via `git branch -D`!
    const branches = git(repoDir, ['branch', '--list', branchName]);
    expect(branches).toBe('');

    // Idle Dev PTY was cleanly stopped/relocated back to repoDir and worktreePath & activeTaskId cleared!
    const devAfterMerge = daemon.ptyManager.getPaneState(devPane);
    expect(devAfterMerge.status).toBe('exited');
    expect(resolve(devAfterMerge.cwd)).toBe(resolve(repoDir));
    expect(devAfterMerge.worktreePath).toBeNull();
    expect(devAfterMerge.activeTaskId).toBeUndefined();

    // 7. Verify activeTaskId also clears on task archive and delete
    const task2 = daemon.store.createTask(ws.id, { title: 'Archive clear test' })!;
    daemon.ptyManager.setActiveTask(devPane.id, task2.id);
    expect(daemon.ptyManager.getPaneState(devPane).activeTaskId).toBe(task2.id);

    await fetch(`${daemon.url}${API_ROUTES.task(ws.id, task2.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    });
    expect(daemon.ptyManager.getPaneState(devPane).activeTaskId).toBeUndefined();

    const task3 = daemon.store.createTask(ws.id, { title: 'Delete clear test' })!;
    daemon.ptyManager.setActiveTask(devPane.id, task3.id);
    await fetch(`${daemon.url}${API_ROUTES.task(ws.id, task3.id)}`, {
      method: 'DELETE',
    });
    expect(daemon.ptyManager.getPaneState(devPane).activeTaskId).toBeUndefined();

    socket.close();
  });

  it('binds Dev handoff commit repo to the isolated worktree through only/pre-commit/new HEAD/review SHA while keeping main clean and pane cwd stable', async () => {
    const dataDir = makeTempDir('24h-wt-commit-binding-');
    const repoDir = initTempGitRepo();
    const mainSha = git(repoDir, ['rev-parse', 'HEAD']);
    const hookMarker = join(dataDir, 'pre-commit-cwd.txt');
    const preCommitHook = join(repoDir, '.git', 'hooks', 'pre-commit');
    writeFileSync(
      preCommitHook,
      `#!/bin/sh\npwd -P > ${JSON.stringify(hookMarker)}\nexit 0\n`,
      'utf8',
    );
    chmodSync(preCommitHook, 0o755);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Worktree Commit Binding',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: true,
      verifyCommands: [],
      panes: [
        {
          name: 'Dev',
          role: 'dev',
          adapterId: 'omp',
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
        {
          name: 'Review',
          role: 'review',
          adapterId: 'omp',
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: true,
          order: 1,
        },
      ],
    });
    const devPane = ws.panes[0]!;
    const reviewPane = ws.panes[1]!;
    const task = daemon.store.createTask(ws.id, { title: 'Bind commit repo to worktree' })!;

    const dispatched = await daemon.orchestrator.handoffTask(ws.id, task.id, {
      toPaneId: devPane.id,
      kind: 'assign',
      message: 'Implement and commit the feature in the task worktree.',
      queueIfStopped: true,
      respectDraftShield: false,
    });
    const worktreePath = dispatched.task.worktreePath!;
    const branchName = dispatched.task.branchName!;
    expect(worktreePath).toBeTruthy();
    expect(resolve(worktreePath)).not.toBe(resolve(repoDir));

    const message = dispatched.handoff.message;
    expect(message).toContain(`Worktree: ${worktreePath}`);
    const bindingMatch = message.match(/commit\.draft\(\{ repo: ("(?:[^"\\]|\\.)*") \}\)/);
    expect(bindingMatch).not.toBeNull();
    const boundRepo = JSON.parse(bindingMatch![1]!) as string;
    expect(realpathSync(boundRepo)).toBe(realpathSync(worktreePath));
    expect(message).not.toContain(`commit.draft({ repo: ${JSON.stringify(repoDir)} })`);
    expect(message).toContain('d.only, pre-commit hooks, HEAD reads, and Review handoff');
    expect(message).toContain('never omit repo or rely on process.chdir');

    // Persistent Agent pane keeps its stable repo cwd while runtime worktree context tracks the task.
    expect(resolve(daemon.ptyManager.getPaneState(devPane).cwd)).toBe(resolve(repoDir));
    daemon.ptyManager.setActiveTask(devPane.id, task.id, { worktreePath, branchName });
    const devEnv = daemon.ptyManager.buildPaneEnvForTest(devPane);
    expect(resolve(daemon.ptyManager.getPaneState(devPane).cwd)).toBe(resolve(repoDir));
    expect(devEnv[HOOK_ENV_VARS.TASK_ID]).toBe(task.id);
    expect(realpathSync(devEnv[HOOK_ENV_VARS.WORKTREE_PATH]!)).toBe(realpathSync(worktreePath));

    // Task worktree has changes while main checkout stays clean.
    mkdirSync(join(boundRepo, 'src'), { recursive: true });
    writeFileSync(join(boundRepo, 'src', 'feature.txt'), 'worktree feature\n', 'utf8');
    writeFileSync(join(boundRepo, 'docs.md'), 'not part of this commit\n', 'utf8');
    expect(git(repoDir, ['status', '--porcelain'])).toBe('');
    expect(git(repoDir, ['rev-parse', 'HEAD'])).toBe(mainSha);

    // commit.draft({ repo }) resolves changed paths in the task worktree only; d.only keeps src/**.
    const changedPaths = git(boundRepo, ['status', '--porcelain=v1', '--untracked-files=all'])
      .split('\n')
      .filter(Boolean)
      .map((line) => line.slice(3));
    expect(changedPaths.sort()).toEqual(['docs.md', 'src/feature.txt']);
    const selectedPaths = changedPaths.filter((path) => path.startsWith('src/'));
    expect(selectedPaths).toEqual(['src/feature.txt']);
    git(boundRepo, ['add', ...selectedPaths]);
    git(boundRepo, ['commit', '-m', 'feat: worktree only commit']);

    // Pre-commit hook ran inside the task worktree, not the main checkout.
    expect(realpathSync(readFileSync(hookMarker, 'utf8').trim())).toBe(realpathSync(worktreePath));

    const newSha = git(worktreePath, ['rev-parse', 'HEAD']);
    expect(newSha).not.toBe(mainSha);
    expect(git(repoDir, ['rev-parse', 'HEAD'])).toBe(mainSha);
    expect(git(repoDir, ['status', '--porcelain'])).toBe('');
    expect(git(repoDir, ['rev-parse', `refs/heads/${branchName}`])).toBe(newSha);
    expect(git(worktreePath, ['show', '--pretty=format:', '--name-only', 'HEAD']).trim().split('\n')).toEqual([
      'src/feature.txt',
    ]);
    expect(git(worktreePath, ['status', '--porcelain', '--untracked-files=all'])).toContain('?? docs.md');

    // Dev hands off Review using the full SHA read from the task worktree; the verdict binds to that SHA.
    const reviewHandoff = await daemon.orchestrator.handoffTask(ws.id, task.id, {
      fromPaneId: devPane.id,
      toPaneId: reviewPane.id,
      kind: 'review_request',
      message: `Implemented worktree feature. HEAD ${newSha}`,
      queueIfStopped: true,
      respectDraftShield: false,
    });
    expect(reviewHandoff.task.status).toBe('review');
    expect(reviewHandoff.handoff.message).toContain(`HEAD ${newSha}`);
    expect(reviewHandoff.handoff.message).toContain(`Worktree: ${worktreePath}`);

    const reviewed = await daemon.orchestrator.recordReview(ws.id, task.id, {
      reviewerPaneId: reviewPane.id,
      decision: 'approved',
      summary: 'Verified task worktree commit',
      headSha: newSha,
    });
    expect(reviewed.verdict.headSha).toBe(newSha);
    expect(reviewed.task.currentHeadSha).toBe(newSha);
    expect(reviewed.task.reviewedSha).toBe(newSha);
    expect(reviewed.task.currentHeadSha).not.toBe(mainSha);
    expect(git(repoDir, ['status', '--porcelain'])).toBe('');
  });

  it.each([{ status: 'done' }, { archived: true }] as const)('holds both dispatches through setup and cancels them on %o', async patch => {
    const daemon = await startDaemonServer({ port: 0, dataDir: makeTempDir('24h-queue-'), dbPath: ':memory:',
      enablePatrolScheduler: false, enableAutoStartPanes: false });
    handles.push(daemon);
    const { gitManager, store, orchestrator, ptyManager } = daemon;
    const ws = store.createWorkspace({ name: 'Queue', repoPath: initTempGitRepo(), worktreeEnabled: true });
    const dev = ws.panes.find(p => p.role === 'dev')!;
    const task = store.createTask(ws.id, { title: 'Setup' })!;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const prepare = gitManager['prepareNewWorktree'].bind(gitManager);
    let calls = 0;
    gitManager['prepareNewWorktree'] = async (...args) => {
      calls++;
      entered.resolve();
      await release.promise;
      return prepare(...args);
    };
    const send = () => orchestrator.sendToPane(ws.id, dev.id, { taskId: task.id, kind: 'assign', text: 'first', queueIfStopped: true });
    const handoff = () => orchestrator.handoffTask(ws.id, task.id, { toPaneId: dev.id, kind: 'review_feedback', message: 'second', queueIfStopped: true });
    const first = send();
    await entered.promise;
    const second = handoff();
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(store.listHandoffs(ws.id)).toEqual([]);
      expect(store.getTask(task.id)?.worktreePath).toBeUndefined();
      expect(store.getTask(task.id)?.branchName).toBeUndefined();
    } finally { release.resolve(); }
    const [one, two] = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect([one.deliveryStatus, two.handoff.deliveryStatus]).toEqual(['queued', 'queued']);
    const res = await fetch(daemon.url + API_ROUTES.task(ws.id, task.id), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
    });
    expect(res.status).toBe(200);
    expect(store.listHandoffs(ws.id).map(h => h.deliveryStatus)).toEqual(['cancelled', 'cancelled']);
    expect(ptyManager.hasPendingAutomatedDeliveries(dev.id)).toBe(false);
    const closed = store.getTask(task.id);
    await expect(send()).rejects.toMatchObject({ code: 'TASK_CLOSED' });
    await expect(handoff()).rejects.toMatchObject({ code: 'TASK_CLOSED' });
    expect(store.getTask(task.id)).toEqual(closed);
  });

  it.skipIf(process.platform === 'win32' || !existsSync('/bin/bash'))('keeps queued targets separate and never submits human shell drafts', async () => {
    const repoPath = initTempGitRepo();
    const dataDir = makeTempDir('24h-bash-');
    const daemon = await startDaemonServer({ dataDir, port: 0, dbPath: ':memory:', enablePatrolScheduler: false });
    handles.push(daemon);
    const ws = daemon.store.createWorkspace({ name: 'Dispatch', repoPath, draftWaitMs: 25, worktreeEnabled: true,
      panes: [{ name: 'Dev', role: 'dev', command: '/bin/bash', args: ['--noprofile', '--norc', '-i'], adapterId: 'shell', permissionScope: 'workspace-write', order: 0, persistent: true, autoRestart: false }] });
    const [pane] = ws.panes;
    const { ptyManager: manager, orchestrator, store } = daemon;
    const send = (taskId: string, text: string, waitForIdle = false) => orchestrator.sendToPane(ws.id, pane.id, { taskId, text, waitForIdle, kind: 'assign', queueIfStopped: true });
    const tasks = ['A', 'B'].map((title) => store.createTask(ws.id, { title })!);
    const [a, b] = tasks;
    for (const task of tasks) await send(task.id, 'pwd -P > ' + join(dataDir, task.id) + '; echo "$TWENTYFOUR_TASK_ID" >> ' + join(dataDir, task.id));
    expect(manager.getPaneState(pane).activeTaskId).toBeUndefined();
    manager.setActiveTask(pane.id, b.id, { branchName: store.getTask(b.id)!.branchName! });
    const env = manager.buildPaneEnvForTest(pane);
    expect(env[HOOK_ENV_VARS.TASK_ID]).toBe(b.id);
    expect(env[HOOK_ENV_VARS.BRANCH_NAME]).toBe(store.getTask(b.id)!.branchName);
    const started = manager.startPane(ws.id, pane.id);
    expect(started.cwd).toBe(store.getTask(a.id)!.worktreePath);
    for (const task of tasks) {
      const path = join(dataDir, task.id);
      await waitFor(() => existsSync(path) && readFileSync(path, 'utf8').includes(task.id), Boolean);
      expect(readFileSync(path, 'utf8').trim()).toBe(realpathSync(store.getTask(task.id)!.worktreePath!) + '\n' + task.id);
    }
    manager.reportStatus(ws.id, pane.id, 'working', 'manual');
    const waiting = await send(a.id, 'pwd', true);
    expect(waiting.deliveryStatus).toBe('waiting_idle');
    expect(manager.getPaneState(pane).activeTaskId).toBe(b.id);
    git(store.getTask(a.id)!.worktreePath!, ['switch', '-c', 'unexpected']);
    manager.reportStatus(ws.id, pane.id, 'idle', 'manual');
    await waitFor(() => store.getHandoff(waiting.id)?.deliveryStatus, (s) => s === 'failed');
    expect(manager.getPaneState(pane).activeTaskId).toBe(b.id);
    git(store.getTask(a.id)!.worktreePath!, ['switch', store.getTask(a.id)!.branchName!]);
    const marker = join(dataDir, 'forbidden');
    const restored = 'echo restored >> ' + marker + ' \x15\x19';
    for (const input of [restored, 'echo DRAFT\x15\x18\x15', 'cd -', '\x1b[A', '\x1bOB', '\x1b[200~cd -\x1b[201~', '\x1b[200~cd -\n\x1b[201~', '\x1b[200~cd -\r\n\x1b[201~']) {
      for (const ch of input) manager.writeInput(pane.id, ch);
      await new Promise((resolve) => setTimeout(resolve, 45));
      for (const task of [a, b]) expect((await send(task.id, 'touch ' + marker)).deliveryStatus).toBe('failed');
      manager.interruptPane(ws.id, pane.id);
    }
    manager.writeInput(pane.id, 'cd /\r');
    for (const task of tasks) {
      const output = join(dataDir, 'real-' + task.id);
      await send(task.id, '{ pwd -P; git branch --show-current; } > ' + output);
      const actual = await waitFor(() => existsSync(output) ? readFileSync(output, 'utf8').trim() : '', s => s.includes('\n'));
      const { worktreePath, branchName } = store.getTask(task.id)!;
      expect(actual).toBe(realpathSync(worktreePath!) + '\n' + branchName);
    }
    expect(existsSync(marker)).toBe(false);
    manager.reportStatus(ws.id, pane.id, 'exited', 'manual');
    expect(manager.startPane(ws.id, pane.id).pid).toBe(started.pid);
  });

  it('aligns an already-running Dev shell PTY cwd via cd when sendPaneMessage includes taskId', async () => {
    const dataDir = makeTempDir('24h-wt-cd-data-');
    const repoDir = initTempGitRepo();

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Live CD WS',
      repoPath: repoDir,
      worktreeEnabled: true,
      panes: [
        {
          name: 'Dev Shell',
          role: 'dev',
          adapterId: 'shell',
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });
    const devPane = ws.panes[0];

    // Start Dev shell initially in repoDir (no task yet)
    daemon.ptyManager.startPane(ws.id, devPane.id);
    expect(resolve(daemon.ptyManager.getPaneState(devPane).cwd)).toBe(resolve(repoDir));

    const task = daemon.store.createTask(ws.id, { title: 'Relocate shell task' })!;
    await fetch(`${daemon.url}${API_ROUTES.paneSend(ws.id, devPane.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'pwd',
        taskId: task.id,
        kind: 'assign',
        respectDraftShield: false,
      }),
    });

    const updatedTask = daemon.store.getTask(task.id)!;
    expect(updatedTask.worktreePath).toBeTruthy();
    await waitFor(() => daemon.ptyManager.getPaneState(devPane), (state) => state.activeTaskId === task.id);
    expect(daemon.ptyManager.getPaneState(devPane).activeTaskId).toBe(task.id);
    expect(resolve(daemon.ptyManager.getPaneState(devPane).cwd)).toBe(
      resolve(updatedTask.worktreePath!),
    );

    // Wait for `pwd` inside the relocated shell to print the worktree path
    const buf = await waitFor(
      async () => daemon.ptyManager.getPaneBuffer(devPane.id, 40),
      (b) => b.lines.join('\n').includes(updatedTask.worktreePath!),
    );
    expect(buf.lines.join('\n')).toContain(updatedTask.worktreePath!);
  });

  it('detaches worktree metadata from a working Advisor at the repo root while its draft is protected', async () => {
    const repoDir = initTempGitRepo();
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-wt-metadata-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Advisor cleanup',
      repoPath: repoDir,
      worktreeEnabled: true,
      panes: [
        {
          name: 'Advisor',
          role: 'advisor',
          adapterId: 'shell',
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });
    const advisor = ws.panes[0];
    const { ptyManager } = daemon;
    const started = ptyManager.startPane(ws.id, advisor.id);
    expect(started.pid).toBeGreaterThan(0);
    const task = daemon.store.createTask(ws.id, { title: 'Release referenced worktree' })!;
    const { worktreePath, branchName } = await daemon.gitManager.ensureTaskWorktree(ws, task);
    ptyManager.setActiveTask(advisor.id, task.id, { worktreePath, branchName });
    ptyManager.writeInput(advisor.id, 'advisor draft', true);
    const working = ptyManager.reportStatus(ws.id, advisor.id, 'working', 'hook');
    expect(working.cwd).toBe(repoDir);
    expect(working.worktreePath).toBe(worktreePath);
    expect(Date.parse(working.draftProtectedUntil!)).toBeGreaterThan(Date.now());

    const released = await ptyManager.releaseWorktreeSessions(ws.id, worktreePath, repoDir);
    expect(released).toEqual({ safeToRemove: true, relocatedPaneIds: [] });
    expect(ptyManager.getPaneState(advisor)).toMatchObject({
      pid: started.pid,
      cwd: repoDir,
      status: 'working',
      activeTaskId: task.id,
      draftProtectedUntil: working.draftProtectedUntil,
      worktreePath: null,
    });
  });

  it.runIf(process.platform === 'linux' || process.platform === 'darwin')(
    'protects a shell that cd’d into the worktree and leaves a shell that cd’d out running through merge cleanup', async () => {
      const repoDir = initTempGitRepo();
      const dataDir = makeTempDir('24h-wt-shell-cwd-');
      const worktreeAlias = join(dataDir, 'linked worktree');
      const daemon = await startDaemonServer({
        host: '127.0.0.1', port: 0, dataDir, dbPath: ':memory:',
        enablePatrolScheduler: false, enableAutoStartPanes: false,
      });
      handles.push(daemon);
      const ws = daemon.store.createWorkspace({
        name: 'Shell cwd', repoPath: repoDir, worktreeEnabled: true, verifyCommands: [], draftWaitMs: 20_000,
        panes: (['review', 'advisor'] as const).map((role, order) => ({
          name: role, role, order, adapterId: 'shell', command: '/bin/sh', permissionScope: 'read-only',
          autoRestart: false, persistent: false, env: { TEST_CD_TARGET: role === 'review' ? worktreeAlias : repoDir },
        })),
      });
      const task = daemon.store.createTask(ws.id, { title: 'Interactive cd' })!;
      const worktree = await daemon.gitManager.ensureTaskWorktree(ws, task);
      const { worktreePath, branchName } = worktree;
      symlinkSync(worktreePath, worktreeAlias, 'dir');
      git(worktreePath, ['commit', '--allow-empty', '-m', 'Ready to merge']);

      const [review, advisor] = ws.panes;
      const { ptyManager } = daemon;
      const reviewer = ptyManager.startPane(ws.id, review.id);
      ptyManager.setActiveTask(review.id, task.id, { worktreePath, branchName });
      ptyManager.setActiveTask(advisor.id, task.id, { worktreePath, branchName });
      const adviser = ptyManager.startPane(ws.id, advisor.id);
      expect(reviewer.cwd).toBe(repoDir);
      expect(adviser.cwd).toBe(worktreePath);

      for (const [pane, target] of [[review, worktreePath], [advisor, repoDir]] as const) {
        // Only shell output contains the physical path; echoed input cannot satisfy the wait.
        const marker = `CWD=${realpathSync(target)}`;
        expect(ptyManager.writeInput(pane.id, 'cd "$TEST_CD_TARGET" && printf "CWD=%s\\n" "$(pwd -P)"\r')).toBe(true);
        const reached = await waitFor(
          () => ptyManager.getPaneBuffer(pane.id, 20).lines.some((line) => line.endsWith(marker)),
          (seen) => seen,
        );
        expect(reached).toBe(true);
        ptyManager.reportStatus(ws.id, pane.id, 'working', 'hook');
      }

      const blocked = await ptyManager.releaseWorktreeSessions(ws.id, worktreeAlias, repoDir);
      expect(blocked.safeToRemove).toBe(false);
      expect(blocked.warning).toContain(review.id);
      expect(blocked.warning).not.toContain(advisor.id);
      ptyManager.reportStatus(ws.id, review.id, 'idle', 'hook');
      const protectedDraft = await ptyManager.releaseWorktreeSessions(ws.id, worktreeAlias, repoDir);
      expect(protectedDraft.safeToRemove).toBe(false);
      expect(protectedDraft.warning).toContain('draft shield');
      expect(ptyManager.getPaneState(review)).toMatchObject({ pid: reviewer.pid, cwd: repoDir, worktreePath, activeTaskId: task.id });
      expect(ptyManager.getPaneState(advisor)).toMatchObject({ pid: adviser.pid, cwd: worktreePath, worktreePath, status: 'working' });
      expect(existsSync(worktreePath)).toBe(true);

      daemon.store.updateWorkspace(ws.id, { draftWaitMs: 0 });
      const { result } = await daemon.gitManager.mergeTask(ws, worktree.task, {
        expectedHeadSha: git(worktreePath, ['rev-parse', 'HEAD']), strategy: 'ff-only',
        confirmHumanApproval: true, cleanupWorktree: true,
      });
      expect(result.worktreeCleaned).toBe(true);
      expect(existsSync(worktreePath)).toBe(false);
      expect(ptyManager.getPaneState(review)).toMatchObject({ status: 'exited', cwd: repoDir, worktreePath: null });
      expect(ptyManager.getPaneState(advisor)).toMatchObject({ status: 'working', pid: adviser.pid, cwd: worktreePath, worktreePath: null });
    },
  );

  it('defers worktree cleanup without killing occupying working/waiting_input/Draft-Shield sessions, and safely releases once idle & unprotected', async () => {
    const dataDir = makeTempDir('24h-wt-safe-data-');
    const repoDir = initTempGitRepo();

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Safe Release WS',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: true,
      draftWaitMs: 20_000,
      verifyCommands: [],
      panes: [
        {
          name: 'Dev',
          role: 'dev',
          adapterId: 'shell',
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });
    const devPane = ws.panes[0];

    const task = daemon.store.createTask(ws.id, { title: 'Protected worktree task' })!;
    const ensured = await daemon.gitManager.ensureTaskWorktree(ws, task);
    const wtPath = ensured.worktreePath;

    // Bind & start Dev inside worktree
    daemon.ptyManager.setActiveTask(devPane.id, task.id, {
      worktreePath: wtPath,
      branchName: ensured.branchName,
    });
    daemon.ptyManager.alignPaneWorktree(devPane.id, wtPath, ensured.branchName);
    const started = daemon.ptyManager.startPane(ws.id, devPane.id);
    expect(started.pid).toBeGreaterThan(0);
    expect(started.worktreePath).toBe(resolve(wtPath));

    // Commit change inside worktree so merge is eligible
    writeFileSync(join(wtPath, 'safe.txt'), 'protected content\n', 'utf8');
    git(wtPath, ['add', 'safe.txt']);
    git(wtPath, ['commit', '-m', 'Add safe.txt']);
    const headSha = git(wtPath, ['rev-parse', 'HEAD']);

    const alertFields = {
      workspaceId: ws.id,
      taskId: task.id,
      severity: 'warning' as const,
      title: 'Pre-merge alert',
      message: 'Alert raised before merge',
    };
    const escalated = daemon.store.createAlert({ ...alertFields, kind: 'review_escalated' });
    const mergeReady = daemon.store.createAlert({ ...alertFields, kind: 'merge_ready' });
    const humanInput = daemon.store.createAlert({ ...alertFields, kind: 'human_input_needed' });
    const otherTask = daemon.store.createTask(ws.id, { title: 'Unrelated task' })!;
    const otherMergeReady = daemon.store.createAlert({
      ...alertFields,
      taskId: otherTask.id,
      kind: 'merge_ready',
    });
    const olderEscalation = daemon.store.createAlert({ ...alertFields, kind: 'review_escalated' });
    const alreadyAcknowledged = daemon.store.acknowledgeAlert(ws.id, olderEscalation.id)!;

    const { ws: socket, events } = await connectWs(
      daemon.url.replace(/^http/, 'ws') + API_ROUTES.WS,
    );
    const waitForPong = async (ts: number) => {
      socket.send(JSON.stringify({ type: 'ping', ts }));
      const pongReceived = await waitFor(
        () => events.some((event) => event.type === 'pong' && event.ts === ts),
        (seen) => seen,
      );
      expect(pongReceived).toBe(true);
    };
    socket.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId: ws.id }));
    await waitForPong(1);

    // 1. Pane is `working` -> merge with cleanupWorktree MUST defer cleanup & leave PTY running untouched!
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'working', 'hook');
    const mergeRes = await fetch(`${daemon.url}${API_ROUTES.taskMerge(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHeadSha: headSha,
        strategy: 'merge',
        cleanupWorktree: true,
        confirmHumanApproval: true,
      }),
    });
    expect(mergeRes.status).toBe(200);
    const merged = (await mergeRes.json()) as MergeTaskResponse;
    await waitForPong(2);
    socket.close();

    expect(merged.result.ok).toBe(true);
    expect(merged.result.worktreeCleaned).toBe(false);
    expect(merged.task.status).toBe('done');
    expect(daemon.store.getTask(task.id)).toMatchObject({
      status: 'done',
      mergedSha: merged.result.mergedSha,
    });
    expect(git(repoDir, ['rev-parse', 'HEAD'])).toBe(merged.result.mergedSha);
    expect(readFileSync(join(repoDir, 'safe.txt'), 'utf8')).toBe('protected content\n');
    expect(existsSync(wtPath)).toBe(true);

    const stateWhileWorking = daemon.ptyManager.getPaneState(devPane);
    expect(stateWhileWorking.status).toBe('working');
    expect(stateWhileWorking.pid).toBe(started.pid);
    expect(stateWhileWorking.worktreePath).toBe(resolve(wtPath));

    const deferredAlerts = daemon.store
      .listAlerts(ws.id)
      .filter((a) => a.title.includes('Worktree cleanup deferred'));
    expect(deferredAlerts).toHaveLength(1);
    expect(deferredAlerts[0]).toMatchObject({
      acknowledged: false,
      kind: 'human_input_needed',
      taskId: task.id,
    });
    expect(deferredAlerts[0].message).toContain('status=working');

    const alertUpdates = events.filter((event) => event.type === 'alert:updated');
    expect(alertUpdates.map(({ alert }) => alert.id).sort()).toEqual(
      [escalated.id, mergeReady.id].sort(),
    );
    for (const { workspaceId, alert } of alertUpdates) {
      expect(workspaceId).toBe(ws.id);
      expect(alert.acknowledged).toBe(true);
      expect(alert.acknowledgedAt).toBeTruthy();
      expect(daemon.store.getAlert(alert.id)).toMatchObject(alert);
    }
    expect(daemon.store.getAlert(humanInput.id)).toEqual(humanInput);
    expect(daemon.store.getAlert(otherMergeReady.id)).toEqual(otherMergeReady);
    expect(daemon.store.getAlert(alreadyAcknowledged.id)).toEqual(alreadyAcknowledged);

    // 2. Pane is `waiting_input` -> releaseWorktreeSessions MUST defer & leave PTY untouched!
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'waiting_input', 'hook');
    const waitingCheck = await daemon.ptyManager.releaseWorktreeSessions(ws.id, wtPath, repoDir);
    expect(waitingCheck.safeToRemove).toBe(false);
    expect(waitingCheck.warning).toContain('status=waiting_input');
    expect(daemon.ptyManager.getPaneState(devPane).pid).toBe(started.pid);

    // 3. Pane is `idle` BUT human Draft Shield is active -> MUST defer & leave PTY untouched!
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'idle', 'hook');
    daemon.ptyManager.writeInput(devPane.id, '# drafting input', true);
    const shieldedCheck = await daemon.ptyManager.releaseWorktreeSessions(ws.id, wtPath, repoDir);
    expect(shieldedCheck.safeToRemove).toBe(false);
    expect(shieldedCheck.warning?.toLowerCase()).toContain('draft shield');
    expect(daemon.ptyManager.getPaneState(devPane).pid).toBe(started.pid);

    // 4. Once Draft Shield is disabled/expired and pane is `idle` -> safely stops, resets worktreePath: null & cwd: repoDir
    daemon.store.updateWorkspace(ws.id, { draftWaitMs: 0 });
    const safeCheck = await daemon.ptyManager.releaseWorktreeSessions(ws.id, wtPath, repoDir);
    expect(safeCheck.safeToRemove).toBe(true);
    expect(safeCheck.relocatedPaneIds).toContain(devPane.id);

    const devAfterRelease = daemon.ptyManager.getPaneState(devPane);
    expect(devAfterRelease.status).toBe('exited');
    expect(devAfterRelease.worktreePath).toBeNull();
    expect(resolve(devAfterRelease.cwd)).toBe(resolve(repoDir));
  });

  it('resolves live branch HEAD (never main repo HEAD) in recordReview when task has branchName but no worktreePath', async () => {
    const dataDir = makeTempDir('24h-rev-branch-');
    const repoDir = initTempGitRepo();
    const mainSha = git(repoDir, ['rev-parse', 'HEAD']);

    // Create a feature branch with a distinct commit, then return main checkout to `main`
    git(repoDir, ['checkout', '-b', 'feature/no-worktree']);
    writeFileSync(join(repoDir, 'branch-only.txt'), 'branch commit\n', 'utf8');
    git(repoDir, ['add', 'branch-only.txt']);
    git(repoDir, ['commit', '-m', 'Feature branch commit']);
    const featureSha = git(repoDir, ['rev-parse', 'HEAD']);
    expect(featureSha).not.toBe(mainSha);
    git(repoDir, ['checkout', 'main']);
    expect(git(repoDir, ['rev-parse', 'HEAD'])).toBe(mainSha);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Branch-Only Review WS',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: false,
      verifyCommands: [],
    });
    const reviewPane = ws.panes.find((p) => p.role === 'review')!;
    const task = daemon.store.createTask(ws.id, {
      title: 'Branch without worktree',
      branchName: 'feature/no-worktree',
    })!;
    expect(task.worktreePath).toBeUndefined();

    // Omitting headSha MUST resolve `feature/no-worktree`, NEVER main repo HEAD
    const reviewRes = await fetch(`${daemon.url}${API_ROUTES.taskReview(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewerPaneId: reviewPane.id,
        decision: 'approved',
        summary: 'Approved branch-only task',
      }),
    });
    expect(reviewRes.status).toBe(200);
    const reviewData = (await reviewRes.json()) as RecordReviewResponse;
    expect(reviewData.verdict.headSha).toBe(featureSha);
    expect(reviewData.task.reviewedSha).toBe(featureSha);
    expect(reviewData.task.reviewedSha).not.toBe(mainSha);

    // Merge preview agrees with reviewedSha!
    const previewRes = await fetch(`${daemon.url}${API_ROUTES.taskMergePreview(ws.id, task.id)}`);
    expect(previewRes.status).toBe(200);
    const { preview } = (await previewRes.json()) as MergePreviewResponse;
    expect(preview.headSha).toBe(featureSha);
    expect(preview.shaMatchesReview).toBe(true);
  });
});

describe('Wave 1 Review & Escalation honesty + no-Advisor self-loop elimination', () => {
  it('uses honest manual escalation wording (never "exceeded max review rounds") when reviewRound === 0', async () => {
    const dataDir = makeTempDir('24h-esc-manual-');
    const repoDir = initTempGitRepo();

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: '3-Pane Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
      maxReviewRounds: 2,
    });
    const devPane = ws.panes.find((p) => p.role === 'dev')!;
    const advisorPane = ws.panes.find((p) => p.role === 'advisor')!;
    const task = daemon.store.createTask(ws.id, { title: 'Ask advisor early' })!;
    daemon.store.updateTask(ws.id, task.id, { reviewedSha: git(repoDir, ['rev-parse', 'HEAD']) });

    const res = await fetch(`${daemon.url}${API_ROUTES.taskHandoff(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fromPaneId: devPane.id,
        toPaneId: advisorPane.id,
        kind: 'advisor_escalation',
        message: 'Should we use JWT or opaque sessions?',
      }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as CreateHandoffResponse;
    expect(data.escalated).toBe(true);
    expect(daemon.store.getTask(task.id)?.reviewedSha).toBeUndefined();
    expect(data.handoff.toPaneId).toBe(advisorPane.id);
    expect(data.handoff.message.toLowerCase()).not.toContain('exceeded max review rounds');

    const detail = (await (
      await fetch(`${daemon.url}${API_ROUTES.task(ws.id, task.id)}`)
    ).json()) as TaskDetailResponse;
    const escEvent = detail.events.find((e) => e.type === 'escalated')!;
    expect(escEvent).toBeTruthy();
    expect(escEvent.summary.toLowerCase()).toContain('manual');
    expect(escEvent.summary.toLowerCase()).not.toContain('exceeded');

    const alert = daemon.store.listAlerts(ws.id).find((a) => a.kind === 'review_escalated')!;
    expect(alert).toBeTruthy();
    expect(alert.title.toLowerCase()).not.toContain('cap');
    expect(alert.message.toLowerCase()).toContain('manually escalated');
  });

  it('eliminates self-loop in a 2-pane (Dev + Review, no Advisor) squad on review cap escalation', async () => {
    const dataDir = makeTempDir('24h-2pane-esc-');
    const repoDir = initTempGitRepo();

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: '2-Pane Squad',
      repoPath: repoDir,
      squadTemplateId: 'squad-2pane',
      worktreeEnabled: false,
      maxReviewRounds: 2,
    });
    expect(ws.panes.some((p) => p.role === 'advisor')).toBe(false);
    const reviewPane = ws.panes.find((p) => p.role === 'review')!;
    const devPane = ws.panes.find((p) => p.role === 'dev')!;

    const task = daemon.store.createTask(ws.id, { title: 'No-advisor deadlock' })!;

    // Round 1 changes_requested -> active
    await daemon.orchestrator.recordReview(ws.id, task.id, {
      reviewerPaneId: reviewPane.id,
      decision: 'changes_requested',
      summary: 'Fix error handling',
    });

    // Round 2 changes_requested -> cap reached with NO Advisor pane -> MUST NOT send back to reviewerPane!
    const v2 = await daemon.orchestrator.recordReview(ws.id, task.id, {
      reviewerPaneId: reviewPane.id,
      decision: 'changes_requested',
      summary: 'Still broken',
    });

    expect(v2.escalated).toBe(true);
    expect(v2.handoff).toBeUndefined(); // Zero self-loop handoff to reviewerPane!
    expect(v2.task.metadata?.escalatedToAdvisor).toBe(true);

    const handoffs = daemon.store.listHandoffs(ws.id, { taskId: task.id });
    expect(handoffs.some((h) => h.toPaneId === reviewPane.id)).toBe(false);

    const alert = daemon.store.listAlerts(ws.id).find((a) => a.kind === 'review_escalated')!;
    expect(alert.severity).toBe('warning');
    expect(alert.message.toLowerCase()).toContain('no advisor');

    // Also test handoffTask cap escalation in 2-pane squad: does not deliver PTY message in loop
    const task2 = daemon.store.createTask(ws.id, { title: 'No-advisor handoff cap' })!;
    await daemon.orchestrator.handoffTask(ws.id, task2.id, {
      fromPaneId: reviewPane.id,
      toPaneId: devPane.id,
      kind: 'review_feedback',
      message: 'Round 1 feedback',
    });
    daemon.store.updateTask(ws.id, task2.id, { reviewedSha: git(repoDir, ['rev-parse', 'HEAD']) });
    const r2 = await daemon.orchestrator.handoffTask(ws.id, task2.id, {
      fromPaneId: reviewPane.id,
      toPaneId: devPane.id,
      kind: 'review_feedback',
      message: 'Round 2 feedback hitting cap',
    });
    expect(r2.escalated).toBe(true);
    expect(r2.task.reviewedSha).toBeUndefined();
    expect(r2.handoff.escalatedToAdvisor).toBe(true);
    expect(r2.handoff.deliveryStatus).toBe('failed');
    expect(r2.handoff.deliveryError?.toLowerCase()).toContain('no advisor');
  });
});

describe('Wave 1 Patrol command failure actions and HTTP warnings', () => {
  it('records exitCode & error on command failure, emits deduped warning alert & wakes target pane on changed failure only', async () => {
    const dataDir = makeTempDir('24h-patrol-err-');
    const repoDir = initTempGitRepo();
    const errFile = join(repoDir, 'fail-msg.txt');
    writeFileSync(errFile, 'ECONNREFUSED db:5432', 'utf8');

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Patrol Error WS',
      repoPath: repoDir,
      worktreeEnabled: false,
    });
    const advisorPane = ws.panes.find((p) => p.role === 'advisor')!;

    const patrol = daemon.store.createPatrol(ws.id, {
      name: 'Health Probe',
      kind: 'command',
      command: `cat "${errFile}" >&2; exit 2`,
      intervalSeconds: 30,
      targetPaneId: advisorPane.id,
      createTaskOnTrigger: false,
      wakePaneOnTrigger: true,
      dedupWindowSeconds: 600,
    })!;

    // 1. First failure -> records exitCode 2, error, emits warning alert + wakes advisor pane
    const run1 = await daemon.patrolEngine.runPatrol(ws.id, patrol.id);
    expect(run1.outcome).toBe('error');
    expect(run1.exitCode).toBe(2);
    expect(run1.error).toContain('2');
    expect(run1.triggeredHandoffId).toBeTruthy();

    const alertsAfter1 = daemon.store.listAlerts(ws.id);
    expect(alertsAfter1).toHaveLength(1);
    expect(alertsAfter1[0].severity).toBe('warning');
    expect(daemon.store.listHandoffs(ws.id)).toHaveLength(1);

    // 2. Identical repeated failure -> deduped (NO duplicate alert, NO second wake)
    const run2 = await daemon.patrolEngine.runPatrol(ws.id, patrol.id);
    expect(run2.outcome).toBe('error');
    expect(run2.exitCode).toBe(2);
    expect(run2.triggeredHandoffId).toBeUndefined();
    expect(daemon.store.listAlerts(ws.id)).toHaveLength(1);
    expect(daemon.store.listHandoffs(ws.id)).toHaveLength(1);

    // 3. Failure message changes -> wakes again & emits new warning alert
    writeFileSync(errFile, 'FATAL: disk full', 'utf8');
    const run3 = await daemon.patrolEngine.runPatrol(ws.id, patrol.id);
    expect(run3.outcome).toBe('error');
    expect(run3.exitCode).toBe(2);
    expect(run3.triggeredHandoffId).toBeTruthy();
    expect(daemon.store.listAlerts(ws.id)).toHaveLength(2);
    expect(daemon.store.listHandoffs(ws.id)).toHaveLength(2);

    // HTTP failures record the status code immediately and warn after three consecutive failures.
    const mockErrServer = createServer((_req, res) => {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('Service Unavailable');
    });
    await new Promise<void>((resolveListen) => mockErrServer.listen(0, '127.0.0.1', resolveListen));
    const addr = mockErrServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const httpPatrol = daemon.store.createPatrol(ws.id, {
        name: 'HTTP 503 Probe',
        kind: 'http_poll',
        url: `http://127.0.0.1:${port}/health`,
        intervalSeconds: 30,
        createTaskOnTrigger: false,
        wakePaneOnTrigger: false,
      })!;

      const httpRun = await daemon.patrolEngine.runPatrol(ws.id, httpPatrol.id);
      expect(httpRun.outcome).toBe('error');
      expect(httpRun.exitCode).toBe(503);
      expect(httpRun.error).toContain('503');
      expect(daemon.store.listAlerts(ws.id).some((a) => a.patrolId === httpPatrol.id)).toBe(false);
      await daemon.patrolEngine.runPatrol(ws.id, httpPatrol.id);
      await daemon.patrolEngine.runPatrol(ws.id, httpPatrol.id);
      expect(daemon.store.listAlerts(ws.id).some((a) => a.patrolId === httpPatrol.id && a.severity === 'warning')).toBe(
        true,
      );
    } finally {
      await new Promise<void>((resolveClose) => mockErrServer.close(() => resolveClose()));
    }
  });

  it('strictly executes git status --porcelain for git_status patrols and ignores any patrol.command field', async () => {
    const dataDir = makeTempDir('24h-patrol-gitstatus-');
    const repoDir = initTempGitRepo();
    const sentinelFile = join(repoDir, 'should-never-exist.txt');

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'GitStatus Strict WS',
      repoPath: repoDir,
      worktreeEnabled: false,
    });

    // Create git_status patrol with a decoy/malicious `command` field
    const patrol = daemon.store.createPatrol(ws.id, {
      name: 'Strict Git Status',
      kind: 'git_status',
      command: `echo PWNED > "${sentinelFile}"; echo FAKE_CMD_OUTPUT`,
      intervalSeconds: 30,
      createTaskOnTrigger: false,
      wakePaneOnTrigger: false,
    })!;

    // 1. Clean repo -> MUST stay quiet and MUST NOT execute `patrol.command`
    const cleanRun = await daemon.patrolEngine.runPatrol(ws.id, patrol.id);
    expect(cleanRun.outcome).toBe('quiet');
    expect(cleanRun.exitCode).toBe(0);
    expect(existsSync(sentinelFile)).toBe(false);

    // 2. Dirty repo -> triggers with real `git status --porcelain` output, still ignoring `patrol.command`
    writeFileSync(join(repoDir, 'untracked-file.txt'), 'dirty\n', 'utf8');
    const dirtyRun = await daemon.patrolEngine.runPatrol(ws.id, patrol.id);
    expect(dirtyRun.outcome).toBe('triggered');
    expect(dirtyRun.exitCode).toBe(0);
    expect(dirtyRun.outputSnippet).toContain('untracked-file.txt');
    expect(dirtyRun.outputSnippet).not.toContain('FAKE_CMD_OUTPUT');
    expect(existsSync(sentinelFile)).toBe(false);
  });
});

describe('Persistent non-shell Agent pane worktree cwd isolation & safe metadata cleanup', () => {
  it('keeps non-shell persistent Agent panes anchored in repoPath across align, start, restart, auto-restart, and merge cleanup while preserving worktree metadata', async () => {
    const dataDir = makeTempDir('24h-agent-wt-data-');
    const repoDir = initTempGitRepo();
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      restartBackoffBaseMs: 50,
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    // Executable probe script that accepts any adapter CLI flags (`agy` / `claude`) and records its true process.cwd() + worktree env
    const agentProbeScript = join(dataDir, 'agent-probe.cjs');
    const bootLogPath = join(dataDir, 'agent-boots.jsonl');
    writeFileSync(
      agentProbeScript,
      [
        `#!${process.execPath}`,
        "const { appendFileSync } = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        `const bootLogPath = ${JSON.stringify(bootLogPath)};`,
        "appendFileSync(bootLogPath, JSON.stringify({ pid: process.pid, cwd: process.cwd(), wt: process.env.TWENTYFOUR_WORKTREE_PATH, branch: process.env.TWENTYFOUR_BRANCH_NAME, task: process.env.TWENTYFOUR_TASK_ID }) + '\\n', 'utf8');",
        "console.log('AGENT_BOOT_OK:' + process.pid);",
        'let child = null;',
        'process.stdin.resume();',
        "let buf = '';",
        "process.stdin.on('data', (d) => {",
        '  buf += d.toString();',
        "  const lines = buf.split(/[\\r\\n]+/);",
        "  buf = lines.pop() || '';",
        '  for (const line of lines) {',
        "    if (line.startsWith('HOLD_CHILD:')) {",
        "      const dir = line.slice('HOLD_CHILD:'.length);",
        "      child = spawn(process.execPath, ['-e', 'console.log(\"CHILD_READY:\" + process.cwd()); setInterval(() => {}, 1000);'], { cwd: dir, stdio: ['ignore', 'inherit', 'inherit'] });",
        "    } else if (line === 'KILL_CHILD') {",
        '      if (child) { child.kill(); child = null; }',
        "      console.log('CHILD_KILLED');",
        "    } else if (line === 'CRASH_ONCE') {",
        '      process.exit(1);',
        '    }',
        '  }',
        '});',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );
    chmodSync(agentProbeScript, 0o755);

    const ws = daemon.store.createWorkspace({
      name: 'Agent Stable Cwd WS',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: true,
      draftWaitMs: 20_000,
      verifyCommands: [],
      panes: [
        {
          name: 'Dev Agy',
          role: 'dev',
          adapterId: 'agy',
          command: agentProbeScript,
          args: [],
          permissionScope: 'workspace-write',
          autoRestart: true,
          persistent: true,
          order: 0,
        },
        {
          name: 'Review Claude',
          role: 'review',
          adapterId: 'claude',
          command: agentProbeScript,
          args: [],
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: true,
          order: 1,
        },
      ],
    });

    const devAgy = ws.panes[0]!;
    const reviewClaude = ws.panes[1]!;

    const task1 = daemon.store.createTask(ws.id, { title: 'Agent task 1', assignedPaneId: devAgy.id })!;
    const wt1 = await daemon.gitManager.ensureTaskWorktree(ws, task1);

    // 1. Stopped non-shell Agent pane aligned to task worktree keeps cwd === repoDir while binding worktreePath
    daemon.ptyManager.setActiveTask(devAgy.id, task1.id, {
      worktreePath: wt1.worktreePath,
      branchName: wt1.branchName,
    });
    expect(daemon.ptyManager.alignPaneWorktree(devAgy.id, wt1.worktreePath, wt1.branchName)).toBe(true);
    const beforeStart = daemon.ptyManager.getPaneState(devAgy);
    expect(resolve(beforeStart.cwd)).toBe(resolve(repoDir));
    expect(beforeStart.worktreePath).toBe(resolve(wt1.worktreePath));

    // 2. startPane launches the actual process in repoDir while injecting TWENTYFOUR_WORKTREE_PATH / BRANCH_NAME / TASK_ID
    const started = daemon.ptyManager.startPane(ws.id, devAgy.id);
    expect(started.pid).toBeGreaterThan(0);
    expect(resolve(started.cwd)).toBe(resolve(repoDir));
    expect(started.worktreePath).toBe(resolve(wt1.worktreePath));

    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(devAgy.id, 30).cleanLines.join('\n'),
      (text) => text.includes(`AGENT_BOOT_OK:${started.pid}`),
      3_000,
    );
    const readBootEntries = () =>
      readFileSync(bootLogPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              pid: number;
              cwd: string;
              wt: string;
              branch: string;
              task: string;
            },
        );
    const bootPayload = readBootEntries().find((e) => e.pid === started.pid)!;
    expect(bootPayload).toBeDefined();
    expect(realpathSync(bootPayload.cwd)).toBe(realpathSync(repoDir));
    expect(resolve(bootPayload.wt)).toBe(resolve(wt1.worktreePath));
    expect(bootPayload.branch).toBe(wt1.branchName);
    expect(bootPayload.task).toBe(task1.id);

    // 3. restartPane keeps cwd === repoDir and preserves worktreePath binding
    const restarted = daemon.ptyManager.restartPane(ws.id, devAgy.id);
    expect(restarted.pid).toBeGreaterThan(0);
    expect(restarted.pid).not.toBe(started.pid);
    expect(resolve(restarted.cwd)).toBe(resolve(repoDir));
    expect(restarted.worktreePath).toBe(resolve(wt1.worktreePath));
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(devAgy.id, 30).cleanLines.join('\n'),
      (text) => text.includes(`AGENT_BOOT_OK:${restarted.pid}`),
      3_000,
    );
    const restartBoot = readBootEntries().find((e) => e.pid === restarted.pid)!;
    expect(realpathSync(restartBoot.cwd)).toBe(realpathSync(repoDir));
    expect(resolve(restartBoot.wt)).toBe(resolve(wt1.worktreePath));

    // 4. Unexpected exit auto-restart also recovers in repoDir (never into ephemeral task worktree)
    const pidBeforeCrash = restarted.pid!;
    daemon.ptyManager.writeInput(devAgy.id, 'CRASH_ONCE\r', false);
    const autoRecovered = await waitFor(
      () => daemon.ptyManager.getPaneState(devAgy),
      (s) => Boolean(s.pid && s.pid !== pidBeforeCrash && s.status !== 'exited'),
      4_000,
    );
    expect(resolve(autoRecovered.cwd)).toBe(resolve(repoDir));
    expect(autoRecovered.worktreePath).toBe(resolve(wt1.worktreePath));
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(devAgy.id, 30).cleanLines.join('\n'),
      (text) => text.includes(`AGENT_BOOT_OK:${autoRecovered.pid}`),
      3_000,
    );
    const autoBoot = readBootEntries().find((e) => e.pid === autoRecovered.pid)!;
    expect(realpathSync(autoBoot.cwd)).toBe(realpathSync(repoDir));
    expect(resolve(autoBoot.wt)).toBe(resolve(wt1.worktreePath));

    // 5. Historical ephemeral `pane.cwd` saved inside `.24hours/worktrees/...` is sanitized back to repoDir
    const staleClaude = daemon.store.updatePane(ws.id, reviewClaude.id, {
      cwd: wt1.worktreePath,
    })!;
    expect(resolve(daemon.ptyManager.getPaneState(staleClaude).cwd)).toBe(resolve(repoDir));
    daemon.ptyManager.setActiveTask(staleClaude.id, task1.id, {
      worktreePath: wt1.worktreePath,
      branchName: wt1.branchName,
    });
    const claudeStarted = daemon.ptyManager.startPane(ws.id, staleClaude.id);
    expect(resolve(claudeStarted.cwd)).toBe(resolve(repoDir));
    expect(claudeStarted.worktreePath).toBe(resolve(wt1.worktreePath));

    // 6. Merge cleanup (`releaseWorktreeSessions` + `mergeTask --cleanup`) clears ONLY metadata and
    // NEVER stops or kills the running non-shell Agent pane (even while working & draft-protected!)
    daemon.ptyManager.writeInput(devAgy.id, 'drafting in agent', true);
    daemon.ptyManager.reportStatus(ws.id, devAgy.id, 'working', 'hook');
    const livePidBeforeMerge = autoRecovered.pid!;

    writeFileSync(join(wt1.worktreePath, 'agent-feature.txt'), 'done\n', 'utf8');
    git(wt1.worktreePath, ['add', 'agent-feature.txt']);
    git(wt1.worktreePath, ['commit', '-m', 'feat: agent worktree isolation']);
    const headSha1 = git(wt1.worktreePath, ['rev-parse', 'HEAD']);

    const { result: merge1 } = await daemon.gitManager.mergeTask(ws, wt1.task, {
      expectedHeadSha: headSha1,
      strategy: 'ff-only',
      confirmHumanApproval: true,
      cleanupWorktree: true,
    });
    expect(merge1.worktreeCleaned).toBe(true);
    expect(existsSync(wt1.worktreePath)).toBe(false);

    const devAfterMerge = daemon.ptyManager.getPaneState(devAgy);
    expect(devAfterMerge.pid).toBe(livePidBeforeMerge);
    expect(devAfterMerge.status).toBe('working');
    expect(resolve(devAfterMerge.cwd)).toBe(resolve(repoDir));
    expect(devAfterMerge.worktreePath).toBeNull();
    expect(devAfterMerge.activeTaskId).toBeUndefined();

    // 7. On Linux/macOS, if the running Agent pane has a live child subprocess inside a worktree,
    // releaseWorktreeSessions defers cleanup safely without killing the Agent pane; once the child exits, it cleans cleanly.
    if (process.platform === 'linux' || process.platform === 'darwin') {
      const task2 = daemon.store.createTask(ws.id, { title: 'Agent task 2', assignedPaneId: devAgy.id })!;
      const wt2 = await daemon.gitManager.ensureTaskWorktree(ws, task2);
      daemon.ptyManager.alignPaneWorktree(devAgy.id, wt2.worktreePath, wt2.branchName);

      daemon.ptyManager.writeInput(devAgy.id, `\rHOLD_CHILD:${wt2.worktreePath}\r`, false);
      const childReadyBuf = await waitFor(
        () => daemon.ptyManager.getPaneBuffer(devAgy.id, 30).cleanLines.join('\n'),
        (text) => text.includes('CHILD_READY:'),
        3_000,
      );
      expect(childReadyBuf).toContain('CHILD_READY:');

      const deferred = await daemon.ptyManager.releaseWorktreeSessions(ws.id, wt2.worktreePath, repoDir);
      expect(deferred.safeToRemove).toBe(false);
      expect(deferred.warning).toContain(devAgy.id);
      expect(daemon.ptyManager.getPaneState(devAgy).pid).toBe(livePidBeforeMerge);

      daemon.ptyManager.writeInput(devAgy.id, 'KILL_CHILD\r', false);
      await waitFor(
        () => daemon.ptyManager.getPaneBuffer(devAgy.id, 30).cleanLines.join('\n'),
        (text) => text.includes('CHILD_KILLED'),
        3_000,
      );
      // Small beat for OS process table to reap the killed child
      const released = await waitFor(
        () => daemon.ptyManager.releaseWorktreeSessions(ws.id, wt2.worktreePath, repoDir),
        (res) => res.safeToRemove === true,
        3_000,
      );
      expect(released).toEqual({ safeToRemove: true, relocatedPaneIds: [] });
      expect(daemon.ptyManager.getPaneState(devAgy)).toMatchObject({
        pid: livePidBeforeMerge,
        cwd: resolve(repoDir),
        worktreePath: null,
      });
    }
  });
});
