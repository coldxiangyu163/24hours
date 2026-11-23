import type {
  CliAdapterPreset,
  DaemonHealth,
  HandoffEvent,
  MergePreview,
  MergeResult,
  PaneRuntimeState,
  ReviewVerdict,
  SquadTemplate,
  Task,
  TaskEvent,
  VerifyRunResult,
  WorkspaceConfig,
} from '@24hours/shared';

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

export function formatWorkspaces(workspaces: readonly WorkspaceConfig[]): string {
  if (workspaces.length === 0) {
    return 'No workspaces configured. Create one with: 24h workspaces create <name> <repoPath>';
  }
  const rows = workspaces.map((w) => [
    w.id,
    w.name,
    w.defaultBranch,
    String(w.panes?.length ?? 0),
    w.worktreeEnabled ? 'on' : 'off',
    w.repoPath,
  ]);
  return renderTable(['ID', 'NAME', 'BRANCH', 'PANES', 'WORKTREE', 'REPO'], rows);
}

export function formatPaneStatus(panes: readonly PaneRuntimeState[]): string {
  if (panes.length === 0) {
    return 'No panes configured in this workspace.';
  }
  const hasWorktree = panes.some((p) => Boolean(p.worktreePath?.trim()));
  const rows = panes.map((p) => {
    const lastTs = p.lastOutputAt ?? p.lastHumanInputAt ?? p.startedAt;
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

export function getHandoffDeliveryError(handoff: HandoffEvent): string | undefined {
  const err = handoff.deliveryError ?? handoff.error;
  return typeof err === 'string' && err.trim().length > 0 ? err.trim() : undefined;
}

export function formatHandoffSummary(
  handoff: HandoffEvent,
  options?: { escalated?: boolean; taskStatus?: string },
): string {
  const escalated = Boolean(options?.escalated || handoff.escalatedToAdvisor);
  const deliveryError = getHandoffDeliveryError(handoff);
  const parts = [
    `Handoff ${handoff.id} -> ${handoff.toPaneId} (${handoff.toRole})`,
    `kind=${handoff.kind}`,
    `delivery=${handoff.deliveryStatus}`,
  ];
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

export function formatTaskRef(task: Pick<Task, 'id' | 'seq'>): string {
  return task.seq !== undefined ? `#${task.seq} (${task.id})` : task.id;
}

export function formatTasksList(tasks: readonly Task[]): string {
  if (tasks.length === 0) {
    return 'No tasks found.';
  }
  const hasSeq = tasks.some((t) => t.seq !== undefined);
  const hasConclusion = tasks.some((t) => Boolean(t.conclusion?.trim()));
  const headers = [
    ...(hasSeq ? ['#'] : []),
    'ID',
    'STATUS',
    'PRIORITY',
    'REVIEW',
    'TITLE',
    ...(hasConclusion ? ['CONCLUSION'] : []),
  ];
  const rows = tasks.map((t) => [
    ...(hasSeq ? [t.seq !== undefined ? `#${t.seq}` : '-'] : []),
    t.id,
    t.archived ? `${t.status} (archived)` : t.status,
    t.priority,
    `R${t.reviewRound}/${t.maxReviewRounds}`,
    t.title,
    ...(hasConclusion ? [t.conclusion?.trim() || '-'] : []),
  ]);
  return renderTable(headers, rows);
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
  if (handoffs.length > 0) {
    lines.push('', `Handoffs (${handoffs.length}):`);
    for (const h of handoffs.slice(-5)) {
      const err = getHandoffDeliveryError(h);
      lines.push(
        `  - [${h.createdAt}] ${h.fromPaneId ?? h.fromRole ?? 'unknown'} -> ${h.toPaneId} (${h.kind}, ${h.deliveryStatus}${err ? `: ${err}` : ''}): ${h.message}`,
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
    `  Conflicts:    ${conflictLabel}`,
    `  Worktree:     ${preview.worktreePath}`,
  ];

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
  const lines = [
    `Review recorded for ${task.id}: ${verdict.decision} (round ${verdict.round}/${task.maxReviewRounds})`,
    `  Task status: ${task.status}${escalated ? '  |  ESCALATED TO ADVISOR' : ''}`,
    `  Summary:     ${verdict.summary}`,
  ];
  if (handoff) {
    lines.push(`  Handoff:     ${formatHandoffSummary(handoff, { escalated })}`);
  }
  return lines.join('\n');
}
