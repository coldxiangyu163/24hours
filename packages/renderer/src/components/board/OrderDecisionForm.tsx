import { useMemo, useState } from 'react';
import { canReceiveTaskPrompt, isRecord, type OrderDecision, type OrderReceipt, type PaneConfig } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { draftKey, readWindowDraft, useWindowDraft } from '../../store/windowDrafts';
import { nextClientRequestId } from '../../utils/clientRequestId';
import { amber, field, outline, primary } from '../delivery/styles';
import type { useOrderReceipt } from './useOrderReceipt';

export function OrderDecisionForm({ receipt, panes, state }: {
  receipt: OrderReceipt;
  panes: readonly PaneConfig[];
  state: ReturnType<typeof useOrderReceipt>;
}) {
  const { t } = useI18n();
  const [choice, setChoice] = useState<{ action: OrderDecision['decision']; head: string; id: string }>();
  const key = useAppStore(s => draftKey(s, 'decision/' + receipt.taskId, receipt.workspaceId));
  const [reason, setReason] = useState(() => {
    const saved = readWindowDraft(key);
    return isRecord(saved) && saved.attemptId === receipt.attemptId && typeof saved.reason === 'string' &&
      saved.reason.length <= 1000 ? saved.reason : '';
  });
  // Never restore a confirmation, an approval, or a recipient choice.
  const draft = useWindowDraft(key, useMemo(() =>
    reason.trim() && receipt.status !== 'retired' ? { attemptId: receipt.attemptId, reason } : null,
  [receipt.attemptId, receipt.status, reason]));
  const [checked, setChecked] = useState(false);
  const [recipient, setRecipient] = useState({ id: receipt.owner.paneId, adapterId: receipt.owner.adapterId });
  const devs = panes.filter(p => p.role === 'dev' && p.permissionScope !== 'read-only' && canReceiveTaskPrompt(p));
  const owner = devs.find(p => p.id === recipient.id && p.adapterId === recipient.adapterId);
  const actions = receipt.humanActions ?? [];
  if (!actions.length || !receipt.currentHeadSha) return null;
  if (!choice || !actions.includes(choice.action)) return <div className="flex flex-wrap gap-2" data-testid="order-decisions">
    {actions.map(action => <button type="button" key={action} data-testid={'order-' + action}
      className={outline} disabled={state.saving || state.loading} onClick={() => {
        setChoice({ action, head: receipt.currentHeadSha!, id: nextClientRequestId('order') });
        setChecked(false);
      }}>{t(`order.decision.${action}`)}</button>)}
  </div>;
  const archive = choice.action === 'archive';
  const changed = choice.head !== receipt.currentHeadSha;
  const disabled = !checked || !reason.trim() || state.saving || state.loading || changed || !archive && !owner;
  return (
    <form className="space-y-3 rounded-lg border border-[var(--border-default)] p-3" data-testid="order-owner-decision"
      onSubmit={e => {
        e.preventDefault();
        if (disabled) return;
        void state.manage({
          action: 'resolve', decision: choice.action, attemptId: receipt.attemptId, requestId: choice.id,
          expectedHeadSha: choice.head, confirmHumanApproval: true, reason: reason.trim(),
          ...(!archive && owner ? { developerPaneId: owner.id } : {}),
        });
      }}>
      <h4 className="font-medium text-[var(--text-primary)]">{t(`order.decision.${choice.action}`)} · <code>{choice.head.slice(0, 8)}</code></h4>
      <p>{t(archive ? 'order.decision.hintEnd' : 'order.decision.hintExtra')}</p>
      {!archive && <label className="flex flex-col gap-1.5">
        <span>{t('order.choose')}</span>
        <select className={field} value={owner?.id ?? ''} disabled={state.saving}
          onChange={e => {
            const selected = devs.find(d => d.id === e.target.value);
            if (selected) setRecipient({ id: selected.id, adapterId: selected.adapterId });
            setChecked(false);
          }}>
          {!owner && <option disabled value="">{t('order.choose')}</option>}
          {devs.map(dev => <option key={dev.id} value={dev.id}>{dev.name} · {dev.adapterId} · {dev.id}</option>)}
        </select>
      </label>}
      <label className="flex flex-col gap-1.5">
        <span>{t('order.decision.reason')}</span>
        <textarea data-testid="order-decision-reason" autoFocus className={field} rows={2} required maxLength={1000}
          value={reason} disabled={state.saving} onChange={e => { setReason(e.target.value); setChecked(false); }} />
      </label>
      {draft.volatileOnly && <p role="status" className={amber}>{t('board.draft.volatile')}</p>}
      {changed ? <p className={amber} role="alert">{t('order.reviewCheckout')}</p> :
        <label className="flex min-h-8 items-center gap-2">
          <input type="checkbox" data-testid="order-decision-checked" className="size-4 shrink-0 accent-[var(--accent)]"
            checked={checked} disabled={state.saving} onChange={e => setChecked(e.target.checked)} />
          <span>{t('order.decision.ack')}</span>
        </label>}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={outline} disabled={state.saving} onClick={() => { setChoice(undefined); setReason(''); draft.clear(); }}>{t('common.cancel')}</button>
        <button type="submit" data-testid="order-decision-submit" className={primary} disabled={disabled}>
          {t(archive ? 'order.decision.confirmEnd' : 'order.decision.confirmExtra')}
        </button>
      </div>
    </form>
  );
}
