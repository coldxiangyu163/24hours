import {
  feedbackIdForRequest,
  getTaskUserFeedback,
  isExternalPrTask,
  isClientRequestId,
  isSubmissionId,
  isPaneRole,
  isRecord,
  normalizeFullGitSha,
  type AddUserFeedbackRequest,
  type Task,
} from '@24hours/shared';
import { readWindowDraft } from '../../store/windowDrafts';
import type { Recipient } from './DispatchRecipient';

export interface ResolutionDraft {
  conclusion: string;
  evidence: string;
  // Undefined is waiting for the first read in this editor. Null means a
  // restored draft never observed a HEAD and needs explicit confirmation.
  headSha?: string | null;
  expectedResolvedAt: string | null;
}

export interface ReviewDraft {
  summary: string;
  reviewer: Recipient | null;
  expectedVerdictRevision?: string | null;
  requestId?: string;
  headSha?: string;
}

export interface DetailDraft {
  createdAt: string;
  note?: AddUserFeedbackRequest;
  resolutions: [string, ResolutionDraft][];
  review?: ReviewDraft;
}

export function hasResolutionText(value?: ResolutionDraft) {
  return Boolean(value?.conclusion.trim() || value?.evidence.trim());
}

function readReviewer(value: unknown, workspaceId: string): Recipient | null | undefined {
  if (value === null) return null;
  if (!isRecord(value) || value.workspaceId !== workspaceId || typeof value.id !== 'string' || !value.id ||
      !isPaneRole(value.role) || typeof value.adapterId !== 'string' || !value.adapterId) return undefined;
  return { workspaceId, id: value.id, role: value.role, adapterId: value.adapterId };
}

// Persist only text and its attribution. An approval, merge confirmation,
// delivery request, or selected verdict must never be restored from storage.
export function readDetailDraft(key: string | null, task: Task): DetailDraft | null {
  if (task.archived || task.status === 'done' || task.mergedSha) return null;
  const raw = readWindowDraft(key);
  if (!isRecord(raw) || raw.createdAt !== task.createdAt || !Array.isArray(raw.resolutions)) return null;
  const entries = new Map(getTaskUserFeedback(task).map(item => [item.id, item]));
  const result: DetailDraft = { createdAt: task.createdAt, resolutions: [] };
  const note = raw.note;
  if (isRecord(note) && typeof note.text === 'string' && note.text.trim() &&
      (note.kind === 'requirement' || note.kind === 'suggestion')) {
    const id = isSubmissionId(note.clientRequestId) ? note.clientRequestId : undefined;
    const saved = id ? entries.get(feedbackIdForRequest(id)) : undefined;
    if (!saved || saved.text !== note.text || saved.kind !== note.kind) {
      result.note = { text: note.text, kind: note.kind, ...(!saved && id ? { clientRequestId: id } : {}) };
    }
  }
  for (const pair of raw.resolutions) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !isRecord(pair[1])) continue;
    const [id, draft] = pair;
    const entry = entries.get(id);
    if (!entry || typeof draft.conclusion !== 'string' || typeof draft.evidence !== 'string' ||
        !(draft.conclusion.trim() || draft.evidence.trim()) ||
        (draft.expectedResolvedAt !== null && (typeof draft.expectedResolvedAt !== 'string' ||
          !Number.isFinite(Date.parse(draft.expectedResolvedAt))))) continue;
    const headSha = normalizeFullGitSha(draft.headSha) ?? null;
    const saved = entry.resolution;
    if (saved && saved.resolvedAt !== draft.expectedResolvedAt && saved.resolvedBy.type === 'human' &&
        saved.headSha === headSha && saved.conclusion === draft.conclusion.trim() && saved.evidence === draft.evidence.trim()) continue;
    result.resolutions.push([id, {
      conclusion: draft.conclusion, evidence: draft.evidence, headSha, expectedResolvedAt: draft.expectedResolvedAt,
    }]);
  }
  const review = raw.review;
  if (!isExternalPrTask(task) && isRecord(review) && typeof review.summary === 'string' && review.summary.trim()) {
    const reviewer = readReviewer(review.reviewer, task.workspaceId);
    if (reviewer !== undefined) {
      result.review = {
        summary: review.summary, headSha: normalizeFullGitSha(review.headSha), reviewer,
        expectedVerdictRevision: isClientRequestId(review.expectedVerdictRevision) ? review.expectedVerdictRevision : null,
        requestId: isSubmissionId(review.requestId) ? review.requestId : undefined,
      };
    }
  }
  return result.note || result.resolutions.length || result.review ? result : null;
}
