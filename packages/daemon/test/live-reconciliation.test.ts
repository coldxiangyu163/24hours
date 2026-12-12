import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { API_ROUTES, type Alert, type WsServerEvent } from '@24hours/shared';
import { startDaemonServer, type DaemonServerHandle } from '../src/index.js';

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

function initGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  writeFileSync(join(dir, 'README.md'), '# Live Reconciliation Test Repo\n', 'utf8');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'initial commit']);
  return git(dir, ['rev-parse', 'HEAD']);
}

function makeQuietNodePane(name: string, role: 'advisor' | 'dev' | 'review', order: number) {
  return {
    name,
    role,
    adapterId: 'shell',
    command: process.execPath,
    args: ['-e', 'process.stdin.resume(); setInterval(() => {}, 60000);'],
    permissionScope: role === 'dev' ? ('workspace-write' as const) : ('read-only' as const),
    autoRestart: false,
    persistent: false,
    order,
  };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  stepMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return predicate();
}

async function connectWsEvents(
  daemon: DaemonServerHandle,
  workspaceId: string,
): Promise<{ client: WebSocket; events: WsServerEvent[] }> {
  const events: WsServerEvent[] = [];
  const client = new WebSocket(`${daemon.url.replace(/^http/, 'ws')}/ws`);
  await new Promise<void>((resolve, reject) => {
    client.once('open', () => resolve());
    client.once('error', reject);
  });
  client.on('message', (raw) => {
    events.push(JSON.parse(raw.toString()) as WsServerEvent);
  });
  client.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId }));
  await new Promise((r) => setTimeout(r, 40));
  return { client, events };
}

afterEach(async () => {
  while (handles.length > 0) {
    const handle = handles.pop()!;
    await handle.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Live Reconciliation & Topology Sync', () => {
  it('promotes dual_consensus task to ready, acks stale review_escalated alerts, and gently wakes idle Advisor when Review A is deleted', async () => {
    const root = createTempDir('24h-reconcile-dual-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    initGitRepo(repoDir);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAdvisorWatchdogScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Dual Consensus Squad',
      repoPath: repoDir,
      worktreeEnabled: true,
      reviewMode: 'dual_consensus',
      mergeAuthority: 'advisor',
      draftWaitMs: 15_000,
      panes: [
        makeQuietNodePane('Dev', 'dev', 0),
        makeQuietNodePane('Review A', 'review', 1),
        makeQuietNodePane('Review B', 'review', 2),
        makeQuietNodePane('Advisor', 'advisor', 3),
      ],
    });
    const reviewA = ws.panes.find((p) => p.name === 'Review A')!;
    const reviewB = ws.panes.find((p) => p.name === 'Review B')!;
    const advisor = ws.panes.find((p) => p.role === 'advisor')!;

    daemon.ptyManager.startPane(ws.id, advisor.id);
    daemon.ptyManager.reportStatus(ws.id, advisor.id, 'idle', 'manual');

    const { client, events } = await connectWsEvents(daemon, ws.id);
    try {
      // Task 1: Review B approves current HEAD SHA; Review A never votes
      const task1 = daemon.store.createTask(ws.id, { title: 'Dual review task', status: 'review' })!;
      const wt1 = await daemon.gitManager.ensureTaskWorktree(ws, task1);
      writeFileSync(join(wt1.worktreePath, 'feature.ts'), 'export const ok = true;\n', 'utf8');
      git(wt1.worktreePath, ['add', 'feature.ts']);
      git(wt1.worktreePath, ['commit', '-m', 'feat: add feature']);
      const headSha1 = git(wt1.worktreePath, ['rev-parse', 'HEAD']);

      const v1 = await daemon.orchestrator.recordReview(ws.id, task1.id, {
        reviewerPaneId: reviewB.id,
        decision: 'approved',
        headSha: headSha1,
        summary: 'Review B approved clean diff',
      });
      expect(v1.task.status).toBe('review');

      // Seed a stale review_escalated alert on task1
      const staleAlert = daemon.store.createAlert({
        workspaceId: ws.id,
        taskId: task1.id,
        paneId: advisor.id,
        kind: 'review_escalated',
        severity: 'warning',
        title: 'Escalated while awaiting Review A',
        message: 'Review A stalled',
      });

      // Task 2: Review B approved an OLD SHA, then Dev committed a new SHA -> MUST NOT promote!
      const task2 = daemon.store.createTask(ws.id, { title: 'Stale SHA task', status: 'review' })!;
      const wt2 = await daemon.gitManager.ensureTaskWorktree(ws, task2);
      writeFileSync(join(wt2.worktreePath, 'stale.ts'), 'export const v = 1;\n', 'utf8');
      git(wt2.worktreePath, ['add', 'stale.ts']);
      git(wt2.worktreePath, ['commit', '-m', 'feat: v1']);
      const oldSha2 = git(wt2.worktreePath, ['rev-parse', 'HEAD']);
      await daemon.orchestrator.recordReview(ws.id, task2.id, {
        reviewerPaneId: reviewB.id,
        decision: 'approved',
        headSha: oldSha2,
        summary: 'Approved v1',
      });
      writeFileSync(join(wt2.worktreePath, 'stale.ts'), 'export const v = 2;\n', 'utf8');
      git(wt2.worktreePath, ['add', 'stale.ts']);
      git(wt2.worktreePath, ['commit', '-m', 'feat: v2']);

      // Delete Review A via HTTP DELETE /panes/:paneId -> live reconciliation runs immediately
      const delRes = await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, reviewA.id)}`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(200);

      // Task 1 immediately promoted to ready, stale review_escalated acked & broadcast
      const updatedTask1 = daemon.store.getTask(task1.id)!;
      expect(updatedTask1.status).toBe('ready');
      expect(updatedTask1.reviewedSha).toBe(headSha1);
      expect(daemon.store.getAlert(staleAlert.id)!.acknowledged).toBe(true);
      expect(
        await waitForCondition(() =>
          events.some(
            (ev) =>
              ev.type === 'alert:updated' &&
              ev.alert.id === staleAlert.id &&
              ev.alert.acknowledged,
          ),
        ),
      ).toBe(true);

      // Task 2 stays in review because its only vote was on an outdated SHA
      expect(daemon.store.getTask(task2.id)!.status).toBe('review');

      // Idle Advisor receives gentle merge reminder (with topology change included, no duplicate [Squad Updated])
      const advisorHandoffs = daemon.store
        .listHandoffs(ws.id)
        .filter((h) => h.toPaneId === advisor.id);
      expect(advisorHandoffs).toHaveLength(1);
      expect(advisorHandoffs[0]!.message).toContain('[Squad Updated]');
      expect(advisorHandoffs[0]!.message).toContain(`#${task1.seq}`);
      expect(advisorHandoffs[0]!.message).toContain('24h tasks merge');
      expect(advisorHandoffs[0]!.deliveryStatus).not.toBe('failed');
    } finally {
      client.close();
    }
  });

  it('delivers idempotent synthesis notification to Advisor in advisor_synthesizes mode when Review A is deleted', async () => {
    const root = createTempDir('24h-reconcile-synth-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    initGitRepo(repoDir);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAdvisorWatchdogScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Advisor Synthesizes Squad',
      repoPath: repoDir,
      worktreeEnabled: true,
      reviewMode: 'advisor_synthesizes',
      mergeAuthority: 'advisor',
      panes: [
        makeQuietNodePane('Dev', 'dev', 0),
        makeQuietNodePane('Review A', 'review', 1),
        makeQuietNodePane('Review B', 'review', 2),
        makeQuietNodePane('Advisor', 'advisor', 3),
      ],
    });
    const reviewA = ws.panes.find((p) => p.name === 'Review A')!;
    const reviewB = ws.panes.find((p) => p.name === 'Review B')!;
    const advisor = ws.panes.find((p) => p.role === 'advisor')!;

    daemon.ptyManager.startPane(ws.id, advisor.id);
    daemon.ptyManager.reportStatus(ws.id, advisor.id, 'idle', 'manual');

    const task = daemon.store.createTask(ws.id, { title: 'Synthesis task', status: 'review' })!;
    const wt = await daemon.gitManager.ensureTaskWorktree(ws, task);
    writeFileSync(join(wt.worktreePath, 'synth.ts'), 'export const s = 1;\n', 'utf8');
    git(wt.worktreePath, ['add', 'synth.ts']);
    git(wt.worktreePath, ['commit', '-m', 'feat: synth']);
    const headSha = git(wt.worktreePath, ['rev-parse', 'HEAD']);

    // Only Review B approved so far -> Advisor has NOT received synthesis yet
    await daemon.orchestrator.recordReview(ws.id, task.id, {
      reviewerPaneId: reviewB.id,
      decision: 'approved',
      headSha,
      summary: 'Review B LGTM',
    });
    expect(daemon.store.listHandoffs(ws.id).filter((h) => h.toPaneId === advisor.id)).toHaveLength(0);

    // Delete Review A -> surviving reviewer (Review B) unanimously approved -> immediate synthesis to Advisor
    const delRes = await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, reviewA.id)}`, {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);

    // Task stays in review awaiting Advisor decision, and Advisor gets exactly one synthesis handoff
    expect(daemon.store.getTask(task.id)!.status).toBe('review');
    const handoffsAfterDelete = daemon.store
      .listHandoffs(ws.id)
      .filter((h) => h.toPaneId === advisor.id);
    expect(handoffsAfterDelete).toHaveLength(1);
    expect(handoffsAfterDelete[0]!.message).toContain('[Advisor Synthesis R1]');
    expect(handoffsAfterDelete[0]!.message).toContain('[Squad Updated]');
    expect(handoffsAfterDelete[0]!.message).toContain('Review B=approved (Review B LGTM)');

    // Re-running reconciliation is idempotent (same synthesisKey -> no duplicate handoff)
    const second = await daemon.orchestrator.reconcileWorkspaceWorkflow(ws.id, {
      reason: 'pane_deleted',
      changedPane: { id: reviewA.id, name: reviewA.name, previousRole: 'review' },
    });
    expect(second.synthesizedTaskIds).toEqual([]);
    expect(
      daemon.store.listHandoffs(ws.id).filter((h) => h.toPaneId === advisor.id),
    ).toHaveLength(1);
  });

  it('promotes review task immediately when switching reviewMode to single via PATCH /workspaces/:id', async () => {
    const root = createTempDir('24h-reconcile-single-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    initGitRepo(repoDir);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAdvisorWatchdogScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Mode Switch Squad',
      repoPath: repoDir,
      worktreeEnabled: true,
      reviewMode: 'dual_consensus',
      mergeAuthority: 'human',
      panes: [
        makeQuietNodePane('Dev', 'dev', 0),
        makeQuietNodePane('Review A', 'review', 1),
        makeQuietNodePane('Review B', 'review', 2),
        makeQuietNodePane('Advisor', 'advisor', 3),
      ],
    });
    const reviewA = ws.panes.find((p) => p.name === 'Review A')!;
    const reviewB = ws.panes.find((p) => p.name === 'Review B')!;

    // Task 1: Review B approved, Review A silent -> switching to single promotes immediately!
    const task1 = daemon.store.createTask(ws.id, { title: 'Single mode ready', status: 'review' })!;
    const wt1 = await daemon.gitManager.ensureTaskWorktree(ws, task1);
    writeFileSync(join(wt1.worktreePath, 'one.ts'), 'export const one = 1;\n', 'utf8');
    git(wt1.worktreePath, ['add', 'one.ts']);
    git(wt1.worktreePath, ['commit', '-m', 'feat: one']);
    const sha1 = git(wt1.worktreePath, ['rev-parse', 'HEAD']);

    await daemon.orchestrator.recordReview(ws.id, task1.id, {
      reviewerPaneId: reviewB.id,
      decision: 'approved',
      headSha: sha1,
      summary: 'Approved cleanly',
    });
    expect(daemon.store.getTask(task1.id)!.status).toBe('review');

    // Task 2: Review B approved, Review A requested changes on same SHA -> MUST stay in review!
    const task2 = daemon.store.createTask(ws.id, { title: 'Disputed task', status: 'review' })!;
    const wt2 = await daemon.gitManager.ensureTaskWorktree(ws, task2);
    writeFileSync(join(wt2.worktreePath, 'two.ts'), 'export const two = 2;\n', 'utf8');
    git(wt2.worktreePath, ['add', 'two.ts']);
    git(wt2.worktreePath, ['commit', '-m', 'feat: two']);
    const sha2 = git(wt2.worktreePath, ['rev-parse', 'HEAD']);

    await daemon.orchestrator.recordReview(ws.id, task2.id, {
      reviewerPaneId: reviewB.id,
      decision: 'approved',
      headSha: sha2,
      summary: 'Looks fine',
    });
    await daemon.orchestrator.recordReview(ws.id, task2.id, {
      reviewerPaneId: reviewA.id,
      decision: 'changes_requested',
      headSha: sha2,
      summary: 'Blocking bug found',
    });
    // Move task2 back to review to confirm live reconciliation respects surviving rejection
    daemon.store.updateTask(ws.id, task2.id, { status: 'review' });

    const target = daemon.store.createWorkspace({ name: 'Target', repoPath: root, panes: [] });
    const busy = daemon.store.createTask(ws.id, { title: 'Moving', status: 'review' })!;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
    daemon.store.updateTask(ws.id, busy.id, { priority: 'urgent' });
    clock.mockRestore();
    const check = Promise.withResolvers<never>();
    vi.spyOn(daemon.gitManager, 'checkTaskTransfer').mockReturnValueOnce(check.promise);
    const transfer = daemon.orchestrator.transferTask(ws.id, busy.id, { targetWorkspaceId: target.id });
    expect(daemon.store.listTasks(ws.id)[0]?.id).toBe(busy.id);

    const patchRes = await fetch(`${daemon.url}${API_ROUTES.workspace(ws.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reviewMode: 'single' }),
    });
    check.reject(new Error('Destination unavailable'));
    await expect(transfer).rejects.toThrow('Destination unavailable');
    expect(patchRes.status).toBe(200);

    expect(daemon.store.getTask(task1.id)!.status).toBe('ready');
    expect(daemon.store.getTask(task1.id)!.reviewedSha).toBe(sha1);
    expect(daemon.store.getTask(task2.id)!.status).toBe('review');
  });

  it('wakes idle Advisor for existing ready tasks when mergeAuthority opens from human to advisor/either', async () => {
    const root = createTempDir('24h-reconcile-merge-auth-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    initGitRepo(repoDir);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAdvisorWatchdogScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Merge Authority Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
      mergeAuthority: 'human',
      panes: [
        makeQuietNodePane('Dev', 'dev', 0),
        makeQuietNodePane('Advisor', 'advisor', 1),
      ],
    });
    const advisor = ws.panes.find((p) => p.role === 'advisor')!;
    daemon.ptyManager.startPane(ws.id, advisor.id);
    daemon.ptyManager.reportStatus(ws.id, advisor.id, 'idle', 'manual');

    const readyTask = daemon.store.createTask(ws.id, {
      title: 'Approved ready task',
      status: 'ready',
    })!;
    const archivedReady = daemon.store.createTask(ws.id, {
      title: 'Archived ready task',
      status: 'ready',
    })!;
    daemon.store.updateTask(ws.id, archivedReady.id, { archived: true });

    const patchRes = await fetch(`${daemon.url}${API_ROUTES.workspace(ws.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mergeAuthority: 'either' }),
    });
    expect(patchRes.status).toBe(200);

    const advisorHandoffs = daemon.store
      .listHandoffs(ws.id)
      .filter((h) => h.toPaneId === advisor.id);
    expect(advisorHandoffs).toHaveLength(1);
    expect(advisorHandoffs[0]!.message).toContain(`#${readyTask.seq}`);
    expect(advisorHandoffs[0]!.message).toContain('mergeAuthority=either');
    expect(advisorHandoffs[0]!.message).not.toContain(`#${archivedReady.seq}`);
  });

  it('sends deduplicated [Squad Updated] topology notice while respecting Draft Shield, blocked guard, and never interrupting working Dev', async () => {
    const root = createTempDir('24h-reconcile-topology-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    initGitRepo(repoDir);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAdvisorWatchdogScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Topology Guard Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
      reviewMode: 'dual_consensus',
      draftWaitMs: 250,
      panes: [
        makeQuietNodePane('Dev', 'dev', 0),
        makeQuietNodePane('Review A', 'review', 1),
        makeQuietNodePane('Advisor', 'advisor', 2),
      ],
    });
    const dev = ws.panes.find((p) => p.role === 'dev')!;
    const advisor = ws.panes.find((p) => p.role === 'advisor')!;

    daemon.ptyManager.startPane(ws.id, dev.id);
    daemon.ptyManager.reportStatus(ws.id, dev.id, 'working', 'manual');
    daemon.ptyManager.startPane(ws.id, advisor.id);
    daemon.ptyManager.reportStatus(ws.id, advisor.id, 'idle', 'manual');

    // 1. Blocked Advisor MUST NOT receive topology notice
    daemon.ptyManager.reportStatus(ws.id, advisor.id, 'blocked', 'manual');
    const blockedAdd = await fetch(`${daemon.url}${API_ROUTES.panes(ws.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeQuietNodePane('Review B', 'review', 3)),
    });
    expect(blockedAdd.status).toBe(201);
    const { pane: reviewB } = (await blockedAdd.json()) as { pane: { id: string } };
    expect(daemon.store.listHandoffs(ws.id)).toHaveLength(0);

    // 2. Advisor inside Draft Shield MUST NOT receive topology notice
    daemon.ptyManager.reportStatus(ws.id, advisor.id, 'idle', 'manual');
    daemon.ptyManager.writeInput(advisor.id, 'human typing', true);
    const shieldRolePatch = await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, reviewB.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'custom' }),
    });
    expect(shieldRolePatch.status).toBe(200);
    expect(daemon.store.listHandoffs(ws.id)).toHaveLength(0);

    // 3. Wait for Draft Shield to expire -> role change sends exactly ONE [Squad Updated] to Advisor and ZERO to working Dev
    await new Promise((resolve) => setTimeout(resolve, 320));
    daemon.ptyManager.reportStatus(ws.id, advisor.id, 'idle', 'manual');
    const unshieldedPatch = await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, reviewB.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'review' }),
    });
    expect(unshieldedPatch.status).toBe(200);

    const allHandoffs = daemon.store.listHandoffs(ws.id);
    expect(allHandoffs).toHaveLength(1);
    expect(allHandoffs[0]!.toPaneId).toBe(advisor.id);
    expect(allHandoffs[0]!.message).toContain('[Squad Updated]');
    expect(allHandoffs.some((h) => h.toPaneId === dev.id)).toBe(false);
    expect(daemon.ptyManager.getPaneState(dev).status).toBe('working');

    // 4. Duplicate reconciliation with unchanged topology is idempotently deduplicated
    const dup = await daemon.orchestrator.reconcileWorkspaceWorkflow(ws.id, {
      reason: 'pane_updated',
      changedPane: { id: reviewB.id, name: 'Review B', previousRole: 'custom', role: 'review' },
    });
    expect(dup.topologyNotified).toBe(false);
    expect(daemon.store.listHandoffs(ws.id)).toHaveLength(1);
  });

  it('distinguishes routine live-Advisor handoffs from genuine human-blocking review_escalated alerts in AdvisorWatchdog Guard 6', async () => {
    const root = createTempDir('24h-reconcile-guard6-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    initGitRepo(repoDir);

    let fakeNowMs = Date.now();
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAdvisorWatchdogScheduler: false,
      advisorWatchdogNow: () => fakeNowMs,
      advisorWatchdogSilenceMs: 60_000,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Guard 6 Boundary Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
      maxReviewRounds: 2,
      advisorWatchdogEnabled: true,
      advisorWatchdogCooldownSeconds: 60,
      panes: [
        makeQuietNodePane('Dev', 'dev', 0),
        makeQuietNodePane('Review', 'review', 1),
        makeQuietNodePane('Advisor', 'advisor', 2),
      ],
    });
    const dev = ws.panes.find((p) => p.role === 'dev')!;
    const review = ws.panes.find((p) => p.role === 'review')!;
    const advisor = ws.panes.find((p) => p.role === 'advisor')!;

    daemon.ptyManager.startPane(ws.id, advisor.id);
    daemon.ptyManager.reportStatus(ws.id, advisor.id, 'idle', 'manual');

    const task = daemon.store.createTask(ws.id, {
      title: 'Routine Dev handoff to Advisor',
      status: 'active',
    })!;

    // 1. Routine Dev -> live Advisor handoff (`advisor_escalation`, reviewRound=0 < maxRounds=2)
    //    creates Advisor-targeted review_escalated alert, which MUST NOT block Guard 6!
    const handoffRes = await daemon.orchestrator.handoffTask(ws.id, task.id, {
      fromPaneId: dev.id,
      toPaneId: advisor.id,
      kind: 'advisor_escalation',
      message: 'Implemented Task #1, ready for review dispatch',
    });
    expect(handoffRes.escalated).toBe(true);
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisor.id),
        1_000,
      ),
    ).toBe(true);
    const routineAlert = daemon.store
      .listAlerts(ws.id, { unacknowledgedOnly: true })
      .find((a) => a.kind === 'review_escalated' && a.taskId === task.id);
    expect(routineAlert).toBeTruthy();
    expect(routineAlert!.paneId).toBe(advisor.id);

    const baseMs = Math.max(
      Date.parse(daemon.ptyManager.getPaneState(advisor).startedAt ?? '0'),
      daemon.ptyManager.getPaneIdleSinceMs(advisor.id) ?? 0,
    );
    fakeNowMs = baseMs + 120_000;
    daemon.ptyManager.reportStatus(ws.id, advisor.id, 'idle', 'manual');

    const routineWake = await daemon.advisorWatchdog.tickWorkspace(ws.id);
    expect(routineWake.outcome).toBe('woke');
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisor.id),
        1_000,
      ),
    ).toBe(true);

    // 2. When Advisor dispatches Review on that routine handoff, stale review_escalated is auto-acked
    await daemon.orchestrator.handoffTask(ws.id, task.id, {
      fromPaneId: advisor.id,
      toPaneId: review.id,
      kind: 'review_request',
      message: 'Please review task',
    });
    expect(daemon.store.getAlert(routineAlert!.id)!.acknowledged).toBe(true);

    // 3. Genuine maxReviewRounds deadlock (round 2/2) MUST strictly block Guard 6
    await daemon.orchestrator.recordReview(ws.id, task.id, {
      reviewerPaneId: review.id,
      decision: 'changes_requested',
      summary: 'Round 1 defect',
    });
    const capRes = await daemon.orchestrator.recordReview(ws.id, task.id, {
      reviewerPaneId: review.id,
      decision: 'changes_requested',
      summary: 'Round 2 still broken',
    });
    expect(capRes.escalated).toBe(true);
    expect(capRes.task.metadata?.reviewCapExceeded).toBe(true);
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisor.id),
        1_000,
      ),
    ).toBe(true);

    fakeNowMs += 120_000;
    daemon.ptyManager.reportStatus(ws.id, advisor.id, 'idle', 'manual');
    const blockedByCap = await daemon.advisorWatchdog.tickWorkspace(ws.id);
    expect(blockedByCap).toMatchObject({
      outcome: 'skipped',
      reason: 'human_blocked_alert',
    });

    // 4. Raising maxReviewRounds via PATCH /workspaces/:id clears cap deadlock & unblocks Guard 6!
    const { client, events } = await connectWsEvents(daemon, ws.id);
    try {
      const raiseRes = await fetch(`${daemon.url}${API_ROUTES.workspace(ws.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxReviewRounds: 4 }),
      });
      expect(raiseRes.status).toBe(200);
      expect(daemon.store.getTask(task.id)!.metadata?.reviewCapExceeded).toBe(false);
      expect(
        daemon.store.listAlerts(ws.id, { unacknowledgedOnly: true }).filter((a) => a.kind === 'review_escalated'),
      ).toHaveLength(0);
      expect(
        await waitForCondition(() =>
          events.some((ev) => ev.type === 'alert:updated' && ev.alert.kind === 'review_escalated' && ev.alert.acknowledged),
        ),
      ).toBe(true);

      fakeNowMs += 120_000;
      daemon.ptyManager.reportStatus(ws.id, advisor.id, 'idle', 'manual');
      const unblockedWake = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(unblockedWake.outcome).toBe('woke');
      expect(
        await waitForCondition(
          () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisor.id),
          1_000,
        ),
      ).toBe(true);

      // 5. Explicit needsHumanReview=true MUST strictly block Guard 6 even with a live Advisor
      const humanTask = daemon.store.createTask(ws.id, {
        title: 'Needs human judgment',
        status: 'review',
      })!;
      daemon.store.updateTask(ws.id, humanTask.id, {
        metadata: { escalatedToAdvisor: true, needsHumanReview: true },
      });
      const humanEscAlert: Alert = daemon.store.createAlert({
        workspaceId: ws.id,
        taskId: humanTask.id,
        paneId: advisor.id,
        kind: 'review_escalated',
        severity: 'warning',
        title: 'Needs human review',
        message: 'Explicit human review required',
      });
      expect(humanEscAlert.acknowledged).toBe(false);

      fakeNowMs += 120_000;
      daemon.ptyManager.reportStatus(ws.id, advisor.id, 'idle', 'manual');
      expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
        outcome: 'skipped',
        reason: 'human_blocked_alert',
      });
    } finally {
      client.close();
    }
  });
});
