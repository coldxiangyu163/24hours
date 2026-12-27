import {
  DEFAULT_MERGE_AUTHORITY,
  PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE,
  PROTECTED_TASK_METADATA_KEYS,
  normalizeFullGitSha,
  localMergeReceipt,
  orderId,
  getTaskExternalPr,
  getTaskWorkflowRequirements,
  isTaskStatus,
  isClientRequestId,
  isSubmissionId,
  MAX_CLIENT_REQUEST_ID_LENGTH,
  validateCreateHandoffRequest,
  validateAddUserFeedbackRequest,
  validateCreateTaskRequest,
  validateExportPrRequest,
  validateExternalPrActionRequest,
  validateMergeRequest,
  validateRecordDecisionRequest,
  validateResolveUserFeedbackRequest,
  validateRecordReviewRequest,
  validateTransferTaskRequest,
  validateScheduleExternalPrReviewRequest,
  validateUpdateTaskRequest,
} from '@24hours/shared';
import { updateTaskWithAlerts } from '../../taskAlerts.js';
import {
  parsePositiveIntQueryParam,
  type DaemonRouteContext,
  type WorkspaceRouteContext,
} from '../context.js';
import { readJsonBody, sendError, sendJson } from '../webUiAuth.js';

const WORKFLOW_REQUIREMENT_METADATA_KEYS = [
  'requireReview',
  'requireVerification',
  'reviewRequired',
  'verificationRequired',
  'requiresReview',
  'requiresVerification',
] as const;

function stableJsonValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJsonValue(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJsonValue(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function requestHeaderValue(req: { headers: Record<string, string | string[] | undefined> }, name: string): string {
  const raw = req.headers[name.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value.trim() : '';
}

function hasRequestHeader(
  req: { headers: Record<string, string | string[] | undefined> },
  name: string,
): boolean {
  const lower = name.toLowerCase();
  return Object.keys(req.headers).some((key) => key.toLowerCase() === lower);
}

function hasPaneCredentialHeader(req: { headers: Record<string, string | string[] | undefined> }): boolean {
  // Presence matters, including empty headers: managed pane/CLI requests must never be mistaken for human input.
  return hasRequestHeader(req, 'x-pane-id') || hasRequestHeader(req, 'x-hook-token');
}

function hasPatrolSourceHeader(req: { headers: Record<string, string | string[] | undefined> }): boolean {
  if (hasRequestHeader(req, 'x-patrol-id')) return true;
  if (!hasRequestHeader(req, 'x-24h-source')) return false;
  const source = requestHeaderValue(req, 'x-24h-source').toLowerCase();
  return source !== 'human' && source !== 'user';
}

function hasHumanOnlyFeedbackSpoof(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  for (const field of [
    'callerPaneId',
    'paneId',
    'fromPaneId',
    'reviewerPaneId',
    'reviewer',
    'paneRole',
    'agentRole',
  ]) {
    const value = record[field];
    if (typeof value === 'string' && value.trim()) return true;
    if (value !== undefined && value !== null && value !== '') return true;
  }
  for (const field of ['source', 'origin', 'actor', 'author', 'createdBy']) {
    const value = record[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || !['human', 'user'].includes(value.trim().toLowerCase())) {
      return true;
    }
  }
  return false;
}

export async function handleWorkspaceTasksRoutes(
  ctx: DaemonRouteContext,
  wsCtx: WorkspaceRouteContext,
): Promise<boolean> {
  const { req, res, url, method, parts, corsHeaders, workspaceId, workspace } = wsCtx;
  const section = parts[3];

  if (section === 'external-prs' && parts.length === 5 && parts[4] === 'review' && method === 'POST') {
    const validated = validateScheduleExternalPrReviewRequest(await readJsonBody(req));
    if (!validated.ok) {
      sendError(res, 400, 'VALIDATION_ERROR', validated.errors.join('; '), validated.errors, corsHeaders);
      return true;
    }
    const result = await ctx.orchestrator.scheduleExternalPrReview(workspaceId, validated.data);
    sendJson(res, result.action === 'created' ? 201 : 200, result, corsHeaders);
    return true;
  }

  if (section !== 'tasks') {
    return false;
  }

  if (parts.length === 5 && parts[4] === 'creation' && method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    const key = requestHeaderValue(req, 'idempotency-key');
    if (!isClientRequestId(key)) {
      sendError(res, 400, 'VALIDATION_ERROR', 'A valid Idempotency-Key is required.', undefined, corsHeaders);
      return true;
    }
    const task = ctx.store.getTaskByCreationRequest(workspaceId, key);
    if (!task) sendError(res, 404, 'TASK_CREATION_NOT_FOUND', 'No saved task for this request.', undefined, corsHeaders);
    else sendJson(res, 200, { task, recovered: true }, corsHeaders);
    return true;
  }

  if (parts.length === 4) {
    if (method === 'GET') {
      const includeArchived = url.searchParams.get('includeArchived') === 'true';
      const statusParam = url.searchParams.get('status');
      const status = statusParam && isTaskStatus(statusParam) ? statusParam : undefined;
      const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined;
      const ids = url.searchParams.getAll('id');
      if ((limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) || ids.length > 100) {
        sendError(res, 400, 'VALIDATION_ERROR', 'Expected a positive limit and at most 100 task IDs.', undefined, corsHeaders);
        return true;
      }
      sendJson(res, 200, ctx.store.queryTasks(workspaceId, {
        includeArchived, status, limit, compact: url.searchParams.get('compact') === 'true',
        ids: ids.length ? ids : undefined,
      }), corsHeaders);
      return true;
    }
    if (method === 'POST') {
      const raw = await readJsonBody(req);
      const validated = validateCreateTaskRequest(raw);
      if (!validated.ok) {
        sendError(
          res,
          400,
          'VALIDATION_ERROR',
          validated.errors.join('; '),
          validated.errors,
          corsHeaders,
        );
        return true;
      }
      if (validated.data.metadata && typeof validated.data.metadata === 'object' && 'externalPr' in validated.data.metadata) {
        sendError(res, 400, 'VALIDATION_ERROR', 'Use the external PR review endpoint to create an external PR task.', undefined, corsHeaders);
        return true;
      }
      const rawHeaderKey = req.headers['idempotency-key'];
      const headerKeyStr = Array.isArray(rawHeaderKey) ? rawHeaderKey[0] : rawHeaderKey;
      const trimmedHeaderKey = typeof headerKeyStr === 'string' ? headerKeyStr.trim() : undefined;
      if (rawHeaderKey !== undefined && !isClientRequestId(trimmedHeaderKey)) {
        sendError(
          res,
          400,
          'VALIDATION_ERROR',
          `Idempotency-Key header must be a non-empty token of at most ${MAX_CLIENT_REQUEST_ID_LENGTH} characters without whitespace.`,
          undefined,
          corsHeaders,
        );
        return true;
      }
      const bodyKey = validated.data.clientRequestId?.trim();
      if (trimmedHeaderKey && bodyKey && trimmedHeaderKey !== bodyKey) {
        sendError(
          res,
          400,
          'VALIDATION_ERROR',
          'Idempotency-Key header does not match clientRequestId.',
          undefined,
          corsHeaders,
        );
        return true;
      }
      const idempotencyKey = trimmedHeaderKey || bodyKey;
      const result = ctx.store.createTaskOnce(workspaceId, { ...validated.data, clientRequestId: idempotencyKey });
      if (!result) {
        sendError(
          res,
          404,
          'WORKSPACE_NOT_FOUND',
          `Workspace ${workspaceId} not found.`,
          undefined,
          corsHeaders,
        );
        return true;
      }
      const { task, recovered } = result;
      if (!recovered) ctx.wsHub.broadcastBoardUpdated(workspaceId, 'task_created', task);
      sendJson(res, recovered ? 200 : 201, recovered ? { task, recovered } : { task }, corsHeaders);
      return true;
    }
  }

  const taskRef = parts[4];
  if (!taskRef) {
    sendError(res, 404, 'NOT_FOUND', 'Task ID required.', undefined, corsHeaders);
    return true;
  }
  const task = ctx.store.resolveTask(workspaceId, taskRef);
  if (!task) {
    sendError(res, 404, 'TASK_NOT_FOUND', `Task ${taskRef} not found.`, undefined, corsHeaders);
    return true;
  }
  const taskId = task.id;
  const externalPr = getTaskExternalPr(task);
  const managed = orderId(task);
  if (managed && method === 'POST' && parts.length === 6 &&
      ['transfer', 'handoff', 'review', 'verify'].includes(parts[5]!)) {
    sendError(res, 409, 'ORDER_MANAGED', 'Use the work order and its current attempt for this operation.', undefined, corsHeaders);
    return true;
  }

  if (parts.length === 5) {
    if (method === 'GET') {
      const detailTask = { ...task };
      if (!externalPr && !detailTask.mergedSha) {
        try {
          const heads = await ctx.gitManager.resolveTaskDecisionHeads(workspace, detailTask);
          const headSha = normalizeFullGitSha(heads.headSha);
          if (headSha) detailTask.currentHeadSha = headSha;
        } catch {
          // Keep detail readable even if Git state is temporarily unavailable.
        }
      }
      const handoffs = ctx.store.listHandoffs(workspaceId, { taskId, limit: 101 });
      const hasEarlierHandoffs = handoffs.length > 100;
      if (hasEarlierHandoffs) handoffs.pop();
      const recent = new Set(handoffs.map(h => h.id));
      const outstandingDeliveries = ctx.store.recoveryDeliveries(workspaceId, { taskId, includePending: true })
        .filter(h => !recent.has(h.id));
      const events = ctx.store.listTaskEvents(taskId);
      const mergeReceipt = !externalPr && task.mergedSha
        ? localMergeReceipt(task, events.find(event => event.type === 'merged') ?? ctx.store.getLatestTaskEvent(taskId, 'merged'))
        : undefined;
      sendJson(
        res,
        200,
        {
          task: detailTask,
          events,
          ...(mergeReceipt ? { mergeReceipt } : {}),
          handoffs,
          ...(hasEarlierHandoffs ? { hasEarlierHandoffs } : {}),
          ...(outstandingDeliveries.length ? { outstandingDeliveries } : {}),
          pendingMerge: ctx.store.pendingMerges(workspaceId, taskId)[0],
        },
        corsHeaders,
      );
      return true;
    }
    if (method === 'PATCH') {
      const raw = await readJsonBody(req);
      const validated = validateUpdateTaskRequest(raw);
      if (!validated.ok) {
        sendError(
          res,
          400,
          'VALIDATION_ERROR',
          validated.errors.join('; '),
          validated.errors,
          corsHeaders,
        );
        return true;
      }
      const patch = validated.data;
      if (managed && ['status', 'assignedPaneId', 'branchName', 'worktreePath', 'requireReview', 'requireVerification',
          'maxReviewRounds', 'title', 'description', 'metadata'].some(key => Object.hasOwn(patch, key))) {
        sendError(res, 409, 'ORDER_MANAGED', 'The work order controls these task fields.', undefined, corsHeaders);
        return true;
      }
      // Read Git before the write so a slow lookup cannot publish an older row after a newer PATCH.
      if (!externalPr) await ctx.gitManager.populateTaskHeads(workspace.repoPath, [task]);
      const latestTask = ctx.store.getTask(taskId);
      const currentExternalPr = latestTask && getTaskExternalPr(latestTask);
      if (patch.metadata && 'externalPr' in patch.metadata) {
        sendError(res, 400, 'VALIDATION_ERROR', 'Use the external PR review endpoint to update PR metadata.', undefined, corsHeaders);
        return true;
      }
      if (currentExternalPr && (patch.branchName !== undefined || patch.worktreePath !== undefined)) {
        sendError(res, 409, 'EXTERNAL_PR_READ_ONLY', 'External PR tasks have no local branch or worktree.', undefined, corsHeaders);
        return true;
      }
      if (currentExternalPr && latestTask?.archived && patch.archived === false &&
          ctx.store.findExternalPrTask(workspaceId, currentExternalPr.repo, currentExternalPr.number)) {
        sendError(res, 409, 'EXTERNAL_PR_REVIEW_EXISTS', 'An active review already exists for this external PR.', undefined, corsHeaders);
        return true;
      }
      if (currentExternalPr && patch.metadata !== undefined) patch.metadata = { ...patch.metadata, externalPr: currentExternalPr };

      const managedPaneRequest =
        req.headers['x-pane-id'] !== undefined || req.headers['x-hook-token'] !== undefined;
      const existingMetadata = latestTask?.metadata ?? {};
      if (patch.metadata !== undefined) {
        const incoming = patch.metadata ?? {};
        for (const key of PROTECTED_TASK_METADATA_KEYS) {
          if (
            Object.prototype.hasOwnProperty.call(incoming, key) &&
            stableJsonValue(incoming[key]) !== stableJsonValue(existingMetadata[key])
          ) {
            sendError(
              res,
              400,
              'VALIDATION_ERROR',
              `Metadata field "${key}" is managed internally and cannot be modified via PATCH.`,
              undefined,
              corsHeaders,
            );
            return true;
          }
        }
        for (const key of WORKFLOW_REQUIREMENT_METADATA_KEYS) {
          if (
            Object.prototype.hasOwnProperty.call(incoming, key) &&
            existingMetadata[key] === true &&
            incoming[key] !== true
          ) {
            sendError(
              res,
              409,
              'WORKFLOW_REQUIREMENT_PROTECTED',
              `Workflow requirement metadata field "${key}" cannot be downgraded via metadata PATCH.`,
              undefined,
              corsHeaders,
            );
            return true;
          }
        }
        const merged: Record<string, unknown> = { ...incoming };
        for (const key of [...PROTECTED_TASK_METADATA_KEYS, ...WORKFLOW_REQUIREMENT_METADATA_KEYS]) {
          if (Object.prototype.hasOwnProperty.call(existingMetadata, key)) {
            merged[key] = existingMetadata[key];
          }
        }
        patch.metadata =
          patch.metadata === null && Object.keys(merged).length === 0
            ? null
            : merged;
      }
      const existingRequirements = getTaskWorkflowRequirements({ metadata: existingMetadata });
      if (managedPaneRequest) {
        if (patch.requireReview === false && existingRequirements.requireReview) {
          sendError(
            res,
            403,
            'WORKFLOW_REQUIREMENT_PROTECTED',
            'Managed panes cannot downgrade an existing requireReview constraint via PATCH.',
            undefined,
            corsHeaders,
          );
          return true;
        }
        if (patch.requireVerification === false && existingRequirements.requireVerification) {
          sendError(
            res,
            403,
            'WORKFLOW_REQUIREMENT_PROTECTED',
            'Managed panes cannot downgrade an existing requireVerification constraint via PATCH.',
            undefined,
            corsHeaders,
          );
          return true;
        }
      }
      const result = updateTaskWithAlerts(ctx.store, workspaceId, taskId, patch);
      if (!result) {
        sendError(res, 404, 'TASK_NOT_FOUND', `Task ${taskId} not found.`, undefined, corsHeaders);
        return true;
      }
      const { task: updated, acknowledgedAlerts } = result;
      if (task.currentHeadSha && updated.branchName === task.branchName && updated.worktreePath === task.worktreePath) {
        updated.currentHeadSha = task.currentHeadSha;
      }
      for (const alert of acknowledgedAlerts) ctx.wsHub.broadcastAlertUpdated(workspaceId, alert);
      if (updated.status === 'done' || updated.archived) {
        ctx.ptyManager.clearActiveTaskForTaskId(workspaceId, taskId);
        ctx.ptyManager.cancelDeliveriesForTask(workspaceId, taskId, 'Task completed or archived.', true);
      }
      ctx.wsHub.broadcastBoardUpdated(workspaceId, 'task_updated', updated);
      sendJson(res, 200, { task: updated }, corsHeaders);
      return true;
    }
    if (method === 'DELETE') {
      if (!ctx.orchestrator.deleteTask(task)) {
        sendError(res, 404, 'TASK_NOT_FOUND', `Task ${taskRef} not found.`, undefined, corsHeaders);
        return true;
      }
      sendJson(res, 200, { deleted: true }, corsHeaders);
      return true;
    }
  }

  if (parts.length === 6) {
    const action = parts[5];
    if (externalPr && (action === 'verify' || action === 'diff' || action === 'merge' ||
        action === 'merge-preview' || action === 'pr-preview' || action === 'export-pr')) {
      sendError(res, 409, 'EXTERNAL_PR_READ_ONLY', 'Use GitHub for the external PR diff and checks.', undefined, corsHeaders);
      return true;
    }
    if (action === 'transfer' && method === 'POST') {
      const validated = validateTransferTaskRequest(await readJsonBody(req));
      if (!validated.ok) {
        sendError(
          res,
          400,
          'VALIDATION_ERROR',
          validated.errors.join('; '),
          validated.errors,
          corsHeaders,
        );
        return true;
      }
      const result = await ctx.orchestrator.transferTask(workspaceId, taskId, validated.data);
      sendJson(res, 200, result, corsHeaders);
      return true;
    }
    if (action === 'handoff' && method === 'POST') {
      const raw = await readJsonBody(req);
      const validated = validateCreateHandoffRequest(raw);
      if (!validated.ok) {
        sendError(
          res,
          400,
          'VALIDATION_ERROR',
          validated.errors.join('; '),
          validated.errors,
          corsHeaders,
        );
        return true;
      }
      const result = await ctx.orchestrator.handoffTask(workspaceId, taskId, validated.data);
      sendJson(res, 200, result, corsHeaders);
      return true;
    }
    if (action === 'verify' && method === 'POST') {
      const result = await ctx.orchestrator.runTaskOperation(workspaceId, taskId, async (currentTask) => {
        const verified = await ctx.gitManager.verifyTask(workspace, currentTask);
        if (!verified.result.passed) return verified;
        const promotedTask = await ctx.orchestrator.promoteAdaptiveTaskIfReady(
          workspaceId,
          verified.task.id,
          verified.result.headSha,
          'daemon',
        );
        return { ...verified, task: promotedTask };
      });
      sendJson(res, 200, result, corsHeaders);
      return true;
    }
    if (action === 'decision' && method === 'POST') {
      const raw = await readJsonBody(req);
      const validated = validateRecordDecisionRequest(raw);
      if (!validated.ok) {
        sendError(res, 400, 'VALIDATION_ERROR', validated.errors.join('; '), validated.errors, corsHeaders);
        return true;
      }
      const headerPaneIdRaw = req.headers['x-pane-id'];
      const hasHeaderPaneId = headerPaneIdRaw !== undefined;
      const headerPaneId = (Array.isArray(headerPaneIdRaw) ? headerPaneIdRaw[0] : headerPaneIdRaw)?.trim() || '';
      const headerTokenRaw = req.headers['x-hook-token'];
      const hasHeaderHookToken = headerTokenRaw !== undefined;
      const headerToken = (Array.isArray(headerTokenRaw) ? headerTokenRaw[0] : headerTokenRaw)?.trim() || '';
      const bodyCallerPaneId = validated.data.callerPaneId?.trim() || '';
      if (headerPaneId && bodyCallerPaneId && headerPaneId !== bodyCallerPaneId) {
        sendError(
          res,
          403,
          'DECISION_FORBIDDEN_ROLE',
          'Conflicting X-Pane-Id header and callerPaneId body field.',
          undefined,
          corsHeaders,
        );
        return true;
      }
      if (!hasHeaderPaneId || !hasHeaderHookToken || !headerPaneId || !headerToken) {
        sendError(
          res,
          403,
          'DECISION_FORBIDDEN_ROLE',
          'Advisor decision calls require valid X-Pane-Id and X-Hook-Token credentials.',
          undefined,
          corsHeaders,
        );
        return true;
      }
      const callerPane = ctx.store.getPaneInWorkspace(workspaceId, headerPaneId);
      if (!callerPane) {
        sendError(
          res,
          403,
          'DECISION_FORBIDDEN_ROLE',
          `Caller pane ${headerPaneId} not found in workspace ${workspaceId}.`,
          undefined,
          corsHeaders,
        );
        return true;
      }
      if (callerPane.role !== 'advisor') {
        sendError(
          res,
          403,
          'DECISION_FORBIDDEN_ROLE',
          `Pane "${callerPane.name}" has role "${callerPane.role}" and is forbidden from recording decisions.`,
          undefined,
          corsHeaders,
        );
        return true;
      }
      if (!ctx.ptyManager.verifyHookToken(workspaceId, callerPane.id, headerToken)) {
        sendError(
          res,
          403,
          'DECISION_FORBIDDEN_ROLE',
          `Invalid or missing X-Hook-Token for pane ${callerPane.id}.`,
          undefined,
          corsHeaders,
        );
        return true;
      }
      const result = await ctx.orchestrator.recordDecision(workspaceId, taskId, validated.data, callerPane.id);
      ctx.wsHub.broadcastBoardUpdated(workspaceId, 'task_updated', result.task);
      sendJson(res, 200, result, corsHeaders);
      return true;
    }
    if (action === 'review' && method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      const id = requestHeaderValue(req, 'idempotency-key');
      if (!isSubmissionId(id)) {
        sendError(res, 400, 'VALIDATION_ERROR', 'A valid Idempotency-Key is required.', undefined, corsHeaders);
        return true;
      }
      // An in-progress vote can commit before its notification is linked.
      // Read under the same lock so a retry never sees a transient absence.
      const receipt = await ctx.orchestrator.runTaskExclusive(workspaceId, taskId,
        async current => ctx.store.getReviewReceipt(current, id));
      if (!receipt) sendError(res, 404, 'REVIEW_RECEIPT_NOT_FOUND', 'No saved review for this request.', undefined, corsHeaders);
      else sendJson(res, 200, receipt, corsHeaders);
      return true;
    }
    if (action === 'review' && method === 'POST') {
      const raw = await readJsonBody(req);
      const validated = validateRecordReviewRequest(raw);
      if (!validated.ok) {
        sendError(
          res,
          400,
          'VALIDATION_ERROR',
          validated.errors.join('; '),
          validated.errors,
          corsHeaders,
        );
        return true;
      }
      const key = requestHeaderValue(req, 'idempotency-key');
      if (key && (!isSubmissionId(key) || (validated.data.clientRequestId && key !== validated.data.clientRequestId))) {
        sendError(res, 400, 'VALIDATION_ERROR', 'Invalid or mismatched Idempotency-Key.', undefined, corsHeaders);
        return true;
      }
      const result = await ctx.orchestrator.recordReview(workspaceId, taskId,
        key ? { ...validated.data, clientRequestId: key } : validated.data);
      sendJson(res, 200, result, corsHeaders);
      return true;
    }
    if (action === 'diff' && method === 'GET') {
      const fileParam = url.searchParams.get('file');
      const file = fileParam && fileParam.trim().length > 0 ? fileParam.trim() : undefined;

      const maxBytes = parsePositiveIntQueryParam(url, 'maxBytes', 2 * 1024 * 1024);
      const maxLines = parsePositiveIntQueryParam(url, 'maxLines', 50_000);

      const diff = await ctx.gitManager.getTaskDiff(workspace, task, {
        file,
        maxBytes,
        maxLines,
      });
      sendJson(res, 200, diff, corsHeaders);
      return true;
    }
    if (action === 'merge-preview' && method === 'GET') {
      const preview = await ctx.gitManager.getMergePreview(workspace, task);
      sendJson(res, 200, { preview }, corsHeaders);
      return true;
    }
    if (action === 'pr-preview' && method === 'GET') {
      const remoteParam = url.searchParams.get('remote')?.trim() || undefined;
      const baseParam = url.searchParams.get('base')?.trim() || undefined;
      const preview = await ctx.prExporter.getPrPreview(workspace, task, {
        ...(remoteParam ? { remote: remoteParam } : {}),
        ...(baseParam ? { baseBranch: baseParam } : {}),
      });
      sendJson(res, 200, { preview }, corsHeaders);
      return true;
    }
    if (action === 'external-pr-sync' && method === 'POST') {
      const result = await ctx.orchestrator.syncExternalPrStatus(workspaceId, taskId);
      sendJson(res, 200, result, corsHeaders);
      return true;
    }

    if ((action === 'export-pr' || action === 'external-pr-action') && method === 'POST') {
      // Managed panes, including Advisor, cannot write to a GitHub remote.
      const hasPaneHeader = req.headers['x-pane-id'] !== undefined || req.headers['x-hook-token'] !== undefined;
      const raw = hasPaneHeader ? undefined : await readJsonBody(req);
      const hasBodyCallerPaneId = typeof raw === 'object' && raw !== null && 'callerPaneId' in raw;
      if (hasPaneHeader || hasBodyCallerPaneId) {
        const exportPr = action === 'export-pr';
        sendError(
          res,
          403,
          exportPr ? PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE : 'EXTERNAL_PR_ACTION_FORBIDDEN_IN_PANE',
          exportPr
            ? 'GitHub PR export (remote git push) is strictly forbidden from any 24hours-managed pane, including Advisor. Execute manually from an external human terminal or the desktop UI.'
            : 'External PR actions are human-only and forbidden from any 24hours-managed pane, including Advisor.',
          undefined,
          corsHeaders,
        );
        return true;
      }

      if (action === 'external-pr-action') {
        const validated = validateExternalPrActionRequest(raw);
        if (!validated.ok) {
          sendError(res, 400, 'VALIDATION_ERROR', validated.errors.join('; '), validated.errors, corsHeaders);
          return true;
        }
        const updated = await ctx.orchestrator.runExternalPrAction(workspaceId, taskId, validated.data);
        sendJson(res, 200, { task: updated }, corsHeaders);
        return true;
      }

      const validated = validateExportPrRequest(raw);
      if (!validated.ok) {
        sendError(
          res,
          400,
          'VALIDATION_ERROR',
          validated.errors.join('; '),
          validated.errors,
          corsHeaders,
        );
        return true;
      }

      const exported = await ctx.orchestrator.runTaskOperation(workspaceId, taskId, (currentTask) =>
        ctx.prExporter.exportPr(workspace, currentTask, validated.data),
      );
      sendJson(res, 200, exported, corsHeaders);
      return true;
    }
    if (action === 'merge' && method === 'POST') {
      const raw = await readJsonBody(req);
      const validated = validateMergeRequest(raw);
      if (!validated.ok) {
        sendError(
          res,
          400,
          'VALIDATION_ERROR',
          validated.errors.join('; '),
          validated.errors,
          corsHeaders,
        );
        return true;
      }

      const hasHeaderPaneId = req.headers['x-pane-id'] !== undefined;
      const hasHeaderHookToken = req.headers['x-hook-token'] !== undefined;
      const hasBodyCallerPaneId = validated.data.callerPaneId !== undefined;
      const hasPaneIdentityClaim = hasHeaderPaneId || hasHeaderHookToken || hasBodyCallerPaneId;

      const headerPaneId =
        typeof req.headers['x-pane-id'] === 'string' ? req.headers['x-pane-id'].trim() : '';
      const headerHookToken =
        typeof req.headers['x-hook-token'] === 'string' ? req.headers['x-hook-token'].trim() : '';
      const bodyCallerPaneId =
        typeof validated.data.callerPaneId === 'string' ? validated.data.callerPaneId.trim() : '';

      const effectiveAuthority = workspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;

      if (hasPaneIdentityClaim) {
        if (headerPaneId && bodyCallerPaneId && headerPaneId !== bodyCallerPaneId) {
          sendError(
            res,
            403,
            'MERGE_FORBIDDEN_ROLE',
            'Conflicting X-Pane-Id header and callerPaneId body field.',
            undefined,
            corsHeaders,
          );
          return true;
        }

        const callerPaneId = headerPaneId || bodyCallerPaneId;
        if (!callerPaneId || !headerHookToken) {
          sendError(
            res,
            403,
            'MERGE_FORBIDDEN_ROLE',
            'Agent merge calls require valid X-Pane-Id and X-Hook-Token credentials.',
            undefined,
            corsHeaders,
          );
          return true;
        }

        const callerPane = ctx.store.getPaneInWorkspace(workspaceId, callerPaneId);
        if (!callerPane) {
          sendError(
            res,
            403,
            'MERGE_FORBIDDEN_ROLE',
            `Caller pane ${callerPaneId} not found in workspace ${workspaceId}.`,
            undefined,
            corsHeaders,
          );
          return true;
        }

        if (!ctx.ptyManager.verifyHookToken(workspaceId, callerPane.id, headerHookToken)) {
          sendError(
            res,
            403,
            'MERGE_FORBIDDEN_ROLE',
            `Invalid or missing X-Hook-Token for pane ${callerPane.id}.`,
            undefined,
            corsHeaders,
          );
          return true;
        }

        // Agents with non-advisor roles (dev, review, custom) may NEVER self-merge
        if (callerPane.role !== 'advisor') {
          sendError(
            res,
            403,
            'MERGE_FORBIDDEN_ROLE',
            `Pane "${callerPane.name}" has role "${callerPane.role}" and is forbidden from merging.`,
            undefined,
            corsHeaders,
          );
          return true;
        }

        if (effectiveAuthority === 'human') {
          sendError(
            res,
            403,
            'MERGE_FORBIDDEN_ROLE',
            `Workspace mergeAuthority is "human"; Advisor pane "${callerPane.name}" is not authorized to merge.`,
            undefined,
            corsHeaders,
          );
          return true;
        }

        const result = await ctx.orchestrator.runTaskExclusive(workspaceId, taskId, (currentTask) =>
          ctx.gitManager.mergeTask(workspace, currentTask, validated.data, {
            actor: 'advisor',
            actorPaneId: callerPane.id,
          }),
        );
        sendJson(res, 200, result, corsHeaders);
        return true;
      }

      // Human caller (no pane headers / callerPaneId)
      if (effectiveAuthority === 'advisor') {
        sendError(
          res,
          403,
          'MERGE_FORBIDDEN_ROLE',
          'Workspace mergeAuthority is configured as "advisor"; only a verified Advisor pane may execute merges.',
          undefined,
          corsHeaders,
        );
        return true;
      }

      if (validated.data.confirmHumanApproval !== true) {
        sendError(
          res,
          400,
          'HUMAN_APPROVAL_REQUIRED',
          'Merge requires explicit confirmHumanApproval: true.',
          undefined,
          corsHeaders,
        );
        return true;
      }

      const result = await ctx.orchestrator.runTaskExclusive(workspaceId, taskId, (currentTask) =>
        ctx.gitManager.mergeTask(workspace, currentTask, validated.data, { actor: 'human' }),
      );
      sendJson(res, 200, result, corsHeaders);
      return true;
    }
  }

  if (parts[5] === 'feedback' && parts.length === 6 && method === 'POST') {
    const raw = await readJsonBody(req);
    if (hasPaneCredentialHeader(req) || hasPatrolSourceHeader(req) || hasHumanOnlyFeedbackSpoof(raw)) {
      sendError(
        res,
        403,
        'USER_FEEDBACK_HUMAN_ONLY',
        'User feedback may only be authored by a human; managed panes, agents, watchdog/patrol, and review suggestions are not allowed to impersonate user requirements.',
        undefined,
        corsHeaders,
      );
      return true;
    }
    const validated = validateAddUserFeedbackRequest(raw);
    if (!validated.ok) {
      sendError(res, 400, 'VALIDATION_ERROR', validated.errors.join('; '), validated.errors, corsHeaders);
      return true;
    }
    const result = await ctx.orchestrator.addUserFeedback(workspaceId, taskId, validated.data);
    sendJson(res, 200, result, corsHeaders);
    return true;
  }

  if (parts[5] === 'feedback' && parts.length === 8 && parts[7] === 'resolve' && method === 'POST') {
    const feedbackId = parts[6] ?? '';
    const raw = await readJsonBody(req);
    if (hasPatrolSourceHeader(req)) {
      sendError(
        res,
        403,
        'FEEDBACK_RESOLUTION_FORBIDDEN',
        'Patrol/watchdog command probes cannot record human or Advisor feedback resolutions.',
        undefined,
        corsHeaders,
      );
      return true;
    }
    const headerPaneId = requestHeaderValue(req, 'x-pane-id');
    const headerHookToken = requestHeaderValue(req, 'x-hook-token');
    let actor: { type: 'human' | 'advisor'; paneId?: string; paneName?: string };
    if (hasPaneCredentialHeader(req)) {
      if (hasHumanOnlyFeedbackSpoof({ ...((raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {}), callerPaneId: undefined })) {
        sendError(res, 403, 'FEEDBACK_RESOLUTION_FORBIDDEN', 'Spoofed non-human source fields are not allowed.', undefined, corsHeaders);
        return true;
      }
      const validated = validateResolveUserFeedbackRequest(raw);
      if (!validated.ok) {
        sendError(res, 400, 'VALIDATION_ERROR', validated.errors.join('; '), validated.errors, corsHeaders);
        return true;
      }
      const bodyCallerPaneId = validated.data.callerPaneId?.trim() || '';
      if (bodyCallerPaneId && headerPaneId && bodyCallerPaneId !== headerPaneId) {
        sendError(res, 403, 'FEEDBACK_RESOLUTION_FORBIDDEN', 'Conflicting X-Pane-Id header and callerPaneId body field.', undefined, corsHeaders);
        return true;
      }
      if (!headerPaneId || !headerHookToken) {
        sendError(res, 403, 'FEEDBACK_RESOLUTION_FORBIDDEN', 'Advisor feedback resolution requires valid X-Pane-Id and X-Hook-Token credentials.', undefined, corsHeaders);
        return true;
      }
      const callerPane = ctx.store.getPaneInWorkspace(workspaceId, headerPaneId);
      if (!callerPane || callerPane.role !== 'advisor' || !ctx.ptyManager.verifyHookToken(workspaceId, callerPane.id, headerHookToken)) {
        sendError(res, 403, 'FEEDBACK_RESOLUTION_FORBIDDEN', 'Only a verified same-workspace Advisor pane or human may resolve user feedback.', undefined, corsHeaders);
        return true;
      }
      actor = { type: 'advisor', paneId: callerPane.id, paneName: callerPane.name };
      const result = await ctx.orchestrator.resolveUserFeedback(workspaceId, taskId, feedbackId, validated.data, actor);
      sendJson(res, 200, result, corsHeaders);
      return true;
    }
    const rawRecord = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    if (typeof rawRecord.callerPaneId === 'string' && rawRecord.callerPaneId.trim()) {
      sendError(res, 403, 'FEEDBACK_RESOLUTION_FORBIDDEN', 'callerPaneId requires valid Advisor pane credentials.', undefined, corsHeaders);
      return true;
    }
    if (hasHumanOnlyFeedbackSpoof(rawRecord)) {
      sendError(res, 403, 'FEEDBACK_RESOLUTION_FORBIDDEN', 'Spoofed non-human source fields are not allowed.', undefined, corsHeaders);
      return true;
    }
    const validated = validateResolveUserFeedbackRequest(raw);
    if (!validated.ok) {
      sendError(res, 400, 'VALIDATION_ERROR', validated.errors.join('; '), validated.errors, corsHeaders);
      return true;
    }
    const result = await ctx.orchestrator.resolveUserFeedback(
      workspaceId,
      taskId,
      feedbackId,
      validated.data,
      { type: 'human' },
    );
    sendJson(res, 200, result, corsHeaders);
    return true;
  }

  return false;
}
