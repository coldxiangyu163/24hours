// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonHealth, WorkspaceConfig } from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { wsClient } from '../src/api/ws';
import { AddMachineModal } from '../src/components/layout/AddMachineModal';
import { SidebarRail } from '../src/components/layout/SidebarRail';
import { NewWorkspaceModal, WorkspaceCreatorForm } from '../src/components/layout/NewWorkspaceModal';
import { TeamDraftModal } from '../src/components/layout/TeamDraftModal';
import { DaemonConnectionSection } from '../src/components/settings/DaemonConnectionSection';
import {
  resetWorkspaceSync,
  resolveInitialAuthToken,
  resolveInitialDaemonUrl,
  useAppStore,
} from '../src/store/appStore';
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
  it.each(['linux', 'darwin', 'win32'] as const)('uses the host filesystem for setup and rejects a late %s picker after switching to SSH', async platform => {
    const pending = Promise.withResolvers<string | null>();
    window.twentyFourHours = createMockDesktopBridge({ platform, pickDirectory: () => pending.promise }).bridge;
    const inspect = vi.fn().mockResolvedValue({ valid: true, defaultBranch: 'main' });
    const create = vi.fn();
    useAppStore.setState({
      inspectRepo: inspect, createWorkspace: create, health: { ...HEALTH_OK, platform },
      daemonInfo: { mode: 'embedded', embedded: true }, workspaceSetupPath: '/local/path',
    });
    await act(() => root.render(createElement(WorkspaceCreatorForm)));
    expect(byTestId<HTMLInputElement>('workspace-repo-input').placeholder.startsWith('C:')).toBe(platform === 'win32');
    await act(() => byTestId('workspace-browse-button').click());
    await act(async () => { await useAppStore.getState().selectMachine(SSH_MACHINE.id); });
    await act(async () => { pending.resolve('/private/only-on-desktop'); await pending.promise; });
    expect(inspect).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(useAppStore.getState().workspaceSetupPath).toBe('');
    expect(byTestId<HTMLInputElement>('workspace-repo-input').value).toBe('');
    expect(byTestId<HTMLInputElement>('workspace-repo-input').placeholder.startsWith('/')).toBe(true);
    expect(host.querySelector('[data-testid="workspace-browse-button"]')).toBeNull();
    expect(byTestId('repository-host').textContent).toContain(SSH_MACHINE.name);
    expect(byTestId('repository-host').textContent).toContain('Linux');
    expect(byTestId('repository-host').textContent).not.toContain('127.0.0.1');
  });

  it('keeps the repository and its approval on the original connection when inspection returns late', async () => {
    const waiting = Promise.withResolvers<{ valid: boolean; defaultBranch: string }>();
    const create = vi.fn();
    useAppStore.setState({ inspectRepo: vi.fn(() => waiting.promise), createWorkspace: create, newWorkspaceModalOpen: true });
    window.twentyFourHours = createMockDesktopBridge().bridge;
    await act(() => root.render(createElement(NewWorkspaceModal)));
    await setInputValue(byTestId('workspace-repo-input'), '/private/location');
    await act(() => byTestId('create-workspace-submit').click());
    await act(async () => { await useAppStore.getState().selectMachine(SSH_MACHINE.id); });
    await act(async () => { waiting.resolve({ valid: true, defaultBranch: 'private' }); await waiting.promise; });
    expect(useAppStore.getState().newWorkspaceModalOpen).toBe(false);
    expect(create).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain('/private/location');
  });

  it('shows a sanitized target on the web and does not offer a desktop picker through a loopback tunnel', async () => {
    useAppStore.setState({
      daemonUrl: 'https://test:private@build.example.test:8443/team?token=private',
      teamDraftModalMode: 'create', adapters: [], health: { ...HEALTH_OK, platform: 'win32' },
    });
    await act(() => root.render(createElement(TeamDraftModal)));
    expect(byTestId('repository-host').textContent).toContain('build.example.test:8443');
    expect(byTestId('repository-host').textContent).not.toContain('private');
    expect(byTestId<HTMLInputElement>('team-draft-repo-input').placeholder).toContain('C:');
    window.twentyFourHours = createMockDesktopBridge({ pickDirectory: vi.fn() }).bridge;
    await act(() => useAppStore.setState({
      activeMachineId: SSH_MACHINE.id, daemonInfo: { mode: 'remote', embedded: false },
      daemonUrl: 'http://127.0.0.1:51836', health: HEALTH_OK,
    }));
    expect(host.querySelector('[data-testid="team-draft-browse"]')).toBeNull();
    const hint = byTestId('repository-host');
    expect(hint.textContent).toContain(SSH_MACHINE.name);
    expect(byTestId('team-draft-repo-input').getAttribute('aria-describedby')).toBe(hint.id);
  });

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

describe('R1 audit regressions: cross-origin token isolation, SSH port/seq races, non-connected gating, retry edges, and remote env session', () => {
  it('clears prefilled authToken when editing an HTTP machine to a different origin unless explicitly entered', async () => {
    const { bridge } = createMockDesktopBridge();
    window.twentyFourHours = bridge;

    const existingHttp: MachineProfile = {
      id: 'mach-http-auth',
      name: 'Alpha HTTP',
      kind: 'http',
      url: 'https://alpha.example.com:24042',
      authToken: 'secret-alpha-token',
    };

    await act(async () => {
      useAppStore.setState({
        machines: [DEFAULT_LOCAL_MACHINE, existingHttp],
        addMachineModalOpen: true,
        editingMachine: existingHttp,
      });
      root.render(createElement(AddMachineModal));
    });

    const tokenInput = byTestId<HTMLInputElement>('machine-token-input');
    expect(tokenInput.value).toBe('secret-alpha-token');

    // Switching URL to a different origin clears the prefilled token immediately
    await setInputValue(byTestId<HTMLInputElement>('http-url-input'), 'https://beta.example.com:24042');
    expect(byTestId<HTMLInputElement>('machine-token-input').value).toBe('');

    await act(async () => byTestId('save-machine-submit').click());
    expect(bridge.saveMachine).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'mach-http-auth',
        kind: 'http',
        url: 'https://beta.example.com:24042',
      }),
    );
    const savedCall = vi.mocked(bridge.saveMachine!).mock.calls[0]?.[0];
    expect(savedCall).not.toHaveProperty('authToken');

    // Reopen and enter a new explicit token for the new origin -> sends ONLY the new token
    await act(async () => {
      useAppStore.setState({ addMachineModalOpen: true, editingMachine: existingHttp });
      root.render(createElement(AddMachineModal));
    });
    await setInputValue(byTestId<HTMLInputElement>('http-url-input'), 'https://gamma.example.com:24042');
    await setInputValue(byTestId<HTMLInputElement>('machine-token-input'), 'secret-gamma-token');
    await act(async () => byTestId('save-machine-submit').click());
    expect(bridge.saveMachine).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'mach-http-auth',
        url: 'https://gamma.example.com:24042',
        authToken: 'secret-gamma-token',
      }),
    );
  });

  it('recovers when SSH port changes mid-initial-fetch, discards stale old-port adapter responses, blocks slow syncMachines clobber, and preserves concurrent switch during inactive removeMachine', async () => {
    let resolveInitialWorkspaces!: (res: { workspaces: WorkspaceConfig[]; summaries: Record<string, never> }) => void;
    let resolveOldAdapters!: (res: { adapters: Array<{ id: 'shell'; name: string; command: string; detected: boolean }>; templates: [] }) => void;
    const oldHealth = Promise.withResolvers<DaemonHealth>();
    vi.mocked(apiClient.getHealth).mockReturnValueOnce(oldHealth.promise);

    vi.mocked(apiClient.listWorkspaces)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInitialWorkspaces = resolve;
          }),
      )
      .mockResolvedValue({ workspaces: [REMOTE_WS], summaries: {} });

    vi.mocked(apiClient.getAdapters)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOldAdapters = resolve;
          }),
      )
      .mockResolvedValue({
        adapters: [{ id: 'codex', name: 'Codex (New Port)', command: 'codex', detected: true }],
        templates: [],
      });

    const { bridge } = createMockDesktopBridge();
    window.twentyFourHours = bridge;

    // 1. Start selectMachine -> IPC completes on port 54321, initial workspaces/adapters still in flight
    const switchPromise = useAppStore.getState().selectMachine(SSH_MACHINE.id);
    await Promise.resolve();
    await Promise.resolve();
    expect(useAppStore.getState().daemonUrl).toBe('http://127.0.0.1:54321');

    const supportedHealth = { ...HEALTH_OK, capabilities: { patrolDryRun: true } };
    useAppStore.setState({
      health: supportedHealth,
      patrolStats24h: {
        totalRuns: 1, quietRuns: 1, triggeredRuns: 0, wakeCount: 0, errorRuns: 0, skippedRuns: 0,
        quietRatePct: 100, windowHours: 24, generatedAt: HEALTH_OK.startedAt,
      },
    });

    // 2. While initial fetches are STILL awaiting, SSH reconnects onto new ephemeral port 63333
    useAppStore.getState().handleMachineStateChange({
      activeMachineId: SSH_MACHINE.id,
      runtime: {
        machineId: SSH_MACHINE.id,
        status: 'connected',
        resolvedUrl: 'http://127.0.0.1:63333',
        reconnectAttempt: 0,
      },
      daemonInfo: {
        mode: 'remote',
        embedded: false,
        url: 'http://127.0.0.1:63333',
        daemonUrl: 'http://127.0.0.1:63333',
        authToken: 'tok-ssh-isolated',
        connected: true,
      },
    });

    // Must immediately rebind to new port instead of being blocked by pendingMachineSwitchTargetId
    expect(useAppStore.getState().daemonUrl).toBe('http://127.0.0.1:63333');
    expect(apiClient.setConfig).toHaveBeenLastCalledWith('http://127.0.0.1:63333', 'tok-ssh-isolated');
    expect(wsClient.connect).toHaveBeenLastCalledWith('http://127.0.0.1:63333', 'tok-ssh-isolated');
    expect(useAppStore.getState()).toMatchObject({ health: null, patrolStats24h: undefined });

    // Wait for new-port fetches to complete, then resolve STALE old-port responses
    await Promise.resolve();
    oldHealth.resolve(supportedHealth);
    await Promise.resolve();
    resolveInitialWorkspaces({ workspaces: [LOCAL_WS], summaries: {} });
    resolveOldAdapters({
      adapters: [{ id: 'shell', name: 'Stale Old Port', command: 'sh', detected: true }],
      templates: [],
    });
    await switchPromise;
    await Promise.resolve();

    // Old-port adapter & workspace responses must be discarded via incremented workspaceTargetSeq
    expect(useAppStore.getState().daemonUrl).toBe('http://127.0.0.1:63333');
    expect(useAppStore.getState().workspaces.map((w) => w.id)).toEqual([REMOTE_WS.id]);
    expect(useAppStore.getState().adapters.map((a) => a.name)).toEqual(['Codex (New Port)']);
    expect(useAppStore.getState().health).toBe(HEALTH_OK);
    expect(useAppStore.getState().patrolStats24h).toBeUndefined();

    // 3. Slow cold-start syncMachines resolving after an SSH push must NOT clobber ready state
    let resolveSlowList!: (res: {
      activeMachineId: string;
      machines: MachineProfile[];
      runtime: MachineRuntimeState;
    }) => void;
    bridge.listMachines = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveSlowList = resolve;
        }),
    );
    const slowSync = useAppStore.getState().syncMachines();
    useAppStore.getState().handleMachineStateChange({
      activeMachineId: SSH_MACHINE.id,
      runtime: {
        machineId: SSH_MACHINE.id,
        status: 'connected',
        resolvedUrl: 'http://127.0.0.1:64444',
        reconnectAttempt: 0,
      },
      daemonInfo: {
        mode: 'remote',
        embedded: false,
        url: 'http://127.0.0.1:64444',
        daemonUrl: 'http://127.0.0.1:64444',
        authToken: 'tok-ssh-isolated',
        connected: true,
      },
    });
    resolveSlowList({
      activeMachineId: SSH_MACHINE.id,
      machines: [DEFAULT_LOCAL_MACHINE, SSH_MACHINE],
      runtime: { machineId: SSH_MACHINE.id, status: 'connecting', reconnectAttempt: 0 },
    });
    await slowSync;
    expect(useAppStore.getState().daemonUrl).toBe('http://127.0.0.1:64444');
    expect(useAppStore.getState().machineRuntime.status).toBe('connected');

    // 4. Removing an inactive machine concurrently with selectMachine must NOT clobber the active switch
    let resolveRemove!: (res: Awaited<ReturnType<NonNullable<TwentyFourHoursBridge['removeMachine']>>>) => void;
    bridge.removeMachine = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveRemove = resolve;
        }),
    );
    const removePromise = useAppStore.getState().removeMachine(HTTP_MACHINE.id);
    await useAppStore.getState().selectMachine(LOCAL_MACHINE_ID);
    expect(useAppStore.getState().activeMachineId).toBe(LOCAL_MACHINE_ID);

    resolveRemove({
      removedId: HTTP_MACHINE.id,
      machines: [DEFAULT_LOCAL_MACHINE, SSH_MACHINE],
      activeMachineId: SSH_MACHINE.id,
      runtime: { machineId: SSH_MACHINE.id, status: 'connected', resolvedUrl: 'http://127.0.0.1:64444', reconnectAttempt: 0 },
      daemonInfo: { mode: 'remote', embedded: false, url: 'http://127.0.0.1:64444', daemonUrl: 'http://127.0.0.1:64444', connected: true },
    });
    await removePromise;
    expect(useAppStore.getState().activeMachineId).toBe(LOCAL_MACHINE_ID);
    expect(useAppStore.getState().machines.map((m) => m.id)).toEqual([LOCAL_MACHINE_ID, SSH_MACHINE.id]);
  });

  it('gates WS connect and HTTP fetches on status=connected even when error runtime has non-empty resolvedUrl, and surfaces error toast', async () => {
    const { bridge } = createMockDesktopBridge({
      selectMachine: vi.fn(async (machineId: string): Promise<SelectMachineResult> => ({
        activeMachineId: machineId,
        runtime: {
          machineId,
          status: 'error',
          resolvedUrl: 'http://127.0.0.1:54321',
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
      })),
    });
    window.twentyFourHours = bridge;

    vi.mocked(wsClient.connect).mockClear();
    vi.mocked(wsClient.disconnect).mockClear();
    vi.mocked(apiClient.listWorkspaces).mockClear();
    vi.mocked(apiClient.getHealth).mockClear();
    vi.mocked(apiClient.getAdapters).mockClear();

    await useAppStore.getState().selectMachine(SSH_MACHINE.id);

    expect(wsClient.connect).not.toHaveBeenCalled();
    expect(wsClient.disconnect).toHaveBeenCalled();
    expect(apiClient.listWorkspaces).not.toHaveBeenCalled();
    expect(apiClient.getHealth).not.toHaveBeenCalled();
    expect(apiClient.getAdapters).not.toHaveBeenCalled();
    expect(useAppStore.getState().loadingWorkspaces).toBe(false);
    expect(useAppStore.getState().toasts.some((toast) => toast.tone === 'error')).toBe(true);

    // Periodic fetchHealth must also skip while desktop machine is in error state
    await useAppStore.getState().fetchHealth();
    expect(apiClient.getHealth).not.toHaveBeenCalled();
  });

  it('retries unchanged saved machine on create-mode failure, closes modal when renaming offline active machine, and resets persistedMachineId on tab switch', async () => {
    let activeId: string = LOCAL_MACHINE_ID;
    let runtime: MachineRuntimeState = {
      machineId: LOCAL_MACHINE_ID,
      status: 'connected',
      resolvedUrl: 'http://127.0.0.1:24042',
      reconnectAttempt: 0,
    };
    const savedList: MachineProfile[] = [DEFAULT_LOCAL_MACHINE];

    const selectMock = vi.fn(async (machineId: string): Promise<SelectMachineResult> => {
      activeId = machineId;
      runtime = {
        machineId,
        status: 'error',
        resolvedUrl: 'http://127.0.0.1:54321',
        errorCode: 'remote_daemon_unreachable',
        errorMessage: 'Connection refused',
        reconnectAttempt: 0,
      };
      return {
        activeMachineId: activeId,
        runtime: { ...runtime },
        daemonInfo: {
          mode: 'remote',
          embedded: false,
          url: 'http://127.0.0.1:54321',
          daemonUrl: 'http://127.0.0.1:54321',
          connected: false,
        },
      };
    });

    const saveMock = vi.fn(async (input: SaveMachineInput) => {
      const id = input.id ?? `mach-${savedList.length + 1}`;
      const saved: MachineProfile =
        input.kind === 'ssh'
          ? { id, kind: 'ssh', name: input.name || input.sshTarget, sshTarget: input.sshTarget, remotePort: input.remotePort ?? 24042 }
          : { id, kind: 'http', name: input.name || input.url, url: input.url };
      const idx = savedList.findIndex((m) => m.id === id);
      if (idx >= 0) savedList[idx] = saved;
      else savedList.push(saved);
      // Mimics real main process when connectionChanged === false (omits daemonInfo)
      return {
        machine: { ...saved },
        machines: savedList.map((m) => ({ ...m })),
        activeMachineId: activeId,
        runtime: { ...runtime },
      };
    });

    const { bridge } = createMockDesktopBridge({
      saveMachine: saveMock,
      selectMachine: selectMock,
    });
    window.twentyFourHours = bridge;

    await act(async () => {
      useAppStore.setState({
        machines: savedList,
        addMachineModalOpen: true,
        editingMachine: null,
      });
      root.render(createElement(AddMachineModal));
    });

    // 1. First create + connect fails -> persistedMachineId recorded, modal stays open
    await setInputValue(byTestId<HTMLInputElement>('ssh-target-input'), 'dev@10.0.0.12');
    await act(async () => byTestId('save-machine-submit').click());
    expect(selectMock).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().addMachineModalOpen).toBe(true);

    // 2. Click submit AGAIN without changing any field -> MUST retry selectMachine instead of deadlocking
    await act(async () => byTestId('save-machine-submit').click());
    expect(selectMock).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().addMachineModalOpen).toBe(true);

    // 3. Switch tab from SSH to HTTP -> resets persistedMachineId so new HTTP machine does NOT reuse SSH id
    await act(async () => byTestId('machine-tab-http').click());
    await setInputValue(byTestId<HTMLInputElement>('http-url-input'), 'https://fresh.example.com:24042');
    selectMock.mockResolvedValueOnce({
      activeMachineId: 'mach-3',
      runtime: {
        machineId: 'mach-3',
        status: 'connected',
        resolvedUrl: 'https://fresh.example.com:24042',
        reconnectAttempt: 0,
      },
      daemonInfo: {
        mode: 'remote',
        embedded: false,
        url: 'https://fresh.example.com:24042',
        daemonUrl: 'https://fresh.example.com:24042',
        connected: true,
      },
    });
    await act(async () => byTestId('save-machine-submit').click());
    const httpSaveArg = saveMock.mock.calls.at(-1)?.[0];
    expect(httpSaveArg).toEqual(
      expect.objectContaining({ kind: 'http', url: 'https://fresh.example.com:24042' }),
    );
    expect(httpSaveArg?.id).toBeUndefined();
    expect(useAppStore.getState().addMachineModalOpen).toBe(false);

    // 4. Editing an offline active machine and renaming ONLY closes modal cleanly
    const offlineActive: MachineProfile = savedList.find((m) => m.id === 'mach-2')!;
    activeId = offlineActive.id;
    runtime = {
      machineId: offlineActive.id,
      status: 'error',
      errorCode: 'ssh_failed',
      errorMessage: 'Connection refused',
      reconnectAttempt: 0,
    };
    await act(async () => {
      useAppStore.setState({
        activeMachineId: offlineActive.id,
        machineRuntime: runtime,
        addMachineModalOpen: true,
        editingMachine: offlineActive,
      });
      root.render(createElement(AddMachineModal));
    });
    await act(async () => byTestId('ssh-advanced-toggle').click());
    await setInputValue(byTestId<HTMLInputElement>('machine-name-input'), 'Renamed Offline Box');
    await act(async () => byTestId('save-machine-submit').click());
    expect(useAppStore.getState().addMachineModalOpen).toBe(false);
  });

  it('displays TWENTYFOUR_REMOTE_URL env session as remote HTTP without loopback disclosure, uses --bg-rail, isolates desktop initializers from localStorage, and clears daemonInfo on omit', async () => {
    const { bridge } = createMockDesktopBridge({
      daemonUrl: '',
      getDaemonUrl: () => '',
      authToken: undefined,
    });
    window.twentyFourHours = bridge;
    window.localStorage.setItem('24hours:daemonUrl', 'http://stale-browser.example.com:24042');
    window.localStorage.setItem('24hours:authToken', 'stale-browser-token');

    // Desktop bridge present: initializers must NOT fall back to browser localStorage
    expect(resolveInitialDaemonUrl()).toBe('');
    expect(resolveInitialAuthToken()).toBe('');

    // TWENTYFOUR_REMOTE_URL env override: activeMachineId='local' but daemonInfo.mode='remote'
    await act(async () => {
      useAppStore.setState({
        machines: [DEFAULT_LOCAL_MACHINE],
        activeMachineId: LOCAL_MACHINE_ID,
        daemonUrl: 'http://127.0.0.1:19999',
        daemonInfo: {
          mode: 'remote',
          embedded: false,
          url: 'http://127.0.0.1:19999',
          daemonUrl: 'http://127.0.0.1:19999',
          connected: true,
        },
        machineRuntime: {
          machineId: LOCAL_MACHINE_ID,
          status: 'connected',
          resolvedUrl: 'http://127.0.0.1:19999',
          reconnectAttempt: 0,
        },
        railCollapsed: true,
      });
      root.render(
        createElement(
          'div',
          null,
          createElement(SidebarRail, { mobileOpen: false, onCloseMobile: vi.fn() }),
          createElement(DaemonConnectionSection),
        ),
      );
    });

    const switcher = byTestId('sidebar-machine-switcher');
    expect(switcher.dataset.machineKind).toBe('http');
    expect(switcher.getAttribute('title')).toContain('127.0.0.1:19999');
    expect(switcher.getAttribute('title')).not.toContain('Local ·');
    // Collapsed dot uses --bg-rail instead of non-existent --bg-sidebar
    const dotClass = byTestId('sidebar-machine-status-dot').className;
    expect(dotClass).toContain('ring-[var(--bg-rail)]');
    expect(dotClass).not.toContain('--bg-sidebar');

    // Settings page shows remote HTTP target and hides local-only loopback disclosure
    expect(byTestId('active-machine-card').textContent).toContain('127.0.0.1:19999');
    expect(byTestId('active-machine-card').textContent).toContain('HTTP');
    expect(host.querySelector('[data-testid="localhost-remote-callout"]')).toBeNull();

    // handleMachineStateChange switching machines without daemonInfo must fall back to null (never inherit old daemonInfo)
    await act(async () => {
      useAppStore.getState().handleMachineStateChange({
        activeMachineId: SSH_MACHINE.id,
        runtime: {
          machineId: SSH_MACHINE.id,
          status: 'connecting',
          reconnectAttempt: 0,
        },
        daemonInfo: undefined as unknown as NonNullable<MachineStateChangeEvent['daemonInfo']>,
      });
    });
    expect(useAppStore.getState().activeMachineId).toBe(SSH_MACHINE.id);
    expect(useAppStore.getState().daemonInfo).toBeNull();
  });

  it('preserves per-protocol persistedMachineId across HTTP->SSH->HTTP tab roundtrip so retrying does not duplicate records', async () => {
    const savedList: MachineProfile[] = [DEFAULT_LOCAL_MACHINE];
    let activeId: string = LOCAL_MACHINE_ID;
    let runtime: MachineRuntimeState = {
      machineId: LOCAL_MACHINE_ID,
      status: 'connected',
      resolvedUrl: 'http://127.0.0.1:24042',
      reconnectAttempt: 0,
    };

    const saveMock = vi.fn(async (input: SaveMachineInput) => {
      const id = input.id ?? `mach-${savedList.length + 1}`;
      const saved: MachineProfile =
        input.kind === 'http'
          ? { id, kind: 'http', name: input.name || input.url, url: input.url }
          : { id, kind: 'ssh', name: input.name || input.sshTarget, sshTarget: input.sshTarget, remotePort: input.remotePort ?? 24042 };
      const idx = savedList.findIndex((m) => m.id === id);
      if (idx >= 0) savedList[idx] = saved;
      else savedList.push(saved);
      return {
        machine: { ...saved },
        machines: savedList.map((m) => ({ ...m })),
        activeMachineId: activeId,
        runtime: { ...runtime },
      };
    });

    const selectMock = vi
      .fn<NonNullable<TwentyFourHoursBridge['selectMachine']>>()
      .mockImplementationOnce(async (machineId) => {
        activeId = machineId;
        runtime = {
          machineId,
          status: 'error',
          resolvedUrl: 'https://retry-http.example.com:24042',
          errorCode: 'remote_daemon_unreachable',
          errorMessage: '503 Service Unavailable',
          reconnectAttempt: 0,
        };
        return {
          activeMachineId: activeId,
          runtime: { ...runtime },
          daemonInfo: {
            mode: 'remote',
            embedded: false,
            url: 'https://retry-http.example.com:24042',
            daemonUrl: 'https://retry-http.example.com:24042',
            connected: false,
          },
        };
      })
      .mockImplementationOnce(async (machineId) => {
        activeId = machineId;
        runtime = {
          machineId,
          status: 'connected',
          resolvedUrl: 'https://retry-http.example.com:24042',
          reconnectAttempt: 0,
        };
        return {
          activeMachineId: activeId,
          runtime: { ...runtime },
          daemonInfo: {
            mode: 'remote',
            embedded: false,
            url: 'https://retry-http.example.com:24042',
            daemonUrl: 'https://retry-http.example.com:24042',
            connected: true,
          },
        };
      });

    const { bridge } = createMockDesktopBridge({
      saveMachine: saveMock,
      selectMachine: selectMock,
    });
    window.twentyFourHours = bridge;

    await act(async () => {
      useAppStore.setState({
        machines: savedList,
        addMachineModalOpen: true,
        editingMachine: null,
      });
      root.render(createElement(AddMachineModal));
    });

    // 1. Create HTTP machine -> saves mach-2, connect fails (503)
    await act(async () => byTestId('machine-tab-http').click());
    await setInputValue(byTestId<HTMLInputElement>('http-url-input'), 'https://retry-http.example.com:24042');
    await act(async () => byTestId('save-machine-submit').click());
    expect(savedList.filter((m) => m.kind === 'http')).toHaveLength(1);
    expect(useAppStore.getState().addMachineModalOpen).toBe(true);

    // 2. Switch to SSH tab, then switch BACK to HTTP tab and retry unchanged form
    await act(async () => byTestId('machine-tab-ssh').click());
    await act(async () => byTestId('machine-tab-http').click());
    await act(async () => byTestId('save-machine-submit').click());

    // Must reuse mach-2 in place instead of creating a duplicate HTTP record
    expect(saveMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'mach-2',
        kind: 'http',
        url: 'https://retry-http.example.com:24042',
      }),
    );
    expect(savedList.filter((m) => m.kind === 'http')).toHaveLength(1);
    expect(useAppStore.getState().addMachineModalOpen).toBe(false);
  });

  it('shows real env remote host and reconnect toast when TWENTYFOUR_REMOTE_URL (envOverride=true) overrides a saved SSH machine, without falsely marking saved machines Active', async () => {
    const envUrl = 'https://env-override.example.com:40142';
    const { bridge } = createMockDesktopBridge({
      reconnectMachine: vi.fn(async (): Promise<SelectMachineResult> => ({
        activeMachineId: SSH_MACHINE.id,
        runtime: {
          machineId: SSH_MACHINE.id,
          status: 'connected',
          resolvedUrl: envUrl,
          reconnectAttempt: 0,
          envOverride: true,
        },
        daemonInfo: {
          mode: 'remote',
          embedded: false,
          url: envUrl,
          daemonUrl: envUrl,
          connected: true,
        },
      })),
    });
    window.twentyFourHours = bridge;

    await act(async () => {
      useAppStore.setState({
        machines: [DEFAULT_LOCAL_MACHINE, SSH_MACHINE, HTTP_MACHINE],
        activeMachineId: SSH_MACHINE.id,
        daemonUrl: envUrl,
        daemonInfo: {
          mode: 'remote',
          embedded: false,
          url: envUrl,
          daemonUrl: envUrl,
          connected: true,
        },
        machineRuntime: {
          machineId: SSH_MACHINE.id,
          status: 'connected',
          resolvedUrl: envUrl,
          reconnectAttempt: 0,
          envOverride: true,
        },
        toasts: [],
      });
      root.render(
        createElement(
          'div',
          null,
          createElement(SidebarRail, { mobileOpen: false, onCloseMobile: vi.fn() }),
          createElement(DaemonConnectionSection),
        ),
      );
    });

    // Sidebar and Active Card show real env remote host, NOT the previously saved SSH machine or Local
    expect(byTestId('sidebar-machine-switcher').textContent).toContain('env-override.example.com:40142');
    expect(byTestId('sidebar-machine-switcher').textContent).not.toContain('Home Linux Box');
    expect(byTestId('active-machine-card').textContent).toContain('env-override.example.com:40142');
    expect(byTestId('active-machine-card').textContent).not.toContain('Home Linux Box');

    // Saved machines list does NOT falsely badge Local or previously saved SSH machine as Active
    expect(byTestId(`saved-machine-row-${LOCAL_MACHINE_ID}`).textContent).not.toContain('Active');
    expect(byTestId(`saved-machine-row-${SSH_MACHINE.id}`).textContent).not.toContain('Active');
    expect(byTestId(`machine-connect-${LOCAL_MACHINE_ID}`)).toBeTruthy();
    expect(byTestId(`machine-connect-${SSH_MACHINE.id}`)).toBeTruthy();

    // Reconnect toast must display the real env remote host, never Local or shadowed SSH machine name
    await act(async () => {
      await useAppStore.getState().reconnectMachine();
    });
    const toastTitles = useAppStore.getState().toasts.map((toast) => toast.title);
    expect(toastTitles).toContain('Reconnected to env-override.example.com:40142');
    expect(toastTitles.some((title) => title.includes('Home Linux Box') || title.includes('Local'))).toBe(false);
  });
});
