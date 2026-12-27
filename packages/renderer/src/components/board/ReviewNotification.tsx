import { useEffect, useId, useState } from 'react';
import { isPaneBlockedForAutomatedDelivery, type PaneConfig, type PaneRuntimeState } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { matchesRecipient, type Recipient } from './DispatchRecipient';
import { recipientRef } from './taskDraft';

// Keep the original opt-in tied to a particular member. Reassignment, a
// replacement CLI, or an interactive prompt must never silently redirect it.
export function useReviewNotification(
  requestingChanges: boolean,
  target: PaneConfig | undefined,
  runtimes: readonly PaneRuntimeState[],
  restored: boolean,
) {
  const [choice, setChoice] = useState<Recipient | null | undefined>(restored ? null : undefined);
  const status = runtimes.find(rt => rt.paneId === target?.id)?.status;
  const blocked = Boolean(status && isPaneBlockedForAutomatedDelivery(status));
  const changed = Boolean(choice && (!target || !matchesRecipient(target, choice)));
  useEffect(() => {
    if (!requestingChanges) return;
    if (blocked) setChoice(null);
    else if (choice === undefined) setChoice(recipientRef(target));
  }, [requestingChanges, target, choice, blocked]);
  const notify = requestingChanges && !changed && !blocked && choice !== null ? target : undefined;
  return { target, notify, blocked, changed, status, setChoice };
}

export function ReviewNotification({ option, disabled }: {
  option: ReturnType<typeof useReviewNotification>;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const hintId = useId();
  const { target, notify, status, blocked, changed, setChoice } = option;
  if (!target) return null;
  const hint = blocked ? 'blocked' : changed ? 'changed' : !notify ? 'off' :
    status === 'exited' ? 'stopped' : 'idle';
  return (
    <div className="min-w-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)]/60 px-2.5 py-1.5 text-xs text-[var(--text-secondary)]">
      <label className="flex min-h-7 items-center gap-2 font-medium [overflow-wrap:anywhere] pointer-coarse:min-h-10">
        <input type="checkbox" data-testid="review-notify" aria-describedby={hintId}
          checked={Boolean(notify)} disabled={disabled || blocked}
          onChange={event => setChoice(event.target.checked ? recipientRef(target) : null)}
          className="focus-ring size-3.5 shrink-0 accent-[var(--accent-fg)]" />
        {t('board.reviewNotify.label', { name: target.name })}
      </label>
      <p id={hintId} data-testid="review-routing-hint" role="status"
        className={`pb-0.5 pl-5 text-[0.6875rem] leading-relaxed ${blocked || changed
          ? 'text-amber-800 dark:text-amber-300' : 'text-[var(--text-muted)]'}`}>
        {t(`board.reviewNotify.${hint}`)}
      </p>
    </div>
  );
}
