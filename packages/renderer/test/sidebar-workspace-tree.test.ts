// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListWorkspacesResponse, PaneRuntimeState, WorkspaceConfig } from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { SidebarRail } from '../src/components/layout/SidebarRail';
import { PANE_STATUS_META } from '../src/utils/format';
import { resetWorkspaceSync, useAppStore } from '../src/store/appStore';

function workspace(id: string, name: string): WorkspaceConfig {
  return {
    id,
    name,
    repoPath: `/tmp/${id}`,
    defaultBranch: 'main',
    worktreeEnabled: true,
    maxReviewRounds: 2,
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    verifyCommands: [],
    panes: [{
      id: `${id}-dev`,
      workspaceId: id,
      name: 'Dev',
      role: 'dev',
      adapterId: 'shell',
      permissionScope: 'workspace-write',
      autoRestart: false,
      persistent: false,
      order: 0,
    }],
    patrols: [],
    autoStartPanes: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function item(id: string): HTMLElement {
  const node = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (!node) throw new Error(`Missing sidebar item ${id}`);
  return node;
}

function click(id: string) {
  act(() => item(id).click());
}

const expansionKey = '24hours:sidebarExpandedWorkspaces';

function expanded(workspaceId: string) {
  return item(`workspace-option-${workspaceId}`).getAttribute('aria-expanded');
}

function pressKey(id: string, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  act(() => {
    item(id).dispatchEvent(event);
  });
  return event;
}

const alpha = workspace('alpha', 'Alpha');
const beta = workspace('beta', 'Beta');
const gamma = workspace('gamma', 'Gamma');
const betaRuntime: PaneRuntimeState = {
  paneId: 'beta-dev',
  workspaceId: 'beta',
  name: 'Dev',
  role: 'dev',
  adapterId: 'shell',
  status: 'blocked',
  statusSource: 'hook',
  cwd: beta.repoPath,
  cols: 100,
  rows: 30,
  restartCount: 0,
  stalled: false,
};

describe('sidebar workspace tree', () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalState = useAppStore.getInitialState();
  const selectWorkspace = vi.fn().mockResolvedValue(undefined);
  const jumpToWorkspacePane = vi.fn().mockResolvedValue(undefined);
  const onCloseMobile = vi.fn();

  function render(mobileOpen = false) {
    act(() => root.render(createElement(SidebarRail, { mobileOpen, onCloseMobile })));
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({
      locale: 'en',
      railCollapsed: false,
      activeView: 'panes',
      activeWorkspaceId: alpha.id,
      activeWorkspace: alpha,
      workspaces: [alpha, beta, gamma],
      workspaceSummaries: {
        beta: { runningPaneCount: 1, openTaskCount: 0, enabledPatrolCount: 0, readyTaskCount: 2, panes: [betaRuntime] },
        gamma: { runningPaneCount: 0, openTaskCount: 0, enabledPatrolCount: 0, readyTaskCount: 1 },
      },
      selectWorkspace,
      jumpToWorkspacePane,
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    resetWorkspaceSync();
    useAppStore.setState(originalState, true);
    localStorage.clear();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps explicit expansion and collapse across selection changes and remounts after invalid storage', () => {
    localStorage.setItem(expansionKey, '{invalid');
    render();
    expect(host.querySelector('[data-testid^="workspace-toggle-"]')).toBeNull();
    expect(expanded('alpha')).toBe('true');
    expect(expanded('beta')).toBe('false');
    const betaGroup = document.getElementById('workspace-agents-beta')!;
    expect(betaGroup.hasAttribute('inert')).toBe(true);
    expect(betaGroup.getAttribute('aria-hidden')).toBe('true');
    expect(betaGroup.classList.contains('grid-rows-[0fr]')).toBe(true);
    // Isolated directory flag lives only in tooltip; expanded workspace row omits persistent `wt` badge
    expect(item('workspace-option-alpha').textContent).not.toContain('wt');
    expect(item('workspace-option-alpha').title).toContain('· Isolated');
    expect(item('workspace-option-alpha').title).not.toContain('worktree');

    act(() => useAppStore.setState({ locale: 'zh-CN' }));
    expect(item('workspace-option-alpha').title).toContain('· 独立目录');
    expect(item('workspace-option-alpha').title).not.toContain('worktree');
    act(() => useAppStore.setState({ locale: 'en' }));

    // Whole-row click collapses currently selected Alpha; ArrowRight expands unselected Beta in place
    click('workspace-option-alpha');
    pressKey('workspace-option-beta', 'ArrowRight');
    act(() => useAppStore.setState({ activeWorkspaceId: gamma.id, activeWorkspace: gamma }));
    expect(expanded('alpha')).toBe('false');
    expect(expanded('beta')).toBe('true');
    expect(expanded('gamma')).toBe('true');

    act(() => root.unmount());
    root = createRoot(host);
    useAppStore.setState({ activeWorkspaceId: alpha.id, activeWorkspace: alpha });
    render();
    expect(expanded('alpha')).toBe('false');
    expect(expanded('beta')).toBe('true');
    expect(expanded('gamma')).toBe('false');
  });

  it('persists batched toggles across workspaces and applies repeated toggles in order', () => {
    render();
    act(() => {
      item('workspace-option-alpha').click();
      item('workspace-option-beta').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      item('workspace-option-beta').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    });
    expect(expanded('alpha')).toBe('false');
    expect(expanded('beta')).toBe('false');
    expect(JSON.parse(localStorage.getItem(expansionKey)!)).toEqual({ alpha: false, beta: false });
  });

  it('expands background agents via ArrowRight and toggles active row without dismissing mobile drawer, then jumps to the clicked pane', () => {
    render(true);
    // Clicking already-selected Alpha in panes view toggles in place without closing mobile drawer
    click('workspace-option-alpha');
    expect(expanded('alpha')).toBe('false');
    expect(selectWorkspace).not.toHaveBeenCalled();
    expect(onCloseMobile).not.toHaveBeenCalled();
    click('workspace-option-alpha');
    expect(expanded('alpha')).toBe('true');
    expect(onCloseMobile).not.toHaveBeenCalled();

    // ArrowRight expands unselected Beta without switching or closing drawer
    pressKey('workspace-option-beta', 'ArrowRight');
    expect(expanded('beta')).toBe('true');
    expect(item('workspace-option-alpha').getAttribute('aria-current')).toBe('true');
    expect(selectWorkspace).not.toHaveBeenCalled();
    expect(onCloseMobile).not.toHaveBeenCalled();

    const group = document.getElementById('workspace-agents-beta');
    expect(group?.getAttribute('aria-label')).toBe('Agents in Beta');
    expect(group?.hasAttribute('inert')).toBe(false);
    expect(group?.getAttribute('aria-hidden')).toBeNull();
    expect(group?.contains(item('live-agent-beta-dev'))).toBe(true);
    click('live-agent-beta-dev');
    expect(onCloseMobile).toHaveBeenCalledOnce();
    expect(jumpToWorkspacePane).toHaveBeenCalledWith('beta', 'beta-dev');
  });

  it.each([false, true])('distinguishes aggregate status shapes with railCollapsed=%s', (railCollapsed) => {
    useAppStore.setState(({ workspaceSummaries }) => ({
      railCollapsed,
      panes: [{ ...betaRuntime, paneId: 'alpha-dev', workspaceId: 'alpha', status: 'working' }],
      workspaceSummaries: {
        ...workspaceSummaries,
        gamma: {
          ...workspaceSummaries.gamma!,
          panes: [{ ...betaRuntime, paneId: 'gamma-dev', workspaceId: 'gamma', status: 'waiting_input' }],
        },
      },
    }));
    render();

    const blocked = item('workspace-row-beta').querySelector('[title="Agent status: Blocked"]')!;
    const waiting = item('workspace-row-gamma').querySelector('[title="Agent status: Waiting Input"]')!;
    const working = item('workspace-row-alpha').querySelector('[title="Agent status: Working"]')!;
    expect(blocked.classList.contains('rotate-45')).toBe(true);
    expect(blocked.className).toContain(railCollapsed ? 'size-[8px]' : 'size-[7px]');
    expect(waiting.classList.contains('rounded-full')).toBe(true);
    expect(waiting.classList.contains('border-2')).toBe(true);
    expect(working.classList.contains('rounded-full')).toBe(true);
    expect(working.classList.contains('border-2')).toBe(false);
    expect(working.classList.contains('status-pulse-working')).toBe(true);
  });

  it('puts aggregate or ready status on workspace avatars in the narrow rail', () => {
    useAppStore.setState({ railCollapsed: true });
    render();
    const workspaceButton = item('workspace-option-beta');
    const label = 'Beta (Alt+2) · 1/1 active · 2 ready to merge · Agent status: Blocked';
    expect(workspaceButton.getAttribute('aria-label')).toBe(label);
    expect(workspaceButton.title).toContain(label);
    const status = workspaceButton.querySelector('[title="Agent status: Blocked"]');
    expect(status?.parentElement?.textContent).toBe('B');
    const ready = item('workspace-option-gamma').querySelector('[title="1 ready to merge"]');
    expect(ready?.parentElement?.textContent).toBe('G');
    expect(ready?.classList.contains('bg-emerald-700')).toBe(true);
    expect(ready?.classList.contains('dark:bg-emerald-500')).toBe(true);
    expect(host.querySelector('[data-testid^="workspace-toggle-"]')).toBeNull();
    expect(host.querySelector('[data-testid^="live-agent-"]')).toBeNull();
    expect(host.querySelector('[data-testid="sidebar-live-agents"]')).toBeNull();
  });

  it('reflects live workspace and background pane changes in the mounted sidebar', () => {
    const external = workspace('delta', 'External workspace');
    const emit = (action: 'created' | 'updated' | 'deleted', workspace?: WorkspaceConfig) => {
      act(() => useAppStore.getState().handleWsEvent({
        type: 'workspace:updated', workspaceId: external.id, action, workspace, ts: external.updatedAt,
      }));
    };
    render();
    emit('created', external);
    expect(item('workspace-option-delta').getAttribute('aria-label')).toContain('External workspace');
    expect(item('workspace-option-alpha').getAttribute('aria-current')).toBe('true');
    pressKey('workspace-option-delta', 'ArrowRight');
    expect(item('live-agent-delta-dev').textContent).toContain('Dev');

    const renamed = { ...external, name: 'Renamed external', panes: [
      { ...external.panes[0]!, name: 'Lead agent' },
      { ...external.panes[0]!, id: 'delta-review', name: 'Second agent', order: 1 },
    ] };
    emit('updated', renamed);
    expect(item('workspace-option-delta').getAttribute('aria-label')).toContain('Renamed external');
    expect(item('live-agent-delta-dev').textContent).toContain('Lead agent');
    expect(item('live-agent-delta-review').textContent).toContain('Second agent');

    emit('updated', { ...renamed, panes: [renamed.panes[1]!] });
    expect(host.querySelector('[data-testid="live-agent-delta-dev"]')).toBeNull();
    expect(item('live-agent-delta-review').textContent).toContain('Second agent');
    emit('deleted');
    expect(host.querySelector('[data-testid="workspace-option-delta"]')).toBeNull();
    expect(item('workspace-option-alpha').getAttribute('aria-current')).toBe('true');
    expect(selectWorkspace).not.toHaveBeenCalled();
  });

  it('keeps the live workspace and running badge when a delayed list updates the mounted sidebar', async () => {
    const delta = workspace('delta', 'Live workspace');
    const list = Promise.withResolvers<ListWorkspacesResponse>();
    vi.spyOn(apiClient, 'listWorkspaces').mockReturnValueOnce(list.promise);
    render();
    const pending = useAppStore.getState().refreshWorkspaceSummaries();
    act(() => {
      const { handleWsEvent } = useAppStore.getState();
      handleWsEvent({ type: 'workspace:updated', workspaceId: delta.id, action: 'created', workspace: delta, ts: delta.updatedAt });
      handleWsEvent({
        type: 'pty:status', workspaceId: beta.id, paneId: betaRuntime.paneId,
        state: { ...betaRuntime, status: 'working' }, ts: beta.updatedAt,
      });
    });
    pressKey('workspace-option-beta', 'ArrowRight');

    await act(async () => {
      list.resolve({
        workspaces: [alpha, beta],
        summaries: { beta: { runningPaneCount: 0, openTaskCount: 0, enabledPatrolCount: 0, panes: [{ ...betaRuntime, status: 'exited' }] } },
      });
      await pending;
    });

    expect(item('workspace-option-alpha').getAttribute('aria-current')).toBe('true');
    expect(item('workspace-option-delta').getAttribute('aria-label')).toContain('Live workspace');
    expect(host.querySelector('[data-testid="workspace-option-gamma"]')).toBeNull();
    expect(item('workspace-option-beta').getAttribute('aria-label')).toContain('1/1 active');
    expect(item('live-agent-beta-dev').textContent).toContain('Working');
  });

  it('keeps fixed right-column status+duration semantics and shows #seq, statusDetail summary, and full tooltip', () => {
    const now = Date.now();
    const alphaWithReview: WorkspaceConfig = {
      ...alpha,
      panes: [
        ...alpha.panes,
        {
          id: 'alpha-rev',
          workspaceId: 'alpha',
          name: 'Review A',
          role: 'review',
          adapterId: 'shell',
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: true,
          order: 1,
        },
      ],
    };

    useAppStore.setState({
      activeWorkspace: alphaWithReview,
      workspaces: [alphaWithReview, beta, gamma],
      panes: [
        {
          paneId: 'alpha-dev',
          workspaceId: 'alpha',
          name: 'Dev',
          role: 'dev',
          adapterId: 'shell',
          status: 'working',
          statusSource: 'hook',
          activeTaskId: 't-52',
          cols: 100,
          rows: 30,
          restartCount: 0,
          stalled: false,
        },
        {
          paneId: 'alpha-rev',
          workspaceId: 'alpha',
          name: 'Review A',
          role: 'review',
          adapterId: 'shell',
          status: 'waiting_input',
          statusSource: 'hook',
          activeTaskId: 't-52',
          statusDetail: 'Confirm R1 findings before approving',
          cols: 100,
          rows: 30,
          restartCount: 0,
          stalled: false,
        },
      ],
      tasks: [
        {
          id: 't-52',
          workspaceId: 'alpha',
          seq: 52,
          title: 'Pane controls and live state',
          description: '',
          status: 'review',
          priority: 'high',
          source: 'cli',
          labels: [],
          archived: false,
          reviewRound: 0,
          maxReviewRounds: 2,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      paneStatusSince: {
        'alpha-dev': now - 3 * 60_000,
        'alpha-rev': now - 2 * 60_000,
      },
    });

    render();

    // Shared active task #52 is pinned ONCE at the top of the workspace spine (zero duplicate row echo)
    const pinnedTask = item('workspace-active-task-alpha');
    expect(item('workspace-active-task-seq-alpha').textContent).toBe('#52');
    expect(item('workspace-active-task-title-alpha').textContent).toBe('Pane controls and live state');
    expect(pinnedTask.title).toContain('#52');
    expect(pinnedTask.title).toContain('Pane controls and live state');

    // Right column consistently keeps BOTH status label and duration with unified emerald working hue
    expect(item('live-agent-status-alpha-dev').textContent).toBe('Working');
    expect(item('live-agent-status-alpha-dev').className).toContain('text-emerald-700');
    expect(item('live-agent-status-alpha-dev').className).toContain('dark:text-emerald-400');
    expect(item('live-agent-duration-alpha-dev').textContent).toBe('3m');
    expect(host.querySelector('[data-testid="live-agent-task-alpha-dev"]')).toBeNull();
    expect(host.querySelector('[data-testid="live-agent-detail-alpha-dev"]')).toBeNull();
    expect(item('live-agent-alpha-dev').title).toContain('Working · 3m');
    expect(item('live-agent-alpha-dev').title).toContain('#52 Pane controls and live state');

    // Background Review A omits duplicate #52 while keeping waiting_input + 2m, exclusive statusDetail, and full tooltip
    expect(item('live-agent-status-alpha-rev').textContent).toBe('Waiting Input');
    expect(item('live-agent-duration-alpha-rev').textContent).toBe('2m');
    expect(host.querySelector('[data-testid="live-agent-task-alpha-rev"]')).toBeNull();
    expect(item('live-agent-detail-alpha-rev').textContent).toBe('Confirm R1 findings before approving');
    expect(item('live-agent-alpha-rev').title).toContain('#52 Pane controls and live state');
    expect(item('live-agent-alpha-rev').title).toContain('Confirm R1 findings before approving');

    // Transitioning to idle cleanly swaps to quiet Idle without stale duration, task chip, or subtitle
    act(() => {
      useAppStore.getState().handleWsEvent({
        type: 'pty:status',
        workspaceId: 'alpha',
        paneId: 'alpha-dev',
        state: {
          paneId: 'alpha-dev',
          workspaceId: 'alpha',
          name: 'Dev',
          role: 'dev',
          adapterId: 'shell',
          status: 'idle',
          statusSource: 'hook',
          activeTaskId: 't-52',
          cols: 100,
          rows: 30,
          restartCount: 0,
          stalled: false,
        },
        ts: new Date().toISOString(),
      });
    });
    expect(item('live-agent-status-alpha-dev').textContent).toBe('Idle');
    expect(item('live-agent-status-alpha-dev').className).toContain('text-[var(--text-faint)]');
    expect(host.querySelector('[data-testid="live-agent-duration-alpha-dev"]')).toBeNull();
    expect(host.querySelector('[data-testid="live-agent-task-alpha-dev"]')).toBeNull();
    expect(host.querySelector('[data-testid="live-agent-detail-alpha-dev"]')).toBeNull();
  });

  it('hides daemon-status across linux, darwin, and win32 whenever daemon and ws are healthy (local or remote) and reveals it only on offline or ws disconnect', () => {
    const openSettingsTab = vi.fn();
    const platformCases = [
      { platform: 'linux', navPlatform: 'Linux x86_64' },
      { platform: 'darwin', navPlatform: 'MacIntel' },
      { platform: 'win32', navPlatform: 'Win32' },
    ] as const;

    for (const { navPlatform } of platformCases) {
      const platformSpy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(navPlatform);
      try {
        for (const daemonUrl of ['http://127.0.0.1:24042', 'http://10.0.0.8:24042']) {
          useAppStore.setState({
            daemonUrl,
            health: { ok: true, pid: 1, port: 24042, version: '0.1.0', uptimeSec: 10 },
            wsStatus: 'connected',
            railCollapsed: false,
            openSettingsTab,
          });
          render();
          expect(host.querySelector('[data-testid="daemon-status"]')).toBeNull();
          // With zero patrols on panes view, minimal healthy footer has 3 rows (Alerts + Machine Switcher + Settings)
          expect((item('sidebar-footer').firstElementChild as HTMLElement).children).toHaveLength(3);
          expect(item('sidebar-machine-switcher')).toBeTruthy();
          expect(item('theme-toggle')).toBeTruthy();

          act(() => useAppStore.setState({ railCollapsed: true }));
          expect(host.querySelector('[data-testid="daemon-status"]')).toBeNull();
          expect(item('theme-toggle')).toBeTruthy();
        }
      } finally {
        platformSpy.mockRestore();
      }
    }

    // WS reconnecting reveals status as an extra footer row and opens daemon settings on click
    act(() => useAppStore.setState({
      daemonUrl: 'http://10.0.0.8:24042',
      health: { ok: true, pid: 1, port: 24042, version: '0.1.0', uptimeSec: 10 },
      railCollapsed: false,
      wsStatus: 'reconnecting',
    }));
    expect((item('sidebar-footer').firstElementChild as HTMLElement).children).toHaveLength(4);
    expect(item('daemon-status').textContent).toContain('Reconnecting…');
    click('daemon-status');
    expect(openSettingsTab).toHaveBeenCalledWith('daemon');

    // Offline reveals status
    act(() => useAppStore.setState({
      health: { ok: false, pid: 1, port: 24042, version: '0.1.0', uptimeSec: 10 },
      wsStatus: 'connected',
    }));
    expect(item('daemon-status').textContent).toContain('Service offline');

    // Recovering to healthy hides daemon-status back to the 3-row minimal footer even on remote URL
    act(() => useAppStore.setState({
      health: { ok: true, pid: 1, port: 24042, version: '0.1.0', uptimeSec: 10 },
      wsStatus: 'connected',
    }));
    expect(host.querySelector('[data-testid="daemon-status"]')).toBeNull();
    expect((item('sidebar-footer').firstElementChild as HTMLElement).children).toHaveLength(3);
  });

  it('provides fixed-slot 0px-shift workspace quick menu with inline rename, policy navigation, and ConfirmDialog delete', async () => {
    const promptSpy = vi.fn();
    vi.stubGlobal('prompt', promptSpy);
    const openSettingsTab = vi.fn();
    const renameWorkspace = vi.fn().mockResolvedValue(undefined);
    const deleteWorkspace = vi.fn().mockResolvedValue(undefined);
    const navigateToWorkspace = vi.fn(async (_wsId: string | undefined, navigate: () => void) => {
      navigate();
    });
    useAppStore.setState({
      openSettingsTab,
      renameWorkspace,
      deleteWorkspace,
      navigateToWorkspace,
    });

    render();

    // Menu trigger crossfades concentrically over right slot on fine pointers & flows side-by-side at 44x44 on touch
    const triggerA = item('sidebar-workspace-menu-trigger-alpha');
    expect(triggerA.classList.contains('workspace-menu-trigger')).toBe(true);
    expect(triggerA.classList.contains('opacity-0')).toBe(true);
    expect(triggerA.classList.contains('pointer-events-none')).toBe(true);
    expect(triggerA.classList.contains('group-hover/ws:opacity-100')).toBe(true);
    expect(triggerA.classList.contains('group-hover/ws:pointer-events-auto')).toBe(true);
    expect(triggerA.classList.contains('focus-visible:opacity-100')).toBe(true);
    expect(triggerA.classList.contains('focus-visible:pointer-events-auto')).toBe(true);
    expect(triggerA.classList.contains('group-focus-within/ws:opacity-100')).toBe(false);
    expect(triggerA.className).toContain('absolute right-1 top-1/2');
    expect(triggerA.classList.contains('pointer-coarse:static')).toBe(true);
    expect(triggerA.classList.contains('pointer-coarse:min-h-[44px]')).toBe(true);
    expect(triggerA.classList.contains('pointer-coarse:min-w-[44px]')).toBe(true);
    expect(triggerA.classList.contains('pointer-coarse:min-h-11')).toBe(false);
    expect(triggerA.classList.contains('pointer-coarse:min-w-11')).toBe(false);
    expect(triggerA.classList.contains('pointer-coarse:opacity-100')).toBe(true);
    expect(triggerA.className).not.toMatch(/\bmax-w-0\b|\bw-0\b/);

    // 1. Inline rename (never window.prompt)
    click('sidebar-workspace-menu-trigger-alpha');
    expect(item('sidebar-workspace-menu-alpha').getAttribute('role')).toBe('menu');
    click('sidebar-workspace-menu-rename-alpha');
    expect(promptSpy).not.toHaveBeenCalled();

    const renameInput = item('sidebar-workspace-rename-input-alpha') as HTMLInputElement;
    expect(document.activeElement).toBe(renameInput);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(renameInput, 'Alpha Renamed');
      renameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      item('sidebar-workspace-rename-save-alpha').click();
      await Promise.resolve();
    });
    expect(renameWorkspace).toHaveBeenCalledExactlyOnceWith('alpha', 'Alpha Renamed');

    // 2. Open Guardrails & Policy (both active and inactive workspace)
    click('sidebar-workspace-menu-trigger-alpha');
    await act(async () => {
      item('sidebar-workspace-menu-policy-alpha').click();
      await Promise.resolve();
    });
    expect(openSettingsTab).toHaveBeenCalledWith('policy');

    openSettingsTab.mockClear();
    click('sidebar-workspace-menu-trigger-beta');
    await act(async () => {
      item('sidebar-workspace-menu-policy-beta').click();
      await Promise.resolve();
    });
    expect(navigateToWorkspace).toHaveBeenCalledWith('beta', expect.any(Function));
    expect(openSettingsTab).toHaveBeenCalledWith('policy');

    // 3. Delete workspace via ConfirmDialog
    click('sidebar-workspace-menu-trigger-gamma');
    click('sidebar-workspace-menu-delete-gamma');
    const dialog = item('confirm-dialog');
    expect(dialog.textContent).toContain('Gamma');
    await act(async () => {
      item('confirm-dialog-confirm').click();
      await Promise.resolve();
    });
    expect(deleteWorkspace).toHaveBeenCalledExactlyOnceWith('gamma');
  });

  it('supports keyboard ArrowDown/Enter opening, rAF first-item focus, drawer Tab looping & Escape restoration in mobile drawer', async () => {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const flushRaf = () =>
      act(async () => {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
    const sendKey = (target: EventTarget, key: string, init: KeyboardEventInit = {}) => {
      let evt!: KeyboardEvent;
      act(() => {
        evt = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
        target.dispatchEvent(evt);
      });
      return evt;
    };

    render(true);
    const triggerAlpha = item('sidebar-workspace-menu-trigger-alpha');
    act(() => triggerAlpha.focus());

    // Opening via ArrowDown reveals menu and focuses first menuitem (Rename)
    sendKey(triggerAlpha, 'ArrowDown');
    await flushRaf();
    const renameBtn = item('sidebar-workspace-menu-rename-alpha');
    const policyBtn = item('sidebar-workspace-menu-policy-alpha');
    const moveUpBtn = item('sidebar-workspace-menu-move-up-alpha') as HTMLButtonElement;
    const moveDownBtn = item('sidebar-workspace-menu-move-down-alpha') as HTMLButtonElement;
    const deleteBtn = item('sidebar-workspace-menu-delete-alpha');
    expect(moveUpBtn.disabled).toBe(true);
    expect(moveDownBtn.disabled).toBe(false);
    expect(document.activeElement).toBe(renameBtn);

    // ArrowDown / ArrowUp / Home / End navigate enabled menu items cleanly (skipping disabled Move up on first item)
    sendKey(renameBtn, 'ArrowDown');
    expect(document.activeElement).toBe(policyBtn);
    sendKey(policyBtn, 'ArrowDown');
    expect(document.activeElement).toBe(moveDownBtn);
    sendKey(moveDownBtn, 'ArrowDown');
    expect(document.activeElement).toBe(deleteBtn);
    sendKey(deleteBtn, 'ArrowDown');
    expect(document.activeElement).toBe(renameBtn);
    sendKey(renameBtn, 'ArrowUp');
    expect(document.activeElement).toBe(deleteBtn);
    sendKey(deleteBtn, 'Home');
    expect(document.activeElement).toBe(renameBtn);
    sendKey(renameBtn, 'End');
    expect(document.activeElement).toBe(deleteBtn);

    // Unified drawer Tab/Shift+Tab traverses trigger -> Rename -> Policy -> Move down -> Delete -> next drawer control without leaving drawer
    act(() => triggerAlpha.focus());
    sendKey(triggerAlpha, 'Tab');
    expect(document.activeElement).toBe(renameBtn);
    sendKey(renameBtn, 'Tab');
    expect(document.activeElement).toBe(policyBtn);
    sendKey(policyBtn, 'Tab');
    expect(document.activeElement).toBe(moveDownBtn);
    sendKey(moveDownBtn, 'Tab');
    expect(document.activeElement).toBe(deleteBtn);
    sendKey(deleteBtn, 'Tab');
    expect(item('sidebar-rail').contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(deleteBtn);
    // Shift+Tab from Rename steps cleanly back to trigger inside drawer
    act(() => renameBtn.focus());
    sendKey(renameBtn, 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(triggerAlpha);

    // Escape closes menu without propagating to close drawer and restores focus to trigger
    const drawerKeySpy = vi.fn();
    item('sidebar-rail').parentElement?.addEventListener('keydown', drawerKeySpy);
    act(() => policyBtn.focus());
    const escEvt = sendKey(policyBtn, 'Escape');
    expect(escEvt.defaultPrevented).toBe(true);
    expect(host.querySelector('[data-testid="sidebar-workspace-menu-alpha"]')).toBeNull();
    expect(document.activeElement).toBe(triggerAlpha);
    expect(drawerKeySpy).not.toHaveBeenCalled();

    // Clicking (Enter) trigger also opens menu and focuses first menuitem via rAF
    click('sidebar-workspace-menu-trigger-alpha');
    await flushRaf();
    expect(document.activeElement).toBe(item('sidebar-workspace-menu-rename-alpha'));

    // Tabbing from sidebar-brand-button skips hidden desktop collapse button (`hidden md:inline-flex`) and visits full loop
    const brandBtn = item('sidebar-brand-button');
    const collapseBtn = item('sidebar-collapse-button');
    expect(collapseBtn.classList.contains('hidden')).toBe(true);
    expect(collapseBtn.classList.contains('md:inline-flex')).toBe(true);
    expect(collapseBtn.classList.contains('inline-flex')).toBe(false);
    expect(collapseBtn.classList.contains('flex')).toBe(false);
    act(() => brandBtn.focus());
    const visited: Element[] = [];
    for (let step = 0; step < 30; step += 1) {
      sendKey(document.activeElement!, 'Tab');
      const active = document.activeElement!;
      expect(active).not.toBe(collapseBtn);
      if (visited.includes(active)) break;
      visited.push(active);
    }
    expect(visited).toContain(item('mobile-nav-close'));
    expect(visited).toContain(item('sidebar-workspace-menu-rename-alpha'));
    expect(visited).toContain(item('sidebar-workspace-menu-policy-alpha'));
    expect(visited).toContain(item('sidebar-workspace-menu-delete-alpha'));
    expect(visited).toContain(brandBtn);
  });

  it('reveals nav-patrols on demand for the active workspace and collapses it when leaving an empty patrols view', () => {
    render();
    // 0 patrols, 0 runs, 0 patrol inbox tasks, activeView='panes' -> hidden
    expect(host.querySelector('[data-testid="nav-patrols"]')).toBeNull();

    // Entering empty patrols view shows nav-patrols; leaving collapses it again
    act(() => useAppStore.setState({ activeView: 'settings', settingsTab: 'patrols' }));
    const patrolNav = item('nav-patrols') as HTMLButtonElement;
    expect(patrolNav.disabled).toBe(false);
    expect(patrolNav.textContent).toContain('Patrols');
    act(() => useAppStore.setState({ locale: 'zh-CN' }));
    expect(item('nav-patrols').textContent).toContain('24h 巡检');
    act(() => useAppStore.setState({ activeView: 'panes', locale: 'en' }));
    expect(host.querySelector('[data-testid="nav-patrols"]')).toBeNull();

    // Disabled patrol still shows nav-patrols without enabled badge count
    act(() => useAppStore.setState({
      patrols: [{
        id: 'p-disabled',
        workspaceId: 'alpha',
        name: 'Disabled patrol',
        kind: 'shell_check',
        enabled: false,
        intervalSec: 300,
        command: 'echo ok',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      } as never],
    }));
    expect(item('nav-patrols')).toBeTruthy();
    expect(host.querySelector('[data-testid="patrols-count"]')).toBeNull();

    // Run history alone shows nav-patrols
    act(() => useAppStore.setState({
      patrols: [],
      recentPatrolRuns: [{ id: 'run-1', patrolId: 'p-old', workspaceId: 'alpha', outcome: 'quiet', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:01.000Z', durationMs: 1000 } as never],
    }));
    expect(item('nav-patrols')).toBeTruthy();

    // Unarchived patrol inbox task alone shows nav-patrols (archived or non-inbox does not)
    act(() => useAppStore.setState({
      recentPatrolRuns: [],
      tasks: [{ id: 't-p1', workspaceId: 'alpha', title: 'Archived patrol', description: '', status: 'inbox', priority: 'medium', source: 'patrol', labels: [], archived: true, reviewRound: 0, maxReviewRounds: 2, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
    }));
    expect(host.querySelector('[data-testid="nav-patrols"]')).toBeNull();
    act(() => useAppStore.setState({
      tasks: [{ id: 't-p2', workspaceId: 'alpha', title: 'Live patrol finding', description: '', status: 'inbox', priority: 'medium', source: 'patrol', labels: [], archived: false, reviewRound: 0, maxReviewRounds: 2, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
    }));
    expect(item('nav-patrols')).toBeTruthy();

    // No activeWorkspace -> never shows nav-patrols even if activeView==='patrols'
    act(() => useAppStore.setState({ activeWorkspace: null, activeWorkspaceId: null, activeView: 'settings', settingsTab: 'patrols' }));
    expect(host.querySelector('[data-testid="nav-patrols"]')).toBeNull();
  });

  it('renders unified workspace rows with permanent monogram, inline whisper chevron, crossfading metadata, tonal hierarchy, and math tree spine', () => {
    useAppStore.setState({
      tasks: [{
        id: 't-64',
        seq: 64,
        workspaceId: 'alpha',
        title: 'Sidebar craft',
        description: '',
        status: 'active',
        priority: 'medium',
        source: 'manual',
        labels: [],
        attachments: [],
        archived: false,
        reviewRound: 0,
        maxReviewRounds: 3,
        metadata: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }],
      panes: [{
        ...betaRuntime,
        paneId: 'alpha-dev',
        workspaceId: 'alpha',
        status: 'working',
        activeTaskId: 't-64',
      }],
      focusedPaneId: null,
    });
    render(true);

    const rowA = item('workspace-row-alpha');
    const optionA = item('workspace-option-alpha');
    const menuA = item('sidebar-workspace-menu-trigger-alpha');
    expect(host.querySelector('[data-testid^="workspace-toggle-"]')).toBeNull();
    expect(rowA.classList.contains('sidebar-workspace-row')).toBe(true);
    expect(rowA.classList.contains('group/ws')).toBe(true);
    expect(rowA.classList.contains('px-2')).toBe(true);
    expect(rowA.classList.contains('min-h-[44px]')).toBe(true);
    expect(rowA.classList.contains('md:min-h-[30px]')).toBe(true);
    expect(rowA.classList.contains('md:pointer-coarse:min-h-[44px]')).toBe(true);
    expect(rowA.classList.contains('pointer-coarse:pr-1')).toBe(true);
    expect(rowA.contains(optionA)).toBe(true);
    expect(rowA.contains(menuA)).toBe(true);

    // Unified whole-row disclosure button carries aria-expanded/aria-controls, frameless monogram, and full-row ::after stretch
    expect(optionA.classList.contains('relative')).toBe(false);
    expect(optionA.classList.contains('flex-1')).toBe(true);
    expect(optionA.classList.contains('min-w-0')).toBe(true);
    expect(optionA.className).toContain("after:absolute after:inset-0 after:rounded-md after:content-['']");
    expect(optionA.classList.contains('pointer-coarse:gap-1.5')).toBe(true);
    expect(optionA.getAttribute('aria-expanded')).toBe('true');
    expect(optionA.getAttribute('aria-controls')).toBe('workspace-agents-alpha');
    const monogramA = optionA.querySelector<HTMLElement>('[data-workspace-monogram]')!;
    expect(monogramA).not.toBeNull();
    expect(monogramA.textContent).toBe('A');
    expect(monogramA.className).toContain('size-[18px]');
    expect(monogramA.className).toContain('rounded-[5px]');
    expect(monogramA.className).not.toContain('border');
    expect(monogramA.className).not.toContain('shadow-[');
    expect(monogramA.className).not.toContain('group-hover/ws:opacity-0');
    expect(optionA.textContent).toContain('Alpha');

    // Rightmost fixed-column decorative chevron sits as last slot inside data-workspace-meta and rotates 90deg on expand
    const metaA = rowA.querySelector<HTMLElement>('[data-workspace-meta]')!;
    const chevronSlotA = metaA.querySelector<HTMLElement>('[data-workspace-chevron]')!;
    expect(chevronSlotA).not.toBeNull();
    expect(metaA.lastElementChild).toBe(chevronSlotA);
    expect(chevronSlotA.getAttribute('aria-hidden')).toBe('true');
    expect(chevronSlotA.classList.contains('size-4')).toBe(true);
    expect(chevronSlotA.classList.contains('shrink-0')).toBe(true);
    const chevronSvgA = chevronSlotA.querySelector('svg')!;
    expect(chevronSvgA.getAttribute('class')).toContain('transition-[rotate,transform,color]');
    expect(chevronSvgA.getAttribute('class')).toContain('rotate-90');
    expect(chevronSvgA.getAttribute('class')).toContain('duration-[180ms]');
    expect(chevronSvgA.getAttribute('class')).toContain('ease-[cubic-bezier(0.16,1,0.3,1)]');
    expect(chevronSvgA.getAttribute('class')).toContain('motion-reduce:transition-none');

    const optionB = item('workspace-option-beta');
    expect(optionB.getAttribute('aria-expanded')).toBe('false');
    expect(optionB.getAttribute('aria-controls')).toBe('workspace-agents-beta');
    const metaB = item('workspace-row-beta').querySelector<HTMLElement>('[data-workspace-meta]')!;
    const chevronSvgB = metaB.querySelector<HTMLElement>('[data-workspace-chevron] svg')!;
    expect(chevronSvgB.getAttribute('class')).toContain('transition-[rotate,transform,color]');
    expect(chevronSvgB.getAttribute('class')).toContain('rotate-0');
    expect(chevronSvgB.getAttribute('class')).not.toContain('rotate-90');
    expect(item('workspace-row-beta').className).toContain('hover:bg-[var(--bg-elevated)]/55');

    // Right metadata + chevron reserve min-w-5 on fine pointers (0px on coarse), and gate fade-out strictly via pointer-fine:
    expect(metaB).not.toBeNull();
    expect(metaB.classList.contains('pointer-events-none')).toBe(true);
    expect(metaB.classList.contains('justify-end')).toBe(true);
    expect(metaB.classList.contains('min-w-5')).toBe(true);
    expect(metaB.classList.contains('pointer-coarse:min-w-0')).toBe(true);
    expect(metaB.classList.contains('pointer-coarse:ml-0.5')).toBe(true);
    expect(metaB.classList.contains('pointer-coarse:gap-1')).toBe(true);
    expect(metaB.classList.contains('pointer-fine:group-hover/ws:opacity-0')).toBe(true);
    expect(metaB.classList.contains('pointer-fine:group-has-[.workspace-menu-trigger:focus-visible]/ws:opacity-0')).toBe(true);
    expect(metaB.classList.contains('group-hover/ws:opacity-0')).toBe(false);
    expect(metaB.classList.contains('group-has-[.workspace-menu-trigger:focus-visible]/ws:opacity-0')).toBe(false);
    expect(metaB.className).not.toContain('group-focus-within/ws');
    const readyB = item('workspace-ready-beta');
    expect(readyB.textContent).toBe('2');
    expect(readyB.className).toContain('h-[18px]');
    expect(readyB.className).not.toContain('border');
    expect(readyB.className).not.toContain('shadow-[');

    // Open menu also gates metadata + chevron fade-out strictly to fine pointers (stays visible on coarse pointers)
    click('sidebar-workspace-menu-trigger-beta');
    expect(metaB.classList.contains('pointer-fine:opacity-0')).toBe(true);
    expect(metaB.classList.contains('opacity-0')).toBe(false);
    click('sidebar-workspace-menu-trigger-beta');

    // Empty workspace (panes: [], readyCount: 0) still aligns rightmost chevron inside min-w-5 slot cleanly
    const emptyWs = { ...workspace('empty-ws', 'very-long-empty-workspace-name-for-ellipsis-alignment-verification'), panes: [] };
    act(() => {
      useAppStore.setState((s) => ({ workspaces: [...s.workspaces, emptyWs] }));
    });
    const emptyMeta = item('workspace-row-empty-ws').querySelector<HTMLElement>('[data-workspace-meta]')!;
    expect(emptyMeta).not.toBeNull();
    expect(emptyMeta.classList.contains('min-w-5')).toBe(true);
    expect(emptyMeta.classList.contains('pointer-coarse:min-w-0')).toBe(true);
    expect(emptyMeta.lastElementChild?.hasAttribute('data-workspace-chevron')).toBe(true);

    // Expanding Beta via ArrowRight neither selects Beta nor closes mobile drawer
    pressKey('workspace-option-beta', 'ArrowRight');
    expect(optionB.getAttribute('aria-expanded')).toBe('true');
    expect(selectWorkspace).not.toHaveBeenCalled();
    expect(onCloseMobile).not.toHaveBeenCalled();

    // Parent/child tonal hierarchy: without focused child in view, selected row uses clean frameless elevated surface
    expect(rowA.classList.contains('bg-[var(--bg-elevated)]')).toBe(true);
    expect(rowA.className).not.toContain('shadow-[');

    // When child pane is focused in panes view, parent workspace drops background box (pure text emphasis) while focused agent holds sole highlight
    act(() => useAppStore.setState({ focusedPaneId: 'alpha-dev' }));
    expect(rowA.classList.contains('bg-[var(--bg-elevated)]')).toBe(false);
    expect(rowA.classList.contains('text-[var(--text-primary)]')).toBe(true);
    expect(rowA.className).not.toContain('shadow-[');
    const focusedAgent = item('live-agent-alpha-dev');
    expect(focusedAgent.classList.contains('bg-[var(--bg-elevated)]')).toBe(true);
    expect(focusedAgent.className).not.toContain('shadow-[');
    expect(host.querySelector('[data-testid="live-agent-task-alpha-dev"]')).toBeNull();
    const pinnedTask = item('workspace-active-task-alpha');
    expect(item('workspace-active-task-seq-alpha').textContent).toBe('#64');
    expect(item('workspace-active-task-title-alpha').textContent).toBe('Sidebar craft');
    expect(pinnedTask.className).not.toContain('border');
    expect(pinnedTask.className).not.toContain('shadow-[');

    // CSS Grid accordion + font-scale-invariant mathematical tree spine and selected vs unselected border tint
    const agentsA = document.getElementById('workspace-agents-alpha')!;
    const agentsB = document.getElementById('workspace-agents-beta')!;
    const spineA = agentsA.querySelector<HTMLElement>('[data-workspace-spine]')!;
    const spineB = agentsB.querySelector<HTMLElement>('[data-workspace-spine]')!;
    expect(agentsA.classList.contains('grid')).toBe(true);
    expect(agentsA.classList.contains('grid-rows-[1fr]')).toBe(true);
    expect(agentsA.className).toContain('duration-[180ms]');
    expect(agentsA.className).toContain('ease-[cubic-bezier(0.16,1,0.3,1)]');
    expect(agentsA.className).toContain('motion-reduce:transition-none');
    expect(agentsA.hasAttribute('inert')).toBe(false);
    expect(agentsA.getAttribute('aria-hidden')).toBeNull();
    expect(spineA.className).toContain('ml-[calc(0.5rem+8.5px)]');
    expect(spineA.className).toContain('transition-[opacity,translate,transform,border-color]');
    expect(spineA.className).toContain('duration-[180ms]');
    expect(spineA.className).toContain('ease-[cubic-bezier(0.16,1,0.3,1)]');
    expect(spineA.className).toContain('motion-reduce:transition-none');
    expect(spineA.className).toContain('translate-y-0');
    expect(spineA.className).toContain('border-[var(--border-default)]');
    expect(spineB.className).toContain('border-[var(--border-subtle)]');

    // Whole-row click on Alpha collapses accordion with inert + aria-hidden and restores clean elevated surface onto Alpha row
    click('workspace-option-alpha');
    expect(optionA.getAttribute('aria-expanded')).toBe('false');
    expect(chevronSvgA.getAttribute('class')).toContain('rotate-0');
    expect(chevronSvgA.getAttribute('class')).not.toContain('rotate-90');
    expect(agentsA.classList.contains('grid-rows-[0fr]')).toBe(true);
    expect(agentsA.hasAttribute('inert')).toBe(true);
    expect(agentsA.getAttribute('aria-hidden')).toBe('true');
    expect(spineA.classList.contains('-translate-y-1')).toBe(true);
    expect(spineA.classList.contains('opacity-0')).toBe(true);
    expect(rowA.classList.contains('bg-[var(--bg-elevated)]')).toBe(true);
    expect(rowA.className).not.toContain('shadow-[');
    expect(onCloseMobile).not.toHaveBeenCalled();

    // Collapsed desktop rail removes aria-expanded / sub-tree and preserves aligned h-11 md:h-8 rhythm & 15px Plus
    render(false);
    act(() => useAppStore.setState({ railCollapsed: true }));
    expect(host.querySelector('[data-testid^="workspace-toggle-"]')).toBeNull();
    const collapsedOptA = item('workspace-option-alpha');
    expect(collapsedOptA.getAttribute('aria-expanded')).toBeNull();
    expect(collapsedOptA.getAttribute('aria-controls')).toBeNull();
    expect(collapsedOptA.classList.contains('h-11')).toBe(true);
    expect(collapsedOptA.classList.contains('md:h-8')).toBe(true);
    expect(collapsedOptA.className).not.toContain('shadow-[');
    expect(collapsedOptA.querySelector('[data-workspace-monogram]')?.textContent).toBe('A');
    const collapsedNewWs = item('new-workspace-button');
    expect(collapsedNewWs.classList.contains('h-11')).toBe(true);
    expect(collapsedNewWs.classList.contains('md:h-8')).toBe(true);
    expect(collapsedNewWs.querySelector('svg')?.getAttribute('class')).toContain('size-[15px]');

    // Focus ring & forced-colors CSS contracts in index.css (system borders only in forced-colors)
    const css = readFileSync(join(import.meta.dirname, '../src/index.css'), 'utf8');
    expect(css).toContain(".sidebar-workspace-row > [data-testid^='workspace-option-']:focus-visible");
    expect(css).toContain(".sidebar-workspace-row:has(> [data-testid^='workspace-option-']:focus-visible)");
    expect(css).toContain(".sidebar-workspace-row:has(> [data-testid^='workspace-option-'][aria-current='true']:not(:focus-visible))");
    expect(css).toContain('[data-workspace-monogram]');
    expect(css).toContain("[data-testid^='workspace-ready-']");
  });

  it('handles unified whole-row click across views, respects dirty-draft cancellation, supports ArrowLeft/ArrowRight, and traps Tab out of inert collapsed items across platforms', async () => {
    // 1. Selected workspace in panes toggles expand <-> collapse in place without closing mobile drawer
    useAppStore.setState({ activeView: 'panes' });
    render(true);
    expect(expanded('alpha')).toBe('true');
    click('workspace-option-alpha');
    expect(expanded('alpha')).toBe('false');
    expect(onCloseMobile).not.toHaveBeenCalled();

    // 1b. Selected workspace in board returns to panes, closes mobile drawer, and ensures expanded
    act(() => useAppStore.setState({ activeView: 'board' }));
    click('workspace-option-alpha');
    expect(useAppStore.getState().activeView).toBe('panes');
    expect(expanded('alpha')).toBe('true');
    expect(onCloseMobile).toHaveBeenCalledTimes(1);

    // 2. Selected workspace in patrols view switches back to panes, closes drawer, and ensures expanded even when previously collapsed
    click('workspace-option-alpha'); // collapse alpha in panes
    expect(expanded('alpha')).toBe('false');
    act(() => useAppStore.setState({ activeView: 'settings', settingsTab: 'patrols' }));
    click('workspace-option-alpha');
    expect(useAppStore.getState().activeView).toBe('panes');
    expect(expanded('alpha')).toBe('true');
    expect(onCloseMobile).toHaveBeenCalledTimes(2);

    // 3. Selected workspace in dirty settings: cancelling dirty-draft guard keeps settings & collapsed; confirming switches to panes & expands
    click('workspace-option-alpha'); // collapse alpha
    expect(expanded('alpha')).toBe('false');
    act(() => useAppStore.setState({ activeView: 'settings', settingsGuardrailsDirty: true }));
    click('workspace-option-alpha');
    expect(useAppStore.getState().activeView).toBe('settings');
    expect(useAppStore.getState().pendingSettingsNavigation).not.toBeNull();
    expect(expanded('alpha')).toBe('false');

    act(() => useAppStore.getState().cancelPendingSettingsNavigation());
    expect(useAppStore.getState().activeView).toBe('settings');
    expect(expanded('alpha')).toBe('false');

    click('workspace-option-alpha');
    act(() => useAppStore.getState().confirmPendingSettingsNavigation());
    expect(useAppStore.getState().activeView).toBe('panes');
    expect(expanded('alpha')).toBe('true');

    // 4. Unselected workspace click under dirty settings: cancelling MUST NOT expand target; real switch expands previously collapsed target
    const realSelect = originalState.selectWorkspace;
    let resolveSnap: (() => void) | null = null;
    vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockImplementation(
      (id) => new Promise((resolve) => {
        resolveSnap = () => resolve({
          workspace: id === beta.id ? beta : alpha,
          panes: [],
          tasks: [],
          handoffs: [],
          patrols: [],
          alerts: [],
        });
      }),
    );
    // Explicitly record beta as collapsed override first
    pressKey('workspace-option-beta', 'ArrowRight');
    pressKey('workspace-option-beta', 'ArrowLeft');
    expect(expanded('beta')).toBe('false');

    act(() => useAppStore.setState({
      selectWorkspace: realSelect,
      activeView: 'settings',
      settingsGuardrailsDirty: true,
    }));
    click('workspace-option-beta');
    expect(useAppStore.getState().pendingSettingsNavigation).not.toBeNull();
    expect(useAppStore.getState().activeWorkspaceId).toBe(alpha.id);
    expect(expanded('beta')).toBe('false');

    // Cancel dirty draft -> beta MUST stay collapsed
    act(() => useAppStore.getState().cancelPendingSettingsNavigation());
    expect(useAppStore.getState().activeWorkspaceId).toBe(alpha.id);
    expect(expanded('beta')).toBe('false');

    // Click beta again & confirm dirty draft -> still not expanded until real snapshot commits, then expands!
    click('workspace-option-beta');
    act(() => useAppStore.getState().confirmPendingSettingsNavigation());
    expect(useAppStore.getState().activeWorkspaceId).toBe(beta.id);
    expect(expanded('beta')).toBe('false');

    await act(async () => {
      resolveSnap?.();
      await Promise.resolve();
    });
    expect(useAppStore.getState().activeWorkspace?.id).toBe(beta.id);
    expect(useAppStore.getState().activeView).toBe('panes');
    expect(expanded('beta')).toBe('true');

    // 5. Keyboard ArrowLeft/ArrowRight ignore modified shortcuts
    const altLeft = pressKey('workspace-option-beta', 'ArrowLeft', { altKey: true });
    expect(altLeft.defaultPrevented).toBe(false);
    expect(expanded('beta')).toBe('true');
    const plainLeft = pressKey('workspace-option-beta', 'ArrowLeft');
    expect(plainLeft.defaultPrevented).toBe(true);
    expect(expanded('beta')).toBe('false');

    // 6. Inert collapsed agents are skipped by mobile drawer Tab focus trap
    const betaAgents = document.getElementById('workspace-agents-beta')!;
    expect(betaAgents.hasAttribute('inert')).toBe(true);
    expect(betaAgents.getAttribute('aria-hidden')).toBe('true');
    const aside = host.querySelector('aside')!;
    const betaOption = item('workspace-option-beta');
    act(() => betaOption.focus());
    // Pressing Shift+Tab / Tab inside open drawer must never land inside inert betaAgents
    const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => aside.dispatchEvent(tabEvent));
    expect(betaAgents.contains(document.activeElement)).toBe(false);

    // 7. Three-platform parity (linux/darwin/win32) + zh-CN & uiFontSize=18 keeps identical 4-column structure
    for (const navPlatform of ['Linux x86_64', 'MacIntel', 'Win32']) {
      const spy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(navPlatform);
      try {
        act(() => useAppStore.setState({ locale: 'zh-CN', uiFontSize: 18 }));
        render();
        const row = item('workspace-row-beta');
        const opt = item('workspace-option-beta');
        const meta = row.querySelector<HTMLElement>('[data-workspace-meta]')!;
        expect(host.querySelector('[data-testid^="workspace-toggle-"]')).toBeNull();
        expect(opt.title).toContain('展开 Beta 的 Agent');
        expect(opt.querySelector('[data-workspace-monogram]')).not.toBeNull();
        expect(meta.lastElementChild?.hasAttribute('data-workspace-chevron')).toBe(true);
        expect(document.getElementById('workspace-agents-beta')?.querySelector('[data-workspace-spine]')?.className)
          .toContain('ml-[calc(0.5rem+8.5px)]');
      } finally {
        spy.mockRestore();
      }
    }
  });

  it('aligns Workspaces header actions to the same right plumb line as sidebar-collapse-button and left brand to 16px plumb line', () => {
    render();
    const sidebarHeader = item('sidebar-header');
    expect(sidebarHeader.classList.contains('border-b')).toBe(true);
    expect(sidebarHeader.classList.contains('pl-4')).toBe(true);
    expect(sidebarHeader.classList.contains('pr-2.5')).toBe(true);
    expect(item('sidebar-brand-button').querySelector('[data-brand-icon="night-watch"]')?.className).toContain('size-[18px]');
    const collapseBtn = item('sidebar-collapse-button');
    expect(collapseBtn.className).toContain('size-6');
    expect(collapseBtn.classList.contains('hidden')).toBe(true);
    expect(collapseBtn.classList.contains('md:inline-flex')).toBe(true);
    expect(collapseBtn.classList.contains('inline-flex')).toBe(false);
    expect(collapseBtn.classList.contains('flex')).toBe(false);
    const newWsBtn = item('new-workspace-button');
    const manageWsBtn = item('manage-workspaces-button');
    expect(newWsBtn.classList.contains('inline-flex')).toBe(true);
    expect(newWsBtn.className).toContain('size-6');
    expect(manageWsBtn.classList.contains('inline-flex')).toBe(true);
    expect(manageWsBtn.className).toContain('size-6');
    const sectionHeaderRow = manageWsBtn.parentElement?.parentElement;
    expect(sectionHeaderRow?.className).toContain('pl-2 pr-0.5');
  });

  it('renders sidebar-footer as a minimalist 3-row dock with full-bleed hairline, frameless badges, icon-only theme button, and collapsed parity', () => {
    const mockAlerts = Array.from({ length: 9 }, (_, i) => ({
      id: `alt-${i}`,
      workspaceId: 'alpha',
      kind: 'pane_stalled' as const,
      title: `Alert ${i}`,
      message: `Detail ${i}`,
      acknowledged: false,
      createdAt: '2026-01-01T00:00:00.000Z',
    }));
    const mockPatrols = [{
      id: 'pat-1',
      workspaceId: 'alpha',
      name: 'Health',
      kind: 'command' as const,
      enabled: true,
      intervalSeconds: 60,
      command: 'true',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }];

    // Simulate healthy default local daemon (showDaemonStatus === false) + macOS platform
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    useAppStore.setState({
      activeView: 'settings', settingsTab: 'patrols',
      themePreset: 'tokyo-night',
      daemonUrl: 'http://127.0.0.1:24042',
      health: { ok: true, pid: 1, port: 24042, version: '0.1.0', uptimeSec: 10 },
      wsStatus: 'connected',
      alerts: mockAlerts as never,
      patrols: mockPatrols as never,
      railCollapsed: false,
    });
    render();

    const footer = item('sidebar-footer');
    expect(footer.className).toContain('sidebar-footer-dock');
    expect(footer.classList.contains('border-t')).toBe(true);
    expect(footer.className).toContain('border-[var(--border-subtle)]');
    expect(footer.className).toContain('px-2 py-1.5');
    // No floating inset hairline element — first child is the footer stack itself (Patrols + Alerts + Machine Switcher + Settings)
    const stack = footer.firstElementChild as HTMLElement;
    expect(stack.getAttribute('aria-hidden')).toBeNull();
    expect(stack.className).not.toContain('h-px');
    expect(stack.children).toHaveLength(4);

    // Unified 15px icon scale & strokeWidth=1.6 + frameless active/inactive surfaces + physical 44px/30px cadence
    const patrolsBtn = item('nav-patrols');
    const alertsBtn = item('alerts-button');
    const machineSwitcherBtn = item('sidebar-machine-switcher');
    const settingsRow = item('sidebar-settings-row');
    const settingsBtn = item('nav-settings');
    expect(settingsRow.contains(settingsBtn)).toBe(true);
    expect(settingsRow.classList.contains('gap-0')).toBe(true);
    expect(settingsBtn.classList.contains('py-1')).toBe(true);
    expect(settingsBtn.classList.contains('pl-2')).toBe(true);
    expect(settingsBtn.classList.contains('pr-0.5')).toBe(true);
    const settingsLabel = settingsBtn.querySelector('div > span');
    expect(settingsLabel?.classList.contains('wrap-anywhere')).toBe(true);
    expect(settingsLabel?.classList.contains('leading-tight')).toBe(true);
    expect(settingsLabel?.classList.contains('truncate')).toBe(false);
    expect(patrolsBtn.getAttribute('aria-current')).toBe('page');
    expect(patrolsBtn.className).toContain('bg-[var(--bg-elevated)]');
    expect(patrolsBtn.className).not.toContain('shadow-[inset_');
    expect(patrolsBtn.querySelector('.w-0\\.5')).toBeNull();
    expect(settingsBtn.getAttribute('aria-current')).toBeNull();
    expect(settingsBtn.className).toContain('text-[var(--text-primary)]/85');
    for (const btn of [patrolsBtn, alertsBtn, machineSwitcherBtn, settingsBtn]) {
      expect(btn.classList.contains('min-h-[44px]')).toBe(true);
      expect(btn.classList.contains('md:min-h-[30px]')).toBe(true);
      expect(btn.classList.contains('md:pointer-coarse:min-h-[44px]')).toBe(true);
      expect(btn.classList.contains('min-h-11')).toBe(false);
      // Uniform icon-to-label gap-2 across all expanded footer rows
      expect(btn.querySelector('div')?.classList.contains('gap-2')).toBe(true);
      const icon = btn.querySelector('svg');
      expect(icon?.getAttribute('class')).toContain('size-[15px]');
      expect(icon?.getAttribute('stroke-width')).toBe('1.6');
    }

    // Frameless quiet patrol count & soft frameless amber alerts pill
    const patrolsCount = item('patrols-count');
    expect(patrolsCount.textContent).toBe('1');
    expect(patrolsCount.className).not.toContain('rounded-[5px]');
    expect(patrolsCount.className).not.toContain('shadow-[');

    const alertsCount = item('alerts-count');
    expect(alertsCount.textContent).toBe('9');
    expect(alertsCount.className).toContain('rounded-full');
    expect(alertsCount.className).not.toContain('border');
    expect(alertsCount.className).not.toContain('ring-1');
    expect(alertsCount.className).not.toContain('shadow-[');

    // No <kbd> keycap box — frameless hover/focus-visible shortcut text only
    expect(settingsBtn.querySelector('kbd')).toBeNull();
    const shortcutHint = item('nav-settings-shortcut');
    expect(shortcutHint.textContent).toBe('⌘,');
    expect(shortcutHint.getAttribute('aria-hidden')).toBe('true');
    expect(shortcutHint.className).toContain('text-[0.59375rem]');
    expect(shortcutHint.className).toContain('tracking-[-0.02em]');
    expect(shortcutHint.className).toContain('pointer-fine:opacity-0');
    expect(shortcutHint.className).toContain('pointer-fine:group-hover:ml-0.5');
    expect(shortcutHint.className).toContain('pointer-fine:group-hover:opacity-100');
    expect(shortcutHint.className).toContain('pointer-fine:group-focus-visible:ml-0.5');
    expect(shortcutHint.className).toContain('pointer-fine:group-focus-visible:opacity-100');
    expect(shortcutHint.className).toContain('pointer-coarse:hidden');

    // Healthy default local daemon hides daemon-status and pairs frameless icon-only theme button on Row 3
    expect(host.querySelector('[data-testid="daemon-status"]')).toBeNull();
    const themeToggle = item('theme-toggle');
    expect(settingsRow.contains(themeToggle)).toBe(true);
    expect(settingsBtn.contains(themeToggle)).toBe(false);
    expect(themeToggle.parentElement?.classList.contains('relative')).toBe(true);
    expect(themeToggle.textContent).toBe('');
    expect(host.querySelector('[data-testid="theme-toggle-swatch"]')).toBeNull();
    expect(themeToggle.className).not.toContain('shadow-[');
    expect(themeToggle.classList.contains('min-h-[44px]')).toBe(true);
    expect(themeToggle.classList.contains('min-w-[44px]')).toBe(true);
    expect(themeToggle.classList.contains('md:min-h-[30px]')).toBe(true);
    expect(themeToggle.classList.contains('md:min-w-[26px]')).toBe(true);
    expect(themeToggle.classList.contains('md:pointer-coarse:min-h-[44px]')).toBe(true);
    expect(themeToggle.classList.contains('md:pointer-coarse:min-w-[44px]')).toBe(true);
    expect(themeToggle.querySelector('svg')?.getAttribute('class')).toContain('size-[15px]');
    expect(themeToggle.querySelector('svg')?.getAttribute('stroke-width')).toBe('1.6');

    // Unhealthy/reconnecting daemon reveals optional concentric beacon below Settings row
    act(() => useAppStore.setState({ wsStatus: 'reconnecting', activeView: 'settings', settingsTab: 'general' }));
    expect(stack.children).toHaveLength(5);
    expect(item('nav-settings').getAttribute('aria-current')).toBe('page');
    expect(item('nav-settings').className).toContain('bg-[var(--bg-elevated)]');
    expect(item('nav-settings').className).not.toContain('shadow-[inset_');
    expect(item('nav-settings').querySelector('.w-0\\.5')).toBeNull();
    const daemonBtn = item('daemon-status');
    expect(daemonBtn.classList.contains('gap-2')).toBe(true);
    expect(daemonBtn.classList.contains('min-h-[44px]')).toBe(true);
    expect(daemonBtn.classList.contains('md:min-h-[30px]')).toBe(true);
    expect(daemonBtn.classList.contains('md:pointer-coarse:min-h-[44px]')).toBe(true);
    expect(item('daemon-status-dot').parentElement?.className).toContain('size-[15px]');
    expect(item('theme-toggle').textContent).toBe('');
    expect(host.querySelector('[data-testid="theme-toggle-swatch"]')).toBeNull();

    // Collapsed mode preserves full-bleed hairline, compact 30px/44px heights, concentric beacon, frameless alerts pill, and PanelLeftOpen
    act(() => useAppStore.setState({ railCollapsed: true }));
    expect(footer.classList.contains('border-t')).toBe(true);
    expect(footer.className).toContain('p-1.5');
    const expandBtn = footer.querySelector<HTMLButtonElement>('button[aria-label="Expand sidebar"]')!;
    expect(expandBtn.classList.contains('hidden')).toBe(true);
    expect(expandBtn.classList.contains('md:flex')).toBe(true);
    expect(expandBtn.classList.contains('flex')).toBe(false);
    expect(expandBtn.classList.contains('h-[44px]')).toBe(true);
    expect(expandBtn.classList.contains('md:h-[30px]')).toBe(true);
    expect(expandBtn.classList.contains('md:pointer-coarse:h-[44px]')).toBe(true);
    expect(expandBtn.querySelector('svg')?.getAttribute('class')).toContain('size-[15px]');
    for (const collapsedBtn of [
      item('nav-patrols'),
      item('alerts-button'),
      item('sidebar-machine-switcher'),
      item('nav-settings'),
      item('theme-toggle'),
      item('daemon-status'),
    ]) {
      expect(collapsedBtn.classList.contains('h-[44px]')).toBe(true);
      expect(collapsedBtn.classList.contains('md:h-[30px]')).toBe(true);
      expect(collapsedBtn.classList.contains('md:pointer-coarse:h-[44px]')).toBe(true);
      expect(collapsedBtn.classList.contains('h-11')).toBe(false);
    }
    expect(item('alerts-count').className).toContain('rounded-full');
    expect(item('alerts-count').className).not.toContain('shadow-[');
    expect(item('alerts-count').textContent).toBe('9');
    expect(item('theme-toggle').querySelector('svg')?.getAttribute('class')).toContain('size-[15px]');

    // Non-Mac shortcut fallback renders frameless Ctrl+,
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64');
    act(() => useAppStore.setState({ railCollapsed: false }));
    expect(item('nav-settings').querySelector('kbd')).toBeNull();
    expect(item('nav-settings-shortcut').textContent).toBe('Ctrl+,');

    // Forced-colors and footer focus-visible rules stay clean in index.css (stale swatch/kbd selectors removed)
    const css = readFileSync(join(import.meta.dirname, '../src/index.css'), 'utf8');
    expect(css).toContain('.sidebar-footer-dock button:focus-visible');
    expect(css).toContain("[data-testid='sidebar-footer'] [aria-current]:not(:focus-visible)");
    expect(css).toContain("[data-testid='sidebar-footer'] [data-testid='alerts-count']");
    expect(css).toContain("[data-testid='sidebar-footer'] [data-testid='daemon-status-dot']");
    expect(css).not.toContain("[data-testid='sidebar-footer'] kbd");
    expect(css).not.toContain("[data-testid='theme-toggle-swatch']");
  });

  it('deduplicates shared active task once at spine top, strips idle/exited noise, forks divergent #M, reveals exclusive statusDetail, opens task detail, and unifies emerald working hue across platforms', async () => {
    const now = Date.now();
    const squadWs: WorkspaceConfig = {
      ...alpha,
      panes: [
        { ...alpha.panes[0]!, id: 'p-dev', name: 'Dev', role: 'dev', order: 0 },
        { ...alpha.panes[0]!, id: 'p-adv', name: 'Advisor', role: 'advisor', order: 1 },
        { ...alpha.panes[0]!, id: 'p-ra', name: 'Review A', role: 'review', order: 2 },
        { ...alpha.panes[0]!, id: 'p-rb', name: 'Review B', role: 'review', order: 3 },
      ],
    };
    const task75 = {
      id: 'task-75',
      workspaceId: squadWs.id,
      seq: 75,
      title: '现在的展开方式要点击这个小按钮不够优雅',
      description: '',
      status: 'review' as const,
      priority: 'high' as const,
      source: 'manual' as const,
      labels: [],
      archived: false,
      reviewRound: 1,
      maxReviewRounds: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const task78 = {
      ...task75,
      id: 'task-78',
      seq: 78,
      title: '重做左侧边栏工作状态与任务描述展示',
    };

    const setSelectedTaskId = vi.fn();
    const setActiveView = vi.fn();
    const navigateToWorkspace = vi.fn(async (_wsId: string | undefined, navigate: () => void) => {
      navigate();
    });

    // 1. Unified emerald working hue in PANE_STATUS_META (never warm accent-fg yellow clash)
    expect(PANE_STATUS_META.working.dotClass).toContain('bg-emerald-500');
    expect(PANE_STATUS_META.working.textClass).toBe('text-emerald-700 dark:text-emerald-400');

    // 2. Attachment repro: 4 panes bound to #75 (Dev idle + Advisor/Review A/Review B working)
    useAppStore.setState({
      locale: 'zh-CN',
      activeWorkspace: squadWs,
      activeWorkspaceId: squadWs.id,
      workspaces: [squadWs, beta],
      tasks: [task75, task78],
      panes: [
        { ...betaRuntime, paneId: 'p-dev', workspaceId: squadWs.id, name: 'Dev', role: 'dev', status: 'idle', activeTaskId: 'task-75', statusDetail: 'stale idle detail' },
        { ...betaRuntime, paneId: 'p-adv', workspaceId: squadWs.id, name: 'Advisor', role: 'advisor', status: 'working', activeTaskId: 'task-75', statusDetail: task75.title },
        { ...betaRuntime, paneId: 'p-ra', workspaceId: squadWs.id, name: 'Review A', role: 'review', status: 'working', activeTaskId: 'task-75' },
        { ...betaRuntime, paneId: 'p-rb', workspaceId: squadWs.id, name: 'Review B', role: 'review', status: 'working', activeTaskId: 'task-75' },
      ],
      workspaceSummaries: {
        beta: {
          runningPaneCount: 1,
          openTaskCount: 1,
          enabledPatrolCount: 0,
          panes: [{ ...betaRuntime, paneId: 'beta-dev', workspaceId: 'beta', status: 'blocked', activeTaskId: 'task_bg998877' }],
        },
      },
      paneStatusSince: { 'p-ra': now - 60_000, 'p-rb': now - 60_000 },
      focusedPaneId: 'p-dev',
      setSelectedTaskId,
      setActiveView,
      navigateToWorkspace,
    });

    render(true);

    // Pinned headline renders ONCE at the top of alpha's spine; zero duplicate #75 or title echoes across the 4 pane rows
    const spine = document.getElementById(`workspace-agents-${squadWs.id}`)!.querySelector('[data-workspace-spine]')!;
    expect(spine.firstElementChild?.contains(item(`workspace-active-task-${squadWs.id}`))).toBe(true);
    expect(item(`workspace-active-task-seq-${squadWs.id}`).textContent).toBe('#75');
    expect(item(`workspace-active-task-title-${squadWs.id}`).textContent).toBe(task75.title);
    expect(spine.querySelectorAll('[data-testid^="live-agent-task-"]')).toHaveLength(0);
    // statusDetail identical to pinned title (Advisor) and stale idle statusDetail (Dev) are both suppressed
    expect(spine.querySelectorAll('[data-testid^="live-agent-detail-"]')).toHaveLength(0);

    // Working panes use emerald text (never amber/accent-fg); idle Dev uses quiet --text-faint and preserves full tooltip
    for (const workingId of ['p-adv', 'p-ra', 'p-rb']) {
      const statusEl = item(`live-agent-status-${workingId}`);
      expect(statusEl.textContent).toBe('工作中');
      expect(statusEl.className).toContain('text-emerald-700');
      expect(statusEl.className).toContain('dark:text-emerald-400');
      expect(statusEl.className).not.toContain('accent-fg');
    }
    expect(item('live-agent-status-p-dev').textContent).toBe('空闲');
    expect(item('live-agent-status-p-dev').className).toContain('text-[var(--text-faint)]');
    expect(item('live-agent-p-dev').title).toContain(`#75 ${task75.title}`);

    // Clicking active workspace pinned task opens task detail & switches to board, closing mobile drawer
    click(`workspace-active-task-${squadWs.id}`);
    expect(setSelectedTaskId).toHaveBeenCalledWith('task-75');
    expect(setActiveView).toHaveBeenCalledWith('board');
    expect(onCloseMobile).toHaveBeenCalledTimes(1);

    // Clicking background workspace pinned task (legacy daemon without summary.tasks) strips `task_` prefix & navigates
    setSelectedTaskId.mockClear();
    setActiveView.mockClear();
    pressKey('workspace-option-beta', 'ArrowRight');
    expect(item('workspace-active-task-seq-beta').textContent).toBe('#bg9988');
    expect(item('workspace-active-task-title-beta').textContent).toBe('进行中任务');
    await act(async () => {
      item('workspace-active-task-beta').click();
      await Promise.resolve();
    });
    expect(navigateToWorkspace).toHaveBeenCalledWith('beta', expect.any(Function));
    expect(setSelectedTaskId).toHaveBeenCalledWith('task_bg998877');
    expect(setActiveView).toHaveBeenCalledWith('board');

    // 3. Multi-task fork: 2 panes working #75 + 1 pane waiting_input on #78 with exclusive statusDetail
    act(() => {
      useAppStore.setState({
        panes: [
          { ...betaRuntime, paneId: 'p-dev', workspaceId: squadWs.id, name: 'Dev', role: 'dev', status: 'waiting_input', activeTaskId: 'task-78', statusDetail: '确认 rebase?' },
          { ...betaRuntime, paneId: 'p-adv', workspaceId: squadWs.id, name: 'Advisor', role: 'advisor', status: 'working', activeTaskId: 'task-75' },
          { ...betaRuntime, paneId: 'p-ra', workspaceId: squadWs.id, name: 'Review A', role: 'review', status: 'working', activeTaskId: 'task-75' },
          { ...betaRuntime, paneId: 'p-rb', workspaceId: squadWs.id, name: 'Review B', role: 'review', status: 'done', activeTaskId: 'task-78', statusDetail: 'done stale detail' },
        ],
      });
    });
    // #75 stays pinned (2 active panes vs 1); ONLY active divergent Dev shows inline #78 + exclusive detail; done Review B shows neither
    expect(item(`workspace-active-task-seq-${squadWs.id}`).textContent).toBe('#75');
    expect(item('live-agent-task-p-dev').textContent).toBe('#78');
    expect(item('live-agent-detail-p-dev').textContent).toBe('确认 rebase?');
    expect(host.querySelector('[data-testid="live-agent-task-p-adv"]')).toBeNull();
    expect(host.querySelector('[data-testid="live-agent-task-p-ra"]')).toBeNull();
    expect(host.querySelector('[data-testid="live-agent-task-p-rb"]')).toBeNull();
    expect(host.querySelector('[data-testid="live-agent-detail-p-rb"]')).toBeNull();

    // 4. All panes idle / exited / done -> NO pinned headline and zero residual task badges/subtitles
    act(() => {
      useAppStore.setState({
        panes: [
          { ...betaRuntime, paneId: 'p-dev', workspaceId: squadWs.id, name: 'Dev', role: 'dev', status: 'idle', activeTaskId: 'task-75', statusDetail: 'old' },
          { ...betaRuntime, paneId: 'p-adv', workspaceId: squadWs.id, name: 'Advisor', role: 'advisor', status: 'exited', activeTaskId: 'task-75' },
          { ...betaRuntime, paneId: 'p-ra', workspaceId: squadWs.id, name: 'Review A', role: 'review', status: 'done', activeTaskId: 'task-75' },
          { ...betaRuntime, paneId: 'p-rb', workspaceId: squadWs.id, name: 'Review B', role: 'review', status: 'idle', activeTaskId: 'task-78' },
        ],
      });
    });
    expect(host.querySelector(`[data-testid="workspace-active-task-${squadWs.id}"]`)).toBeNull();
    expect(spine.querySelectorAll('[data-testid^="live-agent-task-"]')).toHaveLength(0);
    expect(spine.querySelectorAll('[data-testid^="live-agent-detail-"]')).toHaveLength(0);

    // 5. Three-platform parity (linux / darwin / win32) + en locale
    act(() => {
      useAppStore.setState({
        locale: 'en',
        panes: [
          { ...betaRuntime, paneId: 'p-dev', workspaceId: squadWs.id, name: 'Dev', role: 'dev', status: 'working', activeTaskId: 'task-75' },
        ],
      });
    });
    for (const navPlatform of ['Linux x86_64', 'MacIntel', 'Win32']) {
      const spy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(navPlatform);
      try {
        render(false);
        expect(item(`workspace-active-task-${squadWs.id}`).title).toBe(`Open task #75: ${task75.title}`);
        expect(item('live-agent-status-p-dev').className).toContain('text-emerald-700');
      } finally {
        spy.mockRestore();
      }
    }
  });

  it('renders real #seq, title, divergent #M, duplicate statusDetail suppression, and live board:updated title sync for expanded background workspaces', () => {
    vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValue({ workspaces: [], summaries: {} });
    const betaSquad: WorkspaceConfig = {
      ...beta,
      panes: [
        { ...beta.panes[0]!, id: 'beta-dev', name: 'Dev', role: 'dev', order: 0 },
        { ...beta.panes[0]!, id: 'beta-adv', name: 'Advisor', role: 'advisor', order: 1 },
        { ...beta.panes[0]!, id: 'beta-ra', name: 'Review A', role: 'review', order: 2 },
        { ...beta.panes[0]!, id: 'beta-rb', name: 'Review B', role: 'review', order: 3 },
      ],
    };
    const bgTitle1 = '校对部署记录并验证第二个工作区';
    const bgTitle1Renamed = '校对部署记录并完成第二工作区验收';
    const bgTitle2 = '补齐跨工作区迁移脚本';

    useAppStore.setState({
      locale: 'zh-CN',
      activeWorkspace: alpha,
      activeWorkspaceId: alpha.id,
      workspaces: [alpha, betaSquad],
      workspaceSummaries: {
        beta: {
          runningPaneCount: 4,
          openTaskCount: 2,
          enabledPatrolCount: 0,
          readyTaskCount: 0,
          tasks: [
            { id: 'task_0a1b2c3d4e5f', seq: 1, title: bgTitle1 },
            { id: 'task_9f8e7d6c5b4a', seq: 2, title: bgTitle2 },
          ],
          panes: [
            { ...betaRuntime, paneId: 'beta-dev', workspaceId: 'beta', name: 'Dev', role: 'dev', status: 'idle', activeTaskId: 'task_0a1b2c3d4e5f' },
            { ...betaRuntime, paneId: 'beta-adv', workspaceId: 'beta', name: 'Advisor', role: 'advisor', status: 'working', activeTaskId: 'task_0a1b2c3d4e5f', statusDetail: bgTitle1 },
            { ...betaRuntime, paneId: 'beta-ra', workspaceId: 'beta', name: 'Review A', role: 'review', status: 'working', activeTaskId: 'task_0a1b2c3d4e5f', statusDetail: bgTitle1 },
            { ...betaRuntime, paneId: 'beta-rb', workspaceId: 'beta', name: 'Review B', role: 'review', status: 'waiting_input', activeTaskId: 'task_9f8e7d6c5b4a', statusDetail: '确认回滚开关' },
          ],
        },
      },
    });

    render(false);
    pressKey('workspace-option-beta', 'ArrowRight');

    // Background Beta renders real #1 + title (never `#task_0 进行中任务`)
    expect(item('workspace-active-task-seq-beta').textContent).toBe('#1');
    expect(item('workspace-active-task-title-beta').textContent).toBe(bgTitle1);
    expect(item('workspace-active-task-beta').title).toContain(`#1：${bgTitle1}`);

    // Duplicate statusDetail matching #1 title under Advisor & Review A is suppressed; only divergent Review B shows #2 + exclusive detail
    expect(host.querySelector('[data-testid="live-agent-task-beta-dev"]')).toBeNull();
    expect(host.querySelector('[data-testid="live-agent-task-beta-adv"]')).toBeNull();
    expect(host.querySelector('[data-testid="live-agent-task-beta-ra"]')).toBeNull();
    expect(host.querySelector('[data-testid="live-agent-detail-beta-adv"]')).toBeNull();
    expect(host.querySelector('[data-testid="live-agent-detail-beta-ra"]')).toBeNull();
    expect(item('live-agent-task-beta-rb').textContent).toBe('#2');
    expect(item('live-agent-detail-beta-rb').textContent).toBe('确认回滚开关');
    expect(item('live-agent-beta-rb').title).toContain(`#2 ${bgTitle2}`);

    // Live pty:status on background Beta must preserve summary.tasks
    act(() => {
      useAppStore.getState().handleWsEvent({
        type: 'pty:status',
        workspaceId: 'beta',
        paneId: 'beta-adv',
        state: {
          ...betaRuntime,
          paneId: 'beta-adv',
          workspaceId: 'beta',
          name: 'Advisor',
          role: 'advisor',
          status: 'working',
          activeTaskId: 'task_0a1b2c3d4e5f',
          statusDetail: bgTitle1,
        },
        ts: new Date().toISOString(),
      });
    });
    expect(item('workspace-active-task-seq-beta').textContent).toBe('#1');
    expect(item('workspace-active-task-title-beta').textContent).toBe(bgTitle1);
    expect(host.querySelector('[data-testid="live-agent-detail-beta-adv"]')).toBeNull();

    // Live board:updated title rename on background Beta immediately updates pinned headline without waiting for HTTP
    act(() => {
      useAppStore.getState().handleWsEvent({
        type: 'board:updated',
        workspaceId: 'beta',
        reason: 'task_updated',
        task: {
          id: 'task_0a1b2c3d4e5f',
          workspaceId: 'beta',
          seq: 1,
          title: bgTitle1Renamed,
          description: '',
          status: 'active',
          priority: 'high',
          source: 'manual',
          labels: [],
          archived: false,
          reviewRound: 0,
          maxReviewRounds: 2,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:01:00.000Z',
        },
        ts: new Date().toISOString(),
      });
    });
    expect(item('workspace-active-task-seq-beta').textContent).toBe('#1');
    expect(item('workspace-active-task-title-beta').textContent).toBe(bgTitle1Renamed);
  });
});
