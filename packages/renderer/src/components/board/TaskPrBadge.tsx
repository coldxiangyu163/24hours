import { ExternalLink, GitPullRequest } from 'lucide-react';
import { isSafeHttpUrl, type Task } from '@24hours/shared';
import { useI18n } from '../../i18n';

export interface TaskPrBadgeProps {
  task: Pick<Task, 'id' | 'prUrl' | 'prNumber' | 'prDraft'>;
  testId?: string;
  compact?: boolean;
  className?: string;
}

/**
 * Renders a safe external GitHub PR badge/link (`http:` / `https:` only)
 * with PR number and optional Draft pill across TaskCard, BoardArchiveView, and TaskDetailDrawer.
 */
export function TaskPrBadge({
  task,
  testId,
  compact = false,
  className = '',
}: TaskPrBadgeProps) {
  const { t } = useI18n();
  if (!task.prUrl || !isSafeHttpUrl(task.prUrl)) return null;

  const label =
    typeof task.prNumber === 'number' && task.prNumber > 0
      ? t('board.pr.badgeLabel', { number: task.prNumber })
      : t('board.pr.badgeLabelGeneric');

  return (
    <a
      href={task.prUrl}
      target="_blank"
      rel="noopener noreferrer"
      data-testid={testId}
      title={t('board.pr.openLinkTitle', { url: task.prUrl })}
      onClick={(e) => e.stopPropagation()}
      className={`font-mono-code tabular-nums inline-flex shrink-0 items-center gap-1 rounded border transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-fg)]/40 ${
        task.prDraft
          ? 'border-[var(--border-default)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          : 'border-violet-500/30 bg-violet-500/[0.10] text-violet-700 hover:bg-violet-500/[0.16] dark:text-violet-300'
      } ${compact ? 'px-1.5 py-0.5 text-[0.625rem]' : 'px-2 py-0.5 text-[0.6875rem]'} ${className}`}
    >
      <GitPullRequest className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span>{label}</span>
      {task.prDraft && (
        <span className="rounded bg-[var(--bg-surface)] px-1 text-[0.5625rem] font-medium uppercase tracking-wide text-[var(--text-muted)]">
          {t('board.pr.draftTag')}
        </span>
      )}
      {!compact && <ExternalLink className="h-2.5 w-2.5 shrink-0 opacity-70" aria-hidden="true" />}
    </a>
  );
}
