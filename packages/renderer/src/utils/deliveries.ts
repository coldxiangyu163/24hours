import {
  isPendingDelivery,
  isOutstandingDelivery,
  isWithdrawn,
  latestDeliveries,
  type Delivery,
  type PaneConfig,
  type PaneRuntimeState,
} from '@24hours/shared';
export { deliveryNeedsAttention, isPendingAssignment, isPendingDelivery, latestDeliveries, type Delivery } from '@24hours/shared';
import { getHandoffDeliveryLabel } from './format';
import { translate } from '../i18n/translate';
import type { Locale } from '../i18n/types';

export function unresolvedDeliveries(live: readonly Delivery[], history: readonly Delivery[]) {
  return latestDeliveries(live, history).filter(item => !isPendingDelivery(item) && isOutstandingDelivery(item));
}

export function deliveryLabel(item: Delivery, status: PaneRuntimeState['status'] | undefined, locale: Locale) {
  if (item.writePending) return translate(locale, 'fmt.handoffDelivery.writing');
  if (item.deliveryStatus === 'unconfirmed' && item.deliveryCheckedAt) return translate(locale, 'recovery.checked');
  if (isWithdrawn(item)) return translate(locale, 'queue.withdrawn');
  return item.deliveryStatus === 'queued' && status === 'exited'
    ? translate(locale, 'board.delivery.awaitingStart')
    : getHandoffDeliveryLabel(item.deliveryStatus, locale);
}

export function dispatchPolicy(pane: Pick<PaneConfig, 'adapterId' | 'role'>) {
  // A stopped shell could later reopen at a command prompt. Never queue
  // arbitrary task text for execution there.
  return {
    expectedRecipient: { role: pane.role, adapterId: pane.adapterId },
    respectDraftShield: true,
    ...(pane.adapterId === 'shell' ? {} : { waitForIdle: true, queueIfStopped: true }),
  };
}

export function dispatchNotice(pane: PaneConfig | undefined, runtimes: readonly PaneRuntimeState[], locale: Locale) {
  const status = pane && runtimes.find(rt => rt.paneId === pane.id)?.status;
  if (!pane || !status) return null;
  if (status === 'blocked' || status === 'waiting_input' || (status === 'exited' && pane.adapterId === 'shell')) {
    return { blocked: true, hint: translate(locale, 'board.delivery.unavailable', { name: pane.name }) };
  }
  if (status === 'exited' || (status === 'working' && pane.adapterId !== 'shell')) {
    return { blocked: false, hint: translate(locale,
      status === 'exited' ? 'board.delivery.stopped' : 'board.delivery.working', { name: pane.name }) };
  }
  return null;
}
