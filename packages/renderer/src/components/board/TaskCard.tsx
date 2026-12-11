import { memo, useLayoutEffect, useRef, useState, type DragEvent, type MouseEvent } from 'react';
import {
  AdvisorIcon,
  AlertIcon,
  ArchiveIcon,
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  AttachmentIcon,
  CheckIcon,
  CloseIcon,
  ErrorIcon,
  InfoIcon,
  LoadingIcon,
  MergeIcon,
  PatrolIcon,
  PullRequestIcon,
  SendIcon,
  SuccessIcon,
  TerminalIcon,
  VerdictIcon,
  VerifiedIcon,
  WarningIcon,
} from '../ui/icons';
import {
  DEFAULT_REVIEW_MODE,
  getTaskExternalPr,
  isExternalPrTask,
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
  formatRelativeTime,
  getPaneStatusLabel,
  getPriorityLabel,
  getTaskStatusLabel,
  shortSha,
  taskStatusGlyph,
  paneStatusGlyph,
} from '../../utils/format';
import { BOARD_MOTION, MOTION_EASE, canAnimate, play } from '../../utils/motion';
import { Badge, type BadgeTone } from '../ui/badge';
import { StatusGlyph } from '../ui/status-glyph';
import { RuntimeDuration } from '../common/RuntimeDuration';
import { Button } from '../ui/button';
import { cardClass } from '../ui/card';
import { Skeleton } from '../ui/skeleton';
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
  /** 巡检发现：「已知悉」。传了才显示，和主操作并排 */
  onAcknowledge?: (task: Task) => void;
  acknowledging?: boolean;
  /** 能否拖到别的列；巡检发现在分区里，不拖 */
  draggable?: boolean;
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

  const findRole = (role: PaneRole) => panes.find((p) => p.role === role) ?? null;
  if (externalPr) return findRole('advisor') ?? findRole('review');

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

// 卡片能拖动：静止时是抓手，按下时换成抓取（盖过 cardClass 可点卡片的手形指针）
const DRAG_CURSOR = 'cursor-grab active:cursor-grabbing';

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

const PRIORITY_ICON = { urgent: AlertIcon, high: ArrowUpIcon, low: ArrowDownIcon } as const;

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
  const Icon = PRIORITY_ICON[priority];
  // 优先级不是状态，不用状态色（D19）：紧急、高、低同一种写法，图标加字，次要文字色
  return (
    <span
      data-testid={`task-priority-${priority}`}
      title={t('board.card.priorityTitle', { priority: priorityLabel })}
      className="inline-flex shrink-0 items-center gap-0.5 text-12 text-[var(--text-secondary)]"
    >
      <Icon className="size-3 shrink-0" aria-hidden="true" />
      <span>{priorityLabel}</span>
    </span>
  );
}

/** 评审结论的计数写成话：「1 位通过 · 1 位要求修改」，没有的项不写 */
function verdictCountsLabel(approved: number, changes: number, escalated: number, t: TranslateFn): string {
  const parts: string[] = [];
  if (approved > 0) parts.push(t('board.card.verdictApprovedCount', { count: approved }));
  if (changes > 0) parts.push(t('board.card.verdictChangesCount', { count: changes }));
  if (escalated > 0) parts.push(t('board.card.verdictEscalatedCount', { count: escalated }));
  return parts.join(' · ');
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

    const label =
      escalatedCount > 0 || changesCount > 0
        ? verdictCountsLabel(approvedCount, changesCount, escalatedCount, t)
        : t('board.card.verdictApproved', { approved: approvedCount, total: Math.max(1, roundVerdicts.length) });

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
    label =
      seatApprovedCount > 0
        ? t('board.card.verdictApproved', { approved: seatApprovedCount, total: expectedSeats })
        : t('board.card.verdictAdvisorApproved');
    tone = 'ok';
  } else if (totalEscalated > 0) {
    label = verdictCountsLabel(seatApprovedCount, totalChanges, totalEscalated, t);
    tone = 'danger';
  } else if (totalChanges > 0) {
    label = verdictCountsLabel(seatApprovedCount, totalChanges, 0, t);
    tone = 'warn';
  } else if (seatApprovedCount < expectedSeats) {
    label = t('board.card.verdictPending', {
      approved: seatApprovedCount,
      total: expectedSeats,
    });
    tone = 'info';
  } else {
    label = t('board.card.verdictApproved', { approved: seatApprovedCount, total: expectedSeats });
    tone = 'ok';
  }

  return { label, tooltip: tooltipLines.join('\n'), tone };
}

/** 卡片徽标里的结论图标：通过是中性色，要求修改黄、升级红，待评审最淡（只给需要处理的上色） */
function VerdictToneIcon({ tone }: { tone: BadgeTone }) {
  switch (tone) {
    case 'warn':
      return <WarningIcon aria-hidden="true" className="text-[var(--warn-fg)]" />;
    case 'danger':
      return <ErrorIcon aria-hidden="true" className="text-[var(--danger-fg)]" />;
    case 'ok':
      return <SuccessIcon aria-hidden="true" className="text-[var(--text-muted)]" />;
    default:
      return <InfoIcon aria-hidden="true" className="text-[var(--text-faint)]" />;
  }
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
  onAcknowledge,
  acknowledging = false,
  draggable = true,
}: TaskCardProps) {
  const { locale, t } = useI18n();
  const [mergePhase, setMergePhase] = useState<InlineMergePhase>({ kind: 'idle' });
  const externalPr = getTaskExternalPr(task);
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

  // 状态原地变化时，眉行的状态图形轻跳一下（停留结束后卡片才换列，见 useBoardMotion.ts）
  const statusGlyphRef = useRef<SVGSVGElement>(null);
  const lastStatusRef = useRef(task.status);
  useLayoutEffect(() => {
    if (lastStatusRef.current === task.status) return;
    lastStatusRef.current = task.status;
    const glyph = statusGlyphRef.current;
    if (glyph && canAnimate(glyph)) {
      play(glyph, [{ opacity: 0, transform: 'scale(0.6)' }, { opacity: 1, transform: 'none' }], {
        duration: BOARD_MOTION.popMs,
        easing: MOTION_EASE,
      });
    }
  }, [task.status]);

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

  // 已完成、已归档的卡片只在离场前短暂停在看板上：不给操作，底部写完成结果；外部 PR 评审卡走评审流程，不给开发流程的快捷操作
  const showQuickDispatch = !isDone && !externalPr && task.status === 'inbox' && Boolean(onQuickDispatch);
  const showQuickReview = !isDone && !externalPr && task.status === 'active' && Boolean(onQuickReview);
  const showQuickAdvisor = !isDone && !externalPr && isReview && escalated && hasAdvisorPane && Boolean(onQuickAdvisor);
  const showQuickVerdict = !isDone && !externalPr && isReview && !showQuickAdvisor && Boolean(onQuickVerdict);
  const showQuickMerge = !isDone && !externalPr && isReady && Boolean(onOpenMergeGate);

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

  const isPatrolFinding = task.source === 'patrol';
  const showAcknowledge = !isDone && isPatrolFinding && task.status === 'inbox' && Boolean(onAcknowledge);
  // 顶条只表示「这张卡在等你」：巡检发现待分拣，或负责的窗格在等输入、被阻塞（D41）
  const waitingOnYou =
    !isDone &&
    ((isPatrolFinding && task.status === 'inbox') ||
      liveRuntimes.some((rt) => rt.status === 'waiting_input' || rt.status === 'blocked'));
  // 没有能接手的窗格时不放灰按钮，就地写明原因
  const dispatchUnavailable = showQuickDispatch && !hasDevPane;
  const reviewUnavailable = showQuickReview && !hasReviewPane;

  const showJumpButton =
    !isDone &&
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
    showAcknowledge ||
    showQuickDispatch ||
    showQuickReview ||
    showQuickAdvisor ||
    showQuickVerdict ||
    showQuickMerge ||
    showJumpButton;

  const hasPrimarySignals =
    (!isDone && liveRuntimes.length > 0) ||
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
      <AttachmentIcon className="size-3 shrink-0" aria-hidden="true" />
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
      draggable={draggable}
      data-testid={`task-card-${task.id}`}
      data-task-status={task.status}
      data-attention={waitingOnYou || undefined}
      data-motion-card={task.id}
      style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 108px' }}
      onClick={() => onClick(task.id)}
      onDragStart={draggable ? handleDragStart : undefined}
      onDragEnd={draggable ? () => onDragEnd?.() : undefined}
      data-selected={isSelected || undefined}
      // 卡片不画状态条：状态由眉行的状态图形表达。顶部只在「在等你」时画一道强调色光带（D41）
      className={cardClass(
        { density: 'compact', interactive: true, selected: isSelected, attention: waitingOnYou },
        `group relative flex w-full min-w-0 flex-col gap-2 overflow-hidden select-none ${draggable ? DRAG_CURSOR : ''} ${isDragging ? 'opacity-50' : ''}`,
      )}
    >
      {/* Zone 1: Quiet Eyebrow */}
      <div className="flex min-h-5 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {/* 任务状态：和所在列的列头同形状，取状态色；状态一变先在这里原地换形。
              停留期间卡片还在旧列、列名代表旧状态，所以图形自己给读屏名称 */}
          <StatusGlyph
            ref={statusGlyphRef}
            {...taskStatusGlyph(task.status)}
            label={getTaskStatusLabel(task.status, locale)}
            data-testid={`task-status-glyph-${task.id}`}
          />
          {typeof task.seq === 'number' && (
            <span
              data-testid={`task-seq-${task.id}`}
              className="font-mono-code tabular-nums shrink-0 text-11 font-medium text-[var(--text-faint)]"
            >
              #{task.seq}
            </span>
          )}
          {isPatrolFinding && (
            <span
              data-testid={`task-source-patrol-${task.id}`}
              className="inline-flex shrink-0 items-center gap-0.5 text-12 text-[var(--text-secondary)]"
            >
              <PatrolIcon className="size-3 shrink-0 text-[var(--warn-fg)]" aria-hidden="true" />
              <span>{t('board.card.sourcePatrol')}</span>
            </span>
          )}
          <PriorityIndicator priority={task.priority} locale={locale} t={t} />
          {externalPr ? (
            <span
              data-testid={`task-external-pr-${task.id}`}
              className="inline-flex min-w-0 items-center gap-0.5 text-12 text-[var(--text-secondary)]"
            >
              <PullRequestIcon className="size-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
              <span className="truncate">{externalPr.repo}#{externalPr.number}</span>
            </span>
          ) : <TaskPrBadge task={task} testId={`task-pr-badge-${task.id}`} compact />}
        </div>

        <div className="relative ml-auto flex shrink-0 items-center justify-end gap-1">
          <span
            className={`tabular-nums whitespace-nowrap text-12 text-[var(--text-faint)] transition-opacity duration-150 ${
              actionsMenu
                ? 'group-hover:opacity-0 group-focus-within:opacity-0 group-has-[[aria-expanded="true"]]:opacity-0 pointer-coarse:opacity-100'
                : ''
            }`.trim()}
          >
            {formatRelativeTime(task.updatedAt, locale, effectiveNowMs)}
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
              <WarningIcon
                aria-hidden="true"
                className="mr-1 inline-block size-3 align-[-2px] text-[var(--danger-fg)]"
              />
            )}
            {!escalated && isReady && (
              <SuccessIcon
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

      {/* 离场前的完成结果：已合并写提交，已归档写归档 */}
      {isDone && (
        <div
          data-testid={`task-card-settled-${task.id}`}
          className="flex min-w-0 items-center gap-1.5 text-12 font-medium text-[var(--text-secondary)]"
        >
          {task.status === 'done' ? (
            <StatusGlyph {...taskStatusGlyph('done')} size="sm" />
          ) : (
            <ArchiveIcon aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-muted)]" />
          )}
          <span className="truncate tabular-nums">
            {task.mergedSha
              ? t('board.card.mergedAtTitle', { sha: shortSha(task.mergedSha) })
              : task.status === 'done'
                ? getTaskStatusLabel('done', locale)
                : t('board.archived')}
          </span>
        </div>
      )}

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
                    const statusLabel = getPaneStatusLabel(rt.status, locale);
                    // 工作中、等待输入、已阻塞显示持续时长，从 0s 起每秒走字；悬停提示只写状态，时长每秒在变，看胶囊里的
                    const durationSince =
                      rt.status === 'working' ||
                      rt.status === 'waiting_input' ||
                      rt.status === 'blocked'
                        ? paneStatusSince[rt.paneId]
                        : undefined;
                    const detail = rt.statusDetail?.trim() || '';
                    const tooltip = detail
                      ? t('board.card.paneRuntimeDetailTitle', {
                          name: rt.name,
                          status: statusLabel,
                          detail,
                        })
                      : t('board.card.paneRuntimeTitle', { name: rt.name, status: statusLabel });
                    const pillContent = (
                      <>
                        <StatusGlyph {...paneStatusGlyph(rt.status)} size="sm" />
                        <span className="max-w-20 truncate">{rt.name}</span>
                        <span aria-hidden="true" className="opacity-45">·</span>
                        <span className="whitespace-nowrap">{statusLabel}</span>
                        <RuntimeDuration
                          since={durationSince}
                          data-testid={`task-pane-runtime-duration-${task.id}-${rt.paneId}`}
                          className="opacity-80"
                        />
                      </>
                    );
                    // 胶囊保持中性，状态只由状态图形的颜色和文字表达：一排都在运行时不至于满眼状态色
                    const pillProps = {
                      'data-testid': `task-pane-runtime-${task.id}-${rt.paneId}`,
                      'data-pane-status': rt.status,
                      title: tooltip,
                      className: 'max-w-full',
                    };

                    return onJumpToPane ? (
                      <Badge
                        key={rt.paneId}
                        as="button"
                        {...pillProps}
                        onClick={(e) => {
                          e.stopPropagation();
                          onJumpToPane(rt.paneId);
                        }}
                      >
                        {pillContent}
                      </Badge>
                    ) : (
                      <Badge key={rt.paneId} {...pillProps}>
                        {pillContent}
                      </Badge>
                    );
                  })}
                </div>
              )}

              {escalated ? (
                <Badge>
                  <WarningIcon aria-hidden="true" className="text-[var(--danger-fg)]" />
                  <span>
                    {t('board.card.escalatedRound', {
                      round: task.reviewRound,
                      max: task.maxReviewRounds,
                    })}
                  </span>
                </Badge>
              ) : showVerdictChip && verdictSummary ? (
                <Badge data-testid="task-card-verdicts" data-verdict-tone={verdictSummary.tone} title={verdictSummary.tooltip}>
                  <VerdictToneIcon tone={verdictSummary.tone} />
                  <span>{verdictSummary.label}</span>
                </Badge>
              ) : (
                showReviewRoundFallback && (
                  <Badge>
                    R{task.reviewRound}/{task.maxReviewRounds}
                  </Badge>
                )
              )}

              {verifyFailed && (
                <Badge data-testid={`task-card-verify-failed-${task.id}`} title={t('board.card.verifyFailedTitle')}>
                  <ErrorIcon aria-hidden="true" className="text-[var(--danger-fg)]" />
                  <span>{t('board.card.verifyFailedAria')}</span>
                </Badge>
              )}

              {showVerifiedIcon && (
                <Badge
                  data-testid={`task-card-verified-${task.id}`}
                  title={t('board.card.verifiedAtTitle', { sha: shortSha(task.verifiedSha) })}
                >
                  <VerifiedIcon aria-hidden="true" className="text-[var(--text-muted)]" />
                  <span>{t('board.card.verifiedAria')}</span>
                </Badge>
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
                {dispatchUnavailable && (
                  <span
                    data-testid={`task-quick-dispatch-unavailable-${task.id}`}
                    className="inline-flex min-w-0 items-center gap-1 text-12 text-[var(--text-faint)]"
                  >
                    <InfoIcon aria-hidden="true" className="size-3 shrink-0" />
                    <span className="truncate">{t('board.card.noDevPane')}</span>
                  </span>
                )}

                {showQuickDispatch && !dispatchUnavailable && (
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid={`task-quick-dispatch-${task.id}`}
                    disabled={handoffPending}
                    aria-busy={handoffPending}
                    title={t('board.card.dispatchTitle', { name: dispatchTargetName ?? 'Dev' })}
                    onClick={(e) => {
                      e.stopPropagation();
                      onQuickDispatch?.(task);
                    }}
                    className={routineCtaPlacement}
                  >
                    <SendIcon aria-hidden="true" />
                    <span className="truncate">
                      {handoffPending
                        ? t('board.card.handoffPending')
                        : dispatchTargetName ? t('board.card.dispatchTo', { name: dispatchTargetName }) : t('board.card.dispatch')}
                    </span>
                  </Button>
                )}

                {reviewUnavailable && (
                  <span
                    data-testid={`task-quick-review-unavailable-${task.id}`}
                    className="inline-flex min-w-0 items-center gap-1 text-12 text-[var(--text-faint)]"
                  >
                    <InfoIcon aria-hidden="true" className="size-3 shrink-0" />
                    <span className="truncate">{t('board.card.noReviewPane')}</span>
                  </span>
                )}

                {showQuickReview && !reviewUnavailable && (
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid={`task-quick-review-${task.id}`}
                    disabled={handoffPending}
                    aria-busy={handoffPending}
                    title={t('board.card.reviewTitle')}
                    onClick={(e) => {
                      e.stopPropagation();
                      onQuickReview?.(task);
                    }}
                    className={routineCtaPlacement}
                  >
                    <ArrowRightIcon aria-hidden="true" />
                    <span className="truncate">{t(handoffPending ? 'board.card.handoffPending' : 'board.card.sendToReview')}</span>
                  </Button>
                )}

                {showAcknowledge && (
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid={`task-ack-patrol-${task.id}`}
                    disabled={acknowledging}
                    onClick={(e) => {
                      e.stopPropagation();
                      onAcknowledge?.(task);
                    }}
                    className={routineCtaPlacement}
                  >
                    <span className="truncate">{t('board.patrol.ackOne')}</span>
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
                    <AdvisorIcon aria-hidden="true" />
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
                    <VerdictIcon aria-hidden="true" />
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
                          <LoadingIcon className="animate-spin" aria-hidden="true" />
                        ) : (
                          <CheckIcon aria-hidden="true" />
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
                          <CloseIcon aria-hidden="true" />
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
                        <LoadingIcon className="animate-spin" aria-hidden="true" />
                      ) : (
                        <MergeIcon aria-hidden="true" />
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
                    // 打开终端是次要入口，收成右下的图标按钮；窗格名写在提示和读屏名称里
                    <Tooltip content={jumpButtonTitle}>
                      <Button
                        variant="secondary"
                        size="sm"
                        iconOnly
                        data-testid={`task-jump-pane-${task.id}`}
                        data-assigned={assignedPane ? 'true' : 'false'}
                        data-pane-id={targetPane.id}
                        aria-label={jumpButtonTitle}
                        onClick={(e) => {
                          e.stopPropagation();
                          onJumpToPane(targetPane.id);
                        }}
                      >
                        <TerminalIcon aria-hidden="true" />
                      </Button>
                    </Tooltip>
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

const SKELETON_TITLE_WIDTHS = ['88%', '72%', '80%'] as const;

/** 加载中的任务卡：和 TaskCard 同版式（眉行、标题、说明、底部按钮），加载完换成真卡时版面不跳。 */
export function TaskCardSkeleton({ index }: { index: number }) {
  return (
    <div className={cardClass({ density: 'compact' }, 'flex flex-col gap-2')}>
      <div className="flex h-5 items-center gap-1.5">
        <Skeleton width="0.8125rem" height="0.8125rem" radius={9999} />
        <Skeleton width={24} height={8} />
        <Skeleton width={40} height={8} className="ml-auto" />
      </div>
      <div className="flex h-5 items-center">
        <Skeleton width={SKELETON_TITLE_WIDTHS[index % SKELETON_TITLE_WIDTHS.length]} height={10} />
      </div>
      <div className="flex h-4 items-center">
        <Skeleton width="56%" height={8} />
      </div>
      <Skeleton width={96} height={24} radius={6} />
    </div>
  );
}
