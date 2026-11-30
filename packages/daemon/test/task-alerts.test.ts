import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { type RawData } from 'ws';
import {
  API_ROUTES,
  type Alert,
  type AlertKind,
  type HandoffKind,
  type PaneConfig,
  type RecordReviewRequest,
  type ReviewMode,
  type Task,
  type TaskResponse,
  type TaskStatus,
  type UpdateTaskRequest,
  type WsServerEvent,
} from '@24hours/shared';
import { startDaemonServer, type DaemonServerHandle } from '../src/index.js';

const daemons: DaemonServerHandle[] = [];
const tempDirs: string[] = [];
const paneDefaults = {
  adapterId: 'shell', autoRestart: false, persistent: false,
} as const;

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

async function fixture(reviewMode: ReviewMode = 'advisor_synthesizes') {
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
      { ...paneDefaults, name: 'Advisor', role: 'advisor', permissionScope: 'read-only', order: 3 },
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
  const mutate = async (path: string, method: string, body: object): Promise<Task> => {
    const response = await fetch(`${daemon.url}${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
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
  return { daemon, workspace, target, dev, reviewA, reviewB, advisor, ws, task, alert, patch, review, handoff, expectAcknowledged };
}

afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()!.stop();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('task alert lifecycle', () => {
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
    const originalResolveTask = f.daemon.store.resolveTask.bind(f.daemon.store);
    const routeRead = Promise.withResolvers<void>();
    const spy = vi.spyOn(f.daemon.store, 'resolveTask').mockImplementationOnce((...args) => {
      const resolved = originalResolveTask(...args);
      routeRead.resolve();
      return resolved;
    });
    const body = JSON.stringify({ status: 'review' });
    const pending = request(`${f.daemon.url}${API_ROUTES.task(f.workspace.id, task.id)}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    });
    const response = once(pending, 'response');
    try {
      pending.flushHeaders();
      await routeRead.promise;
      expect((await f.patch(task, { status: 'ready' })).status).toBe('ready');
      const readiness = f.alert(task, 'merge_ready');
      pending.end(body);
      const [completed] = await response;
      completed.resume();
      expect(completed.statusCode).toBe(200);
      expect(f.daemon.store.getTask(task.id)?.status).toBe('review');
      await f.expectAcknowledged([readiness]);
    } finally {
      pending.destroy();
      spy.mockRestore();
    }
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
});
