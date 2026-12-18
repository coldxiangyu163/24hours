import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  type MergePreviewResponse,
  type MergeTaskResponse,
  type RecordDecisionResponse,
  type RecordReviewResponse,
  type VerifyTaskResponse,
  type WorkspaceConfig,
} from '@24hours/shared';
import { startDaemonServer, type DaemonServerHandle } from '../src/index.js';

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[], env?: Record<string, string>): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  }).trim();
}

function initRepo(): string {
  const repo = tempDir('24h-adaptive-repo-');
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@24hours.local']);
  git(repo, ['config', 'user.name', '24h Test']);
  writeFileSync(join(repo, 'README.md'), '# adaptive\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  return repo;
}

async function startDaemon(): Promise<DaemonServerHandle> {
  const daemon = await startDaemonServer({
    port: 0,
    dataDir: tempDir('24h-adaptive-data-'),
    dbPath: ':memory:',
    enablePatrolScheduler: false,
    enableAutoStartPanes: false,
  });
  handles.push(daemon);
  return daemon;
}

async function post<T>(url: string, body?: unknown): Promise<{ status: number; json: T }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as T };
}

async function get<T>(url: string): Promise<{ status: number; json: T }> {
  const res = await fetch(url);
  return { status: res.status, json: (await res.json()) as T };
}

interface Setup {
  daemon: DaemonServerHandle;
  repo: string;
  ws: WorkspaceConfig;
  advisorId: string;
  reviewIds: string[];
}

function setupWorkspace(
  daemon: DaemonServerHandle,
  options: { verifyCommands?: WorkspaceConfig['verifyCommands']; reviewMode?: WorkspaceConfig['reviewMode']; mergeAuthority?: WorkspaceConfig['mergeAuthority'] } = {},
): Setup {
  const repo = initRepo();
  const ws = daemon.store.createWorkspace({
    name: 'Adaptive',
    repoPath: repo,
    defaultBranch: 'main',
    worktreeEnabled: true,
    reviewMode: options.reviewMode ?? 'adaptive',
    mergeAuthority: options.mergeAuthority ?? 'human',
    verifyCommands: options.verifyCommands ?? [],
  });
  const advisor = daemon.store.createPane(ws.id, { name: 'Advisor', role: 'advisor', adapterId: 'shell' })!;
  const review1 = daemon.store.createPane(ws.id, { name: 'Review 1', role: 'review', adapterId: 'shell' })!;
  const review2 = daemon.store.createPane(ws.id, { name: 'Review 2', role: 'review', adapterId: 'shell' })!;
  return { daemon, repo, ws, advisorId: advisor.id, reviewIds: [review1.id, review2.id] };
}

async function taskWithCommit(
  setup: Setup,
  title: string,
  file = 'feature.txt',
  content = 'change\n',
  taskOptions: { requireReview?: boolean; requireVerification?: boolean } = {},
) {
  const { daemon, ws } = setup;
  const created = daemon.store.createTask(ws.id, { title, status: 'active', ...taskOptions })!;
  const prepared = await daemon.gitManager.ensureTaskWorktree(ws, created);
  writeFileSync(join(prepared.worktreePath, file), content);
  git(prepared.worktreePath, ['add', file]);
  git(prepared.worktreePath, ['commit', '-m', title]);
  const headSha = git(prepared.worktreePath, ['rev-parse', 'HEAD']);
  const task = daemon.store.getTask(created.id)!;
  return { task, worktreePath: prepared.worktreePath, headSha };
}

function commitIn(repo: string, worktreePath: string, file: string, content: string, message: string): string {
  writeFileSync(join(worktreePath, file), content);
  git(worktreePath, ['add', file]);
  git(worktreePath, ['commit', '-m', message]);
  return git(worktreePath, ['rev-parse', 'HEAD']);
}

async function decide(
  setup: Setup,
  taskId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: RecordDecisionResponse & { error?: { code: string; details?: Record<string, unknown> } } }> {
  return post(
    `${setup.daemon.url}${API_ROUTES.taskDecision(setup.ws.id, taskId)}`,
    { callerPaneId: setup.advisorId, ...body },
  );
}

async function approve(
  setup: Setup,
  taskId: string,
  reviewerPaneId: string,
  headSha: string,
  decision: 'approved' | 'changes_requested' = 'approved',
): Promise<{ status: number; json: RecordReviewResponse & { error?: { code: string } } }> {
  return post(`${setup.daemon.url}${API_ROUTES.taskReview(setup.ws.id, taskId)}`, {
    reviewerPaneId,
    decision,
    summary: `${decision} @ ${headSha.slice(0, 8)}`,
    headSha,
  });
}

async function preview(setup: Setup, taskId: string): Promise<MergePreviewResponse['preview']> {
  const res = await get<MergePreviewResponse>(`${setup.daemon.url}${API_ROUTES.taskMergePreview(setup.ws.id, taskId)}`);
  expect(res.status).toBe(200);
  return res.json.preview;
}

async function merge(
  setup: Setup,
  taskId: string,
  headSha: string,
  extra: Record<string, unknown> = {},
): Promise<{ status: number; json: MergeTaskResponse & { error?: { code: string; details?: Record<string, unknown> } } }> {
  return post(`${setup.daemon.url}${API_ROUTES.taskMerge(setup.ws.id, taskId)}`, {
    expectedHeadSha: headSha,
    confirmHumanApproval: true,
    ...extra,
  });
}

afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.stop();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Advisor adaptive task decisions and SHA-bound merge gate', () => {
  it('blocks missing decisions, distinguishes explicit direct waiver, enforces role/constraints, and merges via real endpoint', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon);
    const { ws, advisorId, reviewIds } = setup;
    const { task, headSha } = await taskWithCommit(setup, 'Direct waiver');

    const before = await preview(setup, task.id);
    expect(before.canMerge).toBe(false);
    expect(before.reviewMode).toBe('adaptive');
    expect(before.mergeBlockers?.map((b) => b.code)).toContain('REVIEW_DECISION_MISSING');
    const blockedMerge = await merge(setup, task.id, headSha);
    expect(blockedMerge.status).toBe(409);
    expect(blockedMerge.json.error?.code).toBe('REVIEW_DECISION_MISSING');

    const wrongRole = await decide(setup, task.id, {
      callerPaneId: reviewIds[0],
      scope: 'direct',
      verification: 'not_required',
      rationale: 'not advisor',
    });
    expect(wrongRole.status).toBe(403);
    expect(wrongRole.json.error?.code).toBe('DECISION_FORBIDDEN_ROLE');

    const mismatch = await decide(setup, task.id, {
      scope: 'direct',
      verification: 'not_required',
      rationale: 'wrong head',
      headSha: '0'.repeat(40),
    });
    expect(mismatch.status).toBe(409);
    expect(mismatch.json.error?.code).toBe('SHA_MISMATCH');

    const decided = await decide(setup, task.id, {
      scope: 'direct',
      verification: 'not_required',
      rationale: 'Small local copy change with no configured checks.',
      adjudication: 'No blocking reviewer opinion.',
      reusedEvidence: ['ticket-123 discussion'],
    });
    expect(decided.status).toBe(200);
    expect(decided.json.decision.headSha).toBe(headSha);
    expect(decided.json.decision.byPaneId).toBe(advisorId);
    expect(decided.json.decision.reusedEvidence).toEqual(['ticket-123 discussion']);
    expect(decided.json.task.status).toBe('ready');

    const after = await preview(setup, task.id);
    expect(after.canMerge).toBe(true);
    expect(after.reviewWaived).toBe(true);
    expect(after.reviewSatisfied).toBe(true);
    expect(after.verificationWaived).toBe(true);
    expect(after.verificationSatisfied).toBe(true);
    expect(after.decisionMatchesHead).toBe(true);
    expect(after.mergeBlockers).toEqual([]);

    const noApproval = await merge(setup, task.id, headSha, { confirmHumanApproval: false });
    expect(noApproval.status).toBe(400);
    expect(noApproval.json.error?.code).toBe('HUMAN_APPROVAL_REQUIRED');

    const merged = await merge(setup, task.id, headSha, { strategy: 'squash' });
    expect(merged.status).toBe(200);
    expect(merged.json.task.status).toBe('done');
    expect(git(setup.repo, ['show', 'main:feature.txt'])).toBe('change');
    expect(git(setup.repo, ['log', '-1', '--format=%s', 'main'])).toContain('Direct waiver');

    // Task-level constraints cannot be downgraded by a decision.
    const requiredReview = await taskWithCommit(setup, 'Needs review', 'r.txt', 'r\n', { requireReview: true });
    const directRejected = await decide(setup, requiredReview.task.id, {
      scope: 'direct',
      verification: 'not_required',
      rationale: 'try waive',
    });
    expect(directRejected.status).toBe(409);
    expect(directRejected.json.error?.code).toBe('REVIEW_CONSTRAINT_VIOLATION');

    const requiredVerify = await taskWithCommit(setup, 'Needs verify', 'v.txt', 'v\n', { requireVerification: true });
    const verifyRejected = await decide(setup, requiredVerify.task.id, {
      scope: 'direct',
      verification: 'not_required',
      rationale: 'try waive',
    });
    expect(verifyRejected.status).toBe(409);
    expect(verifyRejected.json.error?.code).toBe('VERIFICATION_CONSTRAINT_VIOLATION');
  });

  it('enforces single and dual review scopes against current-HEAD approvals', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon);
    const { ws, reviewIds } = setup;

    const singleTask = await taskWithCommit(setup, 'Single review');
    const singleDecision = await decide(setup, singleTask.task.id, {
      scope: 'single',
      verification: 'not_required',
      rationale: 'Moderate change needs one independent review.',
    });
    expect(singleDecision.status).toBe(200);
    expect(singleDecision.json.task.status).not.toBe('ready');
    let p = await preview(setup, singleTask.task.id);
    expect(p.canMerge).toBe(false);
    expect(p.mergeBlockers?.map((b) => b.code)).toContain('REVIEW_REQUIRED');
    expect(p.reviewWaived).toBe(false);
    expect((await merge(setup, singleTask.task.id, singleTask.headSha)).status).toBe(409);
    expect((await approve(setup, singleTask.task.id, reviewIds[0], singleTask.headSha)).status).toBe(200);
    p = await preview(setup, singleTask.task.id);
    expect(p.canMerge).toBe(true);
    expect(p.reviewSatisfied).toBe(true);
    expect((await merge(setup, singleTask.task.id, singleTask.headSha)).status).toBe(200);

    const dualTask = await taskWithCommit(setup, 'Dual review', 'dual.txt', 'dual\n');
    const dualDecision = await decide(setup, dualTask.task.id, {
      scope: 'dual',
      verification: 'not_required',
      rationale: 'Cross-cutting change needs two reviewers.',
    });
    expect(dualDecision.status).toBe(200);
    await approve(setup, dualTask.task.id, reviewIds[0], dualTask.headSha);
    p = await preview(setup, dualTask.task.id);
    expect(p.canMerge).toBe(false);
    expect(p.requiredReviewCount).toBe(2);
    expect(p.approvedReviewerCount).toBe(1);
    expect(p.mergeBlockers?.map((b) => b.code)).toContain('REVIEW_REQUIRED');
    await approve(setup, dualTask.task.id, reviewIds[1], dualTask.headSha);
    p = await preview(setup, dualTask.task.id);
    expect(p.canMerge).toBe(true);
    expect(p.reviewSatisfied).toBe(true);
    expect((await merge(setup, dualTask.task.id, dualTask.headSha)).status).toBe(200);

    // A blocking verdict on the current SHA keeps the gate closed.
    const blockingTask = await taskWithCommit(setup, 'Blocking verdict', 'blocking.txt', 'blocking\n');
    await decide(setup, blockingTask.task.id, {
      scope: 'single',
      verification: 'not_required',
      rationale: 'Single review with blocking verdict check.',
    });
    await approve(setup, blockingTask.task.id, reviewIds[0], blockingTask.headSha, 'changes_requested');
    p = await preview(setup, blockingTask.task.id);
    expect(p.canMerge).toBe(false);
    expect(p.mergeBlockers?.map((b) => b.code)).toContain('BLOCKING_REVIEW_VERDICT');
  });

  it('blocks required verification with empty commands, failure until current-SHA re-verify, stale SHA/target, and old evidence', async () => {
    const daemon = await startDaemon();
    const emptySetup = setupWorkspace(daemon);
    const emptyTask = await taskWithCommit(emptySetup, 'No checks but required');
    expect((await decide(emptySetup, emptyTask.task.id, {
      scope: 'direct',
      verification: 'required',
      rationale: 'Requires verification despite empty workspace commands.',
    })).status).toBe(200);
    // Existing verify run with zero commands cannot become passing evidence.
    const emptyVerify = await post<VerifyTaskResponse>(
      `${daemon.url}${API_ROUTES.taskVerify(emptySetup.ws.id, emptyTask.task.id)}`,
    );
    expect(emptyVerify.status).toBe(200);
    expect(emptyVerify.json.result.steps).toHaveLength(0);
    const emptyPreview = await preview(emptySetup, emptyTask.task.id);
    expect(emptyPreview.canMerge).toBe(false);
    expect(emptyPreview.mergeBlockers?.map((b) => b.code)).toContain('VERIFICATION_CONFIG_MISSING');
    expect((await merge(emptySetup, emptyTask.task.id, emptyTask.headSha)).status).toBe(409);

    const check = `node -e "process.exit(require('fs').existsSync('ok.txt') ? 0 : 1)"`;
    const setup = setupWorkspace(daemon, {
      verifyCommands: [{ id: 'v1', name: 'ok marker', command: check }],
    });
    const { task, worktreePath, headSha } = await taskWithCommit(setup, 'Verify flow', 'other.txt', 'one\n');
    const decision = await decide(setup, task.id, {
      scope: 'direct',
      verification: 'required',
      rationale: 'Configured check is relevant.',
    });
    expect(decision.status).toBe(200);
    let p = await preview(setup, task.id);
    expect(p.canMerge).toBe(false);
    expect(p.mergeBlockers?.map((b) => b.code)).toContain('VERIFICATION_REQUIRED');

    const failed = await post<VerifyTaskResponse>(`${daemon.url}${API_ROUTES.taskVerify(setup.ws.id, task.id)}`);
    expect(failed.status).toBe(200);
    expect(failed.json.result.passed).toBe(false);
    p = await preview(setup, task.id);
    expect(p.canMerge).toBe(false);
    expect(p.mergeBlockers?.map((b) => b.code)).toContain('VERIFICATION_FAILED');
    expect((await merge(setup, task.id, headSha)).status).toBe(409);

    // Candidate SHA changes: old decision and old failed evidence cannot pass.
    const newHead = commitIn(setup.repo, worktreePath, 'ok.txt', 'ok\n', 'Add ok marker');
    p = await preview(setup, task.id);
    expect(p.canMerge).toBe(false);
    expect(p.mergeBlockers?.map((b) => b.code)).toContain('REVIEW_DECISION_STALE');
    expect(p.mergeBlockers?.map((b) => b.code)).toContain('VERIFICATION_STALE');

    const newDecision = await decide(setup, task.id, {
      scope: 'direct',
      verification: 'required',
      rationale: 'New HEAD still requires verification.',
      headSha: newHead,
      reusedEvidence: [`old verified evidence ${headSha}`],
    });
    expect(newDecision.status).toBe(200);
    p = await preview(setup, task.id);
    expect(p.canMerge).toBe(false);
    expect(p.mergeBlockers?.map((b) => b.code)).toContain('VERIFICATION_STALE');

    const passed = await post<VerifyTaskResponse>(`${daemon.url}${API_ROUTES.taskVerify(setup.ws.id, task.id)}`);
    expect(passed.status).toBe(200);
    expect(passed.json.result.passed).toBe(true);
    expect(passed.json.result.steps.length).toBeGreaterThan(0);
    p = await preview(setup, task.id);
    expect(p.canMerge).toBe(true);
    expect(p.verificationSatisfied).toBe(true);

    // Target movement after decision blocks merge even without expected target fields.
    git(setup.repo, ['checkout', 'main']);
    writeFileSync(join(setup.repo, 'main-only.txt'), 'moved\n');
    git(setup.repo, ['add', 'main-only.txt']);
    git(setup.repo, ['commit', '-m', 'Main moved']);
    p = await preview(setup, task.id);
    expect(p.canMerge).toBe(false);
    expect(p.mergeBlockers?.map((b) => b.code)).toContain('TARGET_CHANGED');
    const targetBlocked = await merge(setup, task.id, newHead);
    expect(targetBlocked.status).toBe(409);
    expect(targetBlocked.json.error?.code).toBe('TARGET_CHANGED');

    // Refresh decision against the new target and merge through the real endpoint.
    expect((await decide(setup, task.id, {
      scope: 'direct',
      verification: 'required',
      rationale: 'Refreshed for moved target.',
      headSha: newHead,
    })).status).toBe(200);
    p = await preview(setup, task.id);
    expect(p.canMerge).toBe(true);
    expect((await merge(setup, task.id, newHead)).status).toBe(200);
  });

  it('preserves fixed workspace modes while keeping the adaptive gate off', async () => {
    const daemon = await startDaemon();
    const fixed = setupWorkspace(daemon, { reviewMode: 'single', verifyCommands: [] });
    const { task, headSha } = await taskWithCommit(fixed, 'Fixed mode');
    const p = await preview(fixed, task.id);
    expect(p.reviewMode).toBe('single');
    expect(p.canMerge).toBe(true);
    expect(p.mergeBlockers).toEqual([]);
    const merged = await merge(fixed, task.id, headSha);
    expect(merged.status).toBe(200);
    expect(merged.json.task.status).toBe('done');
  });
});
