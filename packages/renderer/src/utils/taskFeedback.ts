import {
  pendingRequirements,
  isLocalTaskReadyForMerge,
  isUserFeedbackResolutionCoveringHead,
  type Task,
  type UserFeedbackEntry,
} from '@24hours/shared';

export { pendingRequirements } from '@24hours/shared';

// A card may remain in the ready column after a commit advances. The
// renderer has the live head that is absent from lightweight server summaries.
export function isCandidateReady(task: Task): boolean {
  return isLocalTaskReadyForMerge(task) && !task.mergedSha && pendingRequirements(task).length === 0;
}

/** A stored resolution is historical evidence until we can compare the candidate. */
export function feedbackState(entry: UserFeedbackEntry, head: string | undefined) {
  if (entry.status === 'open') return 'open';
  if (entry.kind === 'suggestion' || isUserFeedbackResolutionCoveringHead(entry, head)) return 'resolved';
  return head ? 'outdated' : 'unchecked';
}
