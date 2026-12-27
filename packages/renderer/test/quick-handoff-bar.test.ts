// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HandoffEvent,
  PaneConfig,
  PaneRuntimeState,
  PaneStatus,
  PatrolConfig,
  PatrolRun,
  Task,
  WorkspaceConfig,
} from '@24hours/shared';
import { CommandPalette } from '../src/components/layout/CommandPalette';
import { TopBar } from '../src/components/layout/TopBar';
import { QuickHandoffBar } from '../src/components/panes/QuickHandoffBar';
import { PatrolsView } from '../src/components/patrols/PatrolsView';
import { resetWorkspaceSync, useAppStore } from '../src/store/appStore';
import { buildAttentionQueue } from '../src/utils/attention';
import { isCandidateReady } from '../src/utils/taskFeedback';

const timestamp = '2026-01-01T00:00:00.000Z';
const workspaceId = 'ws-status-bar';
const paneDefaults = {
  workspaceId, adapterId: 'shell', permissionScope: 'workspace-write', autoRestart: false, persistent: true,
} as const;
const dev = { ...paneDefaults, id: 'p-dev', name: 'Dev', role: 'dev', order: 0 } as const;
const review = { ...paneDefaults, id: 'p-review', name: 'Review A', role: 'review', order: 1 } as const;
const advisor = { ...paneDefaults, id: 'p-advisor', name: 'Advisor', role: 'advisor', order: 2 } as const;
const workspace: WorkspaceConfig = {
  id: workspaceId, name: 'Status Bar', repoPath: '/tmp/status-bar', defaultBranch: 'release',
  worktreeEnabled: true, maxReviewRounds: 3, draftWaitMs: 15_000, stallTimeoutMs: 600_000,
  verifyCommands: [], panes: [dev, review, advisor], patrols: [], autoStartPanes: false,
  createdAt: timestamp, updatedAt: timestamp,
};
const ready: Task = {
  id: 't-ready', workspaceId, title: 'Ship the release', description: '', status: 'ready',
  priority: 'medium', source: 'manual', labels: [], archived: false, reviewRound: 1, maxReviewRounds: 3,
  createdAt: timestamp, updatedAt: timestamp,
};
const escalated: Task = {
  ...ready, id: 't-escalated', title: 'Review the escalation', status: 'review',
  metadata: { escalatedToAdvisor: true },
};
const earlier = {
  id: 'old', seq: 1, title: 'Recover archived ledger', branchName: '24h/ledger-sync',
  status: 'done', archived: false, external: false,
} as const;
const workspaceSummaries = { [workspaceId]: {
  runningPaneCount: 0, openTaskCount: 1, enabledPatrolCount: 0, taskHistory: [earlier],
} };
const handoff: HandoffEvent = {
  id: 'h-review', workspaceId, taskId: ready.id, fromPaneId: dev.id, fromRole: 'dev',
  toPaneId: review.id, toRole: 'review', kind: 'review_request', message: 'Review the release candidate',
  round: 1, maxRounds: 3, escalatedToAdvisor: false, deliveryStatus: 'delivered',
  respectDraftShield: true, createdAt: timestamp,
};

function runtime(pane: PaneConfig, status: PaneStatus): PaneRuntimeState {
  return {
    paneId: pane.id, workspaceId, name: pane.name, role: pane.role, adapterId: pane.adapterId,
    status, statusSource: 'hook', cwd: workspace.repoPath, cols: 80, rows: 24, restartCount: 0, stalled: false,
  };
}

const initialState = useAppStore.getInitialState();
let container: HTMLDivElement;
let root: Root;

function byId(id: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (!element) throw new Error(`Missing control ${id}`);
  return element;
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.setState({
    locale: 'en', activeView: 'panes', activeWorkspaceId: workspaceId, activeWorkspace: workspace,
    focusedPaneId: dev.id, tasks: [ready, escalated], handoffs: [handoff],
    panes: [runtime(dev, 'exited'), runtime(review, 'blocked'), runtime(advisor, 'waiting_input')],
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root.render(createElement(QuickHandoffBar)));
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  resetWorkspaceSync();
  useAppStore.setState(initialState, true);
  vi.unstubAllGlobals();
});

describe('terminal status bar', () => {
  it('opens the handoff history and dismisses it from the toggle, Escape, or an outside click', async () => {
    const toggle = byId('toggle-handoff-timeline');
    const timeline = () => container.querySelector('[data-testid="handoff-timeline"]');
    expect(toggle.textContent).toMatch(/Activity\s*\(1\)/);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(timeline()).toBeNull();

    await act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(byId('handoff-timeline').textContent).toContain(handoff.message);
    expect(byId('handoff-timeline').textContent).toContain(review.name);
    await act(() => toggle.click());
    expect(timeline()).toBeNull();
    await act(() => toggle.click());
    await act(() => {
      toggle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(timeline()).toBeNull();

    await act(() => toggle.click());
    await act(() => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(timeline()).toBeNull();
  });

  it('discloses all attention groups, returns keyboard focus, and closes after navigation', async () => {
    const toggle = byId('status-toggle-attention');
    expect(toggle.getAttribute('aria-label')).toBe('4 items need attention');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const waiting = byId('status-waiting-panes');
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)?.contains(waiting)).toBe(true);
    await act(() => {
      waiting.focus();
      waiting.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await act(() => toggle.click());
    await act(() => waiting.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(useAppStore.getState().focusedPaneId).toBe(advisor.id);
  });

  it('shows branch, worktree, and running panes and jumps from each attention badge', async () => {
    const status = byId('panes-status-bar');
    expect(status.textContent).toContain('release');
    expect(status.textContent).toContain('Isolated');
    expect(status.textContent).toContain('2/3 running');

    for (const [badge, label, pane] of [
      ['status-blocked-panes', '1 Blocked', review],
      ['status-waiting-panes', '1 Waiting Input', advisor],
    ] as const) {
      const button = byId(badge);
      expect(button.textContent).toBe(label);
      await act(() => button.click());
      expect(useAppStore.getState()).toMatchObject({ activeView: 'panes', focusedPaneId: pane.id });
    }

    for (const [badge, label, task] of [
      ['status-ready-merge', '1 Ready to Merge', ready],
      ['status-escalated-tasks', '1 Escalated', escalated],
    ] as const) {
      const button = byId(badge);
      expect(button.textContent).toBe(label);
      await act(() => button.click());
      expect(useAppStore.getState()).toMatchObject({ activeView: 'board', selectedTaskId: task.id });
    }
  });

  it('cycles across multiple blocked, waiting_input, and unseen_done panes on repeated clicks', async () => {
    const dev2: PaneConfig = { ...paneDefaults, id: 'p-dev2', name: 'Dev 2', role: 'dev', order: 3 };
    const ws4: WorkspaceConfig = { ...workspace, panes: [dev, review, advisor, dev2] };

    await act(async () => {
      useAppStore.setState({
        activeWorkspace: ws4,
        focusedPaneId: dev.id,
        panes: [
          runtime(dev, 'done'),
          runtime(review, 'blocked'),
          runtime(advisor, 'blocked'),
          runtime(dev2, 'waiting_input'),
        ],
        unseenCompletedPaneIds: [dev.id],
      });
    });

    // Repeated clicks on blocked pill cycle Review A -> Advisor -> Review A
    const blockedBtn = byId('status-blocked-panes');
    expect(blockedBtn.textContent).toBe('2 Blocked');
    await act(() => blockedBtn.click());
    expect(useAppStore.getState().focusedPaneId).toBe(review.id);
    await act(() => blockedBtn.click());
    expect(useAppStore.getState().focusedPaneId).toBe(advisor.id);
    await act(() => blockedBtn.click());
    expect(useAppStore.getState().focusedPaneId).toBe(review.id);

    // Two waiting_input panes cycle cleanly too (already on review -> advances to dev2 -> wraps to review)
    await act(async () => {
      useAppStore.setState({
        panes: [
          runtime(dev, 'done'),
          runtime(review, 'waiting_input'),
          runtime(advisor, 'done'),
          runtime(dev2, 'waiting_input'),
        ],
        unseenCompletedPaneIds: [dev.id, advisor.id],
      });
    });
    const waitingBtn = byId('status-waiting-panes');
    await act(() => waitingBtn.click());
    expect(useAppStore.getState().focusedPaneId).toBe(dev2.id);
    await act(() => waitingBtn.click());
    expect(useAppStore.getState().focusedPaneId).toBe(review.id);

    // Unseen completed pill jumps to first unseen pane and clears it; second click jumps to next
    const unseenBtn = byId('status-unseen-done');
    expect(unseenBtn.textContent).toBe('2 Done');
    await act(() => unseenBtn.click());
    expect(useAppStore.getState().focusedPaneId).toBe(dev.id);
    expect(useAppStore.getState().unseenCompletedPaneIds).toEqual([advisor.id]);
    await act(() => byId('status-unseen-done').click());
    expect(useAppStore.getState().focusedPaneId).toBe(advisor.id);
    expect(useAppStore.getState().unseenCompletedPaneIds).toEqual([]);
    expect(container.querySelector('[data-testid="status-unseen-done"]')).toBeNull();
  });

  it('tracks unseenCompletedPaneIds lifecycle cleanly without cross-workspace leakage', async () => {
    await act(async () => {
      useAppStore.setState({
        activeView: 'panes',
        focusedPaneId: dev.id,
        panes: [runtime(dev, 'working'), runtime(review, 'working'), runtime(advisor, 'working')],
        unseenCompletedPaneIds: [],
      });
    });

    // 1. Focused pane in panes view transitioning working -> done does NOT light up
    await act(async () => {
      useAppStore.getState().handleWsEvent({
        type: 'pty:status',
        workspaceId,
        paneId: dev.id,
        state: runtime(dev, 'done'),
      });
    });
    expect(useAppStore.getState().unseenCompletedPaneIds).toEqual([]);

    // 2. Unfocused panes transitioning working -> done / idle DO light up
    await act(async () => {
      useAppStore.getState().handleWsEvent({
        type: 'pty:status',
        workspaceId,
        paneId: review.id,
        state: runtime(review, 'done'),
      });
      useAppStore.getState().handleWsEvent({
        type: 'pty:status',
        workspaceId,
        paneId: advisor.id,
        state: runtime(advisor, 'idle'),
      });
    });
    expect(useAppStore.getState().unseenCompletedPaneIds).toEqual([review.id, advisor.id]);

    // TopBar surfaces unseen-done marker on the corresponding tab
    const topBarHost = document.body.appendChild(document.createElement('div'));
    const topBarRoot = createRoot(topBarHost);
    await act(() =>
      topBarRoot.render(
        createElement(TopBar, {
          onQuickNewTask: vi.fn(),
          onOpenCommandPalette: vi.fn(),
          onOpenMobileNav: vi.fn(),
        }),
      ),
    );
    expect(topBarHost.querySelector(`[data-testid="tab-unseen-done-pane:${review.id}"]`)).not.toBeNull();
    await act(() => topBarRoot.unmount());
    topBarHost.remove();

    // 3. Transitioning back to working or blocked clears unseen marker
    await act(async () => {
      useAppStore.getState().handleWsEvent({
        type: 'pty:status',
        workspaceId,
        paneId: advisor.id,
        state: runtime(advisor, 'working'),
      });
    });
    expect(useAppStore.getState().unseenCompletedPaneIds).toEqual([review.id]);

    // 4. Focusing or jumping to the pane clears unseen marker
    await act(async () => {
      useAppStore.getState().focusPane(review.id, false);
    });
    expect(useAppStore.getState().unseenCompletedPaneIds).toEqual([]);

    // 5. While on board view, even the previously focused pane lights up on working -> done,
    //    and switching back to panes view auto-clears it
    await act(async () => {
      useAppStore.setState({
        activeView: 'board',
        focusedPaneId: dev.id,
        panes: [runtime(dev, 'working'), runtime(review, 'idle'), runtime(advisor, 'working')],
      });
      useAppStore.getState().handleWsEvent({
        type: 'pty:status',
        workspaceId,
        paneId: dev.id,
        state: runtime(dev, 'done'),
      });
    });
    expect(useAppStore.getState().unseenCompletedPaneIds).toEqual([dev.id]);
    await act(async () => {
      useAppStore.getState().setActiveView('panes');
    });
    expect(useAppStore.getState().unseenCompletedPaneIds).toEqual([]);

    // 6. Workspace config update removing a pane prunes it, and switching workspace resets cleanly
    await act(async () => {
      useAppStore.setState({ unseenCompletedPaneIds: [review.id, advisor.id] });
      useAppStore.getState().handleWsEvent({
        type: 'workspace:updated',
        workspaceId,
        action: 'updated',
        workspace: { ...workspace, panes: [dev, review], updatedAt: '2026-01-02T00:00:00.000Z' },
      });
    });
    expect(useAppStore.getState().unseenCompletedPaneIds).toEqual([review.id]);

    // Other workspace pty:status never leaks into active workspace unseenCompletedPaneIds
    await act(async () => {
      useAppStore.getState().handleWsEvent({
        type: 'pty:status',
        workspaceId: 'ws-other',
        paneId: 'p-other',
        state: { ...runtime(dev, 'done'), workspaceId: 'ws-other', paneId: 'p-other' },
      });
    });
    expect(useAppStore.getState().unseenCompletedPaneIds).toEqual([review.id]);

    await act(async () => {
      await useAppStore.getState().selectWorkspace(null);
    });
    expect(useAppStore.getState().unseenCompletedPaneIds).toEqual([]);
  });

  it('surfaces only delivery exceptions still requiring attention, dropping superseded and finished tasks', async () => {
    const task = { ...ready, status: 'active' as const };
    const failed = { ...handoff, deliveryStatus: 'failed' as const };
    const later = { ...handoff, id: 'newer', createdAt: '2026-02-01T00:00:00.000Z' };
    const panes = [runtime(review, 'exited')];
    const queue = (handoffs: HandoffEvent[], tasks: Task[] = [task]) =>
      buildAttentionQueue({ tasks, panes, handoffs, unseenCompletedPaneIds: [] });
    expect(queue([failed])).toEqual([expect.objectContaining({ kind: 'delivery', taskId: task.id })]);
    expect(queue([later, failed])).toEqual([]);
    expect(queue([failed], [{ ...task, archived: true }])).toEqual([]);
    expect(queue([{ ...handoff, deliveryStatus: 'waiting_idle' }])).toEqual([]);
    await act(() => useAppStore.setState({ tasks: [task], panes, handoffs: [{ ...handoff, deliveryStatus: 'queued' }] }));
    await act(() => byId('status-deliveries').click());
    expect(useAppStore.getState()).toMatchObject({ activeView: 'board', selectedTaskId: task.id });
  });

  it('groups requirements by task, respects the candidate, and lets the user choose any matching task', async () => {
    const requirement = { id: 'one', kind: 'requirement', status: 'open', createdAt: timestamp, text: 'Pending input' };
    const resolved = { ...requirement, status: 'resolved', resolution: { conclusion: 'Fixed', evidence: 'Tests',
      headSha: 'a'.repeat(40), resolvedBy: { type: 'advisor' }, resolvedAt: timestamp } };
    const first = { ...escalated, metadata: { escalatedToAdvisor: true, userFeedback: [requirement, { ...requirement, id: 'two' }] } };
    const stale = { ...ready, id: 'stale', metadata: { userFeedback: [resolved] }, currentHeadSha: 'b'.repeat(40) };
    const tasks: Task[] = [
      first, stale, { ...stale, id: 'matched', currentHeadSha: 'a'.repeat(40) },
      { ...first, id: 'archived', archived: true }, { ...first, id: 'done', status: 'done' },
      { ...first, id: 'external', metadata: { ...first.metadata, externalPr: { repo: 'org/repo', number: 7, url: 'https://github.com/org/repo/pull/7' } } },
      { ...first, id: 'advice', metadata: { userFeedback: [{ ...requirement, kind: 'suggestion' }] } },
    ];
    await act(() => { useAppStore.setState({ tasks, panes: [] }); });
    expect(tasks.filter(isCandidateReady).map(task => task.id)).toEqual(['matched']);
    const queue = buildAttentionQueue({ tasks, panes: [runtime(dev, 'waiting_input')], unseenCompletedPaneIds: [] });
    expect(queue.map(q => q.kind)).toEqual(['waiting_input', 'requirement', 'requirement', 'merge_ready']);
    await act(() => byId('status-requirements').click());
    const target = document.querySelector<HTMLButtonElement>('[data-testid="attention-target-stale"]')!;
    expect(target.textContent).toContain('Pending input');
    await act(() => target.click());
    expect(useAppStore.getState()).toMatchObject({ activeView: 'board', selectedTaskId: 'stale',
      taskDrawerRequest: { taskId: 'stale', action: 'feedback' } });
    await act(() => { useAppStore.getState().setSelectedTaskId(null); useAppStore.getState().jumpToNextAttentionItem(); });
    expect(useAppStore.getState().taskDrawerRequest).toEqual({ taskId: first.id, action: 'feedback' });
  });

  it('jumps to next attention item in strict priority: blocked > waiting_input > merge_ready > escalated > unseen_done', async () => {
    const queue = buildAttentionQueue({
      workspacePanes: workspace.panes,
      panes: [runtime(dev, 'done'), runtime(review, 'waiting_input'), runtime(advisor, 'blocked')],
      tasks: [escalated, ready],
      unseenCompletedPaneIds: [dev.id],
    });
    expect(queue.map((item) => item.kind)).toEqual([
      'blocked',
      'waiting_input',
      'merge_ready',
      'escalated',
      'unseen_done',
    ]);

    // Full store jump follows strict priority and advances when already on top item
    await act(async () => {
      useAppStore.setState({
        activeView: 'board',
        focusedPaneId: dev.id,
        selectedTaskId: null,
        panes: [runtime(dev, 'done'), runtime(review, 'waiting_input'), runtime(advisor, 'blocked')],
        tasks: [escalated, ready],
        unseenCompletedPaneIds: [dev.id],
      });
    });

    let first: ReturnType<ReturnType<typeof useAppStore.getState>['jumpToNextAttentionItem']> = null;
    await act(async () => {
      first = useAppStore.getState().jumpToNextAttentionItem();
    });
    expect(first).toMatchObject({ kind: 'blocked', paneId: advisor.id });
    expect(useAppStore.getState()).toMatchObject({ activeView: 'panes', focusedPaneId: advisor.id });

    // Already on blocked pane -> advances to waiting_input
    let second: typeof first = null;
    await act(async () => {
      second = useAppStore.getState().jumpToNextAttentionItem();
    });
    expect(second).toMatchObject({ kind: 'waiting_input', paneId: review.id });
    expect(useAppStore.getState()).toMatchObject({ activeView: 'panes', focusedPaneId: review.id });

    // Clear blocked & waiting -> jumps to merge_ready on board
    let third: typeof first = null;
    await act(async () => {
      useAppStore.setState({
        panes: [runtime(dev, 'done'), runtime(review, 'idle'), runtime(advisor, 'idle')],
      });
      third = useAppStore.getState().jumpToNextAttentionItem();
    });
    expect(third).toMatchObject({ kind: 'merge_ready', taskId: ready.id });
    expect(useAppStore.getState()).toMatchObject({ activeView: 'board', selectedTaskId: ready.id });

    // Already viewing ready task -> advances to escalated
    let fourth: typeof first = null;
    await act(async () => {
      fourth = useAppStore.getState().jumpToNextAttentionItem();
    });
    expect(fourth).toMatchObject({ kind: 'escalated', taskId: escalated.id });
    expect(useAppStore.getState()).toMatchObject({ activeView: 'board', selectedTaskId: escalated.id });

    // No ready/escalated tasks -> jumps to unseen_done and clears it
    let fifth: typeof first = null;
    await act(async () => {
      useAppStore.setState({ tasks: [] });
      fifth = useAppStore.getState().jumpToNextAttentionItem();
    });
    expect(fifth).toMatchObject({ kind: 'unseen_done', paneId: dev.id });
    expect(useAppStore.getState()).toMatchObject({
      activeView: 'panes',
      focusedPaneId: dev.id,
      unseenCompletedPaneIds: [],
    });

    // Empty queue returns null and pushes info toast
    let sixth: typeof first = null;
    await act(async () => {
      sixth = useAppStore.getState().jumpToNextAttentionItem();
    });
    expect(sixth).toBeNull();
    expect(useAppStore.getState().toasts.some((toast) => toast.dedupKey === 'attention:none')).toBe(true);
  });

  it('ranks a cold history number ahead of open prefixes and respects IME and pending settings edits', async () => {
    await act(() => {
      useAppStore.setState({
        activeView: 'settings', settingsGuardrailsDirty: true, workspaceSummaries,
        tasks: [{ ...ready, seq: 125 }], selectedTaskId: null,
      });
      root.render(createElement(CommandPalette, {
        open: true, onClose: vi.fn(), onNewTask: vi.fn(), onNewPatrol: vi.fn(),
      }));
    });
    const input = byId('command-palette-input');
    const search = (value: string) => act(() => {
      Reflect.set(HTMLInputElement.prototype, 'value', value, input);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const enter = (isComposing: boolean) => act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing }));
    });
    expect(container.textContent).not.toContain(earlier.title);
    for (const value of ['ledger-sync', 'Recover archived', '#1']) {
      await search(value);
      expect(byId('command-item-task-old').getAttribute('aria-selected')).toBe('true');
    }
    await enter(true);
    expect(useAppStore.getState().pendingSettingsNavigation).toBeNull();
    await enter(false);
    expect(useAppStore.getState()).toMatchObject({ activeView: 'settings', selectedTaskId: null });
    await act(() => useAppStore.getState().confirmPendingSettingsNavigation());
    expect(useAppStore.getState()).toMatchObject({ activeView: 'board', selectedTaskId: earlier.id });
  });

  it('opens an unloaded handoff task by ID and removes the link after deletion', async () => {
    await act(() => useAppStore.setState({ workspaceSummaries, handoffs: [{ ...handoff, taskId: earlier.id }] }));
    await act(() => byId('toggle-handoff-timeline').click());
    await act(() => byId(`handoff-item-toggle-${handoff.id}`).click());
    expect(byId(`handoff-open-task-${handoff.id}`).textContent).toBe('#1');
    await act(() => byId(`handoff-open-task-${handoff.id}`).click());
    expect(useAppStore.getState()).toMatchObject({ activeView: 'board', selectedTaskId: earlier.id });
    await act(() => {
      useAppStore.getState().handleWsEvent({
        type: 'board:updated', workspaceId, reason: 'task_deleted', taskId: earlier.id, ts: timestamp,
      });
      useAppStore.setState({ activeView: 'panes' });
      byId('toggle-handoff-timeline').click();
    });
    expect(byId(`handoff-item-toggle-${handoff.id}`).getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-testid^="handoff-open-task-"]')).toBeNull();
  });

  it('CommandPalette searches tasks by #seq, title, and branchName and opens selected task on board', async () => {
    const taskWithBranch: Task = {
      ...ready,
      id: 't-branch-48',
      seq: 48,
      title: 'Fix OAuth callback redirect',
      branchName: '24h/oauth-callback-48',
      status: 'active',
    };
    const doneTask: Task = {
      ...ready,
      id: 't-done-12',
      seq: 12,
      title: 'Legacy migration cleanup',
      branchName: '24h/legacy-cleanup',
      status: 'done',
      archived: true,
    };

    await act(async () => {
      useAppStore.setState({
        activeView: 'panes',
        selectedTaskId: null,
        tasks: [taskWithBranch, doneTask],
      });
    });

    const onClose = vi.fn();
    const paletteHost = document.body.appendChild(document.createElement('div'));
    const paletteRoot = createRoot(paletteHost);
    await act(() =>
      paletteRoot.render(
        createElement(CommandPalette, {
          open: true,
          onClose,
          onNewTask: vi.fn(),
          onNewPatrol: vi.fn(),
        }),
      ),
    );

    const input = paletteHost.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    const setQuery = async (value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      await act(() => {
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    // Done/archived tasks stay hidden when query is empty, surfaced when searched by #seq or branch
    expect(paletteHost.querySelector('[data-testid="command-item-task-t-done-12"]')).toBeNull();
    expect(paletteHost.querySelector('[data-testid="command-item-task-t-branch-48"]')).not.toBeNull();

    await setQuery('#12');
    expect(paletteHost.querySelector('[data-testid="command-item-task-t-done-12"]')).not.toBeNull();

    await setQuery('oauth-callback');
    const taskBtn = paletteHost.querySelector<HTMLButtonElement>('[data-testid="command-item-task-t-branch-48"]');
    expect(taskBtn).not.toBeNull();

    await act(() => taskBtn!.click());
    expect(useAppStore.getState()).toMatchObject({
      activeView: 'board',
      selectedTaskId: taskWithBranch.id,
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(() => paletteRoot.unmount());
    paletteHost.remove();
  });

  it('PatrolsView links triggeredTaskId and targetPaneId in cards, runs, and Output Inspector, degrading safely when task is deleted', async () => {
    // Patrol config currently targets Advisor, while the historical run's handoff actually woke Review A.
    const patrol: PatrolConfig = {
      id: 'pat-1',
      workspaceId,
      name: 'CI Failure Watcher',
      enabled: true,
      kind: 'command',
      intervalSeconds: 300,
      command: 'pnpm test',
      dedupWindowSeconds: 600,
      targetPaneId: advisor.id,
      wakePaneOnTrigger: true,
      createTaskOnTrigger: true,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const historicalWakeHandoff: HandoffEvent = {
      ...handoff,
      id: 'h-wake-1',
      kind: 'patrol_wake',
      fromPaneId: undefined,
      fromRole: undefined,
      toPaneId: review.id,
      toRole: 'review',
      message: 'CI Failure Watcher triggered',
    };
    const runExistingTask: PatrolRun = {
      id: 'run-live',
      patrolId: patrol.id,
      workspaceId,
      outcome: 'triggered',
      outputHash: '1234567890abcdef',
      outputSnippet: 'FAIL packages/daemon/test/auth.test.ts',
      durationMs: 410,
      triggeredHandoffId: historicalWakeHandoff.id,
      triggeredTaskId: ready.id,
      startedAt: timestamp,
      finishedAt: timestamp,
    };
    const runDeletedTask: PatrolRun = {
      id: 'run-deleted',
      patrolId: patrol.id,
      workspaceId,
      outcome: 'triggered',
      outputHash: 'abcdef1234567890',
      outputSnippet: 'ERR unused variable',
      durationMs: 120,
      triggeredTaskId: 't-deleted-999',
      startedAt: '2026-01-01T00:05:00.000Z',
      finishedAt: '2026-01-01T00:05:01.000Z',
    };

    await act(async () => {
      useAppStore.setState({
        activeView: 'patrols',
        focusedPaneId: dev.id,
        selectedTaskId: null,
        patrols: [patrol],
        handoffs: [historicalWakeHandoff],
        recentPatrolRuns: [runExistingTask, runDeletedTask, { ...runExistingTask, id: 'run-old', triggeredTaskId: earlier.id }],
        workspaceSummaries,
        tasks: [ready],
      });
    });

    const patrolsHost = document.body.appendChild(document.createElement('div'));
    const patrolsRoot = createRoot(patrolsHost);
    await act(() => patrolsRoot.render(createElement(PatrolsView)));

    // Main Recent Patrol Runs table omits SHA-256 column while Inspector modal retains it
    expect(patrolsHost.querySelector('thead')?.textContent).not.toContain('SHA-256');

    // 1. Patrol card target pane chip jumps to the current patrol config targetPaneId (Advisor)
    const cardPaneBtn = patrolsHost.querySelector<HTMLButtonElement>('[data-testid="patrol-target-pane-pat-1"]')!;
    expect(cardPaneBtn).not.toBeNull();
    expect(cardPaneBtn.textContent).toContain(advisor.name);
    await act(() => cardPaneBtn.click());
    expect(useAppStore.getState()).toMatchObject({ activeView: 'panes', focusedPaneId: advisor.id });

    // 2. Run row triggered task button opens board + task detail drawer
    await act(async () => {
      useAppStore.setState({ activeView: 'patrols', selectedTaskId: null });
    });
    const runTaskBtn = patrolsHost.querySelector<HTMLButtonElement>('[data-testid="patrol-run-task-run-live"]')!;
    expect(runTaskBtn).not.toBeNull();
    await act(() => runTaskBtn.click());
    expect(useAppStore.getState()).toMatchObject({ activeView: 'board', selectedTaskId: ready.id });

    const historyButton = patrolsHost.querySelector<HTMLButtonElement>('[data-testid="patrol-run-task-run-old"]')!;
    expect(historyButton.textContent).toContain('#1');
    await act(() => historyButton.click());
    expect(useAppStore.getState().selectedTaskId).toBe(earlier.id);

    // 3. Deleted triggeredTaskId degrades safely to non-clickable badge
    const deletedBadge = patrolsHost.querySelector('[data-testid="patrol-run-task-deleted-run-deleted"]');
    expect(deletedBadge).not.toBeNull();
    expect(deletedBadge!.tagName).toBe('SPAN');
    expect(patrolsHost.querySelector('[data-testid="patrol-run-task-run-deleted"]')).toBeNull();

    // 4. Historical run row woke-pane button jumps to the ORIGINAL handoff.toPaneId (Review A),
    //    even though patrol.targetPaneId was later changed to Advisor
    await act(async () => {
      useAppStore.setState({ activeView: 'patrols', focusedPaneId: dev.id });
    });
    const runPaneBtn = patrolsHost.querySelector<HTMLButtonElement>('[data-testid="patrol-run-pane-run-live"]')!;
    expect(runPaneBtn).not.toBeNull();
    expect(runPaneBtn.textContent).toContain(review.name);
    await act(() => runPaneBtn.click());
    expect(useAppStore.getState()).toMatchObject({ activeView: 'panes', focusedPaneId: review.id });

    // 5. Output Inspector for run with triggeredHandoffId also resolves original handoff.toPaneId (Review A)
    await act(async () => {
      useAppStore.setState({ activeView: 'patrols', selectedTaskId: null, focusedPaneId: dev.id });
    });
    const liveRow = patrolsHost.querySelector<HTMLTableRowElement>('[data-testid="patrol-run-row-run-live"]')!;
    await act(() => liveRow.click());
    // Output Inspector modal preserves technical SHA-256 digest + Copy hash action
    const inspectorModal = patrolsHost.querySelector('[role="dialog"]');
    expect(inspectorModal?.textContent).toContain('SHA-256');
    expect(inspectorModal?.querySelector('button[title="Copy full SHA-256 hash"]')).not.toBeNull();
    const inspectorJumpHistorical = patrolsHost.querySelector<HTMLButtonElement>('[data-testid="patrol-inspector-jump-pane"]')!;
    expect(inspectorJumpHistorical.textContent).toContain(review.name);
    await act(() => inspectorJumpHistorical.click());
    expect(useAppStore.getState()).toMatchObject({ activeView: 'panes', focusedPaneId: review.id });

    // Re-open live run inspector to verify open-task action
    await act(async () => {
      useAppStore.setState({ activeView: 'patrols', selectedTaskId: null });
    });
    await act(() => liveRow.click());
    const inspectorOpenTask = patrolsHost.querySelector<HTMLButtonElement>('[data-testid="patrol-inspector-open-task"]')!;
    expect(inspectorOpenTask).not.toBeNull();
    await act(() => inspectorOpenTask.click());
    expect(useAppStore.getState()).toMatchObject({ activeView: 'board', selectedTaskId: ready.id });
    expect(patrolsHost.querySelector('[data-testid="patrol-inspector-open-task"]')).toBeNull();

    // 6. Opening Output Inspector for run without triggeredHandoffId falls back to patrol.targetPaneId (Advisor)
    //    and renders deleted task badge safely
    await act(async () => {
      useAppStore.setState({ activeView: 'patrols', focusedPaneId: dev.id });
    });
    const deletedRow = patrolsHost.querySelector<HTMLTableRowElement>('[data-testid="patrol-run-row-run-deleted"]')!;
    await act(() => deletedRow.click());
    expect(patrolsHost.querySelector('[data-testid="patrol-inspector-task-deleted"]')).not.toBeNull();
    expect(patrolsHost.querySelector('[data-testid="patrol-inspector-open-task"]')).toBeNull();
    const inspectorJumpFallback = patrolsHost.querySelector<HTMLButtonElement>('[data-testid="patrol-inspector-jump-pane"]')!;
    expect(inspectorJumpFallback.textContent).toContain(advisor.name);
    await act(() => inspectorJumpFallback.click());
    expect(useAppStore.getState()).toMatchObject({ activeView: 'panes', focusedPaneId: advisor.id });

    await act(() => patrolsRoot.unmount());
    patrolsHost.remove();
  });

  it('keeps constant min-h-7 footer height across quiet and unseen-completed states while dimming quiet chrome', async () => {
    await act(async () => {
      useAppStore.setState({
        activeView: 'panes',
        tasks: [],
        panes: [runtime(dev, 'idle'), runtime(review, 'idle'), runtime(advisor, 'idle')],
        unseenCompletedPaneIds: [review.id],
      });
    });
    expect(byId('panes-status-bar').classList.contains('min-h-7')).toBe(true);
    expect(byId('panes-status-bar').classList.contains('min-h-[1.375rem]')).toBe(false);

    // Clearing unseenCompletedPaneIds (e.g. focusing the completed pane) dims quiet chrome
    // WITHOUT shrinking the footer height (preventing 1-row terminal SIGWINCH on focus).
    await act(async () => {
      useAppStore.setState({
        unseenCompletedPaneIds: [],
      });
    });
    expect(byId('quick-handoff-bar').classList.contains('border-[var(--border-subtle)]/50')).toBe(true);
    expect(byId('panes-status-bar').classList.contains('min-h-7')).toBe(true);
    expect(byId('panes-status-bar').classList.contains('min-h-[1.375rem]')).toBe(false);
    expect(byId('panes-status-bar').classList.contains('text-[0.625rem]')).toBe(true);
  });
});
