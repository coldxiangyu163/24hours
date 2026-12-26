import type { PaneConfig, PaneRuntimeState, WorkspaceRecoveryResponse } from '@24hours/shared';
import { getHandoffDeliveryLabel } from './format';
import { translate } from '../i18n/translate';
import type { Locale } from '../i18n/types';

export type Delivery = WorkspaceRecoveryResponse['deliveries'][number];

// A later dispatch to the same recipient supersedes an older failure. For
// updates of a single receipt the version wins, even when timestamps tie.
export function latestDeliveries(live: readonly Delivery[], history: readonly Delivery[] = []) {
  const latest = new Map<string, Delivery>();
  for (const list of [live, history]) {
    for (const item of list) {
      if (!item.taskId) continue;
      const key = [item.taskId, item.toPaneId, item.kind].join('/');
      const previous = latest.get(key);
      if (!previous || previous.createdAt < item.createdAt ||
          (previous.id === item.id && (previous.deliveryVersion ?? 0) < (item.deliveryVersion ?? 0))) {
        latest.set(key, item);
      }
    }
  }
  return [...latest.values()];
}

export function isPendingDelivery(item: Delivery) {
  return item.deliveryStatus === 'queued' || item.deliveryStatus === 'waiting_idle' ||
    item.deliveryStatus === 'waiting_draft_shield';
}

export function isPendingAssignment(item: Delivery) {
  return isPendingDelivery(item) && (item.kind === 'assign' || item.kind === 'review_request');
}

export function unresolvedDeliveries(live: readonly Delivery[], history: readonly Delivery[]) {
  return latestDeliveries(live, history).filter(item => !isPendingDelivery(item) && item.deliveryStatus !== 'delivered');
}

export function deliveryNeedsAttention(item: Delivery, status?: PaneRuntimeState['status']) {
  return item.deliveryStatus === 'failed' || item.deliveryStatus === 'unconfirmed' ||
    item.deliveryStatus === 'cancelled' || (item.deliveryStatus === 'queued' && status === 'exited');
}

export function deliveryLabel(item: Delivery, status: PaneRuntimeState['status'] | undefined, locale: Locale) {
  return item.deliveryStatus === 'queued' && status === 'exited'
    ? translate(locale, 'board.delivery.awaitingStart')
    : getHandoffDeliveryLabel(item.deliveryStatus, locale);
}

export function dispatchPolicy(pane: Pick<PaneConfig, 'adapterId'>) {
  // A stopped shell could later reopen at a command prompt. Never queue
  // arbitrary task text for execution there.
  return pane.adapterId === 'shell' ? { respectDraftShield: true } :
    { respectDraftShield: true, waitForIdle: true, queueIfStopped: true };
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
