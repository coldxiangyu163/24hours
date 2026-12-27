import {
  HANDOFF_WITHDRAWN_REASON,
  isSafeHttpUrl,
  isTaskStatus,
  type Alert,
  type CheckHandoffRequest,
  type CreateTaskRequest,
  type HandoffDeliveryStatus,
  type HandoffEvent,
  type HandoffKind,
  type QueuedHandoff,
  type Task,
  type TaskAttachment,
  type TaskEvent,
  type TaskEventType,
  type TaskHistoryEntry,
  type TaskStatus,
  type WorkspaceConfig,
} from '@24hours/shared';
import { DaemonHttpError } from '../../errors.js';
import { newId } from '../../execUtil.js';
import type {
  CreateHandoffRecordInput,
  InternalTaskUpdatePatch,
  StoreContext,
} from '../context.js';
import {
  asOptionalNumber,
  asOptionalString,
  asTrimmedOptionalString,
  mapHandoff,
  mapTask,
  mapTaskEvent,
  nextWorkspaceUpdatedAt,
  normalizeAttachments,
  parseJson,
  resolveNullableString,
  type Row,
} from '../rowMappers.js';

// --- Tasks & Task Events ---

export interface TaskQuery {
  includeArchived?: boolean;
  status?: TaskStatus;
  limit?: number;
  compact?: boolean;
  ids?: string[];
  activeAndBound?: string[];
}

const compactColumns = `id, workspace_id, seq, title, conclusion, status, priority, source,
  labels_json, archived, assigned_pane_id, branch_name, review_round, max_review_rounds,
  verified_sha, reviewed_sha, merged_sha, pr_url, pr_number, pr_draft, created_at, updated_at,
  CASE WHEN json_extract(last_review_verdict_json, '$.decision') IS NOT NULL
    THEN json_object('decision', json_extract(last_review_verdict_json, '$.decision'))
    WHEN json_extract(review_verdicts_json, '$[#-1].decision') IS NOT NULL
    THEN json_object('decision', json_extract(review_verdicts_json, '$[#-1].decision'))
  END AS last_review_verdict_json,
  (SELECT json_object('deliveryOrderId', o.external_id) FROM work_orders o
    WHERE o.task_id = tasks.id AND o.workspace_id = tasks.workspace_id) AS metadata_json`;

// Keep the legacy per-task vote and mergedSha fallbacks. A recent event can belong to an
// older, archived task. Unrelated descriptions, attachments and check output are never read.
export function digestTasks(ctx: StoreContext, workspaceId: string, since: string, until: string) {
  const rows = ctx.stmt(`SELECT id, workspace_id, seq, title, conclusion, status, archived, branch_name,
      review_round, verified_sha, reviewed_sha, merged_sha, created_at, updated_at,
      last_review_verdict_json, review_verdicts_json, CASE WHEN status = 'ready' THEN metadata_json END AS metadata_json
    FROM tasks WHERE rowid IN (
      SELECT rowid FROM tasks WHERE workspace_id = $ws AND status = 'ready' AND archived = 0
      UNION SELECT rowid FROM tasks WHERE workspace_id = $ws AND status = 'done'
        AND merged_sha IS NOT NULL AND updated_at >= date($since, '-1 day') AND updated_at < date($until, '+2 days')
      UNION SELECT rowid FROM tasks WHERE workspace_id = $ws AND last_vote_at >= $since
      UNION SELECT t.rowid FROM task_events e JOIN tasks t ON t.id = e.task_id AND t.workspace_id = e.workspace_id
        WHERE e.workspace_id = $ws AND e.type = 'merged' AND e.created_at BETWEEN $since AND $until
    ) ORDER BY updated_at DESC`).all({ $ws: workspaceId, $since: since, $until: until });
  return rows.map(row => mapTask(row));
}

export function listTasks(
  ctx: StoreContext,
  workspaceId: string,
  opts: TaskQuery = {},
): { tasks: Task[]; total?: number; truncated?: boolean } {
  const clauses = ['workspace_id = ?'];
  const params: Array<string | number> = [workspaceId];

  if (!opts.includeArchived) {
    clauses.push('archived = 0');
  }
  if (opts.status) {
    clauses.push('status = ?');
    params.push(opts.status);
  }

  if (opts.activeAndBound) {
    const bound = opts.activeAndBound;
    clauses.push(bound.length ? `((archived = 0 AND status <> 'done') OR id IN (${bound.map(() => '?').join(',')}))`
      : "archived = 0 AND status <> 'done'");
    params.push(...bound);
  }
  if (opts.ids) {
    clauses.push(`id IN (${opts.ids.map(() => '?').join(',')})`);
    params.push(...opts.ids);
  }
  const where = clauses.join(' AND ');
  const query = `SELECT ${opts.compact ? compactColumns : '*'} FROM tasks WHERE ${where} ORDER BY updated_at DESC`;
  const rows = (opts.limit === undefined ? ctx.stmt(query).all(...params)
    : ctx.stmt(query + ' LIMIT ?').all(...params, opts.limit)) as Row[];
  const tasks = rows.map(mapTask);
  if (opts.limit === undefined) return { tasks };
  const total = tasks.length < opts.limit ? tasks.length
    : Number(ctx.stmt(`SELECT count(*) AS n FROM tasks WHERE ${where}`).get(...params)!.n);
  return { tasks, total, truncated: tasks.length < total };
}

// The cross-workspace inbox never needs descriptions, attachments, terminal
// output, verification logs, or the full history of review verdicts.
export function listAttentionTasks(ctx: StoreContext, workspaceId: string): Task[] {
  const rows = ctx.stmt(`SELECT id, workspace_id, seq, title, status, priority, source,
      archived, branch_name, worktree_path, review_round, max_review_rounds, created_at, updated_at,
      CASE WHEN last_review_verdict_json IS NOT NULL
        THEN json_object('decision', json_extract(last_review_verdict_json, '$.decision')) END AS last_review_verdict_json,
      json_object('userFeedback', metadata_json -> 'userFeedback',
        'deliveryOrderId', (SELECT external_id FROM work_orders WHERE task_id = tasks.id AND workspace_id = tasks.workspace_id),
        'externalPr', metadata_json -> 'externalPr',
        'escalatedToAdvisor', metadata_json -> 'escalatedToAdvisor') AS metadata_json
    FROM tasks WHERE workspace_id = ? AND archived = 0 AND status <> 'done' AND merged_sha IS NULL
    ORDER BY updated_at DESC, seq DESC`).all(workspaceId);
  return rows.map(mapTask);
}

export function taskHistory(ctx: StoreContext, workspaceId: string): TaskHistoryEntry[] {
  const rows = ctx.stmt(`SELECT id, seq, title, status, branch_name, archived,
      json_type(metadata_json, '$.externalPr') = 'object' AS external
    FROM tasks WHERE workspace_id = ? AND (archived = 1 OR status = 'done') ORDER BY updated_at DESC, seq DESC`).all(workspaceId);
  return rows.map(row => ({
    id: String(row.id), seq: asOptionalNumber(row.seq), title: String(row.title),
    status: row.status as TaskStatus, branchName: asOptionalString(row.branch_name),
    archived: Boolean(row.archived), external: Boolean(row.external),
  }));
}

export function listOpenExternalPrTasks(ctx: StoreContext, workspaceId: string): Task[] {
  const rows = ctx.stmt(`
    SELECT * FROM tasks
    WHERE workspace_id = ? AND archived = 0 AND status <> 'done'
      AND json_type(metadata_json, '$.externalPr') = 'object'
  `).all(workspaceId) as Row[];
  return rows.map((row) => mapTask(row));
}

export function* attachmentPaths(ctx: StoreContext): IterableIterator<string> {
  const rows = ctx.stmt(`
      SELECT attachments_json FROM tasks WHERE attachments_json <> '[]'
      UNION ALL
      SELECT attachments_json FROM handoffs
      WHERE attachments_json <> '[]' AND delivery_status NOT IN ('cancelled', 'failed')
    `)
    .iterate();
  for (const row of rows) {
    const attachments = parseJson<TaskAttachment[]>(row.attachments_json, []);
    if (!Array.isArray(attachments)) continue;
    for (const attachment of attachments) {
      const path = typeof attachment?.path === 'string' ? attachment.path.trim() : '';
      if (path) yield path;
    }
  }
}

export function getTask(ctx: StoreContext, taskId: string): Task | undefined {
  const row = ctx.stmt('SELECT * FROM tasks WHERE id = ?').get(taskId) as Row | undefined;
  return row ? mapTask(row) : undefined;
}

/**
 * Resolves a task inside `workspaceId` by either exact `task.id` OR workspace-scoped
 * short sequence reference (`#1`, `1`, `#12`, `12`).
 */
export function resolveTask(
  ctx: StoreContext,
  workspaceId: string,
  taskRef: string,
): Task | undefined {
  const trimmed = taskRef.trim();
  if (!trimmed) return undefined;

  const byId = ctx.stmt('SELECT * FROM tasks WHERE workspace_id = ? AND id = ?')
    .get(workspaceId, trimmed) as Row | undefined;
  if (byId) return mapTask(byId);

  const seqMatch = trimmed.match(/^#?([1-9]\d*)$/);
  if (seqMatch) {
    const seq = Number.parseInt(seqMatch[1], 10);
    if (Number.isSafeInteger(seq) && seq > 0) {
      const bySeq = ctx.stmt('SELECT * FROM tasks WHERE workspace_id = ? AND seq = ? LIMIT 1')
        .get(workspaceId, seq) as Row | undefined;
      if (bySeq) return mapTask(bySeq);
    }
  }

  return undefined;
}

export function getTaskInWorkspace(
  ctx: StoreContext,
  workspaceId: string,
  taskRef: string,
): Task | undefined {
  return ctx.resolveTask(workspaceId, taskRef);
}

export function findTaskByFingerprint(
  ctx: StoreContext,
  workspaceId: string,
  fingerprint: string,
): Task | undefined {
  const row = ctx.stmt(
      "SELECT * FROM tasks WHERE workspace_id = ? AND fingerprint = ? AND archived = 0 AND status <> 'done' ORDER BY created_at DESC LIMIT 1",
    )
    .get(workspaceId, fingerprint) as Row | undefined;
  return row ? mapTask(row) : undefined;
}

export function findExternalPrTask(
  ctx: StoreContext,
  workspaceId: string,
  repo: string,
  number: number,
): Task | undefined {
  const row = ctx.stmt(`
    SELECT * FROM tasks
    WHERE workspace_id = ? AND archived = 0
      AND lower(json_extract(metadata_json, '$.externalPr.repo')) = ?
      AND json_extract(metadata_json, '$.externalPr.number') = ?
    ORDER BY updated_at DESC LIMIT 1
  `).get(workspaceId, repo.toLowerCase(), number) as Row | undefined;
  return row ? mapTask(row) : undefined;
}

export function getTaskByCreationRequest(ctx: StoreContext, workspaceId: string, requestId: string) {
  const row = ctx.stmt('SELECT * FROM tasks WHERE workspace_id = ? AND creation_request_id = ?')
    .get(workspaceId, requestId.trim()) as Row | undefined;
  return row ? mapTask(row) : undefined;
}

export function createTaskOnce(
  ctx: StoreContext,
  workspaceId: string,
  req: CreateTaskRequest,
  actor = 'user',
): { task: Task; recovered: boolean } | undefined {
  const workspace = ctx.getWorkspace(workspaceId);
  if (!workspace) return undefined;
  return ctx.runInTransaction(() => {
    // Check and allocate a sequence in the same write transaction. Storing
    // the key on the card survives restarts and releases it on deletion.
    if (req.clientRequestId) {
      const task = getTaskByCreationRequest(ctx, workspaceId, req.clientRequestId);
      if (task) return { task, recovered: true };
    }
    return { task: insertTask(ctx, workspace, req.title.trim(), req, actor), recovered: false };
  });
}

function insertTask(
  ctx: StoreContext,
  workspace: WorkspaceConfig,
  title: string,
  req: Omit<CreateTaskRequest, 'title'>,
  actor: string,
): Task {
  const workspaceId = workspace.id;

  const id = newId('task');
  const now = new Date().toISOString();
  const status: TaskStatus = req.status && isTaskStatus(req.status) ? req.status : 'inbox';
  const maxReviewRounds = req.maxReviewRounds ?? workspace.maxReviewRounds;
  const conclusion = asTrimmedOptionalString(req.conclusion) ?? null;

  const seqRows = ctx.stmt(
      `UPDATE workspaces
       SET last_task_seq = MAX(
         last_task_seq,
         COALESCE((SELECT MAX(seq) FROM tasks WHERE workspace_id = workspaces.id), 0)
       ) + 1
       WHERE id = ?
       RETURNING last_task_seq`,
    )
    .all(workspaceId) as Row[];
  const seqRow = seqRows[0];
  if (!seqRow) throw new Error(`Workspace ${workspaceId} disappeared during task creation.`);
  const seq = Number(seqRow.last_task_seq);

  const attachments = normalizeAttachments(req.attachments);
  const metadata = req.metadata ? { ...req.metadata } : {};
  if (req.requireReview !== undefined) metadata.requireReview = req.requireReview === true;
  if (req.requireVerification !== undefined) metadata.requireVerification = req.requireVerification === true;
  ctx.stmt(
      `INSERT INTO tasks (
        id, workspace_id, seq, title, description, conclusion, status, priority, source, source_ref,
        labels_json, attachments_json, archived, assigned_pane_id, branch_name, worktree_path,
        review_round, max_review_rounds, review_verdicts_json, fingerprint, metadata_json,
        created_at, updated_at, creation_request_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, 0, ?, NULL, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      workspaceId,
      seq,
      title,
      req.description ?? '',
      conclusion,
      status,
      req.priority ?? 'medium',
      req.source ?? 'manual',
      req.sourceRef ?? null,
      JSON.stringify(req.labels ?? []),
      JSON.stringify(attachments),
      req.assignedPaneId ?? null,
      req.branchName ?? null,
      maxReviewRounds,
      req.fingerprint ?? null,
      Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null,
      now,
      now,
      req.clientRequestId?.trim() || null,
    );

  addTaskEvent(ctx, {
    taskId: id,
    workspaceId,
    type: 'created',
    actor,
    summary: `Task created in ${status}`,
  });

  return getTask(ctx, id)!;
}

export function transferTask(
  ctx: StoreContext,
  sourceWorkspace: WorkspaceConfig,
  checkedSource: Task,
  targetWorkspaceId: string,
):
  | { source: Task; task: Task; acknowledgedAlerts: Alert[] }
  | 'source_missing'
  | 'source_changed'
  | 'target_missing' {
  return ctx.runInTransaction(() => {
    // The async Git and PTY checks apply only to this exact row and checkout association.
    const source = getTask(ctx, checkedSource.id);
    if (!source || source.workspaceId !== sourceWorkspace.id) return 'source_missing';
    const currentWorkspace = ctx.getWorkspace(source.workspaceId);
    if (!currentWorkspace) return 'source_missing';
    if (
      source.branchName !== checkedSource.branchName ||
      source.worktreePath !== checkedSource.worktreePath ||
      currentWorkspace.repoPath !== sourceWorkspace.repoPath ||
      currentWorkspace.defaultBranch !== sourceWorkspace.defaultBranch ||
      currentWorkspace.worktreeBaseDir !== sourceWorkspace.worktreeBaseDir
    ) {
      return 'source_changed';
    }

    const destination = ctx.getWorkspace(targetWorkspaceId);
    if (!destination) return 'target_missing';
    const task = insertTask(
      ctx,
      destination,
      source.title,
      {
        description: source.description,
        priority: source.priority,
        source: source.source,
        sourceRef: source.sourceRef,
        labels: source.labels,
        attachments: source.attachments,
      },
      'user',
    );
    addTaskEvent(ctx, {
      taskId: task.id,
      workspaceId: destination.id,
      type: 'transferred_from',
      actor: 'user',
      summary: `Transferred from ${currentWorkspace.name} (${source.seq === undefined ? source.id : `#${source.seq}`})`,
      payload: {
        sourceWorkspaceId: source.workspaceId,
        sourceTaskId: source.id,
        sourceTaskSeq: source.seq,
      },
    });
    const acknowledgedAlerts = ctx.acknowledgeAlertsByTask(source.workspaceId, source.id);
    if (!deleteTaskById(ctx, source.workspaceId, source.id)) {
      throw new Error(`Could not delete source task ${source.id} during transfer.`);
    }
    return { source, task, acknowledgedAlerts };
  });
}

export function updateTask(
  ctx: StoreContext,
  workspaceId: string,
  taskRef: string,
  patch: InternalTaskUpdatePatch,
  actor = 'user',
): Task | undefined {
  return updateTaskWith(ctx, workspaceId, taskRef, patch, actor, (_previous, updated) => updated);
}

/** Run synchronous database writes alongside the task update and return their result after commit. */
export function updateTaskWith<T>(
  ctx: StoreContext,
  workspaceId: string,
  taskRef: string,
  patch: InternalTaskUpdatePatch,
  actor: string,
  afterUpdate: (previous: Task, updated: Task) => T,
): T | undefined {
  return ctx.runInTransaction(() => {
    const previous = ctx.resolveTask(workspaceId, taskRef);
    if (!previous) return undefined;
    return afterUpdate(previous, writeTask(ctx, previous, patch, actor));
  });
}

function writeTask(
  ctx: StoreContext,
  existing: Task,
  patch: InternalTaskUpdatePatch,
  actor: string,
): Task {
  const { id: resolvedTaskId, workspaceId } = existing;

  const now = nextWorkspaceUpdatedAt(existing.updatedAt);
  const title = patch.title !== undefined ? patch.title.trim() : existing.title;
  const description = patch.description !== undefined ? patch.description : existing.description;
  let conclusion: string | null;
  if (patch.conclusion === undefined) {
    conclusion = existing.conclusion ?? null;
  } else if (patch.conclusion === null) {
    conclusion = null;
  } else {
    const trimmed = patch.conclusion.trim();
    conclusion = trimmed.length > 0 ? trimmed : null;
  }
  const status = patch.status !== undefined ? patch.status : existing.status;
  const priority = patch.priority !== undefined ? patch.priority : existing.priority;
  const labels = patch.labels !== undefined ? patch.labels : existing.labels;
  const attachments =
    patch.attachments !== undefined
      ? normalizeAttachments(patch.attachments)
      : (existing.attachments ?? []);
  const archived = patch.archived !== undefined ? patch.archived : existing.archived;
  const assignedPaneId = resolveNullableString(patch.assignedPaneId, existing.assignedPaneId, {
    trim: true,
  });
  const branchName = resolveNullableString(patch.branchName, existing.branchName, {
    trim: true,
  });
  const worktreePath = resolveNullableString(patch.worktreePath, existing.worktreePath, {
    trim: true,
  });
  const reviewRound = patch.reviewRound !== undefined ? patch.reviewRound : existing.reviewRound;
  const maxReviewRounds =
    patch.maxReviewRounds !== undefined ? patch.maxReviewRounds : existing.maxReviewRounds;
  const verifiedSha = resolveNullableString(patch.verifiedSha, existing.verifiedSha, {
    trim: true,
  });
  const reviewedSha = resolveNullableString(patch.reviewedSha, existing.reviewedSha, {
    trim: true,
  });
  const mergedSha = resolveNullableString(patch.mergedSha, existing.mergedSha, { trim: true });
  const lastVerifyResult =
    patch.lastVerifyResult !== undefined
      ? (patch.lastVerifyResult ?? undefined)
      : existing.lastVerifyResult;
  const lastReviewVerdict =
    patch.lastReviewVerdict !== undefined
      ? (patch.lastReviewVerdict ?? undefined)
      : existing.lastReviewVerdict;
  const reviewVerdicts =
    patch.reviewVerdicts !== undefined
      ? (patch.reviewVerdicts ?? undefined)
      : existing.reviewVerdicts;
  let metadata =
    patch.metadata === undefined ? existing.metadata : (patch.metadata ?? undefined);
  if (patch.requireReview !== undefined || patch.requireVerification !== undefined) {
    const next = { ...(metadata ?? {}) };
    if (patch.requireReview !== undefined) next.requireReview = patch.requireReview === true;
    if (patch.requireVerification !== undefined) next.requireVerification = patch.requireVerification === true;
    metadata = Object.keys(next).length > 0 ? next : undefined;
  }

  ctx.stmt(
      `UPDATE tasks SET
        title = ?, description = ?, conclusion = ?, status = ?, priority = ?, labels_json = ?,
        attachments_json = ?, archived = ?, assigned_pane_id = ?, branch_name = ?, worktree_path = ?,
        review_round = ?, max_review_rounds = ?, verified_sha = ?, reviewed_sha = ?,
        merged_sha = ?, last_verify_result_json = ?, last_review_verdict_json = ?,
        review_verdicts_json = ?, metadata_json = ?, updated_at = ?
       WHERE workspace_id = ? AND id = ?`,
    )
    .run(
      title,
      description,
      conclusion,
      status,
      priority,
      JSON.stringify(labels),
      JSON.stringify(attachments),
      archived ? 1 : 0,
      assignedPaneId ?? null,
      branchName ?? null,
      worktreePath ?? null,
      reviewRound,
      maxReviewRounds,
      verifiedSha ?? null,
      reviewedSha ?? null,
      mergedSha ?? null,
      lastVerifyResult ? JSON.stringify(lastVerifyResult) : null,
      lastReviewVerdict ? JSON.stringify(lastReviewVerdict) : null,
      reviewVerdicts ? JSON.stringify(reviewVerdicts) : null,
      metadata ? JSON.stringify(metadata) : null,
      now,
      workspaceId,
      resolvedTaskId,
    );

  if (status !== existing.status) {
    addTaskEvent(ctx, {
      taskId: resolvedTaskId,
      workspaceId,
      type: 'status_changed',
      actor,
      summary: `Moved from ${existing.status} to ${status}`,
      payload: { from: existing.status, to: status },
    });
  }
  if (archived !== existing.archived) {
    addTaskEvent(ctx, {
      taskId: resolvedTaskId,
      workspaceId,
      type: archived ? 'archived' : 'unarchived',
      actor,
      summary: archived ? 'Task archived' : 'Task unarchived',
    });
  }
  if (assignedPaneId !== existing.assignedPaneId && assignedPaneId) {
    addTaskEvent(ctx, {
      taskId: resolvedTaskId,
      workspaceId,
      type: 'assigned',
      actor,
      summary: `Assigned to pane ${assignedPaneId}`,
      payload: { assignedPaneId },
    });
  }

  return getTask(ctx, resolvedTaskId)!;
}

export function recordTaskPrExport(
  ctx: StoreContext,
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
  const existing = getTaskInWorkspace(ctx, workspaceId, taskId);
  if (!existing) {
    throw new DaemonHttpError(404, 'TASK_NOT_FOUND', `Task ${taskId} not found.`);
  }
  const cleanUrl = pr.prUrl.trim();
  if (!isSafeHttpUrl(cleanUrl)) {
    throw new DaemonHttpError(
      400,
      'INVALID_PR_URL',
      'PR URL must be a valid http:// or https:// URL without credentials.',
    );
  }
  const prNumber =
    typeof pr.prNumber === 'number' && Number.isInteger(pr.prNumber) && pr.prNumber > 0
      ? pr.prNumber
      : null;
  const now = nextWorkspaceUpdatedAt(existing.updatedAt);
  const prCreatedAt = pr.prCreatedAt ?? existing.prCreatedAt ?? now;

  ctx.writeWorkspaceChild(workspaceId, () =>
    Number(
      ctx.stmt(
        `UPDATE tasks
         SET pr_url = ?, pr_number = ?, pr_draft = ?, pr_head_sha = ?,
             pr_remote = ?, pr_base_branch = ?, pr_created_at = ?, updated_at = ?
         WHERE workspace_id = ? AND id = ?`,
      ).run(
        cleanUrl,
        prNumber,
        pr.prDraft ? 1 : 0,
        pr.prHeadSha,
        pr.prRemote,
        pr.prBaseBranch,
        prCreatedAt,
        now,
        workspaceId,
        existing.id,
      ).changes,
    ) > 0,
  );

  const actionVerb = pr.alreadyExisted ? 'Synced existing' : 'Exported';
  const draftTag = pr.prDraft ? 'Draft ' : '';
  const numberTag = prNumber !== null ? ` #${prNumber}` : '';
  addTaskEvent(ctx, {
    taskId: existing.id,
    workspaceId,
    type: 'pr_exported',
    actor: pr.actor ?? 'human',
    summary: `${actionVerb} ${draftTag}PR${numberTag} (${pr.prRemote}/${pr.prBaseBranch} @ ${pr.prHeadSha.slice(0, 7)})`,
    payload: {
      prUrl: cleanUrl,
      ...(prNumber !== null ? { prNumber } : {}),
      prDraft: pr.prDraft,
      prHeadSha: pr.prHeadSha,
      prRemote: pr.prRemote,
      prBaseBranch: pr.prBaseBranch,
      alreadyExisted: Boolean(pr.alreadyExisted),
    },
  });

  return getTaskInWorkspace(ctx, workspaceId, existing.id)!;
}

export function deleteTask(ctx: StoreContext, workspaceId: string, taskRef: string): boolean {
  return deleteTaskWithAlerts(ctx, workspaceId, taskRef).deleted;
}

export function deleteTaskWithAlerts(
  ctx: StoreContext,
  workspaceId: string,
  taskRef: string,
): { deleted: boolean; acknowledgedAlerts: Alert[] } {
  return ctx.runInTransaction(
    () => {
      const task = ctx.resolveTask(workspaceId, taskRef);
      if (!task) return { deleted: false, acknowledgedAlerts: [] };

      const acknowledgedAlerts = ctx.acknowledgeAlertsByTask(workspaceId, task.id);
      const deleted = deleteTaskById(ctx, workspaceId, task.id);
      return { deleted, acknowledgedAlerts: deleted ? acknowledgedAlerts : [] };
    },
    ({ deleted }) => deleted,
  );
}

function deleteTaskById(ctx: StoreContext, workspaceId: string, taskId: string): boolean {
  const res = ctx.stmt('DELETE FROM tasks WHERE workspace_id = ? AND id = ?')
    .run(workspaceId, taskId);
  return Number(res.changes ?? 0) > 0;
}

export function addTaskEvent(
  ctx: StoreContext,
  input: {
    taskId: string;
    workspaceId: string;
    type: TaskEventType;
    actor: string;
    summary: string;
    payload?: Record<string, unknown>;
  },
): TaskEvent {
  const id = newId('evt');
  const createdAt = new Date().toISOString();
  ctx.stmt(
      `INSERT INTO task_events (id, task_id, workspace_id, type, actor, summary, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.taskId,
      input.workspaceId,
      input.type,
      input.actor,
      input.summary,
      input.payload ? JSON.stringify(input.payload) : null,
      createdAt,
    );

  return {
    id,
    taskId: input.taskId,
    workspaceId: input.workspaceId,
    type: input.type,
    actor: input.actor,
    summary: input.summary,
    payload: input.payload,
    createdAt,
  };
}

export function listTaskEvents(ctx: StoreContext, taskId: string, limit = 100): TaskEvent[] {
  const rows = ctx.stmt('SELECT * FROM task_events WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .all(taskId, limit) as Row[];
  return rows.reverse().map((row) => mapTaskEvent(row));
}

export function getLatestTaskEvent(
  ctx: StoreContext,
  taskId: string,
  type: TaskEventType,
): TaskEvent | undefined {
  const row = ctx.stmt(
    'SELECT * FROM task_events WHERE task_id = ? AND type = ? ORDER BY rowid DESC LIMIT 1',
  ).get(taskId, type) as Row | undefined;
  return row ? mapTaskEvent(row) : undefined;
}

export function listTaskEventsSince(
  ctx: StoreContext,
  workspaceId: string,
  type: string,
  sinceIso: string,
  untilIso?: string,
): TaskEvent[] {
  const rows = (
    untilIso
      ? ctx.stmt(
          'SELECT * FROM task_events WHERE workspace_id = ? AND type = ? AND created_at >= ? AND created_at <= ? ORDER BY created_at DESC',
        ).all(workspaceId, type, sinceIso, untilIso)
      : ctx.stmt(
          'SELECT * FROM task_events WHERE workspace_id = ? AND type = ? AND created_at >= ? ORDER BY created_at DESC',
        ).all(workspaceId, type, sinceIso)
  ) as Row[];
  return rows.map((row) => mapTaskEvent(row));
}

export function hasTaskEventOfType(ctx: StoreContext, taskId: string, type: string): boolean {
  const row = ctx.stmt(
      'SELECT 1 AS found FROM task_events WHERE task_id = ? AND type = ? LIMIT 1',
    )
    .get(taskId, type) as { found?: number } | undefined;
  return Boolean(row?.found);
}

// --- Handoffs ---

export function createHandoff(ctx: StoreContext, input: CreateHandoffRecordInput): HandoffEvent {
  const id = newId('hof');
  const createdAt = new Date().toISOString();
  const deliveryStatus: HandoffDeliveryStatus = input.deliveryStatus ?? 'queued';
  const effectiveError = input.deliveryError ?? input.error ?? null;

  const attachments = normalizeAttachments(input.attachments);
  const row = ctx.stmt(
      `INSERT INTO handoffs (
        id, workspace_id, task_id, from_pane_id, from_role, to_pane_id, to_role,
        kind, message, attachments_json, round, synthesis_key, max_rounds, escalated_to_advisor, delivery_status,
        respect_draft_shield, wait_for_idle, delivered_at, error, delivery_error, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    )
    .get(
      id,
      input.workspaceId,
      input.taskId ?? null,
      input.fromPaneId ?? null,
      input.fromRole ?? null,
      input.toPaneId,
      input.toRole,
      input.kind,
      input.message,
      JSON.stringify(attachments),
      input.round ?? null,
      input.synthesisKey ?? null,
      input.maxRounds ?? null,
      input.escalatedToAdvisor ? 1 : 0,
      deliveryStatus,
      (input.respectDraftShield ?? true) ? 1 : 0,
      (input.waitForIdle ?? false) ? 1 : 0,
      input.deliveredAt ?? null,
      effectiveError,
      effectiveError,
      createdAt,
    ) as Row;
  return mapHandoff(row);
}

export function getHandoff(ctx: StoreContext, id: string): HandoffEvent | undefined {
  const row = ctx.stmt('SELECT * FROM handoffs WHERE id = ?').get(id) as Row | undefined;
  return row ? mapHandoff(row) : undefined;
}

export function queuedHandoffs(ctx: StoreContext, workspaceId: string, paneId: string) {
  const rows = ctx.stmt(`SELECT id, task_id AS taskId, from_role AS fromRole, kind,
      created_at AS createdAt, delivery_status AS deliveryStatus FROM handoffs
    WHERE workspace_id = ? AND to_pane_id = ? AND write_pending = 0
      AND delivery_status <> 'delivered' AND delivery_status IN ('queued', 'waiting_draft_shield', 'waiting_idle')
    ORDER BY created_at, rowid`).all(workspaceId, paneId);
  return rows.map(row => ({
    id: String(row.id), taskId: asOptionalString(row.taskId),
    fromRole: asOptionalString(row.fromRole) as QueuedHandoff['fromRole'],
    createdAt: String(row.createdAt), kind: row.kind as HandoffKind,
    deliveryStatus: row.deliveryStatus as QueuedHandoff['deliveryStatus'],
  }));
}

export function withdrawHandoff(ctx: StoreContext, workspaceId: string, paneId: string, id: string) {
  const row = ctx.stmt(`UPDATE handoffs SET delivery_version = delivery_version + 1,
      delivery_status = 'cancelled', error = ?, delivery_error = ?
    WHERE workspace_id = ? AND to_pane_id = ? AND id = ? AND write_pending = 0 AND delivered_at IS NULL
      AND delivery_status IN ('queued', 'waiting_draft_shield', 'waiting_idle') RETURNING *`)
    .get(HANDOFF_WITHDRAWN_REASON, HANDOFF_WITHDRAWN_REASON, workspaceId, paneId, id);
  return row ? mapHandoff(row) : undefined;
}

// A check is a reversible reminder preference for this exact receipt. Never
// change the delivery outcome, task state, review round or the terminal queue.
export function checkHandoff(ctx: StoreContext, workspaceId: string, id: string, request: CheckHandoffRequest) {
  const { taskId, expectedVersion, checked } = request;
  const row = ctx.stmt(`UPDATE handoffs SET delivery_checked_at = ?, delivery_version = delivery_version + 1
    WHERE workspace_id = ? AND id = ? AND task_id = ? AND delivery_version = ?
      AND delivery_status = 'unconfirmed' AND write_pending = 0 AND (delivery_checked_at IS NULL) = ?
      AND EXISTS (SELECT 1 FROM tasks WHERE tasks.id = handoffs.task_id AND tasks.workspace_id = handoffs.workspace_id)
    RETURNING *`).get(checked ? new Date().toISOString() : null, workspaceId, id, taskId, expectedVersion, +checked);
  return row ? mapHandoff(row) : undefined;
}

export function finishHandoffWrite(ctx: StoreContext, id: string) {
  const row = ctx.stmt(`UPDATE handoffs SET write_pending = 0, delivery_version = delivery_version + 1
    WHERE id = ? AND write_pending = 1 AND delivery_status = 'delivered' RETURNING *`).get(id);
  return row ? mapHandoff(row) : undefined;
}

export function updateHandoff(
  ctx: StoreContext,
  id: string,
  patch: {
    deliveryStatus?: HandoffDeliveryStatus;
    deliveredAt?: string;
    error?: string | null;
    deliveryError?: string | null;
  },
): HandoffEvent | undefined {
  // A write can fail on a later chunk or Enter, after bytes already reached the agent.
  // Never turn that into a known pre-delivery failure that authorizes a second assignment.
  if (patch.deliveryStatus === 'failed' || patch.deliveryStatus === 'cancelled') {
    const prior = ctx.stmt('SELECT order_write_started, delivery_status, write_pending, delivered_at FROM handoffs WHERE id = ?').get(id);
    if (prior?.order_write_started) {
      // A later queue cleanup cannot cancel a completed order write. A pending
      // chunk or Enter still makes the outcome uncertain and must block replay.
      if (patch.deliveryStatus === 'cancelled' && prior.delivery_status === 'delivered' &&
          prior.delivered_at && !prior.write_pending) return;
      patch = { ...patch, deliveryStatus: 'unconfirmed' };
    }
  }
  const error = patch.deliveryError !== undefined ? patch.deliveryError : patch.error;
  const keepError = error === undefined && patch.deliveryStatus !== 'delivered';
  const row = ctx.stmt(`UPDATE handoffs SET delivery_version = delivery_version + 1, delivery_status = COALESCE(?, delivery_status),
    write_pending = CASE WHEN ? IN ('failed', 'cancelled', 'unconfirmed') THEN 0 ELSE write_pending END,
    delivered_at = COALESCE(?, delivered_at), error = CASE WHEN ? THEN error ELSE ? END,
    delivery_error = CASE WHEN ? THEN delivery_error ELSE ? END WHERE id = ? RETURNING *`)
    .get(patch.deliveryStatus ?? null, patch.deliveryStatus ?? null, patch.deliveredAt ?? null, +keepError, error ?? null, +keepError, error ?? null, id) as Row | undefined;
  return row ? mapHandoff(row) : undefined;
}

export function getLatestReviewRequestRound(
  ctx: StoreContext,
  taskId: string,
  toPaneId?: string,
): number {
  const row = ctx.stmt(
      `SELECT MAX(round) AS round FROM handoffs
       WHERE task_id = ? AND to_role = 'review'
         AND (kind = 'review_request' OR (from_role = 'dev' AND kind <> 'review_approved'))
         AND delivery_status NOT IN ('failed', 'cancelled') AND (? IS NULL OR to_pane_id = ?)`,
    )
    .get(taskId, toPaneId ?? null, toPaneId ?? null) as Row;
  return Number(row.round ?? 0);
}

export function getSynthesisDeliveryState(
  ctx: StoreContext,
  taskId: string,
  advisorPaneId: string,
  synthesisKey: string,
): 'active_or_delivered' | 'failed_only' | 'none' {
  const row = ctx.stmt(
      `SELECT MAX(delivery_status NOT IN ('failed', 'cancelled')) AS active
       FROM handoffs WHERE task_id = ? AND to_pane_id = ? AND synthesis_key = ?`,
    )
    .get(taskId, advisorPaneId, synthesisKey) as { active: number | null };
  if (row.active === null) return 'none';
  return row.active === 1 ? 'active_or_delivered' : 'failed_only';
}

export function getLatestDeliveredSynthesisKeyByPrefix(
  ctx: StoreContext,
  workspaceId: string,
  toPaneId: string,
  prefix: string,
): string | undefined {
  const row = ctx.stmt(
    `SELECT synthesis_key FROM handoffs
     WHERE workspace_id = ? AND to_pane_id = ?
       AND synthesis_key LIKE ?
       AND delivery_status NOT IN ('failed', 'cancelled')
     ORDER BY created_at DESC, rowid DESC
     LIMIT 1`,
  ).get(workspaceId, toPaneId, `${prefix}%`) as { synthesis_key?: string } | undefined;
  return row?.synthesis_key;
}

export function countHandoffs(
  ctx: StoreContext,
  workspaceId: string,
  opts: { taskId?: string } = {},
): number {
  if (opts.taskId) {
    const row = ctx.stmt('SELECT COUNT(*) AS count FROM handoffs WHERE workspace_id = ? AND task_id = ?')
      .get(workspaceId, opts.taskId) as { count: number } | undefined;
    return row?.count ?? 0;
  }
  const row = ctx.stmt('SELECT COUNT(*) AS count FROM handoffs WHERE workspace_id = ?')
    .get(workspaceId) as { count: number } | undefined;
  return row?.count ?? 0;
}

export function listHandoffs(
  ctx: StoreContext,
  workspaceId: string,
  opts: { taskId?: string; limit?: number; offset?: number; beforeId?: string } = {},
): HandoffEvent[] {
  const rawLimit = opts.limit ?? 100;
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(501, Math.floor(rawLimit))) : 100;
  const beforeId = opts.beforeId?.trim() || undefined;
  if (beforeId) {
    const cursor = opts.taskId
      ? (ctx.stmt(
            'SELECT created_at, rowid FROM handoffs WHERE workspace_id = ? AND task_id = ? AND id = ?',
          )
          .get(workspaceId, opts.taskId, beforeId) as
          | { created_at: string; rowid: number }
          | undefined)
      : (ctx.stmt('SELECT created_at, rowid FROM handoffs WHERE workspace_id = ? AND id = ?')
          .get(workspaceId, beforeId) as { created_at: string; rowid: number } | undefined);
    if (!cursor) return [];
    if (opts.taskId) {
      const rows = ctx.stmt(
          `SELECT * FROM handoffs
           WHERE workspace_id = ?
             AND task_id = ?
             AND (created_at < ? OR (created_at = ? AND rowid < ?))
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(
          workspaceId,
          opts.taskId,
          cursor.created_at,
          cursor.created_at,
          cursor.rowid,
          limit,
        ) as Row[];
      return rows.map((row) => mapHandoff(row));
    }
    const rows = ctx.stmt(
        `SELECT * FROM handoffs
         WHERE workspace_id = ?
           AND (created_at < ? OR (created_at = ? AND rowid < ?))
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(workspaceId, cursor.created_at, cursor.created_at, cursor.rowid, limit) as Row[];
    return rows.map((row) => mapHandoff(row));
  }

  const rawOffset = opts.offset ?? 0;
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
  if (opts.taskId) {
    const rows = ctx.stmt(
        'SELECT * FROM handoffs WHERE workspace_id = ? AND task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?',
      )
      .all(workspaceId, opts.taskId, limit, offset) as Row[];
    return rows.map((row) => mapHandoff(row));
  }
  const rows = ctx.stmt(
      'SELECT * FROM handoffs WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?',
    )
    .all(workspaceId, limit, offset) as Row[];
  return rows.map((row) => mapHandoff(row));
}

/**
 * Queries the timestamp of the most recent delivered Advisor watchdog wake in a workspace
 * directly in SQLite so ordinary handoff volume never truncates cooldown persistence.
 */
export function getLatestAdvisorWatchdogWakeAt(
  ctx: StoreContext,
  workspaceId: string,
  messagePrefix: string,
): string | undefined {
  const row = ctx.stmt(
      `SELECT COALESCE(delivered_at, created_at) AS wake_at
       FROM handoffs
       WHERE workspace_id = ?
         AND from_role = 'daemon'
         AND kind = 'patrol_wake'
         AND to_role = 'advisor'
         AND delivery_status = 'delivered'
         AND substr(message, 1, ?) = ?
       ORDER BY COALESCE(delivered_at, created_at) DESC
       LIMIT 1`,
    )
    .get(workspaceId, messagePrefix.length, messagePrefix) as
    | { wake_at: string | null }
    | undefined;
  return row?.wake_at ?? undefined;
}

export function getLatestNonWatchdogHandoff(
  ctx: StoreContext,
  workspaceId: string,
  watchdogMessagePrefix: string,
): { id: string; createdAt: string } | undefined {
  const row = ctx.stmt(
      `SELECT id, COALESCE(delivered_at, created_at) AS created_at
       FROM handoffs
       WHERE workspace_id = ?
         AND delivery_status = 'delivered' AND write_pending = 0
         AND NOT (
           from_role = 'daemon'
           AND kind = 'patrol_wake'
           AND to_role = 'advisor'
           AND substr(message, 1, ?) = ?
         )
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(workspaceId, watchdogMessagePrefix.length, watchdogMessagePrefix) as
    | { id: string; created_at: string }
    | undefined;
  return row ? { id: row.id, createdAt: row.created_at } : undefined;
}

export function getLatestNonWatchdogTaskEvent(
  ctx: StoreContext,
  workspaceId: string,
  watchdogMessagePrefix?: string,
): { id: string; createdAt: string } | undefined {
  const row = (
    watchdogMessagePrefix
      ? ctx.stmt(
          `SELECT te.id, te.created_at
           FROM task_events te
           WHERE te.workspace_id = ?
             AND COALESCE(te.actor, '') != 'advisor-watchdog'
             AND NOT (
               te.type = 'handoff'
               AND te.payload_json IS NOT NULL
               AND json_valid(te.payload_json) = 1
               AND EXISTS (
                 SELECT 1 FROM handoffs h
                 WHERE h.workspace_id = te.workspace_id
                   AND h.id = json_extract(te.payload_json, '$.handoffId')
                   AND (h.delivery_status <> 'delivered' OR h.write_pending = 1 OR (
                     h.from_role = 'daemon' AND h.kind = 'patrol_wake'
                     AND h.to_role = 'advisor' AND substr(h.message, 1, ?) = ?))
               )
             )
           ORDER BY te.created_at DESC, te.rowid DESC
           LIMIT 1`,
        ).get(workspaceId, watchdogMessagePrefix.length, watchdogMessagePrefix)
      : ctx.stmt(
          `SELECT id, created_at
           FROM task_events
           WHERE workspace_id = ?
             AND COALESCE(actor, '') != 'advisor-watchdog'
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
        ).get(workspaceId)
  ) as { id: string; created_at: string } | undefined;
  return row ? { id: row.id, createdAt: row.created_at } : undefined;
}

export function countHandoffsSince(
  ctx: StoreContext,
  workspaceId: string,
  kind: HandoffKind,
  sinceIso: string,
  untilIso?: string,
): number {
  const row = (
    untilIso
      ? ctx.stmt(
          'SELECT COUNT(*) AS cnt FROM handoffs WHERE workspace_id = ? AND kind = ? AND created_at >= ? AND created_at <= ?',
        ).get(workspaceId, kind, sinceIso, untilIso)
      : ctx.stmt(
          'SELECT COUNT(*) AS cnt FROM handoffs WHERE workspace_id = ? AND kind = ? AND created_at >= ?',
        ).get(workspaceId, kind, sinceIso)
  ) as { cnt?: unknown } | undefined;
  return Number(row?.cnt ?? 0);
}
