// @vitest-environment jsdom
import type { PaneConfig, PaneRuntimeState, WorkspaceConfig, WorkspaceFilesResponse, WorkspaceSnapshotResponse } from '@24hours/shared';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App, resolveGlobalAppShortcut } from '../src/App';
import { apiClient } from '../src/api/client';
import { wsClient } from '../src/api/ws';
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
const filesTab = 'changes-tab-files';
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
      matches: compact && (media === '(max-width: 639px)' || media === '(width < 64rem)'),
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

  it('switches one narrow drawer between all four tabs and keeps the terminal mounted', async () => {
    mockFilesList();
    useAppStore.setState({ activeView: 'board' });
    await renderApp(true);
    const terminal = item(terminalId);
    const stage = item('panes-stage');
    expect(item(changesToggle).nextElementSibling).toBe(item(filesToggle));
    expect(item(filesToggle).getAttribute('aria-label')).toBe('Files');
    expect(item(filesToggle).classList).toContain('max-md:min-h-[44px]');
    expect(item(filesToggle).classList).toContain('max-md:min-w-[44px]');
    expectPressed(false, false);

    await click(filesToggle);
    const panel = item(drawer);
    expect(useAppStore.getState().activeView).toBe('panes');
    expect(stage.parentElement?.hasAttribute('inert')).toBe(true);
    expect(panel.parentElement).toBe(stage.parentElement?.parentElement);
    expectPressed(false, true);
    expect(item(filesTab).getAttribute('aria-selected')).toBe('true');
    expect(item(filesTab).tabIndex).toBe(0);
    expect(item(changesTab).tabIndex).toBe(-1);

    const tabs = panel.querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]');
    expect(Array.from(tabs, (tab) => tab.dataset.testid)).toEqual([changesTab, filesTab, commitsTab, gateTab]);
    for (const tab of tabs) {
      const content = document.getElementById(tab.getAttribute('aria-controls')!);
      expect(content?.getAttribute('aria-labelledby')).toBe(tab.id);
      expect(content?.getAttribute('role')).toBe('tabpanel');
      expect(content?.hidden).toBe(tab.getAttribute('aria-selected') !== 'true');
    }

    item(filesTab).focus();
    expect(await press(item(filesTab), 'ArrowRight')).toBe(true);
    expect(document.activeElement).toBe(item(commitsTab));
    expect(item(commitsTab).getAttribute('aria-selected')).toBe('true');
    expectPressed(true, false);
    expect(await press(item(commitsTab), 'ArrowRight')).toBe(true);
    expect(document.activeElement).toBe(item(gateTab));
    expect(item(gateTab).getAttribute('aria-selected')).toBe('true');
    expectPressed(true, false);
    expect(await press(item(gateTab), 'Home')).toBe(true);
    expect(document.activeElement).toBe(item(changesTab));
    expect(await press(item(changesTab), 'ArrowLeft')).toBe(true);
    expect(document.activeElement).toBe(item(gateTab));
    expect(await press(item(gateTab), 'End')).toBe(true);
    expect(document.activeElement).toBe(item(gateTab));
    expect(item(drawer)).toBe(panel);
    expect(item(terminalId)).toBe(terminal);

    await click(changesToggle);
    expect(host.contains(panel)).toBe(false);
    expect(stage.parentElement?.hasAttribute('inert')).toBe(false);
    expect(item(terminalId)).toBe(terminal);
    expectPressed(false, false);
    await click(changesToggle);
    expect(item(changesTab).getAttribute('aria-selected')).toBe('true');
    await click(filesToggle);
    expectPressed(false, true);
    await click(filesToggle);
    expectPressed(false, false);
    expect(host.querySelector(`[data-testid="${drawer}"]`)).toBeNull();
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
    { locale: 'en', query: '文件树', platform: 'Linux x86_64', key: 'Ctrl+Shift+E', title: 'Toggle Files Drawer', label: 'Toggle Files drawer', files: 'Files' },
    { locale: 'zh-CN', query: 'explorer', platform: 'MacIntel', key: '⇧⌘E', title: '展开 / 收起文件伴读栏', label: '展开 / 收起文件伴读栏', files: '文件' },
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
    expect(item(filesTab).textContent).toBe(copy.files);

    await click('command-palette-trigger');
    await click('command-item-action-shortcuts-about');
    const modal = item('shortcuts-about-modal');
    expect(modal.textContent).toContain(copy.label);
    expect([...modal.querySelectorAll('kbd')].some((key) => key.textContent === copy.key)).toBe(true);
  });

  it.each([
    { locale: 'en', query: '提交记录', title: 'Open Git Commits', tabLabel: 'Commits' },
    { locale: 'zh-CN', query: 'commits', title: '查看提交记录', tabLabel: '提交' },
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
    expect(item(commitsTab).getAttribute('aria-selected')).toBe('true');
    expect(item(commitsTab).textContent).toBe(copy.tabLabel);
    expectPressed(true, false);
  });
});
