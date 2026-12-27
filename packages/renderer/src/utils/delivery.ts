import type { OrderReceipt } from '@24hours/shared';
import { EN_MESSAGES, type useI18n, type TranslationKey } from '../i18n';

type Translate = ReturnType<typeof useI18n>['t'];

export function orderNext(t: Translate, receipt: Pick<OrderReceipt, 'next' | 'blockers'> & {
  waitingFor?: Pick<NonNullable<OrderReceipt['waitingFor']>, 'name' | 'reason'>;
}) {
  if (receipt.waitingFor) return t(`order.wait.${receipt.waitingFor.reason}`, { name: receipt.waitingFor.name });
  if (receipt.next === 'start_when_available' && !receipt.blockers.length) return t('order.next.readyToStart');
  const blocker = receipt.blockers.map(b => 'order.blocker.' + b).find(key => Object.hasOwn(EN_MESSAGES, key));
  const key = blocker ?? 'order.next.' + receipt.next;
  return t(Object.hasOwn(EN_MESSAGES, key) ? key as TranslationKey : 'order.next.resolve_blocker');
}

export function planBlocker(blockers: readonly string[]) {
  return blockers.includes('PLAN_TARGET_CHANGED') ? 'order.home.planMoved'
    : blockers.includes('PLAN_TARGET_UNKNOWN') ? 'inbox.planUnknown'
    : blockers.includes('PLAN_POLICY_CHANGED') ? 'order.home.planPolicy' : 'order.home.planBlocked';
}
