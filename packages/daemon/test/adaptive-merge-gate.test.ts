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
  advisorToken: string;
  reviewIds: string[];
  reviewTokens: string[];
}

function setupWorkspace(
  daemon: DaemonServerHandle,
  options: {
    verifyCommands?: WorkspaceConfig['verifyCommands'];
    reviewMode?: WorkspaceConfig['reviewMode'];
    mergeAuthority?: WorkspaceConfig['mergeAuthority'];
    reviewCount?: number;
    defaultBranch?: string;
  } = {},
): Setup {
  const repo = initRepo();
  const ws = daemon.store.createWorkspace({
    name: 'Adaptive',
    repoPath: repo,
    defaultBranch: options.defaultBranch ?? 'main',
    worktreeEnabled: true,
    reviewMode: options.reviewMode ?? 'adaptive',
    mergeAuthority: options.mergeAuthority ?? 'human',
    verifyCommands: options.verifyCommands ?? [],
  });
  const advisor = daemon.store.createPane(ws.id, { name: 'Advisor', role: 'advisor', adapterId: 'shell' })!;
  const reviews = Array.from({ length: options.reviewCount ?? 2 }, (_, index) =>
    daemon.store.createPane(ws.id, { name: `Review ${index + 1}`, role: 'review', adapterId: 'shell' })!,
  );
  const panes = [advisor, ...reviews];
  for (const pane of panes) daemon.ptyManager.getPaneState(pane);
  return {
    daemon,
    repo,
    ws,
    advisorId: advisor.id,
    advisorToken: daemon.ptyManager.getPaneHookToken(advisor.id)!,
    reviewIds: reviews.map((pane) => pane.id),
    reviewTokens: reviews.map((pane) => daemon.ptyManager.getPaneHookToken(pane.id)!),
  };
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

async function postDecisionRaw(
  setup: Setup,
  taskId: string,
  body: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<{ status: number; json: RecordDecisionResponse & { error?: { code: string; details?: Record<string, unknown> } } }> {
  const res = await fetch(`${setup.daemon.url}${API_ROUTES.taskDecision(setup.ws.id, taskId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as RecordDecisionResponse & { error?: { code: string; details?: Record<string, unknown> } } };
}

async function decide(
  setup: Setup,
  taskId: string,
  body: Record<string, unknown>,
  options: { paneId?: string; token?: string; omitBodyCaller?: boolean } = {},
): Promise<{ status: number; json: RecordDecisionResponse & { error?: { code: string; details?: Record<string, unknown> } } }> {
  const paneId = options.paneId ?? setup.advisorId;
  const token = options.token ?? setup.advisorToken;
  const requestBody = options.omitBodyCaller
    ? body
    : { callerPaneId: paneId, ...body };
  return postDecisionRaw(
    setup,
    taskId,
    requestBody,
    { 'X-Pane-Id': paneId, 'X-Hook-Token': token },
  );
}

async function patchTask(
  setup: Setup,
  taskId: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: { task?: { metadata?: Record<string, unknown>; requireReview?: boolean; [key: string]: unknown }; error?: { code: string } } }> {
  const res = await fetch(`${setup.daemon.url}${API_ROUTES.task(setup.ws.id, taskId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as { task?: { metadata?: Record<string, unknown> }; error?: { code: string } } };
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

    const noCreds = await post(setup.daemon.url + API_ROUTES.taskDecision(ws.id, task.id), {
      callerPaneId: advisorId,
      scope: 'direct',
      verification: 'not_required',
      rationale: 'no creds',
    });
    expect(noCreds.status).toBe(403);
    expect(noCreds.json.error?.code).toBe('DECISION_FORBIDDEN_ROLE');

    const wrongRole = await decide(
      setup,
      task.id,
      { scope: 'direct', verification: 'not_required', rationale: 'not advisor' },
      { paneId: reviewIds[0], token: setup.reviewTokens[0] },
    );
    expect(wrongRole.status).toBe(403);
    expect(wrongRole.json.error?.code).toBe('DECISION_FORBIDDEN_ROLE');

    const forged = await decide(
      setup,
      task.id,
      { scope: 'direct', verification: 'not_required', rationale: 'forged' },
      { token: 'forged-bad-token' },
    );
    expect(forged.status).toBe(403);
    expect(forged.json.error?.code).toBe('DECISION_FORBIDDEN_ROLE');

    const conflict = await postDecisionRaw(
      setup,
      task.id,
      { scope: 'direct', verification: 'not_required', rationale: 'conflict', callerPaneId: reviewIds[0] },
      { 'X-Pane-Id': advisorId, 'X-Hook-Token': setup.advisorToken },
    );
    expect(conflict.status).toBe(403);
    expect(conflict.json.error?.code).toBe('DECISION_FORBIDDEN_ROLE');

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
    expect(decided.json.task.reviewedSha ?? null).toBeNull();
    expect(decided.json.decision.targetBranch).toBe('main');
    expect(decided.json.decision.targetSha).toBe(git(setup.repo, ['rev-parse', 'main']));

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

  it('protects internal metadata and workflow requirements from PATCH tampering and requires full target snapshots', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon);
    const { task, headSha } = await taskWithCommit(setup, 'Protected metadata', 'protect.txt', 'p\n', {
      requireReview: true,
      requireVerification: true,
    });

    const ordinary = await patchTask(setup, task.id, { metadata: { custom: 'keep' } });
    expect(ordinary.status).toBe(200);
    expect(ordinary.json.task?.metadata).toMatchObject({
      custom: 'keep',
      requireReview: true,
      requireVerification: true,
    });

    const existingDecision = {
      headSha,
      scope: 'direct',
      verification: 'not_required',
      rationale: 'existing decision',
      byPaneId: setup.advisorId,
      recordedAt: new Date().toISOString(),
      targetBranch: 'main',
      targetSha: git(setup.repo, ['rev-parse', 'main']),
    };
    daemon.store.updateTask(setup.ws.id, task.id, {
      metadata: {
        ...(daemon.store.getTask(task.id)?.metadata ?? {}),
        reviewDecision: existingDecision,
        escalatedToAdvisor: true,
        needsHumanReview: true,
        reviewCapExceeded: true,
      },
    });

    const protectedOriginals: Record<string, unknown> = {
      reviewDecision: existingDecision,
      escalatedToAdvisor: true,
      needsHumanReview: true,
      reviewCapExceeded: true,
    };
    for (const [key, value] of [
      ['reviewDecision', null],
      ['escalatedToAdvisor', false],
      ['needsHumanReview', false],
      ['reviewCapExceeded', false],
    ] as const) {
      const tamper = await patchTask(setup, task.id, { metadata: { [key]: value } });
      expect(tamper.status, key).toBe(400);
      const current = daemon.store.getTask(task.id)!;
      expect(current.metadata?.[key], key).toEqual(protectedOriginals[key]);
    }
    expect(daemon.store.getTask(task.id)!.metadata?.reviewDecision).toEqual(existingDecision);
    expect(daemon.store.getTask(task.id)!.metadata?.needsHumanReview).toBe(true);

    const ordinaryAfter = await patchTask(setup, task.id, { metadata: { custom: 'updated' } });
    expect(ordinaryAfter.status).toBe(200);
    expect(ordinaryAfter.json.task?.metadata).toMatchObject({
      custom: 'updated',
      requireReview: true,
      requireVerification: true,
      escalatedToAdvisor: true,
      needsHumanReview: true,
      reviewCapExceeded: true,
    });
    expect(ordinaryAfter.json.task?.metadata?.reviewDecision).toEqual(existingDecision);

    const managedHeaders = {
      'X-Pane-Id': setup.advisorId,
      'X-Hook-Token': setup.advisorToken,
    };
    const managedTopLevel = await patchTask(
      setup,
      task.id,
      { requireReview: false, requireVerification: false },
      managedHeaders,
    );
    expect(managedTopLevel.status).toBe(403);
    expect(managedTopLevel.json.error?.code).toBe('WORKFLOW_REQUIREMENT_PROTECTED');
    const managedMetadata = await patchTask(
      setup,
      task.id,
      { metadata: { requireReview: false, requireVerification: false } },
      managedHeaders,
    );
    expect(managedMetadata.status).toBe(409);
    expect(managedMetadata.json.error?.code).toBe('WORKFLOW_REQUIREMENT_PROTECTED');
    const afterManaged = daemon.store.getTask(task.id)!;
    expect(afterManaged.metadata?.requireReview).toBe(true);
    expect(afterManaged.metadata?.requireVerification).toBe(true);

    const managedOrdinary = await patchTask(
      setup,
      task.id,
      { metadata: { ordinaryFromPane: 'yes' } },
      managedHeaders,
    );
    expect(managedOrdinary.status).toBe(200);
    expect(managedOrdinary.json.task?.metadata).toMatchObject({
      ordinaryFromPane: 'yes',
      requireReview: true,
      requireVerification: true,
      needsHumanReview: true,
      escalatedToAdvisor: true,
      reviewCapExceeded: true,
    });

    // A decision recorded without target snapshot metadata is not sufficient.
    const snapshotTask = await taskWithCommit(setup, 'Missing target snapshot', 'snapshot.txt', 's\n');
    const snapshotHead = snapshotTask.headSha;
    daemon.store.createTask;
    daemon.store.updateTask(setup.ws.id, snapshotTask.task.id, {
      metadata: {
        reviewDecision: {
          headSha: snapshotHead,
          scope: 'direct',
          verification: 'not_required',
          rationale: 'legacy without target',
          byPaneId: setup.advisorId,
          recordedAt: new Date().toISOString(),
        },
      },
    });
    const snapshotPreview = await preview(setup, snapshotTask.task.id);
    expect(snapshotPreview.canMerge).toBe(false);
    expect(snapshotPreview.mergeBlockers?.map((b) => b.code)).toContain('TARGET_SNAPSHOT_MISSING');
    expect((await merge(setup, snapshotTask.task.id, snapshotHead)).status).toBe(409);

    // Unresolvable target branch fails decision explicitly with 409.
    const targetTask = await taskWithCommit(setup, 'Missing target branch', 'target.txt', 't\n');
    daemon.store.updateWorkspace(setup.ws.id, { defaultBranch: 'does-not-exist' });
    const targetDecision = await decide(setup, targetTask.task.id, {
      scope: 'direct',
      verification: 'not_required',
      rationale: 'target unavailable',
    });
    expect(targetDecision.status).toBe(409);
    expect(targetDecision.json.error?.code).toBe('DECISION_TARGET_UNAVAILABLE');
    daemon.store.updateWorkspace(setup.ws.id, { defaultBranch: 'main' });
  });

  it('applies adjudication only to earlier blocking votes, preserves needsHumanReview, and gates direct readiness', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon);
    const { reviewIds } = setup;

    const adjudicated = await taskWithCommit(setup, 'Adjudicated block', 'adj.txt', 'a\n');
    await approve(setup, adjudicated.task.id, reviewIds[0], adjudicated.headSha, 'changes_requested');
    await approve(setup, adjudicated.task.id, reviewIds[1], adjudicated.headSha);
    const decision = await decide(setup, adjudicated.task.id, {
      scope: 'single',
      verification: 'not_required',
      rationale: 'One approval and old block resolved.',
      adjudication: 'Earlier non-blocking objection adjudicated.',
      headSha: adjudicated.headSha,
    });
    expect(decision.status).toBe(200);
    let p = await preview(setup, adjudicated.task.id);
    expect(p.approvedReviewerCount).toBe(1);
    expect(p.mergeBlockers?.map((b) => b.code)).not.toContain('BLOCKING_REVIEW_VERDICT');
    expect(p.canMerge).toBe(true);
    expect((await merge(setup, adjudicated.task.id, adjudicated.headSha)).status).toBe(200);

    const lateBlock = await taskWithCommit(setup, 'Late block', 'late.txt', 'l\n');
    await approve(setup, lateBlock.task.id, reviewIds[0], lateBlock.headSha);
    const lateDecision = await decide(setup, lateBlock.task.id, {
      scope: 'single',
      verification: 'not_required',
      rationale: 'Approve with adjudication note.',
      adjudication: 'Adjudicate prior notes only.',
      headSha: lateBlock.headSha,
    });
    expect(lateDecision.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 8));
    await approve(setup, lateBlock.task.id, reviewIds[1], lateBlock.headSha, 'changes_requested');
    p = await preview(setup, lateBlock.task.id);
    expect(p.canMerge).toBe(false);
    expect(p.mergeBlockers?.map((b) => b.code)).toContain('BLOCKING_REVIEW_VERDICT');

    const escalationTask = await taskWithCommit(setup, 'Human review preserved', 'human.txt', 'h\n');
    daemon.store.updateTask(setup.ws.id, escalationTask.task.id, {
      metadata: {
        ...(daemon.store.getTask(escalationTask.task.id)?.metadata ?? {}),
        escalatedToAdvisor: true,
        reviewCapExceeded: true,
        needsHumanReview: true,
      },
    });
    const direct = await decide(setup, escalationTask.task.id, {
      scope: 'direct',
      verification: 'not_required',
      rationale: 'Direct acceptance attempted.',
      headSha: escalationTask.headSha,
    });
    expect(direct.status).toBe(200);
    expect(direct.json.task.status).toBe('active');
    expect(direct.json.task.reviewedSha ?? null).toBeNull();
    expect(direct.json.task.metadata).toMatchObject({
      escalatedToAdvisor: false,
      reviewCapExceeded: false,
      needsHumanReview: true,
    });
    p = await preview(setup, escalationTask.task.id);
    expect(p.canMerge).toBe(false);
    expect(p.mergeBlockers?.map((b) => b.code)).toContain('ESCALATION_UNRESOLVED');

    const directBlockedTask = await taskWithCommit(setup, 'Direct with old blocking vote', 'direct-block.txt', 'd\n');
    await approve(setup, directBlockedTask.task.id, reviewIds[0], directBlockedTask.headSha, 'changes_requested');
    const directBlocked = await decide(setup, directBlockedTask.task.id, {
      scope: 'direct',
      verification: 'not_required',
      rationale: 'Direct acceptance with blocking verdict.',
      headSha: directBlockedTask.headSha,
    });
    expect(directBlocked.status).toBe(200);
    expect(directBlocked.json.task.status).toBe('active');
    expect(directBlocked.json.task.reviewedSha ?? null).toBeNull();
    p = await preview(setup, directBlockedTask.task.id);
    expect(p.mergeBlockers?.map((b) => b.code)).toContain('BLOCKING_REVIEW_VERDICT');
    const directAdjudicated = await decide(setup, directBlockedTask.task.id, {
      scope: 'direct',
      verification: 'not_required',
      rationale: 'Direct acceptance with explicit adjudication.',
      adjudication: 'Old blocking note resolved by Advisor.',
      headSha: directBlockedTask.headSha,
    });
    expect(directAdjudicated.status).toBe(200);
    expect(directAdjudicated.json.task.status).toBe('ready');
    expect(directAdjudicated.json.task.reviewedSha ?? null).toBeNull();
    p = await preview(setup, directBlockedTask.task.id);
    expect(p.canMerge).toBe(true);
    expect(p.reviewWaived).toBe(true);
  });

  it('does not mark adaptive reviews ready without a valid current decision and uses two approvals for dual with three review panes', async () => {
    const daemon = await startDaemon();
    const setup = setupWorkspace(daemon, { reviewCount: 3 });
    const { reviewIds } = setup;

    const noDecision = await taskWithCommit(setup, 'No decision review', 'nodec.txt', 'n\n');
    await approve(setup, noDecision.task.id, reviewIds[0], noDecision.headSha);
    let task = daemon.store.getTask(noDecision.task.id)!;
    expect(task.status).not.toBe('ready');
    expect(task.reviewedSha ?? null).toBeNull();
    await approve(setup, noDecision.task.id, reviewIds[1], noDecision.headSha);
    task = daemon.store.getTask(noDecision.task.id)!;
    expect(task.status).not.toBe('ready');
    expect(task.reviewedSha ?? null).toBeNull();
    const noDecisionPreview = await preview(setup, noDecision.task.id);
    expect(noDecisionPreview.canMerge).toBe(false);
    expect(noDecisionPreview.reviewSatisfied).toBe(false);
    expect(noDecisionPreview.mergeBlockers?.map((b) => b.code)).toContain('REVIEW_DECISION_MISSING');

    const staleDecisionTask = await taskWithCommit(setup, 'Stale decision review', 'stale-review.txt', 's\n');
    const staleDecision = await decide(setup, staleDecisionTask.task.id, {
      scope: 'single',
      verification: 'not_required',
      rationale: 'Decision bound to old commit.',
      headSha: staleDecisionTask.headSha,
    });
    expect(staleDecision.status).toBe(200);
    const newerHead = commitIn(setup.repo, staleDecisionTask.worktreePath, 'stale-review.txt', 'new\n', 'Move candidate');
    await approve(setup, staleDecisionTask.task.id, reviewIds[0], newerHead);
    task = daemon.store.getTask(staleDecisionTask.task.id)!;
    expect(task.status).not.toBe('ready');
    expect(task.reviewedSha ?? null).toBeNull();
    const stalePreview = await preview(setup, staleDecisionTask.task.id);
    expect(stalePreview.canMerge).toBe(false);
    expect(stalePreview.mergeBlockers?.map((b) => b.code)).toContain('REVIEW_DECISION_STALE');

    const dualTask = await taskWithCommit(setup, 'Dual three panes', 'dual3.txt', 'd3\n');
    const dualDecision = await decide(setup, dualTask.task.id, {
      scope: 'dual',
      verification: 'not_required',
      rationale: 'Two approvals suffice with three review panes.',
      headSha: dualTask.headSha,
    });
    expect(dualDecision.status).toBe(200);
    await approve(setup, dualTask.task.id, reviewIds[0], dualTask.headSha);
    task = daemon.store.getTask(dualTask.task.id)!;
    expect(task.status).not.toBe('ready');
    await approve(setup, dualTask.task.id, reviewIds[1], dualTask.headSha);
    task = daemon.store.getTask(dualTask.task.id)!;
    expect(task.status).toBe('ready');
    expect(task.reviewedSha).toBe(dualTask.headSha);
    const dualPreview = await preview(setup, dualTask.task.id);
    expect(dualPreview.canMerge).toBe(true);
    expect(dualPreview.requiredReviewCount).toBe(2);
    expect(dualPreview.approvedReviewerCount).toBe(2);
    expect((await merge(setup, dualTask.task.id, dualTask.headSha)).status).toBe(200);
  });

  it('does not launder a same-SHA verification failure with an empty 0-step run or a not_required decision', async () => {
    const daemon = await startDaemon();
    const failingCommand = `node -e "process.exit(require('fs').existsSync('ok.txt') ? 0 : 1)"`;
    const setup = setupWorkspace(daemon, {
      verifyCommands: [{ id: 'v1', name: 'ok marker', command: failingCommand }],
    });
    const { task, headSha } = await taskWithCommit(setup, 'Failure laundering', 'other.txt', 'o\n');
    expect((await decide(setup, task.id, {
      scope: 'direct',
      verification: 'required',
      rationale: 'Requires check initially.',
      headSha,
    })).status).toBe(200);
    const failed = await post<VerifyTaskResponse>(`${daemon.url}${API_ROUTES.taskVerify(setup.ws.id, task.id)}`);
    expect(failed.status).toBe(200);
    expect(failed.json.result.passed).toBe(false);

    daemon.store.updateWorkspace(setup.ws.id, { verifyCommands: [] });
    const waivedAfterFailure = await decide(setup, task.id, {
      scope: 'direct',
      verification: 'not_required',
      rationale: 'Attempt to waive after removing commands.',
      headSha,
    });
    expect(waivedAfterFailure.status).toBe(200);
    expect(waivedAfterFailure.json.task.status).not.toBe('ready');
    expect(waivedAfterFailure.json.task.reviewedSha ?? null).toBeNull();
    let p = await preview(setup, task.id);
    expect(p.canMerge).toBe(false);
    expect(p.verificationWaived).toBe(false);
    expect(p.mergeBlockers?.map((b) => b.code)).toContain('VERIFICATION_FAILED');
    const blocked = await merge(setup, task.id, headSha);
    expect(blocked.status).toBe(409);
    expect(blocked.json.error?.code).toBe('VERIFICATION_FAILED');

    const emptyRerun = await post<VerifyTaskResponse>(`${daemon.url}${API_ROUTES.taskVerify(setup.ws.id, task.id)}`);
    expect(emptyRerun.status).toBe(200);
    expect(emptyRerun.json.result.passed).toBe(false);
    const storedAfterEmpty = daemon.store.getTask(task.id)!;
    expect(storedAfterEmpty.lastVerifyResult?.passed).toBe(false);
    expect(storedAfterEmpty.lastVerifyResult?.headSha).toBe(headSha);
    expect(storedAfterEmpty.verifiedSha ?? null).toBeNull();
    p = await preview(setup, task.id);
    expect(p.mergeBlockers?.map((b) => b.code)).toContain('VERIFICATION_FAILED');

    const passingCommand = `node -e "process.exit(0)"`;
    daemon.store.updateWorkspace(setup.ws.id, {
      verifyCommands: [{ id: 'v2', name: 'non-empty pass', command: passingCommand }],
    });
    const passed = await post<VerifyTaskResponse>(`${daemon.url}${API_ROUTES.taskVerify(setup.ws.id, task.id)}`);
    expect(passed.status).toBe(200);
    expect(passed.json.result.passed).toBe(true);
    expect(passed.json.result.steps.length).toBeGreaterThan(0);
    const failureResolvedDecision = await decide(setup, task.id, {
      scope: 'direct',
      verification: 'required',
      rationale: 'Re-verified current SHA with non-empty check.',
      headSha,
    });
    expect(failureResolvedDecision.status).toBe(200);
    p = await preview(setup, task.id);
    expect(p.mergeBlockers?.map((b) => b.code)).not.toContain('VERIFICATION_FAILED');
    expect(p.canMerge).toBe(true);
    expect((await merge(setup, task.id, headSha)).status).toBe(200);
  });

  it('preserves fixed workspace modes while keeping the adaptive gate off', async () => {
    const daemon = await startDaemon();
    const fixed = setupWorkspace(daemon, { reviewMode: 'single', verifyCommands: [] });
    const { task, headSha } = await taskWithCommit(fixed, 'Fixed mode');
    const fixedDecision = await decide(fixed, task.id, {
      scope: 'direct',
      verification: 'not_required',
      rationale: 'fixed mode cannot use adaptive decisions',
    });
    expect(fixedDecision.status).toBe(409);
    expect(fixedDecision.json.error?.code).toBe('REVIEW_MODE_NOT_ADAPTIVE');
    const p = await preview(fixed, task.id);
    expect(p.reviewMode).toBe('single');
    expect(p.canMerge).toBe(true);
    expect(p.mergeBlockers).toEqual([]);
    const merged = await merge(fixed, task.id, headSha);
    expect(merged.status).toBe(200);
    expect(merged.json.task.status).toBe('done');
  });
});
