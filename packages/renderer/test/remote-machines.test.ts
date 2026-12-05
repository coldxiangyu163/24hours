// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonHealth, WorkspaceConfig } from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { wsClient } from '../src/api/ws';
import { AddMachineModal } from '../src/components/layout/AddMachineModal';
import { SidebarRail } from '../src/components/layout/SidebarRail';
import { DaemonConnectionSection } from '../src/components/settings/DaemonConnectionSection';
import { resetWorkspaceSync, useAppStore } from '../src/store/appStore';
import { DEFAULT_LOCAL_MACHINE, LOCAL_MACHINE_ID } from '../src/utils/machines';
import type {
  MachineProfile,
  MachineRuntimeState,
  MachineStateChangeEvent,
  SaveMachineInput,
  SelectMachineResult,
  SshDiscoveryResult,
  TwentyFourHoursBridge,
} from '../src/vite-env';

const LOCAL_WS: WorkspaceConfig = {
  id: 'ws-local-1',
  name: 'Local Repo',
  repoPath: '/home/host/repos/local-repo',
  defaultBranch: 'main',
  worktreeEnabled: true,
  maxReviewRounds: 2,
  draftWaitMs: 15_000,
  stallTimeoutMs: 60_000,
  autoStartPanes: false,
  panes: [],
  verifyCommands: [],
  patrols: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const REMOTE_WS: WorkspaceConfig = {
  ...LOCAL_WS,
  id: 'ws-remote-1',
  name: 'Remote GPU Repo',
  repoPath: '/home/host/repos/remote-gpu',
};

const SSH_MACHINE: MachineProfile = {
  id: 'mach-ssh-gpu',
  name: 'Home Linux Box',
  kind: 'ssh',
  sshTarget: 'dev@10.0.0.8',
  remotePort: 24042,
  authToken: 'tok-ssh-isolated',
};

const HTTP_MACHINE: MachineProfile = {
  id: 'mach-http-vps',
  name: 'Cloud VPS',
  kind: 'http',
  url: 'https://vps.example.com:24042',
};

const HEALTH_OK: DaemonHealth = {
  ok: true,
  pid: 4242,
  port: 24042,
  version: '0.1.0',
  uptimeSeconds: 120,
  platform: 'linux',
  nodeVersion: 'v22.0.0',
  sqliteDriver: 'node:sqlite',
  ptyReady: true,
};

let host: HTMLDivElement;
let root: Root;

function createMockDesktopBridge(overrides: Partial<TwentyFourHoursBridge> = {}): {
  bridge: TwentyFourHoursBridge;
  emitStateChange: (ev: MachineStateChangeEvent) => void;
} {
  const listeners = new Set<(ev: MachineStateChangeEvent) => void>();
  const machines: MachineProfile[] = [DEFAULT_LOCAL_MACHINE, SSH_MACHINE, HTTP_MACHINE];
  let activeMachineId: string = LOCAL_MACHINE_ID;
  let runtime: MachineRuntimeState = {
    machineId: LOCAL_MACHINE_ID,
    status: 'connected',
    resolvedUrl: 'http://127.0.0.1:24042',
    reconnectAttempt: 0,
  };

  const bridge: TwentyFourHoursBridge = {
    isElectron: true,
    platform: 'linux',
    daemonUrl: 'http://127.0.0.1:24042',
    getDaemonUrl: () => 'http://127.0.0.1:24042',
    getDaemonInfo: vi.fn(async () => ({
      mode: 'embedded',
      embedded: true,
      url: 'http://127.0.0.1:24042',
      daemonUrl: 'http://127.0.0.1:24042',
      connected: true,
    })),
    listMachines: vi.fn(async () => ({
      activeMachineId,
      machines: machines.map((m) => ({ ...m })),
      runtime: { ...runtime },
    })),
    discoverSshHosts: vi.fn(async (): Promise<SshDiscoveryResult> => ({
      sshAvailable: true,
      configPath: '/home/host/.ssh/config',
      candidates: [
        { alias: 'home-box', hostName: '10.0.0.8', user: 'dev', port: 22 },
        { alias: 'mac-mini', hostName: '192.168.1.50', user: 'builder', port: 2222 },
      ],
    })),
    saveMachine: vi.fn(async (input: SaveMachineInput) => {
      const id = input.id ?? `mach-${machines.length + 1}`;
      const saved: MachineProfile =
        input.kind === 'ssh'
          ? {
              id,
              kind: 'ssh',
              name: input.name || input.sshTarget,
              sshTarget: input.sshTarget,
              ...(input.sshPort ? { sshPort: input.sshPort } : {}),
              remotePort: input.remotePort ?? 24042,
              ...(input.authToken ? { authToken: input.authToken } : {}),
            }
          : {
              id,
              kind: 'http',
              name: input.name || input.url,
              url: input.url,
              ...(input.authToken ? { authToken: input.authToken } : {}),
            };
      const idx = machines.findIndex((m) => m.id === id);
      if (idx >= 0) machines[idx] = saved;
      else machines.push(saved);
      return {
        machine: { ...saved },
        machines: machines.map((m) => ({ ...m })),
        activeMachineId,
        runtime: { ...runtime },
      };
    }),
    removeMachine: vi.fn(async (machineId: string) => {
      const idx = machines.findIndex((m) => m.id === machineId);
      if (idx >= 0) machines.splice(idx, 1);
      const wasActive = activeMachineId === machineId;
      if (wasActive) {
        activeMachineId = LOCAL_MACHINE_ID;
        runtime = {
          machineId: LOCAL_MACHINE_ID,
          status: 'connected',
          resolvedUrl: 'http://127.0.0.1:24042',
          reconnectAttempt: 0,
        };
      }
      return {
        removedId: machineId,
        machines: machines.map((m) => ({ ...m })),
        activeMachineId,
        runtime: { ...runtime },
        daemonInfo: {
          mode: 'embedded' as const,
          embedded: true,
          url: 'http://127.0.0.1:24042',
          daemonUrl: 'http://127.0.0.1:24042',
          connected: true,
        },
      };
    }),
    selectMachine: vi.fn(async (machineId: string): Promise<SelectMachineResult> => {
      activeMachineId = machineId;
      const target = machines.find((m) => m.id === machineId) ?? DEFAULT_LOCAL_MACHINE;
      if (target.kind === 'local') {
        runtime = {
          machineId: LOCAL_MACHINE_ID,
          status: 'connected',
          resolvedUrl: 'http://127.0.0.1:24042',
          reconnectAttempt: 0,
        };
        return {
          activeMachineId,
          runtime: { ...runtime },
          daemonInfo: {
            mode: 'embedded',
            embedded: true,
            url: 'http://127.0.0.1:24042',
            daemonUrl: 'http://127.0.0.1:24042',
            connected: true,
          },
        };
      }
      if (target.kind === 'ssh') {
        runtime = {
          machineId: target.id,
          status: 'connected',
          resolvedUrl: 'http://127.0.0.1:54321',
          reconnectAttempt: 0,
        };
        return {
          activeMachineId,
          runtime: { ...runtime },
          daemonInfo: {
            mode: 'remote',
            embedded: false,
            url: 'http://127.0.0.1:54321',
            daemonUrl: 'http://127.0.0.1:54321',
            ...(target.authToken ? { authToken: target.authToken } : {}),
            connected: true,
          },
        };
      }
      runtime = {
        machineId: target.id,
        status: 'connected',
        resolvedUrl: target.url,
        reconnectAttempt: 0,
      };
      return {
        activeMachineId,
        runtime: { ...runtime },
        daemonInfo: {
          mode: 'remote',
          embedded: false,
          url: target.url,
          daemonUrl: target.url,
          ...(target.authToken ? { authToken: target.authToken } : {}),
          connected: true,
        },
      };
    }),
    reconnectMachine: vi.fn(async (): Promise<SelectMachineResult> => {
      const target = machines.find((m) => m.id === activeMachineId) ?? DEFAULT_LOCAL_MACHINE;
      const resolvedUrl =
        target.kind === 'ssh'
          ? 'http://127.0.0.1:58888'
          : target.kind === 'http'
            ? target.url
            : 'http://127.0.0.1:24042';
      runtime = {
        machineId: target.id,
        status: 'connected',
        resolvedUrl,
        reconnectAttempt: 0,
      };
      return {
        activeMachineId,
        runtime: { ...runtime },
        daemonInfo: {
          mode: target.kind === 'local' ? 'embedded' : 'remote',
          embedded: target.kind === 'local',
          url: resolvedUrl,
          daemonUrl: resolvedUrl,
          ...(target.kind !== 'local' && target.authToken ? { authToken: target.authToken } : {}),
          connected: true,
        },
      };
    }),
    onMachineStateChange: vi.fn((cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    }),
    ...overrides,
  };

  return {
    bridge,
    emitStateChange: (ev) => {
      for (const listener of listeners) listener(ev);
    },
  };
}

function byTestId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = host.querySelector<T>(`[data-testid="${id}"]`);
  if (!el) throw new Error(`Missing [data-testid="${id}"]`);
  return el;
}

async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  resetWorkspaceSync();
  window.localStorage.clear();
  delete window.twentyFourHours;

  vi.spyOn(wsClient, 'connect').mockImplementation(() => {});
  vi.spyOn(wsClient, 'disconnect').mockImplementation(() => {});
  vi.spyOn(wsClient, 'subscribeWorkspace').mockImplementation(() => {});
  vi.spyOn(apiClient, 'setConfig').mockImplementation(() => {});
  vi.spyOn(apiClient, 'getHealth').mockResolvedValue(HEALTH_OK);
  vi.spyOn(apiClient, 'getAdapters').mockResolvedValue({ adapters: [], templates: [] });
  vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValue({
    workspaces: [REMOTE_WS],
    summaries: {},
  });
  vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockResolvedValue({
    workspace: REMOTE_WS,
    panes: [],
    tasks: [],
    handoffs: [],
    patrols: [],
    recentPatrolRuns: [],
    alerts: [],
  });

  useAppStore.setState(
    {
      ...useAppStore.getInitialState(),
      locale: 'en',
      daemonUrl: 'http://127.0.0.1:24042',
      authToken: 'tok-local-only',
      health: HEALTH_OK,
      wsStatus: 'connected',
      machines: [DEFAULT_LOCAL_MACHINE, SSH_MACHINE, HTTP_MACHINE],
      activeMachineId: LOCAL_MACHINE_ID,
      machineRuntime: {
        machineId: LOCAL_MACHINE_ID,
        status: 'connected',
        resolvedUrl: 'http://127.0.0.1:24042',
        reconnectAttempt: 0,
      },
      workspaces: [LOCAL_WS],
      activeWorkspaceId: LOCAL_WS.id,
      activeWorkspace: LOCAL_WS,
      alerts: [
        {
          id: 'alert-local-1',
          workspaceId: LOCAL_WS.id,
          kind: 'pane_stalled',
          severity: 'warning',
          title: 'Local alert',
          message: 'Local stall',
          acknowledged: false,
          createdAt: '2026-01-01T00:00:00Z',
        },
      ],
    },
    true,
  );

  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete window.twentyFourHours;
  vi.restoreAllMocks();
});

describe('multi-machine store: switching, token isolation, race guard, and SSH port recovery', () => {
  it('clears old machine caches, preserves daemonInfo.mode=remote (#87), and strictly isolates authToken per machine', async () => {
    const { bridge } = createMockDesktopBridge();
    window.twentyFourHours = bridge;

    await useAppStore.getState().selectMachine(SSH_MACHINE.id);

    const afterSsh = useAppStore.getState();
    expect(afterSsh.activeMachineId).toBe(SSH_MACHINE.id);
    expect(afterSsh.daemonInfo?.mode).toBe('remote');
    expect(afterSsh.daemonUrl).toBe('http://127.0.0.1:54321');
    expect(afterSsh.authToken).toBe('tok-ssh-isolated');
    expect(afterSsh.workspaces.map((w) => w.id)).toEqual([REMOTE_WS.id]);
    expect(afterSsh.alerts).toEqual([]);
    expect(apiClient.setConfig).toHaveBeenLastCalledWith('http://127.0.0.1:54321', 'tok-ssh-isolated');
    expect(wsClient.connect).toHaveBeenLastCalledWith('http://127.0.0.1:54321', 'tok-ssh-isolated');

    // Switching to an HTTP machine without a token must NEVER inherit the previous SSH or local token
    vi.mocked(apiClient.listWorkspaces).mockResolvedValueOnce({ workspaces: [], summaries: {} });
    await useAppStore.getState().selectMachine(HTTP_MACHINE.id);

    const afterHttp = useAppStore.getState();
    expect(afterHttp.activeMachineId).toBe(HTTP_MACHINE.id);
    expect(afterHttp.daemonInfo?.mode).toBe('remote');
    expect(afterHttp.daemonUrl).toBe(HTTP_MACHINE.url);
    expect(afterHttp.authToken).toBe('');
    expect(apiClient.setConfig).toHaveBeenLastCalledWith(HTTP_MACHINE.url, '');
    expect(wsClient.connect).toHaveBeenLastCalledWith(HTTP_MACHINE.url, '');
  });

  it('prevents stale slow selectMachine resolution and old-machine stateChange pushes from overwriting a newer switch', async () => {
    let resolveSlowSsh!: (res: SelectMachineResult) => void;
    const { bridge } = createMockDesktopBridge({
      selectMachine: vi.fn((machineId: string) => {
        if (machineId === SSH_MACHINE.id) {
          return new Promise<SelectMachineResult>((resolve) => {
            resolveSlowSsh = resolve;
          });
        }
        return Promise.resolve({
          activeMachineId: HTTP_MACHINE.id,
          runtime: {
            machineId: HTTP_MACHINE.id,
            status: 'connected',
            resolvedUrl: HTTP_MACHINE.url,
            reconnectAttempt: 0,
          },
          daemonInfo: {
            mode: 'remote',
            embedded: false,
            url: HTTP_MACHINE.url,
            daemonUrl: HTTP_MACHINE.url,
            connected: true,
          },
        });
      }),
    });
    window.twentyFourHours = bridge;

    const slowPromise = useAppStore.getState().selectMachine(SSH_MACHINE.id);

    // While switching to SSH, a stale disconnect event from old 'local' must be ignored
    useAppStore.getState().handleMachineStateChange({
      activeMachineId: LOCAL_MACHINE_ID,
      runtime: { machineId: LOCAL_MACHINE_ID, status: 'disconnected', reconnectAttempt: 0 },
      daemonInfo: { mode: 'embedded', embedded: true, url: '', daemonUrl: '', connected: false },
    });
    expect(useAppStore.getState().activeMachineId).toBe(SSH_MACHINE.id);

    // User switches to HTTP before slow SSH finishes
    const fastPromise = useAppStore.getState().selectMachine(HTTP_MACHINE.id);
    await fastPromise;
    expect(useAppStore.getState().activeMachineId).toBe(HTTP_MACHINE.id);

    // Now the stale SSH promise finally resolves — must NOT clobber HTTP
    resolveSlowSsh({
      activeMachineId: SSH_MACHINE.id,
      runtime: {
        machineId: SSH_MACHINE.id,
        status: 'connected',
        resolvedUrl: 'http://127.0.0.1:59999',
        reconnectAttempt: 0,
      },
      daemonInfo: {
        mode: 'remote',
        embedded: false,
        url: 'http://127.0.0.1:59999',
        daemonUrl: 'http://127.0.0.1:59999',
        authToken: 'tok-ssh-isolated',
        connected: true,
      },
    });
    await slowPromise;

    const finalState = useAppStore.getState();
    expect(finalState.activeMachineId).toBe(HTTP_MACHINE.id);
    expect(finalState.daemonUrl).toBe(HTTP_MACHINE.url);
    expect(finalState.authToken).toBe('');
  });

  it('seamlessly rebinds apiClient and wsClient when SSH auto-reconnects onto a new ephemeral port without wiping workspaces', async () => {
    const { bridge } = createMockDesktopBridge();
    window.twentyFourHours = bridge;

    await useAppStore.getState().selectMachine(SSH_MACHINE.id);
    expect(useAppStore.getState().daemonUrl).toBe('http://127.0.0.1:54321');
    expect(useAppStore.getState().workspaces.map((w) => w.id)).toEqual([REMOTE_WS.id]);

    // Laptop sleeps -> tunnel enters reconnecting with empty resolvedUrl
    useAppStore.getState().handleMachineStateChange({
      activeMachineId: SSH_MACHINE.id,
      runtime: {
        machineId: SSH_MACHINE.id,
        status: 'reconnecting',
        reconnectAttempt: 1,
      },
      daemonInfo: {
        mode: 'remote',
        embedded: false,
        url: '',
        daemonUrl: '',
        authToken: 'tok-ssh-isolated',
        connected: false,
      },
    });
    expect(useAppStore.getState().machineRuntime.status).toBe('reconnecting');
    expect(wsClient.disconnect).toHaveBeenCalled();

    // Tunnel recovers on a brand-new local ephemeral port
    useAppStore.getState().handleMachineStateChange({
      activeMachineId: SSH_MACHINE.id,
      runtime: {
        machineId: SSH_MACHINE.id,
        status: 'connected',
        resolvedUrl: 'http://127.0.0.1:61234',
        reconnectAttempt: 0,
      },
      daemonInfo: {
        mode: 'remote',
        embedded: false,
        url: 'http://127.0.0.1:61234',
        daemonUrl: 'http://127.0.0.1:61234',
        authToken: 'tok-ssh-isolated',
        connected: true,
      },
    });

    const recovered = useAppStore.getState();
    expect(recovered.daemonUrl).toBe('http://127.0.0.1:61234');
    expect(recovered.daemonInfo?.mode).toBe('remote');
    expect(recovered.authToken).toBe('tok-ssh-isolated');
    expect(recovered.workspaces.map((w) => w.id)).toEqual([REMOTE_WS.id]);
    expect(apiClient.setConfig).toHaveBeenLastCalledWith('http://127.0.0.1:61234', 'tok-ssh-isolated');
    expect(wsClient.connect).toHaveBeenLastCalledWith('http://127.0.0.1:61234', 'tok-ssh-isolated');
  });
});

describe('SidebarMachineSwitcher inside SidebarRail', () => {
  it('supports expanded/collapsed states across linux/darwin/win32, keyboard navigation, draft guard, and error recovery', async () => {
    const { bridge } = createMockDesktopBridge();
    window.twentyFourHours = bridge;
    const selectMachineSpy = vi.fn().mockResolvedValue(null);
    const reconnectMachineSpy = vi.fn().mockResolvedValue(null);
    const openAddMachineModal = vi.fn();

    useAppStore.setState({
      selectMachine: selectMachineSpy,
      reconnectMachine: reconnectMachineSpy,
      openAddMachineModal,
    });

    for (const navPlatform of ['Linux x86_64', 'MacIntel', 'Win32']) {
      const platformSpy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(navPlatform);
      try {
        await act(async () => {
          root.render(createElement(SidebarRail, { mobileOpen: false, onCloseMobile: vi.fn() }));
        });
        expect(byTestId('sidebar-machine-switcher').textContent).toContain('Local');
        expect(byTestId('sidebar-machine-status-dot').dataset.status).toBe('connected');

        await act(async () => useAppStore.setState({ railCollapsed: true }));
        expect(byTestId('sidebar-machine-switcher').getAttribute('title')).toContain('Local');
        await act(async () => useAppStore.setState({ railCollapsed: false }));
      } finally {
        platformSpy.mockRestore();
      }
    }

    // Open popover and test ArrowDown / Escape keyboard navigation restoring focus to trigger
    await act(async () => byTestId('sidebar-machine-switcher').click());
    const menu = byTestId('sidebar-machine-menu');
    expect(document.activeElement).toBe(byTestId(`machine-option-${LOCAL_MACHINE_ID}`));

    await act(async () => {
      menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(byTestId(`machine-option-${SSH_MACHINE.id}`));

    await act(async () => {
      menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(host.querySelector('[data-testid="sidebar-machine-menu"]')).toBeNull();
    expect(document.activeElement).toBe(byTestId('sidebar-machine-switcher'));

    // Switching machines while settings draft is dirty must defer via pendingSettingsNavigation
    await act(async () =>
      useAppStore.setState({ activeView: 'settings', settingsGuardrailsDirty: true }),
    );
    await act(async () => byTestId('sidebar-machine-switcher').click());
    await act(async () => byTestId(`machine-option-${SSH_MACHINE.id}`).click());
    expect(selectMachineSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().pendingSettingsNavigation).not.toBeNull();

    // Confirming pending navigation proceeds with the machine switch
    await act(async () => useAppStore.getState().confirmPendingSettingsNavigation());
    expect(selectMachineSpy).toHaveBeenCalledWith(SSH_MACHINE.id);

    // Active remote machine in error state shows Retry Connection & Switch to Local in popover
    await act(async () =>
      useAppStore.setState({
        activeView: 'panes',
        settingsGuardrailsDirty: false,
        activeMachineId: SSH_MACHINE.id,
        machineRuntime: {
          machineId: SSH_MACHINE.id,
          status: 'error',
          errorCode: 'ssh_failed',
          errorMessage: 'Permission denied (publickey)',
          reconnectAttempt: 0,
        },
        health: null,
        wsStatus: 'disconnected',
      }),
    );
    expect(byTestId('sidebar-machine-status-dot').dataset.status).toBe('error');

    await act(async () => byTestId('sidebar-machine-switcher').click());
    expect(byTestId('machine-switcher-recovery')).toBeTruthy();
    await act(async () => byTestId('machine-switcher-retry').click());
    expect(reconnectMachineSpy).toHaveBeenCalledTimes(1);

    await act(async () => byTestId('sidebar-machine-switcher').click());
    await act(async () => byTestId('machine-switcher-fallback-local').click());
    expect(selectMachineSpy).toHaveBeenCalledWith(LOCAL_MACHINE_ID);
  });

  it('degrades gracefully in pure Web browser mode without desktop bridge (no SSH or Add Remote button)', async () => {
    delete window.twentyFourHours;
    await act(async () => {
      root.render(createElement(SidebarRail, { mobileOpen: false, onCloseMobile: vi.fn() }));
    });
    expect(byTestId('sidebar-machine-switcher').textContent).toContain('Current Endpoint');
    await act(async () => byTestId('sidebar-machine-switcher').click());
    expect(host.querySelector('[data-testid="machine-switcher-add"]')).toBeNull();
    expect(byTestId('machine-switcher-manage').textContent).toContain('Manage Endpoint');
  });
});

describe('AddMachineModal: SSH discovery, manual entry, validation, and graded errors', () => {
  it('auto-discovers ~/.ssh/config hosts, marks already-added hosts, and supports one-click Add', async () => {
    const { bridge } = createMockDesktopBridge();
    window.twentyFourHours = bridge;

    useAppStore.setState({
      machines: [
        DEFAULT_LOCAL_MACHINE,
        { ...SSH_MACHINE, sshTarget: 'home-box' },
      ],
      addMachineModalOpen: true,
      editingMachine: null,
    });

    await act(async () => {
      root.render(createElement(AddMachineModal));
    });

    expect(bridge.discoverSshHosts).toHaveBeenCalledTimes(1);
    expect(byTestId('ssh-candidate-added-home-box')).toBeTruthy();
    expect(byTestId('ssh-candidate-add-mac-mini')).toBeTruthy();

    await act(async () => byTestId('ssh-candidate-add-mac-mini').click());
    expect(bridge.saveMachine).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'ssh', sshTarget: 'mac-mini', remotePort: 24042 }),
    );
    expect(useAppStore.getState().addMachineModalOpen).toBe(false);
  });

  it('shows OpenSSH installation guide when sshAvailable is false', async () => {
    const { bridge } = createMockDesktopBridge({
      discoverSshHosts: vi.fn(async () => ({
        sshAvailable: false,
        configPath: '/home/host/.ssh/config',
        candidates: [],
      })),
    });
    window.twentyFourHours = bridge;
    useAppStore.setState({ addMachineModalOpen: true, editingMachine: null });

    await act(async () => {
      root.render(createElement(AddMachineModal));
    });

    expect(byTestId('ssh-missing-callout')).toBeTruthy();
  });

  it('validates dangerous SSH targets client-side and surfaces graded errorCode without duplicating on retry', async () => {
    const selectMock = vi.fn(
      async (machineId: string): Promise<SelectMachineResult> => ({
        activeMachineId: machineId,
        runtime: {
          machineId,
          status: 'error',
          errorCode: 'auth_failed',
          errorMessage: 'HTTP 401 Unauthorized',
          reconnectAttempt: 0,
        },
        daemonInfo: {
          mode: 'remote',
          embedded: false,
          url: 'http://127.0.0.1:54321',
          daemonUrl: 'http://127.0.0.1:54321',
          connected: false,
        },
      }),
    );
    const { bridge } = createMockDesktopBridge({ selectMachine: selectMock });
    window.twentyFourHours = bridge;
    useAppStore.setState({ addMachineModalOpen: true, editingMachine: null });

    await act(async () => {
      root.render(createElement(AddMachineModal));
    });

    // Rejects leading '-' flag injection
    await setInputValue(byTestId<HTMLInputElement>('ssh-target-input'), '-oProxyCommand=evil');
    await act(async () => byTestId('save-machine-submit').click());
    expect(byTestId('add-machine-error').textContent).toContain('Invalid SSH target');
    expect(bridge.saveMachine).not.toHaveBeenCalled();

    // Valid target fails auth -> keeps modal open with graded auth_failed guidance
    await setInputValue(byTestId<HTMLInputElement>('ssh-target-input'), 'dev@10.0.0.9');
    await act(async () => byTestId('save-machine-submit').click());

    const errBox = byTestId('add-machine-error');
    expect(errBox.dataset.errorCode).toBe('auth_failed');
    expect(errBox.textContent).toContain('401/403');
    expect(useAppStore.getState().addMachineModalOpen).toBe(true);

    // Retry with token updates the already-saved machine id in place (no duplicate)
    await act(async () => byTestId('ssh-advanced-toggle').click());
    await setInputValue(byTestId<HTMLInputElement>('machine-token-input'), 'correct-token');
    selectMock.mockResolvedValueOnce({
      activeMachineId: 'mach-4',
      runtime: {
        machineId: 'mach-4',
        status: 'connected',
        resolvedUrl: 'http://127.0.0.1:54322',
        reconnectAttempt: 0,
      },
      daemonInfo: {
        mode: 'remote',
        embedded: false,
        url: 'http://127.0.0.1:54322',
        daemonUrl: 'http://127.0.0.1:54322',
        authToken: 'correct-token',
        connected: true,
      },
    });
    await act(async () => byTestId('save-machine-submit').click());

    expect(bridge.saveMachine).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'mach-4',
        kind: 'ssh',
        sshTarget: 'dev@10.0.0.9',
        authToken: 'correct-token',
      }),
    );
    expect(useAppStore.getState().addMachineModalOpen).toBe(false);
  });

  it('supports Custom HTTP Endpoint tab in desktop mode and hides SSH tab in pure Web browser mode', async () => {
    const { bridge } = createMockDesktopBridge();
    window.twentyFourHours = bridge;
    useAppStore.setState({ addMachineModalOpen: true, editingMachine: null });

    await act(async () => {
      root.render(createElement(AddMachineModal));
    });

    await act(async () => byTestId('machine-tab-http').click());
    await setInputValue(byTestId<HTMLInputElement>('http-url-input'), 'https://remote.example.com:24042');
    await setInputValue(byTestId<HTMLInputElement>('machine-name-input'), 'Office Server');
    await act(async () => byTestId('save-machine-submit').click());

    expect(bridge.saveMachine).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'http',
        name: 'Office Server',
        url: 'https://remote.example.com:24042',
      }),
    );

    // Pure Web browser mode: zero SSH tabs or SSH discovery
    delete window.twentyFourHours;
    await act(async () => {
      useAppStore.setState({ addMachineModalOpen: true, editingMachine: null });
      root.render(createElement(AddMachineModal));
    });
    expect(host.querySelector('[data-testid="machine-tab-ssh"]')).toBeNull();
    expect(host.querySelector('[data-testid="ssh-target-input"]')).toBeNull();
    expect(byTestId('http-url-input')).toBeTruthy();
  });

  it('keeps syncMachines clean when desktop boots into a connecting SSH machine without resolvedUrl yet', async () => {
    const { bridge } = createMockDesktopBridge({
      listMachines: vi.fn(async () => ({
        activeMachineId: SSH_MACHINE.id,
        machines: [DEFAULT_LOCAL_MACHINE, SSH_MACHINE],
        runtime: {
          machineId: SSH_MACHINE.id,
          status: 'connecting' as const,
          reconnectAttempt: 0,
        },
      })),
      getDaemonInfo: vi.fn(async () => ({
        mode: 'remote' as const,
        embedded: false,
        url: '',
        daemonUrl: '',
        authToken: 'tok-ssh-isolated',
        connected: false,
      })),
    });
    window.twentyFourHours = bridge;
    vi.mocked(apiClient.listWorkspaces).mockClear();

    await useAppStore.getState().syncMachines();

    const st = useAppStore.getState();
    expect(st.activeMachineId).toBe(SSH_MACHINE.id);
    expect(st.machineRuntime.status).toBe('connecting');
    expect(st.daemonInfo?.mode).toBe('remote');
    expect(st.daemonUrl).toBe('');
    expect(st.workspaces).toEqual([]);
    expect(apiClient.listWorkspaces).not.toHaveBeenCalled();
    expect(wsClient.disconnect).toHaveBeenCalled();
  });
});

describe('DaemonConnectionSection: Desktop machine management vs Web browser fallback', () => {
  it('renders Active Machine card, Saved Machines CRUD, Local immutability, and Runtime Diagnostics in desktop mode', async () => {
    const { bridge } = createMockDesktopBridge();
    window.twentyFourHours = bridge;

    await act(async () => {
      root.render(createElement(DaemonConnectionSection));
    });

    expect(byTestId('active-machine-card')).toBeTruthy();
    expect(byTestId('saved-machines-card')).toBeTruthy();
    expect(byTestId('add-machine-button')).toBeTruthy();

    // Local machine cannot be edited or removed
    expect(byTestId(`saved-machine-row-${LOCAL_MACHINE_ID}`)).toBeTruthy();
    expect(host.querySelector(`[data-testid="machine-edit-${LOCAL_MACHINE_ID}"]`)).toBeNull();
    expect(host.querySelector(`[data-testid="machine-remove-${LOCAL_MACHINE_ID}"]`)).toBeNull();

    // Remote machines support Connect, Edit, Remove (with ConfirmDialog)
    expect(byTestId(`machine-connect-${SSH_MACHINE.id}`)).toBeTruthy();
    expect(byTestId(`machine-edit-${SSH_MACHINE.id}`)).toBeTruthy();
    expect(byTestId(`machine-remove-${SSH_MACHINE.id}`)).toBeTruthy();

    // Runtime diagnostics remains collapsible and functional
    expect(host.querySelector('[data-testid="daemon-diagnostics-panel"]')).toBeNull();
    await act(async () => byTestId('daemon-diagnostics-toggle').click());
    expect(byTestId('daemon-diagnostics-panel').textContent).toContain('node:sqlite');

    // Edit button opens AddMachineModal in edit mode for that machine
    await act(async () => byTestId(`machine-edit-${SSH_MACHINE.id}`).click());
    expect(useAppStore.getState().addMachineModalOpen).toBe(true);
    expect(useAppStore.getState().editingMachine?.id).toBe(SSH_MACHINE.id);

    // Connect switches to SSH machine
    await act(async () => byTestId(`machine-connect-${SSH_MACHINE.id}`).click());
    expect(useAppStore.getState().activeMachineId).toBe(SSH_MACHINE.id);

    // Removing the active remote machine asks ConfirmDialog and falls back to Local
    await act(async () => byTestId(`machine-remove-${SSH_MACHINE.id}`).click());
    const confirmBtn = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]');
    expect(confirmBtn).not.toBeNull();
    await act(async () => confirmBtn!.click());

    expect(bridge.removeMachine).toHaveBeenCalledWith(SSH_MACHINE.id);
    expect(useAppStore.getState().activeMachineId).toBe(LOCAL_MACHINE_ID);
  });

  it('falls back cleanly to custom HTTP URL + Token form in pure Web browser mode', async () => {
    delete window.twentyFourHours;

    await act(async () => {
      root.render(createElement(DaemonConnectionSection));
    });

    expect(host.querySelector('[data-testid="saved-machines-card"]')).toBeNull();
    expect(host.querySelector('[data-testid="add-machine-button"]')).toBeNull();
    expect(byTestId('daemon-url-input')).toBeTruthy();
    expect(byTestId('daemon-connect-button')).toBeTruthy();
  });
});
