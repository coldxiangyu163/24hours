import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_ROUTES, ORDER_SCHEMA, summarizePlanEvidence, type PlanEvidence, type PlanReceipt, type DeliveryAudit, type DeliveryOverview, type DeliveryRecords, type OrderReceipt, type ProjectMemory, type ProjectNote, type ResourceReport, type WorkOrder, type PlanStepPreview, type WorkspacesAttentionResponse } from '@24hours/shared';
import { DaemonHttpError } from '../src/errors.js';
import { execFileCapture } from '../src/execUtil.js';
import { resourceReport } from '../src/orders/resources.js';
import { startDaemonServer } from '../src/server.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const stop of cleanups.splice(0)) await stop(); });

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function commit(cwd: string, content: string, path = 'text.txt') {
  writeFileSync(join(cwd, path), content);
  git(cwd, 'add', '--', path);
  git(cwd, 'commit', '-m', 'Test candidate');
  return git(cwd, 'rev-parse', 'HEAD');
}

async function setup(dual = false, measureSource?: string) {
  const root = mkdtempSync(join(tmpdir(), '24h-orders-'));
  const repo = join(root, 'repo');
  const daemon = await startDaemonServer({
    host: '127.0.0.1', port: 0, dbPath: ':memory:', dataDir: join(root, 'runtime'), authToken: '',
    enableAutoStartPanes: false, enablePatrolScheduler: false, enableAdvisorWatchdog: false,
  });
  cleanups.push(async () => {
    try { await daemon.stop(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Order Test');
  git(repo, 'config', 'user.email', 'order@24hours.local');
  if (measureSource) {
    writeFileSync(join(repo, 'measure.cjs'), measureSource);
    git(repo, 'add', 'measure.cjs');
  }
  const baseSha = commit(repo, 'initial');
  const { store, ptyManager } = daemon;
  const ws = store.createWorkspace({
    name: 'Orders', repoPath: repo, worktreeBaseDir: join(root, 'trees'), panes: [], worktreeEnabled: true, defaultBranch: 'main',
    mergeAuthority: 'human', reviewMode: dual ? 'dual_consensus' : 'single', maxReviewRounds: 3,
    verifyCommands: [{ id: 'fixed', name: 'Regression', command: measureSource ? 'node measure.cjs' : 'git grep -q fixed -- text.txt' }],
  })!;
  const pane = (role: 'dev' | 'review', name: string) => {
    const created = store.createPane(ws.id, { name, role, adapterId: 'pi' })!;
    ptyManager.getPaneState(created);
    return created.id;
  };
  const first = pane('dev', 'Dev A'), second = pane('dev', 'Dev B'), reviewer = pane('review', 'Review A');
  const order: WorkOrder = {
    schema: ORDER_SCHEMA, externalId: 'studio.slot-7', executor: '24hours', baseSha, goal: 'Repair the fixture',
    allowedPaths: ['text.txt'], developerPaneId: first, reviewerPaneIds: dual ? [reviewer, pane('review', 'Review B')] : [reviewer],
    acceptance: [{ id: 'a', checkId: 'fixed', description: 'The regression passes.' }],
  };
  if (measureSource) order.acceptance[0]!.metric = {
    key: 'incorrect', unit: 'titles', comparison: 'at_most', target: 0, testFiles: ['measure.cjs'],
  };
  const path = API_ROUTES.order(ws.id, order.externalId);
  async function call<T = OrderReceipt>(url: string, body?: unknown, actor?: string, method = body ? 'POST' : 'GET') {
    const response = await fetch(daemon.url + url, {
      method, headers: { 'Content-Type': 'application/json', ...(actor ? {
        'X-Pane-Id': actor, 'X-Hook-Token': ptyManager.getPaneHookToken(actor) ?? 'invalid',
      } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() as T & { error?: { code: string } } };
  }
  const intake = (body: unknown = order) => call(API_ROUTES.orders(ws.id), body);
  const action = (name: string, body: unknown, actor?: string) => call(path + '/' + name, body, actor);
  const show = async () => (await call(path)).data;
  // Model both PTY write start and completion. Merely setting delivered on a
  // stopped queue would leave a cancellable entry and falsify the later receipt.
  const deliver = (id?: string) => {
    expect(id).toBeTruthy();
    const entry = store.getHandoff(id!)!;
    if (['queued', 'waiting_idle', 'waiting_draft_shield'].includes(entry.deliveryStatus)) {
      store.markHandoffWriting(id!, false, true);
    }
    store.updateHandoff(id!, { deliveryStatus: 'delivered', deliveredAt: new Date().toISOString() });
  };
  const receive = async (receipt: OrderReceipt) => {
    expect(receipt, JSON.stringify(receipt.error)).toHaveProperty('delivery');
    deliver(receipt.delivery.id);
    const result = await action('ack', { attemptId: receipt.attemptId }, receipt.owner.paneId);
    expect(result.data).toMatchObject({ status: 'received', accepted: false, merged: false });
    return store.getTask(receipt.taskId)!.worktreePath!;
  };
  const attention = async () => {
    const result = await call<WorkspacesAttentionResponse>(API_ROUTES.WORKSPACES_ATTENTION);
    expect(result.status).toBe(200);
    return result.data.workspaces.find(item => item.id === ws.id)!.items;
  };
  return { daemon, repo, store, ws, order, path, first, second, reviewer, call, intake, action, show, deliver, receive, attention };
}

describe('bounded external work orders', () => {
  it('reserves one task and assignment under races and does not mistake a delivery for execution', async () => {
    const f = await setup();
    const results = await Promise.all(Array.from({ length: 5 }, () => f.intake()));
    expect(results.map(r => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
    const receipt = await f.show();
    expect(receipt).toMatchObject({ status: 'dispatched', next: 'start_recipient', accepted: false, merged: false,
      waitingFor: { paneId: f.first, reason: 'stopped', role: 'dev' }, delivery: { status: 'queued' } });
    const attention = await f.attention();
    expect(attention).toMatchObject([{ kind: 'order', externalId: f.order.externalId, taskId: receipt.taskId,
      next: 'start_recipient', waitingFor: { name: 'Dev A', reason: 'stopped' } }]);
    expect(JSON.stringify(attention)).not.toMatch(/handoffId|git grep|Regression|text.txt|repoPath|signature/);
    expect(f.store.listTasks(f.ws.id)).toHaveLength(1);
    const summary = f.store.listTasks(f.ws.id, { compact: true })[0]!;
    expect(summary.metadata).toEqual({ deliveryOrderId: f.order.externalId });
    expect(summary.description).toBe('');
    expect(f.store.getHandoff(receipt.delivery.id!)!.message).toContain('Work order: ' + f.order.externalId);
    expect(f.store.countHandoffs(f.ws.id, { taskId: receipt.taskId })).toBe(1);
    expect((await f.intake({ ...f.order, goal: 'New scope' })).status).toBe(409);
    expect((await f.intake({ ...f.order, externalId: 'other', executor: 'other' })).status).toBe(400);
    const body = { attemptId: receipt.attemptId };
    expect((await f.action('ack', body, f.first)).status).toBe(409);
    f.deliver(receipt.delivery.id);
    expect(await f.show()).toMatchObject({ status: 'dispatched', next: 'await_acknowledgement', accepted: false });
    vi.spyOn(f.daemon.gitManager, 'assertCheckout').mockRejectedValueOnce(new Error('private checkout location'));
    const unavailable = await f.attention();
    expect(unavailable).toMatchObject([{ kind: 'order', status: 'unknown', next: 'inspect_without_resending',
      blockers: expect.arrayContaining(['ORDER_GIT_UNKNOWN']) }]);
    expect(JSON.stringify(unavailable)).not.toContain('private checkout location');
    expect((await f.action('ack', body, f.second)).status).toBe(403);
    expect((await f.action('ack', body)).status).toBe(403);
    expect((await f.action('retry', { ...body, reason: 'just in case' })).status).toBe(409);
    expect((await f.action('retry', { ...body, reason: 'override' }, f.first)).status).toBe(403);
    const task = API_ROUTES.task(f.ws.id, receipt.taskId);
    for (const op of ['review', 'verify', 'handoff', 'transfer']) expect((await f.call(task + '/' + op, {})).status).toBe(409);
    expect((await f.call(task, { status: 'ready' }, undefined, 'PATCH')).status).toBe(409);
    expect((await f.call(API_ROUTES.tasks(f.ws.id), { title: 'Fake', metadata: { deliveryOrderId: f.order.externalId } })).status).toBe(400);
  });

  it('checks a real candidate once, returns it to another developer and binds each independent vote to the new attempt', async () => {
    const f = await setup(true);
    const original = (await f.intake()).data;
    const checkout = await f.receive(original);
    const oldSha = commit(checkout, 'broken');
    const bad = { attemptId: original.attemptId, headSha: oldSha, summary: 'First attempt', risks: [] };
    const [one, two] = await Promise.all([f.action('submit', bad, f.first), f.action('submit', bad, f.first)]);
    expect(one.data).toMatchObject({ status: 'rework', verification: { passed: false }, acceptance: [{ outcome: 'failed' }] });
    expect(one.data.blockers[0]).toBe('ORDER_CHECK_FAILED');
    expect(await f.attention()).toMatchObject([{ kind: 'order', status: 'rework', blockers: one.data.blockers }]);
    expect(one.data.verification!.id).toBe(two.data.verification!.id);
    expect(f.store.countHandoffs(f.ws.id, { taskId: original.taskId })).toBe(1);
    const retry = { attemptId: original.attemptId, developerPaneId: f.second, reason: 'Regression still fails' };
    const next = (await f.action('retry', retry)).data;
    expect(next).toMatchObject({ owner: { paneId: f.second }, attempt: 2, history: [{ headSha: oldSha }], accepted: false });
    expect((await f.action('retry', retry)).data.attemptId).toBe(next.attemptId);
    expect((await f.action('submit', bad, f.first)).status).toBe(409);
    expect(await f.receive(next)).toBe(checkout);
    const attemptId = next.attemptId;
    expect((await f.action('submit', { ...bad, attemptId }, f.second)).status).toBe(409);
    expect(f.store.deliveryAudit(f.ws.id, 24).counts.no_progress).toBe(1);
    git(checkout, 'commit', '--allow-empty', '-m', 'Same content again');
    const duplicate = { ...bad, attemptId, headSha: git(checkout, 'rev-parse', 'HEAD') };
    expect((await f.action('submit', duplicate, f.second)).data.error?.code).toBe('ORDER_REPEATED_CANDIDATE');
    const held = await f.show();
    expect(held).toMatchObject({ status: 'blocked', actions: [], blockers: expect.arrayContaining(['ORDER_NO_PROGRESS']),
      repeatedCandidate: { previousAttemptId: original.attemptId, headSha: duplicate.headSha } });
    expect(held.verification).toBeUndefined();
    await f.action('submit', duplicate, f.second);
    expect((await f.show()).revision).toBe(held.revision);
    expect(f.store.deliveryAudit(f.ws.id, 24).counts.no_progress).toBe(2);
    expect(f.store.countHandoffs(f.ws.id, { taskId: original.taskId })).toBe(2);
    const headSha = commit(checkout, 'fixed');
    const submit = { attemptId, headSha, summary: 'Repaired', risks: ['Windows not exercised'] };
    const submitted = (await f.action('submit', submit, f.second)).data;
    expect(submitted).toMatchObject({
      status: 'review', execution: { headSha }, verification: { passed: true }, accepted: false,
      artifacts: [{ path: 'text.txt', blob: git(checkout, 'rev-parse', 'HEAD:text.txt') }],
    });
    expect((await f.action('submit', submit, f.second)).data.verification!.id).toBe(submitted.verification!.id);
    expect(f.store.countHandoffs(f.ws.id, { taskId: next.taskId })).toBe(4);
    const vote = { attemptId, headSha, decision: 'approved', summary: 'Checked the fixture' };
    for (const r of submitted.reviewers) f.deliver(r.delivery.id);
    expect((await f.action('review', vote, f.first)).status).toBe(403);
    expect((await f.action('review', { ...vote, headSha: oldSha }, f.reviewer)).status).toBe(409);
    expect((await f.action('review', { ...vote, attemptId: original.attemptId }, f.reviewer)).status).toBe(409);
    const firstVote = (await f.action('review', vote, f.reviewer)).data;
    expect(firstVote).toMatchObject({ status: 'review', accepted: false });
    const secondReviewer = f.order.reviewerPaneIds[1]!;
    const passed = (await f.action('review', vote, secondReviewer)).data;
    expect(passed).toMatchObject({ status: 'accepted', accepted: true, merged: false, blockers: [] });
    expect((await f.action('review', vote, secondReviewer)).data.acceptedAt).toBe(passed.acceptedAt);
    expect((await f.action('review', { ...vote, decision: 'changes_requested' }, secondReviewer)).status).toBe(409);
    const readDelivery = async () => (await f.call<DeliveryOverview>(API_ROUTES.delivery(f.ws.id))).data;
    const home = await readDelivery();
    expect(home.orders).toMatchObject([{ externalId: f.order.externalId, status: 'accepted', accepted: true,
      candidateSha: headSha, checks: 1, passed: 1, reviews: 2, approved: 2, risks: 1 }]);
    expect(home.digest.mergedCount).toBe(0);
    expect(JSON.stringify(home)).not.toContain('git grep');
    const accepted = await f.attention();
    expect(accepted).toMatchObject([{ kind: 'order', status: 'accepted', next: 'confirm_local_merge' }]);
    expect(JSON.stringify(accepted)).not.toMatch(/Windows not exercised|Repaired|text.txt|Checked the fixture/);
    git(f.repo, 'config', 'status.showUntrackedFiles', 'no');
    writeFileSync(join(f.repo, 'unexpected.txt'), 'never leak this');
    expect(await f.attention()).toMatchObject([{ kind: 'order', status: 'blocked', blockers: expect.arrayContaining(['ORDER_TARGET_DIRTY']) }]);
    rmSync(join(f.repo, 'unexpected.txt'));
    const advanced = commit(checkout, 'fixed version two');
    expect(await f.attention()).toMatchObject([{ kind: 'order', status: 'blocked', blockers: expect.arrayContaining(['ORDER_HEAD_CHANGED']) }]);
    expect((await readDelivery()).orders).toMatchObject([{ accepted: false, status: 'blocked', passed: 0,
      approved: 0, candidateSha: headSha, currentHeadSha: advanced }]);
    expect(await f.show()).toMatchObject({ status: 'blocked', currentHeadSha: advanced, accepted: false, acceptance: [{ outcome: 'unknown' }] });
    const result = await f.call(API_ROUTES.task(f.ws.id, next.taskId) + '/merge', {
      strategy: 'ff-only', expectedHeadSha: advanced, expectedTargetBranch: 'main', expectedTargetSha: f.order.baseSha, confirmHumanApproval: true,
      allowUnreviewed: true, allowUnverified: true,
    });
    expect(result.status).toBe(409);
    expect(result.data.error?.code).toBe('ORDER_NOT_ACCEPTED');
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(f.order.baseSha);
  });

  it('rejects out-of-scope files before any checks, then records review rejection and a separate local merge', async () => {
    const f = await setup();
    const original = (await f.intake()).data;
    const checkout = await f.receive(original);
    const outside = commit(checkout, 'outside', 'other.txt');
    const submit = (attemptId: string, headSha: string) => f.action('submit', {
      attemptId, headSha, risks: ['Unverified native IME'], summary: 'Changes',
    }, f.first);
    const rejected = (await submit(original.attemptId, outside)).data;
    expect(rejected).toMatchObject({ status: 'rework', artifacts: [{ path: 'other.txt' }], blockers: expect.arrayContaining(['ORDER_SCOPE']) });
    expect(rejected.verification).toBeUndefined();
    const retry = async (attemptId: string) => (await f.action('retry', { attemptId, reason: 'Address the previous rejection' })).data;
    const second = await retry(original.attemptId);
    await f.receive(second);
    // Remove the local rejected commit itself. Reverting alone would publish the forbidden file in history.
    git(checkout, 'reset', '--keep', f.order.baseSha);
    const fixed = commit(checkout, 'fixed');
    const request = (await submit(second.attemptId, fixed)).data;
    f.deliver(request.reviewers[0]!.delivery.id);
    const negative = { attemptId: second.attemptId, headSha: fixed, decision: 'changes_requested', summary: 'Missing edge case' };
    const declined = (await f.action('review', negative, f.reviewer)).data;
    expect(declined).toMatchObject({ status: 'rework', reviewers: [{ summary: 'Missing edge case' }] });
    const third = await retry(second.attemptId);
    await f.receive(third);
    const headSha = commit(checkout, 'fixed and edge case');
    const final = (await submit(third.attemptId, headSha)).data;
    f.deliver(final.reviewers[0]!.delivery.id);
    const vote = { attemptId: third.attemptId, headSha, decision: 'approved', summary: 'Edge case verified' };
    expect((await f.action('review', vote, f.reviewer)).data).toMatchObject({ accepted: true, merged: false });
    expect((await f.action('review', negative, f.reviewer)).status).toBe(409);
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(f.order.baseSha);
    const result = await f.call(API_ROUTES.taskMerge(f.ws.id, original.taskId), {
      strategy: 'ff-only', expectedHeadSha: headSha, expectedTargetBranch: 'main', expectedTargetSha: f.order.baseSha, confirmHumanApproval: true,
    });
    expect(result.data.error).toBeUndefined();
    expect(result.status).toBe(200);
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(headSha);
    const merged = (await f.intake()).data;
    const home = (await f.call<DeliveryOverview>(API_ROUTES.delivery(f.ws.id) + '?hours=168')).data;
    const audit = (await f.call<DeliveryAudit>(API_ROUTES.deliveryAudit(f.ws.id) + '?hours=168')).data;
    expect(audit).toMatchObject({ workspaceId: f.ws.id, partialWindow: true, humanMerges: 1, matched: 1, unknownProof: 0,
      counts: { intake: 1, repair: 2, received: 3, submission: 3, merged: 1 } });
    expect(audit.entries[0]).toMatchObject({ event: 'merged', proof: { actor: 'human', result: 'matched',
      candidateSha: headSha, submittedSha: headSha, verificationSha: headSha, approvals: [headSha] } });
    expect(JSON.stringify(audit)).not.toMatch(/Missing edge case|git grep|Repaired/);
    expect(home).toMatchObject({ sinceHours: 168, orders: [], digest: { mergedCount: 1, mergedTasks: [{
      mergedSha: headSha, order: { confirmed: true, candidateSha: headSha, risks: 1, riskPreview: 'Unverified native IME' },
    }] } });
    const digest = await f.call(API_ROUTES.workspaceDigest(f.ws.id));
    expect(digest.status).toBe(200);
    expect(JSON.stringify(digest.data)).not.toContain('Unverified native IME');
    expect((await f.call(API_ROUTES.delivery(f.ws.id) + '?hours=any')).status).toBe(400);
    expect(merged).toMatchObject({
      status: 'merged', accepted: true, merged: true, candidateSha: headSha, mergeReceipt: { headSha, pushed: false },
      history: [{ outcome: 'ORDER_SCOPE' }, { outcome: 'ORDER_CHANGES_REQUESTED', reviewers: [{ summary: 'Missing edge case' }] }],
    });
    expect(f.store.listTasks(f.ws.id)).toHaveLength(1);
  });

  it('does not let stale queue cleanup override an order after the final submit completed', async () => {
    const f = await setup();
    vi.spyOn(f.daemon.ptyManager, 'sendAutomatedMessage').mockImplementation(opts => {
      opts.onWriteStart?.(true);
      return { deliveryStatus: 'delivered', deliveredAt: new Date().toISOString() };
    });
    const receipt = (await f.intake()).data;
    const id = receipt.delivery.id!;
    expect(receipt.delivery.status).toBe('writing');
    const complete = f.store.finishHandoffWrite(id)!;
    expect(complete.deliveryStatus).toBe('delivered');
    f.store.updateHandoff(id, { deliveryStatus: 'cancelled', deliveryError: 'Queue cleanup' });
    expect(f.store.getHandoff(id)).toEqual(complete);
    expect((await f.action('ack', { attemptId: receipt.attemptId }, f.first)).status).toBe(200);
  });

  it.each(['failed', 'cancelled'] as const)('keeps a partial write marked %s unknown across recovery, even after inspection', async status => {
    const f = await setup();
    const receipt = (await f.intake()).data;
    const id = receipt.delivery.id!;
    f.store.markHandoffWriting(id, true, true);
    f.store.updateHandoff(id, { deliveryStatus: 'delivered', deliveredAt: new Date().toISOString() });
    expect((await f.action('ack', { attemptId: receipt.attemptId }, f.first)).status).toBe(409);
    const partial = f.store.updateHandoff(id, { deliveryStatus: status, deliveryError: 'Enter interrupted' })!;
    expect(partial.deliveryStatus).toBe('unconfirmed');
    f.store.recoverInterruptedHandoffs();
    f.store.checkHandoff(f.ws.id, id, { expectedVersion: partial.deliveryVersion!, checked: true, taskId: receipt.taskId });
    expect((await f.intake()).data).toMatchObject({ status: 'unknown', next: 'inspect_without_resending', accepted: false });
    expect((await f.action('retry', { attemptId: receipt.attemptId, reason: 'Try another developer', developerPaneId: f.second })).status).toBe(409);
    expect(f.store.countHandoffs(f.ws.id, { taskId: receipt.taskId })).toBe(1);
  });

  it('reassigns a withdrawn entry exactly once and keeps a deleted business ID retired', async () => {
    const f = await setup();
    const original = (await f.intake()).data;
    expect(f.daemon.ptyManager.withdrawQueuedHandoff(f.ws.id, f.first, original.delivery.id!)?.deliveryStatus).toBe('cancelled');
    const body = { attemptId: original.attemptId, reason: 'Shift change', developerPaneId: f.second };
    await Promise.all([f.action('retry', body), f.action('retry', body)]);
    const next = await f.show();
    expect(next).toMatchObject({ attempt: 2, owner: { paneId: f.second }, delivery: { status: 'queued' } });
    expect(f.store.countHandoffs(f.ws.id, { taskId: original.taskId })).toBe(2);
    expect((await f.action('ack', { attemptId: original.attemptId }, f.first)).status).toBe(409);
    f.daemon.orchestrator.deleteTask(f.store.getTask(original.taskId)!);
    expect((await f.intake()).data).toMatchObject({ status: 'retired', accepted: false, merged: false });
    expect(f.store.listTasks(f.ws.id)).toHaveLength(0);
  });

  it('detects a reverted out-of-scope change even when the final tree only changes an allowed file', async () => {
    const f = await setup();
    const receipt = (await f.intake()).data;
    const checkout = await f.receive(receipt);
    commit(checkout, 'disabled tests', 'regression.test.js');
    git(checkout, 'rm', 'regression.test.js');
    const headSha = commit(checkout, 'fixed');
    expect(git(checkout, 'diff', '--name-only', f.order.baseSha, headSha)).toBe('text.txt');
    const result = (await f.action('submit', { attemptId: receipt.attemptId, headSha, summary: 'Done', risks: [] }, f.first)).data;
    expect(result).toMatchObject({ status: 'rework', scopeViolations: ['regression.test.js'], accepted: false });
    expect(result.verification).toBeUndefined();
    expect(f.store.countHandoffs(f.ws.id, { taskId: receipt.taskId })).toBe(1);
  });

  it('holds the next order, detects a moved input branch and refuses a weaker verification policy', async () => {
    const f = await setup();
    const a = (await f.intake()).data;
    const b = (await f.intake({ ...f.order, externalId: 'b' })).data;
    expect(b).toMatchObject({ status: 'waiting', blockers: ['LANE_BUSY'] });
    expect(f.store.countHandoffs(f.ws.id, { taskId: b.taskId })).toBe(0);
    const checkout = await f.receive(a);
    const headSha = commit(checkout, 'fixed');
    const result = (await f.action('submit', { attemptId: a.attemptId, headSha, summary: 'Done', risks: [] }, f.first)).data;
    f.deliver(result.reviewers[0]?.delivery.id);
    const vote = { attemptId: a.attemptId, headSha, decision: 'approved', summary: 'Check verified' };
    expect((await f.action('review', vote, f.reviewer)).data.accepted).toBe(true);
    f.store.updateWorkspace(f.ws.id, { verifyCommands: [{ id: 'fixed', name: 'Regression', command: 'git status' }] });
    expect(await f.show()).toMatchObject({ accepted: false, blockers: expect.arrayContaining(['ORDER_POLICY_CHANGED']) });
    commit(f.repo, 'updated base', 'main.txt');
    expect((await f.call(API_ROUTES.order(f.ws.id, 'b'))).data).toMatchObject({
      status: 'blocked', blockers: expect.arrayContaining(['ORDER_BASE_CHANGED']),
    });
    expect(f.store.countHandoffs(f.ws.id, { taskId: b.taskId })).toBe(0);
  });

  it('replaces only a withdrawn reviewer request under concurrent retries without revoting for the other seat', async () => {
    const f = await setup(true);
    const receipt = (await f.intake()).data;
    const checkout = await f.receive(receipt);
    const headSha = commit(checkout, 'fixed');
    const { attemptId } = receipt;
    const request = (await f.action('submit', { attemptId, headSha, summary: 'Candidate', risks: [] }, f.first)).data;
    const [a, b] = request.reviewers;
    const retry = { attemptId, handoffId: b!.delivery.id };
    expect((await f.action('retry-review', retry)).status).toBe(409);
    f.deliver(a!.delivery.id);
    const approval = { attemptId, headSha, decision: 'approved', summary: 'Checked' };
    const first = (await f.action('review', approval, a!.member.paneId)).data;
    expect(first.accepted).toBe(false);
    f.daemon.ptyManager.withdrawQueuedHandoff(f.ws.id, b!.member.paneId, b!.delivery.id!);
    expect((await f.show()).reviewers[1]?.canRedeliver).toBe(true);
    const replaced = await Promise.all([f.action('retry-review', retry), f.action('retry-review', retry)]);
    expect(replaced.map(r => r.status)).toEqual([200, 200]);
    const after = await f.show();
    expect(after.reviewers[0]).toEqual(first.reviewers[0]);
    expect(f.store.deliveryAudit(f.ws.id, 24).counts.review_replacement).toBe(1);
    expect(after.reviewers[1]).toMatchObject({ previousDeliveries: [{ id: retry.handoffId, status: 'cancelled' }] });
    expect(after.reviewers[1]?.delivery.id).not.toBe(retry.handoffId);
    expect(f.store.countHandoffs(f.ws.id, { taskId: receipt.taskId })).toBe(4);
    f.deliver(after.reviewers[1]!.delivery.id);
    expect((await f.action('review', approval, b!.member.paneId)).data.accepted).toBe(true);
  });

  it('freezes the control, requires measured improvement even on exit 0, and keeps the same baseline across attempts', async () => {
    const f = await setup(false, `
      const text = require('node:fs').readFileSync('text.txt', 'utf8');
      console.log('24H_METRIC incorrect ' + (text === 'initial' ? 4 : text === 'partial' ? 2 : 0));
      process.exitCode = text === 'initial' ? 1 : 0;
    `);
    const first = (await f.intake()).data;
    expect(first.measurements).toMatchObject([{
      baseline: 4, baselineExitCode: 1, baseSha: f.order.baseSha, outcome: 'reproduced',
      tests: [{ path: 'measure.cjs', blob: git(f.repo, 'rev-parse', 'HEAD:measure.cjs') }],
    }]);
    const checkout = await f.receive(first);
    const partial = commit(checkout, 'partial');
    const submit = async (attemptId: string, headSha: string) => (await f.action('submit', {
      attemptId, headSha, summary: 'New candidate', risks: [],
    }, f.first)).data;
    const failed = await submit(first.attemptId, partial);
    expect(failed).toMatchObject({
      status: 'rework', accepted: false, verification: { passed: true }, acceptance: [{ outcome: 'failed' }],
      measurements: [{ baseline: 4, candidate: 2, candidateSha: partial, outcome: 'failed' }],
    });
    expect(f.store.countHandoffs(f.ws.id, { taskId: first.taskId })).toBe(1);
    const next = (await f.action('retry', { attemptId: first.attemptId, reason: 'Two incorrect titles remain.' })).data;
    expect(next.measurements).toEqual(first.measurements);
    expect(next.history[0]!.measurements).toEqual(failed.measurements);
    await f.receive(next);
    const headSha = commit(checkout, 'fixed');
    const submitted = await submit(next.attemptId, headSha);
    expect(submitted).toMatchObject({ status: 'review', accepted: false,
      measurements: [{ baseline: 4, candidate: 0, candidateSha: headSha, outcome: 'passed' }] });
    f.deliver(submitted.reviewers[0]!.delivery.id);
    const accepted = (await f.action('review', {
      attemptId: next.attemptId, decision: 'approved', summary: 'Confirmed the full control', headSha,
    }, f.reviewer)).data;
    expect(accepted).toMatchObject({ status: 'accepted', accepted: true, acceptance: [{ outcome: 'passed' }] });

    // Exercise the standalone studio reader against daemon output, including conflicting copies.
    const file = join(f.daemon.dataDir, 'order.json'), previous = join(f.daemon.dataDir, 'previous.json');
    writeFileSync(file, JSON.stringify(f.order));
    writeFileSync(previous, JSON.stringify(failed));
    const inspect = (receipt: OrderReceipt, status: number) => {
      const result = spawnSync(process.execPath, [join(import.meta.dirname, '../../../examples/studio/check-receipt.mjs'),
        file, f.ws.id, previous], { input: JSON.stringify(receipt), encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(status);
      return JSON.parse(result.stdout);
    };
    expect(inspect(accepted, 0)).toMatchObject({ accepted: true, merged: false, evidenceGaps: [] });
    const rounded = JSON.stringify(accepted).replace('"candidate":0', '"candidate":1e-400');
    const lossy = spawnSync(process.execPath, [join(import.meta.dirname, '../../../examples/studio/check-receipt.mjs'),
      file, f.ws.id, previous], { input: rounded, encoding: 'utf8' });
    expect(lossy.status).toBe(1);
    expect(lossy.stderr).toContain('Number changed during parsing');
    const conflict = structuredClone(accepted);
    conflict.delivery.id = undefined;
    conflict.artifacts[0]!.blob = undefined;
    conflict.measurements[0]!.tests[0]!.blob = 'a'.repeat(40);
    conflict.reviewers[0]!.recordedAt = 'missing';
    conflict.verification!.steps.push({ ...conflict.verification!.steps[0]!, passed: false });
    conflict.requirements.push({ id: 'new', text: 'Confirm', kind: 'requirement', covered: true, headSha, evidence: ' ' });
    expect(inspect(conflict, 2)).toMatchObject({
      accepted: false, status: 'unknown', next: 'inspect_without_resending',
      evidenceGaps: expect.arrayContaining(['assignment', 'checks', 'measurements', 'review', 'artifacts', 'requirements']),
    });
  });

  it.each([
    ['already passing', 'console.log("24H_METRIC incorrect 0")', 'ORDER_NOT_REPRODUCED'],
    ['no metric', 'console.error("24H_METRIC incorrect 1")', 'BASELINE_UNCONFIRMED'],
    ['rounded control', 'console.log("24H_METRIC incorrect 1e-400")', 'BASELINE_UNCONFIRMED'],
    ['invalid exit', 'console.log("24H_METRIC incorrect 3");process.exitCode=9', 'BASELINE_UNCONFIRMED'],
    ['ambiguous', 'console.log("24H_METRIC incorrect 1");console.log("24H_METRIC incorrect 2")', 'BASELINE_UNCONFIRMED'],
    ['truncated', 'console.log("x".repeat(75000));console.log("24H_METRIC incorrect 1")', 'BASELINE_UNCONFIRMED'],
  ])('does not send developer work for a control that is %s', async (_, source, expected) => {
    const f = await setup(false, source);
    const first = (await f.intake()).data;
    expect(first).toMatchObject({ delivery: { status: 'not_sent' }, accepted: false, actions: [], blockers: expect.arrayContaining([expected]) });
    expect((await f.intake()).data.attemptId).toBe(first.attemptId);
    expect(f.store.countHandoffs(f.ws.id, { taskId: first.taskId })).toBe(0);
  });

  it('rejects a rounded intake limit and never requests reviews for an imprecise result', async () => {
    const f = await setup(false, `
      const original = require('node:fs').readFileSync('text.txt', 'utf8') === 'initial';
      console.log('24H_METRIC incorrect ' + (original ? '2' : '1.00000000000000001'));
    `);
    const raw = JSON.stringify(f.order).replace('"target":0', '"target":1e-400');
    const response = await fetch(f.daemon.url + API_ROUTES.orders(f.ws.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw,
    });
    expect(response.status).toBe(400);
    expect(f.store.listTasks(f.ws.id)).toHaveLength(0);
    f.order.acceptance[0]!.metric!.target = 1;
    const initial = (await f.intake()).data;
    const checkout = await f.receive(initial);
    const headSha = commit(checkout, 'candidate');
    const result = await f.action('submit', { attemptId: initial.attemptId, headSha, summary: 'Partial reduction', risks: [] }, f.first);
    expect(result.data).toMatchObject({ status: 'unknown', accepted: false,
      blockers: expect.arrayContaining(['MEASUREMENT_UNCONFIRMED']), measurements: [{ outcome: 'unknown' }] });
    expect(f.store.countHandoffs(f.ws.id)).toBe(1);
  });

  it('distinguishes a control that writes uncommitted files from a moved input branch', async () => {
    const f = await setup(false, 'require("node:fs").writeFileSync("report.txt", "result"); console.log("24H_METRIC incorrect 3")');
    const held = (await f.intake()).data;
    expect(held.status).toBe('blocked');
    expect(held.blockers).toContain('WORKTREE_DIRTY');
    expect(held.blockers).not.toContain('ORDER_BASE_CHANGED');
    expect(f.store.countHandoffs(f.ws.id, { taskId: held.taskId })).toBe(0);
  });

  it('treats a missing protected fixture and a missing candidate measurement as unverified', async () => {
    const f = await setup(false, `
      if (require('node:fs').readFileSync('text.txt', 'utf8') === 'initial') console.log('24H_METRIC incorrect 2');
    `);
    const bad = structuredClone(f.order);
    bad.externalId = 'missing-fixture';
    bad.acceptance[0]!.metric!.testFiles = ['missing.test.js'];
    const held = (await f.intake(bad)).data;
    expect(held).toMatchObject({ status: 'blocked', blockers: expect.arrayContaining(['ORDER_TEST_MISSING']) });
    const receipt = (await f.intake()).data;
    const checkout = await f.receive(receipt);
    const headSha = commit(checkout, 'changed');
    const result = (await f.action('submit', { attemptId: receipt.attemptId, headSha, summary: 'Changed', risks: [] }, f.first)).data;
    expect(result).toMatchObject({ status: 'unknown', actions: [], accepted: false, acceptance: [{ outcome: 'unknown' }] });
    expect(f.store.countHandoffs(f.ws.id, { taskId: receipt.taskId })).toBe(1);
  });
});

describe('reconfirming an untouched order after the target advances', () => {
  async function hold(withControl = false) {
    const f = await setup(false, withControl ? `
      const title = require('node:fs').readFileSync('text.txt', 'utf8');
      console.log('24H_METRIC incorrect ' + (title === 'fixed' ? 0 : 1));
    ` : undefined);
    const busy = f.store.createTask(f.ws.id, { title: 'Earlier work', status: 'active' })!;
    const original = (await f.intake()).data;
    f.store.updateTask(f.ws.id, busy.id, { status: 'done' });
    const fromSha = f.order.baseSha;
    const confirm = (toSha: string) => ({ attemptId: original.attemptId, requestId: 'confirm-one', fromSha, toSha,
      reason: 'Reviewed the prior change', confirmHumanApproval: true });
    return { ...f, original, fromSha, confirm };
  }

  it('requires the inspected target, rotates the start token once and reruns protected checks against the new base', async () => {
    const f = await hold(true);
    expect(await f.attention()).toMatchObject([{ kind: 'order', externalId: f.order.externalId, status: 'waiting', blockers: [] }]);
    const first = commit(f.repo, 'prior release', 'notes.md');
    expect(await f.attention()).toMatchObject([{ kind: 'order', status: 'blocked', blockers: ['ORDER_BASE_CHANGED'] }]);
    const input = f.path + '/input';
    expect((await f.call(input)).data).toMatchObject({ result: 'compatible', fromSha: f.fromSha, toSha: first, paths: ['notes.md'] });
    const target = commit(f.repo, 'second release', 'notes.md');
    expect((await f.action('confirm-base', f.confirm(first))).status).toBe(409);
    const approval = f.confirm(target);
    expect((await f.action('confirm-base', approval, f.first)).status).toBe(403);
    expect((await f.action('confirm-base', { ...approval, confirmHumanApproval: false })).status).toBe(400);
    const results = await Promise.all(Array.from({ length: 4 }, () => f.action('confirm-base', approval)));
    expect(results.every(r => r.status === 200)).toBe(true);
    expect(new Set(results.map(r => r.data.attemptId)).size).toBe(1);
    const fresh = (await f.intake()).data;
    expect(fresh).toMatchObject({ taskId: f.original.taskId, baseSha: target, actions: ['start'], status: 'waiting',
      attempt: 1, history: [], baseChanges: [{ fromSha: f.fromSha, toSha: target, nextAttemptId: fresh.attemptId }] });
    expect(fresh.attemptId).not.toBe(f.original.attemptId);
    expect(f.store.getOrder(f.order.externalId)?.contract).toEqual(f.order);
    expect((await f.intake({ ...f.order, baseSha: target })).status).toBe(409);
    expect((await f.action('confirm-base', { ...approval, reason: 'another reason' })).status).toBe(409);
    expect((await f.action('start', { attemptId: f.original.attemptId })).status).toBe(409);
    expect(f.store.countHandoffs(f.ws.id)).toBe(0);
    expect(f.store.getTask(fresh.taskId)?.worktreePath).toBeUndefined();
    const { attemptId } = fresh;
    // Simulate the write at the PTY boundary. A stopped queue plus a manually
    // changed database row would be cancelled at merge, unlike a finished write.
    vi.spyOn(f.daemon.ptyManager, 'sendAutomatedMessage').mockImplementation(opts => {
      opts.onWriteStart?.(false);
      const done = { deliveryStatus: 'delivered' as const, deliveredAt: new Date().toISOString() };
      opts.onUpdate(done);
      return done;
    });
    const started = (await f.action('start', { attemptId })).data;
    expect(started.measurements[0]).toMatchObject({ baseSha: target, baseline: 1 });
    expect((await f.action('confirm-base', approval)).data.delivery.id).toBe(started.delivery.id);
    expect((await f.call(input)).status).toBe(409);
    expect((await f.action('ack', { attemptId }, f.first)).status).toBe(200);
    const checkout = f.store.getTask(started.taskId)!.worktreePath!;
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(target);
    const headSha = commit(checkout, 'fixed');
    const submitted = (await f.action('submit', { attemptId, headSha, summary: 'Fixed', risks: [] }, f.first)).data;
    expect(submitted.reviewers[0]!.delivery.status).toBe('delivered');
    const vote = { attemptId, headSha, summary: 'Verified', decision: 'approved' };
    expect((await f.action('review', vote, f.reviewer)).data.accepted).toBe(true);
    const local = join(f.repo, 'draft.txt');
    writeFileSync(local, 'not part of this task');
    expect(await f.show()).toMatchObject({ accepted: false, blockers: expect.arrayContaining(['ORDER_TARGET_DIRTY']) });
    rmSync(local);
    const merge = { strategy: 'ff-only', confirmHumanApproval: true, expectedHeadSha: headSha,
      expectedTargetBranch: 'main', expectedTargetSha: target };
    expect((await f.call(API_ROUTES.taskMerge(f.ws.id, fresh.taskId), merge)).status).toBe(200);
    expect(await f.show()).toMatchObject({ merged: true, accepted: true, baseSha: target, mergeReceipt: { targetBefore: target } });
    expect(f.store.deliveryAudit(f.ws.id, 24)).toMatchObject({ matched: 1, counts: { intake: 1, base_confirmed: 1, merged: 1 } });
    const source = join(f.daemon.dataDir, 'input.json'), prior = join(f.daemon.dataDir, 'before.json');
    writeFileSync(source, JSON.stringify(f.order));
    writeFileSync(prior, JSON.stringify(f.original));
    const final = await f.show();
    const check = (receipt: OrderReceipt, ...args: string[]) => spawnSync(process.execPath, [
      join(import.meta.dirname, '../../../examples/studio/check-receipt.mjs'), source, f.ws.id, prior, ...args,
    ], { input: JSON.stringify(receipt), encoding: 'utf8' });
    expect(check(final).status).toBe(1);
    expect(check(final, '--confirmed-base', first).status).toBe(1);
    const objects = check(final, '--confirmed-base', target, '--repo', f.repo);
    expect(objects.status, objects.stderr || objects.stdout).toBe(0);
    expect(JSON.parse(objects.stdout).repository).toMatchObject({ current: true, verified: true, steps: [{ files: 1, tests: 1 }] });
    const other = structuredClone(final);
    other.measurements[0]!.tests[0]!.blob = 'f'.repeat(40);
    expect(check(other, '--confirmed-base', target, '--repo', f.repo).status).toBe(2);
    const verified = check(final, '--confirmed-base', target);
    expect(verified.status, verified.stdout || verified.stderr).toBe(0);
    expect(check({ ...final, baseChanges: [] }, '--confirmed-base', target).status).toBe(1);
    expect(f.store.listTasks(f.ws.id).filter(t => t.sourceRef === f.order.externalId)).toHaveLength(1);
  });

  it.each([['text.txt', 'scope_changed'], ['measure.cjs', 'tests_changed']])(
    'refuses to change an input when %s was touched', async (path, result) => {
      const f = await hold(true);
      const target = commit(f.repo, 'changed', path);
      expect((await f.call(f.path + '/input')).data).toMatchObject({ result, paths: [path] });
      expect((await f.action('confirm-base', f.confirm(target))).status).toBe(409);
      expect(f.store.countHandoffs(f.ws.id)).toBe(0);
      expect((await f.show()).baseSha).toBe(f.fromSha);
    });

  it('blocks divergent history and a changed recipient before any dispatch', async () => {
    const f = await hold();
    git(f.repo, 'checkout', '--orphan', 'new-main');
    const target = commit(f.repo, 'unrelated');
    git(f.repo, 'branch', '-f', 'main', target);
    expect((await f.call(f.path + '/input')).data).toMatchObject({ result: 'diverged' });
    expect((await f.action('confirm-base', f.confirm(target))).status).toBe(409);
    git(f.repo, 'branch', '-f', 'main', f.fromSha);
    f.store.updatePane(f.ws.id, f.first, { model: 'different model' });
    expect((await f.action('start', { attemptId: f.original.attemptId })).status).toBe(409);
    expect(f.store.countHandoffs(f.ws.id)).toBe(0);
  });

  it.each(['target', 'owner', 'reviewer', 'checkout'])('catches a changed %s during checkout preparation', async change => {
    const f = await setup();
    const gitManager = f.daemon.gitManager;
    const prepare = gitManager.ensureTaskWorktree.bind(gitManager);
    vi.spyOn(gitManager, 'ensureTaskWorktree').mockImplementationOnce(async (...args) => {
      const ready = await prepare(...args);
      if (change === 'target') commit(f.repo, 'advanced', 'notes.md');
      else if (change === 'checkout') commit(ready.worktreePath, 'unreviewed commit');
      else f.store.updatePane(f.ws.id, change === 'owner' ? f.first : f.reviewer, { model: 'changed during preparation' });
      return ready;
    });
    const result = (await f.intake()).data;
    expect(result).toMatchObject({ status: 'blocked', actions: [], delivery: { status: 'not_sent' } });
    expect(result.pendingBaseSha).toBeUndefined();
    expect(f.store.countHandoffs(f.ws.id)).toBe(0);
    expect((await f.call(f.path + '/input')).status).toBe(409);
  });
});

async function finishSecondRequestFirst<T>(daemon: Awaited<ReturnType<typeof setup>>['daemon'], request: () => Promise<T>) {
  const read = daemon.gitManager.getHeadSha.bind(daemon.gitManager);
  let signal!: () => void;
  let release!: () => void;
  const reached = new Promise<void>(resolve => { signal = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(daemon.gitManager, 'getHeadSha').mockImplementationOnce(async (...args) => {
    const result = await read(...args);
    signal();
    await hold;
    return result;
  });
  const slow = request();
  await reached;
  const fast = await request().finally(release);
  return [fast, await slow] as const;
}

async function setupPlan(autoAdvanceOnMerge = false) {
  const f = await setup();
  const { schema: _, executor, baseSha, ...item } = f.order;
  const finish = { ...item, externalId: 'studio.finish', goal: 'Check the second change', dependsOn: [item.externalId] };
  const plan = { schema: '24hours.plan.v1', executor, externalId: 'studio.plan', baseSha, autoAdvanceOnMerge,
    goal: 'Deliver two changes in order', steps: [finish, { ...item, dependsOn: [] }] };
  const collection = API_ROUTES.plans(f.ws.id), path = API_ROUTES.plan(f.ws.id, plan.externalId);
  const approve = async () => {
    const current = await f.show();
    const checkout = await f.receive(current);
    const headSha = commit(checkout, 'fixed');
    const attemptId = current.attemptId;
    const submitted = (await f.action('submit', { attemptId, headSha, summary: 'Fixed', risks: [] }, f.first)).data;
    f.deliver(submitted.reviewers[0]!.delivery.id);
    const accepted = (await f.action('review', { attemptId, headSha, summary: 'Verified', decision: 'approved' }, f.reviewer)).data;
    expect(accepted.accepted).toBe(true);
    expect(f.store.getOrder(finish.externalId)).toBeUndefined();
    return { headSha, taskId: current.taskId };
  };
  const merge = async ({ headSha, taskId }: { headSha: string; taskId: string }) => {
    const body = { strategy: 'squash', expectedHeadSha: headSha, expectedTargetBranch: 'main', expectedTargetSha: baseSha, confirmHumanApproval: true };
    const result = await f.call(API_ROUTES.taskMerge(f.ws.id, taskId), body);
    expect(result.status).toBe(200);
    return git(f.repo, 'rev-parse', 'HEAD');
  };
  return { ...f, plan, finish, path, collection, approve, merge };
}

describe('work plan intake and advancement', () => {
  it('exposes one first task to every concurrent import and rolls back a failed intake completely', async () => {
    const f = await setupPlan();
    const write = f.store.createOrder.bind(f.store);
    vi.spyOn(f.store, 'createOrder').mockImplementationOnce(seed => {
      write(seed);
      throw new DaemonHttpError(409, 'INJECTED_FAILURE', 'Test transaction rollback.');
    });
    const refused = await f.call(f.collection, f.plan);
    expect(refused.data.error?.code).toBe('INJECTED_FAILURE');
    expect(f.store.getPlan(f.plan.externalId)).toBeUndefined();
    for (const id of [f.plan.externalId, f.order.externalId, f.finish.externalId]) expect(f.store.planReservation(id)).toBeUndefined();
    expect(f.store.listTasks(f.ws.id)).toHaveLength(0);
    expect(f.store.listOrders(f.ws.id)).toHaveLength(0);
    expect(f.store.deliveryAudit(f.ws.id, 24).counts.intake).toBe(0);
    const results = await Promise.all(Array.from({ length: 6 }, () => f.call<PlanReceipt>(f.collection, f.plan)));
    expect(results.filter(r => r.status === 201)).toHaveLength(1);
    const first = f.store.getOrder(f.order.externalId)!;
    expect(first.taskNumber).toBe(1);
    for (const result of results) {
      expect(result.data.activeStepId).toBe(f.order.externalId);
      expect(result.data.steps[0]!.taskId).toBe(first.taskId);
      expect(result.data.nextStepId).toBeUndefined();
    }
    expect(f.store.deliveryAudit(f.ws.id, 24).counts.intake).toBe(1);
    expect(f.store.countHandoffs(f.ws.id)).toBe(1);
  });

  it('checks without mutations, reserves the whole graph atomically and requires a confirmed parent merge', async () => {
    const f = await setupPlan();
    const preview = await f.call(f.collection + '/check', f.plan, f.first);
    expect(preview.data).toMatchObject({ status: 'preview', steps: [{ status: 'eligible' }, { status: 'pending' }] });
    expect(f.store.listTasks(f.ws.id)).toHaveLength(0);
    expect(f.store.listPlans(f.ws.id)).toHaveLength(0);
    expect((await f.call(f.collection, f.plan, f.first)).status).toBe(403);
    const imports = await Promise.all([f.call(f.collection, f.plan), f.call(f.collection, f.plan)]);
    expect(imports.map(r => r.status).sort()).toEqual([200, 201]);
    expect(f.store.listTasks(f.ws.id)).toHaveLength(1);
    expect(f.store.listOrders(f.ws.id)).toHaveLength(1);
    expect((await f.intake({ ...f.order, externalId: f.finish.externalId })).status).toBe(409);
    const approved = await f.approve();
    const next = { stepId: f.finish.externalId, baseSha: approved.headSha };
    expect((await f.call(f.path + '/advance', next)).status).toBe(409);
    const head = await f.merge(approved);
    expect(await f.attention()).toMatchObject([{ kind: 'plan', externalId: f.plan.externalId,
      status: 'ready', nextStepId: f.finish.externalId }]);
    await f.call(f.path + '/pause', {});
    expect(await f.attention()).toEqual([]);
    await f.call(f.path + '/resume', {});
    expect((await f.call(f.path)).data).toMatchObject({ status: 'ready', expectedBaseSha: head, nextStepId: f.finish.externalId });
    expect(f.store.listTasks(f.ws.id)).toHaveLength(1);
    expect((await f.call(f.path + '/advance', { ...next, baseSha: f.plan.baseSha })).status).toBe(409);
    const run = () => f.call(f.path + '/advance', { ...next, baseSha: head });
    const results = await Promise.all([run(), run(), run()]);
    expect(results.every(r => r.status === 200)).toBe(true);
    const second = f.store.getOrder(f.finish.externalId)!;
    expect(second.contract.baseSha).toBe(head);
    expect(second.plan?.dependsOn).toEqual([f.order.externalId]);
    expect(git(f.store.getTask(second.taskId)!.worktreePath!, 'rev-parse', 'HEAD')).toBe(head);
    expect(f.store.countHandoffs(f.ws.id, { taskId: second.taskId })).toBe(1);
    const evidence = (await f.call<PlanEvidence>(f.path + '/evidence')).data;
    expect(evidence.orders).toMatchObject([
      { externalId: f.order.externalId, candidateSha: approved.headSha, mergeReceipt: { mergedSha: head } },
      { externalId: f.finish.externalId, baseSha: head, taskId: second.taskId },
    ]);
    expect(summarizePlanEvidence(evidence, f.ws.id, f.plan.externalId)).toMatchObject({ merged: 1, total: 2, complete: false });
    expect(f.store.listTasks(f.ws.id)).toHaveLength(2);
  });

  it.each(['checkout', 'prepared'] as const)('rejects extra staged content during %s and never advances the next step', async phase => {
    const f = await setupPlan(true);
    await f.call(f.collection, f.plan);
    const { headSha, taskId } = await f.approve();
    const { gitManager } = f.daemon;
    let injected = false;
    gitManager.setGitRunner(async (cwd, args, timeoutMs) => {
      const r = await execFileCapture('git', args, { cwd, timeoutMs });
      // Simulate a local checkout hook or tool changing the temporary index.
      const path = phase === 'checkout' && args[0] === 'worktree' && args[1] === 'add' && args[2] === '--detach'
        ? args[3] : phase === 'prepared' && args[0] === 'merge' && args.includes('--no-commit') ? cwd : undefined;
      if (r.exitCode === 0 && path && !injected) {
        injected = true;
        writeFileSync(join(path, 'generated.txt'), 'not in the approved tree');
        git(path, 'add', '--', 'generated.txt');
      }
      return r;
    });
    const result = await f.call(API_ROUTES.taskMerge(f.ws.id, taskId), {
      strategy: 'squash', expectedHeadSha: headSha, expectedTargetBranch: 'main', expectedTargetSha: f.order.baseSha,
      confirmHumanApproval: true,
    });
    gitManager.setGitRunner();
    expect(injected).toBe(true);
    expect(result).toMatchObject({ status: 409, data: { error: { code: 'MERGE_TREE_CHANGED' } } });
    expect(git(f.repo, 'rev-parse', 'main')).toBe(f.order.baseSha);
    expect(git(f.repo, 'status', '--porcelain')).toBe('');
    expect(f.store.pendingMerges(f.ws.id)).toHaveLength(0);
    expect(f.store.getOrder(f.finish.externalId)).toBeUndefined();
    expect(await f.show()).toMatchObject({ status: 'accepted', merged: false });
  });

  it('checks a legacy integration against the original tree and retains the merge fact on a mismatch', async () => {
    const f = await setupPlan();
    await f.call(f.collection, f.plan);
    const approved = await f.approve();
    const merge = await f.merge(approved);
    const tree = git(f.repo, 'rev-parse', merge + '^{tree}');
    expect(await f.show()).toMatchObject({ candidateTreeSha: tree, mergeReceipt: { checks: { treeSha: tree } } });
    const db = f.daemon.database.db;
    db.prepare("UPDATE task_events SET payload_json = json_remove(payload_json, '$.checks.treeSha') WHERE type='merged' AND task_id = ?").run(approved.taskId);
    expect(await f.show()).toMatchObject({ merged: true, accepted: true, mergeReceipt: { checks: { treeSha: tree } } });
    const read = vi.spyOn(f.daemon.gitManager, 'getHeadSha');
    read.mockRejectedValueOnce(new Error('Unavailable'));
    expect(await f.show()).toMatchObject({ merged: true, accepted: false, blockers: ['ORDER_TREE_UNKNOWN'] });
    read.mockResolvedValueOnce(git(f.repo, 'rev-parse', f.order.baseSha + '^{tree}'));
    expect(await f.show()).toMatchObject({ merged: true, accepted: false, blockers: ['ORDER_TREE_MISMATCH'] });
    read.mockResolvedValueOnce(git(f.repo, 'rev-parse', f.order.baseSha + '^{tree}'));
    expect((await f.call(f.path)).data).toMatchObject({ status: 'blocked', blockers: expect.arrayContaining(['ORDER_TREE_MISMATCH']) });
    expect(f.store.getOrder(f.finish.externalId)).toBeUndefined();
  });

  it('exports one independently checkable local result and keeps a later target separate', async () => {
    const f = await setupPlan();
    const original = { ...f.plan, steps: [f.plan.steps[1]!] };
    const source = join(f.repo, '..', 'original.json');
    writeFileSync(source, JSON.stringify(original));
    const read = async () => {
      const result = await f.call<PlanEvidence>(f.path + '/evidence');
      expect(result.status).toBe(200);
      return result.data;
    };
    const check = (value: PlanEvidence, ...args: string[]) => spawnSync(process.execPath, [
      join(import.meta.dirname, '../../../examples/studio/check-plan.mjs'), source, f.ws.id, 'main', ...args,
    ], { encoding: 'utf8', input: JSON.stringify(value) });
    await f.call(f.collection, original);
    const approved = await f.approve();
    const pending = await read();
    expect(pending.orders[0]?.accepted).toBe(true);
    expect(check(pending).status).toBe(2);
    const merged = await f.merge(approved);
    const received = f.store.countHandoffs(f.ws.id);
    const capture = await read();
    expect(summarizePlanEvidence(capture, f.ws.id, original.externalId)).toMatchObject({
      resultSha: merged, target: 'aligned', merged: 1, total: 1, complete: true,
    });
    expect(JSON.stringify(capture)).not.toMatch(/git grep|hookToken|repoPath|verifyCommands|worktreePath/);
    expect(capture.orders[0]).toMatchObject({ delivery: { status: 'delivered' }, reviewers: [{ delivery: { status: 'delivered' } }] });
    const checked = check(capture, '--repo', f.repo);
    expect(checked.status, checked.stdout || checked.stderr).toBe(0);
    expect(JSON.parse(checked.stdout).repository).toMatchObject({ verified: true, current: true, state: 'aligned' });
    const inputBlob = git(f.repo, 'rev-parse', original.baseSha + ':text.txt');
    const objectPath = join(f.repo, '.git', 'objects', inputBlob.slice(0, 2), inputBlob.slice(2));
    const saved = join(f.daemon.dataDir, 'input-object');
    renameSync(objectPath, saved);
    try {
      const partial = check(capture, '--repo', f.repo);
      expect(partial.status).toBe(2);
      expect(JSON.parse(partial.stdout).repository).toMatchObject({ verified: false, state: 'unknown' });
    } finally {
      renameSync(saved, objectPath);
    }
    const confirmed = check(capture);
    expect(confirmed.status, confirmed.stderr || confirmed.stdout).toBe(0);
    expect(JSON.parse(confirmed.stdout)).toMatchObject({ verified: true, currentAtCapture: true, resultSha: merged });
    const missing = structuredClone(capture);
    missing.orders[0]!.verification!.steps = [];
    expect(summarizePlanEvidence(missing, f.ws.id, original.externalId)).toBeUndefined();
    expect(check(missing).status).toBe(2);
    const wrong = structuredClone(capture);
    wrong.orders[0]!.reviewers[0]!.headSha = original.baseSha;
    expect(summarizePlanEvidence(wrong, f.ws.id, original.externalId)).toBeUndefined();
    expect(check(wrong).status).toBe(2);
    expect(check({ ...capture, orders: [] }).status).toBe(1);
    git(f.repo, 'config', 'status.showUntrackedFiles', 'no');
    writeFileSync(join(f.repo, 'notes.txt'), 'new work');
    const dirty = check(capture, '--repo', f.repo);
    expect(dirty.status).toBe(2);
    expect(JSON.parse(dirty.stdout).repository).toMatchObject({ verified: true, current: false, state: 'dirty' });
    expect(summarizePlanEvidence(await read(), f.ws.id, original.externalId)?.target).toBe('dirty');
    const probe = f.daemon.gitManager.hasWorkingTreeChanges.bind(f.daemon.gitManager);
    const reads = vi.spyOn(f.daemon.gitManager, 'hasWorkingTreeChanges').mockImplementationOnce(async path => {
      await f.call(f.path + '/pause', { expectedControlVersion: 0 });
      return probe(path);
    });
    const refreshed = await read();
    expect(refreshed.plan).toMatchObject({ paused: true, controlVersion: 1 });
    expect(reads).toHaveBeenCalledTimes(2);
    const moved = commit(f.repo, 'unreviewed change', 'notes.txt');
    const latest = await read();
    expect(latest.target.sha).toBe(moved);
    const replaced = structuredClone(capture);
    replaced.orders[0]!.mergeReceipt!.mergedSha = moved;
    replaced.plan.expectedBaseSha = replaced.plan.steps[0]!.mergedSha = replaced.target.sha = moved;
    // This replacement is internally consistent. Only an independent repository distinguishes the trees.
    expect(check(replaced).status).toBe(0);
    const compared = check(replaced, '--repo', f.repo);
    expect(compared.status).toBe(2);
    expect(JSON.parse(compared.stdout)).toMatchObject({ verified: false, repository: { issue: 'integrated_tree' } });
    expect(summarizePlanEvidence(latest, f.ws.id, original.externalId)).toMatchObject({ resultSha: merged, target: 'moved' });
    const archived = check(latest);
    expect(archived.status).toBe(2);
    expect(JSON.parse(archived.stdout)).toMatchObject({ verified: true, currentAtCapture: false, targetState: 'moved' });
    expect(f.store.countHandoffs(f.ws.id)).toBe(received);
    // Simulate loss of a historical dispatch record. The integration remains a
    // fact, but it must no longer provide acceptance evidence for a successor.
    const handoff = capture.orders[0]!.reviewers[0]!.delivery.id!;
    f.daemon.database.db.prepare('DELETE FROM handoffs WHERE id = ?').run(handoff);
    const incomplete = await read();
    expect(incomplete.plan.status).toBe('blocked');
    expect(incomplete.orders).toMatchObject([{ merged: true, accepted: false, next: 'inspect_acceptance',
      blockers: ['ORDER_ACCEPTANCE_UNCONFIRMED'] }]);
    expect(summarizePlanEvidence(incomplete, f.ws.id, original.externalId)?.complete).toBe(false);
  });

  it('reconciles a late advance when the same step has already claimed the execution lane', async () => {
    const f = await setupPlan();
    await f.call(f.collection, f.plan);
    const head = await f.merge(await f.approve());
    const preview = (await f.call<PlanStepPreview>(f.path + '/next')).data;
    const advance = () => f.call<PlanReceipt>(f.path + '/advance', {
      stepId: f.finish.externalId, baseSha: head, expectedControlVersion: preview.controlVersion, previewStamp: preview.stamp,
    });
    const [earlier, later] = await finishSecondRequestFirst(f.daemon, advance);
    expect(earlier.status).toBe(200);
    expect(later.status).toBe(200);
    const taskId = earlier.data.steps[1]!.taskId!;
    expect(taskId).toBeTruthy();
    expect(later.data.steps[1]!.taskId).toBe(taskId);
    expect(f.store.countHandoffs(f.ws.id, { taskId })).toBe(1);
  });

  it('previews the actual next assignment after a squash and rejects a change in availability or approval', async () => {
    const f = await setupPlan();
    const inspect = () => f.call<PlanStepPreview>(f.path + '/next');
    await f.call(f.collection, f.plan);
    expect((await inspect()).status).toBe(409);
    const head = await f.merge(await f.approve());
    const result = await inspect();
    expect(result.status).toBe(200);
    expect(result.data).toMatchObject({ planId: f.plan.externalId, controlVersion: 0, waiting: false,
      stage: 'preview', document: { externalId: f.finish.externalId, baseSha: head, allowedPaths: ['text.txt'],
        developerPaneId: f.first, reviewerPaneIds: [f.reviewer] } });
    expect(result.data.participants?.map(p => p.name)).toEqual(expect.arrayContaining(['Dev A', 'Review A']));
    expect(JSON.stringify(result.data)).not.toMatch(/git grep|hookToken|repoPath/);
    expect(f.store.getOrder(f.finish.externalId)).toBeUndefined();
    const action = { stepId: f.finish.externalId, baseSha: head, expectedControlVersion: 0, previewStamp: result.data.stamp };
    expect((await f.call(f.path + '/advance', { ...action, previewStamp: 'bad' })).status).toBe(400);
    expect((await f.call(f.path + '/advance', { ...action, previewStamp: '0'.repeat(64) })).status).toBe(409);
    const busy = f.store.createTask(f.ws.id, { title: 'Another task', status: 'active' })!;
    expect((await f.call(f.path + '/advance', action)).status).toBe(409);
    const queued = (await inspect()).data;
    expect(queued.waiting).toBe(true);
    expect(queued.stamp).not.toBe(action.previewStamp);
    f.store.updateTask(f.ws.id, busy.id, { status: 'done' });
    expect((await f.call(f.path + '/advance', { ...action, previewStamp: queued.stamp })).status).toBe(409);
    expect(f.store.getOrder(f.finish.externalId)).toBeUndefined();
    expect((await f.call(f.path + '/advance', action)).status).toBe(200);
    expect((await f.call(f.path + '/advance', action)).status).toBe(200);
    expect((await inspect()).status).toBe(409);
    expect(f.store.countHandoffs(f.ws.id, { taskId: f.store.getOrder(f.finish.externalId)!.taskId })).toBe(1);
  });

  it.each([true, false])('resolves a previously deferred protected file against the merged tree (exists %s)', async present => {
    const f = await setupPlan();
    const file = present ? 'text.txt' : 'not-produced.cjs';
    const plan = { ...f.plan, steps: [
      { ...f.plan.steps[1]!, allowedPaths: present ? ['text.txt'] : ['text.txt', file] },
      { ...f.finish, allowedPaths: ['next.txt'], acceptance: [{ ...f.order.acceptance[0]!,
        metric: { key: 'errors', unit: 'cases', comparison: 'at_most', target: 0, testFiles: [file] } }] },
    ] };
    expect((await f.call(f.collection, plan)).status).toBe(201);
    const head = await f.merge(await f.approve());
    const measure = vi.spyOn(f.daemon.gitManager, 'measureOrderBaseline');
    const read = await f.call<PlanStepPreview>(f.path + '/next');
    if (present) {
      expect(read.status).toBe(200);
      expect(read.data.controls).toEqual([{ orderId: f.finish.externalId, criterionId: 'a', path: file,
        blob: git(f.repo, 'rev-parse', head + ':' + file) }]);
    } else {
      expect(read.status).toBe(409);
      expect(read.data.error).toMatchObject({ code: 'ORDER_TEST_MISSING', details: { path: file } });
    }
    expect(f.store.getOrder(f.finish.externalId)).toBeUndefined();
    expect(measure).not.toHaveBeenCalled();
  });

  it('can start the exact next step once after local merge when the plan opts in', async () => {
    const f = await setupPlan(true);
    expect((await f.call(f.collection, f.plan)).status).toBe(201);
    const parent = await f.approve();
    const head = await f.merge(parent);
    await vi.waitFor(() => expect(f.store.getOrder(f.finish.externalId)?.current.assignment).toBeTruthy(), { timeout: 4000 });
    const repeated = await f.call(f.collection, f.plan);
    expect(repeated.data).toMatchObject({ status: 'working', activeStepId: f.finish.externalId,
      steps: [{ status: 'merged', mergedSha: head }, { status: 'dispatched', baseSha: head }] });
    expect(f.store.listTasks(f.ws.id)).toHaveLength(2);
    expect(f.store.countHandoffs(f.ws.id, { taskId: f.store.getOrder(f.finish.externalId)!.taskId })).toBe(1);
  });

  it('pages old orders by immutable business ID and finds a plan through its unstarted step', async () => {
    const f = await setupPlan();
    f.store.createTask(f.ws.id, { title: 'Prior task', status: 'active' });
    await f.call(f.collection, f.plan);
    const add = (n: number) => f.intake({ ...f.order, externalId: 'entry.' + n, goal: n ? 'Docs ' + n : '保留 50%_ 符号' });
    const first = (await add(0)).data;
    for (let i = 1; i <= 9; i++) await add(i);
    const base = API_ROUTES.deliveryRecords(f.ws.id);
    const read = (search: string) => f.call<DeliveryRecords>(base + '?' + search);
    const page = (await read('kind=orders')).data;
    expect(page.items.map(o => o.externalId)).toEqual([9, 8, 7, 6, 5, 4, 3, 2].map(i => 'entry.' + i));
    expect(page.next).toBe('entry.2');
    await add(10);
    const next = (await read('kind=orders&before=' + page.next)).data;
    expect(next.items.map(o => o.externalId)).toEqual(['entry.1', 'entry.0', f.order.externalId]);
    expect(next.next).toBeUndefined();
    for (const q of ['ENTRY.0', '#' + first.taskNumber, '保留 50%_']) {
      const results = (await read('kind=orders&q=' + encodeURIComponent(q))).data;
      expect(results.items).toHaveLength(1);
      expect(results.items[0]).toMatchObject({ taskId: first.taskId, removed: false });
      expect(JSON.stringify(results)).not.toMatch(/memberSignatures|record_json|repoPath/);
    }
    const plans = (await read('kind=plans&q=' + f.finish.externalId)).data;
    expect(plans.items).toMatchObject([{ externalId: f.plan.externalId, completed: 0, total: 2 }]);
    expect(f.store.getOrder(f.finish.externalId)).toBeUndefined();
    f.daemon.orchestrator.deleteTask(f.store.getTask(first.taskId)!);
    expect((await read('kind=orders&q=entry.0')).data.items[0]).toMatchObject({ status: 'retired', removed: true });
    const other = f.store.createWorkspace({ name: 'Separate', repoPath: f.repo, panes: [] })!;
    const otherUrl = API_ROUTES.deliveryRecords(other.id) + '?kind=orders';
    expect((await f.call<DeliveryRecords>(otherUrl + '&q=entry.1')).data.items).toEqual([]);
    expect((await f.call(otherUrl + '&before=entry.1')).status).toBe(400);
    for (const bad of ['kind=orders&before=studio.plan', 'kind=plans&q=a&q=b', 'kind=other', 'kind=plans&q=' + 'a'.repeat(161)]) {
      expect((await read(bad)).status).toBe(400);
    }
    expect(f.store.countHandoffs(f.ws.id)).toBe(0);
  });

  it('finds every stale input outside overview limits once per order, without starting or reading Git per row', async () => {
    const f = await setupPlan();
    const busy = f.store.createTask(f.ws.id, { title: 'Other work', status: 'active' })!;
    await f.call(f.collection, f.plan);
    for (let i = 0; i < 42; i++) {
      const result = await f.intake({ ...f.order, externalId: 'queued-' + i });
      expect(result.data.status).toBe('waiting');
    }
    expect(await f.attention()).toEqual([]);
    f.store.updateTask(f.ws.id, busy.id, { status: 'done' });
    commit(f.repo, 'a later change', 'docs.md');
    const reads = vi.spyOn(f.daemon.gitManager, 'getHeadSha');
    const capacity = vi.spyOn(f.store, 'orderLaneOccupied');
    const items = await f.attention();
    expect(items).toHaveLength(43);
    expect(items.every(item => item.kind === 'order' && item.blockers.includes('ORDER_BASE_CHANGED'))).toBe(true);
    expect(items).toContainEqual(expect.objectContaining({ externalId: f.order.externalId }));
    expect(reads).toHaveBeenCalledTimes(1);
    expect(capacity).toHaveBeenCalledTimes(1);
    reads.mockRejectedValueOnce(new Error('do not forward this private path'));
    const unknown = await f.attention();
    expect(unknown).toHaveLength(43);
    expect(unknown.every(item => item.kind === 'order' && item.blockers.includes('ORDER_GIT_UNKNOWN'))).toBe(true);
    expect(JSON.stringify(unknown)).not.toContain('private path');
    expect(f.store.countHandoffs(f.ws.id)).toBe(0);
  });

  it('does not replace the recorded predecessor of a waiting plan step', async () => {
    const f = await setupPlan();
    const busy = f.store.createTask(f.ws.id, { title: 'Prior task', status: 'active' })!;
    await f.call(f.collection, f.plan);
    const queued = await f.show();
    const target = commit(f.repo, 'advanced', 'notes.md');
    f.store.updateTask(f.ws.id, busy.id, { status: 'done' });
    expect((await f.show()).pendingBaseSha).toBeUndefined();
    expect((await f.action('confirm-base', { attemptId: queued.attemptId, requestId: 'request', fromSha: f.order.baseSha,
      toSha: target, reason: 'Do not override a plan', confirmHumanApproval: true })).status).toBe(409);
    expect(f.store.countHandoffs(f.ws.id)).toBe(0);
  });

  it.each([false, true])('holds a prepared checkout when a plan pauses before sending (immediate resume %s)', async resume => {
    const f = await setupPlan();
    const git = f.daemon.gitManager;
    const prepare = git.ensureTaskWorktree.bind(git);
    let original: OrderReceipt | undefined;
    vi.spyOn(git, 'ensureTaskWorktree').mockImplementationOnce(async (...args) => {
      const ready = await prepare(...args);
      original = await f.show();
      expect(original).toMatchObject({ status: 'checking', delivery: { status: 'not_sent' }, next: 'prepare_assignment' });
      await f.call(f.path + '/pause', { expectedControlVersion: 0 });
      if (resume) await f.call(f.path + '/resume', { expectedControlVersion: 1 });
      return ready;
    });
    const first = await f.call(f.collection, f.plan);
    expect(first.status).toBe(201);
    expect(original).toBeDefined();
    const held = await f.show();
    expect(held.attemptId).not.toBe(original!.attemptId);
    expect(held).toMatchObject({ taskId: original!.taskId, status: 'waiting', attempt: 1, history: [],
      delivery: { status: 'not_sent' }, blockers: resume ? [] : ['PLAN_PAUSED'] });
    expect(f.store.countHandoffs(f.ws.id)).toBe(0);
    expect(f.store.preparingOrders.size).toBe(0);
    if (!resume) await f.call(f.path + '/resume', { expectedControlVersion: 1 });
    const extra = join(f.store.getTask(held.taskId)!.worktreePath!, 'added-while-paused.txt');
    writeFileSync(extra, 'Review me first');
    expect(await f.show()).toMatchObject({ status: 'blocked', blockers: ['WORKTREE_DIRTY'], actions: [] });
    expect((await f.action('start', { attemptId: held.attemptId })).status).toBe(409);
    expect(f.store.countHandoffs(f.ws.id)).toBe(0);
    rmSync(extra);
    expect((await f.action('start', { attemptId: original!.attemptId })).status).toBe(409);
    const results = await Promise.all(Array.from({ length: 3 }, () => f.action('start', { attemptId: held.attemptId })));
    expect(results.every(r => r.status === 200)).toBe(true);
    expect(f.store.countHandoffs(f.ws.id)).toBe(1);
    expect(f.store.listTasks(f.ws.id)).toHaveLength(1);
    const assigned = await f.show();
    expect(assigned.status).toBe('dispatched');
    await f.call(f.path + '/pause', { expectedControlVersion: 2 });
    expect((await f.show()).delivery.id).toBe(assigned.delivery.id);
  });

  it('keeps a completed baseline when the plan pauses during measurement', async () => {
    const f = await setup(false, "console.log('24H_METRIC incorrect 2')");
    const { schema: _, executor, baseSha, ...item } = f.order;
    const plan = { schema: '24hours.plan.v1', executor, baseSha, goal: 'Correct the titles', externalId: 'measured',
      autoAdvanceOnMerge: true, steps: [{ ...item, dependsOn: [] }] };
    const path = API_ROUTES.plan(f.ws.id, plan.externalId);
    const measure = f.daemon.gitManager.measureOrderBaseline.bind(f.daemon.gitManager);
    const checks = vi.spyOn(f.daemon.gitManager, 'measureOrderBaseline').mockImplementationOnce(async (...args) => {
      const measured = await measure(...args);
      await f.call(path + '/pause', {});
      await f.call(path + '/resume', {});
      return measured;
    });
    expect((await f.call(API_ROUTES.plans(f.ws.id), plan)).status).toBe(201);
    const held = await f.show();
    expect(held).toMatchObject({ status: 'waiting', actions: ['start'], measurements: [{ baseline: 2 }] });
    expect(f.store.countHandoffs(f.ws.id)).toBe(0);
    expect((await f.action('start', { attemptId: held.attemptId })).status).toBe(200);
    expect(checks).toHaveBeenCalledTimes(1);
    expect(f.store.countHandoffs(f.ws.id)).toBe(1);
  });

  it('prevents stale advances and control requests from undoing newer decisions', async () => {
    const f = await setupPlan();
    await f.call(f.collection, f.plan);
    const head = await f.merge(await f.approve());
    expect((await f.call(f.path + '/pause', { expectedControlVersion: -1 })).status).toBe(400);
    const pause = () => f.call(f.path + '/pause', { expectedControlVersion: 0 });
    expect((await pause()).data).toMatchObject({ paused: true, controlVersion: 1 });
    expect((await pause()).data).toMatchObject({ paused: true, controlVersion: 1 });
    expect((await f.call(f.path + '/resume', { expectedControlVersion: 1 })).data).toMatchObject({ paused: false, controlVersion: 2 });
    expect((await pause()).status).toBe(409);
    const start = { baseSha: head, stepId: f.finish.externalId };
    expect((await f.call(f.path + '/advance', { ...start, expectedControlVersion: 0 })).status).toBe(409);
    expect(f.store.getOrder(f.finish.externalId)).toBeUndefined();
    const next = { ...start, expectedControlVersion: 2 };
    expect((await f.call(f.path + '/advance', next)).status).toBe(200);
    expect((await f.call(f.path + '/advance', next)).status).toBe(200);
    expect(f.store.countHandoffs(f.ws.id, { taskId: f.store.getOrder(f.finish.externalId)!.taskId })).toBe(1);
  });

  it('never offers a paused step for dispatch when the local target becomes free', async () => {
    const f = await setupPlan();
    const busy = f.store.createTask(f.ws.id, { title: 'Prior task', status: 'active' })!;
    await f.call(f.collection, f.plan);
    const queued = await f.show();
    expect(queued).toMatchObject({ status: 'waiting', blockers: ['LANE_BUSY'], actions: [] });
    await f.call(f.path + '/pause', {});
    f.store.updateTask(f.ws.id, busy.id, { status: 'done' });
    expect(await f.show()).toMatchObject({ status: 'waiting', blockers: ['PLAN_PAUSED'], actions: [] });
    expect((await f.action('start', { attemptId: queued.attemptId })).status).toBe(409);
    await f.call(f.path + '/resume', {});
    expect(await f.show()).toMatchObject({ status: 'waiting', blockers: [], actions: ['start'] });
    expect((await f.show()).attemptId).not.toBe(queued.attemptId);
    expect((await f.action('start', { attemptId: queued.attemptId })).status).toBe(409);
    expect(f.store.countHandoffs(f.ws.id, { taskId: queued.taskId })).toBe(0);
  });

  it('does not replay a paused merge or silently rebase onto unrelated changes', async () => {
    const f = await setupPlan(true);
    await f.call(f.collection, f.plan);
    const approved = await f.approve();
    expect((await f.call(f.path + '/pause', {})).data).toMatchObject({ paused: true, status: 'blocked' });
    const head = await f.merge(approved);
    expect((await f.call(f.path + '/resume', {})).data).toMatchObject({ paused: false, status: 'ready' });
    expect(f.store.getOrder(f.finish.externalId)).toBeUndefined();
    const unrelated = commit(f.repo, 'another change', 'unrelated.txt');
    expect((await f.call(f.path)).data).toMatchObject({ status: 'blocked', blockers: ['PLAN_TARGET_CHANGED'] });
    for (const baseSha of [head, unrelated]) {
      expect((await f.call(f.path + '/advance', { stepId: f.finish.externalId, baseSha })).status).toBe(409);
    }
    expect(f.store.listTasks(f.ws.id)).toHaveLength(1);
  });

  it('rejects a plan with an invalid final check without reserving earlier steps or assigning work', async () => {
    const f = await setupPlan();
    const invalid = structuredClone(f.plan);
    invalid.steps[0]!.acceptance[0]!.checkId = 'unknown';
    expect((await f.call(f.collection, invalid)).status).toBe(400);
    expect(f.store.planReservation(f.order.externalId)).toBeUndefined();
    expect(f.store.listTasks(f.ws.id)).toHaveLength(0);
    await f.call(f.collection, f.plan);
    expect((await f.call(f.collection, { ...f.plan, goal: 'Other' })).status).toBe(409);
    const next = f.store.getWorkspace(f.ws.id)!;
    f.store.updateWorkspace(f.ws.id, { maxReviewRounds: next.maxReviewRounds + 1 });
    expect((await f.call(f.path)).data).toMatchObject({ blockers: expect.arrayContaining(['PLAN_POLICY_CHANGED']) });
  });
});

describe('team and capacity advice', () => {
  it('compares eligible members, preserves billing boundaries, expires stale reports and never starts a pane', async () => {
    const f = await setup();
    const { ws, first, second, reviewer, daemon, store } = f;
    const ends = new Date(Date.now() + 3600_000).toISOString();
    const url = API_ROUTES.resources(ws.id);
    const read = async (filter = '') => (await f.call<ResourceReport>(url + filter)).data;
    const set = (id: string, attrs: Record<string, unknown>, actor?: string) => f.call(API_ROUTES.resource(ws.id, id), {
      expectedRevision: 0, adapterId: 'pi', skills: ['UI', 'debug', 'ui'], channel: 'personal', ...attrs,
    }, actor, 'PATCH');
    expect((await read()).recommended).toEqual({});
    expect((await set(first, {}, first)).status).toBe(403);
    expect((await set(first, { command: 'unexpected' })).status).toBe(400);
    expect((await set(first, { quota: { remaining: 0, resetsAt: ends } })).status).toBe(200);
    expect((await set(first, {})).status).toBe(409);
    await set(second, { quota: { remaining: 3, resetsAt: ends } });
    await set(reviewer, { channel: 'work' });
    for (const id of [first, second, reviewer]) daemon.ptyManager.handleHookEvent({ workspaceId: ws.id, paneId: id, event: 'SessionStart' });
    const report = await read('?skill=UI&skill=debug&channel=personal');
    expect(report.recommended).toEqual({ dev: second });
    expect(report.members.find(p => p.paneId === first)).toMatchObject({ capacity: 'exhausted', blockers: ['exhausted'] });
    expect(report.members.find(p => p.paneId === reviewer)?.blockers).toContain('channel');
    expect((await read('?skill=unlisted')).recommended).toEqual({});
    const expired = resourceReport(daemon, store.getWorkspace(ws.id)!, [], 'personal', Date.parse(ends));
    expect(expired.recommended).toEqual({});
    expect(expired.members.find(p => p.paneId === second)?.capacity).toBe('expired');
    daemon.ptyManager.handleHookEvent({ workspaceId: ws.id, paneId: second, event: 'UserPromptSubmit' });
    expect((await read()).members.find(p => p.paneId === second)?.blockers).toContain('busy');
    store.updatePane(ws.id, second, { env: { PRIVATE: 'unexpected-secret' }, command: 'private-runner' });
    const after = await read();
    expect(after.members.find(p => p.paneId === second)?.profile).toEqual({ revision: 1, outdated: true, skills: [] });
    expect(JSON.stringify(after)).not.toMatch(/unexpected-secret|private-runner/);
    expect(daemon.ptyManager.isPaneRunning(first)).toBe(false);
    expect(store.listTasks(ws.id)).toHaveLength(0);
    expect(store.countHandoffs(ws.id, {})).toBe(0);
  });

  it('uses actual completed attempts for rework history without counting a transport failure as a bad submission', async () => {
    const f = await setup();
    const current = (await f.intake()).data;
    const checkout = await f.receive(current);
    const sha = commit(checkout, 'broken');
    await f.action('submit', { attemptId: current.attemptId, headSha: sha, summary: 'Change', risks: [] }, f.first);
    const request = { attemptId: current.attemptId, developerPaneId: f.second, reason: 'Fix failing check' };
    const replacement = (await f.action('retry', request)).data;
    f.daemon.ptyManager.withdrawQueuedHandoff(f.ws.id, f.second, replacement.delivery.id!);
    f.store.updateTask(f.ws.id, current.taskId, { archived: true });
    for (const id of [f.first, f.second]) f.daemon.ptyManager.handleHookEvent({ workspaceId: f.ws.id, paneId: id, event: 'SessionStart' });
    const result = resourceReport(f.daemon, f.store.getWorkspace(f.ws.id)!);
    expect(result.members.find(m => m.paneId === f.first)).toMatchObject({ completed: 1, rework: 1 });
    expect(result.members.find(m => m.paneId === f.second)).toMatchObject({ completed: 0, rework: 0 });
    expect(result.recommended.dev).toBe(f.second);
  });

  it('rejects late receipts after a model change with the same role and adapter', async () => {
    const f = await setup();
    const original = (await f.intake()).data;
    f.deliver(original.delivery.id);
    f.store.updatePane(f.ws.id, f.first, { model: 'different-provider-model' });
    const res = await f.action('ack', { attemptId: original.attemptId }, f.first);
    expect(res.status).toBe(409);
    expect(res.data.error?.code).toBe('ORDER_OWNER_CHANGED');
    expect(await f.show()).toMatchObject({ status: 'blocked', accepted: false });
  });
});

describe('workspace-scoped decision memory', () => {
  it('pins a reviewed rule to its files, excludes stale versions, and records only the rules used by this attempt', async () => {
    const f = await setup();
    const notes = API_ROUTES.memory(f.ws.id);
    const view = async () => (await f.call<ProjectMemory>(notes)).data;
    const rule = { id: 'rule-7', kind: 'rule', files: ['text.txt'], text: 'Keep version strings',
      revisitWhen: 'Recheck after editing the parser', baseSha: f.order.baseSha };
    const note = API_ROUTES.note(f.ws.id, rule.id);
    expect((await f.call(notes, rule, f.first)).status).toBe(403);
    expect((await f.call(notes, { ...rule, files: ['../outside'] })).status).toBe(400);
    expect((await f.call(notes, { ...rule, files: ['missing.js'] })).status).toBe(409);
    const saved = await Promise.all([f.call<ProjectNote>(notes, rule), f.call<ProjectNote>(notes, rule)]);
    expect(saved[0].data).toEqual(saved[1].data);
    expect((await f.call(notes, { ...rule, text: 'Changed' })).status).toBe(409);
    expect((await view()).notes).toMatchObject([{ state: 'current', revision: 1 }]);
    commit(f.repo, 'unrelated', 'unrelated.txt');
    expect((await view()).notes[0]!.state).toBe('current');
    const changed = commit(f.repo, 'changed');
    expect((await view()).notes).toMatchObject([{ state: 'revisit', changedFiles: ['text.txt'] }]);
    expect((await f.call(note + '/confirm', { expectedRevision: 1, headSha: f.order.baseSha })).status).toBe(409);
    const confirm = { expectedRevision: 1, headSha: changed };
    expect((await f.call(note + '/confirm', confirm, f.reviewer)).status).toBe(403);
    expect((await f.call(note + '/confirm', confirm)).data).toMatchObject({ revision: 2, confirmations: [{ headSha: changed }] });
    expect((await f.call(note + '/confirm', confirm)).data).toMatchObject({ revision: 2 });
    await f.call(notes, { ...rule, id: 'record', kind: 'failure', baseSha: changed, text: 'Only historical' });
    await f.call(notes, { ...rule, id: 'elsewhere', files: ['unrelated.txt'], baseSha: changed, text: 'Other component' });
    const accepted = (await f.intake({ ...f.order, baseSha: changed })).data;
    expect(accepted.appliedRules).toEqual([{ id: rule.id, revision: 2, text: rule.text, confirmedSha: changed }]);
    const handoff = f.store.getHandoff(accepted.delivery.id!)!;
    expect(handoff.message).toContain(rule.text);
    expect(handoff.message).not.toMatch(/Only historical|Other component/);
    expect((await f.call(note + '/archive', { expectedRevision: 1 })).status).toBe(409);
    await f.call(note + '/archive', { expectedRevision: 2 });
    expect((await view()).notes.every(n => n.id !== rule.id)).toBe(true);
    expect((await f.call<ProjectMemory>(notes + '?archived=true')).data.notes).toMatchObject([{ id: rule.id, state: 'archived' }]);
    expect((await f.show()).appliedRules).toEqual(accepted.appliedRules);
  });

  it('never injects a rule from another workspace or an invalidated file into a new assignment', async () => {
    const f = await setup();
    const notes = API_ROUTES.memory(f.ws.id);
    const note = { id: 'private', kind: 'rule', files: ['text.txt'], text: 'Old constraint',
      revisitWhen: 'Policy change', baseSha: f.order.baseSha };
    await f.call(notes, note);
    const other = f.store.createWorkspace({ name: 'Other', repoPath: f.repo, panes: [], defaultBranch: 'main' });
    expect((await f.call<ProjectMemory>(API_ROUTES.memory(other.id))).data.notes).toHaveLength(0);
    const baseSha = commit(f.repo, 'new file format');
    const result = (await f.intake({ ...f.order, baseSha })).data;
    expect(result.appliedRules).toEqual([]);
    expect(f.store.getHandoff(result.delivery.id!)!.message).not.toContain(note.text);
  });
});

describe('separate synthesis and review roles', () => {
  async function team() {
    const f = await setup(true);
    f.store.updateWorkspace(f.ws.id, { reviewMode: 'advisor_synthesizes' });
    const advisor = f.store.createPane(f.ws.id, { role: 'advisor', name: 'Synthesis', adapterId: 'pi' })!;
    f.daemon.ptyManager.getPaneState(advisor);
    const unassigned = await f.intake();
    expect(unassigned.status).toBe(400);
    expect(f.store.listTasks(f.ws.id)).toHaveLength(0);
    const first = (await f.intake({ ...f.order, advisorPaneId: advisor.id })).data;
    const checkout = await f.receive(first);
    const headSha = commit(checkout, 'fixed');
    const submitted = (await f.action('submit', { attemptId: first.attemptId, headSha, summary: 'Code ready', risks: [] }, f.first)).data;
    for (const reviewer of submitted.reviewers) f.deliver(reviewer.delivery.id);
    const review = (id: string, decision = 'approved') => f.action('review',
      { attemptId: first.attemptId, headSha, decision, summary: 'Evidence ' + id }, id);
    return { ...f, advisor, headSha, submitted, review };
  }

  it('requires both exact independent approvals, then one explicitly designated Advisor receipt', async () => {
    const f = await team();
    const [a, b] = f.order.reviewerPaneIds;
    expect((await f.review(f.advisor.id)).data.error?.code).toBe('ORDER_REVIEWS_PENDING');
    expect(f.submitted.synthesis?.delivery.status).toBe('not_sent');
    expect((await f.review(a!)).data).toMatchObject({ status: 'review', accepted: false, next: 'await_independent_review' });
    const second = await f.review(b!);
    expect(second.data).toMatchObject({ status: 'review', accepted: false, next: 'start_recipient',
      waitingFor: { paneId: f.advisor.id, role: 'advisor', reason: 'stopped' },
      reviewers: [{ decision: 'approved' }, { decision: 'approved' }],
      synthesis: { member: { paneId: f.advisor.id }, delivery: { status: 'queued' } } });
    const home = async () => (await f.call<DeliveryOverview>(API_ROUTES.delivery(f.ws.id))).data;
    expect((await home()).orders).toMatchObject([{ approved: 2, reviews: 3, accepted: false }]);
    expect((await f.review(b!)).data.synthesis?.delivery.id).toBe(second.data.synthesis?.delivery.id);
    const prompt = f.store.getHandoff(second.data.synthesis!.delivery.id!)!;
    expect(prompt.message).toContain('orders review ' + f.order.externalId);
    expect(prompt.message).toContain('Evidence ' + a);
    expect(prompt.message).toContain('Evidence ' + b);
    expect(f.store.countHandoffs(f.ws.id, { taskId: f.submitted.taskId })).toBe(4);
    expect((await f.review(f.advisor.id)).status).toBe(409);
    f.deliver(prompt.id);
    expect(await f.show()).toMatchObject({ next: 'await_advisor', waitingFor: { reason: 'interrupted', paneId: f.advisor.id } });
    f.daemon.ptyManager.handleHookEvent({ workspaceId: f.ws.id, paneId: f.advisor.id, event: 'SessionStart' });
    expect((await f.show()).waitingFor).toBeUndefined();
    const approved = (await f.review(f.advisor.id)).data;
    expect(approved).toMatchObject({ accepted: true, status: 'accepted', merged: false,
      synthesis: { decision: 'approved', headSha: f.headSha } });
    expect((await home()).orders).toMatchObject([{ approved: 3, reviews: 3, accepted: true }]);
  });

  it('routes a negative independent vote to repair without a generic Advisor wake or override', async () => {
    const f = await team();
    const result = (await f.review(f.reviewer, 'changes_requested')).data;
    expect(result).toMatchObject({ status: 'rework', accepted: false, synthesis: { delivery: { status: 'not_sent' } } });
    expect((await f.review(f.advisor.id)).status).toBe(409);
    expect(f.store.countHandoffs(f.ws.id, { taskId: f.submitted.taskId })).toBe(3);
  });

  it('does not publish a premature ready alert for a single-policy workspace with two required votes', async () => {
    const f = await setup(true);
    f.store.updateWorkspace(f.ws.id, { reviewMode: 'single' });
    const first = (await f.intake()).data;
    const checkout = await f.receive(first);
    const headSha = commit(checkout, 'fixed');
    const submitted = (await f.action('submit', { attemptId: first.attemptId, headSha, summary: 'Fix', risks: [] }, f.first)).data;
    for (const r of submitted.reviewers) f.deliver(r.delivery.id);
    const vote = { attemptId: first.attemptId, headSha, decision: 'approved', summary: 'OK' };
    const firstVerdict = await f.action('review', vote, submitted.reviewers[0]!.member.paneId);
    expect(firstVerdict.data.accepted).toBe(false);
    expect(f.store.getTask(first.taskId)!.status).toBe('review');
    expect(f.store.listAlerts(f.ws.id).some(a => a.kind === 'merge_ready')).toBe(false);
    expect((await f.action('review', vote, submitted.reviewers[1]!.member.paneId)).data.accepted).toBe(true);
  });
});

it('previews real input blobs, refuses uncommitted controls and defers a control produced by an earlier step', async () => {
  const f = await setup(false, "throw new Error('A preview must never run this script')");
  const path = API_ROUTES.intake(f.ws.id);
  const preview = (document: unknown) => f.call<{ controls: unknown[] }>(path, { document, stage: 'preview' });
  const measure = vi.spyOn(f.daemon.gitManager, 'measureOrderBaseline');
  const blob = git(f.repo, 'rev-parse', 'HEAD:measure.cjs');
  expect((await preview(f.order)).data).toMatchObject({
    stage: 'preview', controls: [{ orderId: f.order.externalId, criterionId: 'a', path: 'measure.cjs', blob }],
  });
  writeFileSync(join(f.repo, 'new.cjs'), 'not committed');
  const future = structuredClone(f.order);
  future.acceptance[0]!.metric!.testFiles = ['new.cjs'];
  expect((await preview(future)).data).toMatchObject({
    error: { code: 'ORDER_TEST_MISSING', details: { orderId: f.order.externalId, criterionId: 'a', path: 'new.cjs' } },
  });
  const { schema: _, executor, baseSha, ...item } = future;
  const plan = { schema: '24hours.plan.v1', executor, externalId: 'plan', goal: 'Test before repair', baseSha,
    steps: [{ ...item, externalId: 'prepare', allowedPaths: ['new.cjs'], dependsOn: [], acceptance: f.order.acceptance },
      { ...item, dependsOn: ['prepare'] }] };
  const planned = await preview(plan);
  expect(planned.status).toBe(200);
  expect(planned.data).toMatchObject({ controls: [{ orderId: 'prepare', blob }, { orderId: item.externalId, path: 'new.cjs' }] });
  expect(planned.data.controls[1]).not.toHaveProperty('blob');
  expect(measure).not.toHaveBeenCalled();
  expect(f.store.listPlans(f.ws.id)).toHaveLength(0);
  expect(f.store.listTasks(f.ws.id)).toHaveLength(0);
  expect(f.store.countHandoffs(f.ws.id)).toBe(0);
});

it.each(['single', 'plan'])('returns the same %s intake when the matching operation completes during its preview', async kind => {
  const f = await setupPlan();
  const path = API_ROUTES.intake(f.ws.id);
  const document = kind === 'plan' ? f.plan : f.order;
  const preview = (await f.call<{ stamp: string }>(path, { document, stage: 'preview' })).data;
  const confirm = () => f.call<{ taskId: string }>(path, { document, stage: 'confirm', stamp: preview.stamp });
  const [first, second] = await finishSecondRequestFirst(f.daemon, confirm);
  expect(first).toMatchObject({ status: 201, data: { stage: 'imported', taskId: expect.any(String) } });
  expect(second).toMatchObject({ status: 200, data: { stage: 'existing', taskId: first.data.taskId } });
  expect(f.store.countHandoffs(f.ws.id)).toBe(1);
});

it.each(['single', 'plan'])('does not dispatch a confirmed waiting %s when a previous task ends during creation', async kind => {
  const f = await setupPlan();
  const path = API_ROUTES.intake(f.ws.id);
  const document = kind === 'plan' ? f.plan : f.order;
  const busy = f.store.createTask(f.ws.id, { title: 'Earlier work', status: 'active' })!;
  const preview = (await f.call<{ stamp: string; waiting: boolean }>(path, { document, stage: 'preview' })).data;
  expect(preview.waiting).toBe(true);
  const create = f.store.createOrder.bind(f.store);
  vi.spyOn(f.store, 'createOrder').mockImplementationOnce(input => {
    const order = create(input);
    f.store.updateTask(f.ws.id, busy.id, { status: 'done' });
    return order;
  });
  const result = await f.call(path, { document, stage: 'confirm', stamp: preview.stamp });
  expect(result.status).toBe(201);
  expect(await f.show()).toMatchObject({ status: 'waiting', actions: ['start'], blockers: [] });
  expect(f.store.countHandoffs(f.ws.id)).toBe(0);
});

it('previews studio documents without mutation and rejects team drift, edited payloads and duplicate intake', async () => {
  const f = await setup();
  const path = API_ROUTES.intake(f.ws.id);
  const proposal = { document: f.order, stage: 'preview' };
  const read = async () => (await f.call<{ stamp: string }>(path, proposal)).data;
  const first = await read();
  expect(first).toMatchObject({ stage: 'preview', targetBranch: 'main', stamp: expect.any(String) });
  expect(f.store.listTasks(f.ws.id)).toHaveLength(0);
  expect(f.store.listOrders(f.ws.id)).toHaveLength(0);
  expect(f.store.countHandoffs(f.ws.id, {})).toBe(0);
  const confirm = { ...proposal, stage: 'confirm', stamp: first.stamp };
  expect((await f.call(path, confirm, f.first)).status).toBe(403);
  expect((await f.call(path, { ...confirm, document: { ...f.order, goal: 'Altered' } })).status).toBe(409);
  f.store.updatePane(f.ws.id, f.first, { model: 'new-model', env: { API: 'never-leak-this-value' } });
  expect((await f.call(path, confirm)).status).toBe(409);
  expect(f.store.listTasks(f.ws.id)).toHaveLength(0);
  const current = await read();
  expect(JSON.stringify(current)).not.toContain('never-leak-this-value');
  expect((await f.call(path, { ...confirm, stamp: current.stamp })).status).toBe(201);
  expect(await read()).toMatchObject({ stage: 'existing' });
  expect((await f.call(path, confirm)).data).toMatchObject({ stage: 'existing' });
  expect(f.store.listTasks(f.ws.id)).toHaveLength(1);
  expect(f.store.countHandoffs(f.ws.id, {})).toBe(1);
});

it('distinguishes an unconfirmed write, a repeated start across a window boundary and a missing merge proof', async () => {
  const f = await setup();
  const item = (await f.intake()).data;
  const order = f.store.getOrder(item.externalId)!;
  const id = item.delivery.id!;
  f.store.markHandoffWriting(id, true, true);
  expect(f.store.deliveryAudit(f.ws.id, 24)).toMatchObject({ uncertainWrites: 1, repeatedWrites: 0 });
  const prior = new Date(Date.now() - 25 * 3600_000).toISOString();
  f.daemon.database.db.prepare("UPDATE delivery_facts SET recorded_at = ? WHERE event = 'assignment_write'").run(prior);
  f.store.markHandoffWriting(id, true, true);
  f.store.recoverInterruptedHandoffs();
  f.store.recordDeliveryFact(order, { event: 'merged' });
  const day = f.store.deliveryAudit(f.ws.id, 24);
  expect(day).toMatchObject({ counts: { assignment_write: 1, merged: 1 }, uncertainWrites: 1,
    repeatedWrites: 1, matched: 0, mismatched: 0, unknownProof: 1 });
  expect(f.store.deliveryAudit(f.ws.id, 168)).toMatchObject({ counts: { assignment_write: 2 }, repeatedWrites: 1 });
  for (let i = 0; i < 90; i++) f.store.recordDeliveryFact(order, { event: 'repair' });
  const longer = f.store.deliveryAudit(f.ws.id, 24);
  expect(longer.counts.repair).toBe(90);
  expect(longer.entries).toHaveLength(80);
  expect(longer.truncated).toBe(true);
  expect(longer.issueCount).toBe(2); // the same write is both repeated and unconfirmed
  const base = API_ROUTES.deliveryAudit(f.ws.id) + '?hours=24';
  const filtered = (await f.call<DeliveryAudit>(base + '&issues=true')).data;
  expect(filtered).toMatchObject({ issuesOnly: true, truncated: false, issueCount: 2, counts: longer.counts,
    entries: [{ event: 'merged' }, { event: 'assignment_write', repeatedWrite: true, uncertainWrite: true }] });
  f.store.recordDeliveryFact(order, { event: 'no_progress' });
  f.daemon.database.db.prepare('UPDATE delivery_facts SET recorded_at = ? WHERE event = ?')
    .run(new Date(Date.parse(longer.windowStart) + 3600000).toISOString(), 'no_progress');
  const next = (await f.call<DeliveryAudit>(base + '&cursor=' + longer.nextCursor)).data;
  expect(next).toMatchObject({ truncated: false, windowEnd: longer.windowEnd, counts: longer.counts });
  expect(next.entries).toHaveLength(13);
  expect(next.entries.some(e => e.event === 'no_progress')).toBe(false);
  for (const path of [base + '&issues=true&cursor=', API_ROUTES.deliveryAudit(f.ws.id) + '?hours=168&cursor=']) {
    expect((await f.call(path + longer.nextCursor)).status).toBe(400);
  }
  const other = f.store.createWorkspace({ name: 'Other', repoPath: f.repo, panes: [] })!;
  expect((await f.call(API_ROUTES.deliveryAudit(other.id) + '?cursor=' + longer.nextCursor)).status).toBe(400);
  expect((await f.call(base + '&cursor=wrong')).status).toBe(400);
  expect((await f.call(base + '&issues=false')).status).toBe(400);
  expect((await f.call(base + '&hours=24')).status).toBe(400);
  f.daemon.database.db.prepare("UPDATE delivery_facts SET recorded_at = ? WHERE event = 'no_progress'").run(prior);
  for (let i = 0; i < 81; i++) f.store.recordDeliveryFact(order, { event: 'no_progress', headSha: i.toString(16).padStart(40, '0') });
  const firstPage = (await f.call<DeliveryAudit>(base + '&issues=true')).data;
  expect(firstPage).toMatchObject({ issueCount: 83, truncated: true, issuesOnly: true });
  expect(firstPage.entries).toHaveLength(80);
  const last = (await f.call<DeliveryAudit>(base + '&issues=true&cursor=' + firstPage.nextCursor)).data;
  expect(last.nextCursor).toBeUndefined();
  expect(last).toMatchObject({ issueCount: 83, truncated: false, windowEnd: firstPage.windowEnd });
  expect(last.entries).toHaveLength(3);
  expect(new Set([...firstPage.entries, ...last.entries].filter(e => e.event === 'no_progress').map(e => e.headSha)).size).toBe(81);
  f.deliver(id);
  const settled = (await f.call<DeliveryAudit>(base + '&issues=true&cursor=' + firstPage.nextCursor)).data;
  expect(settled.windowEnd).toBe(firstPage.windowEnd);
  expect(settled.uncertainWrites).toBe(0);
  expect(settled.repeatedWrites).toBe(1);
  f.daemon.orchestrator.deleteTask(f.store.getTask(item.taskId)!);
  const deleted = (await f.call<DeliveryAudit>(base + '&issues=true')).data;
  expect(deleted.entries.every(e => e.taskRemoved)).toBe(true);
});

it('requires the inspected HEAD when superseding incomplete approvals and rejects every late vote', async () => {
  const f = await setup(true);
  const original = (await f.intake()).data;
  const checkout = await f.receive(original);
  const headSha = commit(checkout, 'fixed');
  const { attemptId } = original;
  const submitted = (await f.action('submit', { attemptId, headSha, risks: [], summary: 'First version' }, f.first)).data;
  const [first, other] = submitted.reviewers;
  f.deliver(first!.delivery.id);
  const vote = { attemptId, headSha, summary: 'Looks good', decision: 'approved' };
  await f.action('review', vote, first!.member.paneId);
  const next = commit(checkout, 'fixed again');
  expect((await f.show()).actions).toEqual([]);
  f.deliver(other!.delivery.id);
  expect((await f.show()).actions).toEqual(['retry']);
  const repair = { attemptId, reason: 'Check the additional change' };
  expect((await f.action('retry', repair)).data.error?.code).toBe('ORDER_HEAD_CHANGED');
  const third = commit(checkout, 'fixed again and again');
  expect((await f.action('retry', { ...repair, expectedHeadSha: next })).status).toBe(409);
  const fresh = (await f.action('retry', { ...repair, expectedHeadSha: third })).data;
  expect(fresh).toMatchObject({ attempt: 2, accepted: false, history: [{ outcome: 'ORDER_HEAD_CHANGED' }] });
  expect((await f.action('review', vote, other!.member.paneId)).data.error?.code).toBe('ORDER_ATTEMPT_CHANGED');
  expect(f.store.getTask(original.taskId)?.reviewedSha).toBeUndefined();
  expect(f.store.countHandoffs(f.ws.id, { taskId: original.taskId })).toBe(4);
});

it('uses a durable rejection after interruption between verdict and order phase updates', async () => {
  const f = await setup(true);
  const first = (await f.intake()).data;
  const checkout = await f.receive(first);
  const headSha = commit(checkout, 'fixed');
  const request = { attemptId: first.attemptId, headSha, summary: 'Submitted' };
  const submitted = (await f.action('submit', { ...request, risks: [] }, f.first)).data;
  for (const r of submitted.reviewers) f.deliver(r.delivery.id);
  const [a, b] = f.order.reviewerPaneIds;
  const before = f.store.getOrder(f.order.externalId)!;
  await f.action('review', { ...request, summary: 'Reproducible layout issue', decision: 'changes_requested' }, a);
  // Simulate a restart with the last persisted order state and the already committed verdict.
  f.daemon.database.db.prepare('UPDATE work_orders SET revision = ?, record_json = ? WHERE external_id = ?')
    .run(before.revision, JSON.stringify(before), f.order.externalId);
  expect(await f.show()).toMatchObject({ accepted: false, status: 'rework', actions: ['retry'] });
  expect((await f.action('review', { ...request, decision: 'approved' }, b)).data.error?.code).toBe('ORDER_REVIEW_CLOSED');
  expect((await f.action('retry', { attemptId: first.attemptId, reason: 'Fix the layout' })).data)
    .toMatchObject({ attempt: 2, history: [{ outcome: 'ORDER_CHANGES_REQUESTED' }] });
});

it('keeps paths relative to the actual repository and refuses a read-only developer before creating a task', async () => {
  const f = await setup();
  const nested = join(f.repo, 'apps', 'desktop');
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, 'text.txt'), 'different');
  git(f.repo, 'add', '--', 'apps/desktop/text.txt');
  git(f.repo, 'commit', '-m', 'nested package');
  const workspace = f.store.createWorkspace({ name: 'Desktop', repoPath: nested, panes: [], worktreeEnabled: true });
  const home = await f.call<DeliveryOverview>(API_ROUTES.delivery(workspace.id));
  expect(home.data.repositoryPrefix).toBe('apps/desktop/');
  f.store.updatePane(f.ws.id, f.first, { permissionScope: 'read-only' });
  expect((await f.intake({ ...f.order, baseSha: git(f.repo, 'rev-parse', 'HEAD') })).status).toBe(400);
  expect(f.store.listTasks(f.ws.id)).toHaveLength(0);
});

describe('explicit owner decisions at the order limit', () => {
  async function limit() {
    const f = await setup();
    f.store.updateWorkspace(f.ws.id, { maxReviewRounds: 1 });
    const receipt = (await f.intake()).data;
    const checkout = await f.receive(receipt);
    const headSha = commit(checkout, 'fixed');
    const { attemptId } = receipt;
    const submitted = (await f.action('submit', { attemptId, headSha, risks: [], summary: 'Candidate' }, f.first)).data;
    f.deliver(submitted.reviewers[0]!.delivery.id);
    const held = (await f.action('review', { attemptId, headSha, decision: 'changes_requested', summary: 'Incomplete' }, f.reviewer)).data;
    expect(held).toMatchObject({ accepted: false, status: 'blocked', next: 'decide_rework', actions: [], humanActions: ['authorize_once', 'archive'] });
    const request = { attemptId, requestId: 'human_1', expectedHeadSha: headSha, reason: 'One bounded fix', confirmHumanApproval: true };
    return { ...f, receipt, checkout, headSha, request };
  }

  it('permits one inspected, explicitly authorized extra attempt with the same mandatory gates', async () => {
    const f = await limit();
    const decision = { ...f.request, decision: 'authorize_once', developerPaneId: f.second };
    expect((await f.action('retry', { attemptId: f.request.attemptId, reason: 'skip' })).data.error?.code).toBe('ORDER_LIMIT');
    expect((await f.action('resolve', decision, f.first)).status).toBe(403);
    expect((await f.action('resolve', { ...decision, confirmHumanApproval: false })).status).toBe(400);
    expect((await f.action('resolve', { ...decision, expectedHeadSha: f.order.baseSha })).status).toBe(409);
    const results = await Promise.all([f.action('resolve', decision), f.action('resolve', decision)]);
    expect(results.map(r => r.status)).toEqual([200, 200]);
    expect(results[0]!.data.attemptId).toBe(results[1]!.data.attemptId);
    const next = results[0]!.data;
    expect(next).toMatchObject({ accepted: false, attempt: 2, maxAttempts: 2, owner: { paneId: f.second },
      decisions: [{ decision: 'authorize_once', expectedHeadSha: f.headSha, reason: 'One bounded fix' }] });
    expect(f.store.getWorkspace(f.ws.id)?.maxReviewRounds).toBe(1);
    expect(f.store.deliveryAudit(f.ws.id, 24).counts.manual_repair).toBe(1);
    expect(f.store.countHandoffs(f.ws.id, { taskId: next.taskId })).toBe(3);
    expect((await f.action('resolve', { ...decision, reason: 'Changed' })).status).toBe(409);
    await f.receive(next);
    const headSha = commit(f.checkout, 'fixed with coverage');
    const submitted = (await f.action('submit', { attemptId: next.attemptId, headSha, risks: [], summary: 'Repaired' }, f.second)).data;
    expect(submitted).toMatchObject({ accepted: false, status: 'review', verification: { passed: true }, reviewers: [{ delivery: { status: 'queued' } }] });
    f.deliver(submitted.reviewers[0]!.delivery.id);
    const rejected = await f.action('review', { attemptId: next.attemptId, headSha, decision: 'changes_requested', summary: 'Still incomplete' }, f.reviewer);
    expect(rejected.data.humanActions).toEqual(['archive']);
    expect((await f.action('resolve', { ...decision, attemptId: next.attemptId, expectedHeadSha: headSha, requestId: 'extra' })).status).toBe(409);
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(f.order.baseSha);
  });

  it('keeps unconsumed human notes and the checkout intact, archiving only on an explicit decision', async () => {
    const f = await limit();
    const decision = { ...f.request, decision: 'archive' };
    const note = await f.daemon.orchestrator.sendToPane(f.ws.id, f.first, {
      kind: 'human_note', taskId: f.receipt.taskId, queueIfStopped: true, text: 'Extra context still queued',
    });
    expect(note.deliveryStatus).toBe('queued');
    expect((await f.show()).humanActions).toEqual([]);
    expect((await f.action('resolve', decision)).status).toBe(409);
    f.daemon.ptyManager.withdrawQueuedHandoff(f.ws.id, f.first, note.id);
    const archived = await f.action('resolve', decision);
    expect(archived.data).toMatchObject({ status: 'retired', accepted: false, merged: false, actions: [], decisions: [{ decision: 'archive' }] });
    expect((await f.action('resolve', decision)).status).toBe(200);
    expect(f.store.deliveryAudit(f.ws.id, 24).counts.manual_archive).toBe(1);
    expect(f.store.getTask(f.receipt.taskId)?.archived).toBe(true);
    expect(git(f.checkout, 'rev-parse', 'HEAD')).toBe(f.headSha);
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(f.order.baseSha);
  });
});
