import { useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Check,
  Plus,
  Search,
} from 'lucide-react';
import type { Task, TaskPriority } from '@24hours/shared';
import { useAppStore } from '../../store/appStore';
import { TaskCard } from './TaskCard';
import { TaskDetailDrawer } from './TaskDetailDrawer';
import { NewTaskModal } from './NewTaskModal';

interface BoardViewProps {
  newTaskModalOpen: boolean;
  setNewTaskModalOpen: (open: boolean) => void;
}

const COLUMNS: Array<{
  id: 'inbox' | 'active' | 'review' | 'ready-done';
  title: string;
  subtitle: string;
  accent: string;
  match: (t: Task) => boolean;
}> = [
  {
    id: 'inbox',
    title: 'Inbox / 待拍板',
    subtitle: 'Awaiting pickup or triage',
    accent: 'border-t-slate-400',
    match: (t) => t.status === 'inbox',
  },
  {
    id: 'active',
    title: 'In Progress / 开发中',
    subtitle: 'Active in Dev pane',
    accent: 'border-t-emerald-500',
    match: (t) => t.status === 'active',
  },
  {
    id: 'review',
    title: 'Review & Verify / 复核中',
    subtitle: 'Independent review / Advisor',
    accent: 'border-t-amber-500',
    match: (t) => t.status === 'review',
  },
  {
    id: 'ready-done',
    title: 'Ready & Done / 待合入与归档',
    subtitle: 'SHA-bound merge gate & completed',
    accent: 'border-t-cyan-500',
    match: (t) => t.status === 'ready' || t.status === 'done',
  },
];

export function BoardView({ newTaskModalOpen, setNewTaskModalOpen }: BoardViewProps) {
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const tasks = useAppStore((s) => s.tasks);
  const alerts = useAppStore((s) => s.alerts);
  const selectedTaskId = useAppStore((s) => s.selectedTaskId);
  const setSelectedTaskId = useAppStore((s) => s.setSelectedTaskId);
  const ackAlert = useAppStore((s) => s.ackAlert);

  const [search, setSearch] = useState('');
  const [priorityFilter, setPriorityFilter] = useState<'all' | TaskPriority>('all');
  const [includeArchived, setIncludeArchived] = useState(false);

  if (!activeWorkspace) return null;

  const query = search.trim().toLowerCase();
  const filteredTasks = tasks.filter((t) => {
    if (!includeArchived && t.archived) return false;
    if (priorityFilter !== 'all' && t.priority !== priorityFilter) return false;
    if (query) {
      const hay = `${t.title} ${t.description} ${t.labels.join(' ')} ${t.branchName ?? ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  const selectedTask = tasks.find((t) => t.id === selectedTaskId) ?? null;
  const unackedEscalations = alerts.filter(
    (a) => !a.acknowledged && (a.kind === 'review_escalated' || a.severity === 'warning' || a.severity === 'error' || a.severity === 'critical'),
  );

  return (
    <div data-testid="board-view" className="flex min-h-0 flex-1 flex-col">
      {/* Top Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-app)] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              data-testid="board-search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter tasks..."
              className="w-48 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] py-1.5 pl-8 pr-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-emerald-500 focus:outline-none sm:w-64"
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
          <div className="flex items-center gap-2 text-amber-800 dark:text-amber-200">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-500" />
            <span className="font-semibold">
              {unackedEscalations.length} unacknowledged alert
              {unackedEscalations.length > 1 ? 's' : ''}:
            </span>
            <span className="truncate">{unackedEscalations[0].title} — {unackedEscalations[0].message}</span>
          </div>
          <div className="flex items-center gap-2">
            {unackedEscalations[0].taskId && (
              <button
                type="button"
                onClick={() => setSelectedTaskId(unackedEscalations[0].taskId!)}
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

      {/* Full-Width 4-Column Board */}
      <div
        data-testid="kanban-board"
        className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-x-auto p-4 md:grid-cols-2 xl:grid-cols-4"
      >
        {COLUMNS.map((col) => {
          const colTasks = filteredTasks
            .filter(col.match)
            .sort((a, b) => {
              // Keep Ready-to-Merge tasks pinned at top of column 4
              if (col.id === 'ready-done') {
                if (a.status === 'ready' && b.status !== 'ready') return -1;
                if (a.status !== 'ready' && b.status === 'ready') return 1;
              }
              return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
            });

          return (
            <section
              key={col.id}
              data-testid={`kanban-col-${col.id}`}
              className={`flex min-h-[280px] flex-col rounded-xl border border-[var(--border-subtle)] border-t-2 bg-[var(--bg-rail)]/70 ${col.accent}`}
            >
              <header className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2.5">
                <div className="min-w-0">
                  <h3 className="truncate text-xs font-semibold text-[var(--text-primary)]">
                    {col.title}
                  </h3>
                  <p className="truncate text-[10px] text-[var(--text-muted)]">{col.subtitle}</p>
                </div>
                <span className="font-mono-code rounded-full bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-semibold text-[var(--text-secondary)] ring-1 ring-[var(--border-subtle)]">
                  {colTasks.length}
                </span>
              </header>

              <div className="flex-1 space-y-2 overflow-y-auto p-2.5">
                {colTasks.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-6 text-center text-[11px] text-[var(--text-muted)]">
                    Empty column
                  </div>
                ) : (
                  colTasks.map((task) => (
                    <TaskCard
                      key={task.id}
                      task={task}
                      panes={activeWorkspace.panes}
                      isSelected={selectedTaskId === task.id}
                      onClick={() => setSelectedTaskId(task.id)}
                    />
                  ))
                )}
              </div>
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
          onClose={() => setSelectedTaskId(null)}
        />
      )}
    </div>
  );
}
