// @vitest-environment happy-dom
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaneConfig, PaneRuntimeState, WorkspaceConfig } from '@24hours/shared';
import { PaneCard } from '../src/components/panes/PaneCard';
import { SquadSection } from '../src/components/settings/SquadSection';
import { translate } from '../src/i18n';
import { useAppStore } from '../src/store/appStore';

vi.mock('../src/components/panes/TerminalView', () => ({
  TerminalView: ({ paneId }: { paneId: string }) =>
    createElement('div', { 'data-testid': `mock-terminal-${paneId}` }),
}));

const timestamp = '2026-12-07T14:30:00.000Z';
const initialState = useAppStore.getState();

let host: HTMLDivElement;
let root: Root;

function makePane(overrides: Partial<PaneConfig> = {}): PaneConfig {
  return {
    id: 'pane-dev-1',
    workspaceId: 'ws-restart-ui',
    name: 'Dev',
    role: 'dev',
    adapterId: 'claude',
    model: 'claude-sonnet-4-6',
    permissionScope: 'workspace-write',
    autoApprove: false,
    autoRestart: true,
    persistent: true,
    order: 0,
    ...overrides,
  };
}

function makeRuntime(pane: PaneConfig, overrides: Partial<PaneRuntimeState> = {}): PaneRuntimeState {
  return {
    paneId: pane.id,
    workspaceId: pane.workspaceId,
    name: pane.name,
    role: pane.role,
    adapterId: pane.adapterId,
    status: 'idle',
    statusSource: 'manual',
    cwd: '/tmp/ws-restart-ui',
    cols: 120,
    rows: 36,
    restartCount: 0,
    stalled: false,
    needsRestart: false,
    ...overrides,
  };
}

function makeWorkspace(panes: PaneConfig[]): WorkspaceConfig {
  return {
    id: 'ws-restart-ui',
    name: 'Restart UX Squad',
    repoPath: '/tmp/ws-restart-ui',
    defaultBranch: 'main',
    worktreeEnabled: true,
    maxReviewRounds: 2,
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    verifyCommands: [],
    autoStartPanes: false,
    patrols: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    panes,
  };
}

function byTestId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.querySelector<T>(`[data-testid="${id}"]`);
  if (!el) throw new Error(`Missing data-testid="${id}"`);
  return el;
}

function queryTestId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.querySelector<T>(`[data-testid="${id}"]`);
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('Pane needsRestart badge & one-click hot restart UX', () => {
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
    useAppStore.setState(initialState);
  });

  it.each(['linux', 'darwin', 'win32'] as const)('only advertises read-only launch support when the adapter has it on %s', async platform => {
    vi.stubGlobal('twentyFourHours', { platform });
    try {
      for (const adapterId of ['shell', 'agy', 'claude', 'codex']) {
        const pane = makePane({ adapterId, permissionScope: 'read-only' });
        await act(() => root.render(createElement(PaneCard, {
          config: pane, workspaceId: pane.workspaceId, runtime: makeRuntime(pane), draftWaitMs: 15_000,
          isFocused: true, isMaximized: false, onFocus: vi.fn(),
        })));
        const supported = adapterId === 'claude' || adapterId === 'codex';
        expect(Boolean(queryTestId('pane-ro-badge'))).toBe(supported);
        expect(Boolean(queryTestId('pane-ro-unsupported'))).toBe(!supported);
      }
    } finally { vi.unstubAllGlobals(); }
  });

  it('shows how many messages will be delivered before starting a stopped pane', async () => {
    const config = makePane();
    const ws = makeWorkspace([config]);
    const handoffs = ['queued', 'delivered', 'queued'].map((deliveryStatus, index) => ({
      id: 'handoff-' + index, workspaceId: ws.id, toPaneId: config.id, deliveryStatus,
    }));
    useAppStore.setState({ activeWorkspace: ws, activeWorkspaceId: ws.id, locale: 'en', handoffs });
    await act(() => root.render(createElement(PaneCard, {
      config, workspaceId: ws.id, runtime: makeRuntime(config, { status: 'exited' }),
      draftWaitMs: 15_000, isFocused: true, isMaximized: false, onFocus: vi.fn(),
    })));
    expect(byTestId('pane-empty-start-' + config.id).textContent).toContain('2 queued');
    await act(() => useAppStore.setState({ handoffs: [] }));
    expect(queryTestId('pane-queued-' + config.id)).toBeNull();
  });

  it('renders restrained needsRestart pill in PaneCard only when running, and triggers restartPane on click', async () => {
    const pane = makePane();
    const ws = makeWorkspace([pane]);
    const paneAction = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({
      ...initialState,
      locale: 'zh-CN',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      workspaces: [ws],
      panes: [makeRuntime(pane, { status: 'idle', needsRestart: true })],
      paneAction,
    });

    await act(async () => {
      root.render(
        createElement(PaneCard, {
          config: pane,
          workspaceId: ws.id,
          runtime: makeRuntime(pane, { status: 'idle', needsRestart: true }),
          draftWaitMs: 15_000,
          isFocused: true,
          isMaximized: false,
          onFocus: vi.fn(),
        }),
      );
    });

    const pill = byTestId<HTMLButtonElement>(`pane-needs-restart-${pane.id}`);
    expect(pill.textContent).toContain(translate('zh-CN', 'panes.card.needsRestartBadge'));
    await act(async () => {
      pill.click();
    });
    expect(paneAction).toHaveBeenCalledExactlyOnceWith(pane.id, 'restart');

    // Exited/stopped pane never shows the needsRestart pill even if stale flag were present
    await act(async () => {
      root.render(
        createElement(PaneCard, {
          config: pane,
          workspaceId: ws.id,
          runtime: makeRuntime(pane, { status: 'exited', needsRestart: true }),
          draftWaitMs: 15_000,
          isFocused: true,
          isMaximized: false,
          onFocus: vi.fn(),
        }),
      );
    });
    expect(queryTestId(`pane-needs-restart-${pane.id}`)).toBeNull();
  });

  it('shows post-save gentle restart strip in SquadSection without auto-killing working panes, and restarts on explicit click', async () => {
    const idlePane = makePane({ id: 'pane-idle', name: 'Idle Dev' });
    const workingPane = makePane({ id: 'pane-working', name: 'Busy Dev', order: 1 });
    const ws = makeWorkspace([idlePane, workingPane]);
    const paneAction = vi.fn().mockResolvedValue(undefined);
    const updatePane = vi.fn().mockImplementation(async (paneId: string) => {
      useAppStore.setState((state) => ({
        panes: state.panes.map((rt) =>
          rt.paneId === paneId ? { ...rt, needsRestart: true } : rt,
        ),
      }));
    });

    useAppStore.setState({
      ...initialState,
      locale: 'en',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      workspaces: [ws],
      adapters: [
        {
          id: 'claude',
          name: 'Claude Code',
          command: 'claude',
          detected: true,
          autoApproveArgs: ['--dangerously-skip-permissions'],
          recommendedRoles: ['dev'],
          supportsHooks: true,
          supportsOscStatus: false,
        },
      ],
      panes: [
        makeRuntime(idlePane, { status: 'idle', needsRestart: false }),
        makeRuntime(workingPane, { status: 'working', needsRestart: false }),
      ],
      updatePane,
      paneAction,
    });

    await act(async () => {
      root.render(createElement(SquadSection));
    });

    // Initially no needsRestart badges or strips
    expect(queryTestId(`squad-pane-needs-restart-${idlePane.id}`)).toBeNull();
    expect(queryTestId(`squad-pane-restart-bar-${idlePane.id}`)).toBeNull();

    // 1. Edit and save the IDLE pane -> NEVER auto-restarts, shows post-save idle prompt + 1-click Restart Now
    await act(async () => {
      byTestId<HTMLButtonElement>(`edit-pane-${idlePane.id}`).click();
    });
    await act(async () => {
      byTestId<HTMLButtonElement>('pane-form-auto-approve').click();
    });
    await act(async () => {
      byTestId<HTMLButtonElement>('pane-form-submit').click();
    });
    await flush();

    expect(updatePane).toHaveBeenCalledTimes(1);
    expect(paneAction).not.toHaveBeenCalled();
    expect(byTestId(`squad-pane-needs-restart-${idlePane.id}`).textContent).toContain(
      translate('en', 'settings.squad.needsRestartBadge'),
    );
    const idleBar = byTestId(`squad-pane-restart-bar-${idlePane.id}`);
    expect(idleBar.textContent).toContain(
      translate('en', 'settings.squad.needsRestartSavedIdleNotice'),
    );

    // Explicit click on one-click Restart button triggers restartPane
    await act(async () => {
      byTestId<HTMLButtonElement>(`squad-pane-restart-${idlePane.id}`).click();
    });
    expect(paneAction).toHaveBeenCalledExactlyOnceWith(idlePane.id, 'restart');

    // 2. Edit and save the WORKING pane -> NEVER auto-kills, shows gentle working notice advising wait until idle
    paneAction.mockClear();
    await act(async () => {
      byTestId<HTMLButtonElement>(`edit-pane-${workingPane.id}`).click();
    });
    await act(async () => {
      byTestId<HTMLButtonElement>('pane-form-auto-approve').click();
    });
    await act(async () => {
      byTestId<HTMLButtonElement>('pane-form-submit').click();
    });
    await flush();

    expect(paneAction).not.toHaveBeenCalled();
    const workingBar = byTestId(`squad-pane-restart-bar-${workingPane.id}`);
    expect(workingBar.textContent).toContain(
      translate('en', 'settings.squad.needsRestartWorkingNotice'),
    );
  });
});
