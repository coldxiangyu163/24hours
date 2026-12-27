import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { type RawData } from 'ws';
import {
  API_ROUTES,
  type PaneConfig,
  type CreateHandoffRequest,
  type CreateHandoffResponse,
  type PaneRuntimeState,
  type ReviewVerdict,
  type TaskAttachment,
  type TaskDetailResponse,
  type TransferTaskResponse,
  type WsBoardUpdatedEvent,
  type WsServerEvent,
} from '@24hours/shared';
import { runCli } from '../../cli/src/index.js';
import { execFileCapture } from '../src/execUtil.js';
import { startDaemonServer, type DaemonServerHandle } from '../src/index.js';

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];
const terminal: Omit<PaneConfig, 'id' | 'workspaceId'> = {
  name: 'Dev',
  role: 'dev',
  adapterId: 'shell',
  permissionScope: 'workspace-write',
  autoRestart: false,
  persistent: false,
  order: 0,
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initRepo(repo: string): string {
  mkdirSync(join(repo, 'src'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@24hours.local']);
  git(repo, ['config', 'user.name', '24hours Test']);
  writeFileSync(join(repo, 'README.md'), 'original\n');
  writeFileSync(join(repo, 'src', 'file.txt'), 'attachment contents\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'Initial commit']);
  return repo;
}

async function fixture(withAdvisor = true) {
  const root = mkdtempSync(join(tmpdir(), '24h-transfer-'));
  tempDirs.push(root);
  const daemon = await startDaemonServer({
    port: 0,
    dataDir: join(root, 'data'),
    dbPath: ':memory:',
    enablePatrolScheduler: false,
    enableAutoStartPanes: false,
  });
  handles.push(daemon);
  const source = daemon.store.createWorkspace({
    name: 'Source',
    repoPath: initRepo(join(root, 'source')),
    worktreeBaseDir: '.task-checkouts',
    panes: [terminal],
    maxReviewRounds: 2,
  });
  const target = daemon.store.createWorkspace({
    name: 'Destination',
    repoPath: initRepo(join(root, 'destination')),
    panes: withAdvisor ? [{
      ...terminal,
      name: 'Advisor',
      role: 'advisor',
      command: process.execPath,
      args: ['-e', 'process.stdin.resume()'],
    }] : [],
    maxReviewRounds: 5,
  });
  return { root, daemon, source, target };
}

function move(daemon: DaemonServerHandle, workspaceId: string, taskRef: string, payload: unknown) {
  return fetch(`${daemon.url}${API_ROUTES.taskTransfer(workspaceId, taskRef)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

function assign(daemon: DaemonServerHandle, workspaceId: string, taskRef: string, payload: CreateHandoffRequest) {
  return fetch(`${daemon.url}${API_ROUTES.taskHandoff(workspaceId, taskRef)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

async function deleteViaCli(daemon: DaemonServerHandle, workspaceId: string, taskRef: string) {
  const statuses: number[] = [];
  const exitCode = await runCli(['tasks', 'delete', taskRef, '--yes', '--json', '--workspace', workspaceId, '--url', daemon.url], {
    env: {},
    stdout: () => {},
    stderr: () => {},
    fetchImpl: async (input, init) => {
      const response = await fetch(input, init);
      if (init?.method === 'DELETE') statuses.push(response.status);
      return response;
    },
  });
  return { exitCode, statuses };
}

async function expectConflict(response: Response, reason: string): Promise<void> {
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: {
      code: 'TASK_TRANSFER_HAS_CODE_CHANGES',
      message: expect.any(String),
      details: { reason },
    },
  });
}

async function subscribeToBoard(daemon: DaemonServerHandle, ...workspaceIds: string[]) {
  const ws = new WebSocket(`${daemon.url.replace(/^http/, 'ws')}${API_ROUTES.WS}`);
  const updates: WsBoardUpdatedEvent[] = [];
  ws.on('message', (raw) => {
    const event = JSON.parse(raw.toString()) as WsServerEvent;
    if (event.type === 'board:updated') updates.push(event);
  });
  await once(ws, 'open');
  for (const workspaceId of workspaceIds) {
    ws.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId }));
  }
  const flush = () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const onMessage = (raw: RawData) => {
      const event = JSON.parse(raw.toString()) as WsServerEvent;
      if (event.type !== 'pong') return;
      ws.off('message', onMessage);
      resolve();
    };
    ws.on('message', onMessage);
    ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
    return promise;
  };
  await flush();
  return { updates, flush };
}

function pauseGitGuard(daemon: DaemonServerHandle, checkpoint = 1) {
  let reached = 0;
  const { promise: pause, resolve: resume } = Promise.withResolvers<void>();
  daemon.gitManager.setGitRunner(async (cwd, args, timeoutMs) => {
    if (args[0] === 'rev-list' && args[1] === '--max-count=1') {
      reached += 1;
      if (reached === checkpoint) await pause;
    }
    return execFileCapture('git', args, { cwd, timeoutMs });
  });
  return {
    resume,
    waitFor: (count: number) => vi.waitFor(() => expect(reached).toBe(count), { timeout: 10_000 }),
  };
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  vi.restoreAllMocks();
});

describe('task transfer API', () => {
  it('moves a clean managed task by #N, resets workflow state and broadcasts the durable board changes', async () => {
    const { root, daemon, source, target } = await fixture();
    daemon.store.createTask(target.id, { title: 'Existing destination task' });
    const attachment: TaskAttachment = {
      id: 'att_log', path: join(root, 'log.txt'), name: 'log.txt', kind: 'file',
      mimeType: 'text/plain', sizeBytes: 3, source: 'local',
    };
    writeFileSync(attachment.path, 'log');
    const pane = source.panes[0];
    const task = daemon.store.createTask(source.id, {
      title: 'Fix delivery callback',
      description: 'Preserve the original\nmultiline context.',
      conclusion: 'Prior work finished',
      status: 'done',
      priority: 'urgent',
      source: 'webhook',
      sourceRef: 'external/42',
      labels: ['transport', 'regression'],
      attachments: [attachment],
      assignedPaneId: pane.id,
      maxReviewRounds: 3,
      fingerprint: 'original-fingerprint',
      metadata: { needsHumanReview: true },
    })!;
    const { worktreePath, branchName } = await daemon.gitManager.ensureTaskWorktree(source, task);
    const headSha = git(worktreePath, ['rev-parse', 'HEAD']);
    const now = new Date().toISOString();
    const verdict: ReviewVerdict = {
      round: 2, decision: 'approved', reviewerPaneId: pane.id, headSha, summary: 'Approved', createdAt: now,
    };
    daemon.store.updateTask(source.id, task.id, {
      archived: true,
      reviewRound: 2,
      verifiedSha: headSha,
      reviewedSha: headSha,
      mergedSha: headSha,
      lastReviewVerdict: verdict,
      reviewVerdicts: [verdict],
      lastVerifyResult: { id: 'verify_old', taskId: task.id, headSha, passed: true, steps: [], startedAt: now, finishedAt: now },
    });
    daemon.ptyManager.setActiveTask(pane.id, task.id, { worktreePath, branchName });
    const board = await subscribeToBoard(daemon, source.id, target.id);

    const response = await move(daemon, source.id, `#${task.seq}`, { targetWorkspaceId: target.id });
    expect(response.status).toBe(200);
    const moved = (await response.json()) as TransferTaskResponse;
    expect(moved.deletedSourceTaskId).toBe(task.id);
    expect(moved.handoff).toBeUndefined();
    expect(moved.task).toMatchObject({
      workspaceId: target.id,
      seq: 2,
      title: task.title,
      description: task.description,
      priority: task.priority,
      source: task.source,
      sourceRef: task.sourceRef,
      labels: task.labels,
      attachments: [attachment],
      conclusion: null,
      status: 'inbox',
      archived: false,
      reviewRound: 0,
      maxReviewRounds: target.maxReviewRounds,
    });
    expect(moved.task.id).not.toBe(task.id);
    for (const field of [
      'assignedPaneId', 'branchName', 'worktreePath', 'verifiedSha', 'reviewedSha', 'mergedSha',
      'lastVerifyResult', 'lastReviewVerdict', 'reviewVerdicts', 'fingerprint', 'metadata',
    ] as const) {
      expect(moved.task[field]).toBeUndefined();
    }
    expect(daemon.ptyManager.getPaneState(pane).activeTaskId).toBeUndefined();
    expect(existsSync(worktreePath)).toBe(false);
    expect(git(source.repoPath, ['show-ref', '--verify', '--hash', `refs/heads/${branchName}`])).toBe(headSha);
    expect((await fetch(`${daemon.url}${API_ROUTES.task(source.id, task.id)}`)).status).toBe(404);

    const detail = await fetch(`${daemon.url}${API_ROUTES.task(target.id, '#2')}`);
    expect(detail.status).toBe(200);
    const { events, handoffs } = (await detail.json()) as TaskDetailResponse;
    expect(handoffs).toEqual([]);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'created' }),
      expect.objectContaining({
        type: 'transferred_from',
        workspaceId: target.id,
        taskId: moved.task.id,
        payload: { sourceWorkspaceId: source.id, sourceTaskId: task.id, sourceTaskSeq: task.seq },
      }),
    ]));
    await board.flush();
    expect(board.updates).toMatchObject([
      { workspaceId: source.id, reason: 'task_deleted', taskId: task.id, task: { id: task.id, workspaceId: source.id } },
      { workspaceId: target.id, reason: 'task_created', taskId: moved.task.id, task: moved.task },
    ]);
  });

  it('validates both transfer fields and rejects missing or identical destination workspaces', async () => {
    const { daemon, source, target } = await fixture();
    const task = daemon.store.createTask(source.id, { title: 'Validate transfer' })!;
    for (const payload of [
      [], {}, { targetWorkspaceId: ' ' }, { targetWorkspaceId: 5 },
      { targetWorkspaceId: target.id, dispatchToAdvisor: 'true' },
      { targetWorkspaceId: target.id, dispatchToAdvisor: null },
      { targetWorkspaceId: source.id },
    ]) {
      const response = await move(daemon, source.id, task.id, payload);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    }
    const missing = await move(daemon, source.id, task.id, { targetWorkspaceId: 'missing_workspace' });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: 'WORKSPACE_NOT_FOUND' } });
    expect(daemon.store.getTask(task.id)).toBeDefined();
    expect(daemon.store.listTasks(target.id)).toEqual([]);
  });

  it('transfers to the inbox without dispatching the task description to a plain shell', async () => {
    const { daemon, source, target } = await fixture(false);
    daemon.store.createPane(target.id, { ...terminal, name: 'Advisor', role: 'advisor' });
    const task = daemon.store.createTask(source.id, { title: 'Save text for manual review' })!;
    const result = await move(daemon, source.id, task.id, { targetWorkspaceId: target.id, dispatchToAdvisor: true });
    expect(result.status).toBe(200);
    const moved = await result.json() as TransferTaskResponse;
    expect(moved.task.status).toBe('inbox');
    expect(moved.task.assignedPaneId).toBeUndefined();
    expect(moved.handoff).toBeUndefined();
    expect(daemon.store.countHandoffs(target.id)).toBe(0);
  });

  it.each(['running', 'stopped', 'missing', 'throws'] as const)('moves durably when Advisor dispatch is %s', async (state) => {
    const { root, daemon, source, target } = await fixture(state !== 'missing');
    const advisor = target.panes[0];
    if (state === 'running') daemon.ptyManager.startPane(target.id, advisor.id);
    if (state === 'throws') {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(daemon.orchestrator, 'handoffTask').mockRejectedValue(new Error('Dispatch threw'));
    }
    const attachment: TaskAttachment = {
      id: 'att_repro', path: join(root, 'repro.txt'), name: 'repro.txt', kind: 'file',
    };
    writeFileSync(attachment.path, 'repro');
    const task = daemon.store.createTask(source.id, {
      title: 'Advisor intake', description: 'Investigate failure', attachments: [attachment],
    })!;

    const response = await move(daemon, source.id, task.id, { targetWorkspaceId: target.id, dispatchToAdvisor: true });
    expect(response.status).toBe(200);
    const moved = (await response.json()) as TransferTaskResponse;
    expect(daemon.store.getTask(task.id)).toBeUndefined();
    expect(moved.task).toMatchObject({ status: 'inbox', attachments: [attachment] });
    expect(moved.task.sourceRef).toBeUndefined();
    if (state === 'missing' || state === 'throws') {
      expect(moved.handoff).toBeUndefined();
      expect(moved.task.assignedPaneId).toBeUndefined();
      return;
    }
    expect(moved.task.assignedPaneId).toBe(advisor.id);
    expect(moved.handoff).toMatchObject({
      taskId: moved.task.id, workspaceId: target.id, kind: 'assign', toPaneId: advisor.id, toRole: 'advisor',
      respectDraftShield: true, attachments: [attachment], message: expect.stringContaining(attachment.path),
    });
    if (state === 'stopped') {
      expect(moved.handoff).toMatchObject({ deliveryStatus: 'failed', deliveryError: expect.stringContaining('stopped') });
    } else {
      await vi.waitFor(
        () => expect(daemon.store.getHandoff(moved.handoff!.id)?.deliveryStatus).toBe('delivered'),
        { timeout: 10_000 },
      );
    }
  });

  it.each(['delete', 'transfer'] as const)('cancels a stopped source Advisor assignment on %s', async (action) => {
    const { daemon, source, target } = await fixture();
    const sourceAdvisor = daemon.store.createPane(source.id, { ...target.panes[0], order: 1 })!;
    const kept = daemon.store.createTask(source.id, { title: 'Keep queued' })!;
    const removed = daemon.store.createTask(source.id, { title: 'Remove queued' })!;
    const queue = async (taskId: string, message: string) => {
      const response = await assign(daemon, source.id, taskId, {
        toPaneId: sourceAdvisor.id, kind: 'assign', message, queueIfStopped: true,
      });
      expect(response.status).toBe(200);
      const { handoff } = await response.json() as CreateHandoffResponse;
      expect(handoff.deliveryStatus).toBe('queued');
      return handoff.id;
    };
    const keptId = await queue(kept.id, 'KEEP_QUEUED_ASSIGNMENT');
    const removedId = await queue(removed.id, 'CANCEL_QUEUED_ASSIGNMENT');

    if (action === 'transfer') {
      daemon.ptyManager.startPane(target.id, target.panes[0].id);
      const response = await move(daemon, source.id, removed.id, { targetWorkspaceId: target.id, dispatchToAdvisor: true });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ handoff: { toPaneId: target.panes[0].id, deliveryStatus: 'delivered' } });
    } else {
      const response = await fetch(`${daemon.url}${API_ROUTES.task(source.id, removed.id)}`, { method: 'DELETE' });
      expect(response.status).toBe(200);
    }
    expect(daemon.ptyManager.getPaneState(sourceAdvisor).activeTaskId).toBeUndefined();
    expect(daemon.store.getHandoff(removedId)).toMatchObject({ deliveryStatus: 'cancelled', deliveryError: expect.any(String) });

    daemon.ptyManager.startPane(source.id, sourceAdvisor.id);
    await vi.waitFor(
      () => expect(daemon.ptyManager.getPaneRawScrollback(sourceAdvisor.id)).toContain('KEEP_QUEUED_ASSIGNMENT'),
      { timeout: 10_000 },
    );
    expect(daemon.store.getHandoff(keptId)?.deliveryStatus).toBe('delivered');
    expect(daemon.store.getHandoff(removedId)?.deliveryStatus).toBe('cancelled');
    expect(daemon.ptyManager.getPaneRawScrollback(sourceAdvisor.id)).not.toContain('CANCEL_QUEUED_ASSIGNMENT');
  });

  it.each(['README.md', 'untracked.txt'])('blocks transfer when %s contains uncommitted work', async (filename) => {
    const { daemon, source, target } = await fixture();
    const task = daemon.store.createTask(source.id, { title: 'Dirty worktree' })!;
    const { worktreePath } = await daemon.gitManager.ensureTaskWorktree(source, task);
    git(source.repoPath, ['config', 'status.showUntrackedFiles', 'no']);
    writeFileSync(join(worktreePath, filename), 'uncommitted work\n');

    await expectConflict(await move(daemon, source.id, task.id, { targetWorkspaceId: target.id }), 'dirty');
    expect(daemon.store.getTask(task.id)?.worktreePath).toBe(worktreePath);
    expect(daemon.store.listTasks(target.id)).toEqual([]);
    expect(readFileSync(join(worktreePath, filename), 'utf8')).toBe('uncommitted work\n');
  });

  it.each(['linked worktree', 'branch only'])('blocks ahead commits on a %s', async (association) => {
    const { daemon, source, target } = await fixture();
    const task = daemon.store.createTask(source.id, { title: 'Local commits' })!;
    const { worktreePath, branchName } = await daemon.gitManager.ensureTaskWorktree(source, task);
    git(worktreePath, ['commit', '--allow-empty', '-m', 'Unmerged work']);
    const headSha = git(worktreePath, ['rev-parse', 'HEAD']);
    if (association === 'branch only') {
      git(source.repoPath, ['worktree', 'remove', worktreePath]);
      daemon.store.updateTask(source.id, task.id, { worktreePath: null });
    }

    await expectConflict(await move(daemon, source.id, task.id, { targetWorkspaceId: target.id }), 'ahead');
    expect(daemon.store.getTask(task.id)?.branchName).toBe(branchName);
    expect(daemon.store.listTasks(target.id)).toEqual([]);
    expect(git(source.repoPath, ['show-ref', '--verify', '--hash', `refs/heads/${branchName}`])).toBe(headSha);
  });

  it('blocks transfer with local files in an uninitialized submodule', async () => {
    const { daemon, source, target } = await fixture();
    const head = git(source.repoPath, ['rev-parse', 'HEAD']);
    git(source.repoPath, ['update-index', '--add', '--cacheinfo', `160000,${head},vendor/lib`]);
    git(source.repoPath, ['commit', '-m', 'Track submodule gitlink']);
    const task = daemon.store.createTask(source.id, { title: 'Preserve a local submodule patch' })!;
    const { worktreePath } = await daemon.gitManager.ensureTaskWorktree(source, task);
    const submodule = join(worktreePath, 'vendor', 'lib');
    mkdirSync(submodule, { recursive: true });
    const patch = join(submodule, 'local.patch');
    writeFileSync(patch, 'local changes\n');
    expect(git(worktreePath, ['status', '--porcelain', '--ignore-submodules=none'])).toBe('');

    await expectConflict(await move(daemon, source.id, task.id, { targetWorkspaceId: target.id }), 'dirty');
    expect(daemon.store.getTask(task.id)?.worktreePath).toBe(worktreePath);
    expect(daemon.store.listTasks(target.id)).toEqual([]);
    expect(readFileSync(patch, 'utf8')).toBe('local changes\n');
  });

  it.each(['ahead', 'dirty'] as const)('refuses %s changes made while the PTY guard is in progress', async (reason) => {
    const { daemon, source, target } = await fixture();
    const task = daemon.store.createTask(source.id, { title: 'Checkout changed during occupancy scan' })!;
    const { worktreePath, branchName } = await daemon.gitManager.ensureTaskWorktree(source, task);
    const scanEntered = Promise.withResolvers<void>();
    const finishScan = Promise.withResolvers<void>();
    vi.spyOn(daemon.ptyManager, 'findOccupiedWorktree').mockImplementationOnce(async () => {
      scanEntered.resolve();
      await finishScan.promise;
      return undefined;
    });

    const inFlight = move(daemon, source.id, task.id, { targetWorkspaceId: target.id });
    let headSha = '';
    const changedFile = join(worktreePath, 'README.md');
    try {
      await scanEntered.promise;
      if (reason === 'ahead') {
        git(worktreePath, ['commit', '--allow-empty', '-m', 'Concurrent external work']);
        headSha = git(worktreePath, ['rev-parse', 'HEAD']);
      } else {
        writeFileSync(changedFile, 'Concurrent external work\n');
      }
    } finally {
      finishScan.resolve();
    }

    await expectConflict(await inFlight, reason);
    expect(daemon.store.getTask(task.id)).toMatchObject({ worktreePath, branchName });
    expect(daemon.store.listTasks(target.id)).toEqual([]);
    if (reason === 'ahead') expect(git(worktreePath, ['rev-parse', 'HEAD'])).toBe(headSha);
    else expect(readFileSync(changedFile, 'utf8')).toBe('Concurrent external work\n');
  });

  it('keeps the source association when an external commit lands during the final Git check', async () => {
    const { daemon, source, target } = await fixture();
    const task = daemon.store.createTask(source.id, { title: 'Checkout changed during final check' })!;
    const { worktreePath, branchName } = await daemon.gitManager.ensureTaskWorktree(source, task);
    let ancestryChecks = 0;
    daemon.gitManager.setGitRunner(async (cwd, args, timeoutMs) => {
      const result = await execFileCapture('git', args, { cwd, timeoutMs });
      if (args[0] === 'rev-list' && args[1] === '--max-count=1' && ++ancestryChecks === 2) {
        git(worktreePath, ['commit', '--allow-empty', '-m', 'Commit during final Git check']);
      }
      return result;
    });

    await expectConflict(await move(daemon, source.id, task.id, { targetWorkspaceId: target.id }), 'unverifiable');
    expect(daemon.store.getTask(task.id)).toMatchObject({ worktreePath, branchName });
    expect(daemon.store.listTasks(target.id)).toEqual([]);
    expect(git(worktreePath, ['log', '-1', '--format=%s'])).toBe('Commit during final Git check');
  });

  it.each([
    { action: 'start', checkpoint: 2, removalStarted: false },
    { action: 'restart', checkpoint: 3, removalStarted: true },
    { action: 'start', checkpoint: 4, removalStarted: true },
  ] as const)('protects a worktree when a pane uses $action during Git check $checkpoint', async ({ action, checkpoint, removalStarted }) => {
    const { daemon, source, target } = await fixture();
    const task = daemon.store.createTask(source.id, { title: 'Pane launch during Git inspection' })!;
    const { worktreePath } = await daemon.gitManager.ensureTaskWorktree(source, task);
    const cwd = join(worktreePath, 'src');
    const pane = daemon.store.createPane(target.id, {
      ...terminal, cwd, command: process.execPath,
      args: ['-e', 'process.stdout.write("WORKTREE_PANE_READY"); process.stdin.resume()'],
    })!;
    const guard = pauseGitGuard(daemon, checkpoint);
    const transfer = move(daemon, source.id, task.id, { targetWorkspaceId: target.id });
    let runtime: PaneRuntimeState;
    try {
      await guard.waitFor(checkpoint);
      expect(Boolean(daemon.store.getTask(task.id))).toBe(!removalStarted);
      const route = action === 'start' ? API_ROUTES.paneStart : API_ROUTES.paneRestart;
      const response = await fetch(`${daemon.url}${route(target.id, pane.id)}`, { method: 'POST' });
      expect(response.status).toBe(200);
      ({ runtime } = await response.json() as { runtime: PaneRuntimeState });
      expect(runtime.pid).toBeGreaterThan(0);
      await vi.waitFor(
        () => expect(daemon.ptyManager.getPaneRawScrollback(pane.id)).toContain('WORKTREE_PANE_READY'),
        { timeout: 10_000 },
      );
    } finally {
      guard.resume();
    }

    const response = await transfer;
    if (removalStarted) {
      expect(response.status).toBe(200);
      expect(daemon.store.getTask(task.id)).toBeUndefined();
      expect(daemon.store.listTasks(target.id)).toMatchObject([{ title: task.title }]);
    } else {
      await expectConflict(response, 'in_use');
      expect(daemon.store.getTask(task.id)?.worktreePath).toBe(worktreePath);
      expect(daemon.store.listTasks(target.id)).toEqual([]);
    }
    expect(existsSync(cwd)).toBe(true);
    expect(daemon.ptyManager.getPaneState(pane).pid).toBe(runtime.pid);
    if (process.platform === 'linux') {
      expect(readlinkSync(`/proc/${runtime.pid}/cwd`)).toBe(realpathSync.native(cwd));
    }
  });

  it.runIf(process.platform === 'linux' || process.platform === 'darwin')('resamples again when another pane starts during the retry', async () => {
    const { daemon, source, target } = await fixture();
    const task = daemon.store.createTask(source.id, { title: 'Repeated pane launches' })!;
    const { worktreePath } = await daemon.gitManager.ensureTaskWorktree(source, task);
    const outside = target.panes[0];
    const inside = daemon.store.createPane(target.id, { ...terminal, cwd: worktreePath })!;
    const probe = daemon.ptyManager.findOccupiedWorktree.bind(daemon.ptyManager);
    let checks = 0;
    vi.spyOn(daemon.ptyManager, 'findOccupiedWorktree').mockImplementation(async (paths, startedAfter) => {
      const occupied = await probe(paths, startedAfter);
      checks += 1;
      if (checks === 2) {
        expect(occupied).toBeUndefined();
        daemon.ptyManager.startPane(target.id, inside.id);
      }
      return occupied;
    });

    const guard = pauseGitGuard(daemon, 2);
    const transfer = move(daemon, source.id, task.id, { targetWorkspaceId: target.id });
    try {
      await guard.waitFor(2);
      daemon.ptyManager.startPane(target.id, outside.id);
    } finally {
      guard.resume();
    }
    await expectConflict(await transfer, 'in_use');
    expect(checks).toBeGreaterThanOrEqual(3);
    expect(daemon.store.getTask(task.id)?.worktreePath).toBe(worktreePath);
    expect(daemon.store.listTasks(target.id)).toEqual([]);
  });

  it('fails closed for a missing default branch, a missing task branch and a foreign checkout', async () => {
    const { daemon, source, target } = await fixture();
    git(source.repoPath, ['branch', 'topic']);
    const task = daemon.store.createTask(source.id, { title: 'Unverifiable branch', branchName: 'topic' })!;
    const transfer = () => move(daemon, source.id, task.id, { targetWorkspaceId: target.id });
    daemon.store.updateWorkspace(source.id, { defaultBranch: 'gone' });
    await expectConflict(await transfer(), 'unverifiable');
    daemon.store.updateWorkspace(source.id, { defaultBranch: 'main' });
    daemon.store.updateTask(source.id, task.id, { branchName: 'gone' });
    await expectConflict(await transfer(), 'unverifiable');
    daemon.store.updateTask(source.id, task.id, { branchName: null, worktreePath: target.repoPath });
    await expectConflict(await transfer(), 'unverifiable');
    expect(daemon.store.getTask(task.id)).toBeDefined();
    expect(daemon.store.listTasks(target.id)).toEqual([]);
    expect(existsSync(join(target.repoPath, 'README.md'))).toBe(true);
  });

  it('blocks a running PTY in a nested checkout directory even from a different workspace', async () => {
    const { daemon, source, target } = await fixture();
    const task = daemon.store.createTask(source.id, { title: 'Occupied checkout' })!;
    const { worktreePath, branchName } = await daemon.gitManager.ensureTaskWorktree(source, task);
    const pane = daemon.store.createPane(target.id, { ...terminal, cwd: join(worktreePath, 'src') })!;
    expect(daemon.ptyManager.startPane(target.id, pane.id).pid).toBeGreaterThan(0);

    // A branch-only association still has to guard any checkout of the task branch.
    daemon.store.updateTask(source.id, task.id, { worktreePath: null });
    await expectConflict(await move(daemon, source.id, task.id, { targetWorkspaceId: target.id }), 'in_use');
    expect(daemon.ptyManager.getPaneState(pane).pid).toBeGreaterThan(0);
    expect(daemon.store.getTask(task.id)?.branchName).toBe(branchName);
    expect(daemon.store.listTasks(target.id)).toEqual([]);
    expect(existsSync(worktreePath)).toBe(true);
  });

  it.runIf(process.platform === 'linux' || process.platform === 'darwin')('blocks a PTY child process inside the worktree when its parent is elsewhere', async () => {
    const { daemon, source, target } = await fixture();
    const task = daemon.store.createTask(source.id, { title: 'Child process in checkout' })!;
    const { worktreePath } = await daemon.gitManager.ensureTaskWorktree(source, task);
    const child = 'process.stdout.write("CHILD_READY"); process.stdin.resume();';
    const parent = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], {
      cwd: process.argv[1], stdio: ['pipe', 'inherit', 'inherit'],
    }); process.stdin.resume();`;
    const pane = daemon.store.createPane(target.id, {
      ...terminal,
      command: process.execPath,
      args: ['-e', parent, join(worktreePath, 'src')],
      cwd: target.repoPath,
    })!;
    expect(daemon.ptyManager.startPane(target.id, pane.id).pid).toBeGreaterThan(0);
    await vi.waitFor(
      () => expect(daemon.ptyManager.getPaneRawScrollback(pane.id)).toContain('CHILD_READY'),
      { timeout: 10_000 },
    );

    await expectConflict(await move(daemon, source.id, task.id, { targetWorkspaceId: target.id }), 'in_use');
    expect(daemon.store.getTask(task.id)).toBeDefined();
    expect(daemon.store.listTasks(target.id)).toEqual([]);
    expect(existsSync(worktreePath)).toBe(true);
  });

  it('retains a clean checkout that contains a preserved attachment reached through an alias', async () => {
    const { root, daemon, source, target } = await fixture();
    const task = daemon.store.createTask(source.id, { title: 'Worktree attachment' })!;
    const { worktreePath } = await daemon.gitManager.ensureTaskWorktree(source, task);
    const alias = join(root, 'checkout-alias');
    symlinkSync(worktreePath, alias, 'junction');
    const attachment: TaskAttachment = { id: 'att_src', path: join(alias, 'src', 'file.txt'), name: 'file.txt', kind: 'file' };
    daemon.store.updateTask(source.id, task.id, { attachments: [attachment] });

    const response = await move(daemon, source.id, task.id, { targetWorkspaceId: target.id });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ task: { attachments: [attachment] } });
    expect(readFileSync(attachment.path, 'utf8')).toBe('attachment contents\n');
    expect(daemon.store.getTask(task.id)).toBeUndefined();
  });

  it.each(['checkout', 'linked Git directory'])('preserves a queued handoff attachment in the %s', async (location) => {
    const { daemon, source, target } = await fixture();
    git(source.repoPath, ['config', 'core.logAllRefUpdates', 'true']);
    const task = daemon.store.createTask(source.id, { title: 'Transfer the source task' })!;
    const { worktreePath } = await daemon.gitManager.ensureTaskWorktree(source, task);
    const path = location === 'checkout' ? join(worktreePath, 'src', 'file.txt')
      : join(git(worktreePath, ['rev-parse', '--absolute-git-dir']), 'logs', 'HEAD');
    const initialContents = readFileSync(path, 'utf8');
    const attachment: TaskAttachment = { id: 'att_handoff', path, name: 'Evidence', kind: 'file' };
    const otherTask = daemon.store.createTask(target.id, { title: 'Keep handoff evidence' })!;
    const response = await assign(daemon, target.id, otherTask.id, {
      toPaneId: target.panes[0].id, kind: 'assign', message: 'See attachment',
      attachments: [attachment], queueIfStopped: true,
    });
    expect(response.status).toBe(200);
    const { handoff } = await response.json() as CreateHandoffResponse;
    expect(handoff).toMatchObject({ deliveryStatus: 'queued', attachments: [attachment] });

    expect((await move(daemon, source.id, task.id, { targetWorkspaceId: target.id })).status).toBe(200);
    expect(daemon.store.getTask(task.id)).toBeUndefined();
    expect(daemon.store.getHandoff(handoff.id)).toMatchObject({ deliveryStatus: 'queued', attachments: [attachment] });
    expect(existsSync(worktreePath)).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(initialContents);
  });

  it('transfers a clean task while retaining ignored files in its checkout', async () => {
    const { daemon, source, target } = await fixture();
    writeFileSync(join(source.repoPath, '.git', 'info', 'exclude'), 'notes.local\n');
    const task = daemon.store.createTask(source.id, { title: 'Keep local notes' })!;
    const { worktreePath } = await daemon.gitManager.ensureTaskWorktree(source, task);
    const note = join(worktreePath, 'notes.local');
    writeFileSync(note, 'local work\n');

    const response = await move(daemon, source.id, task.id, { targetWorkspaceId: target.id });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ task: { title: task.title, workspaceId: target.id } });
    expect(readFileSync(note, 'utf8')).toBe('local work\n');
    expect(daemon.store.getTask(task.id)).toBeUndefined();
  });

  it('preserves an ignored file written during the cleanup Git recheck', async () => {
    const { daemon, source, target } = await fixture();
    writeFileSync(join(source.repoPath, '.git', 'info', 'exclude'), 'notes.local\n');
    const task = daemon.store.createTask(source.id, { title: 'Retain newly written notes' })!;
    const { worktreePath } = await daemon.gitManager.ensureTaskWorktree(source, task);
    const guard = pauseGitGuard(daemon, 3);
    const note = join(worktreePath, 'notes.local');
    const transfer = move(daemon, source.id, task.id, { targetWorkspaceId: target.id });
    try {
      await guard.waitFor(3);
      expect(daemon.store.getTask(task.id)).toBeUndefined();
      writeFileSync(note, 'notes written during cleanup\n');
    } finally {
      guard.resume();
    }
    expect((await transfer).status).toBe(200);
    expect(daemon.store.listTasks(target.id)).toMatchObject([{ title: task.title }]);
    expect(readFileSync(note, 'utf8')).toBe('notes written during cleanup\n');
  });

  it('retains a registered checkout that is not owned by the task', async () => {
    const { root, daemon, source, target } = await fixture();
    const customCheckout = join(root, 'existing-checkout');
    git(source.repoPath, ['worktree', 'add', '-b', 'manual-checkout', customCheckout, 'main']);
    const task = daemon.store.createTask(source.id, { title: 'Use existing checkout', branchName: 'manual-checkout' })!;
    daemon.store.updateTask(source.id, task.id, { worktreePath: customCheckout });

    const response = await move(daemon, source.id, task.id, { targetWorkspaceId: target.id });
    expect(response.status).toBe(200);
    expect(existsSync(customCheckout)).toBe(true);
    expect(existsSync(join(source.repoPath, 'README.md'))).toBe(true);
  });

  it('retains a locked worktree and its branch when non-force cleanup fails after the move', async () => {
    const { daemon, source, target } = await fixture();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const task = daemon.store.createTask(source.id, { title: 'Locked worktree' })!;
    const { worktreePath, branchName } = await daemon.gitManager.ensureTaskWorktree(source, task);
    git(source.repoPath, ['worktree', 'lock', worktreePath]);

    const response = await move(daemon, source.id, task.id, { targetWorkspaceId: target.id });
    expect(response.status).toBe(200);
    expect(daemon.store.getTask(task.id)).toBeUndefined();
    expect(daemon.store.listTasks(target.id)).toHaveLength(1);
    expect(existsSync(worktreePath)).toBe(true);
    expect(git(source.repoPath, ['branch', '--list', branchName])).toContain(branchName);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('Worktree cleanup'), expect.any(Error));
  });

  it('rolls back destination creation and its audit when source deletion fails', async () => {
    const { daemon, source, target } = await fixture();
    const task = daemon.store.createTask(source.id, { title: 'Rollback transfer' })!;
    const { worktreePath } = await daemon.gitManager.ensureTaskWorktree(source, task);
    daemon.database.db.exec(`CREATE TRIGGER reject_task_delete BEFORE DELETE ON tasks
      BEGIN SELECT RAISE(ABORT, 'cannot delete source'); END`);
    const board = await subscribeToBoard(daemon, source.id, target.id);

    const response = await move(daemon, source.id, task.id, { targetWorkspaceId: target.id });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: { message: 'cannot delete source' } });
    expect(daemon.store.getTask(task.id)?.worktreePath).toBe(worktreePath);
    expect(daemon.store.listTasks(target.id)).toEqual([]);
    expect(daemon.database.db.prepare('SELECT * FROM task_events WHERE workspace_id = ?').all(target.id)).toEqual([]);
    expect(existsSync(worktreePath)).toBe(true);
    await board.flush();
    expect(board.updates).toEqual([]);
  });

  it('rejects overlapping transfers and handoffs, and moves fields edited during the guard', async () => {
    const { daemon, source, target } = await fixture();
    git(source.repoPath, ['branch', 'feature']);
    const task = daemon.store.createTask(source.id, { title: 'Initial title', branchName: 'feature' })!;
    const gitGuard = pauseGitGuard(daemon);
    const first = move(daemon, source.id, `#${task.seq}`, { targetWorkspaceId: target.id });
    try {
      await gitGuard.waitFor(1);
      await expectConflict(await move(daemon, source.id, task.id, { targetWorkspaceId: target.id }), 'in_use');
      await expectConflict(await assign(daemon, source.id, `#${task.seq}`, {
        toPaneId: source.panes[0].id, kind: 'assign', message: 'Concurrent assignment',
      }), 'in_use');
      daemon.store.updateTask(source.id, task.id, { title: 'Latest title', description: 'Latest description' });
    } finally {
      gitGuard.resume();
    }
    expect((await first).status).toBe(200);
    expect((await move(daemon, source.id, `#${task.seq}`, { targetWorkspaceId: target.id })).status).toBe(404);
    expect(daemon.store.listTasks(target.id)).toMatchObject([{ title: 'Latest title', description: 'Latest description' }]);
    expect(daemon.store.getTask(task.id)).toBeUndefined();
  });

  it('blocks transfer and deletion while a handoff is provisioning its worktree', async () => {
    const { daemon, source, target } = await fixture();
    const task = daemon.store.createTask(source.id, { title: 'Assign with worktree' })!;
    const provisioning = Promise.withResolvers<void>();
    const finishAdd = Promise.withResolvers<void>();
    daemon.gitManager.setGitRunner(async (cwd, args, timeoutMs) => {
      const result = await execFileCapture('git', args, { cwd, timeoutMs });
      if (args[0] === 'worktree' && args[1] === 'add') {
        provisioning.resolve();
        await finishAdd.promise;
      }
      return result;
    });

    const assigning = assign(daemon, source.id, task.id, {
      toPaneId: source.panes[0].id, kind: 'assign', message: 'Please work on this', queueIfStopped: true,
    });
    try {
      await provisioning.promise;
      const beforeTransfer = daemon.store.getTask(task.id);
      expect(beforeTransfer?.worktreePath).toBeUndefined();
      await expectConflict(await move(daemon, source.id, `#${task.seq}`, { targetWorkspaceId: target.id }), 'in_use');
      await expectConflict(await fetch(`${daemon.url}${API_ROUTES.task(source.id, task.id)}`, { method: 'DELETE' }), 'in_use');
    } finally {
      finishAdd.resolve();
    }

    const response = await assigning;
    expect(response.status).toBe(200);
    const { task: assigned, handoff } = await response.json() as CreateHandoffResponse;
    expect(handoff.deliveryStatus).toBe('queued');
    expect(assigned.worktreePath && existsSync(assigned.worktreePath)).toBe(true);
    expect(daemon.store.getTask(task.id)?.worktreePath).toBe(assigned.worktreePath);
    expect(daemon.store.listTasks(target.id)).toEqual([]);
  });

  it('aborts when the task checkout association changes during the guard', async () => {
    const { daemon, source, target } = await fixture();
    git(source.repoPath, ['branch', 'feature']);
    const task = daemon.store.createTask(source.id, { title: 'Changing branch', branchName: 'feature' })!;
    const gitGuard = pauseGitGuard(daemon);
    const inFlight = move(daemon, source.id, task.id, { targetWorkspaceId: target.id });
    try {
      await gitGuard.waitFor(1);
      daemon.store.updateTask(source.id, task.id, { branchName: 'main' });
    } finally {
      gitGuard.resume();
    }
    await expectConflict(await inFlight, 'unverifiable');
    expect(daemon.store.getTask(task.id)?.branchName).toBe('main');
    expect(daemon.store.listTasks(target.id)).toEqual([]);
  });

  it('does not transfer a different row when the original #N is deleted during the guard', async () => {
    const { daemon, source, target } = await fixture();
    git(source.repoPath, ['branch', 'feature']);
    const task = daemon.store.createTask(source.id, { title: 'Original task', branchName: 'feature' })!;
    const gitGuard = pauseGitGuard(daemon);
    const inFlight = move(daemon, source.id, `#${task.seq}`, { targetWorkspaceId: target.id });
    try {
      await gitGuard.waitFor(1);
      expect(daemon.store.deleteTask(source.id, task.id)).toBe(true);
      const replacement = daemon.store.createTask(source.id, { title: 'Replacement task' })!;
      expect(replacement.seq).toBe(task.seq! + 1);
    } finally {
      gitGuard.resume();
    }
    const response = await inFlight;
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: 'TASK_NOT_FOUND' } });
    expect(daemon.store.listTasks(source.id)).toMatchObject([{ title: 'Replacement task' }]);
    expect(daemon.store.listTasks(target.id)).toEqual([]);
  });

  it.each(['delete', 'transfer'] as const)('treats stale #N retries as 404 after %s of the highest number', async (action) => {
    const { daemon, source, target } = await fixture();
    daemon.store.createTask(source.id, { title: 'Earlier task' });
    const removed = daemon.store.createTask(source.id, { title: 'Highest task' })!;
    const taskRef = `#${removed.seq}`;
    if (action === 'delete') {
      expect(await deleteViaCli(daemon, source.id, taskRef)).toEqual({ exitCode: 0, statuses: [200] });
    } else {
      expect((await move(daemon, source.id, taskRef, { targetWorkspaceId: target.id })).status).toBe(200);
    }

    const replacement = daemon.store.createTask(source.id, { title: 'New highest task' })!;
    expect(replacement.seq).toBe(removed.seq! + 1);
    const retry = await move(daemon, source.id, taskRef, { targetWorkspaceId: target.id });
    expect(retry.status).toBe(404);
    expect(await retry.json()).toMatchObject({ error: { code: 'TASK_NOT_FOUND' } });
    expect(await deleteViaCli(daemon, source.id, taskRef)).toEqual({ exitCode: 1, statuses: [404] });
    expect(daemon.store.getTask(replacement.id)).toMatchObject({ title: replacement.title, workspaceId: source.id });
  });

  it.each(['delete', 'transfer'] as const)('rejects stale task sends through REST and CLI after %s', async (action) => {
    const { daemon, source, target } = await fixture();
    const advisor = daemon.store.createPane(source.id, { ...target.panes[0], order: 1 })!;
    const task = daemon.store.createTask(source.id, { title: 'Former source task' })!;
    const taskRef = `#${task.seq}`;
    if (action === 'delete') {
      expect(await deleteViaCli(daemon, source.id, taskRef)).toEqual({ exitCode: 0, statuses: [200] });
    } else {
      expect((await move(daemon, source.id, taskRef, { targetWorkspaceId: target.id })).status).toBe(200);
    }

    const url = `${daemon.url}${API_ROUTES.paneSend(source.id, advisor.id)}`;
    const send = (taskId: string, text: string) => fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId, text, queueIfStopped: true }),
    });
    for (const ref of [task.id, taskRef]) {
      const response = await send(ref, 'STALE_REST_SEND');
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: 'TASK_NOT_FOUND' } });
    }

    const errors: string[] = [];
    const exitCode = await runCli(['send', 'advisor', 'STALE_CLI_SEND', '--task', taskRef, '--queue'], {
      env: { TWENTYFOUR_API_URL: daemon.url, TWENTYFOUR_WORKSPACE_ID: source.id },
      stdout: () => {}, stderr: (line) => errors.push(line),
    });
    expect(exitCode).toBe(1);
    expect(errors.join('\n')).toContain(`Task ${taskRef} not found`);
    expect(daemon.store.listHandoffs(source.id)).toEqual([]);

    const current = daemon.store.createTask(source.id, { title: 'Current source task' })!;
    const queued = await send(`#${current.seq}`, 'CURRENT_TASK_SEND');
    expect(queued.status).toBe(200);
    expect(await queued.json()).toMatchObject({ handoff: { taskId: current.id, deliveryStatus: 'queued' } });
    daemon.ptyManager.startPane(source.id, advisor.id);
    await vi.waitFor(
      () => expect(daemon.ptyManager.getPaneRawScrollback(advisor.id)).toContain('CURRENT_TASK_SEND'),
      { timeout: 10_000 },
    );
    expect(daemon.ptyManager.getPaneRawScrollback(advisor.id)).not.toMatch(/STALE_(REST|CLI)_SEND/);
  });

  it('deletes by #N, broadcasts the resolved ID once, and returns 404 for a missing task', async () => {
    const { daemon, source } = await fixture();
    const task = daemon.store.createTask(source.id, { title: 'Delete by number' })!;
    const pane = source.panes[0];
    daemon.ptyManager.setActiveTask(pane.id, task.id);
    const board = await subscribeToBoard(daemon, source.id);
    const url = `${daemon.url}${API_ROUTES.task(source.id, `#${task.seq}`)}`;

    const response = await fetch(url, { method: 'DELETE' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: true });
    expect(daemon.ptyManager.getPaneState(pane).activeTaskId).toBeUndefined();
    const absent = await fetch(url, { method: 'DELETE' });
    expect(absent.status).toBe(404);
    expect(await absent.json()).toMatchObject({ error: { code: 'TASK_NOT_FOUND' } });
    await board.flush();
    expect(board.updates).toMatchObject([
      { workspaceId: source.id, reason: 'task_deleted', taskId: task.id, task: { id: task.id, seq: task.seq } },
    ]);
    expect(daemon.store.getTask(task.id)).toBeUndefined();
  });
});
