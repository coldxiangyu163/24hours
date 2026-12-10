// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PatrolConfig, PatrolRun, PatrolRunResponse, WorkspaceConfig } from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { PatrolsView } from '../src/components/patrols/PatrolsView';
import { useAppStore } from '../src/store/appStore';

const timestamp = '2026-01-01T00:00:00Z';
const workspace: WorkspaceConfig = {
  id: 'patrol-workspace', name: 'Patrols', repoPath: '/tmp/patrols', defaultBranch: 'main',
  worktreeEnabled: false, maxReviewRounds: 2, draftWaitMs: 1000, stallTimeoutMs: 5000,
  verifyCommands: [], panes: [], patrols: [], autoStartPanes: false, createdAt: timestamp, updatedAt: timestamp,
};
const advisor: WorkspaceConfig['panes'][number] = {
  id: 'advisor', workspaceId: workspace.id, name: 'Advisor', role: 'advisor', adapterId: 'shell',
  permissionScope: 'workspace-write', persistent: true, autoRestart: false, order: 0,
};
const health: PatrolConfig = {
  workspaceId: workspace.id, id: 'health', name: 'Health', kind: 'http_poll', url: 'https://example.test/health',
  intervalSeconds: 300, dedupWindowSeconds: 60, enabled: true, wakePaneOnTrigger: false, createTaskOnTrigger: false,
};
const issues: PatrolConfig = { ...health, id: 'issues', name: 'Issues', kind: 'issue_poll', url: undefined };

function run(id: string, patrol: PatrolConfig, fields: Partial<PatrolRun> = {}): PatrolRun {
  return {
    id, patrolId: patrol.id, workspaceId: workspace.id, outcome: 'quiet', durationMs: 50,
    startedAt: timestamp, finishedAt: timestamp, ...fields,
  };
}

describe('patrol workflows', () => {
  const originalState = useAppStore.getState();
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    useAppStore.setState({
      activeWorkspace: workspace, activeWorkspaceId: workspace.id, locale: 'en', patrols: [],
      recentPatrolRuns: [], tasks: [], handoffs: [], toasts: [],
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useAppStore.setState(originalState, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function renderPage(patrols: PatrolConfig[] = [], recentPatrolRuns: PatrolRun[] = []) {
    useAppStore.setState({ patrols, recentPatrolRuns });
    act(() => root.render(createElement(PatrolsView)));
  }

  function button(id: string) {
    return host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
  }

  function input(id: string) {
    return host.querySelector<HTMLInputElement>(`#${id}`)!;
  }

  function fill(id: string, value: string) {
    const element = input(id);
    act(() => {
      Reflect.set(HTMLInputElement.prototype, 'value', value, element);
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function click(id: string) {
    return act(async () => { button(id).click(); });
  }

  /** 弹窗右上角的关闭键由 DialogHeader 渲染，按名称找 */
  function inspectorClose() {
    return host.querySelector<HTMLButtonElement>('[data-testid="patrol-output-modal"] [data-dialog-header] button[aria-label="Close"]')!;
  }

  function closeInspector() {
    return act(async () => { inspectorClose().click(); });
  }

  /** 运行记录的结果筛选是分段切换，按选项的 data-value 点 */
  function filterRuns(outcome: string) {
    return act(async () => {
      host.querySelector<HTMLButtonElement>(`[data-testid="patrol-runs-outcome-filter"] [data-value="${outcome}"]`)!.click();
    });
  }

  it('focuses invalid fields and preserves the new patrol draft through workspace updates and a failed save', async () => {
    const create = vi.spyOn(apiClient, 'createPatrol')
      .mockRejectedValueOnce(new Error('Connection interrupted'))
      .mockResolvedValue({ patrol: { ...health, name: 'Custom health' } });
    renderPage();
    await click('new-patrol-button');
    await click('patrol-preset-http-endpoint');
    fill('patrol-name-input', 'Custom health');
    act(() => useAppStore.setState({
      activeWorkspace: { ...workspace, panes: [advisor] },
    }));
    expect(input('patrol-name-input').value).toBe('Custom health');
    fill('patrol-url-input', 'https://example.test:bad/');
    await click('patrol-submit-button');
    expect(document.activeElement).toBe(input('patrol-url-input'));
    expect(input('patrol-url-input').getAttribute('aria-invalid')).toBe('true');
    fill('patrol-url-input', health.url!);
    for (const invalid of ['', '2', '5.5']) {
      fill('patrol-interval-input', invalid);
      await click('patrol-submit-button');
      expect(document.activeElement).toBe(input('patrol-interval-input'));
      expect(input('patrol-interval-input').value).toBe(invalid);
    }
    fill('patrol-interval-input', '15');
    await click('patrol-modal-advanced-toggle');
    fill('patrol-dedup-input', '-1');
    await click('patrol-modal-advanced-toggle');
    await click('patrol-submit-button');
    expect(document.activeElement).toBe(input('patrol-dedup-input'));
    expect(create).not.toHaveBeenCalled();
    fill('patrol-dedup-input', '0');
    await click('patrol-submit-button');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Connection interrupted');
    expect(input('patrol-name-input').value).toBe('Custom health');
    await click('patrol-submit-button');
    expect(create).toHaveBeenLastCalledWith(workspace.id, expect.objectContaining({
      name: 'Custom health', intervalSeconds: 15, dedupWindowSeconds: 0, url: health.url,
    }));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector('[data-testid="patrol-item-health"]')?.textContent).toContain('Custom health');
  });

  it('lets an imported issue poller return to checking local alerts by clearing its URL override', async () => {
    const update = vi.spyOn(apiClient, 'updatePatrol').mockResolvedValue({ patrol: issues });
    renderPage([{ ...issues, url: 'https://example.test/issues' }]);
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Edit Issues"]')!.click(); });
    expect(input('patrol-url-input').value).toBe('https://example.test/issues');
    fill('patrol-url-input', '');
    await click('patrol-submit-button');
    expect(update).toHaveBeenCalledWith(workspace.id, issues.id, expect.objectContaining({ url: null, command: null }));
    expect(host.querySelector('[data-testid="patrol-item-issues"]')?.textContent).not.toContain('https://example.test/issues');
  });

  it('keeps independent manual runs pending and leaves the newly inspected run in view', async () => {
    const first = Promise.withResolvers<PatrolRunResponse>();
    const second = Promise.withResolvers<PatrolRunResponse>();
    const runNow = vi.spyOn(apiClient, 'runPatrolNow').mockImplementation((_workspace, patrol) =>
      patrol === health.id ? first.promise : second.promise);
    renderPage([health, issues], [run('old', health)]);
    const opener = button('patrol-run-view-old');
    opener.focus();
    await click('patrol-run-view-old');
    // 打开后焦点进入弹窗本身（DialogHeader 的关闭键不接受 ref，没法指定为初始焦点）
    expect(document.activeElement).toBe(button('patrol-output-modal'));
    expect(inspectorClose()).not.toBeNull();
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(button('patrol-output-rerun'));
    await click('patrol-output-rerun');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(opener);
    await click('patrol-run-issues');
    expect(button('patrol-run-health').disabled).toBe(true);
    expect(button('patrol-run-issues').disabled).toBe(true);
    await click('patrol-run-health');
    expect(runNow).toHaveBeenCalledTimes(2);
    await act(async () => { second.resolve({ run: run('new-issues', issues, { outputSnippet: 'Second result' }) }); });
    expect(button('patrol-run-issues').disabled).toBe(false);
    expect(button('patrol-run-health').disabled).toBe(true);
    await click('patrol-run-view-new-issues');
    await act(async () => { first.resolve({ run: run('new-health', health, { outputSnippet: 'First result' }) }); });
    expect(host.querySelector('[data-testid="patrol-output-content"]')?.textContent).toBe('Second result');
    expect(button('patrol-run-health').disabled).toBe(false);
  });

  it('separates HTTP success, skipped checks, and real wake requests in the history and filters', async () => {
    useAppStore.setState({ activeWorkspace: { ...workspace, panes: [advisor] } });
    renderPage([{ ...health, targetPaneId: advisor.id }], [
      run('success', health, { exitCode: 200 }),
      run('busy', health, { outcome: 'skipped', error: 'Previous patrol tick is still in progress' }),
      run('changed', health, { outcome: 'triggered', exitCode: 204 }),
      run('error', health, { outcome: 'error', exitCode: 503, error: 'Service unavailable', triggeredHandoffId: 'wake' }),
      run('no-wake', health, { outcome: 'triggered', exitCode: 200 }),
    ]);
    const stats = host.querySelector('[data-testid="patrol-roi-strip"]')!;
    expect(stats.textContent).toContain('Agent Wake Requests1');
    expect(stats.textContent).toContain('1/4 ticks quiet');
    expect(host.querySelector('[data-testid="patrol-run-row-success"]')?.textContent).not.toContain('exit 200');
    await click('patrol-run-view-success');
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('HTTP 200');
    expect(button('patrol-output-copy').disabled).toBe(true);
    await closeInspector();
    await filterRuns('error');
    expect(host.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(host.querySelector('tbody')?.textContent).toContain('HTTP 503');
    expect(host.querySelector('tbody')?.textContent).toContain('Original wake target unavailable');
    expect(host.querySelector('[data-testid="patrol-run-pane-error"]')).toBeNull();
    await click('patrol-run-view-error');
    expect(host.querySelector('[data-testid="patrol-inspector-jump-pane"]')).toBeNull();
    await closeInspector();
    await filterRuns('skipped');
    expect(host.querySelectorAll('tbody tr')).toHaveLength(1);
    await click('patrol-run-view-busy');
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('Reason for skipping');
  });

  it('retains the enabled state after a failed toggle and keeps failed deletion available to retry', async () => {
    vi.spyOn(apiClient, 'updatePatrol')
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce({ patrol: { ...health, enabled: false } });
    const remove = vi.spyOn(apiClient, 'deletePatrol')
      .mockRejectedValueOnce(new Error('Delete denied'))
      .mockResolvedValueOnce({ deleted: true });
    renderPage([health, issues], [run('health-log', health), run('issues-log', issues)]);
    await click('patrol-toggle-health');
    expect(button('patrol-toggle-health').getAttribute('aria-checked')).toBe('true');
    expect(useAppStore.getState().toasts.some((toast) => toast.description === 'Offline')).toBe(true);
    await click('patrol-toggle-health');
    expect(button('patrol-toggle-health').getAttribute('aria-checked')).toBe('false');
    await click('patrol-delete-health');
    expect(host.querySelector('[role="alertdialog"]')?.textContent).toContain('permanently deletes its run history');
    await click('confirm-dialog-cancel');
    expect(remove).not.toHaveBeenCalled();
    await click('patrol-delete-health');
    await click('confirm-dialog-confirm');
    expect(host.querySelector('[role="alertdialog"]')?.textContent).toContain('Delete denied');
    expect(host.querySelector('[data-testid="patrol-run-row-health-log"]')).not.toBeNull();
    await click('confirm-dialog-confirm');
    expect(host.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull();
    expect(host.querySelector('[data-testid="patrol-run-row-health-log"]')).toBeNull();
    expect(host.querySelector('[data-testid="patrol-run-row-issues-log"]')).not.toBeNull();
    expect(document.activeElement).toBe(button('new-patrol-button'));
  });

  it('closes removed run details and ignores a late success after another client deletes its patrol', async () => {
    const pending = Promise.withResolvers<PatrolRunResponse>();
    vi.spyOn(apiClient, 'runPatrolNow').mockReturnValue(pending.promise);
    renderPage([health], [run('health-log', health)]);
    await click('patrol-run-health');
    await click('patrol-run-view-health-log');
    await act(async () => {
      useAppStore.getState().handleWsEvent({
        type: 'patrol:updated', workspaceId: workspace.id, patrolId: health.id, action: 'deleted', ts: timestamp,
      });
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(button('new-patrol-button'));
    const toasts = useAppStore.getState().toasts;
    await act(async () => { pending.resolve({ run: run('late-result', health) }); });
    expect(host.querySelector('tbody')).toBeNull();
    expect(useAppStore.getState().toasts).toEqual(toasts);
  });

  it('allows deletion during a manual run without reporting the canceled run as a failure', async () => {
    const pending = Promise.withResolvers<PatrolRunResponse>();
    vi.spyOn(apiClient, 'runPatrolNow').mockReturnValue(pending.promise);
    vi.spyOn(apiClient, 'deletePatrol').mockResolvedValue({ deleted: true });
    renderPage([health]);
    await click('patrol-run-health');
    await click('patrol-delete-health');
    await click('confirm-dialog-confirm');
    expect(host.querySelector('[data-testid="patrol-item-health"]')).toBeNull();
    const toasts = useAppStore.getState().toasts;
    await act(async () => { pending.reject(new Error('Patrol was deleted')); });
    expect(useAppStore.getState().toasts).toEqual(toasts);
  });
});
