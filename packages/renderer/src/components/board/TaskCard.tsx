import { memo, useState, type DragEvent } from 'react';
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
  GitPullRequest,
  Loader2,
  MessageSquareWarning,
  Paperclip,
  Radar,
  Send,
  ShieldCheck,
  X,
  XCircle,
} from 'lucide-react';
import {
  DEFAULT_REVIEW_MODE,
  getTaskExternalPr,
  isExternalPrTask,
  orderId,
  isWithdrawn,
  preferredPaneForRole,
  resolveEffectiveReviewMode,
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
import { canReceiveTaskPrompt, deliveryProblem, deliveryLabel, deliveryNeedsAttention, isPendingAssignment, isPendingDelivery, type Delivery } from '../../utils/deliveries';
import { pendingRequirements } from '../../utils/taskFeedback';
import { isTaskEscalated } from '../../utils/briefing';
import {
  formatCompactDuration,
  formatRelativeTime,
  getPaneStatusLabel,
  getPriorityLabel,
  PANE_STATUS_META,
  shortSha,
} from '../../utils/format';
import { TaskActionsMenu, type TaskActions } from './TaskActionsMenu';
import { TaskPrBadge } from './TaskPrBadge';

interface TaskCardProps {
  task: Task;
  hasDraft?: boolean;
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
  delivery?: Delivery;
  hasDevPane: boolean;
  dispatchTargetName?: string;
  dispatchTargetId?: string;
  hasReviewPane: boolean;
  hasAdvisorPane?: boolean;
  onClick: (taskId?: string, action?: 'feedback') => void;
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
  task: Pick<Task, 'assignedPaneId' | 'status' | 'metadata'>,
  panes: readonly PaneConfig[],
): PaneConfig | null {
  if (panes.length === 0) return null;
  const externalPr = isExternalPrTask(task);
  if (task.assignedPaneId) {
    const direct = panes.find((p) => p.id === task.assignedPaneId);
    if (direct && (!externalPr || direct.role === 'review' || direct.role === 'advisor')) return direct;
  }

  if (orderId(task)) return null;
  const findRole = (role: PaneRole) => preferredPaneForRole(panes, role) ?? null;
  if (externalPr) return findRole('advisor') ?? findRole('review');

  switch (task.status) {
    case 'inbox':
      return panes.find(p => p.role === 'advisor' && canReceiveTaskPrompt(p))
        ?? panes.find(p => p.role === 'dev' && canReceiveTaskPrompt(p))
        ?? findRole('advisor') ?? findRole('dev') ?? panes[0] ?? null;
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
  dispatchTargetId?: string;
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
    dispatchTargetId,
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
  if (showQuickDispatch && (dispatchTargetId
    ? targetPane.id === dispatchTargetId
    : dispatchTargetName && targetPane.name === dispatchTargetName)) {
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

  if (priority === 'urgent') {
    return (
      <span
        data-testid="task-priority-urgent"
        title={priorityTitle}
        className="inline-flex shrink-0 items-center gap-0.5 rounded-sm bg-rose-500/12 px-1.5 py-0.5 text-[0.625rem] font-medium leading-none text-rose-700 ring-1 ring-inset ring-rose-500/20 dark:bg-rose-400/14 dark:text-rose-300 dark:ring-rose-400/22"
      >
        <AlertCircle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
        <span>{priorityLabel}</span>
      </span>
    );
  }

  if (priority === 'high') {
    return (
      <span
        data-testid="task-priority-high"
        title={priorityTitle}
        className="inline-flex shrink-0 items-center gap-1 text-[0.65625rem] font-medium leading-none text-amber-700 dark:text-amber-400"
      >
        <span className="h-2.5 w-[2px] rounded-full bg-amber-500/90 dark:bg-amber-400/90" aria-hidden="true" />
        <span>{priorityLabel}</span>
      </span>
    );
  }

  return (
    <span
      data-testid="task-priority-low"
      title={priorityTitle}
      aria-label={priorityTitle}
      className="inline-flex shrink-0 items-center gap-0.5 text-[0.625rem] leading-none text-[var(--text-faint)]"
    >
      <ArrowDown className="h-2.5 w-2.5 shrink-0 opacity-75" aria-hidden="true" />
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
  currentHeadSha?: string;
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
  toneClass: string;
} {
  const currentHead = normalizeVerdictSha(options?.currentHeadSha);
  const currentVotes = currentHead ? verdicts.filter((v) => normalizeVerdictSha(v.headSha) === currentHead) : verdicts;
  const latestRound = currentVotes.reduce((max, v) => Math.max(max, v.round), 0);
  const sameRound = currentVotes.filter((v) => v.round === latestRound);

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
  if ((options?.taskStatus === 'review' && hasNewerReviewRound) || (currentHead && !currentVotes.length)) {
    const displayRound = hasNewerReviewRound ? requestedRound : latestRound;
    const expectedSeats = isMultiReview ? reviewPanes.length : 1;
    const tooltipLines = reviewPanes.map(
      (pending) => `R${displayRound} ${pending.name}: ${t('board.verdict.decision.pending')}`,
    );
    return {
      label: t('board.card.verdictPending', { approved: 0, total: expectedSeats }),
      tooltip: tooltipLines.join('\n'),
      toneClass:
        'bg-sky-500/[0.10] text-sky-700 ring-1 ring-inset ring-sky-500/18 dark:bg-sky-400/[0.10] dark:text-sky-300 dark:ring-sky-400/20',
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

    const toneClass =
      escalatedCount > 0
        ? 'bg-rose-500/[0.10] text-rose-700 ring-1 ring-inset ring-rose-500/20 dark:bg-rose-400/[0.11] dark:text-rose-300 dark:ring-rose-400/22'
        : changesCount > 0
          ? 'bg-amber-500/[0.08] text-amber-800 ring-1 ring-inset ring-amber-500/20 dark:bg-amber-400/[0.09] dark:text-amber-300 dark:ring-amber-400/20'
          : 'bg-emerald-500/[0.10] text-emerald-700 ring-1 ring-inset ring-emerald-500/18 dark:bg-emerald-400/[0.10] dark:text-emerald-300 dark:ring-emerald-400/20';

    return { label, tooltip: tooltipLines.join('\n'), toneClass };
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
  let toneClass: string;
  if (advisorApproved) {
    label = seatApprovedCount > 0 ? `✓ ${seatApprovedCount}/${expectedSeats}` : '✓';
    toneClass =
      'bg-emerald-500/[0.10] text-emerald-700 ring-1 ring-inset ring-emerald-500/18 dark:bg-emerald-400/[0.10] dark:text-emerald-300 dark:ring-emerald-400/20';
  } else if (totalEscalated > 0) {
    const parts: string[] = [];
    if (seatApprovedCount > 0) parts.push(`${seatApprovedCount}✓`);
    if (totalChanges > 0) parts.push(`${totalChanges}✗`);
    parts.push(`${totalEscalated}!`);
    label = parts.join(' ');
    toneClass =
      'bg-rose-500/[0.10] text-rose-700 ring-1 ring-inset ring-rose-500/20 dark:bg-rose-400/[0.11] dark:text-rose-300 dark:ring-rose-400/22';
  } else if (totalChanges > 0) {
    label = seatApprovedCount > 0 ? `${seatApprovedCount}✓ ${totalChanges}✗` : `${totalChanges}✗`;
    toneClass =
      'bg-amber-500/[0.08] text-amber-800 ring-1 ring-inset ring-amber-500/20 dark:bg-amber-400/[0.09] dark:text-amber-300 dark:ring-amber-400/20';
  } else if (seatApprovedCount < expectedSeats) {
    label = t('board.card.verdictPending', {
      approved: seatApprovedCount,
      total: expectedSeats,
    });
    toneClass =
      'bg-sky-500/[0.10] text-sky-700 ring-1 ring-inset ring-sky-500/18 dark:bg-sky-400/[0.10] dark:text-sky-300 dark:ring-sky-400/20';
  } else {
    label = `✓ ${seatApprovedCount}/${expectedSeats}`;
    toneClass =
      'bg-emerald-500/[0.10] text-emerald-700 ring-1 ring-inset ring-emerald-500/18 dark:bg-emerald-400/[0.10] dark:text-emerald-300 dark:ring-emerald-400/20';
  }

  return { label, tooltip: tooltipLines.join('\n'), toneClass };
}

export const TaskCard = memo(function TaskCard({
  task,
  hasDraft = false,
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
  delivery,
  hasDevPane,
  dispatchTargetName,
  dispatchTargetId,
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
  const externalPr = getTaskExternalPr(task);
  const order = orderId(task);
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
  const requirements = pendingRequirements(task);
  const firstRequirement = requirements[0];
  const isReady = task.status === 'ready' && !task.mergedSha && !firstRequirement &&
    (!order || Boolean(task.currentHeadSha && task.currentHeadSha === task.verifiedSha && task.currentHeadSha === task.reviewedSha));
  const isReview = task.status === 'review';
  const isDone = task.status === 'done' || task.archived;
  const trimmedConclusion = task.conclusion?.trim() || '';
  const trimmedDescription = task.description?.trim() || '';
  const hasVerdicts = Boolean(task.reviewVerdicts && task.reviewVerdicts.length > 0);
  const currentHeadSha = externalPr?.headSha ?? task.currentHeadSha ?? task.lastReviewVerdict?.headSha ?? task.reviewedSha;
  const effectiveReviewMode = resolveEffectiveReviewMode(reviewMode, task, currentHeadSha);
  const verdictSummary = hasVerdicts
    ? summarizeLatestRoundVerdicts(task.reviewVerdicts!, panes, t, effectiveReviewMode, {
        taskStatus: task.status,
        activeReviewRequestRound,
        currentHeadSha,
      })
    : null;

  const handleDragStart = (e: DragEvent<HTMLDivElement>) => {
    if (order) { e.preventDefault(); return; }
    e.dataTransfer.setData('text/plain', task.id);
    e.dataTransfer.effectAllowed = 'move';
    onDragStart?.(task.id);
  };

  // Compact 2-row resolved variant for Done & Archived section
  if (isDone) {
    return (
      <div
        draggable={!order}
        data-testid={`task-card-${task.id}`}
        data-task-status={task.status}
        style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 56px' }}
        onClick={() => onClick(task.id)}
        onDragStart={handleDragStart}
        onDragEnd={() => onDragEnd?.()}
        className={`group flex w-full min-w-0 ${order ? 'cursor-pointer' : 'cursor-grab active:cursor-grabbing'} flex-col gap-1 overflow-hidden rounded-lg border px-3 py-2 text-left transition-[border-color,background-color,box-shadow] duration-150 select-none forced-colors:border-[CanvasText] ${
          isSelected
            ? 'border-[var(--accent-border)] bg-[var(--bg-surface)] ring-1 ring-[var(--accent)]/35 forced-colors:border-[Highlight]'
            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]/85 hover:border-[var(--border-default)] hover:bg-[var(--bg-surface)]'
        } ${task.archived ? 'opacity-70' : ''} ${
          isDragging ? 'opacity-50 shadow-lg ring-1 ring-[var(--accent-border)]' : ''
        }`}
      >
        <div className="flex min-h-5 flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {typeof task.seq === 'number' && (
              <span
                data-testid={`task-seq-${task.id}`}
                className="font-mono-code tabular-nums shrink-0 text-[0.65625rem] text-[var(--text-muted)]"
              >
                #{task.seq}
              </span>
            )}
            {task.mergedSha && (
              <span
                title={t('board.card.mergedAtTitle', { sha: shortSha(task.mergedSha) })}
                className="font-mono-code tabular-nums inline-flex shrink-0 items-center gap-1 text-[0.625rem] text-[var(--text-muted)]"
              >
                <CheckCircle2 className="h-3 w-3 shrink-0 text-sky-500/80" />
                <span>{shortSha(task.mergedSha)}</span>
              </span>
            )}
            {order && <span title={order} className="max-w-[9rem] truncate text-[0.6875rem] text-[var(--accent-fg)]">{t('order.badge')}</span>}
            <TaskPrBadge task={task} testId={`task-pr-badge-${task.id}`} compact />
            {task.source === 'patrol' && (
              <Radar
                aria-label={t('board.source.patrol')}
                className="h-2.5 w-2.5 shrink-0 text-[var(--text-faint)]"
              />
            )}
            {task.archived && (
              <Archive
                aria-label={t('board.archived')}
                className="h-2.5 w-2.5 shrink-0 text-[var(--text-faint)]"
              />
            )}
          </div>
          <div className="relative ml-auto flex shrink-0 items-center justify-end gap-1">
            <span
              className={`tabular-nums whitespace-nowrap text-[0.625rem] text-[var(--text-muted)] transition-opacity duration-150 motion-reduce:transition-none ${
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

        <h4 className="text-xs font-medium leading-[1.45] text-[var(--text-secondary)] transition-colors group-hover:text-[var(--text-primary)]">
          <button type="button" className="line-clamp-2 w-full cursor-pointer rounded-sm text-left [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-[var(--accent-fg)] forced-colors:focus-visible:outline-[Highlight]">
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
        expectedTargetBranch: preview.targetBranch,
        expectedTargetSha: preview.targetSha,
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

  const deliveryPane = delivery && panes.find(p => p.id === delivery.toPaneId);
  const deliveryStatus = delivery && paneRuntimes.find(p => p.paneId === delivery.toPaneId)?.status;
  const awaitingDispatch = delivery && isPendingAssignment(delivery);
  const showQuickDispatch = !order && !awaitingDispatch && !externalPr && task.status === 'inbox' && Boolean(onQuickDispatch);
  const showQuickReview = !order && !awaitingDispatch && delivery?.kind !== 'assign' && !externalPr &&
    task.status === 'active' && Boolean(onQuickReview);
  const manualAction = (showQuickDispatch && !hasDevPane && panes.some(p =>
    (p.role === 'dev' || p.role === 'advisor') && !canReceiveTaskPrompt(p))) ||
    (showQuickReview && panes.some(p => p.role === 'review' && !canReceiveTaskPrompt(p)));
  const showQuickAdvisor = !order && !externalPr && isReview && escalated && hasAdvisorPane && Boolean(onQuickAdvisor);
  const showQuickVerdict = !order && !firstRequirement && !externalPr && isReview && !showQuickAdvisor && Boolean(onQuickVerdict);
  const showQuickMerge = !order && !externalPr && isReady && Boolean(onOpenMergeGate);

  const showVerdictChip =
    !escalated && Boolean(verdictSummary) && (isReview || isReady || task.reviewRound > 0);
  const showReviewRoundFallback = !escalated && !showVerdictChip && task.reviewRound > 0;
  const verifyFailed = Boolean(task.lastVerifyResult && !task.lastVerifyResult.passed &&
    (!currentHeadSha || task.lastVerifyResult.headSha === currentHeadSha));
  const showVerifiedIcon = !verifyFailed && Boolean(task.verifiedSha && (!currentHeadSha || task.verifiedSha === currentHeadSha));

  const hasReviewOrVerdictChips = escalated || showVerdictChip || showReviewRoundFallback;
  const attachmentCount = task.attachments?.length ?? 0;
  const hasAttachments = attachmentCount > 0;
  const visibleLabels = hasReviewOrVerdictChips ? [] : task.labels.slice(0, 2);
  const showDistinctDescription =
    !order && !trimmedConclusion &&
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
    !isConfirmingInlineMerge && !delivery &&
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
      dispatchTargetId,
      showQuickAdvisor,
    });

  const showActionFooter =
    Boolean(delivery) ||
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
    Boolean(task.verifiedSha) ||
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
      className="font-mono-code tabular-nums inline-flex shrink-0 items-center gap-0.5 text-[0.65625rem] text-[var(--text-faint)]"
    >
      <Paperclip className="h-2.5 w-2.5 shrink-0 opacity-80" aria-hidden="true" />
      <span>{attachmentCount}</span>
    </span>
  ) : null;

  const routineGhostCtaClass =
    'focus-ring inline-flex min-h-6 min-w-0 max-w-full -ml-1.5 cursor-pointer items-center gap-1.5 rounded-md border border-transparent bg-transparent px-1.5 text-left text-[0.71875rem] font-medium text-[var(--text-muted)] transition-[color,background-color,border-color] duration-150 group-hover:border-[var(--border-subtle)] group-hover:bg-[var(--bg-elevated)]/65 group-hover:text-[var(--text-primary)] group-focus-within:border-[var(--border-subtle)] group-focus-within:bg-[var(--bg-elevated)]/65 group-focus-within:text-[var(--text-primary)] hover:!border-[var(--border-default)] hover:!bg-[var(--bg-hover)]/85 hover:!text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45 pointer-coarse:ml-0 pointer-coarse:min-h-9 pointer-coarse:border-[var(--border-subtle)] pointer-coarse:bg-[var(--bg-elevated)]/60 pointer-coarse:px-2.5 pointer-coarse:text-[var(--text-primary)] forced-colors:border-[ButtonText]';

  return (
    <div
      draggable={!order}
      data-testid={`task-card-${task.id}`}
      data-task-status={task.status}
      style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 108px' }}
      onClick={() => onClick(task.id)}
      onDragStart={handleDragStart}
      onDragEnd={() => onDragEnd?.()}
      className={`group relative flex w-full min-w-0 ${order ? 'cursor-pointer' : 'cursor-grab active:cursor-grabbing'} flex-col gap-2.5 overflow-hidden rounded-[10px] border p-3.5 text-left transition-[border-color,background-color,box-shadow,translate,transform] duration-150 ease-out select-none hover:-translate-y-[1px] motion-reduce:hover:translate-y-0 forced-colors:border-[CanvasText] ${
        isSelected
          ? 'border-[var(--accent-border)] bg-[var(--bg-surface)] ring-1 ring-[var(--accent)]/40 shadow-[var(--shadow-card-hover)] forced-colors:border-[Highlight]'
          : isReady
            ? 'border-emerald-500/28 bg-[var(--bg-surface)] shadow-[inset_0_2px_0_0_rgb(16_185_129/0.48),var(--shadow-card)] hover:border-emerald-500/45 hover:shadow-[inset_0_2px_0_0_rgb(16_185_129/0.68),var(--shadow-card-hover)]'
            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-[var(--shadow-card)] hover:border-[var(--border-default)] hover:shadow-[var(--shadow-card-hover)]'
      } ${isDragging ? 'opacity-50 shadow-lg ring-1 ring-[var(--accent-border)]' : ''}`}
    >
      {/* Zone 1: Quiet Eyebrow */}
      <div className="flex min-h-5 flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {typeof task.seq === 'number' && (
            <span
              data-testid={`task-seq-${task.id}`}
              className="font-mono-code tabular-nums shrink-0 text-[0.6875rem] font-medium text-[var(--text-faint)]"
            >
              #{task.seq}
            </span>
          )}
          <PriorityIndicator priority={task.priority} locale={locale} t={t} />
          {hasDraft && !task.mergedSha && (
            <button type="button" data-testid={`task-draft-${task.id}`}
              aria-label={t('board.detailDraft.label', { title: task.title })}
              onClick={event => { event.stopPropagation(); onClick(task.id); }}
              className="focus-ring rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[0.6875rem] font-medium text-[var(--accent-fg)] hover:underline">
              {t('board.draft.short')}
            </button>
          )}
          {order && <span data-testid={'task-order-' + task.id} title={order}
            className="max-w-[11rem] truncate text-[0.6875rem] text-[var(--accent-fg)]">
            {t('order.badge')} · {order}
          </span>}
          {externalPr ? (
            <span className="inline-flex min-w-0 items-center gap-1 text-[0.625rem] text-[var(--text-muted)]">
              <GitPullRequest className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{externalPr.repo}#{externalPr.number}</span>
            </span>
          ) : <TaskPrBadge task={task} testId={`task-pr-badge-${task.id}`} compact />}
        </div>

        <div className="relative ml-auto flex shrink-0 items-center justify-end gap-1">
          <span
            className={`tabular-nums whitespace-nowrap text-[0.65625rem] text-[var(--text-faint)] transition-opacity duration-150 motion-reduce:transition-none ${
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
        <h4 className="text-[0.875rem] font-medium leading-[1.5] text-[var(--text-primary)]">
          <button
            type="button"
            className="block w-full cursor-pointer rounded-sm text-left [overflow-wrap:anywhere] transition-colors group-hover:text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent-fg)] forced-colors:focus-visible:outline-[Highlight]"
          >
            {task.title}
          </button>
        </h4>

        {firstRequirement ? (
          <button
            type="button"
            data-testid={`task-requirements-${task.id}`}
            onClick={(event) => {
              event.stopPropagation();
              onClick(task.id, 'feedback');
            }}
            className="focus-ring group/feedback block w-full cursor-pointer rounded-md border-l-2 border-amber-500/60 bg-amber-500/[0.065] px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-amber-500/12"
          >
            <span className="flex items-center gap-1 text-[0.6875rem] font-medium text-amber-800 dark:text-amber-300">
              <MessageSquareWarning className="size-3 shrink-0" aria-hidden="true" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{t('board.feedback.pendingCount', { count: requirements.length })}</span>
              <ArrowRight className="ml-auto size-3 shrink-0 transition-transform motion-safe:group-hover/feedback:translate-x-0.5" aria-hidden="true" />
            </span>
            <span className="mt-1 line-clamp-2 leading-relaxed text-[var(--text-secondary)] [overflow-wrap:anywhere]">
              {firstRequirement.text}
            </span>
          </button>
        ) : trimmedConclusion ? (
          <p
            data-testid="task-card-conclusion"
            className="line-clamp-2 break-words [overflow-wrap:anywhere] text-[0.75rem] leading-[1.6] text-[var(--text-secondary)]"
          >
            {escalated && (
              <AlertTriangle
                aria-hidden="true"
                className="mr-1 inline-block h-3 w-3 align-[-2px] text-rose-500/75 dark:text-rose-400/75"
              />
            )}
            {!escalated && isReady && (
              <CheckCircle2
                aria-hidden="true"
                className="mr-1 inline-block h-3 w-3 align-[-2px] text-emerald-600 dark:text-emerald-400"
              />
            )}
            {trimmedConclusion}
          </p>
        ) : (
          showDistinctDescription && (
            <p
              data-testid="task-card-description"
              className="line-clamp-2 break-words [overflow-wrap:anywhere] text-[0.75rem] leading-[1.6] text-[var(--text-muted)]"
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
                    const pillToneClass =
                      rt.status === 'blocked'
                        ? 'bg-rose-500/[0.09] text-rose-700/90 ring-1 ring-inset ring-rose-500/20 dark:bg-rose-400/[0.09] dark:text-rose-300/90 dark:ring-rose-400/20'
                        : rt.status === 'waiting_input'
                          ? 'bg-amber-500/[0.08] text-amber-800/90 ring-1 ring-inset ring-amber-500/18 dark:bg-amber-400/[0.08] dark:text-amber-300/90 dark:ring-amber-400/18'
                          : rt.status === 'exited'
                            ? 'bg-[var(--bg-elevated)]/55 text-[var(--text-muted)] ring-1 ring-inset ring-[var(--border-subtle)]'
                            : 'bg-[var(--bg-elevated)]/70 text-[var(--text-secondary)] ring-1 ring-inset ring-[var(--border-subtle)] hover:bg-[var(--bg-hover)]/80 hover:text-[var(--text-primary)]';

                    const content = (
                      <>
                        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusMeta.dotClass}`} aria-hidden="true" />
                        <span className="max-w-20 truncate font-medium">{rt.name}</span>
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
                      </>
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
                        className={`focus-ring inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[0.65625rem] leading-tight transition hover:brightness-95 dark:hover:brightness-110 forced-colors:border forced-colors:border-[ButtonText] ${pillToneClass}`}
                      >
                        {content}
                      </button>
                    ) : (
                      <span
                        key={rt.paneId}
                        data-testid={`task-pane-runtime-${task.id}-${rt.paneId}`}
                        data-pane-status={rt.status}
                        title={tooltip}
                        className={`inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-[0.65625rem] leading-tight ${pillToneClass}`}
                      >
                        {content}
                      </span>
                    );
                  })}
                </div>
              )}

              {escalated ? (
                <span className="font-mono-code tabular-nums inline-flex shrink-0 items-center gap-1 rounded-md bg-rose-500/[0.08] px-1.5 py-0.5 text-[0.65625rem] font-medium text-rose-700/90 ring-1 ring-inset ring-rose-500/18 dark:bg-rose-400/[0.09] dark:text-rose-300/90 dark:ring-rose-400/18">
                  <AlertTriangle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                  <span>
                    {t('board.card.escalatedRound', {
                      round: task.reviewRound,
                      max: task.maxReviewRounds,
                    })}
                  </span>
                </span>
              ) : showVerdictChip && verdictSummary ? (
                <span
                  data-testid="task-card-verdicts"
                  title={verdictSummary.tooltip}
                  className={`font-mono-code tabular-nums inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[0.65625rem] font-medium leading-tight ${verdictSummary.toneClass}`}
                >
                  {verdictSummary.label}
                </span>
              ) : (
                showReviewRoundFallback && (
                  <span className="font-mono-code tabular-nums inline-flex shrink-0 items-center rounded-md bg-amber-500/[0.08] px-1.5 py-0.5 text-[0.65625rem] font-medium leading-tight text-amber-800 ring-1 ring-inset ring-amber-500/20 dark:bg-amber-400/[0.09] dark:text-amber-300 dark:ring-amber-400/20">
                    R{task.reviewRound}/{task.maxReviewRounds}
                  </span>
                )
              )}

              {verifyFailed && (
                <span
                  title={t('board.card.verifyFailedTitle')}
                  aria-label={t('board.card.verifyFailedAria')}
                  className="inline-flex shrink-0 items-center text-rose-600 dark:text-rose-400"
                >
                  <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                </span>
              )}

          {task.verifiedSha && !showVerifiedIcon && (
            <span className="text-xs text-[var(--text-muted)]" title={t('board.card.pastVerify', { sha: task.verifiedSha })}>
              {t('board.card.pastVerify', { sha: shortSha(task.verifiedSha) })}
            </span>
          )}
              {showVerifiedIcon && (
                <span
                  title={t('board.card.verifiedAtTitle', { sha: shortSha(task.verifiedSha) })}
                  aria-label={t('board.card.verifiedAria')}
                  className="inline-flex shrink-0 items-center text-emerald-600 dark:text-emerald-400"
                >
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                </span>
              )}

              {!inlineAttachmentsInFooter && attachmentIndicator}

              {visibleLabels.map((label) => (
                <span key={label} className="truncate text-[0.65625rem] text-[var(--text-faint)]">
                  #{label}
                </span>
              ))}
            </div>
          )}

          {showActionFooter && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {delivery && (
                <button type="button" data-testid={`task-delivery-${task.id}`}
                  title={isWithdrawn(delivery) ? t('queue.withdrawn') : deliveryProblem(delivery, locale)}
                  onClick={event => {
                    event.stopPropagation();
                    if (deliveryPane && isPendingDelivery(delivery) && onJumpToPane) onJumpToPane(deliveryPane.id);
                    else onClick(task.id);
                  }}
                  className={`focus-ring inline-flex min-h-6 min-w-0 max-w-full items-center gap-1 rounded-sm text-left text-[0.6875rem] font-medium hover:underline pointer-coarse:min-h-9 ${deliveryNeedsAttention(delivery, deliveryStatus)
                    ? 'text-amber-800 dark:text-amber-300' : 'text-[var(--text-secondary)]'}`}>
                  <Send className="size-3 shrink-0" aria-hidden="true" />
                  <span className="[overflow-wrap:anywhere]">
                    {deliveryPane?.name ?? delivery.toPaneId} · {deliveryLabel(delivery, deliveryStatus, locale)}
                  </span>
                  <ArrowUpRight className="size-3 shrink-0" aria-hidden="true" />
                </button>
              )}
              <div className="flex min-w-0 max-w-full grow items-center gap-1 empty:hidden">
                {manualAction && (
                  <button type="button" data-testid={`task-manual-${task.id}`}
                    onClick={e => { e.stopPropagation(); onClick(task.id); }} className={routineGhostCtaClass}>
                    <ClipboardCheck className="size-3 shrink-0 text-[var(--accent-fg)]" aria-hidden />
                    <span>{t('board.delivery.manual')}</span>
                  </button>
                )}
                {showQuickDispatch && !manualAction && (
                  <button
                    type="button"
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
                    className={routineGhostCtaClass}
                  >
                    <Send className="h-3 w-3 shrink-0 text-[var(--accent-fg)]/85" aria-hidden="true" />
                    <span className="truncate">
                      {handoffPending
                        ? t('board.card.handoffPending')
                        : dispatchTargetName ? t('board.card.dispatchTo', { name: dispatchTargetName }) : t('board.card.dispatch')}
                    </span>
                  </button>
                )}

                {showQuickReview && !manualAction && (
                  <button
                    type="button"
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
                    className={routineGhostCtaClass}
                  >
                    <ArrowRight className="h-3 w-3 shrink-0 text-amber-600/85 dark:text-amber-400/85" aria-hidden="true" />
                    <span>{t(handoffPending ? 'board.card.handoffPending' : 'board.card.sendToReview')}</span>
                  </button>
                )}

                {showQuickAdvisor && (
                  <button
                    type="button"
                    data-testid={`task-quick-advisor-${task.id}`}
                    data-advisor-working={advisorWorking ? 'true' : 'false'}
                    title={
                      advisorWorking
                        ? t('board.card.askAdvisorWorkingTitle')
                        : t('board.card.askAdvisorTitle')
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      onQuickAdvisor?.(task);
                    }}
                    className={
                      advisorWorking
                        ? routineGhostCtaClass
                        : 'focus-ring inline-flex h-6.5 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-rose-500/25 pointer-coarse:min-h-9 bg-rose-500/[0.08] px-2.5 text-left text-[0.71875rem] font-medium text-rose-700 transition-[background-color,border-color,color] hover:border-rose-500/40 hover:bg-rose-500/[0.14] dark:border-rose-400/25 dark:bg-rose-400/[0.09] dark:text-rose-300 dark:hover:bg-rose-400/[0.16] forced-colors:border-[ButtonText]'
                    }
                  >
                    <Compass
                      className={`h-3 w-3 shrink-0 ${
                        advisorWorking ? 'text-[var(--text-muted)]' : ''
                      }`}
                      aria-hidden="true"
                    />
                    <span className="truncate">{t('board.card.askAdvisor')}</span>
                  </button>
                )}

                {showQuickVerdict && (
                  <button
                    type="button"
                    data-testid={`task-quick-verdict-${task.id}`}
                    title={t('board.card.recordVerdictTitle')}
                    onClick={(e) => {
                      e.stopPropagation();
                      onQuickVerdict?.(task);
                    }}
                    className={routineGhostCtaClass}
                  >
                    <ClipboardCheck className="h-3 w-3 shrink-0 text-amber-600/85 dark:text-amber-400/85" aria-hidden="true" />
                    <span>{t('board.card.recordVerdict')}</span>
                  </button>
                )}

                {showQuickMerge &&
                  (mergePhase.kind === 'confirming' || mergePhase.kind === 'merging' ? (
                    <div className="flex w-full min-w-0 flex-wrap items-center gap-1">
                      <button
                        type="button"
                        data-testid={`task-confirm-merge-${task.id}`}
                        disabled={mergePhase.kind === 'merging'}
                        title={mergePhase.preview.recommendedCommitMessage || undefined}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleConfirmInlineMerge(mergePhase.preview);
                        }}
                        className="focus-ring pointer-coarse:min-h-9 pointer-coarse:min-w-9 inline-flex min-h-6.5 max-w-full cursor-pointer items-center gap-1 rounded-md bg-[var(--accent)] px-2 py-0.5 text-left text-[0.6875rem] font-medium text-white shadow-[var(--shadow-accent-btn)] transition hover:brightness-110 disabled:opacity-60 forced-colors:border forced-colors:border-[ButtonText]"
                      >
                        {mergePhase.kind === 'merging' ? (
                          <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin" aria-hidden="true" />
                        ) : (
                          <Check className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                        )}
                        <span className="tabular-nums">
                          {mergePhase.kind === 'merging'
                            ? t('board.card.mergeMerging')
                            : t('board.card.mergeConfirm', {
                                sha: shortSha(mergePhase.preview.headSha),
                              })}
                        </span>
                      </button>
                      <button
                        type="button"
                        data-testid={`task-cancel-merge-${task.id}`}
                        disabled={mergePhase.kind === 'merging'}
                        title={t('common.cancel')}
                        aria-label={t('common.cancel')}
                        onClick={(e) => {
                          e.stopPropagation();
                          setMergePhase({ kind: 'idle' });
                        }}
                        className="focus-ring pointer-coarse:min-h-9 pointer-coarse:min-w-9 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md border border-[var(--border-subtle)] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      data-testid={`task-quick-merge-${task.id}`}
                      disabled={mergePhase.kind === 'checking'}
                      title={t('board.card.mergeGate')}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleStartInlineMerge();
                      }}
                      className="focus-ring pointer-coarse:min-h-9 pointer-coarse:min-w-9 inline-flex h-6.5 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-emerald-500/35 bg-emerald-500/12 px-2.5 text-left text-[0.71875rem] font-medium text-emerald-700 transition-[background-color,border-color,color] hover:border-emerald-500/50 hover:bg-emerald-500/20 disabled:opacity-60 dark:border-emerald-400/30 dark:bg-emerald-400/12 dark:text-emerald-300 dark:hover:bg-emerald-400/20 forced-colors:border-[ButtonText]"
                    >
                      {mergePhase.kind === 'checking' ? (
                        <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />
                      ) : (
                        <GitMerge className="h-3 w-3 shrink-0" aria-hidden="true" />
                      )}
                      <span className="truncate">
                        {mergePhase.kind === 'checking'
                          ? t('board.card.mergeChecking')
                          : t('board.card.mergeMain', { branch: defaultBranch })}
                      </span>
                    </button>
                  ))}
              </div>

              {!isConfirmingInlineMerge && (inlineAttachmentsInFooter || showJumpButton) && (
                <div className="ml-auto flex min-w-0 max-w-full items-center gap-2">
                  {inlineAttachmentsInFooter && attachmentIndicator}
                  {showJumpButton && targetPane && jumpButtonLabel && onJumpToPane && (
                    <button
                      type="button"
                      data-testid={`task-jump-pane-${task.id}`}
                      data-assigned={assignedPane ? 'true' : 'false'}
                      title={jumpButtonTitle}
                      onClick={(e) => {
                        e.stopPropagation();
                        onJumpToPane(targetPane.id);
                      }}
                      className="focus-ring pointer-coarse:min-h-9 pointer-coarse:min-w-9 inline-flex h-6 min-w-0 cursor-pointer items-center gap-0.5 rounded-md px-1.5 text-[0.65625rem] font-medium text-[var(--text-faint)] transition-colors hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] group-hover:text-[var(--text-muted)]"
                    >
                      <span className="truncate">{jumpButtonLabel}</span>
                      <ArrowUpRight className="h-2.5 w-2.5 shrink-0 opacity-75" aria-hidden="true" />
                    </button>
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
