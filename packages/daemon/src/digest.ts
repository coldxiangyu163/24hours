import {
  DEFAULT_DIGEST_SINCE_HOURS,
  type DigestAlertItem,
  type DigestMergedTaskItem,
  type DigestPatrolSummary,
  type DigestReadyTaskItem,
  type DigestReviewSummary,
  type ReviewVerdict,
  type Task,
  type WorkspaceDigest,
} from '@24hours/shared';
import type { DaemonStore } from './store.js';

export interface BuildWorkspaceDigestOptions {
  sinceHours?: number;
  nowMs?: number;
  maxAlerts?: number;
}

function formatShortSha(sha?: string): string {
  return sha ? sha.slice(0, 8) : '';
}

function formatTaskLabel(task: { id: string; seq?: number; title: string }): string {
  const prefix = task.seq !== undefined ? `#${task.seq}` : task.id;
  return `${prefix} ${task.title}`;
}

function formatHoursLabel(sinceHours: number): string {
  return Number.isInteger(sinceHours) ? `${sinceHours}h` : `${Number(sinceHours.toFixed(2))}h`;
}

/**
 * Formats a WorkspaceDigest payload into a crisp, scannable Markdown summary suitable
 * for `24h digest`, clipboard copy, and outbound Slack/Discord/Feishu/Telegram webhooks.
 */
export function formatWorkspaceDigestMarkdown(
  digest: Omit<WorkspaceDigest, 'markdown'>,
): string {
  const hoursLabel = formatHoursLabel(digest.sinceHours);
  const quietRateText =
    digest.patrols.quietRatePct !== null ? `${digest.patrols.quietRatePct}%` : 'n/a';
  const lines: string[] = [
    `# 24hours Morning Digest — ${digest.workspaceName} (last ${hoursLabel})`,
    `Window: ${digest.windowStart} -> ${digest.windowEnd}`,
    '',
    `- **Merged locally:** ${digest.mergedCount}`,
    `- **Review rework:** ${digest.reviews.changesRequestedCount} changes_requested (${digest.reviews.reworkRounds} round(s), ${digest.reviews.affectedTaskCount} task(s)) · ${digest.reviews.approvedCount} approved · ${digest.reviews.escalatedCount} escalated`,
    `- **Ready for Merge Gate:** ${digest.readyCount}`,
    `- **0-Token Patrols:** ${digest.patrols.totalRuns} run(s) · ${digest.patrols.zeroTokenSkippedRuns} quiet/skipped (${digest.patrols.dedupedRuns} deduped, quiet rate ${quietRateText}) · ${digest.patrols.wakeCount} agent wake(s)`,
    `- **Unacknowledged alerts:** ${digest.unacknowledgedAlertCount}`,
    '',
    `## Merged Locally (${digest.mergedCount})`,
  ];

  if (digest.mergedTasks.length === 0) {
    lines.push('_None in this window._');
  } else {
    for (const item of digest.mergedTasks) {
      const shaPart = item.mergedSha ? ` (\`${formatShortSha(item.mergedSha)}\`)` : '';
      const conclusionPart = item.conclusion?.trim() ? ` — ${item.conclusion.trim()}` : '';
      lines.push(`- ${formatTaskLabel(item)}${shaPart}${conclusionPart}`);
    }
  }

  lines.push('', `## Ready for Merge Gate (${digest.readyCount})`);
  if (digest.readyTasks.length === 0) {
    lines.push('_No tasks awaiting local merge._');
  } else {
    for (const item of digest.readyTasks) {
      const branchPart = item.branchName ? ` [\`${item.branchName}\`]` : '';
      const sha = item.reviewedSha ?? item.verifiedSha;
      const shaPart = sha ? ` (\`${formatShortSha(sha)}\`)` : '';
      const conclusionPart = item.conclusion?.trim() ? ` — ${item.conclusion.trim()}` : '';
      lines.push(`- ${formatTaskLabel(item)}${branchPart}${shaPart}${conclusionPart}`);
    }
  }

  lines.push('', `## Unacknowledged Alerts (${digest.unacknowledgedAlertCount})`);
  if (digest.unacknowledgedAlerts.length === 0) {
    lines.push('_No unacknowledged alerts._');
  } else {
    for (const alert of digest.unacknowledgedAlerts) {
      const msgPart = alert.message.trim() ? ` — ${alert.message.trim().slice(0, 140)}` : '';
      lines.push(`- [${alert.severity.toUpperCase()}] ${alert.title}${msgPart}`);
    }
    if (digest.unacknowledgedAlertCount > digest.unacknowledgedAlerts.length) {
      lines.push(
        `- _…and ${digest.unacknowledgedAlertCount - digest.unacknowledgedAlerts.length} more unacknowledged alert(s)._`,
      );
    }
  }

  return lines.join('\n');
}

function getTaskReviewVerdicts(task: Task): readonly ReviewVerdict[] {
  if (Array.isArray(task.reviewVerdicts) && task.reviewVerdicts.length > 0) {
    return task.reviewVerdicts;
  }
  return task.lastReviewVerdict ? [task.lastReviewVerdict] : [];
}

/**
 * Aggregates an autonomous delivery Morning Digest over `[now - sinceHours, now]` directly
 * from SQLite `tasks`, `task_events`, `handoffs`, `patrol_runs`, and `alerts`.
 */
export function buildWorkspaceDigest(
  store: DaemonStore,
  workspaceId: string,
  options: BuildWorkspaceDigestOptions = {},
): WorkspaceDigest | undefined {
  const workspace = store.getWorkspace(workspaceId);
  if (!workspace) return undefined;

  const sinceHours = options.sinceHours ?? DEFAULT_DIGEST_SINCE_HOURS;
  const nowMs = options.nowMs ?? Date.now();
  const windowStartMs = nowMs - Math.round(sinceHours * 3_600_000);
  const windowStart = new Date(windowStartMs).toISOString();
  const windowEnd = new Date(nowMs).toISOString();
  const generatedAt = windowEnd;

  const allTasks = store.listTasks(workspaceId, { includeArchived: true });
  const taskById = new Map<string, Task>();
  for (const task of allTasks) {
    taskById.set(task.id, task);
  }

  // 1. Merged tasks inside the window (prefer exact 'merged' task_events timestamp; fallback to done+mergedSha updatedAt)
  const mergedByTaskId = new Map<string, DigestMergedTaskItem>();
  const mergeEvents = store.listTaskEventsSince(workspaceId, 'merged', windowStart, windowEnd);
  for (const ev of mergeEvents) {
    if (mergedByTaskId.has(ev.taskId)) continue; // newest-first order keeps latest merge
    const task = taskById.get(ev.taskId);
    const payloadSha =
      ev.payload && typeof ev.payload.mergedSha === 'string'
        ? ev.payload.mergedSha
        : undefined;
    mergedByTaskId.set(ev.taskId, {
      id: ev.taskId,
      ...(task?.seq !== undefined ? { seq: task.seq } : {}),
      title: task?.title ?? ev.summary,
      ...(task?.mergedSha || payloadSha ? { mergedSha: task?.mergedSha ?? payloadSha } : {}),
      mergedAt: ev.createdAt,
      ...(task?.conclusion !== undefined ? { conclusion: task.conclusion } : {}),
    });
  }

  for (const task of allTasks) {
    if (mergedByTaskId.has(task.id)) continue;
    if (task.status !== 'done' || !task.mergedSha) continue;
    const updatedMs = Date.parse(task.updatedAt);
    if (Number.isNaN(updatedMs) || updatedMs < windowStartMs || updatedMs > nowMs) continue;
    // If the task already has an older recorded 'merged' event outside the window, do not misattribute a later archive/update as a merge.
    if (store.hasTaskEventOfType(task.id, 'merged')) continue;
    mergedByTaskId.set(task.id, {
      id: task.id,
      ...(task.seq !== undefined ? { seq: task.seq } : {}),
      title: task.title,
      mergedSha: task.mergedSha,
      mergedAt: task.updatedAt,
      ...(task.conclusion !== undefined ? { conclusion: task.conclusion } : {}),
    });
  }

  const mergedTasks = [...mergedByTaskId.values()].sort(
    (a, b) => (Date.parse(b.mergedAt) || 0) - (Date.parse(a.mergedAt) || 0),
  );

  // 2. Current non-archived tasks awaiting human Merge Gate (`ready`)
  const readyTasks: DigestReadyTaskItem[] = allTasks
    .filter((task) => !task.archived && task.status === 'ready')
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
    .map((task) => ({
      id: task.id,
      ...(task.seq !== undefined ? { seq: task.seq } : {}),
      title: task.title,
      ...(task.branchName ? { branchName: task.branchName } : {}),
      ...(task.reviewedSha ? { reviewedSha: task.reviewedSha } : {}),
      ...(task.verifiedSha ? { verifiedSha: task.verifiedSha } : {}),
      reviewRound: task.reviewRound,
      ...(task.conclusion !== undefined ? { conclusion: task.conclusion } : {}),
      updatedAt: task.updatedAt,
    }));

  // 3. Review verdicts & rework rounds inside the window
  let changesRequestedCount = 0;
  let approvedCount = 0;
  let escalatedCount = 0;
  const reworkRoundKeys = new Set<string>();
  const affectedTaskIds = new Set<string>();

  for (const task of allTasks) {
    for (const verdict of getTaskReviewVerdicts(task)) {
      const verdictMs = Date.parse(verdict.createdAt);
      if (Number.isNaN(verdictMs) || verdictMs < windowStartMs || verdictMs > nowMs) {
        continue;
      }
      if (verdict.decision === 'changes_requested') {
        changesRequestedCount += 1;
        reworkRoundKeys.add(`${task.id}#${verdict.round}`);
        affectedTaskIds.add(task.id);
      } else if (verdict.decision === 'approved') {
        approvedCount += 1;
      } else if (verdict.decision === 'escalated') {
        escalatedCount += 1;
      }
    }
  }

  const reviewFeedbackHandoffCount = store.countHandoffsSince(
    workspaceId,
    'review_feedback',
    windowStart,
    windowEnd,
  );

  const reviews: DigestReviewSummary = {
    changesRequestedCount,
    reworkRounds: reworkRoundKeys.size,
    approvedCount,
    escalatedCount,
    affectedTaskCount: affectedTaskIds.size,
    reviewFeedbackHandoffCount,
  };

  // 4. 0-Token Patrol runs inside the window
  const patrolRuns = store.listPatrolRunsSince(workspaceId, windowStart, windowEnd);
  let quietRuns = 0;
  let dedupedRuns = 0;
  let skippedRuns = 0;
  let triggeredRuns = 0;
  let errorRuns = 0;
  let wakeCount = 0;

  for (const run of patrolRuns) {
    if (run.triggeredHandoffId) {
      wakeCount += 1;
    }
    switch (run.outcome) {
      case 'quiet':
        quietRuns += 1;
        if (run.outputHash) {
          dedupedRuns += 1;
        }
        break;
      case 'skipped':
        skippedRuns += 1;
        break;
      case 'triggered':
        triggeredRuns += 1;
        break;
      case 'error':
        errorRuns += 1;
        break;
    }
  }

  const totalRuns = patrolRuns.length;
  const evaluatedRuns = totalRuns - skippedRuns;
  const patrols: DigestPatrolSummary = {
    totalRuns,
    quietRuns,
    dedupedRuns,
    skippedRuns,
    zeroTokenSkippedRuns: quietRuns + skippedRuns,
    triggeredRuns,
    errorRuns,
    wakeCount,
    quietRatePct:
      evaluatedRuns > 0 ? Math.round((quietRuns / evaluatedRuns) * 1000) / 10 : null,
  };

  // 5. Unacknowledged alerts summary & enabled webhooks count
  const maxAlerts = options.maxAlerts ?? 20;
  const unacknowledgedAlertCount = store.countUnacknowledgedAlerts(workspaceId);
  const unacknowledgedAlerts: DigestAlertItem[] = store
    .listAlerts(workspaceId, { unacknowledgedOnly: true, limit: maxAlerts })
    .map((alert) => ({
      id: alert.id,
      kind: alert.kind,
      severity: alert.severity,
      title: alert.title,
      message: alert.message,
      ...(alert.taskId ? { taskId: alert.taskId } : {}),
      ...(alert.patrolId ? { patrolId: alert.patrolId } : {}),
      createdAt: alert.createdAt,
    }));

  const enabledWebhookCount = store.listEnabledWebhookTargetsForWorkspace(workspaceId).length;

  const baseDigest: Omit<WorkspaceDigest, 'markdown'> = {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    sinceHours,
    windowStart,
    windowEnd,
    generatedAt,
    mergedTasks,
    mergedCount: mergedTasks.length,
    readyTasks,
    readyCount: readyTasks.length,
    reviews,
    patrols,
    unacknowledgedAlerts,
    unacknowledgedAlertCount,
    enabledWebhookCount,
  };

  return {
    ...baseDigest,
    markdown: formatWorkspaceDigestMarkdown(baseDigest),
  };
}
