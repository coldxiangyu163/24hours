import { useEffect, useId, useState } from 'react';
import { isPaneBlockedForAutomatedDelivery, type PaneConfig, type PaneRuntimeState } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { DispatchRecipient, matchesRecipient, type Recipient } from './DispatchRecipient';
import { recipientRef } from './taskDraft';

// Keep the original opt-in tied to a particular member. Reassignment, a
// replacement CLI, or an interactive prompt must never silently redirect it.
export function useReviewNotification({
  requestingChanges, target, candidates, runtimes, restored, owner,
}: {
  requestingChanges: boolean;
  target?: PaneConfig;
  candidates?: readonly PaneConfig[];
  runtimes: readonly PaneRuntimeState[];
  restored: boolean;
  owner?: string;
}) {
  type Choice = { recipient: Recipient | null; owner?: string };
  const [choice, setChoice] = useState<Choice | undefined>(restored ? { recipient: null } : undefined);
  const recipient = choice?.recipient;
  const selected = candidates ? candidates.find(p => recipient && matchesRecipient(p, recipient)) : target;
  const status = runtimes.find(rt => rt.paneId === selected?.id)?.status;
  const blocked = Boolean(status && isPaneBlockedForAutomatedDelivery(status));
  const changed = Boolean(recipient && (choice.owner !== owner || !selected || !matchesRecipient(selected, recipient)));
  useEffect(() => {
    if (!requestingChanges) return;
    if (blocked && choice?.recipient !== null) setChoice({ recipient: null });
    else if (choice === undefined) setChoice({ recipient: recipientRef(target), owner });
  }, [requestingChanges, target, choice, blocked, owner]);
  const notify = requestingChanges && !changed && !blocked && recipient !== null ? selected : undefined;
  const choose = (pane?: PaneConfig) => setChoice({ recipient: recipientRef(pane), owner });
  return { visible: Boolean(candidates || target), candidates, runtimes, target, notify, blocked, changed, status, choose };
}

export function ReviewNotification({ option, disabled }: {
  option: ReturnType<typeof useReviewNotification>;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const hintId = useId();
  const { target, notify, candidates, runtimes, status, blocked, changed, choose } = option;
  const hint = blocked ? 'blocked' : changed ? 'changed'
    : !notify ? (candidates ? 'choose' : 'off')
    : status === 'exited' ? 'stopped' : 'idle';
  return (
    <div className="min-w-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)]/60 px-2.5 py-1.5 text-xs text-[var(--text-secondary)]">
      {candidates ? (
        <DispatchRecipient candidates={candidates} selected={notify} onSelect={choose} disabled={disabled}
          testId="review-notify-recipient" runtimes={runtimes}
          emptyChoice={{ label: t('board.reviewNotify.only'), onChoose: () => choose(), hintId }} />
      ) : target && (
        <label className="flex min-h-7 items-center gap-2 font-medium [overflow-wrap:anywhere] pointer-coarse:min-h-10">
          <input type="checkbox" data-testid="review-notify" aria-describedby={hintId}
            checked={Boolean(notify)} disabled={disabled || blocked}
            onChange={event => choose(event.target.checked ? target : undefined)}
            className="focus-ring size-3.5 shrink-0 accent-[var(--accent-fg)]" />
          {t('board.reviewNotify.label', { name: target.name })}
        </label>
      )}
      <p id={hintId} data-testid="review-routing-hint" role="status"
        className={`pb-0.5 ${candidates ? 'mt-1.5' : 'pl-5'} text-[0.6875rem] leading-relaxed ${blocked || changed
          ? 'text-amber-800 dark:text-amber-300' : 'text-[var(--text-muted)]'}`}>
        {t(`board.reviewNotify.${hint}`)}
        {candidates && notify && ' ' + t('board.reviewNotify.keepOwner')}
      </p>
    </div>
  );
}
