import { normalizeFullGitSha } from './taskDecision.js';
import type { MergeResult, Task, TaskEvent } from './types/domain.js';

export interface MergeReceiptChecks {
  verification: 'passed' | 'waived' | 'skipped' | 'not_configured' | 'unrecorded';
  review: 'approved' | 'waived' | 'unrecorded';
  requirements: number;
  /** Set only when the integration matched the reviewed work order tree. */
  treeSha?: string;
}

export interface LocalMergeReceipt extends MergeResult {
  ok: true;
  mergedSha: string;
  sourceBranch: string;
  targetBefore?: string;
  /** Older events have commit identities but no historical gate snapshot. */
  checks?: MergeReceiptChecks;
}

function readChecks(raw: unknown): MergeReceiptChecks | undefined {
  if (!raw || typeof raw !== 'object') return;
  const { verification, review, requirements } = raw as Partial<MergeReceiptChecks>;
  if (!verification || !['passed', 'waived', 'skipped', 'not_configured', 'unrecorded'].includes(verification) ||
      !review || !['approved', 'waived', 'unrecorded'].includes(review) ||
      typeof requirements !== 'number' || !Number.isSafeInteger(requirements) || requirements < 0) return;
  const treeSha = normalizeFullGitSha((raw as Partial<MergeReceiptChecks>).treeSha);
  return { verification, review, requirements, ...(treeSha ? { treeSha } : {}) };
}

/** A merge commit (or a squash) can have a different ID from the commit
 * that passed review. Only a matching, durable merge event connects them. */
export function localMergeReceipt(task: Task, event?: TaskEvent): LocalMergeReceipt | undefined {
  if (!event || event.type !== 'merged' || event.taskId !== task.id || event.workspaceId !== task.workspaceId) return;
  const data = event.payload;
  if (!data || data.pushed !== false) return;
  const headSha = normalizeFullGitSha(data.headSha);
  const mergedSha = normalizeFullGitSha(data.mergedSha);
  const { strategy, sourceBranch, targetBranch, mergedBy } = data;
  if (!headSha || !mergedSha || mergedSha !== normalizeFullGitSha(task.mergedSha) ||
      typeof sourceBranch !== 'string' || !sourceBranch || typeof targetBranch !== 'string' || !targetBranch ||
      (strategy !== 'merge' && strategy !== 'ff-only' && strategy !== 'squash') ||
      (mergedBy !== 'human' && mergedBy !== 'advisor') || typeof data.worktreeCleaned !== 'boolean') return;
  return {
    ok: true, taskId: task.id, headSha, mergedSha, sourceBranch, targetBranch, strategy, mergedBy,
    pushed: false, worktreeCleaned: data.worktreeCleaned, mergedAt: event.createdAt,
    targetBefore: normalizeFullGitSha(data.targetBefore), checks: readChecks(data.checks),
    ...(typeof data.mergedByPaneId === 'string' ? { mergedByPaneId: data.mergedByPaneId } : {}),
  };
}
