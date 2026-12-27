import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleCheck,
  CircleDashed,
  CircleDot,
  Clock,
  FileText,
  Filter,
  LoaderCircle,
  Plus,
  Radar,
  Search,
  Send,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  isExternalPrTask,
  orderId,
  type Alert,
  type Task,
  type TaskPriority,
  type TaskStatus,
} from '@24hours/shared';
import { useI18n, type Locale, type TranslationKey, type TranslationParams } from '../../i18n';
import { useAppStore, type BoardSourceFilter, type BoardStatusFilter } from '../../store/appStore';
import { apiClient } from '../../api/client';
import { draftKey, useDetailDraftIds, useTaskDraftKeys } from '../../store/windowDrafts';
import { orderPanesByWorkspace } from '../../utils/attention';
import { canReceiveTaskPrompt, dispatchPolicy, isPendingDelivery } from '../../utils/deliveries';
import { computeMorningBriefingStats } from '../../utils/briefing';
import {
  formatRelativeTime,
  getPaneStatusLabel,
  getTaskStatusLabel,
  shortSha,
} from '../../utils/format';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { hasExternalBlockingModal } from '../common/overlayStack';
import { TaskAttentionButton } from '../common/TaskAttentionButton';
import { placePopup } from '../common/placePopup';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import {
  BOARD_SOURCE_OPTIONS,
  ARCHIVE_PAGE_SIZE,
  BoardArchiveView,
  matchesArchiveSearch,
  matchesBoardSourceFilter,
  type ArchiveStatusFilter,
} from './BoardArchiveView';
import { dispatchTaskReview, runTaskHandoff, usePendingTaskHandoffs } from './pendingTaskHandoffs';
import type { TaskActions } from './TaskActionsMenu';
import { TaskCard } from './TaskCard';
import { TaskDetailDrawer } from './TaskDetailDrawer';
import { TransferTaskModal } from './TransferTaskModal';

interface BoardViewProps {
  newTaskModalOpen: boolean;
  onNewTask?: () => void;
  onOpenDigest?: () => void;
}

interface TaskActionDialog {
  kind: 'delete' | 'transfer';
  task: Task;
  trigger: HTMLButtonElement;
}

const ACTIVE_COLUMNS: Array<{
  id: Exclude<TaskStatus, 'done'>;
  subtitleKey: TranslationKey;
  icon: LucideIcon;
  iconClass: string;
}> = [
  {
    id: 'inbox',
    subtitleKey: 'board.col.inbox.subtitle',
    icon: CircleDashed,
    iconClass: 'text-[var(--text-muted)]',
  },
  {
    id: 'active',
    subtitleKey: 'board.col.active.subtitle',
    icon: LoaderCircle,
    iconClass: 'text-sky-600/85 dark:text-sky-400/85',
  },
  {
    id: 'review',
    subtitleKey: 'board.col.review.subtitle',
    icon: CircleDot,
    iconClass: 'text-amber-600/85 dark:text-amber-400/85',
  },
  {
    id: 'ready',
    subtitleKey: 'board.col.ready.subtitle',
    icon: CircleCheck,
    iconClass: 'text-emerald-600/85 dark:text-emerald-400/85',
  },
];

const PRIORITY_FILTER_OPTIONS: Array<{
  id: 'all' | TaskPriority;
  labelKey: TranslationKey;
  dotClass?: string;
}> = [
  { id: 'all', labelKey: 'board.filter.all' },
  { id: 'urgent', labelKey: 'board.filter.urgent', dotClass: 'bg-rose-500' },
  { id: 'high', labelKey: 'board.filter.high', dotClass: 'bg-amber-500' },
  { id: 'medium', labelKey: 'board.filter.medium' },
  { id: 'low', labelKey: 'board.filter.low' },
];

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
      open
      manageFocus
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

export function BoardView({ newTaskModalOpen, onNewTask, onOpenDigest }: BoardViewProps) {
  const { locale, t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const hasDraft = useTaskDraftKeys(useAppStore(s => draftKey(s))).length > 0;
  const draftIds = useDetailDraftIds(useAppStore(s => draftKey(s, 'detail')));
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId);
  const workspaces = useAppStore((s) => s.workspaces);
  const panes = useAppStore((s) => s.panes);
  const paneStatusSince = useAppStore((s) => s.paneStatusSince);
  const tasks = useAppStore((s) => s.tasks);
  const handoffs = useAppStore((s) => s.handoffs);
  const deliveries = useAppStore(s => s.outstandingDeliveries ?? s.handoffs);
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
    setInspectedAlertId(null);
    setArchiveWorkspaceId(null);
    setTaskScope('development');
    setArchiveStatusFilter('all');
    setFilterOpen(false);
    setSearch('');
    setPriorityFilter('all');
    setAssigneeFilter('all');
    setSourceFilter('all');
    setStatusFilter('all');
    return () => {
      boardSession.active = false;
    };
  }, [boardSession]);

  const [archiveWorkspaceId, setArchiveWorkspaceId] = useState<string | null>(null);
  const viewMode = boardWorkspaceId && archiveWorkspaceId === boardWorkspaceId ? 'archive' : 'board';
  const [taskScope, setTaskScope] = useState<TaskScope>('development');
  const [archiveStatusFilter, setArchiveStatusFilter] = useState<ArchiveStatusFilter>('all');
  const [filterOpen, setFilterOpen] = useState(false);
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
  const history = useAppStore(s => boardWorkspaceId ? s.workspaceSummaries[boardWorkspaceId]?.taskHistory : undefined);
  const target = !selectedTask && selectedTaskId && history?.some(h => h.id === selectedTaskId) ? selectedTaskId : null;
  const selectedScope = selectedTask ? (isExternalPrTask(selectedTask) ? 'external' : 'development') : undefined;
  const selectedInArchive = selectedTask?.archived || selectedTask?.status === 'done';
  useLayoutEffect(() => {
    if (!selectedScope) return;
    setTaskScope((current) => current === 'all' ? current : selectedScope);
    if (selectedScope !== 'external') return;
    setArchiveWorkspaceId(selectedInArchive ? boardWorkspaceId : null);
    setSearch('');
    setPriorityFilter('all');
    setAssigneeFilter('all');
    setSourceFilter('all');
    setStatusFilter('all');
    setArchiveStatusFilter('all');
  }, [selectedTask?.id, selectedScope, selectedInArchive, boardWorkspaceId]);

  const { scopedTasks, openExternalPrCount, hasExternalTasks } = useMemo(() => {
    const visible: Task[] = taskScope === 'all' ? tasks : [];
    let count = 0;
    let hasExternalTasks = false;
    for (const task of tasks) {
      const external = isExternalPrTask(task);
      if (external) hasExternalTasks = true;
      if (external && !task.archived && task.status !== 'done') count += 1;
      if (taskScope !== 'all' && (taskScope === 'external') === external) visible.push(task);
    }
    return { scopedTasks: visible, openExternalPrCount: count,
      hasExternalTasks: hasExternalTasks || Boolean(history?.some(entry => entry.external)) };
  }, [tasks, taskScope, history]);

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
  const filterKey = [
    boardWorkspaceId, viewMode, taskScope, archiveStatusFilter, statusFilter,
    search, sourceFilter, priorityFilter, effectiveAssigneeFilter,
  ].join('\0');
  const [previousFilterKey, setPreviousFilterKey] = useState(filterKey);
  const [historyWindow, setHistoryWindow] = useState(ARCHIVE_PAGE_SIZE);
  const [failedRequest, setFailedRequest] = useState<string | null>(null);
  if (previousFilterKey !== filterKey) {
    setPreviousFilterKey(filterKey);
    setHistoryWindow(ARCHIVE_PAGE_SIZE);
    setFailedRequest(null);
  }

  const archiveSegment = viewMode === 'archive' ? archiveStatusFilter : 'all';
  const openStatus = statusFilter !== 'all' && statusFilter !== 'done';
  const needsDetails = Boolean(search.trim()) || openStatus || priorityFilter !== 'all' ||
    effectiveAssigneeFilter !== 'all' || sourceFilter !== 'all';
  const { historyCounts, unsearched, pageIds, readyLimit } = useMemo(() => {
    const historyCounts = { all: 0, done: 0, archived: 0 };
    for (const task of scopedTasks) {
      if (task.archived) historyCounts.archived++;
      else if (task.status === 'done') historyCounts.done++;
    }
    const pageIds: string[] = [];
    let unsearched = false;
    let readyLimit = historyWindow;
    if (history?.length) {
      const loaded = new Map<string, Task>();
      for (const task of tasks) loaded.set(task.id, task);
      let rank = 0;
      // Count positions before dropping cached IDs. A bound task may be far beyond this page.
      for (const entry of history) {
        const task = loaded.get(entry.id);
        if (task && !task.archived && task.status !== 'done') continue;
        const external = task ? isExternalPrTask(task) : entry.external;
        if (taskScope !== 'all' && external !== (taskScope === 'external')) continue;
        const archived = task ? Boolean(task.archived) : entry.archived;
        const segment = archived ? 'archived' : 'done';
        if (!task) historyCounts[segment]++;
        if (archiveSegment !== 'all' && archiveSegment !== segment) continue;
        if (openStatus && !archived) continue;
        if (!task) {
          unsearched = true;
          if (viewMode === 'archive' && (needsDetails || rank < historyWindow)) {
            if (!pageIds.length) readyLimit = needsDetails ? 0 : rank;
            if (pageIds.length < ARCHIVE_PAGE_SIZE) pageIds.push(entry.id);
          }
        }
        rank++;
      }
    }
    historyCounts.all = historyCounts.done + historyCounts.archived;
    return { historyCounts, unsearched, pageIds, readyLimit };
  }, [history, tasks, scopedTasks, taskScope, archiveSegment, openStatus, viewMode, needsDetails, historyWindow]);

  const requestKey = target ?? pageIds[0];
  const historyFailed = failedRequest === requestKey;
  useEffect(() => {
    if (!boardWorkspaceId || historyFailed || !requestKey) return;
    const controller = new AbortController();
    const ids = target ? [target] : pageIds;
    void apiClient.getHistoryTasks(boardWorkspaceId, ids, controller.signal).then(page => {
      if (!boardSession.active || controller.signal.aborted) return;
      useAppStore.setState(state => {
        if (state.activeWorkspaceId !== boardWorkspaceId || state.activeWorkspace?.id !== boardWorkspaceId) return state;
        const summary = state.workspaceSummaries[boardWorkspaceId];
        if (summary?.taskHistory !== history) return state;
        const known = new Set(state.tasks.map(t => t.id));
        const added = page.tasks.filter(t => !known.has(t.id));
        const missing = new Set(ids);
        for (const t of page.tasks) missing.delete(t.id);
        return {
          tasks: added.length ? [...state.tasks, ...added] : state.tasks,
          ...(target && state.selectedTaskId === target && missing.has(target) && !known.has(target)
            ? { selectedTaskId: null } : {}),
          ...(missing.size && summary ? { workspaceSummaries: { ...state.workspaceSummaries, [boardWorkspaceId]: {
            ...summary, taskHistory: history?.filter(t => !missing.has(t.id)),
          } } } : {}),
        };
      });
    }).catch(() => { if (!controller.signal.aborted) setFailedRequest(requestKey); });
    return () => controller.abort();
  }, [boardSession, boardWorkspaceId, target, history, historyFailed, requestKey, pageIds]);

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
      setArchiveWorkspaceId(boardWorkspaceId);
      setArchiveStatusFilter('done');
      setFilterOpen(false);
    } else {
      setArchiveWorkspaceId(null);
      setArchiveStatusFilter('all');
    }
    if (boardFilterPreset.source === 'patrol') {
      setTaskScope('development');
      setPatrolExpanded(true);
    }
    consumeBoardFilterPreset(boardFilterPreset.seq);
  }, [boardFilterPreset, consumeBoardFilterPreset, boardWorkspaceId]);

  const [inspectedAlertId, setInspectedAlertId] = useState<string | null>(null);
  const [patrolExpanded, setPatrolExpanded] = useState(true);
  const [ackingPatrols, setAckingPatrols] = useState(false);

  const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null);
  const [dragOverCol, setDragOverCol] = useState<TaskStatus | null>(null);
  const drawerRequest = useAppStore(s => s.taskDrawerRequest);
  const consumeDrawerRequest = useAppStore(s => s.consumeTaskDrawerRequest);
  const drawerAction = drawerRequest?.taskId === selectedTask?.id ? drawerRequest?.action : undefined;

  const searchInputRef = useRef<HTMLInputElement>(null);
  const archiveSearchInputRef = useRef<HTMLInputElement>(null);
  const filterPopoverRef = useRef<HTMLDivElement>(null);
  const filterPanelRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const filterTriggerRef = useRef<HTMLButtonElement>(null);
  const boardTabRef = useRef<HTMLButtonElement>(null);
  const archiveTabRef = useRef<HTMLButtonElement>(null);
  const pendingArchiveFocusRef = useRef(false);
  const previousTaskActionDialog = useRef<TaskActionDialog | null>(null);

  useLayoutEffect(() => {
    if (viewMode === 'archive' && pendingArchiveFocusRef.current) {
      pendingArchiveFocusRef.current = false;
      const focusTarget = archiveSearchInputRef.current ?? archiveTabRef.current;
      focusTarget?.focus();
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
        archiveSearchInputRef.current?.scrollIntoView?.({ block: 'nearest' });
        archiveSearchInputRef.current?.select();
        return;
      }
      setFilterOpen(true);
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [newTaskModalOpen, selectedTaskId, visibleTaskActionDialog, viewMode]);

  useLayoutEffect(() => {
    const trigger = filterTriggerRef.current;
    const panel = filterPanelRef.current;
    const toolbar = toolbarRef.current;
    if (!filterOpen || !trigger || !panel || !toolbar) return;
    // The shortcut also works when a wrapped toolbar has scrolled past the trigger.
    trigger.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    const position = () => {
      if (!placePopup(trigger, panel, { minWidth: Math.min(320, toolbar.clientWidth - 16), maxHeight: 512 })) {
        setFilterOpen(false);
      }
    };
    position();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(position) : undefined;
    observer?.observe(toolbar);
    observer?.observe(trigger);
    const visibility = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver(
      ([entry]) => { if (entry && !entry.isIntersecting) setFilterOpen(false); },
      { root: toolbar },
    );
    visibility?.observe(trigger);
    toolbar.addEventListener('scroll', position);
    window.addEventListener('resize', position);
    window.visualViewport?.addEventListener('resize', position);
    window.visualViewport?.addEventListener('scroll', position);
    return () => {
      observer?.disconnect();
      visibility?.disconnect();
      toolbar.removeEventListener('scroll', position);
      window.removeEventListener('resize', position);
      window.visualViewport?.removeEventListener('resize', position);
      window.visualViewport?.removeEventListener('scroll', position);
    };
  }, [filterOpen]);

  // Leave the selected filters applied when focus moves back to the board.
  useEffect(() => {
    if (!filterOpen) return;
    // Closing moves the results into the toolbar. Wait for the click target to be
    // settled before that reflow, including when mousedown focuses an outside button.
    let mouseDown = false;
    const startPress = () => { mouseDown = true; };
    const endPress = () => { mouseDown = false; };
    const dismissOutside = (event: Event) => {
      if (!filterPopoverRef.current?.contains(event.target as Node)) setFilterOpen(false);
    };
    const onFocusIn = (event: FocusEvent) => {
      if (!mouseDown) dismissOutside(event);
    };
    document.addEventListener('mousedown', startPress, true);
    document.addEventListener('mouseup', endPress, true);
    window.addEventListener('blur', endPress);
    document.addEventListener('click', dismissOutside, true);
    document.addEventListener('dragstart', dismissOutside, true);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('mousedown', startPress, true);
      document.removeEventListener('mouseup', endPress, true);
      window.removeEventListener('blur', endPress);
      document.removeEventListener('click', dismissOutside, true);
      document.removeEventListener('dragstart', dismissOutside, true);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, [filterOpen]);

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
    () => computeMorningBriefingStats(scopedTasks, orderedPanes, deliveries),
    [scopedTasks, orderedPanes, deliveries],
  );
  const query = deferredSearch.trim().toLowerCase();
  const hasActiveFilter =
    Boolean(search.trim()) ||
    priorityFilter !== 'all' ||
    effectiveAssigneeFilter !== 'all' ||
    sourceFilter !== 'all' ||
    statusFilter !== 'all';

  const {
    totalActiveCount,
    activeMatches,
    matchedHistory,
    activeColumnTasksByStatus,
    activeTaskIdsInWorkspace,
  } = useMemo(() => {
    let activeCount = 0;
    let activeMatches = 0;
    const matchedHistory: Task[] = [];
    const activeIds = new Set<string>();
    const byCol: Record<Exclude<TaskStatus, 'done'>, Array<{ task: Task; updatedMs: number }>> = {
      inbox: [],
      active: [],
      review: [],
      ready: [],
    };

    for (const task of scopedTasks) {
      const isHistory = task.status === 'done' || Boolean(task.archived);
      if (isHistory) {
        if (unsearched && (viewMode === 'board' || needsDetails)) continue;
        if (viewMode === 'board' && !hasActiveFilter) continue;
        if (archiveSegment !== 'all' && Boolean(task.archived) !== (archiveSegment === 'archived')) continue;
      } else {
        activeCount += 1;
        if (task.workspaceId === boardWorkspaceId) {
          activeIds.add(task.id);
        }
        if (viewMode === 'archive') continue;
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
      if (query && !matchesArchiveSearch(task, query)) continue;

      if (isHistory) {
        matchedHistory.push(task);
      } else {
        activeMatches++;
        byCol[task.status as Exclude<TaskStatus, 'done'>].push({
          task,
          updatedMs: Date.parse(task.updatedAt) || 0,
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
      activeMatches,
      matchedHistory,
      activeColumnTasksByStatus: sortedByCol,
      activeTaskIdsInWorkspace: activeIds,
    };
  }, [
    scopedTasks,
    viewMode,
    hasActiveFilter,
    needsDetails,
    unsearched,
    archiveSegment,
    boardWorkspaceId,
    priorityFilter,
    effectiveAssigneeFilter,
    sourceFilter,
    statusFilter,
    query,
  ]);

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
    (taskId?: string, action?: 'feedback') => {
      if (!taskId) return;
      setSelectedTaskId(taskId, action);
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

  const agents = activeWorkspace.panes.filter(canReceiveTaskPrompt);
  const devPane = agents.find(p => p.role === 'dev');
  const reviewPanes = agents.filter(p => p.role === 'review');
  const reviewPane = reviewPanes[0];
  const advisorPane = agents.find(p => p.role === 'advisor');
  const hasAdvisor = activeWorkspace.panes.some(p => p.role === 'advisor');
  // Unified intake entrypoint: prefer Advisor when configured; fall back to Dev otherwise.
  const intakePane = advisorPane ?? devPane;
  // Keep Advisor intake separate from the developer linked to an inbox card.
  const intakeFor = (task: Task) => agents.find(pane =>
    pane.id === task.assignedPaneId && pane.role === intakePane?.role) ?? intakePane;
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
    setArchiveWorkspaceId(null);
    if (statusFilter === 'done') {
      setStatusFilter('all');
    }
  };

  const switchToArchiveView = (
    nextArchiveStatus?: ArchiveStatusFilter,
    options?: { focusSearch?: boolean },
  ) => {
    setFilterOpen(false);
    if (options?.focusSearch) {
      pendingArchiveFocusRef.current = true;
    }
    setArchiveWorkspaceId(boardWorkspaceId);
    if (nextArchiveStatus !== undefined) {
      setArchiveStatusFilter(nextArchiveStatus);
    }
  };

  const filterResults = viewMode === 'board' && hasActiveFilter && (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[0.6875rem] text-[var(--text-secondary)]">
      <span role="status" data-testid="board-filter-results" className="tabular-nums">
        {unsearched
          ? t('board.filter.boardOnly', { active: activeMatches })
          : activeMatches || matchedHistory.length
            ? t('board.filter.results', { active: activeMatches, done: matchedHistory.length })
            : t('board.filter.noMatches')}
      </span>
      {(unsearched || matchedHistory.length > 0) && (
        <button
          type="button"
          data-testid="board-show-done-matches"
          className="focus-ring min-h-6 cursor-pointer rounded-sm font-medium text-[var(--accent-fg)] hover:underline"
          onClick={() => switchToArchiveView('all', { focusSearch: true })}
        >
          {t(unsearched ? 'board.filter.searchHistory' : 'board.filter.showDone')}
        </button>
      )}
    </div>
  );

  // Avoid double red banners & conflicting counts: hide toolbar escalated chip while unread
  // escalation banner is visible; keep it quietly as fallback once all escalation alerts are acked.
  const showEscalatedAttentionChip =
    boardEscalatedTasks.length > 0 && unackedEscalations.length === 0;
  const attentionCounts = [
    boardAttention.requirementTasks.length, boardAttention.deliveryTasks.length,
    boardReadyTasks.length, boardBlockedPanes.length, boardWaitingPanes.length,
    showEscalatedAttentionChip ? boardEscalatedTasks.length : 0,
  ].filter(Boolean);
  const hasBoardAttentionChips = attentionCounts.length > 0;
  const consolidateAttention = Boolean(onOpenDigest && attentionCounts.length > 2);
  const attentionTotal = attentionCounts.reduce((sum, n) => sum + n, 0);
  const alertIndex = Math.max(0, unackedEscalations.findIndex(alert => alert.id === inspectedAlertId));
  const primaryAlert = unackedEscalations[alertIndex];
  const primaryEscalationDisplay = primaryAlert ? formatEscalationAlertDisplay(primaryAlert, locale, t) : null;
  const stepAlert = (step: number) => {
    const index = (alertIndex + step + unackedEscalations.length) % unackedEscalations.length;
    setInspectedAlertId(unackedEscalations[index]!.id);
  };

  const handleDropOnColumn = (e: DragEvent<HTMLElement>, targetStatus: TaskStatus) => {
    e.preventDefault();
    const taskId = e.dataTransfer.getData('text/plain') || draggingTaskId;
    setDragOverCol(null);
    setDraggingTaskId(null);
    if (!taskId) return;
    const task = tasks.find((item) => item.id === taskId);
    if (!task || orderId(task)) return;
    const restore = task.archived && targetStatus !== 'done';
    if (task.status === targetStatus && !restore) return;
    void updateTask(task.id, {
      status: targetStatus,
      ...(restore ? { archived: false } : {}),
    });
  };

  const handleQuickDispatch = (task: Task) => {
    const recipient = intakeFor(task);
    if (!recipient || !readDisplayedTask(task)) return;
    const isAdvisor = recipient.role === 'advisor';
    void runTaskHandoff(task, () => handoffTask(task.id, {
      toPaneId: recipient.id,
      kind: 'assign',
      message: isAdvisor
        ? `New incoming task "${task.title}": ${task.description || 'Inspect the board and codebase, triage/split if needed, and assign Dev via `24h handoff dev ... --kind assign`.'}`
        : `Work on task "${task.title}": ${task.description || 'Follow repo AGENTS.md conventions and hand off to Review when ready.'}`,
      ...dispatchPolicy(recipient),
    }));
  };

  const handleQuickReview = (task: Task) => {
    if (reviewPanes.length === 0 || !readDisplayedTask(task)) return;
    void dispatchTaskReview(task, activeWorkspace, devPane, reviewPanes, handoffTask);
  };

  const handleOpenMergeGate = (task: Task) => {
    // A slow inline preview must not replace a different task the user has
    // since opened, or navigate back after a workspace switch.
    const state = useAppStore.getState();
    if (!ownsBoardSession() || !readDisplayedTask(task) ||
        (state.selectedTaskId && state.selectedTaskId !== task.id)) return;
    setSelectedTaskId(task.id, 'merge');
  };
  const handleQuickVerdict = (task: Task) => setSelectedTaskId(task.id, 'verdict');
  const handleQuickAdvisor = (task: Task) => setSelectedTaskId(task.id, 'advisor');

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

  return (
    <div
      data-testid="board-view"
      inert={Boolean(visibleTaskActionDialog)}
      className="@container flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-x-hidden bg-[var(--bg-app)]"
    >
      {/* Share the available height with the list even when filters and alerts wrap. */}
      <div
        ref={toolbarRef}
        className={`min-h-0 shrink-0 overflow-y-auto overscroll-contain ${viewMode === 'archive' ? 'max-h-[30%]' : 'max-h-[40%]'}`}
      >
      <div
        data-testid="board-toolbar"
        className="relative flex w-full min-w-0 shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 overflow-x-clip border-b border-[var(--border-subtle)]/75 bg-[var(--bg-app)] px-3 py-1.5 sm:px-4 [@media(max-height:28rem)]:py-1"
      >
        {/* Dual-View Segmented Switcher: Board | Archive (Archive tab doubles as drop-to-Done target) */}
        <div
          role="tablist"
          data-testid="board-view-switcher"
          aria-label={t('board.view.switcherAria')}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
              e.preventDefault();
              const goArchive =
                e.key === 'End' ||
                (e.key !== 'Home' && viewMode === 'board');
              if (goArchive) {
                switchToArchiveView();
                archiveTabRef.current?.focus();
              } else {
                switchToBoardView();
                boardTabRef.current?.focus();
              }
            }
          }}
          className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 p-0.5"
        >
          <button
            ref={boardTabRef}
            type="button"
            role="tab"
            data-testid="board-view-tab-board"
            aria-selected={viewMode === 'board'}
            tabIndex={viewMode === 'board' ? 0 : -1}
            onClick={switchToBoardView}
            className={`focus-ring inline-flex h-6 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-sm border px-2 text-[0.71875rem] font-medium transition ${
              viewMode === 'board'
                ? 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs dark:border-[var(--border-default)] dark:bg-[var(--bg-elevated)] forced-colors:border-[Highlight]'
                : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            <span>{t('board.view.board')}</span>
            <span
              data-testid="board-view-count-board"
              className={`font-mono-code tabular-nums text-[0.65625rem] font-normal ${
                viewMode === 'board' ? 'text-[var(--text-secondary)]' : 'text-[var(--text-faint)]'
              }`}
            >
              {totalActiveCount}
            </span>
          </button>

          <button
            ref={archiveTabRef}
            type="button"
            role="tab"
            data-testid="board-view-tab-archive"
            aria-selected={viewMode === 'archive'}
            data-drop-active={isDoneDropTarget ? 'true' : 'false'}
            tabIndex={viewMode === 'archive' ? 0 : -1}
            title={isDoneDropTarget ? t('board.view.archiveDropHint') : undefined}
            onClick={() => switchToArchiveView()}
            onDragOver={(e) => {
              e.preventDefault();
              e.stopPropagation();
              e.dataTransfer.dropEffect = 'move';
              if (dragOverCol !== 'done') setDragOverCol('done');
            }}
            onDragLeave={(e) => {
              e.stopPropagation();
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDragOverCol((cur) => (cur === 'done' ? null : cur));
              }
            }}
            onDrop={(e) => {
              e.stopPropagation();
              handleDropOnColumn(e, 'done');
            }}
            className={`focus-ring inline-flex h-6 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-sm border px-2 text-[0.71875rem] font-medium transition ${
              isDoneDropTarget
                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-fg)] ring-1 ring-inset ring-[var(--accent-border)] forced-colors:border-[Highlight]'
                : viewMode === 'archive'
                  ? 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs dark:border-[var(--border-default)] dark:bg-[var(--bg-elevated)] forced-colors:border-[Highlight]'
                  : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            <span>{isDoneDropTarget ? t('board.view.archiveDropHint') : t('board.view.archive')}</span>
            {!isDoneDropTarget && (
              <span
                data-testid="board-view-count-archive"
                className={`font-mono-code tabular-nums text-[0.65625rem] font-normal ${
                  viewMode === 'archive' ? 'text-[var(--text-secondary)]' : 'text-[var(--text-faint)]'
                }`}
              >
                {historyCounts.all}
              </span>
            )}
          </button>
        </div>

        {(hasExternalTasks || taskScope !== 'development') && <div
          role="group"
          aria-label={t('board.scope.label')}
          className="inline-flex min-w-0 shrink-0 items-center gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 p-0.5"
        >
          {TASK_SCOPES.map((scope) => (
            <button
              key={scope}
              type="button"
              aria-pressed={scope === taskScope}
              data-testid={`board-scope-${scope}`}
              onClick={() => setTaskScope(scope)}
              className={`focus-ring inline-flex h-6 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-sm border px-2 text-[0.71875rem] font-medium transition ${
                scope === taskScope
                  ? 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs dark:border-[var(--border-default)] dark:bg-[var(--bg-elevated)] forced-colors:border-[Highlight]'
                  : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t(`board.scope.${scope}`)}
              {scope === 'external' && openExternalPrCount > 0 && (
                <span
                  aria-label={t('board.scope.openPrCount', { count: openExternalPrCount })}
                  data-testid="board-open-external-pr-count"
                  className="rounded-full bg-[var(--accent-soft)] px-1 tabular-nums text-[0.625rem] leading-4 text-[var(--accent-fg)]"
                >
                  {openExternalPrCount}
                </span>
              )}
            </button>
          ))}
        </div>}

        {/* Compact Filter & Search Popover (Board mode only; Archive view renders its own inline toolbar) */}
        {viewMode === 'board' && (
          <div
            ref={filterPopoverRef}
            onKeyDown={(event) => {
              if (!filterOpen || event.key !== 'Escape' || isImeComposingEvent(event.nativeEvent)) return;
              event.preventDefault();
              event.stopPropagation();
              setFilterOpen(false);
              filterTriggerRef.current?.focus();
            }}
            className="shrink-0"
          >
            <button
              type="button"
              ref={filterTriggerRef}
              data-testid="board-filter-trigger"
              aria-expanded={filterOpen}
              aria-haspopup="dialog"
              onClick={() => {
                setFilterOpen((open) => {
                  const next = !open;
                  if (next) {
                    window.requestAnimationFrame(() => searchInputRef.current?.focus());
                  }
                  return next;
                });
              }}
              title={t('board.toolbar.filterTitle')}
              className={`focus-ring inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md border px-2 text-[0.71875rem] font-medium transition ${
                hasActiveFilter || filterOpen
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-fg)]'
                  : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] forced-colors:border-[ButtonText]'
              }`}
            >
              <Filter className="h-3 w-3 shrink-0" />
              <span>{t('board.toolbar.filter')}</span>
              {hasActiveFilter ? (
                <span
                  data-testid="board-filter-active-dot"
                  className="h-1.5 w-1.5 rounded-full bg-rose-500"
                />
              ) : (
                <kbd
                  aria-hidden="true"
                  className="font-mono-code hidden rounded border border-[var(--border-subtle)]/80 bg-[var(--bg-surface)]/75 px-1 text-[0.59375rem] leading-tight text-[var(--text-faint)] @[34rem]:inline"
                >
                  /
                </kbd>
              )}
            </button>

            {filterOpen && (
              <div
                ref={filterPanelRef}
                data-testid="board-filter-popover"
                role="dialog"
                aria-label={t('board.toolbar.filter')}
                className="fixed z-30 overflow-y-auto overscroll-contain rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-2.5 shadow-xl"
              >
                  <div className="relative flex items-center">
                    <Search
                      aria-hidden="true"
                      className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]"
                    />
                    <input
                      ref={searchInputRef}
                      type="text"
                      data-testid="board-search"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder={t('board.search.placeholder')}
                      aria-label={t('board.search.aria')}
                      className="focus-ring h-7 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-8 pr-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-fg)]"
                    />
                    {search && (
                      <button
                        type="button"
                        onClick={() => {
                          setSearch('');
                          searchInputRef.current?.focus();
                        }}
                        aria-label={t('board.search.clearAria')}
                        className="focus-ring absolute right-1.5 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>

                  {filterResults && <div className="mt-2">{filterResults}</div>}
                  <div className="mt-2.5">
                    <div className="mb-1 text-[0.625rem] font-medium uppercase tracking-wider text-[var(--text-faint)]">
                      {t('board.field.priority')}
                    </div>
                    <div
                      role="group"
                      aria-label={t('board.filter.priorityAria')}
                      className="flex flex-wrap gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5"
                    >
                      {PRIORITY_FILTER_OPTIONS.map((opt) => {
                        const active = priorityFilter === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            data-testid={`board-priority-${opt.id}`}
                            aria-pressed={active}
                            onClick={() => setPriorityFilter(opt.id)}
                            className={`focus-ring inline-flex min-h-6 flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-sm px-1 text-[0.6875rem] font-medium transition ${
                              active
                                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-subtle)] dark:bg-[var(--bg-elevated)] dark:ring-[var(--border-default)]'
                                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            {opt.dotClass && (
                              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${opt.dotClass}`} />
                            )}
                            <span>{t(opt.labelKey)}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="mt-2.5">
                    <div className="mb-1 text-[0.625rem] font-medium uppercase tracking-wider text-[var(--text-faint)]">
                      {t('board.field.assignedPane')}
                    </div>
                    <div
                      role="group"
                      aria-label={t('board.filter.assigneeAria')}
                      className="flex flex-wrap gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5"
                    >
                      {[
                        { id: 'all', label: t('board.filter.all') },
                        { id: 'unassigned', label: t('board.filter.unassigned') },
                        ...workspacePanesSorted.map((pane) => ({ id: pane.id, label: pane.name })),
                      ].map((opt) => {
                        const active = effectiveAssigneeFilter === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            data-testid={`board-assignee-${opt.id}`}
                            aria-pressed={active}
                            onClick={() => setAssigneeFilter(opt.id)}
                            title={opt.label}
                            className={`focus-ring inline-flex min-h-6 min-w-0 max-w-full items-center justify-center rounded-sm px-1.5 text-[0.6875rem] font-medium transition ${
                              active
                                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-subtle)] dark:bg-[var(--bg-elevated)] dark:ring-[var(--border-default)]'
                                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            <span className="truncate">{opt.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="mt-2.5">
                    <div className="mb-1 text-[0.625rem] font-medium uppercase tracking-wider text-[var(--text-faint)]">
                      {t('board.filter.sourceLabel')}
                    </div>
                    <div
                      role="group"
                      aria-label={t('board.filter.sourceAria')}
                      className="flex flex-wrap gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5"
                    >
                      {BOARD_SOURCE_OPTIONS.map((opt) => {
                        const active = sourceFilter === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            data-testid={`board-source-${opt.id}`}
                            aria-pressed={active}
                            onClick={() => setSourceFilter(opt.id)}
                            className={`focus-ring inline-flex min-h-6 flex-1 items-center justify-center whitespace-nowrap rounded-sm px-1 text-[0.6875rem] font-medium transition ${
                              active
                                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-subtle)] dark:bg-[var(--bg-elevated)] dark:ring-[var(--border-default)]'
                                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            <span>{t(opt.labelKey)}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="mt-2.5">
                    <div className="mb-1 text-[0.625rem] font-medium uppercase tracking-wider text-[var(--text-faint)]">
                      {t('board.filter.statusLabel')}
                    </div>
                    <div
                      role="group"
                      aria-label={t('board.filter.statusAria')}
                      className="flex flex-wrap gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5"
                    >
                      {STATUS_FILTER_OPTIONS.map((opt) => {
                        const active = statusFilter === opt.id;
                        const label =
                          opt.id === 'all' ? t('board.filter.all') : getTaskStatusLabel(opt.id, locale);
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            data-testid={`board-status-${opt.id}`}
                            aria-pressed={active}
                            onClick={() => {
                              setStatusFilter(opt.id);
                              if (opt.id === 'done') {
                                switchToArchiveView('done', { focusSearch: true });
                              }
                            }}
                            className={`focus-ring inline-flex min-h-6 flex-1 items-center justify-center whitespace-nowrap rounded-sm px-1 text-[0.6875rem] font-medium transition ${
                              active
                                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-subtle)] dark:bg-[var(--bg-elevated)] dark:ring-[var(--border-default)]'
                                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            <span>{label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {hasActiveFilter && (
                    <button
                      type="button"
                      data-testid="board-filter-clear"
                      onClick={() => {
                        clearBoardFilters();
                        searchInputRef.current?.focus();
                      }}
                      className="focus-ring mt-2 w-full rounded-md py-1 text-center text-[0.6875rem] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      {t('board.toolbar.clearFilters')}
                    </button>
                  )}
                </div>
              )}
          </div>
        )}

        {viewMode === 'board' && hasActiveFilter && (
          <div
            data-testid="board-active-filter-bar"
            className="flex min-w-0 max-w-full flex-[1_1_16rem] flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--text-secondary)]"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {sourceFilter !== 'all' && (
                <span
                  data-testid="board-active-filter-source"
                  className="inline-flex items-center rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--accent-fg)]"
                >
                  {t('board.filter.activeSourceChip', {
                    value: t(
                      BOARD_SOURCE_OPTIONS.find((opt) => opt.id === sourceFilter)?.labelKey ??
                        'board.source.all',
                    ),
                  })}
                </span>
              )}
              {statusFilter !== 'all' && (
                <span
                  data-testid="board-active-filter-status"
                  className="inline-flex items-center rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--accent-fg)]"
                >
                  {t('board.filter.activeStatusChip', {
                    value: getTaskStatusLabel(statusFilter, locale),
                  })}
                </span>
              )}
              {priorityFilter !== 'all' && (
                <span
                  data-testid="board-active-filter-priority"
                  className="inline-flex items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--text-primary)]"
                >
                  {t('board.filter.activePriorityChip', {
                    value: t(
                      PRIORITY_FILTER_OPTIONS.find((opt) => opt.id === priorityFilter)?.labelKey ??
                        'board.filter.all',
                    ),
                  })}
                </span>
              )}
              {effectiveAssigneeFilter !== 'all' && (
                <span
                  data-testid="board-active-filter-assignee"
                  className="max-w-full truncate rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--text-primary)]"
                >
                  {t('board.filter.activeAssigneeChip', {
                    value:
                      effectiveAssigneeFilter === 'unassigned'
                        ? t('board.filter.unassigned')
                        : workspacePanesSorted.find((p) => p.id === effectiveAssigneeFilter)?.name ??
                          effectiveAssigneeFilter,
                  })}
                </span>
              )}
              {query && (
                <span
                  data-testid="board-active-filter-search"
                  className="inline-flex max-w-48 items-center truncate rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--text-primary)]"
                >
                  {t('board.filter.activeSearchChip', { value: search.trim() })}
                </span>
              )}
            </div>
            {!filterOpen && filterResults}
            <button
              type="button"
              data-testid="board-toolbar-clear-filters"
              className="focus-ring inline-flex min-h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
              onClick={() => {
                clearBoardFilters();
                filterTriggerRef.current?.focus();
              }}
            >
              <X className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{t('board.toolbar.clearFilters')}</span>
            </button>
          </div>
        )}

        {onOpenDigest && (
          <button type="button" data-testid="board-open-digest" onClick={onOpenDigest}
            title={t('patrols.header.morningDigestTitle')}
            aria-label={consolidateAttention
              ? `${t('patrols.header.morningDigest')} · ${t('briefing.actionCount', { count: attentionTotal })}`
              : t('patrols.header.morningDigest')}
            className="focus-ring inline-flex min-h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] pointer-coarse:min-h-9">
            <FileText aria-hidden="true" className="size-3.5" />
            <span className="hidden @[24rem]:inline">{t('patrols.header.morningDigest')}</span>
            {consolidateAttention && (
              <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[0.6875rem] text-amber-800 tabular-nums @[58rem]:hidden dark:text-amber-300">
                {t('briefing.actionCount', { count: attentionTotal })}
              </span>
            )}
          </button>
        )}

        {/* Exception-only attention pills consolidated from retired MorningBriefingBar */}
        {hasBoardAttentionChips && (
          <div
            data-testid="board-attention-chips"
            className={`ml-auto max-w-full flex-wrap items-center justify-end gap-1.5 @[40rem]:shrink-0 @[40rem]:flex-nowrap ${consolidateAttention ? 'hidden @[58rem]:flex' : 'flex'}`}
          >
            {boardBlockedPanes.length > 0 && (
              <button
                type="button"
                data-testid="board-attention-blocked"
                onClick={() => jumpToPane(boardBlockedPanes[0]!.paneId)}
                title={t('briefing.jumpPaneTitle', {
                  name: boardBlockedPanes[0]!.name,
                  status: getPaneStatusLabel('blocked', locale),
                })}
                className="focus-ring inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded bg-rose-500/12 px-1.5 text-[0.65625rem] font-medium text-rose-800 transition hover:bg-rose-500/20 dark:text-rose-300"
              >
                <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="tabular-nums">
                  {t('briefing.blockedCount', { count: boardBlockedPanes.length })}
                </span>
              </button>
            )}
            {boardWaitingPanes.length > 0 && (
              <button
                type="button"
                data-testid="board-attention-waiting"
                onClick={() => jumpToPane(boardWaitingPanes[0]!.paneId)}
                title={t('briefing.jumpPaneTitle', {
                  name: boardWaitingPanes[0]!.name,
                  status: getPaneStatusLabel('waiting_input', locale),
                })}
                className="focus-ring inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded bg-amber-500/12 px-1.5 text-[0.65625rem] font-medium text-amber-800 transition hover:bg-amber-500/20 dark:text-amber-300"
              >
                <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="tabular-nums">
                  {t('briefing.waitingInputCount', { count: boardWaitingPanes.length })}
                </span>
              </button>
            )}
            <TaskAttentionButton kind="requirement" tasks={boardAttention.requirementTasks} testId="board-attention-requirements" />
            <TaskAttentionButton kind="delivery" tasks={boardAttention.deliveryTasks} testId="board-attention-deliveries" />
            <TaskAttentionButton kind="ready" tasks={boardReadyTasks} testId="board-attention-ready" />
            {showEscalatedAttentionChip && (
              <TaskAttentionButton kind="escalated" tasks={boardEscalatedTasks} testId="board-attention-escalated" />
            )}
          </div>
        )}
      </div>

      {/* Task escalation strip */}
      {primaryAlert && primaryEscalationDisplay && (
        <div
          data-testid="board-alerts-banner"
          className="flex min-h-8.5 w-full min-w-0 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 overflow-x-hidden border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-3 py-1 text-xs sm:px-4"
        >
          <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-2 overflow-hidden">
            <AlertTriangle
              className="h-3.5 w-3.5 shrink-0 text-rose-500/85 dark:text-rose-400/85"
              aria-hidden="true"
            />
            <span
              data-testid="board-alerts-count"
              className="tabular-nums shrink-0 rounded bg-rose-500/[0.09] px-1.5 py-0.5 text-[0.65625rem] font-medium text-rose-800 dark:bg-rose-400/[0.10] dark:text-rose-300/90"
            >
              {t('board.alerts.escalatedCount', { count: unackedEscalations.length })}
            </span>
            <span
              data-testid="board-alerts-summary"
              aria-live="polite"
              title={primaryEscalationDisplay.fullTooltip}
              className="block min-w-0 flex-1 truncate text-[var(--text-secondary)]"
            >
              <strong className="font-medium text-[var(--text-primary)]">
                {primaryEscalationDisplay.title}
              </strong>
              {primaryEscalationDisplay.message ? ` · ${primaryEscalationDisplay.message}` : ''}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {unackedEscalations.length > 1 && (
              <div className="inline-flex items-center gap-1 text-[0.6875rem] text-[var(--text-muted)] tabular-nums">
                <button type="button" data-testid="board-alerts-prev" aria-label={t('board.alerts.previous')}
                  className="focus-ring grid size-6 place-items-center rounded hover:bg-[var(--bg-hover)] pointer-coarse:size-9"
                  onClick={() => stepAlert(-1)}><ChevronLeft className="size-3.5" aria-hidden="true" /></button>
                <span>{alertIndex + 1}/{unackedEscalations.length}</span>
                <button type="button" data-testid="board-alerts-next" aria-label={t('board.alerts.next')}
                  className="focus-ring grid size-6 place-items-center rounded hover:bg-[var(--bg-hover)] pointer-coarse:size-9"
                  onClick={() => stepAlert(1)}><ChevronRight className="size-3.5" aria-hidden="true" /></button>
              </div>
            )}
            {primaryAlert.taskId && (
              <button
                type="button"
                data-testid="board-alerts-inspect"
                onClick={() => {
                  setSelectedTaskId(primaryAlert.taskId!);
                }}
                className="focus-ring cursor-pointer rounded px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                {t('board.alerts.inspect')}
              </button>
            )}
            <button
              type="button"
              data-testid="board-alerts-ack"
              onClick={() => void ackAlert(primaryAlert.id)}
              className="focus-ring inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--border-default)] bg-[var(--bg-elevated)]/65 px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
            >
              <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{t('board.alerts.ack')}</span>
            </button>
          </div>
        </div>
      )}

      {historyFailed && target && (
        <button type="button" className="focus-ring py-2 text-sm text-[var(--accent-fg)]" onClick={() => setFailedRequest(null)}>
          {t('board.archive.retry')}
        </button>
      )}
      </div>

      <h2 className="sr-only">{viewMode === 'archive' ? t('board.view.archive')
        : t(`board.scope.${taskScope}`) + ' · ' + activeMatches}</h2>
      {viewMode === 'archive' ? (
        <BoardArchiveView
          filterKey={filterKey}
          tasks={matchedHistory}
          statusCounts={historyCounts}
          visibleLimit={readyLimit}
          totalMatches={needsDetails ? matchedHistory.length : historyCounts[archiveSegment]}
          onLoadMore={() => setHistoryWindow(limit => limit + ARCHIVE_PAGE_SIZE)}
          loading={pageIds.length > 0 && (!historyFailed || Boolean(target))}
          onRetry={historyFailed && !target ? () => setFailedRequest(null) : undefined}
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
            setSelectedTaskId(task.id);
          }}
          onRestoreTask={handleRestoreArchiveTask}
          searchInputRef={archiveSearchInputRef}
        />
      ) : onNewTask && !hasActiveFilter && !totalActiveCount && taskScope !== 'external' && boardWorkspaceId ? (
        <div data-testid="kanban-board" className="flex min-h-0 flex-1 overflow-y-auto">
          <section data-testid="board-empty" className="m-auto flex w-full max-w-md flex-col items-center px-6 py-8 text-center text-balance [overflow-wrap:anywhere]">
            <div aria-hidden="true" className="mb-5 flex items-center text-[var(--text-muted)]">
              {ACTIVE_COLUMNS.map(({ id, icon: StatusIcon, iconClass }, index) => (
                <div className="flex items-center" key={id}>
                  {index > 0 && <span className="h-px w-6 bg-[var(--border-strong)]" />}
                  <div className="grid size-9 place-items-center rounded-[10px] border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-[var(--shadow-control)]">
                    <StatusIcon strokeWidth={1.75} className={`size-4 ${iconClass}`} />
                  </div>
                </div>
              ))}
            </div>
            <h2 className="text-base font-semibold tracking-tight text-[var(--text-primary)]">
              {t(historyCounts.all || hasExternalTasks ? 'board.empty.clear' : 'board.empty.start')}
            </h2>
            <p className="mt-2 text-[0.8125rem] leading-relaxed text-[var(--text-secondary)]">
              {intakePane ? t('board.empty.assign', { name: intakePane.name }) : t('board.empty.save')}
            </p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
              <button type="button" data-testid="board-empty-create" onClick={onNewTask}
                className="focus-ring inline-flex min-h-9 items-center gap-1.5 rounded-md bg-[var(--accent)] px-3.5 text-xs font-medium text-white shadow-[var(--shadow-accent-btn)] hover:brightness-110 pointer-coarse:min-h-11">
                <Plus className="size-3.5" aria-hidden="true" />{t(hasDraft ? 'board.draft.resume' : 'topbar.newTaskTitle')}
              </button>
              {openExternalPrCount > 0 ? (
                <button type="button" className="focus-ring min-h-9 rounded-md px-2 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--bg-hover)]"
                  onClick={() => setTaskScope('external')}>{t('board.empty.openPrs', { count: openExternalPrCount })}</button>
              ) : historyCounts.all > 0 && (
                <button type="button" className="focus-ring min-h-9 rounded-md px-2 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--bg-hover)]"
                  onClick={() => switchToArchiveView('all', { focusSearch: true })}>{t('board.empty.history')}</button>
              )}
            </div>
          </section>
        </div>
      ) : (
        <div
          data-testid="kanban-board"
          className="grid min-h-0 w-full min-w-0 flex-1 grid-cols-1 auto-rows-max content-start gap-3 overflow-x-hidden overflow-y-auto px-3 py-2.5 sm:px-4 sm:py-3 md:@[26rem]:grid-cols-2 md:@[26rem]:content-stretch md:@[26rem]:gap-x-3 md:@[26rem]:gap-y-4 lg:@[46rem]:grid-cols-4 lg:@[46rem]:auto-rows-auto lg:@[46rem]:gap-0 lg:@[46rem]:overflow-hidden lg:@[46rem]:px-[14px] lg:@[46rem]:py-3"
        >
        {ACTIVE_COLUMNS.map((col, colIndex) => {
          const ColIcon = col.icon;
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

          const isEmptyColumn = primaryInboxTasks.length === 0 && patrolInboxTasks.length === 0;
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
                  <ColIcon
                    aria-hidden="true"
                    strokeWidth={1.75}
                    className={`h-3.5 w-3.5 shrink-0 ${col.iconClass}`}
                  />
                  <h3 className="truncate text-[0.78125rem] font-medium tracking-[-0.005em] text-[var(--text-primary)]">
                    {colTitle}
                  </h3>
                  <span
                    className={`font-mono-code tabular-nums text-[0.71875rem] font-normal ${
                      colTasks.length > 0 ? 'text-[var(--text-muted)]' : 'text-[var(--text-faint)]'
                    }`}
                  >
                    {colTasks.length}
                  </span>
                </div>
                {collapseEmptySingleCol && draggingTaskId && (
                  <span className="truncate text-[0.65625rem] text-[var(--text-faint)] md:@[26rem]:hidden">
                    {t('board.col.dropToMove', { title: colTitle })}
                  </span>
                )}
              </header>

              {/* Card Stack */}
              <div
                data-testid={`kanban-col-body-${col.id}`}
                className={`relative space-y-2.5 px-0.5 pb-2 pt-1.5 lg:@[46rem]:min-h-0 lg:@[46rem]:flex-1 lg:@[46rem]:overflow-y-auto ${
                  collapseEmptySingleCol ? 'hidden md:@[26rem]:block' : ''
                }`.trim()}
              >
                {isDropTarget && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute left-1 right-1 top-0.5 z-10 h-0.5 rounded-full bg-[var(--accent-fg)]"
                  />
                )}

                {primaryInboxTasks.length === 0 && patrolInboxTasks.length === 0 ? (
                  isDropTarget ? (
                    <div
                      data-testid={`kanban-col-empty-${col.id}`}
                      className="flex items-center rounded-[10px] border border-dashed border-[var(--accent-border)] bg-[var(--accent-soft)]/30 px-3.5 py-2.5 text-[0.71875rem] text-[var(--accent-fg)] transition-colors"
                    >
                      {t('board.col.dropToMove', { title: colTitle })}
                    </div>
                  ) : null
                ) : (
                  <>
                    {primaryInboxTasks.map((task) => (
                      <TaskCard
                        key={task.id}
                        task={task}
                        hasDraft={draftIds.has(task.id)}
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
                        handoffPending={pendingTaskHandoffs.has(task.id) || boardAttention.pendingAssignments.has(task.id)}
                        delivery={boardAttention.deliveryByTask.get(task.id)}
                        hasDevPane={Boolean(intakePane)}
                        dispatchTargetName={intakeFor(task)?.name}
                        dispatchTargetId={intakeFor(task)?.id}
                        hasReviewPane={Boolean(reviewPane)}
                        hasAdvisorPane={hasAdvisor}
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
                        className="mt-2.5 border-t border-[var(--border-subtle)] pt-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5 px-1 pb-1.5">
                          <button
                            type="button"
                            aria-expanded={patrolExpanded}
                            onClick={() => setPatrolExpanded((v) => !v)}
                            className="flex min-w-0 cursor-pointer items-center gap-1.5 text-left text-[0.6875rem] font-medium text-amber-800 dark:text-amber-300"
                          >
                            <Radar className="h-3 w-3 shrink-0" />
                            <span className="truncate">{t('board.patrol.sectionTitle')}</span>
                            <span className="font-mono-code tabular-nums shrink-0 rounded bg-amber-500/12 px-1 py-px text-[0.625rem]">
                              {patrolInboxTasks.length}
                            </span>
                            {patrolExpanded ? (
                              <ChevronUp className="h-3 w-3 shrink-0 opacity-65" />
                            ) : (
                              <ChevronDown className="h-3 w-3 shrink-0 opacity-65" />
                            )}
                          </button>

                          <button
                            type="button"
                            data-testid="board-ack-all-patrols"
                            disabled={ackingPatrols}
                            title={t('board.patrol.ackAllTitle', { count: patrolInboxTasks.length })}
                            onClick={() => void handleAckPatrolTasks(patrolInboxTasks)}
                            className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-[0.65625rem] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                          >
                            {t('board.patrol.ackAll')}
                          </button>
                        </div>

                        {patrolExpanded && (
                          <div className="space-y-1.5">
                            {patrolInboxTasks.map((pt) => {
                            const recipient = intakeFor(pt);
                            const receipt = boardAttention.deliveryByTask.get(pt.id);
                            const pending = pendingTaskHandoffs.has(pt.id) || boardAttention.pendingAssignments.has(pt.id) || Boolean(receipt && isPendingDelivery(receipt));
                            return (
                              <div
                                key={pt.id}
                                data-testid={`patrol-finding-${pt.id}`}
                                className="rounded-lg border border-amber-500/20 bg-[var(--bg-surface)] px-2.5 py-2 shadow-[var(--shadow-card)] transition-colors hover:border-amber-500/35"
                              >
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSelectedTaskId(pt.id);
                                  }}
                                  className="w-full text-left"
                                >
                                  <div className="flex items-start justify-between gap-2">
                                    <span className="line-clamp-2 break-words [overflow-wrap:anywhere] text-xs font-medium leading-snug text-[var(--text-primary)]">
                                      {pt.title}
                                    </span>
                                    <span className="tabular-nums shrink-0 text-[0.625rem] text-[var(--text-faint)]">
                                      {formatRelativeTime(pt.updatedAt, locale)}
                                    </span>
                                  </div>
                                </button>
                                <div className="mt-1.5 flex flex-wrap items-center justify-end gap-1">
                                  <button
                                    type="button"
                                    data-testid={`task-quick-dispatch-${pt.id}`}
                                    disabled={pending}
                                    aria-busy={pending}
                                    onClick={() => recipient ? handleQuickDispatch(pt) : setSelectedTaskId(pt.id)}
                                    className="focus-ring inline-flex min-h-5 max-w-full items-center gap-1 pointer-coarse:min-h-9 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-1.5 py-0.5 text-left text-[0.625rem] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)] disabled:opacity-45"
                                  >
                                    <Send className="h-2.5 w-2.5 shrink-0 text-[var(--accent-fg)]" />
                                    <span className="[overflow-wrap:anywhere]">
                                      {pending
                                        ? t('board.card.handoffPending')
                                        : recipient ? t('board.card.dispatchTo', { name: recipient.name }) : t('board.delivery.manual')}
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    disabled={ackingPatrols}
                                    onClick={() => void handleAckPatrolTasks([pt])}
                                    className="focus-ring inline-flex h-5 items-center rounded px-1.5 pointer-coarse:min-h-9 text-[0.625rem] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                  >
                                    {t('board.patrol.ackOne')}
                                  </button>
                                </div>
                              </div>
                            );
                          })}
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
          scrollToMergeGate={drawerAction === 'merge'}
          onMergeGateScrolled={consumeDrawerRequest}
          initialAction={drawerAction === 'merge' ? null : drawerAction}
          onInitialActionConsumed={consumeDrawerRequest}
          onClose={() => {
            if (visibleTaskActionDialog) return;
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
