import { orderId } from '@24hours/shared';
import {
  PANE_BUFFER_READ_MODES,
  isPaneBufferReadMode,
  isPaneStatus,
  isWithdrawn,
  validateCreatePaneRequest,
  validateSendPaneMessageRequest,
  validateUpdatePaneRequest,
  type PaneRuntimeState,
  type ReportPaneStatusRequest,
} from '@24hours/shared';
import type { DaemonRouteContext, WorkspaceRouteContext } from '../context.js';
import { readJsonBody, sendError, sendJson } from '../webUiAuth.js';

export async function handleWorkspacePanesRoutes(
  ctx: DaemonRouteContext,
  wsCtx: WorkspaceRouteContext,
): Promise<boolean> {
  const { req, res, url, method, parts, corsHeaders, workspaceId } = wsCtx;
  const section = parts[3];

  // --- PANES ---
  if (section === 'panes') {
    if (parts.length === 4) {
      if (method === 'GET') {
        sendJson(
          res,
          200,
          { panes: ctx.ptyManager.listWorkspacePaneStates(workspaceId) },
          corsHeaders,
        );
        return true;
      }
      if (method === 'POST') {
        const raw = await readJsonBody(req);
        const validated = validateCreatePaneRequest(raw);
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
        const pane = ctx.store.createPane(workspaceId, validated.data);
        if (!pane) {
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
        const rollbackCreatedPane = () => {
          ctx.wsHub.clearPaneSubscriptions(pane.id);
          ctx.ptyManager.removePaneSession(workspaceId, pane.id);
          ctx.wsHub.resizeArbitrator.removePane(pane.id);
          ctx.store.deletePane(workspaceId, pane.id);
        };
        if (validated.data.startImmediately) {
          try {
            ctx.ptyManager.preflightPaneStart(pane);
          } catch (error) {
            rollbackCreatedPane();
            throw error;
          }
        }
        ctx.wsHub.broadcastWorkspaceUpdated(
          workspaceId,
          'updated',
          ctx.store.getWorkspace(workspaceId),
        );
        let runtime: PaneRuntimeState;
        if (validated.data.startImmediately) {
          try {
            runtime = ctx.ptyManager.startPane(workspaceId, pane.id);
          } catch (error) {
            rollbackCreatedPane();
            // The success broadcast already contained this pane; publish the corrected
            // persisted workspace snapshot so every subscriber converges after rollback.
            ctx.wsHub.broadcastWorkspaceUpdated(
              workspaceId,
              'updated',
              ctx.store.getWorkspace(workspaceId),
            );
            throw error;
          }
        } else {
          runtime = ctx.ptyManager.getPaneState(pane);
        }
        ctx.wsHub.broadcastBoardUpdated(workspaceId, 'workspace_updated');
        try {
          await ctx.orchestrator.reconcileWorkspaceWorkflow(workspaceId, {
            reason: 'pane_created',
            changedPane: { id: pane.id, name: pane.name, role: pane.role },
          });
        } catch (err) {
          console.warn(`[24hours-daemon] Live workflow reconciliation failed for ${workspaceId}:`, err);
        }
        sendJson(res, 201, { pane, runtime }, corsHeaders);
        return true;
      }
    }

    const paneId = parts[4];
    if (!paneId) {
      sendError(res, 404, 'NOT_FOUND', 'Pane ID required.', undefined, corsHeaders);
      return true;
    }

    const pane = ctx.store.getPaneInWorkspace(workspaceId, paneId);
    if (!pane) {
      sendError(res, 404, 'PANE_NOT_FOUND', `Pane ${paneId} not found.`, undefined, corsHeaders);
      return true;
    }

    if (parts[5] === 'queue' && parts.length === 6 && method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, 200, { workspaceId, paneId, items: ctx.ptyManager.listQueuedHandoffs(workspaceId, paneId) }, corsHeaders);
      return true;
    }
    if (parts[5] === 'queue' && parts.length === 7 && method === 'DELETE') {
      const previous = ctx.store.getHandoff(parts[6]!);
      if (!previous || previous.workspaceId !== workspaceId || previous.toPaneId !== paneId) {
        sendError(res, 404, 'HANDOFF_NOT_FOUND', 'No such handoff for this pane.', undefined, corsHeaders);
        return true;
      }
      if (isWithdrawn(previous)) {
        sendJson(res, 200, { handoff: previous }, corsHeaders);
        return true;
      }
      const handoff = ctx.ptyManager.withdrawQueuedHandoff(workspaceId, paneId, previous.id);
      if (!handoff) {
        sendError(res, 409, 'HANDOFF_NO_LONGER_QUEUED', 'Delivery may have started. Check the terminal before resending.', undefined, corsHeaders);
        return true;
      }
      ctx.wsHub.broadcastHandoff(workspaceId, handoff);
      sendJson(res, 200, { handoff }, corsHeaders);
      return true;
    }

    if (parts.length === 5) {
      if (method === 'GET') {
        sendJson(res, 200, { pane, runtime: ctx.ptyManager.getPaneState(pane) }, corsHeaders);
        return true;
      }
      if (method === 'PATCH') {
        const raw = await readJsonBody(req);
        const validated = validateUpdatePaneRequest(raw);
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
        const effectiveScope = validated.data.permissionScope ?? pane.permissionScope;
        if (validated.data.autoApprove === true && effectiveScope === 'read-only') {
          sendError(
            res,
            400,
            'VALIDATION_ERROR',
            'autoApprove cannot be enabled when permissionScope is "read-only".',
            ['autoApprove cannot be enabled when permissionScope is "read-only".'],
            corsHeaders,
          );
          return true;
        }
        const updated = ctx.store.updatePane(workspaceId, paneId, validated.data);
        if (!updated) {
          sendError(
            res,
            404,
            'PANE_NOT_FOUND',
            `Pane ${paneId} not found.`,
            undefined,
            corsHeaders,
          );
          return true;
        }
        if (updated.adapterId !== pane.adapterId) {
          ctx.ptyManager.purgePaneSessionFiles(paneId);
        }
        const runtime = ctx.ptyManager.syncPaneConfig(updated);
        ctx.wsHub.broadcastWorkspaceUpdated(
          workspaceId,
          'updated',
          ctx.store.getWorkspace(workspaceId),
        );
        ctx.wsHub.broadcastBoardUpdated(workspaceId, 'workspace_updated');
        if (updated.role !== pane.role) {
          try {
            await ctx.orchestrator.reconcileWorkspaceWorkflow(workspaceId, {
              reason: 'pane_updated',
              changedPane: {
                id: updated.id,
                name: updated.name,
                previousRole: pane.role,
                role: updated.role,
              },
            });
          } catch (err) {
            console.warn(
              `[24hours-daemon] Live workflow reconciliation failed for ${workspaceId}:`,
              err,
            );
          }
        }
        sendJson(res, 200, { pane: updated, runtime }, corsHeaders);
        return true;
      }
      if (method === 'DELETE') {
        ctx.wsHub.clearPaneSubscriptions(paneId);
        ctx.ptyManager.removePaneSession(workspaceId, paneId);
        ctx.wsHub.resizeArbitrator.removePane(paneId);
        const deleted = ctx.store.deletePane(workspaceId, paneId);
        if (deleted) {
          for (const alert of ctx.store.acknowledgePanePermissionAlerts(workspaceId, paneId)) {
            ctx.wsHub.broadcastAlertUpdated(workspaceId, alert);
          }
          ctx.wsHub.broadcastWorkspaceUpdated(
            workspaceId,
            'updated',
            ctx.store.getWorkspace(workspaceId),
          );
          ctx.wsHub.broadcastBoardUpdated(workspaceId, 'workspace_updated');
          try {
            await ctx.orchestrator.reconcileWorkspaceWorkflow(workspaceId, {
              reason: 'pane_deleted',
              changedPane: { id: pane.id, name: pane.name, previousRole: pane.role },
            });
          } catch (err) {
            console.warn(
              `[24hours-daemon] Live workflow reconciliation failed for ${workspaceId}:`,
              err,
            );
          }
        } else {
          ctx.wsHub.broadcastBoardUpdated(workspaceId, 'workspace_updated');
        }
        sendJson(res, 200, { deleted }, corsHeaders);
        return true;
      }
    }

    if (parts.length === 6) {
      const action = parts[5];
      if (action === 'start' && method === 'POST') {
        const runtime = ctx.ptyManager.startPane(workspaceId, paneId, { manual: true });
        sendJson(res, 200, { runtime }, corsHeaders);
        return true;
      }
      if (action === 'stop' && method === 'POST') {
        const runtime = ctx.ptyManager.stopPane(workspaceId, paneId);
        sendJson(res, 200, { runtime }, corsHeaders);
        return true;
      }
      if (action === 'restart' && method === 'POST') {
        const runtime = ctx.ptyManager.restartPane(workspaceId, paneId);
        sendJson(res, 200, { runtime }, corsHeaders);
        return true;
      }
      if (action === 'interrupt' && method === 'POST') {
        const runtime = ctx.ptyManager.interruptPane(workspaceId, paneId);
        sendJson(res, 200, { runtime }, corsHeaders);
        return true;
      }
      if (action === 'buffer' && method === 'GET') {
        const linesParam = url.searchParams.get('lines');
        const lines = linesParam ? Number.parseInt(linesParam, 10) : undefined;
        const rawParam = url.searchParams.get('raw');
        const ansiParam = url.searchParams.get('ansi');
        const modeParam = url.searchParams.get('mode');
        if (modeParam !== null && !isPaneBufferReadMode(modeParam)) {
          sendError(
            res,
            400,
            'VALIDATION_ERROR',
            `Invalid buffer mode "${modeParam}". Valid modes: ${PANE_BUFFER_READ_MODES.join(', ')}.`,
            [`mode must be one of: ${PANE_BUFFER_READ_MODES.join(', ')}.`],
            corsHeaders,
          );
          return true;
        }
        const includeRaw =
          rawParam === '1' ||
          rawParam === 'true' ||
          ansiParam === '1' ||
          ansiParam === 'true' ||
          modeParam === 'raw';
        const buffer = await ctx.ptyManager.readPaneBuffer(paneId, lines, {
          mode: modeParam ?? undefined,
          raw: includeRaw,
        });
        sendJson(res, 200, buffer, corsHeaders);
        return true;
      }
      if (action === 'send' && method === 'POST') {
        const raw = await readJsonBody(req);
        const validated = validateSendPaneMessageRequest(raw);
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
        const task = validated.data.taskId && ctx.store.resolveTask(workspaceId, validated.data.taskId);
        if (task && orderId(task) && (validated.data.kind !== 'human_note' || pane.id !== task.assignedPaneId ||
            pane.role !== 'dev' || 'x-pane-id' in req.headers || 'x-hook-token' in req.headers || 'x-patrol-id' in req.headers)) {
          sendError(res, 409, 'ORDER_MANAGED', 'Use the current work order attempt to dispatch work.', undefined, corsHeaders);
          return true;
        }
        const handoff = await ctx.orchestrator.sendToPane(workspaceId, paneId, validated.data);
        sendJson(res, 200, { handoff }, corsHeaders);
        return true;
      }
      if (action === 'status' && method === 'POST') {
        const rawBody = await readJsonBody(req);
        if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
          sendError(
            res,
            400,
            'VALIDATION_ERROR',
            'Request body must be a JSON object.',
            undefined,
            corsHeaders,
          );
          return true;
        }
        const body = rawBody as Partial<ReportPaneStatusRequest>;
        if (!isPaneStatus(body.status)) {
          sendError(res, 400, 'VALIDATION_ERROR', 'Invalid pane status.', undefined, corsHeaders);
          return true;
        }
        const validSources = new Set(['manual', 'hook', 'osc', 'pty_activity', 'exit']);
        const source =
          typeof body.source === 'string' && validSources.has(body.source) ? body.source : 'manual';
        const detail = typeof body.detail === 'string' ? body.detail.slice(0, 1024) : undefined;
        const runtime = ctx.ptyManager.reportStatus(
          workspaceId,
          paneId,
          body.status,
          source,
          detail,
        );
        sendJson(res, 200, { runtime }, corsHeaders);
        return true;
      }
    }
  }

  // --- HANDOFFS ---
  if (section === 'handoffs' && parts.length === 5 && method === 'PATCH') {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        !('taskId' in body) || typeof body.taskId !== 'string' || !body.taskId ||
        !('expectedVersion' in body) || typeof body.expectedVersion !== 'number' ||
        !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 0 ||
        !('checked' in body) || typeof body.checked !== 'boolean' || Object.keys(body).length !== 3) {
      sendError(res, 400, 'VALIDATION_ERROR', 'Expected taskId, expectedVersion and checked.', undefined, corsHeaders);
      return true;
    }
    const { taskId, checked, expectedVersion } = body;
    const previous = ctx.store.getHandoff(parts[4]!);
    if (!previous || previous.workspaceId !== workspaceId || previous.taskId !== taskId) {
      sendError(res, 404, 'HANDOFF_NOT_FOUND', 'Handoff not found for this task.', undefined, corsHeaders);
      return true;
    }
    if (previous.deliveryStatus === 'unconfirmed' && Boolean(previous.deliveryCheckedAt) === checked &&
        (previous.deliveryVersion === expectedVersion || previous.deliveryVersion === expectedVersion + 1)) {
      sendJson(res, 200, { handoff: previous }, corsHeaders);
      return true;
    }
    const handoff = ctx.store.checkHandoff(workspaceId, previous.id, { taskId, checked, expectedVersion });
    if (!handoff) {
      sendError(res, 409, 'HANDOFF_CHANGED', 'Reopen this receipt to check its current state.', undefined, corsHeaders);
      return true;
    }
    ctx.wsHub.broadcastHandoff(workspaceId, handoff);
    sendJson(res, 200, { handoff }, corsHeaders);
    return true;
  }
  if (section === 'handoffs' && parts.length === 5 && method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    const handoff = ctx.store.getHandoff(parts[4]!);
    if (!handoff || handoff.workspaceId !== workspaceId) {
      sendError(res, 404, 'HANDOFF_NOT_FOUND', 'Handoff not found in this workspace.', undefined, corsHeaders);
    } else {
      sendJson(res, 200, { handoff }, corsHeaders);
    }
    return true;
  }
  if (section === 'handoffs' && parts.length === 4 && method === 'GET') {
    const rawTaskId = url.searchParams.get('taskId') ?? undefined;
    const taskId = rawTaskId
      ? (ctx.store.resolveTask(workspaceId, rawTaskId)?.id ?? rawTaskId)
      : undefined;
    const limitParam = url.searchParams.get('limit');
    const parsedLimit = limitParam ? Number.parseInt(limitParam, 10) : 100;
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 500) : 100;
    const beforeId = url.searchParams.get('beforeId')?.trim() || undefined;
    const total = ctx.store.countHandoffs(workspaceId, { taskId });
    if (beforeId) {
      const rows = ctx.store.listHandoffs(workspaceId, { taskId, limit: limit + 1, beforeId });
      const hasMore = rows.length > limit;
      sendJson(
        res,
        200,
        { handoffs: hasMore ? rows.slice(0, limit) : rows, total, hasMore },
        corsHeaders,
      );
      return true;
    }
    const offsetParam = url.searchParams.get('offset');
    const parsedOffset = offsetParam ? Number.parseInt(offsetParam, 10) : 0;
    const offset = Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;
    const handoffs = ctx.store.listHandoffs(workspaceId, { taskId, limit, offset });
    sendJson(
      res,
      200,
      { handoffs, total, hasMore: offset + handoffs.length < total },
      corsHeaders,
    );
    return true;
  }

  return false;
}
