import { createHash } from 'node:crypto';
import type { HandoffEvent, RecordReviewRequest, RecordReviewResponse, Task } from '@24hours/shared';
import { DaemonHttpError } from '../../errors.js';
import type { StoreContext } from '../context.js';
import { getHandoff } from './tasksHandoffs.js';

export type ReviewResult = Pick<RecordReviewResponse,
  'verdict' | 'escalated' | 'consensusReached' | 'pendingReviewerPaneIds' | 'handoff'>;
type Receipt = Omit<ReviewResult, 'handoff'> & { handoffId?: string; notificationUnconfirmed?: boolean };

function requestHash(req: RecordReviewRequest) {
  return createHash('sha256').update(JSON.stringify([
    req.reviewerPaneId, req.decision, req.summary, req.headSha, Boolean(req.requireCurrentHead),
    req.notifyPaneId, req.expectedReviewer?.role, req.expectedReviewer?.adapterId,
    req.expectedRecipient?.role, req.expectedRecipient?.adapterId,
    ...(req.expectedAssigneeId !== undefined ? [req.expectedAssigneeId] : []),
    ...(req.waitForIdle || req.queueIfStopped ? [Boolean(req.waitForIdle), Boolean(req.queueIfStopped)] : []),
    ...(req.expectedVerdictRevision !== undefined ? [{ expectedVerdictRevision: req.expectedVerdictRevision }] : []),
  ])).digest('hex');
}

/** The first write shares the verdict transaction. The second records the
 * outcome of notifying a pane, which may finish after the transaction. */
export function saveReviewReceipt(
  ctx: StoreContext, taskId: string, req: RecordReviewRequest, result: ReviewResult, phase: 'recorded' | 'finished',
): void {
  if (!req.clientRequestId) return;
  const row: Receipt = {
    verdict: result.verdict, escalated: result.escalated, consensusReached: result.consensusReached,
    pendingReviewerPaneIds: result.pendingReviewerPaneIds, handoffId: result.handoff?.id,
    ...(phase === 'recorded' ? { notificationUnconfirmed: true } : {}),
  };
  const hash = requestHash(req);
  const json = JSON.stringify(row);
  const saved = phase === 'recorded'
    ? ctx.stmt(`INSERT INTO review_receipts(task_id, request_id, request_hash, result_json) VALUES (?, ?, ?, ?)
        ON CONFLICT(task_id, request_id) DO NOTHING`).run(taskId, req.clientRequestId, hash, json)
    : ctx.stmt('UPDATE review_receipts SET result_json = ? WHERE task_id = ? AND request_id = ? AND request_hash = ?')
        .run(json, taskId, req.clientRequestId, hash);
  if (!saved.changes) throw new DaemonHttpError(409, 'REVIEW_REQUEST_CONFLICT', 'This review request is already recorded.');
}

export function getReviewReceipt(
  ctx: StoreContext, task: Task, requestId: string, req?: RecordReviewRequest,
): RecordReviewResponse | undefined {
  const row = ctx.stmt('SELECT request_hash, result_json FROM review_receipts WHERE task_id = ? AND request_id = ?')
    .get(task.id, requestId) as { request_hash: string; result_json: string } | undefined;
  if (!row) return undefined;
  if (req && row.request_hash !== requestHash(req)) {
    throw new DaemonHttpError(409, 'REVIEW_REQUEST_CONFLICT', 'This request already recorded a different review.');
  }
  const { handoffId, ...result } = JSON.parse(row.result_json) as Receipt;
  let handoff: HandoffEvent | undefined;
  if (handoffId) {
    const current = getHandoff(ctx, handoffId);
    if (current?.workspaceId === task.workspaceId && current.taskId === task.id) handoff = current;
    else result.notificationUnconfirmed = true;
  }
  return { ...result, task, clientRequestId: requestId, recovered: true, ...(handoff ? { handoff } : {}) };
}
