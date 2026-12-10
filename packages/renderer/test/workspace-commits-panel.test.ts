// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_ROUTES,
  type WorkspaceGitChangeFile,
  type WorkspaceGitCommitDetailResponse,
  type WorkspaceGitCommitsResponse,
  type WorkspaceGitCommitSummary,
  type WsServerEvent,
} from '@24hours/shared';
import { ApiClientError, apiClient, DaemonApiClient } from '../src/api/client';
import { wsClient } from '../src/api/ws';
import { COMPANION_AUTO_REFRESH_THROTTLE_MS } from '../src/components/panes/companionRefresh';
import { WorkspaceCommitsPanel } from '../src/components/panes/WorkspaceCommitsPanel';
import { useAppStore } from '../src/store/appStore';

const timestamp = '2026-12-01T02:00:00.000Z';
const panel = {
  workspaceId: 'ws-alpha',
  defaultBranch: 'main',
  paneId: 'pane-dev',
  paneName: 'Dev',
  contextPath: '/tmp/alpha-repo',
};

const sha1 = '1111111111111111111111111111111111111111';
const sha2 = '2222222222222222222222222222222222222222';
const sha3 = '3333333333333333333333333333333333333333';

function makeCommit(overrides: Partial<WorkspaceGitCommitSummary> = {}): WorkspaceGitCommitSummary {
  const sha = overrides.sha ?? sha1;
  return {
    sha,
    shortSha: sha.slice(0, 7),
    subject: 'Implement feature',
    body: '',
    authorName: 'Alice',
    authorEmail: 'alice@example.com',
    authoredAt: timestamp,
    parents: [sha2],
    isMerge: false,
    filesChanged: 2,
    additions: 12,
    deletions: 4,
    ...overrides,
  };
}

function makeCommitsPage(
  commits: WorkspaceGitCommitSummary[],
  overrides: Partial<WorkspaceGitCommitsResponse> = {},
): WorkspaceGitCommitsResponse {
  return {
    workspaceId: panel.workspaceId,
    paneId: panel.paneId,
    cwd: panel.contextPath,
    scope: 'head',
    branch: 'feat/demo',
    headSha: commits[0]?.sha ?? '',
    commits,
    hasMore: false,
    generatedAt: timestamp,
    ...overrides,
  };
}

function makeDetail(
  commit: WorkspaceGitCommitSummary,
  files: WorkspaceGitChangeFile[],
  overrides: Partial<WorkspaceGitCommitDetailResponse> = {},
): WorkspaceGitCommitDetailResponse {
  return {
    workspaceId: panel.workspaceId,
    paneId: panel.paneId,
    cwd: panel.contextPath,
    commit,
    files,
    totalAdditions: files.reduce((s, f) => s + f.additions, 0),
    totalDeletions: files.reduce((s, f) => s + f.deletions, 0),
    truncated: false,
    generatedAt: timestamp,
    ...overrides,
  };
}

describe('DaemonApiClient git commits requests', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends GET with no-store, Authorization, AbortSignal, and exact query params', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(
      async () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = new DaemonApiClient('http://daemon.invalid', 'secret-tok');
    const { signal } = new AbortController();

    await client.getWorkspaceGitCommits('ws/1', {
      paneId: 'pane?1',
      limit: 20,
      skip: 10,
      scope: 'default',
      signal,
    });
    await client.getWorkspaceGitCommitDetail('ws/1', sha1, {
      paneId: 'pane?1',
      file: '文档/说明.md',
      maxBytes: 4096,
      maxLines: 80,
      signal,
    });

    const [[listUrl, listInit], [detailUrl, detailInit]] = fetchMock.mock.calls;
    expect(new URL(String(listUrl)).pathname).toBe(API_ROUTES.workspaceGitCommits('ws/1'));
    expect(Object.fromEntries(new URL(String(listUrl)).searchParams)).toEqual({
      paneId: 'pane?1',
      limit: '20',
      skip: '10',
      scope: 'default',
    });

    expect(new URL(String(detailUrl)).pathname).toBe(
      API_ROUTES.workspaceGitCommitDetail('ws/1', sha1),
    );
    expect(Object.fromEntries(new URL(String(detailUrl)).searchParams)).toEqual({
      paneId: 'pane?1',
      file: '文档/说明.md',
      maxBytes: '4096',
      maxLines: '80',
    });

    for (const init of [listInit, detailInit]) {
      expect(init?.signal).toBe(signal);
      expect(init?.cache).toBe('no-store');
      expect(init?.method ?? 'GET').toBe('GET');
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer secret-tok');
    }
  });
});

describe('WorkspaceCommitsPanel', () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalLocale = useAppStore.getState().locale;
  const listCommits = vi.fn<typeof apiClient.getWorkspaceGitCommits>();
  const getDetail = vi.fn<typeof apiClient.getWorkspaceGitCommitDetail>();

  function query<T extends HTMLElement = HTMLElement>(id: string) {
    return host.querySelector<T>(`[data-testid="${id}"]`);
  }

  function get<T extends HTMLElement = HTMLElement>(id: string) {
    const el = query<T>(id);
    if (!el) throw new Error(`Missing [data-testid="${id}"]`);
    return el;
  }

  async function render(props = panel) {
    await act(async () => root.render(createElement(WorkspaceCommitsPanel, props)));
  }

  async function click(id: string) {
    await act(async () => get(id).click());
  }

  /** 分支范围是 SegmentedControl 单选组，按 data-value 取选项 */
  function scopeOption(value: 'head' | 'default') {
    const el = host.querySelector<HTMLButtonElement>(`[data-testid="commits-scope"] [data-value="${value}"]`);
    if (!el) throw new Error(`Missing commits scope option ${value}`);
    return el;
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(apiClient, 'getWorkspaceGitCommits').mockImplementation(listCommits.mockReset());
    vi.spyOn(apiClient, 'getWorkspaceGitCommitDetail').mockImplementation(getDetail.mockReset());
    useAppStore.setState({ locale: 'en' });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useAppStore.setState({ locale: originalLocale });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders commits, paginates with SHA dedup, copies SHA without opening detail, and handles empty/error states', async () => {
    const consoleError = vi.spyOn(console, 'error');
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    const mergeCommit = makeCommit({
      sha: sha1,
      subject: 'Merge feat/login into main',
      parents: [sha2, sha3],
      isMerge: true,
      additions: 42,
      deletions: 7,
    });
    const normalCommit = makeCommit({
      sha: sha2,
      subject: 'Add unit tests',
      parents: [sha3],
      isMerge: false,
      additions: 15,
      deletions: 2,
    });
    const rootCommit = makeCommit({
      sha: sha3,
      subject: 'Initial root commit',
      parents: [],
      isMerge: false,
      additions: 100,
      deletions: 0,
    });

    listCommits
      .mockRejectedValueOnce(new ApiClientError(500, 'GIT_LOG_FAILED', 'boom'))
      .mockResolvedValueOnce(
        makeCommitsPage([mergeCommit, normalCommit], { hasMore: true, nextSkip: 2 }),
      )
      .mockResolvedValueOnce(
        // Overlapping normalCommit tests SHA deduplication on the same HEAD
        makeCommitsPage([normalCommit, rootCommit], { headSha: sha1, hasMore: false }),
      );

    try {
      await render();
      // Initial error state + retry
      expect(get('workspace-commits-error').textContent).toContain('boom');
      await click('workspace-commits-retry');

      expect(get('commits-branch-name').textContent).toBe('feat/demo');
      expect(get('commits-head-sha').textContent).toBe(sha1.slice(0, 7));
      expect(get(`commit-merge-badge-${sha1}`).textContent).toContain('Merge');
      expect(get(`commit-item-${sha1}`).textContent).toContain('+42');
      expect(get(`commit-item-${sha1}`).textContent).toContain('-7');
      expect(get(`commit-item-${sha1}`).querySelector('time')?.getAttribute('title')).toBeTruthy();

      // Clicking copy SHA copies full SHA and does NOT trigger opening commit detail
      await click(`commit-copy-${sha1}`);
      expect(writeText).toHaveBeenCalledWith(sha1);
      expect(query('workspace-commit-detail')).toBeNull();
      expect(getDetail).not.toHaveBeenCalled();

      // Load more appends deduplicated commits
      await click('commits-load-more');
      expect(listCommits).toHaveBeenLastCalledWith(panel.workspaceId, {
        paneId: panel.paneId,
        limit: 30,
        skip: 2,
        scope: 'head',
        signal: expect.any(AbortSignal),
      });
      const renderedRows = host.querySelectorAll('[data-commit-sha]');
      expect([...renderedRows].map((el) => el.getAttribute('data-commit-sha'))).toEqual([
        sha1,
        sha2,
        sha3,
      ]);
      expect(query('commits-load-more')).toBeNull();
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }

    // Empty repo state
    listCommits.mockResolvedValueOnce(makeCommitsPage([], { headSha: '', branch: 'main' }));
    await click('commits-refresh-btn');
    expect(get('workspace-commits-empty').textContent).toContain('No commits yet');
  });

  it('drills into commit detail, loads single-file diff on demand, shows rename/binary, and restores focus on Back', async () => {
    const commit = makeCommit({
      sha: sha1,
      subject: 'Refactor parser & assets',
      body: 'Detailed rationale line 1\nDetailed rationale line 2',
      parents: [sha2, sha3],
      isMerge: true,
    });
    const renamedFile: WorkspaceGitChangeFile = {
      path: 'src/new.ts',
      oldPath: 'src/old.ts',
      indexStatus: 'R',
      worktreeStatus: ' ',
      status: 'renamed',
      staged: false,
      unstaged: false,
      additions: 3,
      deletions: 1,
      isBinary: false,
    };
    const binaryFile: WorkspaceGitChangeFile = {
      path: 'assets/logo.png',
      indexStatus: 'A',
      worktreeStatus: ' ',
      status: 'added',
      staged: false,
      unstaged: false,
      additions: 0,
      deletions: 0,
      isBinary: true,
      hunks: [],
    };
    const loadedRenamedFile: WorkspaceGitChangeFile = {
      ...renamedFile,
      hunks: [
        {
          header: '@@ -1,2 +1,4 @@',
          oldStart: 1,
          oldLines: 2,
          newStart: 1,
          newLines: 4,
          lines: [
            { kind: 'del', content: 'oldLine()', oldLineNumber: 1, newLineNumber: null },
            { kind: 'add', content: 'newLine()', oldLineNumber: null, newLineNumber: 1 },
          ],
        },
      ],
    };

    listCommits.mockResolvedValueOnce(makeCommitsPage([commit]));
    getDetail
      .mockResolvedValueOnce(
        makeDetail(commit, [renamedFile, binaryFile], {
          truncated: true,
          truncatedReason: 'Diff exceeded limit',
        }),
      )
      .mockResolvedValueOnce(makeDetail(commit, [loadedRenamedFile]));

    await render();
    await click(`commit-item-${sha1}`);

    expect(document.activeElement).toBe(get('commit-detail-back'));
    expect(get('commit-detail-subject').textContent).toBe('Refactor parser & assets');
    expect(get('commit-detail-body').textContent).toContain('Detailed rationale line 2');
    expect(get('commit-detail-parents').textContent).toContain(sha2.slice(0, 7));
    expect(get('commit-detail-parents').textContent).toContain(sha3.slice(0, 7));
    expect(get('commit-detail-truncated').textContent).toContain('truncated');

    // Expand renamed file -> triggers on-demand single-file diff fetch
    await act(async () => {
      get('commit-file-src/new.ts').querySelector('button')!.click();
    });
    expect(getDetail).toHaveBeenLastCalledWith(panel.workspaceId, sha1, {
      paneId: panel.paneId,
      file: 'src/new.ts',
      signal: expect.any(AbortSignal),
    });
    expect(get('commit-file-src/new.ts').textContent).toContain('Renamed from src/old.ts');
    expect(get('commit-file-src/new.ts').textContent).toContain('newLine()');

    // Expand binary file -> no redundant API call, displays binary notice
    const callsBeforeBinary = getDetail.mock.calls.length;
    await act(async () => {
      get('commit-file-assets/logo.png').querySelector('button')!.click();
    });
    expect(getDetail).toHaveBeenCalledTimes(callsBeforeBinary);
    expect(get('commit-file-assets/logo.png').textContent).toContain('Binary file');

    // Back restores focus to the commit button
    await click('commit-detail-back');
    expect(query('workspace-commit-detail')).toBeNull();
    expect(document.activeElement).toBe(get(`commit-item-${sha1}`));
  });

  it('aborts in-flight requests and discards stale responses on scope/workspace/pane switch and renders zh-CN', async () => {
    const staleHead = Promise.withResolvers<WorkspaceGitCommitsResponse>();
    const freshDefault = Promise.withResolvers<WorkspaceGitCommitsResponse>();
    const pendingDetail = Promise.withResolvers<WorkspaceGitCommitDetailResponse>();

    useAppStore.setState({ locale: 'zh-CN' });
    listCommits
      .mockReturnValueOnce(staleHead.promise)
      .mockReturnValueOnce(freshDefault.promise)
      .mockResolvedValueOnce(
        makeCommitsPage([makeCommit({ sha: sha3, subject: '工作区 B 提交' })], {
          workspaceId: 'ws-beta',
          paneId: 'pane-review',
          branch: 'main',
        }),
      );
    getDetail.mockReturnValueOnce(pendingDetail.promise);

    await render();
    expect(scopeOption('head').textContent).toBe('当前分支');
    expect(scopeOption('default').textContent).toBe('主分支');
    expect(scopeOption('head').getAttribute('aria-checked')).toBe('true');

    // Switch scope while head request is still pending -> aborts head request
    await act(async () => scopeOption('default').click());
    expect(scopeOption('default').getAttribute('aria-checked')).toBe('true');
    expect(listCommits.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(listCommits.mock.calls[1]?.[1]?.scope).toBe('default');

    // Resolve stale head response after switching to default -> must be ignored!
    await act(async () => {
      staleHead.resolve(makeCommitsPage([makeCommit({ sha: sha1, subject: 'Stale HEAD commit' })]));
    });
    expect(host.textContent).not.toContain('Stale HEAD commit');

    // Resolve default response -> shown
    const defaultCommit = makeCommit({ sha: sha2, subject: '主分支最新提交' });
    await act(async () => {
      freshDefault.resolve(makeCommitsPage([defaultCommit], { scope: 'default', branch: 'main' }));
    });
    expect(get(`commit-item-${sha2}`).textContent).toContain('主分支最新提交');

    // Drill into commit detail (in-flight), then switch workspace/pane -> aborts detail request & resets state
    await click(`commit-item-${sha2}`);
    expect(getDetail.mock.calls[0]?.[2]?.signal?.aborted).toBe(false);

    await render({
      workspaceId: 'ws-beta',
      defaultBranch: 'main',
      paneId: 'pane-review',
      paneName: 'Review',
      contextPath: '/tmp/beta-repo',
    });
    expect(getDetail.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    expect(query('workspace-commit-detail')).toBeNull();
    expect(get(`commit-item-${sha3}`).textContent).toContain('工作区 B 提交');
  });

  it('resets and reloads from skip=0 instead of splicing histories when HEAD changes before Load More', async () => {
    const mainHead = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const mainOlder = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const otherHead = 'cccccccccccccccccccccccccccccccccccccccc';
    const otherOlder = 'dddddddddddddddddddddddddddddddddddddddd';

    const mainC1 = makeCommit({ sha: mainHead, subject: 'Main commit 1', parents: [mainOlder] });
    const mainC2 = makeCommit({ sha: mainOlder, subject: 'Main commit 2', parents: [] });
    const otherC1 = makeCommit({ sha: otherHead, subject: 'Other branch head', parents: [otherOlder] });
    const otherC2 = makeCommit({ sha: otherOlder, subject: 'Other branch base', parents: [] });

    const page2Deferred = Promise.withResolvers<WorkspaceGitCommitsResponse>();
    listCommits
      .mockResolvedValueOnce(
        makeCommitsPage([mainC1, mainC2], {
          branch: 'main',
          headSha: mainHead,
          hasMore: true,
          nextSkip: 2,
        }),
      )
      .mockReturnValueOnce(page2Deferred.promise)
      .mockResolvedValueOnce(
        makeCommitsPage([otherC1, otherC2], {
          branch: 'feature/other',
          headSha: otherHead,
          hasMore: false,
        }),
      );

    await render();
    expect(get('commits-branch-name').textContent).toBe('main');
    expect(get('commits-head-sha').textContent).toBe(mainHead.slice(0, 7));

    // Trigger Load More and assert button is disabled while in-flight
    await click('commits-load-more');
    expect(get<HTMLButtonElement>('commits-load-more').disabled).toBe(true);

    // Resolve append response with a different headSha (branch was switched in git)
    await act(async () => {
      page2Deferred.resolve(
        makeCommitsPage([otherC2], {
          branch: 'feature/other',
          headSha: otherHead,
          hasMore: false,
        }),
      );
    });

    // Panel must have triggered a fresh skip=0 load and never spliced main + feature/other commits
    expect(listCommits).toHaveBeenCalledTimes(3);
    expect(listCommits).toHaveBeenLastCalledWith(panel.workspaceId, {
      paneId: panel.paneId,
      limit: 30,
      skip: 0,
      scope: 'head',
      signal: expect.any(AbortSignal),
    });
    expect(get('commits-branch-name').textContent).toBe('feature/other');
    expect(get('commits-head-sha').textContent).toBe(otherHead.slice(0, 7));
    const renderedShas = [...host.querySelectorAll('[data-commit-sha]')].map((el) =>
      el.getAttribute('data-commit-sha'),
    );
    expect(renderedShas).toEqual([otherHead, otherOlder]);
    expect(host.textContent).not.toContain('Main commit 1');
    expect(host.textContent).not.toContain('Main commit 2');
  });

  it('renders shallow_boundary, missing_objects, and statsUnavailable notices in en and zh-CN', async () => {
    const boundaryCommit = makeCommit({
      sha: sha1,
      subject: 'Shallow tip commit',
      parents: [sha2],
      filesChanged: undefined,
      additions: undefined,
      deletions: undefined,
    });
    const partialCommit = makeCommit({
      sha: sha2,
      subject: 'Partial clone commit',
      parents: [sha3],
      filesChanged: undefined,
      additions: undefined,
      deletions: undefined,
    });
    const missingBlobFile: WorkspaceGitChangeFile = {
      path: 'src/app.ts',
      indexStatus: 'M',
      worktreeStatus: ' ',
      status: 'modified',
      staged: false,
      unstaged: false,
      additions: 0,
      deletions: 0,
      isBinary: false,
    };

    listCommits.mockResolvedValue(
      makeCommitsPage([boundaryCommit, partialCommit], { statsUnavailable: true }),
    );
    getDetail
      .mockResolvedValueOnce(
        makeDetail(boundaryCommit, [], {
          diffUnavailable: true,
          diffUnavailableReason: 'shallow_boundary',
        }),
      )
      .mockResolvedValueOnce(
        makeDetail(partialCommit, [missingBlobFile], {
          diffUnavailable: true,
          diffUnavailableReason: 'missing_objects',
        }),
      )
      .mockResolvedValueOnce(
        makeDetail(partialCommit, [missingBlobFile], {
          diffUnavailable: true,
          diffUnavailableReason: 'missing_objects',
        }),
      );

    await render();
    expect(get('commits-stats-unavailable').textContent).toContain('partial clone');

    // 范围切换是 SegmentedControl 单选组：触屏 44 的点击区由组件统一提供
    expect(get('commits-scope').getAttribute('role')).toBe('radiogroup');
    expect(scopeOption('head').getAttribute('role')).toBe('radio');
    expect(scopeOption('default').getAttribute('role')).toBe('radio');

    // Open shallow boundary commit -> shows shallow_boundary banner, suppresses "No changed files"
    await click(`commit-item-${sha1}`);
    const shallowBanner = get('commit-detail-diff-unavailable');
    expect(shallowBanner.getAttribute('data-reason')).toBe('shallow_boundary');
    expect(shallowBanner.textContent).toContain('shallow clone boundary');
    expect(query('commit-detail-no-files')).toBeNull();
    expect(get('commit-detail-parents').textContent).toContain(sha2.slice(0, 7));

    // Switch to zh-CN and verify localized copy
    await act(async () => {
      useAppStore.setState({ locale: 'zh-CN' });
    });
    expect(get('commit-detail-diff-unavailable').textContent).toContain('浅克隆边界');

    // Back and open partial-clone commit with missing_objects
    await click('commit-detail-back');
    expect(get('commits-stats-unavailable').textContent).toContain('部分克隆');
    await click(`commit-item-${sha2}`);
    const partialBanner = get('commit-detail-diff-unavailable');
    expect(partialBanner.getAttribute('data-reason')).toBe('missing_objects');
    expect(partialBanner.textContent).toContain('未在本地检出');

    // Expand file in partial clone -> displays per-file missing_objects notice
    await act(async () => {
      get('commit-file-src/app.ts').querySelector('button')!.click();
    });
    expect(get('commit-file-diff-unavailable').textContent).toContain('未在本地检出');
  });

  it('handles prototype-property filenames (constructor, toString) and prioritizes single-file truncated notice over empty hunks', async () => {
    const commit = makeCommit({ sha: sha1, subject: 'Special filenames & huge single file' });
    const ctorFile: WorkspaceGitChangeFile = {
      path: 'constructor',
      indexStatus: 'A',
      worktreeStatus: ' ',
      status: 'added',
      staged: false,
      unstaged: false,
      additions: 2,
      deletions: 0,
      isBinary: false,
    };
    const toStringFile: WorkspaceGitChangeFile = {
      path: 'toString',
      indexStatus: 'M',
      worktreeStatus: ' ',
      status: 'modified',
      staged: false,
      unstaged: false,
      additions: 1,
      deletions: 1,
      isBinary: false,
    };
    const hugeSingleFile: WorkspaceGitChangeFile = {
      path: 'huge.json',
      indexStatus: 'M',
      worktreeStatus: ' ',
      status: 'modified',
      staged: false,
      unstaged: false,
      additions: 5000,
      deletions: 0,
      isBinary: false,
    };

    const loadedCtorFile: WorkspaceGitChangeFile = {
      ...ctorFile,
      hunks: [
        {
          header: '@@ -0,0 +1,1 @@',
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 1,
          lines: [{ kind: 'add', content: 'ctor body line', oldLineNumber: null, newLineNumber: 1 }],
        },
      ],
    };

    listCommits.mockResolvedValueOnce(makeCommitsPage([commit]));
    getDetail
      .mockResolvedValueOnce(makeDetail(commit, [ctorFile, toStringFile, hugeSingleFile], { truncated: true }))
      .mockResolvedValueOnce(makeDetail(commit, [loadedCtorFile]))
      .mockResolvedValueOnce(
        makeDetail(commit, [{ ...hugeSingleFile, hunks: [] }], {
          truncated: true,
          truncatedReason: 'Diff exceeded maxBytes',
        }),
      );

    await render();
    await click(`commit-item-${sha1}`);

    // Both prototype-property filenames must render with exact paths (never "undefined")
    expect(get('commit-file-constructor').textContent).toContain('constructor');
    expect(get('commit-file-toString').textContent).toContain('toString');
    expect(query('commit-file-undefined')).toBeNull();

    // Expanding "constructor" fetches its single-file diff and renders hunks
    await act(async () => {
      get('commit-file-constructor').querySelector('button')!.click();
    });
    expect(getDetail).toHaveBeenCalledWith(panel.workspaceId, sha1, {
      paneId: panel.paneId,
      file: 'constructor',
      signal: expect.any(AbortSignal),
    });
    expect(get('commit-file-constructor').textContent).toContain('ctor body line');

    // Expanding huge single-file truncated with empty hunks shows truncated notice, NOT "No diff hunks"
    await act(async () => {
      get('commit-file-huge.json').querySelector('button')!.click();
    });
    expect(get('commit-file-truncated-only').textContent).toContain('truncated');
    expect(get('commit-file-huge.json').textContent).not.toContain('No diff hunks');
  });

  it('auto-refreshes commit history on throttled WS events without clobbering in-flight requests and cleans up on unmount', async () => {
    vi.useFakeTimers();
    const listeners = new Set<(event: WsServerEvent) => void>();
    vi.spyOn(wsClient, 'onEvent').mockImplementation((listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    });

    const initialCommit = makeCommit({ sha: sha2, subject: 'Initial commit' });
    const latestCommit = makeCommit({ sha: sha1, subject: 'Fresh landed commit' });
    const pendingRefresh = Promise.withResolvers<WorkspaceGitCommitsResponse>();

    listCommits
      .mockResolvedValueOnce(makeCommitsPage([initialCommit]))
      .mockReturnValueOnce(pendingRefresh.promise)
      .mockResolvedValueOnce(makeCommitsPage([latestCommit, initialCommit]));

    try {
      await render();
      expect(listCommits).toHaveBeenCalledTimes(1);
      expect(get(`commit-item-${sha2}`).textContent).toContain('Initial commit');

      const emit = (event: WsServerEvent) => {
        for (const listener of listeners) listener(event);
      };

      // Burst of events coalesces to 1 throttled refresh
      act(() => {
        emit({ type: 'board:updated', workspaceId: panel.workspaceId, reason: 'task_merged', ts: timestamp });
        emit({ type: 'board:updated', workspaceId: panel.workspaceId, reason: 'task_updated', ts: timestamp });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(COMPANION_AUTO_REFRESH_THROTTLE_MS); });
      expect(listCommits).toHaveBeenCalledTimes(2);
      const inFlightSignal = listCommits.mock.calls[1]?.[1]?.signal;
      expect(inFlightSignal?.aborted).toBe(false);

      // Event during in-flight fetch never aborts it; schedules trailing refresh after completion
      act(() => {
        emit({ type: 'board:updated', workspaceId: panel.workspaceId, reason: 'task_merged', ts: timestamp });
      });
      expect(inFlightSignal?.aborted).toBe(false);
      expect(listCommits).toHaveBeenCalledTimes(2);

      await act(async () => {
        pendingRefresh.resolve(makeCommitsPage([initialCommit]));
        await Promise.resolve();
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(COMPANION_AUTO_REFRESH_THROTTLE_MS); });
      expect(listCommits).toHaveBeenCalledTimes(3);
      expect(get(`commit-item-${sha1}`).textContent).toContain('Fresh landed commit');

      // Queue another refresh then unmount -> timer cleared, no stale fetch fires
      act(() => {
        emit({ type: 'board:updated', workspaceId: panel.workspaceId, reason: 'task_merged', ts: timestamp });
      });
      await act(async () => { root.render(null); });
      await act(async () => { await vi.advanceTimersByTimeAsync(COMPANION_AUTO_REFRESH_THROTTLE_MS * 2); });
      expect(listCommits).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('records pending refresh when throttle timer fires during commit detail view and refreshes upon returning to list', async () => {
    vi.useFakeTimers();
    const listeners = new Set<(event: WsServerEvent) => void>();
    vi.spyOn(wsClient, 'onEvent').mockImplementation((listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    });

    const initialCommit = makeCommit({ sha: sha2, subject: 'Before detail' });
    const newerCommit = makeCommit({ sha: sha1, subject: 'Landed while viewing detail' });

    listCommits
      .mockResolvedValueOnce(makeCommitsPage([initialCommit]))
      .mockResolvedValueOnce(makeCommitsPage([newerCommit, initialCommit]));
    getDetail.mockResolvedValueOnce(makeDetail(initialCommit, []));

    try {
      await render();
      expect(listCommits).toHaveBeenCalledTimes(1);

      // WS event schedules throttle timer while still on list
      act(() => {
        for (const listener of listeners) {
          listener({ type: 'board:updated', workspaceId: panel.workspaceId, reason: 'task_merged', ts: timestamp });
        }
      });

      // User enters commit detail BEFORE the throttle timer expires
      await click(`commit-item-${sha2}`);
      expect(get('workspace-commit-detail')).toBeTruthy();

      // Timer expires while viewing detail -> must NOT fetch list yet, must record pendingAutoRefresh
      await act(async () => { await vi.advanceTimersByTimeAsync(COMPANION_AUTO_REFRESH_THROTTLE_MS + 100); });
      expect(listCommits).toHaveBeenCalledTimes(1);

      // Returning to list triggers refresh and surfaces the newer HEAD commit
      await click('commit-detail-back');
      await act(async () => { await vi.advanceTimersByTimeAsync(COMPANION_AUTO_REFRESH_THROTTLE_MS + 100); });
      expect(listCommits).toHaveBeenCalledTimes(2);
      expect(get(`commit-item-${sha1}`).textContent).toContain('Landed while viewing detail');
    } finally {
      vi.useRealTimers();
    }
  });
});
