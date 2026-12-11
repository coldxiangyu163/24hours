import { ExternalLinkIcon, PullRequestIcon } from '../ui/icons';
import { isSafeHttpUrl, type Task } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { Badge } from '../ui/badge';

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

  // 外层是链接（焦点框在这一层），里面用 Badge 出外观：草稿用中性色，已开的 PR 是链接，用强调色
  return (
    <a
      href={task.prUrl}
      target="_blank"
      rel="noopener noreferrer"
      data-testid={testId}
      title={t('board.pr.openLinkTitle', { url: task.prUrl })}
      onClick={(e) => e.stopPropagation()}
      className={`focus-ring inline-flex shrink-0 rounded-sm ${className}`}
    >
      <Badge tone={task.prDraft ? 'neutral' : 'accent'}>
        <PullRequestIcon aria-hidden="true" />
        <span>{label}</span>
        {task.prDraft && (
          <span className="rounded-sm bg-[var(--bg-surface)] px-1 text-[var(--text-muted)]">
            {t('board.pr.draftTag')}
          </span>
        )}
        {!compact && <ExternalLinkIcon aria-hidden="true" className="opacity-70" />}
      </Badge>
    </a>
  );
}
