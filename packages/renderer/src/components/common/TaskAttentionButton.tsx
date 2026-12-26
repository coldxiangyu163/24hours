import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ArrowRight, CheckCircle2, ChevronDown, MessageSquareWarning, X } from 'lucide-react';
import type { Task } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { formatRelativeTime } from '../../utils/format';
import { pendingRequirements } from '../../utils/taskFeedback';
import { ModalShell } from './ModalShell';

const groups = {
  requirement: {
    icon: MessageSquareWarning,
    label: 'briefing.requirements',
    title: 'briefing.inspectRequirements',
    color: 'bg-amber-500/10 text-amber-800 hover:bg-amber-500/20 dark:text-amber-300',
  },
  delivery: {
    icon: AlertTriangle,
    label: 'briefing.deliveries',
    title: 'briefing.inspectDelivery',
    color: 'bg-amber-500/10 text-amber-800 hover:bg-amber-500/20 dark:text-amber-300',
  },
  ready: {
    icon: CheckCircle2,
    label: 'briefing.readyToMerge',
    title: 'briefing.inspectReadyTitle',
    color: 'bg-emerald-500/12 text-emerald-700 ring-1 ring-inset ring-emerald-500/25 hover:bg-emerald-500/20 dark:text-emerald-300',
  },
  escalated: {
    icon: AlertTriangle,
    label: 'briefing.escalatedCount',
    title: 'briefing.inspectEscalatedTitle',
    color: 'bg-rose-500/10 text-rose-700 hover:bg-rose-500/20 dark:text-rose-300',
  },
} as const;

/** One target is a shortcut. With several, let the user choose without altering the board filters. */
export function TaskAttentionButton({ kind, tasks, testId, compact = false }: {
  kind: keyof typeof groups;
  tasks: Task[];
  testId: string;
  compact?: boolean;
}) {
  const { locale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const currentWorkspaceId = useAppStore(s => s.activeWorkspaceId);
  const activeView = useAppStore(s => s.activeView);
  const trigger = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const workspaceId = tasks[0]?.workspaceId;
  useEffect(() => { setOpen(false); }, [workspaceId, currentWorkspaceId, activeView]);
  if (!tasks.length) return null;
  const { icon: Icon, label, title, color } = groups[kind];
  const text = t(label, { count: tasks.length });
  const multiple = tasks.length > 1;
  const inspect = (task: Task) => {
    const state = useAppStore.getState();
    if (state.activeWorkspace?.id !== task.workspaceId || state.activeWorkspaceId !== task.workspaceId) return;
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
    state.setSelectedTaskId(task.id, kind === 'requirement' ? 'feedback' : kind === 'ready' ? 'merge' : undefined);
    if (state.activeView !== 'board') state.setActiveView('board');
  };

  return (
    <>
      <button ref={trigger} type="button" data-testid={testId} aria-haspopup={multiple ? 'dialog' : undefined}
        title={multiple ? t('briefing.chooseTask') : t(title, { title: tasks[0]!.title })}
        onClick={() => multiple ? setOpen(true) : inspect(tasks[0]!)}
        className={`focus-ring inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-md text-[0.6875rem] font-medium tabular-nums transition-colors pointer-coarse:min-h-9 ${color} ${compact ? 'min-h-5 px-1.5' : 'min-h-6 px-2'}`}>
        <Icon className="size-3 shrink-0" aria-hidden="true" />
        {text}
        {multiple && <ChevronDown className="size-3 shrink-0" aria-hidden="true" />}
      </button>
      {open && currentWorkspaceId === workspaceId && createPortal(
        <ModalShell open testId="attention-picker" ariaLabel={text} initialFocusRef={first} onClose={() => setOpen(false)}
          panelClassName="flex max-h-[75dvh] w-[min(28rem,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl">
          <header className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-4 py-2.5 text-sm font-medium text-[var(--text-primary)]">
            <Icon className="size-4" aria-hidden="true" />{text}
            <button type="button" className="focus-ring ml-auto grid size-7 place-items-center rounded-md hover:bg-[var(--bg-hover)] pointer-coarse:size-10"
              aria-label={t('common.close')} onClick={() => setOpen(false)}>
              <X aria-hidden="true" className="size-4" />
            </button>
          </header>
          <ul className="min-h-0 space-y-1 overflow-y-auto overscroll-contain p-2">
            {tasks.map((task, index) => {
              const detail = kind === 'requirement' ? pendingRequirements(task)[0]?.text
                : task.conclusion || task.lastReviewVerdict?.summary || task.description;
              return (
                <li key={task.id}>
                  <button type="button" ref={index === 0 ? first : undefined} data-testid={`attention-target-${task.id}`}
                    onClick={() => inspect(task)}
                    className="focus-ring-inset group flex w-full items-center gap-3 rounded-lg p-2.5 text-left hover:bg-[var(--bg-hover)] focus-visible:bg-[var(--bg-hover)]">
                    <span className="flex min-w-0 flex-1 flex-col gap-1">
                      <span className="flex gap-2 text-[0.6875rem] text-[var(--text-muted)]">
                        <span className="font-mono-code">{task.seq ? '#' + task.seq : task.id}</span>
                        {formatRelativeTime(task.updatedAt, locale)}
                      </span>
                      <span className="line-clamp-2 text-[0.8125rem] font-medium text-[var(--text-primary)] [overflow-wrap:anywhere]">{task.title}</span>
                      {detail && <span className="line-clamp-2 text-xs leading-relaxed text-[var(--text-secondary)] [overflow-wrap:anywhere]">{detail}</span>}
                    </span>
                    <ArrowRight className="size-3.5 shrink-0 text-[var(--text-muted)] group-hover:text-[var(--accent-fg)]" aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        </ModalShell>,
        document.body,
      )}
    </>
  );
}
