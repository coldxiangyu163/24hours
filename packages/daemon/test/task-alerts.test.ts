import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { type RawData } from 'ws';
import {
  API_ROUTES,
  getPatrolStarterPreset,
  type Alert,
  type AlertKind,
  type MergePreviewResponse,
  type MergeStrategy,
  type MergeTaskResponse,
  type HandoffKind,
  type HandoffEvent,
  type WorkspacesAttentionResponse,
  type WorkspaceSnapshotResponse,
  type TaskDetailResponse,
  type PaneConfig,
  type RecordReviewRequest,
  type ScheduleExternalPrReviewResponse,
  type RecordReviewResponse,
  type ReviewMode,
  type SyncExternalPrStatusResponse,
  type Task,
  type TaskResponse,
  type TaskStatus,
  type UpdateTaskRequest,
  type WsServerEvent,
} from '@24hours/shared';
import { startDaemonServer, type DaemonServerHandle } from '../src/index.js';
import * as execUtil from '../src/execUtil.js';

const daemons: DaemonServerHandle[] = [];
const tempDirs: string[] = [];
const paneDefaults = {
  adapterId: 'shell', autoRestart: false, persistent: false,
} as const;

async function streamTaskMutation<T>(
  daemon: DaemonServerHandle,
  path: string,
  method: 'PATCH' | 'POST',
  payload: object,
  beforeBody: () => Promise<void>,
): Promise<{ status: number | undefined; body: T }> {
  const routeRead = Promise.withResolvers<void>();
  const resolveTask = daemon.store.resolveTask.bind(daemon.store);
  const spy = vi.spyOn(daemon.store, 'resolveTask').mockImplementationOnce((...args) => {
    const task = resolveTask(...args);
    routeRead.resolve();
    return task;
  });
  const json = JSON.stringify(payload);
  const pending = request(`${daemon.url}${path}`, {
    method, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json) },
  });
  const response = once(pending, 'response') as Promise<[IncomingMessage]>;
  void response.catch(() => {});
  try {
    pending.flushHeaders();
    await routeRead.promise;
    await beforeBody();
    pending.end(json);
    const [completed] = await response;
    completed.setEncoding('utf8');
    let body = '';
    for await (const chunk of completed) body += chunk;
    return { status: completed.statusCode, body: JSON.parse(body) as T };
  } finally {
    pending.destroy();
    spy.mockRestore();
  }
}

function failAcknowledgement(daemon: DaemonServerHandle): () => void {
  daemon.database.db.exec(`
    CREATE TEMP TRIGGER fail_alert_ack BEFORE UPDATE OF acknowledged ON alerts
    WHEN OLD.acknowledged = 0 AND NEW.acknowledged = 1
    BEGIN SELECT RAISE(ABORT, 'injected alert acknowledgement failure'); END
  `);
  return () => daemon.database.db.exec('DROP TRIGGER fail_alert_ack');
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initRepo(repo: string): string {
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', '24hours Test']);
  git(repo, ['config', 'user.email', 'test@24hours.local']);
  git(repo, ['commit', '--allow-empty', '-m', 'Initial commit']);
  return git(repo, ['rev-parse', 'HEAD']);
}

async function subscribe(daemon: DaemonServerHandle, workspaceId: string) {
  const socket = new WebSocket(`${daemon.url.replace(/^http/, 'ws')}${API_ROUTES.WS}`);
  const events: WsServerEvent[] = [];
  socket.on('message', (raw) => events.push(JSON.parse(raw.toString()) as WsServerEvent));
  await once(socket, 'open');
  socket.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId }));
  const flush = () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const onMessage = (raw: RawData) => {
      if ((JSON.parse(raw.toString()) as WsServerEvent).type !== 'pong') return;
      socket.off('message', onMessage);
      resolve();
    };
    socket.on('message', onMessage);
    socket.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
    return promise;
  };
  await flush();
  return {
    events,
    flush,
    updates: () => events.filter((event) => event.type === 'alert:updated'),
  };
}

async function fixture(reviewMode: ReviewMode = 'advisor_synthesizes', withAdvisor = true) {
  const root = mkdtempSync(join(tmpdir(), '24h-task-alerts-'));
  tempDirs.push(root);
  const sourceDir = join(root, 'source');
  const targetDir = join(root, 'target');
  mkdirSync(sourceDir);
  mkdirSync(targetDir);
  const daemon = await startDaemonServer({
    host: '127.0.0.1', port: 0, dbPath: ':memory:', dataDir: join(root, 'data'),
    authToken: '', enableAutoStartPanes: false, enablePatrolScheduler: false,
  });
  daemons.push(daemon);
  const { store } = daemon;
  const workspace = store.createWorkspace({
    name: 'Source', repoPath: sourceDir, worktreeEnabled: false, maxReviewRounds: 3, reviewMode,
    panes: [
      { ...paneDefaults, name: 'Dev', role: 'dev', permissionScope: 'workspace-write', order: 0 },
      { ...paneDefaults, name: 'Review A', role: 'review', permissionScope: 'read-only', order: 1 },
      { ...paneDefaults, name: 'Review B', role: 'review', permissionScope: 'read-only', order: 2 },
      ...(withAdvisor ? [{
        ...paneDefaults, name: 'Advisor', role: 'advisor', permissionScope: 'read-only', order: 3,
      } as const] : []),
    ],
  });
  const target = store.createWorkspace({ name: 'Target', repoPath: targetDir, panes: [] });
  const [dev, reviewA, reviewB, advisor] = workspace.panes;
  const ws = await subscribe(daemon, workspace.id);
  const task = (status: TaskStatus, metadata?: Task['metadata']) =>
    store.createTask(workspace.id, { title: `${status} task`, status, metadata })!;
  const alert = (task: Task, kind: AlertKind) => store.createAlert({
    workspaceId: task.workspaceId, taskId: task.id, kind, severity: 'info', title: kind, message: '',
  });
  const send = (path: string, method: string, body: object) => fetch(`${daemon.url}${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const mutate = async (path: string, method: string, body: object): Promise<Task> => {
    const response = await send(path, method, body);
    expect(response.status).toBe(200);
    return ((await response.json()) as TaskResponse).task;
  };
  const patch = (task: Task, body: UpdateTaskRequest) =>
    mutate(API_ROUTES.task(workspace.id, task.id), 'PATCH', body);
  const review = (task: Task, pane: PaneConfig, decision: RecordReviewRequest['decision']) =>
    mutate(API_ROUTES.taskReview(workspace.id, task.id), 'POST', {
      reviewerPaneId: pane.id, decision, summary: decision,
    });
  const handoff = (task: Task, from: PaneConfig, to: PaneConfig, kind: HandoffKind) =>
    mutate(API_ROUTES.taskHandoff(workspace.id, task.id), 'POST', {
      fromPaneId: from.id, toPaneId: to.id, kind, message: kind, queueIfStopped: true,
    });
  const expectAcknowledged = async (updated: Alert[], untouched: Alert[] = []) => {
    await ws.flush();
    const updates = ws.updates();
    expect(updates.map(({ alert }) => alert.id).sort()).toEqual(updated.map(({ id }) => id).sort());
    for (const event of updates) {
      expect(event.workspaceId).toBe(workspace.id);
      expect(event.alert).toMatchObject({ acknowledged: true, acknowledgedAt: expect.any(String) });
      expect(event.alert).toEqual(store.getAlert(event.alert.id));
    }
    for (const original of untouched) expect(store.getAlert(original.id)).toEqual(original);
  };
  return { daemon, workspace, target, dev, reviewA, reviewB, advisor, ws, task, alert, send, patch, review, handoff, expectAcknowledged };
}

afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()!.stop();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const prUrl = 'https://github.com/Owner/Repo/pull/12';
const defaultPrHead = 'abc1234'.padEnd(40, '0');
const prStatusFields = 'state,headRefOid,mergeCommit,closedAt,mergedAt';
const githubTimeout = { exitCode: 1, stdout: '{"state":"CLOSED"}', stderr: 'GitHub request timed out.' };
const success = (stdout = '') => ({ stdout, stderr: '', exitCode: 0 });
const realExecFileCapture = execUtil.execFileCapture;

function prStatus(state: SyncExternalPrStatusResponse['state'], headSha = defaultPrHead, fields: object = {}) {
  return success(JSON.stringify({ state, headRefOid: headSha.padEnd(40, '0'), ...fields }));
}

function mockOpenPr(headSha?: string) {
  let open = prStatus('OPEN', headSha);
  const gh = vi.spyOn(execUtil, 'execFileCapture').mockImplementation(async (file, args, options) => {
    if (file !== 'gh') return realExecFileCapture(file, args, options);
    expect(args).toEqual(['pr', 'view', '12', '--repo', expect.stringMatching(/^owner\/repo$/i), '--json', prStatusFields]);
    return open;
  });
  return { gh, setHead: (sha: string) => { open = prStatus('OPEN', sha); } };
}

describe('external GitHub PR reviews', () => {
  it('deduplicates concurrent requests, routes only to the review squad, and never creates a checkout', async () => {
    const f = await fixture('single');
    const { daemon, workspace, advisor, reviewA, dev, send } = f;
    mockOpenPr();
    initRepo(workspace.repoPath);
    daemon.store.updateWorkspace(workspace.id, { worktreeEnabled: true });
    const ensureWorktree = vi.spyOn(daemon.gitManager, 'ensureTaskWorktree');
    const path = API_ROUTES.externalPrReview(workspace.id);
    const [first, second] = await Promise.all([
      send(path, 'POST', { url: prUrl, headSha: 'ABC1234', title: 'Improve startup' }),
      send(path, 'POST', { url: prUrl.toLowerCase(), headSha: 'abc1234', title: 'Improve startup' }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 201]);
    const a = await first.json() as ScheduleExternalPrReviewResponse;
    const b = await second.json() as ScheduleExternalPrReviewResponse;
    const task = a.task;
    expect(b.task.id).toBe(task.id);
    expect([a.action, b.action].sort()).toEqual(['created', 'existing']);
    expect(task).toMatchObject({
      status: 'review', assignedPaneId: advisor.id,
      metadata: { externalPr: { number: 12, headSha: defaultPrHead, headObservedAt: expect.any(String) } },
    });
    expect(task.prUrl).toBeUndefined();
    expect(task.branchName).toBeUndefined();
    expect(task.worktreePath).toBeUndefined();
    expect(daemon.store.listHandoffs(workspace.id, { taskId: task.id })).toEqual([
      expect.objectContaining({ toPaneId: advisor.id, deliveryStatus: 'queued' }),
    ]);

    const handoffPath = API_ROUTES.taskHandoff(workspace.id, task.id);
    expect((await send(handoffPath, 'POST', { toPaneId: dev.id, kind: 'assign', message: 'Assign' })).status).toBe(409);
    const toReview = await send(handoffPath, 'POST', {
      fromPaneId: advisor.id, toPaneId: reviewA.id, kind: 'review_request', message: 'Review this PR', queueIfStopped: true,
    });
    expect(toReview.status).toBe(200);
    const { handoff } = await toReview.json() as { handoff: { message: string } };
    expect(handoff.message).toContain(`gh pr diff`);
    expect(handoff.message).toContain(`matches ${defaultPrHead}. Pass the full PR HEAD from gh pr view to --sha.`);
    expect((await send(API_ROUTES.taskVerify(workspace.id, task.id), 'POST', {})).status).toBe(409);
    expect(ensureWorktree).not.toHaveBeenCalled();
    expect(git(workspace.repoPath, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).toBe('main');
  });

  it('preserves manual escalation at round zero and clears only unblocked cap alerts', async () => {
    const f = await fixture();
    const manual = f.task('review');
    await f.handoff(manual, f.reviewA, f.advisor, 'advisor_escalation');
    const store = f.daemon.store;
    const original = store.listAlerts(f.workspace.id).find(a => a.kind === 'review_escalated')!;
    const capped = f.task('review', { escalatedToAdvisor: true, reviewCapExceeded: true });
    store.updateTask(f.workspace.id, capped.id, { reviewRound: 3 });
    const auto = f.alert(capped, 'review_escalated');
    const response = await f.send(API_ROUTES.workspace(f.workspace.id), 'PATCH', { maxReviewRounds: 5 });
    expect(response.status).toBe(200);
    expect(store.getTask(manual.id)).toMatchObject({ reviewRound: 0, maxReviewRounds: 5, metadata: { escalatedToAdvisor: true } });
    expect(store.getTask(capped.id)).toMatchObject({ maxReviewRounds: 5, metadata: { escalatedToAdvisor: false, reviewCapExceeded: false } });
    await f.expectAcknowledged([auto], [original]);
  });

  it('binds both reviewers and the contribution draft to the PR HEAD across new commits', async () => {
    const { daemon, workspace, advisor, reviewA, reviewB, send, handoff, alert, expectAcknowledged } = await fixture('single');
    const localHead = initRepo(workspace.repoPath);
    const schedule = (payload: object) => send(API_ROUTES.externalPrReview(workspace.id), 'POST', { url: prUrl, ...payload });
    const head = '1234abc'.padEnd(40, '0');
    const { setHead } = mockOpenPr(head);
    const { task } = await (await schedule({ observedAt: '2000-01-01T00:00:00Z' })).json() as ScheduleExternalPrReviewResponse;
    const review = (pane: PaneConfig, headSha: string | undefined, decision = 'approved', summary = 'Ready') =>
      send(API_ROUTES.taskReview(workspace.id, task.id), 'POST', { reviewerPaneId: pane.id, headSha, decision, summary });
    expect((await review(reviewA, undefined)).status).toBe(400);
    expect((await review(reviewA, head.slice(0, 7))).status).toBe(400);
    const firstVote = await review(reviewA, head);
    const bound = await firstVote.json() as RecordReviewResponse;
    expect(bound).toMatchObject({
      pendingReviewerPaneIds: [reviewB.id], verdict: { headSha: head },
      task: { status: 'review', metadata: { externalPr: { headObservedAt: bound.verdict.createdAt } } },
    });
    expect((await review(advisor, head)).status).toBe(409);
    expect((await review(reviewB, localHead, 'changes_requested')).status).toBe(409);
    const secondVote = await review(reviewB, head, 'changes_requested', 'Restore the removed regression check.');
    expect(await secondVote.json()).toMatchObject({
      pendingReviewerPaneIds: [], task: { status: 'review' }, handoff: { toPaneId: advisor.id },
    });

    await handoff(bound.task, reviewA, advisor, 'advisor_escalation');
    const escalation = daemon.store.listAlerts(workspace.id).find(a => a.kind === 'review_escalated')!;
    expect(escalation).toMatchObject({ acknowledged: false, taskId: task.id });
    const unrelated = alert(bound.task, 'human_input_needed');
    const draft = 'Thanks for the PR. Please restore the regression check.';
    const finalVote = await review(advisor, head, 'changes_requested', draft);
    expect(await finalVote.json()).toMatchObject({
      consensusReached: true, task: { status: 'ready', reviewedSha: head, metadata: { externalPr: { draftReviewComment: draft } } },
    });
    await expectAcknowledged([escalation], [unrelated]);
    const olderObservation = await schedule({ headSha: 'abc1234', observedAt: '2000-01-02T00:00:00Z' });
    expect(await olderObservation.json()).toMatchObject({ action: 'existing', task: { status: 'ready', reviewedSha: head } });
    expect(daemon.store.listAlerts(workspace.id).filter((alert) => alert.kind === 'merge_ready')).toEqual([]);
    daemon.store.createTask(workspace.id, { title: 'Local ready task', status: 'ready' });
    const list = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`);
    expect(await list.json()).toMatchObject({ summaries: { [workspace.id]: { readyTaskCount: 1 } } });
    const duplicate = await schedule({ headSha: head.slice(0, 7) });
    expect(await duplicate.json()).toMatchObject({ action: 'existing', task: { id: task.id, status: 'ready' } });

    const oldHandoffCount = daemon.store.listHandoffs(workspace.id, { taskId: task.id }).length;
    const nextSha = 'fedcba9'.padEnd(40, '0');
    setHead(nextSha);
    const reopened = await (await schedule({ headSha: nextSha })).json() as ScheduleExternalPrReviewResponse;
    expect(reopened).toMatchObject({
      action: 'reopened', task: { id: task.id, status: 'review', metadata: { externalPr: { headSha: nextSha } } },
    });
    expect(reopened.task.metadata?.externalPr).not.toHaveProperty('draftReviewComment');
    expect(reopened.task.reviewedSha).toBeUndefined();
    expect(reopened.task.reviewVerdicts ?? []).toEqual([]);
    expect((await review(reviewA, head)).status).toBe(409);
    expect((await review(reviewA, nextSha)).status).toBe(200);
    expect(daemon.store.listHandoffs(workspace.id, { taskId: task.id })).toHaveLength(oldHandoffCount + 1);
    expect(daemon.store.listTaskEvents(task.id)).toContainEqual(expect.objectContaining({
      payload: { previousHeadSha: head, headSha: nextSha },
    }));

    expect((await review(reviewB, nextSha)).status).toBe(200);
    const newDraft = 'Thanks for keeping the regression check.';
    const ready = await review(advisor, nextSha, 'approved', newDraft);
    expect(ready.status).toBe(200);
    const { task: completed } = await ready.json() as RecordReviewResponse;
    expect(completed).toMatchObject({
      status: 'ready', reviewedSha: nextSha,
      metadata: { externalPr: { headSha: nextSha, seenHeadShas: [head, nextSha], draftReviewComment: newDraft } },
    });
    expect(completed.reviewVerdicts).toHaveLength(3);
    const completedHandoffs = daemon.store.listHandoffs(workspace.id, { taskId: task.id });
    for (const oldSha of [head.toUpperCase(), head.slice(0, 7)]) {
      const oldObservation = await schedule({ headSha: oldSha });
      expect(oldObservation.status).toBe(200);
      expect(await oldObservation.json()).toEqual({ action: 'existing', task: completed });
    }
    expect(daemon.store.listHandoffs(workspace.id, { taskId: task.id })).toEqual(completedHandoffs);

    await send(API_ROUTES.task(workspace.id, task.id), 'PATCH', { archived: true });
    const rescheduled = await (await schedule({ headSha: nextSha })).json() as ScheduleExternalPrReviewResponse;
    expect(rescheduled.action).toBe('created');
    expect(rescheduled.task.id).not.toBe(task.id);
    expect((await send(API_ROUTES.task(workspace.id, task.id), 'PATCH', { archived: false })).status).toBe(409);
  });

  it('preserves the completed draft when a never-scheduled PR observation is older or simultaneous', async () => {
    const { workspace, advisor, reviewA, reviewB, send, daemon } = await fixture('single');
    const { setHead } = mockOpenPr();
    const schedule = async (headSha: string, observedAt: string) => {
      setHead(headSha);
      const response = await send(API_ROUTES.externalPrReview(workspace.id), 'POST', { url: prUrl, headSha, observedAt });
      expect(response.ok).toBe(true);
      return await response.json() as ScheduleExternalPrReviewResponse;
    };
    const headObservedAt = '2026-12-07T08:00:00.000Z';
    const current = await schedule('fedcba9', headObservedAt);
    expect(current.action).toBe('created');
    const { id: taskId } = current.task;
    const summary = 'Thanks for the updated PR.';
    for (const pane of [reviewA, reviewB, advisor]) {
      const response = await send(API_ROUTES.taskReview(workspace.id, taskId), 'POST', {
        reviewerPaneId: pane.id, headSha: 'fedcba9', decision: 'approved', summary,
      });
      expect(response.status).toBe(200);
    }
    const completed = daemon.store.getTask(taskId)!;
    expect(completed).toMatchObject({
      status: 'ready', reviewedSha: 'fedcba9'.padEnd(40, '0'),
      metadata: { externalPr: { headSha: 'fedcba9'.padEnd(40, '0'), headObservedAt, seenHeadShas: ['fedcba9'.padEnd(40, '0')], draftReviewComment: summary } },
    });
    expect(completed.reviewVerdicts).toHaveLength(3);
    const handoffs = daemon.store.listHandoffs(workspace.id, { taskId });
    for (const older of ['2026-12-07T07:00:00.000Z', '2026-12-07T16:00:00+08:00']) {
      expect(await schedule('abc1234', older)).toEqual({ task: completed, action: 'existing' });
    }
    expect(daemon.store.listHandoffs(workspace.id, { taskId })).toEqual(handoffs);

    const nextObservedAt = '2026-12-07T09:00:00.000Z';
    expect(await schedule('dec5678'.padEnd(40, '0'), nextObservedAt)).toMatchObject({
      action: 'reopened',
      task: { id: taskId, status: 'review', metadata: { externalPr: { headSha: 'dec5678'.padEnd(40, '0'), headObservedAt: nextObservedAt } } },
    });
  });

  it('keeps the most recent 32 observed SHAs and recognizes a full SHA for a known short SHA', async () => {
    const { workspace, send } = await fixture('single');
    const { setHead } = mockOpenPr();
    const schedule = async (headSha: string) => {
      setHead(headSha);
      const response = await send(API_ROUTES.externalPrReview(workspace.id), 'POST', { url: prUrl, headSha });
      expect(response.ok).toBe(true);
      return await response.json() as ScheduleExternalPrReviewResponse;
    };
    const history = Array.from({ length: 33 }, (_, index) => (index + 10).toString(16).padStart(7, '0'));
    for (const sha of history.slice(0, -1)) await schedule(sha.toUpperCase());
    const { task } = await schedule(history.at(-1)!);
    expect(task.metadata?.externalPr).toMatchObject({ seenHeadShas: history.slice(-32).map((sha) => sha.padEnd(40, '0')) });
    expect(await schedule(history[1]!.padEnd(40, '0'))).toEqual({ action: 'existing', task });
  });

  it.each(['waiting_input', 'blocked'] as const)('retries an Advisor dispatch after %s once per review round', async (status) => {
    const { workspace, advisor, send, daemon } = await fixture('single');
    const { setHead } = mockOpenPr();
    const { store, ptyManager } = daemon;
    store.updatePane(workspace.id, advisor.id, { command: process.execPath, args: ['-e', 'process.stdin.resume()'] });
    ptyManager.startPane(workspace.id, advisor.id);
    const schedule = async (headSha: string) => {
      const response = await send(API_ROUTES.externalPrReview(workspace.id), 'POST', { url: prUrl, headSha });
      expect(response.ok).toBe(true);
      return await response.json() as ScheduleExternalPrReviewResponse;
    };

    for (const [headSha, action] of [['abc1234', 'created'], ['fedcba9', 'reopened']] as const) {
      setHead(headSha);
      ptyManager.reportStatus(workspace.id, advisor.id, status, 'hook');
      const failed = await schedule(headSha);
      expect(failed).toMatchObject({ action, handoff: { toPaneId: advisor.id, deliveryStatus: 'failed' } });
      expect(failed.task).toMatchObject({ status: 'review', metadata: { externalPr: { headSha: headSha.padEnd(40, '0') } } });

      ptyManager.reportStatus(workspace.id, advisor.id, 'idle', 'hook');
      const retries = await Promise.all([schedule(headSha), schedule(headSha)]);
      for (const reply of retries) {
        expect(reply.action).toBe('existing');
        expect(reply.task).toEqual(failed.task);
      }
      const retriedHandoffs = retries.flatMap(({ handoff }) => handoff ? [handoff] : []);
      expect(retriedHandoffs).toHaveLength(1);
      const retried = retriedHandoffs[0]!;
      expect(retried).toMatchObject({ toPaneId: advisor.id, round: failed.handoff?.round });
      expect(retried.id).not.toBe(failed.handoff?.id);
      await vi.waitFor(() => expect(store.getHandoff(retried.id)?.deliveryStatus).toBe('delivered'));
      expect(await schedule(headSha)).toEqual({ action: 'existing', task: failed.task });
    }
    expect(store.listTasks(workspace.id)).toHaveLength(1);
  });

  it('reports a missing Advisor without creating a stranded review task', async () => {
    const { workspace, send, daemon } = await fixture('single', false);
    mockOpenPr();
    const response = await send(API_ROUTES.externalPrReview(workspace.id), 'POST', { url: prUrl });
    expect(response.status).toBe(409);
    expect(daemon.store.listTasks(workspace.id)).toHaveLength(0);
  });

  it.each(['CLOSED', 'MERGED'] as const)('blocks a %s PR and completes a previous review with no further dispatch', async (state) => {
    const { daemon, workspace, advisor, send, alert, task, ws, expectAcknowledged } = await fixture('single');
    const { gh } = mockOpenPr();
    const schedule = () => send(API_ROUTES.externalPrReview(workspace.id), 'POST', { url: prUrl, headSha: 'abc1234' });
    const timestamp = '2026-12-11T08:00:00Z';
    const mergedSha = 'a'.repeat(40);
    const terminal = state === 'CLOSED' ? prStatus(state, defaultPrHead, { closedAt: timestamp })
      : prStatus(state, defaultPrHead, { mergedAt: timestamp, mergeCommit: { oid: mergedSha } });
    const code = `EXTERNAL_PR_REMOTE_${state}`;
    gh.mockResolvedValueOnce(terminal);
    const absent = await schedule();
    expect(absent.status).toBe(409);
    expect(await absent.json()).toMatchObject({ error: { code } });
    expect(daemon.store.listTasks(workspace.id)).toEqual([]);
    expect(daemon.store.listHandoffs(workspace.id)).toEqual([]);

    const { task: review, handoff } = await (await schedule()).json() as ScheduleExternalPrReviewResponse;
    expect(daemon.ptyManager.getPaneState(advisor).activeTaskId).toBeUndefined();
    const related = [alert(review, 'review_escalated'), alert(review, 'patrol_triggered')];
    const unrelated = alert(task('ready'), 'merge_ready');
    gh.mockResolvedValueOnce(terminal);
    const blocked = await schedule();
    expect(blocked.status).toBe(409);
    const completion = state === 'CLOSED' ? { state, closedAt: timestamp } : { state, mergedAt: timestamp, mergedSha };
    expect(await blocked.json()).toMatchObject({ error: { code, details: { task: {
      id: review.id, status: 'done', metadata: { externalPr: { remoteCompletion: completion } },
    } } } });
    expect(daemon.store.getTask(review.id)?.assignedPaneId).toBeUndefined();
    expect(daemon.ptyManager.getPaneState(advisor).activeTaskId).toBeUndefined();
    expect(daemon.store.listHandoffs(workspace.id, { taskId: review.id })).toEqual([
      expect.objectContaining({ id: handoff?.id, deliveryStatus: 'cancelled' }),
    ]);
    expect(daemon.store.listTaskEvents(review.id)).toContainEqual(expect.objectContaining({
      type: state === 'MERGED' ? 'merged' : 'comment', actor: 'github', payload: expect.objectContaining(completion),
    }));
    await expectAcknowledged(related, [unrelated]);
    expect(ws.events).toContainEqual(expect.objectContaining({
      type: 'board:updated', taskId: review.id, task: expect.objectContaining({ status: 'done' }),
    }));

    if (state === 'CLOSED') {
      const reopened = await (await schedule()).json() as ScheduleExternalPrReviewResponse;
      expect(reopened).toMatchObject({ action: 'reopened', task: { id: review.id, status: 'review', reviewRound: 2 },
        handoff: { toPaneId: advisor.id, deliveryStatus: 'queued' } });
      expect(reopened.task.metadata?.externalPr).not.toHaveProperty('remoteCompletion');
    }
  });

  it('keeps the queue and card intact when GitHub cannot verify PR status', async () => {
    const { daemon, workspace, send } = await fixture('single');
    const { gh } = mockOpenPr();
    const schedule = () => send(API_ROUTES.externalPrReview(workspace.id), 'POST', { url: prUrl });
    gh.mockResolvedValueOnce(githubTimeout);
    expect((await schedule()).status).toBe(502);
    expect(daemon.store.listTasks(workspace.id)).toEqual([]);
    const { task, handoff } = await (await schedule()).json() as ScheduleExternalPrReviewResponse;
    gh.mockResolvedValueOnce(githubTimeout);
    const failed = await schedule();
    expect(failed.status).toBe(502);
    expect(await failed.json()).toMatchObject({ error: { code: 'EXTERNAL_PR_GITHUB_FAILED' } });
    expect(daemon.store.getTask(task.id)).toEqual(task);
    expect(daemon.store.listHandoffs(workspace.id, { taskId: task.id })).toEqual([handoff]);
  });

  it('syncs PR state through the task endpoint and completes only once across concurrent calls', async () => {
    const { daemon, workspace, send } = await fixture('single');
    const { gh } = mockOpenPr();
    const arranged = await send(API_ROUTES.externalPrReview(workspace.id), 'POST', { url: prUrl });
    const { task } = await arranged.json() as ScheduleExternalPrReviewResponse;
    const sync = () => send(API_ROUTES.taskExternalPrSync(workspace.id, task.id), 'POST', {});
    expect(await (await sync()).json()).toEqual({ state: 'OPEN', task });
    gh.mockResolvedValueOnce(githubTimeout);
    expect((await sync()).status).toBe(502);
    expect(daemon.store.getTask(task.id)).toEqual(task);

    gh.mockClear();
    const mergedSha = 'b'.repeat(40);
    gh.mockResolvedValueOnce(prStatus('MERGED', defaultPrHead, { mergeCommit: { oid: mergedSha } }));
    const responses = await Promise.all([sync(), sync()]);
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ state: 'MERGED', task: { id: task.id, status: 'done',
        metadata: { externalPr: { remoteCompletion: { state: 'MERGED', mergedSha } } },
      } });
    }
    expect(gh).toHaveBeenCalledExactlyOnceWith('gh', ['pr', 'view', '12', '--repo', 'Owner/Repo', '--json', prStatusFields], expect.any(Object));
    expect(daemon.store.listTaskEvents(task.id).filter((event) => event.payload?.action === 'sync_status')).toHaveLength(1);
  });
});

describe('human external PR actions', () => {
  const url = 'https://github.com/Owner/Repo/pull/12';
  const headSha = 'abc1234'.padEnd(40, '0');
  const requestChanges = { action: 'request_changes', headSha, comment: 'Please restore the check.' };
  const merge = { action: 'merge', strategy: 'squash', headSha };
  const confirmed = { confirmHumanApproval: true };

  async function actionFixture(initialHead?: string) {
    const f = await fixture('single');
    const { gh } = mockOpenPr(initialHead);
    const schedule = async (headSha?: string) => {
      const response = await f.send(API_ROUTES.externalPrReview(f.workspace.id), 'POST', { url, headSha });
      expect(response.ok).toBe(true);
      return await response.json() as ScheduleExternalPrReviewResponse;
    };
    const { task: prTask } = await schedule(initialHead);
    gh.mockClear();
    const path = API_ROUTES.taskExternalPrAction(f.workspace.id, prTask.id);
    const action = (body: object, headers?: Record<string, string>) => fetch(f.daemon.url + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    return { ...f, prTask, schedule, action, gh };
  }

  it('rejects missing confirmation, managed callers, unusable bindings, and ineligible tasks before GitHub', async () => {
    const { workspace, advisor, prTask, task, send, action, gh } = await actionFixture(headSha);
    for (const payload of [requestChanges, { ...merge, confirmHumanApproval: 'true' }, { ...requestChanges, ...confirmed, comment: ' ' }]) {
      expect((await action(payload)).status).toBe(400);
    }
    for (const payload of [requestChanges, merge, { action: 'mark_done' }]) {
      expect((await action(payload, { 'X-Pane-Id': advisor.id })).status).toBe(403);
      expect((await action(payload, { 'X-Hook-Token': 'pane-hook' })).status).toBe(403);
      expect((await action({ ...payload, callerPaneId: null })).status).toBe(403);
    }
    for (const invalidSha of [undefined, 'invalid', headSha.slice(0, 7), 'def1234'.padEnd(40, '0')]) {
      expect((await action({ ...merge, ...confirmed, headSha: invalidSha })).status).toBe(409);
    }
    expect((await action({ ...requestChanges, ...confirmed, headSha: 'def1234' })).status).toBe(409);
    expect((await send(API_ROUTES.taskExternalPrAction(workspace.id, task('ready').id), 'POST', { action: 'mark_done' })).status).toBe(409);
    await send(API_ROUTES.task(workspace.id, prTask.id), 'PATCH', { archived: true });
    expect((await action({ action: 'mark_done' })).status).toBe(409);
    expect(gh).not.toHaveBeenCalled();
  });

  it('serializes requests for changes, keeps the posted explanation, and reopens for a new HEAD', async () => {
    const shortSha = headSha.slice(0, 7);
    const { daemon, workspace, advisor, prTask, send, action, gh, schedule } = await actionFixture(shortSha);
    const comment = '    example()\nPlease preserve $value and "quotes".';
    gh.mockResolvedValueOnce(success(headSha)).mockResolvedValueOnce(success());
    const payload = { ...requestChanges, ...confirmed, headSha: shortSha, comment };
    const responses = await Promise.all([action(payload), action(payload)]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(gh.mock.calls.map(([file, args]) => [file, args])).toEqual([
      ['gh', ['pr', 'view', '12', '--repo', 'Owner/Repo', '--json', 'headRefOid', '--jq', '.headRefOid']],
      ['gh', ['pr', 'review', '12', '--repo', 'Owner/Repo', '--request-changes', '--body', comment]],
    ]);
    expect(daemon.store.listHandoffs(workspace.id, { taskId: prTask.id }).map((item) => item.deliveryStatus)).toEqual(['cancelled']);
    expect(daemon.store.getTask(prTask.id)).toMatchObject({
      status: 'active', metadata: { externalPr: { headSha, draftReviewComment: comment,
        changesRequest: { headSha, submittedAt: expect.any(String) } } },
    });
    expect(daemon.store.listTaskEvents(prTask.id)).toContainEqual(expect.objectContaining({
      actor: 'user', payload: expect.objectContaining({ action: 'request_changes', comment, headSha }),
    }));
    expect((await send(API_ROUTES.taskReview(workspace.id, prTask.id), 'POST', {
      reviewerPaneId: advisor.id, headSha: shortSha, decision: 'approved', summary: 'Late verdict',
    })).status).toBe(409);
    const newHead = 'def1234'.padEnd(40, '0');
    gh.mockResolvedValueOnce(prStatus('OPEN', newHead));
    const reopened = await schedule(newHead);
    expect(reopened).toMatchObject({ action: 'reopened', task: { id: prTask.id, status: 'review', metadata: { externalPr: { headSha: newHead } } } });
    expect(reopened.task.metadata?.externalPr).not.toHaveProperty('changesRequest');
    expect(reopened.task.metadata?.externalPr).not.toHaveProperty('draftReviewComment');
  });

  it('detects drift before posting and passes through a GitHub failure without advancing the card', async () => {
    const { prTask, daemon, action, gh } = await actionFixture(headSha);
    gh.mockResolvedValueOnce(success('b'.repeat(40)));
    expect((await action({ ...requestChanges, ...confirmed })).status).toBe(409);
    expect(gh).toHaveBeenCalledOnce();
    gh.mockResolvedValueOnce(success(headSha)).mockResolvedValueOnce({
      exitCode: 1, stdout: '', stderr: 'GitHub denied review: insufficient permission.',
    });
    const failed = await action({ ...requestChanges, ...confirmed });
    expect(failed.status).toBe(502);
    expect(await failed.json()).toMatchObject({ error: { message: 'GitHub denied review: insufficient permission.' } });
    expect(daemon.store.getTask(prTask.id)).toEqual(prTask);
  });

  it('recovers the confirmed change request after local rollback without resubmitting it', async () => {
    const { daemon, action, gh, prTask } = await actionFixture(headSha);
    gh.mockResolvedValueOnce(success(headSha)).mockResolvedValueOnce(success()).mockResolvedValueOnce(success(headSha));
    vi.spyOn(daemon.store, 'addTaskEvent').mockImplementationOnce(() => { throw new Error('local rollback'); });
    const request = { ...requestChanges, ...confirmed };
    expect((await action(request)).ok).toBe(false);
    expect(daemon.store.getTask(prTask.id)).toEqual(prTask);
    expect((await action(request)).status).toBe(200);
    expect(gh.mock.calls.filter(([, args]) => args[1] === 'review')).toHaveLength(1);
  });

  it('promotes a reviewed short SHA, keeps the Review verdicts, and finishes only after a SHA-bound merge', async () => {
    const shortSha = headSha.slice(0, 7);
    const { workspace, advisor, reviewA, reviewB, prTask, send, daemon, action, gh } = await actionFixture(shortSha);
    const vote = (pane: PaneConfig, headSha: string) => send(API_ROUTES.taskReview(workspace.id, prTask.id), 'POST', {
      reviewerPaneId: pane.id, headSha, decision: 'approved', summary: pane.name,
    });
    expect((await action({ ...merge, ...confirmed, headSha: shortSha })).status).toBe(409);
    expect((await vote(reviewA, shortSha)).status).toBe(200);
    expect((await vote(reviewB, shortSha)).status).toBe(200);
    const finalVote = await vote(advisor, shortSha);
    expect(finalVote.status).toBe(200);
    const { task: ready } = await finalVote.json() as RecordReviewResponse;
    expect(ready).toMatchObject({ status: 'ready', reviewedSha: headSha, metadata: { externalPr: { headSha } } });
    expect(ready.reviewVerdicts?.map(({ reviewerPaneId, headSha: sha }) => [reviewerPaneId, sha]))
      .toEqual([reviewA, reviewB, advisor].map((pane) => [pane.id, headSha]));

    gh.mockResolvedValueOnce(success()).mockResolvedValueOnce(prStatus('OPEN', headSha));
    const queued = await action({ ...merge, ...confirmed });
    expect(queued.status).toBe(409);
    expect(await queued.json()).toMatchObject({ error: { code: 'EXTERNAL_PR_MERGE_PENDING' } });
    expect(daemon.store.getTask(prTask.id)).toEqual(ready);

    const mergedSha = 'f'.repeat(40);
    gh.mockResolvedValueOnce(success()).mockResolvedValueOnce(prStatus('MERGED', headSha.toUpperCase(), { mergeCommit: { oid: mergedSha } }));
    const merged = await action({ ...merge, ...confirmed });
    expect(merged.status).toBe(200);
    expect(gh).toHaveBeenNthCalledWith(3, 'gh', ['pr', 'merge', '12', '--repo', 'Owner/Repo', '--squash', '--match-head-commit', headSha], expect.any(Object));
    expect(await merged.json()).toMatchObject({ task: { status: 'done', metadata: { externalPr: { merge: {
      headSha, mergedSha, strategy: 'squash', mergedAt: expect.any(String),
    } } } } });
    expect(daemon.store.listTaskEvents(prTask.id)).toContainEqual(expect.objectContaining({
      type: 'merged', payload: expect.objectContaining({ action: 'merge', headSha, mergedSha }),
    }));
  });

  it('marks a PR complete locally once and keeps the card complete when patrol history is opened', async () => {
    const { daemon, prTask, action, gh, schedule } = await actionFixture();
    for (const _ of [1, 2]) {
      const response = await action({ action: 'mark_done' });
      expect(await response.json()).toMatchObject({ task: { id: prTask.id, status: 'done' } });
    }
    expect(await schedule(headSha)).toMatchObject({ action: 'existing', task: { id: prTask.id, status: 'done' } });
    expect(daemon.store.listTaskEvents(prTask.id).filter((event) => event.payload?.action === 'mark_done')).toHaveLength(1);
    expect(gh).not.toHaveBeenCalled();
  });
});

it('returns and broadcasts the live Git head on a priority-only patch', async () => {
  const f = await fixture('single');
  const repo = f.workspace.repoPath;
  const verifiedSha = initRepo(repo);
  const task = f.task('review');
  f.daemon.store.updateTask(f.workspace.id, task.id, { branchName: 'main', verifiedSha });
  git(repo, ['commit', '--allow-empty', '-m', 'advance']);
  const currentHeadSha = git(repo, ['rev-parse', 'HEAD']);
  expect(await f.patch(task, { priority: 'urgent' })).toMatchObject({ verifiedSha, currentHeadSha });
  await f.ws.flush();
  expect(f.ws.events).toContainEqual(expect.objectContaining({ type: 'board:updated',
    task: expect.objectContaining({ id: task.id, verifiedSha, currentHeadSha, priority: 'urgent' }),
  }));
});

it('recovers a saved task by request and accepts only its initial dispatch once', async () => {
  const { daemon, workspace, target, send, dev, ws } = await fixture('single');
  const data = { title: 'One card', clientRequestId: 'same-attempt' };
  const receipt = (id: string, key = data.clientRequestId) => fetch(daemon.url + API_ROUTES.taskCreation(id), {
    headers: { 'Idempotency-Key': key },
  });
  expect((await receipt(workspace.id)).status).toBe(404);
  expect((await receipt(workspace.id, 'bad key')).status).toBe(400);
  const results = await Promise.all(Array.from({ length: 8 }, () => send(API_ROUTES.tasks(workspace.id), 'POST', data)));
  expect(results.filter(r => r.status === 201)).toHaveLength(1);
  expect(results.filter(r => r.status === 200)).toHaveLength(7);
  const saved = await receipt(workspace.id);
  expect(saved.headers.get('cache-control')).toBe('no-store');
  const { task, recovered } = await saved.json() as { task: Task; recovered: boolean };
  expect(recovered).toBe(true);
  expect(task).toMatchObject({ title: 'One card', seq: 1 });
  expect(JSON.stringify(task)).not.toContain('same-attempt');
  expect((await receipt(target.id)).status).toBe(404);
  expect(daemon.store.listTaskEvents(task.id).filter(e => e.type === 'created')).toHaveLength(1);
  await ws.flush();
  expect(ws.events.filter(e => e.type === 'board:updated' && e.reason === 'task_created')).toHaveLength(1);
  const url = API_ROUTES.taskHandoff(workspace.id, task.id);
  const payload = { kind: 'assign', toPaneId: dev.id, message: 'Try once', queueIfStopped: true, creationRequestId: data.clientRequestId };
  expect((await send(url, 'POST', { ...payload, creationRequestId: 'another' })).status).toBe(409);
  expect((await send(url, 'POST', { ...payload, kind: 'review_request' })).status).toBe(400);
  daemon.store.updateWorkspace(workspace.id, { worktreeEnabled: true });
  const probe = vi.spyOn(daemon.gitManager, 'isGitRepo').mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 25));
    return false;
  });
  const pair = await Promise.all([send(url, 'POST', payload), send(url, 'POST', payload)]);
  expect(pair.map(r => r.status).sort()).toEqual([200, 409]);
  expect(probe).toHaveBeenCalledTimes(1);
  const replay = pair.find(r => r.status === 409)!;
  expect(await replay.json()).toMatchObject({ error: { code: 'TASK_ALREADY_ROUTED' } });
  expect(daemon.store.countHandoffs(workspace.id)).toBe(1);
  expect(await (await receipt(workspace.id)).json()).toMatchObject({ task: { id: task.id, status: 'active' } });
  const second = await send(API_ROUTES.tasks(workspace.id), 'POST', { ...data, clientRequestId: 'separate-attempt' });
  expect(await second.json()).toMatchObject({ task: { title: data.title, seq: 2 } });
});

it('rejects a changed recipient before dispatch and after the worktree check without advancing the task', async () => {
  const { daemon, workspace, task, send, dev } = await fixture('single');
  const target = task('inbox');
  const path = API_ROUTES.taskHandoff(workspace.id, target.id);
  const payload = { kind: 'assign', toPaneId: dev.id, message: 'Review after the role change', queueIfStopped: true };
  const expectedRecipient = { role: 'dev', adapterId: 'shell' };
  const invalid = await send(path, 'POST', { ...payload, expectedRecipient: { role: 'dev' } });
  expect(invalid.status).toBe(400);
  const stale = await send(path, 'POST', { ...payload, expectedRecipient: { role: 'dev', adapterId: 'codex' } });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: { code: 'PANE_TARGET_CHANGED' } });
  daemon.store.updateWorkspace(workspace.id, { worktreeEnabled: true });
  const check = vi.spyOn(daemon.gitManager, 'isGitRepo').mockImplementationOnce(async () => {
    daemon.store.updatePane(workspace.id, dev.id, { role: 'advisor' });
    return false;
  });
  const changed = await send(path, 'POST', { ...payload, expectedRecipient });
  expect(check).toHaveBeenCalledOnce();
  expect(changed.status).toBe(409);
  expect(daemon.store.getTask(target.id)).toMatchObject({ status: 'inbox', assignedPaneId: undefined });
  expect(daemon.store.countHandoffs(workspace.id)).toBe(0);
  expect(daemon.ptyManager.hasPendingAutomatedDeliveries(dev.id)).toBe(false);
});

it('retires an old failed assignment across recipients but keeps an uncertain write and separate reviewer requests', async () => {
  const { daemon, workspace, task, dev, reviewA, reviewB } = await fixture('single');
  const target = task('active');
  const add = (to: PaneConfig, kind: HandoffKind, deliveryStatus: HandoffEvent['deliveryStatus']) =>
    daemon.store.createHandoff({ workspaceId: workspace.id, taskId: target.id, toPaneId: to.id,
      toRole: to.role, kind, deliveryStatus, message: kind });
  add(dev, 'assign', 'failed');
  add(reviewA, 'assign', 'delivered');
  expect(daemon.store.recoveryDeliveries(workspace.id)).toEqual([]);
  const uncertain = add(dev, 'assign', 'unconfirmed');
  add(reviewB, 'assign', 'delivered');
  const one = add(reviewA, 'review_request', 'cancelled');
  add(reviewB, 'review_request', 'delivered');
  expect(daemon.store.recoveryDeliveries(workspace.id).map(r => r.id)).toEqual([one.id, uncertain.id]);
});

it('inspects the live queue outside the recent history window, scopes withdrawal and preserves receipts', async () => {
  const { daemon, workspace, target, dev, reviewA, task, ws } = await fixture('single');
  const item = task('active');
  const send = async (text: string) => daemon.orchestrator.sendToPane(workspace.id, dev.id, {
    kind: 'human_note', text, queueIfStopped: true, taskId: item.id,
  });
  const first = await send('First private note');
  const last = await send('Last note');
  for (let i = 0; i < 105; i++) daemon.store.createHandoff({
    workspaceId: workspace.id, taskId: item.id, kind: 'human_note', toPaneId: reviewA.id, toRole: 'review',
    deliveryStatus: 'delivered', message: 'Other receipt',
  });
  const queue = () => fetch(daemon.url + API_ROUTES.paneQueue(workspace.id, dev.id)).then(res => res.json());
  const withdraw = (id: string, paneId = dev.id, wsId = workspace.id) =>
    fetch(daemon.url + API_ROUTES.queuedHandoff(wsId, paneId, id), { method: 'DELETE' });
  expect(await queue()).toMatchObject({ workspaceId: workspace.id, paneId: dev.id, items: [
    { id: first.id, preview: 'First private note', canWithdraw: true },
    { id: last.id, preview: 'Last note', canWithdraw: true },
  ] });
  expect((await withdraw(first.id, reviewA.id)).status).toBe(404);
  expect((await withdraw(first.id, dev.id, target.id)).status).toBe(404);
  expect(daemon.store.getHandoff(first.id)?.deliveryStatus).toBe('queued');
  const result = await withdraw(first.id);
  expect(result.status).toBe(200);
  const body = await result.json() as { handoff: HandoffEvent };
  expect(body.handoff.deliveryStatus).toBe('cancelled');
  const recorded = await fetch(daemon.url + API_ROUTES.handoff(workspace.id, first.id));
  expect(recorded.headers.get('Cache-Control')).toBe('no-store');
  expect(await recorded.json()).toEqual(body);
  expect((await fetch(daemon.url + API_ROUTES.handoff(target.id, first.id))).status).toBe(404);
  expect(await (await withdraw(first.id)).json()).toEqual(body);
  expect(await queue()).toMatchObject({ items: [{ id: last.id }] });
  await ws.flush();
  const updates = ws.events.filter(e => e.type === 'handoff:created' && e.handoff.id === first.id && e.handoff.deliveryStatus === 'cancelled');
  expect(updates).toHaveLength(1);
  expect(daemon.store.getTask(item.id)?.status).toBe('active');
  const uncertain = daemon.store.createHandoff({ workspaceId: workspace.id, kind: 'human_note', toPaneId: dev.id,
    toRole: dev.role, deliveryStatus: 'unconfirmed', message: 'Already attempted' });
  expect((await withdraw(uncertain.id)).status).toBe(409);
  expect(daemon.store.getHandoff(uncertain.id)?.deliveryStatus).toBe('unconfirmed');
  expect((await withdraw(last.id)).status).toBe(200);
  expect(await queue()).toMatchObject({ items: [] });
  const report = await (await fetch(daemon.url + API_ROUTES.WORKSPACES_ATTENTION)).json() as WorkspacesAttentionResponse;
  expect(report.workspaces.find(w => w.id === workspace.id)?.items).toEqual([]);
});


it('checks and restores one uncertain reminder without retrying it or rewriting the delivery result', async () => {
  const { daemon, workspace, target, dev, reviewA, task, ws, send } = await fixture('single');
  const { store } = daemon;
  const original = task('active');
  const add = (status: HandoffEvent['deliveryStatus'], pane = dev) => store.createHandoff({
    workspaceId: workspace.id, taskId: original.id, kind: 'assign', toPaneId: pane.id, toRole: pane.role,
    deliveryStatus: status, message: 'Please inspect this', deliveryError: 'Session interrupted',
  });
  const receipt = add('unconfirmed');
  const route = API_ROUTES.handoff(workspace.id, receipt.id);
  const patch = (checked: boolean, expectedVersion = receipt.deliveryVersion!) =>
    send(route, 'PATCH', { taskId: original.id, checked, expectedVersion });
  const body = { taskId: original.id, checked: true, expectedVersion: receipt.deliveryVersion };
  const attention = async () => {
    const res = await fetch(daemon.url + API_ROUTES.WORKSPACES_ATTENTION);
    const report = await res.json() as WorkspacesAttentionResponse;
    return report.workspaces.find(w => w.id === workspace.id)!.items;
  };
  expect((await send(route, 'PATCH', { ...body, expectedVersion: -1 })).status).toBe(400);
  expect((await send(route, 'PATCH', { ...body, checked: 'true' })).status).toBe(400);
  expect((await send(route, 'PATCH', { ...body, deliveryStatus: 'delivered' })).status).toBe(400);
  expect((await send(route, 'PATCH', { ...body, taskId: 'other' })).status).toBe(404);
  expect((await send(API_ROUTES.handoff(target.id, receipt.id), 'PATCH', body)).status).toBe(404);
  expect(await attention()).toMatchObject([{ taskId: original.id, status: 'unconfirmed' }]);
  const result = await patch(true);
  expect(result.status).toBe(200);
  const { handoff } = await result.json() as { handoff: HandoffEvent };
  expect(handoff).toMatchObject({ id: receipt.id, deliveryCheckedAt: expect.any(String), deliveryStatus: 'unconfirmed',
    deliveryError: receipt.deliveryError, message: receipt.message, deliveryVersion: receipt.deliveryVersion! + 1 });
  expect(handoff.deliveredAt).toBeUndefined();
  expect(await (await patch(true)).json()).toEqual({ handoff });
  expect((await patch(false)).status).toBe(409);
  expect(store.recoveryDeliveries(workspace.id, { includePending: true })).toEqual([]);
  expect(await attention()).toEqual([]);
  expect(store.historyCounts(workspace.id).unconfirmed).toBe(1);
  expect((await patch(false, handoff.deliveryVersion)).status).toBe(200);
  expect(store.getHandoff(receipt.id)?.deliveryCheckedAt).toBeUndefined();
  expect((await patch(true)).status).toBe(409);
  expect(await attention()).toMatchObject([{ taskId: original.id, status: 'unconfirmed' }]);
  expect(store.getTask(original.id)).toEqual(original);
  expect(store.countHandoffs(workspace.id)).toBe(1);
  expect(daemon.ptyManager.hasPendingAutomatedDeliveries(dev.id)).toBe(false);
  await ws.flush();
  expect(ws.events.filter(e => e.type === 'handoff:created' && e.handoff.id === receipt.id)).toHaveLength(2);
  for (const state of ['queued', 'delivered', 'cancelled', 'failed', 'waiting_idle'] as const) {
    const other = add(state, reviewA);
    expect((await send(API_ROUTES.handoff(workspace.id, other.id), 'PATCH', body)).status).toBe(409);
    expect(store.getHandoff(other.id)).toEqual(other);
  }
});

it('finds outstanding receipts beyond both recent history windows without transferring private content', async () => {
  const { daemon, workspace, target, dev, reviewA, reviewB, task } = await fixture('single');
  const { store } = daemon;
  const failed = task('active');
  const stopped = task('active');
  const superseded = task('active');
  const escalation = task('review', { escalatedToAdvisor: true });
  const other = store.createTask(target.id, { title: 'Other project', status: 'ready', description: 'private body' })!;
  task('done', { escalatedToAdvisor: true });
  task('ready', { externalPr: { repo: 'Owner/Repo', number: 12, url: prUrl } });
  const receipt = (t: Task, deliveryStatus: HandoffEvent['deliveryStatus'], to = dev) =>
    store.createHandoff({ workspaceId: workspace.id, taskId: t.id, toPaneId: to.id, toRole: to.role,
      kind: 'assign', deliveryStatus, message: 'private handoff', deliveryError: 'private error' });
  const oldest = receipt(failed, 'unconfirmed');
  receipt(superseded, 'failed');
  receipt(superseded, 'delivered');
  receipt(stopped, 'queued');
  const pending = receipt(failed, 'queued', reviewB);
  for (let i = 0; i < 101; i++) receipt(failed, 'delivered', reviewA);
  const inspect = vi.spyOn(daemon.gitManager, 'populateTaskHeads');
  const report = await (await fetch(daemon.url + API_ROUTES.WORKSPACES_ATTENTION)).json() as WorkspacesAttentionResponse;
  expect(inspect).not.toHaveBeenCalled();
  expect(JSON.stringify(report)).not.toMatch(/private|repoPath|metadata|deliveryError/);
  const items = report.workspaces.find(ws => ws.id === workspace.id)!.items;
  expect(items).toHaveLength(3);
  expect(items).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'delivery', taskId: failed.id, status: 'unconfirmed', recipient: 'Dev' }),
    expect.objectContaining({ kind: 'delivery', taskId: stopped.id, status: 'queued' }),
    expect.objectContaining({ kind: 'escalated', taskId: escalation.id }),
  ]));
  expect(report.workspaces.find(ws => ws.id === target.id)?.items).toMatchObject([{ taskId: other.id, kind: 'merge_ready' }]);
  const snapshot = await (await fetch(daemon.url + API_ROUTES.workspace(workspace.id) + '?view=active')).json() as WorkspaceSnapshotResponse;
  expect(snapshot.handoffs).toHaveLength(100);
  expect(snapshot.outstandingDeliveries).toHaveLength(3);
  expect(snapshot.outstandingDeliveries).toContainEqual(expect.objectContaining({ id: oldest.id, deliveryStatus: 'unconfirmed' }));
  expect(JSON.stringify(snapshot.outstandingDeliveries)).not.toMatch(/private|message|deliveryError/);
  const detail = await (await fetch(daemon.url + API_ROUTES.task(workspace.id, failed.id))).json() as TaskDetailResponse;
  expect(detail.handoffs).toHaveLength(100);
  expect(detail.hasEarlierHandoffs).toBe(true);
  expect(detail.outstandingDeliveries).toMatchObject([
    { id: pending.id, deliveryStatus: 'queued' }, { id: oldest.id, deliveryStatus: 'unconfirmed' },
  ]);
  receipt(failed, 'delivered');
  expect(store.recoveryDeliveries(workspace.id)).toEqual([]);
});

it('checks only previously resolved requirements and treats a missing candidate as unchecked', async () => {
  const { daemon, workspace, task, dev } = await fixture('single');
  const repo = workspace.repoPath;
  const headSha = initRepo(repo);
  const now = new Date().toISOString();
  const entry = { id: 'fb', kind: 'requirement', status: 'open', text: 'private request', createdAt: now, source: 'human' };
  const resolution = { headSha, conclusion: 'ok', evidence: 'private evidence', resolvedAt: now, resolvedBy: { type: 'human' } };
  const open = task('ready', { userFeedback: [entry] });
  daemon.store.createHandoff({ workspaceId: workspace.id, taskId: open.id, toPaneId: dev.id, toRole: dev.role,
    kind: 'assign', deliveryStatus: 'failed', message: 'private message' });
  const resolved = task('ready', { userFeedback: [{ ...entry, status: 'resolved', resolution }] });
  daemon.store.updateTask(workspace.id, resolved.id, { branchName: 'main' });
  const inspect = vi.spyOn(daemon.gitManager, 'populateTaskHeads');
  const read = async () => {
    const response = await fetch(daemon.url + API_ROUTES.WORKSPACES_ATTENTION);
    expect(response.status).toBe(200);
    const report = await response.json() as WorkspacesAttentionResponse;
    expect(JSON.stringify(report)).not.toContain('private');
    return report.workspaces.find(ws => ws.id === workspace.id)!.items;
  };
  expect(await read()).toMatchObject([{ taskId: open.id, kind: 'requirement', reason: 'open' },
    { taskId: resolved.id, kind: 'merge_ready' }]);
  expect(inspect).toHaveBeenCalledWith(repo, [expect.objectContaining({ id: resolved.id })]);
  git(repo, ['commit', '--allow-empty', '-m', 'advance']);
  expect(await read()).toContainEqual(expect.objectContaining({ taskId: resolved.id, kind: 'requirement', reason: 'outdated' }));
  daemon.store.updateTask(workspace.id, resolved.id, { branchName: 'missing' });
  expect(await read()).toContainEqual(expect.objectContaining({ taskId: resolved.id, kind: 'requirement', reason: 'unchecked' }));
});

it('keeps completed and archived tasks searchable in active snapshots without sending their bodies', async () => {
  const { daemon, workspace, task } = await fixture('single');
  const done = task('done');
  const archived = task('review');
  daemon.store.updateTask(workspace.id, archived.id, { archived: true, branchName: '24h/ledger', description: 'full body' });
  const response = await fetch(`${daemon.url}${API_ROUTES.workspace(workspace.id)}?view=active`);
  const snapshot = await response.json();
  expect(snapshot).not.toHaveProperty('taskHistory.0.description');
  expect(snapshot).toMatchObject({
    tasks: [],
    taskHistory: [
      { id: archived.id, seq: archived.seq, title: archived.title, branchName: '24h/ledger', status: 'review', archived: true },
      { id: done.id, seq: done.seq, title: done.title, status: 'done', archived: false },
    ],
  });
});

it('omits a missing compact verdict and keeps an actual decision', async () => {
  const f = await fixture('single');
  const task = f.task('review');
  const compact = async () => {
    const response = await fetch(f.daemon.url + API_ROUTES.tasks(f.workspace.id) + '?compact=true');
    return (await response.json() as { tasks: Task[] }).tasks[0];
  };
  expect(await compact()).not.toHaveProperty('lastReviewVerdict');
  await f.review(task, f.reviewA, 'approved');
  expect((await compact())?.lastReviewVerdict).toEqual({ decision: 'approved' });
});

describe('external PR patrol reconciliation', () => {
  const radar = getPatrolStarterPreset('github-new-prs-radar')!;
  const externalPr = (number: number, repo = 'Owner/Repo') => ({
    externalPr: { repo, number, url: `https://github.com/${repo}/pull/${number}`, headSha: 'abc1234' },
  });
  const shellSuccess = { ...success(), combinedTail: '', timedOut: false, durationMs: 1 };

  it('broadcasts a confirmed patrol wake after the human draft expires', async () => {
    const { daemon, workspace, advisor, ws } = await fixture('single');
    const { store, ptyManager } = daemon;
    store.updateWorkspace(workspace.id, { draftWaitMs: 300 });
    store.updatePane(workspace.id, advisor.id, { command: process.execPath, args: ['-e', 'process.stdin.resume()'] });
    const rule = store.createPatrol(workspace.id, { ...radar, kind: 'command', command: 'echo change',
      targetPaneId: advisor.id, createTaskOnTrigger: false, wakePaneOnTrigger: true })!;
    vi.spyOn(execUtil, 'runShellCommand').mockResolvedValue({ ...shellSuccess, stdout: 'change' });
    ptyManager.startPane(workspace.id, advisor.id);
    ptyManager.writeInput(advisor.id, 'typing');
    const run = await daemon.patrolEngine.runPatrol(workspace.id, rule.id);
    expect(store.getPatrolStats24h(workspace.id)).toMatchObject({ wakeAttempts: 1, wakeCount: 0 });
    await vi.waitFor(() => expect(ws.events).toContainEqual(expect.objectContaining({
      type: 'handoff:created', handoff: expect.objectContaining({ id: run.triggeredHandoffId, deliveryStatus: 'delivered' }),
      patrolStats24h: expect.objectContaining({ wakeAttempts: 1, wakeCount: 1 }),
    })), { timeout: 3000 });
  });

  it('stops after disabling during PR reconciliation but permits an explicit disabled run', async () => {
    const { daemon, workspace, task, send } = await fixture('single');
    task('review', externalPr(12));
    const patrol = daemon.store.createPatrol(workspace.id, { ...radar, enabled: true, createTaskOnTrigger: true, wakePaneOnTrigger: true })!;
    vi.spyOn(execUtil, 'runShellCommand').mockResolvedValue({ ...shellSuccess, stdout: '#14 @abc1234 New PR' });
    vi.spyOn(execUtil, 'execFileCapture').mockResolvedValue(success('https://github.com/owner/repo'));
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.spyOn(daemon.orchestrator, 'syncExternalPrStatus').mockImplementation(async () => {
      entered.resolve();
      await resume.promise;
      throw new Error('lookup unavailable');
    });
    const run = () => daemon.patrolEngine.runPatrol(workspace.id, patrol.id);
    const pending = run();
    await entered.promise;
    const patch = await send(API_ROUTES.patrol(workspace.id, patrol.id), 'PATCH', { enabled: false });
    resume.resolve();
    expect(patch.status).toBe(200);
    await expect(pending).rejects.toMatchObject({ code: 'PATROL_DISABLED' });
    expect(daemon.store.listTasks(workspace.id)).toHaveLength(1);
    expect(daemon.store.listAlerts(workspace.id)).toEqual([]);
    expect(daemon.store.listHandoffs(workspace.id)).toEqual([]);
    expect((await run()).outcome).toBe('triggered');
  });

  it('checks only absent reviews in the resolved repo and closes only verified terminal PRs', async () => {
    const { daemon, workspace, task } = await fixture('single');
    const closed = task('review', externalPr(12));
    const merged = task('active', externalPr(13));
    const stillOpen = task('ready', externalPr(14));
    const unavailable = task('review', externalPr(15));
    const listed = task('review', externalPr(16));
    const otherRepo = task('review', externalPr(17, 'Other/Repo'));
    const archived = task('ready', externalPr(18));
    daemon.store.updateTask(workspace.id, archived.id, { archived: true });
    const completed = task('done', externalPr(19));
    const local = task('review');
    const patrol = daemon.store.createPatrol(workspace.id, radar)!;
    const output = Array.from({ length: 9 }, (_, index) => {
      const number = index === 8 ? 16 : 100 + index;
      return `#${number} @abc1234 ${'Title '.repeat(20)}(https://github.com/Owner/Repo/pull/${number})`;
    }).join('\n');
    vi.spyOn(execUtil, 'runShellCommand').mockResolvedValue({ ...shellSuccess, stdout: output });
    const mergedSha = 'c'.repeat(40);
    const gh = vi.spyOn(execUtil, 'execFileCapture').mockImplementation(async (file, args) => {
      expect(file).toBe('gh');
      if (args[0] === 'repo') {
        expect(args).toEqual(['repo', 'view', '--json', 'url', '--jq', '.url']);
        return success('https://github.com/owner/repo');
      }
      expect(args).toEqual(['pr', 'view', expect.any(String), '--repo', 'Owner/Repo', '--json', prStatusFields]);
      switch (args[2]) {
        case '12': return prStatus('CLOSED');
        case '13': return prStatus('MERGED', defaultPrHead, { mergeCommit: { oid: mergedSha } });
        case '14': return prStatus('OPEN');
        case '15': return githubTimeout;
        default: throw new Error(`Unexpected PR lookup: ${args[2]}`);
      }
    });
    const run = await daemon.patrolEngine.runPatrol(workspace.id, patrol.id);
    expect(run.outcome).toBe('triggered');
    expect(gh.mock.calls.filter(([, args]) => args[0] === 'pr').map(([, args]) => args[2]).sort()).toEqual(['12', '13', '14', '15']);
    expect(daemon.store.getTask(closed.id)).toMatchObject({ status: 'done', metadata: { externalPr: { remoteCompletion: { state: 'CLOSED' } } } });
    expect(daemon.store.getTask(merged.id)).toMatchObject({ status: 'done', metadata: { externalPr: { remoteCompletion: { state: 'MERGED', mergedSha } } } });
    for (const untouched of [stillOpen, unavailable, listed, otherRepo, completed, local]) {
      expect(daemon.store.getTask(untouched.id)).toEqual(untouched);
    }
    expect(daemon.store.getTask(archived.id)).toMatchObject({ archived: true, status: 'ready' });
  });

  it('uses empty successful results, skips failed probes, and makes no lookups without open external tasks', async () => {
    const { daemon, workspace, task } = await fixture('single');
    const patrol = daemon.store.createPatrol(workspace.id, { ...radar, command: `${radar.command} --repo=Owner/Repo` })!;
    vi.spyOn(execUtil, 'runShellCommand')
      .mockResolvedValueOnce({ ...shellSuccess, exitCode: 1, stderr: 'GitHub is unavailable' })
      .mockResolvedValue(shellSuccess);
    const gh = mockOpenPr().gh;
    const review = task('review', externalPr(12));
    const run = () => daemon.patrolEngine.runPatrol(workspace.id, patrol.id);
    expect((await run()).outcome).toBe('error');
    expect(gh).not.toHaveBeenCalled();
    expect(daemon.store.getTask(review.id)).toEqual(review);

    gh.mockResolvedValueOnce(success('https://github.com/Owner/Repo')).mockResolvedValueOnce(prStatus('CLOSED'));
    expect((await run()).outcome).toBe('quiet');
    expect(gh).toHaveBeenNthCalledWith(1, 'gh', ['repo', 'view', '--json', 'url', '--jq', '.url', '--', 'Owner/Repo'], expect.any(Object));
    expect(daemon.store.getTask(review.id)?.status).toBe('done');
    task('review');
    gh.mockClear();
    expect((await run()).outcome).toBe('quiet');
    expect(gh).not.toHaveBeenCalled();
  });
});

describe('task alert lifecycle', () => {
  it('acknowledges only through the observed alert, including older pages and excluding later blockers', async () => {
    const f = await fixture();
    const task = f.task('review');
    for (let i = 0; i < 101; i++) f.alert(task, 'merge_ready');
    const boundary = f.alert(task, 'review_escalated');
    const fresh = f.alert(task, 'human_input_needed');
    const url = f.daemon.url + API_ROUTES.alertsAckAll(f.workspace.id) + '?beforeId=' + boundary.id;
    const response = await fetch(url, { method: 'POST' });
    expect(await response.json()).toMatchObject({ acknowledgedCount: 102 });
    expect(f.daemon.store.listAlerts(f.workspace.id, { unacknowledgedOnly: true })).toEqual([fresh]);
  });

  it.each(['advisor_synthesizes', 'dual_consensus'] as const)(
    'acknowledges escalation before %s publishes merge readiness', async (mode) => {
      const f = await fixture(mode);
      const task = f.task('review');
      await f.handoff(task, f.reviewA, f.advisor, 'advisor_escalation');
      const escalation = f.daemon.store.listAlerts(f.workspace.id).find((alert) => alert.kind === 'review_escalated')!;
      const input = f.alert(task, 'human_input_needed');
      expect(escalation).toMatchObject({ taskId: task.id, acknowledged: false });

      if (mode === 'dual_consensus') {
        expect((await f.review(task, f.reviewA, 'approved')).status).toBe('review');
        expect(f.daemon.store.getAlert(escalation.id)).toEqual(escalation);
      }
      const approver = mode === 'dual_consensus' ? f.reviewB : f.advisor;
      expect(await f.review(task, approver, 'approved')).toMatchObject({
        status: 'ready', metadata: { escalatedToAdvisor: false },
      });
      await f.expectAcknowledged([escalation], [input]);
      const readiness = f.daemon.store.listAlerts(f.workspace.id).find((alert) => alert.kind === 'merge_ready')!;
      expect(readiness).toMatchObject({ taskId: task.id, acknowledged: false });
      expect(f.ws.events.filter((event) =>
        (event.type === 'alert:updated' && event.alert.id === escalation.id) ||
        (event.type === 'alert:created' && event.alert.id === readiness.id),
      ).map(({ type }) => type)).toEqual(['alert:updated', 'alert:created']);
    },
  );

  const patches: Array<{ status: TaskStatus; change: UpdateTaskRequest; kinds: AlertKind[] }> = [
    { status: 'ready', change: { status: 'done' }, kinds: ['review_escalated', 'merge_ready'] },
    { status: 'active', change: { archived: true }, kinds: ['review_escalated', 'merge_ready'] },
    { status: 'ready', change: { status: 'review' }, kinds: ['merge_ready'] },
    { status: 'ready', change: { status: 'active' }, kinds: ['merge_ready'] },
    { status: 'ready', change: { status: 'inbox' }, kinds: ['merge_ready'] },
    { status: 'review', change: { status: 'ready' }, kinds: ['review_escalated'] },
  ];

  it.each(patches)(
    'acknowledges $kinds on PATCH from $status to $change', async ({ status, change, kinds }) => {
      const f = await fixture();
      const task = f.task(status);
      const alerts = [f.alert(task, 'review_escalated'), f.alert(task, 'merge_ready'), f.alert(task, 'human_input_needed')];
      expect(await f.patch(task, change)).toMatchObject(change);
      await f.patch(task, change);
      await f.expectAcknowledged(
        alerts.filter((alert) => kinds.includes(alert.kind)),
        alerts.filter((alert) => !kinds.includes(alert.kind)),
      );
    },
  );

  it('uses the status at the time a streamed PATCH body finishes', async () => {
    const f = await fixture();
    const task = f.task('active');
    const path = API_ROUTES.task(f.workspace.id, task.id);
    const readiness: Alert[] = [];
    const completed = await streamTaskMutation<TaskResponse>(f.daemon, path, 'PATCH', { status: 'review' }, async () => {
      expect((await f.patch(task, { status: 'ready' })).status).toBe('ready');
      readiness.push(f.alert(task, 'merge_ready'));
    });

    expect(completed.status).toBe(200);
    expect(completed.body.task.status).toBe('review');
    expect(f.daemon.store.getTask(task.id)?.status).toBe('review');
    await f.expectAcknowledged(readiness);
  });

  it('clears both legacy alert kinds when an already archived task is explicitly archived again', async () => {
    const f = await fixture();
    const task = f.task('review');
    expect((await f.patch(task, { archived: true })).archived).toBe(true);
    const escalation = f.alert(task, 'review_escalated');
    const readiness = f.alert(task, 'merge_ready');
    const unrelated = f.alert(task, 'human_input_needed');

    expect((await f.patch(task, { archived: true })).archived).toBe(true);
    await f.expectAcknowledged([escalation, readiness], [unrelated]);
    expect(f.daemon.store.listTaskEvents(task.id).filter((event) => event.type === 'archived')).toHaveLength(1);
  });

  it.each(['PATCH', 'Advisor approval'] as const)('rolls back %s when alert acknowledgement fails', async (via) => {
    const f = await fixture();
    const { store } = f.daemon;
    const task = f.task('review', { escalatedToAdvisor: true });
    const escalation = f.alert(task, 'review_escalated');
    const before = store.getTask(task.id);
    const history = store.listTaskEvents(task.id);
    const send = via === 'PATCH'
      ? () => f.send(API_ROUTES.task(f.workspace.id, task.id), 'PATCH', { status: 'ready' })
      : () => f.send(API_ROUTES.taskReview(f.workspace.id, task.id), 'POST', {
          reviewerPaneId: f.advisor.id, decision: 'approved', summary: 'Approved with checks',
        });
    const recover = failAcknowledgement(f.daemon);
    const failed = await send();

    expect(failed.status).toBe(500);
    expect(await failed.text()).toContain('injected alert acknowledgement failure');
    expect(store.getTask(task.id)).toEqual(before);
    expect(store.listTaskEvents(task.id)).toEqual(history);
    await f.expectAcknowledged([], [escalation]);
    expect(f.ws.events.filter((event) => event.type === 'board:updated' || event.type === 'alert:created')).toEqual([]);

    recover();
    const retry = await send();
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ task: { status: 'ready' } });
    expect(store.listTaskEvents(task.id).filter((event) => event.type === 'status_changed')).toHaveLength(1);
    if (via === 'Advisor approval') {
      expect(store.getTask(task.id)?.reviewVerdicts).toMatchObject([{ decision: 'approved', reviewerPaneId: f.advisor.id }]);
      expect(store.listTaskEvents(task.id).filter((event) => event.type === 'review_recorded')).toHaveLength(1);
    }
    await f.expectAcknowledged([escalation]);
  });

  it.each([
    { kind: 'review_recorded', table: 'task_events', column: 'type' },
    { kind: 'merge_ready', table: 'alerts', column: 'kind' },
  ])('rolls back approval when inserting $kind fails, then records it once on retry', async ({ kind, table, column }) => {
    const f = await fixture();
    const { database, store } = f.daemon;
    const headSha = initRepo(f.workspace.repoPath);
    const task = f.task('review', { escalatedToAdvisor: true });
    const before = store.updateTask(f.workspace.id, task.id, { branchName: 'main' });
    const escalation = f.alert(task, 'review_escalated');
    const history = store.listTaskEvents(task.id);
    const request: RecordReviewRequest = {
      reviewerPaneId: f.advisor.id, decision: 'approved', headSha, summary: 'Approved with checks',
    };
    const approve = () => f.send(API_ROUTES.taskReview(f.workspace.id, task.id), 'POST', request);
    database.db.exec(`CREATE TEMP TRIGGER fail_review_insert BEFORE INSERT ON ${table}
      WHEN NEW.${column} = '${kind}' BEGIN SELECT RAISE(ABORT, 'injected review insert failure'); END`);

    const failed = await approve();
    expect(failed.status).toBe(500);
    expect(await failed.text()).toContain('injected review insert failure');
    expect(store.getTask(task.id)).toEqual(before);
    expect(store.listTaskEvents(task.id)).toEqual(history);
    expect(store.listAlerts(f.workspace.id)).toEqual([escalation]);
    const published = () => f.ws.events.filter((event) =>
      event.type === 'alert:updated' || event.type === 'alert:created' || event.type === 'board:updated',
    );
    await f.ws.flush();
    expect(published()).toEqual([]);

    database.db.exec('DROP TRIGGER fail_review_insert');
    const retried = await approve();
    expect(retried.status).toBe(200);
    const { verdict, task: updated } = (await retried.json()) as RecordReviewResponse;
    expect(verdict).toMatchObject({ decision: 'approved', headSha, summary: request.summary });
    expect(updated).toMatchObject({ status: 'ready', reviewedSha: headSha, reviewVerdicts: [verdict] });
    expect(store.listTaskEvents(task.id).filter((event) => event.type === 'review_recorded')).toMatchObject([
      { payload: { decision: 'approved', headSha } },
    ]);
    const readiness = store.listAlerts(f.workspace.id, { unacknowledgedOnly: true });
    expect(readiness).toMatchObject([{ taskId: task.id, kind: 'merge_ready', acknowledged: false }]);
    await f.expectAcknowledged([escalation]);
    expect(published()).toMatchObject([
      { type: 'alert:updated', alert: { id: escalation.id, acknowledged: true } },
      { type: 'alert:created', alert: { id: readiness[0].id, kind: 'merge_ready', acknowledged: false } },
      { type: 'board:updated', reason: 'task_updated', task: { id: task.id, status: 'ready' } },
    ]);
  });

  it('previews and retries the original squash after Git removed its worktree and SQLite rolled back', async () => {
    const f = await fixture();
    const { store } = f.daemon;
    const workspace = store.updateWorkspace(f.workspace.id, { worktreeEnabled: true, defaultBranch: 'main' })!;
    const repo = workspace.repoPath;
    initRepo(repo);
    const task = f.task('ready');
    const { worktreePath, branchName } = await f.daemon.gitManager.ensureTaskWorktree(workspace, task);
    writeFileSync(join(worktreePath, 'task-change.txt'), 'change for SQLite rollback test\n');
    git(worktreePath, ['add', 'task-change.txt']);
    git(worktreePath, ['commit', '-m', 'Implement task change']);
    const expectedHeadSha = git(worktreePath, ['rev-parse', 'HEAD']);
    const escalation = f.alert(task, 'review_escalated');
    const readiness = f.alert(task, 'merge_ready');
    const input = f.alert(task, 'human_input_needed');
    const before = store.getTask(task.id);
    const history = store.listTaskEvents(task.id);
    const send = (sha = expectedHeadSha, strategy: MergeStrategy = 'squash') => f.send(API_ROUTES.taskMerge(workspace.id, task.id), 'POST', {
      expectedHeadSha: sha, strategy, confirmHumanApproval: true, cleanupWorktree: true,
    });
    await f.ws.flush();
    f.ws.events.length = 0;
    const recover = failAcknowledgement(f.daemon);
    const failed = await send();

    expect(failed.status).toBe(500);
    expect(await failed.text()).toContain('injected alert acknowledgement failure');
    expect(store.getTask(task.id)).toEqual(before);
    expect(store.listTaskEvents(task.id)).toEqual(history);
    await f.expectAcknowledged([], [escalation, readiness, input]);
    expect(f.ws.events.filter((event) => event.type === 'board:updated' || event.type === 'alert:created')).toEqual([]);
    expect(existsSync(worktreePath)).toBe(false);
    expect(git(repo, ['branch', '--list', branchName])).toBe('');
    expect(git(repo, ['show', 'HEAD:task-change.txt'])).toBe('change for SQLite rollback test');
    const mergedSha = git(repo, ['rev-parse', 'HEAD']);

    recover();
    const wrongSha = `${expectedHeadSha[0] === '0' ? '1' : '0'}${expectedHeadSha.slice(1)}`;
    const rejected = await send(wrongSha);
    expect(rejected.status).toBe(409);
    expect(await rejected.text()).toContain('SHA_MISMATCH');
    const loadPreview = () => fetch(`${f.daemon.url}${API_ROUTES.taskMergePreview(workspace.id, task.id)}`);
    git(repo, ['branch', branchName, mergedSha]);
    const changedBranch = await loadPreview();
    expect(changedBranch.status).toBe(409);
    expect(await changedBranch.text()).toContain('MERGE_FINALIZATION_PENDING');
    git(repo, ['branch', '-d', branchName]);

    store.updateTask(workspace.id, task.id, { branchName: 'other-checkout' });
    const changedCheckout = await loadPreview();
    expect(changedCheckout.status).toBe(409);
    expect(await changedCheckout.text()).toContain('The task checkout changed');
    store.updateTask(workspace.id, task.id, { branchName });

    git(repo, ['commit', '--allow-empty', '-m', 'Another commit after the squash']);
    const targetSha = git(repo, ['rev-parse', 'HEAD']);
    writeFileSync(join(repo, 'uncommitted.txt'), 'Unrelated local change\n');
    const response = await loadPreview();
    expect(response.status).toBe(200);
    const { preview } = (await response.json()) as MergePreviewResponse;
    expect(preview).toMatchObject({
      sourceBranch: branchName, targetBranch: 'main', headSha: expectedHeadSha, targetSha,
      canMerge: true, pendingFinalizationStrategy: 'squash', hasMainRepoChanges: true,
      warnings: [expect.stringContaining('Git merge already completed')],
    });
    const wrongStrategy = await send(preview.headSha, 'merge');
    expect(wrongStrategy.status).toBe(409);
    expect(await wrongStrategy.text()).toContain('original strategy');

    const retry = await send(preview.headSha, preview.pendingFinalizationStrategy);
    expect(retry.status).toBe(200);
    const { result, task: updated } = (await retry.json()) as MergeTaskResponse;
    expect(result).toMatchObject({ mergedSha, headSha: expectedHeadSha, worktreeCleaned: true });
    expect(updated).toMatchObject({ status: 'done', mergedSha });
    expect(updated.worktreePath).toBeUndefined();
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(targetSha);
    expect(store.listTaskEvents(task.id).filter((event) => event.type === 'merged'))
      .toMatchObject([{ payload: { mergedSha, worktreeCleaned: true } }]);
    await f.expectAcknowledged([escalation, readiness], [input]);
    expect(f.ws.events.filter((event) => event.type === 'board:updated'))
      .toMatchObject([{ reason: 'task_merged', task: { id: task.id, status: 'done' } }]);
  });

  it.each([
    { via: 'approval', withAdvisor: true, completed: { archived: true } },
    { via: 'review', withAdvisor: true, completed: { archived: true } },
    { via: 'review', withAdvisor: false, completed: { archived: true } },
    { via: 'handoff', withAdvisor: true, completed: { archived: true } },
    { via: 'handoff', withAdvisor: false, completed: { archived: true } },
    { via: 'review', withAdvisor: false, completed: { status: 'done' } },
    { via: 'handoff', withAdvisor: false, completed: { status: 'done' } },
  ] as const)('retains late $via audit after $completed with Advisor=$withAdvisor', async ({ via, withAdvisor, completed }) => {
    const f = await fixture('advisor_synthesizes', withAdvisor);
    const { store } = f.daemon;
    const task = f.task('review');
    const escalation = f.alert(task, 'review_escalated');
    const readiness = f.alert(task, 'merge_ready');
    const approved = via === 'approval';
    const path = via === 'handoff' ? API_ROUTES.taskHandoff(f.workspace.id, task.id) : API_ROUTES.taskReview(f.workspace.id, task.id);
    const payload = via === 'handoff'
      ? { fromPaneId: f.reviewA.id, toPaneId: f.advisor?.id ?? f.dev.id, kind: 'advisor_escalation', message: 'Late escalation' }
      : { reviewerPaneId: approved ? f.advisor.id : f.reviewA.id, decision: approved ? 'approved' : 'escalated', summary: 'Late verdict', notifyPaneId: approved ? f.dev.id : undefined };
    const response = await streamTaskMutation<RecordReviewResponse>(f.daemon, path, 'POST', payload, async () => {
      expect(await f.patch(task, completed)).toMatchObject(completed);
      await f.expectAcknowledged([escalation, readiness]);
    });

    expect(response.status).toBe(200);
    expect(response.body.task).toMatchObject(completed);
    expect(store.getTask(task.id)).toMatchObject(completed);
    const history = store.listTaskEvents(task.id);
    if (via !== 'handoff') {
      expect(response.body.verdict.decision).toBe(approved ? 'approved' : 'escalated');
      expect(store.getTask(task.id)?.reviewVerdicts).toContainEqual(response.body.verdict);
      expect(history).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'review_recorded' })]));
    }
    if (!approved) expect(history).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'escalated' })]));
    if (via === 'handoff' || withAdvisor) {
      expect(response.body.handoff).toMatchObject({ taskId: task.id, kind: approved ? 'review_approved' : 'advisor_escalation' });
      expect(store.listHandoffs(f.workspace.id, { taskId: task.id })).toContainEqual(response.body.handoff);
    }
    await f.expectAcknowledged([escalation, readiness]);
    expect(store.listAlerts(f.workspace.id, { unacknowledgedOnly: true })).toEqual([]);
    expect(f.ws.events.filter((event) => event.type === 'alert:created')).toEqual([]);
  });

  it.each(['review', 'handoff'] as const)('uses the archived task after %s escalation delivery resumes', async (via) => {
    const f = await fixture();
    const task = f.task('review');
    const previous = f.alert(task, 'review_escalated');
    const { orchestrator, store } = f.daemon;
    const sendToPane = orchestrator.sendToPane.bind(orchestrator);
    const sent = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const spy = vi.spyOn(orchestrator, 'sendToPane').mockImplementationOnce(async (...args) => {
      const handoff = await sendToPane(...args);
      sent.resolve();
      await resume.promise;
      return handoff;
    });
    const operation = via === 'review' ? f.review(task, f.reviewA, 'escalated')
      : f.handoff(task, f.reviewA, f.advisor, 'advisor_escalation');
    try {
      await Promise.race([sent.promise, operation.then(() => { throw new Error('Escalation skipped pane delivery'); })]);
      expect((await f.patch(task, { archived: true })).archived).toBe(true);
      await f.expectAcknowledged([previous]);
    } finally {
      resume.resolve();
      spy.mockRestore();
    }

    expect((await operation).archived).toBe(true);
    expect(store.listHandoffs(f.workspace.id, { taskId: task.id })).toMatchObject([{ kind: 'advisor_escalation' }]);
    expect(store.listTaskEvents(task.id)).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'escalated' })]));
    await f.expectAcknowledged([previous]);
    expect(store.listAlerts(f.workspace.id, { unacknowledgedOnly: true })).toEqual([]);
    expect(f.ws.events.filter((event) => event.type === 'alert:created')).toEqual([]);
    expect(f.ws.events.filter((event) => event.type === 'board:updated').at(-1))
      .toMatchObject({ task: { id: task.id, archived: true } });
  });

  it('does not recreate an escalation when a streamed handoff outlives task deletion', async () => {
    const f = await fixture();
    const task = f.task('review');
    const previous = f.alert(task, 'review_escalated');
    const payload = { fromPaneId: f.reviewA.id, toPaneId: f.advisor.id, kind: 'advisor_escalation', message: 'Late escalation' };
    const response = await streamTaskMutation(f.daemon, API_ROUTES.taskHandoff(f.workspace.id, task.id), 'POST', payload, async () => {
      const deleted = await fetch(`${f.daemon.url}${API_ROUTES.task(f.workspace.id, task.id)}`, { method: 'DELETE' });
      expect(deleted.status).toBe(200);
    });

    expect(response.status).toBe(404);
    expect(f.daemon.store.getTask(task.id)).toBeUndefined();
    await f.expectAcknowledged([previous]);
    expect(f.daemon.store.listAlerts(f.workspace.id, { unacknowledgedOnly: true })).toEqual([]);
    expect(f.ws.events.filter((event) => event.type === 'alert:created')).toEqual([]);
  });

  it('resolves an escalation when the Advisor advances the task by approval handoff', async () => {
    const f = await fixture();
    const task = f.task('review');
    const escalation = f.alert(task, 'review_escalated');
    const readiness = f.alert(task, 'merge_ready');
    expect((await f.handoff(task, f.advisor, f.dev, 'review_approved')).status).toBe('ready');
    await f.expectAcknowledged([escalation], [readiness]);
  });

  it.each(['review request', 'approval without consensus', 'changes requested'] as const)(
    'acknowledges merge readiness when %s moves the task out of ready', async (action) => {
      const f = await fixture('dual_consensus');
      const task = f.task('ready');
      const escalation = f.alert(task, 'review_escalated');
      const readiness = f.alert(task, 'merge_ready');
      if (action === 'review request') {
        expect((await f.handoff(task, f.dev, f.reviewA, 'review_request')).status).toBe('review');
      } else if (action === 'approval without consensus') {
        expect((await f.handoff(task, f.reviewA, f.dev, 'review_approved')).status).toBe('review');
      } else {
        expect((await f.review(task, f.reviewA, 'changes_requested')).status).toBe('active');
      }
      await f.expectAcknowledged([readiness], [escalation]);
    },
  );

  it.each([
    { via: 'review', status: 'ready' },
    { via: 'handoff', status: 'review' },
  ] as const)('resolves the escalation when the Advisor requests rework by $via', async ({ via, status }) => {
    const f = await fixture();
    const task = f.task(status, { escalatedToAdvisor: true, needsHumanReview: true, retained: 'value' });
    const alerts = [f.alert(task, 'review_escalated')];
    if (status === 'ready') alerts.push(f.alert(task, 'merge_ready'));
    const updated = via === 'review'
      ? await f.review(task, f.advisor, 'changes_requested')
      : await f.handoff(task, f.advisor, f.dev, 'review_feedback');
    expect(updated).toMatchObject({
      status: 'active', metadata: { escalatedToAdvisor: false, needsHumanReview: false, retained: 'value' },
    });
    await f.expectAcknowledged(alerts);
  });

  it.each(['delete', 'transfer'] as const)('publishes exactly one acknowledgement per source-task alert on %s', async (action) => {
    const f = await fixture();
    const task = f.task('review');
    const { store } = f.daemon;
    const previouslyRead = store.acknowledgeAlert(f.workspace.id, f.alert(task, 'review_escalated').id)!;
    const openAlerts = [f.alert(task, 'review_escalated'), f.alert(task, 'merge_ready'), f.alert(task, 'human_input_needed')];
    const otherTask = f.alert(f.task('active'), 'review_escalated');
    const paneOnly = store.createAlert({
      workspaceId: f.workspace.id, paneId: f.dev.id, kind: 'human_input_needed', severity: 'warning', title: 'Pane input', message: '',
    });
    const targetClient = await subscribe(f.daemon, f.target.id);
    const path = action === 'delete'
      ? API_ROUTES.task(f.workspace.id, task.id)
      : API_ROUTES.taskTransfer(f.workspace.id, task.id);
    const send = () => fetch(`${f.daemon.url}${path}`, action === 'delete' ? { method: 'DELETE' } : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetWorkspaceId: f.target.id }),
    });

    expect((await send()).status).toBe(200);
    expect(store.getTask(task.id)).toBeUndefined();
    expect((await send()).status).toBe(404);
    await f.expectAcknowledged(openAlerts, [previouslyRead, otherTask, paneOnly]);
    expect(store.listAlerts(f.workspace.id, { unacknowledgedOnly: true }).map(({ id }) => id).sort())
      .toEqual([otherTask.id, paneOnly.id].sort());
    expect(store.listAlerts(f.target.id)).toEqual([]);
    await targetClient.flush();
    expect(targetClient.updates()).toEqual([]);
  });

  it('delivers routine Dev/Review advisor_report handoffs with task context & language reminder without creating review_escalated alerts or escalatedToAdvisor metadata, while preserving true escalation alerts', async () => {
    const f = await fixture();
    const { store, orchestrator } = f.daemon;

    // 1. Routine Dev -> Advisor report on an active task
    const activeTask = f.task('active');
    const devReport = await orchestrator.handoffTask(f.workspace.id, activeTask.id, {
      fromPaneId: f.dev.id,
      toPaneId: f.advisor.id,
      kind: 'advisor_report',
      message: 'Implemented fix and verified all checks.',
    });
    expect(devReport.escalated).toBe(false);
    expect(devReport.handoff.kind).toBe('advisor_report');
    expect(devReport.handoff.escalatedToAdvisor).toBe(false);
    expect(devReport.handoff.message).toContain(`Task: ${activeTask.id}`);
    expect(devReport.handoff.message).toContain('Implemented fix and verified all checks.');
    expect(devReport.handoff.message).toMatch(/language|reply|Respond/i);
    expect(devReport.handoff.message).not.toContain('[Advisor Escalation]');
    expect(devReport.task.status).toBe('active');
    expect(devReport.task.metadata?.escalatedToAdvisor).not.toBe(true);
    expect(
      store.listAlerts(f.workspace.id).filter((a) => a.kind === 'review_escalated'),
    ).toEqual([]);
    expect(
      store.listTaskEvents(activeTask.id).some((e) => e.type === 'escalated'),
    ).toBe(false);
    expect(
      store.listTaskEvents(activeTask.id).some((e) => e.type === 'handoff'),
    ).toBe(true);

    // 2. Routine Review -> Advisor report on a ready task MUST NOT demote ready -> review or raise review_escalated
    const readyTask = f.task('ready');
    const reviewReport = await orchestrator.handoffTask(f.workspace.id, readyTask.id, {
      fromPaneId: f.reviewA.id,
      toPaneId: f.advisor.id,
      kind: 'advisor_report',
      message: 'Review approved for ready task.',
    });
    expect(reviewReport.escalated).toBe(false);
    expect(reviewReport.handoff.kind).toBe('advisor_report');
    expect(reviewReport.handoff.escalatedToAdvisor).toBe(false);
    expect(reviewReport.task.status).toBe('ready');
    expect(reviewReport.task.metadata?.escalatedToAdvisor).not.toBe(true);
    expect(
      store.listAlerts(f.workspace.id).filter((a) => a.kind === 'review_escalated'),
    ).toEqual([]);

    // 3. Explicit advisor_escalation STILL escalates, marks escalatedToAdvisor, records escalated event & raises review_escalated alert
    const explicitEsc = await orchestrator.handoffTask(f.workspace.id, activeTask.id, {
      fromPaneId: f.dev.id,
      toPaneId: f.advisor.id,
      kind: 'advisor_escalation',
      message: 'Scope ambiguity requires Advisor decision.',
    });
    expect(explicitEsc.escalated).toBe(true);
    expect(explicitEsc.handoff.kind).toBe('advisor_escalation');
    expect(explicitEsc.handoff.escalatedToAdvisor).toBe(true);
    expect(explicitEsc.task.status).toBe('review');
    expect(explicitEsc.task.metadata?.escalatedToAdvisor).toBe(true);
    expect(
      store
        .listAlerts(f.workspace.id, { unacknowledgedOnly: true })
        .filter((a) => a.kind === 'review_escalated' && a.taskId === activeTask.id),
    ).toHaveLength(1);
    expect(
      store.listTaskEvents(activeTask.id).some((e) => e.type === 'escalated'),
    ).toBe(true);

    // 4. Review-round cap exceeded (fixture sets maxReviewRounds: 3) STILL auto-escalates with review_escalated alert
    const capTask = f.task('review');
    for (let round = 1; round <= 2; round += 1) {
      const bounce = await orchestrator.handoffTask(f.workspace.id, capTask.id, {
        fromPaneId: f.reviewA.id,
        toPaneId: f.dev.id,
        kind: 'review_feedback',
        message: `Round ${round} feedback.`,
      });
      expect(bounce.escalated).toBe(false);
    }
    const capBounce = await orchestrator.handoffTask(f.workspace.id, capTask.id, {
      fromPaneId: f.reviewA.id,
      toPaneId: f.dev.id,
      kind: 'review_feedback',
      message: 'Third round still blocked.',
    });
    expect(capBounce.escalated).toBe(true);
    expect(capBounce.handoff.kind).toBe('advisor_escalation');
    expect(
      store
        .listAlerts(f.workspace.id, { unacknowledgedOnly: true })
        .filter((a) => a.kind === 'review_escalated' && a.taskId === capTask.id),
    ).toHaveLength(1);
  });
});
