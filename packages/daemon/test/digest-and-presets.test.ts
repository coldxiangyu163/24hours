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
import { openDaemonDatabase, runMigrations } from '../src/db.js';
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
  it('defines portable GitHub and CI presets passing patrol validation', () => {
    const githubPresets = [
      ['github-issue-label-poll', 'issue list --label agent-ready', 'number,title,url', true],
      ['github-new-issues-radar', 'issue list', 'number,title,url', false],
      ['github-new-prs-radar', 'pr list', 'number,title,isDraft,headRefOid,url', false],
      ['github-pr-review-poll', 'pr list --label agent-review', 'number,title,isDraft,headRefOid,url', true],
    ] as const;
    for (const [id, command, fields, wakes] of githubPresets) {
      const preset = PATROL_STARTER_PRESETS.find((p) => p.id === id);
      expect(preset).toMatchObject({
        kind: 'issue_poll',
        diffMode: 'new_lines',
        createTaskOnTrigger: wakes,
        wakePaneOnTrigger: wakes,
      });
      expect(preset?.command).toContain(`gh ${command} --state open --limit 100 --json ${fields} --template `);
      expect(preset?.command).toMatch(/^[^"\\$`%]+ --template "[^"\\$`%]+"$/);
      expect(preset?.command).not.toMatch(/--search\b|updatedAt|\blabels\b/);
    }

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
        diffMode: preset.diffMode,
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
    expect(validateDigestSinceHours('720')).toEqual({ ok: true, data: 720 });
    expect(validateDigestSinceHours('0.5')).toEqual({ ok: true, data: 0.5 });
    for (const invalid of ['', '0', '-4', 'abc', '12h', '721', 0, -1, Number.NaN, 1000]) {
      expect(validateDigestSinceHours(invalid).ok, `Expected invalid: ${String(invalid)}`).toBe(
        false,
      );
    }
  });

  it('backfills and tracks the latest embedded vote independently of card edits, array order and event history', () => {
    const db = openDaemonDatabase(':memory:');
    const store = new DaemonStore(db);
    try {
      const ws = store.createWorkspace({ name: 'Vote clock', repoPath: createTempDir('24h-votes-') });
      const old = '2025-01-01T00:00:00.000Z';
      const recent = '2026-12-07T12:00:00+08:00';
      const task = store.createTask(ws.id, { title: 'Imported votes', description: 'must not be loaded' });
      db.db.exec(`DROP TRIGGER digest_vote_insert; DROP TRIGGER digest_vote_update; DROP INDEX idx_digest_vote_tasks;
        ALTER TABLE tasks DROP COLUMN last_vote_at; DELETE FROM schema_migrations WHERE version = 34;`);
      const votes = [recent, old].map((createdAt, i) => ({ round: 1, decision: 'approved', createdAt, summary: 'ok', reviewerPaneId: 'p' + i }));
      db.db.prepare('UPDATE tasks SET review_verdicts_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(votes), old, task.id);
      runMigrations(db.db);
      const digest = () => buildWorkspaceDigest(store, ws.id, { sinceHours: 4, nowMs: Date.parse('2026-12-07T08:00:00Z') })!;
      expect(digest().reviews.approvedCount).toBe(1);
      const rows = () => store.digestTasks(ws.id, '2026-12-07T04:00:00.000Z', '2026-12-07T08:00:00.000Z');
      expect(rows()).toMatchObject([{ id: task.id, description: '' }]);
      store.updateTask(ws.id, task.id, { archived: true, reviewVerdicts: [votes[1]!] });
      expect(rows()).toHaveLength(0);
      store.updateTask(ws.id, task.id, { lastReviewVerdict: votes[0]!, reviewVerdicts: [] });
      expect(digest().reviews.approvedCount).toBe(1);
      store.updateTask(ws.id, task.id, { lastReviewVerdict: null });
      expect(digest().reviews.approvedCount).toBe(0);
      expect(rows()).toHaveLength(0);
    } finally { db.close(); }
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
        wakeAttempts: 0,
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

  it('uses actual PR merge times and retains votes across a change of PR HEAD', () => {
    const db = openDaemonDatabase(':memory:');
    try {
      const store = new DaemonStore(db);
      const ws = store.createWorkspace({ name: 'PR history', repoPath: createTempDir('24h-dig-pr-') });
      const local = store.createTask(ws.id, { title: 'Local' })!;
      const pr = store.createTask(ws.id, { title: 'PR' })!;
      const old = store.createTask(ws.id, { title: 'Synced later' })!;
      const now = '2026-12-07T08:00:00.000Z';
      const insert = db.db.prepare(
        'INSERT INTO task_events (id,task_id,workspace_id,type,actor,summary,payload_json,created_at) VALUES (?,?,?,?,?,?,?,?)',
      );
      const event = (id: string, taskId: string, type: string, payload: object) =>
        insert.run(id, taskId, ws.id, type, 'Advisor', id, JSON.stringify(payload), now);
      event('local', local.id, 'merged', {});
      event('pr', pr.id, 'merged', { url: 'https://example.invalid/1', mergedAt: now });
      event('old', old.id, 'merged', { url: 'https://example.invalid/2', action: 'sync_status', mergedAt: '2026-11-25T00:00:00Z' });
      event('fix', pr.id, 'review_recorded', { round: 1, decision: 'changes_requested', headSha: 'a'.repeat(40) });
      event('approve', pr.id, 'review_recorded', { round: 2, decision: 'approved', headSha: 'b'.repeat(40) });
      const digest = buildWorkspaceDigest(store, ws.id, { sinceHours: 12, nowMs: Date.parse(now) })!;
      expect(digest).toMatchObject({ mergedCount: 2, externalMergedCount: 1,
        reviews: { changesRequestedCount: 1, approvedCount: 1, reworkRounds: 1 } });
      expect(digest.mergedTasks).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: local.id, source: 'local' }), expect.objectContaining({ id: pr.id, source: 'external_pr' }),
      ]));
      expect(digest.markdown).toContain('**Merged locally:** 1 · **External PRs merged:** 1');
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
      }, nowMs);
      store.addPatrolRun({
        patrolId: patrol.id,
        workspaceId: ws.id,
        outcome: 'quiet',
        outputHash: 'sha256-same-hash',
        outputSnippet: 'same',
        durationMs: 30,
        startedAt: inWindowIso,
        finishedAt: inWindowIso,
      }, nowMs);
      store.addPatrolRun({
        patrolId: patrol.id,
        workspaceId: ws.id,
        outcome: 'skipped',
        durationMs: 0,
        startedAt: inWindowIso,
        finishedAt: inWindowIso,
      }, nowMs);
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
      }, nowMs);
      store.addPatrolRun({
        patrolId: patrol.id,
        workspaceId: ws.id,
        outcome: 'triggered',
        outputHash: 'sha256-old',
        durationMs: 40,
        triggeredHandoffId: 'hof-wake-old',
        startedAt: oldIso,
        finishedAt: oldIso,
      }, nowMs);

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
        wakeAttempts: 1, wakeCount: 0,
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

  it('enforces inclusive [windowStart, now] boundaries, newest-first mergedTasks/readyTasks sorting, and maxAlerts default of 20', () => {
    const db = openDaemonDatabase(':memory:');
    const store = new DaemonStore(db);
    try {
      const ws = store.createWorkspace({ name: 'Boundary Sort Repo', repoPath: createTempDir('24h-dig-bounds-') });
      const nowMs = Date.parse('2026-12-07T08:00:00.000Z');
      const windowStartIso = '2026-12-06T20:00:00.000Z';
      const beforeStartIso = '2026-12-06T19:59:59.999Z';
      const atEndIso = '2026-12-07T08:00:00.000Z';
      const afterEndIso = '2026-12-07T08:00:00.001Z';

      // 1. Inclusive review verdict boundaries: exactly windowStart & now are included; 1ms outside are excluded
      const boundaryTask = store.createTask(ws.id, { title: 'Verdict Boundary Task' });
      store.updateTask(ws.id, boundaryTask.id, {
        status: 'active',
        reviewVerdicts: [
          {
            round: 1,
            decision: 'changes_requested',
            reviewerPaneId: 'rev-a',
            summary: '1ms before windowStart',
            createdAt: beforeStartIso,
          },
          {
            round: 2,
            decision: 'changes_requested',
            reviewerPaneId: 'rev-a',
            summary: 'Exactly at windowStart',
            createdAt: windowStartIso,
          },
          {
            round: 3,
            decision: 'approved',
            reviewerPaneId: 'rev-b',
            summary: 'Exactly at now',
            createdAt: atEndIso,
          },
          {
            round: 4,
            decision: 'escalated',
            reviewerPaneId: 'rev-b',
            summary: 'Escalated at now',
            createdAt: atEndIso,
          },
          {
            round: 5,
            decision: 'escalated',
            reviewerPaneId: 'rev-a',
            summary: '1ms after now',
            createdAt: afterEndIso,
          },
        ],
      });

      // 2. Merged tasks combine event-backed merges and fallback done+mergedSha tasks, verifying exact
      //    [windowStart, now] boundaries AND newest-first descending sort across both sources.
      const createFallbackMerged = (title: string, sha: string, updatedAt: string) => {
        const t = store.createTask(ws.id, { title });
        store.updateTask(ws.id, t.id, { status: 'done', mergedSha: sha });
        db.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(updatedAt, t.id);
        return t;
      };
      createFallbackMerged('Merged Before Window', '0000000000000000000000000000000000000001', beforeStartIso);
      // Event-backed merge is inserted into mergedByTaskId BEFORE fallback merges, yet has an older mergedAt
      // than mergedNewest -> digest's mergedTasks comparator MUST reorder newest-first.
      const mergedMiddle = store.createTask(ws.id, { title: 'Merged Middle (event)' });
      store.updateTask(ws.id, mergedMiddle.id, {
        status: 'done',
        mergedSha: '0000000000000000000000000000000000000002',
      });
      db.db
        .prepare(
          `INSERT INTO task_events (id, task_id, workspace_id, type, actor, summary, payload_json, created_at)
           VALUES (?, ?, ?, 'merged', 'human', 'Merged middle', ?, ?)`,
        )
        .run(
          'ev-m-mid',
          mergedMiddle.id,
          ws.id,
          JSON.stringify({ mergedSha: '0000000000000000000000000000000000000002' }),
          '2026-12-07T02:00:00.000Z',
        );
      const mergedOldest = createFallbackMerged(
        'Merged At Start',
        '0000000000000000000000000000000000000003',
        windowStartIso,
      );
      const mergedNewest = createFallbackMerged(
        'Merged At End',
        '0000000000000000000000000000000000000004',
        atEndIso,
      );
      createFallbackMerged('Merged After Window', '0000000000000000000000000000000000000005', afterEndIso);

      // 3. Ready tasks must sort chronologically newest-first via Date.parse (even when SQLite's
      //    lexicographic ORDER BY updated_at DESC puts +08:00 ahead of a later UTC instant).
      const createReady = (title: string, updatedAt: string) => {
        const t = store.createTask(ws.id, { title });
        store.updateTask(ws.id, t.id, { status: 'ready' });
        db.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(updatedAt, t.id);
        return t;
      };
      const readyMiddle = createReady('Ready Middle', '2026-12-07T09:00:00+08:00'); // 01:00:00Z
      const readyNewest = createReady('Ready Newest', '2026-12-07T06:00:00.000Z'); // 06:00:00Z
      const readyOldest = createReady('Ready Oldest', '2026-12-06T21:00:00.000Z'); // 21:00:00Z prev day

      // 4. 25 unacknowledged alerts verify default maxAlerts = 20 cap + markdown overflow summary
      for (let i = 1; i <= 25; i += 1) {
        store.createAlert({
          workspaceId: ws.id,
          kind: 'patrol_triggered',
          severity: 'warning',
          title: `Alert ${i}`,
          message: `Message ${i}`,
        });
      }

      const digest = buildWorkspaceDigest(store, ws.id, { sinceHours: 12, nowMs })!;
      expect(digest.windowStart).toBe(windowStartIso);
      expect(digest.windowEnd).toBe(atEndIso);

      expect(digest.reviews).toEqual({
        changesRequestedCount: 1,
        reworkRounds: 1,
        approvedCount: 1,
        escalatedCount: 1,
        affectedTaskCount: 1,
        reviewFeedbackHandoffCount: 0,
      });

      expect(digest.mergedTasks.map((item) => item.id)).toEqual([
        mergedNewest.id,
        mergedMiddle.id,
        mergedOldest.id,
      ]);
      expect(digest.readyTasks.map((item) => item.id)).toEqual([
        readyNewest.id,
        readyMiddle.id,
        readyOldest.id,
      ]);

      expect(digest.unacknowledgedAlertCount).toBe(25);
      expect(digest.unacknowledgedAlerts).toHaveLength(20);
      expect(digest.markdown).toContain('and 5 more unacknowledged alert(s).');

      const capped = buildWorkspaceDigest(store, ws.id, { sinceHours: 12, nowMs, maxAlerts: 3 })!;
      expect(capped.unacknowledgedAlertCount).toBe(25);
      expect(capped.unacknowledgedAlerts).toHaveLength(3);
      expect(capped.markdown).toContain('and 22 more unacknowledged alert(s).');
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
