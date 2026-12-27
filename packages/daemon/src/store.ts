import type { StatementSync } from 'node:sqlite';
import { INTERRUPTED_HANDOFF, PATROL_RECENT_RUN_LIMIT, STOPPED_HANDOFF } from '@24hours/shared';
import type {
  Alert,
  AlertKind,
  CreatePaneRequest,
  CreatePatrolRequest,
  CollaborationPreferences,
  CheckHandoffRequest,
  CreateTaskRequest,
  CreateWebhookRequest,
  CreateWorkspaceRequest,
  DigestPatrolSummary,
  HandoffDeliveryStatus,
  HandoffEvent,
  HandoffKind,
  PendingMerge,
  WorkspaceRecoveryResponse,
  PaneConfig,
  PaneRole,
  PatrolConfig,
  PatrolOutcome,
  PatrolRun,
  PatrolStats24h,
  RecordReviewRequest,
  Task,
  TaskEvent,
  TaskEventType,
  TeamDraftMode,
  TeamDraftSectionId,
  TeamDraftUpdatePlan,
  UpdateCollaborationPreferencesRequest,
  UpdatePaneRequest,
  UpdatePatrolRequest,
  UpdateWebhookRequest,
  UpdateWorkspaceRequest,
  WebhookTarget,
  WorkspaceConfig,
} from '@24hours/shared';
import type { DaemonDatabase } from './db.js';
import { DaemonHttpError } from './errors.js';
import type {
  CreateAlertRecordInput,
  CreateHandoffRecordInput,
  InternalTaskUpdatePatch,
  LightweightTaskSummaryRow,
  StoreContext,
  WorkspaceScalars,
} from './store/context.js';
import {
  inspectRepoWorkspaceConfig,
  syncRepoWorkspaceConfigToDisk,
  type RepoWorkspaceFile,
} from './store/repoConfig.js';
import { nextWorkspaceUpdatedAt, type WebhookTargetWithSecret } from './store/rowMappers.js';
import * as patrolsAlertsWebhooks from './store/domains/patrolsAlertsWebhooks.js';
import * as tasksHandoffs from './store/domains/tasksHandoffs.js';
import * as reviewReceipts from './store/domains/reviewReceipts.js';
import * as facts from './store/domains/deliveryFacts.js';
import * as orders from './store/domains/orders.js';
import * as workspacesPanes from './store/domains/workspacesPanes.js';

export type { WebhookTargetWithSecret } from './store/rowMappers.js';
export {
  inspectRepoWorkspaceConfig,
  type RepoWorkspaceFile,
  type RepoWorkspaceInspection,
} from './store/repoConfig.js';
export {
  ADVISOR_WATCHDOG_ESCALATION_ALERT_FINGERPRINT_PREFIX,
  PANE_PERMISSION_ALERT_FINGERPRINT_PREFIX,
  getAdvisorWatchdogEscalationAlertFingerprint,
  getPanePermissionAlertFingerprint,
  type CreateAlertRecordInput,
  type CreateHandoffRecordInput,
  type InternalTaskUpdatePatch,
  type LightweightTaskSummaryRow,
  type WorkspaceScalars,
} from './store/context.js';

const COLLABORATION_PREFERENCES_KEY = 'collaboration_preferences';

export interface TeamDraftApplyRecord {
  applyId: string;
  draftId: string;
  mode: TeamDraftMode;
  workspaceId?: string;
  repoPath: string;
  appliedSections: TeamDraftSectionId[];
  createdAt: string;
}

export interface TeamDraftApplyStoreResult {
  applied: boolean;
  alreadyApplied: boolean;
  workspace: WorkspaceConfig;
  record: TeamDraftApplyRecord;
  previousWorkspace?: WorkspaceConfig;
  updatedPanes: PaneConfig[];
  createdPanes: PaneConfig[];
  deletedPaneIds: string[];
}

export class DaemonStore {
  // In-memory liveness is deliberately lost on restart. An interrupted check has an unknown outcome.
  readonly runningOrderChecks = new Set<string>();
  readonly preparingOrders = new Set<string>();
  private readonly database: DaemonDatabase;
  private readonly stmtCache = new Map<string, StatementSync>();
  private readonly panesWithPermissionAlerts = new Set<string>();
  private readonly ctx: StoreContext;
  private readonly deferredRepoSyncs = new Map<string, { force: boolean }>();
  private txDepth = 0;

  constructor(database: DaemonDatabase) {
    this.database = database;
    try {
      const rows = this.database.db
        .prepare(
          `SELECT DISTINCT pane_id FROM alerts
           WHERE acknowledged = 0 AND pane_id IS NOT NULL AND kind = 'human_input_needed' AND task_id IS NULL`,
        )
        .all() as Array<{ pane_id?: unknown }>;
      for (const row of rows) {
        if (typeof row.pane_id === 'string' && row.pane_id.length > 0) {
          this.panesWithPermissionAlerts.add(row.pane_id);
        }
      }
    } catch {
      // Ignore on minimal schema test fixtures.
    }

    this.ctx = {
      stmt: (sql) => this.stmt(sql),
      runInTransaction: (fn, shouldCommit) => this.runInTransaction(fn, shouldCommit),
      writeWorkspaceChild: (workspaceId, write, report) => this.writeWorkspaceChild(workspaceId, write, report),
      panesWithPermissionAlerts: this.panesWithPermissionAlerts,
      prunePanePermissionTrackingIfClear: (workspaceId, paneId) =>
        this.prunePanePermissionTrackingIfClear(workspaceId, paneId),
      syncRepoWorkspaceConfig: (workspace, force) =>
        this.syncRepoWorkspaceConfig(workspace, force),
      getWorkspace: (id) => this.getWorkspace(id),
      listPanes: (workspaceId) => this.listPanes(workspaceId),
      listPatrols: (workspaceId) => this.listPatrols(workspaceId),
      insertPatrolRow: (workspaceId, req) =>
        patrolsAlertsWebhooks.insertPatrolRow(this.ctx, workspaceId, req),
      resolveTask: (workspaceId, taskRef) => this.resolveTask(workspaceId, taskRef),
      acknowledgeAlertsByTask: (workspaceId, taskId, kinds) =>
        this.acknowledgeAlertsByTask(workspaceId, taskId, kinds),
    };
  }

  private get db() {
    return this.database.db;
  }

  private stmt(sql: string): StatementSync {
    let cached = this.stmtCache.get(sql);
    if (!cached) {
      if (this.stmtCache.size >= 256) {
        this.stmtCache.clear();
      }
      cached = this.db.prepare(sql);
      this.stmtCache.set(sql, cached);
    }
    return cached;
  }

  private runInTransaction<T>(fn: () => T, shouldCommit?: (result: T) => boolean): T {
    const depth = this.txDepth;
    const sp = depth > 0 ? `sp_${depth}` : null;
    this.db.exec(sp ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE');
    this.txDepth = depth + 1;
    try {
      const result = fn();
      const commit = shouldCommit?.(result) !== false;
      this.txDepth = depth;
      if (sp) {
        if (commit) {
          this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
        }
      } else if (commit) {
        this.db.exec('COMMIT');
        this.flushDeferredRepoSyncs();
      } else {
        this.db.exec('ROLLBACK');
        this.deferredRepoSyncs.clear();
      }
      return result;
    } catch (err) {
      this.txDepth = depth;
      try {
        if (sp) {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
        } else {
          this.db.exec('ROLLBACK');
          this.deferredRepoSyncs.clear();
        }
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  private flushDeferredRepoSyncs(): void {
    if (this.deferredRepoSyncs.size === 0) return;
    const pending = [...this.deferredRepoSyncs.entries()];
    this.deferredRepoSyncs.clear();
    for (const [workspaceId, options] of pending) {
      const workspace = this.getWorkspace(workspaceId);
      if (!workspace) continue;
      try {
        this.syncRepoWorkspaceConfig(workspace, options.force);
      } catch (err) {
        console.warn('[24hours-daemon] Deferred repo workspace config sync failed:', err);
      }
    }
  }

  private writeWorkspaceChild<T extends PaneConfig | PatrolConfig | boolean>(
    workspaceId: string,
    write: () => T,
    report?: { repoConfigSynced?: boolean },
  ): T {
    const written = this.runInTransaction(() => {
      const result = write();
      if (result !== false) {
        const workspace = this.stmt('SELECT updated_at FROM workspaces WHERE id = ?').get(workspaceId);
        if (workspace) {
          this.stmt('UPDATE workspaces SET updated_at = ? WHERE id = ?')
            .run(nextWorkspaceUpdatedAt(workspace.updated_at), workspaceId);
        }
      }
      return result;
    });
    if (written !== false) {
      const workspace = this.getWorkspace(workspaceId);
      if (workspace && this.stmt('SELECT 1 FROM meta WHERE key = ?').get('repo-config:' + workspaceId)) {
        if (this.txDepth > 0) {
          this.syncRepoWorkspaceConfig(workspace);
        } else {
          const synced = this.syncRepoWorkspaceConfig(workspace);
          if (report) report.repoConfigSynced = synced;
        }
      }
    }
    return written;
  }

  private prunePanePermissionTrackingIfClear(workspaceId: string, paneId: string): void {
    if (!this.panesWithPermissionAlerts.has(paneId)) return;
    const remaining = this.stmt(
      `SELECT 1 AS found FROM alerts
       WHERE workspace_id = ? AND pane_id = ? AND kind = 'human_input_needed'
         AND task_id IS NULL AND acknowledged = 0
       LIMIT 1`,
    ).get(workspaceId, paneId) as { found?: number } | undefined;
    if (!remaining) {
      this.panesWithPermissionAlerts.delete(paneId);
    }
  }

  // --- Optional `.24hours/workspace.json` load / sync ---

  loadRepoWorkspaceConfig(repoPath: string): RepoWorkspaceFile | null {
    return inspectRepoWorkspaceConfig(repoPath).raw;
  }

  /**
   * Syncs workspace settings to `<repoPath>/.24hours/workspace.json`.
   * Only writes if the file already exists (opt-in) or `force` is true, never
   * overwrites an untrusted `.24hours/workspace.json`, and when `force` is false
   * refuses to silently dirty a Git-tracked `.24hours/workspace.json` (which
   * would self-lock the Merge Gate on main repo modifications).
   */
  syncRepoWorkspaceConfig(workspace: WorkspaceConfig, force = false): boolean {
    if (this.txDepth > 0) {
      const previous = this.deferredRepoSyncs.get(workspace.id);
      this.deferredRepoSyncs.set(workspace.id, {
        force: Boolean(force || previous?.force),
      });
      return false;
    }
    const key = 'repo-config:' + workspace.id;
    const baseline = this.stmt('SELECT value FROM meta WHERE key = ?').get(key)?.value;
    if (!force && !baseline) return false;
    return syncRepoWorkspaceConfigToDisk(
      workspace,
      (workspaceId) => {
        const sourceRow = this.stmt('SELECT advisor_watchdog_enabled_source FROM workspaces WHERE id = ?')
          .get(workspaceId) as { advisor_watchdog_enabled_source?: unknown } | undefined;
        return sourceRow?.advisor_watchdog_enabled_source;
      },
      typeof baseline === 'string' ? baseline : undefined,
      digest => this.stmt('INSERT OR REPLACE INTO meta (key, value, updated_at) VALUES (?, ?, ?)')
        .run(key, digest, new Date().toISOString()),
      force,
    );
  }

  // --- Global collaboration preferences ---

  getCollaborationPreferences(): CollaborationPreferences {
    const row = this.stmt(
      'SELECT value, updated_at FROM meta WHERE key = ?',
    ).get(COLLABORATION_PREFERENCES_KEY) as { value?: unknown; updated_at?: unknown } | undefined;
    let collaborationGuidance = '';
    if (typeof row?.value === 'string') {
      try {
        const parsed = JSON.parse(row.value) as { collaborationGuidance?: unknown };
        if (typeof parsed?.collaborationGuidance === 'string') {
          collaborationGuidance = parsed.collaborationGuidance;
        }
      } catch {
        collaborationGuidance = '';
      }
    }
    const updatedAt = typeof row?.updated_at === 'string' ? row.updated_at : undefined;
    return {
      collaborationGuidance,
      ...(updatedAt ? { updatedAt } : {}),
    };
  }

  updateCollaborationPreferences(
    req: UpdateCollaborationPreferencesRequest,
  ): CollaborationPreferences {
    const collaborationGuidance = req.collaborationGuidance.trim();
    const updatedAt = new Date().toISOString();
    this.stmt(
      'INSERT OR REPLACE INTO meta (key, value, updated_at) VALUES (?, ?, ?)',
    ).run(
      COLLABORATION_PREFERENCES_KEY,
      JSON.stringify({ collaborationGuidance }),
      updatedAt,
    );
    return { collaborationGuidance, updatedAt };
  }

  // --- Workspaces ---

  markHandoffWriting(id: string, deferred: boolean, order = false): void {
    const mark = () => this.stmt("UPDATE handoffs SET delivery_status = 'writing', write_pending = ?, order_write_started = ? WHERE id = ?")
      .run(+deferred, +order, id);
    if (!order) { mark(); return; }
    this.runInTransaction(() => {
      mark();
      facts.recordAssignmentWrite(this.ctx, id);
    });
  }

  finishHandoffWrite(id: string) {
    return tasksHandoffs.finishHandoffWrite(this.ctx, id);
  }

  recoverInterruptedHandoffs(): void {
    this.stmt(`UPDATE handoffs SET delivery_version = delivery_version + 1, delivery_status = 'cancelled', delivery_error = ?
      WHERE delivery_status IN ('queued','waiting_idle','waiting_draft_shield')`).run(STOPPED_HANDOFF);
    this.stmt(`UPDATE handoffs SET delivery_version = delivery_version + 1, delivery_status = 'unconfirmed', delivered_at = NULL, write_pending = 0,
      delivery_error = ?
      WHERE delivery_status = 'writing' OR (delivery_status = 'delivered' AND write_pending = 1)`).run(INTERRUPTED_HANDOFF);
  }

  loadOperation<T>(key: string): T | undefined {
    const value = this.stmt('SELECT value FROM meta WHERE key = ?').get(key)?.value;
    return typeof value === 'string' ? JSON.parse(value) as T : undefined;
  }

  saveOperation(key: string, value: object | null): void {
    if (value === null) this.stmt('DELETE FROM meta WHERE key = ?').run(key);
    else this.stmt('INSERT OR REPLACE INTO meta (key, value, updated_at) VALUES (?, ?, ?)')
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  pendingMerges(workspaceId: string, taskId?: string): PendingMerge[] {
    const rows = this.stmt(`SELECT t.id, m.updated_at, json_extract(m.value, '$.result.targetBranch') AS target,
        json_extract(m.value, '$.applied') AS applied FROM meta m JOIN tasks t ON m.key = 'merge:' || t.id
      WHERE t.workspace_id = ? ${taskId ? 'AND t.id = ?' : ''} ORDER BY m.updated_at DESC`)
      .all(workspaceId, ...(taskId ? [taskId] : []));
    return rows.map(row => ({ taskId: String(row.id), target: String(row.target), updatedAt: String(row.updated_at), applied: Boolean(row.applied) }));
  }

  recoveryDeliveries(
    workspaceId: string,
    opts: { taskId?: string; includePending?: boolean } = {},
  ): WorkspaceRecoveryResponse['deliveries'] {
    // Keep the predicate aligned with idx_handoffs_outstanding. A receipt
    // waiting for its last chunk is live even after the first write succeeded.
    const pending = opts.includePending
      ? `h.delivery_status IN ('queued', 'waiting_idle', 'waiting_draft_shield')
          OR (h.delivery_status = 'delivered' AND h.write_pending = 1) OR` : '';
    const rows = this.stmt(`SELECT h.id, h.task_id AS taskId, h.to_pane_id AS toPaneId, h.kind,
        h.delivery_status AS deliveryStatus, h.delivery_version AS deliveryVersion, h.created_at AS createdAt,
        h.delivery_error AS deliveryError, h.write_pending AS writePending
      FROM handoffs h JOIN tasks t ON t.id = h.task_id AND t.workspace_id = h.workspace_id
      WHERE h.workspace_id = ? AND t.archived = 0 AND t.status <> 'done'
        ${opts.taskId ? 'AND h.task_id = ?' : ''}
        AND (h.delivery_status <> 'delivered' OR h.write_pending = 1)
        AND (h.delivery_status <> 'unconfirmed' OR h.delivery_checked_at IS NULL)
        AND (${pending} (h.delivery_status IN ('failed', 'unconfirmed', 'cancelled')
          AND NOT EXISTS (SELECT 1 FROM handoffs n WHERE n.task_id = h.task_id AND n.kind = h.kind
            AND (n.to_pane_id = h.to_pane_id OR (h.kind = 'assign' AND h.delivery_status <> 'unconfirmed'))
            AND (n.created_at, n.rowid) > (h.created_at, h.rowid))))
      ORDER BY h.created_at DESC, h.rowid DESC`)
      .all(workspaceId, ...(opts.taskId ? [opts.taskId] : []));
    return rows.map(({ writePending, ...row }) => ({
      ...row, ...(writePending && row.deliveryStatus === 'delivered' ? { writePending: true } : {}),
    })) as WorkspaceRecoveryResponse['deliveries'];
  }

  historyCounts(workspaceId: string) {
    const row = this.stmt(`SELECT count(*) AS handoffs, count(*) FILTER (WHERE delivery_status = 'failed') AS failed,
      count(*) FILTER (WHERE delivery_status = 'unconfirmed') AS unconfirmed,
      (SELECT count(*) FROM task_events WHERE workspace_id = ?) AS events FROM handoffs WHERE workspace_id = ?`)
      .get(workspaceId, workspaceId)!;
    const repeats = this.stmt(`SELECT coalesce(sum(n - 1), 0) AS n FROM (
      SELECT count(*) AS n FROM patrol_runs p JOIN handoffs h ON h.id = p.triggered_handoff_id
      WHERE p.workspace_id = ? AND h.delivery_status = 'delivered' AND h.write_pending = 0 AND coalesce(p.output_hash, '') <> ''
      GROUP BY p.patrol_id, p.output_hash, h.to_pane_id)`).get(workspaceId)!;
    return { handoffs: Number(row.handoffs), events: Number(row.events), failed: Number(row.failed),
      unconfirmed: Number(row.unconfirmed), repeatedWakes: Number(repeats.n) };
  }

  countWorkspaces(): number {
    return workspacesPanes.countWorkspaces(this.ctx);
  }

  getWorkspaceScalars(id: string): WorkspaceScalars | undefined {
    return workspacesPanes.getWorkspaceScalars(this.ctx, id);
  }

  listAllWorkspaceTaskSummaries(): Map<string, LightweightTaskSummaryRow[]> {
    return workspacesPanes.listAllWorkspaceTaskSummaries(this.ctx);
  }

  listWorkspaces(): WorkspaceConfig[] {
    return workspacesPanes.listWorkspaces(this.ctx);
  }

  getWorkspace(id: string): WorkspaceConfig | undefined {
    return workspacesPanes.getWorkspace(this.ctx, id);
  }

  createWorkspace(req: CreateWorkspaceRequest): WorkspaceConfig {
    return workspacesPanes.createWorkspace(this.ctx, req);
  }

  /**
   * Explicitly trusts or untrusts executable fields from `<repoPath>/.24hours/workspace.json`.
   * When `trust === true`, marks `repoConfigTrusted: true`, clears `untrustedRepoConfigSummary`,
   * and applies the repo config's verifyCommands, custom pane command/args, and patrols.
   */
  setWorkspaceRepoConfigTrust(
    workspaceId: string,
    trust: boolean,
    expectedRevision?: string,
  ): { workspace: WorkspaceConfig; appliedPatrols: PatrolConfig[] } | undefined {
    return workspacesPanes.setWorkspaceRepoConfigTrust(this.ctx, workspaceId, trust, expectedRevision);
  }

  updateWorkspace(id: string, req: UpdateWorkspaceRequest): WorkspaceConfig | undefined {
    return workspacesPanes.updateWorkspace(this.ctx, id, req);
  }

  deleteWorkspace(id: string): boolean {
    return workspacesPanes.deleteWorkspace(this.ctx, id);
  }

  getTeamDraftApplyRecord(applyId: string): TeamDraftApplyRecord | undefined {
    const row = this.stmt('SELECT value FROM meta WHERE key = ?').get(
      `team-draft-apply:${applyId}`,
    ) as { value?: unknown } | undefined;
    if (typeof row?.value !== 'string') return undefined;
    try {
      const parsed = JSON.parse(row.value) as Partial<TeamDraftApplyRecord>;
      if (
        typeof parsed.applyId !== 'string' ||
        typeof parsed.draftId !== 'string' ||
        (parsed.mode !== 'create' && parsed.mode !== 'update') ||
        typeof parsed.repoPath !== 'string' ||
        !Array.isArray(parsed.appliedSections) ||
        typeof parsed.createdAt !== 'string'
      ) {
        return undefined;
      }
      return {
        applyId: parsed.applyId,
        draftId: parsed.draftId,
        mode: parsed.mode,
        ...(typeof parsed.workspaceId === 'string' ? { workspaceId: parsed.workspaceId } : {}),
        repoPath: parsed.repoPath,
        appliedSections: parsed.appliedSections.filter(
          (section): section is TeamDraftSectionId =>
            section === 'team' ||
            section === 'guidance' ||
            section === 'git' ||
            section === 'verify' ||
            section === 'review' ||
            section === 'merge',
        ),
        createdAt: parsed.createdAt,
      };
    } catch {
      return undefined;
    }
  }

  isTeamDraftConsumed(draftId: string): boolean {
    return Boolean(
      this.stmt('SELECT 1 AS found FROM meta WHERE key = ?').get(`team-draft-consumed:${draftId}`),
    );
  }

  private assertTeamDraftApplyReplay(
    prior: TeamDraftApplyRecord,
    record: TeamDraftApplyRecord,
  ): void {
    if (
      prior.draftId !== record.draftId ||
      prior.mode !== record.mode ||
      prior.repoPath !== record.repoPath ||
      (record.mode === 'update' && prior.workspaceId !== record.workspaceId)
    ) {
      throw new DaemonHttpError(
        409,
        'TEAM_DRAFT_APPLY_CONFLICT',
        'This applyId was already used for a different team draft request.',
        { reason: 'apply-id-conflict' },
      );
    }
  }

  applyTeamDraftCreateAtomic(
    req: CreateWorkspaceRequest,
    record: TeamDraftApplyRecord,
  ): TeamDraftApplyStoreResult {
    return this.runInTransaction(() => {
      const prior = this.getTeamDraftApplyRecord(record.applyId);
      if (prior) {
        this.assertTeamDraftApplyReplay(prior, record);
        const workspace = prior.workspaceId ? this.getWorkspace(prior.workspaceId) : undefined;
        if (!workspace) {
          throw new DaemonHttpError(
            409,
            'TEAM_DRAFT_STALE',
            'The workspace created by this apply request no longer exists.',
            { reason: 'workspace-missing' },
          );
        }
        return {
          applied: false,
          alreadyApplied: true,
          workspace,
          record: prior,
          updatedPanes: [],
          createdPanes: [],
          deletedPaneIds: [],
        };
      }
      if (this.isTeamDraftConsumed(record.draftId)) {
        throw new DaemonHttpError(
          409,
          'TEAM_DRAFT_STALE',
          'This team draft was already applied. Generate a new draft before applying again.',
          { reason: 'already-applied' },
        );
      }
      const workspace = workspacesPanes.createWorkspace(this.ctx, req);
      const now = new Date().toISOString();
      const storedRecord: TeamDraftApplyRecord = {
        ...record,
        workspaceId: workspace.id,
        createdAt: record.createdAt || now,
      };
      const metaUpsert = this.stmt(
        `INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      );
      metaUpsert.run(
        `team-draft-apply:${storedRecord.applyId}`,
        JSON.stringify(storedRecord),
        now,
      );
      metaUpsert.run(`team-draft-consumed:${storedRecord.draftId}`, storedRecord.applyId, now);
      return {
        applied: true,
        alreadyApplied: false,
        workspace,
        record: storedRecord,
        updatedPanes: [],
        createdPanes: [],
        deletedPaneIds: [],
      };
    });
  }

  applyTeamDraftUpdateAtomic(
    workspaceId: string,
    plan: TeamDraftUpdatePlan,
    record: TeamDraftApplyRecord,
    expectedUpdatedAt: string,
  ): TeamDraftApplyStoreResult {
    return this.runInTransaction(() => {
      const prior = this.getTeamDraftApplyRecord(record.applyId);
      if (prior) {
        this.assertTeamDraftApplyReplay(prior, record);
        const current = this.getWorkspace(prior.workspaceId ?? workspaceId);
        if (!current) {
          throw new DaemonHttpError(
            409,
            'TEAM_DRAFT_STALE',
            'The workspace for this apply request no longer exists.',
            { reason: 'workspace-missing' },
          );
        }
        return {
          applied: false,
          alreadyApplied: true,
          workspace: current,
          record: prior,
          updatedPanes: [],
          createdPanes: [],
          deletedPaneIds: [],
        };
      }
      if (this.isTeamDraftConsumed(record.draftId)) {
        throw new DaemonHttpError(
          409,
          'TEAM_DRAFT_STALE',
          'This team draft was already applied. Generate a new draft before applying again.',
          { reason: 'already-applied' },
        );
      }
      const previousWorkspace = this.getWorkspace(workspaceId);
      if (!previousWorkspace) {
        throw new DaemonHttpError(
          404,
          'WORKSPACE_NOT_FOUND',
          `Workspace ${workspaceId} not found.`,
        );
      }
      if (previousWorkspace.updatedAt !== expectedUpdatedAt) {
        throw new DaemonHttpError(
          409,
          'TEAM_DRAFT_STALE',
          'Workspace changed after this draft was generated. Generate a new draft before applying.',
          {
            reason: 'workspace-changed',
            expectedUpdatedAt,
            currentUpdatedAt: previousWorkspace.updatedAt,
          },
        );
      }
      if (Object.keys(plan.workspacePatch).length > 0) {
        const updated = workspacesPanes.updateWorkspace(this.ctx, workspaceId, plan.workspacePatch);
        if (!updated) {
          throw new DaemonHttpError(
            404,
            'WORKSPACE_NOT_FOUND',
            `Workspace ${workspaceId} not found.`,
          );
        }
      }
      const updatedPanes: PaneConfig[] = [];
      for (const update of plan.paneUpdates) {
        const updated = workspacesPanes.updatePane(
          this.ctx,
          workspaceId,
          update.paneId,
          update.payload,
        );
        if (!updated) {
          throw new DaemonHttpError(
            409,
            'TEAM_DRAFT_STALE',
            `Pane ${update.paneId} no longer exists in this workspace. Generate a new draft before applying.`,
            { reason: 'pane-missing', paneId: update.paneId },
          );
        }
        updatedPanes.push(updated);
      }
      const createdPanes: PaneConfig[] = [];
      for (const create of plan.paneCreates) {
        const created = workspacesPanes.createPane(this.ctx, workspaceId, create);
        if (!created) {
          throw new DaemonHttpError(
            404,
            'WORKSPACE_NOT_FOUND',
            `Workspace ${workspaceId} not found.`,
          );
        }
        createdPanes.push(created);
      }
      for (const paneId of plan.paneDeletes) {
        const deleted = workspacesPanes.deletePane(this.ctx, workspaceId, paneId);
        if (!deleted) {
          throw new DaemonHttpError(
            409,
            'TEAM_DRAFT_STALE',
            `Pane ${paneId} no longer exists in this workspace. Generate a new draft before applying.`,
            { reason: 'pane-missing', paneId },
          );
        }
      }
      const workspace = this.getWorkspace(workspaceId);
      if (!workspace) {
        throw new DaemonHttpError(
          404,
          'WORKSPACE_NOT_FOUND',
          `Workspace ${workspaceId} not found.`,
        );
      }
      const now = new Date().toISOString();
      const storedRecord: TeamDraftApplyRecord = {
        ...record,
        workspaceId,
        createdAt: record.createdAt || now,
      };
      const metaUpsert = this.stmt(
        `INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      );
      metaUpsert.run(
        `team-draft-apply:${storedRecord.applyId}`,
        JSON.stringify(storedRecord),
        now,
      );
      metaUpsert.run(`team-draft-consumed:${storedRecord.draftId}`, storedRecord.applyId, now);
      return {
        applied: true,
        alreadyApplied: false,
        workspace,
        record: storedRecord,
        previousWorkspace,
        updatedPanes,
        createdPanes,
        deletedPaneIds: [...plan.paneDeletes],
      };
    });
  }

  // --- Panes ---

  listPanes(workspaceId: string): PaneConfig[] {
    return workspacesPanes.listPanes(this.ctx, workspaceId);
  }

  getPane(paneId: string): PaneConfig | undefined {
    return workspacesPanes.getPane(this.ctx, paneId);
  }

  getPaneInWorkspace(workspaceId: string, paneId: string): PaneConfig | undefined {
    return workspacesPanes.getPaneInWorkspace(this.ctx, workspaceId, paneId);
  }

  findPaneByRole(workspaceId: string, role: PaneRole): PaneConfig | undefined {
    return workspacesPanes.findPaneByRole(this.ctx, workspaceId, role);
  }

  createPane(workspaceId: string, req: CreatePaneRequest): PaneConfig | undefined {
    return workspacesPanes.createPane(this.ctx, workspaceId, req);
  }

  updatePane(workspaceId: string, paneId: string, req: UpdatePaneRequest): PaneConfig | undefined {
    return workspacesPanes.updatePane(this.ctx, workspaceId, paneId, req);
  }

  /**
   * Persists (or clears) a pane's local CLI session/conversation ID in SQLite without
   * rewriting `.24hours/workspace.json` (session IDs are strictly machine-local runtime state).
   */
  setPaneSessionId(paneId: string, sessionId: string | null): PaneConfig | undefined {
    return workspacesPanes.setPaneSessionId(this.ctx, paneId, sessionId);
  }

  getPaneDimensions(paneId: string): { cols: number; rows: number } | undefined {
    return workspacesPanes.getPaneDimensions(this.ctx, paneId);
  }

  setPaneDimensions(paneId: string, cols: number, rows: number): void {
    workspacesPanes.setPaneDimensions(this.ctx, paneId, cols, rows);
  }

  deletePane(workspaceId: string, paneId: string): boolean {
    return workspacesPanes.deletePane(this.ctx, workspaceId, paneId);
  }

  // --- Tasks & Task Events ---

  digestTasks(workspaceId: string, since: string, until: string) {
    return tasksHandoffs.digestTasks(this.ctx, workspaceId, since, until);
  }

  listTasks(
    workspaceId: string,
    opts: tasksHandoffs.TaskQuery = {},
  ): Task[] {
    return tasksHandoffs.listTasks(this.ctx, workspaceId, opts).tasks;
  }

  queryTasks(workspaceId: string, opts: tasksHandoffs.TaskQuery) {
    return tasksHandoffs.listTasks(this.ctx, workspaceId, opts);
  }

  listAttentionTasks(workspaceId: string) {
    return tasksHandoffs.listAttentionTasks(this.ctx, workspaceId);
  }

  taskHistory(workspaceId: string) {
    return tasksHandoffs.taskHistory(this.ctx, workspaceId);
  }

  attachmentPaths(): IterableIterator<string> {
    return tasksHandoffs.attachmentPaths(this.ctx);
  }

  getTask(taskId: string): Task | undefined {
    return tasksHandoffs.getTask(this.ctx, taskId);
  }

  /**
   * Resolves a task inside `workspaceId` by either exact `task.id` OR workspace-scoped
   * short sequence reference (`#1`, `1`, `#12`, `12`).
   */
  resolveTask(workspaceId: string, taskRef: string): Task | undefined {
    return tasksHandoffs.resolveTask(this.ctx, workspaceId, taskRef);
  }

  getTaskInWorkspace(workspaceId: string, taskRef: string): Task | undefined {
    return tasksHandoffs.getTaskInWorkspace(this.ctx, workspaceId, taskRef);
  }

  findTaskByFingerprint(workspaceId: string, fingerprint: string): Task | undefined {
    return tasksHandoffs.findTaskByFingerprint(this.ctx, workspaceId, fingerprint);
  }

  findExternalPrTask(workspaceId: string, repo: string, number: number): Task | undefined {
    return tasksHandoffs.findExternalPrTask(this.ctx, workspaceId, repo, number);
  }

  listOpenExternalPrTasks(workspaceId: string): Task[] {
    return tasksHandoffs.listOpenExternalPrTasks(this.ctx, workspaceId);
  }

  createTask(workspaceId: string, req: CreateTaskRequest, actor = 'user'): Task | undefined {
    return tasksHandoffs.createTaskOnce(this.ctx, workspaceId, req, actor)?.task;
  }

  createTaskOnce(workspaceId: string, req: CreateTaskRequest) {
    return tasksHandoffs.createTaskOnce(this.ctx, workspaceId, req);
  }

  getTaskByCreationRequest(workspaceId: string, requestId: string) {
    return tasksHandoffs.getTaskByCreationRequest(this.ctx, workspaceId, requestId);
  }

  transferTask(
    sourceWorkspace: WorkspaceConfig,
    checkedSource: Task,
    targetWorkspaceId: string,
  ):
    | { source: Task; task: Task; acknowledgedAlerts: Alert[] }
    | 'source_missing'
    | 'source_changed'
    | 'target_missing' {
    return tasksHandoffs.transferTask(this.ctx, sourceWorkspace, checkedSource, targetWorkspaceId);
  }

  updateTask(
    workspaceId: string,
    taskRef: string,
    patch: InternalTaskUpdatePatch,
    actor = 'user',
  ): Task | undefined {
    return tasksHandoffs.updateTask(this.ctx, workspaceId, taskRef, patch, actor);
  }

  /** Run synchronous database writes alongside the task update and return their result after commit. */
  updateTaskWith<T>(
    workspaceId: string,
    taskRef: string,
    patch: InternalTaskUpdatePatch,
    actor: string,
    afterUpdate: (previous: Task, updated: Task) => T,
  ): T | undefined {
    return tasksHandoffs.updateTaskWith(this.ctx, workspaceId, taskRef, patch, actor, afterUpdate);
  }

  recordTaskPrExport(
    workspaceId: string,
    taskId: string,
    pr: {
      prUrl: string;
      prNumber?: number;
      prDraft: boolean;
      prHeadSha: string;
      prRemote: string;
      prBaseBranch: string;
      prCreatedAt?: string;
      alreadyExisted?: boolean;
      actor?: string;
    },
  ): Task {
    return tasksHandoffs.recordTaskPrExport(this.ctx, workspaceId, taskId, pr);
  }

  deleteTask(workspaceId: string, taskRef: string): boolean {
    return tasksHandoffs.deleteTask(this.ctx, workspaceId, taskRef);
  }

  deleteTaskWithAlerts(
    workspaceId: string,
    taskRef: string,
  ): { deleted: boolean; acknowledgedAlerts: Alert[] } {
    return tasksHandoffs.deleteTaskWithAlerts(this.ctx, workspaceId, taskRef);
  }

  addTaskEvent(input: {
    taskId: string;
    workspaceId: string;
    type: TaskEventType;
    actor: string;
    summary: string;
    payload?: Record<string, unknown>;
  }): TaskEvent {
    return tasksHandoffs.addTaskEvent(this.ctx, input);
  }

  getProjectNote(ws: string, id: string): import('@24hours/shared').ProjectNote | undefined {
    const row = this.stmt('SELECT record_json FROM project_notes WHERE workspace_id = ? AND note_id = ?').get(ws, id);
    return row && JSON.parse(String(row.record_json));
  }

  listProjectNotes(ws: string, archived = false): import('@24hours/shared').ProjectNote[] {
    return this.stmt(`SELECT record_json FROM project_notes WHERE workspace_id = ? AND archived = ?
      ORDER BY updated_at DESC, note_id ASC`).all(ws, +archived).map(row => JSON.parse(String(row.record_json)));
  }

  saveProjectNote(note: import('@24hours/shared').ProjectNote) {
    const saved = this.stmt(`INSERT INTO project_notes(workspace_id, note_id, revision, updated_at, archived, record_json)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id, note_id) DO UPDATE SET
      revision = excluded.revision, updated_at = excluded.updated_at, archived = excluded.archived, record_json = excluded.record_json
      WHERE project_notes.revision + 1 = excluded.revision AND project_notes.archived = 0`)
      .run(note.workspaceId, note.id, note.revision, note.archivedAt ?? note.confirmations.at(-1)?.at ?? note.createdAt,
        Number(!!note.archivedAt), JSON.stringify(note));
    if (!saved.changes) throw new DaemonHttpError(409, 'NOTE_CHANGED', 'Reload the latest project note before changing it.');
    return note;
  }

  getResourceProfile(paneId: string, signature: string): import('@24hours/shared').ResourceProfile {
    const row = this.stmt('SELECT signature, profile_json FROM delivery_profiles WHERE pane_id = ?').get(paneId);
    if (!row) return { revision: 0, skills: [] };
    const profile = JSON.parse(String(row.profile_json));
    return signature === row.signature ? profile : { revision: profile.revision, skills: [], outdated: true };
  }

  saveResourceProfile(paneId: string, signature: string, profile: import('@24hours/shared').ResourceProfile) {
    this.stmt(`INSERT INTO delivery_profiles(pane_id, signature, profile_json) VALUES(?, ?, ?)
      ON CONFLICT(pane_id) DO UPDATE SET signature = excluded.signature, profile_json = excluded.profile_json`)
      .run(paneId, signature, JSON.stringify(profile));
  }

  getPlan(id: string) { return orders.findPlan(this.ctx, id); }
  listPlans(workspaceId: string, limit?: number) { return orders.listPlans(this.ctx, workspaceId, limit); }
  deliveryIds(workspaceId: string, kind: 'orders' | 'plans', query: string, before?: string) {
    return orders.deliveryIds(this.ctx, workspaceId, kind, query, before);
  }
  unpausedPlanIds(workspaceId: string) {
    return this.stmt('SELECT external_id FROM work_plans WHERE workspace_id = ? AND paused = 0 ORDER BY rowid DESC')
      .all(workspaceId).map(row => String(row.external_id));
  }
  openOrderIds(workspaceId: string, limit: number) {
    return this.stmt(`SELECT o.external_id FROM work_orders o JOIN tasks t ON t.id = o.task_id
      WHERE o.workspace_id = ? AND t.archived = 0 AND t.status <> 'done'
      ORDER BY CASE WHEN t.status = 'inbox' THEN 1 ELSE 0 END, t.updated_at DESC, o.rowid DESC LIMIT ?`)
      .all(workspaceId, limit).map(row => String(row.external_id));
  }

  orderLaneOccupied(workspaceId: string, taskId = '') {
    return !!this.stmt(`SELECT 1 FROM tasks WHERE workspace_id = ? AND id <> ?
      AND archived = 0 AND status IN ('active', 'review', 'ready') LIMIT 1`).get(workspaceId, taskId) ||
      !!this.stmt(`SELECT 1 FROM work_orders o JOIN tasks t ON t.id = o.task_id WHERE o.workspace_id = ?
        AND o.task_id <> ? AND t.archived = 0 AND t.status = 'inbox'
        AND json_extract(o.record_json, '$.current.phase') IN ('dispatching', 'baseline') LIMIT 1`).get(workspaceId, taskId);
  }
  /** Publish the reservation and the first task together. A concurrent lookup
   * must never see the first step as an eligible, unissued plan. */
  createPlan(record: orders.PlanRecord, seed: orders.OrderSeed) {
    return this.runInTransaction(() => {
      if (!orders.reservePlan(this.ctx, record).created) return;
      const first = this.createOrder(seed);
      if (!first.created || first.record.workspaceId !== record.workspaceId ||
          first.record.plan?.externalId !== record.contract.externalId ||
          first.record.contract.externalId !== record.contract.steps[0]?.externalId) {
        throw new DaemonHttpError(409, 'PLAN_CONFLICT', 'Could not reserve the first step of this plan.');
      }
      return first;
    });
  }
  planReservation(id: string) { return orders.planReservation(this.ctx, id); }
  setPlanPaused(record: orders.PlanRecord, paused: boolean) { orders.setPlanPaused(this.ctx, record, paused); }

  pendingOrderNote(taskId: string) {
    return !!this.stmt(`SELECT 1 FROM handoffs WHERE task_id = ? AND kind = 'human_note' AND
      (write_pending = 1 OR delivery_status IN ('queued','writing','waiting_idle','waiting_draft_shield') OR
      delivery_status = 'unconfirmed' AND delivery_checked_at IS NULL) LIMIT 1`).get(taskId);
  }

  orderIdForTask(workspaceId: string, taskId: string): string | undefined {
    return this.stmt('SELECT external_id FROM work_orders WHERE workspace_id = ? AND task_id = ?')
      .get(workspaceId, taskId)?.external_id as string | undefined;
  }
  getOrder(externalId: string) { return orders.findOrder(this.ctx, externalId); }
  recentOrders(workspaceId: string, limit: number) { return orders.listOrders(this.ctx, workspaceId, limit); }
  assignedWorkload(workspaceId: string) {
    const rows = this.stmt(`SELECT assigned_pane_id AS id, count(*) AS count FROM tasks
      WHERE workspace_id = ? AND archived = 0 AND assigned_pane_id IS NOT NULL AND status IN ('active', 'review')
      GROUP BY assigned_pane_id`).all(workspaceId);
    return new Map(rows.map(row => [String(row.id), Number(row.count)]));
  }
  listOrders(workspaceId: string) { return orders.listOrders(this.ctx, workspaceId); }
  createOrder(seed: orders.OrderSeed) { return orders.createOrder(this.ctx, seed); }
  saveOrder(order: orders.OrderRecord, fact?: facts.Fact) {
    if (!fact) return orders.saveOrder(this.ctx, order);
    this.runInTransaction(() => {
      orders.saveOrder(this.ctx, order);
      facts.recordFact(this.ctx, order, fact);
    });
  }

  recordDeliveryFact(order: orders.OrderRecord, fact: facts.Fact) { facts.recordFact(this.ctx, order, fact); }
  deliveryAudit(workspaceId: string, hours: 24 | 168, now?: number, page?: import('@24hours/shared').DeliveryAuditPage) {
    return facts.deliveryAudit(this.ctx, workspaceId, hours, now, page);
  }

  getReviewReceipt(task: Task, requestId: string, req?: RecordReviewRequest) {
    return reviewReceipts.getReviewReceipt(this.ctx, task, requestId, req);
  }

  saveReviewReceipt(taskId: string, req: RecordReviewRequest, result: reviewReceipts.ReviewResult, phase: 'recorded' | 'finished') {
    reviewReceipts.saveReviewReceipt(this.ctx, taskId, req, result, phase);
  }

  listTaskEvents(taskId: string, limit = 100): TaskEvent[] {
    return tasksHandoffs.listTaskEvents(this.ctx, taskId, limit);
  }

  getLatestTaskEvent(taskId: string, type: TaskEventType): TaskEvent | undefined {
    return tasksHandoffs.getLatestTaskEvent(this.ctx, taskId, type);
  }

  listTaskEventsSince(
    workspaceId: string,
    type: string,
    sinceIso: string,
    untilIso?: string,
  ): TaskEvent[] {
    return tasksHandoffs.listTaskEventsSince(this.ctx, workspaceId, type, sinceIso, untilIso);
  }

  hasTaskEventOfType(taskId: string, type: string): boolean {
    return tasksHandoffs.hasTaskEventOfType(this.ctx, taskId, type);
  }

  // --- Handoffs ---

  createHandoff(input: CreateHandoffRecordInput): HandoffEvent {
    return tasksHandoffs.createHandoff(this.ctx, input);
  }

  getHandoff(id: string): HandoffEvent | undefined {
    return tasksHandoffs.getHandoff(this.ctx, id);
  }

  queuedHandoffs(workspaceId: string, paneId: string) {
    return tasksHandoffs.queuedHandoffs(this.ctx, workspaceId, paneId);
  }

  checkHandoff(workspaceId: string, id: string, request: CheckHandoffRequest) {
    return tasksHandoffs.checkHandoff(this.ctx, workspaceId, id, request);
  }

  withdrawHandoff(workspaceId: string, paneId: string, id: string) {
    return tasksHandoffs.withdrawHandoff(this.ctx, workspaceId, paneId, id);
  }

  updateHandoff(
    id: string,
    patch: {
      deliveryStatus?: HandoffDeliveryStatus;
      deliveredAt?: string;
      error?: string | null;
      deliveryError?: string | null;
    },
  ): HandoffEvent | undefined {
    return tasksHandoffs.updateHandoff(this.ctx, id, patch);
  }

  getLatestReviewRequestRound(taskId: string, toPaneId?: string): number {
    return tasksHandoffs.getLatestReviewRequestRound(this.ctx, taskId, toPaneId);
  }

  getSynthesisDeliveryState(
    taskId: string,
    advisorPaneId: string,
    synthesisKey: string,
  ): 'active_or_delivered' | 'failed_only' | 'none' {
    return tasksHandoffs.getSynthesisDeliveryState(this.ctx, taskId, advisorPaneId, synthesisKey);
  }

  getLatestDeliveredSynthesisKeyByPrefix(
    workspaceId: string,
    toPaneId: string,
    prefix: string,
  ): string | undefined {
    return tasksHandoffs.getLatestDeliveredSynthesisKeyByPrefix(
      this.ctx,
      workspaceId,
      toPaneId,
      prefix,
    );
  }

  countHandoffs(workspaceId: string, opts: { taskId?: string } = {}): number {
    return tasksHandoffs.countHandoffs(this.ctx, workspaceId, opts);
  }

  listHandoffs(
    workspaceId: string,
    opts: { taskId?: string; limit?: number; offset?: number; beforeId?: string } = {},
  ): HandoffEvent[] {
    return tasksHandoffs.listHandoffs(this.ctx, workspaceId, opts);
  }

  /**
   * Queries the timestamp of the most recent delivered Advisor watchdog wake in a workspace
   * directly in SQLite so ordinary handoff volume never truncates cooldown persistence.
   */
  getLatestAdvisorWatchdogWakeAt(
    workspaceId: string,
    messagePrefix: string,
  ): string | undefined {
    return tasksHandoffs.getLatestAdvisorWatchdogWakeAt(this.ctx, workspaceId, messagePrefix);
  }

  getLatestNonWatchdogHandoff(
    workspaceId: string,
    watchdogMessagePrefix: string,
  ): { id: string; createdAt: string } | undefined {
    return tasksHandoffs.getLatestNonWatchdogHandoff(
      this.ctx,
      workspaceId,
      watchdogMessagePrefix,
    );
  }

  getLatestNonWatchdogTaskEvent(
    workspaceId: string,
    watchdogMessagePrefix?: string,
  ): { id: string; createdAt: string } | undefined {
    return tasksHandoffs.getLatestNonWatchdogTaskEvent(
      this.ctx,
      workspaceId,
      watchdogMessagePrefix,
    );
  }

  countHandoffsSince(
    workspaceId: string,
    kind: HandoffKind,
    sinceIso: string,
    untilIso?: string,
  ): number {
    return tasksHandoffs.countHandoffsSince(this.ctx, workspaceId, kind, sinceIso, untilIso);
  }

  // --- Patrols & Patrol Runs ---

  listPatrols(workspaceId: string): PatrolConfig[] {
    return patrolsAlertsWebhooks.listPatrols(this.ctx, workspaceId);
  }

  listAllEnabledPatrols(): PatrolConfig[] {
    return patrolsAlertsWebhooks.listAllEnabledPatrols(this.ctx);
  }

  getPatrol(patrolId: string): PatrolConfig | undefined {
    return patrolsAlertsWebhooks.getPatrol(this.ctx, patrolId);
  }

  getPatrolInWorkspace(workspaceId: string, patrolId: string): PatrolConfig | undefined {
    return patrolsAlertsWebhooks.getPatrolInWorkspace(this.ctx, workspaceId, patrolId);
  }

  createPatrol(workspaceId: string, req: CreatePatrolRequest, report?: { repoConfigSynced?: boolean }): PatrolConfig | undefined {
    return patrolsAlertsWebhooks.createPatrol(this.ctx, workspaceId, req, report);
  }

  updatePatrol(
    workspaceId: string,
    patrolId: string,
    req: UpdatePatrolRequest,
    report?: { repoConfigSynced?: boolean },
  ): PatrolConfig | undefined {
    return patrolsAlertsWebhooks.updatePatrol(this.ctx, workspaceId, patrolId, req, report);
  }

  updatePatrolLastRun(
    patrolId: string,
    patch: {
      lastRunAt: string;
      lastOutcome: PatrolOutcome;
      lastOutputHash?: string | null;
    },
  ): PatrolConfig | undefined {
    return patrolsAlertsWebhooks.updatePatrolLastRun(this.ctx, patrolId, patch);
  }

  deletePatrol(workspaceId: string, patrolId: string, report?: { repoConfigSynced?: boolean }): boolean {
    return patrolsAlertsWebhooks.deletePatrol(this.ctx, workspaceId, patrolId, report);
  }

  addPatrolRun(
    run: Omit<PatrolRun, 'id'>,
    nowMs?: number,
    observedLineHashes?: ReadonlySet<string>,
  ): PatrolRun {
    return patrolsAlertsWebhooks.addPatrolRun(this.ctx, run, nowMs, observedLineHashes);
  }

  getPatrolSeenLineHashes(patrolId: string): Set<string> {
    return patrolsAlertsWebhooks.getPatrolSeenLineHashes(this.ctx, patrolId);
  }

  listPatrolRuns(workspaceId: string, limit: number = PATROL_RECENT_RUN_LIMIT): PatrolRun[] {
    return patrolsAlertsWebhooks.listPatrolRuns(this.ctx, workspaceId, limit);
  }

  summarizePatrolRuns(workspaceId: string, sinceIso: string, untilIso: string): DigestPatrolSummary {
    return patrolsAlertsWebhooks.summarizePatrolRuns(this.ctx, workspaceId, sinceIso, untilIso);
  }

  getPatrolStats24h(workspaceId: string, nowMs = Date.now()): PatrolStats24h {
    return patrolsAlertsWebhooks.getPatrolStats24h(this.ctx, workspaceId, nowMs);
  }

  listPatrolRunsSince(
    workspaceId: string,
    sinceIso: string,
    untilIso?: string,
  ): PatrolRun[] {
    return patrolsAlertsWebhooks.listPatrolRunsSince(this.ctx, workspaceId, sinceIso, untilIso);
  }

  patrolObservations(id: string, count: number) {
    return patrolsAlertsWebhooks.patrolObservations(this.ctx, id, count);
  }

  findRecentTriggeredRunByHash(
    patrolId: string,
    outputHash: string,
    sinceIso: string,
  ): PatrolRun | undefined {
    return patrolsAlertsWebhooks.findRecentTriggeredRunByHash(
      this.ctx,
      patrolId,
      outputHash,
      sinceIso,
    );
  }

  findRecentRunByHash(
    patrolId: string,
    outputHash: string,
    sinceIso: string,
    outcomes: readonly PatrolOutcome[] = ['triggered', 'error'],
  ): PatrolRun | undefined {
    return patrolsAlertsWebhooks.findRecentRunByHash(
      this.ctx,
      patrolId,
      outputHash,
      sinceIso,
      outcomes,
    );
  }

  // --- Alerts ---

  findUnacknowledgedAlertByFingerprint(
    workspaceId: string,
    fingerprint: string,
  ): Alert | undefined {
    return patrolsAlertsWebhooks.findUnacknowledgedAlertByFingerprint(
      this.ctx,
      workspaceId,
      fingerprint,
    );
  }

  createAlert(input: CreateAlertRecordInput): Alert {
    return patrolsAlertsWebhooks.createAlert(this.ctx, input);
  }

  upsertUnacknowledgedAlertByFingerprint(
    input: CreateAlertRecordInput & { fingerprint: string },
  ): { alert: Alert; created: boolean } {
    return patrolsAlertsWebhooks.upsertUnacknowledgedAlertByFingerprint(this.ctx, input);
  }

  getAlert(alertId: string): Alert | undefined {
    return patrolsAlertsWebhooks.getAlert(this.ctx, alertId);
  }

  listAlerts(
    workspaceId: string,
    opts: { unacknowledgedOnly?: boolean; limit?: number; beforeId?: string } = {},
  ): Alert[] {
    return patrolsAlertsWebhooks.listAlerts(this.ctx, workspaceId, opts);
  }

  listAlertCounts(): Map<string, { count: number; latestId: string }> {
    // SQLite takes the bare id from the row producing the unique MAX(rowid).
    const rows = this.stmt('SELECT workspace_id, COUNT(*) AS n, id, MAX(rowid) FROM alerts WHERE acknowledged = 0 GROUP BY workspace_id').all();
    return new Map(rows.map(row => [String(row.workspace_id), { count: Number(row.n), latestId: String(row.id) }]));
  }

  acknowledgeAllAlerts(workspaceId: string, beforeId: string): Alert[] {
    return patrolsAlertsWebhooks.acknowledgeAllAlerts(this.ctx, workspaceId, beforeId);
  }

  countUnacknowledgedAlerts(workspaceId: string): number {
    return patrolsAlertsWebhooks.countUnacknowledgedAlerts(this.ctx, workspaceId);
  }

  listUnacknowledgedAlertsByKinds(
    workspaceId: string,
    kinds: readonly AlertKind[],
  ): Alert[] {
    return patrolsAlertsWebhooks.listUnacknowledgedAlertsByKinds(this.ctx, workspaceId, kinds);
  }

  hasUnacknowledgedAlertKinds(workspaceId: string, kinds: readonly AlertKind[]): boolean {
    return patrolsAlertsWebhooks.hasUnacknowledgedAlertKinds(this.ctx, workspaceId, kinds);
  }

  acknowledgeAlert(workspaceId: string, alertId: string): Alert | undefined {
    return patrolsAlertsWebhooks.acknowledgeAlert(this.ctx, workspaceId, alertId);
  }

  acknowledgeAlertsByTask(
    workspaceId: string,
    taskId: string,
    kinds?: readonly AlertKind[],
  ): Alert[] {
    return patrolsAlertsWebhooks.acknowledgeAlertsByTask(this.ctx, workspaceId, taskId, kinds);
  }

  acknowledgeAlertsByFingerprint(workspaceId: string, fingerprint: string): Alert[] {
    return patrolsAlertsWebhooks.acknowledgeAlertsByFingerprint(this.ctx, workspaceId, fingerprint);
  }

  acknowledgePanePermissionAlerts(workspaceId: string, paneId: string): Alert[] {
    return patrolsAlertsWebhooks.acknowledgePanePermissionAlerts(this.ctx, workspaceId, paneId);
  }

  // --- Outbound Webhook Targets ---

  listWebhookTargets(): WebhookTarget[] {
    return patrolsAlertsWebhooks.listWebhookTargets(this.ctx);
  }

  getWebhookTarget(id: string): WebhookTarget | undefined {
    return patrolsAlertsWebhooks.getWebhookTarget(this.ctx, id);
  }

  getWebhookTargetWithSecret(id: string): WebhookTargetWithSecret | undefined {
    return patrolsAlertsWebhooks.getWebhookTargetWithSecret(this.ctx, id);
  }

  listEnabledWebhookTargetsForWorkspace(workspaceId: string): WebhookTargetWithSecret[] {
    return patrolsAlertsWebhooks.listEnabledWebhookTargetsForWorkspace(this.ctx, workspaceId);
  }

  createWebhookTarget(req: CreateWebhookRequest): WebhookTarget {
    return patrolsAlertsWebhooks.createWebhookTarget(this.ctx, req);
  }

  updateWebhookTarget(id: string, req: UpdateWebhookRequest): WebhookTarget | undefined {
    return patrolsAlertsWebhooks.updateWebhookTarget(this.ctx, id, req);
  }

  deleteWebhookTarget(id: string): boolean {
    return patrolsAlertsWebhooks.deleteWebhookTarget(this.ctx, id);
  }

  recordWebhookDeliveryResult(
    id: string,
    result: {
      ok: boolean;
      statusCode?: number;
      error?: string;
      deliveredAt?: string;
    },
  ): WebhookTarget | undefined {
    return patrolsAlertsWebhooks.recordWebhookDeliveryResult(this.ctx, id, result);
  }
}
