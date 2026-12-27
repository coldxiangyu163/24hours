import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PATROL_SEEN_LINES_LIMIT, type PatrolOutcome, type PatrolRun } from '@24hours/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { LATEST_SCHEMA_VERSION, openDaemonDatabase, runMigrations, type DaemonDatabase } from '../src/db.js';
import { buildWorkspaceDigest } from '../src/digest.js';
import { DaemonStore } from '../src/store.js';

const HOUR_MS = 3_600_000;
const NOW_MS = Date.parse('2026-12-07T08:00:00.000Z');
const fixtures: Array<{ db: DaemonDatabase; repoPath: string }> = [];

function isoAt(offsetMs: number): string {
  return new Date(NOW_MS + offsetMs).toISOString();
}

function createHistoryFixture(dedupWindowSeconds = 0) {
  const db = openDaemonDatabase(':memory:');
  const repoPath = mkdtempSync(join(tmpdir(), '24h-patrol-history-'));
  fixtures.push({ db, repoPath });
  const store = new DaemonStore(db);
  const { id: workspaceId } = store.createWorkspace({ name: 'Patrol History', repoPath });
  const { id: patrolId } = store.createPatrol(workspaceId, {
    name: 'Five-minute check',
    kind: 'command',
    command: 'echo status',
    intervalSeconds: 300,
    dedupWindowSeconds,
  })!;

  function addRun(
    outcome: PatrolOutcome,
    offsetMs: number,
    details: Partial<Pick<PatrolRun, 'startedAt' | 'error' | 'outputHash' | 'outputSnippet' | 'triggeredHandoffId'>> = {},
    nowMs = NOW_MS,
  ) {
    const finishedAt = isoAt(offsetMs);
    return store.addPatrolRun({ patrolId, workspaceId, outcome, durationMs: 0, startedAt: finishedAt, finishedAt, ...details }, nowMs);
  }

  return { db, store, workspaceId, patrolId, addRun };
}

afterEach(() => {
  while (fixtures.length > 0) {
    const { db, repoPath } = fixtures.pop()!;
    db.close();
    rmSync(repoPath, { recursive: true, force: true });
  }
});

describe('patrol history', () => {
  it('counts delivered wakes separately from attempts, including late completion before rollup', () => {
    const { store, workspaceId, addRun } = createHistoryFixture();
    const pane = store.listPanes(workspaceId)[0]!;
    const attempts = ['queued', 'failed', 'cancelled', 'delivered'] as const;
    const ids = attempts.map((deliveryStatus) => {
      const handoff = store.createHandoff({ workspaceId, toPaneId: pane.id, toRole: pane.role,
        kind: 'patrol_wake', message: 'Inspect', deliveryStatus });
      addRun('triggered', -1000, { triggeredHandoffId: handoff.id });
      return handoff.id;
    });
    expect(store.getPatrolStats24h(workspaceId, NOW_MS)).toMatchObject({ wakeAttempts: 4, wakeCount: 1 });
    store.updateHandoff(ids[0]!, { deliveryStatus: 'delivered', deliveredAt: isoAt(0) });
    expect(store.getPatrolStats24h(workspaceId, NOW_MS)).toMatchObject({ wakeAttempts: 4, wakeCount: 2 });
    addRun('quiet', 600 * HOUR_MS, {}, NOW_MS + 600 * HOUR_MS);
    expect(store.summarizePatrolRuns(workspaceId, isoAt(-2000), isoAt(600 * HOUR_MS))).toMatchObject({ wakeAttempts: 4, wakeCount: 2 });
  });

  it('retains a complete five-minute day and surfaces triggers and errors through quiet traffic', () => {
    const { store, workspaceId, patrolId, addRun } = createHistoryFixture();
    const dayStart = -24 * HOUR_MS;
    const triggered = addRun('triggered', dayStart, {
      startedAt: isoAt(dayStart - 1),
      outputSnippet: 'A useful change',
      triggeredHandoffId: 'wake-trigger',
    });
    addRun('triggered', dayStart - 1, { startedAt: isoAt(dayStart - 2) });
    const failed = addRun('error', -23 * HOUR_MS, { error: 'Probe failed', triggeredHandoffId: 'wake-error' });
    expect(store.listPatrolRuns(workspaceId, 2).map(({ id }) => id)).toEqual([failed.id, triggered.id]);

    addRun('skipped', -HOUR_MS);
    for (let offset = -30 * HOUR_MS; offset < 0; offset += 300_000) addRun('quiet', offset);
    const latest = addRun('quiet', 0);
    const future = addRun('skipped', 1, { startedAt: latest.startedAt });
    const rows = store.listPatrolRuns(workspaceId, 2);
    expect(rows.map(({ id }) => id)).toEqual([
      ...[latest.id, future.id].sort().reverse(), failed.id, triggered.id,
    ]);
    expect(rows[2]?.error).toBe('Probe failed');
    expect(rows[3]?.outputSnippet).toBe('A useful change');
    expect(store.listPatrolRunsSince(workspaceId, isoAt(-31 * HOUR_MS)).filter(
      ({ outcome }) => outcome === 'quiet' || outcome === 'skipped',
    )).toHaveLength(300);
    expect(store.getPatrolStats24h(workspaceId, NOW_MS)).toEqual({
      totalRuns: 292,
      quietRuns: 289,
      skippedRuns: 1,
      triggeredRuns: 1,
      errorRuns: 1,
      wakeAttempts: 2, wakeCount: 0,
      quietRatePct: 99.3,
      windowHours: 24,
      generatedAt: isoAt(0),
    });

    for (let i = 0; i < 12; i += 1) addRun('skipped', 0);
    expect(store.listPatrolRunsSince(workspaceId, isoAt(dayStart), isoAt(0))).toHaveLength(304);
    expect(store.getWorkspace(workspaceId)?.patrols.find(({ id }) => id === patrolId)?.lastTriggeredAt)
      .toBe(triggered.finishedAt);
  });

  it('preserves compacted counts at fractional and 720-hour Digest boundaries and removes expired counts', () => {
    const { store, workspaceId, patrolId, addRun } = createHistoryFixture();
    const monthStart = -720 * HOUR_MS;
    const fractionalStart = -48.5 * HOUR_MS;
    addRun('quiet', monthStart - 1, { outputHash: 'expired' });
    addRun('quiet', monthStart, { outputHash: 'same' });
    addRun('quiet', monthStart, { outputHash: 'same' });
    addRun('skipped', monthStart);
    addRun('quiet', fractionalStart - 1);
    addRun('quiet', fractionalStart, { outputHash: 'same' });
    const retained = addRun('quiet', -48 * HOUR_MS);

    expect(store.listPatrolRuns(workspaceId).map(({ id }) => id)).toEqual([retained.id]);
    expect(buildWorkspaceDigest(store, workspaceId, { sinceHours: 720, nowMs: NOW_MS })?.patrols)
      .toMatchObject({ totalRuns: 6, quietRuns: 5, skippedRuns: 1, dedupedRuns: 3, quietRatePct: 100 });
    expect(buildWorkspaceDigest(store, workspaceId, { sinceHours: 48.5, nowMs: NOW_MS })?.patrols)
      .toMatchObject({ totalRuns: 2, quietRuns: 2, skippedRuns: 0, dedupedRuns: 1 });

    addRun('skipped', 1, {}, NOW_MS + 1);
    expect(store.summarizePatrolRuns(workspaceId, isoAt(monthStart), isoAt(monthStart)).totalRuns).toBe(0);
    expect(store.getPatrolStats24h(workspaceId, NOW_MS + 1)).toMatchObject({
      totalRuns: 1, quietRuns: 0, skippedRuns: 1, quietRatePct: null,
    });
    expect(store.deletePatrol(workspaceId, patrolId)).toBe(true);
    expect(buildWorkspaceDigest(store, workspaceId, { sinceHours: 720, nowMs: NOW_MS + 1 })?.patrols.totalRuns).toBe(0);
  });

  it('caps old significant details after preserving the configured hash dedup window', () => {
    const { store, workspaceId, patrolId, addRun } = createHistoryFixture(721 * 3600);
    const longWindow = addRun('error', -721 * HOUR_MS, { outputHash: 'long-dedup' });
    expect(store.findRecentRunByHash(patrolId, 'long-dedup', longWindow.startedAt, ['error'])?.id).toBe(longWindow.id);

    store.updatePatrol(workspaceId, patrolId, { dedupWindowSeconds: 36 * 3600 });
    const archived = addRun('error', -720 * HOUR_MS, { outputHash: 'old-error', triggeredHandoffId: 'old-wake' });
    expect(store.listPatrolRuns(workspaceId).map(({ id }) => id)).toEqual([archived.id]);
    const failed = addRun('error', -36 * HOUR_MS, { outputHash: 'same-error' });
    const triggered = addRun('triggered', -35 * HOUR_MS, { outputHash: 'same-trigger' });
    for (let i = 0; i < 500; i += 1) addRun('triggered', -25 * HOUR_MS + i);

    expect(store.listPatrolRunsSince(workspaceId, isoAt(-720 * HOUR_MS))).toHaveLength(502);
    expect(store.findRecentRunByHash(patrolId, 'same-error', failed.startedAt, ['error'])?.id).toBe(failed.id);
    expect(store.findRecentTriggeredRunByHash(patrolId, 'same-trigger', triggered.startedAt)?.id).toBe(triggered.id);
    expect(buildWorkspaceDigest(store, workspaceId, { sinceHours: 720, nowMs: NOW_MS })?.patrols)
      .toMatchObject({ totalRuns: 503, triggeredRuns: 501, errorRuns: 2, wakeAttempts: 1, wakeCount: 0 });

    store.updatePatrol(workspaceId, patrolId, { dedupWindowSeconds: 0 });
    addRun('quiet', 0);
    expect(store.listPatrolRunsSince(workspaceId, isoAt(-720 * HOUR_MS))).toHaveLength(501);
    expect(store.findRecentTriggeredRunByHash(patrolId, 'same-trigger', triggered.startedAt)).toBeUndefined();
    expect(store.findRecentRunByHash(patrolId, 'same-error', failed.startedAt, ['error'])).toBeUndefined();
  });

  it('backfills lastTriggeredAt from the latest triggered finish in a v18 database', () => {
    const { db, store, workspaceId, patrolId, addRun } = createHistoryFixture();
    const latestTrigger = addRun('triggered', -HOUR_MS, { startedAt: isoAt(-3 * HOUR_MS) });
    addRun('triggered', -2 * HOUR_MS);
    addRun('quiet', 0);
    store.updatePatrolLastRun(patrolId, { lastRunAt: isoAt(0), lastOutcome: 'quiet' });

    db.db.exec(`
      ALTER TABLE patrols DROP COLUMN last_triggered_at;
      DROP TABLE patrol_run_rollups;
      DELETE FROM schema_migrations WHERE version >= 19;
    `);
    runMigrations(db.db);

    expect(new DaemonStore(db).listPatrols(workspaceId)[0]).toMatchObject({
      lastOutcome: 'quiet', lastRunAt: isoAt(0), lastTriggeredAt: latestTrigger.finishedAt,
    });
  });

  it('upgrades a v24 handoff history in place and removes finished writes from the pending index', () => {
    const { db, store, workspaceId } = createHistoryFixture();
    const task = store.createTask(workspaceId, { title: 'Delivery', status: 'active' })!;
    const receipt = store.createHandoff({ workspaceId, taskId: task.id, kind: 'assign', toRole: 'dev',
      toPaneId: 'pane', message: 'preserved', deliveryStatus: 'queued' });
    store.markHandoffWriting(receipt.id, true);
    const accepted = store.updateHandoff(receipt.id, { deliveryStatus: 'delivered', deliveredAt: isoAt(0) })!;
    expect(accepted.writePending).toBe(true);
    db.db.exec('DROP INDEX idx_handoffs_outstanding; DELETE FROM schema_migrations WHERE version = 25');
    expect(runMigrations(db.db)).toBe(LATEST_SCHEMA_VERSION);
    expect(runMigrations(db.db)).toBe(LATEST_SCHEMA_VERSION);
    const reloaded = new DaemonStore(db);
    expect(db.db.prepare("SELECT name FROM pragma_index_list('handoffs') WHERE partial = 1").all())
      .toContainEqual({ name: 'idx_handoffs_outstanding' });
    expect(reloaded.getHandoff(receipt.id)).toEqual(accepted);
    expect(reloaded.recoveryDeliveries(workspaceId, { includePending: true })).toMatchObject([{ id: receipt.id, writePending: true }]);
    const complete = reloaded.finishHandoffWrite(receipt.id)!;
    expect(complete.deliveryVersion).toBe(accepted.deliveryVersion! + 1);
    expect(complete.writePending).toBeUndefined();
    expect(reloaded.finishHandoffWrite(receipt.id)).toBeUndefined();
    expect(reloaded.recoveryDeliveries(workspaceId, { includePending: true })).toEqual([]);
  });

  it('migrates v19 patrols with snapshot defaults and preserves seen rows when rerun', () => {
    const { db, store, workspaceId, patrolId } = createHistoryFixture();
    db.db.exec(`
      DROP TABLE patrol_seen_lines;
      ALTER TABLE patrols DROP COLUMN diff_mode;
      DELETE FROM schema_migrations WHERE version = 20;
    `);
    expect(runMigrations(db.db)).toBe(LATEST_SCHEMA_VERSION);
    expect(store.getPatrol(patrolId)?.diffMode).toBe('snapshot');
    store.updatePatrol(workspaceId, patrolId, { diffMode: 'new_lines' });
    const at = isoAt(0);
    store.addPatrolRun({ patrolId, workspaceId, outcome: 'triggered', durationMs: 0, startedAt: at, finishedAt: at }, NOW_MS, new Set(['line']));

    db.db.exec('DELETE FROM schema_migrations WHERE version = 20');
    expect(runMigrations(db.db)).toBe(LATEST_SCHEMA_VERSION);
    const reloaded = new DaemonStore(db);
    expect(reloaded.getPatrol(patrolId)?.diffMode).toBe('new_lines');
    expect(reloaded.getPatrolSeenLineHashes(patrolId)).toEqual(new Set(['line']));
    expect(reloaded.deletePatrol(workspaceId, patrolId)).toBe(true);
    expect(reloaded.getPatrolSeenLineHashes(patrolId).size).toBe(0);
  });

  it('evicts the oldest absent lines and keeps an active line refreshed in the same clock tick', () => {
    const { store, workspaceId, patrolId } = createHistoryFixture();
    store.updatePatrol(workspaceId, patrolId, { diffMode: 'new_lines' });
    const at = isoAt(0);
    const observe = (lines: string[], outcome: PatrolOutcome = 'triggered') => store.addPatrolRun({
      patrolId, workspaceId, outcome, durationMs: 0, startedAt: at, finishedAt: at,
    }, NOW_MS, new Set(lines));
    observe(['active']);
    observe(Array.from({ length: PATROL_SEEN_LINES_LIMIT - 1 }, (_, i) => `closed-${i}`));
    observe(['active'], 'quiet');
    observe(['recent']);

    const retained = store.getPatrolSeenLineHashes(patrolId);
    expect(retained.size).toBe(PATROL_SEEN_LINES_LIMIT);
    expect(retained.has('active')).toBe(true);
    expect(retained.has('recent')).toBe(true);
  });
});
