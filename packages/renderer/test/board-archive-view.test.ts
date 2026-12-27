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
    expect(matchesArchiveSearch({ ...task, metadata: { deliveryOrderId: 'studio.release.4' } }, 'STUDIO.RELEASE.4')).toBe(true);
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

  function seedHistory() {
    const rows = Array.from({ length: 121 }, (_, index) => makeTask(wsA.id, {
      id: `h-${index}`, title: `Task ${index}`, seq: 121 - index,
      updatedAt: '2026-01-01T00:00:00Z', archived: index % 3 === 2,
      ...(index === 120 ? { prNumber: 821, priority: 'high', source: 'cli' } : {}),
    }));
    const taskHistory = rows.map(({ id, seq, title, status, archived }) => ({ id, seq, title, status, archived, external: false }));
    useAppStore.setState({ workspaceSummaries: { [wsA.id]: {
      runningPaneCount: 0, openTaskCount: 0, enabledPatrolCount: 0, taskHistory,
    } } });
    const fetchPage = vi.spyOn(apiClient, 'getHistoryTasks').mockImplementation(async (_, ids) => ({
      tasks: rows.filter(t => ids.includes(t.id)).reverse(),
    }));
    return { rows, fetchPage };
  }

  it('pages the ordered status subset before excluding cached old rows and focuses the first new result', async () => {
    const { rows, fetchPage } = seedHistory();
    const done = rows.filter(t => !t.archived);
    useAppStore.setState({ tasks: [done.at(-1)!] });
    await act(async () => root.render(createElement(BoardView, { newTaskModalOpen: false })));
    await click('board-filter-trigger');
    await click('board-status-done');
    expect(fetchPage.mock.calls.map(([, ids]) => ids)).toEqual([done.slice(0, 50).map(t => t.id)]);
    expect(byId('archive-load-more').textContent).toBe(translate('zh-CN', 'board.archive.loadMore', { remaining: 31 }));
    expect(query('archive-row-h-120')).toBeNull();
    const more = Promise.withResolvers<{ tasks: Task[] }>();
    fetchPage.mockReturnValueOnce(more.promise);
    byId('archive-load-more').focus();
    await click('archive-load-more');
    expect(fetchPage.mock.calls[1]![1]).toEqual(done.slice(50, -1).map(t => t.id));
    await act(async () => more.resolve({ tasks: done.slice(50, -1) }));
    expect(document.activeElement).toBe(byId(`archive-row-open-${done[50]!.id}`));
    expect(query('archive-load-more')).toBeNull();
    await click('archive-status-all');
    expect(fetchPage.mock.calls[2]![1]).toEqual(rows.slice(0, 50).filter(t => t.archived).map(t => t.id));
    expect(byId('archive-load-more').textContent).toContain('71');
    await click('archive-status-archived');
    expect(host.querySelectorAll('[data-testid^="archive-row-open-"]')).toHaveLength(40);
    expect(query('archive-load-more')).toBeNull();
    expect(byId('board-view-count-archive').textContent).toBe('121');
  });

  it('offers explicit history search, retries an incomplete scan and counts the last-page PR consistently', async () => {
    const { fetchPage } = seedHistory();
    useAppStore.setState({ locale: 'en' });
    await act(async () => root.render(createElement(BoardView, { newTaskModalOpen: false })));
    await click('board-filter-trigger');
    await fill(byId<HTMLInputElement>('board-search'), 'PR#821');
    await click('board-priority-high');
    await click('board-source-cli');
    expect(byId('board-filter-results').textContent).toBe(translate('en', 'board.filter.boardOnly', { active: 0 }));
    expect(fetchPage).not.toHaveBeenCalled();
    const page = fetchPage.getMockImplementation()!;
    fetchPage.mockImplementationOnce(page).mockRejectedValueOnce(new Error('offline'));
    await click('board-show-done-matches');
    expect(document.activeElement).toBe(byId('archive-search'));
    expect(byId<HTMLInputElement>('archive-search').value).toBe('PR#821');
    expect(byId<HTMLSelectElement>('archive-source-select').value).toBe('cli');
    expect(query('archive-empty-state')).toBeNull();
    expect(query('archive-load-more')).toBeNull();
    await click('archive-retry');
    expect(fetchPage.mock.calls.map(([, ids]) => ids.length)).toEqual([50, 50, 50, 21]);
    expect(fetchPage.mock.calls[1]![1]).toEqual(fetchPage.mock.calls[2]![1]);
    expect(byId('archive-row-h-120').textContent).toContain('Task 120');
    await click('board-view-tab-board');
    expect(byId('board-filter-results').textContent).toBe(translate('en', 'board.filter.results', { active: 0, done: 1 }));
  });

  it('respects focus changes during a request and discards pages after changing workspace', async () => {
    const { rows, fetchPage } = seedHistory();
    await act(async () => root.render(createElement(BoardView, { newTaskModalOpen: false })));
    await click('board-view-tab-archive');
    const next = Promise.withResolvers<{ tasks: Task[] }>();
    fetchPage.mockReturnValueOnce(next.promise);
    byId('archive-load-more').focus();
    await click('archive-load-more');
    byId('archive-search').focus();
    await act(async () => next.resolve({ tasks: rows.slice(50, 100) }));
    expect(document.activeElement).toBe(byId('archive-search'));
    expect(byId('archive-load-more').textContent).toContain('21');
    const last = Promise.withResolvers<{ tasks: Task[] }>();
    fetchPage.mockReturnValueOnce(last.promise);
    await click('archive-load-more');
    await act(() => useAppStore.setState({
      activeWorkspaceId: wsB.id, activeWorkspace: wsB, tasks: [],
      workspaceSummaries: { [wsB.id]: {
        runningPaneCount: 0, openTaskCount: 0, enabledPatrolCount: 0,
        taskHistory: [{ id: 'beta', title: 'Beta', status: 'inbox', external: false, archived: true }],
      } },
    }));
    await act(async () => last.resolve({ tasks: rows.slice(100) }));
    expect(fetchPage.mock.calls[2]![2].aborted).toBe(true);
    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(byId('board-view-count-archive').textContent).toBe('1');
  });

  it('retries a linked history task in isolation and releases a stale selection when it has disappeared', async () => {
    const { rows, fetchPage } = seedHistory();
    const linked = rows.at(-1)!;
    fetchPage.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ tasks: [] });
    useAppStore.setState({ selectedTaskId: linked.id });
    await act(async () => root.render(createElement(BoardView, { newTaskModalOpen: false })));
    const retry = Array.from(host.querySelectorAll('button')).find(button =>
      button.textContent === translate('zh-CN', 'board.archive.retry'))!;
    await act(async () => retry.click());
    expect(fetchPage.mock.calls.map(([, ids]) => ids)).toEqual([[linked.id], [linked.id]]);
    expect(useAppStore.getState().selectedTaskId).toBeNull();
    expect(byId('board-view-count-archive').textContent).toBe('120');
    await act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '/' })); });
    expect(byId('board-search')).toBeTruthy();
  });

  it('finds a receipt by original text, evidence and bound commit after archiving', async () => {
    const timestamp = wsA.createdAt;
    const task = makeTask(wsA.id, { id: 'receipt', title: 'Previous task', archived: true, metadata: {
      userFeedback: [{ id: 'f1', kind: 'requirement', status: 'resolved', createdAt: timestamp,
        text: 'Keep typed input', resolution: { conclusion: 'Added protection', evidence: 'Form.spec.ts',
          resolvedBy: { type: 'human' }, headSha: 'af'.repeat(20), resolvedAt: timestamp } }],
    } });
    for (const term of ['typed input', 'PROTECTION', 'form.spec', 'afafafaf']) {
      expect(matchesArchiveSearch(task, term)).toBe(true);
    }
  });

  it('fetches a linked external task outside the current scope without pulling local history', async () => {
    const { fetchPage } = seedHistory();
    const pr = makeTask(wsA.id, {
      id: 'pr', title: 'External change', archived: true,
      metadata: { externalPr: { repo: 'a/b', url: 'https://github.com/a/b/pull/23', number: 23 } },
    });
    const summary = useAppStore.getState().workspaceSummaries[wsA.id]!;
    useAppStore.setState({ workspaceSummaries: { [wsA.id]: {
      ...summary, taskHistory: [...summary.taskHistory!, { id: pr.id, title: pr.title, status: pr.status, archived: true, external: true }],
    } } });
    fetchPage.mockResolvedValueOnce({ tasks: [pr] });
    await act(async () => root.render(createElement(BoardView, { newTaskModalOpen: false })));
    await act(() => useAppStore.getState().handleNotificationTarget({ workspaceId: wsA.id, taskId: pr.id, view: 'board' }));
    expect(fetchPage.mock.calls.map(([, ids]) => ids)).toEqual([[pr.id]]);
    expect(byId('board-scope-external').getAttribute('aria-pressed')).toBe('true');
    expect(byId('board-view-count-archive').textContent).toBe('1');
    expect(byId('task-detail-drawer').textContent).toContain(pr.title);
    await act(() => useAppStore.getState().setSelectedTaskId(null));
    await click('board-scope-development');
    expect(fetchPage.mock.calls[1]![1]).toHaveLength(50);
    expect(query('archive-row-pr')).toBeNull();
  });

  it.each(['en', 'zh-CN'] as const)('separates external PRs and reveals their cards after navigation (%s)', async (locale) => {
    const url = 'https://github.com/Owner/Repo/pull/12';
    const development = makeTask(wsA.id, { id: 'local', title: 'Local change', status: 'active', prUrl: url, prNumber: 12 });
    const external = makeTask(wsA.id, {
      id: 'external', title: 'Contributor change', status: 'ready', seq: 14,
      metadata: { externalPr: { repo: 'Owner/Repo', url, number: 12, headSha: 'abc1234', draftReviewComment: 'Thanks for the PR.' } },
    });
    const archive = { ...external, id: 'archived-pr', archived: true };
    const done = { ...external, id: 'done-pr', status: 'done' as const };
    useAppStore.setState({ locale, tasks: [development, external, archive, done] });
    await act(async () => root.render(createElement(BoardView, { newTaskModalOpen: false })));

    expect(byId('board-scope-development').getAttribute('aria-pressed')).toBe('true');
    expect(byId('board-open-external-pr-count').textContent).toBe('1');
    expect(query('task-card-local')).not.toBeNull();
    expect(query('task-card-external')).toBeNull();
    await click('board-scope-external');
    expect(query('task-card-local')).toBeNull();
    expect(query('task-card-external')).not.toBeNull();
    await click('board-scope-all');
    expect(query('task-card-local')).not.toBeNull();
    expect(query('task-card-external')).not.toBeNull();
    await click('board-scope-development');

    await act(() => useAppStore.getState().handleNotificationTarget({ workspaceId: wsA.id, taskId: external.id, view: 'board' }));
    expect(byId('board-scope-external').getAttribute('aria-pressed')).toBe('true');
    expect(query('task-card-external')).not.toBeNull();
    expect(document.querySelector('[data-testid="drawer-external-pr"]')?.textContent).toContain('Thanks for the PR.');
    expect(document.querySelector('[data-testid="drawer-tab-changes"]')).toBeNull();
    expect(apiClient.getMergePreview).not.toHaveBeenCalled();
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

    // Load more -> all 65 rows render, Load more button unmounts, and focus moves to the first newly revealed row (index 50 -> seq 150)
    await act(async () => {
      byId('archive-load-more').focus();
      byId('archive-load-more').click();
    });
    expect(host.querySelectorAll('[data-testid^="archive-row-task-hist-"]')).toHaveLength(65);
    expect(query('archive-load-more')).toBeNull();
    expect(document.activeElement).toBe(byId('archive-row-open-task-hist-150'));

    // Sticky date group headers stay solid opaque (no translucent /95 or backdrop-blur bleed-through)
    const groupHeaders = Array.from(host.querySelectorAll('[data-testid^="archive-group-"] > header'));
    expect(groupHeaders.length).toBeGreaterThan(0);
    for (const header of groupHeaders) {
      expect(header.className).toContain('bg-[var(--bg-app)]');
      expect(header.className).not.toContain('bg-[var(--bg-app)]/');
      expect(header.className).not.toContain('backdrop-blur');
    }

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

    // Filtering resets batch window back to 50 and resets scrollTop to 0
    await fill(byId<HTMLInputElement>('archive-search'), 'Historical');
    expect(host.querySelectorAll('[data-testid^="archive-row-task-hist-"]')).toHaveLength(ARCHIVE_PAGE_SIZE);
    expect(query('archive-load-more')).not.toBeNull();
    expect(byId('board-archive-scroll').scrollTop).toBe(0);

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

  it('resets all board filters on workspace switch so target workspace active lanes stay visible, while preserving cross-workspace boardFilterPreset', async () => {
    const wsADone = makeTask(wsA.id, {
      id: 'ws-a-done',
      seq: 1,
      title: 'Alpha completed item',
      status: 'done',
      priority: 'high',
      source: 'cli',
      assignedPaneId: `${wsA.id}-dev`,
    });
    const wsBInbox = makeTask(wsB.id, {
      id: 'ws-b-inbox',
      seq: 2,
      title: 'Beta fresh active task',
      status: 'inbox',
      priority: 'low',
      source: 'manual',
    });
    const wsBDone = makeTask(wsB.id, {
      id: 'ws-b-done',
      seq: 3,
      title: 'Beta done task',
      status: 'done',
      priority: 'medium',
      source: 'manual',
    });

    useAppStore.setState({ tasks: [wsADone] });
    await act(async () => {
      root.render(createElement(BoardView, { newTaskModalOpen: false }));
    });

    // Apply all 5 filters on wsA, finishing with status='done' (enters Archive and focuses archive-search)
    await click('board-filter-trigger');
    await fill(byId<HTMLInputElement>('board-search'), 'Alpha');
    await click('board-priority-high');
    await click(`board-assignee-${wsA.id}-dev`);
    await click('board-source-cli');
    await act(async () => {
      byId('board-status-done').focus();
      byId('board-status-done').click();
    });
    expect(byId('board-view-tab-archive').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(byId('archive-search'));

    // Switch to wsB without a preset -> returns to Board and clears statusFilter/search/priority/assignee/source
    await act(async () => {
      useAppStore.setState({
        activeWorkspaceId: wsB.id,
        activeWorkspace: wsB,
        tasks: [wsBInbox, wsBDone],
      });
    });
    expect(byId('board-view-tab-board').getAttribute('aria-selected')).toBe('true');
    expect(query('board-active-filter-bar')).toBeNull();
    expect(query(`task-card-${wsBInbox.id}`)).not.toBeNull();

    // Switch back to wsA with a cross-workspace boardFilterPreset({ status: 'done' }) -> lands directly in wsA Archive
    await act(async () => {
      useAppStore.setState({
        activeWorkspaceId: wsA.id,
        activeWorkspace: wsA,
        tasks: [wsADone],
      });
      useAppStore.getState().openBoardWithFilters({ workspaceId: wsA.id, status: 'done' });
    });
    expect(byId('board-view-tab-archive').getAttribute('aria-selected')).toBe('true');
    expect(byId('archive-status-done').getAttribute('aria-pressed')).toBe('true');
    expect(query(`archive-row-${wsADone.id}`)).not.toBeNull();
  });

  it('carries over priority and assignee filters from Board to Archive with matching counts and dismissible chips', async () => {
    const tMatch = makeTask(wsA.id, {
      id: 't-match',
      seq: 30,
      title: 'Deploy target primary',
      status: 'done',
      priority: 'high',
      source: 'cli',
      assignedPaneId: `${wsA.id}-dev`,
    });
    const tLow = makeTask(wsA.id, {
      id: 't-low',
      seq: 31,
      title: 'Deploy target low priority',
      status: 'done',
      priority: 'low',
      source: 'cli',
      assignedPaneId: `${wsA.id}-dev`,
    });
    const tUnassigned = makeTask(wsA.id, {
      id: 't-unassigned',
      seq: 32,
      title: 'Deploy target unassigned',
      status: 'done',
      priority: 'high',
      source: 'cli',
      assignedPaneId: undefined,
    });
    const tManual = makeTask(wsA.id, {
      id: 't-manual',
      seq: 33,
      title: 'Deploy target manual',
      status: 'done',
      priority: 'high',
      source: 'manual',
      assignedPaneId: `${wsA.id}-dev`,
    });

    useAppStore.setState({ tasks: [tMatch, tLow, tUnassigned, tManual] });
    await act(async () => {
      root.render(createElement(BoardView, { newTaskModalOpen: false }));
    });

    // Set priority=high + assignee=Dev + source=cli + search='Deploy' on Board
    await click('board-filter-trigger');
    await fill(byId<HTMLInputElement>('board-search'), 'Deploy');
    await click('board-priority-high');
    await click(`board-assignee-${wsA.id}-dev`);
    await click('board-source-cli');

    // Board summary reports exactly 1 done match
    expect(byId('board-filter-results').textContent).toBe(
      translate('zh-CN', 'board.filter.results', { active: 0, done: 1 }),
    );

    // Clicking "show done matches" jumps into Archive with exact 1 matching row and moves focus to archive-search
    await act(async () => {
      byId('board-show-done-matches').focus();
      byId('board-show-done-matches').click();
    });
    expect(byId('board-view-tab-archive').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(byId('archive-search'));
    expect(host.querySelectorAll('[data-testid^="archive-row-t-"]')).toHaveLength(1);
    expect(query(`archive-row-${tMatch.id}`)).not.toBeNull();
    expect(query(`archive-row-${tLow.id}`)).toBeNull();
    expect(query(`archive-row-${tUnassigned.id}`)).toBeNull();

    // Carried-over priority & assignee chips render in the archive toolbar and can be dismissed individually
    expect(host.querySelectorAll('[data-testid="archive-filter-chip-priority"]')).toHaveLength(1);
    expect(host.querySelectorAll('[data-testid="archive-filter-chip-assignee"]')).toHaveLength(1);

    await click('archive-filter-chip-priority');
    expect(query('archive-filter-chip-priority')).toBeNull();
    expect(document.activeElement).toBe(byId('archive-search'));
    expect(host.querySelectorAll('[data-testid^="archive-row-t-"]')).toHaveLength(2);
    expect(query(`archive-row-${tLow.id}`)).not.toBeNull();

    await click('archive-filter-chip-assignee');
    expect(query('archive-filter-chip-assignee')).toBeNull();
    expect(document.activeElement).toBe(byId('archive-search'));
    expect(host.querySelectorAll('[data-testid^="archive-row-t-"]')).toHaveLength(3);
    expect(query(`archive-row-${tUnassigned.id}`)).not.toBeNull();

    // Clearing all filters restores all 4 rows and leaves default archive toolbar clean of extra chips
    await click('archive-filter-clear');
    expect(host.querySelectorAll('[data-testid^="archive-row-t-"]')).toHaveLength(4);
    expect(query('archive-filter-chip-priority')).toBeNull();
    expect(query('archive-filter-chip-assignee')).toBeNull();
  });

  it('moves keyboard focus to adjacent row or archive-search when restoring/unarchiving removes a row', async () => {
    vi.spyOn(apiClient, 'updateTask').mockImplementation(async (_wsId, taskId, patch) => {
      const cur = useAppStore.getState().tasks.find((t) => t.id === taskId)!;
      return { task: { ...cur, ...patch, updatedAt: new Date().toISOString() } };
    });

    const now = Date.now();
    const r1 = makeTask(wsA.id, {
      id: 'r1',
      seq: 51,
      title: 'Row 1 newest',
      status: 'done',
      updatedAt: new Date(now - 10_000).toISOString(),
    });
    const r2 = makeTask(wsA.id, {
      id: 'r2',
      seq: 52,
      title: 'Row 2 middle',
      status: 'done',
      updatedAt: new Date(now - 20_000).toISOString(),
    });
    const r3 = makeTask(wsA.id, {
      id: 'r3',
      seq: 53,
      title: 'Row 3 oldest',
      status: 'review',
      archived: true,
      updatedAt: new Date(now - 30_000).toISOString(),
    });

    useAppStore.setState({ tasks: [r1, r2, r3] });
    await act(async () => {
      root.render(createElement(BoardView, { newTaskModalOpen: false }));
    });
    await click('board-view-tab-archive');

    // Restore first row (r1) -> focus moves to next row (r2) open button (never falls to document.body)
    await act(async () => {
      byId('archive-row-restore-r1').focus();
      byId('archive-row-restore-r1').click();
    });
    expect(query('archive-row-r1')).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(byId('archive-row-open-r2'));

    // Unarchive last row (r3) -> focus moves to previous remaining row (r2) open button
    await act(async () => {
      byId('archive-row-restore-r3').focus();
      byId('archive-row-restore-r3').click();
    });
    expect(query('archive-row-r3')).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(byId('archive-row-open-r2'));

    // Restore final remaining row (r2) -> empty state renders and focus moves cleanly to archive-search
    await act(async () => {
      byId('archive-row-restore-r2').focus();
      byId('archive-row-restore-r2').click();
    });
    expect(query('archive-empty-state')).not.toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(byId('archive-search'));
  });

  it('restores keyboard focus to the remounted row when unarchiving an earlier done task migrates it into today', async () => {
    vi.spyOn(apiClient, 'updateTask').mockImplementation(async (_wsId, taskId, patch) => {
      const cur = useAppStore.getState().tasks.find((t) => t.id === taskId)!;
      return { task: { ...cur, ...patch, updatedAt: new Date().toISOString() } };
    });

    const now = Date.now();
    const todayDone = makeTask(wsA.id, {
      id: 'today-done',
      seq: 61,
      title: 'Recent completed item',
      status: 'done',
      archived: false,
      updatedAt: new Date(now - 60_000).toISOString(),
    });
    const earlierArchivedDone = makeTask(wsA.id, {
      id: 'earlier-done-archived',
      seq: 62,
      title: 'Older archived completed item',
      status: 'done',
      archived: true,
      createdAt: new Date(now - 20 * 24 * 60 * 60 * 1000).toISOString(),
      updatedAt: new Date(now - 20 * 24 * 60 * 60 * 1000).toISOString(),
    });

    useAppStore.setState({ tasks: [todayDone, earlierArchivedDone] });
    await act(async () => {
      root.render(createElement(BoardView, { newTaskModalOpen: false }));
    });
    await click('board-view-tab-archive');

    // Starts inside earlier group
    expect(
      byId('archive-group-earlier').querySelector(`[data-testid="archive-row-${earlierArchivedDone.id}"]`),
    ).not.toBeNull();

    // Unarchive while viewing 'all': task stays done, updatedAt becomes now, DOM row unmounts from earlier & remounts in today
    await act(async () => {
      byId(`archive-row-restore-${earlierArchivedDone.id}`).focus();
      byId(`archive-row-restore-${earlierArchivedDone.id}`).click();
    });

    expect(
      byId('archive-group-today').querySelector(`[data-testid="archive-row-${earlierArchivedDone.id}"]`),
    ).not.toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(byId(`archive-row-open-${earlierArchivedDone.id}`));
  });

  it('preserves non-done board statusFilter when jumping to Archive and truncates long carried-over filter chips safely', async () => {
    const longPaneWs: WorkspaceConfig = {
      ...wsA,
      panes: [
        {
          ...wsA.panes[0]!,
          id: 'ws-a-long-pane',
          name: 'Principal Cross-Platform Architecture Verification Review Pane Alpha',
        },
      ],
    };

    const archivedReview = makeTask(wsA.id, {
      id: 't-rev-arch',
      seq: 71,
      title: 'Target archived review item',
      status: 'review',
      archived: true,
      priority: 'high',
      assignedPaneId: 'ws-a-long-pane',
    });
    const archivedInbox = makeTask(wsA.id, {
      id: 't-inb-arch',
      seq: 72,
      title: 'Target archived inbox item',
      status: 'inbox',
      archived: true,
      priority: 'high',
      assignedPaneId: 'ws-a-long-pane',
    });
    const regularDone = makeTask(wsA.id, {
      id: 't-done-other',
      seq: 73,
      title: 'Target completed item',
      status: 'done',
      archived: false,
      priority: 'high',
      assignedPaneId: 'ws-a-long-pane',
    });

    useAppStore.setState({
      activeWorkspace: longPaneWs,
      workspaces: [longPaneWs, wsB],
      tasks: [archivedReview, archivedInbox, regularDone],
    });
    await act(async () => {
      root.render(createElement(BoardView, { newTaskModalOpen: false }));
    });

    // Apply non-done statusFilter='review' + priority='high' + long assignee + search='Target' on Board
    await click('board-filter-trigger');
    await fill(byId<HTMLInputElement>('board-search'), 'Target');
    await click('board-priority-high');
    await click('board-assignee-ws-a-long-pane');
    await click('board-status-review');

    // Board summary reports exactly 1 archived/done match
    expect(byId('board-filter-results').textContent).toBe(
      translate('zh-CN', 'board.filter.results', { active: 0, done: 1 }),
    );

    // Jump to Archive -> keeps exact 1 matching row (does not drop statusFilter='review')
    await click('board-show-done-matches');
    expect(byId('board-view-tab-archive').getAttribute('aria-selected')).toBe('true');
    expect(host.querySelectorAll('[data-testid^="archive-row-t-"]')).toHaveLength(1);
    expect(query(`archive-row-${archivedReview.id}`)).not.toBeNull();
    expect(query(`archive-row-${archivedInbox.id}`)).toBeNull();
    expect(query(`archive-row-${regularDone.id}`)).toBeNull();
    expect(query('archive-filter-chip-status')).not.toBeNull();

    // Dismissing status chip expands to all 3 matching history rows and keeps focus on archive-search
    await click('archive-filter-chip-status');
    expect(query('archive-filter-chip-status')).toBeNull();
    expect(document.activeElement).toBe(byId('archive-search'));
    expect(host.querySelectorAll('[data-testid^="archive-row-t-"]')).toHaveLength(3);

    // Clearing all filters resets everything cleanly
    await click('archive-filter-clear');
    expect(query('archive-filter-chip-priority')).toBeNull();
    expect(query('archive-filter-chip-assignee')).toBeNull();
  });

  it('constrains carried-over status, priority, and long assignee filter chips to max-w-full with truncated labels and shrink-0 close icons', async () => {
    const longPaneWs: WorkspaceConfig = {
      ...wsA,
      panes: [
        {
          ...wsA.panes[0]!,
          id: 'ws-a-ultra-long-pane',
          name: 'Principal Cross-Platform Architecture & Verification Review Pane Alpha Extended',
        },
      ],
    };
    const archivedItem = makeTask(wsA.id, {
      id: 't-chip-trunc',
      seq: 81,
      title: 'Long assignee chip test',
      status: 'review',
      archived: true,
      priority: 'high',
      assignedPaneId: 'ws-a-ultra-long-pane',
    });

    useAppStore.setState({
      activeWorkspace: longPaneWs,
      workspaces: [longPaneWs, wsB],
      tasks: [archivedItem],
    });
    await act(async () => {
      root.render(createElement(BoardView, { newTaskModalOpen: false }));
    });

    await click('board-filter-trigger');
    await click('board-priority-high');
    await click('board-assignee-ws-a-ultra-long-pane');
    await click('board-status-review');
    await click('board-show-done-matches');

    for (const chipId of [
      'archive-filter-chip-status',
      'archive-filter-chip-priority',
      'archive-filter-chip-assignee',
    ]) {
      const chip = byId(chipId);
      expect(chip.className).toContain('max-w-full');
      expect(chip.className).toContain('min-w-0');
      const labelSpan = chip.querySelector('span');
      expect(labelSpan?.className).toContain('min-w-0');
      expect(labelSpan?.className).toContain('truncate');
      const iconSvg = chip.querySelector('svg');
      expect(iconSvg?.getAttribute('class') ?? '').toContain('shrink-0');
    }
  });
});
