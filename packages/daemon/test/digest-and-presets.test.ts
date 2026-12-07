import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  PATROL_STARTER_PRESETS,
  validateCreatePatrolRequest,
  validateDigestSinceHours,
  type SendWorkspaceDigestResponse,
  type WorkspaceDigestResponse,
} from '@24hours/shared';
import { openDaemonDatabase } from '../src/db.js';
import { buildWorkspaceDigest } from '../src/digest.js';
import { startDaemonServer, type DaemonServerHandle } from '../src/server.js';
import { DaemonStore } from '../src/store.js';
import { WebhookNotifier, computeWebhookSignature } from '../src/webhookNotifier.js';

const tempDirs: string[] = [];
const handles: DaemonServerHandle[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('0-Token open-source patrol presets', () => {
  it('includes GitHub Issue Label Poll and CI / Regression Failure Watch presets passing patrol validation', () => {
    const issuePreset = PATROL_STARTER_PRESETS.find((p) => p.id === 'github-issue-label-poll');
    expect(issuePreset).toBeDefined();
    expect(issuePreset?.kind).toBe('issue_poll');
    expect(issuePreset?.command).toContain(
      'gh issue list --label agent-ready --state open --json number,title,url,updatedAt',
    );
    expect(issuePreset?.command).toContain('if length == 0 then empty else . end');
    expect(issuePreset?.createTaskOnTrigger).toBe(true);
    expect(issuePreset?.wakePaneOnTrigger).toBe(true);

    const ciPreset = PATROL_STARTER_PRESETS.find((p) => p.id === 'ci-failure-watch');
    expect(ciPreset).toBeDefined();
    expect(ciPreset?.kind).toBe('command');
    expect(ciPreset?.command).toContain(
      'gh run list --status failure --limit 5 --json databaseId,workflowName,headBranch,displayTitle,url,createdAt',
    );
    expect(ciPreset?.command).toContain('if length == 0 then empty else . end');
    expect(ciPreset?.createTaskOnTrigger).toBe(true);
    expect(ciPreset?.wakePaneOnTrigger).toBe(true);

    for (const preset of PATROL_STARTER_PRESETS) {
      const check = validateCreatePatrolRequest({
        name: preset.name,
        kind: preset.kind,
        intervalSeconds: preset.intervalSeconds,
        command: preset.command,
        url: preset.url,
        createTaskOnTrigger: preset.createTaskOnTrigger,
        wakePaneOnTrigger: preset.wakePaneOnTrigger,
        promptTemplate: preset.promptTemplate,
      });
      expect(check.ok, check.ok ? '' : `${preset.id}: ${check.errors.join('; ')}`).toBe(true);
    }
  });
});

describe('buildWorkspaceDigest time-window aggregation and empty boundaries', () => {
  it('validates sinceHours bounds strictly', () => {
    expect(validateDigestSinceHours(undefined)).toEqual({ ok: true, data: 12 });
    expect(validateDigestSinceHours('24')).toEqual({ ok: true, data: 24 });
    expect(validateDigestSinceHours('0.5')).toEqual({ ok: true, data: 0.5 });
    for (const invalid of ['', '0', '-4', 'abc', '12h', '721', 0, -1, Number.NaN, 1000]) {
      expect(validateDigestSinceHours(invalid).ok, `Expected invalid: ${String(invalid)}`).toBe(
        false,
      );
    }
  });

  it('produces clean zero-state summary for an empty workspace', () => {
    const db = openDaemonDatabase(':memory:');
    const store = new DaemonStore(db);
    try {
      const ws = store.createWorkspace({ name: 'Empty Repo', repoPath: createTempDir('24h-dig-empty-') });
      const nowMs = Date.parse('2026-12-07T08:00:00.000Z');
      const digest = buildWorkspaceDigest(store, ws.id, { sinceHours: 12, nowMs });

      expect(digest).toBeDefined();
      expect(digest!.mergedCount).toBe(0);
      expect(digest!.readyCount).toBe(0);
      expect(digest!.reviews).toEqual({
        changesRequestedCount: 0,
        reworkRounds: 0,
        approvedCount: 0,
        escalatedCount: 0,
        affectedTaskCount: 0,
        reviewFeedbackHandoffCount: 0,
      });
      expect(digest!.patrols).toEqual({
        totalRuns: 0,
        quietRuns: 0,
        dedupedRuns: 0,
        skippedRuns: 0,
        zeroTokenSkippedRuns: 0,
        triggeredRuns: 0,
        errorRuns: 0,
        wakeCount: 0,
        quietRatePct: null,
      });
      expect(digest!.unacknowledgedAlertCount).toBe(0);
      expect(digest!.enabledWebhookCount).toBe(0);
      expect(digest!.markdown).toContain('# 24hours Morning Digest — Empty Repo (last 12h)');
      expect(digest!.markdown).toContain('_None in this window._');
      expect(digest!.markdown).toContain('_No tasks awaiting local merge._');
      expect(digest!.markdown).toContain('_No unacknowledged alerts._');
    } finally {
      db.close();
    }
  });

  it('accurately filters merged tasks, review reworks, ready queue, 0-token patrols, and alerts by time window', () => {
    const db = openDaemonDatabase(':memory:');
    const store = new DaemonStore(db);
    try {
      const ws = store.createWorkspace({ name: 'Overnight Squad', repoPath: createTempDir('24h-dig-pop-') });
      const nowMs = Date.parse('2026-12-07T08:00:00.000Z');
      const inWindowIso = '2026-12-07T02:00:00.000Z';
      const inWindowIso2 = '2026-12-07T04:30:00.000Z';
      const oldIso = '2026-12-05T10:00:00.000Z';

      // Task 1: Merged inside window (with 2 dual-review changes_requested verdicts in round 1 + 1 approved in round 2)
      const mergedIn = store.createTask(ws.id, {
        title: 'Add Morning Digest',
        conclusion: 'Digest API & CLI landed',
      });
      store.updateTask(ws.id, mergedIn.id, {
        status: 'done',
        mergedSha: '1111111122222222333333334444444455555555',
        reviewRound: 2,
        reviewVerdicts: [
          {
            round: 1,
            decision: 'changes_requested',
            reviewerPaneId: 'rev-a',
            summary: 'Fix boundary',
            createdAt: inWindowIso,
          },
          {
            round: 1,
            decision: 'changes_requested',
            reviewerPaneId: 'rev-b',
            summary: 'Add SSRF test',
            createdAt: inWindowIso,
          },
          {
            round: 2,
            decision: 'approved',
            reviewerPaneId: 'rev-a',
            summary: 'Looks good',
            createdAt: inWindowIso2,
          },
          {
            round: 1,
            decision: 'changes_requested',
            reviewerPaneId: 'rev-old',
            summary: 'Outside window verdict',
            createdAt: oldIso,
          },
        ],
      });
      db.db
        .prepare(
          `INSERT INTO task_events (id, task_id, workspace_id, type, actor, summary, payload_json, created_at)
           VALUES (?, ?, ?, 'merged', 'Advisor', 'Merged in window', ?, ?)`,
        )
        .run('ev-m-in', mergedIn.id, ws.id, JSON.stringify({ mergedSha: '1111111122222222' }), inWindowIso2);

      // Task 2: Merged OUTSIDE window (even though updated_at is now, its 'merged' event is old -> MUST NOT count)
      const mergedOld = store.createTask(ws.id, { title: 'Ancient Merged Task' });
      store.updateTask(ws.id, mergedOld.id, {
        status: 'done',
        archived: true,
        mergedSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      });
      db.db
        .prepare(
          `INSERT INTO task_events (id, task_id, workspace_id, type, actor, summary, payload_json, created_at)
           VALUES (?, ?, ?, 'merged', 'human', 'Merged days ago', ?, ?)`,
        )
        .run('ev-m-old', mergedOld.id, ws.id, JSON.stringify({ mergedSha: 'aaaaaaaaaaaaaaaa' }), oldIso);

      // Task 3: Current Ready for Merge Gate (non-archived)
      const readyTask = store.createTask(ws.id, { title: 'Harden webhook retries' });
      store.updateTask(ws.id, readyTask.id, {
        status: 'ready',
        branchName: '24h/harden-webhook',
        reviewedSha: 'abcdef1234567890abcdef1234567890abcdef12',
        reviewRound: 1,
      });

      // Task 4: Archived ready task (should NOT appear in current pending Merge Gate list)
      const archivedReady = store.createTask(ws.id, { title: 'Archived Ready' });
      store.updateTask(ws.id, archivedReady.id, { status: 'ready', archived: true });

      // Handoff of kind review_feedback inside window + one outside window
      const paneId = ws.panes[0]!.id;
      db.db
        .prepare(
          `INSERT INTO handoffs (id, workspace_id, task_id, to_pane_id, to_role, kind, message, created_at)
           VALUES (?, ?, ?, ?, 'dev', 'review_feedback', 'Fix edge case', ?)`,
        )
        .run('hof-in', ws.id, mergedIn.id, paneId, inWindowIso);
      db.db
        .prepare(
          `INSERT INTO handoffs (id, workspace_id, task_id, to_pane_id, to_role, kind, message, created_at)
           VALUES (?, ?, ?, ?, 'dev', 'review_feedback', 'Old feedback', ?)`,
        )
        .run('hof-old', ws.id, mergedOld.id, paneId, oldIso);

      // Patrol runs: 1 empty quiet, 1 deduped quiet (with hash), 1 skipped, 1 triggered with wake, 1 old run outside window
      const patrol = store.createPatrol(ws.id, {
        name: 'GitHub Issue Label Poll',
        kind: 'issue_poll',
        intervalSeconds: 300,
        command: 'echo ok',
      });
      store.addPatrolRun({
        patrolId: patrol.id,
        workspaceId: ws.id,
        outcome: 'quiet',
        durationMs: 25,
        startedAt: inWindowIso,
        finishedAt: inWindowIso,
      });
      store.addPatrolRun({
        patrolId: patrol.id,
        workspaceId: ws.id,
        outcome: 'quiet',
        outputHash: 'sha256-same-hash',
        outputSnippet: 'same',
        durationMs: 30,
        startedAt: inWindowIso,
        finishedAt: inWindowIso,
      });
      store.addPatrolRun({
        patrolId: patrol.id,
        workspaceId: ws.id,
        outcome: 'skipped',
        durationMs: 0,
        startedAt: inWindowIso,
        finishedAt: inWindowIso,
      });
      store.addPatrolRun({
        patrolId: patrol.id,
        workspaceId: ws.id,
        outcome: 'triggered',
        outputHash: 'sha256-new-hash',
        outputSnippet: '#42 Bug',
        durationMs: 40,
        triggeredHandoffId: 'hof-wake-1',
        startedAt: inWindowIso2,
        finishedAt: inWindowIso2,
      });
      store.addPatrolRun({
        patrolId: patrol.id,
        workspaceId: ws.id,
        outcome: 'triggered',
        outputHash: 'sha256-old',
        durationMs: 40,
        triggeredHandoffId: 'hof-wake-old',
        startedAt: oldIso,
        finishedAt: oldIso,
      });

      // Alerts: 1 unacknowledged + 1 acknowledged
      store.createAlert({
        workspaceId: ws.id,
        kind: 'merge_ready',
        severity: 'info',
        title: 'Ready to merge: Harden webhook retries',
        message: 'Approved at abcdef12',
        taskId: readyTask.id,
      });
      const acked = store.createAlert({
        workspaceId: ws.id,
        kind: 'patrol_triggered',
        severity: 'warning',
        title: 'Old alert',
        message: 'Resolved',
      });
      store.acknowledgeAlert(ws.id, acked.id);

      const digest = buildWorkspaceDigest(store, ws.id, { sinceHours: 12, nowMs })!;
      expect(digest.mergedCount).toBe(1);
      expect(digest.mergedTasks[0]).toMatchObject({
        id: mergedIn.id,
        title: 'Add Morning Digest',
        mergedSha: '1111111122222222333333334444444455555555',
      });
      expect(digest.readyCount).toBe(1);
      expect(digest.readyTasks[0]).toMatchObject({
        id: readyTask.id,
        title: 'Harden webhook retries',
        branchName: '24h/harden-webhook',
      });
      expect(digest.reviews).toEqual({
        changesRequestedCount: 2,
        reworkRounds: 1,
        approvedCount: 1,
        escalatedCount: 0,
        affectedTaskCount: 1,
        reviewFeedbackHandoffCount: 1,
      });
      expect(digest.patrols).toEqual({
        totalRuns: 4,
        quietRuns: 2,
        dedupedRuns: 1,
        skippedRuns: 1,
        zeroTokenSkippedRuns: 3,
        triggeredRuns: 1,
        errorRuns: 0,
        wakeCount: 1,
        quietRatePct: 66.7,
      });
      expect(digest.unacknowledgedAlertCount).toBe(1);
      expect(digest.unacknowledgedAlerts[0]?.title).toBe('Ready to merge: Harden webhook retries');
      expect(digest.markdown).toContain('Add Morning Digest');
      expect(digest.markdown).not.toContain('Ancient Merged Task');
      expect(digest.markdown).toContain('Harden webhook retries');
      expect(digest.markdown).not.toContain('Archived Ready');
    } finally {
      db.close();
    }
  });
});

describe('Daemon HTTP digest endpoints & WebhookNotifier.sendDigest (loopback only)', () => {
  it('serves GET /digest, rejects invalid sinceHours, and pushes signed digest via POST /digest/send with SSRF guard intact', async () => {
    const received: Array<{ headers: IncomingMessage['headers']; body: string }> = [];
    const receiver = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', () => resolve()));
    const receiverAddr = receiver.address() as { port: number };
    const webhookUrl = `http://127.0.0.1:${receiverAddr.port}/digest-hook`;

    try {
      const dataDir = createTempDir('24h-dig-data-');
      const repoDir = createTempDir('24h-dig-repo-');
      const daemon = await startDaemonServer({
        port: 0,
        dbPath: ':memory:',
        dataDir,
        schedulerEnabled: false,
      });
      handles.push(daemon);

      const ws = daemon.store.createWorkspace({ name: 'DigestAPI', repoPath: repoDir });

      // 1. Default GET /digest -> 12h
      const defaultRes = await fetch(`${daemon.url}${API_ROUTES.workspaceDigest(ws.id)}`);
      expect(defaultRes.status).toBe(200);
      const defaultJson = (await defaultRes.json()) as WorkspaceDigestResponse;
      expect(defaultJson.digest.sinceHours).toBe(12);
      expect(defaultJson.digest.workspaceName).toBe('DigestAPI');
      expect(defaultJson.digest.enabledWebhookCount).toBe(0);

      // 2. Invalid sinceHours -> 400 VALIDATION_ERROR
      for (const bad of ['0', '-5', 'abc', '999', '']) {
        const badRes = await fetch(
          `${daemon.url}${API_ROUTES.workspaceDigest(ws.id)}?sinceHours=${encodeURIComponent(bad)}`,
        );
        expect(badRes.status).toBe(400);
        const errBody = (await badRes.json()) as { error: { code: string } };
        expect(errBody.error.code).toBe('VALIDATION_ERROR');
      }

      // 3. POST /digest/send with no enabled webhooks -> 400 NO_ENABLED_WEBHOOKS
      const noHookRes = await fetch(`${daemon.url}${API_ROUTES.workspaceDigestSend(ws.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sinceHours: 24 }),
      });
      expect(noHookRes.status).toBe(400);
      expect(((await noHookRes.json()) as { error: { code: string } }).error.code).toBe(
        'NO_ENABLED_WEBHOOKS',
      );

      // 4. Add one allowed signed loopback webhook + one disabled webhook
      const secret = 'digest-signing-secret-123';
      const enabledHook = daemon.store.createWebhookTarget({
        name: 'Morning Slack Proxy',
        url: webhookUrl,
        template: 'generic',
        enabled: true,
        workspaceId: ws.id,
        allowPrivateHost: true,
        secret,
      });
      daemon.store.createWebhookTarget({
        name: 'Disabled Hook',
        url: webhookUrl,
        template: 'generic',
        enabled: false,
        workspaceId: ws.id,
        allowPrivateHost: true,
      });

      const sendRes = await fetch(`${daemon.url}${API_ROUTES.workspaceDigestSend(ws.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sinceHours: 6 }),
      });
      expect(sendRes.status).toBe(200);
      const sent = (await sendRes.json()) as SendWorkspaceDigestResponse;
      expect(sent.ok).toBe(true);
      expect(sent.attempted).toBe(1);
      expect(sent.succeeded).toBe(1);
      expect(sent.failed).toBe(0);
      expect(sent.digest.sinceHours).toBe(6);
      expect(sent.digest.enabledWebhookCount).toBe(1);
      expect(sent.deliveries[0]).toMatchObject({
        webhookId: enabledHook.id,
        ok: true,
        statusCode: 200,
      });

      expect(received).toHaveLength(1);
      const req0 = received[0]!;
      expect(req0.headers['x-24hours-event']).toBe('digest.sent');
      const ts = String(req0.headers['x-24hours-timestamp']);
      expect(req0.headers['x-24hours-signature-256']).toBe(
        computeWebhookSignature(secret, ts, req0.body),
      );
      const parsedBody = JSON.parse(req0.body) as { event: string; digest: { sinceHours: number } };
      expect(parsedBody.event).toBe('digest.sent');
      expect(parsedBody.digest.sinceHours).toBe(6);

      // 5. SSRF protection remains enforced both at creation and during DNS resolution in sendDigest
      expect(() =>
        daemon.store.createWebhookTarget({
          name: 'Blocked Direct Loopback',
          url: 'http://127.0.0.1:9/blocked',
          template: 'generic',
          enabled: true,
          workspaceId: ws.id,
          allowPrivateHost: false,
        }),
      ).toThrow(/loopback|private/i);

      const rebindHook = daemon.store.createWebhookTarget({
        name: 'DNS Rebind Hook',
        url: 'https://rebind.example.test/digest-hook',
        template: 'generic',
        enabled: true,
        workspaceId: ws.id,
        allowPrivateHost: false,
      });
      const guardedNotifier = new WebhookNotifier({
        store: daemon.store,
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      });
      try {
        const ssrfSent = await guardedNotifier.sendDigest(ws.id, sent.digest, {
          webhookIds: [rebindHook.id],
        });
        expect(ssrfSent.ok).toBe(false);
        expect(ssrfSent.failed).toBe(1);
        expect(ssrfSent.deliveries[0]?.ok).toBe(false);
        expect(ssrfSent.deliveries[0]?.error).toMatch(/private|loopback|local/i);
      } finally {
        guardedNotifier.stop();
      }
    } finally {
      await new Promise<void>((resolve) => receiver.close(() => resolve()));
    }
  });
});
