import {
  compareWorkspaceAttention,
  getTaskUserFeedback,
  orderId,
  isWithdrawn,
  stripAnsi,
  maskSensitiveWebhookUrl,
  type Alert,
  type CliAdapterPreset,
  type DaemonHealth,
  type ExportPrResult,
  type HandoffEvent,
  type MergePreview,
  type MergeResult,
  type PaneRuntimeState,
  type PatrolConfig,
  type PatrolRun,
  type PrPreview,
  type AddUserFeedbackResponse,
  type RecordDecisionResponse,
  type ResolveUserFeedbackResponse,
  type ReviewVerdict,
  type SquadTemplate,
  type Task,
  type TaskDiffResponse,
  type TaskEvent,
  type TestWebhookResponse,
  type VerifyRunResult,
  type WebhookTarget,
  type WorkspaceConfig,
  type WorkspacesAttentionResponse,
  type PaneQueueResponse,
  type WorkspaceRuntimeSummary,
} from '@24hours/shared';
import type { InstallCliBinResult, InstallSkillResult } from './install.js';
import { buildWindowsAddToPathCommand } from './install.js';

export type EnrichedAdapter = CliAdapterPreset & {
  available?: boolean;
  detected?: boolean;
  binaryPath?: string;
  path?: string;
  version?: string;
};

export function renderTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((h, idx) =>
    Math.max(h.length, ...rows.map((r) => (r[idx] ?? '').length)),
  );
  const formatRow = (cols: readonly string[]) =>
    cols.map((c, idx) => c.padEnd(widths[idx]!)).join('  ').trimEnd();

  const separator = widths.map((w) => '-'.repeat(w)).join('  ');
  return [formatRow(headers), separator, ...rows.map(formatRow)].join('\n');
}

export function formatRelativeTime(iso?: string, nowMs: number = Date.now()): string {
  if (!iso) return '-';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

export function formatUptime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m ${rem}s`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

export function formatHealth(health: DaemonHealth, baseUrl: string): string {
  const lines = [
    `24hours daemon: ${health.ok ? 'OK' : 'DEGRADED'} (${baseUrl})`,
    `  Version:    ${health.version} (Node ${health.nodeVersion}, ${health.platform})`,
    `  PID:        ${health.pid}  |  Uptime: ${formatUptime(health.uptimeSeconds)}`,
    `  Storage:    ${health.sqliteDriver}  |  PTY: ${health.ptyReady ? 'ready' : 'unavailable'}`,
    `  Active:     ${health.workspaceCount} workspace(s), ${health.activePaneCount} active pane(s)`,
    `  Started:    ${health.startedAt}`,
  ];
  if (health.securityWarnings && health.securityWarnings.length > 0) {
    lines.push(`  Warnings:   ${health.securityWarnings.join('; ')}`);
  } else if (health.insecureNonLoopback) {
    lines.push('  Warnings:   Daemon is bound to a non-loopback address without authToken.');
  }
  return lines.join('\n');
}

export function formatAdapters(
  adapters: readonly EnrichedAdapter[],
  templates: readonly SquadTemplate[],
): string {
  const adapterRows = adapters.map((a) => {
    const detected = a.available ?? a.detected;
    const statusStr = detected === undefined ? 'configured' : detected ? 'detected' : 'missing';
    const bin = a.binaryPath || a.path || a.command;
    const ver = a.version || '-';
    return [a.id, a.name, statusStr, bin, ver, a.recommendedRoles.join(',')];
  });

  const templateRows = templates.map((t) => [
    t.id,
    t.name,
    t.panes.map((p) => `${p.role}:${p.adapterId}`).join(', '),
  ]);

  return [
    'CLI Adapters:',
    renderTable(['ID', 'NAME', 'STATUS', 'BINARY', 'VERSION', 'ROLES'], adapterRows),
    '',
    'Squad Templates:',
    renderTable(['ID', 'NAME', 'PANES'], templateRows),
  ].join('\n');
}

export function formatWorkspaces(
  workspaces: readonly WorkspaceConfig[],
  summaries?: Readonly<Record<string, WorkspaceRuntimeSummary>>,
): string {
  if (workspaces.length === 0) {
    return 'No workspaces configured. Create one with: 24h workspaces create <name> <repoPath>';
  }
  const hasSummaries = Boolean(summaries && Object.keys(summaries).length > 0);
  const headers = [
    'ID',
    'NAME',
    'BRANCH',
    'PANES',
    ...(hasSummaries ? ['RUNNING', 'OPEN TASKS'] : []),
    'WORKTREE',
    'REPO',
  ];
  const rows = workspaces.map((w) => {
    const totalPanes = w.panes?.length ?? 0;
    const summary = summaries?.[w.id];
    return [
      w.id,
      w.name,
      w.defaultBranch,
      String(totalPanes),
      ...(hasSummaries
        ? [
            summary ? `${summary.runningPaneCount}/${totalPanes}` : `0/${totalPanes}`,
            summary ? String(summary.openTaskCount) : '0',
          ]
        : []),
      w.worktreeEnabled ? 'on' : 'off',
      w.repoPath,
    ];
  });
  return renderTable(headers, rows);
}

export function formatWorkspaceDetail(
  workspace: WorkspaceConfig,
  summary?: WorkspaceRuntimeSummary,
): string {
  const lines = [
    `Workspace ${workspace.id}: ${workspace.name}`,
    `  Repo:            ${workspace.repoPath}`,
    `  Default Branch:  ${workspace.defaultBranch}`,
    `  Worktree:        ${workspace.worktreeEnabled ? 'on' : 'off'}${workspace.worktreeBaseDir ? ` (${workspace.worktreeBaseDir})` : ''}`,
    `  Review Mode:     ${workspace.reviewMode ?? 'single'} (max rounds: ${workspace.maxReviewRounds})`,
    `  Merge Authority: ${workspace.mergeAuthority ?? 'human'}`,
    `  Auto-Start:      ${workspace.autoStartPanes ? 'on' : 'off'}`,
  ];
  if (summary) {
    lines.push(
      `  Activity:        ${summary.runningPaneCount}/${workspace.panes.length} running panes, ${summary.openTaskCount} open task(s), ${summary.readyTaskCount} ready`,
    );
  }
  if (workspace.verifyCommands.length > 0) {
    lines.push('  Verify Commands:');
    for (const cmd of workspace.verifyCommands) {
      lines.push(`    - ${cmd.name}: ${cmd.command}`);
    }
  }
  if (workspace.panes.length > 0) {
    lines.push('');
    lines.push('Panes:');
    const rows = workspace.panes.map((p) => [
      p.id,
      p.role,
      p.name,
      p.adapterId,
      p.permissionScope,
      p.tab ?? '-',
      p.persistent ? 'yes' : 'no',
      p.sessionId ? p.sessionId.slice(0, 12) : '-',
    ]);
    lines.push(
      renderTable(
        ['ID', 'ROLE', 'NAME', 'ADAPTER', 'SCOPE', 'TAB', 'PERSISTENT', 'SESSION'],
        rows,
      ),
    );
  }
  return lines.join('\n');
}

export function formatPaneStatus(panes: readonly PaneRuntimeState[]): string {
  if (panes.length === 0) {
    return 'No panes configured in this workspace.';
  }
  const hasSession = panes.some((p) => Boolean(p.sessionId?.trim()));
  const hasWorktree = panes.some((p) => Boolean(p.worktreePath?.trim()));
  const rows = panes.map((p) => {
    let lastTs: string | undefined;
    let latest = -Infinity;
    for (const value of [p.lastOutputAt, p.lastHumanInputAt, p.startedAt]) {
      if (!value) continue;
      const time = Date.parse(value);
      if (time > latest) { latest = time; lastTs = value; }
    }
    const statusLabel = p.stalled ? `${p.status} (stalled)` : p.status;
    const baseRow = [
      p.paneId,
      p.role,
      p.name,
      p.adapterId,
      statusLabel,
      p.activeTaskId ?? '-',
      p.pid !== undefined ? String(p.pid) : '-',
      formatRelativeTime(lastTs),
    ];
    if (hasSession) {
      baseRow.push(p.sessionId?.trim().slice(0, 12) || '-');
    }
    if (hasWorktree) {
      baseRow.push(p.worktreePath?.trim() || '-');
    }
    return baseRow;
  });
  const headers = [
    'ID',
    'ROLE',
    'NAME',
    'ADAPTER',
    'STATUS',
    'TASK',
    'PID',
    'LAST ACTIVITY',
    ...(hasSession ? ['SESSION'] : []),
    ...(hasWorktree ? ['WORKTREE'] : []),
  ];
  return renderTable(headers, rows);
}

export function formatHumanReviewEscalation(
  task?: Pick<Task, 'id' | 'status'>,
  handoff?: Pick<HandoffEvent, 'id'>,
): string {
  const parts = ['Escalated for human review (no Advisor pane configured)'];
  if (task?.id) {
    parts.push(`task=${task.id}`);
  }
  if (task?.status) {
    parts.push(`taskStatus=${task.status}`);
  }
  if (handoff?.id) {
    parts.push(`handoff=${handoff.id}`);
  }
  return parts.join(' | ');
}

export function receiptState(handoff: HandoffEvent) {
  return handoff.writePending ? 'writing' : isWithdrawn(handoff) ? 'withdrawn' : handoff.deliveryStatus;
}

function singleLine(value: string) {
  return stripAnsi(value).replace(/\s+/g, ' ').trim();
}

export function formatWorkspaceAttention(data: WorkspacesAttentionResponse): string {
  const rows = data.workspaces.flatMap(ws => ws.items.map(item => ({ ws, item })))
    .sort((a, b) => compareWorkspaceAttention(a.item, b.item));
  if (!rows.length) return 'No pending items.';
  return rows.map(({ ws, item }) => {
    if (item.kind === 'plan') {
      const action = item.nextStepId ? 'next=' + item.nextStepId : item.blockers[0];
      return singleLine(`${ws.name} (${ws.id}) | plan ${item.status} ${action} | ${item.title} (${item.externalId})`);
    }
    const label = 'paneId' in item ? item.name : (item.seq ? '#' + item.seq + ' ' : '') + item.title;
    if (item.kind === 'order') {
      const reason = item.waitingFor ? item.waitingFor.reason + ' -> ' + item.waitingFor.name
        : item.blockers[0] || (item.status === 'waiting' ? 'start' : item.next);
      return singleLine(`${ws.name} (${ws.id}) | order ${item.status} ${reason} | ${label} (${item.externalId}, ${item.taskId})`);
    }
    const reason = item.kind === 'delivery' ? `${item.withdrawn ? 'withdrawn' : item.status} -> ${item.recipient}`
      : item.kind === 'requirement' ? `requirement (${item.reason})` : item.kind;
    const id = 'paneId' in item ? item.paneId : item.taskId;
    return singleLine(`${ws.name} (${ws.id}) | ${reason} | ${label} (${id})`);
  }).join('\n');
}

export function formatPaneQueue({ items }: PaneQueueResponse): string {
  if (!items.length) return 'No queued messages.';
  return items.map(item => singleLine([
    item.id, item.kind, item.taskId, item.canWithdraw ? item.deliveryStatus : 'in progress', item.preview,
  ].filter(Boolean).join(' | '))).join('\n');
}

export function getHandoffDeliveryError(handoff: HandoffEvent): string | undefined {
  if (isWithdrawn(handoff)) return undefined;
  const err = handoff.deliveryError ?? handoff.error;
  return typeof err === 'string' && err.trim().length > 0 ? err.trim() : undefined;
}

export function formatHandoffSummary(
  handoff: HandoffEvent,
  options?: { escalated?: boolean; taskStatus?: string },
): string {
  const escalated =
    options?.escalated !== undefined
      ? options.escalated
      : Boolean(handoff.escalatedToAdvisor && handoff.deliveryStatus !== 'failed');
  const deliveryError = getHandoffDeliveryError(handoff);
  const parts = [
    `Handoff ${handoff.id} -> ${handoff.toPaneId} (${handoff.toRole})`,
    `kind=${handoff.kind}`,
    `delivery=${receiptState(handoff)}`,
  ];
  if (handoff.deliveryCheckedAt) parts.push(`checkedAt=${handoff.deliveryCheckedAt}`);
  if (handoff.round !== undefined && handoff.maxRounds !== undefined) {
    parts.push(`round=${handoff.round}/${handoff.maxRounds}`);
  }
  if (options?.taskStatus) {
    parts.push(`taskStatus=${options.taskStatus}`);
  }
  if (escalated) {
    parts.push('ESCALATED_TO_ADVISOR');
  }
  if (deliveryError) {
    parts.push(`error=${deliveryError}`);
  } else if (handoff.deliveryStatus === 'failed') {
    parts.push('error=target pane unavailable');
  } else if (handoff.deliveryStatus === 'queued') {
    parts.push('note=queued until target pane is ready');
  } else if (handoff.deliveryStatus === 'waiting_draft_shield') {
    parts.push('note=deferred by human typing shield');
  } else if (handoff.deliveryStatus === 'waiting_idle') {
    parts.push('note=waiting for target pane to become idle');
  }
  return parts.join(' | ');
}

export interface CompactTaskSummary {
  id: string;
  deliveryOrderId?: string;
  workspaceId: string;
  seq?: number;
  title: string;
  status: Task['status'];
  priority: Task['priority'];
  source: Task['source'];
  labels: string[];
  archived: boolean;
  assignedPaneId?: string;
  branchName?: string;
  conclusion?: string | null;
  reviewRound: number;
  maxReviewRounds: number;
  lastReviewDecision?: ReviewVerdict['decision'];
  verifiedSha?: string;
  reviewedSha?: string;
  mergedSha?: string;
  prUrl?: string;
  prNumber?: number;
  prDraft?: boolean;
  createdAt: string;
  updatedAt: string;
}

export function toCompactTask(task: Task): CompactTaskSummary {
  const managed = orderId(task);
  const lastReviewDecision =
    task.lastReviewVerdict?.decision ??
    (task.reviewVerdicts && task.reviewVerdicts.length > 0
      ? task.reviewVerdicts[task.reviewVerdicts.length - 1]?.decision
      : undefined);

  return {
    id: task.id,
    workspaceId: task.workspaceId,
    ...(task.seq !== undefined ? { seq: task.seq } : {}),
    title: task.title,
    status: task.status,
    priority: task.priority,
    source: task.source,
    labels: task.labels,
    archived: task.archived,
    ...(task.assignedPaneId !== undefined ? { assignedPaneId: task.assignedPaneId } : {}),
    ...(task.branchName !== undefined ? { branchName: task.branchName } : {}),
    ...(task.conclusion !== undefined ? { conclusion: task.conclusion } : {}),
    reviewRound: task.reviewRound,
    maxReviewRounds: task.maxReviewRounds,
    ...(managed ? { deliveryOrderId: managed } : {}),
    ...(lastReviewDecision !== undefined ? { lastReviewDecision } : {}),
    ...(task.verifiedSha !== undefined ? { verifiedSha: task.verifiedSha } : {}),
    ...(task.reviewedSha !== undefined ? { reviewedSha: task.reviewedSha } : {}),
    ...(task.mergedSha !== undefined ? { mergedSha: task.mergedSha } : {}),
    ...(task.prUrl !== undefined ? { prUrl: task.prUrl } : {}),
    ...(task.prNumber !== undefined ? { prNumber: task.prNumber } : {}),
    ...(task.prDraft !== undefined ? { prDraft: task.prDraft } : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

export function formatTaskRef(task: Pick<Task, 'id' | 'seq'>): string {
  return task.seq !== undefined ? `#${task.seq} (${task.id})` : task.id;
}

export function formatTasksList(
  tasks: readonly (Task | CompactTaskSummary)[],
  options?: { total?: number; truncated?: boolean },
): string {
  if (tasks.length === 0) {
    return 'No tasks found.';
  }
  const hasSeq = tasks.some((t) => t.seq !== undefined);
  const external = (item: Task | CompactTaskSummary) => 'description' in item ? orderId(item) : item.deliveryOrderId;
  const hasOrders = tasks.some(external);
  const hasConclusion = tasks.some((t) => Boolean(t.conclusion?.trim()));
  const headers = [
    ...(hasSeq ? ['#'] : []),
    'ID',
    'STATUS',
    'PRIORITY',
    'REVIEW',
    'TITLE',
    ...(hasOrders ? ['ORDER'] : []),
    ...(hasConclusion ? ['CONCLUSION'] : []),
  ];
  const rows = tasks.map((t) => [
    ...(hasSeq ? [t.seq !== undefined ? `#${t.seq}` : '-'] : []),
    t.id,
    t.archived ? `${t.status} (archived)` : t.status,
    t.priority,
    `R${t.reviewRound}/${t.maxReviewRounds}`,
    t.title,
    ...(hasOrders ? [external(t) ?? '-'] : []),
    ...(hasConclusion ? [t.conclusion?.trim() || '-'] : []),
  ]);
  const table = renderTable(headers, rows);
  if (options?.truncated && options.total !== undefined && options.total > tasks.length) {
    return `${table}\nShowing ${tasks.length} of ${options.total} task(s) (truncated by --limit).`;
  }
  return table;
}

export function formatTaskDetail(
  task: Task,
  events: readonly TaskEvent[] = [],
  handoffs: readonly HandoffEvent[] = [],
): string {
  const lines = [
    `Task ${formatTaskRef(task)}: ${task.title}`,
    `  Status:      ${task.status}${task.archived ? ' (archived)' : ''}  |  Priority: ${task.priority}  |  Source: ${task.source}`,
    `  Review:      round ${task.reviewRound}/${task.maxReviewRounds}${task.lastReviewVerdict ? ` (last: ${task.lastReviewVerdict.decision})` : ''}`,
  ];
  const managed = orderId(task);
  if (managed) lines.push('  Work order:  24h orders show ' + managed + ' --json  (use the current attempt, do not reassign via handoff)');
  if (task.conclusion && task.conclusion.trim().length > 0) {
    lines.push(`  Conclusion:  ${task.conclusion.trim()}`);
  }
  if (task.assignedPaneId) lines.push(`  Assigned:    ${task.assignedPaneId}`);
  if (task.branchName) lines.push(`  Branch:      ${task.branchName}`);
  if (task.worktreePath) lines.push(`  Worktree:    ${task.worktreePath}`);
  if (task.verifiedSha) lines.push(`  Verified:    ${task.verifiedSha}`);
  if (task.reviewedSha) lines.push(`  Reviewed:    ${task.reviewedSha}`);
  if (task.mergedSha) lines.push(`  Merged:      ${task.mergedSha}`);
  if (task.labels.length > 0) lines.push(`  Labels:      ${task.labels.join(', ')}`);
  if (task.attachments && task.attachments.length > 0) {
    lines.push('', `Attachments (${task.attachments.length}):`);
    for (const att of task.attachments) {
      lines.push(`  - [${att.kind}] ${att.name} -> ${att.path}`);
    }
  }
  if (task.reviewVerdicts && task.reviewVerdicts.length > 0) {
    lines.push('', `Review Verdicts (${task.reviewVerdicts.length}):`);
    for (const v of task.reviewVerdicts) {
      lines.push(
        `  - R${v.round} [${v.reviewerPaneId}] ${v.decision}${v.headSha ? ` (${v.headSha.slice(0, 7)})` : ''}: ${v.summary}`,
      );
    }
  }
  if (task.description) {
    lines.push('', 'Description:', `  ${task.description}`);
  }
  const feedbackEntries = getTaskUserFeedback(task);
  if (feedbackEntries.length > 0) {
    lines.push('', `User Feedback (${feedbackEntries.length}):`);
    for (const entry of feedbackEntries) {
      lines.push(
        `  - [${entry.kind}/${entry.status}] ${entry.id} @ ${entry.createdAt}: ${entry.text}`,
      );
      if (entry.resolution) {
        const resolver = entry.resolution.resolvedBy.type === 'advisor'
          ? `advisor${entry.resolution.resolvedBy.paneName ? ` (${entry.resolution.resolvedBy.paneName})` : ''}`
          : 'human';
        lines.push(
          `      resolved @ ${entry.resolution.headSha} by ${resolver} (${entry.resolution.resolvedAt}): ${entry.resolution.conclusion}`,
        );
        lines.push(`      evidence: ${entry.resolution.evidence}`);
      }
    }
  }
  if (handoffs.length > 0) {
    lines.push('', `Handoffs (${handoffs.length}):`);
    for (const h of handoffs.slice(0, 5)) {
      const err = getHandoffDeliveryError(h);
      lines.push(
        `  - [${h.createdAt}] ${h.fromPaneId ?? h.fromRole ?? 'unknown'} -> ${h.toPaneId} (${h.kind}, ${receiptState(h)}${err ? `: ${err}` : ''}): ${h.message}`,
      );
    }
  }
  if (events.length > 0) {
    lines.push('', `Recent Events (${events.length}):`);
    for (const e of events.slice(-8)) {
      lines.push(`  - [${e.createdAt}] ${e.type} (${e.actor}): ${e.summary}`);
    }
  }
  return lines.join('\n');
}

export function formatDecisionResult(data: RecordDecisionResponse): string {
  const { decision, task } = data;
  const lines = [
    `Decision recorded for ${task.id} @ ${decision.headSha} (scope=${decision.scope}, verification=${decision.verification})`,
    `  Task status: ${task.status}`,
    `  By:          ${decision.byPaneName ?? decision.byPaneId}`,
    `  Rationale:   ${decision.rationale}`,
  ];
  if (decision.adjudication) lines.push(`  Adjudication: ${decision.adjudication}`);
  if (decision.reusedEvidence?.length) {
    lines.push(`  Reused evidence: ${decision.reusedEvidence.join('; ')}`);
  }
  return lines.join('\n');
}

export function formatMergePreview(preview: MergePreview): string {
  const conflictLabel = preview.conflictCheckIndeterminate
    ? `INDETERMINATE (${preview.conflictCheckError?.trim() || 'git conflict check could not complete'})`
    : preview.conflictFiles.length > 0
      ? `${preview.conflictFiles.length} file(s): ${preview.conflictFiles.join(', ')}`
      : 'clean (0 conflicts)';

  const verifyLabel = preview.shaMatchesVerification
    ? 'matched'
    : preview.verificationOptional
      ? 'optional'
      : 'unverified';

  const lines = [
    `Merge Preview for ${preview.taskId}: ${preview.sourceBranch} -> ${preview.targetBranch}`,
    `  HEAD SHA:     ${preview.headSha}  |  Target SHA: ${preview.targetSha}`,
    `  Ahead/Behind: +${preview.aheadCount} / -${preview.behindCount}  |  Fast-forward: ${preview.canFastForward ? 'yes' : 'no'}`,
    `  Authority:    ${preview.mergeAuthority ?? 'human'}  |  Can Merge: ${preview.canMerge ? 'yes' : 'no'}`,
    `  Checks:       verify=${verifyLabel}, review=${preview.shaMatchesReview ? 'matched' : 'unreviewed'}`,
    ...(preview.reviewMode ? [`  Review Mode:  ${preview.reviewMode}`] : []),
    ...(preview.reviewMode === 'adaptive'
      ? [
          `  Decision:     ${preview.reviewDecision ? `${preview.reviewScope} / verification=${preview.reviewDecision.verification} @ ${preview.reviewDecision.headSha.slice(0, 8)}` : 'missing'}${preview.decisionMatchesHead ? '' : ' (stale or missing)'}`,
          `  Adaptive:     review=${preview.reviewWaived ? 'waived' : preview.reviewSatisfied ? 'satisfied' : 'blocked'}, verification=${preview.verificationWaived ? 'waived' : preview.verificationSatisfied ? 'satisfied' : preview.verificationRequired ? 'blocked' : 'none'}`,
          ...(preview.mergeBlockers?.length
            ? [`  Blockers:     ${preview.mergeBlockers.map((b) => b.code).join(', ')}`]
            : []),
        ]
      : []),
    ...(preview.reviewMode !== 'adaptive' && (preview.mergeBlockers?.length ?? 0) > 0
      ? [`  Blockers:     ${preview.mergeBlockers!.map((b) => b.code).join(', ')}`]
      : []),
    `  Conflicts:    ${conflictLabel}`,
    `  Worktree:     ${preview.worktreePath}`,
  ];

  if (preview.recommendedCommitMessage) {
    lines.push(`  Commit Msg:   ${preview.recommendedCommitMessage}`);
  }
  if (preview.commitMessageHint && preview.commitMessageHint.reasons.length > 0) {
    lines.push(
      `  Msg Hint:     task title condensed (${preview.commitMessageHint.reasons.join(', ')})`,
    );
  }

  if (preview.warnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const w of preview.warnings) {
      lines.push(`  - ${w}`);
    }
  }

  if (preview.filesChanged.length > 0) {
    lines.push('', `Changed Files (${preview.filesChanged.length}):`);
    const rows = preview.filesChanged.map((f) => [
      f.status,
      `+${f.insertions}`,
      `-${f.deletions}`,
      f.path,
    ]);
    lines.push(renderTable(['STATUS', 'ADD', 'DEL', 'PATH'], rows));
  } else if (preview.diffStat.trim().length > 0) {
    lines.push('', 'Diff Stat:', preview.diffStat.trimEnd());
  }

  return lines.join('\n');
}

export function formatMergeResult(result: MergeResult, task: Task): string {
  const lines = [
    `Merged task ${formatTaskRef(task)} -> ${result.targetBranch} (${result.strategy})`,
    `  HEAD SHA:     ${result.headSha}${result.mergedSha ? `  |  Merged SHA: ${result.mergedSha}` : ''}`,
    `  Merged By:    ${result.mergedBy ?? 'human'}${result.mergedByPaneId ? ` (${result.mergedByPaneId})` : ''}  |  Pushed: false (local-only)`,
    `  Worktree:     ${result.worktreeCleaned ? 'cleaned' : 'preserved'}  |  Task Status: ${task.status}`,
  ];
  return lines.join('\n');
}

export function formatVerifyResult(result: VerifyRunResult, task: Task): string {
  if (result.steps.length === 0 && !result.passed) {
    return `Verify task ${task.id}: NOT CONFIGURED (HEAD ${result.headSha})\n  (No verify commands configured — not passed; this run is not passing evidence.)`;
  }
  const header = `Verify task ${task.id}: ${result.passed ? 'PASSED' : 'FAILED'} (HEAD ${result.headSha})`;
  if (result.steps.length === 0) {
    return `${header}\n  (No verify commands configured — passed cleanly.)`;
  }
  const rows = result.steps.map((s) => [
    s.passed ? 'PASS' : s.timedOut ? 'TIMEOUT' : 'FAIL',
    s.name,
    `${s.durationMs}ms`,
    s.command,
  ]);
  const lines = [header, renderTable(['RESULT', 'STEP', 'DURATION', 'COMMAND'], rows)];
  for (const s of result.steps) {
    if (!s.passed && s.outputTail) {
      lines.push('', `--- ${s.name} output tail ---`, s.outputTail.trimEnd());
    }
  }
  return lines.join('\n');
}

export function formatReviewResult(
  verdict: ReviewVerdict,
  task: Task,
  escalated: boolean,
  handoff?: HandoffEvent,
): string {
  const escalation = task.metadata?.needsHumanReview ? 'HUMAN REVIEW REQUIRED'
    : handoff?.deliveryStatus === 'delivered' && !handoff.writePending ? 'ADVISOR NOTIFIED'
    : handoff?.deliveryStatus === 'failed' || handoff?.deliveryStatus === 'cancelled' ? 'ADVISOR NOTIFICATION FAILED'
    : 'ADVISOR NOTIFICATION PENDING';
  const lines = [
    `Review recorded for ${task.id}: ${verdict.decision} (round ${verdict.round}/${task.maxReviewRounds})`,
    `  Task status: ${task.status}${escalated ? '  |  ' + escalation : ''}`,
    `  Summary:     ${verdict.summary}`,
  ];
  if (handoff) {
    lines.push(`  Handoff:     ${formatHandoffSummary(handoff, { escalated })}`);
  }
  return lines.join('\n');
}

export function formatTaskDiff(diff: TaskDiffResponse): string {
  const shortSha = diff.headSha ? diff.headSha.slice(0, 7) : 'HEAD';
  const branchLabel = diff.headBranch ? `${diff.headBranch} (${shortSha})` : shortSha;
  const header = [
    `Diff for ${diff.taskId}: ${branchLabel} vs ${diff.baseBranch}`,
    `${diff.totalFiles} file(s), +${diff.totalAdditions} -${diff.totalDeletions}`,
    ...(diff.truncated
      ? [`TRUNCATED${diff.truncatedReason ? ` (${diff.truncatedReason})` : ''}`]
      : []),
  ].join(' | ');

  if (diff.files.length === 0) {
    return `${header}\n(No diff changes.)`;
  }

  const lines: string[] = [header];
  for (const file of diff.files) {
    lines.push('');
    lines.push(
      `--- ${file.status.toUpperCase()} ${file.oldPath ? `${file.oldPath} -> ` : ''}${file.path} (+${file.additions} -${file.deletions}) ---`,
    );
    if (file.isBinary) {
      lines.push('  (binary file)');
      continue;
    }
    for (const hunk of file.hunks) {
      lines.push(hunk.header);
      for (const line of hunk.lines) {
        const prefix =
          line.kind === 'add'
            ? '+'
            : line.kind === 'del'
              ? '-'
              : line.kind === 'context'
                ? ' '
                : '';
        lines.push(`${prefix}${line.content}`);
      }
    }
  }
  return lines.join('\n');
}

export function formatPatrolsList(patrols: readonly PatrolConfig[]): string {
  if (patrols.length === 0) {
    return 'No patrols configured in this workspace.';
  }
  const rows = patrols.map((p) => [
    p.id,
    p.name,
    p.kind,
    p.enabled ? 'enabled' : 'disabled',
    `${p.intervalSeconds}s`,
    p.lastOutcome ?? 'never',
    p.targetPaneId ?? '-',
    p.command ?? p.url ?? (p.kind === 'git_status' ? 'git status' : '-'),
  ]);
  return renderTable(
    ['ID', 'NAME', 'KIND', 'STATE', 'INTERVAL', 'LAST OUTCOME', 'TARGET', 'PROBE'],
    rows,
  );
}

export function formatPatrolRun(run: PatrolRun, patrolName?: string): string {
  const header = `Patrol run ${run.id}${patrolName ? ` (${patrolName})` : ''}: ${run.outcome.toUpperCase()} (${run.durationMs}ms)`;
  const lines = [header];
  if (run.exitCode !== undefined && run.exitCode !== null) {
    lines.push(`  Exit Code: ${run.exitCode}`);
  }
  if (run.heldReason) {
    lines.push('  Actions held: ' + (run.heldReason === 'open_finding'
      ? 'an open task already tracks this finding' : 'three distinct consecutive probe errors, waiting for a successful check'));
  }
  if (run.triggeredTaskId) {
    lines.push(`  Task:      ${run.triggeredTaskId}`);
  }
  if (run.triggeredHandoffId) {
    lines.push(`  Handoff:   ${run.triggeredHandoffId}`);
  }
  if (run.error) {
    lines.push(`  Error:     ${run.error}`);
  }
  if (run.outputSnippet && run.outputSnippet.trim().length > 0) {
    lines.push('  Output:', `    ${run.outputSnippet.trim().replace(/\n/g, '\n    ')}`);
  }
  return lines.join('\n');
}

export function formatAlertsList(alerts: readonly Alert[], includeAll: boolean): string {
  if (alerts.length === 0) {
    return includeAll
      ? 'No alerts found in this workspace.'
      : 'No unacknowledged alerts in this workspace.';
  }
  const rows = alerts.map((a) => [
    a.id,
    a.severity.toUpperCase(),
    a.kind,
    a.acknowledged ? 'ack' : 'open',
    formatRelativeTime(a.createdAt),
    a.title,
  ]);
  return renderTable(['ID', 'SEVERITY', 'KIND', 'STATE', 'CREATED', 'TITLE'], rows);
}

export function formatWebhooksList(webhooks: readonly WebhookTarget[]): string {
  if (webhooks.length === 0) {
    return 'No outbound webhooks configured.';
  }
  const rows = webhooks.map((w) => [
    w.id,
    w.name,
    w.template,
    w.enabled ? 'enabled' : 'disabled',
    w.workspaceId ?? 'global',
    w.hasSecret ? 'yes' : 'no',
    w.lastStatus !== undefined ? String(w.lastStatus) : w.lastError ? 'error' : '-',
    maskSensitiveWebhookUrl(w.url),
  ]);
  return renderTable(
    ['ID', 'NAME', 'TEMPLATE', 'STATE', 'SCOPE', 'SECRET', 'LAST', 'ENDPOINT'],
    rows,
  );
}

export function formatWebhookTestResult(
  result: TestWebhookResponse,
  webhookName?: string,
): string {
  const statusLabel = result.ok ? 'OK' : 'FAILED';
  const httpPart = result.statusCode !== undefined ? ` HTTP ${result.statusCode}` : '';
  const header = `Webhook test${webhookName ? ` (${webhookName})` : ''}: ${statusLabel}${httpPart} (${result.latencyMs}ms)`;
  if (result.error) {
    return `${header}\n  Error: ${result.error}`;
  }
  return header;
}

export function formatPrPreview(preview: PrPreview): string {
  const lines = [
    `GitHub PR Preview for ${preview.taskId}`,
    `  Branch:        ${preview.sourceBranch} -> ${preview.baseBranch}`,
    `  HEAD SHA:      ${preview.headSha}`,
    `  Ahead/Behind:  +${preview.aheadCount} / -${preview.behindCount}`,
    `  Worktree:      ${preview.hasWorktreeChanges ? 'DIRTY (uncommitted changes)' : 'clean'}`,
    `  GitHub CLI:    ${
      preview.ghAvailable
        ? preview.ghAuthenticated
          ? `ready (${preview.ghVersion ?? 'gh'})`
          : `NOT AUTHENTICATED (${preview.ghStatusCode})`
        : `NOT FOUND (${preview.ghStatusCode})`
    }`,
    `  Remotes:       ${
      preview.remotes.length > 0
        ? preview.remotes.map((r) => (r.name === preview.defaultRemote ? `${r.name} (default)` : r.name)).join(', ')
        : '(none)'
    }`,
    `  Verified:      ${
      preview.verificationOptional
        ? 'optional'
        : preview.shaMatchesVerification
          ? `yes (${preview.verifiedSha?.slice(0, 7)})`
          : 'no'
    }`,
    `  Reviewed:      ${
      preview.shaMatchesReview
        ? `yes (${preview.reviewedSha?.slice(0, 7)})`
        : preview.reviewRequiredForReadyPr
          ? 'no (Draft PR allowed)'
          : 'no'
    }`,
    `  Ready / Draft: ${preview.canExport ? 'ready' : 'blocked'} / ${preview.canExportDraft ? 'ready' : 'blocked'}`,
    `  Title:         ${preview.suggestedTitle}`,
  ];
  if (preview.existingPrUrl) {
    lines.push(
      `  Existing PR:   ${preview.existingPrNumber ? `#${preview.existingPrNumber} ` : ''}${preview.existingPrDraft ? '[Draft] ' : ''}${preview.existingPrUrl}`,
    );
  }
  if (preview.ghGuidance) {
    lines.push(`  Guidance:      ${preview.ghGuidance}`);
  }
  if (preview.blockers.length > 0) {
    lines.push('  Blockers:');
    for (const b of preview.blockers) lines.push(`    - ${b}`);
  }
  if (preview.warnings.length > 0) {
    lines.push('  Warnings:');
    for (const w of preview.warnings) lines.push(`    - ${w}`);
  }
  return lines.join('\n');
}

export function formatPrExportResult(result: ExportPrResult): string {
  if (!result.ok) {
    return `GitHub PR export FAILED (${result.errorCode ?? 'ERROR'}): ${result.error ?? 'Unknown error'}`;
  }
  const verb = result.alreadyExisted ? 'Synced existing' : 'Created';
  const draftTag = result.draft ? 'Draft ' : '';
  const numTag = result.prNumber !== undefined ? `#${result.prNumber} ` : '';
  return [
    `${verb} ${draftTag}PR ${numTag}(${result.remote}/${result.baseBranch} <- ${result.sourceBranch} @ ${result.headSha.slice(0, 7)})`,
    ...(result.prUrl ? [`  URL: ${result.prUrl}`] : []),
  ].join('\n');
}

export function formatSkillInstallResult(result: InstallSkillResult): string {
  const rows = result.entries.map((e) => [e.status, e.mode, e.target]);
  return [`Skill source: ${result.source}`, renderTable(['STATUS', 'MODE', 'TARGET'], rows)].join(
    '\n',
  );
}

export function formatCliBinInstallResult(result: InstallCliBinResult): string {
  const targetDisplay =
    result.target === result.source ? result.target : `${result.target} -> ${result.source}`;
  const pathHint =
    process.platform === 'win32'
      ? `${result.dir} is NOT on PATH — run in PowerShell: ${buildWindowsAddToPathCommand(result.dir)}`
      : `${result.dir} is NOT on PATH — add: export PATH="${result.dir}:$PATH"`;
  const lines = [
    `24h CLI binary (${result.status}): ${targetDisplay}`,
    `  PATH check: ${result.onPath ? `${result.dir} is on PATH` : pathHint}`,
  ];
  return lines.join('\n');
}

export function formatFeedbackResult(data: AddUserFeedbackResponse): string {
  const { feedback, task } = data;
  return [
    `User feedback added to ${task.id}: ${feedback.id} [${feedback.kind}/${feedback.status}]`,
    `  Text:         ${feedback.text}`,
    `  Task status:  ${task.status}`,
  ].join('\n');
}

export function formatFeedbackResolveResult(data: ResolveUserFeedbackResponse): string {
  const { feedback, task } = data;
  const resolution = feedback.resolution;
  return [
    `User feedback ${feedback.id} resolved on ${task.id} [${feedback.kind}/${feedback.status}]`,
    ...(resolution
      ? [
          `  HEAD SHA:    ${resolution.headSha}`,
          `  By:          ${resolution.resolvedBy.type}${resolution.resolvedBy.paneName ? ` (${resolution.resolvedBy.paneName})` : ''}`,
          `  Conclusion:  ${resolution.conclusion}`,
          `  Evidence:    ${resolution.evidence}`,
        ]
      : []),
    `  Task status: ${task.status}`,
  ].join('\n');
}
