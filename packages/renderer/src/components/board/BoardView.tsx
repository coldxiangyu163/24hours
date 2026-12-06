import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CircleCheck,
  CircleCheckBig,
  CircleDashed,
  CircleDot,
  Clock,
  Filter,
  Loader2,
  LoaderCircle,
  Paperclip,
  Plus,
  Radar,
  Search,
  Send,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  shouldEscalateReview,
  type Alert,
  type Task,
  type TaskAttachment,
  type TaskPriority,
  type TaskSource,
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
} from '../../utils/format';
import {
  hasClipboardFileOrImage,
  inspectDroppedNativeAttachments,
  isFileDragEvent,
  mergeAttachments,
  pickNativeAttachments,
  readNativeAttachmentsOnPaste,
} from '../../utils/nativeAttachments';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { NativeAttachmentStrip } from '../common/NativeAttachmentStrip';
import { hasExternalBlockingModal } from '../common/overlayStack';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { BatchTaskChecklistModal, parseBatchTaskLines } from './BatchTaskChecklist';
import { runTaskHandoff, usePendingTaskHandoffs } from './pendingTaskHandoffs';
import type { TaskActions } from './TaskActionsMenu';
import { TaskCard } from './TaskCard';
import { TaskDetailDrawer } from './TaskDetailDrawer';
import { TransferTaskModal } from './TransferTaskModal';

interface BoardViewProps {
  newTaskModalOpen: boolean;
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

type DoneSourceFilter = BoardSourceFilter;

const DONE_SOURCE_OPTIONS: Array<{
  id: DoneSourceFilter;
  labelKey: TranslationKey;
}> = [
  { id: 'all', labelKey: 'board.doneSection.source.all' },
  { id: 'manual', labelKey: 'board.doneSection.source.manual' },
  { id: 'patrol', labelKey: 'board.doneSection.source.patrol' },
  { id: 'cli', labelKey: 'board.doneSection.source.cli' },
  { id: 'agent', labelKey: 'board.doneSection.source.agent' },
];

const STATUS_FILTER_OPTIONS: Array<{ id: BoardStatusFilter }> = [
  { id: 'all' },
  { id: 'inbox' },
  { id: 'active' },
  { id: 'review' },
  { id: 'ready' },
];

const QUICK_CREATE_DISABLED_CLASSES = 'cursor-not-allowed border-[var(--border-default)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] forced-colors:border-[GrayText] forced-colors:text-[GrayText]';

function matchesDoneSourceFilter(source: TaskSource, filter: DoneSourceFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'agent') return source === 'agent' || source === 'webhook';
  return source === filter;
}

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

export function BoardView({ newTaskModalOpen }: BoardViewProps) {
  const { locale, t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId);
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
  const createTask = useAppStore((s) => s.createTask);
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
  const [quickTitle, setQuickTitle] = useState('');
  const [quickAttachments, setQuickAttachments] = useState<TaskAttachment[]>([]);
  const [quickLocalUploadCount, setQuickLocalUploadCount] = useState(0);
  const [quickStripUploading, setQuickStripUploading] = useState(false);
  const [quickDragOver, setQuickDragOver] = useState(false);
  const [quickCreateMode, setQuickCreateMode] = useState<'queue' | 'dispatch' | null>(null);
  const [batchSeedLines, setBatchSeedLines] = useState<string[] | null>(null);
  const quickWorkspaceId = activeWorkspace?.id === activeWorkspaceId ? activeWorkspaceId : null;
  const visibleTaskActionDialog = taskActionDialog?.task.workspaceId === quickWorkspaceId
    ? taskActionDialog
    : null;
  // Each visit owns its callbacks, including a return to the same workspace.
  const quickDraft = useMemo(
    () => ({
      workspaceId: quickWorkspaceId,
      active: false,
      creating: false,
      uploadingCount: 0,
      stripUploading: false,
    }),
    [quickWorkspaceId],
  );

  useLayoutEffect(() => {
    quickDraft.active = true;
    setQuickTitle('');
    setQuickAttachments([]);
    setQuickLocalUploadCount(0);
    setQuickStripUploading(false);
    setQuickDragOver(false);
    setQuickCreateMode(null);
    setBatchSeedLines(null);
    setTaskActionDialog(null);
    setAckingPatrols(false);
    return () => {
      quickDraft.active = false;
    };
  }, [quickDraft]);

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
  const [sourceFilter, setSourceFilter] = useState<DoneSourceFilter>('all');
  const [statusFilter, setStatusFilter] = useState<BoardStatusFilter>('all');
  const [quickFocused, setQuickFocused] = useState(false);

  useLayoutEffect(() => {
    if (!boardFilterPreset || !quickWorkspaceId) return;
    if (boardFilterPreset.workspaceId !== quickWorkspaceId) return;
    setSearch('');
    setPriorityFilter('all');
    setAssigneeFilter('all');
    setSourceFilter(boardFilterPreset.source ?? 'all');
    setStatusFilter(boardFilterPreset.status ?? 'all');
    setDoneSourceFilter('all');
    if (boardFilterPreset.source === 'patrol') {
      setPatrolExpanded(true);
    }
    consumeBoardFilterPreset(boardFilterPreset.seq);
  }, [boardFilterPreset, consumeBoardFilterPreset, quickWorkspaceId]);

  const [patrolExpanded, setPatrolExpanded] = useState(true);
  const [ackingPatrols, setAckingPatrols] = useState(false);

  const [doneExpanded, setDoneExpanded] = useState(false);
  const [doneSourceFilter, setDoneSourceFilter] = useState<DoneSourceFilter>('all');

  const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null);
  const [dragOverCol, setDragOverCol] = useState<TaskStatus | null>(null);
  const [scrollToMergeGate, setScrollToMergeGate] = useState(false);
  const [drawerInitialAction, setDrawerInitialAction] = useState<'verdict' | 'advisor' | null>(
    null,
  );

  const searchInputRef = useRef<HTMLInputElement>(null);
  const filterPopoverRef = useRef<HTMLDivElement>(null);
  const filterTriggerRef = useRef<HTMLButtonElement>(null);
  const doneToggleRef = useRef<HTMLButtonElement>(null);
  const quickInputRef = useRef<HTMLInputElement>(null);
  const previousTaskActionDialog = useRef<TaskActionDialog | null>(null);

  useLayoutEffect(() => {
    const previous = previousTaskActionDialog.current;
    previousTaskActionDialog.current = visibleTaskActionDialog;
    if (previous && !visibleTaskActionDialog && previous.task.workspaceId === quickWorkspaceId) {
      const focusTarget = previous.trigger.isConnected ? previous.trigger : quickInputRef.current;
      focusTarget?.focus({ preventScroll: true });
    }
  }, [visibleTaskActionDialog, quickWorkspaceId]);

  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);
  const modKey = isMac ? '⌘' : 'Ctrl';

  // Focus search input when pressing '/' outside editable fields (opening Filter popover)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (newTaskModalOpen || selectedTaskId || visibleTaskActionDialog || batchSeedLines) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== '/') return;
      if (e.defaultPrevented || isImeComposingEvent(e) || hasExternalBlockingModal(null)) return;
      if (isEditableElement(e.target) || isEditableElement(document.activeElement)) return;

      e.preventDefault();
      setFilterOpen(true);
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [newTaskModalOpen, selectedTaskId, visibleTaskActionDialog, batchSeedLines]);

  // Leave the selected filters applied when focus moves back to the board.
  useEffect(() => {
    if (!filterOpen) return;
    const onDocMouseDown = (e: MouseEvent) => {
      if (filterPopoverRef.current && !filterPopoverRef.current.contains(e.target as Node)) {
        setFilterOpen(false);
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      if (!filterPopoverRef.current?.contains(e.target as Node)) setFilterOpen(false);
    };
    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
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

  if (!activeWorkspace) return null;

  const devPane = activeWorkspace.panes.find((p) => p.role === 'dev');
  const reviewPanes = activeWorkspace.panes.filter((p) => p.role === 'review');
  const reviewPane = reviewPanes[0];
  const advisorPane = activeWorkspace.panes.find((p) => p.role === 'advisor');
  // Unified intake entrypoint: prefer Advisor when configured; fall back to Dev otherwise.
  const intakePane = advisorPane ?? devPane;
  const quickCreating = quickCreateMode !== null;
  const quickQueueing = quickCreateMode === 'queue';
  const quickDispatching = quickCreateMode === 'dispatch';
  const quickCreateDisabled = quickCreating || activeWorkspace.id !== activeWorkspaceId;
  const quickCreatingLabel = t('board.newTaskModal.creating');
  const ownsQuickDraft = () =>
    quickDraft.active && useAppStore.getState().activeWorkspaceId === quickDraft.workspaceId;

  const transferTargets = workspaces.filter((workspace) => workspace.id !== activeWorkspace.id);
  const taskActions: TaskActions | undefined = quickWorkspaceId ? {
    canTransfer: workspaces.length > 1 && transferTargets.length > 0,
    onAction: (kind, task, trigger) => {
      const currentTask = readDisplayedTask(task);
      if (!currentTask) return;
      if (kind === 'archive') {
        void updateTask(currentTask.id, { archived: !currentTask.archived });
        return;
      }
      setTaskActionDialog({ kind, task: currentTask, trigger });
    },
  } : undefined;

  const closeTaskActionDialog = () => {
    setTaskActionDialog((current) => current === visibleTaskActionDialog ? null : current);
  };

  const orderedPanes = orderPanesByWorkspace(panes, activeWorkspace.panes);
  const boardAttention = computeMorningBriefingStats(tasks, orderedPanes, recentPatrolRuns);
  const boardReadyTasks = boardAttention.readyTasks;
  const boardBlockedPanes = boardAttention.needsAttentionPanes.filter((p) => p.status === 'blocked');
  const boardWaitingPanes = boardAttention.needsAttentionPanes.filter(
    (p) => p.status === 'waiting_input',
  );
  const boardEscalatedTasks = boardAttention.escalatedTasks;

  const workspacePanesSorted = [...activeWorkspace.panes].sort((a, b) => a.order - b.order);
  const effectiveAssigneeFilter =
    assigneeFilter === 'all' ||
    assigneeFilter === 'unassigned' ||
    workspacePanesSorted.some((pane) => pane.id === assigneeFilter)
      ? assigneeFilter
      : 'all';

  const query = search.trim().toLowerCase();
  const hasActiveFilter =
    Boolean(query) ||
    priorityFilter !== 'all' ||
    effectiveAssigneeFilter !== 'all' ||
    sourceFilter !== 'all' ||
    statusFilter !== 'all';

  const clearBoardFilters = () => {
    setSearch('');
    setPriorityFilter('all');
    setAssigneeFilter('all');
    setSourceFilter('all');
    setStatusFilter('all');
    setDoneSourceFilter('all');
  };

  const matchesTaskFilters = (task: Task): boolean => {
    if (priorityFilter !== 'all' && task.priority !== priorityFilter) return false;
    if (effectiveAssigneeFilter === 'unassigned' && Boolean(task.assignedPaneId)) return false;
    if (
      effectiveAssigneeFilter !== 'all' &&
      effectiveAssigneeFilter !== 'unassigned' &&
      task.assignedPaneId !== effectiveAssigneeFilter
    ) {
      return false;
    }
    if (!matchesDoneSourceFilter(task.source, sourceFilter)) return false;
    if (statusFilter !== 'all' && task.status !== statusFilter) return false;
    if (query) {
      const seqToken = typeof task.seq === 'number' ? `#${task.seq} ${task.seq}` : '';
      const hay =
        `${task.id} ${seqToken} ${task.title} ${task.conclusion ?? ''} ${task.description} ${task.labels.join(' ')} ${task.branchName ?? ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  };

  // Active lanes exclude archived & done tasks
  const activeLaneTasks = tasks.filter(
    (item) => !item.archived && item.status !== 'done' && matchesTaskFilters(item),
  );

  // Global Done & Archived collapsible bar at the bottom of the board
  const allDoneAndArchivedTasks = tasks
    .filter((item) => (item.status === 'done' || item.archived) && matchesTaskFilters(item))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  const visibleDoneAndArchivedTasks = allDoneAndArchivedTasks.filter((item) =>
    matchesDoneSourceFilter(item.source, doneSourceFilter),
  );

  const selectedTask = tasks.find((item) =>
    item.id === selectedTaskId && item.workspaceId === quickWorkspaceId,
  );

  const unackedEscalations = alerts.filter((alert) =>
    !alert.acknowledged &&
    alert.kind === 'review_escalated' &&
    Boolean(alert.taskId) &&
    alert.workspaceId === quickWorkspaceId &&
    tasks.some((task) =>
      task.id === alert.taskId &&
      task.workspaceId === quickWorkspaceId &&
      task.status !== 'done' &&
      !task.archived,
    ),
  );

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

  const quickUploading = quickLocalUploadCount > 0 || quickStripUploading;
  const isQuickUploadingSync = () => quickDraft.uploadingCount > 0 || quickDraft.stripUploading;

  const handleQuickCreate = async (dispatchImmediately: boolean) => {
    const trimmed = quickTitle.trim();
    if (
      !trimmed ||
      quickDraft.creating ||
      isQuickUploadingSync() ||
      !quickDraft.workspaceId ||
      !ownsQuickDraft()
    ) {
      return;
    }
    quickDraft.creating = true;
    const targetPane = dispatchImmediately ? intakePane : undefined;
    setQuickCreateMode(targetPane ? 'dispatch' : 'queue');
    let created: Task | null = null;
    try {
      created = await createTask({
        title: trimmed,
        status: targetPane?.role === 'dev' ? 'active' : 'inbox',
        priority: 'medium',
        source: 'manual',
        ...(quickAttachments.length > 0 ? { attachments: quickAttachments } : {}),
      }, quickDraft.workspaceId);
      if (!created) return;

      if (ownsQuickDraft()) {
        setQuickTitle('');
        setQuickAttachments([]);
      }
      if (!targetPane) return;

      await runTaskHandoff(created, (saved) => handoffTask(saved.id, {
        toPaneId: targetPane.id,
        kind: 'assign',
        message: targetPane.role === 'advisor'
          ? `New incoming task "${saved.title}": inspect the board and codebase, triage/split if needed, and assign Dev via \`24h handoff dev ... --kind assign\`.`
          : `Work on task "${saved.title}": Follow repo AGENTS.md conventions and hand off to Review when ready.`,
        ...(quickAttachments.length > 0 ? { attachments: quickAttachments } : {}),
        respectDraftShield: true,
      }, saved.workspaceId));
    } catch (error) {
      pushToast({
        title: t(created ? 'toast.task.handoffFailed' : 'toast.task.createFailed'),
        description: error instanceof Error ? error.message : String(error),
        tone: 'error',
      });
    } finally {
      quickDraft.creating = false;
      if (ownsQuickDraft()) setQuickCreateMode(null);
    }
  };

  const runTrackedQuickUpload = async (op: () => Promise<TaskAttachment[]>) => {
    const draft = quickDraft;
    draft.uploadingCount += 1;
    setQuickLocalUploadCount(draft.uploadingCount);
    try {
      const incoming = await op();
      if (incoming.length > 0 && draft.active && ownsQuickDraft()) {
        setQuickAttachments((prev) => mergeAttachments(prev, incoming));
      }
    } finally {
      draft.uploadingCount = Math.max(0, draft.uploadingCount - 1);
      if (draft.active) {
        setQuickLocalUploadCount(draft.uploadingCount);
      }
    }
  };

  const handleQuickPaste = async (e: ClipboardEvent<HTMLInputElement>) => {
    if (quickCreateDisabled) return;
    const hasFileOrImage = hasClipboardFileOrImage(e.clipboardData);
    const pastedText = e.clipboardData?.getData('text/plain') ?? '';
    const pastedLines = !hasFileOrImage ? parseBatchTaskLines(pastedText) : [];
    if (pastedLines.length >= 2) {
      e.preventDefault();
      setBatchSeedLines(pastedLines);
      return;
    }
    if (!hasFileOrImage && pastedText.length > 0) return;
    await runTrackedQuickUpload(() => readNativeAttachmentsOnPaste(e));
  };

  const handleQuickAttachClick = async () => {
    await runTrackedQuickUpload(() => pickNativeAttachments(activeWorkspace.repoPath));
  };

  const handleQuickDrop = async (e: DragEvent<HTMLDivElement>) => {
    if (!isFileDragEvent(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    setQuickDragOver(false);
    if (quickCreateDisabled) return;
    await runTrackedQuickUpload(() => inspectDroppedNativeAttachments(e.dataTransfer));
  };

  const handleQuickInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || quickCreateDisabled) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.blur();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (quickUploading || isQuickUploadingSync()) return;
      const shouldDispatch = (e.metaKey || e.ctrlKey) && Boolean(intakePane);
      void handleQuickCreate(shouldDispatch);
    }
  };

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
    void updateTask(task.id, {
      status: targetStatus,
      ...(restore ? { archived: false } : {}),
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

  const handleAckPatrolTasks = async (patrolTasks: Task[]) => {
    if (patrolTasks.length === 0 || ackingPatrols) return;
    setAckingPatrols(true);
    try {
      const updated = await Promise.all(
        patrolTasks.map((item) => updateTask(item.id, { archived: true })),
      );
      if (!ownsQuickDraft()) return;
      const count = updated.filter((item) => item?.archived).length;
      const complete = count === patrolTasks.length;
      pushToast({
        title: complete
          ? t('board.patrol.ackToast', { count })
          : t('board.patrol.ackIncomplete', { count, total: patrolTasks.length }),
        tone: complete ? 'info' : 'warning',
      });
    } finally {
      if (ownsQuickDraft()) setAckingPatrols(false);
    }
  };

  const isDoneDropTarget = dragOverCol === 'done';
  const quickCreateHintRevealed = quickFocused || quickTitle.length > 0;
  const quickCreateHintVisibilityClass = quickCreateHintRevealed ? 'opacity-100' : 'opacity-0';
  const quickCreateHintText = intakePane
    ? t('board.quickCreate.inlineHint', { shortcut: modKey })
    : t('board.quickCreate.inlineQueueOnlyHint');

  return (
    <>
    <div
      data-testid="board-view"
      inert={Boolean(visibleTaskActionDialog || batchSeedLines)}
      className="@container flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-x-hidden bg-[var(--bg-app)]"
    >
      <div
        data-testid="board-toolbar"
        onDragOver={(e) => {
          if (!isFileDragEvent(e.dataTransfer)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = quickCreateDisabled ? 'none' : 'copy';
          setQuickDragOver(!quickCreateDisabled);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setQuickDragOver(false);
        }}
        onDrop={(e) => {
          void handleQuickDrop(e);
        }}
        className={`relative flex w-full min-w-0 shrink-0 flex-wrap items-start justify-between gap-x-3 gap-y-1.5 overflow-x-clip border-b border-[var(--border-subtle)]/75 px-3 py-1.5 transition-colors sm:px-4 @[34rem]:items-center ${
          quickDragOver ? 'bg-[var(--accent-soft)]/35' : 'bg-[var(--bg-app)]'
        }`}
      >
        <div
          data-testid="board-quick-create-group"
          className="order-1 flex min-w-0 flex-[1_1_10rem] flex-wrap items-start gap-1.5 @[34rem]:max-w-[40rem] @[34rem]:flex-[1_1_22rem]"
        >
          <div
            data-testid="board-quick-create-column"
            className="@container/quickbox flex min-w-0 flex-[1_1_10rem] flex-col gap-0.5"
          >
            <div
              data-testid="board-quick-create-box"
              onMouseDown={(e) => {
                if (!(e.target as HTMLElement).closest('button, input')) {
                  e.preventDefault();
                  quickInputRef.current?.focus();
                }
              }}
              className="group/quick flex h-8 w-full min-w-0 items-center gap-1.5 rounded-lg border border-transparent bg-[var(--bg-surface)]/75 px-2.5 transition-[border-color,background-color,box-shadow] duration-150 hover:border-[var(--border-subtle)] hover:bg-[var(--bg-surface)] focus-within:border-[var(--accent-fg)] focus-within:bg-[var(--bg-surface)] focus-within:shadow-[var(--shadow-card)] focus-within:ring-2 focus-within:ring-[var(--accent-soft)] forced-colors:border-[ButtonText]"
            >
              <Plus
                aria-hidden="true"
                className="pointer-events-none h-3.5 w-3.5 shrink-0 text-[var(--text-faint)] transition-colors group-focus-within/quick:text-[var(--accent-fg)]"
              />
              <input
                type="text"
                ref={quickInputRef}
                data-testid="board-quick-create-input"
                value={quickTitle}
                readOnly={quickCreateDisabled}
                onFocus={() => setQuickFocused(true)}
                onBlur={() => setQuickFocused(false)}
                onChange={(e) => setQuickTitle(e.target.value)}
                onPaste={(e) => {
                  void handleQuickPaste(e);
                }}
                onKeyDown={handleQuickInputKeyDown}
                placeholder={t('board.newTask')}
                title={
                  intakePane
                    ? t('board.quickCreate.placeholder', { shortcut: modKey, name: intakePane.name })
                    : t('board.quickCreate.submitTitle')
                }
                aria-label={t('board.quickCreate.aria')}
                className="min-w-[5rem] flex-1 bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus-visible:outline-none"
              />
              <span
                data-testid="board-quick-create-hint"
                aria-hidden="true"
                className={`font-mono-code pointer-events-none hidden shrink-0 whitespace-nowrap text-[0.625rem] text-[var(--text-faint)] transition-opacity duration-150 motion-reduce:transition-none @[26rem]/quickbox:inline ${quickCreateHintVisibilityClass}`}
              >
                {quickCreateHintText}
              </span>
              <button
                type="button"
                data-testid="board-quick-create-attach"
                disabled={quickCreateDisabled}
                aria-busy={quickUploading || undefined}
                onClick={() => void handleQuickAttachClick()}
                title={
                  quickUploading
                    ? t('board.attachments.uploadingWaitHint')
                    : t('board.attachments.toolbarButtonTitle')
                }
                aria-label={t('board.attachments.toolbarButtonTitle')}
                className={`focus-ring inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded transition ${
                  quickAttachments.length > 0 || quickUploading
                    ? 'bg-[var(--accent-soft)] text-[var(--accent-fg)]'
                    : 'text-[var(--text-faint)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                {quickUploading ? (
                  <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
                ) : (
                  <Paperclip className="h-3 w-3" />
                )}
              </button>
            </div>
            {quickUploading && (
              <p
                role="status"
                data-testid="board-quick-uploading-hint"
                className="pl-0.5 text-[0.625rem] leading-tight text-[var(--accent-fg)]"
              >
                {t('board.attachments.uploadingWaitHint')}
              </p>
            )}
            <p
              data-testid="board-quick-create-hint-narrow"
              aria-hidden="true"
              className={`font-mono-code pointer-events-none break-words pl-0.5 text-[0.625rem] leading-tight text-[var(--text-faint)] transition-opacity duration-150 motion-reduce:transition-none @[26rem]/quickbox:hidden ${quickCreateHintVisibilityClass}`}
            >
              {quickCreateHintText}
            </p>
          </div>

          {quickTitle.trim().length > 0 && (
            <div className="flex h-8 max-w-full items-center gap-1">
              <button
                type="button"
                data-testid="board-quick-create-submit"
                disabled={quickCreateDisabled || quickUploading}
                aria-busy={quickQueueing}
                title={
                  quickUploading
                    ? t('board.attachments.uploadingWaitHint')
                    : quickCreateDisabled
                      ? undefined
                      : t('board.quickCreate.submitTitle')
                }
                onClick={() => void handleQuickCreate(false)}
                className={`inline-grid h-7 shrink-0 place-items-center whitespace-nowrap rounded-md border px-2 text-[0.6875rem] font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-fg)] forced-colors:focus-visible:outline-[Highlight] ${
                  (quickCreateDisabled || quickUploading) && !quickQueueing
                    ? QUICK_CREATE_DISABLED_CLASSES
                    : `border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] enabled:hover:bg-[var(--bg-hover)] forced-colors:border-[ButtonText] forced-colors:text-[ButtonText] ${quickQueueing ? 'cursor-wait' : 'cursor-pointer'}`
                }`}
              >
                {/* Both labels reserve space so the toolbar does not reflow during submission. */}
                <span aria-hidden={quickQueueing} className="col-start-1 row-start-1 aria-hidden:invisible">
                  {t('board.quickCreate.add')}
                </span>
                <span aria-hidden={!quickQueueing} className="relative col-start-1 row-start-1 pl-3.5 aria-hidden:invisible">
                  {quickQueueing && (
                    <Loader2 className="absolute left-0 top-1/2 h-2.5 w-2.5 -translate-y-1/2 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  )}
                  {quickCreatingLabel}
                </span>
              </button>
              {intakePane && (
                <button
                  type="button"
                  data-testid="board-quick-create-dispatch"
                  disabled={quickCreateDisabled || quickUploading}
                  aria-busy={quickDispatching}
                  title={
                    quickUploading
                      ? t('board.attachments.uploadingWaitHint')
                      : quickCreateDisabled
                        ? undefined
                        : t('board.quickCreate.dispatchTitle', {
                            shortcut: modKey,
                            name: intakePane.name,
                          })
                  }
                  onClick={() => void handleQuickCreate(true)}
                  className={`inline-flex h-7 min-w-0 max-w-40 items-center gap-1 rounded-md border px-2.5 text-[0.6875rem] font-medium enabled:hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-fg)] forced-colors:focus-visible:outline-[Highlight] ${
                    (quickCreateDisabled || quickUploading) && !quickDispatching
                      ? QUICK_CREATE_DISABLED_CLASSES
                      : `border-transparent bg-[var(--accent)] text-white shadow-2xs forced-colors:border-[ButtonText] forced-colors:text-[ButtonText] ${quickDispatching ? 'cursor-wait' : 'cursor-pointer'}`
                  }`}
                >
                  {quickDispatching ? (
                    <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  ) : (
                    <Send className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                  )}
                  {/* Both labels reserve space so the toolbar does not reflow during submission. */}
                  <span className="grid min-w-0">
                    <span aria-hidden={quickDispatching} className="col-start-1 row-start-1 truncate aria-hidden:invisible">
                      {t('board.quickCreate.dispatchTo', { name: intakePane.name })}
                    </span>
                    <span aria-hidden={!quickDispatching} className="col-start-1 row-start-1 truncate aria-hidden:invisible">
                      {quickCreatingLabel}
                    </span>
                  </span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Exception-only attention pills consolidated from retired MorningBriefingBar */}
        {hasBoardAttentionChips && (
          <div
            data-testid="board-attention-chips"
            className="order-3 flex w-full flex-wrap items-center gap-1 @[40rem]:order-2 @[40rem]:ml-auto @[40rem]:w-auto @[40rem]:shrink-0 @[40rem]:flex-nowrap @[40rem]:border-r @[40rem]:border-[var(--border-subtle)] @[40rem]:pr-2.5"
          >
            {boardReadyTasks.length > 0 && (
              <button
                type="button"
                data-testid="board-attention-ready"
                onClick={() => handleOpenMergeGate(boardReadyTasks[0]!)}
                title={t('briefing.inspectReadyTitle', { title: boardReadyTasks[0]!.title })}
                className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-md bg-emerald-500/12 px-2 text-[0.65625rem] font-medium text-emerald-700 ring-1 ring-inset ring-emerald-500/25 transition hover:bg-emerald-500/20 dark:text-emerald-300"
              >
                <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="tabular-nums">
                  {t('briefing.readyToMerge', { count: boardReadyTasks.length })}
                </span>
              </button>
            )}
            {boardBlockedPanes.length > 0 && (
              <button
                type="button"
                data-testid="board-attention-blocked"
                onClick={() => jumpToPane(boardBlockedPanes[0]!.paneId)}
                title={t('briefing.jumpPaneTitle', {
                  name: boardBlockedPanes[0]!.name,
                  status: getPaneStatusLabel('blocked', locale),
                })}
                className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded bg-rose-500/12 px-1.5 text-[0.65625rem] font-medium text-rose-600 transition hover:bg-rose-500/20 dark:text-rose-400"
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
                className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded bg-amber-500/12 px-1.5 text-[0.65625rem] font-medium text-amber-700 transition hover:bg-amber-500/20 dark:text-amber-300"
              >
                <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="tabular-nums">
                  {t('briefing.waitingInputCount', { count: boardWaitingPanes.length })}
                </span>
              </button>
            )}
            {showEscalatedAttentionChip && (
              <button
                type="button"
                data-testid="board-attention-escalated"
                onClick={() => setSelectedTaskId(boardEscalatedTasks[0]!.id)}
                title={t('briefing.inspectEscalatedTitle', {
                  title: boardEscalatedTasks[0]!.title,
                })}
                className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-md border border-rose-500/20 bg-rose-500/[0.08] px-1.5 text-[0.65625rem] font-medium text-rose-700/90 transition hover:bg-rose-500/[0.14] dark:border-rose-400/20 dark:bg-rose-400/[0.08] dark:text-rose-300/90 dark:hover:bg-rose-400/[0.15]"
              >
                <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="tabular-nums">
                  {t('briefing.escalatedCount', { count: boardEscalatedTasks.length })}
                </span>
              </button>
            )}
          </div>
        )}

        {/* Compact Filter & Search Popover */}
        <div
          ref={filterPopoverRef}
          onKeyDown={(event) => {
            if (!filterOpen || event.key !== 'Escape' || isImeComposingEvent(event.nativeEvent)) return;
            event.preventDefault();
            event.stopPropagation();
            setFilterOpen(false);
            filterTriggerRef.current?.focus();
          }}
          className="order-2 shrink-0 @[22rem]:relative @[40rem]:order-3"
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
                className="font-mono-code hidden rounded border border-[var(--border-subtle)]/80 bg-[var(--bg-surface)]/75 px-1 text-[0.59375rem] leading-tight text-[var(--text-faint)] @[56rem]:inline"
              >
                /
              </kbd>
            )}
          </button>

          {filterOpen && (
            <div
              data-testid="board-filter-popover"
              role="dialog"
              aria-label={t('board.toolbar.filter')}
              className="absolute inset-x-3 top-full z-30 mt-1.5 max-h-[min(75dvh,32rem)] overflow-y-auto overscroll-contain rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-2.5 shadow-xl @[22rem]:left-auto @[22rem]:right-0 @[22rem]:w-80"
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
                    className="h-7 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-8 pr-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-fg)] focus:outline-none"
                  />
                  {search && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearch('');
                        searchInputRef.current?.focus();
                      }}
                      aria-label={t('board.search.clearAria')}
                      className="absolute right-1.5 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>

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
                          className={`inline-flex min-h-6 flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-sm px-1 text-[0.6875rem] font-medium transition ${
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
                          className={`inline-flex min-h-6 items-center justify-center whitespace-nowrap rounded-sm px-1.5 text-[0.6875rem] font-medium transition ${
                            active
                              ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-subtle)] dark:bg-[var(--bg-elevated)] dark:ring-[var(--border-default)]'
                              : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <span>{opt.label}</span>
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
                    {DONE_SOURCE_OPTIONS.map((opt) => {
                      const active = sourceFilter === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          data-testid={`board-source-${opt.id}`}
                          aria-pressed={active}
                          onClick={() => setSourceFilter(opt.id)}
                          className={`inline-flex min-h-6 flex-1 items-center justify-center whitespace-nowrap rounded-sm px-1 text-[0.6875rem] font-medium transition ${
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
                          onClick={() => setStatusFilter(opt.id)}
                          className={`inline-flex min-h-6 flex-1 items-center justify-center whitespace-nowrap rounded-sm px-1 text-[0.6875rem] font-medium transition ${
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
                    className="mt-2 w-full rounded-md py-1 text-center text-[0.6875rem] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    {t('board.toolbar.clearFilters')}
                  </button>
                )}
              </div>
            )}
          </div>

        {hasActiveFilter && (
          <div
            data-testid="board-active-filter-bar"
            className="order-4 flex min-w-0 basis-full flex-wrap items-center gap-x-2 gap-y-1.5 border-t border-[var(--border-subtle)] pt-1.5 text-xs text-[var(--text-secondary)]"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {sourceFilter !== 'all' && (
                <span
                  data-testid="board-active-filter-source"
                  className="inline-flex items-center rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--accent-fg)]"
                >
                  {t('board.filter.activeSourceChip', {
                    value: t(
                      DONE_SOURCE_OPTIONS.find((opt) => opt.id === sourceFilter)?.labelKey ??
                        'board.doneSection.source.all',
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
                  className="inline-flex items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--text-primary)]"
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
              <span role="status" data-testid="board-filter-results" className="tabular-nums text-[0.6875rem]">
                {activeLaneTasks.length || allDoneAndArchivedTasks.length
                  ? t('board.filter.results', { active: activeLaneTasks.length, done: allDoneAndArchivedTasks.length })
                  : t('board.filter.noMatches')}
              </span>
            </div>
            {allDoneAndArchivedTasks.length > 0 && (
              <button
                type="button"
                data-testid="board-show-done-matches"
                className="focus-ring rounded-sm text-[0.6875rem] font-medium text-[var(--accent-fg)] hover:underline"
                onClick={() => {
                  setDoneExpanded(true);
                  setDoneSourceFilter('all');
                  doneToggleRef.current?.focus();
                }}
              >
                {t('board.filter.showDone')}
              </button>
            )}
            <button
              type="button"
              data-testid="board-toolbar-clear-filters"
              className="focus-ring ml-auto inline-flex min-h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-0.5 text-[0.6875rem] font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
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

        {(quickAttachments.length > 0 || quickStripUploading) && (
          <div
            data-testid="board-quick-create-attachments-row"
            className="order-4 min-w-0 basis-full border-t border-[var(--border-subtle)] pt-1.5"
          >
            <NativeAttachmentStrip
              key={quickWorkspaceId ?? 'none'}
              attachments={quickAttachments}
              onChange={(next) => {
                if (ownsQuickDraft()) setQuickAttachments(next);
              }}
              onAdd={(incoming) => {
                if (ownsQuickDraft()) {
                  setQuickAttachments((prev) => mergeAttachments(prev, incoming));
                }
              }}
              onUploadingChange={(uploading) => {
                quickDraft.stripUploading = uploading;
                if (quickDraft.active) setQuickStripUploading(uploading);
              }}
              readOnly={quickCreateDisabled}
              defaultPath={activeWorkspace.repoPath}
              compact
              testIdPrefix="board-quick-attachments"
            />
          </div>
        )}
      </div>

      {/* Task escalation strip */}
      {unackedEscalations.length > 0 && primaryEscalationDisplay && (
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
              className="tabular-nums shrink-0 rounded bg-rose-500/[0.09] px-1.5 py-0.5 text-[0.65625rem] font-medium text-rose-700/90 dark:bg-rose-400/[0.10] dark:text-rose-300/90"
            >
              {t('board.alerts.escalatedCount', { count: unackedEscalations.length })}
            </span>
            <span
              data-testid="board-alerts-summary"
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
            {unackedEscalations[0].taskId && (
              <button
                type="button"
                data-testid="board-alerts-inspect"
                onClick={() => {
                  setScrollToMergeGate(false);
                  setSelectedTaskId(unackedEscalations[0].taskId!);
                }}
                className="focus-ring cursor-pointer rounded px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                {t('board.alerts.inspect')}
              </button>
            )}
            <button
              type="button"
              data-testid="board-alerts-ack"
              onClick={() => void ackAlert(unackedEscalations[0].id)}
              className="focus-ring inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--border-default)] bg-[var(--bg-elevated)]/65 px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
            >
              <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{t('board.alerts.ack')}</span>
            </button>
          </div>
        </div>
      )}

      {/* Kanban architectural lanes (frameless on desktop so TaskCard is the sole elevated surface) */}
      <div
        data-testid="kanban-board"
        className="grid min-h-0 w-full min-w-0 flex-1 grid-cols-1 auto-rows-max content-start gap-3 overflow-x-hidden overflow-y-auto px-3 py-2.5 sm:px-4 sm:py-3 md:@[26rem]:grid-cols-2 md:@[26rem]:content-stretch md:@[26rem]:gap-x-3 md:@[26rem]:gap-y-4 lg:@[46rem]:grid-cols-4 lg:@[46rem]:auto-rows-auto lg:@[46rem]:gap-0 lg:@[46rem]:overflow-hidden lg:@[46rem]:px-[14px] lg:@[46rem]:py-3"
      >
        {ACTIVE_COLUMNS.map((col, colIndex) => {
          const ColIcon = col.icon;
          const colTitle = getTaskStatusLabel(col.id, locale);
          const colSubtitle = t(col.subtitleKey);
          const colTasks = activeLaneTasks
            .filter((item) => item.status === col.id)
            .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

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
                      colTasks.length > 0 ? 'text-[var(--text-muted)]' : 'text-[var(--text-faint)]/65'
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
                  isDropTarget || hasActiveFilter ? (
                    <div
                      data-testid={`kanban-col-empty-${col.id}`}
                      className={`flex items-center rounded-[10px] border border-dashed px-3.5 py-2.5 text-[0.71875rem] transition-colors ${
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
                        onClick={() => {
                          setScrollToMergeGate(false);
                          setDrawerInitialAction(null);
                          setSelectedTaskId(task.id);
                        }}
                        onDragStart={(id) => setDraggingTaskId(id)}
                        onDragEnd={() => {
                          setDraggingTaskId(null);
                          setDragOverCol(null);
                        }}
                        onQuickDispatch={handleQuickDispatch}
                        onQuickReview={handleQuickReview}
                        onQuickVerdict={handleQuickVerdict}
                        onQuickAdvisor={handleQuickAdvisor}
                        onOpenMergeGate={handleOpenMergeGate}
                        onJumpToPane={jumpToPane}
                        onInlineMerged={handleInlineMerged}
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
                            className="flex min-w-0 cursor-pointer items-center gap-1.5 text-left text-[0.6875rem] font-medium text-amber-700 dark:text-amber-300"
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
                            {patrolInboxTasks.map((pt) => (
                              <div
                                key={pt.id}
                                data-testid={`patrol-finding-${pt.id}`}
                                className="rounded-lg border border-amber-500/20 bg-[var(--bg-surface)] px-2.5 py-2 shadow-[var(--shadow-card)] transition-colors hover:border-amber-500/35"
                              >
                                <button
                                  type="button"
                                  onClick={() => {
                                    setScrollToMergeGate(false);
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
                                    disabled={!intakePane || pendingTaskHandoffs.has(pt.id)}
                                    aria-busy={pendingTaskHandoffs.has(pt.id)}
                                    onClick={() => handleQuickDispatch(pt)}
                                    className="inline-flex min-h-5 max-w-full items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-1.5 py-0.5 text-left text-[0.625rem] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)] disabled:opacity-45"
                                  >
                                    <Send className="h-2.5 w-2.5 shrink-0 text-[var(--accent-fg)]" />
                                    <span className="[overflow-wrap:anywhere]">
                                      {pendingTaskHandoffs.has(pt.id)
                                        ? t('board.card.handoffPending')
                                        : intakePane ? t('board.card.dispatchTo', { name: intakePane.name }) : t('board.card.dispatch')}
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    disabled={ackingPatrols}
                                    onClick={() => void handleAckPatrolTasks([pt])}
                                    className="inline-flex h-5 items-center rounded px-1.5 text-[0.625rem] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                  >
                                    {t('board.patrol.ackOne')}
                                  </button>
                                </div>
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

      {/* Global Full-Width Collapsible Done & Archived Bar */}
      <div
        data-testid="kanban-col-done"
        data-collapsed={doneExpanded ? 'false' : 'true'}
        data-drop-active={isDoneDropTarget ? 'true' : 'false'}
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
        className={`flex w-full min-w-0 shrink-0 flex-col overflow-x-hidden border-t transition-colors ${
          isDoneDropTarget
            ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]/45 ring-1 ring-inset ring-[var(--accent-border)]'
            : 'border-[var(--border-subtle)]/75 bg-[var(--bg-rail)]/55'
        } ${doneExpanded ? 'max-h-[min(42%,22rem)]' : ''}`}
      >
        <button
          type="button"
          ref={doneToggleRef}
          data-testid="toggle-done-column"
          onClick={() => setDoneExpanded((v) => !v)}
          aria-expanded={doneExpanded}
          className="focus-ring flex h-8.5 w-full min-w-0 shrink-0 cursor-pointer items-center justify-between gap-2 px-3 text-left transition hover:bg-[var(--bg-hover)]/45 sm:px-4"
        >
          <div className="flex min-w-0 items-center gap-2">
            <CircleCheckBig
              aria-hidden="true"
              strokeWidth={1.75}
              className="h-3.5 w-3.5 shrink-0 text-emerald-600/70 dark:text-emerald-400/70"
            />
            <span className="truncate text-[0.71875rem] font-medium text-[var(--text-secondary)]">
              {isDoneDropTarget
                ? t('board.doneSection.dropHint')
                : t('board.doneSection.title')}
            </span>
            <span
              className={`font-mono-code tabular-nums shrink-0 text-[0.6875rem] ${
                visibleDoneAndArchivedTasks.length > 0
                  ? 'text-[var(--text-muted)]'
                  : 'text-[var(--text-faint)]/65'
              }`}
            >
              {visibleDoneAndArchivedTasks.length}
            </span>
          </div>
          {doneExpanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ChevronUp className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          )}
        </button>

        {doneExpanded && (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t border-[var(--border-subtle)]/65 bg-[var(--bg-app)]/70">
            {/* Source Filter Chips */}
            <div className="flex shrink-0 flex-wrap items-center gap-1 px-3 py-1.5 sm:px-4">
              {DONE_SOURCE_OPTIONS.map((opt) => {
                const active = doneSourceFilter === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    data-testid={`done-source-${opt.id}`}
                    aria-pressed={active}
                    onClick={() => setDoneSourceFilter(opt.id)}
                    className={`focus-ring cursor-pointer rounded px-2 py-0.5 text-[0.65625rem] font-medium transition ${
                      active
                        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-subtle)]'
                        : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)]/60 hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {t(opt.labelKey)}
                  </button>
                );
              })}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-2.5 sm:px-4">
              {visibleDoneAndArchivedTasks.length === 0 ? (
                <div className="py-3 text-center text-[0.6875rem] text-[var(--text-faint)]">
                  {t(hasActiveFilter || doneSourceFilter !== 'all' ? 'board.filter.noMatches' : 'board.doneSection.empty')}
                </div>
              ) : (
                <div className="grid auto-rows-max grid-cols-1 gap-2 md:@[26rem]:grid-cols-2 lg:@[46rem]:grid-cols-3 xl:@[68rem]:grid-cols-4">
                  {visibleDoneAndArchivedTasks.map((task) => (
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
                      hasDevPane={Boolean(devPane)}
                      hasReviewPane={Boolean(reviewPane)}
                      onClick={() => {
                        setScrollToMergeGate(false);
                        setSelectedTaskId(task.id);
                      }}
                      onDragStart={(id) => setDraggingTaskId(id)}
                      onDragEnd={() => {
                        setDraggingTaskId(null);
                        setDragOverCol(null);
                      }}
                      onJumpToPane={jumpToPane}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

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
    <BatchTaskChecklistModal
      open={batchSeedLines !== null}
      initialLines={batchSeedLines ?? []}
      initialAttachments={quickAttachments}
      uploadingAttachments={quickUploading}
      onClose={() => {
        setBatchSeedLines(null);
        quickInputRef.current?.focus();
      }}
      onCompleted={() => {
        setBatchSeedLines(null);
        setQuickTitle('');
        setQuickAttachments([]);
        quickInputRef.current?.focus();
      }}
    />
    </>
  );
}
