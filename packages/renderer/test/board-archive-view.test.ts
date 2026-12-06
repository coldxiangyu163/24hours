// @vitest-environment jsdom
import type { Task, WorkspaceConfig } from '@24hours/shared';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../src/api/client';
import {
  ARCHIVE_PAGE_SIZE,
  classifyArchiveTimeGroup,
  groupArchiveTasksByTime,
  matchesArchiveSearch,
} from '../src/components/board/BoardArchiveView';
import { BoardView } from '../src/components/board/BoardView';
import { translate } from '../src/i18n';
import { useAppStore } from '../src/store/appStore';

function makeWorkspace(id: string, name: string): WorkspaceConfig {
  return {
    id,
    name,
    repoPath: `/tmp/${id}`,
    defaultBranch: 'main',
    worktreeEnabled: true,
    maxReviewRounds: 2,
    draftWaitMs: 15_000,
    stallTimeoutMs: 60_000,
    verifyCommands: [],
    panes: [
      {
        id: `${id}-dev`,
        workspaceId: id,
        name: 'Dev',
        role: 'dev',
        adapterId: 'shell',
        permissionScope: 'workspace-write',
        autoRestart: true,
        persistent: true,
        order: 0,
      },
    ],
    patrols: [],
    autoStartPanes: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeTask(
  workspaceId: string,
  overrides: Partial<Task> & { id: string; title: string },
): Task {
  const nowIso = new Date().toISOString();
  return {
    workspaceId,
    description: '',
    status: 'done',
    priority: 'medium',
    source: 'manual',
    labels: [],
    archived: false,
    reviewRound: 1,
    maxReviewRounds: 2,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
}

describe('BoardArchiveView pure helpers', () => {
  it('classifies timestamps into today, yesterday, thisWeek, and earlier using local calendar day boundaries', () => {
    // Pick a Wednesday at 14:30 local time so Monday is strictly inside "thisWeek" and Sunday is "earlier".
    const wednesdayNoon = new Date(2026, 6, 15, 14, 30, 0, 0).getTime(); // Wed Jul 15, 2026
    const todayMidnight = new Date(2026, 6, 15, 0, 0, 0, 0).getTime();
    const yesterdayEnd = new Date(2026, 6, 14, 23, 59, 59, 999).getTime();
    const yesterdayStart = new Date(2026, 6, 14, 0, 0, 0, 0).getTime();
    const mondayMorning = new Date(2026, 6, 13, 9, 0, 0, 0).getTime();
    const priorSundayNight = new Date(2026, 6, 12, 23, 59, 59, 999).getTime();

    expect(classifyArchiveTimeGroup(todayMidnight, wednesdayNoon)).toBe('today');
    expect(classifyArchiveTimeGroup(yesterdayEnd, wednesdayNoon)).toBe('yesterday');
    expect(classifyArchiveTimeGroup(yesterdayStart, wednesdayNoon)).toBe('yesterday');
    expect(classifyArchiveTimeGroup(mondayMorning, wednesdayNoon)).toBe('thisWeek');
    expect(classifyArchiveTimeGroup(priorSundayNight, wednesdayNoon)).toBe('earlier');

    const wsId = 'ws-group';
    const grouped = groupArchiveTasksByTime(
      [
        makeTask(wsId, { id: 't-today', title: 'Today item', updatedAt: new Date(todayMidnight + 60_000).toISOString() }),
        makeTask(wsId, { id: 't-yest', title: 'Yesterday item', updatedAt: new Date(yesterdayStart + 60_000).toISOString() }),
        makeTask(wsId, { id: 't-week', title: 'Monday item', updatedAt: new Date(mondayMorning).toISOString() }),
        makeTask(wsId, { id: 't-old', title: 'Old item', updatedAt: 'invalid-date', createdAt: new Date(priorSundayNight).toISOString() }),
      ],
      wednesdayNoon,
    );
    expect(grouped.map((g) => g.id)).toEqual(['today', 'yesterday', 'thisWeek', 'earlier']);
    expect(grouped[3]!.tasks[0]!.id).toBe('t-old');
  });

  it('matches archive search across #seq, title, conclusion, mergedSha, and reviewedSha', () => {
    const task = makeTask('ws-1', {
      id: 'task_search_1',
      seq: 103,
      title: 'Refactor archive timeline',
      conclusion: 'Eliminated bottom bar and added 50-row pagination',
      mergedSha: 'deadbeef1234567890',
      reviewedSha: 'cafebabe9876543210',
    });
    expect(matchesArchiveSearch(task, '#103')).toBe(true);
    expect(matchesArchiveSearch(task, '103')).toBe(true);
    expect(matchesArchiveSearch(task, 'timeline')).toBe(true);
    expect(matchesArchiveSearch(task, 'pagination')).toBe(true);
    expect(matchesArchiveSearch(task, 'deadbee')).toBe(true);
    expect(matchesArchiveSearch(task, 'cafebab')).toBe(true);
    expect(matchesArchiveSearch(task, 'nomatch-xyz')).toBe(false);
  });
});

describe('BoardView dual-view switcher & BoardArchiveView integration', () => {
  let host: HTMLDivElement;
  let root: Root;
  const wsA = makeWorkspace('ws-a', 'Alpha');
  const wsB = makeWorkspace('ws-b', 'Beta');

  const byId = <T extends HTMLElement = HTMLElement>(testId: string): T => {
    const el = host.querySelector<T>(`[data-testid="${testId}"]`);
    if (!el) throw new Error(`Missing [data-testid="${testId}"]`);
    return el;
  };
  const query = <T extends HTMLElement = HTMLElement>(testId: string): T | null =>
    host.querySelector<T>(`[data-testid="${testId}"]`);

  const click = async (testId: string) => {
    await act(async () => {
      byId(testId).click();
    });
  };

  const fill = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    vi.spyOn(apiClient, 'getTaskDetail').mockImplementation(async (_wsId, taskId) => {
      const task = useAppStore.getState().tasks.find((t) => t.id === taskId)!;
      return { task, events: [], reviews: [], handoffs: [] } as never;
    });
    vi.spyOn(apiClient, 'getMergePreview').mockResolvedValue({
      taskId: 't',
      headSha: 'abc1234',
      defaultBranch: 'main',
      branch: '24h/t',
      commitsAhead: 0,
      commitsBehind: 0,
      canMerge: false,
      blockers: [],
      files: [],
      worktreeDirty: false,
      mainRepoDirty: false,
      conflictCount: 0,
      conflicts: [],
      verifyAligned: true,
      reviewAligned: true,
      mergeAuthority: 'either',
      reviewMode: 'single',
      requiredApprovals: 1,
      approvedCount: 1,
    } as never);
    useAppStore.setState({
      ...useAppStore.getInitialState(),
      locale: 'zh-CN',
      activeView: 'board',
      activeWorkspaceId: wsA.id,
      activeWorkspace: wsA,
      workspaces: [wsA, wsB],
      tasks: [],
      panes: [],
      handoffs: [],
      alerts: [],
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('handles dual-view switching, status=done preset/filter routing, keyboard /, and resetting done status when returning to board', async () => {
    const activeInbox = makeTask(wsA.id, {
      id: 't-active',
      seq: 10,
      title: 'Active inbox task',
      status: 'inbox',
    });
    const completedDone = makeTask(wsA.id, {
      id: 't-done',
      seq: 11,
      title: 'Merged auth fix',
      status: 'done',
      source: 'cli',
      mergedSha: '1234567890abcdef',
      conclusion: 'Fixed OAuth refresh race condition',
    });
    const manuallyArchived = makeTask(wsA.id, {
      id: 't-archived',
      seq: 12,
      title: 'Archived patrol alert',
      status: 'inbox',
      archived: true,
      source: 'patrol',
      reviewedSha: 'fedcba0987654321',
    });

    useAppStore.setState({ tasks: [activeInbox, completedDone, manuallyArchived] });
    await act(async () => {
      root.render(createElement(BoardView, { newTaskModalOpen: false }));
    });

    // Bottom bar is gone; top dual-view switcher shows accurate active (1) & archive (2) counts
    expect(query('kanban-col-done')).toBeNull();
    expect(byId('board-view-count-board').textContent).toBe('1');
    expect(byId('board-view-count-archive').textContent).toBe('2');

    // Selecting status === 'done' in Board filter popover switches smoothly into Archive (status='done')
    await click('board-filter-trigger');
    await click('board-status-done');
    expect(byId('board-view-tab-archive').getAttribute('aria-selected')).toBe('true');
    expect(byId('archive-status-done').getAttribute('aria-pressed')).toBe('true');
    expect(query(`archive-row-${completedDone.id}`)).not.toBeNull();
    expect(query(`archive-row-${manuallyArchived.id}`)).toBeNull();

    // Returning to Board automatically resets statusFilter ('done' -> 'all') so active lanes stay visible!
    await click('board-view-tab-board');
    expect(byId('board-view-tab-board').getAttribute('aria-selected')).toBe('true');
    expect(query(`task-card-${activeInbox.id}`)).not.toBeNull();
    expect(query('board-active-filter-status')).toBeNull();

    // boardFilterPreset with status: 'done' also routes directly into Archive view
    await act(async () => {
      useAppStore.getState().openBoardWithFilters({ status: 'done' });
    });
    expect(byId('board-view-tab-archive').getAttribute('aria-selected')).toBe('true');
    expect(byId('archive-status-done').getAttribute('aria-pressed')).toBe('true');
    expect(query(`archive-row-${completedDone.id}`)).not.toBeNull();

    // Pressing '/' in Archive mode focuses archive-search directly (without opening board filter popover)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(byId('archive-search'));
    expect(query('board-filter-popover')).toBeNull();

    // Switching status segment to 'archived' vs 'all' distinguishes status icons & counts
    await click('archive-status-archived');
    expect(query(`archive-row-icon-archived-${manuallyArchived.id}`)).not.toBeNull();
    expect(query(`archive-row-${completedDone.id}`)).toBeNull();
    await click('archive-status-all');
    expect(query(`archive-row-icon-done-${completedDone.id}`)).not.toBeNull();
    expect(query(`archive-row-icon-archived-${manuallyArchived.id}`)).not.toBeNull();
    expect(byId(`archive-row-sha-${completedDone.id}`).textContent).toBe('1234567');
    expect(byId(`archive-row-sha-${manuallyArchived.id}`).textContent).toBe('fedcba0');

    // Source dropdown filters by patrol / cli
    await act(async () => {
      const sel = byId<HTMLSelectElement>('archive-source-select');
      sel.value = 'patrol';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(query(`archive-row-${manuallyArchived.id}`)).not.toBeNull();
    expect(query(`archive-row-${completedDone.id}`)).toBeNull();
  });

  it('restores manually archived tasks via unarchive and completed tasks back to inbox, without opening detail drawer', async () => {
    const updateTask = vi
      .spyOn(apiClient, 'updateTask')
      .mockImplementation(async (_wsId, taskId, patch) => {
        const cur = useAppStore.getState().tasks.find((t) => t.id === taskId)!;
        return { task: { ...cur, ...patch, updatedAt: new Date().toISOString() } };
      });

    const completed = makeTask(wsA.id, {
      id: 't-complete-reopen',
      seq: 21,
      title: 'Completed item',
      status: 'done',
      archived: false,
    });
    const archived = makeTask(wsA.id, {
      id: 't-manual-unarchive',
      seq: 22,
      title: 'Manual archived item',
      status: 'review',
      archived: true,
    });
    useAppStore.setState({ tasks: [completed, archived] });

    await act(async () => {
      root.render(createElement(BoardView, { newTaskModalOpen: false }));
    });
    await click('board-view-tab-archive');

    // Reopen completed task -> moves to inbox
    await click(`archive-row-restore-${completed.id}`);
    expect(updateTask).toHaveBeenCalledWith(wsA.id, completed.id, { status: 'inbox' });
    expect(query('task-detail-drawer')).toBeNull();

    // Unarchive manually archived task -> sets archived: false
    await click(`archive-row-restore-${archived.id}`);
    expect(updateTask).toHaveBeenCalledWith(wsA.id, archived.id, { archived: false });
    expect(query('task-detail-drawer')).toBeNull();
  });

  it('paginates 65 archive items in batches of 50, preserves scroll/batch/filters across TaskDetailDrawer open/close, and resets batch on filter or workspace switch', async () => {
    const baseMs = Date.now();
    const sixtyFiveTasks: Task[] = Array.from({ length: 65 }, (_, index) => {
      const seq = 200 - index;
      const offsetMs = index < 5 ? index * 60_000 : (index + 2) * 24 * 60 * 60 * 1000;
      const ts = new Date(baseMs - offsetMs).toISOString();
      return makeTask(wsA.id, {
        id: `task-hist-${seq}`,
        seq,
        title: `Historical task #${seq}`,
        conclusion: `Completed batch item ${seq}`,
        mergedSha: `${seq.toString(16).padStart(7, 'a')}0000`,
        status: 'done',
        source: index % 2 === 0 ? 'manual' : 'cli',
        createdAt: ts,
        updatedAt: ts,
      });
    });

    useAppStore.setState({ tasks: sixtyFiveTasks });
    await act(async () => {
      root.render(createElement(BoardView, { newTaskModalOpen: false }));
    });
    await click('board-view-tab-archive');

    // Initial batch = 50 rows; Load more shows remaining 15
    expect(host.querySelectorAll('[data-testid^="archive-row-task-hist-"]')).toHaveLength(ARCHIVE_PAGE_SIZE);
    expect(byId('archive-load-more').textContent).toBe(
      translate('zh-CN', 'board.archive.loadMore', { remaining: 15 }),
    );

    // Load more -> all 65 rows render and Load more button disappears
    await click('archive-load-more');
    expect(host.querySelectorAll('[data-testid^="archive-row-task-hist-"]')).toHaveLength(65);
    expect(query('archive-load-more')).toBeNull();

    // Simulate user scrolled down, then click row to open TaskDetailDrawer and close it
    const scrollEl = byId('board-archive-scroll');
    scrollEl.scrollTop = 640;
    await click('archive-row-open-task-hist-140');
    expect(query('task-detail-drawer')).not.toBeNull();

    // Close drawer -> scrollTop, expanded 65-item batch window, and archive view all stay intact!
    await act(async () => {
      useAppStore.setState({ selectedTaskId: null });
    });
    expect(query('task-detail-drawer')).toBeNull();
    expect(byId('board-archive-scroll').scrollTop).toBe(640);
    expect(host.querySelectorAll('[data-testid^="archive-row-task-hist-"]')).toHaveLength(65);

    // Filtering resets batch window back to 50
    await fill(byId<HTMLInputElement>('archive-search'), 'Historical');
    expect(host.querySelectorAll('[data-testid^="archive-row-task-hist-"]')).toHaveLength(ARCHIVE_PAGE_SIZE);
    expect(query('archive-load-more')).not.toBeNull();

    // Focus-ring contract: no focus:outline-none in archive view or switcher controls
    const interactiveControls = [
      ...Array.from(byId('board-view-switcher').querySelectorAll('button')),
      ...Array.from(byId('board-archive-view').querySelectorAll('button, input, select')),
    ];
    expect(interactiveControls.length).toBeGreaterThan(5);
    for (const el of interactiveControls) {
      expect(el.className).not.toContain('focus:outline-none');
      expect(el.className.includes('focus-ring') || el.className.includes('focus-ring-inset')).toBe(true);
    }

    // Switching workspace returns to Board cleanly and resets batch state
    await act(async () => {
      useAppStore.setState({
        activeWorkspaceId: wsB.id,
        activeWorkspace: wsB,
        tasks: [],
      });
    });
    expect(byId('board-view-tab-board').getAttribute('aria-selected')).toBe('true');
  });
});
