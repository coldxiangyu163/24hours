import { parseOrderJson, validOrderId, isRecord, onlyKeys, fullOrderSha } from '@24hours/shared';
import { DaemonHttpError } from '../../errors.js';
import { projectMemory, remember, reviewNote } from '../../orders/memory.js';
import { reviewIntake } from '../../orders/intake.js';
import { deliveryOverview, deliveryRecords } from '../../orders/overview.js';
import { editResource, resourceReport } from '../../orders/resources.js';
import { readPlanEvidence } from '../../orders/planEvidence.js';
import { WorkPlanService } from '../../orders/plans.js';
import { WorkOrderService } from '../../orders/service.js';
import type { DaemonRouteContext, WorkspaceRouteContext } from '../context.js';
import { readJsonBody, sendJson } from '../webUiAuth.js';

export async function handleWorkspaceOrderRoutes(ctx: DaemonRouteContext, request: WorkspaceRouteContext) {
  const { req, res, parts, method, workspace, noStoreHeaders } = request;
  const managed = ['x-pane-id', 'x-hook-token', 'x-patrol-id', 'x-24h-source'].some(key => key in req.headers);
  if (parts[3] === 'delivery' && method === 'POST' && parts.length === 5 && parts[4] === 'intake') {
    if (managed) throw new DaemonHttpError(403, 'ORDER_INTAKE_ONLY', 'Only external intake may import work.');
    const result = await reviewIntake(ctx, workspace, await readJsonBody(req, parseOrderJson));
    sendJson(res, result.stage === 'imported' ? 201 : 200, result, noStoreHeaders);
    return true;
  }
  if (parts[3] === 'delivery' && method === 'GET' && parts.length === 5 && parts[4] === 'records') {
    const params = request.url.searchParams;
    const kind = params.get('kind');
    const query = (params.get('q') ?? '').trim();
    const before = params.get('before') ?? undefined;
    if ((kind !== 'orders' && kind !== 'plans') || query.length > 160 || /[\u0000-\u001f]/.test(query) ||
        (before !== undefined && !validOrderId(before)) ||
        [...params.keys()].some(k => !['q', 'before', 'kind'].includes(k) || params.getAll(k).length > 1)) {
      throw new DaemonHttpError(400, 'INVALID_RECORD_QUERY', 'Choose an order or plan search with a valid cursor.');
    }
    sendJson(res, 200, await deliveryRecords(ctx, workspace, kind, query, before), noStoreHeaders);
    return true;
  }
  if (parts[3] === 'delivery' && method === 'GET' && (parts.length === 4 || parts.length === 5 && parts[4] === 'audit')) {
    const hours = request.url.searchParams.get('hours') ?? '24';
    if (hours !== '24' && hours !== '168') throw new DaemonHttpError(400, 'INVALID_WINDOW', 'Choose 24 or 168 hours.');
    const window = hours === '24' ? 24 : 168;
    if (parts[4] === 'audit') {
      const params = request.url.searchParams;
      if ((params.has('issues') && params.get('issues') !== 'true') ||
          [...params.keys()].some(k => !['hours', 'cursor', 'issues'].includes(k) || params.getAll(k).length > 1)) {
        throw new DaemonHttpError(400, 'INVALID_AUDIT_QUERY', 'Check the reporting window, filter and cursor.');
      }
      sendJson(res, 200, ctx.store.deliveryAudit(workspace.id, window, undefined, {
        issuesOnly: params.has('issues'), cursor: params.get('cursor') ?? undefined,
      }), noStoreHeaders);
    } else sendJson(res, 200, await deliveryOverview(ctx, workspace, window), noStoreHeaders);
    return true;
  }
  if (parts[3] !== 'orders' && parts[3] !== 'plans' && parts[3] !== 'resources' && parts[3] !== 'memory') return false;
  const invalidate = (topic: 'resources' | 'memory' | 'plans') => ctx.wsHub.broadcastWorkspace(workspace.id, {
    type: 'delivery:updated', workspaceId: workspace.id, topic, ts: new Date().toISOString(),
  });
  if (parts[3] === 'memory') {
    if (method === 'GET' && parts.length === 4) {
      sendJson(res, 200, await projectMemory(ctx, workspace, request.url.searchParams.get('archived') === 'true'), noStoreHeaders);
      return true;
    }
    if (method !== 'POST') return false;
    if (managed) throw new DaemonHttpError(403, 'ORDER_INTAKE_ONLY', 'Only external intake can authorize project notes.');
    if (parts.length === 4) {
      const saved = await remember(ctx, workspace, await readJsonBody(req));
      invalidate('memory');
      sendJson(res, 200, saved, noStoreHeaders);
      return true;
    }
    if (parts.length === 6 && validOrderId(parts[4]) && (parts[5] === 'confirm' || parts[5] === 'archive')) {
      const updated = await reviewNote(ctx, workspace, parts[4], parts[5], await readJsonBody(req));
      invalidate('memory');
      sendJson(res, 200, updated, noStoreHeaders);
      return true;
    }
    return false;
  }
  if (parts[3] === 'resources') {
    if (method === 'GET' && parts.length === 4) {
      const values = request.url.searchParams;
      sendJson(res, 200, resourceReport(ctx, workspace, values.getAll('skill'), values.get('channel') ?? undefined), noStoreHeaders);
      return true;
    }
    if (method === 'PATCH' && parts.length === 5 && validOrderId(parts[4])) {
      if (managed) throw new DaemonHttpError(403, 'ORDER_INTAKE_ONLY', 'Only external intake may update reported capacity.');
      const profile = editResource(ctx, workspace, parts[4], await readJsonBody(req));
      invalidate('resources');
      sendJson(res, 200, { workspaceId: workspace.id, paneId: parts[4], profile }, noStoreHeaders);
      return true;
    }
    return false;
  }
  if (parts[3] === 'plans') {
    const plan = new WorkPlanService(ctx);
    const id = parts[4];
    if (method === 'GET' && parts.length === 6 && parts[5] === 'evidence' && validOrderId(id)) {
      sendJson(res, 200, await readPlanEvidence(ctx, workspace, id), noStoreHeaders);
      return true;
    }
    if (method === 'GET' && parts.length === 6 && parts[5] === 'next' && validOrderId(id)) {
      sendJson(res, 200, await plan.previewNext(workspace, id), noStoreHeaders);
      return true;
    }
    if (method === 'GET' && parts.length === 5 && validOrderId(id)) {
      sendJson(res, 200, await plan.show(workspace, id), noStoreHeaders);
      return true;
    }
    if (method !== 'POST') return false;
    const preview = parts.length === 5 && id === 'check';
    if (managed && !preview) throw new DaemonHttpError(403, 'ORDER_INTAKE_ONLY', 'Only external intake can change work plans.');
    const raw = await readJsonBody(req, parseOrderJson);
    if (parts.length === 4 || preview) {
      const { receipt, created } = await plan.intake(workspace, raw, preview);
      sendJson(res, created ? 201 : 200, receipt, noStoreHeaders);
      return true;
    }
    if (parts.length !== 6 || !validOrderId(id) || !isRecord(raw)) return false;
    const version = raw.expectedControlVersion;
    if (version !== undefined && (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0)) {
      throw new DaemonHttpError(400, 'INVALID_PLAN_ACTION', 'Use the nonnegative controlVersion from the current plan.');
    }
    const stamp = raw.previewStamp;
    if (parts[5] === 'advance' && onlyKeys(raw, ['stepId', 'baseSha', 'expectedControlVersion', 'previewStamp']) &&
        (stamp === undefined || typeof stamp === 'string' && /^[a-f0-9]{64}$/.test(stamp) && version !== undefined) &&
        validOrderId(raw.stepId) && fullOrderSha(raw.baseSha)) {
      sendJson(res, 200, await plan.advance(workspace, id, raw.stepId, raw.baseSha, { expectedVersion: version, stamp }), noStoreHeaders);
      return true;
    }
    if ((parts[5] === 'pause' || parts[5] === 'resume') && onlyKeys(raw, ['expectedControlVersion'])) {
      const receipt = await plan.pause(workspace, id, parts[5] === 'pause', version);
      invalidate('plans');
      sendJson(res, 200, receipt, noStoreHeaders);
      return true;
    }
    throw new DaemonHttpError(400, 'INVALID_PLAN_ACTION', 'Use the advertised next step and full expected base SHA.');
  }
  const service = new WorkOrderService(ctx);
  const id = parts[4];
  if (method === 'GET' && parts.length === 6 && parts[5] === 'input' && validOrderId(id)) {
    sendJson(res, 200, await service.compareInput(workspace, id), noStoreHeaders);
    return true;
  }
  if (method === 'GET' && parts.length === 5 && validOrderId(id)) {
    sendJson(res, 200, await service.receipt(workspace, id), noStoreHeaders);
    return true;
  }
  if (method !== 'POST') return false;
  const action = parts[5] ?? '';
  const header = (key: string) => typeof req.headers[key] === 'string' ? req.headers[key].trim() : '';
  if (parts.length === 4 || ['start', 'retry', 'resolve', 'retry-review', 'confirm-base'].includes(action)) {
    if (managed) {
      throw new DaemonHttpError(403, 'ORDER_INTAKE_ONLY', 'Only the external intake may dispatch or retry a work order.');
    }
    if (parts.length === 4) {
      const { created, receipt } = await service.import(workspace, await readJsonBody(req, parseOrderJson));
      sendJson(res, created ? 201 : 200, receipt, noStoreHeaders);
      return true;
    }
  }
  if (parts.length !== 6 || !validOrderId(id) || !action || !['ack', 'submit', 'review', 'retry', 'resolve', 'retry-review', 'start', 'confirm-base'].includes(action)) return false;
  const actor = { paneId: header('x-pane-id'), hookToken: header('x-hook-token') };
  const receipt = await service.mutate(workspace, id, action, await readJsonBody(req), actor);
  sendJson(res, 200, receipt, noStoreHeaders);
  return true;
}
