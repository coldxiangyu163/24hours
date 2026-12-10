// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CLI_ADAPTERS,
  type KnownAdapterId,
  type MergePreview,
  type PaneConfig,
  type PaneRuntimeState,
  type Task,
  type TaskDiffResponse,
  type WorkspaceConfig,
  type WorkspaceGitChangesResponse,
  type WorkspaceSnapshotResponse,
} from '@24hours/shared';
import { App } from '../src/App';
import { apiClient } from '../src/api/client';
import { wsClient } from '../src/api/ws';
import { MergeGateCard, localizeMergeWarning } from '../src/components/board/MergeGateCard';
import { NewTaskModal } from '../src/components/board/NewTaskModal';
import { TaskDetailDrawer } from '../src/components/board/TaskDetailDrawer';
import { UnifiedDiffViewer } from '../src/components/common/UnifiedDiffViewer';
import { TopBar } from '../src/components/layout/TopBar';
import { ChangesCompanionDrawer } from '../src/components/panes/ChangesCompanionDrawer';
import { GitDiffFileList } from '../src/components/panes/GitDiffFileList';
import { PaneCard } from '../src/components/panes/PaneCard';
import {
  AdaptersSection,
  getLocalizedAdapterDescription,
} from '../src/components/settings/AdaptersSection';
import { GuardrailsSection } from '../src/components/settings/GuardrailsSection';
import { SettingsView } from '../src/components/settings/SettingsView';
import { resetWorkspaceSync, useAppStore } from '../src/store/appStore';

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

const TS = '2026-12-03T00:00:00.000Z';
const BUILTIN_ADAPTER_IDS = Object.keys(DEFAULT_CLI_ADAPTERS) as KnownAdapterId[];

const paneDev: PaneConfig = {
  id: 'pane-dev',
  workspaceId: 'ws-a',
  name: 'Dev',
  role: 'dev',
  adapterId: 'claude',
  model: 'claude-sonnet-4',
  permissionScope: 'workspace-write',
  autoRestart: true,
  persistent: true,
  order: 0,
};

const paneAdvisor: PaneConfig = {
  id: 'pane-adv',
  workspaceId: 'ws-a',
  name: 'Advisor',
  role: 'advisor',
  adapterId: 'agy',
  permissionScope: 'workspace-write',
  autoRestart: true,
  persistent: true,
  order: 1,
};

const runtimeDevExited: PaneRuntimeState = {
  paneId: paneDev.id,
  workspaceId: paneDev.workspaceId,
  name: paneDev.name,
  role: paneDev.role,
  adapterId: paneDev.adapterId,
  model: paneDev.model,
  status: 'exited',
  statusSource: 'manual',
  pid: null,
  exitCode: 0,
  cols: 80,
  rows: 24,
  restartCount: 0,
  stalled: false,
};

const workspaceA: WorkspaceConfig = {
  id: 'ws-a',
  name: 'Workspace Alpha',
  repoPath: '/tmp/alpha',
  defaultBranch: 'main',
  worktreeEnabled: true,
  maxReviewRounds: 2,
  draftWaitMs: 15_000,
  stallTimeoutMs: 600_000,
  verifyCommands: [],
  autoStartPanes: false,
  panes: [paneDev, paneAdvisor],
  patrols: [],
  createdAt: TS,
  updatedAt: TS,
};

const workspaceB: WorkspaceConfig = {
  ...workspaceA,
  id: 'ws-b',
  name: 'Workspace Beta',
  repoPath: '/tmp/beta',
  panes: [],
};

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-50',
    workspaceId: workspaceA.id,
    seq: 50,
    title: 'Closing UX refinements',
    description: 'Ensure smooth UX',
    status: 'review',
    priority: 'high',
    source: 'manual',
    labels: ['ux'],
    archived: false,
    reviewRound: 0,
    maxReviewRounds: 2,
    branchName: '24h/diff-659bda',
    assignedPaneId: paneDev.id,
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  };
}

function setInputValue(
  el: HTMLInputElement | HTMLSelectElement,
  value: string,
) {
  const proto = el instanceof HTMLSelectElement
    ? HTMLSelectElement.prototype
    : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
}

describe('Task #50 UX closing & shared UnifiedDiffViewer', () => {
  let host: HTMLDivElement;
  let root: Root;

  const byId = <T extends HTMLElement = HTMLElement>(testId: string): T => {
    const el = host.querySelector<T>(`[data-testid="${testId}"]`);
    if (!el) throw new Error(`Missing [data-testid="${testId}"]`);
    return el;
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.stubGlobal('matchMedia', (media: string) => Object.assign(new EventTarget(), {
      media,
      matches: media.includes('min-width: 48rem') || media.includes('min-width: 80rem'),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));
    vi.spyOn(wsClient, 'connect').mockImplementation(() => {});
    vi.spyOn(wsClient, 'subscribeWorkspace').mockImplementation(() => {});
    vi.spyOn(wsClient, 'getCachedPaneChars').mockReturnValue(0);
    vi.spyOn(wsClient, 'subscribePane').mockImplementation(() => () => {});
    vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
    vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockImplementation(async (id): Promise<WorkspaceSnapshotResponse> => ({
      workspace: id === workspaceB.id ? workspaceB : workspaceA,
      panes: id === workspaceA.id ? [runtimeDevExited] : [],
      tasks: [],
      handoffs: [],
      patrols: [],
      recentPatrolRuns: [],
      alerts: [],
    }));
    vi.spyOn(apiClient, 'getWorkspaceGitChanges').mockResolvedValue({
      workspaceId: workspaceA.id,
      cwd: workspaceA.repoPath,
      branch: 'main',
      headSha: 'aaa1111',
      clean: true,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
      generatedAt: TS,
    } satisfies WorkspaceGitChangesResponse);

    resetWorkspaceSync();
    useAppStore.setState({
      ...useAppStore.getInitialState(),
      locale: 'en',
      workspaces: [workspaceA, workspaceB],
      activeWorkspaceId: workspaceA.id,
      activeWorkspace: workspaceA,
      panes: [runtimeDevExited],
      focusedPaneId: paneDev.id,
      tasks: [makeTask()],
      adapters: BUILTIN_ADAPTER_IDS.map((id) => ({
        ...DEFAULT_CLI_ADAPTERS[id],
        detected: true,
        capabilities: { hooks: false, osc: false, resume: false, readOnly: false },
      })),
      fetchHealth: vi.fn().mockResolvedValue(null),
      fetchAdapters: vi.fn().mockResolvedValue(undefined),
      fetchWorkspaces: vi.fn().mockResolvedValue(undefined),
    }, true);

    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => root?.unmount());
    host?.remove();
    useAppStore.setState(useAppStore.getInitialState(), true);
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('1. Settings unsaved policy guard across sub-tabs, main views, and workspaces', () => {
    it('prompts before switching settings tabs or views, preserves draft on Keep Editing, discards on confirm, and clears after Save', async () => {
      const updateWsSpy = vi.spyOn(apiClient, 'updateWorkspace').mockImplementation(async (id, patch) => ({
        workspace: {
          ...workspaceA,
          id,
          defaultBranch: patch.defaultBranch ?? workspaceA.defaultBranch,
        },
      }));

      useAppStore.setState({ activeView: 'settings', settingsTab: 'policy' });
      await act(async () => {
        root.render(createElement(SettingsView));
      });

      const branchInput = byId<HTMLInputElement>('guardrails-branch-input');
      expect(branchInput.value).toBe('main');
      expect(useAppStore.getState().settingsGuardrailsDirty).toBe(false);

      // Modify policy draft
      await act(async () => {
        setInputValue(branchInput, 'release/v2');
      });
      expect(useAppStore.getState().settingsGuardrailsDirty).toBe(true);
      expect(byId('guardrails-dirty-bar')).toBeTruthy();

      // Same-tab click does NOT show confirm dialog
      await act(async () => {
        byId('settings-tab-policy').click();
      });
      expect(host.querySelector('[data-testid="confirm-dialog"]')).toBeNull();

      // Switching sub-tab triggers confirm dialog; "Keep Editing" preserves draft
      await act(async () => {
        byId('settings-tab-general').click();
      });
      expect(byId('confirm-dialog')).toBeTruthy();
      expect(useAppStore.getState().settingsTab).toBe('policy');

      await act(async () => {
        byId('confirm-dialog-cancel').click();
      });
      expect(host.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
      expect(useAppStore.getState().settingsTab).toBe('policy');
      expect(byId<HTMLInputElement>('guardrails-branch-input').value).toBe('release/v2');

      // Saving policy clears dirty state automatically so subsequent navigation is immediate
      await act(async () => {
        byId('save-guardrails-button').click();
        await Promise.resolve();
      });
      expect(updateWsSpy).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().settingsGuardrailsDirty).toBe(false);

      await act(async () => {
        byId('settings-tab-general').click();
      });
      expect(host.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
      expect(useAppStore.getState().settingsTab).toBe('general');

      // Go back to policy, dirty again, then confirm "Discard & Leave" to switch sub-tab
      await act(async () => {
        byId('settings-tab-policy').click();
      });
      await act(async () => {
        setInputValue(byId<HTMLInputElement>('guardrails-branch-input'), 'temp-branch');
      });
      expect(useAppStore.getState().settingsGuardrailsDirty).toBe(true);

      await act(async () => {
        byId('settings-tab-squad').click();
      });
      expect(byId('confirm-dialog')).toBeTruthy();
      await act(async () => {
        byId('confirm-dialog-confirm').click();
      });
      expect(host.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
      expect(useAppStore.getState().settingsTab).toBe('squad');
      expect(useAppStore.getState().settingsGuardrailsDirty).toBe(false);
    });

    it('intercepts main view navigation, global shortcuts, and workspace switches while policy draft is dirty', async () => {
      useAppStore.setState({ activeView: 'settings', settingsTab: 'policy' });
      await act(async () => {
        root.render(createElement(App));
      });

      await act(async () => {
        setInputValue(byId<HTMLInputElement>('guardrails-branch-input'), 'dirty-feature');
      });
      expect(useAppStore.getState().settingsGuardrailsDirty).toBe(true);

      // Main view switch (Workspace settings -> 24h Patrols entry) is intercepted
      await act(async () => {
        byId('settings-workspace-patrols').click();
      });
      expect(byId('confirm-dialog')).toBeTruthy();
      expect(useAppStore.getState().activeView).toBe('settings');

      await act(async () => {
        byId('confirm-dialog-cancel').click();
      });
      expect(byId<HTMLInputElement>('guardrails-branch-input').value).toBe('dirty-feature');

      // Global Cmd/Ctrl+2 shortcut is ALSO intercepted while policy draft is dirty
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      expect(byId('confirm-dialog')).toBeTruthy();
      expect(useAppStore.getState().activeView).toBe('settings');

      await act(async () => {
        byId('confirm-dialog-cancel').click();
      });
      expect(byId<HTMLInputElement>('guardrails-branch-input').value).toBe('dirty-feature');

      // Workspace switch via SidebarRail is intercepted and executes on confirm
      await act(async () => {
        byId(`workspace-option-${workspaceB.id}`).click();
      });
      expect(byId('confirm-dialog')).toBeTruthy();
      expect(useAppStore.getState().activeWorkspaceId).toBe(workspaceA.id);

      await act(async () => {
        byId('confirm-dialog-confirm').click();
        await Promise.resolve();
      });
      expect(useAppStore.getState().activeWorkspaceId).toBe(workspaceB.id);
      expect(useAppStore.getState().settingsGuardrailsDirty).toBe(false);
    });

    it('guards newly created workspaces via pendingSettingsNavigation when policy draft is dirty and respects Guardrails Hooks order across null workspace transitions', async () => {
      const workspaceC: WorkspaceConfig = {
        ...workspaceA,
        id: 'ws-c',
        name: 'Workspace Charlie',
        repoPath: '/tmp/charlie',
        panes: [],
      };
      vi.spyOn(apiClient, 'createWorkspace').mockResolvedValue(workspaceC);
      vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockImplementation(async (id): Promise<WorkspaceSnapshotResponse> => ({
        workspace: id === workspaceC.id ? workspaceC : id === workspaceB.id ? workspaceB : workspaceA,
        panes: id === workspaceA.id ? [runtimeDevExited] : [],
        tasks: [],
        handoffs: [],
        patrols: [],
        recentPatrolRuns: [],
        alerts: [],
      }));

      // React Rules of Hooks: activeWorkspace switching null -> ws -> null must not throw
      await act(async () => {
        useAppStore.setState({ activeWorkspace: null, activeWorkspaceId: null });
        root.render(createElement(GuardrailsSection));
      });
      await act(async () => {
        useAppStore.setState({ activeWorkspace: workspaceA, activeWorkspaceId: workspaceA.id });
      });
      expect(byId('guardrails-branch-input')).toBeTruthy();

      useAppStore.setState({ activeView: 'settings', settingsTab: 'policy' });
      await act(async () => {
        root.render(createElement(SettingsView));
      });

      await act(async () => {
        setInputValue(byId<HTMLInputElement>('guardrails-branch-input'), 'unsaved-policy');
      });
      expect(useAppStore.getState().settingsGuardrailsDirty).toBe(true);

      await act(async () => {
        await useAppStore.getState().createWorkspace({
          name: 'Workspace Charlie',
          repoPath: '/tmp/charlie',
          defaultBranch: 'main',
          worktreeEnabled: true,
          panes: [],
        });
      });

      // Confirm dialog intercepts auto-select of the newly created workspace until user confirms
      expect(byId('confirm-dialog')).toBeTruthy();
      expect(useAppStore.getState().activeWorkspaceId).toBe(workspaceA.id);
      expect(useAppStore.getState().pendingSettingsNavigation).not.toBeNull();

      await act(async () => {
        byId('confirm-dialog-cancel').click();
      });
      expect(useAppStore.getState().activeWorkspaceId).toBe(workspaceA.id);
      expect(byId<HTMLInputElement>('guardrails-branch-input').value).toBe('unsaved-policy');

      // Re-creating & confirming "Discard & Leave" executes navigation to the newly created workspace
      await act(async () => {
        await useAppStore.getState().createWorkspace({
          name: 'Workspace Charlie',
          repoPath: '/tmp/charlie',
          defaultBranch: 'main',
          worktreeEnabled: true,
          panes: [],
        });
      });
      expect(byId('confirm-dialog')).toBeTruthy();
      await act(async () => {
        byId('confirm-dialog-confirm').click();
        await Promise.resolve();
      });
      expect(useAppStore.getState().activeWorkspaceId).toBe(workspaceC.id);
      expect(useAppStore.getState().settingsGuardrailsDirty).toBe(false);
    });
  });

  describe('2. TopBar companion highlights & Squad "+ Add Pane" shortcut', () => {
    it('highlights Changes across changes/commits/gate and Files only on files, and navigates to Squad new-pane form from TopBar menu', async () => {
      await act(async () => {
        root.render(createElement(App));
      });

      await act(async () => {
        useAppStore.getState().openCompanionDrawer('changes');
      });
      expect(byId('topbar-changes-toggle').getAttribute('aria-pressed')).toBe('true');
      expect(byId('topbar-files-toggle').getAttribute('aria-pressed')).toBe('false');

      await act(async () => {
        useAppStore.getState().openCompanionDrawer('files');
      });
      expect(byId('topbar-changes-toggle').getAttribute('aria-pressed')).toBe('false');
      expect(byId('topbar-files-toggle').getAttribute('aria-pressed')).toBe('true');

      await act(async () => {
        useAppStore.getState().openCompanionDrawer('commits');
      });
      expect(byId('topbar-changes-toggle').getAttribute('aria-pressed')).toBe('true');
      expect(byId('topbar-files-toggle').getAttribute('aria-pressed')).toBe('false');

      await act(async () => {
        useAppStore.getState().openCompanionDrawer('gate');
      });
      expect(byId('topbar-changes-toggle').getAttribute('aria-pressed')).toBe('true');
      expect(byId('topbar-files-toggle').getAttribute('aria-pressed')).toBe('false');

      // Open TopBar squad menu -> click "+ Add Pane" -> jumps to Settings > Squad with new-pane form open
      await act(async () => {
        byId('topbar-squad-menu-trigger').click();
      });
      expect(byId('topbar-add-pane')).toBeTruthy();
      await act(async () => {
        byId('topbar-add-pane').click();
      });

      expect(useAppStore.getState()).toMatchObject({
        activeView: 'settings',
        settingsTab: 'squad',
        pendingSquadNewPane: false,
      });
      expect(byId('squad-section')).toBeTruthy();
      expect(byId('pane-editor-form')).toBeTruthy();
    });

    it('exposes TopBar + Add Pane menu entry safely in TopBar standalone render', async () => {
      await act(async () => {
        root.render(
          createElement(TopBar, {
            onQuickNewTask: () => {},
            onOpenCommandPalette: () => {},
            onOpenMobileNav: () => {},
          }),
        );
      });

      await act(async () => {
        byId('topbar-squad-menu-trigger').click();
      });
      expect(byId('topbar-add-pane').textContent).toContain('Add Pane');
    });
  });

  describe('3. Empty exited-pane centered guide card vs historical output pill', () => {
    it('shows pending lifecycle actions, blocks competing commands on that pane and preserves live status', async () => {
      const first = Promise.withResolvers<{ runtime: PaneRuntimeState }>();
      const other = Promise.withResolvers<{ runtime: PaneRuntimeState }>();
      const start = vi.spyOn(apiClient, 'startPane').mockReturnValue(first.promise);
      const restart = vi.spyOn(apiClient, 'restartPane').mockReturnValue(other.promise);
      await act(async () => { root.render(createElement(App)); });

      await act(() => {
        byId(`pane-empty-start-${paneDev.id}`).click();
        byId(`pane-start-${paneDev.id}`).click();
        void useAppStore.getState().paneAction(paneDev.id, 'restart');
      });
      expect(start).toHaveBeenCalledTimes(1);
      expect(restart).not.toHaveBeenCalled();
      expect(byId<HTMLButtonElement>(`pane-restart-${paneDev.id}`).disabled).toBe(true);
      expect(byId(`pane-empty-start-${paneDev.id}`).textContent).toContain('Starting…');
      expect(byId<HTMLButtonElement>(`pane-restart-${paneAdvisor.id}`).disabled).toBe(false);

      await act(() => { void useAppStore.getState().paneAction(paneAdvisor.id, 'restart'); });
      expect(restart).toHaveBeenCalledWith(workspaceA.id, paneAdvisor.id);
      const live: PaneRuntimeState = { ...runtimeDevExited, pid: 321, status: 'working', statusSource: 'hook' };
      await act(() => useAppStore.getState().handleWsEvent({
        type: 'pty:status', workspaceId: workspaceA.id, paneId: paneDev.id, state: live, ts: TS,
      }));
      await act(() => first.resolve({ runtime: { ...live, status: 'idle' } }));
      expect(byId(`pane-card-${paneDev.id}`).dataset.paneStatus).toBe('working');
      expect(byId<HTMLButtonElement>(`pane-stop-${paneDev.id}`).disabled).toBe(false);
      expect(byId<HTMLButtonElement>(`pane-restart-${paneAdvisor.id}`).disabled).toBe(true);

      await act(() => other.reject(new Error('Cannot restart this pane')));
      expect(byId<HTMLButtonElement>(`pane-restart-${paneAdvisor.id}`).disabled).toBe(false);
      expect(useAppStore.getState().toasts.some((toast) => toast.description === 'Cannot restart this pane')).toBe(true);
    });

    it('isolates pending actions across workspaces with the same pane ID and keeps a newer snapshot', async () => {
      const beta = { ...workspaceB, panes: [{ ...paneDev, workspaceId: workspaceB.id }] };
      const betaRuntime: PaneRuntimeState = { ...runtimeDevExited, workspaceId: beta.id, pid: 444, status: 'working' };
      const snapshot: WorkspaceSnapshotResponse = {
        workspace: beta, panes: [betaRuntime], tasks: [], handoffs: [], patrols: [], recentPatrolRuns: [], alerts: [],
      };
      useAppStore.setState({ workspaces: [workspaceA, beta] });
      vi.mocked(apiClient.getWorkspaceSnapshot).mockResolvedValue(snapshot);
      const alphaRequest = Promise.withResolvers<{ runtime: PaneRuntimeState }>();
      const betaRequest = Promise.withResolvers<{ runtime: PaneRuntimeState }>();
      vi.spyOn(apiClient, 'startPane').mockReturnValue(alphaRequest.promise);
      vi.spyOn(apiClient, 'stopPane').mockReturnValue(betaRequest.promise);

      const alphaAction = useAppStore.getState().paneAction(paneDev.id, 'start');
      await useAppStore.getState().selectWorkspace(beta.id);
      expect(useAppStore.getState().pendingPaneActions[paneDev.id]).toBeUndefined();
      const betaAction = useAppStore.getState().paneAction(paneDev.id, 'stop');
      alphaRequest.reject(new Error('Old workspace error'));
      await alphaAction;
      expect(useAppStore.getState().pendingPaneActions[paneDev.id]).toBe('stop');
      expect(useAppStore.getState().toasts.some((toast) => toast.description === 'Old workspace error')).toBe(false);

      const latest = { ...betaRuntime, pid: 555, restartCount: 1 };
      vi.mocked(apiClient.getWorkspaceSnapshot).mockResolvedValueOnce({ ...snapshot, panes: [latest] });
      await useAppStore.getState().refreshActiveWorkspace();
      betaRequest.resolve({ runtime: { ...betaRuntime, status: 'exited' } });
      await betaAction;
      expect(useAppStore.getState().panes).toEqual([latest]);
      expect(useAppStore.getState().pendingPaneActions[paneDev.id]).toBeUndefined();
    });

    it('renders centered guide card when exited without output and switches to bottom-left pill once live or cached output arrives', async () => {
      const paneActionSpy = vi.spyOn(useAppStore.getState(), 'paneAction').mockResolvedValue(undefined);
      let ptyListener: ((data: string, seq: number, isReplay: boolean) => void) | null = null;
      vi.spyOn(wsClient, 'subscribePane').mockImplementation((_paneId, cb) => {
        ptyListener = cb;
        return () => {};
      });

      const originalRaf = window.requestAnimationFrame;
      let rafSeq = 0;
      const queuedFrames = new Map<number, FrameRequestCallback>();
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        const id = ++rafSeq;
        queuedFrames.set(id, cb);
        return id;
      });
      vi.stubGlobal('cancelAnimationFrame', (id: number) => {
        queuedFrames.delete(id);
      });

      try {
        await act(async () => {
          root.render(
            createElement(PaneCard, {
              config: paneDev,
              runtime: runtimeDevExited,
              workspaceRepoPath: workspaceA.repoPath,
              draftWaitMs: 15_000,
              isFocused: true,
              isMaximized: false,
              onFocus: () => {},
            }),
          );
        });

        // Empty exited state -> centered guide card with compact container-query hooks and primary Start Session CTA
        const guideCard = byId(`pane-empty-exited-${paneDev.id}`);
        expect(guideCard.className).toContain('pane-empty-stage');
        expect(byId(`pane-empty-card-${paneDev.id}`).className).toContain('pane-empty-card');
        expect(guideCard.textContent).toContain('Dev');
        expect(guideCard.textContent).toContain('claude / claude-sonnet-4');
        expect(guideCard.textContent).toContain('Start Session');
        expect(host.querySelector(`[data-testid="pane-stopped-banner-${paneDev.id}"]`)).toBeNull();
        const indexCss = readFileSync(resolve(import.meta.dirname, '../src/index.css'), 'utf8');
        expect(indexCss).toContain('@container pane-empty (width < 18rem)');
        expect(indexCss).toContain('@container pane-empty (height < 9.5rem)');
        expect(indexCss).toContain('@container pane-empty (height < 9.5rem) and (width < 18rem)');
        expect(indexCss).toContain('.pane-empty-cta');
        expect(byId(`pane-empty-start-${paneDev.id}`).getAttribute('title')).toContain('Dev');

        await act(async () => {
          byId(`pane-empty-start-${paneDev.id}`).click();
        });
        expect(paneActionSpy).toHaveBeenCalledWith(paneDev.id, 'start');

        // Also test live subscription transition: give terminal container non-zero size & run RAF frames
        const termEl = byId(`terminal-pane-${paneDev.id}`);
        Object.defineProperty(termEl, 'offsetWidth', { configurable: true, value: 640 });
        Object.defineProperty(termEl, 'offsetHeight', { configurable: true, value: 360 });
        await act(async () => {
          for (let step = 0; step < 3 && queuedFrames.size > 0; step += 1) {
            const batch = Array.from(queuedFrames.entries());
            queuedFrames.clear();
            for (const [, cb] of batch) cb(step * 200);
          }
        });

        if (ptyListener) {
          // Empty replay keeps guide card visible
          await act(async () => {
            ptyListener!('', 0, true);
          });
          expect(byId(`pane-empty-exited-${paneDev.id}`)).toBeTruthy();

          // Live chunk immediately switches guide card to bottom-left pill so output stays visible
          await act(async () => {
            ptyListener!('$ echo hello\r\n', 1, false);
          });
          expect(host.querySelector(`[data-testid="pane-empty-exited-${paneDev.id}"]`)).toBeNull();
          const stoppedBanner = byId(`pane-stopped-banner-${paneDev.id}`);
          expect(stoppedBanner.textContent).toContain('Pane stopped');
          expect(stoppedBanner.textContent).toContain('Start');
        } else {
          // Fallback verification with pre-cached historical output on mount
          await act(async () => {
            vi.spyOn(wsClient, 'getCachedPaneChars').mockReturnValue(42);
            root.render(null);
          });
          await act(async () => {
            root.render(
              createElement(PaneCard, {
                config: paneDev,
                runtime: runtimeDevExited,
                workspaceRepoPath: workspaceA.repoPath,
                draftWaitMs: 15_000,
                isFocused: true,
                isMaximized: false,
                onFocus: () => {},
              }),
            );
          });
          expect(host.querySelector(`[data-testid="pane-empty-exited-${paneDev.id}"]`)).toBeNull();
          expect(byId(`pane-stopped-banner-${paneDev.id}`).textContent).toContain('Pane stopped');
        }
      } finally {
        vi.stubGlobal('requestAnimationFrame', originalRaf);
      }
    });

    it('expands/collapses PaneCard waiting_input & blocked banners in place and dispatches focus/Enter/Esc/Ctrl+C only on explicit click', async () => {
      const sendInputSpy = vi.spyOn(wsClient, 'sendInput').mockImplementation(() => {});
      const onFocus = vi.fn();
      const longDetail =
        'Confirm destructive rebase onto origin/main — verify commit range before continuing\nLine 2 extra context that must not be clipped when expanded.';
      const waitingRuntime: PaneRuntimeState = {
        ...runtimeDevExited,
        status: 'waiting_input',
        pid: 4321,
        exitCode: null,
        statusDetail: longDetail,
      };

      await act(async () => {
        root.render(
          createElement(PaneCard, {
            config: paneDev,
            runtime: waitingRuntime,
            workspaceRepoPath: workspaceA.repoPath,
            draftWaitMs: 15_000,
            isFocused: true,
            isMaximized: false,
            onFocus,
          }),
        );
      });

      // Default collapsed state locks strict single-row 1.5rem height (h-[var(--pane-status-detail-h)]) and hides action buttons below 22rem so narrow splits keep terminal height & full toggle
      const banner = byId(`pane-status-detail-${paneDev.id}`);
      const detailText = byId(`pane-status-detail-text-${paneDev.id}`);
      const toggle = byId<HTMLButtonElement>(`pane-status-detail-toggle-${paneDev.id}`);
      const actions = byId(`pane-detail-actions-${paneDev.id}`);
      expect(banner.getAttribute('data-expanded')).toBe('false');
      expect(banner.style.getPropertyValue('--pane-status-detail-h')).toBe('1.5rem');
      expect(banner.className).toContain('h-[var(--pane-status-detail-h)]');
      expect(banner.className).toContain('flex-row');
      expect(banner.className).not.toContain('overflow-y-auto');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(toggle.className).toContain('flex-1');
      expect(toggle.className).toContain('min-w-0');
      expect(actions.className).toContain('hidden');
      expect(actions.className).toContain('@[22rem]:flex');
      expect(actions.className).toContain('flex-nowrap');
      expect(host.querySelector(`[data-testid="pane-status-detail-spacer-${paneDev.id}"]`)).toBeNull();
      expect(byId(`pane-detail-key-esc-${paneDev.id}`).className).toContain('max-w-full');
      expect(byId(`pane-detail-key-ctrlc-${paneDev.id}`).className).toContain('max-w-full');
      expect(detailText.className).toContain('truncate');
      expect(sendInputSpy).not.toHaveBeenCalled();

      // Clicking toggle switches to bounded scrollable overlay (max-h-full overflow-y-auto) showing full detail + wrapped quick buttons at any split width
      await act(async () => {
        toggle.click();
      });
      expect(banner.getAttribute('data-expanded')).toBe('true');
      expect(banner.style.getPropertyValue('--pane-status-detail-h')).toBe('');
      expect(banner.className).toContain('absolute');
      expect(banner.className).toContain('max-h-full');
      expect(banner.className).toContain('overflow-y-auto');
      expect(banner.className).toContain('bg-[var(--bg-surface)]');
      expect(byId(`pane-status-detail-spacer-${paneDev.id}`).style.height).toBe('1.5rem');
      expect(actions.className).not.toContain('hidden');
      expect(actions.className).toContain('flex-wrap');
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(detailText.textContent).toBe(longDetail);
      expect(detailText.className).toContain('whitespace-pre-wrap');
      expect(detailText.className).not.toContain('truncate');

      // Clicking quick actions inside expanded overlay works without closing it prematurely
      await act(async () => {
        byId<HTMLButtonElement>(`pane-detail-key-ctrlc-${paneDev.id}`).click();
      });
      expect(sendInputSpy).toHaveBeenLastCalledWith(paneDev.id, '\x03', true);
      expect(banner.getAttribute('data-expanded')).toBe('true');
      sendInputSpy.mockClear();

      // Clicking the strip container itself collapses back cleanly to the 1.5rem row
      await act(async () => {
        banner.click();
      });
      expect(banner.getAttribute('data-expanded')).toBe('false');
      expect(banner.style.getPropertyValue('--pane-status-detail-h')).toBe('1.5rem');
      expect(banner.className).toContain('h-[var(--pane-status-detail-h)]');
      expect(host.querySelector(`[data-testid="pane-status-detail-spacer-${paneDev.id}"]`)).toBeNull();

      // Quick action buttons stopPropagation (keep collapsed state) and invoke exact PTY inputs + terminal focus
      await act(async () => {
        byId<HTMLButtonElement>(`pane-detail-key-enter-${paneDev.id}`).click();
        byId<HTMLButtonElement>(`pane-detail-key-esc-${paneDev.id}`).click();
        byId<HTMLButtonElement>(`pane-detail-key-ctrlc-${paneDev.id}`).click();
      });
      expect(sendInputSpy).toHaveBeenNthCalledWith(1, paneDev.id, '\r', true);
      expect(sendInputSpy).toHaveBeenNthCalledWith(2, paneDev.id, '\x1b', true);
      expect(sendInputSpy).toHaveBeenNthCalledWith(3, paneDev.id, '\x03', true);
      expect(banner.getAttribute('data-expanded')).toBe('false');

      // Focus button triggers onFocus and focuses the internal xterm helper textarea
      const termHost = byId(`terminal-pane-${paneDev.id}`);
      let focusTarget = termHost.querySelector<HTMLTextAreaElement>('textarea.xterm-helper-textarea');
      if (!focusTarget) {
        focusTarget = document.createElement('textarea');
        focusTarget.className = 'xterm-helper-textarea';
        termHost.appendChild(focusTarget);
      }
      await act(async () => {
        byId<HTMLButtonElement>(`pane-detail-focus-${paneDev.id}`).click();
      });
      expect(onFocus).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(focusTarget);
      expect(banner.getAttribute('data-expanded')).toBe('false');

      // Blocked without detail renders zh-CN fallback banner + localized Focus label
      await act(async () => {
        useAppStore.setState({ locale: 'zh-CN' });
        root.render(
          createElement(PaneCard, {
            config: paneDev,
            runtime: { ...waitingRuntime, status: 'blocked', statusDetail: undefined },
            workspaceRepoPath: workspaceA.repoPath,
            draftWaitMs: 15_000,
            isFocused: false,
            isMaximized: false,
            onFocus,
          }),
        );
      });
      expect(byId(`pane-status-detail-text-${paneDev.id}`).textContent).toContain('终端已阻塞');
      expect(byId(`pane-detail-focus-${paneDev.id}`).textContent).toBe('聚焦');
    });

    it('simplifies PaneCard chrome with hover/focus-within action reveal and quiet unfocused headers while keeping TopBar tabs borderless', async () => {
      await act(async () => {
        root.render(
          createElement('div', null,
            createElement(TopBar, {
              onQuickNewTask: () => {},
              onOpenCommandPalette: () => {},
              onOpenMobileNav: () => {},
            }),
            createElement(PaneCard, {
              config: paneDev,
              runtime: { ...runtimeDevExited, status: 'working', pid: 1234, exitCode: null },
              workspaceRepoPath: workspaceA.repoPath,
              draftWaitMs: 15_000,
              isFocused: false,
              showFocusAccent: true,
              isMaximized: false,
              onFocus: () => {},
            }),
            createElement(PaneCard, {
              config: { ...paneDev, id: 'pane-focused', name: 'Focused Pane' },
              runtime: { ...runtimeDevExited, paneId: 'pane-focused', status: 'working', pid: 5678, exitCode: null },
              workspaceRepoPath: workspaceA.repoPath,
              draftWaitMs: 15_000,
              isFocused: true,
              showFocusAccent: true,
              isMaximized: false,
              onFocus: () => {},
            }),
          ),
        );
      });

      const unfocusedCard = byId(`pane-card-${paneDev.id}`);
      const focusedCard = byId('pane-card-pane-focused');
      const unfocusedHeader = byId(`pane-header-${paneDev.id}`);
      const focusedHeader = byId('pane-header-pane-focused');
      expect(unfocusedCard.classList.contains('bg-[var(--bg-terminal)]')).toBe(true);
      expect(focusedCard.classList.contains('bg-[var(--bg-terminal)]')).toBe(true);
      expect(unfocusedHeader.classList.contains('bg-[var(--bg-terminal)]')).toBe(true);
      expect(focusedHeader.classList.contains('bg-[var(--bg-terminal)]')).toBe(true);
      expect(unfocusedHeader.classList.contains('border-[var(--border-subtle)]/55')).toBe(true);
      expect(focusedHeader.classList.contains('border-[var(--border-subtle)]/55')).toBe(true);
      // 焦点只用等粗描边，标题栏不再画顶条；猫头鹰挂在 body 上，只有焦点面板那只探出头
      expect(focusedHeader.className).not.toContain('shadow-[inset');
      expect(unfocusedCard.classList.contains('border-[var(--border-subtle)]/65')).toBe(true);
      expect(focusedCard.classList.contains('border-[var(--accent-fg)]/85')).toBe(true);
      expect(document.querySelector('[data-testid="pane-focus-owl-pane-focused"]')?.classList.contains('is-active')).toBe(true);
      expect(document.querySelector(`[data-testid="pane-focus-owl-${paneDev.id}"]`)?.classList.contains('is-active')).toBe(false);
      expect(focusedCard.className).toContain('forced-colors:border-[Highlight]');
      expect(focusedCard.className).toContain('forced-colors:outline-2');
      expect(focusedCard.className).toContain('forced-colors:-outline-offset-2');
      expect(focusedCard.className).toContain('forced-colors:outline-[Highlight]');
      expect(focusedCard.className).not.toContain('forced-colors:border-2');
      expect(unfocusedCard.className).toContain('forced-colors:border-[CanvasText]');
      expect(byId(`pane-name-${paneDev.id}`).classList.contains('text-[var(--text-secondary)]')).toBe(true);
      expect(byId('pane-name-pane-focused').classList.contains('text-[var(--text-primary)]')).toBe(true);
      expect(byId('pane-name-pane-focused').classList.contains('font-semibold')).toBe(true);

      const searchBtn = byId(`pane-search-${paneDev.id}`);
      const actionWrapper = byId(`pane-header-actions-${paneDev.id}`);
      expect(searchBtn.parentElement).toBe(actionWrapper);
      expect(actionWrapper.className).toContain('opacity-0');
      expect(actionWrapper.className).toContain('group-hover:opacity-100');
      expect(actionWrapper.className).toContain('group-focus-within:opacity-100');
      expect(actionWrapper.className).toContain('pointer-coarse:opacity-100');
      expect(actionWrapper.className).not.toMatch(/\bmax-w-0\b|group-hover:max-w-|group-focus-within:max-w-|pointer-coarse:max-w-/);

      const boardTab = byId('topbar-tab-board');
      expect(boardTab.classList.contains('border')).toBe(false);
      expect(byId('topbar-new-task').classList.contains('border')).toBe(false);
      expect(byId('command-palette-trigger').classList.contains('border')).toBe(false);

      // Split-pane unfocused subtle dimming veil: non-blocking, zero layout shift, disabled in forced-colors / focused / flush / maximized
      const unfocusedVeil = host.querySelector<HTMLElement>(`[data-testid="pane-unfocused-veil-${paneDev.id}"]`);
      expect(unfocusedVeil).not.toBeNull();
      expect(unfocusedVeil?.getAttribute('aria-hidden')).toBe('true');
      expect(unfocusedVeil?.className).toContain('pointer-events-none');
      expect(unfocusedVeil?.className).toContain('absolute');
      expect(unfocusedVeil?.className).toContain('inset-0');
      expect(unfocusedVeil?.className).toContain('bg-[var(--bg-app)]/28');
      expect(unfocusedVeil?.className).toContain('forced-colors:hidden');
      expect(host.querySelector('[data-testid="pane-unfocused-veil-pane-focused"]')).toBeNull();

      // Single-pane (flush) and maximized states never render the dimming veil, and toggling sends zero pty:resize
      const sendResizeSpy = vi.spyOn(wsClient, 'sendResize');
      await act(async () => {
        root.render(
          createElement('div', null,
            createElement(PaneCard, {
              config: { ...paneDev, id: 'pane-flush', name: 'Flush Pane' },
              runtime: { ...runtimeDevExited, paneId: 'pane-flush', status: 'working', pid: 1111, exitCode: null },
              workspaceRepoPath: workspaceA.repoPath,
              draftWaitMs: 15_000,
              isFocused: false,
              showFocusAccent: true,
              flush: true,
              isMaximized: false,
              onFocus: () => {},
            }),
            createElement(PaneCard, {
              config: { ...paneDev, id: 'pane-max', name: 'Max Pane' },
              runtime: { ...runtimeDevExited, paneId: 'pane-max', status: 'working', pid: 2222, exitCode: null },
              workspaceRepoPath: workspaceA.repoPath,
              draftWaitMs: 15_000,
              isFocused: false,
              showFocusAccent: true,
              flush: false,
              isMaximized: true,
              onFocus: () => {},
            }),
          ),
        );
      });
      expect(host.querySelector('[data-testid="pane-unfocused-veil-pane-flush"]')).toBeNull();
      expect(host.querySelector('[data-testid="pane-unfocused-veil-pane-max"]')).toBeNull();
      expect(document.querySelector('[data-testid="pane-focus-owl-pane-flush"]')).toBeNull();
      expect(sendResizeSpy).not.toHaveBeenCalled();
    });

    it('renders autoApprove badge on PaneCard ONLY for workspace-write panes and suppresses it on read-only panes', async () => {
      await act(async () => {
        root.render(
          createElement(
            'div',
            null,
            createElement(PaneCard, {
              config: { ...paneDev, id: 'pane-auto-dev', permissionScope: 'workspace-write', autoApprove: true },
              runtime: { ...runtimeDevExited, paneId: 'pane-auto-dev', status: 'idle' },
              workspaceRepoPath: workspaceA.repoPath,
              draftWaitMs: 15_000,
              isFocused: true,
              isMaximized: false,
              onFocus: () => {},
            }),
            createElement(PaneCard, {
              config: { ...paneDev, id: 'pane-ro-forged', role: 'review', permissionScope: 'read-only', autoApprove: true },
              runtime: { ...runtimeDevExited, paneId: 'pane-ro-forged', status: 'idle' },
              workspaceRepoPath: workspaceA.repoPath,
              draftWaitMs: 15_000,
              isFocused: false,
              isMaximized: false,
              onFocus: () => {},
            }),
          ),
        );
      });
      expect(host.querySelector('[data-testid="pane-auto-approve-badge-pane-auto-dev"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="pane-auto-approve-badge-pane-ro-forged"]')).toBeNull();
    });
  });

  describe('4. Form micro-interactions & zh-CN adapter preset mapping', () => {
    it('updates NewTaskModal submit & Queue only button labels cleanly without task-status-select in en and zh-CN', async () => {
      await act(async () => {
        root.render(createElement(NewTaskModal, { open: true, onClose: () => {} }));
      });

      expect(host.querySelector('[data-testid="task-status-select"]')).toBeNull();
      expect(byId('create-task-submit').textContent).toContain('Create & Send to Advisor');
      expect(byId('create-task-queue-only').textContent).toContain('Queue only');
      expect(byId('new-task-more-options-toggle').getAttribute('aria-expanded')).toBe('false');

      await act(async () => {
        byId('new-task-more-options-toggle').click();
      });
      expect(byId('new-task-more-options-toggle').getAttribute('aria-expanded')).toBe('true');

      await act(async () => {
        byId<HTMLInputElement>('new-task-route-dev').click();
      });
      expect(byId('create-task-submit').textContent).toContain('Create & Send to Dev');

      await act(async () => {
        byId<HTMLInputElement>('new-task-route-none').click();
      });
      expect(byId('create-task-submit').textContent).toContain('Save to Inbox');
      expect(host.querySelector('[data-testid="create-task-queue-only"]')).toBeNull();

      await act(async () => {
        useAppStore.setState({ locale: 'zh-CN' });
      });
      expect(byId('create-task-submit').textContent).toContain('仅保存到待分配');

      await act(async () => {
        byId<HTMLInputElement>('new-task-route-advisor').click();
      });
      expect(byId('create-task-submit').textContent).toContain('创建并交给 Advisor');
      expect(byId('create-task-queue-only').textContent).toContain('仅入队待分配');
    });

    it('hides DraftShield indicators during idle human typing and shows them only on waiting_draft_shield handoffs', async () => {
      const futureIso = new Date(Date.now() + 12_000).toISOString();
      const shieldedRuntime: PaneRuntimeState = {
        ...runtimeDevExited,
        status: 'working',
        pid: 1234,
        exitCode: null,
        lastHumanInputAt: new Date().toISOString(),
        draftProtectedUntil: futureIso,
      };
      useAppStore.setState({
        panes: [shieldedRuntime],
        handoffs: [],
      });

      await act(async () => {
        root.render(
          createElement('div', null,
            createElement(TopBar, {
              onQuickNewTask: () => {},
              onOpenCommandPalette: () => {},
              onOpenMobileNav: () => {},
            }),
            createElement(PaneCard, {
              config: paneDev,
              runtime: shieldedRuntime,
              workspaceRepoPath: workspaceA.repoPath,
              draftWaitMs: 15_000,
              isFocused: true,
              isMaximized: false,
              onFocus: () => {},
            }),
          ),
        );
      });

      // Normal typing leaves both TopBar tab & PaneCard completely silent
      expect(host.querySelector(`[data-testid="pane-shield-${paneDev.id}"]`)).toBeNull();
      expect(host.querySelector(`[data-testid="tab-shield-pane:${paneDev.id}"]`)).toBeNull();

      // Delivered handoff still remains silent
      await act(async () => {
        useAppStore.setState({
          handoffs: [{
            id: 'h-delivered',
            workspaceId: workspaceA.id,
            toPaneId: paneDev.id,
            toRole: 'dev',
            kind: 'assign',
            message: 'Delivered',
            escalatedToAdvisor: false,
            deliveryStatus: 'delivered',
            respectDraftShield: true,
            createdAt: TS,
          }],
        });
      });
      expect(host.querySelector(`[data-testid="pane-shield-${paneDev.id}"]`)).toBeNull();
      expect(host.querySelector(`[data-testid="tab-shield-pane:${paneDev.id}"]`)).toBeNull();

      // Only waiting_draft_shield surfaces deferred countdown on both PaneCard & TopBar tab
      await act(async () => {
        useAppStore.setState({
          handoffs: [{
            id: 'h-deferred',
            workspaceId: workspaceA.id,
            toPaneId: paneDev.id,
            toRole: 'dev',
            kind: 'assign',
            message: 'Wait for human typing',
            escalatedToAdvisor: false,
            deliveryStatus: 'waiting_draft_shield',
            respectDraftShield: true,
            createdAt: TS,
          }],
        });
      });
      expect(byId(`pane-shield-${paneDev.id}`).textContent).toMatch(/\d+s|Deferred/);
      expect(byId(`tab-shield-pane:${paneDev.id}`)).toBeTruthy();
    });

    it('stops only the running panes the user confirmed', async () => {
      const paneAction = vi.fn().mockResolvedValue(undefined);
      const running: PaneRuntimeState = { ...runtimeDevExited, status: 'working' };
      useAppStore.setState({ panes: [running], paneAction });
      await act(async () => root.render(createElement(TopBar, {
        onQuickNewTask() {}, onOpenCommandPalette() {}, onOpenMobileNav() {},
      })));
      const requestStop = async () => {
        await act(async () => byId('topbar-squad-menu-trigger').click());
        await act(async () => byId('stop-all-panes').click());
      };
      await requestStop();
      expect(document.activeElement).toBe(byId('confirm-dialog-cancel'));
      await act(async () => byId('confirm-dialog-cancel').click());
      expect(paneAction).not.toHaveBeenCalled();
      await requestStop();
      await act(async () => useAppStore.setState({ panes: [running, { ...running, paneId: paneAdvisor.id }] }));
      await act(async () => byId('confirm-dialog-confirm').click());
      expect(paneAction.mock.calls).toEqual([[paneDev.id, 'stop']]);
    });

    it('relocates side-by-side Compare inside topbar-squad-menu while keeping Changes & Files as separate topbar toggles', async () => {
      await act(async () => {
        root.render(
          createElement(TopBar, {
            onQuickNewTask: () => {},
            onOpenCommandPalette: () => {},
            onOpenMobileNav: () => {},
          }),
        );
      });

      expect(host.querySelector('[data-testid="topbar-split-compare-trigger"]')).toBeNull();
      expect(byId('topbar-changes-toggle')).toBeTruthy();
      expect(byId('topbar-files-toggle')).toBeTruthy();
      expect(byId('topbar-changes-toggle').classList.contains('border')).toBe(false);
      expect(byId('topbar-files-toggle').classList.contains('border')).toBe(false);

      await act(async () => {
        byId('topbar-squad-menu-trigger').click();
      });
      const menu = byId('topbar-squad-menu');
      expect(menu.contains(byId(`compare-option-${paneAdvisor.id}`))).toBe(true);

      await act(async () => {
        byId(`compare-option-${paneAdvisor.id}`).click();
      });
      expect(useAppStore.getState().splitComparePaneId).toBe(paneAdvisor.id);

      await act(async () => {
        byId('topbar-squad-menu-trigger').click();
      });
      await act(async () => {
        byId('topbar-split-compare-clear').click();
      });
      expect(useAppStore.getState().splitComparePaneId).toBeNull();
    });

    it('shows 1.5s Saved micro-feedback on inline TaskDetailDrawer updates and removes duplicate read-only Status/Priority rows', async () => {
      vi.useFakeTimers();
      const task = makeTask({ mergedSha: '1234567abcdef0' });
      useAppStore.setState({ tasks: [task] });

      vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({
        task,
        events: [],
        handoffs: [],
      });
      vi.spyOn(apiClient, 'updateTask').mockImplementation(async (_wid, _tid, patch) => ({
        task: { ...task, ...patch },
      }));

      await act(async () => {
        root.render(createElement(TaskDetailDrawer, { task, onClose: () => {} }));
        await Promise.resolve();
      });

      // Overview <dl> keeps mergedSha and drops duplicate read-only Status & Priority rows
      const dl = host.querySelector('dl');
      expect(dl).not.toBeNull();
      const dts = Array.from(dl!.querySelectorAll('dt'), (el) => el.textContent);
      expect(dts).not.toContain('Status');
      expect(dts).not.toContain('Priority');
      expect(dts).toContain('Merged commit');
      expect(byId('drawer-merged-sha').textContent).toContain('1234567');

      // Changing priority displays "Saved" feedback and auto-clears after 1500ms
      expect(host.querySelector('[data-testid="drawer-inline-saved"]')).toBeNull();
      await act(async () => {
        setInputValue(byId<HTMLSelectElement>('drawer-priority-select'), 'urgent');
        await Promise.resolve();
      });
      expect(byId('drawer-inline-saved').textContent).toContain('Saved');

      await act(async () => {
        vi.advanceTimersByTime(1500);
      });
      expect(host.querySelector('[data-testid="drawer-inline-saved"]')).toBeNull();

      // Adding a label also triggers Saved micro-feedback
      await act(async () => {
        setInputValue(byId<HTMLInputElement>('drawer-label-input'), 'polish');
      });
      await act(async () => {
        byId('drawer-label-add').click();
        await Promise.resolve();
      });
      expect(byId('drawer-inline-saved').textContent).toContain('Saved');
    });

    it('suppresses late inline Saved badge & state overwrite after switching tasks or unmounting the drawer', async () => {
      const task1 = makeTask({ id: 'task-1', seq: 51, priority: 'medium', status: 'review' });
      const task2 = makeTask({ id: 'task-2', seq: 52, priority: 'low', status: 'active' });
      useAppStore.setState({ tasks: [task1, task2] });

      vi.spyOn(apiClient, 'getTaskDetail').mockImplementation(async (_wid, tid) => ({
        task: tid === task1.id ? task1 : task2,
        events: [],
        handoffs: [],
      }));
      const deferredSuccess = Promise.withResolvers<{ task: Task }>();
      const deferredFailure = Promise.withResolvers<{ task: Task }>();
      vi.spyOn(apiClient, 'updateTask')
        .mockReturnValueOnce(deferredSuccess.promise)
        .mockReturnValueOnce(deferredFailure.promise);

      await act(async () => {
        root.render(createElement(TaskDetailDrawer, { task: task1, onClose: () => {} }));
        await Promise.resolve();
      });

      // Trigger priority update on task-1, then immediately switch to task-2 before response arrives
      await act(async () => {
        setInputValue(byId<HTMLSelectElement>('drawer-priority-select'), 'urgent');
      });
      await act(async () => {
        root.render(createElement(TaskDetailDrawer, { task: task2, onClose: () => {} }));
        await Promise.resolve();
      });
      expect(byId<HTMLSelectElement>('drawer-priority-select').value).toBe('low');

      // Resolving the delayed task-1 response must NOT flash "Saved" on task-2
      await act(async () => {
        deferredSuccess.resolve({ task: { ...task1, priority: 'urgent' } });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(host.querySelector('[data-testid="drawer-inline-saved"]')).toBeNull();
      expect(byId<HTMLSelectElement>('drawer-priority-select').value).toBe('low');

      // Trigger failure on task-2, then unmount/close drawer before rejection resolves
      await act(async () => {
        setInputValue(byId<HTMLSelectElement>('drawer-priority-select'), 'high');
      });
      await act(async () => {
        root.render(null);
      });
      await act(async () => {
        deferredFailure.reject(new Error('late network error'));
        await Promise.resolve();
      });
      expect(host.querySelector('[data-testid="drawer-inline-saved"]')).toBeNull();
    });

    it('localizes all 8 built-in adapter preset descriptions in both zh-CN and en while gracefully falling back for custom descriptions', async () => {
      vi.spyOn(apiClient, 'getCliInstallStatus').mockRejectedValue(new Error('skip network'));

      // zh-CN
      useAppStore.setState({ locale: 'zh-CN' });
      await act(async () => {
        root.render(createElement(AdaptersSection));
        await Promise.resolve();
      });
      const zhText = host.textContent ?? '';
      for (const id of BUILTIN_ADAPTER_IDS) {
        const presetDesc = DEFAULT_CLI_ADAPTERS[id].description;
        const localized = getLocalizedAdapterDescription(
          { id, description: presetDesc },
          'zh-CN',
        );
        expect(localized).not.toBe(presetDesc);
        expect(zhText).toContain(localized);
      }

      // en: built-in presets also use polished settings.en.ts copy instead of raw presets.ts jargon
      useAppStore.setState({ locale: 'en' });
      await act(async () => {
        root.render(createElement(AdaptersSection));
        await Promise.resolve();
      });
      const enText = host.textContent ?? '';
      expect(enText).toContain(
        getLocalizedAdapterDescription({ id: 'claude', description: DEFAULT_CLI_ADAPTERS.claude.description }, 'en'),
      );
      expect(enText).not.toContain('--settings hooks');
      expect(enText).not.toContain('TOML config overrides');
      expect(enText).not.toContain('TUI coding agent');
      expect(enText).not.toContain('OSC status');
      expect(enText).not.toContain('on POSIX');

      // Custom / modified adapter descriptions fall back gracefully in both locales
      for (const locale of ['zh-CN', 'en'] as const) {
        expect(
          getLocalizedAdapterDescription(
            { id: 'custom-cli', description: 'My custom internal CLI' },
            locale,
          ),
        ).toBe('My custom internal CLI');
        expect(
          getLocalizedAdapterDescription(
            { id: 'claude', description: 'User customized Claude description' },
            locale,
          ),
        ).toBe('User customized Claude description');
      }
    });
  });

  describe('5. Shared UnifiedDiffViewer across GitDiffFileList & MergeGateCard', () => {
    it('renders responsive dual old/new line-number gutters, wrap toggle, expand/collapse, and zero max-h-72 across consumers', async () => {
      const sampleHunks = [
        {
          header: '@@ -10,2 +10,2 @@',
          oldStart: 10,
          oldLines: 2,
          newStart: 10,
          newLines: 2,
          lines: [
            { kind: 'ctx' as const, content: 'const a = 1;', oldLineNumber: 10, newLineNumber: 10 },
            { kind: 'del' as const, content: 'const b = 2;', oldLineNumber: 11, newLineNumber: null },
            { kind: 'add' as const, content: 'const b = 3;', oldLineNumber: null, newLineNumber: 11 },
          ],
        },
      ];

      // Standalone UnifiedDiffViewer toolbar (wrap + expand/collapse) including ultra-long hunkHeader wrap
      const longHunkHeader =
        '@@ -10,2 +10,2 @@ export async function superLongUnbrokenIdentifierExceeding390pxWidthWithoutSpaces(argOne: string, argTwo: number)';
      const longSampleHunks = [
        {
          ...sampleHunks[0]!,
          header: longHunkHeader,
        },
      ];
      await act(async () => {
        root.render(
          createElement(UnifiedDiffViewer, {
            hunks: longSampleHunks,
            fileKey: 'src/demo.ts',
            showToolbar: true,
            collapsible: true,
            truncated: true,
            truncatedMessage: 'Diff output truncated.',
            truncatedBannerTestId: 'diff-truncated-banner',
          }),
        );
      });

      const oldGutters = host.querySelectorAll('[data-diff-gutter="old"]');
      const newGutters = host.querySelectorAll('[data-diff-gutter="new"]');
      expect(oldGutters).toHaveLength(3);
      expect(newGutters).toHaveLength(3);
      expect(oldGutters[1]!.textContent).toBe('11');
      expect(oldGutters[1]!.className).toContain('@[22rem]:table-cell');
      expect(newGutters[1]!.textContent).toContain('11'); // narrow fallback keeps old line 11
      expect(byId('diff-truncated-banner').textContent).toContain('Diff output truncated.');

      // Non-wrap mode does not force table-fixed and keeps hunkHeader whitespace-pre
      expect(host.querySelector('table')?.className).not.toContain('table-fixed');
      expect(host.querySelector('[data-diff-hunk-header]')?.className).toContain('whitespace-pre');
      expect(host.querySelector('[data-diff-hunk-header]')?.className).not.toContain('whitespace-pre-wrap');

      // Wrap toggle applies table-fixed, colgroup constraints, no colSpan conflict, and block hunkHeader wrapping
      expect(host.innerHTML).not.toContain('whitespace-pre-wrap');
      await act(async () => {
        byId('unified-diff-viewer-wrap-toggle').click();
      });
      expect(host.querySelector('[colspan]')).toBeNull();
      expect(host.querySelector('table')?.className).toContain('table-fixed');
      const cols = host.querySelectorAll('table colgroup col');
      expect(cols).toHaveLength(4);
      expect(cols[0]?.className).toContain('hidden');
      expect(cols[0]?.className).toContain('@[22rem]:table-column');
      const hunkHeaderEl = host.querySelector('[data-diff-hunk-header]');
      expect(hunkHeaderEl?.tagName).toBe('DIV');
      expect(hunkHeaderEl?.className).toContain('whitespace-pre-wrap');
      expect(hunkHeaderEl?.className).toContain('[overflow-wrap:anywhere]');
      expect(host.innerHTML).toContain('whitespace-pre-wrap');

      // Expand/collapse hides & restores table
      expect(host.querySelector('table')).not.toBeNull();
      await act(async () => {
        byId('unified-diff-viewer-expand-toggle').click();
      });
      expect(host.querySelector('table')).toBeNull();
      await act(async () => {
        byId('unified-diff-viewer-expand-toggle').click();
      });
      expect(host.querySelector('table')).not.toBeNull();

      // GitDiffFileList delegates expanded file hunks to UnifiedDiffViewer without max-h-72
      await act(async () => {
        root.render(
          createElement(GitDiffFileList, {
            files: [
              {
                path: 'src/demo.ts',
                indexStatus: ' ',
                worktreeStatus: 'M',
                status: 'modified',
                staged: false,
                unstaged: true,
                additions: 1,
                deletions: 1,
                isBinary: false,
                hunks: sampleHunks,
              },
            ],
            fileDetails: {},
            expandedFiles: { 'src/demo.ts': true },
            loadingFiles: null,
            onToggleFile: () => {},
            testIdPrefix: 'changes-file',
            wrapLines: true,
          }),
        );
      });
      expect(byId('unified-diff-viewer')).toBeTruthy();
      expect(host.querySelectorAll('[data-diff-gutter="old"]').length).toBe(3);
      expect(host.innerHTML).toContain('whitespace-pre-wrap');
      expect(host.innerHTML).not.toContain('max-h-72');

      // MergeGateCard also delegates file diff hunks to UnifiedDiffViewer and preserves SHA trust strip
      const headSha = 'a'.repeat(40);
      const task = makeTask({ verifiedSha: headSha, reviewedSha: headSha });
      const preview: MergePreview = {
        taskId: task.id,
        workspaceId: workspaceA.id,
        sourceBranch: task.branchName!,
        targetBranch: 'main',
        worktreePath: '/tmp/wt',
        headSha,
        targetSha: 'b'.repeat(40),
        shaMatchesVerification: true,
        shaMatchesReview: true,
        verificationOptional: false,
        canMerge: true,
        hasWorktreeChanges: false,
        hasMainRepoChanges: false,
        aheadCount: 1,
        behindCount: 0,
        canFastForward: true,
        conflictFiles: [],
        mergeAuthority: 'human',
        diffStat: '1 file changed',
        filesChanged: [{ path: 'src/demo.ts', insertions: 1, deletions: 1, status: 'M' }],
        warnings: [],
      };
      const diffResp: TaskDiffResponse = {
        taskId: task.id,
        workspaceId: workspaceA.id,
        headBranch: task.branchName!,
        baseBranch: 'main',
        headSha,
        totalAdditions: 1,
        totalDeletions: 1,
        totalFiles: 1,
        generatedAt: task.updatedAt,
        truncated: false,
        files: [
          {
            path: 'src/demo.ts',
            status: 'M',
            additions: 1,
            deletions: 1,
            isBinary: false,
            hunks: sampleHunks,
          },
        ],
      };
      vi.spyOn(apiClient, 'getMergePreview').mockResolvedValue({ preview });
      vi.spyOn(apiClient, 'getTaskDiff').mockResolvedValue(diffResp);

      await act(async () => {
        root.render(
          createElement(MergeGateCard, {
            workspaceId: workspaceA.id,
            task,
            onMerged: () => {},
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(byId('merge-sha-trust-strip')).toBeTruthy();
      await act(async () => {
        byId('diff-file-toggle-0').click();
      });
      expect(byId('diff-viewer')).toBeTruthy();
      expect(byId('unified-diff-viewer')).toBeTruthy();
      expect(host.querySelectorAll('[data-diff-gutter="old"]').length).toBe(3);
      expect(host.innerHTML).not.toContain('max-h-72');

      // Known daemon merge preview warnings are localized in renderer without mutating daemon API strings
      vi.spyOn(apiClient, 'getMergePreview').mockResolvedValue({
        preview: {
          ...preview,
          canMerge: false,
          hasWorktreeChanges: true,
          shaMatchesVerification: false,
          shaMatchesReview: false,
          warnings: [
            'Task worktree has uncommitted changes.',
            'Current HEAD SHA has not passed workspace verification.',
            'Current HEAD SHA does not have a matching review approval.',
            'Custom unknown git diagnostic',
          ],
        },
      });
      useAppStore.setState({ locale: 'zh-CN' });
      await act(async () => {
        byId('refresh-merge-preview').click();
        await Promise.resolve();
        await Promise.resolve();
      });
      const zhCardText = byId('merge-gate-card').textContent ?? '';
      expect(zhCardText).toContain('任务目录有未提交改动。');
      expect(zhCardText).toContain('当前提交尚未通过工作区校验。');
      expect(zhCardText).toContain('当前提交尚未获得对应的评审通过记录。');
      expect(zhCardText).toContain('Custom unknown git diagnostic');
      expect(zhCardText).not.toContain('Task worktree has uncommitted changes.');
      expect(zhCardText).not.toContain('Current HEAD SHA');

      useAppStore.setState({ locale: 'en' });
      await act(async () => {
        await Promise.resolve();
      });
      const enCardText = byId('merge-gate-card').textContent ?? '';
      expect(enCardText).toContain('Task directory has uncommitted changes.');
      expect(enCardText).toContain('Current commit has not passed workspace verification.');
      expect(enCardText).toContain('Current commit does not have a matching review approval.');
      expect(enCardText).not.toContain('Task worktree has uncommitted changes.');
      expect(enCardText).not.toContain('Current HEAD SHA');

      // Unknown dynamic warnings preserve verbatim fallback via localizeMergeWarning
      expect(localizeMergeWarning('Unrecognized git warning', 'zh-CN')).toBe(
        'Unrecognized git warning',
      );
    });

    it('keeps ChangesCompanionDrawer working-tree integration green via UnifiedDiffViewer', async () => {
      const changesResp: WorkspaceGitChangesResponse = {
        workspaceId: workspaceA.id,
        cwd: workspaceA.repoPath,
        branch: 'main',
        headSha: 'abc1234',
        clean: false,
        totalAdditions: 1,
        totalDeletions: 0,
        truncated: false,
        generatedAt: TS,
        files: [
          {
            path: 'src/a.ts',
            status: 'modified',
            staged: false,
            isBinary: false,
            additions: 1,
            deletions: 0,
            hunks: [
              {
                header: '@@ -1,1 +1,2 @@',
                lines: [{ kind: 'add', newLineNumber: 2, oldLineNumber: null, content: 'const x = 1;' }],
              },
            ],
          },
        ],
      };
      vi.spyOn(apiClient, 'getWorkspaceGitChanges').mockResolvedValue(changesResp);
      useAppStore.setState({ changesDrawerOpen: true, companionDrawerTab: 'changes' });

      await act(async () => {
        root.render(createElement(ChangesCompanionDrawer));
        await Promise.resolve();
        await Promise.resolve();
      });
      // Single file with inline hunks auto-expands on load using shared UnifiedDiffViewer
      expect(byId('unified-diff-viewer')).toBeTruthy();
      expect(host.querySelectorAll('[data-diff-gutter="old"]').length).toBe(1);
      // Clicking toggles collapse cleanly
      await act(async () => {
        byId('changes-file-src/a.ts').querySelector('button')?.click();
      });
      expect(host.querySelector('[data-testid="unified-diff-viewer"]')).toBeNull();
    });
  });
});
