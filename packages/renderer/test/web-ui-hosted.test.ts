// @vitest-environment happy-dom
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_ROUTES,
  WS_TICKET_SUBPROTOCOL_PREFIX,
  type Alert,
  type MergePreview,
  type PrPreview,
  type Task,
  type TaskDiffResponse,
  type WorkspaceConfig,
} from '@24hours/shared';
import { App } from '../src/App';
import { apiClient, DaemonApiClient } from '../src/api/client';
import { buildWsUrl, DaemonWsClient, wsClient } from '../src/api/ws';
import { BoardView } from '../src/components/board/BoardView';
import { AlertsPopover } from '../src/components/layout/AlertsPopover';
import { TopBar } from '../src/components/layout/TopBar';
import { isHostedWebOrigin, resetWorkspaceSync, resolveInitialDaemonUrl, useAppStore } from '../src/store/appStore';

const timestamp = '2026-12-07T12:00:00.000Z';
const initialState = useAppStore.getState();

let host: HTMLDivElement;
let root: Root;

function makeWorkspace(id = 'ws-mobile', name = 'Mobile Squad'): WorkspaceConfig {
  return {
    id,
    name,
    repoPath: `/tmp/${id}`,
    defaultBranch: 'main',
    worktreeEnabled: true,
    maxReviewRounds: 2,
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    verifyCommands: [],
    autoStartPanes: false,
    patrols: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    panes: [
      {
        id: 'pane-dev-1',
        workspaceId: id,
        name: 'Dev',
        role: 'dev',
        adapterId: 'shell',
        permissionScope: 'workspace-write',
        autoRestart: false,
        persistent: false,
        order: 0,
      },
    ],
  };
}

function makeReadyTask(workspaceId = 'ws-mobile'): Task {
  return {
    id: 'task-ready-1',
    workspaceId,
    seq: 7,
    title: 'Ship hosted Web UI auth',
    description: 'Enable opt-in remote Web UI with HttpOnly cookies and WS tickets.',
    status: 'ready',
    priority: 'high',
    source: 'manual',
    labels: ['security'],
    branchName: '24h/hosted-web-ui',
    worktreePath: `/tmp/${workspaceId}/.24hours/worktrees/task-ready-1`,
    verifiedSha: 'abc1234def5678901234567890abcdef12345678',
    reviewedSha: 'abc1234def5678901234567890abcdef12345678',
    archived: false,
    reviewRound: 1,
    maxReviewRounds: 2,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function makeMergePreview(workspaceId = 'ws-mobile', taskId = 'task-ready-1'): MergePreview {
  return {
    taskId,
    workspaceId,
    sourceBranch: '24h/hosted-web-ui',
    targetBranch: 'main',
    worktreePath: `/tmp/${workspaceId}/.24hours/worktrees/${taskId}`,
    headSha: 'abc1234def5678901234567890abcdef12345678',
    targetSha: '1112223334445556667778889990001112223334',
    verifiedSha: 'abc1234def5678901234567890abcdef12345678',
    reviewedSha: 'abc1234def5678901234567890abcdef12345678',
    shaMatchesVerification: true,
    shaMatchesReview: true,
    verificationOptional: false,
    canMerge: true,
    hasWorktreeChanges: false,
    hasMainRepoChanges: false,
    aheadCount: 2,
    behindCount: 0,
    canFastForward: true,
    conflictFiles: [],
    mergeAuthority: 'human',
    diffStat: ' 1 file changed, 12 insertions(+)',
    filesChanged: [{ path: 'src/webUi.ts', insertions: 12, deletions: 0, status: 'A' }],
    warnings: [],
  };
}

function makePrPreview(workspaceId = 'ws-mobile', taskId = 'task-ready-1'): PrPreview {
  return {
    taskId,
    workspaceId,
    sourceBranch: '24h/hosted-web-ui',
    baseBranch: 'main',
    worktreePath: `/tmp/${workspaceId}/.24hours/worktrees/${taskId}`,
    headSha: 'abc1234def5678901234567890abcdef12345678',
    aheadCount: 2,
    behindCount: 0,
    hasWorktreeChanges: false,
    verifiedSha: 'abc1234def5678901234567890abcdef12345678',
    reviewedSha: 'abc1234def5678901234567890abcdef12345678',
    shaMatchesVerification: true,
    shaMatchesReview: true,
    verificationOptional: false,
    reviewRequiredForReadyPr: false,
    ghAvailable: true,
    ghVersion: 'gh version 2.65.0',
    ghAuthenticated: true,
    ghStatusCode: 'ready',
    remotes: [
      {
        name: 'origin',
        fetchUrl: 'https://github.com/acme/24hours.git',
        pushUrl: 'https://github.com/acme/24hours.git',
      },
    ],
    defaultRemote: 'origin',
    suggestedTitle: 'Ship hosted Web UI auth',
    suggestedBody: '## Summary\n\nHosted Web UI auth',
    canExport: true,
    canExportDraft: true,
    blockers: [],
    warnings: [],
  };
}

function makeTaskDiff(): TaskDiffResponse {
  return {
    taskId: 'task-ready-1',
    baseSha: '1112223334445556667778889990001112223334',
    headSha: 'abc1234def5678901234567890abcdef12345678',
    truncated: false,
    totalFiles: 1,
    files: [
      {
        path: 'src/webUi.ts',
        status: 'A',
        insertions: 2,
        deletions: 0,
        isBinary: false,
        hunks: [
          {
            header: '@@ -0,0 +1,2 @@',
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: 2,
            lines: [
              { type: 'add', content: 'export const hosted = true;', newLineNumber: 1 },
              { type: 'add', content: 'export const cookie = "24h_session";', newLineNumber: 2 },
            ],
          },
        ],
      },
    ],
  };
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.body.querySelector<T>(`[data-testid="${id}"]`);
  if (!el) throw new Error(`Missing [data-testid="${id}"]`);
  return el;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('Hosted remote Web UI renderer adaptation, WS ticket auth, logout & 390x844 mobile closure', () => {
  beforeEach(() => {
    vi.spyOn(apiClient, 'workspaceRecovery').mockResolvedValue({ merges: [], deliveries: [] });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    useAppStore.setState(initialState);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
    resetWorkspaceSync();
    useAppStore.setState(initialState);
  });

  it('detects hosted Web UI origins, passes credentials: same-origin on fetch, and uses one-time WS tickets without ?token= URLs', async () => {
    expect(
      isHostedWebOrigin({
        protocol: 'https:',
        origin: 'https://24h.example.com',
        hostname: '24h.example.com',
        port: '',
      }),
    ).toBe(true);
    expect(
      isHostedWebOrigin({
        protocol: 'http:',
        origin: 'http://192.168.1.25:24042',
        hostname: '192.168.1.25',
        port: '24042',
      }),
    ).toBe(true);
    expect(
      isHostedWebOrigin({
        protocol: 'http:',
        origin: 'http://127.0.0.1:24042',
        hostname: '127.0.0.1',
        port: '24042',
      }),
    ).toBe(true);
    expect(
      isHostedWebOrigin({
        protocol: 'http:',
        origin: 'http://localhost:5173',
        hostname: 'localhost',
        port: '5173',
      }),
    ).toBe(false);
    expect(
      isHostedWebOrigin({
        protocol: 'file:',
        origin: 'null',
        hostname: '',
        port: '',
      }),
    ).toBe(false);

    // Without the hosted meta marker, standard-port localhost remains local/test mode for Vite/Vitest compatibility
    expect(
      isHostedWebOrigin({
        protocol: 'https:',
        origin: 'https://localhost',
        hostname: 'localhost',
        port: '',
      }),
    ).toBe(false);

    // Hosted origin takes precedence over stale localStorage daemonUrl override
    const origLocation = window.location;
    window.localStorage.setItem('24hours:daemonUrl', 'http://stale-override.example.com:24042');
    Object.defineProperty(window, 'location', {
      value: {
        protocol: 'https:',
        origin: 'https://remote.24hours.dev',
        hostname: 'remote.24hours.dev',
        port: '',
        reload: vi.fn(),
      },
      configurable: true,
    });
    try {
      expect(resolveInitialDaemonUrl()).toBe('https://remote.24hours.dev');
    } finally {
      Object.defineProperty(window, 'location', { value: origLocation, configurable: true });
      window.localStorage.removeItem('24hours:daemonUrl');
    }

    // With daemon-injected `<meta name="24hours-hosted" content="1">`, standard-port loopback
    // reverse proxies (`https://localhost` / `http://localhost`) bind strictly to their own origin
    const hostedMeta = document.createElement('meta');
    hostedMeta.setAttribute('name', '24hours-hosted');
    hostedMeta.setAttribute('content', '1');
    document.head.appendChild(hostedMeta);
    window.localStorage.setItem('24hours:daemonUrl', 'http://127.0.0.1:24042');
    Object.defineProperty(window, 'location', {
      value: {
        protocol: 'https:',
        origin: 'https://localhost',
        hostname: 'localhost',
        port: '',
        reload: vi.fn(),
      },
      configurable: true,
    });
    try {
      expect(
        isHostedWebOrigin({
          protocol: 'https:',
          origin: 'https://localhost',
          hostname: 'localhost',
          port: '',
        }),
      ).toBe(true);
      expect(
        isHostedWebOrigin({
          protocol: 'http:',
          origin: 'http://localhost',
          hostname: 'localhost',
          port: '',
        }),
      ).toBe(true);
      expect(
        isHostedWebOrigin({
          protocol: 'file:',
          origin: 'null',
          hostname: '',
          port: '',
        }),
      ).toBe(false);
      expect(resolveInitialDaemonUrl()).toBe('https://localhost');
    } finally {
      hostedMeta.remove();
      Object.defineProperty(window, 'location', { value: origLocation, configurable: true });
      window.localStorage.removeItem('24hours:daemonUrl');
    }

    // DaemonApiClient sends credentials: 'same-origin' on all requests
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ authRequired: true, authenticated: true, webUiEnabled: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const client = new DaemonApiClient('https://remote.24hours.dev');
    await client.getAuthSession();
    expect(fetchSpy).toHaveBeenCalledWith(
      `https://remote.24hours.dev${API_ROUTES.AUTH_SESSION}`,
      expect.objectContaining({ credentials: 'same-origin' }),
    );

    // buildWsUrl NEVER appends ?token=
    expect(buildWsUrl('https://remote.24hours.dev/')).toBe('wss://remote.24hours.dev/ws');

    // DaemonWsClient exchanges Bearer token for one-time WS ticket via POST /api/auth/ws-ticket
    // and connects via Sec-WebSocket-Protocol (zero ?token= in WS URL)
    const createdSockets: Array<{ url: string; protocols?: string | string[] }> = [];
    class FakeWebSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(url: string, protocols?: string | string[]) {
        createdSockets.push({ url, protocols });
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }
    const origWs = globalThis.WebSocket;
    Object.defineProperty(globalThis, 'WebSocket', {
      value: FakeWebSocket,
      configurable: true,
      writable: true,
    });
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ticket: 'one-time-ticket-abcdef1234567890',
          expiresAt: timestamp,
          ttlMs: 30_000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    try {
      const ws = new DaemonWsClient();
      // 1. Same-origin cookie mode (empty authToken) -> connects directly with no ?token=
      ws.connect('https://remote.24hours.dev', '');
      expect(createdSockets[0]).toEqual({
        url: 'wss://remote.24hours.dev/ws',
        protocols: undefined,
      });

      // 2. Bearer token mode -> exchanges for one-time WS ticket & passes via Sec-WebSocket-Protocol
      ws.connect('https://remote.24hours.dev', 'bearer-secret-xyz');
      await flush();
      expect(fetchSpy).toHaveBeenLastCalledWith(
        `https://remote.24hours.dev${API_ROUTES.AUTH_WS_TICKET}`,
        expect.objectContaining({
          method: 'POST',
          credentials: 'same-origin',
          headers: expect.objectContaining({
            Authorization: 'Bearer bearer-secret-xyz',
          }),
        }),
      );
      expect(createdSockets[1]).toEqual({
        url: 'wss://remote.24hours.dev/ws',
        protocols: [`${WS_TICKET_SUBPROTOCOL_PREFIX}one-time-ticket-abcdef1234567890`],
      });
      expect(createdSockets[1]!.url).not.toContain('token=');
      ws.disconnect();
    } finally {
      Object.defineProperty(globalThis, 'WebSocket', {
        value: origWs,
        configurable: true,
        writable: true,
      });
    }
  });

  it('completes the narrow mobile (390x844) workflow: Alerts -> Merge Gate -> Diff -> Local Merge & GitHub PR Export, plus hosted Sign Out', async () => {
    const ws = makeWorkspace();
    const task = makeReadyTask(ws.id);
    const mergeReadyAlert: Alert = {
      id: 'alert-merge-ready-1',
      workspaceId: ws.id,
      kind: 'merge_ready',
      severity: 'info',
      title: 'Task #7 Ready to Merge',
      message: 'Verification and review passed on 24h/hosted-web-ui',
      taskId: task.id,
      acknowledged: false,
      createdAt: timestamp,
    };

    // Simulate 390x844 narrow mobile browser viewport
    const origWidth = window.innerWidth;
    const origHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });

    const disconnectSpy = vi.spyOn(wsClient, 'disconnect').mockImplementation(() => {});
    const logoutSpy = vi.spyOn(apiClient, 'logout').mockResolvedValue({ ok: true });
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({
      task,
      events: [],
      handoffs: [],
    });
    vi.spyOn(apiClient, 'getMergePreview').mockResolvedValue({
      preview: makeMergePreview(ws.id, task.id),
    });
    vi.spyOn(apiClient, 'getTaskDiff').mockResolvedValue(makeTaskDiff());
    vi.spyOn(apiClient, 'getTaskPrPreview').mockResolvedValue({
      preview: makePrPreview(ws.id, task.id),
    });
    const exportPrSpy = vi.spyOn(apiClient, 'exportTaskPr').mockResolvedValue({
      result: {
        ok: true,
        prUrl: 'https://github.com/acme/24hours/pull/110',
        prNumber: 110,
        draft: false,
        alreadyExisted: false,
        remote: 'origin',
        sourceBranch: task.branchName!,
        baseBranch: 'main',
        headSha: task.verifiedSha!,
        pushed: true,
      },
      task: {
        ...task,
        prUrl: 'https://github.com/acme/24hours/pull/110',
        prNumber: 110,
        prDraft: false,
      },
    });
    const mergeSpy = vi.spyOn(apiClient, 'mergeTask').mockResolvedValue({
      result: {
        ok: true,
        taskId: task.id,
        strategy: 'merge',
        sourceBranch: task.branchName!,
        targetBranch: 'main',
        mergedSha: 'deadbeef1234567890abcdef1234567890abcdef',
        cleanedWorktree: true,
        deletedBranch: true,
      },
      task: {
        ...task,
        status: 'done',
        mergedSha: 'deadbeef1234567890abcdef1234567890abcdef',
      },
    });

    useAppStore.setState({
      ...initialState,
      locale: 'zh-CN',
      daemonUrl: 'https://remote.24hours.dev',
      workspaces: [ws],
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      tasks: [task],
      alerts: [mergeReadyAlert],
      panes: [],
      handoffs: [],
      activeView: 'panes',
      webAuthSession: {
        authRequired: true,
        authenticated: true,
        webUiEnabled: true,
      },
    });

    function MobileShellHarness() {
      const activeView = useAppStore((s) => s.activeView);
      return createElement(
        'div',
        { className: 'flex h-[844px] w-[390px] flex-col overflow-hidden' },
        createElement(TopBar, {
          onQuickNewTask: () => {},
          onOpenCommandPalette: () => {},
          onOpenMobileNav: () => {},
        }),
        activeView === 'board' ? createElement(BoardView, { newTaskModalOpen: false }) : null,
        createElement(AlertsPopover, null),
      );
    }

    try {
      await act(async () => {
        root.render(createElement(MobileShellHarness));
      });
      await flush();

      // 1. Mobile TopBar shows unread alerts badge (1) and hosted Logout button
      expect(byId('topbar-mobile-alerts-count').textContent).toBe('1');
      expect(byId('topbar-logout')).toBeTruthy();

      // 2. Tap mobile Alerts bell -> AlertsPopover opens -> tap merge_ready alert -> opens Board + Merge Gate
      await act(async () => {
        byId('topbar-mobile-alerts').click();
      });
      await flush();
      expect(byId('alerts-popover')).toBeTruthy();

      await act(async () => {
        byId('alert-open-task-alert-merge-ready-1').click();
      });
      await flush();

      expect(useAppStore.getState().activeView).toBe('board');
      expect(byId('merge-gate-card')).toBeTruthy();

      // 3. Inspect diff viewer on 390px viewport (expand if collapsed)
      if (!document.body.querySelector('[data-testid="diff-viewer"]')) {
        await act(async () => {
          byId('diff-file-toggle-0').click();
        });
        await flush();
      }
      expect(byId('diff-viewer').textContent).toContain('export const hosted = true;');

      // 4. Trigger human-explicit GitHub PR export from scrollable Merge Gate footer
      await act(async () => {
        byId('pr-export-toggle').click();
      });
      await flush();
      await act(async () => {
        byId('pr-export-confirm-button').click();
      });
      await flush();
      expect(exportPrSpy).toHaveBeenCalledWith(
        ws.id,
        task.id,
        expect.objectContaining({
          confirmHumanApproval: true,
          expectedHeadSha: task.verifiedSha,
        }),
      );

      // 5. Collapse PR panel and complete human local merge approval
      await act(async () => {
        byId('pr-export-toggle').click();
      });
      await act(async () => {
        byId('merge-approve-start').click();
      });
      await act(async () => {
        byId('confirm-merge-button').click();
      });
      await flush();
      expect(mergeSpy).toHaveBeenCalledWith(
        ws.id,
        task.id,
        expect.objectContaining({
          expectedHeadSha: task.verifiedSha,
        }),
      );

      // 6. Tap hosted Sign Out button -> disconnects WS, calls POST /api/auth/logout, clears authenticated flag
      await act(async () => {
        byId('topbar-logout').click();
      });
      await flush();
      expect(disconnectSpy).toHaveBeenCalled();
      expect(logoutSpy).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().webAuthSession?.authenticated).toBe(false);
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: origWidth, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: origHeight, configurable: true });
    }
  });

  it('hides work while signing out, rejects stale session reads, and reconciles a lost response on retry', async () => {
    const original = window.location;
    const reload = vi.fn();
    Object.defineProperty(window, 'location', {
      value: { protocol: 'https:', origin: 'https://workbench.invalid', hostname: 'workbench.invalid', port: '', reload },
      configurable: true,
    });
    const session = { authRequired: true, authenticated: true, webUiEnabled: true };
    const stale = Promise.withResolvers<typeof session>();
    const first = Promise.withResolvers<{ ok: true }>();
    const logout = vi.spyOn(apiClient, 'logout').mockReturnValueOnce(first.promise).mockRejectedValue(new Error('lost response'));
    vi.spyOn(apiClient, 'getAuthSession').mockReturnValueOnce(stale.promise).mockResolvedValueOnce(session)
      .mockResolvedValueOnce({ ...session, authenticated: false });
    vi.spyOn(wsClient, 'disconnect').mockImplementation(() => {});
    try {
      useAppStore.setState({ webAuthSession: session, daemonUrl: window.location.origin, locale: 'en' });
      const delayed = useAppStore.getState().fetchAuthSession();
      const pending = useAppStore.getState().logoutWebSession();
      await act(() => root.render(createElement(App)));
      expect(byId('web-session-exit').textContent).toContain('Signing out');
      expect(host.querySelector('[data-testid="app-shell"]')).toBeNull();
      await act(async () => { first.reject(new Error('offline')); await pending; });
      expect(byId('web-session-exit').textContent).toContain('Couldn’t confirm sign-out');
      expect(reload).not.toHaveBeenCalled();
      await act(async () => byId('session-exit-action').click());
      await flush();
      expect(logout).toHaveBeenCalledTimes(2);
      expect(reload).toHaveBeenCalledTimes(1);
      await act(async () => { stale.resolve(session); await delayed; });
      expect(useAppStore.getState().webAuthSession?.authenticated).toBe(false);
      expect(useAppStore.getState().webSessionExit).toBe('signedOut');
    } finally {
      Object.defineProperty(window, 'location', { value: original, configurable: true });
    }
  });

  it('handles hosted session expiry via non-login 401 and WS 4001 with re-entrancy guard (disconnects WS, clears auth, reloads once without reconnect loop)', async () => {
    const origLocation = window.location;
    const reloadSpy = vi.fn();
    Object.defineProperty(window, 'location', {
      value: {
        protocol: 'https:',
        origin: 'https://remote.24hours.dev',
        hostname: 'remote.24hours.dev',
        port: '',
        reload: reloadSpy,
      },
      configurable: true,
    });

    const createdSockets: Array<{
      url: string;
      readyState: number;
      onclose: ((ev: { code?: number; reason?: string }) => void) | null;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
      close = vi.fn(() => {
        this.readyState = 3;
      });
      send() {}
      constructor(public url: string) {
        createdSockets.push(this);
      }
    }
    const origWs = globalThis.WebSocket;
    Object.defineProperty(globalThis, 'WebSocket', {
      value: MockWebSocket,
      configurable: true,
      writable: true,
    });

    const disconnectSpy = vi.spyOn(wsClient, 'disconnect').mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const unsubUnauth = apiClient.onUnauthorized(() => {
      useAppStore.getState().handleSessionExpired();
    });
    const unsubWsAuth = wsClient.onAuthFailure(() => {
      useAppStore.getState().handleSessionExpired();
    });

    try {
      apiClient.setConfig('https://remote.24hours.dev', '');
      useAppStore.setState({
        ...initialState,
        daemonUrl: 'https://remote.24hours.dev',
        webAuthSession: {
          authRequired: true,
          authenticated: true,
          webUiEnabled: true,
        },
      });

      // 1. A 401 from POST /api/auth/login MUST NOT trigger session-expiry reload
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { code: 'INVALID_CREDENTIALS', message: 'Invalid token' } }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      await expect(apiClient.login('wrong-token')).rejects.toThrow();
      expect(reloadSpy).not.toHaveBeenCalled();
      expect(useAppStore.getState().webAuthSession?.authenticated).toBe(true);

      // 2. A 401 from an authenticated API endpoint triggers single re-entrancy-guarded session expiry
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Expired' } }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      await expect(apiClient.listWorkspaces()).rejects.toThrow();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().webAuthSession?.authenticated).toBe(false);
      expect(reloadSpy).toHaveBeenCalledTimes(1);

      // 3. Concurrent second 401 is ignored by re-entrancy guard (no duplicate reload or disconnect)
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Expired again' } }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      await expect(apiClient.listWorkspaces()).rejects.toThrow();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(reloadSpy).toHaveBeenCalledTimes(1);

      // 4. Dedicated DaemonWsClient handles WS close 4001 without scheduling reconnect loops
      resetWorkspaceSync();
      reloadSpy.mockClear();
      disconnectSpy.mockClear();
      useAppStore.setState({
        ...initialState,
        daemonUrl: 'https://remote.24hours.dev',
        webAuthSession: {
          authRequired: true,
          authenticated: true,
          webUiEnabled: true,
        },
      });

      const localWs = new DaemonWsClient();
      const authFailures: Array<{ code: number; reason?: string }> = [];
      localWs.onAuthFailure((ev) => {
        authFailures.push(ev);
        useAppStore.getState().handleSessionExpired();
      });
      localWs.connect('https://remote.24hours.dev', '');
      expect(createdSockets).toHaveLength(1);
      createdSockets[0]!.onclose?.({ code: 4001, reason: 'Session revoked' });

      expect(authFailures).toEqual([{ code: 4001, reason: 'Session revoked' }]);
      expect(localWs.getStatus()).toBe('disconnected');
      expect(useAppStore.getState().webAuthSession?.authenticated).toBe(false);
      expect(reloadSpy).toHaveBeenCalledTimes(1);

      // 5. Bearer WS ticket 401 also halts reconnects and emits auth failure
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Bad token' } }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      localWs.connect('https://remote.24hours.dev', 'expired-bearer');
      await flush();
      expect(localWs.getStatus()).toBe('disconnected');
      expect(authFailures).toHaveLength(2);
      expect(authFailures[1]!.code).toBe(4001);
    } finally {
      unsubUnauth();
      unsubWsAuth();
      Object.defineProperty(globalThis, 'WebSocket', {
        value: origWs,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(window, 'location', { value: origLocation, configurable: true });
    }
  });
});
