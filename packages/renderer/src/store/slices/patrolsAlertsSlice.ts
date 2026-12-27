import type { Alert } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { translate } from '../../i18n/translate';
import {
  applyAlertToSummary,
  dismissAlertNotices,
  displayedWorkspaceId,
  getErrorMessage,
  isDisplayedWorkspace,
  latestPatrolStats,
  patchWarmWorkspaceSnapshot,
  recordAlertMutation,
  syncState,
  upsertPatrolRunState,
} from '../syncRuntime';
import type { AppSliceCreator, AppState, RendererWorkspaceSummary } from '../types';

export function getGlobalUnackedAlertCount(
  activeAlerts: readonly Alert[],
  currentWorkspaceId: string | null,
  workspaceSummaries: Readonly<Record<string, RendererWorkspaceSummary>>,
): number {
  let total = Math.max(activeAlerts.filter((a) => !a.acknowledged).length,
    currentWorkspaceId ? workspaceSummaries[currentWorkspaceId]?.unackedAlertCount ?? 0 : 0);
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
  | 'patrolStats24h'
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

function showSyncResult(state: AppState, synced: boolean) {
  state.pushToast({ title: translate(state.locale, synced ? 'patrols.fileSynced' : 'patrols.fileNotSynced'), tone: synced ? 'success' : 'warning' });
}

export const createPatrolsAlertsSlice: AppSliceCreator<PatrolsAlertsSlice> = (set, get) => ({
  patrols: [],
  recentPatrolRuns: [],
  patrolStats24h: undefined,
  alerts: [],
  webhooks: [],
  webhooksLoading: false,

  createPatrol: async (payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    try {
      const { patrol, repoConfigSynced } = await apiClient.createPatrol(wid, payload);
      if (!isDisplayedWorkspace(get(), wid)) return;
      if (repoConfigSynced !== undefined) showSyncResult(get(), repoConfigSynced);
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
      const { patrol, repoConfigSynced } = await apiClient.updatePatrol(wid, patrolId, payload);
      if (!isDisplayedWorkspace(get(), wid)) return;
      if (repoConfigSynced !== undefined) showSyncResult(get(), repoConfigSynced);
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
      const { patrolStats24h, repoConfigSynced } = await apiClient.deletePatrol(wid, patrolId);
      if (!isDisplayedWorkspace(get(), wid)) return;
      if (repoConfigSynced !== undefined) showSyncResult(get(), repoConfigSynced);
      set((state) => ({
        patrols: state.patrols.filter((p) => p.id !== patrolId),
        recentPatrolRuns: state.recentPatrolRuns.filter((run) => run.patrolId !== patrolId),
        patrolStats24h: latestPatrolStats(state.patrolStats24h, patrolStats24h),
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
      const { run, patrolStats24h } = await apiClient.runPatrolNow(wid, patrolId);
      if (!stillDisplayed()) return null;
      set((state) => upsertPatrolRunState(state, run, patrolStats24h));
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
      if (!recordAlertMutation(alert)) return;
      if (alert.acknowledged) dismissAlertNotices(get(), a => a.id === alert.id);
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

  ackAllAlerts: async (onAcknowledged) => {
    const state = get();
    const currentWid = displayedWorkspaceId(state);
    const targets = new Set(getGlobalAlerts(state.alerts, currentWid, state.workspaceSummaries)
      .filter(a => !a.acknowledged).map(a => a.workspaceId));
    for (const [id, summary] of Object.entries(state.workspaceSummaries)) if (summary.unackedAlertCount) targets.add(id);
    await Promise.all([...targets].map(async wid => {
      try {
        const summary = state.workspaceSummaries[wid];
        const page = wid === currentWid ? state.alerts : summary?.alerts;
        const latest = summary?.latestUnackedAlertId;
        // Reconnection can refresh the count and cursor before the cached page catches up.
        const beforeId = latest && !page?.some(a => a.id === latest) ? latest : page?.[0]?.id;
        if (!beforeId) return;
        const result = await apiClient.ackAllAlerts(wid, beforeId);
        if (syncState.workspaceDeletedSeq.has(wid)) return;
        const changed = new Map(result.alerts.map(a => [a.id, a]));
        dismissAlertNotices(get(), a => !!changed.get(a.id)?.acknowledged);
        let newlyAcknowledged = 0;
        for (const alert of result.alerts) if (recordAlertMutation(alert)) newlyAcknowledged++;
        const merge = (alerts: Alert[]) => alerts.map(a => changed.get(a.id) ?? a);
        set(s => {
          const summary = s.workspaceSummaries[wid];
          const current = isDisplayedWorkspace(s, wid);
          const alerts = merge(current ? s.alerts : summary?.alerts ?? []);
          const remaining = alerts.filter(a => !a.acknowledged).length;
          return {
            ...(current ? { alerts } : {}),
            ...(summary ? { workspaceSummaries: { ...s.workspaceSummaries, [wid]: { ...summary, alerts,
              unackedAlertCount: Math.max(remaining, (summary.unackedAlertCount ?? 0) - newlyAcknowledged),
            } } } : {}),
            warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(s.warmWorkspaceSnapshots, wid,
              entry => ({ ...entry, alerts: merge(entry.alerts) })),
          };
        });
        if (changed.size) onAcknowledged?.(wid, changed);
      } catch (err) {
        get().pushToast({ title: translate(get().locale, 'toast.alert.ackFailed'), description: getErrorMessage(err), tone: 'error' });
      }
    }));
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
