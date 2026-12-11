import { useState } from 'react';
import { ArrowUpRight, GitPullRequest } from 'lucide-react';
import { getTaskExternalPr, hasNewExternalPrHead, type ExternalPrRef, type Task } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';

interface ExternalPrReviewActionsProps {
  workspaceId: string;
  entries: readonly ExternalPrRef[];
  observedAt: string;
  tasks?: readonly Task[];
  onOpen?: () => void;
}

export function ExternalPrReviewActions({ workspaceId, entries, observedAt, tasks, onOpen }: ExternalPrReviewActionsProps) {
  const { t } = useI18n();
  const scheduleReview = useAppStore((s) => s.scheduleExternalPrReview);
  const openTask = useAppStore((s) => s.handleNotificationTarget);
  const [pending, setPending] = useState<string | null>(null);

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {entries.map((entry) => {
        const repo = entry.repo.toLowerCase();
        const label = `${entry.repo}#${entry.number}`;
        const key = `${repo}#${entry.number}`;
        const observation = { ...entry, observedAt };
        const existing = tasks?.find((task) => {
          if (task.archived || task.workspaceId !== workspaceId) return false;
          const pr = getTaskExternalPr(task);
          return pr?.number === entry.number && pr.repo.toLowerCase() === repo &&
            (task.status === 'done' || !hasNewExternalPrHead(pr, observation));
        });
        const action = pending === key
          ? t('board.externalPr.scheduling')
          : existing?.seq !== undefined
            ? t('board.externalPr.openReviewNumber', { seq: existing.seq })
            : t(existing ? 'board.externalPr.openReview' : 'board.externalPr.schedule');
        const Icon = existing ? ArrowUpRight : GitPullRequest;

        return (
          <button
            key={key}
            type="button"
            title={`${label}${entry.title ? ` · ${entry.title}` : ''}`}
            disabled={pending !== null}
            onClick={async (event) => {
              event.stopPropagation();
              setPending(key);
              try {
                const canOpenDirectly = existing && (existing.status !== 'review' || useAppStore.getState().handoffs.some(
                  (handoff) => handoff.taskId === existing.id && handoff.kind === 'assign' &&
                    handoff.toRole === 'advisor' && handoff.toPaneId === existing.assignedPaneId &&
                    handoff.round === Math.max(1, existing.reviewRound) &&
                    handoff.deliveryStatus !== 'failed' && handoff.deliveryStatus !== 'cancelled',
                ));
                const task = canOpenDirectly ? existing : await scheduleReview(workspaceId, observation);
                if (task) {
                  onOpen?.();
                  await openTask({ workspaceId, taskId: task.id, view: 'board' });
                }
              } finally {
                setPending(null);
              }
            }}
            className="focus-ring inline-flex min-w-0 items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 text-left text-[0.6875rem] font-medium leading-snug text-[var(--accent-fg)] transition hover:brightness-95 disabled:opacity-60"
          >
            <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="min-w-0 wrap-anywhere">{action}{entries.length > 1 ? ` · ${label}` : ''}</span>
          </button>
        );
      })}
    </div>
  );
}
