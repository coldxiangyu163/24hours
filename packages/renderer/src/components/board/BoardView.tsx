import { useEffect, useRef, useState, type DragEvent } from 'react';
import {
  AlertTriangle,
  Archive,
  Check,
  ChevronLeft,
  ChevronRight,
  Plus,
  Search,
  X,
} from 'lucide-react';
import type { Task, TaskPriority, TaskStatus } from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { getTaskStatusLabel } from '../../utils/format';
import { TaskCard } from './TaskCard';
import { TaskDetailDrawer } from './TaskDetailDrawer';
import { NewTaskModal } from './NewTaskModal';

interface BoardViewProps {
  newTaskModalOpen: boolean;
  setNewTaskModalOpen: (open: boolean) => void;
}

const COLUMNS: Array<{
  id: TaskStatus;
  subtitleKey: TranslationKey;
  dotClass: string;
}> = [
  {
    id: 'inbox',
    subtitleKey: 'board.col.inbox.subtitle',
    dotClass: 'bg-zinc-400 dark:bg-zinc-500',
  },
  {
    id: 'active',
    subtitleKey: 'board.col.active.subtitle',
    dotClass: 'bg-emerald-500',
  },
  {
    id: 'review',
    subtitleKey: 'board.col.review.subtitle',
    dotClass: 'bg-amber-500',
  },
  {
    id: 'ready',
    subtitleKey: 'board.col.ready.subtitle',
    dotClass: 'bg-cyan-500',
  },
  {
    id: 'done',
    subtitleKey: 'board.col.done.subtitle',
    dotClass: 'bg-sky-500',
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

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

export function BoardView({ newTaskModalOpen, setNewTaskModalOpen }: BoardViewProps) {
  const { locale, t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const tasks = useAppStore((s) => s.tasks);
  const alerts = useAppStore((s) => s.alerts);
  const selectedTaskId = useAppStore((s) => s.selectedTaskId);
  const setSelectedTaskId = useAppStore((s) => s.setSelectedTaskId);
  const updateTask = useAppStore((s) => s.updateTask);
  const handoffTask = useAppStore((s) => s.handoffTask);
  const ackAlert = useAppStore((s) => s.ackAlert);

  const [search, setSearch] = useState('');
  const [priorityFilter, setPriorityFilter] = useState<'all' | TaskPriority>('all');
  const [includeArchived, setIncludeArchived] = useState(false);
  const [doneCollapsed, setDoneCollapsed] = useState(false);
  const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null);
  const [dragOverCol, setDragOverCol] = useState<TaskStatus | null>(null);
  const [scrollToMergeGate, setScrollToMergeGate] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);

  // Focus search input when pressing '/' outside editable fields
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (newTaskModalOpen || selectedTaskId) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== '/') return;
      if (isEditableElement(e.target) || isEditableElement(document.activeElement)) return;

      e.preventDefault();
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [newTaskModalOpen, selectedTaskId]);

  if (!activeWorkspace) return null;

  const devPane = activeWorkspace.panes.find((p) => p.role === 'dev');
  const reviewPane = activeWorkspace.panes.find((p) => p.role === 'review');

  const archivedCount = tasks.reduce((sum, t) => sum + (t.archived ? 1 : 0), 0);

  const query = search.trim().toLowerCase();
  const filteredTasks = tasks.filter((t) => {
    if (!includeArchived && t.archived) return false;
    if (priorityFilter !== 'all' && t.priority !== priorityFilter) return false;
    if (query) {
      const seqToken = typeof t.seq === 'number' ? `#${t.seq} ${t.seq}` : '';
      const hay =
        `${seqToken} ${t.title} ${t.conclusion ?? ''} ${t.description} ${t.labels.join(' ')} ${t.branchName ?? ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  const selectedTask = tasks.find((t) => t.id === selectedTaskId) ?? null;

  // Strictly task escalations only — never surface patrol failures or pane alerts on the board
  const unackedEscalations = alerts.filter(
    (a) => !a.acknowledged && a.kind === 'review_escalated' && Boolean(a.taskId),
  );

  const handleDropOnColumn = (e: DragEvent<HTMLElement>, targetStatus: TaskStatus) => {
    e.preventDefault();
    const taskId = e.dataTransfer.getData('text/plain') || draggingTaskId;
    setDragOverCol(null);
    setDraggingTaskId(null);
    if (!taskId) return;
    const task = tasks.find((t) => t.id === taskId);
    if (!task || task.status === targetStatus) return;
    void updateTask(task.id, { status: targetStatus });
  };

  const handleQuickDispatch = (task: Task) => {
    if (!devPane) return;
    void handoffTask(task.id, {
      toPaneId: devPane.id,
      kind: 'assign',
      message: `Work on task "${task.title}": ${task.description || 'Follow repo AGENTS.md conventions and hand off to Review when ready.'}`,
      respectDraftShield: true,
    });
  };

  const handleQuickReview = (task: Task) => {
    if (!reviewPane) return;
    void handoffTask(task.id, {
      fromPaneId: devPane?.id,
      toPaneId: reviewPane.id,
      kind: 'review_request',
      message: `Please review task "${task.title}" (round ${task.reviewRound + 1}/${task.maxReviewRounds}). Focus on real bugs, regressions, and test coverage.`,
      respectDraftShield: true,
    });
  };

  const handleOpenMergeGate = (task: Task) => {
    setScrollToMergeGate(true);
    setSelectedTaskId(task.id);
  };

  return (
    <div data-testid="board-view" className="flex min-h-0 flex-1 flex-col bg-[var(--bg-app)]">
      {/* Compact h-11 Toolbar */}
      <div className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-1.5 sm:h-11 sm:flex-nowrap sm:px-4 sm:py-0">
        <div className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap">
          {/* Borderless-feel search with '/' focus shortcut */}
          <div className="relative flex min-w-0 items-center">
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
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  if (search) {
                    setSearch('');
                  } else {
                    e.currentTarget.blur();
                  }
                }
              }}
              placeholder={t('board.search.placeholder')}
              aria-label={t('board.search.aria')}
              className="h-7 w-44 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] pl-8 pr-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition focus:border-[var(--accent)] focus:outline-none sm:w-56"
            />
            {search ? (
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
            ) : (
              <kbd
                aria-hidden="true"
                className="font-mono-code pointer-events-none absolute right-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1 py-0.5 text-[10px] leading-none text-[var(--text-muted)]"
              >
                /
              </kbd>
            )}
          </div>

          {/* Compact Priority Filter Pills */}
          <div
            role="group"
            aria-label={t('board.filter.priorityAria')}
            className="inline-flex shrink-0 items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-rail)] p-0.5"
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
                  className={`inline-flex h-[22px] items-center gap-1 rounded-[4px] px-2 text-[11px] font-medium transition ${
                    active
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs'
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

          {/* Subtle Archived Toggle Pill */}
          <button
            type="button"
            role="switch"
            aria-checked={includeArchived}
            data-testid="board-archived-toggle"
            onClick={() => setIncludeArchived((v) => !v)}
            className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition ${
              includeArchived
                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-fg)]'
                : 'border-transparent bg-transparent text-[var(--text-muted)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-secondary)]'
            }`}
          >
            <Archive className="h-3 w-3 shrink-0" />
            <span>{t('board.archived')}</span>
            {archivedCount > 0 && (
              <span className="font-mono-code tabular-nums text-[10px] opacity-75">
                {archivedCount}
              </span>
            )}
          </button>
        </div>

        <button
          type="button"
          data-testid="new-task-button"
          onClick={() => setNewTaskModalOpen(true)}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-white shadow-2xs transition hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>{t('board.newTask')}</span>
        </button>
      </div>

      {/* Slim Single-Line Rose Escalation Strip (Task Escalations Only) */}
      {unackedEscalations.length > 0 && (
        <div
          data-testid="board-alerts-banner"
          className="flex h-9 shrink-0 items-center justify-between gap-3 border-b border-rose-500/20 bg-rose-500/[0.06] px-3 text-xs sm:px-4"
        >
          <div className="flex min-w-0 items-center gap-2 text-rose-700 dark:text-rose-300">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
            <span className="tabular-nums shrink-0 font-medium">
              {t('board.alerts.escalatedCount', { count: unackedEscalations.length })}
            </span>
            <span aria-hidden="true" className="text-rose-500/40">
              ·
            </span>
            <span className="truncate text-[var(--text-secondary)]">
              <strong className="font-medium text-rose-700 dark:text-rose-300">
                {unackedEscalations[0].title}
              </strong>
              {unackedEscalations[0].message ? ` — ${unackedEscalations[0].message}` : ''}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {unackedEscalations[0].taskId && (
              <button
                type="button"
                onClick={() => {
                  setScrollToMergeGate(false);
                  setSelectedTaskId(unackedEscalations[0].taskId!);
                }}
                className="rounded px-2 py-0.5 text-[11px] font-medium text-rose-700 transition hover:bg-rose-500/[0.12] dark:text-rose-300"
              >
                {t('board.alerts.inspect')}
              </button>
            )}
            <button
              type="button"
              onClick={() => void ackAlert(unackedEscalations[0].id)}
              className="inline-flex items-center gap-1 rounded border border-rose-500/25 px-2 py-0.5 text-[11px] font-medium text-rose-700 transition hover:bg-rose-500/[0.10] dark:text-rose-300"
            >
              <Check className="h-3 w-3" />
              <span>{t('board.alerts.ack')}</span>
            </button>
          </div>
        </div>
      )}

      {/* 5-Column Calm Kanban Board with Zero-Shift Native Drag & Drop */}
      <div
        data-testid="kanban-board"
        className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3 sm:p-4 lg:flex-row lg:overflow-x-auto lg:overflow-y-hidden"
      >
        {COLUMNS.map((col) => {
          const colTitle = getTaskStatusLabel(col.id, locale);
          const colSubtitle = t(col.subtitleKey);
          const colTasks = filteredTasks
            .filter((t) => t.status === col.id)
            .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
          const isDoneCol = col.id === 'done';
          const isCollapsed = isDoneCol && doneCollapsed;
          const isDropTarget = dragOverCol === col.id;

          return (
            <section
              key={col.id}
              data-testid={`kanban-col-${col.id}`}
              data-collapsed={isCollapsed ? 'true' : 'false'}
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
              className={`flex flex-col rounded-lg transition-colors ${
                isDropTarget
                  ? 'bg-emerald-500/[0.06] ring-1 ring-inset ring-emerald-500/45'
                  : 'border border-[var(--border-subtle)] bg-[var(--bg-rail)]/50 dark:border-transparent'
              } ${
                isCollapsed
                  ? 'shrink-0 lg:w-10 lg:min-w-10'
                  : isDoneCol
                    ? 'min-h-[200px] lg:min-h-0 lg:min-w-[200px] lg:flex-[0.85]'
                    : 'min-h-[220px] lg:min-h-0 lg:min-w-[220px] lg:flex-1'
              }`}
            >
              {isCollapsed ? (
                <button
                  type="button"
                  data-testid="toggle-done-column"
                  onClick={() => setDoneCollapsed(false)}
                  title={t('board.col.expandTitle', { title: colTitle, subtitle: colSubtitle })}
                  aria-label={t('board.col.expandDoneAria')}
                  className="flex h-full w-full items-center justify-between gap-2 px-3 py-2 text-left transition hover:bg-[var(--bg-hover)]/40 lg:flex-col lg:justify-start lg:px-1 lg:py-2.5"
                >
                  <ChevronLeft className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                  <span className={`h-2 w-2 shrink-0 rounded-full ${col.dotClass}`} />
                  <span className="font-mono-code tabular-nums text-[11px] font-medium text-[var(--text-muted)]">
                    {colTasks.length}
                  </span>
                  <span className="text-[12px] font-medium text-[var(--text-secondary)] lg:[writing-mode:vertical-rl]">
                    {colTitle}
                  </span>
                </button>
              ) : (
                <>
                  {/* Single 32px Column Header */}
                  <header
                    title={colSubtitle}
                    className="flex h-8 shrink-0 items-center justify-between gap-2 px-2.5 pt-1"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className={`h-2 w-2 shrink-0 rounded-full ${col.dotClass}`} />
                      <h3 className="truncate text-[12.5px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
                        {colTitle}
                      </h3>
                      <span className="font-mono-code tabular-nums text-[11px] font-medium text-[var(--text-muted)]">
                        {colTasks.length}
                      </span>
                    </div>

                    {isDoneCol && (
                      <button
                        type="button"
                        data-testid="toggle-done-column"
                        onClick={() => setDoneCollapsed(true)}
                        title={t('board.col.collapseDone')}
                        aria-label={t('board.col.collapseDone')}
                        className="rounded p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <ChevronRight className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </header>

                  {/* Card Stack with Zero-Shift Insertion Indicator */}
                  <div className="relative flex-1 space-y-2 overflow-y-auto px-2 pb-2.5 pt-1.5">
                    {isDropTarget && (
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute left-2 right-2 top-0.5 z-10 h-0.5 rounded-full bg-emerald-500"
                      />
                    )}

                    {colTasks.length === 0 ? (
                      <div className="flex min-h-[88px] items-center justify-center rounded-md px-3 text-center text-[11px] text-[var(--text-faint)]">
                        {isDropTarget
                          ? t('board.col.dropToMove', { title: colTitle })
                          : t('board.col.empty')}
                      </div>
                    ) : (
                      colTasks.map((task) => (
                        <TaskCard
                          key={task.id}
                          task={task}
                          panes={activeWorkspace.panes}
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
                          onQuickDispatch={handleQuickDispatch}
                          onQuickReview={handleQuickReview}
                          onOpenMergeGate={handleOpenMergeGate}
                        />
                      ))
                    )}
                  </div>
                </>
              )}
            </section>
          );
        })}
      </div>

      {/* Modals & Slide-Over Drawer */}
      <NewTaskModal open={newTaskModalOpen} onClose={() => setNewTaskModalOpen(false)} />

      {selectedTask && (
        <TaskDetailDrawer
          task={selectedTask}
          scrollToMergeGate={scrollToMergeGate}
          onMergeGateScrolled={() => setScrollToMergeGate(false)}
          onClose={() => {
            setScrollToMergeGate(false);
            setSelectedTaskId(null);
          }}
        />
      )}
    </div>
  );
}
