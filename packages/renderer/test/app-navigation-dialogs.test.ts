// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeliveryOverview, DeliveryRecords, PlanReceipt, PlanEvidence, PlanStepPreview, PaneConfig, PaneRuntimeState, Task, WorkspaceConfig } from '@24hours/shared';
import { App } from '../src/App';
import { apiClient } from '../src/api/client';
import { wsClient } from '../src/api/ws';
import { useAppStore } from '../src/store/appStore';
import { clearWindowDrafts, draftGeneration, draftKey, readWindowDraft, writeWindowDraft } from '../src/store/windowDrafts';

vi.hoisted(() => {
  // xterm probes for canvas color parsing when App imports its terminal components.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

function press(target: EventTarget, key: string, modifiers: KeyboardEventInit = {}) {
  act(() => target.dispatchEvent(new KeyboardEvent('keydown', {
    key, bubbles: true, cancelable: true, ...modifiers,
  })));
}

describe('app navigation dialogs on mobile', () => {
  let root: Root;
  let host: HTMLDivElement;
  const hadScrollIntoView = Boolean(Element.prototype.scrollIntoView);

  function item(id: string) {
    const node = host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    if (!node) throw new Error(`Missing ${id}`);
    return node;
  }

  function dialogs() {
    return [...host.querySelectorAll('[role="dialog"][aria-modal="true"]')];
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    if (!hadScrollIntoView) Element.prototype.scrollIntoView = vi.fn();
    vi.spyOn(wsClient, 'connect').mockImplementation(() => {});
    useAppStore.setState({
      locale: 'en',
      activeView: 'panes',
      activeWorkspace: null,
      activeWorkspaceId: null,
      workspaces: [],
      loadingWorkspaces: true,
      fetchHealth: vi.fn().mockResolvedValue(undefined),
      fetchAdapters: vi.fn().mockResolvedValue(undefined),
      fetchWorkspaces: vi.fn().mockResolvedValue(undefined),
    });
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    act(() => root.render(createElement(App)));
  });

  afterEach(() => {
    act(() => root.unmount());
    clearWindowDrafts();
    host.remove();
    useAppStore.setState(useAppStore.getInitialState(), true);
    if (!hadScrollIntoView) Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps the creation form hidden after a failed first load and opens it after a successful empty retry', async () => {
    vi.spyOn(apiClient, 'listWorkspaces').mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce({ workspaces: [], summaries: {} });
    await act(async () => {
      useAppStore.setState({ fetchWorkspaces: useAppStore.getInitialState().fetchWorkspaces });
    });
    expect(host.querySelector('main [role="alert"]')?.textContent).toContain('Couldn’t load workspaces');
    expect(host.querySelector('[data-testid="workspace-repo-input"]')).toBeNull();
    const retry = [...host.querySelectorAll('main button')].find((button) => button.textContent === 'Retry') as HTMLButtonElement;
    await act(async () => retry.click());
    expect(item('workspace-repo-input')).toBeTruthy();
    expect(host.querySelector('main [role="alert"]')).toBeNull();
  });

  it('replaces the drawer with the focused command palette on Ctrl+K and wraps Tab inside it', async () => {
    act(() => item('mobile-nav-toggle').click());
    expect(dialogs()).toEqual([item('sidebar-rail')]);
    expect(document.activeElement).toBe(item('mobile-nav-close'));

    press(document.activeElement!, 'k', { ctrlKey: true });
    const palette = item('command-palette');
    const input = item('command-palette-input');
    expect(dialogs()).toEqual([palette]);
    expect(host.querySelector('[data-testid="mobile-nav-backdrop"]')).toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(input));

    press(input, 'Tab', { shiftKey: true });
    expect(palette.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(input);
    press(input, 'Tab');
    expect(document.activeElement).toBe(input);

    // With a query entered, Shift+Tab/Tab wraps between the combobox input and clear button (never focusing listbox options)
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, 'settings');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    press(input, 'Tab', { shiftKey: true });
    expect(palette.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(input);
    expect((document.activeElement as HTMLElement).getAttribute('role')).not.toBe('option');
    press(document.activeElement!, 'Tab');
    expect(document.activeElement).toBe(input);

    press(input, 'Escape');
    expect(dialogs()).toEqual([]);
    expect(host.querySelector('[data-testid="mobile-nav-backdrop"]')).toBeNull();
  });

  it.each(['linux', 'darwin', 'win32'] as const)('opens the inbox on demand in place of navigation on %s', async platform => {
    const time = '2026-01-01T00:00:00.000Z';
    const workspaces = ['Alpha', 'Beta'].map((name): WorkspaceConfig => ({
      id: name, name, repoPath: '/repo/' + name, defaultBranch: 'main', worktreeEnabled: true,
      maxReviewRounds: 2, draftWaitMs: 15_000, stallTimeoutMs: 600_000, verifyCommands: [],
      autoStartPanes: false, panes: [], patrols: [], createdAt: time, updatedAt: time,
    }));
    const read = vi.spyOn(apiClient, 'workspacesAttention').mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
      workspaces: [
        { id: 'Alpha', name: 'Alpha', items: [{ kind: 'merge_ready', title: 'Release', taskId: 'a', seq: 1, updatedAt: time }] },
        { id: 'Beta', name: 'Beta', items: [
          { kind: 'requirement', reason: 'open', title: 'Release', taskId: 'b', seq: 1, updatedAt: time },
          { kind: 'blocked', paneId: 'p', name: 'Agent' },
        ] },
      ],
    });
    const navigate = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('twentyFourHours', { platform });
    act(() => useAppStore.setState({ loadingWorkspaces: false, workspaces, handleNotificationTarget: navigate }));
    act(() => item('mobile-nav-toggle').click());
    expect(read).not.toHaveBeenCalled();
    await act(async () => {
      item('workspace-inbox-trigger').click();
      await import('../src/components/layout/WorkspaceInbox');
    });
    const inbox = item('workspace-inbox');
    expect(dialogs()).toEqual([inbox]);
    expect(inbox.textContent).toContain('Couldn’t load pending items');
    expect(inbox.textContent).not.toContain('Nothing needs attention right now.');
    const retry = [...inbox.querySelectorAll('button')].find(button => button.textContent === 'Retry')!;
    await act(async () => retry.click());
    const search = inbox.querySelector('input')!;
    const rows = () => [...inbox.querySelectorAll('li button')];
    expect(rows().map(row => row.textContent)).toMatchObject([expect.stringContaining('Agent'),
      expect.stringContaining('Beta'), expect.stringContaining('Alpha')]);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(search, 'beta #1');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(rows()).toHaveLength(1);
    press(search, 'Enter', { isComposing: true });
    expect(navigate).not.toHaveBeenCalled();
    press(search, 'ArrowDown');
    expect(document.activeElement).toBe(rows()[0]);
    press(document.activeElement!, 'ArrowUp');
    expect(document.activeElement).toBe(search);
    press(search, 'Enter');
    expect(navigate).toHaveBeenCalledWith({ workspaceId: 'Beta', taskId: 'b', attentionKind: 'requirement' });
    expect(dialogs()).toEqual([]);
    expect(read.mock.calls.at(-1)![0].aborted).toBe(true);
  });

  const workspace = (id: string): WorkspaceConfig => ({
    id, name: id, repoPath: '/' + id, defaultBranch: 'main', worktreeEnabled: true, autoStartPanes: false,
    maxReviewRounds: 2, draftWaitMs: 1000, stallTimeoutMs: 60000, verifyCommands: [], panes: [], patrols: [],
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  });
  const response = (id: string, hours: 24 | 168): DeliveryOverview => ({
    workspaceId: id, observedAt: '2026-01-01T00:00:00Z', sinceHours: hours,
    resources: { workspaceId: id, observedAt: '2026-01-01T00:00:00Z', skills: [], members: [], recommended: {} },
    memory: { workspaceId: id, targetBranch: 'main', notes: [] }, recentFailures: [], patrolSignals: [],
    plans: [], plansTruncated: false, orders: [], ordersTruncated: false,
    digest: {
      mergedCount: 1, mergedTasks: [{ id: 'merged', title: 'Result for ' + id, mergedAt: '2026-01-01T00:00:00Z' }],
      reviews: { approvedCount: 0, escalatedCount: 0, reworkRounds: 0, affectedTaskCount: 0, changesRequestedCount: 0, reviewFeedbackHandoffCount: 0 },
      patrols: { totalRuns: 0, quietRuns: 0, dedupedRuns: 0, skippedRuns: 0, zeroTokenSkippedRuns: 0, wakeCount: 0, quietRatePct: null },
    },
  });

  it('inspects an older plan by ID and recovers a lost confirmation without resending', async () => {
    const ws = workspace('Beta');
    const sha = 'a'.repeat(40);
    const plan: PlanReceipt = {
      schema: '24hours.plan-receipt.v1', externalId: 'old.plan', workspaceId: ws.id, status: 'ready',
      goal: 'Release notes', targetBranch: 'main', baseSha: sha, expectedBaseSha: sha, paused: false,
      autoAdvanceOnMerge: false, nextStepId: 'release.notes', blockers: [], steps: [{
        externalId: 'release.notes', goal: 'Document the change', status: 'eligible', dependsOn: [],
        developerPaneId: 'dev', reviewerPaneIds: ['review'], allowedPaths: ['README.md'],
        acceptance: [{ id: 'docs', checkId: 'check', description: 'Verify the published example' }],
      }],
    };
    vi.spyOn(apiClient, 'workspacesAttention').mockResolvedValue({ workspaces: [{ id: ws.id, name: ws.name, items: [
      { kind: 'order', externalId: 'format.fix', status: 'blocked', next: 'resolve_blocker',
        taskId: 'old', title: 'Fix formatting', updatedAt: ws.updatedAt, blockers: ['ORDER_BASE_CHANGED'] },
      { kind: 'plan', externalId: plan.externalId, status: 'ready', nextStepId: plan.nextStepId, title: plan.goal, blockers: [] },
    ] }] });
    const overview = vi.spyOn(apiClient, 'getDelivery').mockResolvedValue(response(ws.id, 24));
    const manage = vi.spyOn(apiClient, 'managePlan');
    const get = vi.spyOn(apiClient, 'getPlan').mockResolvedValue(plan);
    const preview: PlanStepPreview = {
      workspaceId: ws.id, targetBranch: 'main', stage: 'preview', planId: plan.externalId, controlVersion: 0,
      document: { schema: '24hours.order.v1', externalId: plan.nextStepId!, executor: '24hours',
        goal: 'Document the change', baseSha: sha, allowedPaths: ['README.md'], developerPaneId: 'dev',
        reviewerPaneIds: ['review'], acceptance: plan.steps[0]!.acceptance },
      stamp: 'b'.repeat(64), participants: [
        { id: 'dev', name: 'Lin', role: 'dev', adapterId: 'pi' },
        { id: 'review', name: 'Mira', role: 'review', adapterId: 'pi' },
      ], checks: [{ id: 'check', name: 'Examples', optional: false }], waiting: false,
    };
    const inspect = vi.spyOn(apiClient, 'getNextPlanStep')
      .mockResolvedValueOnce({ ...preview, planId: 'wrong.plan' }).mockResolvedValue(preview);
    act(() => useAppStore.setState({ workspaces: [workspace('Alpha'), ws], activeWorkspace: ws, activeWorkspaceId: ws.id,
      loadingWorkspaces: false, tasks: [], panes: [], handoffs: [] }));
    act(() => item('mobile-nav-toggle').click());
    await act(async () => { item('workspace-inbox-trigger').click(); await import('../src/components/layout/WorkspaceInbox'); });
    const inbox = item('workspace-inbox');
    const search = inbox.querySelector('input')!;
    function filter(text: string) {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, text);
        search.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(inbox.querySelectorAll('li')).toHaveLength(1);
    }
    filter('format.fix');
    expect(inbox.querySelector('li')!.textContent).toContain('Fix formatting');
    filter('release.notes');
    await act(async () => {
      inbox.querySelector<HTMLButtonElement>('li button')!.click();
      await import('../src/components/delivery/DeliveryHome');
    });
    expect(get).toHaveBeenCalledWith(ws.id, plan.externalId, expect.any(AbortSignal));
    expect(overview).not.toHaveBeenCalled();
    expect(item('inbox-plan').textContent).toContain('Document the change');
    await act(async () => item('plan-advance').click());
    expect((item('plan-advance-confirm') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => item('plan-preview-retry').click());
    expect(inspect).toHaveBeenCalledTimes(2);
    expect((item('plan-advance-confirm') as HTMLButtonElement).disabled).toBe(false);
    for (const text of ['Lin', 'Mira', 'README.md', 'Verify the published example', sha]) {
      expect(item('plan-step-confirmation').textContent).toContain(text);
    }
    await act(async () => item('back-to-inbox').click());
    expect(item('workspace-inbox').querySelector('input')!.value).toBe('release.notes');
    expect(document.activeElement).toBe(item('workspace-inbox').querySelector('li button'));
    await act(async () => (document.activeElement as HTMLElement).click());
    expect(item('plan-advance')).toBeTruthy();
    expect(host.querySelector('[data-testid="plan-advance-confirm"]')).toBeNull();
    expect(manage).not.toHaveBeenCalled();
    const advanced: PlanReceipt = { ...plan, status: 'working', nextStepId: undefined, activeStepId: plan.nextStepId,
      steps: [{ ...plan.steps[0]!, taskId: 'new-task', status: 'waiting', baseSha: sha }] };
    manage.mockRejectedValueOnce(new Error('Lost confirmation'));
    await act(async () => item('plan-advance').click());
    get.mockResolvedValue(advanced);
    await act(async () => item('plan-advance-confirm').click());
    expect(manage).toHaveBeenCalledExactlyOnceWith(ws.id, plan.externalId, {
      action: 'advance', baseSha: sha, stepId: plan.nextStepId, expectedControlVersion: 0, previewStamp: preview.stamp,
    });
    expect(item('plan-recovered')).toBeTruthy();
    expect(host.querySelector('[data-testid="plan-advance-confirm"]')).toBeNull();
  });

  it('shows a capture only for the requested plan and keeps its export read-only', async () => {
    const ws = workspace('Release');
    const sha = 'b'.repeat(40);
    const id = 'release.docs';
    const overview = response(ws.id, 24);
    overview.plans.push({ externalId: id, goal: 'Update the example', expectedBaseSha: sha, completed: 0, total: 1,
      autoAdvanceOnMerge: false, paused: false, status: 'ready', nextStepId: 'update', blockers: [] });
    const bundle: PlanEvidence = { schema: '24hours.plan-evidence.v1', orders: [], observedAt: ws.updatedAt,
      target: { checkedOutBranch: 'main', sha, dirty: false },
      plan: { schema: '24hours.plan-receipt.v1', externalId: id, goal: 'Update the example', targetBranch: 'main',
        workspaceId: ws.id, baseSha: sha, expectedBaseSha: sha, paused: false, controlVersion: 0,
        autoAdvanceOnMerge: false, status: 'ready', blockers: [], nextStepId: 'update', steps: [{
          externalId: 'update', status: 'eligible', goal: 'Update the example', developerPaneId: 'dev',
          reviewerPaneIds: ['review'], dependsOn: [], allowedPaths: ['README.md'],
          acceptance: [{ id: 'c', checkId: 'test', description: 'Check the example' }],
        }] } };
    vi.spyOn(apiClient, 'getDelivery').mockResolvedValue(overview);
    vi.spyOn(apiClient, 'getPlan').mockResolvedValue(bundle.plan);
    const write = vi.spyOn(apiClient, 'managePlan');
    const read = vi.spyOn(apiClient, 'getPlanEvidence')
      .mockResolvedValueOnce({ ...bundle, plan: { ...bundle.plan, workspaceId: 'Other' } })
      .mockResolvedValue(bundle);
    await act(async () => {
      useAppStore.setState({ workspaces: [ws], activeWorkspace: ws, activeWorkspaceId: ws.id, activeView: 'delivery',
        loadingWorkspaces: false, tasks: [], panes: [], handoffs: [] });
      await import('../src/components/delivery/DeliveryHome');
    });
    await act(async () => item('delivery-plan-' + id).click());
    await act(async () => item('plan-evidence-' + id).click());
    const dialog = document.querySelector<HTMLElement>('[data-testid="plan-evidence-dialog"]')!;
    expect(dialog.querySelector('[role=alert]')).toBeTruthy();
    expect(dialog.querySelector('[data-testid=copy-plan-json]')).toBeNull();
    await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid=evidence-refresh]')!.click());
    expect(read).toHaveBeenCalledTimes(2);
    expect(dialog.textContent).toContain('0 of 1 steps verified and merged');
    expect(dialog.querySelector('[data-testid=plan-result-sha]')).toBeNull();
    expect(dialog.querySelector('[data-testid=copy-plan-summary]')).toBeTruthy();
    expect(write).not.toHaveBeenCalled();
    press(dialog, 'Escape');
    expect(document.body.contains(dialog)).toBe(false);
  });

  it('recovers an offline plan change from its exact input after reloading without replaying the request', async () => {
    const ws = workspace('Beta');
    const active = 'work.step';
    const sha = 'b'.repeat(40);
    const plan: PlanReceipt = {
      schema: '24hours.plan-receipt.v1', externalId: 'work.plan', workspaceId: ws.id, status: 'working',
      goal: 'Publish release notes', targetBranch: 'main', expectedBaseSha: sha, baseSha: sha, activeStepId: active,
      autoAdvanceOnMerge: false, paused: false, blockers: [], steps: [{
        externalId: active, developerPaneId: 'dev', reviewerPaneIds: ['review'], status: 'received', taskId: 'task',
        baseSha: sha, dependsOn: [], goal: 'Draft the release', allowedPaths: ['README.md'],
        acceptance: [{ id: 'docs', description: 'Check the document', checkId: 'check' }],
      }],
    };
    vi.spyOn(apiClient, 'getDelivery').mockResolvedValue(response(ws.id, 24));
    const read = vi.spyOn(apiClient, 'getPlan').mockRejectedValueOnce(new Error('Offline')).mockResolvedValue(plan);
    const write = vi.spyOn(apiClient, 'managePlan');
    const scope = draftKey(useAppStore.getState(), 'plan-check', ws.id);
    const key = scope + '/' + plan.externalId;
    const observed = { stepId: active, baseSha: sha };
    await act(async () => {
      writeWindowDraft(key, observed, draftGeneration());
      useAppStore.setState({ workspaces: [ws], activeWorkspace: ws, activeWorkspaceId: ws.id,
        loadingWorkspaces: false, tasks: [], panes: [], handoffs: [], activeView: 'delivery' });
      await import('../src/components/delivery/DeliveryHome');
    });
    await act(async () => item('delivery-check-plan-work.plan').click());
    expect(readWindowDraft(key)).toEqual(observed);
    expect(item('plan-recheck')).toBeTruthy();
    await act(async () => item('plan-recheck').click());
    expect(read).toHaveBeenCalledTimes(2);
    expect(item('plan-recovered')).toBeTruthy();
    expect(readWindowDraft(key)).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it('opens delivery from mobile navigation and drops late responses from the previous workspace', async () => {
    const first = workspace('Alpha'), second = workspace('Beta');
    let release!: (overview: DeliveryOverview) => void;
    const read = vi.spyOn(apiClient, 'getDelivery').mockImplementation((id, hours) => id === first.id
      ? new Promise(resolve => { release = resolve; }) : Promise.resolve(response(id, hours)));
    await act(async () => {
      useAppStore.setState({ workspaces: [first, second], activeWorkspace: first, activeWorkspaceId: first.id,
        loadingWorkspaces: false, tasks: [], panes: [], handoffs: [] });
    });
    act(() => item('mobile-nav-toggle').click());
    act(() => item('nav-delivery').click());
    await act(async () => { await import('../src/components/delivery/DeliveryHome'); });
    expect(useAppStore.getState().activeView).toBe('delivery');
    expect(item('nav-delivery').getAttribute('aria-current')).toBe('page');
    expect(item('delivery-home')).toBeTruthy();
    const signal = read.mock.calls[0]![2]!;
    await act(async () => useAppStore.setState({ activeWorkspace: second, activeWorkspaceId: second.id }));
    expect(signal.aborted).toBe(true);
    await act(async () => release(response(first.id, 24)));
    expect(item('delivery-home').textContent).toContain('Result for Beta');
    expect(item('delivery-home').textContent).not.toContain('Result for Alpha');
    await act(async () => item('delivery-hours-168').click());
    expect(read).toHaveBeenLastCalledWith(second.id, 168, expect.anything());
    read.mockResolvedValueOnce(response(first.id, 168));
    await act(async () => item('delivery-refresh').click());
    expect(item('delivery-home').querySelector('[role="alert"]')).toBeTruthy();
    expect(item('delivery-home').textContent).not.toContain('Result for Alpha');
  });

  it('keeps a late search out of the active record list and returns focus to the overview', async () => {
    const ws = workspace('Studio');
    const home = vi.spyOn(apiClient, 'getDelivery').mockResolvedValue(response(ws.id, 24));
    const itemPage: DeliveryRecords = { workspaceId: ws.id, kind: 'plans', query: '', items: [{
      externalId: 'old-plan', goal: 'Older goal', status: 'working', expectedBaseSha: 'c'.repeat(40),
      autoAdvanceOnMerge: false, paused: false, completed: 1, total: 3, blockers: [],
    }], next: 'old-plan' };
    let finish!: (data: DeliveryRecords) => void;
    const read = vi.spyOn(apiClient, 'getDeliveryRecords')
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(itemPage)
      .mockResolvedValueOnce({ ...itemPage, workspaceId: 'unrelated', before: 'old-plan', next: undefined });
    await act(async () => {
      useAppStore.setState({ workspaces: [ws], activeWorkspace: ws, activeWorkspaceId: ws.id,
        loadingWorkspaces: false, tasks: [], panes: [], handoffs: [], activeView: 'delivery' });
      await import('../src/components/delivery/DeliveryHome');
    });
    await act(async () => item('delivery-browse').click());
    expect(document.activeElement).toBe(item('records-search'));
    press(item('records-search'), 'Escape', { isComposing: true });
    await act(async () => item('records-plans').click());
    expect(read.mock.calls[0]?.[4]?.aborted).toBe(true);
    await act(async () => finish({ workspaceId: ws.id, kind: 'orders', query: '', items: [] }));
    expect(item('record-plan-old-plan').textContent).toContain('Older goal');
    await act(async () => item('records-next').click());
    expect(read).toHaveBeenLastCalledWith(ws.id, 'plans', '', 'old-plan', expect.anything());
    expect(item('delivery-records').querySelector('[role="alert"]')).toBeTruthy();
    expect(item('delivery-records').textContent).not.toContain('Older goal');
    await act(async () => item('records-back').click());
    expect(document.activeElement).toBe(item('delivery-browse'));
    expect(home).toHaveBeenCalledTimes(2);
  });

  it('separates queued assignments, runnable steps and blocked orders without opening a second task', async () => {
    const ws = workspace('Delivery');
    const overview = response(ws.id, 24);
    const plan: DeliveryOverview['plans'][number] = {
      externalId: 'plan', goal: 'Release', status: 'ready', nextStepId: 'step', expectedBaseSha: 'a'.repeat(40),
      autoAdvanceOnMerge: false, paused: false, total: 2, completed: 1, blockers: [],
    };
    const order: DeliveryOverview['orders'][number] = {
      externalId: 'work', goal: 'Publish', taskId: 'task', taskNumber: 1, status: 'waiting',
      owner: { paneId: 'dev', name: 'Lin', adapterId: 'pi' }, attemptId: 'one', attempt: 1, maxAttempts: 2,
      blockers: ['LANE_BUSY'], next: 'start_when_available', accepted: false, checks: 1, passed: 0, approved: 0, reviews: 1, risks: 0,
    };
    const get = vi.spyOn(apiClient, 'getDelivery').mockResolvedValue({ ...overview, orders: [order], plans: [plan] });
    vi.spyOn(apiClient, 'getPlan').mockRejectedValue(new Error('Offline'));
    vi.spyOn(apiClient, 'getNextPlanStep').mockRejectedValue(new Error('Offline'));
    const manage = vi.spyOn(apiClient, 'managePlan');
    await act(async () => {
      useAppStore.setState({ workspaces: [ws], activeWorkspace: ws, activeWorkspaceId: ws.id,
        loadingWorkspaces: false, tasks: [], panes: [], handoffs: [], activeView: 'delivery' });
      await import('../src/components/delivery/DeliveryHome');
    });
    expect(item('delivery-stat-running').textContent).toContain('0');
    expect(item('delivery-queue').textContent).toContain('Publish');
    expect(item('delivery-stat-decisions').textContent).toContain('1');
    await act(async () => item('delivery-decision-plan-plan').click());
    expect(item('delivery-plan-plan').getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(item('delivery-plan-plan'));
    await act(async () => item('plan-advance').click());
    expect((item('plan-advance-confirm') as HTMLButtonElement).disabled).toBe(true);
    expect(manage).not.toHaveBeenCalled();
    get.mockResolvedValueOnce({ ...overview, orders: [{ ...order, blockers: [] }], plans: [{ ...plan, paused: true,
      status: 'blocked', nextStepId: undefined, blockers: ['PLAN_PAUSED'] }] });
    await act(async () => item('delivery-refresh').click());
    expect(item('delivery-stat-decisions').textContent).toContain('1');
    expect(item('delivery-order-task').textContent).toContain('Ready to start');
    expect(host.querySelector('[data-testid="plan-advance-confirm"]')).toBeNull();
    get.mockResolvedValueOnce({ ...overview, orders: [{ ...order, status: 'blocked', blockers: ['ORDER_BASE_CHANGED'] }],
      plans: [{ ...plan, status: 'blocked', nextStepId: undefined, activeStepId: 'work', blockers: ['PLAN_STEP_NEEDS_ATTENTION'] }] });
    await act(async () => item('delivery-refresh').click());
    expect(item('delivery-stat-decisions').textContent).toContain('1');
    expect(host.querySelector('[data-testid="delivery-decision-plan-plan"]')).toBeNull();
    get.mockResolvedValueOnce({ ...overview, ordersTruncated: true });
    await act(async () => item('delivery-refresh').click());
    expect(item('delivery-home').textContent).not.toContain('No decisions are waiting');
    expect(manage).not.toHaveBeenCalled();
  });

  it('keeps the workspace dialog in place when Ctrl+K is pressed inside it', () => {
    act(() => item('mobile-nav-toggle').click());
    // When there are zero workspaces, SidebarRail hides new-workspace-button so WorkspaceLanding owns onboarding
    expect(host.querySelector('[data-testid="new-workspace-button"]')).toBeNull();
    act(() => {
      useAppStore.setState({
        loadingWorkspaces: false,
        workspaces: [{
          id: 'ws-1',
          name: 'Alpha',
          repoPath: '/tmp/alpha',
          defaultBranch: 'main',
          worktreeEnabled: true,
          maxReviewRounds: 2,
          draftWaitMs: 15_000,
          stallTimeoutMs: 600_000,
          verifyCommands: [],
          autoStartPanes: false,
          panes: [],
          patrols: [],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }],
      });
    });
    act(() => item('new-workspace-button').click());
    const workspaceDialog = item('new-workspace-modal');
    const repoInput = item('workspace-repo-input');
    act(() => repoInput.focus());
    expect(dialogs()).toEqual([workspaceDialog]);

    press(repoInput, 'k', { ctrlKey: true });
    expect(dialogs()).toEqual([workspaceDialog]);
    expect(document.activeElement).toBe(repoInput);
  });

  it('keeps PTY streaming active when document stays hidden for >5s and refreshes health on return', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const pauseSpy = vi.spyOn(wsClient, 'setPtyStreamingPaused');
    const fetchHealth = useAppStore.getState().fetchHealth as ReturnType<typeof vi.fn>;
    fetchHealth.mockClear();

    const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    vi.advanceTimersByTime(10_000);

    expect(pauseSpy).not.toHaveBeenCalledWith(true);
    expect(wsClient.isPtyStreamingPaused()).toBe(false);

    hiddenSpy.mockReturnValue(false);
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(fetchHealth).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('syncs persisted remote target from Electron getDaemonInfo on boot without writing back via setDaemonTarget', async () => {
    const bridgeSetTarget = vi.fn().mockResolvedValue({ ok: true });
    const getDaemonInfo = vi.fn().mockResolvedValue({
      url: 'http://127.0.0.1:24043',
      mode: 'remote' as const,
      authToken: 'tunnel-token',
    });
    const prevBridge = (window as { twentyFourHours?: unknown }).twentyFourHours;
    (window as { twentyFourHours?: unknown }).twentyFourHours = {
      platform: 'linux',
      getDaemonInfo,
      setDaemonTarget: bridgeSetTarget,
    };

    try {
      act(() => root.unmount());
      useAppStore.setState({
        daemonUrl: 'http://127.0.0.1:24042',
        authToken: '',
        fetchHealth: vi.fn().mockResolvedValue(undefined),
        fetchAdapters: vi.fn().mockResolvedValue(undefined),
        fetchWorkspaces: vi.fn().mockResolvedValue(undefined),
      });
      root = createRoot(host);
      await act(async () => {
        root.render(createElement(App));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(useAppStore.getState().daemonUrl).toBe('http://127.0.0.1:24043');
      expect(useAppStore.getState().authToken).toBe('tunnel-token');
      expect(getDaemonInfo).toHaveBeenCalledTimes(1);
      expect(bridgeSetTarget).not.toHaveBeenCalled();

      // Even when Electron persisted a remote target on default port 24042, startup sync must NOT overwrite it to local
      getDaemonInfo.mockResolvedValueOnce({
        url: 'http://127.0.0.1:24042',
        mode: 'remote' as const,
        authToken: '',
      });
      act(() => root.unmount());
      root = createRoot(host);
      await act(async () => {
        root.render(createElement(App));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(useAppStore.getState().daemonUrl).toBe('http://127.0.0.1:24042');
      expect(bridgeSetTarget).not.toHaveBeenCalled();
    } finally {
      if (prevBridge === undefined) {
        delete (window as { twentyFourHours?: unknown }).twentyFourHours;
      } else {
        (window as { twentyFourHours?: unknown }).twentyFourHours = prevBridge;
      }
    }
  });

  it('cycles Ctrl+Shift+A through clean TaskDetailDrawer to next attention items while blocking on dirty drawer or true modal', async () => {
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({
      task: null as never,
      events: [],
      handoffs: [],
    });
    vi.spyOn(apiClient, 'getMergePreview').mockRejectedValue(new Error('offline preview stub'));

    const ts = '2026-01-01T00:00:00.000Z';
    const wsId = 'ws-attn-nav';
    const devPane: PaneConfig = {
      id: 'p-dev',
      workspaceId: wsId,
      name: 'Dev',
      role: 'dev',
      adapterId: 'shell',
      permissionScope: 'workspace-write',
      autoRestart: false,
      persistent: true,
      order: 0,
    };
    const ws: WorkspaceConfig = {
      id: wsId,
      name: 'Attention Nav',
      repoPath: '/tmp/attn-nav',
      defaultBranch: 'main',
      worktreeEnabled: true,
      maxReviewRounds: 3,
      draftWaitMs: 15_000,
      stallTimeoutMs: 600_000,
      verifyCommands: [],
      panes: [devPane],
      patrols: [],
      autoStartPanes: false,
      createdAt: ts,
      updatedAt: ts,
    };
    const devRuntime: PaneRuntimeState = {
      paneId: devPane.id,
      workspaceId: wsId,
      name: devPane.name,
      role: devPane.role,
      adapterId: devPane.adapterId,
      status: 'done',
      statusSource: 'hook',
      cwd: ws.repoPath,
      cols: 80,
      rows: 24,
      restartCount: 0,
      stalled: false,
    };
    const readyTask: Task = {
      id: 't-ready',
      workspaceId: wsId,
      seq: 1,
      title: 'Ready merge task',
      description: 'Original description',
      status: 'ready',
      priority: 'high',
      source: 'manual',
      labels: [],
      archived: false,
      reviewRound: 1,
      maxReviewRounds: 3,
      createdAt: ts,
      updatedAt: '2026-01-01T00:02:00.000Z',
    };
    const escalatedTask: Task = {
      ...readyTask,
      id: 't-escalated',
      seq: 2,
      title: 'Escalated review task',
      status: 'review',
      metadata: { escalatedToAdvisor: true },
      updatedAt: '2026-01-01T00:01:00.000Z',
    };

    await act(async () => {
      useAppStore.setState({
        locale: 'en',
        activeView: 'panes',
        activeWorkspaceId: wsId,
        activeWorkspace: ws,
        workspaces: [ws],
        loadingWorkspaces: false,
        focusedPaneId: devPane.id,
        selectedTaskId: null,
        panes: [devRuntime],
        tasks: [readyTask, escalatedTask],
        unseenCompletedPaneIds: [devPane.id],
      });
      await Promise.resolve();
    });

    // 1. First Ctrl+Shift+A jumps to merge_ready task and opens a clean TaskDetailDrawer
    press(window, 'A', { ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState()).toMatchObject({ activeView: 'board', selectedTaskId: readyTask.id });
    await act(async () => { await vi.dynamicImportSettled(); });
    const cleanDrawer = item('task-detail-drawer');
    expect(cleanDrawer.getAttribute('data-dirty')).toBe('false');

    // 2. Second Ctrl+Shift+A MUST NOT deadlock on clean drawer; advances to escalated task
    press(window, 'A', { ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState()).toMatchObject({ activeView: 'board', selectedTaskId: escalatedTask.id });
    expect(item('task-detail-drawer').getAttribute('data-dirty')).toBe('false');

    // 3. Third Ctrl+Shift+A advances out of clean drawer to unseen_done pane
    press(window, 'A', { ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState()).toMatchObject({
      activeView: 'panes',
      focusedPaneId: devPane.id,
      unseenCompletedPaneIds: [],
    });

    // 4. Dirty TaskDetailDrawer (unsaved draft even after blurring textarea) MUST block Ctrl+Shift+A
    await act(async () => {
      useAppStore.setState({ activeView: 'board', selectedTaskId: escalatedTask.id });
    });
    const titleInput = item('drawer-title-input') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(titleInput, 'Unsaved edited title');
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
      titleInput.blur();
    });
    expect(item('task-detail-drawer').getAttribute('data-dirty')).toBe('true');
    press(window, 'A', { ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState()).toMatchObject({ activeView: 'board', selectedTaskId: escalatedTask.id });

    // 5. Reset to clean drawer, open a true modal dialog ([role="dialog"][aria-modal="true"]) -> MUST block
    act(() => {
      setter.call(titleInput, escalatedTask.title);
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
      useAppStore.getState().setShortcutsModalOpen(true);
    });
    expect(item('task-detail-drawer').getAttribute('data-dirty')).toBe('false');
    expect(dialogs().length).toBeGreaterThan(0);
    press(window, 'A', { ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState()).toMatchObject({ activeView: 'board', selectedTaskId: escalatedTask.id });
  });
});
