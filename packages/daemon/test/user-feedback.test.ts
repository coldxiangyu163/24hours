import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  getTaskUserFeedback,
  type PanesListResponse,
  type Task,
  type WorkspaceConfig,
} from '@24hours/shared';
import { startDaemonServer } from '../src/server.js';
import type { DaemonServer } from '../src/server.js';

interface Setup {
  daemon: DaemonServer;
  root: string;
  repo: string;
  ws: WorkspaceConfig;
  advisor: { id: string };
  dev: { id: string };
  review: { id: string };
  advisorToken: string;
  devToken: string;
  reviewToken: string;
}

const cleanups: Array<() => Promise<void> | void> = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function startDaemon(): Promise<DaemonServer> {
  const daemon = await startDaemonServer({
    port: 0,
    dataDir: mkdtempSync(join(tmpdir(), '24h-feedback-data-')),
    dbPath: ':memory:',
    disableGitPushGuard: true,
    enablePatrolScheduler: false,
    enableAutoStartPanes: false,
  });
  cleanups.push(async () => { await daemon.stop(); });
  return daemon;
}

function setupWorkspace(
  daemon: DaemonServer,
  options: { reviewMode?: 'single' | 'adaptive'; verifyCommands?: WorkspaceConfig['verifyCommands'] } = {},
): Setup {
  const root = mkdtempSync(join(tmpdir(), '24h-feedback-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'feedback@24hours.local']);
  git(repo, ['config', 'user.name', 'Feedback Test']);
  writeFileSync(join(repo, 'README.md'), '# repo\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const dataDir = mkdtempSync(join(tmpdir(), '24h-feedback-ws-'));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const ws = daemon.store.createWorkspace({
    name: 'Feedback WS',
    repoPath: repo,
    dataDir,
    defaultBranch: 'main',
    worktreeEnabled: true,
    reviewMode: options.reviewMode ?? 'single',
    mergeAuthority: 'human',
    verifyCommands: options.verifyCommands ?? [],
  })!;
  const advisor = daemon.store.createPane(ws.id, { name: 'Advisor', role: 'advisor', adapterId: 'shell' })!;
  const dev = daemon.store.createPane(ws.id, { name: 'Dev', role: 'dev', adapterId: 'shell' })!;
  const review = daemon.store.createPane(ws.id, { name: 'Review A', role: 'review', adapterId: 'shell' })!;
  for (const pane of [advisor, dev, review]) daemon.ptyManager.getPaneState(pane);
  return {
    daemon,
    root,
    repo,
    ws,
    advisor: { id: advisor.id },
    dev: { id: dev.id },
    review: { id: review.id },
    advisorToken: daemon.ptyManager.getPaneHookToken(advisor.id)!,
    devToken: daemon.ptyManager.getPaneHookToken(dev.id)!,
    reviewToken: daemon.ptyManager.getPaneHookToken(review.id)!,
  };
}

async function createTaskWithCommit(
  setup: Setup,
  title: string,
  fileName = 'feature.txt',
  content = 'change\n',
): Promise<{ task: Task; headSha: string }> {
  const task = setup.daemon.store.createTask(setup.ws.id, { title, status: 'active' })!;
  const prepared = await setup.daemon.gitManager.ensureTaskWorktree(setup.ws, task);
  writeFileSync(join(prepared.worktreePath, fileName), content);
  git(prepared.worktreePath, ['add', fileName]);
  git(prepared.worktreePath, ['commit', '-m', `task ${title}`]);
  const headSha = git(prepared.worktreePath, ['rev-parse', 'HEAD']);
  return { task: setup.daemon.store.getTask(task.id)!, headSha };
}

async function jsonFetch<T = any>(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; json: T }> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const json = (await res.json()) as T;
  return { status: res.status, json };
}

function feedbackUrl(setup: Setup, taskId: string): string {
  return `${setup.daemon.url}${API_ROUTES.taskFeedback(setup.ws.id, taskId)}`;
}

function resolveFeedbackUrl(setup: Setup, taskId: string, feedbackId: string): string {
  return `${setup.daemon.url}${API_ROUTES.taskFeedbackResolve(setup.ws.id, taskId, feedbackId)}`;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn(); } catch { /* ignore */ }
  }
});

describe('user feedback on tasks', () => {
  it('appends human feedback across active/review/ready phases with events and ready demotion', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon);
    const { task, headSha } = await createTaskWithCommit(setup, 'Three phase feedback');

    const activeText = '用户原话：必须保留这条原样反馈。';
    const addedActive = await jsonFetch(feedbackUrl(setup, task.id), {
      method: 'POST',
      body: JSON.stringify({ text: activeText, kind: 'requirement' }),
    });
    expect(addedActive.status).toBe(200);
    expect(addedActive.json.feedback).toMatchObject({
      text: activeText,
      kind: 'requirement',
      status: 'open',
      source: 'human',
    });
    expect(typeof addedActive.json.feedback.createdAt).toBe('string');

    const contextHandoff = await daemon.orchestrator.sendToPane(setup.ws.id, setup.review.id, {
      text: 'Please inspect the user feedback.',
      taskId: task.id,
      kind: 'human_note',
      respectDraftShield: false,
      allowWhenBlocked: true,
      queueIfStopped: true,
      deliveryMode: 'queue',
    });
    expect(contextHandoff.message).toContain('[User feedback]');
    expect(contextHandoff.message).toContain(activeText);

    const suggestion = await jsonFetch(feedbackUrl(setup, task.id), {
      method: 'POST',
      body: JSON.stringify({ text: '普通建议：可以加个说明。', kind: 'suggestion' }),
    });
    expect(suggestion.status).toBe(200);

    daemon.store.updateTask(setup.ws.id, task.id, { status: 'review' });
    const reviewFeedback = await jsonFetch(feedbackUrl(setup, task.id), {
      method: 'POST',
      body: JSON.stringify({ text: '评审阶段补充的用户要求', kind: 'requirement' }),
    });
    expect(reviewFeedback.status).toBe(200);
    expect(daemon.store.getTask(task.id)!.status).toBe('review');

    daemon.store.updateTask(setup.ws.id, task.id, { status: 'ready' });
    const mergeAlert = daemon.store.createAlert({
      workspaceId: setup.ws.id,
      taskId: task.id,
      kind: 'merge_ready',
      severity: 'info',
      title: 'Ready to merge',
      message: 'Ready',
    });
    daemon.store.updateTask(setup.ws.id, task.id, { status: 'ready' });
    const readyFeedback = await jsonFetch(feedbackUrl(setup, task.id), {
      method: 'POST',
      body: JSON.stringify({ text: '准备合入时追加的阻断要求', kind: 'requirement' }),
    });
    expect(readyFeedback.status).toBe(200);
    expect(readyFeedback.json.task.status).toBe('review');
    expect(daemon.store.listAlerts(setup.ws.id, { unacknowledgedOnly: true }).some((a) => a.id === mergeAlert.id)).toBe(false);

    // Suggestion in ready phase does not demote or acknowledge alerts.
    daemon.store.updateTask(setup.ws.id, task.id, { status: 'ready' });
    const readyAlert2 = daemon.store.createAlert({
      workspaceId: setup.ws.id,
      taskId: task.id,
      kind: 'merge_ready',
      severity: 'info',
      title: 'Ready again',
      message: 'Ready',
    });
    const readySuggestion = await jsonFetch(feedbackUrl(setup, task.id), {
      method: 'POST',
      body: JSON.stringify({ text: '准备合入时的普通建议', kind: 'suggestion' }),
    });
    expect(readySuggestion.status).toBe(200);
    expect(readySuggestion.json.task.status).toBe('ready');
    expect(daemon.store.listAlerts(setup.ws.id, { unacknowledgedOnly: true }).some((a) => a.id === readyAlert2.id)).toBe(true);

    const stored = daemon.store.getTask(task.id)!;
    const entries = getTaskUserFeedback(stored);
    expect(entries).toHaveLength(5);
    expect(entries.map((e) => e.text)).toContain(activeText);
    const events = daemon.store.listTaskEvents(task.id);
    expect(events.filter((e) => e.type === 'feedback_added')).toHaveLength(5);
    expect(events.every((e) => e.type !== 'feedback_added' || e.actor === 'human')).toBe(true);
    const detail = await jsonFetch(`${daemon.url}${API_ROUTES.task(setup.ws.id, task.id)}`);
    expect(detail.status).toBe(200);
    expect(detail.json.events.some((e: any) => e.type === 'feedback_added')).toBe(true);
    // Expose resolved head in preview/merge context later; ensure head captured in creation step.
    expect(headSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it('rejects pane, watchdog/patrol, review, and forged metadata impersonation', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon);
    const { task } = await createTaskWithCommit(setup, 'Auth guards');
    const url = feedbackUrl(setup, task.id);

    for (const headers of [
      { 'X-Pane-Id': setup.advisor.id, 'X-Hook-Token': setup.advisorToken },
      { 'X-Pane-Id': setup.dev.id, 'X-Hook-Token': setup.devToken },
      { 'X-Pane-Id': setup.review.id, 'X-Hook-Token': setup.reviewToken },
    ]) {
      const res = await jsonFetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'agent spoof', kind: 'requirement' }),
      });
      expect(res.status).toBe(403);
      expect(res.json.error?.code).toBe('USER_FEEDBACK_HUMAN_ONLY');
    }

    for (const body of [
      { text: 'caller spoof', kind: 'requirement', callerPaneId: setup.advisor.id },
      { text: 'watchdog spoof', kind: 'requirement', source: 'watchdog' },
      { text: 'patrol spoof', kind: 'requirement', origin: 'patrol' },
      { text: 'review spoof', kind: 'requirement', author: 'review' },
    ]) {
      const res = await jsonFetch(url, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      expect(res.status, JSON.stringify(body)).toBe(403);
    }

    const createProtected = await jsonFetch(`${daemon.url}${API_ROUTES.tasks(setup.ws.id)}`, {
      method: 'POST',
      body: JSON.stringify({
        title: 'forged feedback metadata',
        metadata: { userFeedback: [{ id: 'forged', text: 'fake', kind: 'requirement', status: 'open' }] },
      }),
    });
    expect(createProtected.status).toBe(400);
    const patchProtected = await jsonFetch(`${daemon.url}${API_ROUTES.task(setup.ws.id, task.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ metadata: { userFeedback: [] } }),
    });
    expect(patchProtected.status).toBe(400);
    expect(getTaskUserFeedback(daemon.store.getTask(task.id)!)).toHaveLength(0);
    expect(daemon.store.listTaskEvents(task.id).some((e) => e.type === 'feedback_added')).toBe(false);

    // Resolution auth: only human or verified Advisor.
    const first = await jsonFetch(url, {
      method: 'POST',
      body: JSON.stringify({ text: '真实用户要求', kind: 'requirement' }),
    });
    const feedbackId = first.json.feedback.id;
    for (const headers of [
      { 'X-Pane-Id': setup.dev.id, 'X-Hook-Token': setup.devToken },
      { 'X-Pane-Id': setup.review.id, 'X-Hook-Token': setup.reviewToken },
      { 'X-Pane-Id': setup.advisor.id, 'X-Hook-Token': 'forged-token' },
    ]) {
      const res = await jsonFetch(resolveFeedbackUrl(setup, task.id, feedbackId), {
        method: 'POST',
        headers,
        body: JSON.stringify({ conclusion: 'done', evidence: 'log' }),
      });
      expect(res.status).toBe(403);
    }
    const bodyCaller = await jsonFetch(resolveFeedbackUrl(setup, task.id, feedbackId), {
      method: 'POST',
      body: JSON.stringify({ conclusion: 'done', evidence: 'log', callerPaneId: setup.advisor.id }),
    });
    expect(bodyCaller.status).toBe(403);
    const spoof = await jsonFetch(resolveFeedbackUrl(setup, task.id, feedbackId), {
      method: 'POST',
      body: JSON.stringify({ conclusion: 'done', evidence: 'log', source: 'watchdog' }),
    });
    expect(spoof.status).toBe(403);
  });

  it('blocks merge for unresolved or stale requirements and releases after current-SHA resolution', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon);
    const { task, headSha } = await createTaskWithCommit(setup, 'Feedback gate', 'gate.txt', 'gate\n');
    const first = await jsonFetch(feedbackUrl(setup, task.id), {
      method: 'POST',
      body: JSON.stringify({ text: '必须验证这条要求', kind: 'requirement' }),
    });
    const feedbackId = first.json.feedback.id;
    const suggestion = await jsonFetch(feedbackUrl(setup, task.id), {
      method: 'POST',
      body: JSON.stringify({ text: '可选建议不阻断', kind: 'suggestion' }),
    });
    expect(suggestion.status).toBe(200);

    let preview = await jsonFetch(`${daemon.url}${API_ROUTES.taskMergePreview(setup.ws.id, task.id)}`);
    expect(preview.status).toBe(200);
    expect(preview.json.preview.canMerge).toBe(false);
    expect(preview.json.preview.mergeBlockers.map((b: any) => b.code)).toContain('UNRESOLVED_USER_REQUIREMENT');
    const blockedMerge = await jsonFetch(`${daemon.url}${API_ROUTES.taskMerge(setup.ws.id, task.id)}`, {
      method: 'POST',
      body: JSON.stringify({
        expectedHeadSha: headSha,
        expectedTargetBranch: 'main',
        expectedTargetSha: preview.json.preview.targetSha,
        confirmHumanApproval: true,
      }),
    });
    expect(blockedMerge.status).toBe(409);
    expect(blockedMerge.json.error?.code).toBe('UNRESOLVED_USER_REQUIREMENT');

    const resolvedHuman = await jsonFetch(resolveFeedbackUrl(setup, task.id, feedbackId), {
      method: 'POST',
      body: JSON.stringify({ conclusion: '已处理', evidence: 'unit log /tmp/evidence.log' }),
    });
    expect(resolvedHuman.status).toBe(200);
    expect(resolvedHuman.json.feedback.resolution).toMatchObject({
      conclusion: '已处理',
      evidence: 'unit log /tmp/evidence.log',
      headSha,
      resolvedBy: { type: 'human' },
    });
    preview = await jsonFetch(`${daemon.url}${API_ROUTES.taskMergePreview(setup.ws.id, task.id)}`);
    expect(preview.json.preview.canMerge).toBe(true);

    // New commit invalidates the resolution binding.
    const worktreePath = daemon.store.getTask(task.id)!.worktreePath!;
    writeFileSync(join(worktreePath, 'gate.txt'), 'gate v2\n');
    git(worktreePath, ['add', 'gate.txt']);
    git(worktreePath, ['commit', '-m', 'new candidate']);
    const newHead = git(worktreePath, ['rev-parse', 'HEAD']);
    preview = await jsonFetch(`${daemon.url}${API_ROUTES.taskMergePreview(setup.ws.id, task.id)}`);
    expect(preview.json.preview.headSha).toBe(newHead);
    expect(preview.json.preview.canMerge).toBe(false);
    expect(preview.json.preview.mergeBlockers.map((b: any) => b.code)).toContain('UNRESOLVED_USER_REQUIREMENT');
    const staleMerge = await jsonFetch(`${daemon.url}${API_ROUTES.taskMerge(setup.ws.id, task.id)}`, {
      method: 'POST',
      body: JSON.stringify({
        expectedHeadSha: newHead,
        expectedTargetBranch: 'main',
        expectedTargetSha: preview.json.preview.targetSha,
        confirmHumanApproval: true,
      }),
    });
    expect(staleMerge.status).toBe(409);
    expect(staleMerge.json.error?.code).toBe('UNRESOLVED_USER_REQUIREMENT');

    // Re-resolve for the new candidate SHA as verified Advisor.
    const advisorResolution = await jsonFetch(resolveFeedbackUrl(setup, task.id, feedbackId), {
      method: 'POST',
      headers: {
        'X-Pane-Id': setup.advisor.id,
        'X-Hook-Token': setup.advisorToken,
      },
      body: JSON.stringify({
        callerPaneId: setup.advisor.id,
        conclusion: '新 SHA 已复验',
        evidence: `commit ${newHead}`,
        headSha: newHead,
      }),
    });
    expect(advisorResolution.status).toBe(200);
    expect(advisorResolution.json.feedback.resolution.resolvedBy).toMatchObject({
      type: 'advisor',
      paneId: setup.advisor.id,
      paneName: 'Advisor',
    });
    preview = await jsonFetch(`${daemon.url}${API_ROUTES.taskMergePreview(setup.ws.id, task.id)}`);
    expect(preview.json.preview.canMerge).toBe(true);
    const merged = await jsonFetch(`${daemon.url}${API_ROUTES.taskMerge(setup.ws.id, task.id)}`, {
      method: 'POST',
      body: JSON.stringify({
        expectedHeadSha: newHead,
        expectedTargetBranch: 'main',
        expectedTargetSha: preview.json.preview.targetSha,
        confirmHumanApproval: true,
      }),
    });
    expect(merged.status).toBe(200);
    expect(merged.json.result.ok).toBe(true);
    const events = daemon.store.listTaskEvents(task.id);
    expect(events.filter((e) => e.type === 'feedback_resolved').length).toBe(2);
  });

  it('applies the same feedback gate in adaptive mode and records resolution history', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon, { reviewMode: 'adaptive' });
    const { task, headSha } = await createTaskWithCommit(setup, 'Adaptive feedback', 'a.txt', 'a\n');
    const decide = await jsonFetch(`${daemon.url}${API_ROUTES.taskDecision(setup.ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'X-Pane-Id': setup.advisor.id, 'X-Hook-Token': setup.advisorToken },
      body: JSON.stringify({
        callerPaneId: setup.advisor.id,
        scope: 'direct',
        verification: 'not_required',
        rationale: 'adaptive direct',
        headSha,
      }),
    });
    expect(decide.status).toBe(200);
    const added = await jsonFetch(feedbackUrl(setup, task.id), {
      method: 'POST',
      body: JSON.stringify({ text: 'adaptive requirement', kind: 'requirement' }),
    });
    const feedbackId = added.json.feedback.id;
    let preview = await jsonFetch(`${daemon.url}${API_ROUTES.taskMergePreview(setup.ws.id, task.id)}`);
    expect(preview.status).toBe(200);
    expect(preview.json.preview.canMerge).toBe(false);
    expect(preview.json.preview.mergeBlockers.map((b: any) => b.code)).toContain('UNRESOLVED_USER_REQUIREMENT');
    const resolved = await jsonFetch(resolveFeedbackUrl(setup, task.id, feedbackId), {
      method: 'POST',
      body: JSON.stringify({ conclusion: 'resolved', evidence: 'evidence chain' }),
    });
    expect(resolved.status).toBe(200);
    preview = await jsonFetch(`${daemon.url}${API_ROUTES.taskMergePreview(setup.ws.id, task.id)}`);
    expect(preview.json.preview.canMerge).toBe(true);
    expect(preview.json.preview.mergeBlockers.map((b: any) => b.code)).not.toContain('UNRESOLVED_USER_REQUIREMENT');
    const detail = await jsonFetch(`${daemon.url}${API_ROUTES.task(setup.ws.id, task.id)}`);
    expect(detail.json.events.some((e: any) => e.type === 'feedback_resolved')).toBe(true);
  });

  it('rejects feedback on closed tasks and requires resolution conclusion/evidence', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon);
    const { task } = await createTaskWithCommit(setup, 'Closed guards');
    const added = await jsonFetch(feedbackUrl(setup, task.id), {
      method: 'POST',
      body: JSON.stringify({ text: 'still open', kind: 'requirement' }),
    });
    const feedbackId = added.json.feedback.id;
    const missingEvidence = await jsonFetch(resolveFeedbackUrl(setup, task.id, feedbackId), {
      method: 'POST',
      body: JSON.stringify({ conclusion: 'only conclusion' }),
    });
    expect(missingEvidence.status).toBe(400);
    const missingConclusion = await jsonFetch(resolveFeedbackUrl(setup, task.id, feedbackId), {
      method: 'POST',
      body: JSON.stringify({ evidence: 'only evidence' }),
    });
    expect(missingConclusion.status).toBe(400);

    daemon.store.updateTask(setup.ws.id, task.id, { status: 'done' });
    const closed = await jsonFetch(feedbackUrl(setup, task.id), {
      method: 'POST',
      body: JSON.stringify({ text: 'closed rejected', kind: 'suggestion' }),
    });
    expect(closed.status).toBe(409);
    const closedResolve = await jsonFetch(resolveFeedbackUrl(setup, task.id, feedbackId), {
      method: 'POST',
      body: JSON.stringify({ conclusion: 'done', evidence: 'done' }),
    });
    expect(closedResolve.status).toBe(409);
  });
});
