import type { DragEvent } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowRight,
  CheckCircle2,
  GitMerge,
  Send,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type { PaneConfig, PaneRole, ReviewVerdict, Task, TaskPriority } from '@24hours/shared';
import { useI18n, type Locale, type TranslationKey, type TranslationParams } from '../../i18n';
import { isTaskEscalated } from '../../utils/briefing';
import { formatRelativeTime, getPriorityLabel, shortSha } from '../../utils/format';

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

type TranslateFn = (key: TranslationKey, params?: TranslationParams) => string;

function getRoleShortLabel(role: PaneRole, t: TranslateFn): string {
  switch (role) {
    case 'dev':
      return 'Dev';
    case 'review':
      return 'Rev';
    case 'advisor':
      return 'Adv';
    case 'custom':
      return t('board.card.roleShort.custom');
  }
}

function getVerdictDecisionLabel(
  decision: ReviewVerdict['decision'],
  t: TranslateFn,
): string {
  switch (decision) {
    case 'approved':
      return t('board.verdict.decision.approved');
    case 'changes_requested':
      return t('board.verdict.decision.changes_requested');
    case 'escalated':
      return t('board.verdict.decision.escalated');
  }
}

function PriorityIndicator({
  priority,
  locale,
  t,
}: {
  priority: TaskPriority;
  locale: Locale;
  t: TranslateFn;
}) {
  const priorityLabel = getPriorityLabel(priority, locale);
  const priorityTitle = t('board.card.priorityTitle', { priority: priorityLabel });

  if (priority === 'urgent') {
    return (
      <span
        title={priorityTitle}
        className="inline-flex shrink-0 items-center gap-0.5 rounded bg-rose-500/[0.09] px-1 py-0.5 text-[10px] font-semibold leading-none text-rose-600 dark:text-rose-400"
      >
        <AlertCircle className="h-2.5 w-2.5 shrink-0" />
        <span>{priorityLabel}</span>
      </span>
    );
  }

  if (priority === 'high') {
    return (
      <span
        title={priorityTitle}
        className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-medium leading-none text-amber-600 dark:text-amber-400"
      >
        <span className="h-2.5 w-[2.5px] rounded-full bg-amber-500" aria-hidden="true" />
        <span>{priorityLabel}</span>
      </span>
    );
  }

  // Medium & Low: subtle icon only — omit text pill
  const bars = priority === 'medium' ? 2 : 1;
  return (
    <span
      title={priorityTitle}
      aria-label={priorityTitle}
      className="inline-flex shrink-0 items-end gap-[1.5px] py-0.5 text-[var(--text-faint)]"
    >
      <span className="h-1.5 w-[2px] rounded-[0.5px] bg-current opacity-85" />
      <span
        className={`h-2 w-[2px] rounded-[0.5px] bg-current ${bars >= 2 ? 'opacity-85' : 'opacity-25'}`}
      />
      <span className="h-2.5 w-[2px] rounded-[0.5px] bg-current opacity-25" />
    </span>
  );
}

function summarizeLatestRoundVerdicts(
  verdicts: readonly ReviewVerdict[],
  panes: readonly PaneConfig[],
  t: TranslateFn,
): {
  label: string;
  tooltip: string;
  toneClass: string;
} {
  const latestRound = verdicts.reduce((max, v) => Math.max(max, v.round), 0);
  const roundVerdicts = verdicts.filter((v) => v.round === latestRound);
  const approvedCount = roundVerdicts.filter((v) => v.decision === 'approved').length;
  const changesCount = roundVerdicts.filter((v) => v.decision === 'changes_requested').length;
  const escalatedCount = roundVerdicts.filter((v) => v.decision === 'escalated').length;

  let label: string;
  if (escalatedCount > 0) {
    const parts: string[] = [];
    if (approvedCount > 0) parts.push(`${approvedCount}✓`);
    if (changesCount > 0) parts.push(`${changesCount}✗`);
    parts.push(`${escalatedCount}!`);
    label = parts.join(' ');
  } else if (changesCount > 0) {
    label = approvedCount > 0 ? `${approvedCount}✓ ${changesCount}✗` : `${changesCount}✗`;
  } else {
    label = `✓ ${approvedCount}/${roundVerdicts.length}`;
  }

  const paneName = (id: string) => panes.find((p) => p.id === id)?.name ?? id;
  const tooltip = roundVerdicts
    .map((v) => `R${v.round} ${paneName(v.reviewerPaneId)}: ${getVerdictDecisionLabel(v.decision, t)}`)
    .join('\n');

  const toneClass =
    escalatedCount > 0
      ? 'bg-rose-500/[0.09] text-rose-600 dark:text-rose-400'
      : changesCount > 0
        ? 'bg-amber-500/[0.10] text-amber-700 dark:text-amber-300'
        : 'bg-emerald-500/[0.09] text-emerald-700 dark:text-emerald-400';

  return { label, tooltip, toneClass };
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
  const { locale, t } = useI18n();
  const assignedPane = panes.find((p) => p.id === task.assignedPaneId);
  const escalated = isTaskEscalated(task);
  const isReady = task.status === 'ready';
  const isReview = task.status === 'review';
  const isDone = task.status === 'done';
  const trimmedConclusion = task.conclusion?.trim() || '';
  const trimmedDescription = task.description?.trim() || '';
  const hasVerdicts = Boolean(task.reviewVerdicts && task.reviewVerdicts.length > 0);
  const verdictSummary = hasVerdicts
    ? summarizeLatestRoundVerdicts(task.reviewVerdicts!, panes, t)
    : null;

  const handleDragStart = (e: DragEvent<HTMLDivElement>) => {
    e.dataTransfer.setData('text/plain', task.id);
    e.dataTransfer.effectAllowed = 'move';
    onDragStart?.(task.id);
  };

  // Compact 2-row resolved variant for Done column
  if (isDone) {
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
        className={`group flex w-full min-w-0 cursor-grab flex-col gap-1 overflow-hidden rounded-md border px-2.5 py-2 text-left transition select-none active:cursor-grabbing ${
          isSelected
            ? 'border-[var(--accent-border)] bg-[var(--bg-surface)] ring-1 ring-[var(--accent)]/35'
            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 hover:border-[var(--border-default)] hover:bg-[var(--bg-surface)]'
        } ${task.archived ? 'opacity-60' : ''} ${
          isDragging ? 'opacity-50 shadow-lg ring-1 ring-emerald-500/45' : ''
        }`}
      >
        <div className="flex flex-nowrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
            {typeof task.seq === 'number' && (
              <span
                data-testid={`task-seq-${task.id}`}
                className="font-mono-code tabular-nums shrink-0 text-[11px] text-[var(--text-muted)]"
              >
                #{task.seq}
              </span>
            )}
            {task.mergedSha && (
              <span
                title={t('board.card.mergedAtTitle', { sha: shortSha(task.mergedSha) })}
                className="font-mono-code tabular-nums inline-flex shrink-0 items-center gap-1 text-[10.5px] text-[var(--text-muted)]"
              >
                <CheckCircle2 className="h-3 w-3 shrink-0 text-sky-500/80" />
                <span>{shortSha(task.mergedSha)}</span>
              </span>
            )}
            {task.archived && (
              <Archive
                aria-label={t('board.archived')}
                className="h-3 w-3 shrink-0 text-[var(--text-faint)]"
              />
            )}
          </div>
          <span className="tabular-nums shrink-0 whitespace-nowrap text-[10.5px] text-[var(--text-muted)]">
            {formatRelativeTime(task.updatedAt, locale)}
          </span>
        </div>

        <h4 className="line-clamp-2 break-words [overflow-wrap:anywhere] text-[12.5px] font-medium leading-[1.35] text-[var(--text-secondary)] transition-colors group-hover:text-[var(--text-primary)]">
          {task.title}
        </h4>
      </div>
    );
  }

  const showQuickDispatch = task.status === 'inbox' && Boolean(onQuickDispatch);
  const showQuickReview = task.status === 'active' && Boolean(onQuickReview);
  const showOpenMergeGate = isReady && Boolean(onOpenMergeGate);

  const showVerdictChip = !escalated && Boolean(verdictSummary) && (isReview || isReady || task.reviewRound > 0);
  const showReviewRoundFallback = !escalated && !showVerdictChip && task.reviewRound > 0;
  const verifyFailed = Boolean(task.lastVerifyResult && !task.lastVerifyResult.passed);
  const showVerifiedIcon = !verifyFailed && Boolean(task.verifiedSha);

  const hasReviewOrVerdictChips =
    escalated || showVerdictChip || showReviewRoundFallback;
  const hasStatusSignals = hasReviewOrVerdictChips || verifyFailed || showVerifiedIcon;
  const visibleLabels = hasReviewOrVerdictChips ? [] : task.labels.slice(0, 2);
  const showFooter = hasStatusSignals || visibleLabels.length > 0 || Boolean(assignedPane);

  const roleInitials = assignedPane
    ? getRoleShortLabel(assignedPane.role, t) || assignedPane.name.slice(0, 3)
    : null;

  const conclusionAccentClass = escalated
    ? 'border-l-rose-500 text-rose-700 dark:text-rose-300'
    : isReady
      ? 'border-l-emerald-500 text-[var(--text-secondary)]'
      : 'border-l-[var(--border-strong)] text-[var(--text-secondary)]';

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
      className={`group relative flex w-full min-w-0 cursor-grab flex-col gap-1.5 overflow-hidden rounded-lg border p-2.5 text-left transition select-none active:cursor-grabbing ${
        isSelected
          ? `border-[var(--accent-border)] bg-[var(--bg-surface)] ring-1 ring-[var(--accent)]/40 ${
              isReady ? 'border-l-2 border-l-emerald-500' : ''
            }`
          : isReady
            ? 'border-[var(--border-subtle)] border-l-2 border-l-emerald-500 bg-[var(--bg-surface)] hover:border-[var(--border-default)] hover:border-l-emerald-500'
            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-default)]'
      } ${task.archived ? 'opacity-65' : ''} ${
        isDragging ? 'opacity-50 shadow-lg ring-1 ring-emerald-500/45' : ''
      }`}
    >
      {/* Row 1: Header (flex-nowrap — eliminates timestamp orphan wrapping) */}
      <div className="flex flex-nowrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
          {typeof task.seq === 'number' && (
            <span
              data-testid={`task-seq-${task.id}`}
              className="font-mono-code tabular-nums shrink-0 text-[11px] font-medium text-[var(--text-muted)]"
            >
              #{task.seq}
            </span>
          )}
          <PriorityIndicator priority={task.priority} locale={locale} t={t} />
          {task.archived && (
            <Archive
              aria-label={t('board.archived')}
              className="h-3 w-3 shrink-0 text-[var(--text-faint)]"
            />
          )}
        </div>

        <span className="tabular-nums shrink-0 whitespace-nowrap text-[10.5px] text-[var(--text-muted)]">
          {formatRelativeTime(task.updatedAt, locale)}
        </span>
      </div>

      {/* Row 2: Title (Hero element — always above conclusion) */}
      <h4 className="break-words [overflow-wrap:anywhere] text-[13px] font-medium leading-[1.35] text-[var(--text-primary)] transition-colors group-hover:text-[var(--accent-fg)]">
        {task.title}
      </h4>

      {/* Row 3: Smart Summary — ONE slot only (Conclusion OR 1-line description, never both) */}
      {trimmedConclusion ? (
        <p
          data-testid="task-card-conclusion"
          className={`line-clamp-2 break-words [overflow-wrap:anywhere] border-l-2 pl-2 text-[11.5px] leading-[1.4] ${conclusionAccentClass}`}
        >
          {trimmedConclusion}
        </p>
      ) : (
        trimmedDescription && (
          <p className="line-clamp-1 break-words [overflow-wrap:anywhere] text-[11.5px] leading-[1.4] text-[var(--text-muted)]">
            {trimmedDescription}
          </p>
        )
      )}

      {/* Row 4: Quiet Metadata Footer (max 2 compact status signals + assigned initials) */}
      {showFooter && (
        <div className="flex items-center justify-between gap-2 pt-0.5">
          <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
            {escalated ? (
              <span className="font-mono-code tabular-nums inline-flex shrink-0 items-center gap-1 rounded bg-rose-500/[0.09] px-1.5 py-0.5 text-[10.5px] font-medium text-rose-600 dark:text-rose-400">
                <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
                <span>
                  {t('board.card.escalatedRound', {
                    round: task.reviewRound,
                    max: task.maxReviewRounds,
                  })}
                </span>
              </span>
            ) : showVerdictChip && verdictSummary ? (
              <span
                data-testid="task-card-verdicts"
                title={verdictSummary.tooltip}
                className={`font-mono-code tabular-nums inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[10.5px] font-medium ${verdictSummary.toneClass}`}
              >
                {verdictSummary.label}
              </span>
            ) : (
              showReviewRoundFallback && (
                <span className="font-mono-code tabular-nums inline-flex shrink-0 items-center rounded bg-amber-500/[0.09] px-1.5 py-0.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
                  R{task.reviewRound}/{task.maxReviewRounds}
                </span>
              )
            )}

            {verifyFailed && (
              <span
                title={t('board.card.verifyFailedTitle')}
                aria-label={t('board.card.verifyFailedAria')}
                className="inline-flex shrink-0 items-center text-rose-500"
              >
                <XCircle className="h-3.5 w-3.5" />
              </span>
            )}

            {showVerifiedIcon && (
              <span
                title={t('board.card.verifiedAtTitle', { sha: shortSha(task.verifiedSha) })}
                aria-label={t('board.card.verifiedAria')}
                className="inline-flex shrink-0 items-center text-emerald-500"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
              </span>
            )}

            {visibleLabels.map((label) => (
              <span
                key={label}
                className="truncate text-[10.5px] text-[var(--text-muted)]"
              >
                #{label}
              </span>
            ))}
          </div>

          {assignedPane && roleInitials && (
            <span
              title={t('board.card.assignedToTitle', { name: assignedPane.name })}
              className="shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)]"
            >
              {roleInitials}
            </span>
          )}
        </div>
      )}

      {/* Floating Bottom-Right Quick Action Chip (Zero layout shift / zero hover void) */}
      {showQuickDispatch && (
        <button
          type="button"
          data-testid={`task-quick-dispatch-${task.id}`}
          disabled={!hasDevPane}
          title={hasDevPane ? t('board.card.dispatchTitle') : t('board.card.noDevPane')}
          onClick={(e) => {
            e.stopPropagation();
            onQuickDispatch?.(task);
          }}
          className="absolute bottom-2 right-2 z-10 inline-flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-primary)] opacity-0 shadow-sm transition-opacity hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-45"
        >
          <Send className="h-2.5 w-2.5 text-emerald-500" />
          <span>{t('board.card.dispatch')}</span>
        </button>
      )}

      {showQuickReview && (
        <button
          type="button"
          data-testid={`task-quick-review-${task.id}`}
          disabled={!hasReviewPane}
          title={hasReviewPane ? t('board.card.reviewTitle') : t('board.card.noReviewPane')}
          onClick={(e) => {
            e.stopPropagation();
            onQuickReview?.(task);
          }}
          className="absolute bottom-2 right-2 z-10 inline-flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-primary)] opacity-0 shadow-sm transition-opacity hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-45"
        >
          <ArrowRight className="h-2.5 w-2.5 text-amber-500" />
          <span>{t('board.card.sendToReview')}</span>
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
          className="absolute bottom-2 right-2 z-10 inline-flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-primary)] opacity-0 shadow-sm transition-opacity hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100"
        >
          <GitMerge className="h-2.5 w-2.5 text-emerald-500" />
          <span>{t('board.card.mergeGate')}</span>
        </button>
      )}
    </div>
  );
}
