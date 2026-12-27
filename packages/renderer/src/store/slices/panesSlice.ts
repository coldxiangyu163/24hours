import { apiClient, ApiClientError } from '../../api/client';
import { wsClient } from '../../api/ws';
import {
  buildWorkspaceTabs,
  COMPANION_OVERLAY_QUERY,
  computeVisibleTabPaneIds,
  findWorkspaceTabForPane,
  loadWorkspaceTabOrder,
  resolveActiveWorkspaceTab,
  saveWorkspaceTabOrder,
} from '../../components/panes/splitLayout';
import { buildAttentionQueue, pickNextAttentionTarget } from '../../utils/attention';
import { translate } from '../../i18n/translate';
import { resolveTabForPaneJump } from '../storagePrefs';
import {
  buildHandoffDeliveryToast,
  latestHandoff,
  canRefreshWorkspace,
  displayedWorkspaceId,
  getErrorMessage,
  isDisplayedWorkspace,
  nextExplicitPaneFocus,
  patchWarmWorkspaceSnapshot,
  syncState,
  upsertHandoffState,
  withoutPaneIds,
} from '../syncRuntime';
import type { AppSliceCreator, AppState, PendingPaneActions } from '../types';

export type PanesSlice = Pick<
  AppState,
  | 'activePaneTab'
  | 'activeWorkspaceTabId'
  | 'splitComparePaneId'
  | 'workspaceTabOrder'
  | 'focusedPaneId'
  | 'explicitPaneFocus'
  | 'maximizedPaneId'
  | 'paneStatusSince'
  | 'unseenCompletedPaneIds'
  | 'panes'
  | 'pendingPaneActions'
  | 'setActivePaneTab'
  | 'selectWorkspaceTab'
  | 'setSplitComparePaneId'
  | 'reorderWorkspaceTabs'
  | 'jumpToPane'
  | 'jumpToWorkspacePane'
  | 'focusPane'
  | 'toggleMaximizePane'
  | 'clearUnseenCompletedPane'
  | 'jumpToNextAttentionItem'
  | 'createPane'
  | 'updatePane'
  | 'batchUpdatePaneTabs'
  | 'deletePane'
  | 'paneAction'
  | 'sendPaneMessage'
>;

function revealTerminal(state: AppState): boolean {
  if (!state.changesDrawerOpen || typeof window === 'undefined' || !window.matchMedia?.(COMPANION_OVERLAY_QUERY).matches) {
    return false;
  }
  state.setChangesDrawerOpen(false);
  return true;
}

export const createPanesSlice: AppSliceCreator<PanesSlice> = (set, get) => ({
  activePaneTab: null,
  activeWorkspaceTabId: null,
  splitComparePaneId: null,
  workspaceTabOrder: {},
  focusedPaneId: null,
  explicitPaneFocus: null,
  maximizedPaneId: null,
  paneStatusSince: {},
  unseenCompletedPaneIds: [],
  panes: [],
  pendingPaneActions: {},

  setActivePaneTab: (activePaneTab) => set({ activePaneTab }),

  selectWorkspaceTab: (tabId) => {
    get().requestSettingsNavigation(() => {
      ++syncState.navigationSeq;
      const revealed = revealTerminal(get());
      set((state) => {
        const ws = state.activeWorkspace;
        if (!ws) return { activeView: 'panes', activeWorkspaceTabId: tabId };
        const tabOrder = state.workspaceTabOrder[ws.id] ?? loadWorkspaceTabOrder(ws.id);
        const tabs = buildWorkspaceTabs(ws.panes, tabOrder);
        const targetTab = resolveActiveWorkspaceTab(tabs, tabId, state.focusedPaneId);
        if (!targetTab) return { activeView: 'panes', activeWorkspaceTabId: null };

        const keepFocus =
          state.focusedPaneId && targetTab.paneIds.includes(state.focusedPaneId)
            ? state.focusedPaneId
            : (targetTab.paneIds[0] ?? null);

        const nextCompare =
          targetTab.paneIds.length === 1 &&
          state.splitComparePaneId &&
          state.splitComparePaneId !== targetTab.paneIds[0]
            ? state.splitComparePaneId
            : null;

        return {
          activeView: 'panes',
          activeWorkspaceTabId: targetTab.id,
          activePaneTab: targetTab.kind === 'group' ? (targetTab.groupName ?? null) : null,
          focusedPaneId: keepFocus,
          ...(revealed && keepFocus ? { explicitPaneFocus: nextExplicitPaneFocus(state.explicitPaneFocus, keepFocus) } : {}),
          maximizedPaneId: null,
          splitComparePaneId: nextCompare,
          unseenCompletedPaneIds: withoutPaneIds(state.unseenCompletedPaneIds, [
            keepFocus,
            nextCompare,
            ...targetTab.paneIds,
          ]),
        };
      });
    });
  },

  setSplitComparePaneId: (paneId) => {
    set((state) => {
      if (!paneId && !state.splitComparePaneId) return state;
      const ws = state.activeWorkspace;
      if (!ws) return { splitComparePaneId: null };
      const tabOrder = state.workspaceTabOrder[ws.id] ?? loadWorkspaceTabOrder(ws.id);
      const tabs = buildWorkspaceTabs(ws.panes, tabOrder);
      const activeTab = resolveActiveWorkspaceTab(
        tabs,
        state.activeWorkspaceTabId,
        state.focusedPaneId,
      );
      const primary = activeTab?.paneIds[0];
      const next =
        primary &&
        activeTab.paneIds.length === 1 &&
        paneId !== primary &&
        paneId !== state.splitComparePaneId
          ? paneId
          : null;
      const restorePrimary =
        primary && state.splitComparePaneId && state.focusedPaneId === state.splitComparePaneId;
      return {
        activeView: paneId ? 'panes' : state.activeView,
        ...(restorePrimary
          ? {
              focusedPaneId: primary,
              explicitPaneFocus: nextExplicitPaneFocus(state.explicitPaneFocus, primary),
            }
          : {}),
        splitComparePaneId: next,
        maximizedPaneId: null,
        unseenCompletedPaneIds: next
          ? withoutPaneIds(state.unseenCompletedPaneIds, [next])
          : state.unseenCompletedPaneIds,
      };
    });
  },

  reorderWorkspaceTabs: (fromTabId, toTabId) => {
    if (!fromTabId || !toTabId || fromTabId === toTabId) return;
    set((state) => {
      const ws = state.activeWorkspace;
      if (!ws) return state;
      const existingOrder = state.workspaceTabOrder[ws.id] ?? loadWorkspaceTabOrder(ws.id);
      const tabs = buildWorkspaceTabs(ws.panes, existingOrder);
      const ids = tabs.map((t) => t.id);
      const fromIdx = ids.indexOf(fromTabId);
      const toIdx = ids.indexOf(toTabId);
      if (fromIdx < 0 || toIdx < 0) return state;
      const nextIds = ids.slice();
      const [moved] = nextIds.splice(fromIdx, 1);
      nextIds.splice(toIdx, 0, moved);
      saveWorkspaceTabOrder(ws.id, nextIds);
      return {
        workspaceTabOrder: {
          ...state.workspaceTabOrder,
          [ws.id]: nextIds,
        },
      };
    });
  },

  jumpToPane: (paneId) => {
    get().requestSettingsNavigation(() => {
      ++syncState.navigationSeq;
      revealTerminal(get());
      set((state) => {
        const ws = state.activeWorkspace;
        const tabOrder = ws ? (state.workspaceTabOrder[ws.id] ?? loadWorkspaceTabOrder(ws.id)) : [];
        const tabs = ws ? buildWorkspaceTabs(ws.panes, tabOrder) : [];
        const targetTab = findWorkspaceTabForPane(tabs, paneId);
        const nextCompare =
          targetTab && targetTab.paneIds.includes(state.splitComparePaneId ?? '')
            ? null
            : targetTab && targetTab.paneIds.length > 1
              ? null
              : state.splitComparePaneId;

        return {
          activeView: 'panes',
          focusedPaneId: paneId,
          explicitPaneFocus: nextExplicitPaneFocus(state.explicitPaneFocus, paneId),
          activeWorkspaceTabId: targetTab?.id ?? state.activeWorkspaceTabId,
          activePaneTab: resolveTabForPaneJump(
            state.activeWorkspace,
            paneId,
            state.activePaneTab,
          ),
          maximizedPaneId:
            state.maximizedPaneId && state.maximizedPaneId !== paneId
              ? null
              : state.maximizedPaneId,
          splitComparePaneId: nextCompare,
          unseenCompletedPaneIds: withoutPaneIds(state.unseenCompletedPaneIds, [paneId]),
        };
      });
    });
  },

  jumpToWorkspacePane: (workspaceId, paneId) =>
    get().navigateToWorkspace(workspaceId, () => get().jumpToPane(paneId)),

  focusPane: (paneId, switchView = true) => {
    if (switchView) {
      get().jumpToPane(paneId);
      return;
    }
    const current = get();
    if (
      current.focusedPaneId === paneId &&
      (!current.maximizedPaneId || current.maximizedPaneId === paneId) &&
      !current.unseenCompletedPaneIds.includes(paneId)
    ) {
      return;
    }
    ++syncState.navigationSeq;
    set((state) => ({
      focusedPaneId: paneId,
      explicitPaneFocus: nextExplicitPaneFocus(state.explicitPaneFocus, paneId),
      maximizedPaneId:
        state.maximizedPaneId && state.maximizedPaneId !== paneId ? null : state.maximizedPaneId,
      unseenCompletedPaneIds: withoutPaneIds(state.unseenCompletedPaneIds, [paneId]),
    }));
  },

  toggleMaximizePane: (paneId) => {
    set((state) => {
      const nextMaximized = state.maximizedPaneId === paneId ? null : paneId;
      let layoutChanged = false;
      const ws = state.activeWorkspace;
      if (ws) {
        const orderedIds = ws.panes
          .slice()
          .sort((a, b) => a.order - b.order)
          .map((p) => p.id);
        const tabOrder = state.workspaceTabOrder[ws.id] ?? loadWorkspaceTabOrder(ws.id);
        const tabs = buildWorkspaceTabs(ws.panes, tabOrder);
        const activeTab = resolveActiveWorkspaceTab(
          tabs,
          state.activeWorkspaceTabId,
          state.focusedPaneId,
        );
        const validBeforeMax =
          state.maximizedPaneId && orderedIds.includes(state.maximizedPaneId)
            ? state.maximizedPaneId
            : null;
        const validAfterMax =
          nextMaximized && orderedIds.includes(nextMaximized) ? nextMaximized : null;
        const beforeVisible = computeVisibleTabPaneIds({
          activeTab,
          splitComparePaneId: state.splitComparePaneId,
          maximizedPaneId: validBeforeMax,
          allPaneIds: orderedIds,
        });
        const afterVisible = computeVisibleTabPaneIds({
          activeTab,
          splitComparePaneId: state.splitComparePaneId,
          maximizedPaneId: validAfterMax,
          allPaneIds: orderedIds,
        });
        layoutChanged =
          beforeVisible.length !== afterVisible.length ||
          beforeVisible.some((id, idx) => id !== afterVisible[idx]);
      }
      return {
        focusedPaneId: paneId,
        explicitPaneFocus: nextExplicitPaneFocus(state.explicitPaneFocus, paneId, layoutChanged),
        maximizedPaneId: nextMaximized,
        unseenCompletedPaneIds: withoutPaneIds(state.unseenCompletedPaneIds, [paneId]),
      };
    });
  },

  clearUnseenCompletedPane: (paneId) => {
    set((state) => ({
      unseenCompletedPaneIds: withoutPaneIds(state.unseenCompletedPaneIds, [paneId]),
    }));
  },

  jumpToNextAttentionItem: () => {
    const state = get();
    if (!state.activeWorkspace) return null;
    const queue = buildAttentionQueue({
      workspacePanes: state.activeWorkspace.panes,
      panes: state.panes,
      tasks: state.tasks,
      handoffs: state.outstandingDeliveries ?? state.handoffs,
      unseenCompletedPaneIds: state.unseenCompletedPaneIds,
    });
    const target = pickNextAttentionTarget({
      queue,
      activeView: state.activeView,
      focusedPaneId: state.focusedPaneId,
      selectedTaskId: state.selectedTaskId,
    });
    if (!target) {
      state.pushToast({
        title: translate(state.locale, 'attention.noneToast'),
        tone: 'info',
        dedupKey: 'attention:none',
      });
      return null;
    }
    if ('taskId' in target) {
      const targetTaskId = target.taskId;
      state.requestSettingsNavigation(() => {
        const curr = get();
        if (curr.activeWorkspace?.id !== state.activeWorkspace?.id) return;
        curr.setSelectedTaskId(targetTaskId, target.kind === 'requirement' ? 'feedback' : undefined);
        curr.setActiveView('board');
      });
    } else {
      state.jumpToPane(target.paneId);
    }
    return target;
  },

  createPane: async (payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    try {
      const res = await apiClient.createPane(wid, payload);
      if (!isDisplayedWorkspace(get(), wid)) return;
      set((state) => ({
        panes: [...state.panes.filter((p) => p.paneId !== res.runtime.paneId), res.runtime],
        activeWorkspace: state.activeWorkspace
          ? {
              ...state.activeWorkspace,
              panes: [
                ...state.activeWorkspace.panes.filter((p) => p.id !== res.pane.id),
                res.pane,
              ],
            }
          : null,
      }));
      get().pushToast({
        title: translate(get().locale, 'toast.pane.addedTitle', { name: res.pane.name }),
        tone: 'success',
      });
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.pane.addFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  updatePane: async (paneId, payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    const seqBefore = syncState.workspaceEventSeq;
    try {
      await apiClient.updatePane(wid, paneId, payload);
      if (seqBefore < syncState.workspaceTargetSeq) return;
      if (canRefreshWorkspace(get(), wid)) await get().refreshActiveWorkspace();
      if (seqBefore < syncState.workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.pane.savedTitle'),
        tone: 'success',
      });
    } catch (err) {
      if (seqBefore < syncState.workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.pane.updateFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  batchUpdatePaneTabs: async (updates, toastTitle) => {
    const wid = displayedWorkspaceId(get());
    if (!wid || updates.length === 0) return;
    const seqBefore = syncState.workspaceEventSeq;
    try {
      const results = await Promise.allSettled(
        updates.map(({ paneId, tab }) =>
          apiClient.updatePane(wid, paneId, { tab: tab?.trim() || null }),
        ),
      );
      if (seqBefore < syncState.workspaceTargetSeq) return;
      if (canRefreshWorkspace(get(), wid)) {
        await get().refreshActiveWorkspace();
        if (seqBefore < syncState.workspaceTargetSeq) return;
        if (canRefreshWorkspace(get(), wid)) set({ splitComparePaneId: null, maximizedPaneId: null });
      }
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
      if (toastTitle) {
        get().pushToast({ title: toastTitle, tone: 'success' });
      }
    } catch (err) {
      if (seqBefore < syncState.workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.pane.updateFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
    }
  },

  deletePane: async (paneId) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    const seqBefore = syncState.workspaceEventSeq;
    try {
      await apiClient.deletePane(wid, paneId);
      if (seqBefore < syncState.workspaceTargetSeq) return;
      wsClient.clearPaneCache(paneId);
      set((state) => ({
        unseenCompletedPaneIds: withoutPaneIds(state.unseenCompletedPaneIds, [paneId]),
      }));
      if (canRefreshWorkspace(get(), wid)) await get().refreshActiveWorkspace();
      if (seqBefore < syncState.workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.pane.removedTitle'),
        tone: 'info',
      });
    } catch (err) {
      if (seqBefore < syncState.workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.pane.removeFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
    }
  },

  paneAction: async (paneId, action) => {
    const workspace = get().activeWorkspace;
    if (!workspace?.panes.some((pane) => pane.id === paneId)) return;
    const wid = workspace.id;
    const requests = syncState.paneActionRequests.get(wid) ?? { actions: {} as PendingPaneActions };
    if (Object.hasOwn(requests.actions, paneId)) return;

    const selection = syncState.selectionSeq;
    const snapshotAtStart = syncState.snapshotRequestSeq;
    const startSeq = ++syncState.workspaceEventSeq;
    requests.actions = { ...requests.actions, [paneId]: action };
    syncState.paneActionRequests.set(wid, requests);
    set({ pendingPaneActions: requests.actions });

    const isCurrent = () => {
      const displayed = get().activeWorkspace;
      return (
        selection === syncState.selectionSeq &&
        syncState.paneActionRequests.get(wid) === requests &&
        displayed?.id === wid &&
        displayed.panes.some((pane) => pane.id === paneId)
      );
    };
    try {
      let res;
      if (action === 'start') res = await apiClient.startPane(wid, paneId);
      else if (action === 'stop') res = await apiClient.stopPane(wid, paneId);
      else if (action === 'restart') res = await apiClient.restartPane(wid, paneId);
      else res = await apiClient.interruptPane(wid, paneId);
      if (!isCurrent()) return;

      // A newer live status or a newer committed snapshot owns the displayed runtime.
      if (
        res?.runtime?.workspaceId === wid &&
        res.runtime.paneId === paneId &&
        (syncState.paneStatusMutationSeq.get(paneId) ?? 0) <= startSeq &&
        syncState.committedSeqForSelection <= snapshotAtStart
      ) {
        get().handleWsEvent({
          type: 'pty:status',
          workspaceId: wid,
          paneId,
          state: res.runtime,
          ts: new Date().toISOString(),
        });
      }
      if (action === 'interrupt') {
        get().pushToast({
          title: translate(get().locale, 'toast.pane.interruptSent'),
          tone: 'info',
        });
      }
    } catch (err) {
      if (!isCurrent()) return;
      const actionFailedKey =
        action === 'start'
          ? 'toast.pane.actionFailed.start'
          : action === 'stop'
            ? 'toast.pane.actionFailed.stop'
            : action === 'restart'
              ? 'toast.pane.actionFailed.restart'
              : 'toast.pane.actionFailed.interrupt';
      get().pushToast({
        title: translate(get().locale, actionFailedKey),
        description: getErrorMessage(err),
        tone: 'error',
      });
    } finally {
      if (syncState.paneActionRequests.get(wid) === requests) {
        const remaining = { ...requests.actions };
        delete remaining[paneId];
        requests.actions = remaining;
        if (Object.keys(remaining).length === 0) syncState.paneActionRequests.delete(wid);
        if (isDisplayedWorkspace(get(), wid)) {
          set({ pendingPaneActions: remaining });
        } else if (get().warmWorkspaceSnapshots[wid]) {
          set((state) => ({
            warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
              state.warmWorkspaceSnapshots,
              wid,
              (entry) => ({ ...entry, pendingPaneActions: remaining }),
            ),
          }));
        }
      }
    }
  },

  sendPaneMessage: async (paneId, payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return null;
    const targetSeq = syncState.workspaceTargetSeq;
    try {
      const { handoff: received } = await apiClient.sendPaneMessage(wid, paneId, payload);
      if (targetSeq !== syncState.workspaceTargetSeq || !isDisplayedWorkspace(get(), wid)) return null;
      const handoff = latestHandoff(get(), received);
      set((state) => upsertHandoffState(state, handoff, { isKnownNew: true }));
      const toast = buildHandoffDeliveryToast(get().locale, handoff, payload.text.slice(0, 90));
      get().pushToast({
        ...toast,
        dedupKey: `pane-send:${handoff.id}`,
      });
      return handoff;
    } catch (err) {
      if (targetSeq !== syncState.workspaceTargetSeq) return null;
      get().pushToast({
        title: translate(get().locale, 'toast.pane.sendFailed'),
        description: err instanceof ApiClientError && (err.code === 'PANE_TARGET_CHANGED' || err.code === 'PANE_NOT_FOUND')
          ? translate(get().locale, 'board.delivery.recipientChanged') : getErrorMessage(err),
        tone: 'error',
      });
      return null;
    }
  },
});
