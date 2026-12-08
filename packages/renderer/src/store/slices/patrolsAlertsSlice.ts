import type { Alert } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { translate } from '../../i18n/translate';
import {
  applyAlertToSummary,
  displayedWorkspaceId,
  getErrorMessage,
  isDisplayedWorkspace,
  patchWarmWorkspaceSnapshot,
  syncState,
} from '../syncRuntime';
import type { AppSliceCreator, AppState, RendererWorkspaceSummary } from '../types';

export function getGlobalUnackedAlertCount(
  activeAlerts: readonly Alert[],
  currentWorkspaceId: string | null,
  workspaceSummaries: Readonly<Record<string, RendererWorkspaceSummary>>,
): number {
  let total = activeAlerts.filter((a) => !a.acknowledged).length;
  for (const [wid, summary] of Object.entries(workspaceSummaries)) {
    if (currentWorkspaceId && wid === currentWorkspaceId) continue;
    total +=
      summary.unackedAlertCount ??
      (summary.alerts ? summary.alerts.filter((a) => !a.acknowledged).length : 0);
  }
  return total;
}

export function getGlobalAlerts(
  activeAlerts: readonly Alert[],
  currentWorkspaceId: string | null,
  workspaceSummaries: Readonly<Record<string, RendererWorkspaceSummary>>,
): Alert[] {
  const seen = new Set<string>();
  const combined: Alert[] = [];
  for (const alert of activeAlerts) {
    if (seen.has(alert.id)) continue;
    seen.add(alert.id);
    combined.push(alert);
  }
  for (const [wid, summary] of Object.entries(workspaceSummaries)) {
    if (currentWorkspaceId && wid === currentWorkspaceId) continue;
    for (const alert of summary.alerts ?? []) {
      if (seen.has(alert.id)) continue;
      seen.add(alert.id);
      combined.push(alert);
    }
  }
  return combined.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export type PatrolsAlertsSlice = Pick<
  AppState,
  | 'patrols'
  | 'recentPatrolRuns'
  | 'alerts'
  | 'webhooks'
  | 'webhooksLoading'
  | 'createPatrol'
  | 'updatePatrol'
  | 'deletePatrol'
  | 'runPatrolNow'
  | 'ackAlert'
  | 'ackAllAlerts'
  | 'fetchWebhooks'
  | 'createWebhook'
  | 'updateWebhook'
  | 'deleteWebhook'
  | 'testWebhook'
>;

export const createPatrolsAlertsSlice: AppSliceCreator<PatrolsAlertsSlice> = (set, get) => ({
  patrols: [],
  recentPatrolRuns: [],
  alerts: [],
  webhooks: [],
  webhooksLoading: false,

  createPatrol: async (payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    try {
      const { patrol } = await apiClient.createPatrol(wid, payload);
      if (!isDisplayedWorkspace(get(), wid)) return;
      set((state) => ({
        patrols: [...state.patrols.filter((p) => p.id !== patrol.id), patrol],
      }));
      get().pushToast({
        title: translate(get().locale, 'toast.patrol.createdTitle', { name: patrol.name }),
        tone: 'success',
      });
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.patrol.createFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  updatePatrol: async (patrolId, payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    try {
      const { patrol } = await apiClient.updatePatrol(wid, patrolId, payload);
      if (!isDisplayedWorkspace(get(), wid)) return;
      set((state) => ({
        patrols: state.patrols.map((p) => (p.id === patrol.id ? patrol : p)),
      }));
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.patrol.updateFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  deletePatrol: async (patrolId) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    try {
      await apiClient.deletePatrol(wid, patrolId);
      if (!isDisplayedWorkspace(get(), wid)) return;
      set((state) => ({
        patrols: state.patrols.filter((p) => p.id !== patrolId),
        recentPatrolRuns: state.recentPatrolRuns.filter((run) => run.patrolId !== patrolId),
      }));
      get().pushToast({
        title: translate(get().locale, 'toast.patrol.deletedTitle'),
        tone: 'info',
      });
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.patrol.deleteFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  runPatrolNow: async (patrolId) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return null;
    const targetSeq = syncState.workspaceTargetSeq;
    const stillDisplayed = () =>
      targetSeq === syncState.workspaceTargetSeq &&
      isDisplayedWorkspace(get(), wid) &&
      get().patrols.some((patrol) => patrol.id === patrolId);
    try {
      const { run } = await apiClient.runPatrolNow(wid, patrolId);
      if (!stillDisplayed()) return null;
      set((state) => ({
        recentPatrolRuns: [
          run,
          ...state.recentPatrolRuns.filter((r) => r.id !== run.id),
        ].slice(0, 100),
        patrols: state.patrols.map((p) =>
          p.id === patrolId
            ? {
                ...p,
                lastRunAt: run.finishedAt || run.startedAt,
                lastOutcome: run.outcome,
                lastOutputHash: run.outputHash ?? p.lastOutputHash,
              }
            : p,
        ),
      }));
      const locale = get().locale;
      get().pushToast({
        title:
          run.outcome === 'quiet'
            ? translate(locale, 'toast.patrol.runQuiet')
            : run.outcome === 'triggered'
              ? translate(locale, 'toast.patrol.runTriggered')
              : run.outcome === 'skipped'
                ? translate(locale, 'toast.patrol.runSkipped')
                : run.outcome === 'error'
                  ? translate(locale, 'toast.patrol.runError')
                  : translate(locale, 'toast.patrol.runOutcome', { outcome: run.outcome }),
        description: run.error || run.outputSnippet?.slice(0, 100),
        tone:
          run.outcome === 'error'
            ? 'error'
            : run.outcome === 'triggered'
              ? 'warning'
              : 'success',
        dedupKey: run.outcome === 'triggered' ? `patrol:${patrolId}` : `patrol-run:${run.id}`,
      });
      return run;
    } catch (err) {
      if (!stillDisplayed()) return null;
      get().pushToast({
        title: translate(get().locale, 'toast.patrol.runFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      return null;
    }
  },

  ackAlert: async (alertId, workspaceId) => {
    const wid = workspaceId ?? displayedWorkspaceId(get());
    if (!wid) return;
    try {
      const { alert } = await apiClient.ackAlert(wid, alertId);
      if (syncState.workspaceDeletedSeq.has(wid)) return;
      syncState.alertMutationSeq.set(alert.id, ++syncState.workspaceEventSeq);
      set((state) => {
        const nextSummaries = state.workspaceSummaries[wid]
          ? {
              ...state.workspaceSummaries,
              [wid]: applyAlertToSummary(state.workspaceSummaries[wid], alert, 'updated'),
            }
          : state.workspaceSummaries;
        if (!isDisplayedWorkspace(state, wid)) {
          return {
            workspaceSummaries: nextSummaries,
            warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
              state.warmWorkspaceSnapshots,
              wid,
              (entry) => ({
                ...entry,
                alerts: entry.alerts.map((a) => (a.id === alert.id ? alert : a)),
              }),
            ),
          };
        }
        return {
          alerts: state.alerts.map((a) => (a.id === alert.id ? alert : a)),
          workspaceSummaries: nextSummaries,
        };
      });
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.alert.ackFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
    }
  },

  ackAllAlerts: async () => {
    const state = get();
    const currentWid = displayedWorkspaceId(state);
    const unacked = getGlobalAlerts(state.alerts, currentWid, state.workspaceSummaries).filter(
      (a) => !a.acknowledged,
    );
    await Promise.all(unacked.map((a) => get().ackAlert(a.id, a.workspaceId)));
  },

  fetchWebhooks: async () => {
    const reqSeq = ++syncState.webhooksRequestSeq;
    set({ webhooksLoading: true });
    try {
      const { webhooks } = await apiClient.listWebhooks();
      if (reqSeq !== syncState.webhooksRequestSeq) return get().webhooks;
      set({ webhooks, webhooksLoading: false });
      return webhooks;
    } catch (err) {
      if (reqSeq === syncState.webhooksRequestSeq) {
        set({ webhooksLoading: false });
      }
      throw err;
    }
  },

  createWebhook: async (payload) => {
    const reqSeq = syncState.webhooksRequestSeq;
    const { webhook } = await apiClient.createWebhook(payload);
    if (reqSeq === syncState.webhooksRequestSeq) {
      set((state) => ({
        webhooks: [...state.webhooks.filter((w) => w.id !== webhook.id), webhook],
      }));
    }
    return webhook;
  },

  updateWebhook: async (webhookId, payload) => {
    const reqSeq = syncState.webhooksRequestSeq;
    const { webhook } = await apiClient.updateWebhook(webhookId, payload);
    if (reqSeq === syncState.webhooksRequestSeq) {
      set((state) => ({
        webhooks: state.webhooks.map((w) => (w.id === webhookId ? webhook : w)),
      }));
    }
    return webhook;
  },

  deleteWebhook: async (webhookId) => {
    const reqSeq = syncState.webhooksRequestSeq;
    const { deleted } = await apiClient.deleteWebhook(webhookId);
    if (deleted && reqSeq === syncState.webhooksRequestSeq) {
      set((state) => ({
        webhooks: state.webhooks.filter((w) => w.id !== webhookId),
      }));
    }
    return deleted;
  },

  testWebhook: async (webhookId) => {
    const reqSeq = syncState.webhooksRequestSeq;
    const result = await apiClient.testWebhook(webhookId);
    if (result.webhook && reqSeq === syncState.webhooksRequestSeq) {
      const updated = result.webhook;
      set((state) => ({
        webhooks: state.webhooks.map((w) => (w.id === webhookId ? updated : w)),
      }));
    }
    return result;
  },
});
