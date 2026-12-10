import { memo, useState, type DragEvent, type MouseEvent } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Compass,
  GitMerge,
  Loader2,
  Paperclip,
  Radar,
  Send,
  ShieldCheck,
  X,
  XCircle,
} from 'lucide-react';
import {
  DEFAULT_REVIEW_MODE,
  type MergePreview,
  type PaneConfig,
  type PaneRole,
  type PaneRuntimeState,
  type PaneStatus,
  type ReviewMode,
  type ReviewVerdict,
  type Task,
  type TaskPriority,
} from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n, type Locale, type TranslationKey, type TranslationParams } from '../../i18n';
import { isTaskEscalated } from '../../utils/briefing';
import {
  formatCompactDuration,
  formatRelativeTime,
  getPaneStatusLabel,
  getPriorityLabel,
  PANE_STATUS_META,
  shortSha,
} from '../../utils/format';
import { Badge, type BadgeTone } from '../ui/badge';
import { Button } from '../ui/button';
import { Tooltip } from '../ui/tooltip';
import { TaskActionsMenu, type TaskActions } from './TaskActionsMenu';
import { TaskPrBadge } from './TaskPrBadge';

interface TaskCardProps {
  task: Task;
  taskActions?: TaskActions;
  workspaceId?: string;
  defaultBranch?: string;
  reviewMode?: ReviewMode;
  activeReviewRequestRound?: number;
  panes: PaneConfig[];
  paneRuntimes?: readonly PaneRuntimeState[];
  paneStatusSince?: Readonly<Record<string, number>>;
  nowMs?: number;
  isSelected: boolean;
  isDragging?: boolean;
  handoffPending?: boolean;
  hasDevPane: boolean;
  dispatchTargetName?: string;
  hasReviewPane: boolean;
  hasAdvisorPane?: boolean;
  onClick: (taskId?: string) => void;
  onDragStart?: (taskId: string) => void;
  onDragEnd?: () => void;
  onQuickDispatch?: (task: Task) => void;
  onQuickReview?: (task: Task) => void;
  onQuickVerdict?: (task: Task) => void;
  onQuickAdvisor?: (task: Task) => void;
  onOpenMergeGate?: (task: Task) => void;
  onJumpToPane?: (paneId: string) => void;
  onInlineMerged?: (task: Task, mergedSha?: string) => void;
}

type TranslateFn = (key: TranslationKey, params?: TranslationParams) => string;

type InlineMergePhase =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'confirming'; preview: MergePreview }
  | { kind: 'merging'; preview: MergePreview };

/**
 * Resolves the most relevant terminal pane for a task:
 * explicit `assignedPaneId` first, then a role-appropriate fallback by task stage.
 */
export function resolveTaskTargetPane(
  task: Pick<Task, 'assignedPaneId' | 'status'>,
  panes: readonly PaneConfig[],
): PaneConfig | null {
  if (panes.length === 0) return null;
  if (task.assignedPaneId) {
    const direct = panes.find((p) => p.id === task.assignedPaneId);
    if (direct) return direct;
  }

  const findRole = (role: PaneRole) => panes.find((p) => p.role === role) ?? null;

  switch (task.status) {
    case 'inbox':
      return findRole('advisor') ?? findRole('dev') ?? panes[0] ?? null;
    case 'review':
      return findRole('review') ?? findRole('dev') ?? panes[0] ?? null;
    case 'ready':
      return findRole('advisor') ?? findRole('review') ?? findRole('dev') ?? panes[0] ?? null;
    case 'active':
    case 'done':
    default:
      return findRole('dev') ?? panes[0] ?? null;
  }
}

function getRoleShortLabel(role: PaneRole, t: TranslateFn): string {
  switch (role) {
    case 'dev':
      return 'Dev';
    case 'review':
      return 'Rev';
    case 'advisor':
      return 'Adv';
    case 'custom':
      return t('board.card.roleShort.custom');
  }
}

const TASK_LIVE_RUNTIME_STATUSES = new Set<PaneStatus>([
  'working',
  'waiting_input',
  'blocked',
  'exited',
]);

const TASK_LIVE_RUNTIME_PRIORITY: Record<PaneStatus, number> = {
  blocked: 0,
  waiting_input: 1,
  working: 2,
  exited: 3,
  idle: 4,
  done: 5,
};

export function resolveTaskLiveRuntimes(
  task: Pick<Task, 'id' | 'status' | 'assignedPaneId'>,
  panes: readonly PaneConfig[],
  paneRuntimes: readonly PaneRuntimeState[],
): PaneRuntimeState[] {
  if ((task.status !== 'active' && task.status !== 'review') || paneRuntimes.length === 0) {
    return [];
  }

  let matched = paneRuntimes.filter((rt) => rt.activeTaskId === task.id);
  if (matched.length === 0 && task.assignedPaneId) {
    const assignedPane = panes.find((p) => p.id === task.assignedPaneId);
    const rt = assignedPane
      ? paneRuntimes.find((item) => item.paneId === assignedPane.id)
      : undefined;
    if (rt && (!rt.activeTaskId || rt.activeTaskId === task.id)) {
      matched = [rt];
    }
  }

  return matched
    .filter((rt) => TASK_LIVE_RUNTIME_STATUSES.has(rt.status))
    .sort((a, b) => TASK_LIVE_RUNTIME_PRIORITY[a.status] - TASK_LIVE_RUNTIME_PRIORITY[b.status]);
}

function getVerdictDecisionLabel(
  decision: ReviewVerdict['decision'],
  t: TranslateFn,
): string {
  switch (decision) {
    case 'approved':
      return t('board.verdict.decision.approved');
    case 'changes_requested':
      return t('board.verdict.decision.changes_requested');
    case 'escalated':
      return t('board.verdict.decision.escalated');
  }
}

function isPreviewEligibleForInlineMerge(preview: MergePreview): boolean {
  return Boolean(
    preview.canMerge &&
      preview.headSha &&
      preview.mergeAuthority !== 'advisor' &&
      (preview.pendingFinalizationStrategy || (
        !preview.conflictCheckIndeterminate &&
        preview.conflictFiles.length === 0 &&
        !preview.hasMainRepoChanges &&
        !preview.hasWorktreeChanges
      )),
  );
}

export function normalizeComparableTaskText(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

export function isDuplicateTaskDescription(title: string, description: string): boolean {
  const normTitle = normalizeComparableTaskText(title);
  const normDesc = normalizeComparableTaskText(description);
  return normTitle.length > 0 && normTitle === normDesc;
}

export function shouldShowTaskJumpButton(opts: {
  taskStatus?: Task['status'];
  escalated?: boolean;
  assignedPane?: PaneConfig | null;
  targetPane: PaneConfig | null;
  jumpButtonLabel: string | null;
  hasJumpHandler: boolean;
  liveRuntimes: readonly PaneRuntimeState[];
  showQuickDispatch: boolean;
  dispatchTargetName?: string;
  showQuickAdvisor: boolean;
}): boolean {
  const {
    taskStatus,
    escalated = false,
    assignedPane = null,
    targetPane,
    jumpButtonLabel,
    hasJumpHandler,
    liveRuntimes,
    showQuickDispatch,
    dispatchTargetName,
    showQuickAdvisor,
  } = opts;
  if (!targetPane || !jumpButtonLabel || !hasJumpHandler) return false;
  // Suppress trailing jump button whenever any live clickable runtime pill is already shown.
  if (liveRuntimes.length > 0) return false;
  // In review or escalated state, hide stale Dev-role jump buttons while keeping unassigned
  // terminal entrypoints and relevant role links intact.
  if ((taskStatus === 'review' || escalated) && assignedPane?.role === 'dev') {
    return false;
  }
  if (showQuickDispatch && dispatchTargetName && targetPane.name === dispatchTargetName) {
    return false;
  }
  if (showQuickAdvisor && targetPane.role === 'advisor') {
    return false;
  }
  return true;
}

function PriorityIndicator({
  priority,
  locale,
  t,
}: {
  priority: TaskPriority;
  locale: Locale;
  t: TranslateFn;
}) {
  // Default medium priority stays visually silent to keep the card eyebrow calm.
  if (priority === 'medium') {
    return null;
  }

  const priorityLabel = getPriorityLabel(priority, locale);
  const priorityTitle = t('board.card.priorityTitle', { priority: priorityLabel });

  // 优先级不是状态，不用状态色（D19）：紧急用中性徽标，高用次要文字加竖条，低用最弱的文字
  if (priority === 'urgent') {
    return (
      <Badge data-testid="task-priority-urgent" title={priorityTitle}>
        <AlertCircle aria-hidden="true" />
        <span>{priorityLabel}</span>
      </Badge>
    );
  }

  if (priority === 'high') {
    return (
      <span
        data-testid="task-priority-high"
        title={priorityTitle}
        className="inline-flex shrink-0 items-center gap-1 text-12 font-medium text-[var(--text-secondary)]"
      >
        <span className="h-2.5 w-[2px] rounded-full bg-[var(--text-muted)]" aria-hidden="true" />
        <span>{priorityLabel}</span>
      </span>
    );
  }

  return (
    <span
      data-testid="task-priority-low"
      title={priorityTitle}
      aria-label={priorityTitle}
      className="inline-flex shrink-0 items-center gap-0.5 text-12 text-[var(--text-faint)]"
    >
      <ArrowDown className="size-3 shrink-0" aria-hidden="true" />
      <span>{priorityLabel}</span>
    </span>
  );
}

function normalizeVerdictSha(headSha?: string): string | undefined {
  const trimmed = headSha?.trim();
  return trimmed ? trimmed : undefined;
}

export interface SummarizeVerdictsOptions {
  taskStatus?: Task['status'];
  activeReviewRequestRound?: number;
  verifiedSha?: string;
}

export function summarizeLatestRoundVerdicts(
  verdicts: readonly ReviewVerdict[],
  panes: readonly PaneConfig[],
  t: TranslateFn,
  reviewMode: ReviewMode = DEFAULT_REVIEW_MODE,
  options?: SummarizeVerdictsOptions,
): {
  label: string;
  tooltip: string;
  tone: BadgeTone;
} {
  const latestRound = verdicts.reduce((max, v) => Math.max(max, v.round), 0);
  const sameRound = verdicts.filter((v) => v.round === latestRound);

  // Pick the headSha whose first appearance in this round is latest so a late verdict
  // arriving for an older SHA cannot regress activeSha back and combine stale approvals.
  const firstSeenBySha = new Map<string | undefined, { createdAt: string; index: number }>();
  sameRound.forEach((v, index) => {
    const sha = normalizeVerdictSha(v.headSha);
    const prior = firstSeenBySha.get(sha);
    if (!prior || v.createdAt < prior.createdAt) {
      firstSeenBySha.set(sha, { createdAt: v.createdAt, index });
    }
  });
  let activeSha: string | undefined;
  let latestFirstSeen: { createdAt: string; index: number } | undefined;
  for (const [sha, seen] of firstSeenBySha) {
    if (
      !latestFirstSeen ||
      seen.createdAt > latestFirstSeen.createdAt ||
      (seen.createdAt === latestFirstSeen.createdAt && seen.index > latestFirstSeen.index)
    ) {
      latestFirstSeen = seen;
      activeSha = sha;
    }
  }

  const paneById = new Map(panes.map((p) => [p.id, p]));
  const reviewPanes = panes.filter((p) => p.role === 'review');
  const reviewPaneIds = new Set(reviewPanes.map((p) => p.id));
  const isMultiReview = reviewMode !== 'single' && reviewPanes.length >= 2;

  const requestedRound = options?.activeReviewRequestRound ?? 0;
  const hasNewerReviewRound = requestedRound > latestRound;
  const currentVerifiedSha = normalizeVerdictSha(options?.verifiedSha);
  const hasNewerVerifiedSha = Boolean(
    currentVerifiedSha && activeSha && currentVerifiedSha !== activeSha,
  );
  if (options?.taskStatus === 'review' && (hasNewerReviewRound || hasNewerVerifiedSha)) {
    const displayRound = hasNewerReviewRound ? requestedRound : latestRound;
    const expectedSeats = isMultiReview ? reviewPanes.length : 1;
    const tooltipLines = reviewPanes.map(
      (pending) => `R${displayRound} ${pending.name}: ${t('board.verdict.decision.pending')}`,
    );
    return {
      label: t('board.card.verdictPending', { approved: 0, total: expectedSeats }),
      tooltip: tooltipLines.join('\n'),
      tone: 'info',
    };
  }

  const latestByReviewer = new Map<string, ReviewVerdict>();
  for (const v of sameRound) {
    if (normalizeVerdictSha(v.headSha) !== activeSha) continue;
    const prior = latestByReviewer.get(v.reviewerPaneId);
    if (!prior || prior.createdAt <= v.createdAt) {
      latestByReviewer.set(v.reviewerPaneId, v);
    }
  }
  const roundVerdicts = [...latestByReviewer.values()];

  const paneName = (id: string) => paneById.get(id)?.name ?? id;
  const tooltipLines = roundVerdicts.map(
    (v) => `R${v.round} ${paneName(v.reviewerPaneId)}: ${getVerdictDecisionLabel(v.decision, t)}`,
  );

  if (!isMultiReview) {
    const approvedCount = roundVerdicts.filter((v) => v.decision === 'approved').length;
    const changesCount = roundVerdicts.filter((v) => v.decision === 'changes_requested').length;
    const escalatedCount = roundVerdicts.filter((v) => v.decision === 'escalated').length;

    let label: string;
    if (escalatedCount > 0) {
      const parts: string[] = [];
      if (approvedCount > 0) parts.push(`${approvedCount}✓`);
      if (changesCount > 0) parts.push(`${changesCount}✗`);
      parts.push(`${escalatedCount}!`);
      label = parts.join(' ');
    } else if (changesCount > 0) {
      label = approvedCount > 0 ? `${approvedCount}✓ ${changesCount}✗` : `${changesCount}✗`;
    } else {
      label = `✓ ${approvedCount}/${Math.max(1, roundVerdicts.length)}`;
    }

    const tone: BadgeTone = escalatedCount > 0 ? 'danger' : changesCount > 0 ? 'warn' : 'ok';

    return { label, tooltip: tooltipLines.join('\n'), tone };
  }

  // Multi-review (`dual_consensus` | `advisor_synthesizes`) with >= 2 review panes:
  // Keep review-seat denominator strictly tied to `role === 'review'` panes so Advisor verdicts
  // never inflate the denominator (e.g., never show ✓ 3/3 on 2 review panes + Advisor).
  const seatVerdicts = roundVerdicts.filter((v) => reviewPaneIds.has(v.reviewerPaneId));
  const advisorVerdicts = roundVerdicts.filter(
    (v) => paneById.get(v.reviewerPaneId)?.role === 'advisor',
  );
  const expectedSeats = reviewPanes.length;
  const seatApprovedCount = seatVerdicts.filter((v) => v.decision === 'approved').length;
  const totalChanges = roundVerdicts.filter((v) => v.decision === 'changes_requested').length;
  const totalEscalated = roundVerdicts.filter((v) => v.decision === 'escalated').length;
  const advisorApproved =
    reviewMode === 'advisor_synthesizes' &&
    advisorVerdicts.some((v) => v.decision === 'approved') &&
    !advisorVerdicts.some((v) => v.decision !== 'approved');
  const pendingReviewPanes = advisorApproved
    ? []
    : reviewPanes.filter((p) => !latestByReviewer.has(p.id));

  for (const pending of pendingReviewPanes) {
    tooltipLines.push(`R${latestRound} ${pending.name}: ${t('board.verdict.decision.pending')}`);
  }

  let label: string;
  let tone: BadgeTone;
  if (advisorApproved) {
    label = seatApprovedCount > 0 ? `✓ ${seatApprovedCount}/${expectedSeats}` : '✓';
    tone = 'ok';
  } else if (totalEscalated > 0) {
    const parts: string[] = [];
    if (seatApprovedCount > 0) parts.push(`${seatApprovedCount}✓`);
    if (totalChanges > 0) parts.push(`${totalChanges}✗`);
    parts.push(`${totalEscalated}!`);
    label = parts.join(' ');
    tone = 'danger';
  } else if (totalChanges > 0) {
    label = seatApprovedCount > 0 ? `${seatApprovedCount}✓ ${totalChanges}✗` : `${totalChanges}✗`;
    tone = 'warn';
  } else if (seatApprovedCount < expectedSeats) {
    label = t('board.card.verdictPending', {
      approved: seatApprovedCount,
      total: expectedSeats,
    });
    tone = 'info';
  } else {
    label = `✓ ${seatApprovedCount}/${expectedSeats}`;
    tone = 'ok';
  }

  return { label, tooltip: tooltipLines.join('\n'), tone };
}

export const TaskCard = memo(function TaskCard({
  task,
  taskActions,
  workspaceId,
  defaultBranch = 'main',
  reviewMode = DEFAULT_REVIEW_MODE,
  activeReviewRequestRound,
  panes,
  paneRuntimes = [],
  paneStatusSince = {},
  nowMs,
  isSelected,
  isDragging = false,
  handoffPending = false,
  hasDevPane,
  dispatchTargetName,
  hasReviewPane,
  hasAdvisorPane = false,
  onClick,
  onDragStart,
  onDragEnd,
  onQuickDispatch,
  onQuickReview,
  onQuickVerdict,
  onQuickAdvisor,
  onOpenMergeGate,
  onJumpToPane,
  onInlineMerged,
}: TaskCardProps) {
  const { locale, t } = useI18n();
  const [mergePhase, setMergePhase] = useState<InlineMergePhase>({ kind: 'idle' });
  const actionsMenu = taskActions && <TaskActionsMenu task={task} {...taskActions} />;

  const assignedPane = task.assignedPaneId
    ? panes.find((p) => p.id === task.assignedPaneId) ?? null
    : null;
  const targetPane = resolveTaskTargetPane(task, panes);
  const effectiveNowMs = nowMs ?? Date.now();
  const liveRuntimes = resolveTaskLiveRuntimes(task, panes, paneRuntimes);
  const advisorWorking = liveRuntimes.some(
    (rt) =>
      rt.status === 'working' &&
      (rt.role === 'advisor' || panes.find((p) => p.id === rt.paneId)?.role === 'advisor'),
  );
  const escalated = isTaskEscalated(task);
  const isReady = task.status === 'ready';
  const isReview = task.status === 'review';
  const isDone = task.status === 'done' || task.archived;
  const trimmedConclusion = task.conclusion?.trim() || '';
  const trimmedDescription = task.description?.trim() || '';
  const hasVerdicts = Boolean(task.reviewVerdicts && task.reviewVerdicts.length > 0);
  const verdictSummary = hasVerdicts
    ? summarizeLatestRoundVerdicts(task.reviewVerdicts!, panes, t, reviewMode, {
        taskStatus: task.status,
        activeReviewRequestRound,
        verifiedSha: task.verifiedSha,
      })
    : null;

  const handleDragStart = (e: DragEvent<HTMLDivElement>) => {
    e.dataTransfer.setData('text/plain', task.id);
    e.dataTransfer.effectAllowed = 'move';
    onDragStart?.(task.id);
  };

  // Compact 2-row resolved variant for Done & Archived section
  if (isDone) {
    return (
      <div
        draggable
        data-testid={`task-card-${task.id}`}
        data-task-status={task.status}
        style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 56px' }}
        onClick={() => onClick(task.id)}
        onDragStart={handleDragStart}
        onDragEnd={() => onDragEnd?.()}
        // 临时：Card / cardClass 没有选中态，也不能换成拖拽光标，卡片外框先保持手写（选中态仍是强调色描边）
        className={`group flex w-full min-w-0 cursor-grab flex-col gap-1 overflow-hidden rounded-lg border px-3 py-2 text-left transition-[border-color,background-color,box-shadow] duration-150 ease-[var(--ease)] select-none active:cursor-grabbing forced-colors:border-[CanvasText] ${
          isSelected
            ? 'border-[var(--accent-border)] bg-[var(--bg-surface)] ring-1 ring-[var(--accent)]/35 forced-colors:border-[Highlight]'
            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]/85 hover:border-[var(--border-default)] hover:bg-[var(--bg-surface)]'
        } ${task.archived ? 'opacity-70' : ''} ${
          isDragging ? 'opacity-50 shadow-[var(--shadow-card-hover)] ring-1 ring-[var(--accent-border)]' : ''
        }`}
      >
        <div className="flex min-h-5 flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {typeof task.seq === 'number' && (
              <span
                data-testid={`task-seq-${task.id}`}
                className="font-mono-code tabular-nums shrink-0 text-11 text-[var(--text-muted)]"
              >
                #{task.seq}
              </span>
            )}
            {task.mergedSha && (
              <span
                title={t('board.card.mergedAtTitle', { sha: shortSha(task.mergedSha) })}
                className="font-mono-code tabular-nums inline-flex shrink-0 items-center gap-1 text-11 text-[var(--text-muted)]"
              >
                <CheckCircle2 aria-hidden="true" className="size-3 shrink-0 text-[var(--info-fg)]" />
                <span>{shortSha(task.mergedSha)}</span>
              </span>
            )}
            <TaskPrBadge task={task} testId={`task-pr-badge-${task.id}`} compact />
            {task.source === 'patrol' && (
              <Radar
                aria-label={t('board.source.patrol')}
                className="size-3 shrink-0 text-[var(--text-faint)]"
              />
            )}
            {task.archived && (
              <Archive
                aria-label={t('board.archived')}
                className="size-3 shrink-0 text-[var(--text-faint)]"
              />
            )}
          </div>
          <div className="relative ml-auto flex shrink-0 items-center justify-end gap-1">
            <span
              className={`tabular-nums whitespace-nowrap text-12 text-[var(--text-muted)] transition-opacity duration-150 ${
                actionsMenu
                  ? 'group-hover:opacity-0 group-focus-within:opacity-0 group-has-[[aria-expanded="true"]]:opacity-0 pointer-coarse:opacity-100'
                  : ''
              }`.trim()}
            >
              {formatRelativeTime(task.updatedAt, locale)}
            </span>
            {actionsMenu}
          </div>
        </div>

        <h4 className="text-12 font-medium text-[var(--text-secondary)] transition-colors group-hover:text-[var(--text-primary)]">
          <button type="button" className="focus-ring line-clamp-2 w-full cursor-pointer rounded-sm text-left [overflow-wrap:anywhere]">
            {task.title}
          </button>
        </h4>
      </div>
    );
  }

  const handleStartInlineMerge = async () => {
    if (!workspaceId) {
      onOpenMergeGate?.(task);
      return;
    }
    setMergePhase({ kind: 'checking' });
    try {
      const { preview } = await apiClient.getMergePreview(workspaceId, task.id);
      if (isPreviewEligibleForInlineMerge(preview)) {
        setMergePhase({ kind: 'confirming', preview });
      } else {
        setMergePhase({ kind: 'idle' });
        onOpenMergeGate?.(task);
      }
    } catch {
      setMergePhase({ kind: 'idle' });
      onOpenMergeGate?.(task);
    }
  };

  const handleConfirmInlineMerge = async (preview: MergePreview) => {
    if (!workspaceId) return;
    setMergePhase({ kind: 'merging', preview });
    try {
      const res = await apiClient.mergeTask(workspaceId, task.id, {
        expectedHeadSha: preview.headSha,
        strategy: preview.pendingFinalizationStrategy,
        confirmHumanApproval: true,
        cleanupWorktree: true,
      });
      if (res.result.ok) {
        setMergePhase({ kind: 'idle' });
        onInlineMerged?.(res.task, res.result.mergedSha);
      } else {
        setMergePhase({ kind: 'idle' });
        onOpenMergeGate?.(task);
      }
    } catch {
      setMergePhase({ kind: 'idle' });
      onOpenMergeGate?.(task);
    }
  };

  const showQuickDispatch = task.status === 'inbox' && Boolean(onQuickDispatch);
  const showQuickReview = task.status === 'active' && Boolean(onQuickReview);
  const showQuickAdvisor = isReview && escalated && hasAdvisorPane && Boolean(onQuickAdvisor);
  const showQuickVerdict = isReview && !showQuickAdvisor && Boolean(onQuickVerdict);
  const showQuickMerge = isReady && Boolean(onOpenMergeGate);

  const showVerdictChip =
    !escalated && Boolean(verdictSummary) && (isReview || isReady || task.reviewRound > 0);
  const showReviewRoundFallback = !escalated && !showVerdictChip && task.reviewRound > 0;
  const verifyFailed = Boolean(task.lastVerifyResult && !task.lastVerifyResult.passed);
  const showVerifiedIcon = !verifyFailed && Boolean(task.verifiedSha);

  const hasReviewOrVerdictChips = escalated || showVerdictChip || showReviewRoundFallback;
  const attachmentCount = task.attachments?.length ?? 0;
  const hasAttachments = attachmentCount > 0;
  const visibleLabels = hasReviewOrVerdictChips ? [] : task.labels.slice(0, 2);
  const showDistinctDescription =
    !trimmedConclusion &&
    Boolean(trimmedDescription) &&
    !isDuplicateTaskDescription(task.title, trimmedDescription);

  const assignedPaneLabel = assignedPane
    ? panes.filter((p) => p.role === assignedPane.role).length > 1
      ? assignedPane.name
      : getRoleShortLabel(assignedPane.role, t) || assignedPane.name.slice(0, 3)
    : null;
  const jumpButtonLabel = assignedPane ? assignedPaneLabel : t('board.card.openTerminalShort');
  const jumpButtonTitle = assignedPane
    ? `${t('board.card.assignedToTitle', { name: assignedPane.name })} · ${t('board.card.jumpPaneTitle', { name: assignedPane.name })}`
    : targetPane
      ? t('board.card.unassignedJumpPaneTitle', { name: targetPane.name })
      : '';

  const isConfirmingInlineMerge =
    showQuickMerge && (mergePhase.kind === 'confirming' || mergePhase.kind === 'merging');

  const showJumpButton =
    !isConfirmingInlineMerge &&
    shouldShowTaskJumpButton({
      taskStatus: task.status,
      escalated,
      assignedPane,
      targetPane,
      jumpButtonLabel,
      hasJumpHandler: Boolean(onJumpToPane),
      liveRuntimes,
      showQuickDispatch,
      dispatchTargetName,
      showQuickAdvisor,
    });

  const showActionFooter =
    showQuickDispatch ||
    showQuickReview ||
    showQuickAdvisor ||
    showQuickVerdict ||
    showQuickMerge ||
    showJumpButton;

  const hasPrimarySignals =
    liveRuntimes.length > 0 ||
    hasReviewOrVerdictChips ||
    verifyFailed ||
    showVerifiedIcon ||
    visibleLabels.length > 0;
  const inlineAttachmentsInFooter = hasAttachments && !hasPrimarySignals && showActionFooter;
  const showSignalRow = hasPrimarySignals || (hasAttachments && !inlineAttachmentsInFooter);

  const attachmentIndicator = hasAttachments ? (
    <span
      data-testid={`task-card-attachments-${task.id}`}
      title={t('board.attachments.cardBadgeTitle', {
        count: attachmentCount,
        names: (task.attachments ?? []).map((a) => a.name).join(', '),
      })}
      className="font-mono-code tabular-nums inline-flex shrink-0 items-center gap-0.5 text-11 text-[var(--text-faint)]"
    >
      <Paperclip className="size-3 shrink-0" aria-hidden="true" />
      <span>{attachmentCount}</span>
    </span>
  ) : null;

  const routineCtaPlacement = 'min-w-0 max-w-full';
  const quickAdvisorProps = {
    'data-testid': `task-quick-advisor-${task.id}`,
    'data-advisor-working': advisorWorking ? 'true' : 'false',
    title: advisorWorking ? t('board.card.askAdvisorWorkingTitle') : t('board.card.askAdvisorTitle'),
    onClick: (e: MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      onQuickAdvisor?.(task);
    },
  };

  return (
    <div
      draggable
      data-testid={`task-card-${task.id}`}
      data-task-status={task.status}
      style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 108px' }}
      onClick={() => onClick(task.id)}
      onDragStart={handleDragStart}
      onDragEnd={() => onDragEnd?.()}
      // 临时：Card / cardClass 没有选中态，也不能换成拖拽光标，卡片外框先保持手写（选中态仍是强调色描边）。
      // 悬停不上移（D24）；待合并的卡片照 Card 的 tone 在顶部画 ok 状态条
      className={`group relative flex w-full min-w-0 cursor-grab flex-col gap-2.5 overflow-hidden rounded-[10px] border p-3.5 text-left transition-[border-color,background-color,box-shadow] duration-150 ease-[var(--ease)] select-none active:cursor-grabbing forced-colors:border-[CanvasText] ${
        isReady ? 'inset-shadow-[0_2px_0_0_var(--ok-dot)]' : ''
      } ${
        isSelected
          ? 'border-[var(--accent-border)] bg-[var(--bg-surface)] ring-1 ring-[var(--accent)]/40 shadow-[var(--shadow-card-hover)] forced-colors:border-[Highlight]'
          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-[var(--shadow-card)] hover:border-[var(--border-default)] hover:shadow-[var(--shadow-card-hover)]'
      } ${isDragging ? 'opacity-50 shadow-[var(--shadow-card-hover)] ring-1 ring-[var(--accent-border)]' : ''}`}
    >
      {/* Zone 1: Quiet Eyebrow */}
      <div className="flex min-h-5 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {typeof task.seq === 'number' && (
            <span
              data-testid={`task-seq-${task.id}`}
              className="font-mono-code tabular-nums shrink-0 text-11 font-medium text-[var(--text-faint)]"
            >
              #{task.seq}
            </span>
          )}
          <PriorityIndicator priority={task.priority} locale={locale} t={t} />
          <TaskPrBadge task={task} testId={`task-pr-badge-${task.id}`} compact />
        </div>

        <div className="relative ml-auto flex shrink-0 items-center justify-end gap-1">
          <span
            className={`tabular-nums whitespace-nowrap text-12 text-[var(--text-faint)] transition-opacity duration-150 ${
              actionsMenu
                ? 'group-hover:opacity-0 group-focus-within:opacity-0 group-has-[[aria-expanded="true"]]:opacity-0 pointer-coarse:opacity-100'
                : ''
            }`.trim()}
          >
            {formatRelativeTime(task.updatedAt, locale)}
          </span>
          {actionsMenu}
        </div>
      </div>

      {/* Zone 2: Hero Title + Flush-Aligned Summary (tight 6px intra-group rhythm) */}
      <div className="min-w-0 space-y-1.5">
        <h4 className="text-14 font-medium text-[var(--text-primary)]">
          <button
            type="button"
            className="focus-ring block w-full cursor-pointer rounded-sm text-left [overflow-wrap:anywhere]"
          >
            {task.title}
          </button>
        </h4>

        {trimmedConclusion ? (
          <p
            data-testid="task-card-conclusion"
            className="line-clamp-2 break-words [overflow-wrap:anywhere] text-12 text-[var(--text-secondary)]"
          >
            {escalated && (
              <AlertTriangle
                aria-hidden="true"
                className="mr-1 inline-block size-3 align-[-2px] text-[var(--danger-fg)]"
              />
            )}
            {!escalated && isReady && (
              <CheckCircle2
                aria-hidden="true"
                className="mr-1 inline-block size-3 align-[-2px] text-[var(--ok-fg)]"
              />
            )}
            {trimmedConclusion}
          </p>
        ) : (
          showDistinctDescription && (
            <p
              data-testid="task-card-description"
              className="line-clamp-2 break-words [overflow-wrap:anywhere] text-12 text-[var(--text-muted)]"
            >
              {trimmedDescription}
            </p>
          )
        )}
      </div>

      {/* Zone 3: Unified Signal & Action Area (zero border-t hard rule) */}
      {(showSignalRow || showActionFooter) && (
        <div className="space-y-2 pt-0.5">
          {showSignalRow && (
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
              {liveRuntimes.length > 0 && (
                <div
                  data-testid={`task-live-runtimes-${task.id}`}
                  className="inline-flex min-w-0 flex-wrap items-center gap-1.5"
                >
                  {liveRuntimes.map((rt) => {
                    const statusMeta = PANE_STATUS_META[rt.status] ?? PANE_STATUS_META.exited;
                    const statusLabel = getPaneStatusLabel(rt.status, locale);
                    const duration =
                      rt.status === 'working' ||
                      rt.status === 'waiting_input' ||
                      rt.status === 'blocked'
                        ? formatCompactDuration(paneStatusSince[rt.paneId], effectiveNowMs)
                        : null;
                    const detail = rt.statusDetail?.trim() || '';
                    const statusText = duration ? `${statusLabel} ${duration}` : statusLabel;
                    const tooltip = detail
                      ? t('board.card.paneRuntimeDetailTitle', {
                          name: rt.name,
                          status: statusText,
                          detail,
                        })
                      : t('board.card.paneRuntimeTitle', { name: rt.name, status: statusText });
                    // 临时：PANE_STATUS_META 还没有 tone，胶囊的状态色在这里按窗格状态取；圆点仍用它的 dotClass（带运行中的呼吸动画）
                    const pillTone: BadgeTone =
                      rt.status === 'blocked' ? 'danger' : rt.status === 'waiting_input' ? 'warn' : 'neutral';

                    const pill = (
                      <Badge tone={pillTone} className="max-w-full">
                        <span className={`size-1.5 shrink-0 rounded-full ${statusMeta.dotClass}`} aria-hidden="true" />
                        <span className="max-w-20 truncate">{rt.name}</span>
                        <span aria-hidden="true" className="opacity-45">·</span>
                        <span className="whitespace-nowrap">{statusLabel}</span>
                        {duration && (
                          <span
                            data-testid={`task-pane-runtime-duration-${task.id}-${rt.paneId}`}
                            className="font-mono-code tabular-nums opacity-80"
                          >
                            {duration}
                          </span>
                        )}
                      </Badge>
                    );

                    return onJumpToPane ? (
                      <button
                        key={rt.paneId}
                        type="button"
                        data-testid={`task-pane-runtime-${task.id}-${rt.paneId}`}
                        data-pane-status={rt.status}
                        title={tooltip}
                        onClick={(e) => {
                          e.stopPropagation();
                          onJumpToPane(rt.paneId);
                        }}
                        className="focus-ring inline-flex max-w-full cursor-pointer rounded-sm"
                      >
                        {pill}
                      </button>
                    ) : (
                      <span
                        key={rt.paneId}
                        data-testid={`task-pane-runtime-${task.id}-${rt.paneId}`}
                        data-pane-status={rt.status}
                        title={tooltip}
                        className="inline-flex max-w-full"
                      >
                        {pill}
                      </span>
                    );
                  })}
                </div>
              )}

              {escalated ? (
                <Badge tone="danger">
                  <AlertTriangle aria-hidden="true" />
                  <span>
                    {t('board.card.escalatedRound', {
                      round: task.reviewRound,
                      max: task.maxReviewRounds,
                    })}
                  </span>
                </Badge>
              ) : showVerdictChip && verdictSummary ? (
                <Badge data-testid="task-card-verdicts" title={verdictSummary.tooltip} tone={verdictSummary.tone}>
                  {verdictSummary.label}
                </Badge>
              ) : (
                showReviewRoundFallback && (
                  <Badge tone="warn">
                    R{task.reviewRound}/{task.maxReviewRounds}
                  </Badge>
                )
              )}

              {verifyFailed && (
                <span
                  title={t('board.card.verifyFailedTitle')}
                  aria-label={t('board.card.verifyFailedAria')}
                  className="inline-flex shrink-0 items-center text-[var(--danger-fg)]"
                >
                  <XCircle className="size-3.5" aria-hidden="true" />
                </span>
              )}

              {showVerifiedIcon && (
                <span
                  title={t('board.card.verifiedAtTitle', { sha: shortSha(task.verifiedSha) })}
                  aria-label={t('board.card.verifiedAria')}
                  className="inline-flex shrink-0 items-center text-[var(--ok-fg)]"
                >
                  <ShieldCheck className="size-3.5" aria-hidden="true" />
                </span>
              )}

              {!inlineAttachmentsInFooter && attachmentIndicator}

              {visibleLabels.map((label) => (
                <span key={label} className="truncate text-12 text-[var(--text-faint)]">
                  #{label}
                </span>
              ))}
            </div>
          )}

          {showActionFooter && (
            <div className="flex flex-nowrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-1 items-center gap-1">
                {showQuickDispatch && (
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid={`task-quick-dispatch-${task.id}`}
                    disabled={!hasDevPane || handoffPending}
                    aria-busy={handoffPending}
                    title={
                      hasDevPane
                        ? t('board.card.dispatchTitle', { name: dispatchTargetName ?? 'Dev' })
                        : t('board.card.noDevPane')
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      onQuickDispatch?.(task);
                    }}
                    className={routineCtaPlacement}
                  >
                    <Send aria-hidden="true" />
                    <span className="truncate">
                      {handoffPending
                        ? t('board.card.handoffPending')
                        : dispatchTargetName ? t('board.card.dispatchTo', { name: dispatchTargetName }) : t('board.card.dispatch')}
                    </span>
                  </Button>
                )}

                {showQuickReview && (
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid={`task-quick-review-${task.id}`}
                    disabled={!hasReviewPane || handoffPending}
                    aria-busy={handoffPending}
                    title={
                      hasReviewPane ? t('board.card.reviewTitle') : t('board.card.noReviewPane')
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      onQuickReview?.(task);
                    }}
                    className={routineCtaPlacement}
                  >
                    <ArrowRight aria-hidden="true" />
                    <span className="truncate">{t(handoffPending ? 'board.card.handoffPending' : 'board.card.sendToReview')}</span>
                  </Button>
                )}

                {showQuickAdvisor && (
                  // 顾问空闲时，请示升级任务是这张卡上的强调操作；顾问正忙时降为 secondary。升级状态由上方的 danger 徽标表达
                  <Button
                    variant={advisorWorking ? 'secondary' : 'tinted'}
                    size="sm"
                    className={routineCtaPlacement}
                    {...quickAdvisorProps}
                  >
                    <Compass aria-hidden="true" />
                    <span className="truncate">{t('board.card.askAdvisor')}</span>
                  </Button>
                )}

                {showQuickVerdict && (
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid={`task-quick-verdict-${task.id}`}
                    title={t('board.card.recordVerdictTitle')}
                    onClick={(e) => {
                      e.stopPropagation();
                      onQuickVerdict?.(task);
                    }}
                    className={routineCtaPlacement}
                  >
                    <ClipboardCheck aria-hidden="true" />
                    <span className="truncate">{t('board.card.recordVerdict')}</span>
                  </Button>
                )}

                {showQuickMerge &&
                  (mergePhase.kind === 'confirming' || mergePhase.kind === 'merging' ? (
                    <div className="flex w-full min-w-0 flex-wrap items-center gap-1">
                      <Button
                        variant="tinted"
                        size="sm"
                        data-testid={`task-confirm-merge-${task.id}`}
                        disabled={mergePhase.kind === 'merging'}
                        title={mergePhase.preview.recommendedCommitMessage || undefined}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleConfirmInlineMerge(mergePhase.preview);
                        }}
                        className="max-w-full"
                      >
                        {mergePhase.kind === 'merging' ? (
                          <Loader2 className="animate-spin" aria-hidden="true" />
                        ) : (
                          <Check aria-hidden="true" />
                        )}
                        <span className="tabular-nums whitespace-nowrap">
                          {mergePhase.kind === 'merging'
                            ? t('board.card.mergeMerging')
                            : t('board.card.mergeConfirm', {
                                sha: shortSha(mergePhase.preview.headSha),
                              })}
                        </span>
                      </Button>
                      <Tooltip content={t('common.cancel')}>
                        <Button
                          variant="secondary"
                          size="sm"
                          iconOnly
                          data-testid={`task-cancel-merge-${task.id}`}
                          disabled={mergePhase.kind === 'merging'}
                          aria-label={t('common.cancel')}
                          onClick={(e) => {
                            e.stopPropagation();
                            setMergePhase({ kind: 'idle' });
                          }}
                        >
                          <X aria-hidden="true" />
                        </Button>
                      </Tooltip>
                    </div>
                  ) : (
                    // 待合并卡片的主操作，用 tinted；确认阶段换成上面的「确认合并」，同一时刻只有一个
                    <Button
                      variant="tinted"
                      size="sm"
                      data-testid={`task-quick-merge-${task.id}`}
                      disabled={mergePhase.kind === 'checking'}
                      title={t('board.card.mergeGate')}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleStartInlineMerge();
                      }}
                      className={routineCtaPlacement}
                    >
                      {mergePhase.kind === 'checking' ? (
                        <Loader2 className="animate-spin" aria-hidden="true" />
                      ) : (
                        <GitMerge aria-hidden="true" />
                      )}
                      <span className="truncate">
                        {mergePhase.kind === 'checking'
                          ? t('board.card.mergeChecking')
                          : t('board.card.mergeMain', { branch: defaultBranch })}
                      </span>
                    </Button>
                  ))}
              </div>

              {!isConfirmingInlineMerge && (inlineAttachmentsInFooter || showJumpButton) && (
                <div className="ml-auto flex shrink-0 items-center gap-2">
                  {inlineAttachmentsInFooter && attachmentIndicator}
                  {showJumpButton && targetPane && jumpButtonLabel && onJumpToPane && (
                    <Button
                      variant="secondary"
                      size="sm"
                      data-testid={`task-jump-pane-${task.id}`}
                      data-assigned={assignedPane ? 'true' : 'false'}
                      title={jumpButtonTitle}
                      onClick={(e) => {
                        e.stopPropagation();
                        onJumpToPane(targetPane.id);
                      }}
                    >
                      <span>{jumpButtonLabel}</span>
                      <ArrowUpRight aria-hidden="true" />
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
