import {
  API_ROUTES,
  DEFAULT_MAX_REVIEW_ROUNDS,
  DEFAULT_MERGE_AUTHORITY,
  DEFAULT_REVIEW_MODE,
  MAX_GIT_COMMITS_LIMIT,
  validateCreateWorkspaceRequest,
  validateDigestSinceHours,
  validateGenerateTeamDraftRequest,
  validateInspectRepoRequest,
  validateSendWorkspaceDigestRequest,
  validateTrustRepoConfigRequest,
  validateUpdateWorkspaceRequest,
  type ListWorkspacesResponse,
  type WorkspaceGitCommitsScope,
  type WorkspaceRuntimeSummary,
  type WorkspaceSnapshotResponse,
  type WorkspaceTaskSummary,
  type GenerateTeamDraftResponse,
} from '@24hours/shared';
import { buildWorkspaceDigest } from '../../digest.js';
import { generateTeamDraft } from '../../teamDraft.js';
import { DaemonHttpError } from '../../errors.js';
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

  return false;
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
    const result = ctx.store.setWorkspaceRepoConfigTrust(workspaceId, validated.data.trust);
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
    const ws = ctx.store.getWorkspace(workspaceId);
    if (!ws) {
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
    const paneIdParam = url.searchParams.get('paneId')?.trim() || undefined;
    const files = url.searchParams.getAll('file');
    const maxBytesRaw = url.searchParams.get('maxBytes');
    const maxLinesRaw = url.searchParams.get('maxLines');
    const maxBytes = maxBytesRaw !== null ? Number(maxBytesRaw) : undefined;
    const maxLines = maxLinesRaw !== null ? Number(maxLinesRaw) : undefined;

    let targetCwd: string | undefined;
    if (paneIdParam) {
      const paneCfg = ws.panes.find((p) => p.id === paneIdParam);
      if (paneCfg) {
        const paneState = ctx.ptyManager.getPaneState(paneCfg);
        targetCwd = paneState.worktreePath || paneState.cwd || paneCfg.cwd || ws.repoPath;
      }
    }

    const changes = await ctx.gitManager.getWorkingTreeChanges(ws, {
      cwd: targetCwd,
      paneId: paneIdParam,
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
    const rawPaneId = url.searchParams.get('paneId');
    const paneIdParam = rawPaneId !== null && rawPaneId !== '' ? rawPaneId : undefined;
    let targetCwd: string | undefined;
    if (paneIdParam !== undefined) {
      const paneCfg = workspace.panes.find((candidate) => candidate.id === paneIdParam);
      if (!paneCfg) {
        throw new DaemonHttpError(
          404,
          'PANE_NOT_FOUND',
          `Pane ${paneIdParam} not found in this workspace.`,
        );
      }
      const paneState = ctx.ptyManager.getPaneState(paneCfg);
      targetCwd = paneState.worktreePath || paneState.cwd || paneCfg.cwd || workspace.repoPath;
    }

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
        cwd: targetCwd,
        paneId: paneIdParam,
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
      cwd: targetCwd,
      paneId: paneIdParam,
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
    if (isFileContent || isFileSearch) res.setHeader('Cache-Control', 'no-store');
    const paneId = url.searchParams.get('paneId') ?? undefined;
    let rootPath = workspace.repoPath;
    if (paneId !== undefined) {
      const pane = workspace.panes.find((candidate) => candidate.id === paneId);
      if (!pane) throw new DaemonHttpError(404, 'PANE_NOT_FOUND', 'Pane not found in this workspace.');
      const runtime = ctx.ptyManager.getPaneState(pane);
      rootPath = runtime.worktreePath || runtime.cwd || pane.cwd || rootPath;
    }

    const scope = { workspaceId, paneId, rootPath };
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
