import {
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CloseIcon,
  FilterIcon,
  PatrolIcon,
  SendIcon,
} from '../ui/icons';
import {
  isExternalPrTask,
  shouldEscalateReview,
  type Alert,
  type Task,
  type TaskPriority,
  type TaskStatus,
} from '@24hours/shared';
import { useI18n, type Locale, type TranslationKey, type TranslationParams } from '../../i18n';
import { useAppStore, type BoardSourceFilter, type BoardStatusFilter } from '../../store/appStore';
import { orderPanesByWorkspace } from '../../utils/attention';
import { computeMorningBriefingStats } from '../../utils/briefing';
import {
  formatRelativeTime,
  getPaneStatusLabel,
  getTaskStatusLabel,
  shortSha,
  taskStatusGlyph,
} from '../../utils/format';
import { BOARD_MOTION, MOTION_EASE, canAnimate, play } from '../../utils/motion';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { hasExternalBlockingModal } from '../common/overlayStack';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { Badge, CountBadge, StatusDot } from '../ui/badge';
import { Button } from '../ui/button';
import { Field } from '../ui/field';
import { SearchInput } from '../ui/input';
import { Select, type SelectOption } from '../ui/listbox';
import { Banner } from '../ui/notice';
import { Popover } from '../ui/popover';
import { mergeRefs } from '../ui/refs';
import { SegmentedControl, type SegmentedOption } from '../ui/segmented-control';
import { SkeletonGroup } from '../ui/skeleton';
import { StatusGlyph } from '../ui/status-glyph';
import {
  BOARD_SOURCE_OPTIONS,
  BoardArchiveView,
  matchesBoardSourceFilter,
  type ArchiveStatusFilter,
} from './BoardArchiveView';
import { runTaskHandoff, usePendingTaskHandoffs } from './pendingTaskHandoffs';
import type { TaskActions } from './TaskActionsMenu';
import { TaskCard, TaskCardSkeleton } from './TaskCard';
import { TaskDetailDrawer } from './TaskDetailDrawer';
import { TransferTaskModal } from './TransferTaskModal';
import { laneOfTask, useBoardFlip, useHeldLanes, type LaneEntry } from './useBoardMotion';

interface BoardViewProps {
  newTaskModalOpen: boolean;
}

interface TaskActionDialog {
  kind: 'delete' | 'transfer';
  task: Task;
  trigger: HTMLButtonElement;
}

// 列头用任务状态的形状、中性色（D19：列是分类，状态色只给卡片上的真实状态）
const ACTIVE_COLUMNS: Array<{
  id: Exclude<TaskStatus, 'done'>;
  subtitleKey: TranslationKey;
}> = [
  { id: 'inbox', subtitleKey: 'board.col.inbox.subtitle' },
  { id: 'active', subtitleKey: 'board.col.active.subtitle' },
  { id: 'review', subtitleKey: 'board.col.review.subtitle' },
  { id: 'ready', subtitleKey: 'board.col.ready.subtitle' },
];

// 加载时每列放几张骨架卡：待分配最多，往后依次减少
const BOARD_SKELETON_CARDS = [3, 2, 2, 1];

// 优先级不是状态，不配状态色（D19）
const PRIORITY_FILTER_OPTIONS: Array<{
  id: 'all' | TaskPriority;
  labelKey: TranslationKey;
}> = [
  { id: 'all', labelKey: 'board.filter.all' },
  { id: 'urgent', labelKey: 'board.filter.urgent' },
  { id: 'high', labelKey: 'board.filter.high' },
  { id: 'medium', labelKey: 'board.filter.medium' },
  { id: 'low', labelKey: 'board.filter.low' },
];

type BoardViewMode = 'board' | 'archive';

const TASK_SCOPES = ['development', 'external', 'all'] as const;
type TaskScope = (typeof TASK_SCOPES)[number];

const STATUS_FILTER_OPTIONS: Array<{ id: BoardStatusFilter }> = [
  { id: 'all' },
  { id: 'inbox' },
  { id: 'active' },
  { id: 'review' },
  { id: 'ready' },
  { id: 'done' },
];

function collapseSingleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function formatEscalationAlertDisplay(
  alert: Pick<Alert, 'title' | 'message'>,
  locale: Locale,
  t: (key: TranslationKey, params?: TranslationParams) => string,
): {
  title: string;
  message: string;
  fullTooltip: string;
} {
  const rawTitle = alert.title.trim();
  const rawMessage = alert.message?.trim() ?? '';
  const fullTooltip = rawMessage ? `${rawTitle} — ${rawMessage}` : rawTitle;

  let title = rawTitle;
  let message = rawMessage;

  if (locale === 'zh-CN') {
    const strippedTitle = rawTitle
      .replace(
        /^(?:Review\s+escalated\s+to\s+Advisor|Escalated\s+to\s+Advisor|Review\s+cap\s+reached)\s*:\s*/i,
        '',
      )
      .trim();
    if (strippedTitle) {
      title = strippedTitle;
    }
  }

  if (message) {
    const manualMatch = message.match(
      /^Task\s+was\s+manually\s+escalated\s+to\s+Advisor\s*(?:\([^)]*\))?\s*:\s*(.*)$/is,
    );
    if (manualMatch) {
      const rest = collapseSingleLine(manualMatch[1] ?? '');
      if (rest) {
        message = rest;
      } else if (locale === 'zh-CN') {
        message = t('board.alerts.manualEscalatedFallback');
      }
    } else if (locale === 'zh-CN') {
      const autoMatch = message.match(
        /^Task\s+reached\s+(\d+\/\d+)\s+review\s+rounds\s+and\s+was\s+automatically\s+escalated\s+to\s+Advisor\s*\(([^)]+)\)\.?$/is,
      );
      if (autoMatch) {
        message = t('board.alerts.autoEscalatedSummary', {
          round: autoMatch[1]!,
          advisor: autoMatch[2]!,
        });
      } else {
        const roundMatch = message.match(/^Round\s+(\d+\/\d+)\s*\([^)]+\)\s*:\s*(.*)$/is);
        if (roundMatch) {
          const rest = collapseSingleLine(roundMatch[2] ?? '');
          message = rest ? `R${roundMatch[1]} · ${rest}` : `R${roundMatch[1]}`;
        }
      }
    }
  }

  return {
    title: collapseSingleLine(title),
    message: collapseSingleLine(message),
    fullTooltip,
  };
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

/** 看板 / 归档切换里的归档页签（SegmentedControl 给每个选项输出 data-value）。 */
function archiveTabOf(switcher: HTMLElement): HTMLElement | null {
  return switcher.querySelector<HTMLElement>('[data-value="archive"]');
}

function readDisplayedTask(task: Task): Task | undefined {
  const state = useAppStore.getState();
  if (state.activeWorkspaceId !== task.workspaceId || state.activeWorkspace?.id !== task.workspaceId) {
    return undefined;
  }
  return state.tasks.find((item) => item.id === task.id && item.workspaceId === task.workspaceId);
}

function DeleteTaskDialog({
  task,
  onDelete,
  onClose,
}: {
  task: Task;
  onDelete: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const pending = useRef(false);
  const mountedRef = useRef(true);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  return (
    <ConfirmDialog
      destructive
      open
      stopKeyPropagation
      title={t('board.drawer.deleteDialog.title')}
      description={t('board.drawer.deleteDialog.desc', { title: task.title })}
      error={deleteError}
      confirmLabel={
        deleteError
          ? t('board.drawer.deleteDialog.retry')
          : t('board.drawer.deleteDialog.confirm')
      }
      busy={deleting}
      onConfirm={async () => {
        if (pending.current) return;
        pending.current = true;
        setDeleting(true);
        setDeleteError(null);
        try {
          await onDelete();
          if (mountedRef.current) {
            onClose();
          }
        } catch (err) {
          if (mountedRef.current) {
            const detail = err instanceof Error ? err.message.trim() : String(err ?? '').trim();
            setDeleteError(
              detail
                ? t('board.drawer.deleteDialog.failed', { error: detail })
                : t('board.drawer.deleteDialog.failedFallback'),
            );
          }
        } finally {
          pending.current = false;
          if (mountedRef.current) {
            setDeleting(false);
          }
        }
      }}
      onCancel={onClose}
    />
  );
}

export function BoardView({ newTaskModalOpen }: BoardViewProps) {
  const { locale, t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId);
  const loadingSnapshot = useAppStore((s) => s.loadingSnapshot);
  const workspaces = useAppStore((s) => s.workspaces);
  const panes = useAppStore((s) => s.panes);
  const paneStatusSince = useAppStore((s) => s.paneStatusSince);
  const tasks = useAppStore((s) => s.tasks);
  const handoffs = useAppStore((s) => s.handoffs);
  const recentPatrolRuns = useAppStore((s) => s.recentPatrolRuns);
  const alerts = useAppStore((s) => s.alerts);
  const selectedTaskId = useAppStore((s) => s.selectedTaskId);
  const setSelectedTaskId = useAppStore((s) => s.setSelectedTaskId);
  const boardFilterPreset = useAppStore((s) => s.boardFilterPreset);
  const consumeBoardFilterPreset = useAppStore((s) => s.consumeBoardFilterPreset);
  const updateTask = useAppStore((s) => s.updateTask);
  const deleteTask = useAppStore((s) => s.deleteTask);
  const transferTask = useAppStore((s) => s.transferTask);
  const handoffTask = useAppStore((s) => s.handoffTask);
  const pendingTaskHandoffs = usePendingTaskHandoffs();
  const ackAlert = useAppStore((s) => s.ackAlert);
  const jumpToPane = useAppStore((s) => s.jumpToPane);
  const refreshActiveWorkspace = useAppStore((s) => s.refreshActiveWorkspace);
  const pushToast = useAppStore((s) => s.pushToast);

  const [taskActionDialog, setTaskActionDialog] = useState<TaskActionDialog | null>(null);
  const boardWorkspaceId = activeWorkspace?.id === activeWorkspaceId ? activeWorkspaceId : null;
  // 切换工作区、快照还没回来：列头照常，列里放骨架，不显示上一个工作区的卡片
  const showBoardSkeleton = loadingSnapshot && boardWorkspaceId === null;
  const visibleTaskActionDialog = taskActionDialog?.task.workspaceId === boardWorkspaceId
    ? taskActionDialog
    : null;
  // Each visit owns its async callbacks, including a return to the same workspace.
  const boardSession = useMemo(
    () => ({ workspaceId: boardWorkspaceId, active: false }),
    [boardWorkspaceId],
  );

  useLayoutEffect(() => {
    boardSession.active = true;
    pendingArchiveFocusRef.current = false;
    setTaskActionDialog(null);
    setAckingPatrols(false);
    setViewMode('board');
    setTaskScope('development');
    setArchiveStatusFilter('all');
    setSearch('');
    setPriorityFilter('all');
    setAssigneeFilter('all');
    setSourceFilter('all');
    setStatusFilter('all');
    return () => {
      boardSession.active = false;
    };
  }, [boardSession]);

  const [viewMode, setViewMode] = useState<BoardViewMode>('board');
  const [taskScope, setTaskScope] = useState<TaskScope>('development');
  const [archiveStatusFilter, setArchiveStatusFilter] = useState<ArchiveStatusFilter>('all');
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      setNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const [search, setSearch] = useState('');
  const [priorityFilter, setPriorityFilter] = useState<'all' | TaskPriority>('all');
  const [assigneeFilter, setAssigneeFilter] = useState<'all' | 'unassigned' | string>('all');
  const [sourceFilter, setSourceFilter] = useState<BoardSourceFilter>('all');
  const [statusFilter, setStatusFilter] = useState<BoardStatusFilter>('all');

  const selectedTask = tasks.find((item) => item.id === selectedTaskId && item.workspaceId === boardWorkspaceId);
  const selectedScope = selectedTask ? (isExternalPrTask(selectedTask) ? 'external' : 'development') : undefined;
  const selectedInArchive = selectedTask?.archived || selectedTask?.status === 'done';
  useLayoutEffect(() => {
    if (!selectedScope) return;
    setTaskScope((current) => current === 'all' ? current : selectedScope);
    if (selectedScope !== 'external') return;
    setViewMode(selectedInArchive ? 'archive' : 'board');
    setSearch('');
    setPriorityFilter('all');
    setAssigneeFilter('all');
    setSourceFilter('all');
    setStatusFilter('all');
    setArchiveStatusFilter('all');
  }, [selectedTask?.id, selectedScope, selectedInArchive]);

  const { scopedTasks, openExternalPrCount } = useMemo(() => {
    const visible: Task[] = taskScope === 'all' ? tasks : [];
    let count = 0;
    for (const task of tasks) {
      const external = isExternalPrTask(task);
      if (external && !task.archived && task.status !== 'done') count += 1;
      if (taskScope !== 'all' && (taskScope === 'external') === external) visible.push(task);
    }
    return { scopedTasks: visible, openExternalPrCount: count };
  }, [tasks, taskScope]);

  useLayoutEffect(() => {
    if (!boardFilterPreset || !boardWorkspaceId) return;
    if (boardFilterPreset.workspaceId !== boardWorkspaceId) return;
    setSearch('');
    setPriorityFilter('all');
    setAssigneeFilter('all');
    setSourceFilter(boardFilterPreset.source ?? 'all');
    const presetStatus = boardFilterPreset.status ?? 'all';
    setStatusFilter(presetStatus);
    if (presetStatus === 'done') {
      setViewMode('archive');
      setArchiveStatusFilter('done');
    } else {
      setViewMode('board');
      setArchiveStatusFilter('all');
    }
    if (boardFilterPreset.source === 'patrol') {
      setTaskScope('development');
      setPatrolExpanded(true);
    }
    consumeBoardFilterPreset(boardFilterPreset.seq);
  }, [boardFilterPreset, consumeBoardFilterPreset, boardWorkspaceId]);

  const [patrolExpanded, setPatrolExpanded] = useState(true);
  const [ackingPatrols, setAckingPatrols] = useState(false);

  const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null);
  const [dragOverCol, setDragOverCol] = useState<TaskStatus | null>(null);
  const [scrollToMergeGate, setScrollToMergeGate] = useState(false);
  const [drawerInitialAction, setDrawerInitialAction] = useState<'verdict' | 'advisor' | null>(
    null,
  );

  const searchInputRef = useRef<HTMLInputElement>(null);
  const archiveSearchInputRef = useRef<HTMLInputElement>(null);
  const filterTriggerRef = useRef<HTMLButtonElement>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const pendingArchiveFocusRef = useRef(false);
  const viewTabsId = useId();
  const boardTabId = `${viewTabsId}-tab-board`;
  const archiveTabId = `${viewTabsId}-tab-archive`;
  const boardPanelId = `${viewTabsId}-panel-board`;
  const archivePanelId = `${viewTabsId}-panel-archive`;
  const previousTaskActionDialog = useRef<TaskActionDialog | null>(null);

  useLayoutEffect(() => {
    if (viewMode === 'archive' && pendingArchiveFocusRef.current) {
      pendingArchiveFocusRef.current = false;
      archiveSearchInputRef.current?.focus({ preventScroll: true });
    }
  }, [viewMode]);

  useLayoutEffect(() => {
    const previous = previousTaskActionDialog.current;
    previousTaskActionDialog.current = visibleTaskActionDialog;
    if (previous && !visibleTaskActionDialog && previous.task.workspaceId === boardWorkspaceId) {
      const focusTarget = previous.trigger.isConnected
        ? previous.trigger
        : viewMode === 'archive'
          ? archiveSearchInputRef.current
          : filterTriggerRef.current;
      focusTarget?.focus({ preventScroll: true });
    }
  }, [visibleTaskActionDialog, boardWorkspaceId, viewMode]);

  // Focus search input when pressing '/' outside editable fields
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (newTaskModalOpen || selectedTaskId || visibleTaskActionDialog) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== '/') return;
      if (e.defaultPrevented || isImeComposingEvent(e) || hasExternalBlockingModal(null)) return;
      if (isEditableElement(e.target) || isEditableElement(document.activeElement)) return;

      e.preventDefault();
      if (viewMode === 'archive') {
        archiveSearchInputRef.current?.focus();
        archiveSearchInputRef.current?.select();
        return;
      }
      // 打开筛选弹层（打开后焦点进入搜索框），下一帧选中已有的搜索词
      setFilterOpen(true);
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [newTaskModalOpen, selectedTaskId, visibleTaskActionDialog, viewMode]);

  const latestReviewRequestRoundByTaskId = useMemo(() => {
    const map = new Map<string, number>();
    for (const h of handoffs) {
      if (
        !h.taskId ||
        typeof h.round !== 'number' ||
        h.deliveryStatus === 'failed' ||
        h.deliveryStatus === 'cancelled'
      ) {
        continue;
      }
      const isReviewReq =
        h.kind === 'review_request' ||
        (h.toRole === 'review' && h.fromRole === 'dev' && h.kind !== 'review_approved');
      if (!isReviewReq) continue;
      const prev = map.get(h.taskId) ?? 0;
      if (h.round > prev) map.set(h.taskId, h.round);
    }
    return map;
  }, [handoffs]);

  const deferredSearch = useDeferredValue(search);

  const orderedPanes = useMemo(
    () => (activeWorkspace ? orderPanesByWorkspace(panes, activeWorkspace.panes) : []),
    [panes, activeWorkspace],
  );
  const boardAttention = useMemo(
    () => computeMorningBriefingStats(scopedTasks, orderedPanes, recentPatrolRuns),
    [scopedTasks, orderedPanes, recentPatrolRuns],
  );
  const workspacePanesSorted = useMemo(
    () => (activeWorkspace ? [...activeWorkspace.panes].sort((a, b) => a.order - b.order) : []),
    [activeWorkspace],
  );
  const effectiveAssigneeFilter =
    assigneeFilter === 'all' ||
    assigneeFilter === 'unassigned' ||
    workspacePanesSorted.some((pane) => pane.id === assigneeFilter)
      ? assigneeFilter
      : 'all';

  const query = deferredSearch.trim().toLowerCase();
  const hasActiveFilter =
    Boolean(search.trim()) ||
    priorityFilter !== 'all' ||
    effectiveAssigneeFilter !== 'all' ||
    sourceFilter !== 'all' ||
    statusFilter !== 'all';

  const indexedTasks = useMemo(
    () =>
      scopedTasks.map((task) => {
        const seqToken = typeof task.seq === 'number' ? `#${task.seq} ${task.seq}` : '';
        return {
          task,
          updatedMs: Date.parse(task.updatedAt) || 0,
          haystack:
            `${task.id} ${seqToken} ${task.title} ${task.conclusion ?? ''} ${task.mergedSha ?? ''} ${task.reviewedSha ?? ''} ${task.description} ${task.labels.join(' ')} ${task.branchName ?? ''}`.toLowerCase(),
        };
      }),
    [scopedTasks],
  );

  // 停留：状态刚变的卡片先在原列原地显示新状态，停留结束再换列（useBoardMotion.ts）。
  // 要离场（进入已完成或归档）的卡片在换列前克隆下来，飞到「归档」页签后才计入归档数。
  const laneEntries = useMemo<LaneEntry[]>(
    () => indexedTasks.map(({ task, updatedMs }) => ({ id: task.id, lane: laneOfTask(task), updatedMs })),
    [indexedTasks],
  );
  const captureBeforeSyncRef = useRef<(movingIds: readonly string[], leavingIds: readonly string[]) => string[]>(() => []);
  const [arrivingIds, setArrivingIds] = useState<ReadonlySet<string>>(() => new Set());
  const { held: heldLanes, settleImmediately } = useHeldLanes(laneEntries, (moving) => {
    const leaving = moving.filter((entry) => entry.lane === 'history').map((entry) => entry.id);
    // 只有真正克隆到、要飞过去的卡片等到达后才计数；看板上没显示的（在归档页、被筛选掉）立即计入
    const flying = captureBeforeSyncRef.current(
      moving.map((entry) => entry.id),
      leaving,
    );
    if (flying.length > 0) setArrivingIds((current) => new Set([...current, ...flying]));
  });

  const {
    totalActiveCount,
    totalArchiveCount,
    activeLaneTasks,
    allDoneAndArchivedTasks,
    activeColumnTasksByStatus,
    activeTaskIdsInWorkspace,
  } = useMemo(() => {
    let activeCount = 0;
    let archiveCount = 0;
    const activeMatched: Task[] = [];
    const doneMatched: Task[] = [];
    const activeIds = new Set<string>();
    const byCol: Record<Exclude<TaskStatus, 'done'>, Array<{ task: Task; updatedMs: number }>> = {
      inbox: [],
      active: [],
      review: [],
      ready: [],
    };

    for (const entry of indexedTasks) {
      const task = entry.task;
      // 按正在显示的列分：停留中的卡片还在原列，飞往归档的卡片到达后才算进归档数
      const held = heldLanes.get(task.id);
      const lane = held?.lane ?? laneOfTask(task);
      const isHistory = lane === 'history';
      if (isHistory) {
        if (!arrivingIds.has(task.id)) archiveCount += 1;
      } else {
        activeCount += 1;
        if (task.workspaceId === boardWorkspaceId) {
          activeIds.add(task.id);
        }
      }

      if (priorityFilter !== 'all' && task.priority !== priorityFilter) continue;
      if (effectiveAssigneeFilter === 'unassigned' && Boolean(task.assignedPaneId)) continue;
      if (
        effectiveAssigneeFilter !== 'all' &&
        effectiveAssigneeFilter !== 'unassigned' &&
        task.assignedPaneId !== effectiveAssigneeFilter
      ) {
        continue;
      }
      if (!matchesBoardSourceFilter(task.source, sourceFilter)) continue;
      if (statusFilter !== 'all' && task.status !== statusFilter) continue;
      if (query && !entry.haystack.includes(query)) continue;

      if (isHistory) {
        doneMatched.push(task);
      } else {
        activeMatched.push(task);
        byCol[lane as Exclude<TaskStatus, 'done'>].push({
          task,
          updatedMs: held?.sortMs ?? entry.updatedMs,
        });
      }
    }

    const sortedByCol: Record<Exclude<TaskStatus, 'done'>, Task[]> = {
      inbox: byCol.inbox.sort((a, b) => b.updatedMs - a.updatedMs).map((e) => e.task),
      active: byCol.active.sort((a, b) => b.updatedMs - a.updatedMs).map((e) => e.task),
      review: byCol.review.sort((a, b) => b.updatedMs - a.updatedMs).map((e) => e.task),
      ready: byCol.ready.sort((a, b) => b.updatedMs - a.updatedMs).map((e) => e.task),
    };

    return {
      totalActiveCount: activeCount,
      totalArchiveCount: archiveCount,
      activeLaneTasks: activeMatched,
      allDoneAndArchivedTasks: doneMatched,
      activeColumnTasksByStatus: sortedByCol,
      activeTaskIdsInWorkspace: activeIds,
    };
  }, [
    indexedTasks,
    heldLanes,
    arrivingIds,
    boardWorkspaceId,
    priorityFilter,
    effectiveAssigneeFilter,
    sourceFilter,
    statusFilter,
    query,
  ]);

  // 滑行与离场（useBoardMotion.ts）：各列卡片顺序变了就从旧位置滑过去；搜索逐字输入时不滑
  const boardRootRef = useRef<HTMLDivElement>(null);
  const droppedRef = useRef<Set<string>>(new Set());
  const layoutKey = ACTIVE_COLUMNS.map((col) => `${col.id}:${activeColumnTasksByStatus[col.id].map((task) => task.id).join(',')}`).join('|');
  const lastQueryRef = useRef(query);
  const captureBeforeSync = useBoardFlip({
    rootRef: boardRootRef,
    layoutKey,
    quiet: lastQueryRef.current !== query,
    droppedRef,
    archiveTarget: () => document.getElementById(archiveTabId),
    onArrive: (ids) =>
      setArrivingIds((current) => {
        const next = new Set(current);
        for (const id of ids) next.delete(id);
        return next;
      }),
  });
  captureBeforeSyncRef.current = captureBeforeSync;
  useLayoutEffect(() => {
    lastQueryRef.current = query;
  }, [query]);

  // 归档数增加时（离场卡片到达、拖进归档）计数轻跳一下；切换工作区时不跳
  const lastArchiveCountRef = useRef<{ workspaceId: string | null; count: number } | null>(null);
  useLayoutEffect(() => {
    const last = lastArchiveCountRef.current;
    lastArchiveCountRef.current = { workspaceId: boardWorkspaceId, count: totalArchiveCount };
    if (!last || last.workspaceId !== boardWorkspaceId || totalArchiveCount <= last.count) return;
    const countEl = document.getElementById(archiveTabId)?.querySelector('[data-segmented-count]');
    if (countEl && canAnimate(countEl)) {
      play(countEl, [{ transform: 'scale(1)' }, { transform: 'scale(1.3)' }, { transform: 'scale(1)' }], {
        duration: BOARD_MOTION.popMs,
        easing: MOTION_EASE,
      });
    }
  }, [totalArchiveCount, boardWorkspaceId, archiveTabId]);

  const unackedEscalations = useMemo(
    () =>
      alerts.filter(
        (alert) =>
          !alert.acknowledged &&
          alert.kind === 'review_escalated' &&
          Boolean(alert.taskId) &&
          alert.workspaceId === boardWorkspaceId &&
          activeTaskIdsInWorkspace.has(alert.taskId!),
      ),
    [alerts, boardWorkspaceId, activeTaskIdsInWorkspace],
  );

  // Stable callback bridge so React.memo(TaskCard) skips re-rendering unchanged cards on search keystrokes.
  const cardActionsRef = useRef<{
    onAction: TaskActions['onAction'];
    onQuickDispatch: (task: Task) => void;
    onQuickReview: (task: Task) => void;
    onQuickVerdict: (task: Task) => void;
    onQuickAdvisor: (task: Task) => void;
    onOpenMergeGate: (task: Task) => void;
    onInlineMerged: (task: Task, mergedSha?: string) => void;
  }>({
    onAction: () => {},
    onQuickDispatch: () => {},
    onQuickReview: () => {},
    onQuickVerdict: () => {},
    onQuickAdvisor: () => {},
    onOpenMergeGate: () => {},
    onInlineMerged: () => {},
  });

  const stableCardClick = useCallback(
    (taskId?: string) => {
      if (!taskId) return;
      setScrollToMergeGate(false);
      setDrawerInitialAction(null);
      setSelectedTaskId(taskId);
    },
    [setSelectedTaskId],
  );
  const stableCardDragStart = useCallback((id: string) => setDraggingTaskId(id), []);
  const stableCardDragEnd = useCallback(() => {
    setDraggingTaskId(null);
    setDragOverCol(null);
  }, []);
  const stableQuickDispatch = useCallback((task: Task) => cardActionsRef.current.onQuickDispatch(task), []);
  const stableQuickReview = useCallback((task: Task) => cardActionsRef.current.onQuickReview(task), []);
  const stableQuickVerdict = useCallback((task: Task) => cardActionsRef.current.onQuickVerdict(task), []);
  const stableQuickAdvisor = useCallback((task: Task) => cardActionsRef.current.onQuickAdvisor(task), []);
  const stableOpenMergeGate = useCallback((task: Task) => cardActionsRef.current.onOpenMergeGate(task), []);
  const stableInlineMerged = useCallback(
    (task: Task, mergedSha?: string) => cardActionsRef.current.onInlineMerged(task, mergedSha),
    [],
  );
  const canTransferTasks = useMemo(
    () =>
      Boolean(
        activeWorkspace &&
          workspaces.length > 1 &&
          workspaces.some((workspace) => workspace.id !== activeWorkspace.id),
      ),
    [activeWorkspace, workspaces],
  );
  const stableTaskActions = useMemo<TaskActions | undefined>(
    () =>
      boardWorkspaceId
        ? {
            canTransfer: canTransferTasks,
            onAction: (kind, task, trigger) => cardActionsRef.current.onAction(kind, task, trigger),
          }
        : undefined,
    [boardWorkspaceId, canTransferTasks],
  );

  if (!activeWorkspace) return null;

  const devPane = activeWorkspace.panes.find((p) => p.role === 'dev');
  const reviewPanes = activeWorkspace.panes.filter((p) => p.role === 'review');
  const reviewPane = reviewPanes[0];
  const advisorPane = activeWorkspace.panes.find((p) => p.role === 'advisor');
  // Unified intake entrypoint: prefer Advisor when configured; fall back to Dev otherwise.
  const intakePane = advisorPane ?? devPane;
  const ownsBoardSession = () =>
    boardSession.active && useAppStore.getState().activeWorkspaceId === boardSession.workspaceId;

  const transferTargets = workspaces.filter((workspace) => workspace.id !== activeWorkspace.id);
  const taskActions = stableTaskActions;
  const handleTaskAction: TaskActions['onAction'] = (kind, task, trigger) => {
    const currentTask = readDisplayedTask(task);
    if (!currentTask) return;
    if (kind === 'archive') {
      void updateTask(currentTask.id, { archived: !currentTask.archived });
      return;
    }
    setTaskActionDialog({ kind, task: currentTask, trigger });
  };

  const closeTaskActionDialog = () => {
    setTaskActionDialog((current) => current === visibleTaskActionDialog ? null : current);
  };

  const boardReadyTasks = boardAttention.readyTasks;
  const boardBlockedPanes = boardAttention.needsAttentionPanes.filter((p) => p.status === 'blocked');
  const boardWaitingPanes = boardAttention.needsAttentionPanes.filter(
    (p) => p.status === 'waiting_input',
  );
  const boardEscalatedTasks = boardAttention.escalatedTasks;

  const clearBoardFilters = () => {
    setSearch('');
    setPriorityFilter('all');
    setAssigneeFilter('all');
    setSourceFilter('all');
    setStatusFilter('all');
    setArchiveStatusFilter('all');
  };

  const switchToBoardView = () => {
    setViewMode('board');
    if (statusFilter === 'done') {
      setStatusFilter('all');
    }
  };

  const switchToArchiveView = (
    nextArchiveStatus?: ArchiveStatusFilter,
    options?: { focusSearch?: boolean },
  ) => {
    if (options?.focusSearch) {
      pendingArchiveFocusRef.current = true;
    }
    // 筛选弹层只在看板视图渲染，切走时收起，回来时不会自己弹开
    setFilterOpen(false);
    setViewMode('archive');
    if (nextArchiveStatus !== undefined) {
      setArchiveStatusFilter(nextArchiveStatus);
    }
  };

  // Avoid double red banners & conflicting counts: hide toolbar escalated chip while unread
  // escalation banner is visible; keep it quietly as fallback once all escalation alerts are acked.
  const showEscalatedAttentionChip =
    boardEscalatedTasks.length > 0 && unackedEscalations.length === 0;
  const hasBoardAttentionChips =
    boardReadyTasks.length > 0 ||
    boardBlockedPanes.length > 0 ||
    boardWaitingPanes.length > 0 ||
    showEscalatedAttentionChip;
  const primaryEscalationDisplay = unackedEscalations[0]
    ? formatEscalationAlertDisplay(unackedEscalations[0], locale, t)
    : null;

  const handleDropOnColumn = (e: DragEvent<HTMLElement>, targetStatus: TaskStatus) => {
    e.preventDefault();
    const taskId = e.dataTransfer.getData('text/plain') || draggingTaskId;
    setDragOverCol(null);
    setDraggingTaskId(null);
    if (!taskId) return;
    const task = tasks.find((item) => item.id === taskId);
    if (!task) return;
    const restore = task.archived && targetStatus !== 'done';
    if (task.status === targetStatus && !restore) return;
    settleImmediately(task.id);
    droppedRef.current.add(task.id);
    void updateTask(task.id, {
      status: targetStatus,
      ...(restore ? { archived: false } : {}),
    }).then((updated) => {
      // 没改成功，卡片留在原列，不再算刚拖放
      if (!updated) droppedRef.current.delete(task.id);
    });
  };

  const handleQuickDispatch = (task: Task) => {
    if (!intakePane || !readDisplayedTask(task)) return;
    const isAdvisor = intakePane.role === 'advisor';
    void runTaskHandoff(task, () => handoffTask(task.id, {
      toPaneId: intakePane.id,
      kind: 'assign',
      message: isAdvisor
        ? `New incoming task "${task.title}": ${task.description || 'Inspect the board and codebase, triage/split if needed, and assign Dev via `24h handoff dev ... --kind assign`.'}`
        : `Work on task "${task.title}": ${task.description || 'Follow repo AGENTS.md conventions and hand off to Review when ready.'}`,
      respectDraftShield: true,
    }));
  };

  const handleQuickReview = (task: Task) => {
    if (reviewPanes.length === 0 || !readDisplayedTask(task)) return;
    const maxRounds = task.maxReviewRounds || activeWorkspace.maxReviewRounds || 2;
    const targets = shouldEscalateReview(task.reviewRound, maxRounds)
      ? [reviewPanes[0]]
      : reviewPanes;
    const message = `Please review task "${task.title}" (round ${task.reviewRound + 1}/${maxRounds}). Focus on real bugs, regressions, and test coverage.`;
    void runTaskHandoff(task, () => Promise.allSettled(
      targets.map((pane) =>
        handoffTask(task.id, {
          fromPaneId: devPane?.id,
          toPaneId: pane.id,
          kind: 'review_request',
          message,
          respectDraftShield: true,
        }),
      ),
    ));
  };

  const handleOpenMergeGate = (task: Task) => {
    setDrawerInitialAction(null);
    setScrollToMergeGate(true);
    setSelectedTaskId(task.id);
  };

  const handleQuickVerdict = (task: Task) => {
    setScrollToMergeGate(false);
    setDrawerInitialAction('verdict');
    setSelectedTaskId(task.id);
  };

  const handleQuickAdvisor = (task: Task) => {
    setScrollToMergeGate(false);
    setDrawerInitialAction('advisor');
    setSelectedTaskId(task.id);
  };

  const handleInlineMerged = (mergedTask: Task, mergedSha?: string) => {
    pushToast({
      title: t('board.merge.toast.mergedTitle'),
      description: `${mergedTask.title}${mergedSha ? ` (${shortSha(mergedSha)})` : ''}`,
      tone: 'success',
    });
    void refreshActiveWorkspace();
  };

  cardActionsRef.current = {
    onAction: handleTaskAction,
    onQuickDispatch: handleQuickDispatch,
    onQuickReview: handleQuickReview,
    onQuickVerdict: handleQuickVerdict,
    onQuickAdvisor: handleQuickAdvisor,
    onOpenMergeGate: handleOpenMergeGate,
    onInlineMerged: handleInlineMerged,
  };

  const handleAckPatrolTasks = async (patrolTasks: Task[]) => {
    if (patrolTasks.length === 0 || ackingPatrols) return;
    // 巡检发现画在分区里，原地看不出完成态：确认后直接离开，不停留
    for (const item of patrolTasks) settleImmediately(item.id);
    setAckingPatrols(true);
    try {
      const updated = await Promise.all(
        patrolTasks.map((item) => updateTask(item.id, { archived: true })),
      );
      if (!ownsBoardSession()) return;
      const count = updated.filter((item) => item?.archived).length;
      const complete = count === patrolTasks.length;
      pushToast({
        title: complete
          ? t('board.patrol.ackToast', { count })
          : t('board.patrol.ackIncomplete', { count, total: patrolTasks.length }),
        tone: complete ? 'info' : 'warning',
      });
    } finally {
      if (ownsBoardSession()) setAckingPatrols(false);
    }
  };

  const handleRestoreArchiveTask = (task: Task) => {
    const currentTask = readDisplayedTask(task);
    if (!currentTask) return;
    if (currentTask.archived) {
      void updateTask(currentTask.id, { archived: false });
    } else if (currentTask.status === 'done') {
      void updateTask(currentTask.id, { status: 'inbox' });
    }
  };

  const isDoneDropTarget = dragOverCol === 'done';
  const scopeOptions: SegmentedOption<TaskScope>[] = TASK_SCOPES.map((scope) => ({
    value: scope,
    label: t(`board.scope.${scope}`),
    'data-testid': `board-scope-${scope}`,
    ...(scope === 'external' && openExternalPrCount > 0
      ? { count: openExternalPrCount, title: t('board.scope.openPrCount', { count: openExternalPrCount }) }
      : {}),
  }));

  const viewTabs: SegmentedOption<BoardViewMode>[] = [
    {
      value: 'board',
      label: t('board.view.board'),
      count: showBoardSkeleton ? undefined : totalActiveCount,
      id: boardTabId,
      controls: boardPanelId,
    },
    {
      value: 'archive',
      label: isDoneDropTarget ? t('board.view.archiveDropHint') : t('board.view.archive'),
      count: isDoneDropTarget || showBoardSkeleton ? undefined : totalArchiveCount,
      id: archiveTabId,
      controls: archivePanelId,
    },
  ];
  const priorityOptions: SegmentedOption<'all' | TaskPriority>[] = PRIORITY_FILTER_OPTIONS.map((opt) => ({
    value: opt.id,
    label: t(opt.labelKey),
  }));
  const assigneeOptions: SelectOption[] = [
    { value: 'all', label: t('board.filter.all') },
    { value: 'unassigned', label: t('board.filter.unassigned') },
    ...workspacePanesSorted.map((pane) => ({ value: pane.id, label: pane.name })),
  ];
  const sourceOptions: SegmentedOption<BoardSourceFilter>[] = BOARD_SOURCE_OPTIONS.map((opt) => ({
    value: opt.id,
    label: t(opt.labelKey),
  }));
  const statusOptions: SegmentedOption<BoardStatusFilter>[] = STATUS_FILTER_OPTIONS.map((opt) => ({
    value: opt.id,
    label: opt.id === 'all' ? t('board.filter.all') : getTaskStatusLabel(opt.id, locale),
  }));

  return (
    <div
      ref={boardRootRef}
      data-testid="board-view"
      inert={Boolean(visibleTaskActionDialog)}
      className="@container flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-x-hidden bg-[var(--bg-app)]"
    >
      <div
        data-testid="board-toolbar"
        className="relative flex w-full min-w-0 shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 overflow-x-clip border-b border-[var(--border-subtle)]/75 bg-[var(--bg-app)] px-3 py-1.5 sm:px-4"
      >
        {/* Dual-View Segmented Switcher: Board | Archive (Archive tab doubles as drop-to-Done target) */}
        <div
          // 归档页签兼作「拖入即完成」的落点：拖放事件在外层按事件是否落在归档页签上分派
          className="contents"
          data-drop-active={isDoneDropTarget ? 'true' : 'false'}
          onDragOver={(e) => {
            if (!archiveTabOf(e.currentTarget)?.contains(e.target as Node)) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            if (dragOverCol !== 'done') setDragOverCol('done');
          }}
          onDragLeave={(e) => {
            const archiveTab = archiveTabOf(e.currentTarget);
            if (!archiveTab?.contains(e.target as Node)) return;
            e.stopPropagation();
            if (!archiveTab.contains(e.relatedTarget as Node | null)) {
              setDragOverCol((cur) => (cur === 'done' ? null : cur));
            }
          }}
          onDrop={(e) => {
            if (!archiveTabOf(e.currentTarget)?.contains(e.target as Node)) return;
            e.stopPropagation();
            handleDropOnColumn(e, 'done');
          }}
        >
          <SegmentedControl
            kind="tabs"
            data-testid="board-view-switcher"
            aria-label={t('board.view.switcherAria')}
            value={viewMode}
            onChange={(next) => (next === 'archive' ? switchToArchiveView() : switchToBoardView())}
            options={viewTabs}
          />
        </div>

        <SegmentedControl
          data-testid="board-scope-switcher"
          aria-label={t('board.scope.label')}
          value={taskScope}
          onChange={setTaskScope}
          options={scopeOptions}
        />

        {/* Compact Filter & Search Popover (Board mode only; Archive view renders its own inline toolbar) */}
        {viewMode === 'board' && (
          <Popover
            aria-label={t('board.toolbar.filter')}
            open={filterOpen}
            onOpenChange={setFilterOpen}
            testId="board-filter-popover"
            minWidth={320}
            trigger={(props) => (
              <Button
                {...props}
                ref={mergeRefs(props.ref, filterTriggerRef)}
                variant="secondary"
                size="md"
                data-testid="board-filter-trigger"
                title={t('board.toolbar.filterTitle')}
              >
                <FilterIcon aria-hidden="true" />
                <span>{t('board.toolbar.filter')}</span>
                {/* 有筛选时标一个 info 圆点；快捷键 / 写在悬停提示里，按钮上不放键帽 */}
                {hasActiveFilter && <StatusDot tone="info" data-testid="board-filter-active-dot" />}
              </Button>
            )}
          >
            <div className="flex flex-col gap-4">
              <SearchInput
                ref={searchInputRef}
                data-testid="board-search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                // 收起弹层时保留搜索词：Esc 直接交给弹层关闭，不先清空（筛选条件留在看板上）
                escapeBehavior="propagate"
                placeholder={t('board.search.placeholder')}
                aria-label={t('board.search.aria')}
                className="w-full"
              />

              <Field label={t('board.field.priority')}>
                <SegmentedControl
                  data-testid="board-filter-priority"
                  value={priorityFilter}
                  onChange={setPriorityFilter}
                  options={priorityOptions}
                />
              </Field>

              <Field label={t('board.field.assignedPane')}>
                <Select
                  data-testid="board-filter-assignee"
                  value={effectiveAssigneeFilter}
                  onChange={setAssigneeFilter}
                  options={assigneeOptions}
                  className="w-full"
                />
              </Field>

              <Field label={t('board.filter.sourceLabel')}>
                <SegmentedControl
                  data-testid="board-filter-source"
                  value={sourceFilter}
                  onChange={setSourceFilter}
                  options={sourceOptions}
                />
              </Field>

              <Field label={t('board.filter.statusLabel')}>
                <SegmentedControl
                  data-testid="board-filter-status"
                  value={statusFilter}
                  onChange={(next) => {
                    setStatusFilter(next);
                    if (next === 'done') {
                      switchToArchiveView('done', { focusSearch: true });
                    }
                  }}
                  options={statusOptions}
                />
              </Field>

              {hasActiveFilter && (
                <Button
                  variant="secondary"
                  size="md"
                  data-testid="board-filter-clear"
                  onClick={() => {
                    clearBoardFilters();
                    searchInputRef.current?.focus();
                  }}
                  className="w-full"
                >
                  {t('board.toolbar.clearFilters')}
                </Button>
              )}
            </div>
          </Popover>
        )}

        {viewMode === 'board' && hasActiveFilter && (
          <div
            data-testid="board-active-filter-bar"
            className="flex min-w-0 max-w-full flex-[1_1_16rem] flex-wrap items-center gap-x-2 gap-y-1 text-12 text-[var(--text-secondary)]"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {sourceFilter !== 'all' && (
                <Badge data-testid="board-active-filter-source">
                  {t('board.filter.activeSourceChip', {
                    value: t(
                      BOARD_SOURCE_OPTIONS.find((opt) => opt.id === sourceFilter)?.labelKey ??
                        'board.source.all',
                    ),
                  })}
                </Badge>
              )}
              {statusFilter !== 'all' && (
                <Badge data-testid="board-active-filter-status">
                  {t('board.filter.activeStatusChip', {
                    value: getTaskStatusLabel(statusFilter, locale),
                  })}
                </Badge>
              )}
              {priorityFilter !== 'all' && (
                <Badge data-testid="board-active-filter-priority">
                  {t('board.filter.activePriorityChip', {
                    value: t(
                      PRIORITY_FILTER_OPTIONS.find((opt) => opt.id === priorityFilter)?.labelKey ??
                        'board.filter.all',
                    ),
                  })}
                </Badge>
              )}
              {effectiveAssigneeFilter !== 'all' && (
                <Badge data-testid="board-active-filter-assignee">
                  {t('board.filter.activeAssigneeChip', {
                    value:
                      effectiveAssigneeFilter === 'unassigned'
                        ? t('board.filter.unassigned')
                        : workspacePanesSorted.find((p) => p.id === effectiveAssigneeFilter)?.name ??
                          effectiveAssigneeFilter,
                  })}
                </Badge>
              )}
              {query && (
                <Badge data-testid="board-active-filter-search" className="max-w-48">
                  <span className="min-w-0 truncate">
                    {t('board.filter.activeSearchChip', { value: search.trim() })}
                  </span>
                </Badge>
              )}
              <span role="status" data-testid="board-filter-results" className="tabular-nums">
                {activeLaneTasks.length || allDoneAndArchivedTasks.length
                  ? t('board.filter.results', { active: activeLaneTasks.length, done: allDoneAndArchivedTasks.length })
                  : t('board.filter.noMatches')}
              </span>
            </div>
            {allDoneAndArchivedTasks.length > 0 && (
              <button
                type="button"
                data-testid="board-show-done-matches"
                className="focus-ring cursor-pointer rounded-sm font-medium text-[var(--accent-fg)] hover:underline"
                onClick={() => {
                  switchToArchiveView('all', { focusSearch: true });
                }}
              >
                {t('board.filter.showDone')}
              </button>
            )}
            <Button
              variant="secondary"
              size="sm"
              data-testid="board-toolbar-clear-filters"
              onClick={() => {
                clearBoardFilters();
                filterTriggerRef.current?.focus();
              }}
            >
              <CloseIcon aria-hidden="true" />
              <span>{t('board.toolbar.clearFilters')}</span>
            </Button>
          </div>
        )}

        {/* Exception-only attention pills consolidated from retired MorningBriefingBar */}
        {hasBoardAttentionChips && (
          <div
            data-testid="board-attention-chips"
            className="ml-auto flex max-w-full flex-wrap items-center gap-1 @[40rem]:shrink-0 @[40rem]:flex-nowrap"
          >
            {boardReadyTasks.length > 0 && (
              <Button
                variant="secondary"
                size="sm"
                data-testid="board-attention-ready"
                onClick={() => handleOpenMergeGate(boardReadyTasks[0]!)}
                title={t('briefing.inspectReadyTitle', { title: boardReadyTasks[0]!.title })}
              >
                <StatusDot tone="ok" />
                <span className="tabular-nums">
                  {t('briefing.readyToMerge', { count: boardReadyTasks.length })}
                </span>
              </Button>
            )}
            {boardBlockedPanes.length > 0 && (
              <Button
                variant="secondary"
                size="sm"
                data-testid="board-attention-blocked"
                onClick={() => jumpToPane(boardBlockedPanes[0]!.paneId)}
                title={t('briefing.jumpPaneTitle', {
                  name: boardBlockedPanes[0]!.name,
                  status: getPaneStatusLabel('blocked', locale),
                })}
              >
                <StatusDot tone="danger" />
                <span className="tabular-nums">
                  {t('briefing.blockedCount', { count: boardBlockedPanes.length })}
                </span>
              </Button>
            )}
            {boardWaitingPanes.length > 0 && (
              <Button
                variant="secondary"
                size="sm"
                data-testid="board-attention-waiting"
                onClick={() => jumpToPane(boardWaitingPanes[0]!.paneId)}
                title={t('briefing.jumpPaneTitle', {
                  name: boardWaitingPanes[0]!.name,
                  status: getPaneStatusLabel('waiting_input', locale),
                })}
              >
                <StatusDot tone="warn" />
                <span className="tabular-nums">
                  {t('briefing.waitingInputCount', { count: boardWaitingPanes.length })}
                </span>
              </Button>
            )}
            {showEscalatedAttentionChip && (
              <Button
                variant="secondary"
                size="sm"
                data-testid="board-attention-escalated"
                onClick={() => setSelectedTaskId(boardEscalatedTasks[0]!.id)}
                title={t('briefing.inspectEscalatedTitle', {
                  title: boardEscalatedTasks[0]!.title,
                })}
              >
                <StatusDot tone="danger" />
                <span className="tabular-nums">
                  {t('briefing.escalatedCount', { count: boardEscalatedTasks.length })}
                </span>
              </Button>
            )}
          </div>
        )}
      </div>

      {/* Task escalation strip */}
      {unackedEscalations.length > 0 && primaryEscalationDisplay && (
        <Banner
          tone="danger"
          data-testid="board-alerts-banner"
          title={
            <span data-testid="board-alerts-count" className="tabular-nums">
              {t('board.alerts.escalatedCount', { count: unackedEscalations.length })}
            </span>
          }
          action={
            <>
              {unackedEscalations[0].taskId && (
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="board-alerts-inspect"
                  onClick={() => {
                    setScrollToMergeGate(false);
                    setSelectedTaskId(unackedEscalations[0].taskId!);
                  }}
                >
                  {t('board.alerts.inspect')}
                </Button>
              )}
              <Button
                variant="secondary"
                size="sm"
                data-testid="board-alerts-ack"
                onClick={() => void ackAlert(unackedEscalations[0].id)}
              >
                <CheckIcon aria-hidden="true" />
                <span>{t('board.alerts.ack')}</span>
              </Button>
            </>
          }
          className="w-full min-w-0 shrink-0 overflow-x-hidden"
        >
          <span
            data-testid="board-alerts-summary"
            title={primaryEscalationDisplay.fullTooltip}
            className="block min-w-0 flex-1 truncate"
          >
            <strong className="font-medium text-[var(--text-primary)]">
              {primaryEscalationDisplay.title}
            </strong>
            {primaryEscalationDisplay.message ? ` · ${primaryEscalationDisplay.message}` : ''}
          </span>
        </Banner>
      )}

      {/* Primary Stage: Full-height 4-lane Kanban Board OR Full-height High-Density Archive Timeline */}
      {viewMode === 'archive' ? (
        <BoardArchiveView
          workspaceId={activeWorkspace.id}
          tasks={scopedTasks}
          nowMs={nowMs}
          selectedTaskId={selectedTaskId}
          search={search}
          onSearchChange={setSearch}
          statusFilter={archiveStatusFilter}
          onStatusFilterChange={(next) => {
            setArchiveStatusFilter(next);
            if (next !== 'done' && statusFilter === 'done') {
              setStatusFilter('all');
            }
          }}
          sourceFilter={sourceFilter}
          onSourceFilterChange={setSourceFilter}
          priorityFilter={priorityFilter}
          onClearPriorityFilter={() => setPriorityFilter('all')}
          assigneeFilter={effectiveAssigneeFilter}
          assigneeLabel={
            effectiveAssigneeFilter === 'all'
              ? undefined
              : effectiveAssigneeFilter === 'unassigned'
                ? t('board.filter.unassigned')
                : workspacePanesSorted.find((p) => p.id === effectiveAssigneeFilter)?.name ??
                  effectiveAssigneeFilter
          }
          onClearAssigneeFilter={() => setAssigneeFilter('all')}
          taskStatusFilter={statusFilter !== 'all' && statusFilter !== 'done' ? statusFilter : 'all'}
          onClearTaskStatusFilter={() => setStatusFilter('all')}
          onClearFilters={clearBoardFilters}
          onSelectTask={(task) => {
            setScrollToMergeGate(false);
            setDrawerInitialAction(null);
            setSelectedTaskId(task.id);
          }}
          onRestoreTask={handleRestoreArchiveTask}
          searchInputRef={archiveSearchInputRef}
          tabId={archiveTabId}
          tabPanelId={archivePanelId}
        />
      ) : (
        <div
          id={boardPanelId}
          role="tabpanel"
          aria-labelledby={boardTabId}
          data-testid="kanban-board"
          className="grid min-h-0 w-full min-w-0 flex-1 grid-cols-1 auto-rows-max content-start gap-3 overflow-x-hidden overflow-y-auto px-3 py-3 sm:px-4 sm:py-3 md:@[26rem]:grid-cols-2 md:@[26rem]:content-stretch md:@[26rem]:gap-x-3 md:@[26rem]:gap-y-4 lg:@[46rem]:grid-cols-4 lg:@[46rem]:auto-rows-auto lg:@[46rem]:gap-0 lg:@[46rem]:overflow-hidden lg:@[46rem]:px-[14px] lg:@[46rem]:py-3"
        >
        {ACTIVE_COLUMNS.map((col, colIndex) => {
          const externalReady = taskScope === 'external' && col.id === 'ready';
          const colTitle = externalReady ? t('board.externalPr.ready') : getTaskStatusLabel(col.id, locale);
          const colSubtitle = externalReady ? undefined : t(col.subtitleKey);
          const colTasks = activeColumnTasksByStatus[col.id];

          const isInboxCol = col.id === 'inbox';
          const primaryInboxTasks = isInboxCol
            ? colTasks.filter((item) => item.source !== 'patrol')
            : colTasks;
          const patrolInboxTasks = isInboxCol
            ? colTasks.filter((item) => item.source === 'patrol')
            : [];

          // 骨架期间列不算空：窄屏单列时不收起
          const isEmptyColumn = !showBoardSkeleton && primaryInboxTasks.length === 0 && patrolInboxTasks.length === 0;
          const isDropTarget = dragOverCol === col.id;
          const collapseEmptySingleCol = isEmptyColumn && !isDropTarget;
          const desktopEdgePadClass =
            colIndex === 0
              ? 'lg:@[46rem]:pl-0 lg:@[46rem]:pr-3'
              : colIndex === ACTIVE_COLUMNS.length - 1
                ? 'lg:@[46rem]:pl-3 lg:@[46rem]:pr-0'
                : 'lg:@[46rem]:px-3';

          return (
            <section
              key={col.id}
              data-testid={`kanban-col-${col.id}`}
              data-empty={isEmptyColumn ? 'true' : 'false'}
              data-collapsed-single-col={collapseEmptySingleCol ? 'true' : 'false'}
              data-drop-active={isDropTarget ? 'true' : 'false'}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (dragOverCol !== col.id) setDragOverCol(col.id);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setDragOverCol((cur) => (cur === col.id ? null : cur));
                }
              }}
              onDrop={(e) => handleDropOnColumn(e, col.id)}
              className={`flex min-h-0 min-w-0 flex-col transition-[background-color,box-shadow,border-color] duration-150 md:@[26rem]:min-h-[13.75rem] lg:@[46rem]:min-h-0 lg:@[46rem]:overflow-hidden ${desktopEdgePadClass} ${
                colIndex > 0 ? 'lg:@[46rem]:border-l lg:@[46rem]:border-[var(--border-subtle)]/55' : ''
              } ${
                isDropTarget
                  ? 'rounded-xl bg-[var(--accent-soft)]/50 ring-1 ring-inset ring-[var(--accent-border)] forced-colors:outline forced-colors:outline-2 forced-colors:outline-[Highlight]'
                  : 'rounded-lg bg-transparent'
              }`}
            >
              {/* Sculpted Column Header */}
              <header
                title={colSubtitle}
                className={`flex h-8 shrink-0 items-center justify-between gap-2 px-0.5 ${
                  collapseEmptySingleCol
                    ? 'border-b border-[var(--border-subtle)]/50 md:@[26rem]:border-b-0'
                    : ''
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <StatusGlyph {...taskStatusGlyph(col.id)} tone="neutral" />
                  <h3 className="truncate text-13 font-medium text-[var(--text-primary)]">
                    {colTitle}
                  </h3>
                  {!showBoardSkeleton && <CountBadge count={colTasks.length} />}
                </div>
                {collapseEmptySingleCol && draggingTaskId && (
                  <span className="truncate text-12 text-[var(--text-faint)] md:@[26rem]:hidden">
                    {t('board.col.dropToMove', { title: colTitle })}
                  </span>
                )}
              </header>

              {/* Card Stack */}
              <div
                data-testid={`kanban-col-body-${col.id}`}
                data-motion-lane={col.id}
                className={`relative space-y-2 px-0.5 pb-2 pt-1.5 lg:@[46rem]:min-h-0 lg:@[46rem]:flex-1 lg:@[46rem]:overflow-y-auto ${
                  collapseEmptySingleCol ? 'hidden md:@[26rem]:block' : ''
                }`.trim()}
              >
                {isDropTarget && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute left-1 right-1 top-0.5 z-10 h-0.5 rounded-full bg-[var(--accent-fg)]"
                  />
                )}

                {showBoardSkeleton ? (
                  <SkeletonGroup className="space-y-2" data-testid={`kanban-col-skeleton-${col.id}`}>
                    {Array.from({ length: BOARD_SKELETON_CARDS[colIndex] ?? 1 }, (_, index) => (
                      <TaskCardSkeleton key={index} index={index} />
                    ))}
                  </SkeletonGroup>
                ) : primaryInboxTasks.length === 0 && patrolInboxTasks.length === 0 ? (
                  isDropTarget || hasActiveFilter ? (
                    <div
                      data-testid={`kanban-col-empty-${col.id}`}
                      className={`flex items-center rounded-lg border border-dashed px-3 py-3 text-12 transition-colors ${
                        isDropTarget
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]/30 text-[var(--accent-fg)]'
                          : 'border-[var(--border-subtle)]/55 text-[var(--text-faint)]/65'
                      }`}
                    >
                      {isDropTarget
                        ? t('board.col.dropToMove', { title: colTitle })
                        : t('board.filter.noMatches')}
                    </div>
                  ) : null
                ) : (
                  <>
                    {primaryInboxTasks.map((task) => (
                      <TaskCard
                        key={task.id}
                        task={task}
                        taskActions={taskActions}
                        workspaceId={activeWorkspace.id}
                        defaultBranch={activeWorkspace.defaultBranch}
                        reviewMode={activeWorkspace.reviewMode}
                        activeReviewRequestRound={latestReviewRequestRoundByTaskId.get(task.id)}
                        panes={activeWorkspace.panes}
                        paneRuntimes={panes}
                        paneStatusSince={paneStatusSince}
                        nowMs={nowMs}
                        isSelected={selectedTaskId === task.id}
                        isDragging={draggingTaskId === task.id}
                        handoffPending={pendingTaskHandoffs.has(task.id)}
                        hasDevPane={Boolean(intakePane)}
                        dispatchTargetName={intakePane?.name}
                        hasReviewPane={Boolean(reviewPane)}
                        hasAdvisorPane={Boolean(advisorPane)}
                        onClick={stableCardClick}
                        onDragStart={stableCardDragStart}
                        onDragEnd={stableCardDragEnd}
                        onQuickDispatch={stableQuickDispatch}
                        onQuickReview={stableQuickReview}
                        onQuickVerdict={stableQuickVerdict}
                        onQuickAdvisor={stableQuickAdvisor}
                        onOpenMergeGate={stableOpenMergeGate}
                        onJumpToPane={jumpToPane}
                        onInlineMerged={stableInlineMerged}
                      />
                    ))}

                    {/* Inbox Built-in 24h Patrol Findings Sub-Section */}
                    {isInboxCol && patrolInboxTasks.length > 0 && (
                      <div
                        data-testid="inbox-patrol-section"
                        className="mt-2 border-t border-[var(--border-subtle)] pt-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5 px-1 pb-1.5">
                          <button
                            type="button"
                            aria-expanded={patrolExpanded}
                            onClick={() => setPatrolExpanded((v) => !v)}
                            className="focus-ring flex min-w-0 cursor-pointer items-center gap-1.5 rounded-sm text-left text-12 font-medium text-[var(--text-secondary)]"
                          >
                            <PatrolIcon aria-hidden="true" className="size-3 shrink-0 text-[var(--warn-fg)]" />
                            <span className="truncate">{t('board.patrol.sectionTitle')}</span>
                            <CountBadge count={patrolInboxTasks.length} />
                            {patrolExpanded ? (
                              <ChevronUpIcon aria-hidden="true" className="size-3 shrink-0 opacity-65" />
                            ) : (
                              <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-65" />
                            )}
                          </button>

                          <Button
                            variant="secondary"
                            size="sm"
                            data-testid="board-ack-all-patrols"
                            disabled={ackingPatrols}
                            title={t('board.patrol.ackAllTitle', { count: patrolInboxTasks.length })}
                            onClick={() => void handleAckPatrolTasks(patrolInboxTasks)}
                          >
                            {t('board.patrol.ackAll')}
                          </Button>
                        </div>

                        {patrolExpanded && (
                          // 巡检发现和普通任务同一张卡：眉行写「巡检」来源，主操作「交给 Dev」旁边是「已知悉」；
                          // 在等你分拣，顶部画强调色条（D41）。不拖动，也不带菜单
                          <div className="flex flex-col gap-2">
                            {patrolInboxTasks.map((pt) => (
                              <div key={pt.id} data-testid={`patrol-finding-${pt.id}`}>
                                <TaskCard
                                  task={pt}
                                  workspaceId={activeWorkspace.id}
                                  defaultBranch={activeWorkspace.defaultBranch}
                                  reviewMode={activeWorkspace.reviewMode}
                                  panes={activeWorkspace.panes}
                                  paneRuntimes={panes}
                                  paneStatusSince={paneStatusSince}
                                  nowMs={nowMs}
                                  isSelected={selectedTaskId === pt.id}
                                  handoffPending={pendingTaskHandoffs.has(pt.id)}
                                  hasDevPane={Boolean(intakePane)}
                                  dispatchTargetName={intakePane?.name}
                                  hasReviewPane={Boolean(reviewPane)}
                                  hasAdvisorPane={Boolean(advisorPane)}
                                  draggable={false}
                                  onClick={stableCardClick}
                                  onQuickDispatch={stableQuickDispatch}
                                  onQuickReview={stableQuickReview}
                                  onAcknowledge={(task) => void handleAckPatrolTasks([task])}
                                  acknowledging={ackingPatrols}
                                />
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            </section>
          );
        })}
        </div>
      )}

      {selectedTask && (
        <TaskDetailDrawer
          key={selectedTask.id}
          task={selectedTask}
          taskActions={taskActions}
          scrollToMergeGate={scrollToMergeGate}
          onMergeGateScrolled={() => setScrollToMergeGate(false)}
          initialAction={drawerInitialAction}
          onInitialActionConsumed={() => setDrawerInitialAction(null)}
          onClose={() => {
            if (visibleTaskActionDialog) return;
            setScrollToMergeGate(false);
            setDrawerInitialAction(null);
            setSelectedTaskId(null);
          }}
        />
      )}

      {visibleTaskActionDialog && createPortal(
        visibleTaskActionDialog.kind === 'transfer' ? (
          <TransferTaskModal
            task={visibleTaskActionDialog.task}
            targets={transferTargets}
            onTransfer={async (payload) => {
              const task = readDisplayedTask(visibleTaskActionDialog.task);
              if (task) await transferTask(task.id, payload);
            }}
            onClose={closeTaskActionDialog}
          />
        ) : (
          <DeleteTaskDialog
            task={visibleTaskActionDialog.task}
            onDelete={async () => {
              const task = readDisplayedTask(visibleTaskActionDialog.task);
              if (task) await deleteTask(task.id);
            }}
            onClose={closeTaskActionDialog}
          />
        ),
        document.body,
      )}
    </div>
  );
}
