import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { API_ROUTES, ORDER_SCHEMA, type OrderReceipt, type WorkOrder } from '@24hours/shared';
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

async function setup(dual = false) {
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
  const baseSha = commit(repo, 'initial');
  const { store, ptyManager } = daemon;
  const ws = store.createWorkspace({
    name: 'Orders', repoPath: repo, worktreeBaseDir: join(root, 'trees'), panes: [], worktreeEnabled: true, defaultBranch: 'main',
    mergeAuthority: 'human', reviewMode: dual ? 'dual_consensus' : 'single', maxReviewRounds: 3,
    verifyCommands: [{ id: 'fixed', name: 'Regression', command: 'git grep -q fixed -- text.txt' }],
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
  const path = API_ROUTES.order(ws.id, order.externalId);
  async function call(url: string, body?: unknown, actor?: string, method = body ? 'POST' : 'GET') {
    const response = await fetch(daemon.url + url, {
      method, headers: { 'Content-Type': 'application/json', ...(actor ? {
        'X-Pane-Id': actor, 'X-Hook-Token': ptyManager.getPaneHookToken(actor) ?? 'invalid',
      } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() as OrderReceipt & { error?: { code: string } } };
  }
  const intake = (body: unknown = order) => call(API_ROUTES.orders(ws.id), body);
  const action = (name: string, body: unknown, actor?: string) => call(path + '/' + name, body, actor);
  const show = async () => (await call(path)).data;
  // Simulate the final transport transition only. Git, SQLite, queue, server and checks are real.
  const deliver = (id?: string) => {
    expect(id).toBeTruthy();
    store.updateHandoff(id!, { deliveryStatus: 'delivered', deliveredAt: new Date().toISOString() });
  };
  const receive = async (receipt: OrderReceipt) => {
    expect(receipt, JSON.stringify(receipt.error)).toHaveProperty('delivery');
    deliver(receipt.delivery.id);
    const result = await action('ack', { attemptId: receipt.attemptId }, receipt.owner.paneId);
    expect(result.data).toMatchObject({ status: 'received', accepted: false, merged: false });
    return store.getTask(receipt.taskId)!.worktreePath!;
  };
  return { daemon, repo, store, ws, order, path, first, second, reviewer, call, intake, action, show, deliver, receive };
}

describe('bounded external work orders', () => {
  it('reserves one task and assignment under races and does not mistake a delivery for execution', async () => {
    const f = await setup();
    const results = await Promise.all(Array.from({ length: 5 }, () => f.intake()));
    expect(results.map(r => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
    const receipt = await f.show();
    expect(receipt).toMatchObject({ status: 'dispatched', accepted: false, merged: false, delivery: { status: 'queued' } });
    expect(f.store.listTasks(f.ws.id)).toHaveLength(1);
    expect(f.store.countHandoffs(f.ws.id, { taskId: receipt.taskId })).toBe(1);
    expect((await f.intake({ ...f.order, goal: 'New scope' })).status).toBe(409);
    expect((await f.intake({ ...f.order, externalId: 'other', executor: 'other' })).status).toBe(400);
    const body = { attemptId: receipt.attemptId };
    expect((await f.action('ack', body, f.first)).status).toBe(409);
    f.deliver(receipt.delivery.id);
    expect(await f.show()).toMatchObject({ status: 'dispatched', next: 'await_acknowledgement', accepted: false });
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
    const advanced = commit(checkout, 'fixed version two');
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
    const submit = (attemptId: string, headSha: string) => f.action('submit', { attemptId, headSha, risks: [], summary: 'Changes' }, f.first);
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
    expect(merged).toMatchObject({
      status: 'merged', accepted: true, merged: true, candidateSha: headSha, mergeReceipt: { headSha, pushed: false },
      history: [{ outcome: 'ORDER_SCOPE' }, { outcome: 'ORDER_CHANGES_REQUESTED', reviewers: [{ summary: 'Missing edge case' }] }],
    });
    expect(f.store.listTasks(f.ws.id)).toHaveLength(1);
  });

  it('keeps a partial terminal write unknown across recovery, even after the marker is checked', async () => {
    const f = await setup();
    const receipt = (await f.intake()).data;
    const id = receipt.delivery.id!;
    f.store.markHandoffWriting(id, true, true);
    f.store.updateHandoff(id, { deliveryStatus: 'delivered', deliveredAt: new Date().toISOString() });
    expect((await f.action('ack', { attemptId: receipt.attemptId }, f.first)).status).toBe(409);
    const partial = f.store.updateHandoff(id, { deliveryStatus: 'failed', deliveryError: 'Enter interrupted' })!;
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
    expect(after.reviewers[1]).toMatchObject({ previousDeliveries: [{ id: retry.handoffId, status: 'cancelled' }] });
    expect(after.reviewers[1]?.delivery.id).not.toBe(retry.handoffId);
    expect(f.store.countHandoffs(f.ws.id, { taskId: receipt.taskId })).toBe(4);
    f.deliver(after.reviewers[1]!.delivery.id);
    expect((await f.action('review', approval, b!.member.paneId)).data.accepted).toBe(true);
  });
});
