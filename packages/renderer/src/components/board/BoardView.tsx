import { useState, type DragEvent } from 'react';
import {
  AlertTriangle,
  Archive,
  Check,
  ChevronLeft,
  ChevronRight,
  Plus,
  Search,
} from 'lucide-react';
import type { Task, TaskPriority, TaskStatus } from '@24hours/shared';
import { useAppStore } from '../../store/appStore';
import { TaskCard } from './TaskCard';
import { TaskDetailDrawer } from './TaskDetailDrawer';
import { NewTaskModal } from './NewTaskModal';

interface BoardViewProps {
  newTaskModalOpen: boolean;
  setNewTaskModalOpen: (open: boolean) => void;
}

const COLUMNS: Array<{
  id: TaskStatus;
  title: string;
  subtitle: string;
  accent: string;
}> = [
  {
    id: 'inbox',
    title: 'Inbox',
    subtitle: 'Awaiting pickup or triage',
    accent: 'border-t-slate-400',
  },
  {
    id: 'active',
    title: 'In Progress',
    subtitle: 'Active in Dev pane',
    accent: 'border-t-emerald-500',
  },
  {
    id: 'review',
    title: 'Review',
    subtitle: 'Independent review & verify',
    accent: 'border-t-amber-500',
  },
  {
    id: 'ready',
    title: 'Ready to Merge',
    subtitle: 'SHA-bound human merge gate',
    accent: 'border-t-cyan-500',
  },
  {
    id: 'done',
    title: 'Done',
    subtitle: 'Merged & completed',
    accent: 'border-t-sky-500',
  },
];

export function BoardView({ newTaskModalOpen, setNewTaskModalOpen }: BoardViewProps) {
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

  if (!activeWorkspace) return null;

  const devPane = activeWorkspace.panes.find((p) => p.role === 'dev');
  const reviewPane = activeWorkspace.panes.find((p) => p.role === 'review');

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
  const unackedEscalations = alerts.filter(
    (a) =>
      !a.acknowledged &&
      (a.kind === 'review_escalated' ||
        a.severity === 'warning' ||
        a.severity === 'error' ||
        a.severity === 'critical'),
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
    <div data-testid="board-view" className="flex min-h-0 flex-1 flex-col">
      {/* Top Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5 sm:px-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="relative min-w-0">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              data-testid="board-search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter tasks..."
              className="w-40 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] py-1.5 pl-8 pr-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-emerald-500 focus:outline-none sm:w-64"
            />
          </div>

          <select
            value={priorityFilter}
            onChange={(e) => setPriorityFilter(e.target.value as 'all' | TaskPriority)}
            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] focus:border-emerald-500 focus:outline-none"
          >
            <option value="all">All priorities</option>
            <option value="urgent">Urgent</option>
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </select>

          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)]">
            <input
              type="checkbox"
              data-testid="board-archived-toggle"
              checked={includeArchived}
              onChange={(e) => setIncludeArchived(e.target.checked)}
              className="h-3 w-3 accent-emerald-500"
            />
            <Archive className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            <span>Archived</span>
          </label>
        </div>

        <button
          type="button"
          data-testid="new-task-button"
          onClick={() => setNewTaskModalOpen(true)}
          className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white shadow-xs transition hover:bg-emerald-500"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>New Task</span>
        </button>
      </div>

      {/* Unacked Escalations Banner */}
      {unackedEscalations.length > 0 && (
        <div
          data-testid="board-alerts-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs"
        >
          <div className="flex min-w-0 items-center gap-2 text-amber-800 dark:text-amber-200">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-500" />
            <span className="shrink-0 font-semibold">
              {unackedEscalations.length} unacknowledged alert
              {unackedEscalations.length > 1 ? 's' : ''}:
            </span>
            <span className="truncate">
              {unackedEscalations[0].title} — {unackedEscalations[0].message}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {unackedEscalations[0].taskId && (
              <button
                type="button"
                onClick={() => {
                  setScrollToMergeGate(false);
                  setSelectedTaskId(unackedEscalations[0].taskId!);
                }}
                className="rounded bg-amber-500/20 px-2 py-0.5 text-[11px] font-medium text-amber-800 hover:bg-amber-500/30 dark:text-amber-200"
              >
                Inspect Task
              </button>
            )}
            <button
              type="button"
              onClick={() => void ackAlert(unackedEscalations[0].id)}
              className="inline-flex items-center gap-1 rounded border border-amber-500/35 px-2 py-0.5 text-[11px] font-medium text-amber-800 hover:bg-amber-500/20 dark:text-amber-200"
            >
              <Check className="h-3 w-3" />
              <span>Ack</span>
            </button>
          </div>
        </div>
      )}

      {/* 5-Column Kanban Board with Native Drag & Drop */}
      <div
        data-testid="kanban-board"
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 sm:p-4 lg:flex-row lg:overflow-x-auto lg:overflow-y-hidden"
      >
        {COLUMNS.map((col) => {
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
              className={`flex flex-col rounded-xl border border-t-2 transition-colors ${col.accent} ${
                isDropTarget
                  ? 'border-emerald-500/70 bg-emerald-500/[0.08] ring-2 ring-emerald-500/40'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-rail)]/70'
              } ${
                isCollapsed
                  ? 'shrink-0 lg:w-12 lg:min-w-12'
                  : 'min-h-[220px] lg:min-h-0 lg:min-w-[220px] lg:flex-1'
              }`}
            >
              {isCollapsed ? (
                <button
                  type="button"
                  data-testid="toggle-done-column"
                  onClick={() => setDoneCollapsed(false)}
                  title="Expand Done column"
                  className="flex h-full w-full items-center justify-between gap-2 px-3 py-2.5 text-left lg:flex-col lg:justify-start lg:px-1 lg:py-3"
                >
                  <ChevronLeft className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
                  <span className="font-mono-code rounded-full bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-semibold text-[var(--text-secondary)] ring-1 ring-[var(--border-subtle)]">
                    {colTasks.length}
                  </span>
                  <span className="text-xs font-semibold text-[var(--text-secondary)] lg:[writing-mode:vertical-rl]">
                    {col.title}
                  </span>
                </button>
              ) : (
                <>
                  <header className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2.5">
                    <div className="min-w-0">
                      <h3 className="truncate text-xs font-semibold text-[var(--text-primary)]">
                        {col.title}
                      </h3>
                      <p className="truncate text-[10px] text-[var(--text-muted)]">
                        {col.subtitle}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="font-mono-code rounded-full bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-semibold text-[var(--text-secondary)] ring-1 ring-[var(--border-subtle)]">
                        {colTasks.length}
                      </span>
                      {isDoneCol && (
                        <button
                          type="button"
                          data-testid="toggle-done-column"
                          onClick={() => setDoneCollapsed(true)}
                          title="Collapse Done column"
                          aria-label="Collapse Done column"
                          className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                        >
                          <ChevronRight className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </header>

                  <div className="flex-1 space-y-2 overflow-y-auto p-2.5">
                    {isDropTarget && (
                      <div className="rounded-md border border-dashed border-emerald-500/60 bg-emerald-500/10 px-2.5 py-1.5 text-center text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                        Drop to move to {col.title}
                      </div>
                    )}

                    {colTasks.length === 0 ? (
                      <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-6 text-center text-[11px] text-[var(--text-muted)]">
                        {isDropTarget ? `Release to move to ${col.title}` : 'Empty column'}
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
      <NewTaskModal
        open={newTaskModalOpen}
        onClose={() => setNewTaskModalOpen(false)}
      />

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
