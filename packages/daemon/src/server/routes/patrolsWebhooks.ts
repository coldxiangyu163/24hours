import {
  API_ROUTES,
  validateCreatePatrolRequest,
  validateCreateWebhookRequest,
  validateRunPatrolRequest,
  validateUpdatePatrolRequest,
  validateUpdateWebhookRequest,
} from '@24hours/shared';
import type { ApiRequestContext, DaemonRouteContext, WorkspaceRouteContext } from '../context.js';
import { readJsonBody, sendError, sendJson } from '../webUiAuth.js';

export async function handleWebhookRoutes(
  ctx: DaemonRouteContext,
  reqCtx: ApiRequestContext,
): Promise<boolean> {
  const { req, res, method, pathname, parts, corsHeaders } = reqCtx;

  // 4d. Outbound webhook targets (daemon-global with optional workspace scoping)
  if (pathname === API_ROUTES.WEBHOOKS) {
    if (method === 'GET') {
      sendJson(res, 200, { webhooks: ctx.store.listWebhookTargets() }, corsHeaders);
      return true;
    }
    if (method === 'POST') {
      const raw = await readJsonBody(req);
      const validated = validateCreateWebhookRequest(raw);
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
      const webhook = ctx.store.createWebhookTarget(validated.data);
      sendJson(res, 201, { webhook }, corsHeaders);
      return true;
    }
  }

  if (parts[0] === 'api' && parts[1] === 'webhooks' && parts.length >= 3) {
    const webhookId = parts[2]!;
    if (parts.length === 3 && method === 'GET') {
      const webhook = ctx.store.getWebhookTarget(webhookId);
      if (!webhook) {
        sendError(
          res,
          404,
          'WEBHOOK_NOT_FOUND',
          `Webhook ${webhookId} not found.`,
          undefined,
          corsHeaders,
        );
        return true;
      }
      sendJson(res, 200, { webhook }, corsHeaders);
      return true;
    }

    if (parts.length === 3 && method === 'PATCH') {
      const raw = await readJsonBody(req);
      const validated = validateUpdateWebhookRequest(raw);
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
      const updated = ctx.store.updateWebhookTarget(webhookId, validated.data);
      if (!updated) {
        sendError(
          res,
          404,
          'WEBHOOK_NOT_FOUND',
          `Webhook ${webhookId} not found.`,
          undefined,
          corsHeaders,
        );
        return true;
      }
      sendJson(res, 200, { webhook: updated }, corsHeaders);
      return true;
    }

    if (parts.length === 3 && method === 'DELETE') {
      const deleted = ctx.store.deleteWebhookTarget(webhookId);
      if (deleted) {
        ctx.webhookNotifier.clearTarget(webhookId);
      }
      sendJson(res, 200, { deleted }, corsHeaders);
      return true;
    }

    if (parts.length === 4 && parts[3] === 'test' && method === 'POST') {
      const result = await ctx.webhookNotifier.testWebhook(webhookId);
      if (!result) {
        sendError(
          res,
          404,
          'WEBHOOK_NOT_FOUND',
          `Webhook ${webhookId} not found.`,
          undefined,
          corsHeaders,
        );
        return true;
      }
      sendJson(res, 200, result, corsHeaders);
      return true;
    }
  }

  return false;
}

export async function handleWorkspacePatrolsAlertsRoutes(
  ctx: DaemonRouteContext,
  wsCtx: WorkspaceRouteContext,
): Promise<boolean> {
  const { req, res, url, method, parts, corsHeaders, workspaceId } = wsCtx;
  const section = parts[3];

  // --- PATROLS ---
  if (section === 'patrols') {
    if (parts.length === 4) {
      if (method === 'GET') {
        sendJson(
          res,
          200,
          {
            patrols: ctx.store.listPatrols(workspaceId),
            recentRuns: ctx.store.listPatrolRuns(workspaceId),
            patrolStats24h: ctx.store.getPatrolStats24h(workspaceId),
          },
          corsHeaders,
        );
        return true;
      }
      if (method === 'POST') {
        const raw = await readJsonBody(req);
        const validated = validateCreatePatrolRequest(raw);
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
        const report: { repoConfigSynced?: boolean } = {};
        const patrol = ctx.store.createPatrol(workspaceId, validated.data, report);
        if (!patrol) {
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
        ctx.patrolEngine.syncPatrol(patrol);
        ctx.wsHub.broadcastPatrolUpdated(workspaceId, patrol.id, 'created', patrol);
        sendJson(res, 201, { patrol, ...report }, corsHeaders);
        return true;
      }
    }

    const patrolId = parts[4];
    if (!patrolId) {
      sendError(res, 404, 'NOT_FOUND', 'Patrol ID required.', undefined, corsHeaders);
      return true;
    }
    const existingPatrol = ctx.store.getPatrolInWorkspace(workspaceId, patrolId);
    if (!existingPatrol) {
      sendError(
        res,
        404,
        'PATROL_NOT_FOUND',
        `Patrol ${patrolId} not found.`,
        undefined,
        corsHeaders,
      );
      return true;
    }

    if (parts.length === 5) {
      if (method === 'PATCH') {
        const raw = await readJsonBody(req);
        const validated = validateUpdatePatrolRequest(raw);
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
        const effectiveCommand =
          patch.command === undefined ? (existingPatrol.command ?? '') : (patch.command ?? '');
        const effectiveUrl =
          patch.url === undefined ? (existingPatrol.url ?? '') : (patch.url ?? '');
        const boundaryErrors: string[] = [];
        if (existingPatrol.kind === 'command' && effectiveCommand.trim().length === 0) {
          boundaryErrors.push('command is required and cannot be empty when kind is "command".');
        }
        if (existingPatrol.kind === 'http_poll' && effectiveUrl.trim().length === 0) {
          boundaryErrors.push('url is required and cannot be empty when kind is "http_poll".');
        }
        if (boundaryErrors.length > 0) {
          sendError(
            res,
            400,
            'VALIDATION_ERROR',
            boundaryErrors.join('; '),
            boundaryErrors,
            corsHeaders,
          );
          return true;
        }
        const report: { repoConfigSynced?: boolean } = {};
        const updated = ctx.store.updatePatrol(workspaceId, patrolId, patch, report);
        if (!updated) {
          sendError(
            res,
            404,
            'PATROL_NOT_FOUND',
            `Patrol ${patrolId} not found.`,
            undefined,
            corsHeaders,
          );
          return true;
        }
        ctx.patrolEngine.syncPatrol(updated);
        ctx.wsHub.broadcastPatrolUpdated(workspaceId, updated.id, 'updated', updated);
        sendJson(res, 200, { patrol: updated, ...report }, corsHeaders);
        return true;
      }
      if (method === 'DELETE') {
        const report: { repoConfigSynced?: boolean } = {};
        const deleted = ctx.store.deletePatrol(workspaceId, patrolId, report);
        const patrolStats24h = deleted ? ctx.store.getPatrolStats24h(workspaceId) : undefined;
        if (deleted) {
          ctx.patrolEngine.removePatrol(patrolId);
          ctx.wsHub.broadcastPatrolUpdated(workspaceId, patrolId, 'deleted', undefined, patrolStats24h);
        }
        sendJson(res, 200, { deleted, patrolStats24h, ...report }, corsHeaders);
        return true;
      }
    }

    if (parts.length === 6 && parts[5] === 'run' && method === 'POST') {
      const request = validateRunPatrolRequest(await readJsonBody(req));
      if (!request.ok) {
        sendError(res, 400, 'VALIDATION_ERROR', request.errors.join('; '), request.errors, corsHeaders);
        return true;
      }
      if (request.data.dryRun) {
        const preview = await ctx.patrolEngine.previewPatrolRun(workspaceId, patrolId);
        sendJson(res, 200, { preview }, corsHeaders);
        return true;
      }
      const run = await ctx.patrolEngine.runPatrol(workspaceId, patrolId);
      sendJson(res, 200, { run, patrolStats24h: ctx.store.getPatrolStats24h(workspaceId) }, corsHeaders);
      return true;
    }
  }

  // --- ALERTS ---
  if (section === 'alerts') {
    if (parts.length === 5 && parts[4] === 'recovery' && method === 'GET') {
      sendJson(res, 200, {
        merges: ctx.store.pendingMerges(workspaceId),
        deliveries: ctx.store.recoveryDeliveries(workspaceId),
        ...(url.searchParams.get('quality') === 'true' ? { quality: {
          ...ctx.store.historyCounts(workspaceId),
          scrollbackBytes: ctx.ptyManager.workspaceScrollbackBytes(workspaceId),
        } } : {}),
      }, corsHeaders);
      return true;
    }
    if (parts.length === 4 && method === 'GET') {
      const unacknowledgedOnly = url.searchParams.get('unacknowledged') === 'true';
      const limitParam = url.searchParams.get('limit');
      let limit = 100;
      if (limitParam !== null && limitParam.trim() !== '') {
        if (!/^\d+$/.test(limitParam.trim())) {
          sendError(
            res,
            400,
            'VALIDATION_ERROR',
            'limit must be a positive integer between 1 and 500.',
            undefined,
            corsHeaders,
          );
          return true;
        }
        const parsedLimit = Number.parseInt(limitParam.trim(), 10);
        if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
          sendError(
            res,
            400,
            'VALIDATION_ERROR',
            'limit must be a positive integer between 1 and 500.',
            undefined,
            corsHeaders,
          );
          return true;
        }
        limit = Math.min(parsedLimit, 500);
      }
      const alerts = ctx.store.listAlerts(workspaceId, {
        unacknowledgedOnly, limit: limit + 1, beforeId: url.searchParams.get('beforeId') ?? undefined,
      });
      const more = alerts.length > limit;
      if (more) alerts.pop();
      sendJson(
        res,
        200,
        {
          alerts, unackedAlertCount: ctx.store.countUnacknowledgedAlerts(workspaceId),
          ...(more ? { nextBeforeId: alerts.at(-1)!.id } : {}),
        },
        corsHeaders,
      );
      return true;
    }
    if (parts.length === 5 && parts[4] === 'ack-all' && method === 'POST') {
      // Callers without a cached page (CLI) use the boundary at request entry, before awaiting the body.
      const beforeId = url.searchParams.get('beforeId') ?? ctx.store.listAlerts(workspaceId, { limit: 1 })[0]?.id;
      const alerts = beforeId ? ctx.store.acknowledgeAllAlerts(workspaceId, beforeId) : [];
      for (const alert of alerts) ctx.wsHub.broadcastAlertUpdated(workspaceId, alert);
      sendJson(res, 200, { alerts, acknowledgedCount: alerts.length }, corsHeaders);
      return true;
    }
    if (parts.length === 6 && parts[5] === 'ack' && method === 'POST') {
      const alertId = parts[4]!;
      const alert = ctx.store.acknowledgeAlert(workspaceId, alertId);
      if (!alert) {
        sendError(res, 404, 'ALERT_NOT_FOUND', `Alert ${alertId} not found.`, undefined, corsHeaders);
        return true;
      }
      ctx.wsHub.broadcastAlertUpdated(workspaceId, alert);
      sendJson(res, 200, { alert }, corsHeaders);
      return true;
    }
  }

  return false;
}
