import { removeDetailDraft } from './windowDrafts';
import type { StoreApi } from 'zustand';
import {
  DEFAULT_PTY_COLS,
  DEFAULT_PTY_ROWS,
  PATROL_RECENT_RUN_LIMIT,
  type AdapterId,
  type Alert,
  outstandingReceipts,
  isPendingDelivery,
  isWithdrawn,
  type HandoffEvent,
  type Delivery,
  type ListWorkspacesResponse,
  type PaneRuntimeState,
  type PatrolRun,
  type PatrolStats24h,
  type Task,
  type WorkspaceConfig,
  type WorkspaceSnapshotResponse,
  type WorkspaceTaskSummary,
} from '@24hours/shared';
import { deliveryLabel, deliveryProblem } from '../utils/deliveries';
import { isCandidateReady } from '../utils/taskFeedback';
import { apiClient, ApiClientError } from '../api/client';
import { wsClient } from '../api/ws';
import {
  buildWorkspaceTabs,
  loadWorkspaceTabOrder,
  resolveActiveWorkspaceTab,
} from '../components/panes/splitLayout';
import { translate } from '../i18n/translate';
import type { Locale } from '../i18n/types';
import type { NotificationTarget } from '../vite-env';
import { hasDesktopMachinesBridge } from '../utils/machines';
import {
  STORAGE_KEYS,
  applyWorkspaceOrder,
  deliveryStartKey,
  readStorage,
  loadWorkspaceOrder,
  resolveActiveTabAfterWorkspaceSync,
  resolveWorkspaceOrderTargetKey,
  saveWorkspaceOrder,
  savedCompanionDrawer,
  syncSavedWorkspaceOrder,
  writeStorage,
} from './storagePrefs';
import {
  MAX_WARM_WORKSPACES,
  type AppState,
  type DeliveryNotice,
  type ExplicitPaneFocusSignal,
  type PaneLifecycleAction,
  type PendingPaneActions,
  type RendererWorkspaceSummary,
  type ReceiptUpdates,
  type ToastItem,
  type WarmWorkspaceStageSnapshot,
  type WorkspacePaneViewState,
} from './types';

export const MAX_TOASTS = 3;
export const TOAST_DEDUP_WINDOW_MS = 4000;
export const DESKTOP_NOTIF_DEDUP_WINDOW_MS = 10_000;

export const DESKTOP_NOTIFY_ALERT_KINDS: ReadonlySet<Alert['kind']> = new Set([
  'merge_ready',
  'review_escalated',
  'pane_exited',
  'pane_stalled',
  'human_input_needed',
]);

export const VALID_NAV_VIEWS: ReadonlySet<string> = new Set([
  'panes',
  'delivery',
  'board',
  'patrols',
  'settings',
]);

const EMPTY_PANES: PaneRuntimeState[] = [];
const EMPTY_TASKS: Task[] = [];
const EMPTY_HANDOFFS: HandoffEvent[] = [];
const EMPTY_PATROL_RUNS: PatrolRun[] = [];
const EMPTY_STRING_LIST: string[] = [];

export interface TrackedTaskFlags {
  open: boolean;
  ready: boolean;
  seq: number;
  synced: boolean;
}

export const syncState = {
  recentToastKeys: new Map<string, number>(),
  recentDesktopNotifKeys: new Map<string, number>(),
  sessionExpiryHandling: false,
  pendingModelRequests: new Map<AdapterId, { promise: Promise<void>; refresh: boolean }>(),
  // List requests supersede one another. Live mutations only supersede affected records.
  workspaceListRequestSeq: 0,
  daemonConnectionAttempt: 0,
  machineSwitchSeq: 0,
  pendingMachineSwitchTargetId: null as string | null,
  alertHydrationSeq: 0,
  webhooksRequestSeq: 0,
  workspaceListSync: undefined as 'startup' | 'reconnect' | undefined,
  // Request starts and live events share a clock for ordering equal server timestamps.
  workspaceEventSeq: 0,
  workspaceTargetSeq: 0,
  workspaceMutationSeq: new Map<string, number>(),
  workspaceConfigCommitStartSeq: new Map<string, number>(),
  workspaceDeletedSeq: new Map<string, number>(),
  paneStatusMutationSeq: new Map<string, number>(),
  paneActionRequests: new Map<string, { actions: PendingPaneActions }>(),
  workspaceTaskMutationSeq: new Map<string, number>(),
  workspaceTaskSummaryMutationSeq: new Map<string, number>(),
  syntheticTaskSummaryWorkspaces: new Set<string>(),
  alertMutationSeq: new Map<string, number>(),
  alertReads: new Set<number>(),
  alertWorkspaceSeq: new Map<string, number>(),
  // HTTP and WS can both confirm an acknowledgement after its row leaves the display window.
  recentAlertAcks: new Set<string>(),
  snapshots: new Set<WorkspaceSnapshotVersion>(),
  taskWriteSeq: new Map<string, number>(),
  drawerLeave: undefined as undefined | ((proceed: () => void) => boolean),
  trackedWorkspaceTasks: new Map<string, Map<string, TrackedTaskFlags>>(),
  loadMoreHandoffsInFlight: new Set<string>(),
  readingHistory: new Map<string, string>(),
  toastDismissTimers: new Map<string, ReturnType<typeof setTimeout> | number>(),
  pendingLocalCreateCount: 0,
  selectionSeq: 0,
  snapshotRequestSeq: 0,
  // Only a successful snapshot can supersede an earlier request for the same selection.
  committedSeqForSelection: 0,
  navigationSeq: 0,
  explicitPaneFocusSeq: 0,
  explicitPatrolsFocusCounter: 0,
  // Only the current selection has waiters. A new selection releases them before advancing the sequence.
  selectionCommitWaiters: new Set<() => void>(),
};

let boundStore: Pick<StoreApi<AppState>, 'getState' | 'setState'> | null = null;

export function bindStoreAccess(store: Pick<StoreApi<AppState>, 'getState' | 'setState'>): void {
  boundStore = store;
}

function getBoundStore(): Pick<StoreApi<AppState>, 'getState' | 'setState'> {
  if (!boundStore) {
    throw new Error('AppStore has not been initialized yet.');
  }
  return boundStore;
}

export function getErrorMessage(err: unknown): string {
  if (err instanceof ApiClientError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

export function workspaceConnectionError(err: unknown): 'workspaceLoad.accessDenied' | 'workspaceLoad.unavailable' {
  return err instanceof ApiClientError && (err.status === 401 || err.status === 403)
    ? 'workspaceLoad.accessDenied'
    : 'workspaceLoad.unavailable';
}

type NotificationOptions = Pick<DeliveryNotice, 'isTaskHandoff' | 'escalated' | 'manualEscalation' | 'review'>;

export function latestHandoff(state: AppState, received: HandoffEvent) {
  const current = isDisplayedWorkspace(state, received.workspaceId)
    ? state : state.warmWorkspaceSnapshots[received.workspaceId];
  const live = current?.handoffs.find(h => h.id === received.id);
  return applyReceiptUpdate(live ? newerHandoff(live, received) : received, current?.receiptUpdates);
}

function pendingNotice(h: HandoffEvent, options: NotificationOptions): DeliveryNotice | undefined {
  if (!isPendingDelivery(h)) return;
  return { ...options, workspaceId: h.workspaceId, id: h.id, deliveryVersion: h.deliveryVersion };
}

export function reviewDeliveryNotice(
  locale: Locale, handoff: HandoffEvent | undefined, escalated: boolean, summary?: string,
): Pick<ToastItem, 'description' | 'tone' | 'receipt'> {
  const status = handoff?.deliveryStatus;
  const queued = status === 'queued' || status === 'waiting_draft_shield' || status === 'waiting_idle';
  const failed = handoff && status === 'failed';
  const unresolved = handoff && (status === 'cancelled' || status === 'unconfirmed');
  const description = failed
    ? translate(locale, 'toast.review.notifyFailed', {
        reason: deliveryProblem(handoff, locale) || translate(locale, 'toast.review.paneMayBeStopped'),
      })
    : unresolved ? deliveryLabel(handoff, undefined, locale)
    : handoff?.writePending ? translate(locale, 'fmt.handoffDelivery.writing')
    : queued ? translate(locale, 'toast.review.notifyQueued', {
        status: translate(locale, `toast.review.deliveryStatus.${status}`),
      })
    : summary ?? translate(locale, 'toast.handoff.deliveredPane');
  return {
    description,
    tone: failed ? 'error' : escalated || queued || unresolved ? 'warning' : handoff?.writePending ? 'info' : 'success',
    receipt: handoff && pendingNotice(handoff, { review: true, escalated }),
  };
}

export function buildHandoffDeliveryToast(
  locale: Locale,
  handoff: HandoffEvent,
  fallbackDescription: string,
  options: NotificationOptions = {},
): Omit<ToastItem, 'id'> {
  return {
    ...deliveryNoticeText(locale, handoff, fallbackDescription, options),
    receipt: pendingNotice(handoff, options),
  };
}

function deliveryNoticeText(
  locale: Locale, handoff: HandoffEvent, fallbackDescription: string, options: NotificationOptions,
): Pick<ToastItem, 'title' | 'description' | 'tone'> {
  if (isWithdrawn(handoff)) return { title: translate(locale, 'queue.done'), tone: 'info' };
  const isTaskHandoff = Boolean(options?.isTaskHandoff);
  const escalated = Boolean(options?.escalated);
  const escalationTitle = options?.manualEscalation
    ? translate(locale, 'toast.handoff.escalatedManual')
    : translate(locale, 'toast.handoff.escalatedCapReached');
  const errDetail = deliveryProblem(handoff, locale);

  if (handoff.writePending) {
    return {
      title: translate(locale, 'fmt.handoffDelivery.writing'),
      description: escalated ? escalationTitle : fallbackDescription,
      tone: 'info',
    };
  }
  switch (handoff.deliveryStatus) {
    case 'delivered':
      return {
        title: escalated
          ? escalationTitle
          : isTaskHandoff
            ? translate(locale, 'toast.handoff.deliveredTask')
            : translate(locale, 'toast.handoff.deliveredPane'),
        description: fallbackDescription,
        tone: escalated ? 'warning' : 'success',
      };

    case 'waiting_draft_shield':
      return {
        title: escalated
          ? translate(locale, 'toast.handoff.escalatedDraftShield', { title: escalationTitle })
          : translate(locale, 'toast.handoff.deferredDraftShield'),
        description: errDetail || translate(locale, 'toast.handoff.draftShieldDesc'),
        tone: 'warning',
      };

    case 'waiting_idle':
      return {
        title: escalated
          ? translate(locale, 'toast.handoff.escalatedWaitingIdle', { title: escalationTitle })
          : translate(locale, 'toast.handoff.waitingIdle'),
        description: errDetail || fallbackDescription,
        tone: 'info',
      };

    case 'queued':
      return {
        title: escalated
          ? translate(locale, 'toast.handoff.escalatedQueued', { title: escalationTitle })
          : isTaskHandoff
            ? translate(locale, 'toast.handoff.queuedTask')
            : translate(locale, 'toast.handoff.queuedPane'),
        description: errDetail || translate(locale, 'toast.handoff.queuedDesc'),
        tone: 'warning',
      };

    case 'unconfirmed':
      return { title: translate(locale, 'fmt.handoffDelivery.unconfirmed'), description: errDetail, tone: 'warning' };
    case 'failed':
      return {
        title: isTaskHandoff
          ? translate(locale, 'toast.handoff.failedTask')
          : translate(locale, 'toast.handoff.failedPane'),
        description: errDetail || translate(locale, 'toast.handoff.failedDesc'),
        tone: 'error',
      };

    case 'cancelled':
      return {
        title: isTaskHandoff
          ? translate(locale, 'toast.handoff.cancelledTask')
          : translate(locale, 'toast.handoff.cancelledPane'),
        description: errDetail || fallbackDescription,
        tone: 'warning',
      };
  }
}

// Keep the same ID, dismissal timer and ordering. A completed background
// handoff must not reopen a dismissed toast or replace another recipient's.
export function reflectDelivery(toasts: ToastItem[], handoff: HandoffEvent, state: Pick<AppState, 'locale' | 'workspaces'>): ToastItem[] {
  const matches = ({ receipt }: ToastItem) => receipt && receipt.workspaceId === handoff.workspaceId &&
    receipt.id === handoff.id && (receipt.deliveryVersion === undefined ||
      (handoff.deliveryVersion !== undefined && receipt.deliveryVersion < handoff.deliveryVersion));
  if (!toasts.some(matches)) return toasts;
  const { locale } = state;
  const pane = state.workspaces.find(ws => ws.id === handoff.workspaceId)?.panes.find(p => p.id === handoff.toPaneId);
  return toasts.map(toast => {
    if (!matches(toast)) return toast;
    const receipt = toast.receipt!;
    const notice = receipt.review
      ? reviewDeliveryNotice(locale, handoff, Boolean(receipt.escalated))
      : buildHandoffDeliveryToast(locale, handoff, pane?.name ?? handoff.toRole, receipt);
    return { ...toast, description: undefined, ...notice };
  });
}

function shouldEmitDesktopNotification(): boolean {
  if (typeof document === 'undefined') return true;
  if (document.hidden) return true;
  if (typeof document.hasFocus === 'function') {
    return !document.hasFocus();
  }
  return false;
}

export function emitDesktopNotification(
  title: string,
  body: string,
  target: NotificationTarget,
  dedupKey: string,
  onClickTarget: (target: NotificationTarget) => void,
): void {
  if (!shouldEmitDesktopNotification()) return;

  const now = Date.now();
  const prevTs = syncState.recentDesktopNotifKeys.get(dedupKey);
  if (prevTs !== undefined && now - prevTs < DESKTOP_NOTIF_DEDUP_WINDOW_MS) {
    return;
  }
  syncState.recentDesktopNotifKeys.set(dedupKey, now);
  if (syncState.recentDesktopNotifKeys.size > 50) {
    for (const [k, ts] of syncState.recentDesktopNotifKeys) {
      if (now - ts >= DESKTOP_NOTIF_DEDUP_WINDOW_MS) syncState.recentDesktopNotifKeys.delete(k);
    }
  }

  const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
  if (bridge?.showNotification) {
    void bridge.showNotification(title, body, target);
    return;
  }

  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    try {
      const notif = new Notification(title, { body });
      notif.onclick = () => {
        try {
          if (typeof window !== 'undefined') window.focus?.();
        } catch {
          // ignore focus restrictions
        }
        onClickTarget(target);
        try {
          notif.close();
        } catch {
          // ignore close errors
        }
      };
    } catch {
      // ignore Notification constructor errors in restricted browsers
    }
  }
}

export function nextExplicitPaneFocus(
  prev: ExplicitPaneFocusSignal | null,
  paneId: string,
  claimResize = false,
): ExplicitPaneFocusSignal {
  syncState.explicitPaneFocusSeq = Math.max(syncState.explicitPaneFocusSeq, prev?.seq ?? 0) + 1;
  return claimResize
    ? { paneId, seq: syncState.explicitPaneFocusSeq, claimResize: true }
    : { paneId, seq: syncState.explicitPaneFocusSeq };
}

export function nextExplicitPatrolsFocusSeq(prev: number): number {
  syncState.explicitPatrolsFocusCounter = Math.max(syncState.explicitPatrolsFocusCounter, prev) + 1;
  return syncState.explicitPatrolsFocusCounter;
}

export function waitForSelectionCommitted(sel: number): Promise<void> {
  if (sel !== syncState.selectionSeq || syncState.committedSeqForSelection !== 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    syncState.selectionCommitWaiters.add(resolve);
  });
}

export function settleSelectionWaiters(sel: number): void {
  if (sel !== syncState.selectionSeq) return;
  for (const resolve of syncState.selectionCommitWaiters) resolve();
  syncState.selectionCommitWaiters.clear();
}

export function beginWorkspaceSelection(): number {
  for (const snapshot of syncState.snapshots) snapshot.controller.abort();
  settleSelectionWaiters(syncState.selectionSeq);
  syncState.committedSeqForSelection = 0;
  return ++syncState.selectionSeq;
}

export function resetWorkspaceSync(): void {
  syncState.workspaceTargetSeq = ++syncState.workspaceEventSeq;
  syncState.workspaceListRequestSeq++;
  syncState.alertHydrationSeq++;
  syncState.webhooksRequestSeq++;
  syncState.workspaceListSync = undefined;
  syncState.workspaceMutationSeq.clear();
  syncState.workspaceConfigCommitStartSeq.clear();
  syncState.workspaceDeletedSeq.clear();
  syncState.paneStatusMutationSeq.clear();
  syncState.paneActionRequests.clear();
  syncState.workspaceTaskMutationSeq.clear();
  syncState.workspaceTaskSummaryMutationSeq.clear();
  syncState.syntheticTaskSummaryWorkspaces.clear();
  syncState.alertMutationSeq.clear();
  syncState.alertReads.clear();
  syncState.alertWorkspaceSeq.clear();
  syncState.recentAlertAcks.clear();
  syncState.taskWriteSeq.clear();
  for (const snapshot of syncState.snapshots) snapshot.controller.abort();
  syncState.snapshots.clear();
  syncState.trackedWorkspaceTasks.clear();
  syncState.loadMoreHandoffsInFlight.clear();
  syncState.readingHistory.clear();
  for (const timer of syncState.toastDismissTimers.values()) {
    clearTimeout(timer as ReturnType<typeof setTimeout>);
  }
  syncState.toastDismissTimers.clear();
  syncState.recentToastKeys.clear();
  syncState.recentDesktopNotifKeys.clear();
  syncState.sessionExpiryHandling = false;
  syncState.pendingLocalCreateCount = 0;
  if (boundStore) {
    const state = boundStore.getState();
    const hasWarm =
      state.warmWorkspaceIds.length > 0 || Object.keys(state.warmWorkspaceSnapshots).length > 0;
    const hasToasts = state.toasts.length > 0;
    if (hasWarm || hasToasts) {
      boundStore.setState({
        ...(hasWarm ? clearWarmWorkspaces() : {}),
        ...(hasToasts ? { toasts: [] } : {}),
      });
    }
  }
  beginWorkspaceSelection();
}

export function toWorkspaceTaskSummary(task: Task): WorkspaceTaskSummary {
  return {
    id: task.id,
    ...(task.seq !== undefined ? { seq: task.seq } : {}),
    title: task.title,
  };
}

export function toWorkspaceTaskSummaries(
  tasks: readonly Task[],
  panes: readonly PaneRuntimeState[] = [],
): WorkspaceTaskSummary[] {
  const boundTaskIds = new Set(
    panes
      .map((pane) => pane.activeTaskId)
      .filter((taskId): taskId is string => Boolean(taskId)),
  );
  return tasks
    .filter((task) => boundTaskIds.has(task.id) || (!task.archived && task.status !== 'done'))
    .map(toWorkspaceTaskSummary);
}

export function upsertWorkspaceSummaryTask(
  existingTasks: readonly WorkspaceTaskSummary[] | undefined,
  task: Task,
  panes: readonly PaneRuntimeState[] | undefined,
): WorkspaceTaskSummary[] {
  const isBound = Boolean(panes?.some((pane) => pane.activeTaskId === task.id));
  const keep = isBound || (!task.archived && task.status !== 'done');
  const list = existingTasks ?? [];
  if (!keep) {
    return list.filter((item) => item.id !== task.id);
  }
  const nextEntry = toWorkspaceTaskSummary(task);
  if (list.some((item) => item.id === task.id)) {
    return list.map((item) => (item.id === task.id ? nextEntry : item));
  }
  return [nextEntry, ...list];
}

export function removeWorkspaceSummaryTask(
  existingTasks: readonly WorkspaceTaskSummary[] | undefined,
  taskId: string,
): WorkspaceTaskSummary[] | undefined {
  if (!existingTasks) return undefined;
  return existingTasks.filter((item) => item.id !== taskId);
}

function mergeWorkspaceSummaryTasks(
  incoming: WorkspaceTaskSummary[] | undefined,
  existing: WorkspaceTaskSummary[] | undefined,
  hasLiveMutation: boolean,
  isSyntheticExisting: boolean,
): WorkspaceTaskSummary[] | undefined {
  if (!hasLiveMutation) {
    return incoming ?? existing;
  }
  if (!existing) return incoming;
  if (!isSyntheticExisting || !incoming) return existing;
  const byId = new Map(incoming.map((item) => [item.id, item]));
  for (const item of existing) {
    byId.set(item.id, item);
  }
  return [...byId.values()];
}

export function toTrackedTaskFlags(task: Task, seq: number, synced = true): TrackedTaskFlags {
  return {
    open: !task.archived && task.status !== 'done',
    ready: isCandidateReady(task),
    seq,
    synced,
  };
}

function seedTrackedWorkspaceTasks(workspaceId: string, tasks: readonly Task[]): void {
  const seq = ++syncState.workspaceEventSeq;
  const map = new Map<string, TrackedTaskFlags>();
  for (const task of tasks) {
    map.set(task.id, toTrackedTaskFlags(task, seq, true));
  }
  syncState.trackedWorkspaceTasks.set(workspaceId, map);
}

function pruneStaleTrackedWorkspaceTasks(
  displayedId: string | null,
  validWorkspaceIds: ReadonlySet<string>,
  seqBefore: number,
): void {
  for (const [wid, taskMap] of syncState.trackedWorkspaceTasks) {
    if (!validWorkspaceIds.has(wid)) {
      syncState.trackedWorkspaceTasks.delete(wid);
      continue;
    }
    if (displayedId && wid === displayedId) continue;
    // Skip pruning workspaces whose counts came from newer live WS mutations after seqBefore.
    if ((syncState.workspaceTaskMutationSeq.get(wid) ?? 0) > seqBefore) continue;
    for (const [taskId, flags] of taskMap) {
      if (flags.seq <= seqBefore) taskMap.delete(taskId);
    }
    if (taskMap.size === 0) syncState.trackedWorkspaceTasks.delete(wid);
  }
}

const ALERT_PAGE_SIZE = 100;

function countUnread(alerts: readonly Alert[]): number {
  return alerts.reduce((n, alert) => alert.acknowledged ? n : n + 1, 0);
}

export function trimAlertWindow(alerts: readonly Alert[], limit = ALERT_PAGE_SIZE): Alert[] {
  const byId = new Map<string, Alert>();
  for (const alert of alerts) {
    byId.set(alert.id, alert);
  }
  const sorted = [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  let unackedCount = 0;
  for (const alert of sorted) {
    if (!alert.acknowledged) unackedCount += 1;
  }
  let remainingAckSlots = Math.max(0, limit - unackedCount);
  const kept: Alert[] = [];
  for (const alert of sorted) {
    if (!alert.acknowledged) {
      kept.push(alert);
    } else if (remainingAckSlots > 0) {
      remainingAckSlots -= 1;
      kept.push(alert);
    }
  }
  return kept;
}

export function dismissAlertNotices(state: AppState, matches: (alert: Alert) => boolean): void {
  for (const toast of state.toasts) {
    if (toast.alert && matches(toast.alert)) state.dismissToast(toast.id);
  }
}

export function recordAlertMutation(alert: Alert): boolean {
  const acks = syncState.recentAlertAcks;
  // Acknowledgements are final for this ID. Later occurrences get new IDs.
  if (acks.has(alert.id)) return false;
  if (alert.acknowledged) {
    acks.add(alert.id);
    if (acks.size > 500) acks.delete(acks.values().next().value!);
  }
  const seq = ++syncState.workspaceEventSeq;
  syncState.alertWorkspaceSeq.set(alert.workspaceId, seq);
  if (syncState.alertReads.size) syncState.alertMutationSeq.set(alert.id, seq);
  return true;
}

function finishAlertRead(seq: number): void {
  syncState.alertReads.delete(seq);
  const oldest = Math.min(...syncState.alertReads);
  for (const [id, last] of syncState.alertMutationSeq) if (last <= oldest) syncState.alertMutationSeq.delete(id);
}

function mergeHydratedWorkspaceAlerts(
  existingAlerts: readonly Alert[],
  fetchedAlerts: readonly Alert[],
  seqBefore: number,
): Alert[] {
  const byId = new Map<string, Alert>();
  for (const alert of fetchedAlerts) {
    // A bulk acknowledgement can finish before a previously uncached row arrives.
    const acknowledged = (syncState.alertMutationSeq.get(alert.id) ?? 0) > seqBefore && syncState.recentAlertAcks.has(alert.id);
    byId.set(alert.id, acknowledged && !alert.acknowledged ? { ...alert, acknowledged: true } : alert);
  }
  for (const existing of existingAlerts) {
    if ((syncState.alertMutationSeq.get(existing.id) ?? 0) > seqBefore) {
      byId.set(existing.id, existing);
    }
  }
  return trimAlertWindow([...byId.values()]);
}

export function applyAlertToSummary(
  existing: RendererWorkspaceSummary | undefined,
  alert: Alert,
  kind: 'created' | 'updated',
): RendererWorkspaceSummary {
  const prevAlerts = existing?.alerts ?? [];
  const prevEntry = prevAlerts.find((a) => a.id === alert.id);
  const nextAlerts =
    kind === 'created'
      ? trimAlertWindow([alert, ...prevAlerts.filter((a) => a.id !== alert.id)])
      : prevEntry
        ? trimAlertWindow(prevAlerts.map((a) => (a.id === alert.id ? alert : a)))
        : trimAlertWindow([...prevAlerts, alert]);

  const cachedUnacked = nextAlerts.filter((a) => !a.acknowledged).length;
  const baseCount =
    existing?.unackedAlertCount ?? prevAlerts.filter((a) => !a.acknowledged).length;
  let nextUnacked = baseCount;
  if (prevEntry) {
    if (!prevEntry.acknowledged && alert.acknowledged) {
      nextUnacked = Math.max(0, baseCount - 1);
    } else if (prevEntry.acknowledged && !alert.acknowledged) {
      nextUnacked = baseCount + 1;
    }
  } else if (!alert.acknowledged) {
    nextUnacked = baseCount + 1;
  } else if (kind === 'updated' && alert.acknowledged && baseCount > 0) {
    // Out-of-cache alert acknowledged: decrement baseCount without dropping below cached unacked alerts.
    nextUnacked = Math.max(0, baseCount - 1);
  }
  nextUnacked = Math.max(cachedUnacked, nextUnacked);

  return {
    runningPaneCount: existing?.runningPaneCount ?? 0,
    openTaskCount: existing?.openTaskCount ?? 0,
    enabledPatrolCount: existing?.enabledPatrolCount ?? 0,
    ...existing,
    unackedAlertCount: nextUnacked,
    ...(kind === 'created' && !alert.acknowledged ? { latestUnackedAlertId: alert.id } : {}),
    alerts: nextAlerts,
  };
}

export function recordWorkspaceMutation(workspaceId: string): void {
  syncState.workspaceMutationSeq.set(workspaceId, ++syncState.workspaceEventSeq);
}

export function recordWorkspaceDeletion(workspaceId: string): void {
  syncState.workspaceDeletedSeq.set(workspaceId, ++syncState.workspaceEventSeq);
  syncState.workspaceMutationSeq.delete(workspaceId);
  syncState.workspaceConfigCommitStartSeq.delete(workspaceId);
  syncState.workspaceTaskMutationSeq.delete(workspaceId);
  syncState.workspaceTaskSummaryMutationSeq.delete(workspaceId);
  syncState.trackedWorkspaceTasks.delete(workspaceId);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(`${STORAGE_KEYS.changesDrawerOpen}:${workspaceId}`);
      window.localStorage.removeItem(`${STORAGE_KEYS.companionDrawerTab}:${workspaceId}`);
    }
  } catch {
    // ignore unavailable storage
  }
}

export function workspaceDeletedAfter(workspaceId: string, seq: number): boolean {
  return (syncState.workspaceDeletedSeq.get(workspaceId) ?? 0) > seq;
}

export function workspaceMutatedAfter(workspaceId: string, seq: number): boolean {
  return (syncState.workspaceMutationSeq.get(workspaceId) ?? 0) > seq;
}

function workspaceConfigTimestamp(workspace: WorkspaceConfig): number {
  const updated = Date.parse(workspace.updatedAt);
  let latest = Number.isNaN(updated) ? -Infinity : updated;
  for (const configs of [workspace.panes, workspace.patrols]) {
    for (const config of configs) {
      if (!('updatedAt' in config) || typeof config.updatedAt !== 'string') continue;
      const timestamp = Date.parse(config.updatedAt);
      if (timestamp > latest) latest = timestamp;
    }
  }
  return latest === -Infinity ? 0 : latest;
}

export function chooseWorkspaceConfig(
  current: WorkspaceConfig | undefined,
  incoming: WorkspaceConfig,
  startSeq: number,
): WorkspaceConfig {
  const { id } = incoming;
  if (current) {
    const incomingTs = workspaceConfigTimestamp(incoming);
    const currentTs = workspaceConfigTimestamp(current);
    if (
      incomingTs < currentTs ||
      (incomingTs === currentTs &&
        ((syncState.workspaceConfigCommitStartSeq.get(id) ?? 0) > startSeq ||
          workspaceMutatedAfter(id, startSeq)))
    ) {
      return current;
    }
  }
  syncState.workspaceConfigCommitStartSeq.set(id, startSeq);
  return incoming;
}

export function displayedWorkspaceId(state: AppState): string | null {
  return state.activeWorkspace?.id ?? state.activeWorkspaceId;
}

export function isDisplayedWorkspace(state: AppState, wid: string): boolean {
  return displayedWorkspaceId(state) === wid;
}

export function canRefreshWorkspace(state: AppState, wid: string): boolean {
  return state.activeWorkspaceId === wid && isDisplayedWorkspace(state, wid);
}

export function setWorkspaceTarget(workspaceId: string | null): void {
  writeStorage(STORAGE_KEYS.activeWorkspaceId, workspaceId ?? '');
  wsClient.subscribeWorkspace(workspaceId);
}

export function workspacePaneSelection(
  state: AppState,
  workspace: WorkspaceConfig | null,
  isWorkspaceSwitch: boolean,
  preservedViewState?: WorkspacePaneViewState,
) {
  const panes = workspace?.panes ?? [];
  const order = workspace
    ? (state.workspaceTabOrder[workspace.id] ?? loadWorkspaceTabOrder(workspace.id))
    : [];
  const tabs = buildWorkspaceTabs(panes, order);
  const validPaneIds = new Set(panes.map((pane) => pane.id));
  const validTabIds = new Set(tabs.map((tab) => tab.id));
  const source = isWorkspaceSwitch ? preservedViewState : state;
  const keepPane = (id: string | null | undefined) =>
    source && id && validPaneIds.has(id) ? id : null;
  const focusedPaneId = keepPane(source?.focusedPaneId);
  const tabId =
    source?.activeWorkspaceTabId && validTabIds.has(source.activeWorkspaceTabId)
      ? source.activeWorkspaceTabId
      : null;
  const tab = resolveActiveWorkspaceTab(tabs, tabId, focusedPaneId);
  return {
    focusedPaneId: focusedPaneId ?? tab?.paneIds[0] ?? null,
    activeWorkspaceTabId: tab?.id ?? null,
    activePaneTab:
      tabId && focusedPaneId
        ? resolveActiveTabAfterWorkspaceSync(workspace, source?.activePaneTab ?? null)
        : (tab?.groupName ?? null),
    maximizedPaneId: keepPane(source?.maximizedPaneId),
    splitComparePaneId: keepPane(source?.splitComparePaneId),
  };
}

function captureDisplayedWorkspaceSnapshot(state: AppState): WarmWorkspaceStageSnapshot | null {
  if (!state.activeWorkspace) return null;
  const prevWsId = state.activeWorkspace.id;
  const existingWarm = state.warmWorkspaceSnapshots[prevWsId];
  // Prefer the latest workspace config from `state.workspaces` / `warmWorkspaceSnapshots`:
  // while an A -> B switch is in flight (`activeWorkspaceId !== prevWsId`), WS `workspace:updated`
  // events update `workspaces`, `workspaceSummaries`, and `warmWorkspaceSnapshots[prevWsId]`
  // without mutating `state.activeWorkspace`, so capturing stale `state.activeWorkspace` would
  // resurrect deleted panes as zombies.
  const latestWorkspace =
    state.workspaces.find((item) => item.id === prevWsId) ??
    existingWarm?.workspace ??
    state.activeWorkspace;
  const configChangedInFlight = latestWorkspace !== state.activeWorkspace;
  const runtimeById = new Map<string, PaneRuntimeState>();
  for (const pane of existingWarm?.panes ?? []) runtimeById.set(pane.paneId, pane);
  for (const pane of state.panes) runtimeById.set(pane.paneId, pane);
  for (const pane of state.workspaceSummaries[prevWsId]?.panes ?? []) {
    runtimeById.set(pane.paneId, pane);
  }
  const panes = mergeWorkspacePanes(latestWorkspace, runtimeById);
  const validPaneIds = new Set(panes.map((pane) => pane.paneId));
  const rawViewState: WorkspacePaneViewState = {
    focusedPaneId: state.focusedPaneId,
    activeWorkspaceTabId: state.activeWorkspaceTabId,
    activePaneTab: state.activePaneTab,
    maximizedPaneId: state.maximizedPaneId,
    splitComparePaneId: state.splitComparePaneId,
    changesDrawerOpen: state.changesDrawerOpen,
    companionDrawerTab: state.companionDrawerTab,
  };
  const validatedSelection = workspacePaneSelection(state, latestWorkspace, true, rawViewState);
  return {
    workspace: latestWorkspace,
    panes,
    tasks: state.tasks,
    handoffs: state.handoffs,
    handoffsTotal: state.handoffsTotal,
    outstandingDeliveries: state.outstandingDeliveries,
    receiptUpdates: state.receiptUpdates,
    patrols: configChangedInFlight ? latestWorkspace.patrols : state.patrols,
    recentPatrolRuns: state.recentPatrolRuns,
    patrolStats24h: state.patrolStats24h,
    alerts: state.alerts,
    unseenCompletedPaneIds: state.unseenCompletedPaneIds.filter((paneId) => validPaneIds.has(paneId)),
    pendingPaneActions: syncState.paneActionRequests.get(prevWsId)?.actions ?? state.pendingPaneActions,
    viewState: {
      ...rawViewState,
      ...validatedSelection,
    },
  };
}

export function clearWarmWorkspaces(): Pick<AppState, 'warmWorkspaceIds' | 'warmWorkspaceSnapshots'> {
  return { warmWorkspaceIds: [], warmWorkspaceSnapshots: {} };
}

function upsertWarmWorkspace(
  prevIds: readonly string[],
  prevSnapshots: Readonly<Record<string, WarmWorkspaceStageSnapshot>>,
  workspaceId: string,
  snapshot: WarmWorkspaceStageSnapshot,
  maxWarm: number = MAX_WARM_WORKSPACES,
): Pick<AppState, 'warmWorkspaceIds' | 'warmWorkspaceSnapshots'> {
  const nextIds = [...prevIds.filter((id) => id !== workspaceId), workspaceId];
  const nextSnapshots: Record<string, WarmWorkspaceStageSnapshot> = {
    ...prevSnapshots,
    [workspaceId]: snapshot,
  };
  while (nextIds.length > maxWarm) {
    const evictedId = nextIds.shift();
    if (evictedId !== undefined) {
      delete nextSnapshots[evictedId];
    }
  }
  return {
    warmWorkspaceIds: nextIds,
    warmWorkspaceSnapshots: nextSnapshots,
  };
}

function removeWarmWorkspace(
  prevIds: readonly string[],
  prevSnapshots: Readonly<Record<string, WarmWorkspaceStageSnapshot>>,
  workspaceId: string,
): Pick<AppState, 'warmWorkspaceIds' | 'warmWorkspaceSnapshots'> {
  if (!prevIds.includes(workspaceId) && !Object.hasOwn(prevSnapshots, workspaceId)) {
    return {
      warmWorkspaceIds: prevIds as string[],
      warmWorkspaceSnapshots: prevSnapshots as Record<string, WarmWorkspaceStageSnapshot>,
    };
  }
  const nextIds = prevIds.filter((id) => id !== workspaceId);
  const nextSnapshots = { ...prevSnapshots };
  delete nextSnapshots[workspaceId];
  return { warmWorkspaceIds: nextIds, warmWorkspaceSnapshots: nextSnapshots };
}

export function patchWarmWorkspaceSnapshot(
  prevSnapshots: Readonly<Record<string, WarmWorkspaceStageSnapshot>>,
  workspaceId: string,
  updater: (entry: WarmWorkspaceStageSnapshot) => WarmWorkspaceStageSnapshot,
): Record<string, WarmWorkspaceStageSnapshot> {
  const existing = prevSnapshots[workspaceId];
  if (!existing) return prevSnapshots as Record<string, WarmWorkspaceStageSnapshot>;
  const next = updater(existing);
  if (next === existing) return prevSnapshots as Record<string, WarmWorkspaceStageSnapshot>;
  return {
    ...prevSnapshots,
    [workspaceId]: next,
  };
}

export function selectWorkspaceConfig(
  state: Pick<AppState, 'activeWorkspace' | 'warmWorkspaceSnapshots' | 'workspaces'>,
  workspaceId?: string,
): WorkspaceConfig | null {
  if (!workspaceId) return state.activeWorkspace;
  if (state.activeWorkspace?.id === workspaceId) return state.activeWorkspace;
  return (
    state.warmWorkspaceSnapshots[workspaceId]?.workspace ??
    state.workspaces.find((w) => w.id === workspaceId) ??
    null
  );
}

export function selectWorkspacePanes(
  state: Pick<AppState, 'activeWorkspace' | 'panes' | 'warmWorkspaceSnapshots' | 'workspaceSummaries'>,
  workspaceId?: string,
): PaneRuntimeState[] {
  if (!workspaceId) return state.panes;
  if (state.activeWorkspace?.id === workspaceId) return state.panes;
  return (
    state.warmWorkspaceSnapshots[workspaceId]?.panes ??
    state.workspaceSummaries[workspaceId]?.panes ??
    EMPTY_PANES
  );
}

export function selectPaneRuntimeFromState(
  state: Pick<AppState, 'activeWorkspace' | 'panes' | 'warmWorkspaceSnapshots' | 'workspaceSummaries'>,
  paneId: string,
  workspaceId?: string,
): PaneRuntimeState | undefined {
  if (!workspaceId) {
    return state.panes.find((p) => p.paneId === paneId);
  }
  if (state.activeWorkspace?.id === workspaceId) {
    return (
      state.panes.find((p) => p.paneId === paneId) ??
      state.warmWorkspaceSnapshots[workspaceId]?.panes.find((p) => p.paneId === paneId) ??
      state.workspaceSummaries[workspaceId]?.panes?.find((p) => p.paneId === paneId)
    );
  }
  if (state.activeWorkspace !== null) {
    // Another workspace is currently displayed: strictly isolate reads to THIS workspace's snapshot/summary.
    return (
      state.warmWorkspaceSnapshots[workspaceId]?.panes.find((p) => p.paneId === paneId) ??
      state.workspaceSummaries[workspaceId]?.panes?.find((p) => p.paneId === paneId)
    );
  }
  // Standalone mount with activeWorkspace === null (e.g. isolated component unit tests).
  return (
    state.warmWorkspaceSnapshots[workspaceId]?.panes.find((p) => p.paneId === paneId) ??
    state.panes.find((p) => p.paneId === paneId && p.workspaceId === workspaceId) ??
    state.workspaceSummaries[workspaceId]?.panes?.find((p) => p.paneId === paneId)
  );
}

export function selectWorkspaceTasks(
  state: Pick<AppState, 'activeWorkspace' | 'tasks' | 'warmWorkspaceSnapshots'>,
  workspaceId?: string,
): Task[] {
  if (!workspaceId || state.activeWorkspace?.id === workspaceId) return state.tasks;
  if (state.activeWorkspace === null && !state.warmWorkspaceSnapshots[workspaceId]) {
    return state.tasks;
  }
  return state.warmWorkspaceSnapshots[workspaceId]?.tasks ?? EMPTY_TASKS;
}

export function selectWorkspaceHandoffs(
  state: Pick<AppState, 'activeWorkspace' | 'handoffs' | 'warmWorkspaceSnapshots'>,
  workspaceId?: string,
): HandoffEvent[] {
  if (!workspaceId || state.activeWorkspace?.id === workspaceId) return state.handoffs;
  if (state.activeWorkspace === null && !state.warmWorkspaceSnapshots[workspaceId]) {
    return state.handoffs;
  }
  return state.warmWorkspaceSnapshots[workspaceId]?.handoffs ?? EMPTY_HANDOFFS;
}

export function selectWorkspaceDeliveries(state: AppState, workspaceId?: string) {
  const current = !workspaceId || state.activeWorkspace?.id === workspaceId
    ? state : state.warmWorkspaceSnapshots[workspaceId];
  return current?.outstandingDeliveries ?? selectWorkspaceHandoffs(state, workspaceId);
}

export function selectWorkspaceHandoffsTotal(
  state: Pick<AppState, 'activeWorkspace' | 'handoffsTotal' | 'warmWorkspaceSnapshots'>,
  workspaceId?: string,
): number | null {
  if (!workspaceId || state.activeWorkspace?.id === workspaceId) return state.handoffsTotal;
  if (state.activeWorkspace === null && !state.warmWorkspaceSnapshots[workspaceId]) {
    return state.handoffsTotal;
  }
  return state.warmWorkspaceSnapshots[workspaceId]?.handoffsTotal ?? null;
}

export function selectWorkspaceRecentPatrolRuns(
  state: Pick<AppState, 'activeWorkspace' | 'recentPatrolRuns' | 'warmWorkspaceSnapshots'>,
  workspaceId?: string,
): PatrolRun[] {
  if (!workspaceId || state.activeWorkspace?.id === workspaceId) return state.recentPatrolRuns;
  if (state.activeWorkspace === null && !state.warmWorkspaceSnapshots[workspaceId]) {
    return state.recentPatrolRuns;
  }
  return state.warmWorkspaceSnapshots[workspaceId]?.recentPatrolRuns ?? EMPTY_PATROL_RUNS;
}

export function selectWorkspaceUnseenCompletedPaneIds(
  state: Pick<AppState, 'activeWorkspace' | 'unseenCompletedPaneIds' | 'warmWorkspaceSnapshots'>,
  workspaceId?: string,
): string[] {
  if (!workspaceId || state.activeWorkspace?.id === workspaceId) return state.unseenCompletedPaneIds;
  if (state.activeWorkspace === null && !state.warmWorkspaceSnapshots[workspaceId]) {
    return state.unseenCompletedPaneIds;
  }
  return state.warmWorkspaceSnapshots[workspaceId]?.unseenCompletedPaneIds ?? EMPTY_STRING_LIST;
}

export function selectWorkspacePendingPaneAction(
  state: Pick<AppState, 'activeWorkspace' | 'pendingPaneActions' | 'warmWorkspaceSnapshots'>,
  paneId: string,
  workspaceId?: string,
): PaneLifecycleAction | undefined {
  if (!workspaceId || state.activeWorkspace?.id === workspaceId) {
    return state.pendingPaneActions[paneId];
  }
  if (state.activeWorkspace === null && !state.warmWorkspaceSnapshots[workspaceId]) {
    return state.pendingPaneActions[paneId];
  }
  return state.warmWorkspaceSnapshots[workspaceId]?.pendingPaneActions[paneId];
}

export function selectWorkspaceViewField<K extends keyof WorkspacePaneViewState>(
  state: Pick<AppState, 'activeWorkspace' | 'warmWorkspaceSnapshots' | keyof WorkspacePaneViewState>,
  field: K,
  workspaceId?: string,
): WorkspacePaneViewState[K] {
  if (!workspaceId || state.activeWorkspace?.id === workspaceId) {
    return state[field];
  }
  const warm = state.warmWorkspaceSnapshots[workspaceId];
  if (warm) return warm.viewState[field];
  if (state.activeWorkspace === null) return state[field];
  switch (field) {
    case 'changesDrawerOpen':
      return false as WorkspacePaneViewState[K];
    case 'companionDrawerTab':
      return 'changes' as WorkspacePaneViewState[K];
    default:
      return null as WorkspacePaneViewState[K];
  }
}

export function mergeWorkspacePanes(
  workspace: WorkspaceConfig,
  runtimePanes: ReadonlyMap<string, PaneRuntimeState>,
): PaneRuntimeState[] {
  return workspace.panes.map((pane) => {
    const runtime = runtimePanes.get(pane.id) ?? {
      paneId: pane.id,
      workspaceId: workspace.id,
      status: 'exited' as const,
      statusSource: 'manual' as const,
      cwd: pane.cwd || workspace.repoPath,
      worktreePath: null,
      sessionId: pane.sessionId,
      cols: DEFAULT_PTY_COLS,
      rows: DEFAULT_PTY_ROWS,
      restartCount: 0,
      stalled: false,
    };
    return { ...runtime, name: pane.name, role: pane.role, adapterId: pane.adapterId };
  });
}

export function applyWorkspaceConfig(
  state: AppState,
  workspace: WorkspaceConfig,
  updateDisplayed = false,
): Partial<AppState> {
  const { id } = workspace;
  const existing = state.workspaceSummaries[id];
  const displayed = state.activeWorkspace?.id === id;
  const runtimeById = new Map(existing?.panes?.map((pane) => [pane.paneId, pane]));
  if (displayed) for (const pane of state.panes) runtimeById.set(pane.paneId, pane);
  const panes = mergeWorkspacePanes(workspace, runtimeById);
  const paneIds = new Set(panes.map((pane) => pane.paneId));
  const paneStatusSince = { ...state.paneStatusSince };
  for (const paneId of runtimeById.keys()) {
    if (!paneIds.has(paneId)) delete paneStatusSince[paneId];
  }
  const now = Date.now();
  for (const paneId of paneIds) paneStatusSince[paneId] ??= now;
  const alreadyListed = state.workspaces.some((item) => item.id === id);
  let workspaces: WorkspaceConfig[];
  if (alreadyListed) {
    workspaces = state.workspaces.map((item) => (item.id === id ? workspace : item));
  } else {
    const targetKey = resolveWorkspaceOrderTargetKey(state);
    const savedOrder = loadWorkspaceOrder(targetKey);
    workspaces = applyWorkspaceOrder([...state.workspaces, workspace], savedOrder);
    if (savedOrder.length > 0 && !savedOrder.includes(id)) {
      saveWorkspaceOrder(targetKey, [
        ...savedOrder,
        ...workspaces.map((item) => item.id),
      ]);
    }
  }
  const displayedUpdate = displayed && (updateDisplayed || state.activeWorkspaceId === id);
  const displayedSelection = displayedUpdate ? workspacePaneSelection(state, workspace, false) : undefined;
  const displayedUnseen = displayedUpdate
    ? state.unseenCompletedPaneIds.filter((paneId) => paneIds.has(paneId))
    : undefined;
  const warmWorkspaceSnapshots = patchWarmWorkspaceSnapshot(
    state.warmWorkspaceSnapshots,
    id,
    (entry) => {
      const nextSelection =
        displayedSelection ?? workspacePaneSelection(state, workspace, true, entry.viewState);
      return {
        ...entry,
        workspace,
        panes,
        patrols: workspace.patrols,
        unseenCompletedPaneIds:
          displayedUnseen ?? entry.unseenCompletedPaneIds.filter((paneId) => paneIds.has(paneId)),
        viewState: {
          ...entry.viewState,
          ...nextSelection,
          ...(displayedUpdate
            ? {
                changesDrawerOpen: state.changesDrawerOpen,
                companionDrawerTab: state.companionDrawerTab,
              }
            : {}),
        },
      };
    },
  );
  return {
    workspaces,
    paneStatusSince,
    warmWorkspaceSnapshots,
    workspaceSummaries: {
      ...state.workspaceSummaries,
      [id]: {
        ...existing,
        openTaskCount: existing?.openTaskCount ?? 0,
        readyTaskCount: existing?.readyTaskCount ?? 0,
        panes,
        runningPaneCount: panes.filter((pane) => pane.status !== 'exited').length,
        enabledPatrolCount: workspace.patrols.filter((patrol) => patrol.enabled).length,
      },
    },
    ...(displayedUpdate
      ? {
          activeWorkspace: workspace,
          panes,
          unseenCompletedPaneIds: displayedUnseen,
          ...displayedSelection,
        }
      : {}),
  };
}

export function commitWorkspaceEdit(workspace: WorkspaceConfig, seqBefore: number): boolean {
  const store = getBoundStore();
  const state = store.getState();
  const current = state.workspaces.find((item) => item.id === workspace.id);
  if (!current || seqBefore < syncState.workspaceTargetSeq || workspaceDeletedAfter(workspace.id, seqBefore)) {
    return false;
  }
  const chosen = chooseWorkspaceConfig(current, workspace, seqBefore);
  if (chosen !== current) {
    recordWorkspaceMutation(workspace.id);
    store.setState(applyWorkspaceConfig(state, chosen, true));
  }
  return true;
}

function mergeLivePaneStatuses(
  state: AppState,
  workspace: WorkspaceConfig,
  panes: PaneRuntimeState[] | undefined,
  seqBefore: number,
): PaneRuntimeState[] | undefined {
  let merged: Map<string, PaneRuntimeState> | undefined;
  for (const live of state.workspaceSummaries[workspace.id]?.panes ?? []) {
    if ((syncState.paneStatusMutationSeq.get(live.paneId) ?? 0) <= seqBefore) continue;
    const config = workspace.panes.find((pane) => pane.id === live.paneId);
    if (!config) continue;
    merged ??= new Map(panes?.map((pane) => [pane.paneId, pane]));
    merged.set(live.paneId, { ...live, name: config.name, role: config.role, adapterId: config.adapterId });
  }
  return merged ? [...merged.values()] : panes;
}

function applyWorkspaceList(
  state: AppState,
  { workspaces: listed = [], summaries = {} }: ListWorkspacesResponse,
  seqBefore: number,
): Partial<AppState> {
  const localById = new Map(state.workspaces.map((workspace) => [workspace.id, workspace]));
  const workspaces: WorkspaceConfig[] = [];
  const workspaceSummaries: AppState['workspaceSummaries'] = {};
  for (const workspace of listed) {
    const { id } = workspace;
    const current = localById.get(id);
    localById.delete(id);
    if (workspaceDeletedAfter(id, seqBefore)) continue;
    const chosen = chooseWorkspaceConfig(current, workspace, seqBefore);
    workspaces.push(chosen);

    const summary = summaries[id];
    const existing = state.workspaceSummaries[id];
    if (!summary && !existing) continue;
    const runtimePanes = mergeLivePaneStatuses(state, chosen, summary?.panes ?? existing?.panes, seqBefore);
    const panes =
      runtimePanes &&
      mergeWorkspacePanes(chosen, new Map(runtimePanes.map((pane) => [pane.paneId, pane])));
    const isSyntheticExisting = syncState.syntheticTaskSummaryWorkspaces.has(id);
    const liveTaskCounts =
      (syncState.workspaceTaskMutationSeq.get(id) ?? 0) > seqBefore &&
      existing !== undefined &&
      !isSyntheticExisting;
    const liveTaskSummaries = (syncState.workspaceTaskSummaryMutationSeq.get(id) ?? 0) > seqBefore;
    if (summary !== undefined && !liveTaskCounts) {
      syncState.syntheticTaskSummaryWorkspaces.delete(id);
    }
    const openTaskCount = liveTaskCounts
      ? existing.openTaskCount
      : (summary?.openTaskCount ?? existing?.openTaskCount ?? 0);
    const readyTaskCount = liveTaskCounts
      ? existing.readyTaskCount
      : (summary?.readyTaskCount ?? existing?.readyTaskCount);
    const summaryTasks = mergeWorkspaceSummaryTasks(
      summary?.tasks,
      existing?.tasks,
      liveTaskSummaries,
      isSyntheticExisting,
    );
    workspaceSummaries[id] = {
      openTaskCount,
      ...(readyTaskCount === undefined ? {} : { readyTaskCount }),
      enabledPatrolCount: chosen.patrols.filter((patrol) => patrol.enabled).length,
      ...(panes ? { panes } : {}),
      ...(summaryTasks === undefined ? {} : { tasks: summaryTasks }),
      runningPaneCount: panes
        ? panes.filter((pane) => pane.status !== 'exited').length
        : (summary?.runningPaneCount ?? existing?.runningPaneCount ?? 0),
      unackedAlertCount: (syncState.alertWorkspaceSeq.get(id) ?? 0) > seqBefore
        ? existing?.unackedAlertCount : summary?.unackedAlertCount ?? existing?.unackedAlertCount,
      latestUnackedAlertId: (syncState.alertWorkspaceSeq.get(id) ?? 0) > seqBefore
        ? existing?.latestUnackedAlertId : summary?.latestUnackedAlertId,
      taskHistory: existing?.taskHistory,
      ...(existing?.alerts === undefined ? {} : { alerts: existing.alerts }),
    };
  }
  // Keep local arrivals missing from the captured list, in their existing order.
  for (const [id, workspace] of localById) {
    if (!workspaceMutatedAfter(id, seqBefore) || workspaceDeletedAfter(id, seqBefore)) {
      recordWorkspaceDeletion(id);
      continue;
    }
    workspaces.push(workspace);
    if (state.workspaceSummaries[id]) workspaceSummaries[id] = state.workspaceSummaries[id];
  }

  const orderedWorkspaces = applyWorkspaceOrder(
    workspaces,
    loadWorkspaceOrder(resolveWorkspaceOrderTargetKey(state)),
  );
  const paneStatusSince: Record<string, number> = {};
  const now = Date.now();
  for (const workspace of orderedWorkspaces) {
    for (const pane of workspace.panes) {
      paneStatusSince[pane.id] = state.paneStatusSince[pane.id] ?? now;
    }
  }
  const validWorkspaceIds = new Set(orderedWorkspaces.map((workspace) => workspace.id));
  syncSavedWorkspaceOrder(
    state,
    orderedWorkspaces.map((workspace) => workspace.id),
  );
  const workspacesById = new Map(orderedWorkspaces.map((workspace) => [workspace.id, workspace]));
  const warmWorkspaceIds = state.warmWorkspaceIds.filter((id) => validWorkspaceIds.has(id));
  const warmWorkspaceSnapshots: Record<string, WarmWorkspaceStageSnapshot> = {};
  for (const id of warmWorkspaceIds) {
    const entry = state.warmWorkspaceSnapshots[id];
    const wsConfig = workspacesById.get(id);
    if (!entry || !wsConfig) continue;
    const summaryPanes = workspaceSummaries[id]?.panes;
    const syncedPanes =
      summaryPanes ??
      mergeWorkspacePanes(
        wsConfig,
        new Map(entry.panes.map((pane) => [pane.paneId, pane])),
      );
    const paneIds = new Set(syncedPanes.map((pane) => pane.paneId));
    warmWorkspaceSnapshots[id] = {
      ...entry,
      workspace: wsConfig,
      panes: syncedPanes,
      patrols: wsConfig.patrols,
      unseenCompletedPaneIds: entry.unseenCompletedPaneIds.filter((paneId) => paneIds.has(paneId)),
      viewState: {
        ...entry.viewState,
        ...workspacePaneSelection(state, wsConfig, true, entry.viewState),
      },
    };
  }
  const activeWorkspace =
    state.activeWorkspace?.id === state.activeWorkspaceId
      ? (orderedWorkspaces.find((item) => item.id === state.activeWorkspaceId) ?? state.activeWorkspace)
      : state.activeWorkspace;
  pruneStaleTrackedWorkspaceTasks(
    activeWorkspace?.id ?? state.activeWorkspaceId,
    validWorkspaceIds,
    seqBefore,
  );
  return {
    workspaces: orderedWorkspaces,
    workspaceSummaries,
    warmWorkspaceIds,
    warmWorkspaceSnapshots,
    paneStatusSince,
    activeWorkspace,
  };
}

export async function hydrateBackgroundWorkspaceAlerts(onDemand = false, summaries?: ListWorkspacesResponse['summaries']): Promise<void> {
  const store = getBoundStore();
  const hydrationSeq = ++syncState.alertHydrationSeq;
  const targetSeq = syncState.workspaceTargetSeq;
  const initialState = store.getState();
  const currentId = displayedWorkspaceId(initialState);
  const targetIds = initialState.workspaces
    .map((workspace) => workspace.id)
    .filter((id) => {
      if (id === currentId || syncState.workspaceDeletedSeq.has(id)) return false;
      const summary = summaries?.[id];
      if (onDemand || summary?.unackedAlertCount === undefined) return true;
      const cached = initialState.workspaceSummaries[id]?.alerts;
      if (!cached) return initialState.alertsPopoverOpen && summary.unackedAlertCount > 0;
      // A different client may have acknowledged an older row without changing the latest ID.
      const unread = countUnread(cached);
      if (unread > summary.unackedAlertCount || (cached.length < ALERT_PAGE_SIZE && unread !== summary.unackedAlertCount)) return true;
      return summary.latestUnackedAlertId
        ? !cached.some(a => a.id === summary.latestUnackedAlertId && !a.acknowledged)
        : unread > 0;
    });
  if (targetIds.length === 0) return;

  type HydratedAlertBatchItem = { wid: string; seqBefore: number; alerts: Alert[]; count?: number };
  let pendingBatch: HydratedAlertBatchItem[] = [];

  const flushBatch = () => {
    if (pendingBatch.length === 0) return;
    const batch = pendingBatch;
    pendingBatch = [];

    store.setState((state) => {
      if (hydrationSeq !== syncState.alertHydrationSeq || targetSeq !== syncState.workspaceTargetSeq) {
        return state;
      }
      const workspaceIdSet = new Set(state.workspaces.map((w) => w.id));
      let nextSummaries: Record<string, RendererWorkspaceSummary> | null = null;
      for (const item of batch) {
        const { wid, seqBefore, alerts: fetchedAlerts } = item;
        if (
          workspaceDeletedAfter(wid, seqBefore) ||
          isDisplayedWorkspace(state, wid) ||
          !workspaceIdSet.has(wid)
        ) {
          continue;
        }
        const baseSummaries = nextSummaries ?? state.workspaceSummaries;
        const existing = baseSummaries[wid];
        if (!existing) syncState.syntheticTaskSummaryWorkspaces.add(wid);
        const mergedAlerts = mergeHydratedWorkspaceAlerts(
          existing?.alerts ?? [],
          fetchedAlerts,
          seqBefore,
        );
        if (!nextSummaries) {
          nextSummaries = { ...state.workspaceSummaries };
        }
        // If an acknowledgement raced a complete page, its merged rows supersede the stale cached count.
        const complete = item.count !== undefined && fetchedAlerts.length < ALERT_PAGE_SIZE;
        nextSummaries[wid] = {
          ...(existing ?? { runningPaneCount: 0, openTaskCount: 0, enabledPatrolCount: 0 }),
          alerts: mergedAlerts,
          unackedAlertCount: item.count !== undefined && (syncState.alertWorkspaceSeq.get(wid) ?? 0) <= seqBefore
            ? item.count : Math.max(complete ? 0 : existing?.unackedAlertCount ?? 0, countUnread(mergedAlerts)),
        };
      }
      return nextSummaries ? { workspaceSummaries: nextSummaries } : state;
    });
  };

  let next = 0;
  const load = async () => {
    while (next < targetIds.length && hydrationSeq === syncState.alertHydrationSeq) {
      const wid = targetIds[next++]!;
      const seqBefore = ++syncState.workspaceEventSeq;
      syncState.alertReads.add(seqBefore);
      try {
        const response = await apiClient.listAlerts(wid);
        pendingBatch.push({ wid, seqBefore, alerts: response.alerts, count: response.unackedAlertCount });
        flushBatch();
      } catch {
        // A missing background page must not prevent remaining workspaces from loading.
      } finally {
        finishAlertRead(seqBefore);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, targetIds.length) }, load));
}

export function isDesktopMachineDisconnected(state: AppState): boolean {
  return (
    hasDesktopMachinesBridge() &&
    state.machineRuntime.machineId === state.activeMachineId &&
    state.machineRuntime.status !== 'connected'
  );
}

export async function loadWorkspaceList(
  sync?: 'startup' | 'reconnect',
  verifiedList?: ListWorkspacesResponse,
  seqBefore = ++syncState.workspaceEventSeq,
): Promise<void> {
  const store = getBoundStore();
  const currentState = store.getState();
  if (!verifiedList && (!currentState.daemonUrl.trim() || isDesktopMachineDisconnected(currentState))) {
    store.setState({ loadingWorkspaces: false });
    return;
  }
  const startupNavigation = syncState.navigationSeq;
  const reqListSeq = ++syncState.workspaceListRequestSeq;
  // The winning GET also completes any startup or reconnect sync that it superseded.
  if (sync === 'startup' || !syncState.workspaceListSync) syncState.workspaceListSync = sync;
  if (sync === 'startup') store.setState({ loadingWorkspaces: true });
  let error: AppState['workspaceListError'] = null;
  const response =
    verifiedList ??
    (await apiClient.listWorkspaces().catch((err: unknown) => {
      error = workspaceConnectionError(err);
      return undefined;
    }));
  if (reqListSeq !== syncState.workspaceListRequestSeq) return;

  const pendingSync = syncState.workspaceListSync;
  syncState.workspaceListSync = undefined;
  const sel = syncState.selectionSeq;
  store.setState((state) =>
    response
      ? {
          ...applyWorkspaceList(state, response, seqBefore),
          loadingWorkspaces: false,
          workspaceListError: null,
        }
      : {
          loadingWorkspaces: false,
          workspaceListError: pendingSync === 'startup' ? error : state.workspaceListError,
        },
  );
  if (!pendingSync || reqListSeq !== syncState.workspaceListRequestSeq || sel !== syncState.selectionSeq) {
    return;
  }

  if (!response) {
    if (pendingSync === 'startup') await selectWorkspaceIfEmpty();
  } else if (pendingSync === 'startup' || store.getState().wsStatus === 'connected') {
    await reconcileWorkspaceSelection();
    const selected = store.getState();
    // A notification or intentional navigation that won during startup always takes precedence.
    if (pendingSync === 'startup' && !currentState.activeWorkspace && selected.activeView === 'panes' &&
        selected.activeWorkspaceId && selected.activeWorkspaceId === selected.activeWorkspace?.id &&
        !selected.selectedTaskId && reqListSeq === syncState.workspaceListRequestSeq &&
        startupNavigation === syncState.navigationSeq && readStorage(deliveryStartKey(selected, selected.activeWorkspaceId)) === '1') {
      selected.setActiveView('delivery');
    }
    if (
      seqBefore >= syncState.workspaceTargetSeq &&
      (pendingSync === 'startup' || store.getState().wsStatus === 'connected')
    ) {
      void hydrateBackgroundWorkspaceAlerts(false, response.summaries);
    }
  }
}

function reconcileWorkspaceSelection(): Promise<void> | undefined {
  const store = getBoundStore();
  const state = store.getState();
  const { activeWorkspaceId, activeWorkspace, workspaces } = state;
  const displayed = workspaces.find((workspace) => workspace.id === activeWorkspace?.id);
  if (activeWorkspace && !displayed) {
    const sel = syncState.selectionSeq;
    store.setState(clearWorkspaceDisplay(state));
    if (sel !== syncState.selectionSeq) return;
  }
  if (activeWorkspaceId && workspaces.some((workspace) => workspace.id === activeWorkspaceId)) {
    return state.loadingSnapshot || displayed?.id === activeWorkspaceId
      ? state.refreshActiveWorkspace()
      : state.selectWorkspace(activeWorkspaceId, { skipDraftGuard: true });
  }
  if (activeWorkspaceId || displayed) {
    return state.selectWorkspace(displayed?.id ?? workspaces[0]?.id ?? null, { skipDraftGuard: true });
  }
  return selectWorkspaceIfEmpty();
}

export function withoutPaneIds(
  current: readonly string[],
  toRemove: readonly (string | null | undefined)[],
): string[] {
  if (current.length === 0) return current as string[];
  const removeSet = new Set(toRemove.filter((id): id is string => Boolean(id)));
  if (removeSet.size === 0) return current as string[];
  const next = current.filter((id) => !removeSet.has(id));
  return next.length === current.length ? (current as string[]) : next;
}

export function newerHandoff(current: HandoffEvent, received: HandoffEvent): HandoffEvent {
  if (current.deliveryVersion !== undefined && received.deliveryVersion !== undefined) {
    return current.deliveryVersion > received.deliveryVersion ? current : received;
  }
  return !isPendingDelivery(current) && isPendingDelivery(received) ? current : received;
}

export function retainTaskHead(previous: Task | undefined, task: Task): Task {
  if (task.currentHeadSha || !previous?.currentHeadSha || previous.branchName !== task.branchName ||
      previous.worktreePath !== task.worktreePath || previous.verifiedSha !== task.verifiedSha ||
      previous.lastReviewVerdict?.createdAt !== task.lastReviewVerdict?.createdAt) return task;
  return { ...task, currentHeadSha: previous.currentHeadSha };
}

export function mergeTaskUpdate(tasks: Task[], task: Task): Task[] {
  const idx = tasks.findIndex(existing => existing.id === task.id);
  if (idx < 0 || tasks[idx]!.updatedAt > task.updatedAt) return tasks;
  task = retainTaskHead(tasks[idx], task);
  recordTaskChange(task.workspaceId, task.id, task);
  const result = tasks.slice();
  result[idx] = task;
  return result;
}

export function recordTaskChange(wid: string, id: string, task: Task | null): void {
  if (boundStore && (!task || task.archived || task.status === 'done' || task.mergedSha)) {
    removeDetailDraft(boundStore.getState(), wid, id);
  }
  for (const read of syncState.snapshots) if (read.workspaceId === wid) read.tasks.set(id, task);
}

// Task details, recovery and timeline pagination may return a receipt after its
// final WS update has left the workspace history page. No message bodies here.
export function applyReceiptUpdate<T extends Delivery>(item: T, updates?: ReceiptUpdates): T {
  const patch = updates?.get(item.id);
  return patch && (patch.deliveryVersion ?? 0) > (item.deliveryVersion ?? 0)
    ? { ...item, ...patch } : item;
}

function rememberReceipt(updates: ReceiptUpdates | undefined, item: HandoffEvent): ReceiptUpdates | undefined {
  const { id, deliveryStatus, deliveryVersion, deliveryCheckedAt, writePending, deliveredAt, deliveryError, error } = item;
  if (deliveryVersion === undefined || (updates?.get(id)?.deliveryVersion ?? -1) >= deliveryVersion) return updates;
  const next = new Map(updates);
  next.delete(id);
  next.set(id, { deliveryStatus, deliveryVersion, deliveryCheckedAt, writePending, deliveredAt, deliveryError, error });
  if (next.size > 256) next.delete(next.keys().next().value!);
  return next;
}

type HandoffState = Pick<AppState, 'handoffs' | 'handoffsTotal' | 'outstandingDeliveries' | 'receiptUpdates'>;

export function upsertHandoffState(
  state: HandoffState,
  handoff: HandoffEvent,
  opts: { serverTotal?: number; isKnownNew?: boolean } = {},
): HandoffState {
  const serverTotal =
    typeof opts.serverTotal === 'number' && Number.isFinite(opts.serverTotal) && opts.serverTotal >= 0
      ? opts.serverTotal
      : null;
  const current = state.handoffs.find(item => item.id === handoff.id);
  const latest = applyReceiptUpdate(current ? newerHandoff(current, handoff) : handoff, state.receiptUpdates);
  // Old receipts still change live work, even when timeline paging must ignore them.
  const receiptUpdate = state.outstandingDeliveries && latest.taskId
    ? { outstandingDeliveries: outstandingReceipts([latest], state.outstandingDeliveries) } : {};
  const track = () => {
    for (const read of syncState.snapshots) {
      if (read.workspaceId !== handoff.workspaceId) continue;
      const prior = read.handoffs.get(handoff.id);
      read.handoffs.set(handoff.id, prior ? newerHandoff(prior, latest) : latest);
    }
  };
  if (current) {
    track();
    const handoffs = state.handoffs.map((item) => (item === current ? latest : item));
    const handoffsTotal =
      serverTotal !== null
        ? Math.max(serverTotal, handoffs.length)
        : state.handoffsTotal !== null
          ? Math.max(state.handoffsTotal, handoffs.length)
          : null;
    return { handoffs, handoffsTotal, ...receiptUpdate,
      receiptUpdates: rememberReceipt(state.receiptUpdates, latest) };
  }

  // Delivery updates for older handoffs outside the currently loaded window must never
  // be prepended to the head or inflate handoffsTotal.
  const hasUnloadedOlder =
    (state.handoffsTotal !== null && state.handoffs.length < state.handoffsTotal) ||
    (serverTotal !== null && state.handoffs.length < serverTotal);
  if (!opts.isKnownNew && hasUnloadedOlder && state.handoffs.length > 0) {
    const serverSaysExisting =
      serverTotal !== null &&
      state.handoffsTotal !== null &&
      serverTotal <= state.handoffsTotal;
    const tail = state.handoffs[state.handoffs.length - 1]!;
    const handoffMs = Date.parse(handoff.createdAt);
    const tailMs = Date.parse(tail.createdAt);
    const olderThanWindowTail =
      Number.isFinite(handoffMs) && Number.isFinite(tailMs) && handoffMs < tailMs;
    if (serverSaysExisting || olderThanWindowTail) {
      const nextTotal =
        serverTotal !== null
          ? Math.max(serverTotal, state.handoffs.length)
          : state.handoffsTotal;
      track();
      return { handoffs: state.handoffs, handoffsTotal: nextTotal, ...receiptUpdate,
        receiptUpdates: rememberReceipt(state.receiptUpdates, latest) };
    }
  }

  track();
  const handoffs = [latest, ...state.handoffs];
  if (handoffs.length > 120) {
    const anchor = syncState.readingHistory.get(handoff.workspaceId);
    const start = anchor ? handoffs.findIndex(h => h.id === anchor) : -1;
    if (start < 0) handoffs.length = 120;
    else if (start > 120) handoffs.splice(120, start - 120);
  }
  const handoffsTotal =
    serverTotal !== null
      ? Math.max(serverTotal, handoffs.length)
      : state.handoffsTotal === null
        ? null
        : Math.max(state.handoffsTotal + 1, handoffs.length);
  return { handoffs, handoffsTotal, ...receiptUpdate, receiptUpdates: state.receiptUpdates };
}

export function latestPatrolStats(current?: PatrolStats24h, received?: PatrolStats24h) {
  if (!received || (current && current.generatedAt > received.generatedAt)) return current;
  return received;
}

type PatrolRunState = Pick<AppState, 'patrols' | 'recentPatrolRuns' | 'patrolStats24h'>;

export function upsertPatrolRunState(
  state: PatrolRunState,
  run: PatrolRun,
  stats?: PatrolStats24h,
): Partial<PatrolRunState> {
  const patrolStats24h = latestPatrolStats(state.patrolStats24h, stats);
  // The manual run response and the corresponding WebSocket event can arrive in either order.
  if (state.recentPatrolRuns.some((item) => item.id === run.id)) return { patrolStats24h };

  const runs = [run, ...state.recentPatrolRuns].sort((a, b) =>
    b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id),
  );
  let notableRuns = 0;
  const recentPatrolRuns = runs.length <= PATROL_RECENT_RUN_LIMIT ? runs : runs.filter((item, index) => {
    const notable = item.outcome === 'triggered' || item.outcome === 'error';
    if (notable) notableRuns += 1;
    return index < PATROL_RECENT_RUN_LIMIT || (notable && notableRuns <= PATROL_RECENT_RUN_LIMIT);
  });

  const finishedAt = run.finishedAt || run.startedAt;
  const patrols = run.outcome === 'skipped' ? state.patrols : state.patrols.map((patrol) => {
    if (patrol.id !== run.patrolId) return patrol;
    const lastTriggeredAt = run.outcome === 'triggered' &&
      (!patrol.lastTriggeredAt || finishedAt > patrol.lastTriggeredAt)
      ? finishedAt : patrol.lastTriggeredAt;
    if (patrol.lastRunAt && patrol.lastRunAt > finishedAt) {
      return lastTriggeredAt === patrol.lastTriggeredAt ? patrol : { ...patrol, lastTriggeredAt };
    }
    return {
      ...patrol,
      lastRunAt: finishedAt,
      lastTriggeredAt,
      lastOutcome: run.outcome,
      lastOutputHash: run.outputHash,
    };
  });
  return { recentPatrolRuns, patrols, patrolStats24h };
}

export function clearWorkspaceDisplay(state: AppState): Partial<AppState> {
  return {
    activeWorkspace: null,
    panes: [],
    pendingPaneActions: {},
    tasks: [],
    handoffs: [],
    handoffsTotal: null,
    outstandingDeliveries: undefined,
    receiptUpdates: undefined,
    boardFilterPreset: null,
    patrols: [],
    recentPatrolRuns: [],
    patrolStats24h: undefined,
    alerts: [],
    unseenCompletedPaneIds: [],
    selectedTaskId: null,
    taskDrawerRequest: null,
    focusedPaneId: null,
    explicitPaneFocus: null,
    maximizedPaneId: null,
    activePaneTab: null,
    activeWorkspaceTabId: null,
    splitComparePaneId: null,
    changesDrawerOpen: false,
    companionDrawerTab: 'changes',
    ...(state.settingsTab === 'squad' || state.settingsTab === 'policy'
      ? {
          settingsTab: 'general',
          settingsGuardrailsDirty: false,
          pendingSettingsNavigation: null,
        }
      : {}),
  };
}

export function clearWorkspaceView(state: AppState): Partial<AppState> {
  return {
    ...clearWorkspaceDisplay(state),
    ...clearWarmWorkspaces(),
    activeWorkspaceId: null,
    loadingSnapshot: false,
  };
}

export function removeWorkspace(workspaceId: string): Promise<void> | undefined {
  const store = getBoundStore();
  const state = store.getState();
  syncState.paneActionRequests.delete(workspaceId);
  const workspace = state.workspaces.find((item) => item.id === workspaceId);
  const summary = state.workspaceSummaries[workspaceId];
  const deletingTarget = state.activeWorkspaceId === workspaceId;
  const deletingDisplayed = state.activeWorkspace?.id === workspaceId;
  if (!workspace && !summary && !deletingTarget && !deletingDisplayed) return;
  const sel = syncState.selectionSeq;

  const workspaces = state.workspaces.filter((item) => item.id !== workspaceId);
  const targetKey = resolveWorkspaceOrderTargetKey(state);
  const savedOrder = loadWorkspaceOrder(targetKey);
  if (savedOrder.includes(workspaceId)) {
    saveWorkspaceOrder(
      targetKey,
      savedOrder.filter((id) => id !== workspaceId),
    );
  }
  const workspaceSummaries = { ...state.workspaceSummaries };
  delete workspaceSummaries[workspaceId];
  const nextWorkspaceTabOrder =
    workspaceId in state.workspaceTabOrder
      ? (() => {
          const copy = { ...state.workspaceTabOrder };
          delete copy[workspaceId];
          return copy;
        })()
      : state.workspaceTabOrder;
  syncState.workspaceTaskMutationSeq.delete(workspaceId);
  syncState.workspaceTaskSummaryMutationSeq.delete(workspaceId);
  syncState.syntheticTaskSummaryWorkspaces.delete(workspaceId);
  syncState.trackedWorkspaceTasks.delete(workspaceId);
  const paneStatusSince = { ...state.paneStatusSince };
  const removedPaneIds: string[] = [];
  for (const pane of workspace?.panes ?? []) {
    delete paneStatusSince[pane.id];
    removedPaneIds.push(pane.id);
  }
  for (const pane of summary?.panes ?? []) {
    delete paneStatusSince[pane.paneId];
    removedPaneIds.push(pane.paneId);
  }
  if (deletingDisplayed) {
    for (const pane of state.activeWorkspace!.panes) {
      delete paneStatusSince[pane.id];
      removedPaneIds.push(pane.id);
    }
    for (const pane of state.panes) {
      delete paneStatusSince[pane.paneId];
      removedPaneIds.push(pane.paneId);
    }
  }
  store.setState({
    ...(deletingDisplayed ? clearWorkspaceDisplay(state) : {}),
    ...removeWarmWorkspace(state.warmWorkspaceIds, state.warmWorkspaceSnapshots, workspaceId),
    workspaces,
    workspaceSummaries,
    workspaceTabOrder: nextWorkspaceTabOrder,
    paneStatusSince,
    unseenCompletedPaneIds: deletingDisplayed
      ? []
      : withoutPaneIds(state.unseenCompletedPaneIds, removedPaneIds),
  });
  if (sel !== syncState.selectionSeq) return;
  if (!deletingTarget && (!deletingDisplayed || (state.activeWorkspaceId && state.loadingSnapshot))) {
    return;
  }
  const displayed = workspaces.find((item) => item.id === state.activeWorkspace?.id);
  return store.getState().selectWorkspace(displayed?.id ?? workspaces[0]?.id ?? null, { skipDraftGuard: true });
}

export function selectWorkspaceIfEmpty(workspaceId?: string): Promise<void> | undefined {
  const store = getBoundStore();
  const state = store.getState();
  if (
    state.activeWorkspaceId ||
    state.loadingWorkspaces ||
    state.loadingSnapshot ||
    syncState.pendingLocalCreateCount
  ) {
    return;
  }
  const workspace = workspaceId
    ? state.workspaces.find((item) => item.id === workspaceId)
    : state.workspaces[0];
  if (workspace) return state.selectWorkspace(workspace.id, { skipDraftGuard: true });
}

export interface WorkspaceSnapshotVersion {
  startSeq: number;
  listed: boolean;
  workspaceId: string;
  controller: AbortController;
  tasks: Map<string, Task | null>;
  handoffs: Map<string, HandoffEvent>;
}

export function workspaceSnapshotVersion(
  state: AppState,
  workspaceId: string,
): WorkspaceSnapshotVersion {
  const version: WorkspaceSnapshotVersion = {
    workspaceId, controller: new AbortController(), tasks: new Map(), handoffs: new Map(),
    startSeq: ++syncState.workspaceEventSeq,
    listed: state.workspaces.some((workspace) => workspace.id === workspaceId),
  };
  syncState.snapshots.add(version);
  syncState.alertReads.add(version.startSeq);
  return version;
}

export function finishWorkspaceSnapshot(version: WorkspaceSnapshotVersion): void {
  syncState.snapshots.delete(version);
  finishAlertRead(version.startSeq);
}

export function applyWorkspaceSnapshot(
  state: AppState,
  workspaceId: string,
  sel: number,
  reqSeq: number,
  snap: WorkspaceSnapshotResponse,
  { startSeq, listed, tasks: changes, handoffs: deliveries }: WorkspaceSnapshotVersion,
): Partial<AppState> {
  if (
    sel !== syncState.selectionSeq ||
    reqSeq < syncState.committedSeqForSelection ||
    state.activeWorkspaceId !== workspaceId ||
    workspaceDeletedAfter(workspaceId, startSeq)
  ) {
    return state;
  }
  const currentConfig = state.workspaces.find((item) => item.id === workspaceId);
  if (listed && !currentConfig) return state;
  const isWorkspaceSwitch = state.activeWorkspace?.id !== workspaceId;
  const workspace = chooseWorkspaceConfig(currentConfig, snap.workspace, startSeq);
  const keepCurrentConfig = workspace !== snap.workspace;
  const runtimePanes = mergeLivePaneStatuses(state, workspace, snap.panes, startSeq) ?? snap.panes;
  const panes = keepCurrentConfig
    ? mergeWorkspacePanes(workspace, new Map(runtimePanes.map((pane) => [pane.paneId, pane])))
    : runtimePanes;
  const liveWorkspaceState = isWorkspaceSwitch ? state.warmWorkspaceSnapshots[workspaceId] : state;
  if (changes.size) {
    const tasks = new Map(snap.tasks.map(t => [t.id, t]));
    for (const [id, task] of changes) {
      if (!task) tasks.delete(id);
      else if ((tasks.get(id)?.updatedAt ?? '') <= task.updatedAt) tasks.set(id, task);
    }
    snap = { ...snap, tasks: [...tasks.values()] };
  }
    // Active-only snapshots omit unbound history. Keep the editor mounted while the task still exists.
    const selectedId = !isWorkspaceSwitch && state.selectedTaskId;
    if (selectedId && !changes.has(selectedId) && snap.taskHistory?.some(t => t.id === selectedId) &&
        !snap.tasks.some(t => t.id === selectedId)) {
      const selected = state.tasks.find(t => t.id === selectedId && t.workspaceId === workspaceId);
      if (selected) snap = { ...snap, tasks: [...snap.tasks, selected] };
    }
  if (deliveries.size) {
    const entries = new Map(snap.handoffs.map(h => [h.id, h]));
    const added: HandoffEvent[] = [];
    for (const h of deliveries.values()) {
      const previous = entries.get(h.id);
      if (previous) entries.set(h.id, newerHandoff(previous, h));
        else if (!snap.handoffs.length || h.createdAt >= snap.handoffs[snap.handoffs.length - 1]!.createdAt) added.push(h);
    }
    const handoffs = [...added.reverse(), ...entries.values()];
    snap = { ...snap, handoffs, handoffTotal: Math.max(snap.handoffTotal ?? 0, liveWorkspaceState?.handoffsTotal ?? 0, handoffs.length) };
  }
  const patrolStats24h = snap.patrolStats24h && latestPatrolStats(liveWorkspaceState?.patrolStats24h, snap.patrolStats24h);
  const livePatrolsAreNewer = patrolStats24h !== snap.patrolStats24h;
  const patrols = livePatrolsAreNewer && liveWorkspaceState ? liveWorkspaceState.patrols
    : keepCurrentConfig ? workspace.patrols : snap.patrols;
  const recentPatrolRuns = livePatrolsAreNewer && liveWorkspaceState
    ? liveWorkspaceState.recentPatrolRuns : snap.recentPatrolRuns;

  const now = Date.now();
  const paneStatusSince = { ...state.paneStatusSince };
  const previousStatuses = new Map(state.panes.map((p) => [p.paneId, p.status]));
  for (const pane of panes) {
    const previous = previousStatuses.get(pane.paneId);
    if (
      paneStatusSince[pane.paneId] === undefined ||
      (previous !== undefined && previous !== pane.status)
    ) {
      paneStatusSince[pane.paneId] = now;
    }
  }

  seedTrackedWorkspaceTasks(workspaceId, snap.tasks);
  syncState.syntheticTaskSummaryWorkspaces.delete(workspaceId);
  let prevWarmIds = state.warmWorkspaceIds;
  let prevWarmSnapshots = state.warmWorkspaceSnapshots;
  if (isWorkspaceSwitch && state.activeWorkspace) {
    const prevWsId = state.activeWorkspace.id;
    const prevStillListed =
      state.workspaces.some((item) => item.id === prevWsId) &&
      !syncState.workspaceDeletedSeq.has(prevWsId);
    const capturedPrev = prevStillListed ? captureDisplayedWorkspaceSnapshot(state) : null;
    if (capturedPrev) {
      prevWarmSnapshots = { ...prevWarmSnapshots, [prevWsId]: capturedPrev };
      if (!prevWarmIds.includes(prevWsId)) {
        prevWarmIds = [...prevWarmIds, prevWsId];
      }
    }
  }
  const existingWarm = prevWarmSnapshots[workspaceId];
  const summary = state.workspaceSummaries[workspaceId];
  const snapshotAlerts = mergeHydratedWorkspaceAlerts(summary?.alerts ?? liveWorkspaceState?.alerts ?? [], snap.alerts, startSeq);
  const paneSelection = workspacePaneSelection(
    state,
    workspace,
    isWorkspaceSwitch,
    existingWarm?.viewState,
  );
  const validPaneIds = new Set(workspace.panes.map((p) => p.id));
  const unseenSource = isWorkspaceSwitch
    ? (existingWarm?.unseenCompletedPaneIds ?? [])
    : state.unseenCompletedPaneIds;
  const nextUnseenCompleted = unseenSource.filter((paneId) => {
    if (!validPaneIds.has(paneId)) return false;
    const rt = panes.find((p) => p.paneId === paneId);
    return rt?.status === 'done' || rt?.status === 'idle';
  });
  const receiptUpdates = liveWorkspaceState?.receiptUpdates;
  if (receiptUpdates?.size) {
    snap = { ...snap,
      handoffs: snap.handoffs.map(item => applyReceiptUpdate(item, receiptUpdates)),
      outstandingDeliveries: snap.outstandingDeliveries?.map(item => applyReceiptUpdate(item, receiptUpdates)),
    };
  }
  const nextHandoffs = (() => {
    if (isWorkspaceSwitch || state.handoffs.length <= snap.handoffs.length) {
      return snap.handoffs;
    }
    const freshIds = new Set(snap.handoffs.map((item) => item.id));
    const olderLoaded = state.handoffs.filter((item) => !freshIds.has(item.id));
    return [...snap.handoffs, ...olderLoaded];
  })();
  const outstandingDeliveries = snap.outstandingDeliveries
    ? outstandingReceipts([...Array.from(deliveries.values()).reverse(), ...snap.handoffs], snap.outstandingDeliveries)
    : undefined;
  const nextHandoffsTotal =
    typeof snap.handoffTotal === 'number'
      ? Math.max(snap.handoffTotal, nextHandoffs.length)
      : null;
  const nextDrawerState = isWorkspaceSwitch
    ? savedCompanionDrawer(workspaceId)
    : {
        changesDrawerOpen: state.changesDrawerOpen,
        companionDrawerTab: state.companionDrawerTab,
      };
  const nextPendingPaneActions = isWorkspaceSwitch
    ? (syncState.paneActionRequests.get(workspaceId)?.actions ?? {})
    : state.pendingPaneActions;
  const warmUpdate = upsertWarmWorkspace(prevWarmIds, prevWarmSnapshots, workspaceId, {
    workspace,
    panes,
    tasks: snap.tasks,
    handoffs: nextHandoffs,
    outstandingDeliveries,
    receiptUpdates,
    handoffsTotal: nextHandoffsTotal,
    patrols,
    recentPatrolRuns,
    patrolStats24h,
    alerts: snapshotAlerts,
    unseenCompletedPaneIds: nextUnseenCompleted,
    pendingPaneActions: nextPendingPaneActions,
    viewState: {
      ...paneSelection,
      ...nextDrawerState,
    },
  });
  syncState.workspaceTaskSummaryMutationSeq.set(workspaceId, ++syncState.workspaceEventSeq);
  let toasts = state.toasts;
  for (const { receipt } of state.toasts) {
    if (receipt?.workspaceId !== workspaceId) continue;
    const live = nextHandoffs.find(h => h.id === receipt.id);
    if (live) toasts = reflectDelivery(toasts, live, state);
  }
  const snapshot: Partial<AppState> = {
    toasts,
    activeWorkspace: workspace,
    workspaces:
      state.loadingSnapshot && !state.workspaces.some((w) => w.id === workspaceId)
        ? applyWorkspaceOrder(
            [...state.workspaces, workspace],
            loadWorkspaceOrder(resolveWorkspaceOrderTargetKey(state)),
          )
        : state.workspaces.map((w) => (w.id === workspaceId ? workspace : w)),
    workspaceSummaries: {
      ...state.workspaceSummaries,
      [workspaceId]: {
        runningPaneCount: panes.filter((p) => p.status !== 'exited').length,
        openTaskCount: snap.tasks.filter((t) => !t.archived && t.status !== 'done').length,
        readyTaskCount: snap.tasks.filter(isCandidateReady).length,
        enabledPatrolCount: patrols.filter((p) => p.enabled).length,
        panes,
        tasks: toWorkspaceTaskSummaries(snap.tasks, panes),
        taskHistory: changes.size ? snap.taskHistory?.filter(t => changes.get(t.id) !== null) : snap.taskHistory,
        unackedAlertCount: ((syncState.alertWorkspaceSeq.get(workspaceId) ?? 0) > startSeq
          ? summary?.unackedAlertCount : snap.unackedAlertCount) ?? snapshotAlerts.filter((a) => !a.acknowledged).length,
        alerts: snapshotAlerts,
      },
    },
    ...warmUpdate,
    paneStatusSince,
    unseenCompletedPaneIds: nextUnseenCompleted,
    panes,
    tasks: snap.tasks,
    handoffs: nextHandoffs,
    outstandingDeliveries,
    receiptUpdates,
    handoffsTotal: nextHandoffsTotal,
    patrols,
    recentPatrolRuns,
    patrolStats24h,
    alerts: snapshotAlerts,
    ...paneSelection,
    selectedTaskId: isWorkspaceSwitch ? null : state.selectedTaskId,
    taskDrawerRequest: isWorkspaceSwitch ? null : state.taskDrawerRequest,
    ...(isWorkspaceSwitch
      ? {
          boardFilterPreset: null,
          ...nextDrawerState,
          pendingPaneActions: nextPendingPaneActions,
        }
      : {}),
    loadingSnapshot: false,
  };
  syncState.committedSeqForSelection = reqSeq;
  // Promise continuations run after Zustand publishes this snapshot to its subscribers.
  settleSelectionWaiters(sel);
  return snapshot;
}
