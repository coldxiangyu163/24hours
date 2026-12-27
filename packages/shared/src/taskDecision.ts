import type { ReviewVerdict, Task, TaskReviewDecision } from './types/domain.js';

/** A vote in a different review seat must not invalidate this reviewer's draft. */
export function latestReviewerVerdict(task: Pick<Task, 'reviewVerdicts' | 'lastReviewVerdict'>, paneId: string) {
  let latest = task.lastReviewVerdict?.reviewerPaneId === paneId ? task.lastReviewVerdict : undefined;
  for (const vote of task.reviewVerdicts ?? []) {
    if (vote.reviewerPaneId !== paneId) continue;
    if (!latest || vote.createdAt > latest.createdAt ||
        (vote.createdAt === latest.createdAt && vote.round >= latest.round)) latest = vote;
  }
  return latest;
}

export function verdictRevision(vote?: ReviewVerdict): string | null {
  // Verdicts written by older daemons only carry their original timestamp.
  return vote?.revisionId ?? vote?.createdAt ?? null;
}

export const PROTECTED_TASK_METADATA_KEYS = [
  'deliveryOrderId',
  'reviewDecision',
  'escalatedToAdvisor',
  'needsHumanReview',
  'reviewCapExceeded',
  'verificationFailures',
  'userFeedback',
] as const;

export const VERIFICATION_FAILURE_STATE_KEY = 'verificationFailures';

export interface TaskVerificationFailureState {
  headSha: string;
  commandIds: string[];
}

export function getVerificationFailureState(
  metadata: Record<string, unknown> | undefined,
): TaskVerificationFailureState | undefined {
  const raw = metadata?.[VERIFICATION_FAILURE_STATE_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const candidate = raw as Record<string, unknown>;
  const headSha = normalizeFullGitSha(candidate.headSha);
  if (!headSha || !Array.isArray(candidate.commandIds)) return undefined;
  const commandIds = candidate.commandIds.filter(
    (id): id is string => typeof id === 'string' && id.trim().length > 0,
  );
  return { headSha, commandIds: [...new Set(commandIds)] };
}

export function getPendingVerificationFailureCommandIds(
  metadata: Record<string, unknown> | undefined,
  headSha: string | undefined,
): string[] {
  const normalized = normalizeFullGitSha(headSha);
  if (!normalized) return [];
  const state = getVerificationFailureState(metadata);
  if (!state || state.headSha !== normalized) return [];
  return state.commandIds;
}

export const INTERNAL_TASK_UPDATE_FIELDS = [
  'verifiedSha',
  'reviewedSha',
  'mergedSha',
  'lastVerifyResult',
  'lastReviewVerdict',
  'reviewVerdicts',
  'reviewRound',
] as const;

export function normalizeFullGitSha(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase();
  return /^[0-9a-f]{40}$/.test(trimmed) ? trimmed : undefined;
}

export function isTaskReviewDecision(value: unknown): value is TaskReviewDecision {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (!normalizeFullGitSha(candidate.headSha)) return false;
  if (candidate.scope !== 'direct' && candidate.scope !== 'single' && candidate.scope !== 'dual') return false;
  if (candidate.verification !== 'required' && candidate.verification !== 'not_required') return false;
  if (typeof candidate.rationale !== 'string' || !candidate.rationale.trim()) return false;
  if (typeof candidate.byPaneId !== 'string' || !candidate.byPaneId.trim()) return false;
  if (typeof candidate.recordedAt !== 'string' || !candidate.recordedAt.trim()) return false;
  if (candidate.targetBranch !== undefined && typeof candidate.targetBranch !== 'string') return false;
  if (candidate.targetSha !== undefined && !normalizeFullGitSha(candidate.targetSha)) return false;
  if (candidate.adjudication !== undefined && typeof candidate.adjudication !== 'string') return false;
  if (candidate.reusedEvidence !== undefined) {
    if (!Array.isArray(candidate.reusedEvidence) || candidate.reusedEvidence.some((item) => typeof item !== 'string')) {
      return false;
    }
  }
  return true;
}

export function getTaskReviewDecision(task: { metadata?: Record<string, unknown> }): TaskReviewDecision | undefined {
  const raw = task.metadata?.reviewDecision;
  return isTaskReviewDecision(raw) ? raw : undefined;
}

/** Task-level explicit workflow constraints; cannot be downgraded by an Advisor decision. */
export function getTaskWorkflowRequirements(task: { metadata?: Record<string, unknown> }): {
  requireReview: boolean;
  requireVerification: boolean;
} {
  const metadata = task.metadata;
  return {
    requireReview:
      metadata?.requireReview === true ||
      metadata?.reviewRequired === true ||
      metadata?.requiresReview === true,
    requireVerification:
      metadata?.requireVerification === true ||
      metadata?.verificationRequired === true ||
      metadata?.requiresVerification === true,
  };
}

/** Resolve the effective review mode for UI / orchestration without changing fixed workspace modes. */
export function resolveEffectiveReviewMode(
  workspaceMode: import('./types/domain.js').ReviewMode | undefined,
  task: { metadata?: Record<string, unknown> },
  headSha?: string,
): import('./types/domain.js').ReviewMode {
  const mode = workspaceMode ?? 'single';
  if (mode !== 'adaptive') return mode;
  const decision = getTaskReviewDecision(task);
  if (!decision) return 'single';
  if (headSha && normalizeFullGitSha(headSha) !== decision.headSha) return 'single';
  if (decision.scope === 'dual') return 'dual_consensus';
  return 'single';
}
