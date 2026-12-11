// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceConfig } from '@24hours/shared';
import { SettingsView } from '../src/components/settings/SettingsView';
import { apiClient } from '../src/api/client';
import { useAppStore, type AppState, type SettingsTabId } from '../src/store/appStore';

const workspace: WorkspaceConfig = {
  id: 'alpha', name: 'Alpha', repoPath: '/repos/alpha', defaultBranch: 'main', worktreeEnabled: true,
  maxReviewRounds: 2, draftWaitMs: 15_500, stallTimeoutMs: 75_555, autoStartPanes: false,
  panes: ['Dev', 'Review'].map((name, order) => ({
    id: name, name, order, workspaceId: 'alpha', role: 'custom', adapterId: 'shell',
    permissionScope: 'read-only', autoRestart: false, persistent: true,
  })),
  verifyCommands: [{ id: 'unit', name: 'Unit tests', command: 'pnpm test', timeoutMs: 60_000 }],
  patrols: [], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};
const other: WorkspaceConfig = { ...workspace, id: 'bravo', name: 'Bravo', repoPath: '/repos/bravo', panes: [] };

let host: HTMLDivElement;
let root: Root;

function element<T extends HTMLElement = HTMLElement>(selector: string): T {
  const result = host.querySelector<T>(selector);
  if (!result) throw new Error(`Missing ${selector}`);
  return result;
}

function byTestId<T extends HTMLElement = HTMLButtonElement>(id: string): T {
  return element<T>(`[data-testid="${id}"]`);
}

async function click(id: string) {
  await act(async () => byTestId(id).click());
}

async function enter(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function open(tab: SettingsTabId) {
  await act(async () => {
    useAppStore.setState({ activeView: 'settings', settingsTab: tab });
    root.render(createElement(SettingsView));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.setState({
    ...useAppStore.getInitialState(), locale: 'en', activeWorkspaceId: workspace.id,
    activeWorkspace: workspace, workspaces: [workspace, other],
    refreshWorkspaceSummaries: vi.fn().mockResolvedValue(undefined),
    inspectRepo: vi.fn().mockResolvedValue({ valid: true, recommendedVerifyCommands: [] }),
  }, true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useAppStore.setState(useAppStore.getInitialState(), true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('workspace policy editing', () => {
  it('preserves a branch draft through incoming updates and never silently removes a partial verification step', async () => {
    const update = vi.fn<AppState['updateWorkspace']>().mockResolvedValue(undefined);
    useAppStore.setState({ updateWorkspace: update });
    await open('policy');
    const branch = byTestId<HTMLInputElement>('guardrails-branch-input');
    await enter(branch, 'release');
    await act(async () => useAppStore.setState({ activeWorkspace: { ...workspace, name: 'Renamed elsewhere', mergeAuthority: 'either' } }));
    expect(branch.value).toBe('release');
    expect(element<HTMLInputElement>('#guardrails-workspace-name').value).toBe('Renamed elsewhere');
    expect(byTestId('guardrails-merge-authority').dataset.value).toBe('either');
    const command = element<HTMLInputElement>('[aria-label="Shell Command"]');
    await enter(command, '   ');
    expect(command.getAttribute('aria-invalid')).toBe('true');
    expect(byTestId('save-guardrails-button').disabled).toBe(true);
    await act(async () => { branch.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(update).not.toHaveBeenCalled();
    await enter(command, 'pnpm check');
    await click('save-guardrails-button');
    expect(update).toHaveBeenCalledWith({ defaultBranch: 'release', verifyCommands: [{ ...workspace.verifyCommands[0], command: 'pnpm check' }] });
  });

  it('requires a choice if another editor adds a check after the local user removes the last row', async () => {
    const update = vi.fn<AppState['updateWorkspace']>().mockResolvedValue(undefined);
    useAppStore.setState({ updateWorkspace: update });
    await open('policy');
    await enter(byTestId('guardrails-branch-input'), 'release');
    await act(async () => element<HTMLButtonElement>('[aria-label="Remove Unit tests"]').click());
    const added = { id: 'types', name: 'Types', command: 'pnpm typecheck' };
    await act(async () => useAppStore.setState({ activeWorkspace: { ...workspace, verifyCommands: [...workspace.verifyCommands, added] } }));
    expect(byTestId('save-guardrails-button').disabled).toBe(true);
    const restore = Array.from(host.querySelectorAll('button')).find((button) => button.textContent === 'Use saved steps');
    expect(restore).toBeDefined();
    await act(async () => restore!.click());
    expect(Array.from(host.querySelectorAll<HTMLInputElement>('[aria-label="Shell Command"]'), (input) => input.value)).toEqual(['pnpm test', 'pnpm typecheck']);
    await click('save-guardrails-button');
    expect(update).toHaveBeenCalledWith({ defaultBranch: 'release' });
  });
});

describe('draft navigation and recovery', () => {
  it('preserves the active pane draft on cancel, opens the requested row on discard, and never carries a new pane into a different workspace', async () => {
    const snapshot = vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockResolvedValue({
      workspace: other, panes: [], tasks: [], handoffs: [], alerts: [], patrols: [], recentPatrolRuns: [],
    });
    await open('squad');
    await click('edit-pane-Dev');
    await enter(byTestId('pane-form-name'), 'My draft');
    await click('edit-pane-Review');
    await click('confirm-dialog-cancel');
    expect(byTestId<HTMLInputElement>('pane-form-name').value).toBe('My draft');
    await click('edit-pane-Review');
    await click('confirm-dialog-confirm');
    expect(byTestId<HTMLInputElement>('pane-form-name').value).toBe('Review');
    await click('add-pane-button');
    await enter(byTestId('pane-form-name'), 'Alpha only');
    await act(async () => useAppStore.getState().selectWorkspace(other.id));
    expect(snapshot).not.toHaveBeenCalled();
    await click('confirm-dialog-confirm');
    expect(useAppStore.getState().activeWorkspace?.id).toBe(other.id);
    expect(host.querySelector('[data-testid="pane-editor-form"]')).toBeNull();
    await click('add-pane-button');
    expect(byTestId<HTMLInputElement>('pane-form-name').value).toBe('');
  });

  it('retains a failed workspace rename and guards switching to edit the next row', async () => {
    const rename = vi.fn<AppState['renameWorkspace']>().mockRejectedValue(new Error('Name is already in use'));
    useAppStore.setState({ renameWorkspace: rename });
    await open('workspaces');
    await click('workspace-rename-alpha');
    const input = byTestId<HTMLInputElement>('workspace-rename-input-alpha');
    await enter(input, 'New Alpha');
    await act(async () => element<HTMLButtonElement>('[aria-label="Save name"]').click());
    expect(element('[role="alert"]').textContent).toContain('Name is already in use');
    await click('workspace-rename-bravo');
    await click('confirm-dialog-cancel');
    expect(input.value).toBe('New Alpha');
    await click('workspace-rename-bravo');
    await click('confirm-dialog-confirm');
    expect(byTestId<HTMLInputElement>('workspace-rename-input-bravo').value).toBe('Bravo');
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it('keeps credentials scoped to their origin and retains the proposed endpoint and token after a failed connection', async () => {
    const connect = vi.fn<AppState['setDaemonTarget']>().mockRejectedValue(new Error('Token rejected'));
    useAppStore.setState({
      daemonUrl: 'https://alpha.example', authToken: 'alpha-only', setDaemonTarget: connect, wsStatus: 'connected',
      health: { ok: true, pid: 1, version: '1', uptimeSeconds: 5, platform: 'linux', nodeVersion: 'v24', sqliteDriver: 'better-sqlite3', ptyReady: true },
    });
    await open('daemon');
    const url = byTestId<HTMLInputElement>('daemon-url-input');
    const token = element<HTMLInputElement>('#daemon-target-token');
    await enter(url, 'https://ALPHA.example:443/');
    expect(byTestId('daemon-connect-button').disabled).toBe(true);
    await enter(url, 'ftp://beta.example');
    await click('daemon-connect-button');
    expect(connect).not.toHaveBeenCalled();
    expect(url.getAttribute('aria-invalid')).toBe('true');
    await enter(url, 'https://alpha.example/api');
    expect(token.value).toBe('alpha-only');
    await enter(url, 'https://beta.example');
    expect(token.value).toBe('');
    await enter(token, 'beta-only');
    await act(async () => {
      const submit = () => url.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      submit();
      submit();
    });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledWith('https://beta.example', 'beta-only');
    expect(element('#daemon-connect-error').textContent).toBe('Token rejected');
    expect(useAppStore.getState().daemonUrl).toBe('https://alpha.example');
    await click('settings-tab-general');
    await click('confirm-dialog-cancel');
    expect(url.value).toBe('https://beta.example');
    expect(token.value).toBe('beta-only');
    await click('settings-tab-general');
    await click('confirm-dialog-confirm');
    await click('settings-tab-daemon');
    expect(byTestId<HTMLInputElement>('daemon-url-input').value).toBe('https://alpha.example');
    expect(element<HTMLInputElement>('#daemon-target-token').value).toBe('alpha-only');
  });
});

it('distinguishes unavailable workspace data from first use and retains cached rows until retry succeeds', async () => {
  const retry = vi.fn<AppState['fetchWorkspaces']>().mockImplementation(async () => {
    useAppStore.setState({ workspaceListError: null, workspaces: [workspace] });
  });
  useAppStore.setState({ activeWorkspace: null, activeWorkspaceId: null, workspaces: [], loadingWorkspaces: false, workspaceListError: 'workspaceLoad.accessDenied', fetchWorkspaces: retry });
  await open('workspaces');
  expect(host.querySelector('[data-testid="workspaces-empty"]')).toBeNull();
  expect(element('[role="alert"]').textContent).toContain('token');
  await act(async () => useAppStore.setState({ workspaces: [other] }));
  expect(byTestId('workspace-row-bravo').textContent).toContain('Bravo');
  expect(element('[role="alert"]').textContent).toContain('last available results');
  // 重试键是 Notice 的 action，在播报区外
  const retryButton = Array.from(element('[role="alert"]').closest('[data-tone]')!.querySelectorAll('button')).find((button) => button.textContent === 'Retry');
  await act(async () => retryButton!.click());
  expect(retry).toHaveBeenCalledOnce();
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(byTestId('workspace-row-alpha').textContent).toContain('Alpha');
});
