import {
  DEFAULT_PATROL_DEDUP_SECONDS,
  MAX_DIGEST_SINCE_HOURS,
  MAX_WEBHOOK_TARGETS,
  PATROL_RECENT_RUN_LIMIT,
  PATROL_SEEN_LINES_LIMIT,
  validateWebhookUrl,
  type Alert,
  type AlertKind,
  type CreatePatrolRequest,
  type CreateWebhookRequest,
  type DigestPatrolSummary,
  type PatrolConfig,
  type PatrolOutcome,
  type PatrolRun,
  type PatrolStats24h,
  type UpdatePatrolRequest,
  type UpdateWebhookRequest,
  type WebhookTarget,
  type WebhookTemplate,
} from '@24hours/shared';
import { DaemonHttpError } from '../../errors.js';
import { newId, sha256 } from '../../execUtil.js';
import {
  getPanePermissionAlertFingerprint,
  type CreateAlertRecordInput,
  type StoreContext,
} from '../context.js';
import {
  asTrimmedOptionalString,
  mapAlert,
  mapPatrol,
  mapPatrolRun,
  mapWebhookTarget,
  mapWebhookTargetWithSecret,
  normalizeWebhookAlertKinds,
  resolveNullableString,
  sanitizeStoredWebhookError,
  type Row,
  type WebhookTargetWithSecret,
} from '../rowMappers.js';

// --- Patrols & Patrol Runs ---

const HOUR_MS = 3_600_000;
const PATROL_STATS_WINDOW_HOURS = 24;
const PATROL_RUN_RETENTION = [
  { outcomes: "'quiet', 'skipped'", hours: 48, detailLimit: 300, protectDedup: false },
  { outcomes: "'triggered', 'error'", hours: MAX_DIGEST_SINCE_HOURS, detailLimit: 500, protectDedup: true },
];

export function insertPatrolRow(
  ctx: StoreContext,
  workspaceId: string,
  req: CreatePatrolRequest,
): PatrolConfig {
  const id = newId('pat');
  const now = new Date().toISOString();
  ctx.stmt(
      `INSERT INTO patrols (
        id, workspace_id, name, enabled, kind, interval_seconds, command, url,
        target_pane_id, create_task_on_trigger, wake_pane_on_trigger, prompt_template,
        dedup_window_seconds, timeout_ms, diff_mode, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      workspaceId,
      req.name.trim(),
      (req.enabled ?? true) ? 1 : 0,
      req.kind,
      req.intervalSeconds,
      req.command ?? null,
      req.url ?? null,
      req.targetPaneId ?? null,
      (req.createTaskOnTrigger ?? true) ? 1 : 0,
      (req.wakePaneOnTrigger ?? true) ? 1 : 0,
      req.promptTemplate ?? null,
      req.dedupWindowSeconds ?? DEFAULT_PATROL_DEDUP_SECONDS,
      req.timeoutMs ?? null,
      req.diffMode === 'new_lines' ? 'new_lines' : 'snapshot',
      now,
      now,
    );
  return getPatrol(ctx, id)!;
}

export function listPatrols(ctx: StoreContext, workspaceId: string): PatrolConfig[] {
  const rows = ctx.stmt('SELECT * FROM patrols WHERE workspace_id = ? ORDER BY created_at ASC')
    .all(workspaceId) as Row[];
  return rows.map((row) => mapPatrol(row));
}

export function listAllEnabledPatrols(ctx: StoreContext): PatrolConfig[] {
  const rows = ctx.stmt('SELECT * FROM patrols WHERE enabled = 1 ORDER BY created_at ASC')
    .all() as Row[];
  return rows.map((row) => mapPatrol(row));
}

export function getPatrol(ctx: StoreContext, patrolId: string): PatrolConfig | undefined {
  const row = ctx.stmt('SELECT * FROM patrols WHERE id = ?').get(patrolId) as
    | Row
    | undefined;
  return row ? mapPatrol(row) : undefined;
}

export function getPatrolInWorkspace(
  ctx: StoreContext,
  workspaceId: string,
  patrolId: string,
): PatrolConfig | undefined {
  const row = ctx.stmt('SELECT * FROM patrols WHERE workspace_id = ? AND id = ?')
    .get(workspaceId, patrolId) as Row | undefined;
  return row ? mapPatrol(row) : undefined;
}

export function createPatrol(
  ctx: StoreContext,
  workspaceId: string,
  req: CreatePatrolRequest,
  report?: { repoConfigSynced?: boolean },
): PatrolConfig | undefined {
  if (!ctx.getWorkspace(workspaceId)) return undefined;
  return ctx.writeWorkspaceChild(workspaceId, () => insertPatrolRow(ctx, workspaceId, req), report);
}

export function updatePatrol(
  ctx: StoreContext,
  workspaceId: string,
  patrolId: string,
  req: UpdatePatrolRequest,
  report?: { repoConfigSynced?: boolean },
): PatrolConfig | undefined {
  const existing = getPatrolInWorkspace(ctx, workspaceId, patrolId);
  if (!existing) return undefined;

  const nowMs = Date.now();
  const name = req.name !== undefined ? req.name.trim() : existing.name;
  const enabled = req.enabled ?? existing.enabled;
  const intervalSeconds = req.intervalSeconds ?? existing.intervalSeconds;
  const command = resolveNullableString(req.command, existing.command, { trim: true });
  const url = resolveNullableString(req.url, existing.url, { trim: true });
  const previousDiffMode = existing.diffMode ?? 'snapshot';
  const diffMode = req.diffMode ?? previousDiffMode;
  const sourceChanged = command !== existing.command || url !== existing.url;
  // A previous source or a new-lines delta cannot seed a future snapshot baseline.
  const resetBaseline = sourceChanged || (previousDiffMode === 'new_lines' && diffMode === 'snapshot');
  const targetPaneId = resolveNullableString(req.targetPaneId, existing.targetPaneId, {
    trim: true,
  });
  const createTaskOnTrigger = req.createTaskOnTrigger ?? existing.createTaskOnTrigger;
  const wakePaneOnTrigger = req.wakePaneOnTrigger ?? existing.wakePaneOnTrigger;
  const promptTemplate = resolveNullableString(req.promptTemplate, existing.promptTemplate);
  const dedupWindowSeconds = req.dedupWindowSeconds ?? existing.dedupWindowSeconds;
  const timeoutMs = req.timeoutMs === undefined ? existing.timeoutMs : (req.timeoutMs ?? undefined);

  const update = ctx.stmt(
    `UPDATE patrols SET
      name = ?, enabled = ?, interval_seconds = ?, command = ?, url = ?,
      target_pane_id = ?, create_task_on_trigger = ?, wake_pane_on_trigger = ?,
      prompt_template = ?, dedup_window_seconds = ?, timeout_ms = ?, diff_mode = ?,
      last_output_hash = CASE WHEN ? THEN NULL ELSE last_output_hash END, probe_version = probe_version + ?, updated_at = ?
     WHERE workspace_id = ? AND id = ?`,
  );
  ctx.writeWorkspaceChild(workspaceId, () => {
    const changed = Number(update.run(
      name,
      enabled ? 1 : 0,
      intervalSeconds,
      command ?? null,
      url ?? null,
      targetPaneId ?? null,
      createTaskOnTrigger ? 1 : 0,
      wakePaneOnTrigger ? 1 : 0,
      promptTemplate ?? null,
      dedupWindowSeconds,
      timeoutMs ?? null,
      diffMode,
      resetBaseline ? 1 : 0,
        sourceChanged || previousDiffMode !== diffMode ? 1 : 0,
      new Date(nowMs).toISOString(),
      workspaceId,
      patrolId,
    ).changes) > 0;
    if (!changed) return false;
    if (resetBaseline) {
      ctx.stmt('DELETE FROM patrol_seen_lines WHERE patrol_id = ?').run(patrolId);
    } else if (previousDiffMode === 'snapshot' && diffMode === 'new_lines') {
      seedSeenLinesFromSnapshot(ctx, existing, nowMs);
    }
    return true;
  }, report);

  return getPatrol(ctx, patrolId)!;
}

export function updatePatrolLastRun(
  ctx: StoreContext,
  patrolId: string,
  patch: {
    lastRunAt: string;
    lastOutcome: PatrolOutcome;
    lastOutputHash?: string | null;
  },
): PatrolConfig | undefined {
  const existing = getPatrol(ctx, patrolId);
  if (!existing) return undefined;

  const nextHash =
    patch.lastOutputHash !== undefined
      ? patch.lastOutputHash
      : (existing.lastOutputHash ?? null);

  ctx.stmt(
      `UPDATE patrols SET last_run_at = ?, last_outcome = ?, last_output_hash = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(patch.lastRunAt, patch.lastOutcome, nextHash, new Date().toISOString(), patrolId);

  return getPatrol(ctx, patrolId)!;
}

export function deletePatrol(ctx: StoreContext, workspaceId: string, patrolId: string, report?: { repoConfigSynced?: boolean }): boolean {
  const remove = ctx.stmt('DELETE FROM patrols WHERE workspace_id = ? AND id = ?');
  return ctx.writeWorkspaceChild(workspaceId, () => Number(remove.run(workspaceId, patrolId).changes) > 0, report);
}

export function getPatrolSeenLineHashes(ctx: StoreContext, patrolId: string): Set<string> {
  const hashes = new Set<string>();
  const rows = ctx.stmt('SELECT line_hash FROM patrol_seen_lines WHERE patrol_id = ?')
    .all(patrolId) as Array<{ line_hash: string }>;
  for (const { line_hash } of rows) hashes.add(line_hash);
  return hashes;
}

function rememberPatrolLines(
  ctx: StoreContext,
  patrolId: string,
  lineHashes: ReadonlySet<string>,
  nowMs: number,
): void {
  const mostRecent = ctx.stmt('SELECT MAX(seen_at) AS seen_at FROM patrol_seen_lines WHERE patrol_id = ?')
    .get(patrolId);
  // Keep every line from the current probe ahead of older lines, even within the same clock tick.
  if (mostRecent?.seen_at != null) {
    const latest = ctx.stmt('SELECT line_hash FROM patrol_seen_lines WHERE patrol_id = ? AND seen_at = ?')
      .all(patrolId, mostRecent.seen_at) as Array<{ line_hash: string }>;
    if (latest.length === lineHashes.size && latest.every(row => lineHashes.has(row.line_hash))) return;
  }
  const seenAt = Math.max(nowMs, Number(mostRecent?.seen_at ?? 0) + 1);
  const upsert = ctx.stmt(`
    INSERT INTO patrol_seen_lines (patrol_id, line_hash, seen_at) VALUES (?, ?, ?)
    ON CONFLICT (patrol_id, line_hash) DO UPDATE SET seen_at = excluded.seen_at
  `);
  for (const hash of lineHashes) upsert.run(patrolId, hash, seenAt);
  ctx.stmt(`
    DELETE FROM patrol_seen_lines WHERE patrol_id = ? AND line_hash IN (
      SELECT line_hash FROM patrol_seen_lines WHERE patrol_id = ?
      ORDER BY seen_at DESC, line_hash LIMIT -1 OFFSET ?
    )
  `).run(patrolId, patrolId, PATROL_SEEN_LINES_LIMIT);
}

function seedSeenLinesFromSnapshot(ctx: StoreContext, patrol: PatrolConfig, nowMs: number): void {
  const { id, lastOutputHash } = patrol;
  if (!lastOutputHash || ctx.stmt('SELECT 1 FROM patrol_seen_lines WHERE patrol_id = ? LIMIT 1').get(id)) return;

  const latest = ctx.stmt(`
    SELECT output_hash, output_snippet FROM patrol_runs
    WHERE patrol_id = ? AND outcome IN ('triggered', 'quiet')
    ORDER BY started_at DESC, rowid DESC LIMIT 1
  `).get(id) as { output_hash: string | null; output_snippet: string | null } | undefined;
  const snippet = latest?.output_snippet?.trim();
  // The stored snippet may be shorter than the output used to compute the snapshot hash.
  if (latest?.output_hash !== lastOutputHash || !snippet || sha256(snippet) !== lastOutputHash) return;

  const hashes = new Set<string>();
  for (const raw of snippet.split('\n')) {
    const line = raw.trim();
    if (line) hashes.add(sha256(line));
  }
  rememberPatrolLines(ctx, id, hashes, nowMs);
}

// Previously compressed rows can prove an attempt only. Reserve 2 for known deliveries.
const WAKE_STATE = `CASE WHEN COALESCE(triggered_handoff_id, '') = '' THEN 0
  WHEN EXISTS (SELECT 1 FROM handoffs h WHERE h.id = triggered_handoff_id
    AND h.delivery_status = 'delivered' AND h.write_pending = 0) THEN 2 ELSE 1 END`;

function prunePatrolRuns(ctx: StoreContext, patrolId: string, nowMs: number): void {
  const now = new Date(nowMs).toISOString();
  const recentSince = new Date(nowMs - PATROL_STATS_WINDOW_HOURS * HOUR_MS).toISOString();
  const digestSince = new Date(nowMs - MAX_DIGEST_SINCE_HOURS * HOUR_MS).toISOString();

  for (const { outcomes, hours, detailLimit, protectDedup } of PATROL_RUN_RETENTION) {
    const countBoundary = ctx.stmt(
      `SELECT finished_at, id FROM patrol_runs
       WHERE patrol_id = ? AND outcome IN (${outcomes})
       ORDER BY finished_at DESC, id DESC LIMIT 1 OFFSET ?`,
    ).get(patrolId, detailLimit - 1) as { finished_at: string; id: string } | undefined;

    // The empty id makes the cutoff exclusive at its timestamp. Only the count cap can split ties.
    let cutoffAt = new Date(nowMs - hours * HOUR_MS).toISOString();
    let cutoffId = '';
    if (countBoundary && countBoundary.finished_at >= cutoffAt) {
      if (countBoundary.finished_at < recentSince) {
        cutoffAt = countBoundary.finished_at;
        cutoffId = countBoundary.id;
      } else {
        cutoffAt = recentSince;
      }
    }

    // Dedup looks back from started_at, even though retention and reports use finished_at.
    const dedupCondition = protectDedup ? `
      AND (COALESCE(output_hash, '') = '' OR started_at < (
        SELECT strftime('%Y-%m-%dT%H:%M:%fZ', $now, '-' || dedup_window_seconds || ' seconds')
        FROM patrols WHERE id = $patrolId
      ))` : '';
    const selection = `patrol_id = $patrolId AND outcome IN (${outcomes})
      AND (finished_at, id) < ($cutoffAt, $cutoffId)${dedupCondition}
      AND NOT EXISTS (SELECT 1 FROM handoffs h WHERE h.id = triggered_handoff_id
        AND (h.delivery_status IN ('writing', 'queued', 'waiting_idle', 'waiting_draft_shield')
          OR (h.delivery_status = 'delivered' AND h.write_pending = 1)))`;
    const params = { $patrolId: patrolId, $cutoffAt: cutoffAt, $cutoffId: cutoffId, ...(protectDedup ? { $now: now } : {}) };

    ctx.stmt(
      `INSERT INTO patrol_run_rollups (patrol_id, workspace_id, finished_at, outcome, deduped, woke, run_count)
       SELECT patrol_id, workspace_id, finished_at, outcome,
              outcome = 'quiet' AND COALESCE(output_hash, '') <> '',
              ${WAKE_STATE}, 1
       FROM patrol_runs WHERE ${selection} AND finished_at >= $digestSince
       ON CONFLICT (patrol_id, finished_at, workspace_id, outcome, deduped, woke)
       DO UPDATE SET run_count = run_count + excluded.run_count`,
    ).run({ ...params, $digestSince: digestSince });
    ctx.stmt(`DELETE FROM patrol_runs WHERE ${selection}`).run(params);
  }

  ctx.stmt('DELETE FROM patrol_run_rollups WHERE patrol_id = ? AND finished_at < ?')
    .run(patrolId, digestSince);
}

export function addPatrolRun(
  ctx: StoreContext,
  run: Omit<PatrolRun, 'id'>,
  nowMs = Date.now(),
  observedLineHashes?: ReadonlySet<string>,
): PatrolRun {
  const id = newId('prun');
  return ctx.runInTransaction(() => {
    ctx.stmt(
      `INSERT INTO patrol_runs (
        id, patrol_id, workspace_id, outcome, output_hash, output_snippet,
        exit_code, duration_ms, triggered_task_id, triggered_handoff_id,
        error, started_at, finished_at, held_reason, probe_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT probe_version FROM patrols WHERE id = ?))`,
    ).run(
      id,
      run.patrolId,
      run.workspaceId,
      run.outcome,
      run.outputHash ?? null,
      run.outputSnippet ?? null,
      run.exitCode ?? null,
      run.durationMs,
      run.triggeredTaskId ?? null,
      run.triggeredHandoffId ?? null,
      run.error ?? null,
      run.startedAt,
      run.finishedAt,
      run.heldReason ?? null,
      run.patrolId,
    );

    if (run.outcome === 'triggered') {
      ctx.stmt(
        `UPDATE patrols SET last_triggered_at = ?
         WHERE id = ? AND (last_triggered_at IS NULL OR last_triggered_at < ?)`,
      ).run(run.finishedAt, run.patrolId, run.finishedAt);
    }
    if (observedLineHashes?.size) rememberPatrolLines(ctx, run.patrolId, observedLineHashes, nowMs);
    prunePatrolRuns(ctx, run.patrolId, nowMs);
    return { id, ...run };
  });
}

export function listPatrolRuns(
  ctx: StoreContext,
  workspaceId: string,
  limit: number = PATROL_RECENT_RUN_LIMIT,
): PatrolRun[] {
  const rows = ctx.stmt(
    `WITH recent AS (
       SELECT id FROM patrol_runs WHERE workspace_id = ?
       ORDER BY started_at DESC, id DESC LIMIT ?
     ), significant AS (
       SELECT id FROM patrol_runs WHERE workspace_id = ? AND outcome IN ('triggered', 'error')
       ORDER BY started_at DESC, id DESC LIMIT ?
     )
     SELECT * FROM patrol_runs WHERE id IN (SELECT id FROM recent UNION SELECT id FROM significant)
     ORDER BY started_at DESC, id DESC`,
  ).all(workspaceId, limit, workspaceId, limit) as Row[];
  return rows.map((row) => mapPatrolRun(row));
}

export function summarizePatrolRuns(
  ctx: StoreContext,
  workspaceId: string,
  sinceIso: string,
  untilIso: string,
): DigestPatrolSummary {
  const counts = ctx.stmt(
    `WITH runs AS (
       SELECT outcome, outcome = 'quiet' AND COALESCE(output_hash, '') <> '' AS deduped,
             ${WAKE_STATE} AS woke, 1 AS run_count
       FROM patrol_runs WHERE workspace_id = ? AND finished_at BETWEEN ? AND ?
       UNION ALL
       SELECT outcome, deduped, woke, run_count
       FROM patrol_run_rollups WHERE workspace_id = ? AND finished_at BETWEEN ? AND ?
     )
     SELECT COALESCE(SUM(run_count), 0) AS totalRuns,
            COALESCE(SUM(run_count) FILTER (WHERE outcome = 'quiet'), 0) AS quietRuns,
            COALESCE(SUM(run_count) FILTER (WHERE outcome = 'skipped'), 0) AS skippedRuns,
            COALESCE(SUM(run_count) FILTER (WHERE outcome = 'triggered'), 0) AS triggeredRuns,
            COALESCE(SUM(run_count) FILTER (WHERE outcome = 'error'), 0) AS errorRuns,
            COALESCE(SUM(run_count) FILTER (WHERE deduped), 0) AS dedupedRuns,
            COALESCE(SUM(run_count) FILTER (WHERE woke > 0), 0) AS wakeAttempts,
            COALESCE(SUM(run_count) FILTER (WHERE woke = 2), 0) AS wakeCount
     FROM runs`,
  ).get(workspaceId, sinceIso, untilIso, workspaceId, sinceIso, untilIso) as
    Omit<DigestPatrolSummary, 'zeroTokenSkippedRuns' | 'quietRatePct'>;
  const evaluatedRuns = counts.totalRuns - counts.skippedRuns;
  return {
    ...counts,
    zeroTokenSkippedRuns: counts.quietRuns + counts.skippedRuns,
    quietRatePct: evaluatedRuns > 0 ? Math.round((counts.quietRuns / evaluatedRuns) * 1000) / 10 : null,
  };
}

export function getPatrolStats24h(ctx: StoreContext, workspaceId: string, nowMs: number): PatrolStats24h {
  const sinceIso = new Date(nowMs - PATROL_STATS_WINDOW_HOURS * HOUR_MS).toISOString();
  const generatedAt = new Date(nowMs).toISOString();
  const { totalRuns, triggeredRuns, wakeCount, wakeAttempts, errorRuns, quietRuns, skippedRuns, quietRatePct } =
    summarizePatrolRuns(ctx, workspaceId, sinceIso, generatedAt);
  return {
    totalRuns,
    triggeredRuns,
    wakeCount,
    wakeAttempts,
    errorRuns,
    quietRuns,
    skippedRuns,
    quietRatePct,
    windowHours: PATROL_STATS_WINDOW_HOURS,
    generatedAt,
  };
}

export function listPatrolRunsSince(
  ctx: StoreContext,
  workspaceId: string,
  sinceIso: string,
  untilIso?: string,
): PatrolRun[] {
  const rows = (
    untilIso
      ? ctx.stmt(
          'SELECT * FROM patrol_runs WHERE workspace_id = ? AND finished_at >= ? AND finished_at <= ? ORDER BY started_at DESC',
        ).all(workspaceId, sinceIso, untilIso)
      : ctx.stmt(
          'SELECT * FROM patrol_runs WHERE workspace_id = ? AND finished_at >= ? ORDER BY started_at DESC',
        ).all(workspaceId, sinceIso)
  ) as Row[];
  return rows.map((row) => mapPatrolRun(row));
}

export function findRecentTriggeredRunByHash(
  ctx: StoreContext,
  patrolId: string,
  outputHash: string,
  sinceIso: string,
): PatrolRun | undefined {
  const row = ctx.stmt(
      `SELECT * FROM patrol_runs
       WHERE patrol_id = ? AND outcome = 'triggered' AND output_hash = ? AND started_at >= ?
       AND probe_version = (SELECT probe_version FROM patrols WHERE id = patrol_runs.patrol_id)
       ORDER BY started_at DESC LIMIT 1`,
    )
    .get(patrolId, outputHash, sinceIso) as Row | undefined;
  return row ? mapPatrolRun(row) : undefined;
}

export function patrolObservations(ctx: StoreContext, patrolId: string, count: number): PatrolRun[] {
  return ctx.stmt(`SELECT * FROM patrol_runs WHERE patrol_id = ? AND outcome <> 'skipped'
    AND probe_version = (SELECT probe_version FROM patrols WHERE id = patrol_runs.patrol_id)
    ORDER BY finished_at DESC, rowid DESC LIMIT ?`).all(patrolId, count).map(row => mapPatrolRun(row));
}

export function findRecentRunByHash(
  ctx: StoreContext,
  patrolId: string,
  outputHash: string,
  sinceIso: string,
  outcomes: readonly PatrolOutcome[] = ['triggered', 'error'],
): PatrolRun | undefined {
  const placeholders = outcomes.map(() => '?').join(', ');
  const row = ctx.stmt(
      `SELECT * FROM patrol_runs
       WHERE patrol_id = ? AND outcome IN (${placeholders}) AND output_hash = ? AND started_at >= ?
       AND probe_version = (SELECT probe_version FROM patrols WHERE id = patrol_runs.patrol_id)
       ORDER BY started_at DESC LIMIT 1`,
    )
    .get(patrolId, ...outcomes, outputHash, sinceIso) as Row | undefined;
  return row ? mapPatrolRun(row) : undefined;
}

// --- Alerts ---

export function findUnacknowledgedAlertByFingerprint(
  ctx: StoreContext,
  workspaceId: string,
  fingerprint: string,
): Alert | undefined {
  const row = ctx.stmt(
      `SELECT * FROM alerts
       WHERE workspace_id = ? AND fingerprint = ? AND acknowledged = 0
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(workspaceId, fingerprint) as Row | undefined;
  return row ? mapAlert(row) : undefined;
}

export function createAlert(ctx: StoreContext, input: CreateAlertRecordInput): Alert {
  const id = newId('alt');
  const createdAt = new Date().toISOString();
  ctx.stmt(
    `INSERT INTO alerts (
        id, workspace_id, kind, severity, title, message, pane_id, task_id, patrol_id,
        acknowledged, fingerprint, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(
    id,
    input.workspaceId,
    input.kind,
    input.severity,
    input.title,
    input.message,
    input.paneId ?? null,
    input.taskId ?? null,
    input.patrolId ?? null,
    input.fingerprint ?? null,
    createdAt,
  );

  if (input.paneId && input.kind === 'human_input_needed' && !input.taskId) {
    ctx.panesWithPermissionAlerts.add(input.paneId);
  }

  return {
    id,
    workspaceId: input.workspaceId,
    kind: input.kind,
    severity: input.severity,
    title: input.title,
    message: input.message,
    paneId: input.paneId || undefined,
    taskId: input.taskId || undefined,
    patrolId: input.patrolId || undefined,
    acknowledged: false,
    fingerprint: input.fingerprint || undefined,
    createdAt,
    acknowledgedAt: undefined,
  };
}

export function upsertUnacknowledgedAlertByFingerprint(
  ctx: StoreContext,
  input: CreateAlertRecordInput & { fingerprint: string },
): { alert: Alert; created: boolean } {
  return ctx.runInTransaction(() => {
    const existing = findUnacknowledgedAlertByFingerprint(ctx, input.workspaceId, input.fingerprint);
    if (existing) {
      const updatedAt = new Date().toISOString();
      const res = ctx.stmt(
        `UPDATE alerts
         SET kind = ?, severity = ?, title = ?, message = ?, pane_id = ?, task_id = ?, patrol_id = ?, created_at = ?
         WHERE workspace_id = ? AND id = ? AND acknowledged = 0`,
      ).run(
        input.kind,
        input.severity,
        input.title,
        input.message,
        input.paneId ?? null,
        input.taskId ?? null,
        input.patrolId ?? null,
        updatedAt,
        input.workspaceId,
        existing.id,
      );
      if (Number(res.changes ?? 0) > 0) {
        if (input.paneId && input.kind === 'human_input_needed' && !input.taskId) {
          ctx.panesWithPermissionAlerts.add(input.paneId);
        }
        const refreshed = getAlert(ctx, existing.id);
        if (refreshed) return { alert: refreshed, created: false };
      }
    }
    return { alert: createAlert(ctx, input), created: true };
  });
}

export function getAlert(ctx: StoreContext, alertId: string): Alert | undefined {
  const row = ctx.stmt('SELECT * FROM alerts WHERE id = ?').get(alertId) as
    | Row
    | undefined;
  return row ? mapAlert(row) : undefined;
}

export function listAlerts(
  ctx: StoreContext,
  workspaceId: string,
  opts: { unacknowledgedOnly?: boolean; limit?: number; beforeId?: string } = {},
): Alert[] {
  const limit = opts.limit ?? 100;
  const cursor = opts.beforeId ? ' AND (created_at, rowid) < (SELECT created_at, rowid FROM alerts WHERE workspace_id = ? AND id = ?)' : '';
  const sql = `SELECT * FROM alerts WHERE workspace_id = ?${opts.unacknowledgedOnly ? ' AND acknowledged = 0' : ''}${cursor}
    ORDER BY created_at DESC, rowid DESC LIMIT ?`;
  const rows = ctx.stmt(sql).all(workspaceId, ...(opts.beforeId ? [workspaceId, opts.beforeId] : []), limit) as Row[];
  return rows.map((row) => mapAlert(row));
}

export function acknowledgeAllAlerts(ctx: StoreContext, workspaceId: string, beforeId: string): Alert[] {
  const rows = ctx.stmt(`UPDATE alerts SET acknowledged = 1, acknowledged_at = ?
    WHERE workspace_id = ? AND acknowledged = 0
      AND rowid <= (SELECT rowid FROM alerts WHERE workspace_id = ? AND id = ?)
    RETURNING *`).all(new Date().toISOString(), workspaceId, workspaceId, beforeId) as Row[];
  const paneIds = new Set<string>();
  const alerts = rows.map(row => {
    const alert = mapAlert(row);
    if (alert.paneId && alert.kind === 'human_input_needed' && !alert.taskId) paneIds.add(alert.paneId);
    return alert;
  });
  for (const id of paneIds) ctx.prunePanePermissionTrackingIfClear(workspaceId, id);
  return alerts;
}

export function countUnacknowledgedAlerts(ctx: StoreContext, workspaceId: string): number {
  const row = ctx.stmt(
      'SELECT COUNT(*) AS cnt FROM alerts WHERE workspace_id = ? AND acknowledged = 0',
    )
    .get(workspaceId) as { cnt?: unknown } | undefined;
  return Number(row?.cnt ?? 0);
}

export function listUnacknowledgedAlertsByKinds(
  ctx: StoreContext,
  workspaceId: string,
  kinds: readonly AlertKind[],
): Alert[] {
  if (kinds.length === 0) return [];
  const placeholders = kinds.map(() => '?').join(', ');
  const rows = ctx.stmt(
      `SELECT * FROM alerts
       WHERE workspace_id = ? AND acknowledged = 0 AND kind IN (${placeholders})
       ORDER BY created_at DESC`,
    )
    .all(workspaceId, ...kinds) as Row[];
  return rows.map((row) => mapAlert(row));
}

export function hasUnacknowledgedAlertKinds(
  ctx: StoreContext,
  workspaceId: string,
  kinds: readonly AlertKind[],
): boolean {
  if (kinds.length === 0) return false;
  const placeholders = kinds.map(() => '?').join(', ');
  const row = ctx.stmt(
      `SELECT 1 AS found FROM alerts WHERE workspace_id = ? AND acknowledged = 0 AND kind IN (${placeholders}) LIMIT 1`,
    )
    .get(workspaceId, ...kinds) as { found: number } | undefined;
  return Boolean(row);
}

export function acknowledgeAlert(
  ctx: StoreContext,
  workspaceId: string,
  alertId: string,
): Alert | undefined {
  const row = ctx.stmt('SELECT * FROM alerts WHERE workspace_id = ? AND id = ?')
    .get(workspaceId, alertId) as Row | undefined;
  if (!row) return undefined;

  const now = new Date().toISOString();
  const updatedRows = ctx.stmt(
    'UPDATE alerts SET acknowledged = 1, acknowledged_at = ? WHERE workspace_id = ? AND id = ? RETURNING *',
  ).all(now, workspaceId, alertId) as Row[];
  const updatedRow = updatedRows[0];
  if (!updatedRow) return undefined;
  const mapped = mapAlert(updatedRow);
  if (mapped.paneId && mapped.kind === 'human_input_needed' && !mapped.taskId) {
    ctx.prunePanePermissionTrackingIfClear(workspaceId, mapped.paneId);
  }
  return mapped;
}

export function acknowledgeAlertsByTask(
  ctx: StoreContext,
  workspaceId: string,
  taskId: string,
  kinds?: readonly AlertKind[],
): Alert[] {
  if (kinds?.length === 0) return [];

  const kindFilter = kinds ? ` AND kind IN (${kinds.map(() => '?').join(', ')})` : '';
  const now = new Date().toISOString();
  const rows = ctx.stmt(
      `UPDATE alerts SET acknowledged = 1, acknowledged_at = ?
       WHERE workspace_id = ? AND task_id = ? AND acknowledged = 0${kindFilter}
       RETURNING *`,
    )
    .all(now, workspaceId, taskId, ...(kinds ?? [])) as Row[];
  return rows.map((row) => mapAlert(row));
}

export function acknowledgeAlertsByFingerprint(
  ctx: StoreContext,
  workspaceId: string,
  fingerprint: string,
): Alert[] {
  const now = new Date().toISOString();
  const rows = ctx.stmt(
      `UPDATE alerts SET acknowledged = 1, acknowledged_at = ?
       WHERE workspace_id = ? AND fingerprint = ? AND acknowledged = 0
       RETURNING *`,
    )
    .all(now, workspaceId, fingerprint) as Row[];
  return rows.map((row) => mapAlert(row));
}

export function acknowledgePanePermissionAlerts(
  ctx: StoreContext,
  workspaceId: string,
  paneId: string,
): Alert[] {
  if (!ctx.panesWithPermissionAlerts.has(paneId)) {
    return [];
  }
  const fingerprint = getPanePermissionAlertFingerprint(paneId);
  const now = new Date().toISOString();
  const rows = ctx.stmt(
      `UPDATE alerts SET acknowledged = 1, acknowledged_at = ?
       WHERE workspace_id = ? AND pane_id = ? AND kind = 'human_input_needed'
         AND task_id IS NULL AND acknowledged = 0
         AND (fingerprint = ? OR (fingerprint IS NULL AND title LIKE 'Input requested:%'))
       RETURNING *`,
    )
    .all(now, workspaceId, paneId, fingerprint) as Row[];
  ctx.panesWithPermissionAlerts.delete(paneId);
  return rows.map((row) => mapAlert(row));
}

// --- Outbound Webhook Targets ---

export function listWebhookTargets(ctx: StoreContext): WebhookTarget[] {
  const rows = ctx.stmt('SELECT * FROM webhook_targets ORDER BY created_at ASC, id ASC').all() as Row[];
  return rows.map((row) => mapWebhookTarget(row));
}

export function getWebhookTarget(ctx: StoreContext, id: string): WebhookTarget | undefined {
  const row = ctx.stmt('SELECT * FROM webhook_targets WHERE id = ?').get(id) as Row | undefined;
  return row ? mapWebhookTarget(row) : undefined;
}

export function getWebhookTargetWithSecret(
  ctx: StoreContext,
  id: string,
): WebhookTargetWithSecret | undefined {
  const row = ctx.stmt('SELECT * FROM webhook_targets WHERE id = ?').get(id) as Row | undefined;
  return row ? mapWebhookTargetWithSecret(row) : undefined;
}

export function listEnabledWebhookTargetsForWorkspace(
  ctx: StoreContext,
  workspaceId: string,
): WebhookTargetWithSecret[] {
  const rows = ctx.stmt(
    `SELECT * FROM webhook_targets
     WHERE enabled = 1 AND (workspace_id IS NULL OR workspace_id = ?)
     ORDER BY created_at ASC, id ASC`,
  ).all(workspaceId) as Row[];
  return rows.map((row) => mapWebhookTargetWithSecret(row));
}

export function createWebhookTarget(
  ctx: StoreContext,
  req: CreateWebhookRequest,
): WebhookTarget {
  const countRow = ctx.stmt('SELECT COUNT(*) AS cnt FROM webhook_targets').get() as {
    cnt: number;
  };
  if (Number(countRow.cnt) >= MAX_WEBHOOK_TARGETS) {
    throw new DaemonHttpError(
      400,
      'VALIDATION_ERROR',
      `Maximum number of webhook targets (${MAX_WEBHOOK_TARGETS}) reached.`,
    );
  }

  const name = req.name.trim();
  const url = req.url.trim();
  const template: WebhookTemplate = req.template ?? 'generic';
  const enabled = req.enabled ?? true;
  const allowPrivateHost = req.allowPrivateHost === true;
  const chatId = asTrimmedOptionalString(req.chatId);
  const workspaceId = asTrimmedOptionalString(req.workspaceId);
  const secret = asTrimmedOptionalString(req.secret);
  const alertKinds = normalizeWebhookAlertKinds(req.alertKinds);

  const urlCheck = validateWebhookUrl(url, { allowPrivateHost });
  if (!urlCheck.ok) {
    throw new DaemonHttpError(400, 'VALIDATION_ERROR', urlCheck.errors.join('; '));
  }
  if (template === 'telegram' && !chatId) {
    throw new DaemonHttpError(
      400,
      'VALIDATION_ERROR',
      'chatId is required when template is "telegram".',
    );
  }
  if (workspaceId && !ctx.getWorkspace(workspaceId)) {
    throw new DaemonHttpError(
      404,
      'WORKSPACE_NOT_FOUND',
      `Workspace ${workspaceId} not found.`,
    );
  }

  const id = newId('whk');
  const now = new Date().toISOString();
  ctx.stmt(
    `INSERT INTO webhook_targets (
       id, name, url, template, enabled, alert_kinds_json, workspace_id, chat_id,
       allow_private_host, secret, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    name,
    url,
    template,
    enabled ? 1 : 0,
    JSON.stringify(alertKinds),
    workspaceId ?? null,
    chatId ?? null,
    allowPrivateHost ? 1 : 0,
    secret ?? null,
    now,
    now,
  );

  return getWebhookTarget(ctx, id)!;
}

export function updateWebhookTarget(
  ctx: StoreContext,
  id: string,
  req: UpdateWebhookRequest,
): WebhookTarget | undefined {
  const existingRow = ctx.stmt('SELECT * FROM webhook_targets WHERE id = ?').get(id) as
    | Row
    | undefined;
  if (!existingRow) return undefined;

  const existing = mapWebhookTargetWithSecret(existingRow);
  const name = req.name !== undefined ? req.name.trim() : existing.target.name;
  const url = req.url !== undefined ? req.url.trim() : existing.rawUrl;
  const template: WebhookTemplate = req.template ?? existing.target.template;
  const enabled = req.enabled ?? existing.target.enabled;
  const allowPrivateHost = req.allowPrivateHost ?? existing.target.allowPrivateHost;
  const alertKinds =
    req.alertKinds !== undefined
      ? normalizeWebhookAlertKinds(req.alertKinds)
      : existing.target.alertKinds;
  const workspaceId =
    req.workspaceId === undefined
      ? existing.target.workspaceId
      : asTrimmedOptionalString(req.workspaceId);
  const chatId =
    req.chatId === undefined ? existing.target.chatId : asTrimmedOptionalString(req.chatId);

  // Omitting `secret` preserves the stored secret; passing null or empty string clears it.
  let secret: string | undefined;
  if (req.secret === undefined) {
    secret = existing.secret;
  } else if (req.secret === null) {
    secret = undefined;
  } else {
    secret = asTrimmedOptionalString(req.secret);
  }

  const urlCheck = validateWebhookUrl(url, { allowPrivateHost });
  if (!urlCheck.ok) {
    throw new DaemonHttpError(400, 'VALIDATION_ERROR', urlCheck.errors.join('; '));
  }
  if (template === 'telegram' && !chatId) {
    throw new DaemonHttpError(
      400,
      'VALIDATION_ERROR',
      'chatId is required when template is "telegram".',
    );
  }
  if (workspaceId && !ctx.getWorkspace(workspaceId)) {
    throw new DaemonHttpError(
      404,
      'WORKSPACE_NOT_FOUND',
      `Workspace ${workspaceId} not found.`,
    );
  }

  const now = new Date(Math.max(Date.now(), Date.parse(existing.target.updatedAt) + 1)).toISOString();
  ctx.stmt(
    `UPDATE webhook_targets
     SET name = ?, url = ?, template = ?, enabled = ?, alert_kinds_json = ?,
         workspace_id = ?, chat_id = ?, allow_private_host = ?, secret = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    name,
    url,
    template,
    enabled ? 1 : 0,
    JSON.stringify(alertKinds),
    workspaceId ?? null,
    chatId ?? null,
    allowPrivateHost ? 1 : 0,
    secret ?? null,
    now,
    id,
  );

  return getWebhookTarget(ctx, id);
}

export function deleteWebhookTarget(ctx: StoreContext, id: string): boolean {
  const res = ctx.stmt('DELETE FROM webhook_targets WHERE id = ?').run(id);
  return Number(res.changes) > 0;
}

export function recordWebhookDeliveryResult(
  ctx: StoreContext,
  id: string,
  result: {
    ok: boolean;
    statusCode?: number;
    error?: string;
    deliveredAt?: string;
  },
): WebhookTarget | undefined {
  const existingRow = ctx.stmt('SELECT * FROM webhook_targets WHERE id = ?').get(id) as
    | Row
    | undefined;
  if (!existingRow) return undefined;

  const existing = mapWebhookTargetWithSecret(existingRow);
  const now = result.deliveredAt ?? new Date().toISOString();
  const lastDeliveredAt = result.ok ? now : (existing.target.lastDeliveredAt ?? null);
  const lastStatus =
    typeof result.statusCode === 'number' && Number.isFinite(result.statusCode)
      ? Math.floor(result.statusCode)
      : null;
  const lastError = result.ok
    ? null
    : sanitizeStoredWebhookError(result.error ?? 'Delivery failed', existing.secret);

  ctx.stmt(
    `UPDATE webhook_targets
     SET last_delivered_at = ?, last_status = ?, last_error = ?
     WHERE id = ?`,
  ).run(lastDeliveredAt, lastStatus, lastError, id);

  return getWebhookTarget(ctx, id);
}
