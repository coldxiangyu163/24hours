import { getTaskUserFeedback, isExternalPrTask, type Task, type WorkspaceConfig } from '@24hours/shared';

/** Include the protocol only where it applies. Never choose an approval or waiver for the Advisor. */
export function advisorTaskGuidance(workspace: WorkspaceConfig, tasks: readonly Task[]): string[] {
  const local = tasks.filter(task => !task.archived && task.status !== 'done' && !task.mergedSha && !isExternalPrTask(task));
  if (!local.length) return [];
  const lines: string[] = [];
  if (workspace.reviewMode === 'adaptive') {
    lines.push(
      'For adaptive review, inspect the actual diff and constraints. Record the scope and checks with ' +
      '24h tasks decide <task-id> --scope <scope> --verification <policy> --rationale "..." --sha <full-head>. ' +
      'Recheck the decision if the candidate or target changes.',
    );
  }
  if (local.some(task => getTaskUserFeedback(task).some(entry => entry.kind === 'requirement'))) {
    lines.push(
      'Check user requirements with 24h tasks show <task-id>. Only after verifying the current commit, record ' +
      '24h tasks feedback resolve <task-id> <feedback-id> --conclusion "..." --evidence "..." --sha <full-head>. ' +
      'A receipt for an older commit does not cover the current one. Only humans may add feedback.',
    );
  }
  return lines;
}
