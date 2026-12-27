import {
  fullOrderSha, getTaskUserFeedback, isUserFeedbackResolutionCoveringHead, localMergeReceipt, RECEIPT_SCHEMA,
  type OrderReceipt, type OrderStatus, type Task, type WorkspaceConfig,
} from '@24hours/shared';
import { verificationPolicy, type GitManager } from '../gitManager.js';
import type { DaemonStore } from '../store.js';
import { executionContract, type OrderRecord } from '../store/domains/orders.js';
import { measurementsPassed } from './measurements.js';
import { orderBlockers, orderMemberMatches, orderPolicyCurrent, orderTransport, orderVotes } from './evidence.js';

function classify(
  record: OrderRecord, receipt: Pick<OrderReceipt, 'delivery' | 'blockers' | 'accepted' | 'merged' | 'reviewers'>,
): [OrderStatus, string] {
  const { current } = record;
  const { delivery, accepted, merged, blockers, reviewers } = receipt;
  if (merged) return ['merged', accepted ? 'archive' : 'inspect_acceptance'];
  if (blockers.includes('ORDER_RETIRED')) return ['retired', 'inspect_history'];
  if (blockers.includes('MERGE_UNCONFIRMED') || blockers.includes('MERGE_FINALIZATION_PENDING')) return ['unknown', 'inspect_local_merge'];
  if (accepted) return ['accepted', 'confirm_local_merge'];
  if (current.phase === 'waiting' && blockers.every(b => b === 'LANE_BUSY' || b === 'PLAN_PAUSED')) return ['waiting', 'start_when_available'];
  if (current.phase === 'waiting') return ['blocked', 'resolve_blocker'];
  if (blockers.some(b => b.endsWith('_UNCONFIRMED'))) return ['unknown', 'inspect_without_resending'];
  if (current.phase === 'dispatching' && delivery.status === 'not_sent') return ['checking', 'prepare_assignment'];
  if (current.phase === 'baseline') return ['checking', 'await_reproduction'];
  if (current.phase === 'checking' && !blockers.includes('CHECK_UNCONFIRMED')) return ['checking', 'await_checks'];
  if (current.phase === 'dispatching' || current.phase === 'checking' ||
      delivery.status === 'unconfirmed' || delivery.status === 'unknown' || reviewers.some(r =>
        r.delivery.status === 'unconfirmed' || r.delivery.status === 'unknown')) return ['unknown', 'inspect_without_resending'];
  if (blockers.includes('ORDER_GIT_UNKNOWN')) return ['unknown', 'inspect_without_resending'];
  if (current.phase === 'blocked' || blockers.some(b => ['ORDER_POLICY_CHANGED', 'ORDER_BASE_CHANGED',
    'ORDER_REVIEWER_CHANGED', 'ORDER_CLOSED', 'ORDER_OWNER_CHANGED'].includes(b))) return ['blocked', 'resolve_blocker'];
  if (delivery.status === 'failed' || delivery.status === 'cancelled') return ['blocked', 'check_assignment'];
  if (current.phase === 'rework' || reviewers.some(v => v.decision && v.decision !== 'approved')) {
    return record.history.length + 1 >= record.maxAttempts ? ['blocked', 'decide_rework'] : ['rework', 'return_with_reason'];
  }
  if (!current.receivedAt) return ['dispatched', delivery.status === 'delivered' ? 'await_acknowledgement' : 'check_delivery'];
  if (!current.submission) return ['received', 'await_submission'];
  if (blockers.includes('ORDER_HEAD_CHANGED') || blockers.includes('WORKTREE_DIRTY')) return ['blocked', 'inspect_candidate'];
  if (blockers.includes('UNRESOLVED_USER_REQUIREMENT')) return ['blocked', 'resolve_requirements'];
  if (reviewers.some(v => v.delivery.status === 'failed' || v.delivery.status === 'cancelled')) return ['blocked', 'check_review_delivery'];
  if (reviewers.some(v => !v.decision && v.member.paneId !== record.advisor?.paneId)) return ['review', 'await_independent_review'];
  if (record.advisor && reviewers.some(v => !v.decision)) return ['review', 'await_advisor'];
  if (blockers.includes('ORDER_DECISION_REQUIRED') || blockers.includes('ORDER_DUAL_REQUIRED')) return ['blocked', 'review_policy'];
  return ['blocked', 'resolve_blocker'];
}

function awaitingInput(order: OrderRecord) {
  const current = order.current;
  return current.phase === 'waiting' || (current.phase === 'blocked' && current.reason === 'ORDER_BASE_CHANGED');
}

/** An input can only be reconsidered before the very first assignment has any side effects. */
export function unstartedOrder(store: DaemonStore, order: OrderRecord, task: Task | undefined): boolean {
  const { current } = order;
  return !!task && task.workspaceId === order.workspaceId && task.id === order.taskId && !task.archived &&
    task.status === 'inbox' && !task.assignedPaneId && !task.branchName && !task.worktreePath && !task.mergedSha &&
    !task.verifiedSha && !task.reviewedSha && !order.plan && !order.baseline && !order.history.length &&
    awaitingInput(order) && !current.assignment && !current.receivedAt && !current.submission && !current.verification &&
    !Object.keys(current.requests).length && store.countHandoffs(order.workspaceId, { taskId: task.id }) === 0;
}

export interface WaitingInputSnapshot {
  head: (branch: string) => Promise<string>;
  laneOccupied: () => boolean;
}

/** Read evidence from the persisted attempt and the live repository.
 * Snapshot races are retried once, never answered with a stale pass. */
export async function readOrderReceipt(
  store: DaemonStore, git: GitManager, workspace: WorkspaceConfig, record: OrderRecord,
  waiting?: WaitingInputSnapshot, retry = true,
): Promise<OrderReceipt> {
  const { current, taskId, workspaceId, targetBranch } = record;
  const contract = executionContract(record);
  let observedTarget: string | undefined;
  const task = store.getTask(taskId);
  const delivery = orderTransport(store, record, current.owner, current.assignment);
  const reviewers = orderVotes(store, record, task);
  const independent = record.advisor ? reviewers.slice(0, -1) : reviewers;
  const synthesis = record.advisor ? reviewers.at(-1) : undefined;
  const candidate = current.submission?.headSha;
  const blockers = new Set<string>();
  let currentHeadSha: string | undefined;
  const merge = task?.mergedSha ? localMergeReceipt(task, store.getLatestTaskEvent(taskId, 'merged')) : undefined;
  const merged = Boolean(merge && candidate && merge.headSha === candidate && merge.targetBranch === targetBranch &&
    merge.targetBefore === contract.baseSha);
  let candidateTreeSha = current.treeSha;
  if (merged && merge?.checks) {
    // Older local receipts predate the publication fence. Recover only from
    // immutable objects in the original checkout, never the current branch tip.
    const readTree = async (sha: string) => {
      if (workspace.repoPath !== record.repoPath || workspace.repoConfigTrusted === false || !fullOrderSha(sha)) return;
      return git.getHeadSha(workspace.repoPath, sha + '^{tree}').catch(() => undefined);
    };
    candidateTreeSha ??= await readTree(candidate!);
    const actual = merge.checks.treeSha ?? await readTree(merge.mergedSha);
    if (!fullOrderSha(candidateTreeSha) || !fullOrderSha(actual)) blockers.add('ORDER_TREE_UNKNOWN');
    else {
      merge.checks.treeSha = actual;
      if (candidateTreeSha !== actual) blockers.add('ORDER_TREE_MISMATCH');
    }
  }
  if (!task || task.workspaceId !== workspaceId ||
      task.archived && record.decisions?.at(-1)?.decision === 'archive') blockers.add('ORDER_RETIRED');
  else if (task.mergedSha && !merged) blockers.add('MERGE_UNCONFIRMED');
  else if (!merged && store.pendingMerges(workspaceId, taskId).length) blockers.add('MERGE_FINALIZATION_PENDING');
  else if (!merged) {
    if (task.archived || task.status === 'done') blockers.add('ORDER_CLOSED');
    if (!orderMemberMatches(record, workspace, current.owner, 'dev')) blockers.add('ORDER_OWNER_CHANGED');
    if (record.advisor && !orderMemberMatches(record, workspace, record.advisor, 'advisor') ||
        record.reviewers.some(m => !orderMemberMatches(record, workspace, m, 'review'))) blockers.add('ORDER_REVIEWER_CHANGED');
    if (!orderPolicyCurrent(record, workspace, verificationPolicy(workspace))) blockers.add('ORDER_POLICY_CHANGED');
    if (awaitingInput(record)) {
      try {
        observedTarget = await (waiting?.head(targetBranch) ?? git.getHeadSha(workspace.repoPath, 'refs/heads/' + targetBranch));
        if (targetBranch !== workspace.defaultBranch || observedTarget !== contract.baseSha) blockers.add('ORDER_BASE_CHANGED');
      } catch { blockers.add('ORDER_GIT_UNKNOWN'); }
      if (record.plan && store.getPlan(record.plan.externalId)?.paused) blockers.add('PLAN_PAUSED');
      // An unstarted inbox order cannot occupy its own lane. The report can
      // share this answer across a queue, but actions always run a fresh check.
      const occupied = waiting && task.status === 'inbox' ? waiting.laneOccupied() : store.orderLaneOccupied(workspace.id, task.id);
      if (occupied) blockers.add('LANE_BUSY');
    }
    if (current.phase === 'dispatching' && !store.preparingOrders.has(current.id)) blockers.add('DISPATCH_UNCONFIRMED');
    if (current.phase === 'baseline' && !store.runningOrderChecks.has(current.id)) blockers.add('BASELINE_UNCONFIRMED');
    if (current.phase === 'checking' && !store.runningOrderChecks.has(current.id)) blockers.add('CHECK_UNCONFIRMED');
    if (current.sendingReviewTo || (current.phase === 'review' && (independent.some(r => r.delivery.status === 'not_sent') ||
        synthesis?.delivery.status === 'not_sent' && independent.every(v => v.decision === 'approved')))) {
      blockers.add('REVIEW_DISPATCH_UNCONFIRMED');
    }
    if (current.phase === 'rework' && store.pendingOrderNote(taskId)) blockers.add('ORDER_NOTE_PENDING');
    if (current.reason && (current.phase === 'rework' || current.phase === 'blocked')) blockers.add(current.reason);
    if (delivery.status !== 'delivered' && delivery.status !== 'not_sent') blockers.add('DELIVERY_' + delivery.status.toUpperCase());
    if (current.assignment && !current.receivedAt) blockers.add('ORDER_NOT_RECEIVED');
    if (task.worktreePath && task.branchName) {
      try {
        await git.assertCheckout(workspace.repoPath, task.worktreePath, task.branchName);
        const [head, target, dirty] = await Promise.all([
          git.getHeadSha(task.worktreePath), git.getHeadSha(workspace.repoPath, 'refs/heads/' + workspace.defaultBranch),
          git.hasWorkingTreeChanges(task.worktreePath),
        ]);
        currentHeadSha = head;
        if (target !== contract.baseSha || targetBranch !== workspace.defaultBranch) blockers.add('ORDER_BASE_CHANGED');
        if (current.phase === 'waiting' && !record.history.length) {
          if (head !== contract.baseSha) blockers.add('ORDER_HEAD_CHANGED');
          if (dirty) blockers.add('WORKTREE_DIRTY');
        }
        if (candidate) {
          if (dirty) blockers.add('WORKTREE_DIRTY');
          for (const code of orderBlockers(store, workspace, task, head, target, verificationPolicy(workspace))) blockers.add(code);
          if (!blockers.size) {
            const preview = await git.getMergePreview(workspace, task);
            if (preview.headSha !== candidate || preview.targetSha !== contract.baseSha) blockers.add('ORDER_GIT_UNKNOWN');
            if (preview.hasMainRepoChanges) blockers.add('ORDER_TARGET_DIRTY');
            if (preview.hasWorktreeChanges) blockers.add('WORKTREE_DIRTY');
            if (preview.conflictCheckIndeterminate) blockers.add('ORDER_CONFLICT_UNKNOWN');
            else if (preview.conflictFiles.length) blockers.add('ORDER_MERGE_CONFLICT');
            if (!preview.canMerge || blockers.size) blockers.add('MERGE_GATE_BLOCKED');
          }
        }
      } catch {
        blockers.add('ORDER_GIT_UNKNOWN');
      }
    } else if (candidate || current.phase === 'waiting' && (task.branchName || task.worktreePath || record.baseline)) {
      blockers.add('ORDER_GIT_UNKNOWN');
    }
  }
  const fresh = store.getOrder(contract.externalId);
  const latestTask = store.getTask(taskId);
  const latestWorkspace = store.getWorkspace(workspaceId);
  if (!fresh || !latestWorkspace || fresh.revision !== record.revision || latestTask?.updatedAt !== task?.updatedAt ||
      latestWorkspace.updatedAt !== workspace.updatedAt) {
    if (retry && fresh && latestWorkspace) return readOrderReceipt(store, git, latestWorkspace, fresh, undefined, false);
    blockers.add('ORDER_GIT_UNKNOWN');
  }
  const requirements = task ? getTaskUserFeedback(task).map(entry => ({
    id: entry.id, text: entry.text, kind: entry.kind, headSha: entry.resolution?.headSha,
    conclusion: entry.resolution?.conclusion, evidence: entry.resolution?.evidence,
    covered: isUserFeedbackResolutionCoveringHead(entry, merged ? candidate : currentHeadSha),
  })) : [];
  if (merged && (!measurementsPassed(contract, current.measurements, candidate!) ||
      !current.receivedAt || delivery.status !== 'delivered' || !delivery.at || current.phase !== 'review' ||
      current.verification?.headSha !== candidate || !current.verification?.passed ||
      contract.acceptance.some(c => !current.verification?.steps.some(s =>
        s.id === c.checkId && s.passed && s.exitCode === 0 && !s.timedOut)) ||
      !current.files?.length || current.files.some(file => !contract.allowedPaths.includes(file.path)) ||
      current.scopeViolations?.length || !reviewers.length ||
      reviewers.some(r => r.delivery.status !== 'delivered' || !r.delivery.at ||
        r.decision !== 'approved' || r.headSha !== candidate || !r.recordedAt) ||
      merge?.checks?.review !== 'approved' || merge.checks.verification !== 'passed' ||
      merge.checks.requirements !== requirements.filter(e => e.kind === 'requirement').length ||
      requirements.some(e => e.kind === 'requirement' && (!e.covered || !e.evidence?.trim())))) {
    blockers.add('ORDER_ACCEPTANCE_UNCONFIRMED');
  }
  const accepted = Boolean(candidate && current.verification?.passed && !blockers.size &&
    (merged || (currentHeadSha === candidate && current.phase === 'review' && reviewers.length > 0)));
  const currentVersion = merged || (currentHeadSha === candidate && !blockers.has('ORDER_GIT_UNKNOWN') &&
    !blockers.has('ORDER_POLICY_CHANGED') && !blockers.has('ORDER_BASE_CHANGED'));
  const acceptedAt = accepted ? [...reviewers.map(v => v.recordedAt),
    ...(task ? getTaskUserFeedback(task).filter(e => e.kind === 'requirement').map(e => e.resolution?.resolvedAt) : [])]
    .filter((timestamp): timestamp is string => !!timestamp).sort().at(-1) : undefined;
  const state = { delivery, reviewers, accepted, merged, blockers: [...blockers] };
  let [status, next] = classify(record, state);
  const humanActions: NonNullable<OrderReceipt['humanActions']> = [];
  const actions: OrderReceipt['actions'] = [];
  if (status === 'waiting' && !blockers.size) actions.push('start');
  const safe = !merged && task && !task.archived && task.status !== 'done' &&
    ![...blockers].some(b => b.endsWith('_UNCONFIRMED') || ['ORDER_BASE_CHANGED', 'ORDER_POLICY_CHANGED',
      'MERGE_FINALIZATION_PENDING', 'ORDER_GIT_UNKNOWN', 'WORKTREE_DIRTY', 'ORDER_REVIEWER_CHANGED'].includes(b)) &&
    !['unknown', 'unconfirmed', 'writing'].includes(delivery.status);
  if (safe) {
    const reviewsSettled = reviewers.every(v => ['not_sent', 'failed', 'cancelled', 'delivered'].includes(v.delivery.status));
    const endedBeforeReceipt = !current.receivedAt && ['failed', 'cancelled'].includes(delivery.status);
    const declined = reviewers.some(v => v.decision && v.decision !== 'approved');
    const invalidated = current.phase === 'review' && (declined || blockers.has('ORDER_HEAD_CHANGED') ||
      reviewers.every(v => v.decision === 'approved') && blockers.has('UNRESOLVED_USER_REQUIREMENT'));
    if (reviewsSettled && !store.pendingOrderNote(taskId) && (endedBeforeReceipt || current.phase === 'rework' || invalidated)) {
      if (record.history.length + 1 < record.maxAttempts) actions.push('retry');
      else if (currentHeadSha) {
        status = 'blocked';
        next = 'decide_rework';
        if (!record.decisions?.some(d => d.decision === 'authorize_once')) humanActions.push('authorize_once');
        humanActions.push('archive');
      }
    }
    if (!declined && current.phase === 'review' && current.verification?.passed && currentHeadSha === candidate &&
        !blockers.has('ORDER_OWNER_CHANGED') && !blockers.has('ORDER_CHECKS_REQUIRED')) {
      for (const v of reviewers) {
        if (!v.decision && v.delivery.id && ['failed', 'cancelled'].includes(v.delivery.status)) v.canRedeliver = true;
      }
    }
  }
  const pendingBaseSha = blockers.size === 1 && blockers.has('ORDER_BASE_CHANGED') &&
    fullOrderSha(observedTarget) && observedTarget !== contract.baseSha && targetBranch === workspace.defaultBranch &&
    unstartedOrder(store, record, latestTask) ? observedTarget : undefined;
  return {
    pendingBaseSha, baseChanges: record.baseChanges,
    schema: RECEIPT_SCHEMA, revision: record.revision, observedAt: new Date().toISOString(), actions,
    humanActions, decisions: record.decisions,
    externalId: contract.externalId, plan: record.plan, taskId, taskNumber: record.taskNumber, workspaceId,
    goal: contract.goal, executor: '24hours', owner: current.owner, attemptId: current.id,
    attempt: record.history.length + 1, maxAttempts: record.maxAttempts,
    baseSha: contract.baseSha, targetBranch, currentHeadSha, candidateSha: candidate, candidateTreeSha, allowedPaths: contract.allowedPaths,
    ...state, reviewers: independent, synthesis, status, next, receivedAt: current.receivedAt, acceptedAt,
    execution: current.submission && { headSha: current.submission.headSha, completedAt: current.submission.completedAt, summary: current.submission.summary },
    verification: current.verification, measurements: current.measurements ?? record.baseline ?? [], requirements, acceptance: contract.acceptance.map(item => {
      const check = current.verification?.steps.find(step => step.id === item.checkId);
      const measurement = current.measurements?.find(m => m.criterionId === item.id);
      const outcome = !currentVersion || !check || item.metric && (!measurement || measurement.outcome === 'unknown')
        ? 'unknown' : check.passed && (!item.metric || measurement?.outcome === 'passed') ? 'passed' : 'failed';
      return { ...item, outcome };
    }),
    repeatedCandidate: current.repeatedCandidate, appliedRules: current.appliedRules, history: record.history, scopeViolations: current.scopeViolations, artifacts: current.files ?? [], risks: current.submission?.risks ?? [],
    ...(merged ? { mergeReceipt: merge } : {}),
  };
}
