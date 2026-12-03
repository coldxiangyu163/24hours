// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CreateTaskRequest,
  PaneConfig,
  PatrolConfig,
  PatrolRun,
  Task,
  WorkspaceConfig,
  WorkspaceGitCommitsResponse,
} from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { BoardView } from '../src/components/board/BoardView';
import { NewTaskModal } from '../src/components/board/NewTaskModal';
import { OnboardingEmptyState } from '../src/components/layout/OnboardingEmptyState';
import { ShortcutsAboutModal } from '../src/components/layout/ShortcutsAboutModal';
import { WorkspaceCommitsPanel } from '../src/components/panes/WorkspaceCommitsPanel';
import { PatrolsView, formatExactPatrolTimestamp } from '../src/components/patrols/PatrolsView';
import { SquadSection } from '../src/components/settings/SquadSection';
import { useAppStore } from '../src/store/appStore';

const TS = '2026-06-01T11:55:00.000Z';
const initialState = useAppStore.getState();

function makePane(
  workspaceId: string,
  id: string,
  name: string,
  role: PaneConfig['role'],
  order: number,
  tab?: string,
): PaneConfig {
  return {
    id,
    workspaceId,
    name,
    role,
    adapterId: 'claude',
    permissionScope: role === 'dev' ? 'workspace-write' : 'read-only',
    autoRestart: false,
    persistent: true,
    order,
    ...(tab ? { tab } : {}),
  };
}

function makeWorkspace(id: string, name: string, panes?: PaneConfig[]): WorkspaceConfig {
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
    createdAt: TS,
    updatedAt: TS,
    panes: panes ?? [
      makePane(id, `${id}-dev`, 'Dev', 'dev', 0, 'Main'),
      makePane(id, `${id}-advisor`, 'Advisor', 'advisor', 1, 'Main'),
      makePane(id, `${id}-review`, 'Review', 'review', 2, 'Review'),
    ],
  };
}

function makeTask(workspaceId: string, payload: CreateTaskRequest, id: string, seq: number): Task {
  return {
    id,
    seq,
    workspaceId,
    description: '',
    status: 'inbox',
    priority: 'medium',
    source: 'manual',
    labels: [],
    archived: false,
    reviewRound: 0,
    maxReviewRounds: 2,
    createdAt: TS,
    updatedAt: TS,
    ...payload,
  };
}

describe('Task #72 P3 secondary entrypoints and polish (6 items)', () => {
  let host: HTMLDivElement;
  let root: Root;

  const q = <T extends HTMLElement = HTMLElement>(selector: string): T | null =>
    host.querySelector<T>(selector);
  const byId = <T extends HTMLElement = HTMLElement>(id: string): T => {
    const el = q<T>(`[data-testid="${id}"]`);
    if (!el) throw new Error(`Missing [data-testid="${id}"]`);
    return el;
  };
  const clickId = async (id: string) => {
    await act(async () => {
      byId(id).click();
    });
  };
  const setControlValue = async (
    el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
    value: string,
  ) => {
    await act(async () => {
      Reflect.set(Object.getPrototypeOf(el), 'value', value, el);
      el.dispatchEvent(
        new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }),
      );
    });
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    useAppStore.setState({
      ...initialState,
      locale: 'en',
      pushToast: vi.fn(),
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    useAppStore.setState(initialState, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('1) Onboarding & NewWorkspace remove internal jargon, differentiate templates by who develops/reviews, and preview launching terminals while collapsed', async () => {
    useAppStore.setState({
      locale: 'zh-CN',
      adapters: [
        { id: 'claude', name: 'Claude Code', detected: true, command: 'claude', defaultArgs: [] },
        { id: 'codex', name: 'Codex CLI', detected: true, command: 'codex', defaultArgs: [] },
        { id: 'omp', name: 'Oh My Pi (omp)', detected: true, command: 'omp', defaultArgs: [] },
        { id: 'agy', name: 'Antigravity CLI (agy)', detected: true, command: 'agy', defaultArgs: [] },
      ],
    });

    await act(async () => root.render(createElement(OnboardingEmptyState)));

    const pageText = host.textContent ?? '';
    // No internal jargon in the first-run screen
    expect(pageText).not.toContain('PTY');
    expect(pageText).not.toContain('输入防打断');
    expect(pageText).not.toContain('0-Token');
    expect(pageText).not.toContain('SHA');

    // Customize disclosure stays collapsed by default
    expect(byId('workspace-customize-toggle').getAttribute('aria-expanded')).toBe('false');

    // Plain "who develops / who reviews" distinction between Solo Dev and Independent Review templates
    expect(byId('squad-template-squad-solo').textContent).toContain('单人开发（无独立复核）');
    expect(byId('squad-template-squad-2pane').textContent).toContain('开发 + 独立复核');
    expect(byId('squad-template-squad-3pane').textContent).toContain('Dev 负责开发，Review 独立复核');

    // Default collapsed state clearly shows which terminals will launch
    const preview = byId('workspace-launch-preview');
    expect(preview.textContent).toContain('创建后将启动 3 个终端');
    expect(preview.textContent).toContain('Dev');
    expect(preview.textContent).toContain('Review');
    expect(preview.textContent).toContain('Advisor');
    expect(preview.textContent).toContain('Claude Code');
    expect(preview.textContent).toContain('Codex CLI');

    // Switching to Solo Dev updates launch preview immediately without expanding customize panel
    await clickId('squad-template-squad-solo');
    expect(byId('workspace-customize-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(byId('workspace-launch-preview').textContent).toContain('创建后将启动 1 个终端');
    expect(byId('workspace-launch-preview').textContent).toContain('Dev');
    expect(byId('workspace-launch-preview').textContent).not.toContain('Review');
  });

  it('2) ShortcutsAboutModal shows actual Web Browser environment, hides desktop commands, and reflects 2 terminal tabs + 1 Kanban tab order', async () => {
    const ws = makeWorkspace('ws-tabs', 'TwoTabs');
    useAppStore.setState({
      locale: 'en',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      workspaces: [ws],
    });

    // Simulate Web Browser (Chrome on Linux — no window.twentyFourHours bridge)
    const navDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        platform: 'Linux x86_64',
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36',
      },
      configurable: true,
      writable: true,
    });
    const prevBridge = window.twentyFourHours;
    delete (window as { twentyFourHours?: unknown }).twentyFourHours;

    try {
      await act(async () => root.render(createElement(ShortcutsAboutModal, { open: true })));

      expect(byId('shortcuts-runtime-env').textContent).toContain('Web Browser');
      expect(byId('shortcuts-runtime-env').textContent).toContain('Chrome · Linux');
      expect(byId('shortcuts-runtime-env').textContent).not.toContain('Electron Desktop');

      // Desktop-only section is hidden in browser
      expect(q('[data-testid="shortcuts-section-navigation"]')).not.toBeNull();
      expect(q('[data-testid="shortcuts-section-terminal"]')).not.toBeNull();
      expect(q('[data-testid="shortcuts-section-desktop"]')).toBeNull();
      expect(byId('shortcuts-footer-note').textContent).toContain('web browser');

      // Top-bar number shortcut reflects exact 2 terminal tabs (Main, Review) + 1 Kanban tab
      expect(byId('shortcut-top-tab-hint').textContent).toContain(
        'Ctrl+1 Main · Ctrl+2 Review · Ctrl+3 Kanban',
      );
    } finally {
      (window as { twentyFourHours?: unknown }).twentyFourHours = prevBridge;
      if (navDescriptor) Object.defineProperty(globalThis, 'navigator', navDescriptor);
    }
  });

  it('3) WorkspaceCommitsPanel shows loading branch state while delayed non-default branch request is in flight instead of mislabeling default branch', async () => {
    const headDeferred = Promise.withResolvers<WorkspaceGitCommitsResponse>();
    const defaultDeferred = Promise.withResolvers<WorkspaceGitCommitsResponse>();
    const secondHeadDeferred = Promise.withResolvers<WorkspaceGitCommitsResponse>();

    vi.spyOn(apiClient, 'getWorkspaceGitCommits')
      .mockReturnValueOnce(headDeferred.promise)
      .mockReturnValueOnce(defaultDeferred.promise)
      .mockReturnValueOnce(secondHeadDeferred.promise);

    useAppStore.setState({ locale: 'zh-CN' });
    await act(async () =>
      root.render(
        createElement(WorkspaceCommitsPanel, {
          workspaceId: 'ws-commits',
          defaultBranch: 'main',
          paneId: 'pane-dev',
          paneName: 'Dev',
          contextPath: '/tmp/repo',
        }),
      ),
    );

    // While delayed HEAD request is in flight: explicit loading state shown, NEVER labeled 'main'
    expect(byId('commits-branch-loading').textContent).toContain('正在读取分支');
    expect(q('[data-testid="commits-branch-name"]')).toBeNull();
    expect(byId('workspace-commits-context').textContent).not.toContain('main');

    // Resolve with non-default branch
    await act(async () => {
      headDeferred.resolve({
        workspaceId: 'ws-commits',
        paneId: 'pane-dev',
        cwd: '/tmp/repo',
        branch: 'feat/non-default-branch',
        defaultBranch: 'main',
        scope: 'head',
        headSha: 'abc1234567890',
        commits: [],
        hasMore: false,
        nextSkip: 0,
        generatedAt: TS,
      });
    });

    expect(q('[data-testid="commits-branch-loading"]')).toBeNull();
    expect(byId('commits-branch-name').textContent).toBe('feat/non-default-branch');

    // Switch to default branch, then back to HEAD -> loading state must not prematurely label default branch
    await clickId('commits-scope-default');
    await act(async () => {
      defaultDeferred.resolve({
        workspaceId: 'ws-commits',
        paneId: 'pane-dev',
        cwd: '/tmp/repo',
        branch: 'main',
        defaultBranch: 'main',
        scope: 'default',
        headSha: 'def9876543210',
        commits: [],
        hasMore: false,
        nextSkip: 0,
        generatedAt: TS,
      });
    });
    expect(byId('commits-branch-name').textContent).toBe('main');

    await clickId('commits-scope-head');
    expect(byId('commits-branch-loading').textContent).toContain('正在读取分支');
    expect(q('[data-testid="commits-branch-name"]')).toBeNull();
  });

  it('4) SquadSection displays localized line-numbered env validation errors in zh-CN & en, preserves all input, expands Advanced, and focuses the env textarea on the offending line', async () => {
    const ws = makeWorkspace('ws-squad', 'SquadWS');
    const updatePane = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({
      locale: 'zh-CN',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      workspaces: [ws],
      updatePane,
    });

    await act(async () => root.render(createElement(SquadSection)));
    await clickId(`edit-pane-${ws.panes[0]!.id}`);

    // Open Advanced, enter 3 lines with line 2 invalid, then collapse Advanced to verify auto-expand + focus
    await clickId('pane-form-advanced-toggle');
    const badEnv = 'VALID_ONE=1\nINVALID_SECOND_LINE\nKEEP_THIRD=3';
    await setControlValue(byId<HTMLTextAreaElement>('pane-form-env'), badEnv);
    await clickId('pane-form-advanced-toggle');
    expect(q('[data-testid="pane-form-env"]')).toBeNull();

    await clickId('pane-form-submit');

    // Advanced auto-expanded, localized Chinese line 2 error shown, input preserved, focus on env field
    const envField = byId<HTMLTextAreaElement>('pane-form-env');
    expect(envField.value).toBe(badEnv);
    expect(envField.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(envField);
    expect(envField.selectionStart).toBe('VALID_ONE=1\n'.length);
    expect(envField.selectionEnd).toBe('VALID_ONE=1\nINVALID_SECOND_LINE'.length);
    expect(byId('pane-form-error').textContent).toContain('第 2 行');
    expect(byId('pane-form-error').textContent).not.toContain('Line 2');
    expect(byId('pane-form-env-error').textContent).toContain('第 2 行');
    expect(updatePane).not.toHaveBeenCalled();

    // Also test invalid variable name on line 2 in English
    await act(async () => useAppStore.setState({ locale: 'en' }));
    const badNameEnv = 'GOOD=ok\n123BAD=val\nTAIL=1';
    await setControlValue(byId<HTMLTextAreaElement>('pane-form-env'), badNameEnv);
    await clickId('pane-form-submit');
    expect(byId('pane-form-env-error').textContent).toContain('Line 2');
    expect(byId('pane-form-env-error').textContent).toContain('123BAD');
    expect(byId<HTMLTextAreaElement>('pane-form-env').value).toBe(badNameEnv);
    expect(document.activeElement).toBe(byId('pane-form-env'));
  });

  it('5) Multi-line paste in BoardView quick-create & NewTaskModal shows checklist preview and retries only failed rows without duplicating succeeded cards', async () => {
    const wsA = makeWorkspace('ws-a', 'Alpha');
    const wsB = makeWorkspace('ws-b', 'Beta');
    const handoffTask = vi.fn().mockResolvedValue(true);

    let seqCounter = 0;
    let failSecondOnce = true;
    const createTaskSpy = vi
      .spyOn(apiClient, 'createTask')
      .mockImplementation(async (workspaceId, payload) => {
        if (payload.title === 'Second task' && failSecondOnce) {
          failSecondOnce = false;
          throw new Error('Simulated line-2 failure');
        }
        seqCounter += 1;
        return { task: makeTask(workspaceId, payload, `task-${seqCounter}`, seqCounter) };
      });
    vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValue({ workspaces: [wsA, wsB] });

    useAppStore.setState({
      locale: 'zh-CN',
      activeWorkspaceId: wsA.id,
      activeWorkspace: wsA,
      workspaces: [wsA, wsB],
      tasks: [],
      handoffTask,
    });

    await act(async () => root.render(createElement(BoardView, { newTaskModalOpen: false })));

    // Paste 3 lines into single-line quick-create input -> opens checklist preview modal immediately
    const quickInput = byId<HTMLInputElement>('board-quick-create-input');
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        files: [],
        getData: (type: string) =>
          type === 'text/plain' ? '1. First task\n- Second task\n3) Third task' : '',
      },
    });
    await act(async () => {
      quickInput.dispatchEvent(pasteEvent);
    });
    expect(pasteEvent.defaultPrevented).toBe(true);

    // Verify checklist preview shows exact count (3), target workspace selector, and dispatch mode selector
    expect(byId('batch-task-count').textContent).toContain('3');
    expect(byId<HTMLSelectElement>('batch-task-workspace-select').value).toBe(wsA.id);
    expect(byId<HTMLSelectElement>('batch-task-dispatch-select').value).toBe('advisor');
    expect(byId<HTMLInputElement>('batch-task-row-input-0').value).toBe('First task');
    expect(byId<HTMLInputElement>('batch-task-row-input-1').value).toBe('Second task');
    expect(byId<HTMLInputElement>('batch-task-row-input-2').value).toBe('Third task');

    // Switch dispatch mode to Queue only and submit
    await setControlValue(byId<HTMLSelectElement>('batch-task-dispatch-select'), 'none');
    await clickId('batch-task-submit');

    // Line 1 & 3 succeeded; line 2 failed -> modal stays open with per-row status & Retry failed (1)
    expect(byId('batch-task-row-0').getAttribute('data-status')).toBe('created');
    expect(byId('batch-task-row-1').getAttribute('data-status')).toBe('failed');
    expect(byId('batch-task-row-2').getAttribute('data-status')).toBe('created');
    expect(byId('batch-task-row-error-1').textContent).toBeTruthy();
    expect(byId('batch-task-partial-banner').textContent).toContain('2 / 3');
    expect(byId('batch-task-retry-failed').textContent).toContain('1');
    expect(createTaskSpy).toHaveBeenCalledTimes(3);

    // Retry ONLY failed row (line 2) -> line 1 & line 3 MUST NOT be recreated!
    await clickId('batch-task-retry-failed');
    expect(createTaskSpy).toHaveBeenCalledTimes(4);
    expect(createTaskSpy.mock.calls.map((call) => call[1].title)).toEqual([
      'First task',
      'Second task',
      'Third task',
      'Second task',
    ]);
    expect(q('[data-testid="batch-task-modal"]')).toBeNull();
    expect(useAppStore.getState().tasks.map((task) => task.title)).toEqual([
      'Second task',
      'Third task',
      'First task',
    ]);

    // Path B: NewTaskModal keeps single-task default for multiline text and offers 1-click batch preview
    const onClose = vi.fn();
    await act(async () =>
      root.render(createElement(NewTaskModal, { open: true, onClose })),
    );
    await setControlValue(
      byId<HTMLTextAreaElement>('task-desc-input'),
      'Alpha item\nBeta item\nGamma item',
    );
    expect(byId('new-task-batch-preview-toggle').textContent).toContain('3');
    await clickId('new-task-batch-preview-toggle');
    expect(byId('batch-task-count').textContent).toContain('3');
    await clickId('batch-task-queue-only');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(createTaskSpy).toHaveBeenCalledTimes(7);
  });

  it('6) PatrolsView inspector displays exact seconds + timezone and run history rows have distinct accessible names within the same minute', async () => {
    const ws = makeWorkspace('ws-patrol', 'PatrolWS');
    const patrol: PatrolConfig = {
      id: 'patrol-1',
      workspaceId: ws.id,
      name: 'Health Check',
      kind: 'script',
      command: 'echo ok',
      intervalSeconds: 30,
      enabled: true,
      wakeOnTrigger: false,
      createTaskOnTrigger: false,
      dedupWindowSeconds: 0,
      createdAt: TS,
      updatedAt: TS,
    };
    // Two runs of the exact same patrol inside the SAME minute (11:55:42 and 11:55:08)
    const runNewer: PatrolRun = {
      id: 'run-newer',
      patrolId: patrol.id,
      workspaceId: ws.id,
      startedAt: '2026-06-01T11:55:41.000Z',
      finishedAt: '2026-06-01T11:55:42.000Z',
      durationMs: 1_000,
      outcome: 'quiet',
      exitCode: 0,
    };
    const runOlder: PatrolRun = {
      id: 'run-older',
      patrolId: patrol.id,
      workspaceId: ws.id,
      startedAt: '2026-06-01T11:55:07.000Z',
      finishedAt: '2026-06-01T11:55:08.000Z',
      durationMs: 1_000,
      outcome: 'quiet',
      exitCode: 0,
    };

    useAppStore.setState({
      locale: 'zh-CN',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      workspaces: [ws],
      patrols: [patrol],
      recentPatrolRuns: [runNewer, runOlder],
    });

    await act(async () => root.render(createElement(PatrolsView)));

    const exactNewer = formatExactPatrolTimestamp(runNewer.finishedAt, 'zh-CN');
    const exactOlder = formatExactPatrolTimestamp(runOlder.finishedAt, 'zh-CN');
    expect(exactNewer).toContain(':42');
    expect(exactOlder).toContain(':08');
    // Must contain a timezone indicator (e.g. GMT+8, UTC, CST, PDT, etc.)
    expect(exactNewer).toMatch(/(?:GMT|UTC|[A-Z]{2,5})/);

    const newerAria = byId('patrol-run-view-run-newer').getAttribute('aria-label') ?? '';
    const olderAria = byId('patrol-run-view-run-older').getAttribute('aria-label') ?? '';
    expect(newerAria).not.toBe(olderAria);
    expect(newerAria).toContain(':42');
    expect(olderAria).toContain(':08');
    expect(newerAria).toContain('第 1 条运行');
    expect(olderAria).toContain('第 2 条运行');

    // Open inspector for runNewer -> exact seconds & timezone displayed
    await clickId('patrol-run-view-run-newer');
    expect(byId('patrol-output-exact-time').textContent).toContain(exactNewer);
    expect(byId('patrol-output-exact-time').getAttribute('dateTime')).toBe(runNewer.finishedAt);
    await clickId('patrol-output-close');

    // Open inspector for runOlder -> distinct exact seconds & timezone displayed
    await clickId('patrol-run-view-run-older');
    expect(byId('patrol-output-exact-time').textContent).toContain(exactOlder);
    expect(byId('patrol-output-exact-time').getAttribute('dateTime')).toBe(runOlder.finishedAt);
  });
});
