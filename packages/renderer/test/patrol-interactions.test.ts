// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_ROUTES,
  type DaemonHealth,
  type PatrolConfig,
  type PatrolDryRunResponse,
  type PatrolRun,
  type PatrolRunResponse,
  type WorkspaceConfig,
  type WorkspaceSnapshotResponse,
} from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { PatrolsView } from '../src/components/patrols/PatrolsView';
import { translate } from '../src/i18n';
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

const legacyDaemonHealth: DaemonHealth = {
  ok: true, version: '0.1.1', pid: 1, uptimeSeconds: 60, platform: 'linux', nodeVersion: 'v24.0.0',
  sqliteDriver: 'node:sqlite', ptyReady: true, workspaceCount: 1, activePaneCount: 0, startedAt: timestamp,
};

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

  /** 下拉选择（Select）：点开触发键，再点弹层里 data-value 对应的选项 */
  async function choose(id: string, value: string) {
    const trigger = input(id);
    await act(async () => { trigger.click(); });
    const option = document.getElementById(trigger.getAttribute('aria-controls') ?? '')
      ?.querySelector<HTMLElement>(`[role="option"][data-value="${value}"]`);
    if (!option) throw new Error(`Missing option ${value}`);
    await act(async () => { option.click(); });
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

  it('saves a trigger mode change and treats changing only the mode as an unsaved edit', async () => {
    const edited = { ...issues, diffMode: 'new_lines' as const };
    const update = vi.spyOn(apiClient, 'updatePatrol').mockResolvedValue({ patrol: edited });
    renderPage([issues]);
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Edit Issues"]')!.click(); });
    const mode = input('patrol-diff-mode-select');
    expect(mode.getAttribute('data-value')).toBe('snapshot');
    await choose('patrol-diff-mode-select', 'new_lines');
    await click('patrol-cancel-button');
    expect(button('confirm-dialog-cancel').textContent).toBe(translate('en', 'patrols.modal.discardDialog.keepEditing'));
    await click('confirm-dialog-cancel');
    expect(mode.getAttribute('data-value')).toBe('new_lines');
    await click('patrol-submit-button');
    expect(update).toHaveBeenCalledWith(workspace.id, issues.id, expect.objectContaining({ diffMode: 'new_lines' }));
    expect(host.querySelector('[data-testid="patrol-item-issues"]')?.textContent)
      .toContain(translate('en', 'patrols.card.newLinesOnly'));
  });

  it('keeps independent manual runs pending and leaves the newly inspected run in view', async () => {
    const first = Promise.withResolvers<PatrolRunResponse>();
    const second = Promise.withResolvers<PatrolRunResponse>();
    const runNow = vi.spyOn(apiClient, 'runPatrolNow').mockImplementation((_workspace, patrol) =>
      patrol === health.id ? first.promise : second.promise);
    renderPage([health, issues], [run('old', health)]);
    await click('patrol-runs-show-heartbeats');
    const opener = button('patrol-run-view-old');
    opener.focus();
    await click('patrol-run-view-old');
    // 打开后焦点落在右上角的关闭键
    expect(inspectorClose()).not.toBeNull();
    expect(document.activeElement).toBe(inspectorClose());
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
    const checkedAt = new Date().toISOString();
    renderPage([{ ...health, targetPaneId: advisor.id }], [
      run('success', health, { exitCode: 200 }),
      run('busy', health, { outcome: 'skipped', error: 'Previous patrol tick is still in progress' }),
      run('changed', health, { outcome: 'triggered', exitCode: 204 }),
      run('error', health, { outcome: 'error', exitCode: 503, error: 'Service unavailable', triggeredHandoffId: 'wake' }),
      run('no-wake', health, { outcome: 'triggered', exitCode: 200 }),
    ].map((entry) => ({ ...entry, startedAt: checkedAt, finishedAt: checkedAt })));
    expect(button('patrol-stat-wakes').textContent).toBe('1');
    expect(button('patrol-stat-triggered').textContent).toBe('2');
    expect(button('patrol-quiet-rate-value').textContent).toBe('25%');
    expect(host.querySelectorAll('tbody tr')).toHaveLength(3);
    expect(host.querySelector('[data-testid="patrol-run-row-success"]')).toBeNull();
    expect(host.querySelector('[data-testid="patrol-run-row-busy"]')).toBeNull();
    await click('patrol-runs-show-heartbeats');
    expect(host.querySelectorAll('tbody tr')).toHaveLength(5);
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
    await click('patrol-runs-show-heartbeats');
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
    await click('patrol-runs-show-heartbeats');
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

  it.each(['en', 'zh-CN'] as const)('shows server metrics, action labels, and the test run preview (%s)', async (locale) => {
    const pending = Promise.withResolvers<PatrolDryRunResponse>();
    const previewRequest = vi.spyOn(apiClient, 'previewPatrolRun')
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error('Network interrupted'));
    const execute = vi.spyOn(apiClient, 'runPatrolNow');
    const patrolStats24h = {
      totalRuns: 120, triggeredRuns: 8, wakeCount: 3, errorRuns: 2, quietRuns: 109, skippedRuns: 1,
      quietRatePct: 91.6, windowHours: 24 as const, generatedAt: timestamp,
    };
    useAppStore.setState({ locale, activeWorkspace: { ...workspace, panes: [advisor] }, patrolStats24h });
    renderPage([
      { ...health, wakePaneOnTrigger: true, createTaskOnTrigger: true, lastTriggeredAt: timestamp },
      issues,
      { ...issues, id: 'disabled', enabled: false },
      { ...issues, id: 'fourth' },
    ]);
    const card = host.querySelector('[data-testid="patrol-item-health"]')!;
    expect(card.textContent).toContain(translate(locale, 'patrols.card.createsTask'));
    expect(card.textContent).toContain(translate(locale, 'patrols.card.wakesPane', { name: advisor.name }));
    expect(card.querySelector('time')?.getAttribute('datetime')).toBe(timestamp);
    expect(host.querySelector('[data-testid="patrol-item-issues"]')?.textContent)
      .toContain(translate(locale, 'patrols.card.alertOnly'));
    expect(button('patrols-grid').className).toContain('@[25rem]:grid-cols-2');
    expect(button('patrols-grid').className).not.toContain('grid-cols-3');
    expect(button('patrol-stat-triggered').textContent).toBe('8');
    expect(button('patrol-stat-errors').textContent).toBe('2');
    expect(button('patrol-stat-wakes').textContent).toBe('3');
    expect(button('patrol-stat-enabled').textContent).toBe('3');
    expect(button('patrol-quiet-rate-value').textContent).toBe('91.6%');

    const opener = button('patrol-preview-health');
    opener.focus();
    await click('patrol-preview-health');
    expect(document.activeElement).toBe(button('patrol-preview-close'));
    expect(host.querySelector('[role="dialog"]')?.getAttribute('aria-busy')).toBe('true');
    expect(previewRequest).toHaveBeenCalledWith(workspace.id, health.id);
    await act(async () => pending.resolve({ preview: {
      wouldTrigger: true, outcome: 'triggered', reason: 'changed_output', checkedAt: timestamp,
      outputSnippet: 'Status changed', durationMs: 42, exitCode: 200,
    } }));
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain(translate(locale, 'patrols.preview.wouldTrigger'));
    expect(button('patrol-preview-output').textContent).toBe('Status changed');
    expect(execute).not.toHaveBeenCalled();
    expect(useAppStore.getState().recentPatrolRuns).toEqual([]);
    expect(useAppStore.getState().patrolStats24h).toBe(patrolStats24h);

    await click('patrol-preview-close');
    expect(document.activeElement).toBe(opener);
    await click('patrol-preview-health');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Network interrupted');
  });

  it.each(['en', 'zh-CN'] as const)('disables test runs on an older daemon (%s)', async (locale) => {
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ run: run('legacy-run', health) }));
    useAppStore.setState({ locale, health: legacyDaemonHealth, patrolStats24h: undefined });
    renderPage([health]);

    const preview = button('patrol-preview-health');
    expect(preview.disabled).toBe(true);
    expect(host.querySelector(`#${preview.getAttribute('aria-describedby')}`)?.textContent)
      .toBe(translate(locale, 'patrols.preview.unavailable'));
    await click('patrol-preview-health');
    expect(request).not.toHaveBeenCalled();
    expect(button('patrol-run-health').disabled).toBe(false);
  });

  it('previews through the health capability and rejects incompatible response bodies', async () => {
    const result: PatrolDryRunResponse['preview'] = {
      wouldTrigger: false, outcome: 'quiet', reason: 'empty_output', checkedAt: timestamp, durationMs: 8, exitCode: 200,
    };
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ preview: result }))
      .mockResolvedValueOnce(Response.json({ run: run('legacy-run', health) }))
      .mockResolvedValueOnce(Response.json({ preview: { ...result, reason: 'unknown' } }));
    useAppStore.setState({ health: { ...legacyDaemonHealth, capabilities: { patrolDryRun: true } }, patrolStats24h: undefined });
    renderPage([health]);
    await click('patrol-preview-health');
    const [url, init] = request.mock.calls[0]!;
    expect(String(url)).toBe(`${apiClient.getBaseUrl()}${API_ROUTES.patrolRun(workspace.id, health.id)}`);
    expect(init).toMatchObject({ method: 'POST', body: JSON.stringify({ dryRun: true }) });
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain(translate('en', 'patrols.preview.emptyOutput'));

    for (const requestCount of [2, 3]) {
      await click('patrol-preview-close');
      await click('patrol-preview-health');
      expect(request).toHaveBeenCalledTimes(requestCount);
      expect(host.querySelector('[role="alert"]')?.textContent).toContain('Invalid patrol preview response.');
    }
  });

  it('keeps live 24h counts and older alerts consistent with the workspace snapshot', async () => {
    const trigger = run('older-trigger', health, { outcome: 'triggered', startedAt: '2025-12-31T23:50:00Z' });
    const heartbeats = Array.from({ length: 50 }, (_, i) => run(`heartbeat-${i}`, health));
    const stats = {
      totalRuns: 240, triggeredRuns: 7, wakeCount: 4, errorRuns: 2, quietRuns: 231, skippedRuns: 0,
      quietRatePct: 96.3, windowHours: 24 as const, generatedAt: timestamp,
    };
    useAppStore.setState({ patrolStats24h: stats });
    renderPage([health], [...heartbeats, trigger]);
    const check = run('new-trigger', health, {
      outcome: 'triggered', startedAt: '2026-01-01T00:01:00Z', finishedAt: '2026-01-01T00:01:01Z',
    });
    const nextStats = { ...stats, totalRuns: 241, triggeredRuns: 8, quietRatePct: 95.9, generatedAt: check.finishedAt };
    const refresh = Promise.withResolvers<WorkspaceSnapshotResponse>();
    vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockReturnValueOnce(refresh.promise);
    const refreshing = useAppStore.getState().refreshActiveWorkspace();
    await act(async () => useAppStore.getState().handleWsEvent({
      type: 'patrol:run', workspaceId: workspace.id, run: check, patrolStats24h: nextStats,
      ts: check.finishedAt,
    }));
    expect(button('patrol-stat-triggered').textContent).toBe('8');
    expect(button('patrol-run-row-older-trigger')).not.toBeNull();
    expect(host.querySelector('[data-testid="patrol-item-health"] time')?.getAttribute('datetime')).toBe(check.finishedAt);

    await act(async () => {
      refresh.resolve({
        workspace: { ...workspace, patrols: [health] },
        patrols: [health],
        recentPatrolRuns: [...heartbeats, trigger],
        patrolStats24h: stats,
        panes: [], tasks: [], handoffs: [], alerts: [],
      });
      await refreshing;
    });
    expect(button('patrol-stat-triggered').textContent).toBe('8');
    expect(button('patrol-run-row-new-trigger')).not.toBeNull();
  });
});
