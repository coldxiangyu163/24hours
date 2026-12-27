import { ADAPTER_MODELS_FALLBACK_TTL_MS, ADAPTER_MODELS_TTL_MS, SQUAD_TEMPLATES } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { translate } from '../../i18n/translate';
import {
  STORAGE_KEYS,
  readStorage,
  reorderWorkspaceList,
  resolveWorkspaceOrderTargetKey,
  saveWorkspaceOrder,
  savedCompanionDrawer,
} from '../storagePrefs';
import {
  applyWorkspaceConfig,
  applyWorkspaceSnapshot,
  finishWorkspaceSnapshot,
  beginWorkspaceSelection,
  canRefreshWorkspace,
  chooseWorkspaceConfig,
  clearWorkspaceView,
  commitWorkspaceEdit,
  displayedWorkspaceId,
  getErrorMessage,
  isDesktopMachineDisconnected,
  loadWorkspaceList,
  recordWorkspaceDeletion,
  recordWorkspaceMutation,
  removeWorkspace,
  selectWorkspaceIfEmpty,
  setWorkspaceTarget,
  settleSelectionWaiters,
  syncState,
  waitForSelectionCommitted,
  workspaceDeletedAfter,
  workspacePaneSelection,
  workspaceSnapshotVersion,
} from '../syncRuntime';
import type { AdapterModelsState, AppSliceCreator, AppState } from '../types';

export type WorkspacesSlice = Pick<
  AppState,
  | 'adapters'
  | 'adaptersLoading'
  | 'adaptersError'
  | 'adapterModels'
  | 'templates'
  | 'loadingWorkspaces'
  | 'workspaceListError'
  | 'loadingSnapshot'
  | 'workspaces'
  | 'workspaceSummaries'
  | 'warmWorkspaceIds'
  | 'warmWorkspaceSnapshots'
  | 'activeWorkspaceId'
  | 'activeWorkspace'
  | 'fetchAdapters'
  | 'fetchAdapterModels'
  | 'fetchWorkspaces'
  | 'refreshWorkspaceSummaries'
  | 'selectWorkspace'
  | 'refreshActiveWorkspace'
  | 'navigateToWorkspace'
  | 'reorderWorkspaces'
  | 'moveWorkspaceOrder'
  | 'inspectRepo'
  | 'trustRepoConfig'
  | 'createWorkspace'
  | 'applyTeamDraft'
  | 'updateWorkspace'
  | 'renameWorkspace'
  | 'deleteWorkspace'
>;

export const createWorkspacesSlice: AppSliceCreator<WorkspacesSlice> = (set, get) => ({
  adapters: [],
  adaptersLoading: false,
  adaptersError: null,
  adapterModels: new Map(),
  templates: [...SQUAD_TEMPLATES],
  loadingWorkspaces: true,
  workspaceListError: null,
  loadingSnapshot: false,
  workspaces: [],
  workspaceSummaries: {},
  warmWorkspaceIds: [],
  warmWorkspaceSnapshots: {},
  activeWorkspaceId: readStorage(STORAGE_KEYS.activeWorkspaceId),
  activeWorkspace: null,

  fetchAdapters: async (refresh = false) => {
    const state = get();
    if (!state.daemonUrl.trim() || isDesktopMachineDisconnected(state)) {
      set({ adapters: [], adaptersLoading: false, adaptersError: null });
      return;
    }
    const targetSeq = syncState.workspaceTargetSeq;
    set({ adaptersLoading: true });
    try {
      const { adapters, templates } = await apiClient.getAdapters(refresh);
      if (targetSeq !== syncState.workspaceTargetSeq) return;
      set({
        adapters,
        adaptersError: null,
        templates: templates.length > 0 ? templates : [...SQUAD_TEMPLATES],
        adaptersLoading: false,
      });
      if (refresh) {
        const count = adapters.filter((a) => a.detected).length;
        const locale = get().locale;
        get().pushToast({
          title: translate(locale, 'toast.adapters.scanComplete'),
          description: translate(locale, 'toast.adapters.scanCompleteDesc', {
            count,
            total: adapters.length,
          }),
          tone: 'info',
        });
      }
    } catch (err) {
      if (targetSeq !== syncState.workspaceTargetSeq) return;
      set({ adaptersLoading: false, adaptersError: getErrorMessage(err) });
      if (refresh) {
        get().pushToast({
          title: translate(get().locale, 'toast.adapters.scanFailed'),
          description: getErrorMessage(err),
          tone: 'error',
        });
      }
    }
  },

  fetchAdapterModels: (adapterId, refresh = false) => {
    if (!adapterId || adapterId === 'shell') return Promise.resolve();
    const pending = syncState.pendingModelRequests.get(adapterId);
    if (pending && (!refresh || pending.refresh)) return pending.promise;
    const previous = get().adapterModels.get(adapterId);
    if (!refresh && (previous?.expiresAt ?? 0) > Date.now()) return Promise.resolve();

    const update = (entry: AdapterModelsState) =>
      set((state) => ({ adapterModels: new Map(state.adapterModels).set(adapterId, entry) }));
    const request = apiClient
      .getAdapterModels(adapterId, refresh)
      .then(
        (result): AdapterModelsState => ({
          result,
          loading: false,
          expiresAt: Math.min(Date.now(), Date.parse(result.checkedAt)) +
            (result.source === 'fallback' ? ADAPTER_MODELS_FALLBACK_TTL_MS : ADAPTER_MODELS_TTL_MS),
        }),
        (err): AdapterModelsState => ({
          result: previous?.result,
          loading: false,
          error: getErrorMessage(err),
        }),
      )
      .then((entry) => {
        // A daemon or credential switch invalidates even an outstanding request for the same adapter.
        if (syncState.pendingModelRequests.get(adapterId)?.promise !== request) return;
        syncState.pendingModelRequests.delete(adapterId);
        update(entry);
      });
    syncState.pendingModelRequests.set(adapterId, { promise: request, refresh });
    update({ ...previous, loading: true, refreshing: refresh, error: undefined });
    return request;
  },

  fetchWorkspaces: () => loadWorkspaceList('startup'),

  refreshWorkspaceSummaries: () => loadWorkspaceList(),

  selectWorkspace: async (workspaceId, options) => {
    const current = get();
    if (
      !options?.skipDraftGuard &&
      workspaceId !== current.activeWorkspaceId &&
      current.activeView === 'settings' &&
      current.settingsGuardrailsDirty
    ) {
      set({
        pendingSettingsNavigation: () => {
          void get().selectWorkspace(workspaceId, { skipDraftGuard: true });
        },
      });
      return;
    }
    const sel = beginWorkspaceSelection();
    const reqSeq = ++syncState.snapshotRequestSeq;
    setWorkspaceTarget(workspaceId);
    if (!workspaceId) {
      set(clearWorkspaceView);
      return;
    }

    // Keep the displayed workspace's navigation until a complete snapshot replaces it.
    set({ activeWorkspaceId: workspaceId, loadingSnapshot: true });

    const version = workspaceSnapshotVersion(get(), workspaceId);
    try {
      const snap = await apiClient.getWorkspaceSnapshot(workspaceId, version.controller.signal);
      if (
        sel === syncState.selectionSeq &&
        version.listed &&
        !get().workspaces.some((workspace) => workspace.id === workspaceId)
      ) {
        await removeWorkspace(workspaceId);
        return;
      }
      set((state) => applyWorkspaceSnapshot(state, workspaceId, sel, reqSeq, snap, version));
    } catch (err) {
      const state = get();
      if (
        sel !== syncState.selectionSeq ||
        syncState.committedSeqForSelection !== 0 ||
        state.activeWorkspaceId !== workspaceId
      ) {
        return;
      }
      const displayed = state.workspaces.find((workspace) => workspace.id === state.activeWorkspace?.id);
      const fallbackId =
        displayed?.id ?? state.workspaces.find((workspace) => workspace.id !== workspaceId)?.id ?? null;
      const rolledBack = fallbackId !== workspaceId;
      const settledSel = rolledBack ? beginWorkspaceSelection() : sel;
      if (rolledBack) setWorkspaceTarget(fallbackId);
      set({
        ...(displayed
          ? workspacePaneSelection(state, state.activeWorkspace, false)
          : clearWorkspaceView(state)),
        activeWorkspaceId: fallbackId,
        loadingSnapshot: Boolean(fallbackId && !displayed),
        ...(rolledBack
          ? savedCompanionDrawer(fallbackId)
          : {
              changesDrawerOpen: state.changesDrawerOpen,
              companionDrawerTab: state.companionDrawerTab,
            }),
      });
      // A subscriber can start another selection while the failure is being published.
      if (settledSel !== syncState.selectionSeq) return;
      if (rolledBack && fallbackId) {
        void get()
          .refreshActiveWorkspace()
          .then(() => {
            if (!displayed && settledSel === syncState.selectionSeq && get().loadingSnapshot) {
              void get().selectWorkspace(null, { skipDraftGuard: true });
            }
          });
      }
      get().pushToast({
        title: translate(get().locale, 'toast.workspace.loadFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
    } finally {
      finishWorkspaceSnapshot(version);
      settleSelectionWaiters(sel);
    }
  },

  refreshActiveWorkspace: async () => {
    const wid = get().activeWorkspaceId;
    const sel = syncState.selectionSeq;
    const reqSeq = ++syncState.snapshotRequestSeq;
    if (!wid) return;
    const version = workspaceSnapshotVersion(get(), wid);
    try {
      const snap = await apiClient.getWorkspaceSnapshot(wid, version.controller.signal);
      set((state) => applyWorkspaceSnapshot(state, wid, sel, reqSeq, snap, version));
    } catch {
      // A failed background request leaves any in-flight selection responsible for loading.
    } finally {
      finishWorkspaceSnapshot(version);
    }
  },

  navigateToWorkspace: async (workspaceId, navigate) => {
    const state = get();
    if (state.activeView === 'settings' && state.settingsGuardrailsDirty) {
      set({
        pendingSettingsNavigation: () => {
          void get().navigateToWorkspace(workspaceId, navigate);
        },
      });
      return;
    }
    const selection =
      workspaceId && (state.activeWorkspaceId !== workspaceId || state.activeWorkspace?.id !== workspaceId)
        ? state.selectWorkspace(workspaceId, { skipDraftGuard: true })
        : null;
    const expectedSel = syncState.selectionSeq;
    const expectedNav = ++syncState.navigationSeq;
    if (selection) {
      await Promise.race([selection, waitForSelectionCommitted(expectedSel)]);
      const current = get();
      if (
        expectedNav !== syncState.navigationSeq ||
        expectedSel !== syncState.selectionSeq ||
        current.activeWorkspaceId !== workspaceId ||
        current.activeWorkspace?.id !== workspaceId
      ) {
        return;
      }
    }
    navigate();
  },

  reorderWorkspaces: (fromId, toId, edge) => {
    if (!fromId || !toId || fromId === toId) return;
    set((state) => {
      const next = reorderWorkspaceList(state.workspaces, fromId, toId, edge);
      if (next === state.workspaces) return state;
      saveWorkspaceOrder(
        resolveWorkspaceOrderTargetKey(state),
        next.map((item) => item.id),
      );
      return { workspaces: next };
    });
  },

  moveWorkspaceOrder: (workspaceId, direction) => {
    if (!workspaceId) return;
    set((state) => {
      const index = state.workspaces.findIndex((item) => item.id === workspaceId);
      if (index < 0) return state;
      const targetIndex = direction === 'up' ? index - 1 : index + 1;
      if (targetIndex < 0 || targetIndex >= state.workspaces.length) return state;
      const next = state.workspaces.slice();
      const [moved] = next.splice(index, 1);
      next.splice(targetIndex, 0, moved!);
      saveWorkspaceOrder(
        resolveWorkspaceOrderTargetKey(state),
        next.map((item) => item.id),
      );
      return { workspaces: next };
    });
  },

  inspectRepo: async (repoPath) => {
    return apiClient.inspectRepo(repoPath);
  },

  trustRepoConfig: async (workspaceId, trust, repoConfigRevision) => {
    const seqBefore = ++syncState.workspaceEventSeq;
    try {
      const workspace = await apiClient.trustRepoConfig(workspaceId, trust, repoConfigRevision);
      if (!commitWorkspaceEdit(workspace, seqBefore) || seqBefore < syncState.workspaceTargetSeq) {
        return null;
      }
      if (canRefreshWorkspace(get(), workspaceId)) {
        await get().refreshActiveWorkspace();
      }
      if (seqBefore < syncState.workspaceTargetSeq) return null;
      const locale = get().locale;
      get().pushToast(
        trust
          ? {
              title: translate(locale, 'toast.workspace.trustAppliedTitle'),
              description: translate(locale, 'toast.workspace.trustAppliedDesc'),
              tone: 'success',
            }
          : {
              title: translate(locale, 'toast.workspace.trustUntrustedTitle'),
              description: translate(locale, 'toast.workspace.trustUntrustedDesc'),
              tone: 'info',
            },
      );
      return workspace;
    } catch (err) {
      if (seqBefore < syncState.workspaceTargetSeq) return null;
      // The review dialog provides an inline conflict and a read-only reload.
      if (repoConfigRevision !== undefined) throw err;
      get().pushToast({
        title: translate(get().locale, 'toast.workspace.trustFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      return null;
    }
  },

  createWorkspace: async (payload) => {
    const createStartSeq = ++syncState.workspaceEventSeq;
    syncState.pendingLocalCreateCount++;
    try {
      const workspace = await apiClient.createWorkspace(payload);
      if (createStartSeq < syncState.workspaceTargetSeq) return workspace;
      if (workspaceDeletedAfter(workspace.id, createStartSeq)) {
        set({ newWorkspaceModalOpen: false });
        return workspace;
      }

      const state = get();
      const current = state.workspaces.find((item) => item.id === workspace.id);
      const chosen = chooseWorkspaceConfig(current, workspace, createStartSeq);
      if (chosen !== current) {
        syncState.workspaceDeletedSeq.delete(workspace.id);
        recordWorkspaceMutation(workspace.id);
      }
      set({
        ...(chosen === current ? {} : applyWorkspaceConfig(state, chosen)),
        newWorkspaceModalOpen: false,
        workspaceSetupPath: '',
      });
      if (get().activeWorkspaceId !== workspace.id) await get().selectWorkspace(workspace.id);
      if (
        createStartSeq < syncState.workspaceTargetSeq ||
        workspaceDeletedAfter(workspace.id, createStartSeq)
      ) {
        return workspace;
      }
      const locale = get().locale;
      get().pushToast({
        title: translate(locale, 'toast.workspace.createdTitle', { name: workspace.name }),
        description: translate(
          locale,
          workspace.panes.length === 1
            ? 'toast.workspace.panesConfiguredSingle'
            : 'toast.workspace.panesConfiguredPlural',
          { count: workspace.panes.length },
        ),
        tone: 'success',
      });
      return workspace;
    } finally {
      if (createStartSeq >= syncState.workspaceTargetSeq) {
        syncState.pendingLocalCreateCount--;
        void selectWorkspaceIfEmpty();
      }
    }
  },

  applyTeamDraft: async (payload) => {
    const response = await apiClient.applyTeamDraft(payload);
    const workspace = response.workspace;
    if (payload.draft.mode === 'create') {
      const state = get();
      const current = state.workspaces.find((item) => item.id === workspace.id);
      const chosen = chooseWorkspaceConfig(current, workspace, syncState.workspaceEventSeq);
      if (chosen !== current) {
        syncState.workspaceDeletedSeq.delete(workspace.id);
        recordWorkspaceMutation(workspace.id);
      }
      set({
        ...(chosen === current ? {} : applyWorkspaceConfig(state, chosen)),
        newWorkspaceModalOpen: false,
        workspaceSetupPath: '',
        teamDraftModalMode: null,
      });
      if (get().activeWorkspaceId !== workspace.id) await get().selectWorkspace(workspace.id);
    } else {
      const seqBefore = ++syncState.workspaceEventSeq;
      commitWorkspaceEdit(workspace, seqBefore);
      set({ teamDraftModalMode: null });
      if (get().activeWorkspaceId === workspace.id) {
        await get().refreshActiveWorkspace();
      }
    }
    get().pushToast({
      title: translate(
        get().locale,
        response.alreadyApplied ? 'teamDraft.alreadyAppliedToast' : 'teamDraft.appliedToast',
      ),
      tone: 'success',
    });
    return response;
  },

  updateWorkspace: async (payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    const seqBefore = ++syncState.workspaceEventSeq;
    try {
      const { workspace } = await apiClient.updateWorkspace(wid, payload);
      if (!commitWorkspaceEdit(workspace, seqBefore) || seqBefore < syncState.workspaceTargetSeq) {
        return;
      }
      get().pushToast({
        title: translate(get().locale, 'toast.workspace.savedTitle'),
        tone: 'success',
      });
    } catch (err) {
      if (seqBefore < syncState.workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.workspace.updateFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  renameWorkspace: async (workspaceId, name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const seqBefore = ++syncState.workspaceEventSeq;
    try {
      const { workspace } = await apiClient.updateWorkspace(workspaceId, { name: trimmed });
      if (!commitWorkspaceEdit(workspace, seqBefore) || seqBefore < syncState.workspaceTargetSeq) {
        return;
      }
      get().pushToast({
        title: translate(get().locale, 'toast.workspace.renamedTitle', { name: workspace.name }),
        tone: 'success',
      });
    } catch (err) {
      if (seqBefore < syncState.workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.workspace.renameFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  deleteWorkspace: async (workspaceId) => {
    const seqBefore = ++syncState.workspaceEventSeq;
    try {
      await apiClient.deleteWorkspace(workspaceId);
      if (seqBefore < syncState.workspaceTargetSeq) return;
      recordWorkspaceDeletion(workspaceId);
      await removeWorkspace(workspaceId);
      if (seqBefore < syncState.workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.workspace.deletedTitle'),
        tone: 'info',
      });
    } catch (err) {
      if (seqBefore < syncState.workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.workspace.deleteFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },
});
