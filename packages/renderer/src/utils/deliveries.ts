import {
  INTERRUPTED_HANDOFF, SHELL_PROMPT_REJECTED, STOPPED_HANDOFF, canReceiveTaskPrompt,
  PANE_BLOCKED_ERROR_CODE, PANE_WAITING_INPUT_ERROR_CODE,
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

export function deliveryProblem(item: Delivery & { error?: string }, locale: Locale) {
  if (isWithdrawn(item)) return undefined;
  const reason = item.deliveryError || item.error;
  if (reason?.startsWith('[' + PANE_WAITING_INPUT_ERROR_CODE + ']') || reason?.startsWith('[' + PANE_BLOCKED_ERROR_CODE + ']')) {
    return translate(locale, 'board.delivery.promptBlocked');
  }
  if (reason?.endsWith('(' + item.toPaneId + ') is stopped. Start the pane or enable queueIfStopped to queue delivery.')) {
    return translate(locale, 'board.delivery.stoppedBeforeSend');
  }
  if (reason === SHELL_PROMPT_REJECTED) return translate(locale, 'board.delivery.shellBlocked');
  if (reason === INTERRUPTED_HANDOFF) return translate(locale, 'board.delivery.interrupted');
  if (reason === STOPPED_HANDOFF) return translate(locale, 'board.delivery.restarted');
  if (reason === `Timed out waiting for pane ${item.toPaneId} to become idle`) return translate(locale, 'board.delivery.timedOut');
  return reason;
}

export function deliveryLabel(item: Delivery, status: PaneRuntimeState['status'] | undefined, locale: Locale) {
  if (item.writePending) return translate(locale, 'fmt.handoffDelivery.writing');
  if (item.deliveryStatus === 'unconfirmed' && item.deliveryCheckedAt) return translate(locale, 'recovery.checked');
  if (isWithdrawn(item)) return translate(locale, 'queue.withdrawn');
  return item.deliveryStatus === 'queued' && status === 'exited'
    ? translate(locale, 'board.delivery.awaitingStart')
    : getHandoffDeliveryLabel(item.deliveryStatus, locale);
}

export { canReceiveTaskPrompt };

export function dispatchPolicy(pane: Pick<PaneConfig, 'adapterId' | 'role'>) {
  return {
    expectedRecipient: { role: pane.role, adapterId: pane.adapterId },
    respectDraftShield: true,
    ...(canReceiveTaskPrompt(pane) ? { waitForIdle: true, queueIfStopped: true } : {}),
  };
}

export function dispatchNotice(pane: PaneConfig | undefined, runtimes: readonly PaneRuntimeState[], locale: Locale) {
  const status = pane && runtimes.find(rt => rt.paneId === pane.id)?.status;
  if (!pane) return null;
  if (!canReceiveTaskPrompt(pane)) return { blocked: true, hint: translate(locale, 'board.delivery.manualShell') };
  if (status === 'blocked' || status === 'waiting_input') {
    return { blocked: true, hint: translate(locale, 'board.delivery.unavailable', { name: pane.name }) };
  }
  if (status === 'exited' || status === 'working') {
    return { blocked: false, hint: translate(locale,
      status === 'exited' ? 'board.delivery.stopped' : 'board.delivery.working', { name: pane.name }) };
  }
  return null;
}
