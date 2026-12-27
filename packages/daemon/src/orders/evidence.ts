import {
  getUnresolvedUserRequirementFeedback, getTaskReviewDecision, latestReviewerVerdict, orderId,
  type MergeAuditProof, type OrderMember, type OrderTransport, type OrderVote, type Task, type WorkspaceConfig,
} from '@24hours/shared';
import { computePaneStartupConfigSignature } from '../pty/platformHelpers.js';
import { measurementsPassed } from './measurements.js';
import type { DaemonStore } from '../store.js';
import { executionContract, type OrderRecord } from '../store/domains/orders.js';

export function orderMemberMatches(record: OrderRecord, workspace: WorkspaceConfig, member: OrderMember, role: 'dev' | 'review' | 'advisor') {
  const pane = workspace.panes.find(p => p.id === member.paneId && p.role === role &&
    p.adapterId === member.adapterId && p.adapterId !== 'shell');
  return !!pane && record.memberSignatures?.[pane.id] === computePaneStartupConfigSignature(pane);
}

export function orderPolicyCurrent(record: OrderRecord, ws: WorkspaceConfig, policy: string) {
  if (record.reviewMode !== (ws.reviewMode ?? 'single') || record.repoPath !== ws.repoPath ||
      record.policy !== policy || !ws.worktreeEnabled || ws.repoConfigTrusted === false) return false;
  if (record.reviewMode === 'dual_consensus' || record.reviewMode === 'advisor_synthesizes') {
    const seats = ws.panes.filter(p => p.role === 'review');
    return seats.length === record.reviewers.length && seats.every(p => record.reviewers.some(r =>
      p.id === r.paneId && p.adapterId === r.adapterId));
  }
  return true;
}

export function reviewKey(attemptId: string, paneId: string) {
  return 'order_' + attemptId + '_' + paneId;
}

export function orderTransport(store: DaemonStore, record: OrderRecord, member: OrderMember, id?: string): OrderTransport {
  if (!id) return { status: store.preparingOrders.has(record.current.id) ||
    ['waiting', 'baseline', 'blocked'].includes(record.current.phase) ? 'not_sent' : 'unknown' };
  const handoff = store.getHandoff(id);
  if (!handoff || handoff.workspaceId !== record.workspaceId || handoff.taskId !== record.taskId ||
      handoff.toPaneId !== member.paneId) return { id, status: 'unknown' };
  return { id, status: handoff.writePending ? 'writing' : handoff.deliveryStatus, at: handoff.deliveredAt ?? handoff.createdAt };
}

export function orderVotes(store: DaemonStore, record: OrderRecord, task?: Task): OrderVote[] {
  const attempt = record.current;
  return (record.advisor ? [...record.reviewers, record.advisor] : record.reviewers).map(member => {
    const id = attempt.requests[member.paneId];
    const vote = task && store.getReviewReceipt(task, reviewKey(attempt.id, member.paneId))?.verdict;
    return {
      member, previousDeliveries: attempt.previousDeliveries?.[member.paneId],
      delivery: attempt.sendingReviewTo === member.paneId ? { status: 'unknown' } :
        id ? orderTransport(store, record, member, id) : { status: 'not_sent' },
      ...(vote ? { decision: vote.decision, headSha: vote.headSha, summary: vote.summary, recordedAt: vote.createdAt } : {}),
    };
  });
}

/** Used both when exporting a receipt and in the Git publication critical section.
 * A completed task flag, a successful PTY write, or a matching title is insufficient. */
export function orderBlockers(
  store: DaemonStore, workspace: WorkspaceConfig, task: Task, head: string, target: string, policy: string,
): string[] {
  const key = orderId(task);
  if (!key) return [];
  const order = store.getOrder(key);
  if (!order || order.workspaceId !== workspace.id || order.taskId !== task.id) return ['ORDER_MISSING'];
  const { current } = order;
  const contract = executionContract(order);
  const blockers = new Set<string>();
  if (task.archived || task.status === 'done') blockers.add('ORDER_CLOSED');
  if (contract.baseSha !== target || order.targetBranch !== workspace.defaultBranch) blockers.add('ORDER_BASE_CHANGED');
  if (!workspace.worktreeEnabled || !task.worktreePath || !task.branchName) blockers.add('ORDER_CHECKOUT_MISSING');
  if (!orderMemberMatches(order, workspace, current.owner, 'dev') || current.owner.paneId !== task.assignedPaneId) blockers.add('ORDER_OWNER_CHANGED');
  if (!current.receivedAt || orderTransport(store, order, current.owner, current.assignment).status !== 'delivered') {
    blockers.add('ORDER_NOT_RECEIVED');
  }
  if (!current.submission) blockers.add('ORDER_NOT_SUBMITTED');
  else if (current.submission.headSha !== head) blockers.add('ORDER_HEAD_CHANGED');
  if (current.scopeViolations?.length || !current.files?.length || current.files.some(f => !contract.allowedPaths.includes(f.path))) blockers.add('ORDER_SCOPE');
  const run = current.verification;
  if (!measurementsPassed(contract, current.measurements, head)) blockers.add('ORDER_MEASUREMENT_REQUIRED');
  if (!orderPolicyCurrent(order, workspace, policy)) blockers.add('ORDER_POLICY_CHANGED');
  if (!run?.passed || task.verifiedSha !== head || run.headSha !== head || run.id !== task.lastVerifyResult?.id ||
      task.lastVerifyResult?.policyHash !== policy || !task.lastVerifyResult?.passed ||
      contract.acceptance.some(item => !run.steps.some(step => step.id === item.checkId && step.passed))) {
    blockers.add('ORDER_CHECKS_REQUIRED');
  }
  if (order.reviewMode === 'adaptive') {
    const decision = getTaskReviewDecision(task);
    if (!decision || decision.headSha !== head) blockers.add('ORDER_DECISION_REQUIRED');
    else if (decision.scope === 'dual' && order.reviewers.length < 2) blockers.add('ORDER_DUAL_REQUIRED');
  }
  if (order.reviewMode === 'advisor_synthesizes' && order.reviewers.length > 1 && !order.advisor) blockers.add('ORDER_ADVISOR_REQUIRED');
  for (const member of order.advisor ? [...order.reviewers, order.advisor] : order.reviewers) {
    const synthesis = member === order.advisor;
    const vote = store.getReviewReceipt(task, reviewKey(current.id, member.paneId))?.verdict;
    if (!orderMemberMatches(order, workspace, member, synthesis ? 'advisor' : 'review') || member.paneId === current.owner.paneId) blockers.add('ORDER_REVIEWER_CHANGED');
    if (orderTransport(store, order, member, current.requests[member.paneId]).status !== 'delivered' ||
        !vote?.revisionId || vote.reviewerPaneId !== member.paneId || vote.decision !== 'approved' || vote.headSha !== head ||
        latestReviewerVerdict(task, member.paneId)?.revisionId !== vote.revisionId) {
      blockers.add(synthesis ? 'ORDER_ADVISOR_REQUIRED' : 'ORDER_REVIEW_REQUIRED');
    }
  }
  if (getUnresolvedUserRequirementFeedback(task, head).length) blockers.add('UNRESOLVED_USER_REQUIREMENT');
  if (current.phase !== 'review' || current.sendingReviewTo || task.reviewedSha !== head || task.status !== 'ready') blockers.add('ORDER_ACCEPTANCE_PENDING');
  return [...blockers];
}

/** Capture the proof with the merge event. The integrated commit may legitimately differ
 * from the candidate (squash or merge). Only compare the evidence to the candidate. */
export function mergeAuditProof(
  store: DaemonStore, order: OrderRecord, task: Task, candidateSha: string, mergedSha: string, actor: 'human' | 'advisor',
): MergeAuditProof {
  const votes = orderVotes(store, order, task);
  const { submission, verification } = order.current;
  const submittedSha = submission?.headSha;
  const verificationSha = verification?.headSha;
  const approvals = votes.flatMap(v => v.decision === 'approved' && v.headSha ? [v.headSha] : []);
  const mismatch = [submittedSha, verificationSha, task.verifiedSha, task.reviewedSha, ...approvals].some(sha => sha && sha !== candidateSha) ||
    votes.some(v => v.decision && v.decision !== 'approved') || verification?.passed === false;
  const complete = submittedSha && verificationSha && task.verifiedSha && task.reviewedSha &&
    orderTransport(store, order, order.current.owner, order.current.assignment).status === 'delivered' &&
    approvals.length > 0 && approvals.length === votes.length && votes.every(v => v.delivery.status === 'delivered') &&
    measurementsPassed(executionContract(order), order.current.measurements, candidateSha) &&
    !getUnresolvedUserRequirementFeedback(task, candidateSha).length;
  return { actor, candidateSha, mergedSha, submittedSha, verificationSha, approvals, required: votes.length,
    result: mismatch ? 'mismatched' : complete ? 'matched' : 'unknown' };
}
