// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AlertEvent,
  PaneConfig,
  PaneRuntimeState,
  Task,
  WorkspaceConfig,
} from '@24hours/shared';
import { App } from '../src/App';
import { apiClient } from '../src/api/client';
import { wsClient } from '../src/api/ws';
import { TaskDetailDrawer } from '../src/components/board/TaskDetailDrawer';
import { getFocusableElements } from '../src/components/common/overlayStack';
import { CommandPalette } from '../src/components/layout/CommandPalette';
import { PanesView } from '../src/components/panes/PanesView';
import {
  DEFAULT_SPLIT_RATIOS,
  loadWorkspaceSplitRatios,
} from '../src/components/panes/splitLayout';
import { resetWorkspaceSync, useAppStore } from '../src/store/appStore';

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

const TS = '2026-06-01T00:00:00.000Z';

function makePane(
  id: string,
  name: string,
  role: PaneConfig['role'],
  order: number,
  tab?: string,
): PaneConfig {
  return {
    id,
    workspaceId: 'ws-a11y',
    name,
    role,
    adapterId: 'shell',
    permissionScope: 'workspace-write',
    autoRestart: false,
    persistent: true,
    order,
    ...(tab ? { tab } : {}),
  };
}

function makeRuntime(pane: PaneConfig): PaneRuntimeState {
  return {
    paneId: pane.id,
    workspaceId: pane.workspaceId,
    name: pane.name,
    role: pane.role,
    adapterId: pane.adapterId,
    status: 'idle',
    statusSource: 'manual',
    cwd: '/repo/a11y',
    pid: 100 + pane.order,
    cols: 80,
    rows: 24,
    restartCount: 0,
    stalled: false,
  };
}

function makeWorkspace(panes: PaneConfig[]): WorkspaceConfig {
  return {
    id: 'ws-a11y',
    name: 'A11y Workspace',
    repoPath: '/repo/a11y',
    defaultBranch: 'main',
    worktreeEnabled: true,
    maxReviewRounds: 3,
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    verifyCommands: [],
    panes,
    patrols: [],
    autoStartPanes: false,
    createdAt: TS,
    updatedAt: TS,
  };
}

function makeTask(id = 'task-a11y-1'): Task {
  return {
    id,
    workspaceId: 'ws-a11y',
    seq: 7,
    title: 'Keyboard focus task',
    description: 'Ensure accessible focus flow',
    status: 'active',
    priority: 'medium',
    source: 'manual',
    labels: [],
    archived: false,
    reviewRound: 0,
    maxReviewRounds: 3,
    createdAt: TS,
    updatedAt: TS,
  };
}

function makeAlert(id: string, extra: Partial<AlertEvent> = {}): AlertEvent {
  return {
    id,
    workspaceId: 'ws-a11y',
    kind: 'pane_blocked',
    severity: 'warning',
    title: `Alert ${id}`,
    message: `Details for ${id}`,
    acknowledged: false,
    createdAt: TS,
    ...extra,
  };
}

function stubMatchMedia(matcher: (query: string) => boolean) {
  vi.stubGlobal('matchMedia', (media: string) =>
    Object.assign(new EventTarget(), {
      media,
      matches: matcher(media),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }),
  );
}

function pressKey(
  target: EventTarget,
  key: string,
  init: KeyboardEventInit & { keyCode?: number } = {},
) {
  const { keyCode, ...rest } = init;
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...rest,
  });
  if (typeof keyCode === 'number') {
    Object.defineProperty(event, 'keyCode', { value: keyCode });
  }
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe('P2 keyboard focus & accessibility flows', () => {
  let host: HTMLDivElement;
  let root: Root;
  const hadScrollIntoView = Boolean(Element.prototype.scrollIntoView);

  // 变更抽屉的三个页签由 SegmentedControl 渲染，按 data-value 找；窄屏时抽屉挂在 body 上，按整个文档找
  function reviewTab(value: string): HTMLElement {
    const el = document.querySelector<HTMLElement>(
      `[data-testid="changes-review-tabs"] [role="tab"][data-value="${value}"]`,
    );
    if (!el) throw new Error(`Missing review tab ${value}`);
    return el;
  }

  // 挂在 body 上的浮层（窄屏的变更抽屉这类）也要找得到
  function byTestId<T extends HTMLElement = HTMLElement>(testId: string): T {
    const el = document.querySelector<T>(`[data-testid="${testId}"]`);
    if (!el) throw new Error(`Missing [data-testid="${testId}"]`);
    return el;
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    if (!hadScrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }
    vi.spyOn(wsClient, 'connect').mockImplementation(() => {});
    vi.spyOn(wsClient, 'subscribeWorkspace').mockImplementation(() => {});
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({
      task: makeTask(),
      events: [],
      handoffs: [],
    });
    vi.spyOn(apiClient, 'getMergePreview').mockRejectedValue(new Error('offline stub'));
    vi.spyOn(apiClient, 'listWorkspaceFiles').mockResolvedValue({
      workspaceId: 'ws-a11y',
      rootPath: '/repo/a11y',
      path: '',
      entries: [],
      truncated: false,
      generatedAt: TS,
    });
    vi.spyOn(apiClient, 'getWorkspaceGitChanges').mockResolvedValue({
      workspaceId: 'ws-a11y',
      cwd: '/repo/a11y',
      branch: 'main',
      headSha: 'abc1234',
      clean: true,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
      generatedAt: TS,
    });
    vi.spyOn(apiClient, 'getWorkspaceGitCommits').mockResolvedValue({
      workspaceId: 'ws-a11y',
      cwd: '/repo/a11y',
      scope: 'head',
      branch: 'main',
      headSha: 'abc1234000000000000000000000000000000000',
      commits: [],
      hasMore: false,
      generatedAt: TS,
    });
    resetWorkspaceSync();
    localStorage.clear();
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useAppStore.setState(useAppStore.getInitialState(), true);
    localStorage.clear();
    if (!hadScrollIntoView) {
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('1) AlertsPopover moves focus inside on open, restores desktop/mobile trigger on Esc/Close, and preserves target focus on jump', async () => {
    const dev = makePane('p-dev', 'Dev', 'dev', 0);
    const ws = makeWorkspace([dev]);
    const task = makeTask('task-alert-jump');
    const taskAlert = makeAlert('alert-task', { taskId: task.id });
    const paneAlert = makeAlert('alert-pane', { paneId: dev.id });

    useAppStore.setState(
      {
        ...useAppStore.getInitialState(),
        locale: 'en',
        activeView: 'panes',
        activeWorkspaceId: ws.id,
        activeWorkspace: ws,
        workspaces: [ws],
        panes: [makeRuntime(dev)],
        tasks: [task],
        alerts: [taskAlert, paneAlert],
        focusedPaneId: dev.id,
        fetchHealth: vi.fn().mockResolvedValue(undefined),
        fetchAdapters: vi.fn().mockResolvedValue(undefined),
        fetchWorkspaces: vi.fn().mockResolvedValue(undefined),
      },
      true,
    );

    // Desktop viewport: focus enters popover, Esc & Close restore alerts-button, task jump preserves TaskDetailDrawer focus
    stubMatchMedia((q) => q === '(min-width: 48rem)');
    await act(async () => {
      root.render(createElement(App));
    });

    const alertsButton = byTestId('alerts-button');
    act(() => {
      alertsButton.focus();
      alertsButton.click();
    });

    const popover = byTestId('alerts-popover');
    expect(popover.contains(document.activeElement)).toBe(true);
    // 焦点落在内容区的第一个控件上，不算标题栏的关闭键（Popover 契约）
    const popoverFocusables = getFocusableElements(popover.querySelector<HTMLElement>('[data-popover-body]')!);
    expect(popoverFocusables[0]).toBe(document.activeElement);
    // 筛选是单选分段：只有当前项（全部）能 Tab 进入
    const filterAll = popover.querySelector<HTMLElement>('[role="radiogroup"] [role="radio"][data-value="all"]');
    expect(filterAll?.getAttribute('aria-checked')).toBe('true');
    expect(popoverFocusables).toContain(filterAll);
    expect(popoverFocusables).toContain(byTestId(`alert-open-task-${taskAlert.id}`));

    pressKey(document.activeElement!, 'Escape');
    expect(host.querySelector('[data-testid="alerts-popover"]')).toBeNull();
    expect(document.activeElement).toBe(alertsButton);

    // Close button also restores focus to alerts-button
    act(() => {
      alertsButton.click();
    });
    expect(byTestId('alerts-popover').contains(document.activeElement)).toBe(true);
    act(() => {
      // 标题栏的关闭键
      byTestId('alerts-popover').querySelector<HTMLButtonElement>('[data-popover-header] button')!.click();
    });
    expect(host.querySelector('[data-testid="alerts-popover"]')).toBeNull();
    expect(document.activeElement).toBe(alertsButton);

    // Clicking an alert task jump preserves focus inside the target TaskDetailDrawer (never yanked back to alerts-button)
    act(() => {
      alertsButton.click();
    });
    await act(async () => {
      byTestId(`alert-open-task-${taskAlert.id}`).click();
    });
    expect(host.querySelector('[data-testid="alerts-popover"]')).toBeNull();
    expect(useAppStore.getState()).toMatchObject({
      activeView: 'board',
      selectedTaskId: task.id,
    });
    expect(document.activeElement).not.toBe(alertsButton);
    expect(byTestId('task-detail-drawer').contains(document.activeElement)).toBe(true);

    // Narrow viewport (390px): open via mobile drawer -> focus enters popover -> Esc restores mobile-nav-toggle
    act(() => root.unmount());
    useAppStore.setState({ activeView: 'panes', selectedTaskId: null, alertsPopoverOpen: false });
    stubMatchMedia((q) => q === '(max-width: 639px)' || q === '(width < 80rem)');
    root = createRoot(host);
    await act(async () => {
      root.render(createElement(App));
    });

    const mobileNavToggle = byTestId('mobile-nav-toggle');
    act(() => {
      mobileNavToggle.focus();
      mobileNavToggle.click();
    });
    act(() => {
      byTestId('alerts-button').click();
    });

    const mobilePopover = byTestId('alerts-popover');
    expect(mobilePopover.contains(document.activeElement)).toBe(true);

    pressKey(document.activeElement!, 'Escape');
    expect(host.querySelector('[data-testid="alerts-popover"]')).toBeNull();
    expect(document.activeElement).toBe(mobileNavToggle);

    // Clicking an alert pane jump on narrow viewport does NOT yank focus back to mobile-nav-toggle
    act(() => {
      mobileNavToggle.click();
    });
    act(() => {
      byTestId('alerts-button').click();
    });
    await act(async () => {
      byTestId(`alert-open-pane-${paneAlert.id}`).click();
    });
    expect(host.querySelector('[data-testid="alerts-popover"]')).toBeNull();
    expect(document.activeElement).not.toBe(mobileNavToggle);
    expect(byTestId(`pane-slot-${dev.id}`).contains(document.activeElement)).toBe(true);
  });

  it('1b) AlertsPopover lands focus on PatrolsView after patrol alert jump in narrow viewport and across workspaces', async () => {
    const devA = makePane('p-dev-a', 'Dev A', 'dev', 0);
    const wsA = makeWorkspace([devA]);
    const devB: PaneConfig = { ...devA, id: 'p-dev-b', workspaceId: 'ws-remote', name: 'Dev B' };
    const wsB: WorkspaceConfig = {
      ...wsA,
      id: 'ws-remote',
      name: 'Remote Workspace',
      repoPath: '/repo/remote',
      panes: [devB],
    };

    const localPatrolAlert = makeAlert('alert-patrol-local', {
      workspaceId: wsA.id,
      kind: 'patrol_error',
      title: 'Local patrol error',
    });
    const remotePatrolAlert = makeAlert('alert-patrol-remote', {
      workspaceId: wsB.id,
      kind: 'patrol_triggered',
      title: 'Remote patrol triggered',
    });

    vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockImplementation(async (workspaceId) => {
      const target = workspaceId === wsB.id ? wsB : wsA;
      return {
        workspace: target,
        panes: target.panes.map(makeRuntime),
        tasks: [],
        handoffs: [],
        patrols: [],
        recentPatrolRuns: [],
        alerts: target.id === wsB.id ? [remotePatrolAlert] : [localPatrolAlert],
      };
    });

    useAppStore.setState(
      {
        ...useAppStore.getInitialState(),
        locale: 'en',
        activeView: 'panes',
        activeWorkspaceId: wsA.id,
        activeWorkspace: wsA,
        workspaces: [wsA, wsB],
        workspaceSummaries: {
          [wsB.id]: {
            workspaceId: wsB.id,
            panes: [makeRuntime(devB)],
            tasks: [],
            alerts: [remotePatrolAlert],
            unackedAlertCount: 1,
          },
        },
        panes: [makeRuntime(devA)],
        tasks: [],
        alerts: [localPatrolAlert],
        focusedPaneId: devA.id,
        fetchHealth: vi.fn().mockResolvedValue(undefined),
        fetchAdapters: vi.fn().mockResolvedValue(undefined),
        fetchWorkspaces: vi.fn().mockResolvedValue(undefined),
      },
      true,
    );

    stubMatchMedia((q) => q === '(max-width: 639px)' || q === '(width < 80rem)');
    await act(async () => {
      root.render(createElement(App));
    });

    const mobileNavToggle = byTestId('mobile-nav-toggle');

    // Same-workspace patrol jump on 390px narrow viewport lands focus directly on [data-testid="patrols-view"]
    act(() => {
      mobileNavToggle.focus();
      mobileNavToggle.click();
    });
    act(() => {
      byTestId('alerts-button').click();
    });
    await act(async () => {
      byTestId(`alert-open-patrols-${localPatrolAlert.id}`).click();
    });
    await vi.waitFor(() => {
      const patrolsView = byTestId('patrols-view');
      expect(patrolsView.tabIndex).toBe(-1);
      expect(document.activeElement).toBe(patrolsView);
    });
    expect(useAppStore.getState()).toMatchObject({ activeView: 'settings', settingsTab: 'patrols' });
    expect(getFocusableElements(byTestId('patrols-view')).length).toBeGreaterThan(0);

    // Cross-workspace patrol jump switches workspace asynchronously and still lands focus on [data-testid="patrols-view"]
    act(() => {
      useAppStore.setState({ activeView: 'panes' });
    });
    act(() => {
      mobileNavToggle.click();
    });
    act(() => {
      byTestId('alerts-button').click();
    });
    await act(async () => {
      byTestId(`alert-open-patrols-${remotePatrolAlert.id}`).click();
    });
    await vi.waitFor(() => {
      expect(useAppStore.getState()).toMatchObject({
        activeWorkspaceId: wsB.id,
        activeView: 'settings', settingsTab: 'patrols',
      });
      expect(document.activeElement).toBe(byTestId('patrols-view'));
    });

    // Dirty Settings draft -> click same-workspace patrol alert -> ConfirmDialog opens -> confirm discard -> focus lands on [data-testid="patrols-view"]
    act(() => {
      useAppStore.setState({
        activeView: 'settings',
        settingsTab: 'policy',
        settingsGuardrailsDirty: true,
        activeWorkspaceId: wsA.id,
        activeWorkspace: wsA,
        alerts: [localPatrolAlert],
        workspaceSummaries: {
          [wsB.id]: {
            workspaceId: wsB.id,
            panes: [makeRuntime(devB)],
            tasks: [],
            alerts: [remotePatrolAlert],
            unackedAlertCount: 1,
          },
        },
      });
    });
    const seqBeforeSameDiscard = useAppStore.getState().explicitPatrolsFocusSeq;
    act(() => {
      mobileNavToggle.click();
    });
    act(() => {
      byTestId('alerts-button').click();
    });
    await act(async () => {
      byTestId(`alert-open-patrols-${localPatrolAlert.id}`).click();
    });
    // Guard dialog blocks immediate jump and does not increment explicitPatrolsFocusSeq yet
    expect(byTestId('confirm-dialog')).toBeTruthy();
    expect(useAppStore.getState().activeView).toBe('settings');
    expect(useAppStore.getState().explicitPatrolsFocusSeq).toBe(seqBeforeSameDiscard);

    await act(async () => {
      byTestId('confirm-dialog-confirm').click();
    });
    await vi.waitFor(() => {
      expect(useAppStore.getState()).toMatchObject({
        activeWorkspaceId: wsA.id,
        activeView: 'settings', settingsTab: 'patrols',
        settingsGuardrailsDirty: false,
      });
      expect(useAppStore.getState().explicitPatrolsFocusSeq).toBeGreaterThan(seqBeforeSameDiscard);
      expect(document.activeElement).toBe(byTestId('patrols-view'));
    });

    // Dirty Settings draft -> click cross-workspace patrol alert -> confirm discard -> async workspace switch completes and focus lands on [data-testid="patrols-view"]
    act(() => {
      useAppStore.setState({
        activeView: 'settings',
        settingsTab: 'policy',
        settingsGuardrailsDirty: true,
      });
    });
    const seqBeforeCrossDiscard = useAppStore.getState().explicitPatrolsFocusSeq;
    act(() => {
      mobileNavToggle.click();
    });
    act(() => {
      byTestId('alerts-button').click();
    });
    await act(async () => {
      byTestId(`alert-open-patrols-${remotePatrolAlert.id}`).click();
    });
    expect(byTestId('confirm-dialog')).toBeTruthy();
    expect(useAppStore.getState().explicitPatrolsFocusSeq).toBe(seqBeforeCrossDiscard);

    await act(async () => {
      byTestId('confirm-dialog-confirm').click();
    });
    await vi.waitFor(() => {
      expect(useAppStore.getState()).toMatchObject({
        activeWorkspaceId: wsB.id,
        activeView: 'settings', settingsTab: 'patrols',
        settingsGuardrailsDirty: false,
      });
      expect(useAppStore.getState().explicitPatrolsFocusSeq).toBeGreaterThan(seqBeforeCrossDiscard);
      expect(document.activeElement).toBe(byTestId('patrols-view'));
    });
  });

  it('2) CommandPalette implements ARIA combobox/listbox/option, polite zero-match live announcements, and IME Enter guard', async () => {
    const dev = makePane('p-dev', 'Dev', 'dev', 0);
    const ws = makeWorkspace([dev]);
    const onClose = vi.fn();
    const onNewTask = vi.fn();
    const onNewPatrol = vi.fn();

    useAppStore.setState(
      {
        ...useAppStore.getInitialState(),
        locale: 'en',
        activeView: 'panes',
        activeWorkspaceId: ws.id,
        activeWorkspace: ws,
        workspaces: [ws],
        panes: [makeRuntime(dev)],
        focusedPaneId: dev.id,
      },
      true,
    );

    stubMatchMedia((q) => q === '(min-width: 48rem)');
    await act(async () => {
      root.render(
        createElement(CommandPalette, {
          open: true,
          onClose,
          onNewTask,
          onNewPatrol,
        }),
      );
    });

    const input = byTestId<HTMLInputElement>('command-palette-input');
    const listboxId = input.getAttribute('aria-controls');
    expect(input.getAttribute('role')).toBe('combobox');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-autocomplete')).toBe('list');
    expect(listboxId).toBeTruthy();

    const listbox = document.getElementById(listboxId!);
    expect(listbox?.getAttribute('role')).toBe('listbox');

    const options = Array.from(listbox!.querySelectorAll<HTMLElement>('[role="option"]'));
    expect(options.length).toBeGreaterThan(2);
    expect(new Set(options.map((opt) => opt.id)).size).toBe(options.length);
    for (const opt of options) {
      expect(opt.tabIndex).toBe(-1);
    }
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0]!.id);
    expect(options[0]!.getAttribute('aria-selected')).toBe('true');
    expect(options[1]!.getAttribute('aria-selected')).toBe('false');

    // Tab / Shift+Tab keep DOM focus on the combobox input (options are never tab-focusable)
    expect(document.activeElement).toBe(input);
    pressKey(input, 'Tab');
    expect(document.activeElement).toBe(input);
    pressKey(input, 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(input);

    // MouseDown on an option prevents focus theft away from the combobox input
    const mousedownEv = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => {
      options[1]!.dispatchEvent(mousedownEv);
    });
    expect(mousedownEv.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);

    // Filter to deterministic commands ("New Task" / "New Patrol") and verify hover + Arrow + IME + Enter consistency
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, 'New');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const filteredOptions = Array.from(listbox!.querySelectorAll<HTMLElement>('[role="option"]'));
    expect(filteredOptions.length).toBeGreaterThanOrEqual(2);
    const newTaskIdx = filteredOptions.findIndex(
      (opt) => opt.dataset.testid === 'command-item-action-new-task',
    );
    const newPatrolIdx = filteredOptions.findIndex(
      (opt) => opt.dataset.testid === 'command-item-action-new-patrol',
    );
    expect(newTaskIdx).toBeGreaterThanOrEqual(0);
    expect(newPatrolIdx).toBeGreaterThanOrEqual(0);

    // Hovering "New Patrol" updates aria-activedescendant while focus remains on combobox input
    act(() => {
      filteredOptions[newPatrolIdx]!.dispatchEvent(
        new MouseEvent('mouseover', { bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('aria-activedescendant')).toBe(filteredOptions[newPatrolIdx]!.id);
    expect(filteredOptions[newPatrolIdx]!.getAttribute('aria-selected')).toBe('true');

    // Arrow navigation continues smoothly from hovered index and Enter executes exact highlighted item
    pressKey(input, 'Enter');
    expect(onNewPatrol).toHaveBeenCalledTimes(1);
    expect(onNewTask).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    onNewPatrol.mockClear();
    onClose.mockClear();

    // Move selection with ArrowDown / ArrowUp onto "New Task"
    act(() => {
      filteredOptions[0]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    for (let i = 0; i < newTaskIdx + 1; i += 1) {
      pressKey(input, 'ArrowDown');
    }
    pressKey(input, 'ArrowUp');
    const highlightedId = input.getAttribute('aria-activedescendant');
    expect(highlightedId).toBe(filteredOptions[newTaskIdx]!.id);
    expect(document.getElementById(highlightedId!)?.getAttribute('aria-selected')).toBe('true');

    // IME confirmation events (isComposing, keyCode 229, and active composition session) MUST NOT run command
    pressKey(input, 'Enter', { isComposing: true });
    pressKey(input, 'Enter', { keyCode: 229 });
    act(() => {
      input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    });
    pressKey(input, 'Enter');
    act(() => {
      input.dispatchEvent(new Event('compositionend', { bubbles: true }));
    });
    expect(onNewTask).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // Real Enter executes the exact active option referenced by aria-activedescendant
    pressKey(input, 'Enter');
    expect(onNewTask).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Query with 0 matches announces count via aria-live="polite" and clears aria-activedescendant
    act(() => {
      setter.call(input, 'zzzz-unmatched-query-999');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const status = byTestId('command-palette-status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.textContent).toContain('0 commands');
    expect(input.getAttribute('aria-activedescendant')).toBeNull();
  });

  it('3) Narrow-viewport companion drawer moves focus to active visible tab on Ctrl+Shift+E and restores focus back to terminal on close', async () => {
    const dev = makePane('p-dev', 'Dev', 'dev', 0);
    const ws = makeWorkspace([dev]);

    useAppStore.setState(
      {
        ...useAppStore.getInitialState(),
        locale: 'en',
        activeView: 'panes',
        activeWorkspaceId: ws.id,
        activeWorkspace: ws,
        workspaces: [ws],
        panes: [makeRuntime(dev)],
        focusedPaneId: dev.id,
        changesDrawerOpen: false,
        fetchHealth: vi.fn().mockResolvedValue(undefined),
        fetchAdapters: vi.fn().mockResolvedValue(undefined),
        fetchWorkspaces: vi.fn().mockResolvedValue(undefined),
      },
      true,
    );

    stubMatchMedia((q) => q === '(max-width: 639px)' || q === '(width < 80rem)');
    await act(async () => {
      root.render(createElement(App));
    });

    const paneSlot = byTestId(`pane-slot-${dev.id}`);
    const terminalTarget = paneSlot.querySelector<HTMLTextAreaElement>(
      'textarea.xterm-helper-textarea',
    );
    expect(terminalTarget).toBeTruthy();
    act(() => {
      terminalTarget!.focus();
    });
    expect(document.activeElement).toBe(terminalTarget);

    // Open pure Files companion drawer from terminal via Ctrl+Shift+E -> focus lands in Files search input (no tablist)
    pressKey(terminalTarget!, 'E', { ctrlKey: true, shiftKey: true });
    expect(byTestId('changes-companion-drawer').dataset.overlay).toBe('true');
    expect(byTestId('changes-companion-drawer').dataset.drawerMode).toBe('files');
    expect(byTestId('changes-companion-drawer').querySelector('[role="tablist"]')).toBeNull();
    expect(document.activeElement).toBe(byTestId('workspace-files-filter'));

    // IME-composing Escape inside Files search does NOT dismiss overlay
    const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true });
    act(() => {
      document.activeElement!.dispatchEvent(imeEsc);
    });
    expect(byTestId('changes-companion-drawer')).toBeTruthy();

    // Regular Escape closes Files overlay -> focus restores back to xterm textarea for continued typing
    pressKey(document.activeElement!, 'Escape');
    expect(document.querySelector('[data-testid="changes-companion-drawer"]')).toBeNull();
    expect(document.activeElement).toBe(terminalTarget);

    // Open 3-tab Git Changes drawer via Ctrl+Shift+D -> focus lands on Diff tab and cycles across Diff / Commits / Merge Gate
    pressKey(document.activeElement!, 'D', { ctrlKey: true, shiftKey: true });
    expect(byTestId('changes-companion-drawer').dataset.drawerMode).toBe('changes');
    expect(document.activeElement).toBe(reviewTab('changes'));
    pressKey(document.activeElement!, 'ArrowRight');
    expect(document.activeElement).toBe(reviewTab('commits'));
    pressKey(document.activeElement!, 'End');
    expect(document.activeElement).toBe(reviewTab('gate'));
    pressKey(document.activeElement!, 'Home');
    expect(document.activeElement).toBe(reviewTab('changes'));
    pressKey(document.activeElement!, 'ArrowLeft');
    expect(document.activeElement).toBe(reviewTab('gate'));

    // Escape closes Changes overlay -> focus restores back to terminal
    pressKey(document.activeElement!, 'Escape');
    expect(document.querySelector('[data-testid="changes-companion-drawer"]')).toBeNull();
    expect(document.activeElement).toBe(terminalTarget);

    // Reopen via Ctrl+Shift+D and close via Ctrl+Shift+D toggle -> focus restores back to terminal
    pressKey(document.activeElement!, 'D', { ctrlKey: true, shiftKey: true });
    expect(document.activeElement).toBe(reviewTab('changes'));
    pressKey(document.activeElement!, 'D', { ctrlKey: true, shiftKey: true });
    expect(document.querySelector('[data-testid="changes-companion-drawer"]')).toBeNull();
    expect(document.activeElement).toBe(terminalTarget);
  });

  it('4) PanesView split dividers support Tab focus, ARIA value attributes, arrow resizing, Home/End/0/dblclick reset, and workspace persistence', async () => {
    const dev = makePane('p-dev', 'Dev', 'dev', 0, 'Main');
    const rev = makePane('p-rev', 'Review', 'review', 1, 'Main');
    const adv = makePane('p-adv', 'Advisor', 'advisor', 2, 'Main');
    const ws = makeWorkspace([dev, rev, adv]);

    useAppStore.setState(
      {
        ...useAppStore.getInitialState(),
        locale: 'en',
        activeView: 'panes',
        paneLayout: 'autopilot',
        activeWorkspaceId: ws.id,
        activeWorkspace: ws,
        workspaces: [ws],
        panes: [makeRuntime(dev), makeRuntime(rev), makeRuntime(adv)],
        activeWorkspaceTabId: 'group:Main',
        focusedPaneId: dev.id,
      },
      true,
    );

    stubMatchMedia((q) => q === '(min-width: 48rem)');
    await act(async () => {
      root.render(createElement(PanesView, { isVisible: true }));
    });

    const colDivider = byTestId('split-divider-autopilot-col');
    const rowDivider = byTestId('split-divider-autopilot-right-row');

    expect(colDivider.tabIndex).toBe(0);
    expect(colDivider.getAttribute('role')).toBe('separator');
    expect(colDivider.getAttribute('aria-orientation')).toBe('vertical');
    expect(colDivider.getAttribute('aria-label')).toBe('Resize pane columns');
    expect(colDivider.getAttribute('aria-valuemin')).toBe('20');
    expect(colDivider.getAttribute('aria-valuemax')).toBe('80');
    expect(colDivider.getAttribute('aria-valuenow')).toBe('58');
    expect(colDivider.getAttribute('aria-valuetext')).toBe('Left 58% / Right 42%');

    expect(rowDivider.tabIndex).toBe(0);
    expect(rowDivider.getAttribute('aria-orientation')).toBe('horizontal');
    expect(rowDivider.getAttribute('aria-label')).toBe('Resize pane rows');
    expect(rowDivider.getAttribute('aria-valuenow')).toBe('50');
    expect(rowDivider.getAttribute('aria-valuetext')).toBe('Top 50% / Bottom 50%');

    // ArrowRight & Shift+ArrowLeft resize vertical divider; Ctrl+ArrowRight is ignored
    act(() => colDivider.focus());
    pressKey(colDivider, 'ArrowRight', { ctrlKey: true });
    expect(colDivider.getAttribute('aria-valuenow')).toBe('58');

    pressKey(colDivider, 'ArrowRight');
    expect(colDivider.getAttribute('aria-valuenow')).toBe('63');
    expect(colDivider.getAttribute('aria-valuetext')).toBe('Left 63% / Right 37%');
    expect(byTestId(`pane-slot-${dev.id}`).style.width).toBe('63%');
    expect(loadWorkspaceSplitRatios(ws.id).autopilotCol).toBeCloseTo(0.63, 4);

    // ArrowDown resizes horizontal divider and persists
    act(() => rowDivider.focus());
    pressKey(rowDivider, 'ArrowDown');
    expect(rowDivider.getAttribute('aria-valuenow')).toBe('55');
    expect(rowDivider.getAttribute('aria-valuetext')).toBe('Top 55% / Bottom 45%');
    expect(byTestId(`pane-slot-${rev.id}`).style.height).toBe('55%');
    expect(loadWorkspaceSplitRatios(ws.id).autopilotRightRow).toBeCloseTo(0.55, 4);

    // Reopening workspace (remounting PanesView) preserves saved ratios
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => {
      root.render(createElement(PanesView, { isVisible: true }));
    });
    expect(byTestId('split-divider-autopilot-col').getAttribute('aria-valuenow')).toBe('63');
    expect(byTestId('split-divider-autopilot-right-row').getAttribute('aria-valuenow')).toBe('55');

    // Home, End, 0, and double-click each reset divider back to default ratio
    const remountedCol = byTestId('split-divider-autopilot-col');
    pressKey(remountedCol, 'Home');
    expect(remountedCol.getAttribute('aria-valuenow')).toBe(
      String(Math.round(DEFAULT_SPLIT_RATIOS.autopilotCol * 100)),
    );

    pressKey(remountedCol, 'ArrowLeft');
    expect(remountedCol.getAttribute('aria-valuenow')).toBe('53');
    pressKey(remountedCol, 'End');
    expect(remountedCol.getAttribute('aria-valuenow')).toBe('58');

    pressKey(remountedCol, 'ArrowRight');
    expect(remountedCol.getAttribute('aria-valuenow')).toBe('63');
    pressKey(remountedCol, '0');
    expect(remountedCol.getAttribute('aria-valuenow')).toBe('58');

    const remountedRow = byTestId('split-divider-autopilot-right-row');
    act(() => {
      remountedRow.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(remountedRow.getAttribute('aria-valuenow')).toBe('50');
    expect(loadWorkspaceSplitRatios(ws.id).autopilotRightRow).toBeCloseTo(0.5, 4);
  });

  it('5) TaskDetailDrawer links overview/changes/activity tabs and panels with roving tabindex and Arrow/Home/End navigation', async () => {
    const dev = makePane('p-dev', 'Dev', 'dev', 0);
    const ws = makeWorkspace([dev]);
    const task = makeTask('task-tabs');

    useAppStore.setState(
      {
        ...useAppStore.getInitialState(),
        locale: 'en',
        activeView: 'board',
        activeWorkspaceId: ws.id,
        activeWorkspace: ws,
        workspaces: [ws],
        panes: [makeRuntime(dev)],
        tasks: [task],
      },
      true,
    );

    stubMatchMedia((q) => q === '(min-width: 48rem)');
    await act(async () => {
      root.render(
        createElement(TaskDetailDrawer, {
          task,
          onClose: vi.fn(),
        }),
      );
    });

    const drawer = byTestId('task-detail-drawer');
    const tablist = drawer.querySelector<HTMLElement>('[role="tablist"]');
    expect(tablist).toBeTruthy();

    const tabByValue = (value: string) =>
      tablist!.querySelector<HTMLButtonElement>(`[role="tab"][data-value="${value}"]`)!;
    const overviewTab = tabByValue('overview');
    const changesTab = tabByValue('changes');
    const activityTab = tabByValue('activity');
    const tabs = [overviewTab, changesTab, activityTab];

    const assertTabPanelLinkage = (selectedTab: HTMLButtonElement) => {
      for (const tab of tabs) {
        const isSelected = tab === selectedTab;
        expect(tab.getAttribute('role')).toBe('tab');
        expect(tab.getAttribute('aria-selected')).toBe(String(isSelected));
        expect(tab.tabIndex).toBe(isSelected ? 0 : -1);
        const panelId = tab.getAttribute('aria-controls');
        expect(panelId).toBeTruthy();
        const panel = document.getElementById(panelId!);
        expect(panel?.getAttribute('role')).toBe('tabpanel');
        expect(panel?.getAttribute('aria-labelledby')).toBe(tab.id);
        expect(panel?.hidden).toBe(!isSelected);
        if (isSelected) {
          expect(panel?.tabIndex).toBe(0);
        }
      }
    };

    assertTabPanelLinkage(overviewTab);

    // Roving tabIndex ensures Tab from selected tab enters the active tabpanel directly
    const focusables = getFocusableElements(drawer);
    const overviewIdx = focusables.indexOf(overviewTab);
    expect(overviewIdx).toBeGreaterThan(-1);
    expect(focusables[overviewIdx + 1]).toBe(byTestId('drawer-panel-overview'));

    // ArrowRight / ArrowLeft / Home / End navigation
    act(() => overviewTab.focus());
    pressKey(overviewTab, 'ArrowRight');
    expect(document.activeElement).toBe(changesTab);
    assertTabPanelLinkage(changesTab);

    pressKey(changesTab, 'ArrowRight');
    expect(document.activeElement).toBe(activityTab);
    assertTabPanelLinkage(activityTab);

    // Wrap around ArrowRight -> overview
    pressKey(activityTab, 'ArrowRight');
    expect(document.activeElement).toBe(overviewTab);
    assertTabPanelLinkage(overviewTab);

    // Wrap around ArrowLeft -> activity
    pressKey(overviewTab, 'ArrowLeft');
    expect(document.activeElement).toBe(activityTab);
    assertTabPanelLinkage(activityTab);

    // Home -> overview, End -> activity
    pressKey(activityTab, 'Home');
    expect(document.activeElement).toBe(overviewTab);
    assertTabPanelLinkage(overviewTab);

    pressKey(overviewTab, 'End');
    expect(document.activeElement).toBe(activityTab);
    assertTabPanelLinkage(activityTab);
  });
});
