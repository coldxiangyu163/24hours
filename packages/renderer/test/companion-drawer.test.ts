// @vitest-environment jsdom
import type { PaneConfig, PaneRuntimeState, Task, WorkspaceConfig, WorkspaceFilesResponse, WorkspaceGitChangesResponse, WorkspaceSnapshotResponse, WsServerEvent } from '@24hours/shared';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App, resolveGlobalAppShortcut } from '../src/App';
import { apiClient } from '../src/api/client';
import { wsClient } from '../src/api/ws';
import {
  COMPANION_DRAWER_WIDTH_STORAGE_KEY,
  DEFAULT_COMPANION_DRAWER_WIDTH,
  MIN_COMPANION_DRAWER_WIDTH,
  clampCompanionDrawerWidth,
  loadCompanionDrawerWidth,
  saveCompanionDrawerWidth,
} from '../src/components/panes/ChangesCompanionDrawer';
import { GitDiffFileList } from '../src/components/panes/GitDiffFileList';
import { COMPANION_AUTO_REFRESH_THROTTLE_MS } from '../src/components/panes/companionRefresh';
import { COMPANION_SUBHEADER_STRIP_CLASS } from '../src/components/panes/WorkspaceCommitsPanel';
import { resetWorkspaceSync, useAppStore } from '../src/store/appStore';

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

const timestamp = '2026-01-01T00:00:00.000Z';
const config: PaneConfig = {
  id: 'pane-a', workspaceId: 'workspace-a', name: 'Dev', role: 'dev', adapterId: 'shell',
  cwd: '/repo/a/config', permissionScope: 'workspace-write', autoRestart: true, persistent: true, order: 0,
};
const runtime: PaneRuntimeState = {
  paneId: config.id, workspaceId: config.workspaceId, name: config.name, role: config.role, adapterId: config.adapterId,
  cwd: '/repo/a/runtime', worktreePath: '/repo/a-task', status: 'idle', statusSource: 'manual',
  pid: 42, cols: 80, rows: 24, restartCount: 0, stalled: false,
};
const workspaceA: WorkspaceConfig = {
  id: config.workspaceId, name: 'Workspace A', repoPath: '/repo/a', defaultBranch: 'main',
  worktreeEnabled: true, maxReviewRounds: 2, draftWaitMs: 15_000, stallTimeoutMs: 60_000,
  verifyCommands: [], panes: [config], patrols: [], autoStartPanes: true, createdAt: timestamp, updatedAt: timestamp,
};
const workspaceB: WorkspaceConfig = { ...workspaceA, id: 'workspace-b', name: 'Workspace B', repoPath: '/repo/b', panes: [] };
const snapshots: WorkspaceSnapshotResponse[] = [workspaceA, workspaceB].map((workspace) => ({
  workspace, panes: workspace.id === workspaceA.id ? [runtime] : [], tasks: [], handoffs: [],
  patrols: [], recentPatrolRuns: [], alerts: [],
}));

const filesToggle = 'topbar-files-toggle';
const changesToggle = 'topbar-changes-toggle';
const drawer = 'changes-companion-drawer';
const changesTab = 'changes-tab-working-tree';
const commitsTab = 'changes-tab-commits';
const gateTab = 'changes-tab-task-gate';
const terminalId = `terminal-pane-${config.id}`;
const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');

function mockFilesList() {
  return vi.spyOn(apiClient, 'listWorkspaceFiles').mockImplementation(async (workspaceId, query) => ({
    workspaceId, paneId: query?.paneId, rootPath: workspaceA.repoPath, path: query?.path ?? '',
    entries: [], truncated: false, generatedAt: timestamp,
  }));
}

const worktreeChanges: WorkspaceGitChangesResponse = {
  workspaceId: workspaceA.id, paneId: config.id, cwd: runtime.worktreePath!, branch: 'feature/old', headSha: 'aaa1111',
  clean: false, totalAdditions: 1, totalDeletions: 0, truncated: false, generatedAt: timestamp,
  files: [{
    path: 'feature.txt', status: 'modified', indexStatus: ' ', worktreeStatus: 'M', staged: false, unstaged: true,
    additions: 1, deletions: 0, isBinary: false,
    hunks: [{
      header: '@@ -0,0 +1 @@', oldStart: 0, oldLines: 0, newStart: 1, newLines: 1,
      lines: [{ kind: 'add', content: 'line from the old worktree', oldLineNumber: null, newLineNumber: 1 }],
    }],
  }],
};

describe('terminal companion drawer', () => {
  let host: HTMLDivElement;
  let root: Root;

  function item<T extends HTMLElement = HTMLElement>(testId: string): T {
    const element = host.querySelector<T>(`[data-testid="${testId}"]`);
    if (!element) throw new Error(`Missing ${testId}`);
    return element;
  }

  async function click(testId: string) {
    await act(async () => { item(testId).click(); });
  }

  async function press(target: EventTarget, key: string, modifiers: KeyboardEventInit = {}) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers });
    await act(async () => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  }

  async function renderApp(compact = false) {
    vi.stubGlobal('matchMedia', (media: string) => Object.assign(new EventTarget(), {
      media,
      matches: compact && (media === '(max-width: 639px)' || media === '(width < 80rem)'),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));
    await act(async () => { root.render(createElement(App)); });
  }

  function expectPressed(changes: boolean, files: boolean) {
    expect(item(changesToggle).getAttribute('aria-pressed')).toBe(String(changes));
    expect(item(filesToggle).getAttribute('aria-pressed')).toBe(String(files));
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    if (!originalScrollIntoView) {
      Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    }
    vi.spyOn(wsClient, 'connect').mockImplementation(() => {});
    vi.spyOn(wsClient, 'subscribeWorkspace').mockImplementation(() => {});
    vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockImplementation(async (id) => {
      const snapshot = snapshots.find(({ workspace }) => workspace.id === id);
      if (!snapshot) throw new Error(`Missing snapshot ${id}`);
      return snapshot;
    });
    vi.spyOn(apiClient, 'getWorkspaceGitChanges').mockImplementation(async (workspaceId, query) => ({
      workspaceId, paneId: query?.paneId, cwd: workspaceA.repoPath, branch: 'main', headSha: 'abc1234',
      clean: true, files: [], totalAdditions: 0, totalDeletions: 0, truncated: false, generatedAt: timestamp,
    }));
    vi.spyOn(apiClient, 'getWorkspaceGitCommits').mockImplementation(async (workspaceId, query) => ({
      workspaceId, paneId: query?.paneId, cwd: workspaceA.repoPath, scope: query?.scope ?? 'head',
      branch: 'main', headSha: 'abc1234000000000000000000000000000000000',
      commits: [], hasMore: false, generatedAt: timestamp,
    }));
    resetWorkspaceSync();
    useAppStore.setState({
      ...useAppStore.getInitialState(),
      locale: 'en',
      workspaces: [workspaceA, workspaceB],
      activeWorkspaceId: workspaceA.id,
      activeWorkspace: workspaceA,
      panes: [runtime],
      focusedPaneId: config.id,
      fetchHealth: vi.fn().mockResolvedValue(undefined),
      fetchAdapters: vi.fn().mockResolvedValue(undefined),
      fetchWorkspaces: vi.fn().mockResolvedValue(undefined),
    }, true);
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useAppStore.setState(useAppStore.getInitialState(), true);
    localStorage.clear();
    if (!originalScrollIntoView) Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['linux', 'darwin', 'win32'] as const)('reveals the selected terminal from an overlay but keeps a docked companion on %s', async platform => {
    vi.stubGlobal('twentyFourHours', { platform });
    mockFilesList();
    await renderApp(true);
    await click(filesToggle);
    await click('pane-pill-' + config.id);
    expect(useAppStore.getState()).toMatchObject({
      changesDrawerOpen: false, focusedPaneId: config.id, explicitPaneFocus: { paneId: config.id },
    });
    expect(host.querySelector('[data-testid="changes-companion-drawer"]')).toBeNull();
    await renderApp(false);
    await click(filesToggle);
    await click('pane-pill-' + config.id);
    expect(useAppStore.getState().changesDrawerOpen).toBe(true);
    expect(item('topbar-new-task').classList).toContain('max-md:min-h-[44px]');
  });

  it('restores each workspace’s tab and legacy open state, including a closed drawer', async () => {
    const store = useAppStore.getState();
    const openA = `24hours:changesDrawerOpen:${workspaceA.id}`;
    const tabA = `24hours:companionDrawerTab:${workspaceA.id}`;
    const openB = `24hours:changesDrawerOpen:${workspaceB.id}`;
    const tabB = `24hours:companionDrawerTab:${workspaceB.id}`;
    localStorage.setItem(openA, '1');
    localStorage.setItem(tabB, 'invalid-tab');
    await store.selectWorkspace(null);
    await store.selectWorkspace(workspaceA.id);
    expect(useAppStore.getState()).toMatchObject({ changesDrawerOpen: true, companionDrawerTab: 'changes' });

    store.setActiveView('board');
    store.openCompanionDrawer('files');
    expect(useAppStore.getState()).toMatchObject({ activeView: 'panes', changesDrawerOpen: true, companionDrawerTab: 'files' });
    expect(localStorage.getItem(tabA)).toBe('files');
    expect(localStorage.getItem(openA)).toBe('1');

    await store.selectWorkspace(workspaceB.id);
    expect(useAppStore.getState()).toMatchObject({ changesDrawerOpen: false, companionDrawerTab: 'changes' });
    store.openCompanionDrawer('commits');
    expect(localStorage.getItem(tabB)).toBe('commits');
    store.toggleCompanionDrawer('changes');
    expect(useAppStore.getState()).toMatchObject({ changesDrawerOpen: false, companionDrawerTab: 'commits' });
    await store.selectWorkspace(workspaceA.id);
    await store.selectWorkspace(workspaceB.id);
    expect(useAppStore.getState()).toMatchObject({ changesDrawerOpen: false, companionDrawerTab: 'commits' });
    store.openCompanionDrawer('gate');
    store.setActiveView('board');
    store.toggleChangesDrawer();
    expect(useAppStore.getState()).toMatchObject({ activeView: 'board', changesDrawerOpen: false, companionDrawerTab: 'gate' });
    store.setChangesDrawerOpen(true);
    expect(useAppStore.getState()).toMatchObject({ activeView: 'board', changesDrawerOpen: true, companionDrawerTab: 'gate' });
    store.setChangesDrawerOpen(false);
    expect(localStorage.getItem(openB)).toBe('0');
    expect(localStorage.getItem(tabB)).toBe('gate');

    await store.selectWorkspace(workspaceA.id);
    expect(useAppStore.getState()).toMatchObject({ changesDrawerOpen: true, companionDrawerTab: 'files' });
    await store.selectWorkspace(workspaceB.id);
    expect(useAppStore.getState()).toMatchObject({ changesDrawerOpen: false, companionDrawerTab: 'gate' });
    store.handleWsEvent({ type: 'workspace:updated', action: 'deleted', workspaceId: workspaceB.id, ts: timestamp });
    expect(localStorage.getItem(openB)).toBeNull();
    expect(localStorage.getItem(tabB)).toBeNull();
    await vi.waitFor(() => expect(useAppStore.getState()).toMatchObject({
      activeWorkspace: workspaceA, changesDrawerOpen: true, companionDrawerTab: 'files',
    }));
  });

  it('decouples pure Files mode from 3-tab Git Changes mode in a narrow drawer and keeps the terminal mounted', async () => {
    mockFilesList();
    useAppStore.setState({ activeView: 'board' });
    await renderApp(true);
    const terminal = item(terminalId);
    const stage = item('panes-stage');
    // TopBar hides companion toggles outside live terminal view while retaining the Squad menu in board view
    expect(host.querySelector(`[data-testid="${changesToggle}"]`)).toBeNull();
    expect(host.querySelector(`[data-testid="${filesToggle}"]`)).toBeNull();
    expect(host.querySelector('[data-testid="topbar-squad-menu-trigger"]')).not.toBeNull();

    await act(async () => {
      useAppStore.getState().setActiveView('panes');
    });
    expect(item(changesToggle).nextElementSibling).toBe(item(filesToggle));
    expect(item(filesToggle).getAttribute('aria-label')).toBe('Files');
    expect(item(filesToggle).classList).toContain('max-md:min-h-[44px]');
    expect(item(filesToggle).classList).toContain('max-md:min-w-[44px]');
    expectPressed(false, false);

    // Pure Files mode: zero cross-domain tablist, unified single-row context header, sr-only hint, focus on search filter
    await click(filesToggle);
    await act(async () => { await vi.dynamicImportSettled(); });
    const panel = item(drawer);
    expect(useAppStore.getState().activeView).toBe('panes');
    expect(stage.parentElement?.hasAttribute('inert')).toBe(true);
    expect(panel.parentElement).toBe(stage.parentElement?.parentElement);
    expect(panel.getAttribute('data-drawer-mode')).toBe('files');
    expect(panel.getAttribute('aria-label')).toBe('Workspace files drawer');
    expectPressed(false, true);
    expect(panel.querySelector('[role="tablist"]')).toBeNull();
    expect(panel.querySelector('[data-testid^="changes-tab-"]')).toBeNull();
    expect(item('workspace-files-context').contains(item('workspace-files-refresh'))).toBe(true);
    expect(item('workspace-files-context').contains(item('changes-close-btn'))).toBe(true);
    const filterInput = item<HTMLInputElement>('workspace-files-filter');
    const hintId = filterInput.getAttribute('aria-describedby');
    expect(hintId).toBeTruthy();
    expect(document.getElementById(hintId!)?.classList.contains('sr-only')).toBe(true);
    expect(document.activeElement).toBe(filterInput);

    // Switch directly to 3-tab Git Changes review mode via TopBar Changes button
    await click(changesToggle);
    expect(panel.getAttribute('data-drawer-mode')).toBe('changes');
    expect(panel.getAttribute('aria-label')).toBe('Changes and Local Merge companion drawer');
    expectPressed(true, false);
    expect(item(changesTab).getAttribute('aria-selected')).toBe('true');
    expect(item(changesTab).textContent).toBe('Diff');
    expect(item(changesTab).tabIndex).toBe(0);
    expect(item(commitsTab).tabIndex).toBe(-1);
    expect(document.activeElement).toBe(item(changesTab));

    const tabs = panel.querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]');
    expect(Array.from(tabs, (tab) => tab.dataset.testid)).toEqual([changesTab, commitsTab, gateTab]);
    for (const tab of tabs) {
      const content = document.getElementById(tab.getAttribute('aria-controls')!);
      expect(content?.getAttribute('aria-labelledby')).toBe(tab.id);
      expect(content?.getAttribute('role')).toBe('tabpanel');
      expect(content?.hidden).toBe(tab.getAttribute('aria-selected') !== 'true');
    }

    // Arrow/Home/End roving focus across the 3 Git tabs while TopBar Changes stays highlighted throughout
    expect(await press(item(changesTab), 'ArrowRight')).toBe(true);
    expect(document.activeElement).toBe(item(commitsTab));
    expect(item(commitsTab).getAttribute('aria-selected')).toBe('true');
    expectPressed(true, false);
    expect(await press(item(commitsTab), 'ArrowRight')).toBe(true);
    expect(document.activeElement).toBe(item(gateTab));
    expect(item(gateTab).getAttribute('aria-selected')).toBe('true');
    expectPressed(true, false);
    expect(await press(item(gateTab), 'Home')).toBe(true);
    expect(document.activeElement).toBe(item(changesTab));
    expectPressed(true, false);
    expect(await press(item(changesTab), 'ArrowLeft')).toBe(true);
    expect(document.activeElement).toBe(item(gateTab));
    expectPressed(true, false);
    expect(await press(item(gateTab), 'End')).toBe(true);
    expect(document.activeElement).toBe(item(gateTab));
    expect(item(drawer)).toBe(panel);
    expect(item(terminalId)).toBe(terminal);

    // Clicking active TopBar Changes button while on Merge Gate closes the drawer
    await click(changesToggle);
    expect(host.contains(panel)).toBe(false);
    expect(stage.parentElement?.hasAttribute('inert')).toBe(false);
    expect(item(terminalId)).toBe(terminal);
    expectPressed(false, false);

    // Reopening Changes switches to Diff; clicking Files switches directly to pure Files; clicking Files again closes
    await click(changesToggle);
    expect(item(changesTab).getAttribute('aria-selected')).toBe('true');
    expectPressed(true, false);
    await click(filesToggle);
    expect(item(drawer).getAttribute('data-drawer-mode')).toBe('files');
    expectPressed(false, true);
    await click(filesToggle);
    expectPressed(false, false);
    expect(host.querySelector(`[data-testid="${drawer}"]`)).toBeNull();
  });

  it('opens a diff file seamlessly from Diff mode into pure Files viewer mode', async () => {
    mockFilesList();
    vi.mocked(apiClient.getWorkspaceGitChanges).mockResolvedValueOnce({
      ...worktreeChanges,
      files: [{
        ...worktreeChanges.files[0]!,
        status: 'untracked',
        previewTruncated: true,
        previewTruncatedReason: 'line_limit',
        previewLines: 1,
        totalLines: 500,
      }],
    });
    const readFile = vi.spyOn(apiClient, 'readWorkspaceFileContent').mockResolvedValueOnce({
      workspaceId: workspaceA.id,
      paneId: config.id,
      rootPath: runtime.worktreePath!,
      path: 'feature.txt',
      content: 'line from the old worktree\n',
      sizeBytes: 27,
      modifiedAt: timestamp,
      truncated: false,
      isBinary: false,
      generatedAt: timestamp,
    });

    await renderApp(true);
    await click(changesToggle);
    expect(item(drawer).getAttribute('data-drawer-mode')).toBe('changes');
    expectPressed(true, false);

    await click('untracked-open-file-viewer');
    expect(item(drawer).getAttribute('data-drawer-mode')).toBe('files');
    expect(item(drawer).querySelector('[role="tablist"]')).toBeNull();
    expectPressed(false, true);
    expect(readFile).toHaveBeenCalledWith(workspaceA.id, expect.objectContaining({ path: 'feature.txt', paneId: config.id }));
    expect(item('workspace-file-current-name').textContent).toBe('feature.txt');
    expect(document.activeElement).toBe(item('workspace-file-back'));
  });

  it('passes the resolved pane and resets Files when the worktree changes or its pane disappears', async () => {
    const initialList = Promise.withResolvers<WorkspaceFilesResponse>();
    const list = mockFilesList().mockReturnValueOnce(initialList.promise);
    await renderApp();
    await click(filesToggle);
    expect(list).toHaveBeenLastCalledWith(workspaceA.id, expect.objectContaining({ paneId: config.id, path: '' }));
    const originalRequest = list.mock.lastCall?.[1];
    expect(originalRequest).not.toHaveProperty('contextPath');
    expect(originalRequest?.signal?.aborted).toBe(false);
    const callCount = list.mock.calls.length;

    await act(async () => { useAppStore.setState({ panes: [{ ...runtime, worktreePath: '/repo/a-next-task' }] }); });
    expect(list).toHaveBeenCalledTimes(callCount + 1);
    expect(originalRequest?.signal?.aborted).toBe(true);
    await act(async () => {
      initialList.resolve({
        workspaceId: workspaceA.id, paneId: config.id, rootPath: runtime.worktreePath!, path: '',
        entries: [{ name: 'stale.txt', path: 'stale.txt', kind: 'file' }],
        truncated: false, generatedAt: timestamp,
      });
    });
    expect(host.textContent).not.toContain('stale.txt');
    expect(list).toHaveBeenLastCalledWith(workspaceA.id, expect.objectContaining({ paneId: config.id, path: '' }));

    await act(async () => { useAppStore.setState({ focusedPaneId: 'removed-pane' }); });
    expect(list.mock.lastCall?.[0]).toBe(workspaceA.id);
    expect(list.mock.lastCall?.[1]?.paneId).toBeUndefined();
    expect(list.mock.lastCall?.[1]?.path).toBe('');
  });

  it('does not render a different pane’s response under the focused checkout', async () => {
    vi.mocked(apiClient.getWorkspaceGitChanges).mockResolvedValueOnce({ ...worktreeChanges, paneId: 'other-pane' });
    await renderApp();
    await click(changesToggle);
    expect(item(drawer).textContent).toContain('could not be verified');
    expect(host.textContent).not.toContain('line from the old worktree');
  });

  it('hides old diffs while the same pane changes worktree and ignores its pending response after the pane disappears', async () => {
    const pending = Promise.withResolvers<WorkspaceGitChangesResponse>();
    const request = vi.mocked(apiClient.getWorkspaceGitChanges)
      .mockResolvedValueOnce(worktreeChanges)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ...worktreeChanges, paneId: undefined, branch: 'workspace-root', clean: true, files: [] });
    await renderApp();
    await click(changesToggle);
    expect(item(drawer).textContent).toContain('line from the old worktree');

    await act(() => useAppStore.setState({ panes: [{ ...runtime, worktreePath: '/repo/new-task' }] }));
    const nextRequest = request.mock.lastCall?.[1];
    expect(nextRequest?.paneId).toBe(config.id);
    expect(item(drawer).textContent).toContain('Inspecting workspace changes');
    expect(item(drawer).textContent).not.toContain(worktreeChanges.branch);
    expect(item(drawer).textContent).not.toContain('line from the old worktree');
    expect(host.querySelector('[data-testid="changes-clean-state"]')).toBeNull();

    await act(() => useAppStore.setState({ focusedPaneId: 'removed-pane' }));
    expect(nextRequest?.signal?.aborted).toBe(true);
    expect(request.mock.lastCall?.[1]?.paneId).toBeUndefined();
    await act(() => pending.resolve(worktreeChanges));
    expect(item('changes-clean-state').textContent).toContain('workspace-root');
    expect(item(drawer).textContent).not.toContain('line from the old worktree');
  });

  it('lets the user retry an expanded working-tree diff and identifies a truncated single-file response', async () => {
    const truncated = { ...worktreeChanges, truncated: true };
    const request = vi.mocked(apiClient.getWorkspaceGitChanges)
      .mockResolvedValueOnce(truncated)
      .mockRejectedValueOnce(new Error('Connection lost'))
      .mockResolvedValueOnce(truncated);
    await renderApp();
    await click(changesToggle);
    const row = item('changes-file-feature.txt');
    await act(() => row.querySelector('button')!.click());
    expect(row.querySelector('[role="alert"]')?.textContent).toBe('Unable to load diff for this file.');
    const retry = Array.from(row.querySelectorAll('button')).find((button) => button.textContent === 'Retry');
    expect(retry).toBeDefined();
    await act(() => retry!.click());
    expect(row.querySelector('[role="alert"]')).toBeNull();
    expect(row.textContent).toContain('line from the old worktree');
    expect(row.textContent).toContain('This file diff was truncated due to size limits.');
    expect(request.mock.lastCall?.[1]).toMatchObject({ file: 'feature.txt', paneId: config.id });
  });

  it.each(['linux', 'darwin', 'win32'] as const)('keeps an explicit gate checkout across tabs and rejects late pane data on %s', async platform => {
    vi.stubGlobal('twentyFourHours', { platform });
    const first: Task = {
      id: 'first', seq: 1, workspaceId: workspaceA.id, title: 'Same title', description: '', status: 'inbox',
      priority: 'medium', source: 'manual', labels: [], archived: false, reviewRound: 0, maxReviewRounds: 2,
      createdAt: timestamp, updatedAt: timestamp, worktreePath: runtime.worktreePath!, branchName: 'feature/old',
    };
    const chosen = { ...first, id: 'second', seq: 2, branchName: 'feature/new',
      worktreePath: platform === 'win32' ? 'C:\\work\\two' : '/repo/two' };
    const pending = Promise.withResolvers<WorkspaceGitChangesResponse>();
    const read = vi.mocked(apiClient.getWorkspaceGitChanges).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ...worktreeChanges, taskId: chosen.id, paneId: undefined, branch: chosen.branchName,
        cwd: chosen.worktreePath, clean: true, files: [] });
    const list = mockFilesList().mockResolvedValueOnce({ workspaceId: workspaceA.id, taskId: chosen.id,
      rootPath: chosen.worktreePath, path: '', entries: [], truncated: false, generatedAt: timestamp });
    const select = async (id: string, value: string) => {
      const element = item<HTMLSelectElement>(id);
      await act(() => {
        element.value = value;
        element.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };
    await renderApp();
    await act(() => useAppStore.setState({ panes: [{ ...runtime, activeTaskId: first.id }], tasks: [first, chosen] }));
    await click(changesToggle);
    const signal = read.mock.lastCall?.[1]?.signal;
    await click(gateTab);
    await select('companion-gate-task-select', chosen.id);
    expect(signal?.aborted).toBe(true);
    expect(item('companion-pin-task').getAttribute('aria-pressed')).toBe('true');
    await click(changesTab);
    expect(read.mock.lastCall?.[1]).toMatchObject({ taskId: chosen.id, paneId: undefined });
    await act(async () => pending.resolve(worktreeChanges));
    expect(item('changes-diff-context').textContent).toContain(chosen.branchName);
    expect(item(drawer).textContent).not.toContain('line from the old worktree');
    expect(item<HTMLSelectElement>('companion-directory').value).toBe(chosen.id);
    await click(commitsTab);
    expect(vi.mocked(apiClient.getWorkspaceGitCommits).mock.lastCall?.[1]).toMatchObject({ taskId: chosen.id, paneId: undefined });
    await click(filesToggle);
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(list.mock.lastCall?.[1]).toMatchObject({ taskId: chosen.id, paneId: undefined });
    expect(item('companion-directory').title).toBe(chosen.worktreePath);
    await select('companion-directory', '');
    expect(document.activeElement).toBe(item('companion-directory'));
    expect(list.mock.lastCall?.[1]).toMatchObject({ paneId: config.id, taskId: undefined });
    await click(changesToggle);
    await click(gateTab);
    expect(item<HTMLSelectElement>('companion-gate-task-select').value).toBe(first.id);
  });

  it('keeps the chosen gate task across board updates and falls back to an open task when it is archived', async () => {
    const focused: Task = {
      id: 'focus-task', workspaceId: workspaceA.id, title: 'Pane task', description: '', status: 'inbox',
      priority: 'medium', source: 'manual', labels: [], archived: false, reviewRound: 0, maxReviewRounds: 2,
      createdAt: timestamp, updatedAt: timestamp,
    };
    const chosen = { ...focused, id: 'chosen-task', title: 'Chosen task' };
    const remaining = { ...focused, id: 'open-task', title: 'Remaining task' };
    await renderApp();
    await act(() => useAppStore.setState({ panes: [{ ...runtime, activeTaskId: focused.id }], tasks: [focused, chosen, remaining] }));
    await click(changesToggle);
    await click(gateTab);
    const select = item<HTMLSelectElement>('companion-gate-task-select');
    expect(select.value).toBe(focused.id);
    await act(() => {
      select.value = chosen.id;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(() => useAppStore.setState({ tasks: [focused, chosen, { ...remaining, title: 'Updated elsewhere' }] }));
    expect(select.value).toBe(chosen.id);
    vi.mocked(apiClient.getWorkspaceGitChanges).mockClear();
    await click(changesTab);
    expect(item('companion-no-checkout').textContent).toContain('No task worktree yet');
    expect(apiClient.getWorkspaceGitChanges).not.toHaveBeenCalled();
    await click(gateTab);

    await act(() => useAppStore.setState({ tasks: [
      { ...focused, status: 'done', mergedSha: 'deadbee' }, { ...chosen, archived: true }, remaining,
    ] }));
    expect(item<HTMLSelectElement>('companion-gate-task-select').value).toBe(remaining.id);
    expect(item('merge-gate-inbox-guidance')).toBeTruthy();
    expect(host.querySelector('[data-testid="merge-gate-merged-banner"]')).toBeNull();
  });

  it('routes Ctrl and Cmd companion shortcuts from focused xterm and preserves terminal search', async () => {
    mockFilesList();
    const sendInput = vi.spyOn(wsClient, 'sendInput').mockImplementation(() => {});
    await renderApp();
    const terminalInput = item(terminalId).querySelector<HTMLTextAreaElement>('textarea');
    expect(terminalInput).not.toBeNull();
    terminalInput!.focus();
    expect(document.activeElement).toBe(terminalInput);

    expect(await press(terminalInput!, 'E', { ctrlKey: true, shiftKey: true })).toBe(true);
    expectPressed(false, true);
    expect(await press(terminalInput!, 'D', { metaKey: true, shiftKey: true })).toBe(true);
    expectPressed(true, false);
    expect(await press(terminalInput!, 'E', { metaKey: true, shiftKey: true })).toBe(true);
    expectPressed(false, true);
    expect(await press(terminalInput!, 'e', { ctrlKey: true, shiftKey: true })).toBe(true);
    expectPressed(false, false);
    expect(item(terminalId).querySelector('textarea')).toBe(terminalInput);
    expect(sendInput).not.toHaveBeenCalled();

    expect(await press(terminalInput!, 'f', { ctrlKey: true })).toBe(true);
    expect(document.activeElement).toBe(item('terminal-search-input'));
    expectPressed(false, false);
    expect(sendInput).not.toHaveBeenCalled();
  });

  it('resolves Files only with the app shortcut modifiers and keeps the other bindings', () => {
    const defaults = { ctrlKey: false, metaKey: false, shiftKey: false, altKey: false };
    expect(resolveGlobalAppShortcut({ ...defaults, key: 'e', ctrlKey: true, shiftKey: true })).toBe('toggle-files');
    expect(resolveGlobalAppShortcut({ ...defaults, key: 'E', metaKey: true, shiftKey: true })).toBe('toggle-files');
    expect(resolveGlobalAppShortcut({ ...defaults, key: 'e', ctrlKey: true })).toBeNull();
    expect(resolveGlobalAppShortcut({ ...defaults, key: 'E', shiftKey: true })).toBeNull();
    expect(resolveGlobalAppShortcut({ key: 'E', ctrlKey: true, metaKey: false, shiftKey: true, altKey: true })).toBeNull();
    expect(resolveGlobalAppShortcut({ ...defaults, key: 'D', ctrlKey: true, shiftKey: true })).toBe('toggle-changes');
    expect(resolveGlobalAppShortcut({ ...defaults, key: 'B', ctrlKey: true, shiftKey: true })).toBe('toggle-sidebar');
    expect(resolveGlobalAppShortcut({ ...defaults, key: 'Z', ctrlKey: true, shiftKey: true })).toBe('toggle-zoom');
    expect(resolveGlobalAppShortcut({ ...defaults, key: 'k', ctrlKey: true })).toBe('toggle-palette');
  });

  it.each([
    { locale: 'en', query: '文件树', platform: 'Linux x86_64', key: 'Ctrl+Shift+E', title: 'Toggle Files Drawer', label: 'Toggle Files drawer', files: 'Files', drawerAria: 'Workspace files drawer' },
    { locale: 'zh-CN', query: 'explorer', platform: 'MacIntel', key: '⇧⌘E', title: '展开 / 收起文件伴读栏', label: '展开 / 收起文件伴读栏', files: '文件', drawerAria: '工作区文件栏' },
  ] as const)('opens Files from the real command palette and describes the shortcut in $locale', async (copy) => {
    mockFilesList();
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(copy.platform);
    useAppStore.setState({ locale: copy.locale, activeView: 'board' });
    await renderApp();
    await click('command-palette-trigger');
    const input = item<HTMLInputElement>('command-palette-input');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setValue.call(input, copy.query);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const commandId = 'command-item-layout-toggle-files';
    expect(item(commandId).textContent).toContain(copy.title);
    expect(item(commandId).querySelector('kbd')?.textContent).toBe(copy.key);
    await click(commandId);
    expect(host.querySelector('[data-testid="command-palette"]')).toBeNull();
    expect(useAppStore.getState().activeView).toBe('panes');
    expectPressed(false, true);
    expect(item(filesToggle).getAttribute('aria-label')).toBe(copy.files);
    expect(item(filesToggle).getAttribute('title')).toContain(copy.key);
    expect(item(drawer).getAttribute('data-drawer-mode')).toBe('files');
    expect(item(drawer).getAttribute('aria-label')).toBe(copy.drawerAria);
    expect(item(drawer).querySelector('[role="tablist"]')).toBeNull();
    expect(item('workspace-files-context')).toBeTruthy();

    await click('command-palette-trigger');
    await click('command-item-action-shortcuts-about');
    const modal = item('shortcuts-about-modal');
    expect(modal.textContent).toContain(copy.label);
    expect([...modal.querySelectorAll('kbd')].some((key) => key.textContent === copy.key)).toBe(true);
  });

  it.each([
    { locale: 'en', query: '提交记录', title: 'Open Git Commits', tabLabel: 'Commits', diffLabel: 'Diff' },
    { locale: 'zh-CN', query: 'commits', title: '查看提交记录', tabLabel: '提交', diffLabel: '差异' },
  ] as const)('opens Git Commits directly from the command palette in $locale', async (copy) => {
    useAppStore.setState({ locale: copy.locale, activeView: 'board' });
    await renderApp();
    await click('command-palette-trigger');
    const input = item<HTMLInputElement>('command-palette-input');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setValue.call(input, copy.query);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const commandId = 'command-item-layout-open-commits';
    expect(item(commandId).textContent).toContain(copy.title);
    await click(commandId);
    expect(host.querySelector('[data-testid="command-palette"]')).toBeNull();
    expect(useAppStore.getState()).toMatchObject({
      activeView: 'panes',
      changesDrawerOpen: true,
      companionDrawerTab: 'commits',
    });
    expect(item(changesTab).textContent).toBe(copy.diffLabel);
    expect(item(commitsTab).getAttribute('aria-selected')).toBe('true');
    expect(item(commitsTab).textContent).toBe(copy.tabLabel);
    expectPressed(true, false);
  });

  it('persists clamped drawer width via left-edge drag resize, switches to overlay below 1280px, and removes max-h-72 from diff hunks', async () => {
    expect(clampCompanionDrawerWidth(200, 1440)).toBe(MIN_COMPANION_DRAWER_WIDTH);
    expect(clampCompanionDrawerWidth(1200, 1440)).toBe(Math.floor(1440 * 0.65));
    saveCompanionDrawerWidth(540, 1440);
    expect(localStorage.getItem(COMPANION_DRAWER_WIDTH_STORAGE_KEY)).toBe('540');
    expect(loadCompanionDrawerWidth(1440)).toBe(540);

    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 });
    await renderApp(false);
    await click(changesToggle);

    const panel = item(drawer);
    expect(panel.getAttribute('data-overlay')).toBe('false');
    expect(panel.style.width).toBe('540px');
    const handle = item('companion-drawer-resize-handle');

    // Drag left by 80px -> increases width from 540px to 620px and persists on pointerup
    await act(async () => {
      handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 900 }));
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 820 }));
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 820 }));
    });
    expect(panel.style.width).toBe('620px');
    expect(localStorage.getItem(COMPANION_DRAWER_WIDTH_STORAGE_KEY)).toBe('620');

    // Double-click resets width to default
    await act(async () => {
      handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(panel.style.width).toBe(`${DEFAULT_COMPANION_DRAWER_WIDTH}px`);
    expect(localStorage.getItem(COMPANION_DRAWER_WIDTH_STORAGE_KEY)).toBe(String(DEFAULT_COMPANION_DRAWER_WIDTH));

    // Narrow viewport (< 1280px / 80rem) renders overlay without resize handle and marks panes stage inert
    await act(async () => { root.render(null); });
    await renderApp(true);
    expect(item(drawer).getAttribute('data-overlay')).toBe('true');
    expect(item('panes-stage').parentElement?.hasAttribute('inert')).toBe(true);
    expect(host.querySelector('[data-testid="companion-drawer-resize-handle"]')).toBeNull();

    // GitDiffFileList renders diff hunks with overflow-x-auto and NO max-h-72 nested vertical cap
    const diffHost = document.body.appendChild(document.createElement('div'));
    const diffRoot = createRoot(diffHost);
    try {
      await act(async () => {
        diffRoot.render(createElement(GitDiffFileList, {
          files: [{
            path: 'src/long.ts',
            indexStatus: ' ',
            worktreeStatus: 'M',
            status: 'modified',
            staged: false,
            unstaged: true,
            additions: 1,
            deletions: 0,
            isBinary: false,
            hunks: [{
              header: '@@ -1,1 +1,2 @@',
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 2,
              lines: [{ kind: 'add', content: 'export const x = 1;', newLineNumber: 2 }],
            }],
          }],
          expandedFiles: { 'src/long.ts': true },
          fileDetails: {},
          loadingFiles: null,
          onToggleFile: () => {},
          testIdPrefix: 'test-diff',
          labels: {
            truncatedNotice: 'truncated',
            fileTruncatedNotice: 'file truncated',
            binaryFile: 'binary',
            noHunks: 'no hunks',
            stagedTag: 'staged',
            renamedFrom: (oldPath) => oldPath,
            binaryTag: 'BIN',
          },
        }));
      });
      const hunkContainer = diffHost.querySelector('.font-mono-code.overflow-x-auto');
      expect(hunkContainer).not.toBeNull();
      expect(hunkContainer?.className).not.toContain('max-h-72');
    } finally {
      act(() => diffRoot.unmount());
      diffHost.remove();
    }
  });

  it('throttles WS auto-refreshes for Changes, defers while in-flight, and cleans up timer on unmount', async () => {
    vi.useFakeTimers();
    const listeners = new Set<(event: WsServerEvent) => void>();
    vi.spyOn(wsClient, 'onEvent').mockImplementation((listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    });

    const pendingSecond = Promise.withResolvers<WorkspaceGitChangesResponse>();
    const getChanges = vi.spyOn(apiClient, 'getWorkspaceGitChanges')
      .mockResolvedValueOnce({
        workspaceId: workspaceA.id, paneId: config.id, cwd: workspaceA.repoPath, branch: 'main', headSha: 'aaa1111',
        clean: true, files: [], totalAdditions: 0, totalDeletions: 0, truncated: false, generatedAt: timestamp,
      })
      .mockReturnValueOnce(pendingSecond.promise)
      .mockResolvedValueOnce({
        workspaceId: workspaceA.id, paneId: config.id, cwd: workspaceA.repoPath, branch: 'main', headSha: 'ccc3333',
        clean: false,
        files: [{
          path: 'updated.ts', indexStatus: ' ', worktreeStatus: 'M', status: 'modified',
          staged: false, unstaged: true, additions: 2, deletions: 0, isBinary: false, hunks: [],
        }],
        totalAdditions: 2, totalDeletions: 0, truncated: false, generatedAt: timestamp,
      });

    try {
      await renderApp();
      await click(changesToggle);
      expect(getChanges).toHaveBeenCalledTimes(1);

      const emit = (event: WsServerEvent) => {
        for (const listener of listeners) listener(event);
      };

      // Other workspace events are ignored
      act(() => {
        emit({ type: 'board:updated', workspaceId: workspaceB.id, reason: 'task_merged', ts: timestamp });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(COMPANION_AUTO_REFRESH_THROTTLE_MS + 100); });
      expect(getChanges).toHaveBeenCalledTimes(1);

      // Burst of events for active workspace coalesces into exactly 1 refresh
      act(() => {
        emit({ type: 'pty:status', workspaceId: workspaceA.id, paneId: config.id, state: runtime, ts: timestamp });
        emit({ type: 'board:updated', workspaceId: workspaceA.id, reason: 'task_updated', ts: timestamp });
        emit({ type: 'board:updated', workspaceId: workspaceA.id, reason: 'task_merged', ts: timestamp });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(COMPANION_AUTO_REFRESH_THROTTLE_MS); });
      expect(getChanges).toHaveBeenCalledTimes(2);
      const secondSignal = getChanges.mock.calls[1]?.[1]?.signal;
      expect(secondSignal?.aborted).toBe(false);

      // Event arriving while 2nd request is in flight does NOT abort/overwrite it; queues trailing refresh
      act(() => {
        emit({ type: 'board:updated', workspaceId: workspaceA.id, reason: 'task_merged', ts: timestamp });
      });
      expect(secondSignal?.aborted).toBe(false);
      expect(getChanges).toHaveBeenCalledTimes(2);

      await act(async () => {
        pendingSecond.resolve({
          workspaceId: workspaceA.id, paneId: config.id, cwd: workspaceA.repoPath, branch: 'main', headSha: 'bbb2222',
          clean: true, files: [], totalAdditions: 0, totalDeletions: 0, truncated: false, generatedAt: timestamp,
        });
        await Promise.resolve();
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(COMPANION_AUTO_REFRESH_THROTTLE_MS); });
      expect(getChanges).toHaveBeenCalledTimes(3);
      expect(item(drawer).textContent).toContain('updated.ts');

      // Queue another refresh then close drawer -> timer is cleared on unmount
      act(() => {
        emit({ type: 'board:updated', workspaceId: workspaceA.id, reason: 'task_updated', ts: timestamp });
      });
      await click('changes-close-btn');
      await act(async () => { await vi.advanceTimersByTimeAsync(COMPANION_AUTO_REFRESH_THROTTLE_MS * 2); });
      expect(getChanges).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves expanded lazy file diffs across silent WS refresh and refetches fresh hunks without flashing empty', async () => {
    vi.useFakeTimers();
    const listeners = new Set<(event: WsServerEvent) => void>();
    vi.spyOn(wsClient, 'onEvent').mockImplementation((listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    });

    const summaryFile = {
      path: 'src/lazy.ts',
      indexStatus: ' ',
      worktreeStatus: 'M',
      status: 'modified' as const,
      staged: false,
      unstaged: true,
      additions: 1,
      deletions: 0,
      isBinary: false,
      hunks: [],
    };
    const makeSummary = (headSha: string): WorkspaceGitChangesResponse => ({
      workspaceId: workspaceA.id,
      paneId: config.id,
      cwd: workspaceA.repoPath,
      branch: 'main',
      headSha,
      clean: false,
      files: [summaryFile],
      totalAdditions: 1,
      totalDeletions: 0,
      truncated: true,
      generatedAt: timestamp,
    });
    const makeDetail = (line: string): WorkspaceGitChangesResponse => ({
      ...makeSummary('detail-sha'),
      truncated: false,
      files: [{
        ...summaryFile,
        hunks: [{
          header: '@@ -1,1 +1,2 @@',
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 2,
          lines: [{ kind: 'add', content: line, newLineNumber: 2 }],
        }],
      }],
    });

    const pendingRefetch = Promise.withResolvers<WorkspaceGitChangesResponse>();
    let summaryCalls = 0;
    let detailCalls = 0;
    vi.spyOn(apiClient, 'getWorkspaceGitChanges').mockImplementation(async (_wsId, query) => {
      if (query?.file === 'src/lazy.ts') {
        detailCalls += 1;
        return detailCalls === 1 ? makeDetail('old lazy hunk line') : pendingRefetch.promise;
      }
      summaryCalls += 1;
      return makeSummary(`head-${summaryCalls}`);
    });

    try {
      await renderApp();
      await click(changesToggle);
      expect(summaryCalls).toBe(1);

      // Expand truncated file -> lazy-loads its diff hunks
      await act(async () => {
        item('changes-file-src/lazy.ts').querySelector('button')!.click();
        await Promise.resolve();
      });
      expect(detailCalls).toBe(1);
      expect(item('changes-file-src/lazy.ts').textContent).toContain('old lazy hunk line');

      // WS event triggers silent refresh -> keeps old hunks visible while refetching single-file detail
      act(() => {
        for (const listener of listeners) {
          listener({ type: 'board:updated', workspaceId: workspaceA.id, reason: 'task_updated', ts: timestamp });
        }
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(COMPANION_AUTO_REFRESH_THROTTLE_MS); });
      expect(summaryCalls).toBe(2);
      expect(detailCalls).toBe(2);
      expect(item('changes-file-src/lazy.ts').textContent).toContain('old lazy hunk line');
      expect(item('changes-file-src/lazy.ts').textContent).not.toContain('No line changes to preview');

      // Refetch finishes -> transitions seamlessly to fresh hunk
      await act(async () => {
        pendingRefetch.resolve(makeDetail('fresh lazy hunk line'));
        await Promise.resolve();
      });
      expect(item('changes-file-src/lazy.ts').textContent).toContain('fresh lazy hunk line');
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears loadingFiles when an in-flight initial lazy diff load is taken over by a silent WS refresh', async () => {
    vi.useFakeTimers();
    const listeners = new Set<(event: WsServerEvent) => void>();
    vi.spyOn(wsClient, 'onEvent').mockImplementation((listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    });

    const summaryFile = {
      path: 'src/slow.ts',
      indexStatus: ' ',
      worktreeStatus: 'M',
      status: 'modified' as const,
      staged: false,
      unstaged: true,
      additions: 1,
      deletions: 0,
      isBinary: false,
      hunks: [],
    };
    const makeSummary = (headSha: string): WorkspaceGitChangesResponse => ({
      workspaceId: workspaceA.id,
      paneId: config.id,
      cwd: workspaceA.repoPath,
      branch: 'main',
      headSha,
      clean: false,
      files: [summaryFile],
      totalAdditions: 1,
      totalDeletions: 0,
      truncated: true,
      generatedAt: timestamp,
    });
    const makeDetail = (line: string): WorkspaceGitChangesResponse => ({
      ...makeSummary('detail-sha'),
      truncated: false,
      files: [{
        ...summaryFile,
        hunks: [{
          header: '@@ -1,1 +1,2 @@',
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 2,
          lines: [{ kind: 'add', content: line, newLineNumber: 2 }],
        }],
      }],
    });

    const firstLazyLoad = Promise.withResolvers<WorkspaceGitChangesResponse>();
    const silentTakeoverLoad = Promise.withResolvers<WorkspaceGitChangesResponse>();
    let firstLazySignal: AbortSignal | undefined;
    let detailCalls = 0;

    vi.spyOn(apiClient, 'getWorkspaceGitChanges').mockImplementation(async (_wsId, query) => {
      if (query?.file === 'src/slow.ts') {
        detailCalls += 1;
        if (detailCalls === 1) {
          firstLazySignal = query.signal;
          return firstLazyLoad.promise;
        }
        return silentTakeoverLoad.promise;
      }
      return makeSummary('head-1');
    });

    try {
      await renderApp();
      await click(changesToggle);

      // First expand enters loading state while single-file diff is in flight
      await act(async () => {
        item('changes-file-src/slow.ts').querySelector('button')!.click();
        await Promise.resolve();
      });
      expect(detailCalls).toBe(1);
      expect(item('changes-file-src/slow.ts').querySelector('.animate-spin')).not.toBeNull();

      // Silent WS refresh arrives before the initial lazy fetch resolves and takes over the single-file fetch
      act(() => {
        for (const listener of listeners) {
          listener({ type: 'board:updated', workspaceId: workspaceA.id, reason: 'task_updated', ts: timestamp });
        }
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(COMPANION_AUTO_REFRESH_THROTTLE_MS); });
      expect(detailCalls).toBe(2);
      expect(firstLazySignal?.aborted).toBe(true);

      // Silent takeover resolves -> must clear loadingFiles spinner and display the fresh hunk
      await act(async () => {
        silentTakeoverLoad.resolve(makeDetail('recovered after silent takeover'));
        await Promise.resolve();
      });
      expect(item('changes-file-src/slow.ts').querySelector('.animate-spin')).toBeNull();
      expect(item('changes-file-src/slow.ts').textContent).toContain('recovered after silent takeover');
    } finally {
      vi.useRealTimers();
    }
  });

  it('wraps narrow/large-font review tabs cleanly, prevents diff/commits sub-strip collisions, and preserves quiet sub-strip in empty Merge Gate', async () => {
    vi.spyOn(apiClient, 'getWorkspaceGitChanges').mockResolvedValue(worktreeChanges);

    await renderApp(true);
    await click(changesToggle);

    // 1. Segmented tablist allows wrapping and each tab stays shrink-0 max-w-full (no text spill across hitboxes)
    const tablist = host.querySelector<HTMLElement>('[data-testid="changes-drawer-header"] [role="tablist"]');
    expect(tablist).not.toBeNull();
    expect(tablist!.className).toContain('flex-wrap');
    const tabs = Array.from(tablist!.querySelectorAll<HTMLElement>('[role="tab"]'));
    expect(tabs).toHaveLength(3);
    for (const tab of tabs) {
      expect(tab.className).toContain('shrink-0');
      expect(tab.className).toContain('max-w-full');
      expect(tab.className).not.toContain('min-w-0');
    }

    // 1b. Header right action container reserves identical dual-button width across all 3 review tabs (0px wrap jump)
    const headerActions = item('changes-close-btn').parentElement as HTMLElement;
    expect(headerActions.className).toContain('justify-end');
    expect(headerActions.className).toContain('min-w-[3.125rem]');
    expect(headerActions.className).toContain('max-lg:min-w-[calc(88px+0.125rem)]');

    // 2. Diff sub-strip shares unified height class, clips left metadata cleanly, and coordinates max-lg 44px controls
    const diffContext = item('changes-diff-context');
    expect(diffContext.className).toBe(COMPANION_SUBHEADER_STRIP_CLASS);
    expect(diffContext.className).toContain('max-lg:min-h-[55px]');
    expect(diffContext.className).not.toContain('flex-wrap');
    const diffLeft = diffContext.firstElementChild as HTMLElement;
    expect(diffLeft.className).toContain('overflow-hidden');
    expect(diffLeft.className).toContain('min-w-0');
    expect(diffLeft.className).toContain('flex-1');
    expect(item('changes-wrap-toggle').className).toContain('max-lg:min-h-[44px]');
    expect(item('changes-expand-all-toggle').className).toContain('max-lg:min-h-[44px]');

    // 3. Commits sub-strip shares the exact same unified height class without premature min-w-[9.5rem] wrap
    await click(commitsTab);
    const commitsContext = item('workspace-commits-context');
    expect(commitsContext.className).toBe(COMPANION_SUBHEADER_STRIP_CLASS);
    expect(commitsContext.className).not.toContain('flex-wrap');
    const commitsLeft = commitsContext.firstElementChild as HTMLElement;
    expect(commitsLeft.className).toContain('overflow-hidden');
    expect(commitsLeft.className).toContain('min-w-0');
    expect(commitsLeft.className).not.toContain('min-w-[9.5rem]');
    expect(item('commits-scope-head').className).toContain('max-lg:min-h-[44px]');
    expect(item('commits-scope-default').className).toContain('max-lg:min-h-[44px]');

    // 4. Empty Merge Gate still renders a matching-height quiet context sub-strip with default branch + focused pane
    await click(gateTab);
    const emptyGateContext = item('changes-gate-context');
    expect(emptyGateContext.className).toBe(COMPANION_SUBHEADER_STRIP_CLASS);
    expect(emptyGateContext.textContent).toContain(workspaceA.defaultBranch);
    expect(emptyGateContext.textContent).toContain(config.name);
    expect(host.querySelector('[data-testid="companion-gate-task-select"]')).toBeNull();

    // 5. Populated Merge Gate keeps the same unified sub-strip and coordinates select height on max-lg
    const openTask: Task = {
      id: 'task-gate-1',
      workspaceId: workspaceA.id,
      seq: 76,
      title: 'Align companion drawer sub-strips',
      description: '',
      status: 'inbox',
      priority: 'high',
      source: 'manual',
      labels: [],
      archived: false,
      reviewRound: 1,
      maxReviewRounds: 2,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    await act(async () => {
      useAppStore.setState({ tasks: [openTask] });
    });
    const activeGateContext = item('changes-gate-context');
    expect(activeGateContext.className).toBe(COMPANION_SUBHEADER_STRIP_CLASS);
    expect(item('companion-gate-task-select').className).toContain('max-lg:h-[44px]');
  });

  it('tracks companionDrawerResizing in appStore across pointer drag, release, and unmount so PanesView pauses offscreen prefit while dragging', async () => {
    vi.spyOn(apiClient, 'getWorkspaceGitChanges').mockResolvedValue(worktreeChanges);
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 });
    await renderApp(false);
    await click(changesToggle);

    const handle = item('companion-drawer-resize-handle');
    expect(useAppStore.getState().companionDrawerResizing).toBe(false);

    // Pointer down starts layout drag: companionDrawerResizing -> true, PanesView marks stage select-none
    await act(async () => {
      handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 900 }));
    });
    expect(useAppStore.getState().companionDrawerResizing).toBe(true);
    expect(host.querySelector('[data-testid="terminal-pane-pane-a"]')?.closest('.select-none')).not.toBeNull();

    // Pointer move keeps dragging active
    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 820 }));
    });
    expect(useAppStore.getState().companionDrawerResizing).toBe(true);

    // Pointer up finishes drag: companionDrawerResizing -> false
    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 820 }));
    });
    expect(useAppStore.getState().companionDrawerResizing).toBe(false);

    // Starting another drag and closing/unmounting the drawer MUST also reset companionDrawerResizing to false
    await act(async () => {
      handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 820 }));
    });
    expect(useAppStore.getState().companionDrawerResizing).toBe(true);
    await act(async () => {
      useAppStore.getState().setChangesDrawerOpen(false);
    });
    expect(useAppStore.getState().companionDrawerResizing).toBe(false);
  });
});
