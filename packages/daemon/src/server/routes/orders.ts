import { validOrderId } from '@24hours/shared';
import { DaemonHttpError } from '../../errors.js';
import { WorkOrderService } from '../../orders/service.js';
import type { DaemonRouteContext, WorkspaceRouteContext } from '../context.js';
import { readJsonBody, sendJson } from '../webUiAuth.js';

export async function handleWorkspaceOrderRoutes(ctx: DaemonRouteContext, request: WorkspaceRouteContext) {
  const { req, res, parts, method, workspace, noStoreHeaders } = request;
  if (parts[3] !== 'orders') return false;
  const service = new WorkOrderService(ctx);
  const id = parts[4];
  if (method === 'GET' && parts.length === 5 && validOrderId(id)) {
    sendJson(res, 200, await service.receipt(workspace, id), noStoreHeaders);
    return true;
  }
  if (method !== 'POST') return false;
  const action = parts[5];
  const header = (key: string) => typeof req.headers[key] === 'string' ? req.headers[key].trim() : '';
  if (parts.length === 4 || action === 'start' || action === 'retry' || action === 'retry-review') {
    if (['x-pane-id', 'x-hook-token', 'x-patrol-id', 'x-24h-source'].some(key => key in req.headers)) {
      throw new DaemonHttpError(403, 'ORDER_INTAKE_ONLY', 'Only the external intake may dispatch or retry a work order.');
    }
    if (parts.length === 4) {
      const { created, receipt } = await service.import(workspace, await readJsonBody(req));
      sendJson(res, created ? 201 : 200, receipt, noStoreHeaders);
      return true;
    }
  }
  if (parts.length !== 6 || !validOrderId(id) || !action || !['ack', 'submit', 'review', 'retry', 'retry-review', 'start'].includes(action)) return false;
  const actor = { paneId: header('x-pane-id'), hookToken: header('x-hook-token') };
  const receipt = await service.mutate(workspace, id, action, await readJsonBody(req), actor);
  sendJson(res, 200, receipt, noStoreHeaders);
  return true;
}
