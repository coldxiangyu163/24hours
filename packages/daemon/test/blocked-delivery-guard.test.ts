import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  API_ROUTES,
  PANE_BLOCKED_ERROR_CODE,
  PANE_WAITING_INPUT_ERROR_CODE,
  type CreateHandoffResponse,
  type SendPaneMessageResponse,
  type WsServerEvent,
} from '@24hours/shared';
import { startDaemonServer, type DaemonServerHandle } from '../src/index.js';

const tempDirs: string[] = [];
const handles: DaemonServerHandle[] = [];
const sockets: WebSocket[] = [];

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
  writeFileSync(join(dir, 'README.md'), '# Guard Test Repo\n', 'utf8');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'initial commit']);
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  stepMs = 20,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return predicate();
}

function connectWs(url: string): Promise<{ ws: WebSocket; events: WsServerEvent[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    sockets.push(ws);
    const events: WsServerEvent[] = [];
    ws.on('message', (raw) => {
      try {
        events.push(JSON.parse(raw.toString()) as WsServerEvent);
      } catch {
        // ignore
      }
    });
    ws.once('open', () => resolve({ ws, events }));
    ws.once('error', reject);
  });
}

function makeStdinCapturePane(
  name: string,
  role: 'dev' | 'review' | 'advisor',
  captureFile: string,
  order: number,
  startupStdout?: string,
  adapterId = 'shell',
  rawStdin = false,
) {
  const startupLine = startupStdout
    ? `process.stdout.write(${JSON.stringify(startupStdout)});`
    : '';
  const rawModeLine = rawStdin
    ? `if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(true);`
    : '';
  return {
    name,
    role,
    adapterId,
    command: process.execPath,
    args: [
      '-e',
      `const fs = require('node:fs'); ${rawModeLine} ${startupLine} process.stdin.on('data', (chunk) => fs.appendFileSync(${JSON.stringify(captureFile)}, chunk)); setInterval(() => {}, 60000);`,
    ],
    permissionScope: role === 'dev' ? ('workspace-write' as const) : ('read-only' as const),
    autoRestart: false,
    persistent: false,
    order,
  };
}

afterEach(async () => {
  while (sockets.length > 0) {
    const ws = sockets.pop()!;
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
  while (handles.length > 0) {
    const h = handles.pop()!;
    await h.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Task #28: Automated delivery waiting_input / blocked guardrails', () => {
  it('blocks direct send and task handoff into waiting_input / blocked panes with 0 PTY bytes written, persists & broadcasts failure, and avoids bogus task progression', async () => {
    const root = createTempDir('24h-t28-direct-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    const captureFile = join(root, 'dev-stdin.log');
    initGitRepo(repoDir);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Blocked Direct Guard',
      repoPath: repoDir,
      worktreeEnabled: true,
      maxReviewRounds: 3,
      panes: [
        makeStdinCapturePane('Dev', 'dev', captureFile, 0),
        makeStdinCapturePane('Review', 'review', join(root, 'rev-stdin.log'), 1),
      ],
    });
    const devPane = ws.panes.find((p) => p.role === 'dev')!;
    const reviewPane = ws.panes.find((p) => p.role === 'review')!;

    daemon.ptyManager.startPane(ws.id, devPane.id);
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'idle', 'manual');

    const { ws: socket, events } = await connectWs(
      daemon.url.replace(/^http/, 'ws') + API_ROUTES.WS,
    );
    socket.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId: ws.id }));
    await new Promise((r) => setTimeout(r, 40));

    // 1. Transition Dev to waiting_input via PermissionRequest hook
    daemon.ptyManager.handleHookEvent({
      workspaceId: ws.id,
      paneId: devPane.id,
      event: 'PermissionRequest',
      detail: 'Allow rm -rf build/?',
    });
    expect(daemon.ptyManager.getPaneState(devPane).status).toBe('waiting_input');

    // Direct /send even with respectDraftShield: false MUST still be blocked (职责分离)
    const sendWaitRes = await fetch(`${daemon.url}${API_ROUTES.paneSend(ws.id, devPane.id)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'yes',
        respectDraftShield: false,
      }),
    });
    expect(sendWaitRes.status).toBe(200);
    const sendWaitBody = (await sendWaitRes.json()) as SendPaneMessageResponse;
    expect(sendWaitBody.handoff.deliveryStatus).toBe('failed');
    expect(sendWaitBody.handoff.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);
    expect(sendWaitBody.handoff.deliveryError).toContain('Allow rm -rf build/?');
    expect(sendWaitBody.handoff.deliveryError).toContain('--force');

    // Verify SQLite persistence & WebSocket broadcast
    const persisted = daemon.store.getHandoff(sendWaitBody.handoff.id)!;
    expect(persisted.deliveryStatus).toBe('failed');
    expect(persisted.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);
    expect(
      await waitForCondition(() =>
        events.some(
          (ev) =>
            ev.type === 'handoff:created' &&
            ev.handoff.id === sendWaitBody.handoff.id &&
            ev.handoff.deliveryStatus === 'failed' &&
            Boolean(ev.handoff.deliveryError?.includes(PANE_WAITING_INPUT_ERROR_CODE)),
        ),
      ),
    ).toBe(true);

    // Task handoff (assign) on inbox task MUST NOT move task to active or provision a worktree when Dev is waiting_input
    const inboxTask = daemon.store.createTask(ws.id, {
      title: 'Do not advance on blocked assign',
      status: 'inbox',
    })!;
    const assignHandoffRes = await fetch(
      `${daemon.url}${API_ROUTES.taskHandoff(ws.id, inboxTask.id)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fromPaneId: reviewPane.id,
          toPaneId: devPane.id,
          kind: 'assign',
          message: 'Please start work',
        }),
      },
    );
    expect(assignHandoffRes.status).toBe(200);
    const assignHandoffBody = (await assignHandoffRes.json()) as CreateHandoffResponse;
    expect(assignHandoffBody.handoff.deliveryStatus).toBe('failed');
    expect(assignHandoffBody.handoff.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);
    expect(assignHandoffBody.task.status).toBe('inbox');
    expect(assignHandoffBody.task.assignedPaneId).toBeUndefined();
    expect(assignHandoffBody.task.worktreePath).toBeUndefined();
    expect(daemon.ptyManager.getPaneState(devPane).activeTaskId).toBeUndefined();

    // 2. Transition Dev to blocked via Error hook
    daemon.ptyManager.handleHookEvent({
      workspaceId: ws.id,
      paneId: devPane.id,
      event: 'Error',
      detail: 'Interactive rebase conflict',
    });
    expect(daemon.ptyManager.getPaneState(devPane).status).toBe('blocked');

    const sendBlockedRes = await fetch(`${daemon.url}${API_ROUTES.paneSend(ws.id, devPane.id)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'continue' }),
    });
    expect(sendBlockedRes.status).toBe(200);
    const sendBlockedBody = (await sendBlockedRes.json()) as SendPaneMessageResponse;
    expect(sendBlockedBody.handoff.deliveryStatus).toBe('failed');
    expect(sendBlockedBody.handoff.deliveryError).toContain(PANE_BLOCKED_ERROR_CODE);
    expect(sendBlockedBody.handoff.deliveryError).toContain('Interactive rebase conflict');

    // Review feedback handoff into blocked Dev MUST NOT burn reviewRound or change status
    const reviewTask = daemon.store.createTask(ws.id, {
      title: 'Under review task',
      status: 'review',
    })!;
    daemon.store.updateTask(ws.id, reviewTask.id, { reviewRound: 1 });
    const fbRes = await fetch(`${daemon.url}${API_ROUTES.taskHandoff(ws.id, reviewTask.id)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        fromPaneId: reviewPane.id,
        toPaneId: devPane.id,
        kind: 'review_feedback',
        message: 'Fix edge case',
      }),
    });
    expect(fbRes.status).toBe(200);
    const fbBody = (await fbRes.json()) as CreateHandoffResponse;
    expect(fbBody.handoff.deliveryStatus).toBe('failed');
    expect(fbBody.handoff.deliveryError).toContain(PANE_BLOCKED_ERROR_CODE);
    expect(fbBody.task.status).toBe('review');
    expect(fbBody.task.reviewRound).toBe(1);

    // Wait briefly and confirm ZERO bytes were ever written into the blocked PTY!
    await new Promise((r) => setTimeout(r, 120));
    expect(existsSync(captureFile)).toBe(false);
  });

  it('intercepts queued deliveries (stoppedQueue, Draft Shield, waitForIdle, submitQueue) when target enters waiting_input / blocked before PTY write', async () => {
    const root = createTempDir('24h-t28-queues-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    const trustCaptureFile = join(root, 'trust-stdin.log');
    const queueCaptureFile = join(root, 'queue-stdin.log');
    initGitRepo(repoDir);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Queued Guard Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
      draftWaitMs: 5_000,
      panes: [
        makeStdinCapturePane(
          'TrustPane',
          'dev',
          trustCaptureFile,
          0,
          'Do you trust the files in this folder? (y/N)\n',
        ),
        makeStdinCapturePane('QueuePane', 'review', queueCaptureFile, 1, '\x1b[?2004hREADY\n'),
      ],
    });
    const trustPane = ws.panes.find((p) => p.name === 'TrustPane')!;
    const queuePane = ws.panes.find((p) => p.name === 'QueuePane')!;

    const { ws: socket, events } = await connectWs(
      daemon.url.replace(/^http/, 'ws') + API_ROUTES.WS,
    );
    socket.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId: ws.id }));
    await new Promise((r) => setTimeout(r, 40));

    // A. stoppedQueue -> pane starts and prints a workspace trust prompt (waiting_input) -> fails with 0 bytes written!
    const stoppedQueueHandoff = await daemon.orchestrator.sendToPane(ws.id, trustPane.id, {
      text: 'DO_NOT_ANSWER_TRUST_PROMPT',
      queueIfStopped: true,
      deliveryMode: 'queue_if_stopped',
    });
    expect(stoppedQueueHandoff.deliveryStatus).toBe('queued');

    daemon.ptyManager.startPane(ws.id, trustPane.id);
    expect(
      await waitForCondition(
        () => daemon.store.getHandoff(stoppedQueueHandoff.id)?.deliveryStatus === 'failed',
        2_500,
      ),
    ).toBe(true);
    const failedStopped = daemon.store.getHandoff(stoppedQueueHandoff.id)!;
    expect(failedStopped.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);
    expect(
      await waitForCondition(() =>
        events.some(
          (ev) =>
            ev.type === 'handoff:created' &&
            ev.handoff.id === stoppedQueueHandoff.id &&
            ev.handoff.deliveryStatus === 'failed',
        ),
      ),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 320));
    expect(existsSync(trustCaptureFile)).toBe(false);

    // Start QueuePane (enables bracketed paste so multiline submit activates submitTimer/submitQueue)
    daemon.ptyManager.startPane(ws.id, queuePane.id);
    expect(
      await waitForCondition(
        () => daemon.ptyManager.getPaneBuffer(queuePane.id).lines.some((line) => line.includes('READY')),
        2_000,
      ),
    ).toBe(true);
    daemon.ptyManager.reportStatus(ws.id, queuePane.id, 'idle', 'manual');

    // B. Draft Shield deferral -> pane transitions to waiting_input -> fails cleanly with 0 automated bytes
    daemon.ptyManager.writeInput(queuePane.id, 'HUMAN_DRAFT', true);
    const draftHandoff = await daemon.orchestrator.sendToPane(ws.id, queuePane.id, {
      text: 'SHOULD_NOT_DELIVER_AFTER_DRAFT',
      respectDraftShield: true,
    });
    expect(draftHandoff.deliveryStatus).toBe('waiting_draft_shield');

    daemon.ptyManager.reportStatus(ws.id, queuePane.id, 'waiting_input', 'hook', 'Approve tool?');
    const failedDraft = daemon.store.getHandoff(draftHandoff.id)!;
    expect(failedDraft.deliveryStatus).toBe('failed');
    expect(failedDraft.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);

    // C. waitForIdle deferral -> pane transitions working -> blocked -> fails cleanly with 0 bytes
    daemon.ptyManager.reportStatus(ws.id, queuePane.id, 'working', 'manual');
    const idleWaitHandoff = await daemon.orchestrator.sendToPane(ws.id, queuePane.id, {
      text: 'SHOULD_NOT_DELIVER_AFTER_IDLE',
      respectDraftShield: false,
      waitForIdle: true,
    });
    expect(idleWaitHandoff.deliveryStatus).toBe('waiting_idle');

    daemon.ptyManager.reportStatus(ws.id, queuePane.id, 'blocked', 'hook', 'Auth expired');
    const failedIdleWait = daemon.store.getHandoff(idleWaitHandoff.id)!;
    expect(failedIdleWait.deliveryStatus).toBe('failed');
    expect(failedIdleWait.deliveryError).toContain(PANE_BLOCKED_ERROR_CODE);

    // D. submitQueue (queued behind an in-flight multiline submit) -> pane enters waiting_input -> queued M2 fails cleanly
    daemon.ptyManager.reportStatus(ws.id, queuePane.id, 'idle', 'manual');
    const firstMsg = await daemon.orchestrator.sendToPane(ws.id, queuePane.id, {
      text: 'FIRST_LINE_1\nFIRST_LINE_2',
      respectDraftShield: false,
    });
    expect(firstMsg.deliveryStatus).toBe('delivered');
    const secondQueued = await daemon.orchestrator.sendToPane(ws.id, queuePane.id, {
      text: 'SHOULD_NOT_DELIVER_FROM_SUBMIT_QUEUE',
      respectDraftShield: false,
    });
    expect(secondQueued.deliveryStatus).toBe('queued');

    daemon.ptyManager.reportStatus(ws.id, queuePane.id, 'waiting_input', 'hook', 'Confirm write');
    const failedQueued = daemon.store.getHandoff(secondQueued.id)!;
    expect(failedQueued.deliveryStatus).toBe('failed');
    expect(failedQueued.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);

    // Wait for firstMsg submit timer to flush cleanly, then inspect captured stdin
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(queuePane.id),
        1_000,
      ),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 120));
    const captured = existsSync(queueCaptureFile) ? readFileSync(queueCaptureFile, 'utf8') : '';
    expect(captured).toContain('HUMAN_DRAFT');
    expect(captured).toContain('FIRST_LINE_1');
    expect(captured).not.toContain('SHOULD_NOT_DELIVER_AFTER_DRAFT');
    expect(captured).not.toContain('SHOULD_NOT_DELIVER_AFTER_IDLE');
    expect(captured).not.toContain('SHOULD_NOT_DELIVER_FROM_SUBMIT_QUEUE');
  });

  it('allows explicit allowWhenBlocked: true (keeping respectDraftShield independent), preserves idle/working/done delivery, and never restricts human keyboard input', async () => {
    const root = createTempDir('24h-t28-allow-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    const captureFile = join(root, 'allow-stdin.log');
    initGitRepo(repoDir);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Allow & Regression Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
      draftWaitMs: 150,
      panes: [makeStdinCapturePane('Dev', 'dev', captureFile, 0)],
    });
    const devPane = ws.panes[0]!;
    daemon.ptyManager.startPane(ws.id, devPane.id);
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'waiting_input', 'hook', 'Need confirmation');

    // 1. Human direct keyboard input is completely unrestricted while waiting_input
    expect(daemon.ptyManager.writeInput(devPane.id, 'HUMAN_REPLY\n', true)).toBe(true);

    // 2. allowWhenBlocked: true + respectDraftShield: true STILL defers for Draft Shield, then delivers!
    const shieldedForced = await daemon.orchestrator.sendToPane(ws.id, devPane.id, {
      text: 'ALLOWED_AFTER_DRAFT_SHIELD',
      respectDraftShield: true,
      allowWhenBlocked: true,
    });
    expect(shieldedForced.deliveryStatus).toBe('waiting_draft_shield');
    expect(
      await waitForCondition(
        () => daemon.store.getHandoff(shieldedForced.id)?.deliveryStatus === 'delivered',
        1_500,
      ),
    ).toBe(true);
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(devPane.id),
        1_000,
      ),
    ).toBe(true);

    // 3. allowWhenBlocked: true + respectDraftShield: false delivers immediately into blocked pane
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'blocked', 'hook', 'Manual block');
    const immediateForced = await daemon.orchestrator.sendToPane(ws.id, devPane.id, {
      text: 'FORCED_INTO_BLOCKED',
      respectDraftShield: false,
      allowWhenBlocked: true,
    });
    expect(immediateForced.deliveryStatus).toBe('delivered');
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(devPane.id),
        1_000,
      ),
    ).toBe(true);

    // 4. Task handoff with allowWhenBlocked: true delivers AND advances task state normally
    const task = daemon.store.createTask(ws.id, {
      title: 'Forced assign task',
      status: 'inbox',
    })!;
    const forcedHandoff = await daemon.orchestrator.handoffTask(ws.id, task.id, {
      toPaneId: devPane.id,
      kind: 'assign',
      message: 'FORCED_TASK_ASSIGN',
      respectDraftShield: false,
      allowWhenBlocked: true,
    });
    expect(forcedHandoff.handoff.deliveryStatus).toBe('delivered');
    expect(forcedHandoff.task.status).toBe('active');
    expect(forcedHandoff.task.assignedPaneId).toBe(devPane.id);
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(devPane.id),
        1_000,
      ),
    ).toBe(true);

    // 5. Normal idle / working / done statuses deliver normally without allowWhenBlocked
    for (const status of ['idle', 'working', 'done'] as const) {
      daemon.ptyManager.reportStatus(ws.id, devPane.id, status, 'manual');
      const res = await daemon.orchestrator.sendToPane(ws.id, devPane.id, {
        text: `NORMAL_${status.toUpperCase()}`,
        respectDraftShield: false,
      });
      expect(res.deliveryStatus).toBe('delivered');
      expect(
        await waitForCondition(
          () => !daemon.ptyManager.hasPendingAutomatedDeliveries(devPane.id),
          1_000,
        ),
      ).toBe(true);
    }

    // Confirm all expected payloads reached PTY stdin
    expect(
      await waitForCondition(() => {
        if (!existsSync(captureFile)) return false;
        const text = readFileSync(captureFile, 'utf8');
        return (
          text.includes('HUMAN_REPLY') &&
          text.includes('ALLOWED_AFTER_DRAFT_SHIELD') &&
          text.includes('FORCED_INTO_BLOCKED') &&
          text.includes('FORCED_TASK_ASSIGN') &&
          text.includes('NORMAL_IDLE') &&
          text.includes('NORMAL_WORKING') &&
          text.includes('NORMAL_DONE')
        );
      }, 2_000),
    ).toBe(true);
  });

  it('rechecks blocked state before delayed \\r submit, writes 0 bytes after transition, and settles delivery as failed', async () => {
    const root = createTempDir('24h-t28-delayed-cr-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    const captureFile = join(root, 'raw-stdin.log');
    initGitRepo(repoDir);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Delayed Submit Guard',
      repoPath: repoDir,
      worktreeEnabled: false,
      panes: [
        makeStdinCapturePane('Dev', 'dev', captureFile, 0, '\x1b[?2004hREADY\n', 'shell', true),
      ],
    });
    const devPane = ws.panes[0]!;
    daemon.ptyManager.startPane(ws.id, devPane.id);
    expect(
      await waitForCondition(
        () =>
          daemon.ptyManager.getPaneBuffer(devPane.id).lines.some((line) => line.includes('READY')) &&
          daemon.ptyManager.isBracketedPasteEnabled(devPane.id),
        2_000,
      ),
    ).toBe(true);
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'idle', 'manual');

    const { ws: socket, events } = await connectWs(
      daemon.url.replace(/^http/, 'ws') + API_ROUTES.WS,
    );
    socket.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId: ws.id }));
    await new Promise((r) => setTimeout(r, 40));

    // Long multiline payload triggers max 500ms bracketed-paste submitTimer before \r is written
    const longBody = `DELAYED_CR_START\n${'X'.repeat(14_000)}\nDELAYED_CR_END`;
    const handoff = await daemon.orchestrator.sendToPane(ws.id, devPane.id, {
      text: longBody,
      respectDraftShield: false,
    });
    expect(handoff.deliveryStatus).toBe('delivered');
    expect(daemon.ptyManager.hasPendingAutomatedDeliveries(devPane.id)).toBe(true);

    // Wait for pasted body to land in raw PTY stdin before switching status (well under 500ms delay)
    expect(
      await waitForCondition(
        () => existsSync(captureFile) && readFileSync(captureFile, 'utf8').includes('\x1b[201~'),
        400,
        10,
      ),
    ).toBe(true);
    const beforeBlockBuf = readFileSync(captureFile);
    expect(beforeBlockBuf.includes(0x0d)).toBe(false);

    // Transition to waiting_input BEFORE the delayed \r fires
    daemon.ptyManager.handleHookEvent({
      workspaceId: ws.id,
      paneId: devPane.id,
      event: 'PermissionRequest',
      detail: 'Approve tool execution?',
    });

    expect(daemon.ptyManager.hasPendingAutomatedDeliveries(devPane.id)).toBe(false);
    const settled = daemon.store.getHandoff(handoff.id)!;
    expect(settled.deliveryStatus).toBe('failed');
    expect(settled.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);
    expect(
      await waitForCondition(() =>
        events.some(
          (ev) =>
            ev.type === 'handoff:created' &&
            ev.handoff.id === handoff.id &&
            ev.handoff.deliveryStatus === 'failed' &&
            Boolean(ev.handoff.deliveryError?.includes(PANE_WAITING_INPUT_ERROR_CODE)),
        ),
      ),
    ).toBe(true);

    // Wait well past MAX_PROMPT_SUBMIT_DELAY_MS (500ms) and confirm ZERO bytes (and zero 0x0d) were written
    await new Promise((r) => setTimeout(r, 620));
    const afterBlockBuf = readFileSync(captureFile);
    expect(afterBlockBuf.length).toBe(beforeBlockBuf.length);
    expect(afterBlockBuf.includes(0x0d)).toBe(false);
    expect(afterBlockBuf.toString('utf8').endsWith('\x1b[201~')).toBe(true);

    // Positive control: allowWhenBlocked: true still writes the delayed \r even while blocked
    const forcedLong = await daemon.orchestrator.sendToPane(ws.id, devPane.id, {
      text: `FORCED_CR_START\n${'Y'.repeat(4_000)}\nFORCED_CR_END`,
      respectDraftShield: false,
      allowWhenBlocked: true,
    });
    expect(forcedLong.deliveryStatus).toBe('delivered');
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(devPane.id),
        1_500,
      ),
    ).toBe(true);
    expect(
      await waitForCondition(() => readFileSync(captureFile).includes(0x0d), 1_000),
    ).toBe(true);
    expect(daemon.store.getHandoff(forcedLong.id)?.deliveryStatus).toBe('delivered');
  });

  it('rechecks blocked state after async ensureTaskWorktree in both sendToPane and handoffTask before mutating pane or task state', async () => {
    const root = createTempDir('24h-t28-post-wt-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    const captureFile = join(root, 'dev-stdin.log');
    initGitRepo(repoDir);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Post Worktree Guard',
      repoPath: repoDir,
      worktreeEnabled: true,
      maxReviewRounds: 3,
      panes: [
        makeStdinCapturePane('Dev', 'dev', captureFile, 0),
        makeStdinCapturePane('Review', 'review', join(root, 'rev-stdin.log'), 1),
      ],
    });
    const devPane = ws.panes.find((p) => p.role === 'dev')!;
    const reviewPane = ws.panes.find((p) => p.role === 'review')!;
    daemon.ptyManager.startPane(ws.id, devPane.id);
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'idle', 'manual');

    const originalEnsure = daemon.gitManager.ensureTaskWorktree.bind(daemon.gitManager);

    // 1. sendToPane (deliverToPane) -> pane enters waiting_input during ensureTaskWorktree
    const sendTask = daemon.store.createTask(ws.id, {
      title: 'Send post-worktree race',
      status: 'inbox',
    })!;
    let nextHook: (() => void) | undefined = () => {
      daemon.ptyManager.handleHookEvent({
        workspaceId: ws.id,
        paneId: devPane.id,
        event: 'PermissionRequest',
        detail: 'Confirm tool while preparing worktree',
      });
    };
    daemon.gitManager.ensureTaskWorktree = async (workspaceArg, taskArg) => {
      const result = await originalEnsure(workspaceArg, taskArg);
      const hook = nextHook;
      nextHook = undefined;
      hook?.();
      return result;
    };

    const sendRes = await daemon.orchestrator.sendToPane(ws.id, devPane.id, {
      text: 'DO_NOT_SEND_AFTER_WORKTREE',
      taskId: sendTask.id,
      respectDraftShield: false,
    });
    expect(sendRes.deliveryStatus).toBe('failed');
    expect(sendRes.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);
    expect(daemon.ptyManager.getPaneState(devPane).activeTaskId).toBeUndefined();
    expect(daemon.ptyManager.getPaneState(devPane).worktreePath).toBeNull();

    // 2. handoffTask (performHandoff) -> pane enters blocked during ensureTaskWorktree
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'idle', 'manual');
    const handoffTask = daemon.store.createTask(ws.id, {
      title: 'Handoff post-worktree race',
      status: 'inbox',
    })!;
    nextHook = () => {
      daemon.ptyManager.handleHookEvent({
        workspaceId: ws.id,
        paneId: devPane.id,
        event: 'Error',
        detail: 'Blocked while preparing worktree',
      });
    };

    const handoffRes = await daemon.orchestrator.handoffTask(ws.id, handoffTask.id, {
      fromPaneId: reviewPane.id,
      toPaneId: devPane.id,
      kind: 'assign',
      message: 'DO_NOT_HANDOFF_AFTER_WORKTREE',
      respectDraftShield: false,
    });
    expect(handoffRes.handoff.deliveryStatus).toBe('failed');
    expect(handoffRes.handoff.deliveryError).toContain(PANE_BLOCKED_ERROR_CODE);
    expect(handoffRes.escalated).toBe(false);
    expect(handoffRes.task.status).toBe('inbox');
    expect(handoffRes.task.assignedPaneId).toBeUndefined();
    expect(handoffRes.task.reviewRound).toBe(0);

    const persistedTask = daemon.store.getTaskInWorkspace(ws.id, handoffTask.id)!;
    expect(persistedTask.status).toBe('inbox');
    expect(persistedTask.assignedPaneId).toBeUndefined();
    expect(daemon.ptyManager.getPaneState(devPane).activeTaskId).toBeUndefined();
    expect(daemon.ptyManager.getPaneState(devPane).worktreePath).toBeNull();

    await new Promise((r) => setTimeout(r, 120));
    expect(existsSync(captureFile)).toBe(false);
  });

  it('continues draining subsequent allowWhenBlocked: true deliveries after failing blocked queue heads', async () => {
    const root = createTempDir('24h-t28-drain-tail-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    const submitCaptureFile = join(root, 'submit-tail-stdin.log');
    const stoppedCaptureFile = join(root, 'stopped-tail-stdin.log');
    initGitRepo(repoDir);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Drain Tail Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
      panes: [
        makeStdinCapturePane(
          'SubmitTailPane',
          'dev',
          submitCaptureFile,
          0,
          '\x1b[?2004hREADY\n',
          'shell',
          true,
        ),
        makeStdinCapturePane(
          'StoppedTailPane',
          'review',
          stoppedCaptureFile,
          1,
          'Do you trust the files in this folder? (y/N)\n',
        ),
      ],
    });
    const submitPane = ws.panes.find((p) => p.name === 'SubmitTailPane')!;
    const stoppedPane = ws.panes.find((p) => p.name === 'StoppedTailPane')!;

    // A. submitTimer + blocked submitQueue head followed by allowWhenBlocked: true tail
    daemon.ptyManager.startPane(ws.id, submitPane.id);
    expect(
      await waitForCondition(
        () =>
          daemon.ptyManager.getPaneBuffer(submitPane.id).lines.some((l) => l.includes('READY')) &&
          daemon.ptyManager.isBracketedPasteEnabled(submitPane.id),
        2_000,
      ),
    ).toBe(true);
    daemon.ptyManager.reportStatus(ws.id, submitPane.id, 'idle', 'manual');

    const headSubmit = await daemon.orchestrator.sendToPane(ws.id, submitPane.id, {
      text: `HEAD_MULTILINE\n${'Z'.repeat(10_000)}\nHEAD_END`,
      respectDraftShield: false,
    });
    expect(headSubmit.deliveryStatus).toBe('delivered');

    const blockedMid = await daemon.orchestrator.sendToPane(ws.id, submitPane.id, {
      text: 'BLOCKED_MID_SHOULD_FAIL',
      respectDraftShield: false,
    });
    expect(blockedMid.deliveryStatus).toBe('queued');

    const allowedTail = await daemon.orchestrator.sendToPane(ws.id, submitPane.id, {
      text: 'ALLOWED_TAIL_MUST_DRAIN',
      respectDraftShield: false,
      allowWhenBlocked: true,
    });
    expect(allowedTail.deliveryStatus).toBe('queued');

    // Entering waiting_input fails headSubmit & blockedMid and MUST drain allowedTail immediately
    daemon.ptyManager.handleHookEvent({
      workspaceId: ws.id,
      paneId: submitPane.id,
      event: 'PermissionRequest',
      detail: 'Allow edit?',
    });

    expect(daemon.store.getHandoff(headSubmit.id)?.deliveryStatus).toBe('failed');
    expect(daemon.store.getHandoff(blockedMid.id)?.deliveryStatus).toBe('failed');
    expect(
      await waitForCondition(
        () => daemon.store.getHandoff(allowedTail.id)?.deliveryStatus === 'delivered',
        1_000,
      ),
    ).toBe(true);
    expect(
      await waitForCondition(
        () => existsSync(submitCaptureFile) && readFileSync(submitCaptureFile, 'utf8').includes('ALLOWED_TAIL_MUST_DRAIN'),
        1_000,
      ),
    ).toBe(true);
    const submitCaptured = readFileSync(submitCaptureFile, 'utf8');
    expect(submitCaptured).not.toContain('BLOCKED_MID_SHOULD_FAIL');

    // B. stoppedQueue blocked head + allowWhenBlocked: true tail queued behind it in submitQueue
    const stoppedBlockedHead = await daemon.orchestrator.sendToPane(ws.id, stoppedPane.id, {
      text: 'STOPPED_BLOCKED_HEAD',
      queueIfStopped: true,
      deliveryMode: 'queue_if_stopped',
    });
    expect(stoppedBlockedHead.deliveryStatus).toBe('queued');

    daemon.ptyManager.startPane(ws.id, stoppedPane.id);
    // Queue an allowWhenBlocked: true message while stoppedQueue still holds stoppedBlockedHead
    const stoppedAllowedTail = await daemon.orchestrator.sendToPane(ws.id, stoppedPane.id, {
      text: 'STOPPED_ALLOWED_TAIL',
      respectDraftShield: false,
      allowWhenBlocked: true,
    });

    expect(
      await waitForCondition(
        () => daemon.store.getHandoff(stoppedBlockedHead.id)?.deliveryStatus === 'failed',
        2_500,
      ),
    ).toBe(true);
    expect(
      await waitForCondition(
        () => daemon.store.getHandoff(stoppedAllowedTail.id)?.deliveryStatus === 'delivered',
        2_500,
      ),
    ).toBe(true);
    expect(
      await waitForCondition(
        () =>
          existsSync(stoppedCaptureFile) &&
          readFileSync(stoppedCaptureFile, 'utf8').includes('STOPPED_ALLOWED_TAIL'),
        2_000,
      ),
    ).toBe(true);
    expect(readFileSync(stoppedCaptureFile, 'utf8')).not.toContain('STOPPED_BLOCKED_HEAD');
  });
});
