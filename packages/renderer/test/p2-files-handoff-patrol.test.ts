// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HandoffEvent,
  PaneConfig,
  PaneRuntimeState,
  PatrolConfig,
  PatrolRun,
  Task,
  WorkspaceConfig,
  WorkspaceFileContentResponse,
  WorkspaceFileEntry,
  WorkspaceFileSearchResponse,
  WorkspaceFilesResponse,
  WorkspaceGitChangesResponse,
} from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { wsClient } from '../src/api/ws';
import { BoardView } from '../src/components/board/BoardView';
import { ChangesCompanionDrawer } from '../src/components/panes/ChangesCompanionDrawer';
import { QuickHandoffBar } from '../src/components/panes/QuickHandoffBar';
import { WorkspaceFilesPanel } from '../src/components/panes/WorkspaceFilesPanel';
import { PatrolModal } from '../src/components/patrols/PatrolModal';
import { PatrolsView } from '../src/components/patrols/PatrolsView';
import { resetWorkspaceSync, useAppStore } from '../src/store/appStore';

const timestamp = '2026-01-01T00:00:00.000Z';
const wsId = 'ws-p2-71';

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

const reviewPane: PaneConfig = {
  id: 'p-review',
  workspaceId: wsId,
  name: 'Review A',
  role: 'review',
  adapterId: 'shell',
  permissionScope: 'read-only',
  autoRestart: false,
  persistent: true,
  order: 1,
};

const advisorPane: PaneConfig = {
  id: 'p-advisor',
  workspaceId: wsId,
  name: 'Advisor',
  role: 'advisor',
  adapterId: 'shell',
  permissionScope: 'workspace-write',
  autoRestart: false,
  persistent: true,
  order: 2,
};

const workspace: WorkspaceConfig = {
  id: wsId,
  name: 'P2 Workbench',
  repoPath: '/tmp/p2-workbench',
  defaultBranch: 'main',
  worktreeEnabled: false,
  maxReviewRounds: 2,
  draftWaitMs: 5000,
  stallTimeoutMs: 60000,
  verifyCommands: [],
  panes: [devPane, reviewPane, advisorPane],
  patrols: [],
  autoStartPanes: false,
  createdAt: timestamp,
  updatedAt: timestamp,
};

const runtimes: PaneRuntimeState[] = [devPane, reviewPane, advisorPane].map((pane) => ({
  paneId: pane.id,
  workspaceId: wsId,
  name: pane.name,
  role: pane.role,
  adapterId: pane.adapterId,
  status: 'idle',
  statusSource: 'hook',
  cwd: workspace.repoPath,
  cols: 80,
  rows: 24,
  restartCount: 0,
  stalled: false,
}));

function makeHandoff(index: number, overrides: Partial<HandoffEvent> = {}): HandoffEvent {
  return {
    id: `h-${index}`,
    workspaceId: wsId,
    fromRole: 'dev',
    fromPaneId: devPane.id,
    toPaneId: reviewPane.id,
    toRole: 'review',
    kind: 'review_request',
    message: `Handoff message #${index}`,
    escalatedToAdvisor: false,
    deliveryStatus: 'delivered',
    respectDraftShield: true,
    createdAt: timestamp,
    ...overrides,
  };
}

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    workspaceId: wsId,
    seq: Number(id.replace(/\D/g, '')) || 1,
    title: `Task ${id}`,
    description: '',
    status: 'inbox',
    priority: 'medium',
    source: 'manual',
    labels: [],
    archived: false,
    reviewRound: 0,
    maxReviewRounds: 2,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}

function makePatrol(id: string, name: string): PatrolConfig {
  return {
    id,
    workspaceId: wsId,
    name,
    kind: 'command',
    command: 'echo ok',
    intervalSeconds: 300,
    dedupWindowSeconds: 600,
    enabled: true,
    wakePaneOnTrigger: true,
    createTaskOnTrigger: true,
  };
}

function makePatrolRun(id: string, patrolId: string, overrides: Partial<PatrolRun> = {}): PatrolRun {
  return {
    id,
    patrolId,
    workspaceId: wsId,
    outcome: 'quiet',
    durationMs: 42,
    startedAt: timestamp,
    finishedAt: timestamp,
    ...overrides,
  };
}

function fileEntry(path: string, kind: WorkspaceFileEntry['kind'] = 'file'): WorkspaceFileEntry {
  return { path, name: path.slice(path.lastIndexOf('/') + 1), kind };
}

function filesListing(
  path: string,
  entries: WorkspaceFileEntry[],
): WorkspaceFilesResponse {
  return {
    workspaceId: wsId,
    paneId: devPane.id,
    rootPath: workspace.repoPath,
    path,
    entries,
    truncated: false,
    generatedAt: timestamp,
  };
}

function filePreview(path: string, content: string): WorkspaceFileContentResponse {
  return {
    workspaceId: wsId,
    paneId: devPane.id,
    rootPath: workspace.repoPath,
    path,
    name: path.slice(path.lastIndexOf('/') + 1),
    content,
    isBinary: false,
    sizeBytes: Buffer.byteLength(content),
    modifiedAt: timestamp,
    truncated: false,
    generatedAt: timestamp,
  };
}

describe('Task #71 P2 files, handoffs, and patrols polish', () => {
  const initialState = useAppStore.getInitialState();
  let host: HTMLDivElement;
  let root: Root;

  // 按整个文档查：交接时间线这类弹层挂在 body 上，不在 host 里
  function q<T extends HTMLElement = HTMLElement>(selector: string): T | null {
    return document.querySelector<T>(selector);
  }

  function byId<T extends HTMLElement = HTMLElement>(testId: string): T {
    const el = document.querySelector<T>(`[data-testid="${testId}"]`);
    if (!el) throw new Error(`Missing [data-testid="${testId}"]`);
    return el;
  }

  async function clickId(testId: string) {
    await act(async () => {
      byId(testId).click();
    });
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(wsClient, 'onEvent').mockReturnValue(() => {});
    useAppStore.setState(
      {
        ...initialState,
        locale: 'en',
        activeView: 'panes',
        activeWorkspaceId: wsId,
        activeWorkspace: workspace,
        workspaces: [workspace],
        panes: runtimes,
        focusedPaneId: devPane.id,
      },
      true,
    );
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    resetWorkspaceSync();
    useAppStore.setState(initialState, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('1) QuickHandoffBar distinguishes shown vs total, loads 21st and remote handoffs, and toggles full error text', async () => {
    const task21 = makeTask('t-21', { seq: 21, title: 'Twenty-first task' });
    const longError =
      'PTY delivery failed because the target shell remained busy behind a blocking interactive prompt for 15000ms and rejected fallback queue injection.';
    const first21 = Array.from({ length: 21 }, (_, idx) =>
      makeHandoff(idx + 1, {
        ...(idx === 0 ? { deliveryStatus: 'failed', deliveryError: longError } : {}),
        ...(idx === 20 ? { taskId: task21.id } : {}),
      }),
    );

    const listHandoffs = vi
      .spyOn(apiClient, 'listHandoffs')
      .mockRejectedValueOnce(new Error('Network offline'))
      .mockResolvedValueOnce({
        handoffs: [makeHandoff(22), makeHandoff(23)],
        total: 23,
        hasMore: false,
      });

    useAppStore.setState({
      tasks: [task21],
      handoffs: first21,
      handoffsTotal: 23,
    });

    await act(async () => root.render(createElement(QuickHandoffBar)));
    expect(byId('toggle-handoff-timeline').textContent).toMatch(/Activity\s*\(23\)/);

    await clickId('toggle-handoff-timeline');
    expect(byId('handoff-timeline-count').textContent).toBe('Showing 20 of 23');
    expect(q('[data-testid="handoff-item-h-21"]')).toBeNull();

    // Expand & collapse full delivery error via button (keyboard/touch friendly, no hover tooltip dependency)
    const errToggle = byId<HTMLButtonElement>('handoff-error-toggle-h-1');
    expect(errToggle.getAttribute('aria-expanded')).toBe('false');
    expect(byId('handoff-error-preview-h-1').className).toContain('truncate');
    await clickId('handoff-error-toggle-h-1');
    expect(errToggle.getAttribute('aria-expanded')).toBe('true');
    const fullErr = byId('handoff-error-full-h-1');
    expect(fullErr.textContent).toBe(longError);
    expect(fullErr.className).toContain('whitespace-pre-wrap');
    await clickId('handoff-error-toggle-h-1');
    expect(errToggle.getAttribute('aria-expanded')).toBe('false');

    // Load more -> first remote attempt fails and surfaces retry, second succeeds and exposes #21..#23
    await clickId('handoff-load-more');
    expect(listHandoffs).toHaveBeenCalledTimes(1);
    expect(byId('handoff-load-more-error').textContent).toContain('Unable to load earlier handoffs.');

    await clickId('handoff-load-more-retry');
    expect(listHandoffs).toHaveBeenCalledTimes(2);
    expect(listHandoffs).toHaveBeenLastCalledWith(wsId, { limit: 20, beforeId: 'h-21' });
    expect(byId('handoff-timeline-count').textContent).toBe('Showing 23 of 23');
    expect(byId('handoff-item-h-21')).toBeTruthy();
    expect(byId('handoff-item-h-23')).toBeTruthy();
    expect(q('[data-testid="handoff-load-more"]')).toBeNull();

    // Open the 21st handoff item and navigate to its linked task
    await clickId('handoff-item-toggle-h-21');
    expect(byId('handoff-item-toggle-h-21').getAttribute('aria-expanded')).toBe('true');
    await clickId('handoff-open-task-h-21');
    expect(useAppStore.getState()).toMatchObject({ activeView: 'board', selectedTaskId: task21.id });
  });

  it('1b) Out-of-window queued handoff delivery broadcast neither inflates total nor drops items across cursor pagination', async () => {
    const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
    const all107: HandoffEvent[] = Array.from({ length: 107 }, (_, i) => {
      const seq = 107 - i; // newest-first: 107 down to 1
      return makeHandoff(seq, {
        deliveryStatus: seq === 3 ? 'queued' : 'delivered',
        createdAt: new Date(baseMs + seq * 1000).toISOString(),
      });
    });
    const initial100 = all107.slice(0, 100); // #107..#8
    const older7 = all107.slice(100).map((item) =>
      item.id === 'h-3' ? { ...item, deliveryStatus: 'delivered' as const } : item,
    );

    const listHandoffs = vi.spyOn(apiClient, 'listHandoffs').mockResolvedValueOnce({
      handoffs: older7,
      total: 107,
      hasMore: false,
    });

    useAppStore.setState({
      handoffs: initial100,
      handoffsTotal: 107,
    });

    // WS broadcast for out-of-window queued handoff #3 transitioning to delivered (with server total = 107)
    const updatedOutOfWindow: HandoffEvent = {
      ...all107.find((item) => item.id === 'h-3')!,
      deliveryStatus: 'delivered',
      deliveredAt: new Date(baseMs + 500_000).toISOString(),
    };
    act(() => {
      useAppStore.getState().handleWsEvent({
        type: 'handoff:created',
        workspaceId: wsId,
        handoff: updatedOutOfWindow,
        total: 107,
        ts: new Date(baseMs + 500_000).toISOString(),
      });
    });

    // Also test legacy WS broadcast (without `total`) for another out-of-window older record (#2)
    act(() => {
      useAppStore.getState().handleWsEvent({
        type: 'handoff:created',
        workspaceId: wsId,
        handoff: {
          ...all107.find((item) => item.id === 'h-2')!,
          deliveryStatus: 'delivered',
        },
        ts: new Date(baseMs + 501_000).toISOString(),
      });
    });

    // Must NOT prepend #3/#2 to head and must keep exact total 107 (never 108/109)
    expect(useAppStore.getState().handoffs).toHaveLength(100);
    expect(useAppStore.getState().handoffs[0]!.id).toBe('h-107');
    expect(useAppStore.getState().handoffsTotal).toBe(107);

    // Loading next page via keyset cursor beforeId='h-8' loads exact remaining 7 records -> 107/107 with 0 missing
    const result = await act(async () => useAppStore.getState().loadMoreHandoffs(20));
    expect(listHandoffs).toHaveBeenCalledExactlyOnceWith(wsId, { limit: 20, beforeId: 'h-8' });
    expect(result).toEqual({ loaded: 7, hasMore: false });
    expect(useAppStore.getState().handoffs).toHaveLength(107);
    expect(useAppStore.getState().handoffsTotal).toBe(107);
    expect(new Set(useAppStore.getState().handoffs.map((h) => h.id)).size).toBe(107);
    expect(useAppStore.getState().handoffs.find((h) => h.id === 'h-3')?.deliveryStatus).toBe('delivered');
    expect(useAppStore.getState().handoffs[106]!.id).toBe('h-1');
  });

  it('2) WorkspaceFilesPanel decouples Back to search results (preserving query & scroll) from breadcrumb directory browsing', async () => {
    vi.useFakeTimers();
    const listMock = vi.spyOn(apiClient, 'listWorkspaceFiles').mockImplementation(async (_w, query) => {
      switch (query?.path) {
        case '':
          return filesListing('', [fileEntry('packages', 'directory'), fileEntry('README.md')]);
        case 'packages':
          return filesListing('packages', [fileEntry('packages/daemon', 'directory')]);
        case 'packages/daemon':
          return filesListing('packages/daemon', [fileEntry('packages/daemon/src', 'directory')]);
        case 'packages/daemon/src':
          return filesListing('packages/daemon/src', [
            fileEntry('packages/daemon/src/ptyManager.ts'),
            fileEntry('packages/daemon/src/server.ts'),
            fileEntry('packages/daemon/src/store.ts'),
          ]);
        default:
          return filesListing(query?.path ?? '', []);
      }
    });
    const searchMock = vi.spyOn(apiClient, 'searchWorkspaceFiles').mockResolvedValue({
      workspaceId: wsId,
      paneId: devPane.id,
      rootPath: workspace.repoPath,
      query: 'ptyManager',
      matches: [
        { path: 'packages/daemon/src/ptyManager.ts', name: 'ptyManager.ts', dir: 'packages/daemon/src' },
      ],
      truncated: false,
      source: 'git',
      generatedAt: timestamp,
    } satisfies WorkspaceFileSearchResponse);
    vi.spyOn(apiClient, 'readWorkspaceFileContent').mockResolvedValue(
      filePreview('packages/daemon/src/ptyManager.ts', 'export class PtyManager {}'),
    );

    try {
      await act(async () => {
        root.render(
          createElement(WorkspaceFilesPanel, {
            workspaceId: wsId,
            paneId: devPane.id,
            paneName: devPane.name,
            contextPath: workspace.repoPath,
          }),
        );
      });

      const filterInput = byId<HTMLInputElement>('workspace-files-filter');
      const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      await act(async () => {
        setVal.call(filterInput, 'ptyManager');
        filterInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(160);
      });
      expect(searchMock).toHaveBeenCalledTimes(1);

      const treeEl = byId('workspace-files-tree');
      treeEl.scrollTop = 180;

      const hit = q<HTMLButtonElement>(
        '[data-testid="workspace-files-search-result"][data-path="packages/daemon/src/ptyManager.ts"]',
      )!;
      await act(async () => hit.click());

      // Back button explicitly labels "Back to search results"
      const backBtn = byId('workspace-file-back');
      expect(backBtn.getAttribute('aria-label')).toBe('Back to search results');
      expect(backBtn.textContent).toContain('Back to search results');

      // Clicking Back preserves search query, search results, focus, AND scrollTop
      await act(async () => backBtn.click());
      expect(byId<HTMLInputElement>('workspace-files-filter').value).toBe('ptyManager');
      expect(q('[data-testid="workspace-files-search-results"]')).not.toBeNull();
      expect(byId('workspace-files-tree').scrollTop).toBe(180);
      expect(document.activeElement).toBe(
        q('[data-testid="workspace-files-search-result"][data-path="packages/daemon/src/ptyManager.ts"]'),
      );

      // Re-open from search results, then click parent directory breadcrumb -> clears search & shows sibling files!
      await act(async () => {
        q<HTMLButtonElement>(
          '[data-testid="workspace-files-search-result"][data-path="packages/daemon/src/ptyManager.ts"]',
        )!.click();
      });
      const parentCrumb = q<HTMLButtonElement>(
        '[data-testid="workspace-file-breadcrumb"][data-path="packages/daemon/src"]',
      )!;
      await act(async () => parentCrumb.click());
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(byId<HTMLInputElement>('workspace-files-filter').value).toBe('');
      expect(q('[data-testid="workspace-files-search-results"]')).toBeNull();
      expect(listMock).toHaveBeenCalledWith(wsId, expect.objectContaining({ path: 'packages/daemon/src' }));
      expect(q('[data-testid="workspace-files-entry"][data-path="packages/daemon/src/server.ts"]')).not.toBeNull();
      expect(q('[data-testid="workspace-files-entry"][data-path="packages/daemon/src/store.ts"]')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('3) ChangesCompanionDrawer displays untracked 400-line & 64 KiB truncation notices and opens the file directly in Files viewer', async () => {
    const changesResponse: WorkspaceGitChangesResponse = {
      workspaceId: wsId,
      paneId: devPane.id,
      cwd: workspace.repoPath,
      branch: 'main',
      headSha: 'abc1234',
      clean: false,
      totalAdditions: 400,
      totalDeletions: 0,
      truncated: false,
      generatedAt: timestamp,
      files: [
        {
          path: 'logs/long-401.txt',
          indexStatus: '?',
          worktreeStatus: '?',
          status: 'untracked',
          staged: false,
          unstaged: true,
          additions: 400,
          deletions: 0,
          isBinary: false,
          previewTruncated: true,
          previewTruncatedReason: 'line_limit',
          previewLines: 400,
          totalLines: 401,
          fileSizeBytes: 8000,
          hunks: [
            {
              header: '@@ -0,0 +1,400 @@ (untracked)',
              oldStart: 0,
              oldLines: 0,
              newStart: 1,
              newLines: 400,
              lines: [{ kind: 'add', content: 'line 1', oldLineNumber: null, newLineNumber: 1 }],
            },
          ],
        },
        {
          path: 'logs/huge-70kb.txt',
          indexStatus: '?',
          worktreeStatus: '?',
          status: 'untracked',
          staged: false,
          unstaged: true,
          additions: 0,
          deletions: 0,
          isBinary: false,
          hunks: [],
          previewTruncated: true,
          previewTruncatedReason: 'size_limit',
          previewByteLimit: 64 * 1024,
          fileSizeBytes: 72 * 1024,
        },
        {
          path: 'logs/raw.bin',
          indexStatus: '?',
          worktreeStatus: '?',
          status: 'untracked',
          staged: false,
          unstaged: true,
          additions: 0,
          deletions: 0,
          isBinary: true,
          hunks: [],
          fileSizeBytes: 72 * 1024,
        },
      ],
    };

    const getChangesSpy = vi
      .spyOn(apiClient, 'getWorkspaceGitChanges')
      .mockResolvedValue(changesResponse);
    vi.spyOn(apiClient, 'listWorkspaceFiles').mockResolvedValue(
      filesListing('', [fileEntry('logs', 'directory')]),
    );
    const readFileSpy = vi
      .spyOn(apiClient, 'readWorkspaceFileContent')
      .mockImplementation(async (_w, query) => filePreview(query.path, `Full contents of ${query.path}`));

    useAppStore.setState({ changesDrawerOpen: true, companionDrawerTab: 'changes' });
    await act(async () => root.render(createElement(ChangesCompanionDrawer)));

    // 1. 401-line untracked file is auto-expanded (<= 3 files) and shows 400/401 range + Open in Files button
    const lineBanner = q('[data-testid="untracked-preview-truncated"][data-reason="line_limit"]')!;
    expect(lineBanner.textContent).toContain('Showing first 400 of 401 lines');

    // 2. Binary untracked file expands as binary without text truncation notice
    const binRow = byId('changes-file-logs/raw.bin');
    await act(async () => binRow.querySelector('button')!.click());
    expect(binRow.textContent).toContain('Binary file — inline preview unavailable');
    expect(binRow.querySelector('[data-testid="untracked-preview-truncated"]')).toBeNull();

    // 3. > 64 KiB untracked text file expands immediately with size_limit reason and does NOT re-fetch changes
    const hugeRow = byId('changes-file-logs/huge-70kb.txt');
    const callsBeforeExpand = getChangesSpy.mock.calls.length;
    await act(async () => hugeRow.querySelector('button')!.click());
    expect(getChangesSpy.mock.calls.length).toBe(callsBeforeExpand);
    const sizeBanner = hugeRow.querySelector('[data-testid="untracked-preview-truncated"][data-reason="size_limit"]')!;
    expect(sizeBanner.textContent).toContain('72 KB');
    expect(sizeBanner.textContent).toContain('64 KB');

    // Clicking "Open in Files" on 401-line banner opens logs/long-401.txt directly
    const lineOpenBtn = lineBanner.querySelector<HTMLButtonElement>('[data-testid="untracked-open-file-viewer"]')!;
    await act(async () => lineOpenBtn.click());
    expect(useAppStore.getState().companionDrawerTab).toBe('files');
    expect(readFileSpy).toHaveBeenCalledWith(
      wsId,
      expect.objectContaining({ path: 'logs/long-401.txt', paneId: devPane.id }),
    );
    expect(byId('workspace-file-code-text').textContent).toBe('Full contents of logs/long-401.txt');

    // Switch back to Changes and click "Open in Files" on > 64 KiB untracked file -> opens logs/huge-70kb.txt directly
    await act(async () => {
      useAppStore.getState().openCompanionDrawer('changes');
    });
    const hugeRowAgain = byId('changes-file-logs/huge-70kb.txt');
    await act(async () => hugeRowAgain.querySelector('button')!.click());
    const openBtn = hugeRowAgain.querySelector<HTMLButtonElement>('[data-testid="untracked-open-file-viewer"]')!;
    await act(async () => openBtn.click());
    expect(useAppStore.getState().companionDrawerTab).toBe('files');
    expect(readFileSpy).toHaveBeenCalledWith(
      wsId,
      expect.objectContaining({ path: 'logs/huge-70kb.txt', paneId: devPane.id }),
    );
    expect(byId('workspace-file-code-text').textContent).toBe('Full contents of logs/huge-70kb.txt');
  });

  it('3b) WorkspaceFilesPanel continues reading >128 KiB untracked text via offsetBytes to reach full EOF content and handles retry on error', async () => {
    const totalSize = 165_020;
    const part1 = 'line-1\nline-2\n';
    const part2 = 'line-3\nEOF_MARKER_165KB\n';

    const changesResponse: WorkspaceGitChangesResponse = {
      workspaceId: wsId,
      paneId: devPane.id,
      cwd: workspace.repoPath,
      branch: 'main',
      headSha: 'abc1234',
      clean: false,
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
      generatedAt: timestamp,
      files: [
        {
          path: 'logs/huge-165kb.txt',
          indexStatus: '?',
          worktreeStatus: '?',
          status: 'untracked',
          staged: false,
          unstaged: true,
          additions: 0,
          deletions: 0,
          isBinary: false,
          hunks: [],
          previewTruncated: true,
          previewTruncatedReason: 'size_limit',
          previewByteLimit: 64 * 1024,
          fileSizeBytes: totalSize,
        },
      ],
    };

    vi.spyOn(apiClient, 'getWorkspaceGitChanges').mockResolvedValue(changesResponse);
    vi.spyOn(apiClient, 'listWorkspaceFiles').mockResolvedValue(
      filesListing('', [fileEntry('logs', 'directory')]),
    );
    const readFileSpy = vi
      .spyOn(apiClient, 'readWorkspaceFileContent')
      .mockResolvedValueOnce({
        ...filePreview('logs/huge-165kb.txt', part1),
        sizeBytes: totalSize,
        truncated: true,
        offsetBytes: 0,
        nextOffsetBytes: 131_072,
      })
      .mockRejectedValueOnce(new Error('Temporary read failure'))
      .mockResolvedValueOnce({
        ...filePreview('logs/huge-165kb.txt', part2),
        sizeBytes: totalSize,
        truncated: false,
        offsetBytes: 131_072,
        nextOffsetBytes: totalSize,
      });

    useAppStore.setState({ changesDrawerOpen: true, companionDrawerTab: 'changes' });
    await act(async () => root.render(createElement(ChangesCompanionDrawer)));

    const hugeRow = byId('changes-file-logs/huge-165kb.txt');
    await act(async () => hugeRow.querySelector('button')!.click());
    await act(async () =>
      hugeRow.querySelector<HTMLButtonElement>('[data-testid="untracked-open-file-viewer"]')!.click(),
    );

    // Initial preview is capped at 128 KiB and exposes the bounded continuation button
    expect(byId('workspace-file-truncated').textContent).toContain('131,072 B');
    expect(byId('workspace-file-truncated').textContent).toContain('165,020 B');
    expect(byId('workspace-file-load-more').textContent).toContain('Load remaining');
    expect(byId('workspace-file-code-text').textContent).not.toContain('EOF_MARKER_165KB');

    // First continuation attempt fails -> preserves initial preview & shows inline alert
    await clickId('workspace-file-load-more');
    expect(byId('workspace-file-load-more-error').textContent).toContain('Unable to load more');
    expect(byId('workspace-file-code-text').textContent).toBe(part1);

    // Retry succeeds via offsetBytes=131072 -> reaches EOF, updates line count, removes truncation banner
    await clickId('workspace-file-load-more');
    expect(readFileSpy).toHaveBeenLastCalledWith(
      wsId,
      expect.objectContaining({
        path: 'logs/huge-165kb.txt',
        paneId: devPane.id,
        maxBytes: 256 * 1024,
        offsetBytes: 131_072,
      }),
    );
    expect(q('[data-testid="workspace-file-truncated"]')).toBeNull();
    expect(byId('workspace-file-metadata').textContent).toContain('4 lines shown');
    expect(byId('workspace-file-code-text').textContent).toBe(part1 + part2);
  });

  it('3c) WorkspaceFilesPanel preserves preview when continuation returns null/binary, slides bounded 4 MiB windows to EOF for >4 MiB logs, and supports Back to start', async () => {
    const fourMiB = 4 * 1024 * 1024; // 4,194,304
    const totalSize = fourMiB + 395 * 1024; // 4,598,784 (~4.59 MB)
    const win1End = fourMiB - 2; // Simulate a 3-byte UTF-8 char straddling exact 4 MiB cap!
    const win2Mid = win1End + 256 * 1024;

    vi.spyOn(apiClient, 'listWorkspaceFiles').mockResolvedValue(
      filesListing('', [fileEntry('build.log', 'file', totalSize)]),
    );

    let failNextAsBinary = true;
    const readFileSpy = vi
      .spyOn(apiClient, 'readWorkspaceFileContent')
      .mockImplementation(async (_w, query) => {
        const offset = query.offsetBytes ?? 0;
        const maxBytes = query.maxBytes ?? 128 * 1024;
        if (offset === 0) {
          return {
            ...filePreview('build.log', 'WIN1_START_LINE\n'),
            sizeBytes: totalSize,
            truncated: true,
            offsetBytes: 0,
            nextOffsetBytes: 128 * 1024,
          };
        }
        if (offset === 128 * 1024 && failNextAsBinary) {
          failNextAsBinary = false;
          return {
            ...filePreview('build.log', ''),
            isBinary: true,
            content: null,
            lineCount: undefined,
            sizeBytes: totalSize,
            truncated: true,
            offsetBytes: offset,
            nextOffsetBytes: offset,
          };
        }
        if (offset < win1End) {
          const next = Math.min(win1End, offset + maxBytes);
          return {
            ...filePreview('build.log', `WIN1_CHUNK_${offset}\n`),
            sizeBytes: totalSize,
            truncated: true,
            offsetBytes: offset,
            nextOffsetBytes: next,
          };
        }
        if (offset === win1End) {
          return {
            ...filePreview('build.log', 'WIN2_FIRST_LINE_汉\n'),
            sizeBytes: totalSize,
            truncated: true,
            offsetBytes: offset,
            nextOffsetBytes: win2Mid,
          };
        }
        return {
          ...filePreview('build.log', 'WIN2_TAIL_LINE\nBUILD_LOG_EOF_MARKER_459MB\n'),
          sizeBytes: totalSize,
          truncated: false,
          offsetBytes: offset,
          nextOffsetBytes: totalSize,
        };
      });

    await act(async () => {
      root.render(
        createElement(WorkspaceFilesPanel, {
          workspaceId: wsId,
          paneId: devPane.id,
          paneName: devPane.name,
          contextPath: workspace.repoPath,
          initialFileOpen: { path: 'build.log', seq: 1 },
        }),
      );
    });

    expect(byId('workspace-file-code-text').textContent).toBe('WIN1_START_LINE\n');

    // 1. Unexpected binary/null continuation response must preserve already-loaded text and surface inline error
    await clickId('workspace-file-load-more');
    expect(byId('workspace-file-load-more-error').textContent).toContain('Unable to load more');
    expect(byId('workspace-file-code-text').textContent).toBe('WIN1_START_LINE\n');

    // 2. Continue inside Window 1 up to the 4 MiB boundary (stopping 2 bytes early for multibyte char)
    let clicks = 0;
    while (byId('workspace-file-load-more').getAttribute('data-window-mode') === 'append') {
      await clickId('workspace-file-load-more');
      clicks++;
      expect(clicks).toBeLessThan(20);
    }

    // At window cap (4,194,302 bytes, <8 bytes remaining before 4 MiB): offers bounded sliding next-window button
    const capBanner = byId('workspace-file-truncated');
    expect(capBanner.getAttribute('data-window-start')).toBe('0');
    expect(capBanner.getAttribute('data-window-end')).toBe(String(win1End));
    expect(capBanner.textContent).toContain('0–4,194,302');
    expect(capBanner.textContent).toContain('4,598,784 B');
    expect(capBanner.textContent).toContain('4.0 MB');

    const nextWindowBtn = byId('workspace-file-load-more');
    expect(nextWindowBtn.getAttribute('data-window-mode')).toBe('next-window');
    expect(nextWindowBtn.textContent).toContain('Load next window');

    // 3. Click "Load next window" -> replaces Window 1 content cleanly with Window 2 starting at win1End
    await clickId('workspace-file-load-more');
    expect(readFileSpy).toHaveBeenLastCalledWith(
      wsId,
      expect.objectContaining({
        path: 'build.log',
        paneId: devPane.id,
        offsetBytes: win1End,
        maxBytes: 256 * 1024,
      }),
    );
    expect(byId('workspace-file-code-text').textContent).toBe('WIN2_FIRST_LINE_汉\n');
    expect(byId('workspace-file-code-text').textContent).not.toContain('WIN1_START_LINE');
    expect(byId('workspace-file-truncated').getAttribute('data-window-start')).toBe(String(win1End));
    expect(byId('workspace-file-truncated').getAttribute('data-window-end')).toBe(String(win2Mid));
    expect(byId('workspace-file-truncated').textContent).toContain('4,194,302–4,456,446');
    expect(byId('workspace-file-load-more').getAttribute('data-window-mode')).toBe('append');
    expect(byId('workspace-file-load-more').textContent).toContain('Load remaining');
    expect(q('[data-testid="workspace-file-back-to-start"]')).not.toBeNull();

    // 4. Load remaining tail inside Window 2 -> reaches EOF and retains window range + Back to start button
    await clickId('workspace-file-load-more');
    expect(q('[data-testid="workspace-file-truncated"]')).toBeNull();
    expect(q('[data-testid="workspace-file-load-more"]')).toBeNull();
    const eofWindowBanner = byId('workspace-file-window');
    expect(eofWindowBanner.getAttribute('data-window-start')).toBe(String(win1End));
    expect(eofWindowBanner.getAttribute('data-window-end')).toBe(String(totalSize));
    expect(eofWindowBanner.getAttribute('data-at-eof')).toBe('true');
    expect(eofWindowBanner.textContent).toContain('4,194,302–4,598,784');
    expect(eofWindowBanner.textContent).toContain('end of file');
    expect(byId('workspace-file-code-text').textContent).toBe(
      'WIN2_FIRST_LINE_汉\nWIN2_TAIL_LINE\nBUILD_LOG_EOF_MARKER_459MB\n',
    );

    // 5. Click "Back to start" -> reloads byte 0, restores Window 1 prefix, keeps focus inside viewer
    await clickId('workspace-file-back-to-start');
    expect(byId('workspace-file-code-text').textContent).toBe('WIN1_START_LINE\n');
    expect(byId('workspace-file-truncated').getAttribute('data-window-start')).toBe('0');
    expect(q('[data-testid="workspace-file-back-to-start"]')).toBeNull();
    expect(document.activeElement).toBe(byId('workspace-file-back'));
  });

  it('4) PatrolsView focuses its single empty-state CTA on presets and shows enabled patrols before the first run', async () => {
    useAppStore.setState({ patrols: [], recentPatrolRuns: [], tasks: [] });
    await act(async () => root.render(createElement(PatrolsView)));

    // Empty state offers one primary create button without empty metrics or history.
    expect(host.querySelectorAll('[data-testid="new-patrol-button"]')).toHaveLength(1);
    expect(q('[data-testid="patrols-empty-state"]')).not.toBeNull();
    expect(q('[data-testid="patrol-roi-strip"]')).toBeNull();
    expect(q('[data-testid="patrol-runs-list"]')).toBeNull();

    // Clicking the single empty CTA opens PatrolModal focused directly on starter presets
    await clickId('new-patrol-button');
    expect(q('[data-testid="patrol-modal"]')).not.toBeNull();
    expect(document.activeElement).toBe(byId('patrol-preset-git-status-watch'));
    await clickId('patrol-cancel-button');

    // Enabling a patrol makes the metrics strip available before the first run.
    const p1 = makePatrol('pat-1', 'Health Check');
    await act(async () => {
      useAppStore.setState({ patrols: [p1], recentPatrolRuns: [] });
    });
    expect(host.querySelectorAll('[data-testid="new-patrol-button"]')).toHaveLength(1);
    expect(byId('patrol-stat-enabled').textContent).toBe('1');
    expect(byId('patrol-stat-triggered').textContent).toBe('0');
    expect(q('[data-testid="patrol-runs-list"]')).not.toBeNull();

    const checkedAt = new Date().toISOString();
    await act(async () => {
      useAppStore.setState({ recentPatrolRuns: [makePatrolRun('run-1', p1.id, { startedAt: checkedAt, finishedAt: checkedAt })] });
    });
    expect(q('[data-testid="patrol-roi-strip"]')).not.toBeNull();
    expect(byId('patrol-quiet-rate-value').textContent).toBe('100%');
  });

  it('5) Clicking Patrols inbox findings jumps to Board filtered by source=patrol + status=inbox matching exact count with one-click clear', async () => {
    const tPatrolInbox1 = makeTask('t-1', { seq: 1, title: 'Patrol Inbox 1', source: 'patrol', status: 'inbox' });
    const tPatrolInbox2 = makeTask('t-2', { seq: 2, title: 'Patrol Inbox 2', source: 'patrol', status: 'inbox' });
    const tPatrolActive = makeTask('t-3', { seq: 3, title: 'Patrol Active', source: 'patrol', status: 'active' });
    const tManualInbox = makeTask('t-4', { seq: 4, title: 'Manual Inbox', source: 'manual', status: 'inbox' });
    const tPatrolArchived = makeTask('t-5', {
      seq: 5,
      title: 'Archived Patrol Inbox',
      source: 'patrol',
      status: 'inbox',
      archived: true,
    });

    useAppStore.setState({
      activeView: 'settings', settingsTab: 'patrols',
      tasks: [tPatrolInbox1, tPatrolInbox2, tPatrolActive, tManualInbox, tPatrolArchived],
      patrols: [makePatrol('pat-1', 'Health')],
    });

    await act(async () => root.render(createElement(PatrolsView)));
    const link = byId('patrols-inbox-findings-link');
    expect(link.textContent).toContain('2 inbox finding(s)');
    await act(async () => link.click());

    expect(useAppStore.getState().activeView).toBe('board');
    expect(useAppStore.getState().boardFilterPreset).toMatchObject({
      workspaceId: wsId,
      source: 'patrol',
      status: 'inbox',
    });

    // Mount BoardView and verify preset is applied & visible unarchived cards equal 2
    await act(async () => root.render(createElement(BoardView, { newTaskModalOpen: false })));
    expect(byId('board-active-filter-source').textContent).toContain('Patrol');
    expect(byId('board-active-filter-status').textContent).toContain('Inbox');
    expect(byId('board-filter-results').textContent).toContain('2 on the board');

    // Only the 2 unarchived patrol inbox cards appear in the active lanes
    expect(q('[data-testid="patrol-finding-t-1"]')).not.toBeNull();
    expect(q('[data-testid="patrol-finding-t-2"]')).not.toBeNull();
    expect(q('[data-testid="task-card-t-3"]')).toBeNull();
    expect(q('[data-testid="task-card-t-4"]')).toBeNull();

    // One-click prominent clear restores all 4 unarchived tasks
    await clickId('board-toolbar-clear-filters');
    expect(q('[data-testid="board-active-filter-bar"]')).toBeNull();
    expect(q('[data-testid="task-card-t-3"]')).not.toBeNull();
    expect(q('[data-testid="task-card-t-4"]')).not.toBeNull();
  });

  it('6) PatrolsView narrow run history hides secondary columns on <34rem while keeping patrol name, outcome, and keyboard inspect accessible', async () => {
    const p1 = makePatrol('pat-1', 'API Health');
    const p2 = makePatrol('pat-2', 'Disk Guard');
    const r1 = makePatrolRun('r-1', p1.id, { outcome: 'triggered', outputSnippet: 'CPU spike 92%', durationMs: 120 });
    const r2 = makePatrolRun('r-2', p2.id, { outcome: 'error', exitCode: 2, error: 'Probe failed', durationMs: 85 });

    useAppStore.setState({ patrols: [p1, p2], recentPatrolRuns: [r1, r2] });
    await act(async () => root.render(createElement(PatrolsView)));

    const headers = Array.from(host.querySelectorAll('thead th'));
    // Time (0), Duration (3), Output (4) are hidden on narrow container and revealed at @[34rem]
    expect(headers[0]!.className).toContain('hidden');
    expect(headers[0]!.className).toContain('@[34rem]:table-cell');
    expect(headers[3]!.className).toContain('hidden');
    expect(headers[4]!.className).toContain('hidden');
    // Patrol (1), Outcome (2), Inspect (5) remain always visible
    expect(headers[1]!.className).not.toContain('hidden');
    expect(headers[2]!.className).not.toContain('hidden');
    expect(headers[5]!.className).not.toContain('hidden');

    const btn1 = byId<HTMLButtonElement>('patrol-run-view-r-1');
    const btn2 = byId<HTMLButtonElement>('patrol-run-view-r-2');
    expect(btn1.getAttribute('aria-label')).toContain('API Health');
    expect(btn1.getAttribute('aria-label')).toContain('triggered');
    expect(btn2.getAttribute('aria-label')).toContain('Disk Guard');
    expect(btn2.getAttribute('aria-label')).toContain('error');

    // Keyboard/click opening r-2 exposes secondary fields inside inspector
    btn2.focus();
    await act(async () => btn2.click());
    const modal = byId('patrol-output-modal');
    expect(modal.textContent).toContain('Disk Guard');
    expect(modal.textContent).toContain('Exit 2');
    expect(modal.textContent).toContain('85ms');
    expect(modal.textContent).toContain('Probe failed');
  });

  it('7) PatrolModal guards unsaved manual edits on Esc, backdrop click, and preset switch while allowing clean close/switch and IME composition', async () => {
    const onClose = vi.fn();

    // 7a. Clean new form: preset switching without manual edits & clean Esc/backdrop close require NO confirmation
    await act(async () =>
      root.render(createElement(PatrolModal, { open: true, editingPatrol: null, onClose })),
    );
    await clickId('patrol-preset-git-status-watch');
    await clickId('patrol-preset-http-endpoint');
    expect(q('[data-testid="confirm-dialog"]')).toBeNull();
    expect(byId<HTMLInputElement>('patrol-url-input').value).toBe('http://127.0.0.1:3000/health');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(q('[data-testid="confirm-dialog"]')).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);

    // Re-mount fresh PatrolModal for dirty-draft tests
    onClose.mockClear();
    await act(async () => root.render(null));
    await act(async () =>
      root.render(createElement(PatrolModal, { open: true, editingPatrol: null, onClose })),
    );

    const nameInput = byId<HTMLInputElement>('patrol-name-input');
    const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setVal.call(nameInput, 'My Custom Patrol');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // 7b. IME composition Escape must NOT close and must NOT open confirm dialog
    await act(async () => {
      nameInput.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      nameInput.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      nameInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }),
      );
      nameInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(q('[data-testid="confirm-dialog"]')).toBeNull();

    // 7c. Normal Escape opens confirmation -> Keep editing preserves input
    await act(async () => {
      nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(byId('confirm-dialog').textContent).toContain('Discard unsaved patrol changes?');
    await clickId('confirm-dialog-cancel');
    expect(q('[data-testid="confirm-dialog"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(byId<HTMLInputElement>('patrol-name-input').value).toBe('My Custom Patrol');

    // 7d. Switching preset on dirty form opens preset confirmation -> Keep editing preserves input -> Confirm applies preset
    await clickId('patrol-preset-git-status-watch');
    expect(byId('confirm-dialog').textContent).toContain('Replace edits with preset?');
    await clickId('confirm-dialog-cancel');
    expect(byId<HTMLInputElement>('patrol-name-input').value).toBe('My Custom Patrol');

    await clickId('patrol-preset-git-status-watch');
    await clickId('confirm-dialog-confirm');
    expect(q('[data-testid="confirm-dialog"]')).toBeNull();
    expect(byId<HTMLInputElement>('patrol-name-input').value).toBe('Git Working Tree Watch');

    // After applying preset cleanly, edit again and test backdrop click -> Keep editing -> Confirm discard & close
    await act(async () => {
      setVal.call(nameInput, 'Edited After Preset');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const backdrop = byId('patrol-modal');
    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    expect(byId('confirm-dialog').textContent).toContain('Discard unsaved patrol changes?');
    await clickId('confirm-dialog-cancel');
    expect(byId<HTMLInputElement>('patrol-name-input').value).toBe('Edited After Preset');

    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    await clickId('confirm-dialog-confirm');
    expect(onClose).toHaveBeenCalledTimes(1);

    // 7e. Edit mode: clean closes immediately; manually edited warns, reverting back to initial allows direct close
    onClose.mockClear();
    const existing = makePatrol('pat-edit', 'Existing Probe');
    await act(async () => root.render(null));
    await act(async () =>
      root.render(createElement(PatrolModal, { open: true, editingPatrol: existing, onClose })),
    );
    await clickId('patrol-cancel-button');
    expect(q('[data-testid="confirm-dialog"]')).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);

    onClose.mockClear();
    const editNameInput = byId<HTMLInputElement>('patrol-name-input');
    await act(async () => {
      setVal.call(editNameInput, 'Renamed Probe');
      editNameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await clickId('patrol-cancel-button');
    expect(byId('confirm-dialog').textContent).toContain('Discard unsaved patrol changes?');
    await clickId('confirm-dialog-cancel');
    expect(onClose).not.toHaveBeenCalled();

    // Reverting to original value makes form clean again
    await act(async () => {
      setVal.call(editNameInput, existing.name);
      editNameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await clickId('patrol-cancel-button');
    expect(q('[data-testid="confirm-dialog"]')).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
