// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HandoffEvent, PaneConfig, PaneRuntimeState, PaneStatus, Task, WorkspaceConfig } from '@24hours/shared';
import { QuickHandoffBar } from '../src/components/panes/QuickHandoffBar';
import { useAppStore } from '../src/store/appStore';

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

  it('shows branch, worktree, and running panes and jumps from each attention badge', async () => {
    const status = byId('panes-status-bar');
    expect(status.textContent).toContain('release');
    expect(status.textContent).toContain('worktree');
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
});
