import {
  API_ROUTES,
  DEFAULT_MAX_REVIEW_ROUNDS,
  DEFAULT_MERGE_AUTHORITY,
  DEFAULT_REVIEW_MODE,
  MAX_GIT_COMMITS_LIMIT,
  TEAM_DRAFT_SECTIONS,
  TeamDraftApplyError,
  buildTeamDraftCreatePayload,
  buildTeamDraftUpdatePlan,
  outstandingReceipts,
  validateApplyTeamDraftRequest,
  validateCreatePaneRequest,
  validateCreateWorkspaceRequest,
  validateDigestSinceHours,
  validateGenerateTeamDraftRequest,
  validateInspectRepoRequest,
  validateSendWorkspaceDigestRequest,
  validateTrustRepoConfigRequest,
  validateUpdatePaneRequest,
  validateUpdateWorkspaceRequest,
  type ApplyTeamDraftResponse,
  type ListWorkspacesResponse,
  type WorkspaceGitCommitsScope,
  type RepoConfigReview,
  type WorkspaceRuntimeSummary,
  type WorkspaceSnapshotResponse,
  type WorkspaceTaskSummary,
  type GenerateTeamDraftResponse,
} from '@24hours/shared';
import { buildWorkspaceDigest } from '../../digest.js';
import { generateTeamDraft } from '../../teamDraft.js';
import { DaemonHttpError } from '../../errors.js';
import { inspectRepoWorkspaceConfig, repoConfigRevision } from '../../store/repoConfig.js';
import type { TeamDraftApplyRecord } from '../../store.js';
import {
  listWorkspaceFiles,
  readWorkspaceFileContent,
  searchWorkspaceFiles,
} from '../../workspaceFiles.js';
import {
  parseNonNegativeIntQueryParam,
  parsePositiveIntQueryParam,
  type ApiRequestContext,
  type DaemonRouteContext,
  type WorkspaceRouteContext,
} from '../context.js';
import { readJsonBody, sendError, sendJson } from '../webUiAuth.js';
import { buildWorkspacesAttention } from '../workspaceAttention.js';

const MAX_SAFE_GIT_SKIP = 2_147_483_647;

export async function handleWorkspaceCollectionRoutes(
  ctx: DaemonRouteContext,
  reqCtx: ApiRequestContext,
): Promise<boolean> {
  const { req, res, method, pathname, corsHeaders } = reqCtx;

  // 5. Read-only team draft generation from repository + brief + local CLI evidence.
  if (method === 'POST' && pathname === API_ROUTES.TEAM_DRAFTS) {
    const raw = await readJsonBody(req);
    const validated = validateGenerateTeamDraftRequest(raw);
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
    const draft = await generateTeamDraft(ctx, validated.data);
    ctx.teamDraftCache.record({
      draftId: draft.draftId,
      binding: draft.binding,
      generator: draft.generator,
      generatedAt: draft.generatedAt,
    });
    const payload: GenerateTeamDraftResponse = { draft };
    sendJson(res, 200, payload, corsHeaders);
    return true;
  }

  // 5a. Inspect repository before workspace creation (MUST precede /api/workspaces/:wid)
  if (method === 'POST' && pathname === API_ROUTES.WORKSPACES_INSPECT_REPO) {
    const raw = await readJsonBody(req);
    const validated = validateInspectRepoRequest(raw);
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
    const inspection = await ctx.gitManager.inspectRepo(validated.data.repoPath);
    sendJson(res, 200, inspection, corsHeaders);
    return true;
  }

  if (method === 'GET' && pathname === API_ROUTES.WORKSPACES_ATTENTION) {
    const report = await buildWorkspacesAttention(ctx, () => res.destroyed);
    if (!res.destroyed) sendJson(res, 200, report, corsHeaders);
    return true;
  }

  // 5b. Workspaces collection
  if (pathname === API_ROUTES.WORKSPACES) {
    if (method === 'GET') {
      const workspaces = ctx.store.listWorkspaces();
      const tasksByWs = ctx.store.listAllWorkspaceTaskSummaries();
      const alertCounts = ctx.store.listAlertCounts();
      const summaries: Record<string, WorkspaceRuntimeSummary> = {};
      for (const ws of workspaces) {
        const paneStates = ctx.ptyManager.listWorkspacePaneStates(ws.id, ws.panes, ws.repoPath);
        let runningPaneCount = 0;
        const boundTaskIds = new Set<string>();
        for (const p of paneStates) {
          if (p.status !== 'exited') runningPaneCount += 1;
          if (p.activeTaskId) boundTaskIds.add(p.activeTaskId);
        }
        const wsTasks = tasksByWs.get(ws.id) ?? [];
        let openTaskCount = 0;
        let readyTaskCount = 0;
        const taskSummaries: WorkspaceTaskSummary[] = [];
        for (const t of wsTasks) {
          const isOpen = !t.archived && t.status !== 'done';
          if (isOpen) {
            openTaskCount += 1;
            if (t.readyForMerge) readyTaskCount += 1;
          }
          if (boundTaskIds.has(t.id) || isOpen) {
            taskSummaries.push({
              id: t.id,
              ...(t.seq !== undefined ? { seq: t.seq } : {}),
              title: t.title,
            });
          }
        }
        let enabledPatrolCount = 0;
        for (const p of ws.patrols) {
          if (p.enabled) enabledPatrolCount += 1;
        }
        summaries[ws.id] = {
          unackedAlertCount: alertCounts.get(ws.id)?.count ?? 0,
          latestUnackedAlertId: alertCounts.get(ws.id)?.latestId,
          runningPaneCount,
          openTaskCount,
          enabledPatrolCount,
          readyTaskCount,
          panes: paneStates,
          tasks: taskSummaries,
        };
      }
      const payload: ListWorkspacesResponse = { workspaces, summaries };
      sendJson(res, 200, payload, corsHeaders);
      return true;
    }
    if (method === 'POST') {
      const raw = await readJsonBody(req);
      const validated = validateCreateWorkspaceRequest(raw);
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

      // Validate that repoPath exists and is a valid Git repository
      const inspection = await ctx.gitManager.inspectRepo(validated.data.repoPath);
      if (!inspection.valid) {
        sendError(
          res,
          400,
          'INVALID_REPO_PATH',
          inspection.error ?? `Invalid Git repository path: ${validated.data.repoPath}`,
          inspection,
          corsHeaders,
        );
        return true;
      }

      if (validated.data.repoConfigRevision !== undefined &&
          validated.data.repoConfigRevision !== inspection.repoConfigRevision) {
        sendError(res, 409, 'REPO_CONFIG_CHANGED',
          inspection.repoConfigPath + ' changed since preview. Inspect the repository again.', inspection, corsHeaders);
        return true;
      }
      const createPayload = {
        ...validated.data,
        defaultBranch:
          validated.data.defaultBranch ?? inspection.defaultBranch,
        repoConfigRevision: inspection.repoConfigRevision,
      };

      const workspace = ctx.store.createWorkspace(createPayload);
      for (const patrol of workspace.patrols) {
        ctx.patrolEngine.syncPatrol(patrol);
      }
      ctx.advisorWatchdog.syncWorkspace(workspace);
      ctx.wsHub.broadcastWorkspaceUpdated(workspace.id, 'created', workspace);
      if (workspace.autoStartPanes && ctx.enableAutoStartPanes) {
        for (const pane of workspace.panes) {
          try {
            ctx.ptyManager.startPane(workspace.id, pane.id);
          } catch {
            // keep creation non-fatal if a pane CLI isn't installed
          }
        }
      }
      sendJson(res, 201, { workspace }, corsHeaders);
      return true;
    }
  }

  if (method === 'POST' && pathname === API_ROUTES.TEAM_DRAFTS_APPLY) {
    return handleApplyTeamDraftRoute(ctx, reqCtx);
  }

  return false;
}

async function handleApplyTeamDraftRoute(
  ctx: DaemonRouteContext,
  reqCtx: ApiRequestContext,
): Promise<boolean> {
  const { req, res, corsHeaders } = reqCtx;
  const raw = await readJsonBody(req);
  const validated = validateApplyTeamDraftRequest(raw);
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
  const { applyId, draft, selection } = validated.data;
  const respondPriorApply = (priorApply: TeamDraftApplyRecord): boolean => {
    if (
      priorApply.draftId !== draft.draftId ||
      priorApply.mode !== draft.mode ||
      priorApply.repoPath !== draft.repoPath ||
      (priorApply.mode === 'update' && priorApply.workspaceId !== draft.workspaceId)
    ) {
      sendError(
        res,
        409,
        'TEAM_DRAFT_APPLY_CONFLICT',
        'This applyId was already used for a different team draft request.',
        { reason: 'apply-id-conflict' },
        corsHeaders,
      );
      return true;
    }
    const workspace = priorApply.workspaceId
      ? ctx.store.getWorkspace(priorApply.workspaceId)
      : undefined;
    if (!workspace) {
      sendError(
        res,
        409,
        'TEAM_DRAFT_STALE',
        'The workspace created by this apply request no longer exists.',
        { reason: 'workspace-missing' },
        corsHeaders,
      );
      return true;
    }
    ctx.teamDraftCache.consume(draft.draftId);
    const response: ApplyTeamDraftResponse = {
      workspace,
      appliedSections: priorApply.appliedSections,
      alreadyApplied: true,
    };
    sendJson(res, priorApply.mode === 'create' ? 201 : 200, response, corsHeaders);
    return true;
  };
  const priorApply = ctx.store.getTeamDraftApplyRecord(applyId);
  if (priorApply) return respondPriorApply(priorApply);
  if (ctx.store.isTeamDraftConsumed(draft.draftId)) {
    ctx.teamDraftCache.consume(draft.draftId);
    sendError(
      res,
      409,
      'TEAM_DRAFT_STALE',
      'This team draft was already applied. Generate a new draft before applying again.',
      { reason: 'already-applied' },
      corsHeaders,
    );
    return true;
  }
  const pending = ctx.teamDraftCache.lookup(draft.draftId);
  if (!pending) {
    const latePriorApply = ctx.store.getTeamDraftApplyRecord(applyId);
    if (latePriorApply) return respondPriorApply(latePriorApply);
    sendError(
      res,
      409,
      'TEAM_DRAFT_STALE',
      'Team draft is unknown, expired, or belongs to another connection. Generate a new draft.',
      { reason: 'unknown-draft' },
      corsHeaders,
    );
    return true;
  }
  const binding = pending.binding;
  if (
    draft.mode !== binding.mode ||
    draft.repoPath !== binding.repoPath ||
    (draft.workspaceId ?? undefined) !== binding.workspaceId
  ) {
    ctx.teamDraftCache.consume(draft.draftId);
    sendError(
      res,
      409,
      'TEAM_DRAFT_STALE',
      'Draft target no longer matches its generation binding. Generate a new draft.',
      { reason: 'binding-mismatch' },
      corsHeaders,
    );
    return true;
  }
  const selectedSections = TEAM_DRAFT_SECTIONS.filter((section) => selection[section] === true);
  const sendStale = (
    reason: string,
    message: string,
    extra?: Record<string, unknown>,
  ): boolean => {
    // A concurrent request with the same applyId may have committed while this request
    // was awaiting repository inspection. Its committed receipt wins over stale checks.
    const lateReceipt = ctx.store.getTeamDraftApplyRecord(applyId);
    if (lateReceipt) return respondPriorApply(lateReceipt);
    ctx.teamDraftCache.consume(draft.draftId);
    sendError(res, 409, 'TEAM_DRAFT_STALE', message, { reason, ...(extra ?? {}) }, corsHeaders);
    return true;
  };
  const sendInvalid = (error: TeamDraftApplyError): boolean => {
    sendError(
      res,
      400,
      'TEAM_DRAFT_INVALID',
      error.message,
      { draftErrorCode: error.code, ...(error.detail ? { detail: error.detail } : {}) },
      corsHeaders,
    );
    return true;
  };
  const record = {
    applyId,
    draftId: draft.draftId,
    mode: binding.mode,
    ...(binding.workspaceId ? { workspaceId: binding.workspaceId } : {}),
    repoPath: binding.repoPath,
    appliedSections: selectedSections,
    createdAt: new Date().toISOString(),
  };

  if (binding.mode === 'create') {
    const inspection = await ctx.gitManager.inspectRepo(binding.repoPath);
    if (!inspection.valid) {
      return sendStale(
        'repo-changed',
        'Repository path is no longer a valid Git repository. Generate a new draft.',
      );
    }
    if ((inspection.repoConfigRevision ?? null) !== (binding.repoConfigRevision ?? null)) {
      return sendStale(
        'repo-config-changed',
        'Repository .24hours/workspace.json changed after this draft was generated. Generate a new draft.',
      );
    }
    let createPayload;
    try {
      createPayload = buildTeamDraftCreatePayload(draft, selection);
    } catch (error) {
      if (error instanceof TeamDraftApplyError) return sendInvalid(error);
      throw error;
    }
    createPayload.autoStartPanes = false;
    if (!createPayload.defaultBranch?.trim()) {
      createPayload.defaultBranch = inspection.defaultBranch || 'main';
    }
    createPayload.mergeAuthority = selection.merge
      ? createPayload.mergeAuthority ?? 'human'
      : 'human';
    if (inspection.repoConfigRevision !== undefined) {
      createPayload.repoConfigRevision = inspection.repoConfigRevision;
    } else {
      delete createPayload.repoConfigRevision;
    }
    const createValidated = validateCreateWorkspaceRequest(createPayload);
    if (!createValidated.ok) {
      sendError(
        res,
        400,
        'VALIDATION_ERROR',
        createValidated.errors.join('; '),
        createValidated.errors,
        corsHeaders,
      );
      return true;
    }
    let createResult;
    try {
      createResult = ctx.store.applyTeamDraftCreateAtomic(createPayload, record);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes('changed since preview')
      ) {
        return sendStale(
          'repo-config-changed',
          'Repository .24hours/workspace.json changed after this draft was generated. Generate a new draft.',
        );
      }
      throw error;
    }
    if (!createResult.applied) {
      ctx.teamDraftCache.consume(draft.draftId);
      const replay: ApplyTeamDraftResponse = {
        workspace: createResult.workspace,
        appliedSections: createResult.record.appliedSections,
        alreadyApplied: true,
      };
      sendJson(res, 201, replay, corsHeaders);
      return true;
    }
    const workspace = createResult.workspace;
    ctx.teamDraftCache.consume(draft.draftId);
    for (const patrol of workspace.patrols) {
      ctx.patrolEngine.syncPatrol(patrol);
    }
    ctx.advisorWatchdog.syncWorkspace(workspace);
    ctx.wsHub.broadcastWorkspaceUpdated(workspace.id, 'created', workspace);
    const response: ApplyTeamDraftResponse = {
      workspace,
      appliedSections: selectedSections,
    };
    sendJson(res, 201, response, corsHeaders);
    return true;
  }

  const workspaceId = binding.workspaceId;
  if (!workspaceId) {
    return sendStale('binding-mismatch', 'Draft is missing its target workspace.');
  }
  const workspace = ctx.store.getWorkspace(workspaceId);
  if (!workspace) {
    return sendStale('workspace-missing', 'Target workspace no longer exists. Generate a new draft.');
  }
  if (workspace.repoPath !== binding.repoPath) {
    return sendStale(
      'repo-mismatch',
      'Workspace repository changed after this draft was generated.',
    );
  }
  if (workspace.updatedAt !== binding.workspaceUpdatedAt) {
    return sendStale(
      'workspace-changed',
      'Workspace changed after this draft was generated. Generate a new draft before applying.',
      { currentUpdatedAt: workspace.updatedAt },
    );
  }
  const inspection = await ctx.gitManager.inspectRepo(workspace.repoPath);
  if (
    !inspection.valid ||
    (inspection.repoConfigRevision ?? null) !== (binding.repoConfigRevision ?? null)
  ) {
    return sendStale(
      'repo-config-changed',
      'Repository .24hours/workspace.json changed after this draft was generated. Generate a new draft.',
    );
  }
  let plan;
  try {
    plan = buildTeamDraftUpdatePlan(draft, selection, workspace);
  } catch (error) {
    if (error instanceof TeamDraftApplyError) return sendInvalid(error);
    throw error;
  }
  if (Object.keys(plan.workspacePatch).length > 0) {
    const patchValidated = validateUpdateWorkspaceRequest(plan.workspacePatch);
    if (!patchValidated.ok) {
      sendError(
        res,
        400,
        'VALIDATION_ERROR',
        patchValidated.errors.join('; '),
        patchValidated.errors,
        corsHeaders,
      );
      return true;
    }
  }
  for (const update of plan.paneUpdates) {
    const paneValidated = validateUpdatePaneRequest(update.payload);
    if (!paneValidated.ok) {
      sendError(
        res,
        400,
        'VALIDATION_ERROR',
        paneValidated.errors.join('; '),
        paneValidated.errors,
        corsHeaders,
      );
      return true;
    }
  }
  for (const create of plan.paneCreates) {
    const paneValidated = validateCreatePaneRequest(create);
    if (!paneValidated.ok) {
      sendError(
        res,
        400,
        'VALIDATION_ERROR',
        paneValidated.errors.join('; '),
        paneValidated.errors,
        corsHeaders,
      );
      return true;
    }
  }
  const expectedUpdatedAt = binding.workspaceUpdatedAt ?? workspace.updatedAt;
  const result = ctx.store.applyTeamDraftUpdateAtomic(
    workspaceId,
    plan,
    { ...record, workspaceId },
    expectedUpdatedAt,
  );
  if (!result.applied) {
    ctx.teamDraftCache.consume(draft.draftId);
    const replay: ApplyTeamDraftResponse = {
      workspace: result.workspace,
      appliedSections: result.record.appliedSections,
      alreadyApplied: true,
    };
    sendJson(res, 200, replay, corsHeaders);
    return true;
  }
  ctx.teamDraftCache.consume(draft.draftId);
  if (!result.previousWorkspace) {
    throw new Error(`Missing previous workspace snapshot for ${workspaceId}`);
  }
  const previousById = new Map(result.previousWorkspace.panes.map((pane) => [pane.id, pane]));
  for (const paneId of result.deletedPaneIds) {
    ctx.wsHub.clearPaneSubscriptions(paneId);
    ctx.ptyManager.removePaneSession(workspaceId, paneId);
    ctx.wsHub.resizeArbitrator.removePane(paneId);
    for (const alert of ctx.store.acknowledgePanePermissionAlerts(workspaceId, paneId)) {
      ctx.wsHub.broadcastAlertUpdated(workspaceId, alert);
    }
  }
  for (const updatedPane of result.updatedPanes) {
    const previous = previousById.get(updatedPane.id);
    if (previous && previous.adapterId !== updatedPane.adapterId) {
      ctx.ptyManager.purgePaneSessionFiles(updatedPane.id);
    }
    ctx.ptyManager.syncPaneConfig(updatedPane);
  }
  ctx.advisorWatchdog.syncWorkspace(result.workspace);
  ctx.wsHub.broadcastWorkspaceUpdated(workspaceId, 'updated', result.workspace);
  ctx.wsHub.broadcastBoardUpdated(workspaceId, 'workspace_updated');

  const previousReviewMode = result.previousWorkspace.reviewMode ?? DEFAULT_REVIEW_MODE;
  const previousMergeAuthority = result.previousWorkspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
  const previousMaxReviewRounds = result.previousWorkspace.maxReviewRounds;
  const nextReviewMode = result.workspace.reviewMode ?? DEFAULT_REVIEW_MODE;
  const nextMergeAuthority = result.workspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
  const nextMaxReviewRounds = result.workspace.maxReviewRounds;
  if (
    previousReviewMode !== nextReviewMode ||
    previousMergeAuthority !== nextMergeAuthority ||
    previousMaxReviewRounds !== nextMaxReviewRounds
  ) {
    try {
      await ctx.orchestrator.reconcileWorkspaceWorkflow(workspaceId, {
        reason: 'workspace_policy_updated',
        previousReviewMode,
        previousMergeAuthority,
        previousMaxReviewRounds,
      });
    } catch (err) {
      console.warn(`[24hours-daemon] Live workflow reconciliation failed for ${workspaceId}:`, err);
    }
  }
  for (const createdPane of result.createdPanes) {
    try {
      await ctx.orchestrator.reconcileWorkspaceWorkflow(workspaceId, {
        reason: 'pane_created',
        changedPane: { id: createdPane.id, name: createdPane.name, role: createdPane.role },
      });
    } catch (err) {
      console.warn(`[24hours-daemon] Live workflow reconciliation failed for ${workspaceId}:`, err);
    }
  }
  for (const updatedPane of result.updatedPanes) {
    const previous = previousById.get(updatedPane.id);
    if (!previous || previous.role === updatedPane.role) continue;
    try {
      await ctx.orchestrator.reconcileWorkspaceWorkflow(workspaceId, {
        reason: 'pane_updated',
        changedPane: {
          id: updatedPane.id,
          name: updatedPane.name,
          previousRole: previous.role,
          role: updatedPane.role,
        },
      });
    } catch (err) {
      console.warn(`[24hours-daemon] Live workflow reconciliation failed for ${workspaceId}:`, err);
    }
  }
  for (const paneId of result.deletedPaneIds) {
    const previous = previousById.get(paneId);
    if (!previous) continue;
    try {
      await ctx.orchestrator.reconcileWorkspaceWorkflow(workspaceId, {
        reason: 'pane_deleted',
        changedPane: { id: previous.id, name: previous.name, previousRole: previous.role },
      });
    } catch (err) {
      console.warn(`[24hours-daemon] Live workflow reconciliation failed for ${workspaceId}:`, err);
    }
  }
  const response: ApplyTeamDraftResponse = {
    workspace: result.workspace,
    appliedSections: selectedSections,
  };
  sendJson(res, 200, response, corsHeaders);
  return true;
}

async function resolveReadScope(ctx: DaemonRouteContext, { workspace, url }: WorkspaceRouteContext) {
  const paneIds = url.searchParams.getAll('paneId');
  const taskIds = url.searchParams.getAll('taskId');
  if (paneIds.length + taskIds.length > 1) {
    throw new DaemonHttpError(400, 'INVALID_SCOPE', 'Choose a single pane or task to inspect.');
  }
  const paneId = paneIds[0];
  const taskId = taskIds[0];
  let rootPath = workspace.repoPath;
  if (taskId !== undefined) {
    rootPath = await ctx.gitManager.taskReadDirectory(workspace, taskId);
  } else if (paneId !== undefined) {
    const pane = workspace.panes.find(candidate => candidate.id === paneId);
    if (!pane) throw new DaemonHttpError(404, 'PANE_NOT_FOUND', 'Pane not found in this workspace.');
    const runtime = ctx.ptyManager.getPaneState(pane);
    rootPath = runtime.worktreePath || runtime.cwd || pane.cwd || rootPath;
  }
  return { paneId, taskId, rootPath };
}

export async function handleWorkspaceScopedRoutes(
  ctx: DaemonRouteContext,
  wsCtx: WorkspaceRouteContext,
): Promise<boolean> {
  const { req, res, url, method, parts, corsHeaders, workspaceId, workspace } = wsCtx;

  // /api/workspaces/:wid
  if (parts.length === 3) {
    if (method === 'GET') {
      const activeOnly = url.searchParams.get('view') === 'active';
      const panes = ctx.ptyManager.listWorkspacePaneStates(workspaceId, workspace.panes, workspace.repoPath);
      const snapshot: WorkspaceSnapshotResponse = {
        workspace,
        panes,
        tasks: ctx.store.listTasks(workspaceId, activeOnly ? {
          includeArchived: true,
          activeAndBound: panes.flatMap(p => p.activeTaskId ? [p.activeTaskId] : []),
        } : { includeArchived: url.searchParams.get('includeArchived') === 'true' }),
        ...(activeOnly ? { taskHistory: ctx.store.taskHistory(workspaceId) } : {}),
        handoffs: ctx.store.listHandoffs(workspaceId, { limit: 100 }),
        handoffTotal: ctx.store.countHandoffs(workspaceId),
        patrols: workspace.patrols,
        recentPatrolRuns: ctx.store.listPatrolRuns(workspaceId),
        patrolStats24h: ctx.store.getPatrolStats24h(workspaceId),
        alerts: ctx.store.listAlerts(workspaceId, { limit: 100 }),
        unackedAlertCount: ctx.store.countUnacknowledgedAlerts(workspaceId),
      };
      if (activeOnly) {
        const recent = new Set(snapshot.handoffs.map(item => item.id));
        snapshot.outstandingDeliveries = snapshot.handoffTotal! > recent.size
          ? outstandingReceipts(ctx.store.recoveryDeliveries(workspaceId, { includePending: true }))
              .filter(item => !recent.has(item.id))
          : [];
      }
      // Missing/offline repositories must not block loading the board.
      await ctx.gitManager.populateTaskHeads(workspace.repoPath, snapshot.tasks).catch(() => undefined);
      sendJson(res, 200, activeOnly ? { ...snapshot, patrols: undefined } : snapshot, corsHeaders);
      return true;
    }
    if (method === 'PATCH') {
      const raw = await readJsonBody(req);
      const validated = validateUpdateWorkspaceRequest(raw);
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
      const previousReviewMode = workspace.reviewMode ?? DEFAULT_REVIEW_MODE;
      const previousMergeAuthority = workspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
      const previousMaxReviewRounds = workspace.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
      const updated = ctx.store.updateWorkspace(workspaceId, validated.data);
      if (!updated) {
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
      ctx.advisorWatchdog.syncWorkspace(updated);
      ctx.wsHub.broadcastWorkspaceUpdated(workspaceId, 'updated', updated);
      ctx.wsHub.broadcastBoardUpdated(workspaceId, 'workspace_updated');
      const nextReviewMode = updated.reviewMode ?? DEFAULT_REVIEW_MODE;
      const nextMergeAuthority = updated.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
      const nextMaxReviewRounds = updated.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
      if (
        previousReviewMode !== nextReviewMode ||
        previousMergeAuthority !== nextMergeAuthority ||
        previousMaxReviewRounds !== nextMaxReviewRounds
      ) {
        try {
          await ctx.orchestrator.reconcileWorkspaceWorkflow(workspaceId, {
            reason: 'workspace_policy_updated',
            previousReviewMode,
            previousMergeAuthority,
            previousMaxReviewRounds,
          });
        } catch (err) {
          console.warn(`[24hours-daemon] Live workflow reconciliation failed for ${workspaceId}:`, err);
        }
      }
      sendJson(res, 200, { workspace: updated }, corsHeaders);
      return true;
    }
    if (method === 'DELETE') {
      ctx.patrolEngine.removeWorkspacePatrols(workspaceId);
      ctx.advisorWatchdog.removeWorkspace(workspaceId);
      ctx.ptyManager.stopWorkspacePanes(workspaceId);
      for (const existingPane of workspace.panes) {
        ctx.wsHub.clearPaneSubscriptions(existingPane.id);
        ctx.wsHub.resizeArbitrator.removePane(existingPane.id);
      }
      ctx.shortTmpDirManager.cleanupWorkspaceTmpDirs(workspaceId);
      const deleted = ctx.store.deleteWorkspace(workspaceId);
      if (deleted) {
        ctx.wsHub.broadcastWorkspaceUpdated(workspaceId, 'deleted');
        ctx.wsHub.clearWorkspaceSubscriptions(workspaceId);
      }
      sendJson(res, 200, { deleted }, corsHeaders);
      return true;
    }
  }

  const section = parts[3];

  // --- TRUST REPO CONFIG ---
  if (section === 'trust-config' && parts.length === 4 && method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    const inspection = inspectRepoWorkspaceConfig(workspace.repoPath);
    if (inspection.error) {
      throw new DaemonHttpError(422, 'INVALID_REPO_CONFIG', 'Could not read a valid workspace configuration.');
    }
    const review: RepoConfigReview = {
      workspaceId,
      repoConfigRevision: inspection.revision,
      hasRepoConfig: inspection.hasRepoConfig,
      summary: inspection.summary,
      autoStartPanes: inspection.raw?.autoStartPanes === true,
    };
    const sourceRevision = url.searchParams.get('source');
    if (sourceRevision !== null) {
      if (!inspection.hasRepoConfig || sourceRevision !== inspection.revision) {
        throw new DaemonHttpError(409, 'REPO_CONFIG_CHANGED', 'Reload the repository configuration.');
      }
      // Use the file viewer's bounded, checkout-confined read. Never send
      // source with a routine summary or display a truncated file as complete.
      const file = await readWorkspaceFileContent({ workspaceId, rootPath: workspace.repoPath },
        '.24hours/workspace.json', 1024 * 1024);
      if (file.truncated || file.content === null) {
        throw new DaemonHttpError(422, 'REPO_CONFIG_NOT_PREVIEWABLE', 'Cannot show this file in full.');
      }
      if (repoConfigRevision(file.content) !== sourceRevision) {
        throw new DaemonHttpError(409, 'REPO_CONFIG_CHANGED', 'Reload the repository configuration.');
      }
      review.source = file.content;
    }
    sendJson(res, 200, review, corsHeaders);
    return true;
  }
  if (section === 'trust-config' && parts.length === 4 && method === 'POST') {
    const raw = await readJsonBody(req);
    const validated = validateTrustRepoConfigRequest(raw);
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
    const previousReviewMode = workspace.reviewMode ?? DEFAULT_REVIEW_MODE;
    const previousMergeAuthority = workspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
    const previousMaxReviewRounds = workspace.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
    const result = ctx.store.setWorkspaceRepoConfigTrust(workspaceId, validated.data.trust, validated.data.repoConfigRevision);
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
    for (const patrol of result.appliedPatrols) {
      ctx.patrolEngine.syncPatrol(patrol);
      ctx.wsHub.broadcastPatrolUpdated(workspaceId, patrol.id, 'created', patrol);
    }
    ctx.advisorWatchdog.syncWorkspace(result.workspace);
    ctx.wsHub.broadcastWorkspaceUpdated(workspaceId, 'updated', result.workspace);
    ctx.wsHub.broadcastBoardUpdated(workspaceId, 'workspace_updated');
    const nextReviewMode = result.workspace.reviewMode ?? DEFAULT_REVIEW_MODE;
    const nextMergeAuthority = result.workspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
    const nextMaxReviewRounds = result.workspace.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
    if (
      previousReviewMode !== nextReviewMode ||
      previousMergeAuthority !== nextMergeAuthority ||
      previousMaxReviewRounds !== nextMaxReviewRounds
    ) {
      try {
        await ctx.orchestrator.reconcileWorkspaceWorkflow(workspaceId, {
          reason: 'workspace_policy_updated',
          previousReviewMode,
          previousMergeAuthority,
          previousMaxReviewRounds,
        });
      } catch (err) {
        console.warn(`[24hours-daemon] Live workflow reconciliation failed for ${workspaceId}:`, err);
      }
    }
    sendJson(res, 200, { workspace: result.workspace }, corsHeaders);
    return true;
  }

  // --- WORKSPACE LIVE GIT CHANGES ---
  if (section === 'git' && parts[4] === 'changes' && parts.length === 5 && method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    const { paneId, taskId, rootPath } = await resolveReadScope(ctx, wsCtx);
    const files = url.searchParams.getAll('file');
    const maxBytesRaw = url.searchParams.get('maxBytes');
    const maxLinesRaw = url.searchParams.get('maxLines');
    const maxBytes = maxBytesRaw !== null ? Number(maxBytesRaw) : undefined;
    const maxLines = maxLinesRaw !== null ? Number(maxLinesRaw) : undefined;

    const changes = await ctx.gitManager.getWorkingTreeChanges(workspace, {
      cwd: rootPath, paneId, taskId,
      files,
      previewId: url.searchParams.get('previewId') ?? undefined,
      maxBytes:
        maxBytes !== undefined && Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : undefined,
      maxLines:
        maxLines !== undefined && Number.isFinite(maxLines) && maxLines > 0 ? maxLines : undefined,
    });
    sendJson(res, 200, changes, corsHeaders);
    return true;
  }

  // --- WORKSPACE READ-ONLY GIT COMMITS & SINGLE COMMIT DIFF ---
  if (
    section === 'git' &&
    parts[4] === 'commits' &&
    method === 'GET' &&
    (parts.length === 5 || parts.length === 6)
  ) {
    res.setHeader('Cache-Control', 'no-store');
    const { paneId, taskId, rootPath } = await resolveReadScope(ctx, wsCtx);

    if (parts.length === 5) {
      const limit = parsePositiveIntQueryParam(url, 'limit', MAX_GIT_COMMITS_LIMIT);
      const skip = parseNonNegativeIntQueryParam(url, 'skip', MAX_SAFE_GIT_SKIP);
      const rawScope = url.searchParams.get('scope');
      let scope: WorkspaceGitCommitsScope = 'head';
      if (rawScope !== null && rawScope.trim() !== '') {
        const trimmedScope = rawScope.trim();
        if (trimmedScope !== 'head' && trimmedScope !== 'default') {
          throw new DaemonHttpError(
            400,
            'INVALID_SCOPE',
            `Invalid commits scope "${trimmedScope}". Expected "head" or "default".`,
          );
        }
        scope = trimmedScope;
      }

      const commits = await ctx.gitManager.getWorkspaceCommits(workspace, {
        cwd: rootPath, paneId, taskId,
        limit,
        skip,
        scope,
      });
      sendJson(res, 200, commits, corsHeaders);
      return true;
    }

    const rawSha = parts[5]!;
    const fileParam = url.searchParams.get('file') ?? undefined;
    const maxBytes = parsePositiveIntQueryParam(url, 'maxBytes', 2 * 1024 * 1024);
    const maxLines = parsePositiveIntQueryParam(url, 'maxLines', 50_000);
    const detail = await ctx.gitManager.getWorkspaceCommitDetail(workspace, rawSha, {
      cwd: rootPath, paneId, taskId,
      file: fileParam,
      maxBytes,
      maxLines,
    });
    sendJson(res, 200, detail, corsHeaders);
    return true;
  }

  // --- WORKSPACE FILES ---
  const isFileContent = parts.length === 5 && parts[4] === 'content';
  const isFileSearch = parts.length === 5 && parts[4] === 'search';
  if (
    section === 'files' &&
    method === 'GET' &&
    (parts.length === 4 || isFileContent || isFileSearch)
  ) {
    res.setHeader('Cache-Control', 'no-store');
    const scope = { workspaceId, ...await resolveReadScope(ctx, wsCtx) };
    const path = url.searchParams.get('path') ?? undefined;
    if (isFileSearch) {
      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) controller.abort();
      };
      req.once('close', onClose);
      try {
        const rawLimit = url.searchParams.get('limit');
        const parsedLimit = rawLimit !== null && rawLimit !== '' ? Number(rawLimit) : undefined;
        const response = await searchWorkspaceFiles(scope, url.searchParams.get('q') ?? undefined, {
          path,
          limit: parsedLimit,
          signal: controller.signal,
        });
        if (!res.writableEnded) {
          sendJson(res, 200, response, corsHeaders);
        }
      } catch (err) {
        if (controller.signal.aborted) return true;
        throw err;
      } finally {
        req.off('close', onClose);
      }
      return true;
    }
    const rawOffsetBytes = url.searchParams.get('offsetBytes');
    const offsetBytes =
      rawOffsetBytes !== null && rawOffsetBytes !== '' ? Number(rawOffsetBytes) : undefined;
    const response = isFileContent
      ? await readWorkspaceFileContent(
          scope,
          path,
          Number(url.searchParams.get('maxBytes')),
          offsetBytes,
        )
      : await listWorkspaceFiles(scope, path, Number(url.searchParams.get('maxEntries')));
    sendJson(res, 200, response, corsHeaders);
    return true;
  }

  // --- AUTONOMOUS DELIVERY MORNING DIGEST ---
  if (section === 'digest') {
    if (parts.length === 4 && method === 'GET') {
      const sinceParam = url.searchParams.get('sinceHours');
      const sinceValidated = validateDigestSinceHours(
        sinceParam === null ? undefined : sinceParam,
      );
      if (!sinceValidated.ok) {
        sendError(
          res,
          400,
          'VALIDATION_ERROR',
          sinceValidated.errors.join('; '),
          sinceValidated.errors,
          corsHeaders,
        );
        return true;
      }
      const digest = buildWorkspaceDigest(ctx.store, workspaceId, {
        sinceHours: sinceValidated.data,
      });
      if (!digest) {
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
      sendJson(res, 200, { digest }, corsHeaders);
      return true;
    }

    if (parts.length === 5 && parts[4] === 'send' && method === 'POST') {
      const raw = await readJsonBody(req);
      const validated = validateSendWorkspaceDigestRequest(raw);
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
      let resolvedSinceHours = validated.data.sinceHours;
      if (resolvedSinceHours === undefined) {
        const sinceParam = url.searchParams.get('sinceHours');
        const sinceValidated = validateDigestSinceHours(
          sinceParam === null ? undefined : sinceParam,
        );
        if (!sinceValidated.ok) {
          sendError(
            res,
            400,
            'VALIDATION_ERROR',
            sinceValidated.errors.join('; '),
            sinceValidated.errors,
            corsHeaders,
          );
          return true;
        }
        resolvedSinceHours = sinceValidated.data;
      }

      const digest = buildWorkspaceDigest(ctx.store, workspaceId, {
        sinceHours: resolvedSinceHours,
      });
      if (!digest) {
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

      const enabledTargets = ctx.store.listEnabledWebhookTargetsForWorkspace(workspaceId);
      const idFilter =
        validated.data.webhookIds && validated.data.webhookIds.length > 0
          ? new Set(validated.data.webhookIds)
          : null;
      const matchingTargets = idFilter
        ? enabledTargets.filter((entry) => idFilter.has(entry.target.id))
        : enabledTargets;

      if (matchingTargets.length === 0) {
        sendError(
          res,
          400,
          'NO_ENABLED_WEBHOOKS',
          'No enabled webhook targets configured for this workspace.',
          undefined,
          corsHeaders,
        );
        return true;
      }

      const delivery = await ctx.webhookNotifier.sendDigest(workspaceId, digest, {
        webhookIds: validated.data.webhookIds,
      });
      sendJson(res, 200, delivery, corsHeaders);
      return true;
    }
  }

  return false;
}
