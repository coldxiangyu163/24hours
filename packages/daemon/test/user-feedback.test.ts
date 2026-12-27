import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  API_ROUTES,
  getTaskUserFeedback,
  type PanesListResponse,
  type Task,
  type WorkspaceConfig,
} from '@24hours/shared';
import { buildWakeMessage } from '../src/advisorWatchdog.js';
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
  cleanups.push(async () => {
    try { await daemon.stop(); }
    finally { rmSync(daemon.dataDir, { recursive: true, force: true }); }
  });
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
  it('deduplicates one feedback submission without collapsing intentional repeats or other tasks', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon);
    const task = daemon.store.createTask(setup.ws.id, { title: 'One task', status: 'ready' })!;
    const another = daemon.store.createTask(setup.ws.id, { title: 'Another task' })!;
    const post = (id: string, data: object) => jsonFetch(feedbackUrl(setup, id), {
      method: 'POST', body: JSON.stringify(data),
    });
    const payload = { clientRequestId: 'form_2e2b121e', text: '  Keep the original wording  ', kind: 'requirement' };
    const results = await Promise.all(Array.from({ length: 6 }, () => post(task.id, payload)));
    expect(results.map(result => result.status)).toEqual(Array(6).fill(200));
    expect(new Set(results.map(result => result.json.feedback.id)).size).toBe(1);
    expect(daemon.store.listTaskEvents(task.id).filter(e => e.type === 'feedback_added')).toHaveLength(1);
    expect(getTaskUserFeedback(daemon.store.getTask(task.id)!)).toMatchObject([{ text: payload.text }]);
    expect((await post(task.id, { ...payload, text: payload.text.trim() })).status).toBe(409);
    expect((await post(task.id, { ...payload, kind: 'suggestion' })).status).toBe(409);
    expect((await post(task.id, { ...payload, clientRequestId: '../bad/id' })).status).toBe(400);
    expect((await post(another.id, payload)).status).toBe(200);
    expect((await post(task.id, { ...payload, clientRequestId: 'another_request' })).status).toBe(200);
    expect(getTaskUserFeedback(daemon.store.getTask(task.id)!)).toHaveLength(2);
    expect(getTaskUserFeedback(daemon.store.getTask(another.id)!)).toHaveLength(1);
  });

  it('detects two edits to one receipt at the same HEAD and accepts only an exact retry or a reviewed revision', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon);
    const { task, headSha } = await createTaskWithCommit(setup, 'Concurrent proof');
    const { feedback } = await daemon.orchestrator.addUserFeedback(setup.ws.id, task.id,
      { text: 'Keep keyboard focus', kind: 'requirement' });
    const url = resolveFeedbackUrl(setup, task.id, feedback.id);
    const post = (body: object) => jsonFetch(url, { method: 'POST', body: JSON.stringify(body) });
    const data = { conclusion: 'Focus returned', evidence: 'Chrome', headSha, expectedResolvedAt: null };
    const other = { ...data, evidence: 'Firefox' };
    const attempts = await Promise.all([post(data), post(other)]);
    expect(attempts.map(a => a.status).sort()).toEqual([200, 409]);
    expect(attempts.find(a => a.status === 409)!.json.error.code).toBe('FEEDBACK_UPDATED');
    const first = attempts.find(a => a.status === 200)!.json.feedback.resolution;
    const winner = first.evidence === data.evidence ? data : other;
    const retry = await post(winner);
    expect(retry.status).toBe(200);
    expect(retry.json.feedback.resolution).toEqual(first);
    expect(daemon.store.listTaskEvents(task.id).filter(e => e.type === 'feedback_resolved')).toHaveLength(1);
    const edit = { ...data, evidence: 'Chrome and Firefox', expectedResolvedAt: first.resolvedAt };
    expect((await post({ ...edit, expectedResolvedAt: false })).status).toBe(400);
    const second = await post(edit);
    expect(second.status).toBe(200);
    expect(second.json.feedback.resolution.resolvedAt).not.toBe(first.resolvedAt);
    expect((await post({ ...edit, evidence: 'Outdated' })).status).toBe(409);
    expect((await post({ ...edit, headSha: 'b'.repeat(40) })).json.error.code).toBe('SHA_MISMATCH');
    expect(getTaskUserFeedback(daemon.store.getTask(task.id)!)[0]!.resolution?.evidence).toBe(edit.evidence);
    expect(daemon.store.listTaskEvents(task.id).filter(e => e.type === 'feedback_resolved')).toHaveLength(2);
  });

  it('gives only an authorized Advisor the applicable local decision and receipt instructions', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon, { reviewMode: 'adaptive' });
    const advisor = daemon.store.createPane(setup.ws.id, { name: 'Lead', role: 'advisor', adapterId: 'codex' })!;
    const reviewer = daemon.store.createPane(setup.ws.id, { name: 'Review B', role: 'review', adapterId: 'gemini' })!;
    const task = daemon.store.createTask(setup.ws.id, { title: 'Check requirements', status: 'active' })!;
    const { task: updated } = await daemon.orchestrator.addUserFeedback(setup.ws.id, task.id, { kind: 'requirement', text: 'Keep selection' });
    const note = { taskId: task.id, text: 'Inspect the changes', queueIfStopped: true, waitForIdle: true };
    const result = await daemon.orchestrator.sendToPane(setup.ws.id, advisor.id, { ...note, kind: 'human_note' });
    expect(result.deliveryStatus).toBe('queued');
    expect(result.message).toContain('24h tasks feedback resolve');
    expect(result.message).toContain('24h tasks decide');
    expect(result.message).toContain('Keep selection');
    const review = await daemon.orchestrator.sendToPane(setup.ws.id, reviewer.id, { ...note, kind: 'review_request' });
    expect(review.message).not.toContain('24h tasks feedback resolve');
    expect(review.message).toContain('24h tasks review ' + task.id);
    expect(buildWakeMessage(setup.ws, [updated], [])).toContain('24h tasks feedback resolve');
    expect(buildWakeMessage({ ...setup.ws, reviewMode: 'single' }, [task], [])).not.toContain('24h tasks decide');
    expect(daemon.store.getTask(task.id)?.reviewRound).toBe(0);
  });

  it('refreshes the candidate for a resolved requirement even before the first review or verification', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon);
    const { task, headSha } = await createTaskWithCommit(setup, 'Check receipt after reload');
    const note = await daemon.orchestrator.addUserFeedback(setup.ws.id, task.id, { text: 'Preserve state', kind: 'requirement' });
    await daemon.orchestrator.resolveUserFeedback(setup.ws.id, task.id, note.feedback.id,
      { headSha, conclusion: 'Preserved', evidence: 'Test' }, { type: 'human' });
    const snapshot = async () => (await jsonFetch(`${daemon.url}${API_ROUTES.workspace(setup.ws.id)}?view=active`)).json.tasks[0];
    expect((await snapshot()).currentHeadSha).toBe(headSha);
    git(task.worktreePath!, ['commit', '--allow-empty', '-m', 'New candidate']);
    const updated = await snapshot();
    expect(updated.currentHeadSha).toBe(git(task.worktreePath!, ['rev-parse', 'HEAD']));
    expect(updated.currentHeadSha).not.toBe(headSha);
    expect(getTaskUserFeedback(updated)[0]?.resolution?.headSha).toBe(headSha);
  });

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

  it('prevents ready promotion with open requirements and restores ready after resolution', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon);

    const first = await createTaskWithCommit(setup, 'Fixed ready feedback', 'fixed-ready.txt', 'one\n');
    const review = await jsonFetch(`${daemon.url}${API_ROUTES.taskReview(setup.ws.id, first.task.id)}`, {
      method: 'POST',
      body: JSON.stringify({
        reviewerPaneId: setup.review.id,
        decision: 'approved',
        summary: 'approved',
        headSha: first.headSha,
      }),
    });
    expect(review.status).toBe(200);
    expect(daemon.store.getTask(first.task.id)!.status).toBe('ready');
    const mergeReadyBefore = daemon.store
      .listAlerts(setup.ws.id, { unacknowledgedOnly: true })
      .find((alert) => alert.taskId === first.task.id && alert.kind === 'merge_ready');
    expect(mergeReadyBefore).toBeTruthy();

    const added = await jsonFetch(feedbackUrl(setup, first.task.id), {
      method: 'POST',
      body: JSON.stringify({ text: 'ready 阶段的阻断要求', kind: 'requirement' }),
    });
    expect(added.status).toBe(200);
    expect(added.json.task.status).toBe('review');
    expect(added.json.task.currentHeadSha).toBe(first.headSha);
    expect(
      daemon.store
        .listAlerts(setup.ws.id, { unacknowledgedOnly: true })
        .some((alert) => alert.id === mergeReadyBefore!.id),
    ).toBe(false);

    const reconcile = await daemon.orchestrator.reconcileWorkspaceWorkflow(setup.ws.id, {
      reason: 'manual',
    });
    expect(reconcile.promotedTaskIds).not.toContain(first.task.id);
    expect(daemon.store.getTask(first.task.id)!.status).toBe('review');
    expect(
      daemon.store
        .listAlerts(setup.ws.id, { unacknowledgedOnly: true })
        .some((alert) => alert.taskId === first.task.id && alert.kind === 'merge_ready'),
    ).toBe(false);

    const resolved = await jsonFetch(resolveFeedbackUrl(setup, first.task.id, added.json.feedback.id), {
      method: 'POST',
      body: JSON.stringify({ conclusion: '已满足并验证', evidence: 'ui test log' }),
    });
    expect(resolved.status).toBe(200);
    expect(resolved.json.task.status).toBe('ready');
    expect(resolved.json.task.currentHeadSha).toBe(first.headSha);
    expect(
      daemon.store
        .listAlerts(setup.ws.id, { unacknowledgedOnly: true })
        .some((alert) => alert.taskId === first.task.id && alert.kind === 'merge_ready'),
    ).toBe(true);

    const second = await createTaskWithCommit(setup, 'Review guard feedback', 'review-guard.txt', 'two\n');
    const secondFeedback = await jsonFetch(feedbackUrl(setup, second.task.id), {
      method: 'POST',
      body: JSON.stringify({ text: '评审前仍未解决', kind: 'requirement' }),
    });
    expect(secondFeedback.status).toBe(200);
    const blockedReview = await jsonFetch(`${daemon.url}${API_ROUTES.taskReview(setup.ws.id, second.task.id)}`, {
      method: 'POST',
      body: JSON.stringify({
        reviewerPaneId: setup.review.id,
        decision: 'approved',
        summary: 'approved',
        headSha: second.headSha,
      }),
    });
    expect(blockedReview.status).toBe(200);
    const secondStored = daemon.store.getTask(second.task.id)!;
    expect(secondStored.status).toBe('review');
    expect(secondStored.reviewedSha).toBe(second.headSha);
    expect(
      daemon.store
        .listAlerts(setup.ws.id, { unacknowledgedOnly: true })
        .some((alert) => alert.taskId === second.task.id && alert.kind === 'merge_ready'),
    ).toBe(false);

    const secondResolved = await jsonFetch(
      resolveFeedbackUrl(setup, second.task.id, secondFeedback.json.feedback.id),
      {
        method: 'POST',
        body: JSON.stringify({ conclusion: '评审满足且要求已处理', evidence: 'review evidence' }),
      },
    );
    expect(secondResolved.status).toBe(200);
    expect(secondResolved.json.task.status).toBe('ready');
    expect(secondResolved.json.task.reviewedSha).toBe(second.headSha);
    expect(
      daemon.store
        .listAlerts(setup.ws.id, { unacknowledgedOnly: true })
        .some((alert) => alert.taskId === second.task.id && alert.kind === 'merge_ready'),
    ).toBe(true);

    const third = await createTaskWithCommit(setup, 'Handoff guard feedback', 'handoff-guard.txt', 'three\n');
    const thirdFeedback = await jsonFetch(feedbackUrl(setup, third.task.id), {
      method: 'POST',
      body: JSON.stringify({ text: '交接前仍未解决', kind: 'requirement' }),
    });
    expect(thirdFeedback.status).toBe(200);
    const handoffTask = await (daemon.orchestrator as unknown as {
      applyApprovalHandoff: (ws: typeof setup.ws, taskId: string) => Promise<Task>;
    }).applyApprovalHandoff(setup.ws, third.task.id);
    expect(handoffTask.status).toBe('review');
    expect(handoffTask.reviewedSha).toBe(third.headSha);
    const thirdResolved = await jsonFetch(
      resolveFeedbackUrl(setup, third.task.id, thirdFeedback.json.feedback.id),
      {
        method: 'POST',
        body: JSON.stringify({ conclusion: '交接评审已满足', evidence: 'handoff evidence' }),
      },
    );
    expect(thirdResolved.status).toBe(200);
    expect(thirdResolved.json.task.status).toBe('ready');
    expect(thirdResolved.json.task.reviewedSha).toBe(third.headSha);
  });

  it('restores adaptive ready after resolution only when the adaptive gate is satisfied', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon, { reviewMode: 'adaptive' });
    const { task, headSha } = await createTaskWithCommit(setup, 'Adaptive feedback restore', 'adaptive-restore.txt', 'a\n');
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
    expect(decide.json.task.status).toBe('ready');

    const added = await jsonFetch(feedbackUrl(setup, task.id), {
      method: 'POST',
      body: JSON.stringify({ text: 'adaptive ready 补充要求', kind: 'requirement' }),
    });
    expect(added.status).toBe(200);
    expect(added.json.task.status).toBe('review');
    expect(added.json.task.currentHeadSha).toBe(headSha);

    const resolved = await jsonFetch(resolveFeedbackUrl(setup, task.id, added.json.feedback.id), {
      method: 'POST',
      body: JSON.stringify({ conclusion: '已完成', evidence: 'adaptive evidence', headSha }),
    });
    expect(resolved.status).toBe(200);
    expect(resolved.json.task.status).toBe('ready');
    expect(resolved.json.task.currentHeadSha).toBe(headSha);
    expect(
      daemon.store
        .listAlerts(setup.ws.id, { unacknowledgedOnly: true })
        .some((alert) => alert.taskId === task.id && alert.kind === 'merge_ready'),
    ).toBe(true);
    const preview = await jsonFetch(`${daemon.url}${API_ROUTES.taskMergePreview(setup.ws.id, task.id)}`);
    expect(preview.status).toBe(200);
    expect(preview.json.preview.canMerge).toBe(true);
  });

  it('rejects patrol/empty pane credentials and injects patrol env into command probes', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon);
    const { task } = await createTaskWithCommit(setup, 'Patrol spoof guards', 'patrol.txt', 'p\n');

    for (const headers of [
      { 'X-Hook-Token': ' ' },
      { 'X-Pane-Id': ' ' },
      { 'X-Patrol-Id': 'patrol-1' },
      { 'X-24h-Source': 'patrol' },
    ]) {
      const res = await jsonFetch(feedbackUrl(setup, task.id), {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'should reject', kind: 'requirement' }),
      });
      expect(res.status, JSON.stringify(headers)).toBe(403);
    }

    const humanAdded = await jsonFetch(feedbackUrl(setup, task.id), {
      method: 'POST',
      body: JSON.stringify({ text: '真实人类要求', kind: 'requirement' }),
    });
    expect(humanAdded.status).toBe(200);
    const feedbackId = humanAdded.json.feedback.id;
    for (const headers of [
      { 'X-Pane-Id': setup.advisor.id, 'X-Hook-Token': setup.advisorToken, 'X-24h-Source': 'patrol' },
      { 'X-Pane-Id': setup.advisor.id, 'X-Hook-Token': setup.advisorToken, 'X-Patrol-Id': 'patrol-2' },
      { 'X-Pane-Id': ' ' },
      { 'X-24h-Source': 'patrol' },
    ]) {
      const res = await jsonFetch(resolveFeedbackUrl(setup, task.id, feedbackId), {
        method: 'POST',
        headers,
        body: JSON.stringify({ conclusion: 'done', evidence: 'ev' }),
      });
      expect(res.status, JSON.stringify(headers)).toBe(403);
    }

    const probe = await (daemon.patrolEngine as unknown as {
      executeProbe: (
        ws: typeof setup.ws,
        patrol: { id: string; workspaceId: string; kind: 'command'; command: string; timeoutMs?: number },
        signal: AbortSignal,
      ) => Promise<{ ok: boolean; output: string }>;
    }).executeProbe(
      setup.ws,
      {
        id: 'patrol-env-check',
        workspaceId: setup.ws.id,
        kind: 'command',
        command: 'node -e "console.log(process.env.TWENTYFOUR_PATROL_ID + \':\' + process.env.TWENTYFOUR_ACTOR_SOURCE)"',
        timeoutMs: 5000,
      },
      AbortSignal.timeout(5000),
    );
    expect(probe.ok).toBe(true);
    expect(probe.output.trim()).toBe('patrol-env-check:patrol');
  });

  it('rechecks policy after async source-head validation and rolls back late requirement additions', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon);
    const { task, headSha } = await createTaskWithCommit(setup, 'Late requirement merge race', 'late-req.txt', 'r\n');
    const workspace = daemon.store.getWorkspace(setup.ws.id)!;
    const storedTask = daemon.store.getTask(task.id)!;
    const targetSha = git(setup.repo, ['rev-parse', 'main']);
    const sourceBranch = storedTask.branchName!;
    const sourceRef = `refs/heads/${sourceBranch}`;
    let injected = false;
    const originalGetHeadSha = daemon.gitManager.getHeadSha.bind(daemon.gitManager);
    (daemon.gitManager as unknown as { getHeadSha: typeof daemon.gitManager.getHeadSha }).getHeadSha = async (repo, ref) => {
      const sha = await originalGetHeadSha(repo, ref);
      if (!injected && ref === sourceRef && daemon.store.loadOperation('merge:' + task.id)) {
        injected = true;
        const current = daemon.store.getTask(task.id)!;
        daemon.store.updateTask(setup.ws.id, task.id, {
          metadata: {
            ...(current.metadata ?? {}),
            userFeedback: [
              {
                id: 'fb-late-window',
                text: 'late open requirement',
                kind: 'requirement',
                status: 'open',
                createdAt: new Date().toISOString(),
                source: 'human',
              },
            ],
          },
        });
      }
      return sha;
    };

    await expect(
      daemon.gitManager.mergeTask(workspace, storedTask, {
        expectedHeadSha: headSha,
        expectedTargetBranch: 'main',
        expectedTargetSha: targetSha,
        confirmHumanApproval: true,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'MERGE_POLICY_CHANGED' });
    expect(git(setup.repo, ['rev-parse', 'main'])).toBe(targetSha);
    expect(git(setup.repo, ['status', '--porcelain'])).toBe('');
    expect(daemon.store.loadOperation('merge:' + task.id)).toBeUndefined();
  });

  it('serializes merge publish before concurrent feedback append and closes feedback after merge', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon);
    const { task, headSha } = await createTaskWithCommit(setup, 'Merge feedback lock', 'lock-merge.txt', 'm\n');
    const targetSha = git(setup.repo, ['rev-parse', 'main']);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const originalMerge = daemon.gitManager.mergeTask.bind(daemon.gitManager);
    vi.spyOn(daemon.gitManager, 'mergeTask').mockImplementation(async (...args) => {
      entered.resolve();
      await release.promise;
      return originalMerge(...args);
    });
    const mergePromise = jsonFetch(`${daemon.url}${API_ROUTES.taskMerge(setup.ws.id, task.id)}`, {
      method: 'POST',
      body: JSON.stringify({
        expectedHeadSha: headSha,
        expectedTargetBranch: 'main',
        expectedTargetSha: targetSha,
        confirmHumanApproval: true,
      }),
    });
    await entered.promise;
    let feedbackSettled = false;
    const feedbackPromise = jsonFetch(feedbackUrl(setup, task.id), {
      method: 'POST',
      body: JSON.stringify({ text: 'merge 期间追加要求', kind: 'requirement' }),
    }).then((response) => {
      feedbackSettled = true;
      return response;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(feedbackSettled).toBe(false);
    release.resolve();
    const [mergeRes, feedbackRes] = await Promise.all([mergePromise, feedbackPromise]);
    expect(mergeRes.status).toBe(200);
    expect(feedbackRes.status).toBe(409);
    expect(feedbackRes.json.error?.code).toBe('TASK_CLOSED');
    expect(getTaskUserFeedback(daemon.store.getTask(task.id)!)).toEqual([]);
    expect(daemon.store.listTaskEvents(task.id).some((event) => event.type === 'feedback_added')).toBe(false);
  });

  it('serializes feedback append before concurrent merge so merge sees the unresolved requirement', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon);
    const { task, headSha } = await createTaskWithCommit(setup, 'Feedback merge lock', 'lock-feedback.txt', 'f\n');
    const targetSha = git(setup.repo, ['rev-parse', 'main']);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const originalResolveHeads = daemon.gitManager.resolveTaskDecisionHeads.bind(daemon.gitManager);
    vi.spyOn(daemon.gitManager, 'resolveTaskDecisionHeads').mockImplementation(async (...args) => {
      entered.resolve();
      await release.promise;
      return originalResolveHeads(...args);
    });
    const feedbackPromise = jsonFetch(feedbackUrl(setup, task.id), {
      method: 'POST',
      body: JSON.stringify({ text: '先行追加的阻断要求', kind: 'requirement' }),
    });
    await entered.promise;
    let mergeSettled = false;
    const mergePromise = jsonFetch(`${daemon.url}${API_ROUTES.taskMerge(setup.ws.id, task.id)}`, {
      method: 'POST',
      body: JSON.stringify({
        expectedHeadSha: headSha,
        expectedTargetBranch: 'main',
        expectedTargetSha: targetSha,
        confirmHumanApproval: true,
      }),
    }).then((response) => {
      mergeSettled = true;
      return response;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(mergeSettled).toBe(false);
    release.resolve();
    const feedbackRes = await feedbackPromise;
    const mergeRes = await mergePromise;
    expect(feedbackRes.status).toBe(200);
    expect(mergeRes.status).toBe(409);
    expect(mergeRes.json.error?.code).toBe('UNRESOLVED_USER_REQUIREMENT');
  });

});
