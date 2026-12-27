import { SQUAD_TEMPLATES, type ListWorkspacesResponse } from '@24hours/shared';
import { apiClient, DaemonApiClient } from '../../api/client';
import { wsClient } from '../../api/ws';
import { clearWindowDrafts } from '../windowDrafts';
import { translate } from '../../i18n/translate';
import type { DaemonBridgeInfo } from '../../vite-env';
import {
  DEFAULT_LOCAL_MACHINE,
  LOCAL_MACHINE_ID,
  formatMachineErrorGuidance,
  getMachineDisplayName,
  hasDesktopMachinesBridge,
  resolveEffectiveActiveMachine,
} from '../../utils/machines';
import {
  STORAGE_KEYS,
  isDefaultLocalDaemonUrl,
  isHostedWebOrigin,
  resolveDesktopDaemonTarget,
  saveWorkspaceOrder,
  writeStorage,
} from '../storagePrefs';
import {
  clearWarmWorkspaces,
  clearWorkspaceDisplay,
  getErrorMessage,
  isDesktopMachineDisconnected,
  loadWorkspaceList,
  resetWorkspaceSync,
  syncState,
  workspaceConnectionError,
} from '../syncRuntime';
import type { AppSliceCreator, AppState } from '../types';

export interface InitialConnection {
  daemonUrl: string;
  authToken: string;
}

export type MachinesSlice = Pick<
  AppState,
  | 'daemonUrl'
  | 'authToken'
  | 'daemonInfo'
  | 'machines'
  | 'activeMachineId'
  | 'machineRuntime'
  | 'sshCandidates'
  | 'sshAvailable'
  | 'sshDiscoveryLoading'
  | 'sshConfigPath'
  | 'machineSwitching'
  | 'health'
  | 'webAuthSession'
  | 'webSessionExit'
  | 'setDaemonInfo'
  | 'setDaemonTarget'
  | 'syncMachines'
  | 'discoverSshHosts'
  | 'selectMachine'
  | 'saveMachine'
  | 'removeMachine'
  | 'reconnectMachine'
  | 'handleMachineStateChange'
  | 'fetchAuthSession'
  | 'handleSessionExpired'
  | 'logoutWebSession'
  | 'fetchHealth'
>;

// Repository paths and unsubmitted trust decisions are specific to a host.
const clearRepositorySetup = { workspaceSetupPath: '', newWorkspaceModalOpen: false, teamDraftModalMode: null };

export function createMachinesSlice(
  initial: InitialConnection,
): AppSliceCreator<MachinesSlice> {
  return (set, get) => ({
    daemonUrl: initial.daemonUrl,
    authToken: initial.authToken,
    daemonInfo: null,
    machines: [DEFAULT_LOCAL_MACHINE],
    activeMachineId: LOCAL_MACHINE_ID,
    machineRuntime: {
      machineId: LOCAL_MACHINE_ID,
      status: 'disconnected',
      reconnectAttempt: 0,
    },
    sshCandidates: [],
    sshAvailable: true,
    sshDiscoveryLoading: false,
    sshConfigPath: '',
    machineSwitching: false,
    health: null,
    webAuthSession: null,
    webSessionExit: null,

    setDaemonInfo: (daemonInfo) => set({ daemonInfo }),

    setDaemonTarget: async (rawUrl, rawToken = '', options) => {
      const daemonUrl = rawUrl.trim().replace(/\/+$/, '');
      const authToken = rawToken.trim();
      if (!daemonUrl) return;
      const attempt = ++syncState.daemonConnectionAttempt;
      const changed = get().daemonUrl !== daemonUrl || get().authToken !== authToken;
      const listVersion = syncState.workspaceListRequestSeq;
      const probeStart = ++syncState.workspaceEventSeq;
      let verifiedList: ListWorkspacesResponse | undefined;
      let switchedDaemonInfo: DaemonBridgeInfo | null | undefined;
      if (options?.persistToDesktop !== false) {
        const target = resolveDesktopDaemonTarget(daemonUrl, authToken);
        const nativeSwitch =
          typeof window !== 'undefined' ? window.twentyFourHours?.setDaemonTarget : undefined;
        const client = new DaemonApiClient(daemonUrl, authToken);
        const normalizeBridgeInfo = (
          res: DaemonBridgeInfo | { ok: boolean } | undefined,
        ): DaemonBridgeInfo | null =>
          res &&
          typeof res === 'object' &&
          ('mode' in res || 'embedded' in res || 'url' in res || 'daemonUrl' in res)
            ? (res as DaemonBridgeInfo)
            : null;
        try {
          let startedLocally = false;
          try {
            verifiedList = await client.listWorkspaces();
          } catch (err) {
            if (attempt !== syncState.daemonConnectionAttempt) return;
            // Only Electron can start an unavailable default local server. An auth error needs a corrected token.
            if (!(err instanceof TypeError) || target.mode !== 'local' || !nativeSwitch) throw err;
            switchedDaemonInfo = normalizeBridgeInfo(await nativeSwitch(target));
            if (attempt !== syncState.daemonConnectionAttempt) return;
            startedLocally = true;
            verifiedList = await client.listWorkspaces();
          }
          if (attempt !== syncState.daemonConnectionAttempt) return;
          const sameLocalSession =
            target.mode === 'local' &&
            isDefaultLocalDaemonUrl(get().daemonUrl) &&
            get().authToken === authToken;
          if (changed && nativeSwitch && !startedLocally && !sameLocalSession) {
            switchedDaemonInfo = normalizeBridgeInfo(await nativeSwitch(target));
          }
        } catch (err) {
          if (attempt !== syncState.daemonConnectionAttempt) return;
          throw new Error(translate(get().locale, workspaceConnectionError(err)));
        }
        if (attempt !== syncState.daemonConnectionAttempt) return;
      }

      writeStorage(STORAGE_KEYS.daemonUrl, daemonUrl);
      writeStorage(STORAGE_KEYS.authToken, authToken);
      apiClient.setConfig(daemonUrl, authToken);
      if (changed) {
        syncState.pendingModelRequests.clear();
        wsClient.disconnect();
        resetWorkspaceSync();
        set((state) => ({
          ...clearWorkspaceDisplay(state),
          ...clearRepositorySetup,
          ...clearWarmWorkspaces(),
          daemonUrl,
          authToken,
          ...(switchedDaemonInfo !== undefined ? { daemonInfo: switchedDaemonInfo } : {}),
          health: null,
          adapters: [],
          adaptersError: null,
          templates: [...SQUAD_TEMPLATES],
          adapterModels: new Map(),
          _wsNeedsResync: false,
          loadingWorkspaces: true,
          workspaceListError: null,
          loadingSnapshot: false,
          workspaces: [],
          workspaceSummaries: {},
          paneStatusSince: {},
          webhooks: [],
          webhooksLoading: false,
        }));
      } else if (switchedDaemonInfo !== undefined) {
        set({ daemonInfo: switchedDaemonInfo });
      }
      wsClient.connect(daemonUrl, authToken);
      const workspaces =
        verifiedList && (changed || listVersion === syncState.workspaceListRequestSeq)
          ? loadWorkspaceList('startup', verifiedList, changed ? undefined : probeStart)
          : get().fetchWorkspaces();
      await Promise.all([workspaces, get().fetchHealth(), get().fetchAdapters()]);
      if (attempt !== syncState.daemonConnectionAttempt) return;
      const error = get().workspaceListError;
      if (error && !options?.silent) throw new Error(translate(get().locale, error));

      if (attempt === syncState.daemonConnectionAttempt && !options?.silent) {
        get().pushToast({
          title: translate(get().locale, 'toast.daemon.targetUpdated'),
          description: daemonUrl,
          tone: 'success',
        });
      }
    },

    syncMachines: async () => {
      const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
      if (!hasDesktopMachinesBridge(bridge) || !bridge?.listMachines) return;

      const seq = syncState.machineSwitchSeq;
      try {
        const [listRes, infoRes] = await Promise.all([
          bridge.listMachines(),
          bridge.getDaemonInfo ? bridge.getDaemonInfo().catch(() => null) : Promise.resolve(null),
        ]);
        if (seq !== syncState.machineSwitchSeq) return;

        const machines =
          listRes.machines && listRes.machines.length > 0
            ? listRes.machines
            : [DEFAULT_LOCAL_MACHINE];
        const activeMachineId = listRes.activeMachineId || LOCAL_MACHINE_ID;
        const activeMachine = machines.find((m) => m.id === activeMachineId);
        const runtime = listRes.runtime ?? {
          machineId: activeMachineId,
          status: 'disconnected' as const,
          reconnectAttempt: 0,
        };

        const nextDaemonInfo: DaemonBridgeInfo | null =
          infoRes ??
          (activeMachine
            ? {
                mode: activeMachine.kind === 'local' ? 'embedded' : 'remote',
                embedded: activeMachine.kind === 'local',
                url: runtime.resolvedUrl ?? '',
                daemonUrl: runtime.resolvedUrl ?? '',
                connected: runtime.status === 'connected',
                ...(runtime.errorMessage ? { error: runtime.errorMessage } : {}),
              }
            : null);

        const nextUrl = (
          nextDaemonInfo?.daemonUrl ||
          nextDaemonInfo?.url ||
          runtime.resolvedUrl ||
          ''
        )
          .trim()
          .replace(/\/+$/, '');
        const nextToken = (nextDaemonInfo?.authToken ?? '').trim();
        const canConnect = Boolean(nextUrl) && runtime.status === 'connected';

        const prev = get();
        const machineChanged = prev.activeMachineId !== activeMachineId;
        const endpointChanged = nextUrl !== prev.daemonUrl || nextToken !== prev.authToken;

        apiClient.setConfig(canConnect ? nextUrl : '', canConnect ? nextToken : '');
        if (machineChanged || endpointChanged || (!canConnect && prev.machineRuntime.status === 'connected')) {
          syncState.pendingModelRequests.clear();
          wsClient.disconnect();
          resetWorkspaceSync();
          set((state) => ({
            ...(machineChanged ? clearWorkspaceDisplay(state) : {}),
            ...(machineChanged || endpointChanged ? clearRepositorySetup : {}),
            ...clearWarmWorkspaces(),
            machines,
            activeMachineId,
            machineRuntime: runtime,
            daemonInfo: nextDaemonInfo,
            daemonUrl: nextUrl,
            authToken: nextToken,
            machineSwitching: false,
            health: null,
            patrolStats24h: undefined,
            adapters: machineChanged ? [] : state.adapters,
            adaptersError: null,
            templates: machineChanged ? [...SQUAD_TEMPLATES] : state.templates,
            adapterModels: new Map(),
            _wsNeedsResync: false,
            loadingWorkspaces: canConnect,
            workspaceListError: null,
            ...(machineChanged
              ? {
                  loadingSnapshot: false,
                  workspaces: [],
                  workspaceSummaries: {},
                  paneStatusSince: {},
                  unseenCompletedPaneIds: [],
                  activeWorkspaceId: null,
                  webhooks: [],
                  webhooksLoading: false,
                }
              : {}),
          }));
        } else {
          set({
            machines,
            activeMachineId,
            machineRuntime: runtime,
            daemonInfo: nextDaemonInfo,
            machineSwitching: false,
            ...(canConnect
              ? {}
              : { loadingWorkspaces: false, health: null, patrolStats24h: undefined, ...clearWarmWorkspaces() }),
          });
        }

        if (canConnect) {
          wsClient.connect(nextUrl, nextToken);
          await Promise.all([get().fetchWorkspaces(), get().fetchHealth(), get().fetchAdapters()]);
        } else {
          wsClient.disconnect();
        }
      } catch {
        // ignore IPC errors during startup sync
      }
    },

    discoverSshHosts: async () => {
      const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
      if (!bridge?.discoverSshHosts) {
        set({
          sshCandidates: [],
          sshAvailable: false,
          sshDiscoveryLoading: false,
          sshConfigPath: '',
        });
        return null;
      }
      set({ sshDiscoveryLoading: true });
      try {
        const result = await bridge.discoverSshHosts();
        set({
          sshCandidates: Array.isArray(result.candidates) ? result.candidates : [],
          sshAvailable: Boolean(result.sshAvailable),
          sshConfigPath: result.configPath ?? '',
          sshDiscoveryLoading: false,
        });
        return result;
      } catch {
        set({ sshDiscoveryLoading: false });
        return null;
      }
    },

    selectMachine: async (machineId, options) => {
      const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
      if (!bridge?.selectMachine) return null;

      const seq = ++syncState.machineSwitchSeq;
      ++syncState.daemonConnectionAttempt;
      const prev = get();
      const switchingDifferentMachine =
        prev.activeMachineId !== machineId || Boolean(prev.machineRuntime.envOverride);
      syncState.pendingMachineSwitchTargetId = machineId;

      if (switchingDifferentMachine) {
        syncState.pendingModelRequests.clear();
        wsClient.disconnect();
        resetWorkspaceSync();
        apiClient.setConfig('', '');
        set((state) => ({
          ...clearWorkspaceDisplay(state),
          ...clearRepositorySetup,
          ...clearWarmWorkspaces(),
          activeMachineId: machineId,
          machineSwitching: true,
          machineRuntime: {
            machineId,
            status: 'connecting',
            reconnectAttempt: 0,
          },
          daemonUrl: '',
          authToken: '',
          daemonInfo: null,
          health: null,
          adapters: [],
          adaptersLoading: false,
          adaptersError: null,
          templates: [...SQUAD_TEMPLATES],
          adapterModels: new Map(),
          _wsNeedsResync: false,
          loadingWorkspaces: true,
          workspaceListError: null,
          loadingSnapshot: false,
          workspaces: [],
          workspaceSummaries: {},
          paneStatusSince: {},
          unseenCompletedPaneIds: [],
          activeWorkspaceId: null,
          webhooks: [],
          webhooksLoading: false,
        }));
      } else {
        set({
          machineSwitching: true,
          machineRuntime: {
            machineId,
            status: 'connecting',
            reconnectAttempt: 0,
          },
        });
      }

      try {
        const res = await bridge.selectMachine(machineId);
        if (seq !== syncState.machineSwitchSeq) return null;

        const nextDaemonInfo = res.daemonInfo ?? null;
        const nextUrl = (
          nextDaemonInfo?.daemonUrl ||
          nextDaemonInfo?.url ||
          res.runtime.resolvedUrl ||
          ''
        )
          .trim()
          .replace(/\/+$/, '');
        const nextToken = (nextDaemonInfo?.authToken ?? '').trim();
        const canConnect = Boolean(nextUrl) && res.runtime.status === 'connected';
        const current = get();
        const endpointChanged = nextUrl !== current.daemonUrl || nextToken !== current.authToken;

        if (!switchingDifferentMachine && (endpointChanged || !canConnect)) {
          syncState.pendingModelRequests.clear();
          wsClient.disconnect();
          resetWorkspaceSync();
        }

        apiClient.setConfig(canConnect ? nextUrl : '', canConnect ? nextToken : '');
        set({
          activeMachineId: res.activeMachineId,
          machineRuntime: res.runtime,
          daemonInfo: nextDaemonInfo,
          daemonUrl: nextUrl,
          authToken: nextToken,
          machineSwitching: false,
          ...(!switchingDifferentMachine && (endpointChanged || !canConnect)
            ? { ...clearWarmWorkspaces(), health: null, patrolStats24h: undefined }
            : {}),
          ...(canConnect ? {} : { loadingWorkspaces: false }),
        });

        // Release IPC switch lock before async HTTP fetches so an SSH port-change push
        // arriving during initial workspace hydration can immediately rebind and recover.
        if (seq === syncState.machineSwitchSeq) {
          syncState.pendingMachineSwitchTargetId = null;
        }

        if (canConnect) {
          wsClient.connect(nextUrl, nextToken);
          await Promise.all([
            loadWorkspaceList(
              switchingDifferentMachine || get().workspaces.length === 0 ? 'startup' : 'reconnect',
            ),
            get().fetchHealth(),
            get().fetchAdapters(),
          ]);
          if (seq !== syncState.machineSwitchSeq) return null;

          if (!options?.silent) {
            const state = get();
            const target = state.machines.find((m) => m.id === res.activeMachineId);
            const displayName = getMachineDisplayName(
              target,
              (k, p) => translate(state.locale, k, p),
              true,
            );
            state.pushToast({
              title: translate(state.locale, 'machines.toast.switched', { name: displayName }),
              tone: 'success',
              dedupKey: `machine-switch:${res.activeMachineId}`,
            });
          }
        } else {
          wsClient.disconnect();
          if (!options?.silent && res.runtime.status === 'error') {
            const locale = get().locale;
            const guidance = formatMachineErrorGuidance(
              (k, p) => translate(locale, k, p),
              res.runtime.errorCode,
              res.runtime.errorMessage,
            );
            get().pushToast({
              title: guidance.title,
              description: guidance.detail,
              tone: 'error',
              dedupKey: `machine-error:${res.activeMachineId}`,
            });
          }
        }

        return res;
      } catch (err) {
        if (seq !== syncState.machineSwitchSeq) return null;
        const errorMessage = getErrorMessage(err);
        set({
          machineSwitching: false,
          loadingWorkspaces: false,
          machineRuntime: {
            machineId,
            status: 'error',
            errorCode: 'unknown',
            errorMessage,
            reconnectAttempt: 0,
          },
        });
        if (!options?.silent) {
          get().pushToast({
            title: translate(get().locale, 'machines.error.unknown'),
            description: errorMessage,
            tone: 'error',
          });
        }
        return null;
      } finally {
        if (seq === syncState.machineSwitchSeq) {
          syncState.pendingMachineSwitchTargetId = null;
        }
      }
    },

    saveMachine: async (input, options) => {
      const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
      if (!bridge?.saveMachine) return null;

      const isUpdate = Boolean(input.id);
      const editingActive = Boolean(!get().machineRuntime.envOverride && input.id && input.id === get().activeMachineId);
      const startSeq = editingActive ? ++syncState.machineSwitchSeq : syncState.machineSwitchSeq;
      if (editingActive && input.id) {
        ++syncState.daemonConnectionAttempt;
        syncState.pendingMachineSwitchTargetId = input.id;
      }

      try {
        const res = await bridge.saveMachine(input);
        const machines =
          res.machines && res.machines.length > 0 ? res.machines : get().machines;

        // If another machine switch superseded this save while in flight, keep the saved
        // profile list up to date without clobbering the newer active machine state.
        if (startSeq !== syncState.machineSwitchSeq) {
          set({ machines });
          return {
            machine: res.machine,
            runtime: get().machineRuntime,
            connected: false,
            connectionAttempted: false,
          };
        }

        if (editingActive) {
          syncState.pendingMachineSwitchTargetId = null;
        }

        if (res.daemonInfo) {
          const seq = ++syncState.machineSwitchSeq;
          ++syncState.daemonConnectionAttempt;
          const prev = get();
          const nextUrl = (
            res.daemonInfo.daemonUrl ||
            res.daemonInfo.url ||
            res.runtime.resolvedUrl ||
            ''
          )
            .trim()
            .replace(/\/+$/, '');
          const nextToken = (res.daemonInfo.authToken ?? '').trim();
          const canConnect = Boolean(nextUrl) && res.runtime.status === 'connected';
          const endpointChanged = nextUrl !== prev.daemonUrl || nextToken !== prev.authToken;

          syncState.pendingModelRequests.clear();
          wsClient.disconnect();
          resetWorkspaceSync();
          apiClient.setConfig(canConnect ? nextUrl : '', canConnect ? nextToken : '');

          set((state) => ({
            ...(endpointChanged ? { ...clearWorkspaceDisplay(state), ...clearRepositorySetup } : {}),
            ...clearWarmWorkspaces(),
            machines,
            activeMachineId: res.activeMachineId,
            machineRuntime: res.runtime,
            daemonInfo: res.daemonInfo,
            daemonUrl: nextUrl,
            authToken: nextToken,
            machineSwitching: false,
            health: null,
            patrolStats24h: undefined,
            ...(endpointChanged
              ? {
                  adapters: [],
                  adaptersError: null,
                  templates: [...SQUAD_TEMPLATES],
                  adapterModels: new Map(),
                  _wsNeedsResync: false,
                  loadingWorkspaces: canConnect,
                  workspaceListError: null,
                  loadingSnapshot: false,
                  workspaces: [],
                  workspaceSummaries: {},
                  paneStatusSince: {},
                  unseenCompletedPaneIds: [],
                  activeWorkspaceId: null,
                  webhooks: [],
                  webhooksLoading: false,
                }
              : canConnect
                ? {}
                : { loadingWorkspaces: false }),
          }));

          if (canConnect) {
            wsClient.connect(nextUrl, nextToken);
            await Promise.all([
              loadWorkspaceList(
                endpointChanged || get().workspaces.length === 0 ? 'startup' : 'reconnect',
              ),
              get().fetchHealth(),
              get().fetchAdapters(),
            ]);
          } else {
            wsClient.disconnect();
          }
          if (seq !== syncState.machineSwitchSeq) return null;

          if (!options?.silent) {
            const locale = get().locale;
            if (canConnect) {
              get().pushToast({
                title: translate(locale, isUpdate ? 'machines.toast.updated' : 'machines.toast.saved', {
                  name: res.machine.name,
                }),
                tone: 'success',
              });
            } else if (res.runtime.status === 'error') {
              const guidance = formatMachineErrorGuidance(
                (k, p) => translate(locale, k, p),
                res.runtime.errorCode,
                res.runtime.errorMessage,
              );
              get().pushToast({
                title: guidance.title,
                description: guidance.detail,
                tone: 'error',
                dedupKey: `machine-error:${res.activeMachineId}`,
              });
            }
          }

          return {
            machine: res.machine,
            runtime: res.runtime,
            connected: canConnect,
            connectionAttempted: true,
          };
        }

        set({
          machines,
          activeMachineId: res.activeMachineId,
          machineRuntime: res.runtime,
        });

        if (
          options?.connect &&
          (res.runtime.envOverride || res.machine.id !== res.activeMachineId || res.runtime.status !== 'connected')
        ) {
          const selected = await get().selectMachine(res.machine.id, {
            silent: options?.silent ?? true,
          });
          const runtime = selected?.runtime ?? get().machineRuntime;
          const connected = runtime.status === 'connected';
          if (!options?.silent && connected) {
            const locale = get().locale;
            get().pushToast({
              title: translate(locale, 'machines.toast.switched', { name: res.machine.name }),
              tone: 'success',
              dedupKey: `machine-switch:${res.machine.id}`,
            });
          }
          return {
            machine: res.machine,
            runtime,
            connected,
            connectionAttempted: true,
          };
        }

        if (!options?.silent) {
          const locale = get().locale;
          get().pushToast({
            title: translate(locale, isUpdate ? 'machines.toast.updated' : 'machines.toast.saved', {
              name: res.machine.name,
            }),
            tone: 'success',
          });
        }

        return {
          machine: res.machine,
          runtime: res.runtime,
          connected: res.machine.id === res.activeMachineId && res.runtime.status === 'connected',
          connectionAttempted: false,
        };
      } finally {
        if (editingActive && startSeq === syncState.machineSwitchSeq) {
          syncState.pendingMachineSwitchTargetId = null;
        }
      }
    },

    removeMachine: async (machineId) => {
      const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
      if (!bridge?.removeMachine || machineId === LOCAL_MACHINE_ID) return false;

      const prev = get();
      const removedProfile = prev.machines.find((m) => m.id === machineId);
      const removingActive = !prev.machineRuntime.envOverride && prev.activeMachineId === machineId;
      const seq = removingActive ? ++syncState.machineSwitchSeq : syncState.machineSwitchSeq;
      if (removingActive) {
        ++syncState.daemonConnectionAttempt;
        syncState.pendingMachineSwitchTargetId = LOCAL_MACHINE_ID;
        set({ machineSwitching: true });
      }

      try {
        const res = await bridge.removeMachine(machineId);
        const machines =
          res.machines && res.machines.length > 0 ? res.machines : [DEFAULT_LOCAL_MACHINE];

        if (removingActive) {
          if (seq !== syncState.machineSwitchSeq) {
            set({ machines });
            return false;
          }

          const nextDaemonInfo = res.daemonInfo ?? null;
          const nextUrl = (
            nextDaemonInfo?.daemonUrl ||
            nextDaemonInfo?.url ||
            res.runtime.resolvedUrl ||
            ''
          )
            .trim()
            .replace(/\/+$/, '');
          const nextToken = (nextDaemonInfo?.authToken ?? '').trim();
          const canConnect = Boolean(nextUrl) && res.runtime.status === 'connected';

          syncState.pendingModelRequests.clear();
          wsClient.disconnect();
          resetWorkspaceSync();
          apiClient.setConfig(canConnect ? nextUrl : '', canConnect ? nextToken : '');

          set((state) => ({
            ...clearWorkspaceDisplay(state),
            ...clearRepositorySetup,
            ...clearWarmWorkspaces(),
            machines,
            activeMachineId: res.activeMachineId,
            machineRuntime: res.runtime,
            daemonInfo: nextDaemonInfo,
            daemonUrl: nextUrl,
            authToken: nextToken,
            machineSwitching: false,
            health: null,
            adapters: [],
            adaptersError: null,
            templates: [...SQUAD_TEMPLATES],
            adapterModels: new Map(),
            _wsNeedsResync: false,
            loadingWorkspaces: canConnect,
            workspaceListError: null,
            loadingSnapshot: false,
            workspaces: [],
            workspaceSummaries: {},
            paneStatusSince: {},
            unseenCompletedPaneIds: [],
            activeWorkspaceId: null,
            webhooks: [],
            webhooksLoading: false,
          }));

          if (seq === syncState.machineSwitchSeq) {
            syncState.pendingMachineSwitchTargetId = null;
          }

          if (canConnect) {
            wsClient.connect(nextUrl, nextToken);
            await Promise.all([get().fetchWorkspaces(), get().fetchHealth(), get().fetchAdapters()]);
          } else {
            wsClient.disconnect();
          }
        } else {
          // Removing an inactive machine: never clobber concurrent machine switches or runtime state.
          if (seq !== syncState.machineSwitchSeq || syncState.pendingMachineSwitchTargetId !== null) {
            set({ machines });
          } else {
            set({
              machines,
              activeMachineId: res.activeMachineId,
              machineRuntime: res.runtime,
            });
          }
        }

        if (machineId && machineId !== LOCAL_MACHINE_ID) {
          saveWorkspaceOrder(`machine:${machineId}`, []);
        }

        const locale = get().locale;
        get().pushToast({
          title: translate(locale, 'machines.toast.removed', {
            name: removedProfile?.name ?? machineId,
          }),
          tone: 'info',
        });
        return true;
      } catch (err) {
        if (removingActive && seq === syncState.machineSwitchSeq) {
          set({ machineSwitching: false });
        }
        get().pushToast({
          title: translate(get().locale, 'machines.error.unknown'),
          description: getErrorMessage(err),
          tone: 'error',
        });
        return false;
      } finally {
        if (removingActive && seq === syncState.machineSwitchSeq) {
          syncState.pendingMachineSwitchTargetId = null;
        }
      }
    },

    reconnectMachine: async (options) => {
      const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
      if (!bridge?.reconnectMachine) return null;

      const activeId = get().activeMachineId;
      const prevEnvOverride = get().machineRuntime.envOverride;
      const seq = ++syncState.machineSwitchSeq;
      ++syncState.daemonConnectionAttempt;
      syncState.pendingMachineSwitchTargetId = activeId;
      set({
        machineSwitching: true,
        machineRuntime: {
          machineId: activeId,
          status: 'connecting',
          reconnectAttempt: 0,
          ...(prevEnvOverride ? { envOverride: true } : {}),
        },
      });

      try {
        const res = await bridge.reconnectMachine();
        if (seq !== syncState.machineSwitchSeq) return null;

        const nextDaemonInfo = res.daemonInfo ?? null;
        const nextUrl = (
          nextDaemonInfo?.daemonUrl ||
          nextDaemonInfo?.url ||
          res.runtime.resolvedUrl ||
          ''
        )
          .trim()
          .replace(/\/+$/, '');
        const nextToken = (nextDaemonInfo?.authToken ?? '').trim();
        const canConnect = Boolean(nextUrl) && res.runtime.status === 'connected';
        const current = get();
        const endpointChanged = nextUrl !== current.daemonUrl || nextToken !== current.authToken;

        if (endpointChanged || !canConnect) {
          syncState.pendingModelRequests.clear();
          wsClient.disconnect();
          resetWorkspaceSync();
        }

        apiClient.setConfig(canConnect ? nextUrl : '', canConnect ? nextToken : '');
        set({
          activeMachineId: res.activeMachineId,
          machineRuntime: res.runtime,
          daemonInfo: nextDaemonInfo,
          daemonUrl: nextUrl,
          authToken: nextToken,
          machineSwitching: false,
          ...(endpointChanged || !canConnect
            ? { ...clearWarmWorkspaces(), health: null, patrolStats24h: undefined }
            : {}),
          ...(canConnect ? {} : { loadingWorkspaces: false }),
        });

        // Release IPC switch lock before awaiting HTTP refreshes so subsequent SSH port-change pushes recover cleanly.
        if (seq === syncState.machineSwitchSeq) {
          syncState.pendingMachineSwitchTargetId = null;
        }

        if (canConnect) {
          wsClient.connect(nextUrl, nextToken);
          await Promise.all([
            loadWorkspaceList(get().workspaces.length === 0 ? 'startup' : 'reconnect'),
            get().fetchHealth(),
            get().fetchAdapters(),
          ]);
          if (seq !== syncState.machineSwitchSeq) return null;

          if (!options?.silent) {
            const state = get();
            const target = resolveEffectiveActiveMachine({
              machines: state.machines,
              activeMachineId: res.activeMachineId,
              daemonInfo: state.daemonInfo,
              daemonUrl: state.daemonUrl,
              isDesktop: true,
              machineRuntime: res.runtime,
            });
            const displayName = getMachineDisplayName(
              target,
              (k, p) => translate(state.locale, k, p),
              true,
            );
            state.pushToast({
              title: translate(state.locale, 'machines.toast.reconnected', { name: displayName }),
              tone: 'success',
              dedupKey: `machine-reconnect:${res.activeMachineId}`,
            });
          }
        } else {
          wsClient.disconnect();
          if (!options?.silent && res.runtime.status === 'error') {
            const locale = get().locale;
            const guidance = formatMachineErrorGuidance(
              (k, p) => translate(locale, k, p),
              res.runtime.errorCode,
              res.runtime.errorMessage,
            );
            get().pushToast({
              title: guidance.title,
              description: guidance.detail,
              tone: 'error',
              dedupKey: `machine-error:${res.activeMachineId}`,
            });
          }
        }

        return res;
      } catch (err) {
        if (seq !== syncState.machineSwitchSeq) return null;
        const errorMessage = getErrorMessage(err);
        set({
          machineSwitching: false,
          machineRuntime: {
            machineId: activeId,
            status: 'error',
            errorCode: 'unknown',
            errorMessage,
            reconnectAttempt: 0,
          },
        });
        if (!options?.silent) {
          get().pushToast({
            title: translate(get().locale, 'machines.error.unknown'),
            description: errorMessage,
            tone: 'error',
          });
        }
        return null;
      } finally {
        if (seq === syncState.machineSwitchSeq) {
          syncState.pendingMachineSwitchTargetId = null;
        }
      }
    },

    handleMachineStateChange: (event) => {
      if (!event || !event.activeMachineId || !event.runtime) return;
      const currentEpoch = get().machineRuntime.selectionEpoch;
      if (currentEpoch !== undefined && event.runtime.selectionEpoch !== undefined &&
          event.runtime.selectionEpoch < currentEpoch) return;

      // Ignore stale pushes from an old machine while switching to another machine.
      if (
        syncState.pendingMachineSwitchTargetId !== null &&
        event.activeMachineId !== syncState.pendingMachineSwitchTargetId
      ) {
        return;
      }

      // While selectMachine/reconnectMachine/saveMachine is awaiting IPC completion for this target,
      // reflect live runtime/daemonInfo updates without firing duplicate fetches.
      if (syncState.pendingMachineSwitchTargetId === event.activeMachineId) {
        set({
          machineRuntime: event.runtime,
          ...(event.daemonInfo ? { daemonInfo: event.daemonInfo } : {}),
        });
        return;
      }

      const prev = get();
      const machineChanged = prev.activeMachineId !== event.activeMachineId;
      const nextDaemonInfo = event.daemonInfo ?? (machineChanged ? null : prev.daemonInfo);
      const nextUrl = (
        nextDaemonInfo?.daemonUrl ||
        nextDaemonInfo?.url ||
        event.runtime.resolvedUrl ||
        ''
      )
        .trim()
        .replace(/\/+$/, '');
      const nextToken = (nextDaemonInfo?.authToken ?? '').trim();
      const endpointChanged = nextUrl !== prev.daemonUrl || nextToken !== prev.authToken;
      const statusChanged = event.runtime.status !== prev.machineRuntime.status;
      const canConnect = Boolean(nextUrl) && event.runtime.status === 'connected';

      // Advance sequence whenever authoritative state moves so a slow cold-start syncMachines
      // cannot overwrite an already-delivered SSH/machine push.
      if (machineChanged || endpointChanged || statusChanged) {
        ++syncState.machineSwitchSeq;
      }

      if (machineChanged) {
        syncState.pendingModelRequests.clear();
        wsClient.disconnect();
        resetWorkspaceSync();
        apiClient.setConfig(canConnect ? nextUrl : '', canConnect ? nextToken : '');
        set((state) => ({
          ...clearWorkspaceDisplay(state),
          ...clearRepositorySetup,
          ...clearWarmWorkspaces(),
          activeMachineId: event.activeMachineId,
          machineRuntime: event.runtime,
          daemonInfo: nextDaemonInfo,
          daemonUrl: nextUrl,
          authToken: nextToken,
          machineSwitching: false,
          health: null,
          adapters: [],
          adaptersError: null,
          templates: [...SQUAD_TEMPLATES],
          adapterModels: new Map(),
          _wsNeedsResync: false,
          loadingWorkspaces: canConnect,
          workspaceListError: null,
          loadingSnapshot: false,
          workspaces: [],
          workspaceSummaries: {},
          paneStatusSince: {},
          unseenCompletedPaneIds: [],
          activeWorkspaceId: null,
          webhooks: [],
          webhooksLoading: false,
        }));
        if (canConnect) {
          wsClient.connect(nextUrl, nextToken);
          void Promise.all([get().fetchWorkspaces(), get().fetchHealth(), get().fetchAdapters()]);
        }
        return;
      }

      // Same machine (e.g., SSH tunnel auto-reconnect after sleep onto a new local ephemeral port)
      if (endpointChanged || (!canConnect && prev.machineRuntime.status === 'connected')) {
        syncState.pendingModelRequests.clear();
        wsClient.disconnect();
        resetWorkspaceSync();
      }

      set({
        machineRuntime: event.runtime,
        daemonInfo: nextDaemonInfo,
        daemonUrl: nextUrl,
        authToken: nextToken,
        ...(endpointChanged || !canConnect
          ? { ...clearWarmWorkspaces(), health: null, patrolStats24h: undefined }
          : {}),
        ...(canConnect ? {} : { loadingWorkspaces: false }),
      });

      if (canConnect) {
        apiClient.setConfig(nextUrl, nextToken);
        if (endpointChanged || prev.wsStatus !== 'connected') {
          wsClient.connect(nextUrl, nextToken);
        }
        if (endpointChanged || prev.machineRuntime.status !== 'connected') {
          const syncMode = prev.workspaces.length === 0 ? 'startup' : 'reconnect';
          void Promise.all([
            loadWorkspaceList(syncMode),
            get().fetchHealth(),
            get().fetchAdapters(),
          ]);
        }
      } else {
        apiClient.setConfig('', '');
        wsClient.disconnect();
      }
    },

    fetchAuthSession: async () => {
      const state = get();
      if (state.webSessionExit) return null;
      if (!state.daemonUrl.trim() || isDesktopMachineDisconnected(state)) {
        set({ webAuthSession: null });
        return null;
      }
      const targetSeq = syncState.workspaceTargetSeq;
      try {
        const prevSession = get().webAuthSession;
        const session = await apiClient.getAuthSession();
        if (targetSeq !== syncState.workspaceTargetSeq || get().webSessionExit) return null;
        if (session.authenticated) {
          if (prevSession?.draftScope && prevSession.draftScope !== session.draftScope) clearWindowDrafts();
          syncState.sessionExpiryHandling = false;
        }
        set({ webAuthSession: session });
        if (
          prevSession?.webUiEnabled &&
          prevSession.authRequired &&
          prevSession.authenticated &&
          session.authRequired &&
          !session.authenticated
        ) {
          get().handleSessionExpired();
        }
        return session;
      } catch {
        return null;
      }
    },

    handleSessionExpired: (options) => {
      if (syncState.sessionExpiryHandling) return false;
      if (typeof window !== 'undefined' && window.twentyFourHours) {
        return false;
      }
      const state = get();
      const hostedOrigin = typeof window !== 'undefined' && isHostedWebOrigin(window.location);
      const isHostedAuthSession =
        Boolean(state.webAuthSession?.webUiEnabled && state.webAuthSession.authRequired) ||
        (hostedOrigin && state.webAuthSession === null && !state.authToken.trim());
      if (!isHostedAuthSession) {
        return false;
      }
      syncState.sessionExpiryHandling = true;
      clearWindowDrafts();
      wsClient.disconnect();
      set((prev) => ({
        webSessionExit: hostedOrigin ? 'expired' : null,
        webAuthSession: prev.webAuthSession
          ? { ...prev.webAuthSession, authenticated: false }
          : { authRequired: true, authenticated: false, webUiEnabled: true },
      }));
      const shouldReload = options?.reload ?? true;
      if (shouldReload && hostedOrigin) {
        try {
          window.location.reload();
        } catch {
          // ignore in non-browser test environments
        }
      }
      return true;
    },

    logoutWebSession: async (options) => {
      if (get().webSessionExit === 'pending') return;
      const hosted = typeof window !== 'undefined' && !window.twentyFourHours && isHostedWebOrigin(window.location);
      const targetSeq = syncState.workspaceTargetSeq;
      syncState.sessionExpiryHandling = true;
      clearWindowDrafts();
      wsClient.disconnect();
      if (hosted) set({ webSessionExit: 'pending' });

      // A lost reply does not tell us whether the session cookie was revoked.
      // Keep work hidden until the server confirms logout or the user retries.
      let confirmed = false;
      try {
        confirmed = (await apiClient.logout())?.ok === true;
      } catch {
        if (targetSeq !== syncState.workspaceTargetSeq) return;
        const session = await apiClient.getAuthSession().catch(() => null);
        confirmed = session?.authRequired === true && session.authenticated === false;
      }
      if (targetSeq !== syncState.workspaceTargetSeq) return;
      if (hosted && !confirmed) {
        set({ webSessionExit: 'unconfirmed' });
        return;
      }
      set((state) => ({
        webSessionExit: hosted ? 'signedOut' : null,
        webAuthSession: state.webAuthSession
          ? { ...state.webAuthSession, authenticated: false }
          : null,
      }));
      if (hosted && (options?.reload ?? true)) window.location.reload();
    },

    fetchHealth: async () => {
      const state = get();
      if (!state.daemonUrl.trim() || isDesktopMachineDisconnected(state)) {
        set({ health: null });
        return null;
      }
      const targetSeq = syncState.workspaceTargetSeq;
      try {
        const health = await apiClient.getHealth();
        if (targetSeq !== syncState.workspaceTargetSeq) return null;
        set({ health });
        return health;
      } catch {
        if (targetSeq === syncState.workspaceTargetSeq) set({ health: null });
        return null;
      }
    },
  });
}
