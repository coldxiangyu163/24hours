import type { DragEvent } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowRight,
  CheckCircle2,
  GitBranch,
  GitMerge,
  Send,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { shouldEscalateReview, type PaneConfig, type Task } from '@24hours/shared';
import { formatRelativeTime, PRIORITY_META, ROLE_META, shortSha } from '../../utils/format';

interface TaskCardProps {
  task: Task;
  panes: PaneConfig[];
  isSelected: boolean;
  isDragging?: boolean;
  hasDevPane: boolean;
  hasReviewPane: boolean;
  onClick: () => void;
  onDragStart?: (taskId: string) => void;
  onDragEnd?: () => void;
  onQuickDispatch?: (task: Task) => void;
  onQuickReview?: (task: Task) => void;
  onOpenMergeGate?: (task: Task) => void;
}

export function TaskCard({
  task,
  panes,
  isSelected,
  isDragging = false,
  hasDevPane,
  hasReviewPane,
  onClick,
  onDragStart,
  onDragEnd,
  onQuickDispatch,
  onQuickReview,
  onOpenMergeGate,
}: TaskCardProps) {
  const priority = PRIORITY_META[task.priority] ?? PRIORITY_META.medium;
  const assignedPane = panes.find((p) => p.id === task.assignedPaneId);
  const escalated =
    task.lastReviewVerdict?.decision === 'escalated' ||
    (task.reviewRound > 0 && shouldEscalateReview(task.reviewRound, task.maxReviewRounds));
  const isReady = task.status === 'ready';
  const isDone = task.status === 'done';

  const handleDragStart = (e: DragEvent<HTMLDivElement>) => {
    e.dataTransfer.setData('text/plain', task.id);
    e.dataTransfer.effectAllowed = 'move';
    onDragStart?.(task.id);
  };

  const showQuickDispatch = task.status === 'inbox' && Boolean(onQuickDispatch);
  const showQuickReview = task.status === 'active' && Boolean(onQuickReview);
  const showOpenMergeGate = task.status === 'ready' && Boolean(onOpenMergeGate);
  const hasQuickAction = showQuickDispatch || showQuickReview || showOpenMergeGate;

  return (
    <div
      role="button"
      tabIndex={0}
      draggable
      data-testid={`task-card-${task.id}`}
      data-task-status={task.status}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick();
        }
      }}
      onDragStart={handleDragStart}
      onDragEnd={() => onDragEnd?.()}
      className={`group flex w-full min-w-0 cursor-pointer flex-col gap-2 overflow-hidden rounded-lg border p-3 text-left transition select-none ${
        isSelected
          ? 'border-emerald-500/60 bg-[var(--bg-surface)] ring-1 ring-emerald-500/35'
          : isReady
            ? 'border-emerald-500/40 bg-emerald-500/[0.04] hover:border-emerald-500/65 dark:bg-emerald-500/[0.06]'
            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]'
      } ${task.archived ? 'opacity-65' : ''} ${isDragging ? 'opacity-45 ring-2 ring-emerald-500/50' : ''}`}
    >
      {/* Top badges row */}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium ${priority.badgeClass}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${priority.dotClass}`} />
            {priority.label}
          </span>

          {isReady && (
            <span className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
              <GitMerge className="h-2.5 w-2.5" />
              Ready to Merge
            </span>
          )}

          {isDone && (
            <span className="inline-flex items-center gap-1 rounded border border-sky-500/30 bg-sky-500/12 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
              <CheckCircle2 className="h-2.5 w-2.5" />
              {task.mergedSha ? `Merged ${shortSha(task.mergedSha)}` : 'Done'}
            </span>
          )}

          {task.archived && (
            <span className="inline-flex items-center gap-1 rounded bg-zinc-500/15 px-1.5 py-0.5 text-[10px] text-zinc-500">
              <Archive className="h-2.5 w-2.5" />
              Archived
            </span>
          )}
        </div>

        <span className="text-[10px] text-[var(--text-muted)]">
          {formatRelativeTime(task.updatedAt)}
        </span>
      </div>

      {/* Title & description */}
      <div className="min-w-0">
        <h4 className="break-words [overflow-wrap:anywhere] text-xs font-semibold leading-snug text-[var(--text-primary)] group-hover:text-emerald-600 dark:group-hover:text-emerald-400">
          {task.title}
        </h4>
        {task.description && (
          <p className="mt-1 line-clamp-2 break-words [overflow-wrap:anywhere] text-[11px] leading-relaxed text-[var(--text-secondary)]">
            {task.description}
          </p>
        )}
      </div>

      {/* Review / Verify / Branch status chips */}
      {(task.reviewRound > 0 ||
        Boolean(task.verifiedSha) ||
        Boolean(task.lastVerifyResult && !task.lastVerifyResult.passed) ||
        Boolean(task.branchName)) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {task.reviewRound > 0 && (
            <span
              className={`font-mono-code inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                escalated
                  ? 'bg-rose-500/15 text-rose-600 dark:text-rose-300'
                  : 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
              }`}
            >
              {escalated && <AlertTriangle className="h-2.5 w-2.5" />}
              R{task.reviewRound}/{task.maxReviewRounds}
              {escalated ? ' · Escalated' : ''}
            </span>
          )}

          {task.verifiedSha && (
            <span className="font-mono-code inline-flex items-center gap-1 rounded bg-emerald-500/12 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
              <ShieldCheck className="h-2.5 w-2.5" />
              {shortSha(task.verifiedSha)}
            </span>
          )}

          {task.lastVerifyResult && !task.lastVerifyResult.passed && (
            <span className="inline-flex items-center gap-1 rounded bg-rose-500/12 px-1.5 py-0.5 text-[10px] text-rose-600 dark:text-rose-300">
              <XCircle className="h-2.5 w-2.5" />
              Verify failed
            </span>
          )}

          {task.branchName && (
            <span className="font-mono-code inline-flex max-w-full items-center gap-1 truncate rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
              <GitBranch className="h-2.5 w-2.5 shrink-0" />
              <span className="truncate">{task.branchName}</span>
            </span>
          )}
        </div>
      )}

      {/* Footer: labels + assigned pane */}
      {(task.labels.length > 0 || assignedPane) && (
        <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)]/70 pt-1.5">
          <div className="flex flex-wrap gap-1">
            {task.labels.slice(0, 3).map((label) => (
              <span
                key={label}
                className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]"
              >
                #{label}
              </span>
            ))}
          </div>
          {assignedPane && (
            <span
              className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                (ROLE_META[assignedPane.role] ?? ROLE_META.custom).badgeClass
              }`}
            >
              {assignedPane.name}
            </span>
          )}
        </div>
      )}

      {/* Hover Quick Actions */}
      {hasQuickAction && (
        <div className="flex items-center justify-end gap-1.5 border-t border-[var(--border-subtle)]/60 pt-1.5 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
          {showQuickDispatch && (
            <button
              type="button"
              data-testid={`task-quick-dispatch-${task.id}`}
              disabled={!hasDevPane}
              title={hasDevPane ? 'Dispatch task to Dev pane' : 'No Dev pane configured'}
              onClick={(e) => {
                e.stopPropagation();
                onQuickDispatch?.(task);
              }}
              className="inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 transition hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-45 dark:text-emerald-300"
            >
              <Send className="h-2.5 w-2.5" />
              <span>Dispatch to Dev</span>
            </button>
          )}

          {showQuickReview && (
            <button
              type="button"
              data-testid={`task-quick-review-${task.id}`}
              disabled={!hasReviewPane}
              title={hasReviewPane ? 'Send task to Review pane' : 'No Review pane configured'}
              onClick={(e) => {
                e.stopPropagation();
                onQuickReview?.(task);
              }}
              className="inline-flex items-center gap-1 rounded border border-amber-500/35 bg-amber-500/12 px-2 py-0.5 text-[10px] font-semibold text-amber-700 transition hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-45 dark:text-amber-300"
            >
              <ArrowRight className="h-2.5 w-2.5" />
              <span>Send to Review</span>
            </button>
          )}

          {showOpenMergeGate && (
            <button
              type="button"
              data-testid={`task-quick-merge-${task.id}`}
              onClick={(e) => {
                e.stopPropagation();
                onOpenMergeGate?.(task);
              }}
              className="inline-flex items-center gap-1 rounded border border-cyan-500/35 bg-cyan-500/12 px-2 py-0.5 text-[10px] font-semibold text-cyan-700 transition hover:bg-cyan-500/20 dark:text-cyan-300"
            >
              <GitMerge className="h-2.5 w-2.5" />
              <span>Open Merge Gate</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
