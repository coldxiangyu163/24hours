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

    // Customize disclosure & team picker stay collapsed by default while showing current team & launching terminals
    expect(byId('workspace-customize-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(byId('workspace-change-team-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(byId('workspace-selected-team-name').textContent).toBe('开发 + 独立复核 + 顾问');
    expect(q('[data-testid="squad-template-squad-solo"]')).toBeNull();

    // Default collapsed state clearly shows which terminals will launch
    const preview = byId('workspace-launch-preview');
    expect(preview.textContent).toContain('创建后将启动 3 个终端');
    expect(preview.textContent).toContain('Dev');
    expect(preview.textContent).toContain('Review');
    expect(preview.textContent).toContain('Advisor');
    expect(preview.textContent).toContain('Claude Code');
    expect(preview.textContent).toContain('Codex CLI');

    // Expanding Change team reveals templates with plain "who develops / who reviews" copy
    await clickId('workspace-change-team-toggle');
    expect(byId('squad-template-squad-solo').textContent).toContain('单人开发（无独立复核）');
    expect(byId('squad-template-squad-2pane').textContent).toContain('开发 + 独立复核');
    expect(byId('squad-template-squad-3pane').textContent).toContain('Dev 负责开发，Review 独立复核');

    // Switching to Solo Dev updates launch preview, collapses picker, and returns focus to Change team
    await clickId('squad-template-squad-solo');
    expect(byId('workspace-change-team-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(byId('workspace-change-team-toggle'));
    expect(byId('workspace-selected-team-name').textContent).toBe('单人开发（无独立复核）');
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

  it('3) WorkspaceCommitsPanel shows loading branch state while delayed initial, scope-switch, and manual refresh requests are in flight instead of showing stale/default branch', async () => {
    const headDeferred = Promise.withResolvers<WorkspaceGitCommitsResponse>();
    const defaultDeferred = Promise.withResolvers<WorkspaceGitCommitsResponse>();
    const manualRefreshDeferred = Promise.withResolvers<WorkspaceGitCommitsResponse>();
    const failedRefreshDeferred = Promise.withResolvers<WorkspaceGitCommitsResponse>();

    vi.spyOn(apiClient, 'getWorkspaceGitCommits')
      .mockReturnValueOnce(headDeferred.promise)
      .mockReturnValueOnce(defaultDeferred.promise)
      .mockReturnValueOnce(manualRefreshDeferred.promise)
      .mockReturnValueOnce(failedRefreshDeferred.promise);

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
    expect(q('[data-testid="commits-head-sha"]')).toBeNull();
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
    expect(byId('commits-head-sha').textContent).toBe('abc1234');

    // Switch to default branch ('main')
    await act(async () => {
      q<HTMLButtonElement>('[data-testid="commits-scope"] [data-value="default"]')!.click();
    });
    expect(byId('commits-branch-loading').textContent).toContain('正在读取分支');
    expect(q('[data-testid="commits-branch-name"]')).toBeNull();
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
    expect(byId('commits-head-sha').textContent).toBe('def9876');

    // Manual refresh in flight: MUST show commits-branch-loading and hide stale 'main' & old SHA!
    await clickId('commits-refresh-btn');
    expect(byId('commits-branch-loading').textContent).toContain('正在读取分支');
    expect(q('[data-testid="commits-branch-name"]')).toBeNull();
    expect(q('[data-testid="commits-head-sha"]')).toBeNull();
    expect(byId('workspace-commits-context').textContent).not.toContain('main');
    expect(byId('workspace-commits-context').textContent).not.toContain('def9876');

    // Resolve refresh with switched branch & new SHA
    await act(async () => {
      manualRefreshDeferred.resolve({
        workspaceId: 'ws-commits',
        paneId: 'pane-dev',
        cwd: '/tmp/repo',
        branch: 'feat/after-refresh',
        defaultBranch: 'main',
        scope: 'default',
        headSha: '9998887776665',
        commits: [],
        hasMore: false,
        nextSkip: 0,
        generatedAt: TS,
      });
    });
    expect(q('[data-testid="commits-branch-loading"]')).toBeNull();
    expect(byId('commits-branch-name').textContent).toBe('feat/after-refresh');
    expect(byId('commits-head-sha').textContent).toBe('9998887');

    // Failed manual refresh keeps fallback confirmed branch & SHA once request settles
    await clickId('commits-refresh-btn');
    expect(byId('commits-branch-loading').textContent).toContain('正在读取分支');
    await act(async () => {
      failedRefreshDeferred.reject(new Error('Network timeout'));
    });
    expect(byId('commits-branch-name').textContent).toBe('feat/after-refresh');
    expect(byId('commits-head-sha').textContent).toBe('9998887');
  });

  it('4) SquadSection preserves legacy dotted/hyphenated env keys, displays localized line-numbered errors for invalid keys in zh-CN & en, preserves input, and focuses the env textarea on the offending line', async () => {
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

    // Invalid variable name with space on line 2 in English
    await act(async () => useAppStore.setState({ locale: 'en' }));
    const badNameEnv = 'GOOD=ok\nBAD KEY=val\nTAIL=1';
    await setControlValue(byId<HTMLTextAreaElement>('pane-form-env'), badNameEnv);
    await clickId('pane-form-submit');
    expect(byId('pane-form-env-error').textContent).toContain('Line 2');
    expect(byId('pane-form-env-error').textContent).toContain('BAD KEY');
    expect(byId<HTMLTextAreaElement>('pane-form-env').value).toBe(badNameEnv);
    expect(document.activeElement).toBe(byId('pane-form-env'));
    expect(updatePane).not.toHaveBeenCalled();

    // Legacy dotted / hyphenated process env keys (e.g. APP.LOG.LEVEL=debug) MUST remain accepted!
    const legacyCompatibleEnv = 'APP.LOG.LEVEL=debug\nMY-FEATURE-FLAG=1\n';
    await setControlValue(byId<HTMLTextAreaElement>('pane-form-env'), legacyCompatibleEnv);
    await clickId('pane-form-submit');
    expect(updatePane).toHaveBeenCalledTimes(1);
    expect(updatePane).toHaveBeenCalledWith(
      ws.panes[0]!.id,
      expect.objectContaining({
        env: {
          'APP.LOG.LEVEL': 'debug',
          'MY-FEATURE-FLAG': '1',
        },
      }),
    );
  });

  it('5) Multi-line paste in NewTaskModal shows checklist preview and retries only failed rows without duplicating succeeded cards', async () => {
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

    const onCloseFirst = vi.fn();
    await act(async () =>
      root.render(createElement(NewTaskModal, { open: true, onClose: onCloseFirst })),
    );

    // Enter 3 lines into NewTaskModal description and switch to batch checklist preview
    await setControlValue(
      byId<HTMLTextAreaElement>('task-desc-input'),
      '1. First task\n- Second task\n3) Third task',
    );
    expect(byId('new-task-batch-preview-toggle').textContent).toContain('3');
    await clickId('new-task-batch-preview-toggle');

    // Verify checklist preview shows exact count (3), target workspace selector, and dispatch mode selector
    expect(byId('batch-task-count').textContent).toContain('3');
    expect(byId('batch-task-workspace-select').dataset.value).toBe(wsA.id);
    expect(byId('batch-task-dispatch-select').dataset.value).toBe('advisor');
    expect(byId<HTMLInputElement>('batch-task-row-input-0').value).toBe('First task');
    expect(byId<HTMLInputElement>('batch-task-row-input-1').value).toBe('Second task');
    expect(byId<HTMLInputElement>('batch-task-row-input-2').value).toBe('Third task');

    // 派发下拉只选派给谁，没有「仅入队」；入队走底栏唯一的「仅入队」
    await clickId('batch-task-dispatch-select');
    expect(
      [...document.querySelectorAll<HTMLElement>('[data-testid="batch-task-dispatch-select-listbox"] [role="option"]')].map(
        (option) => option.dataset.value,
      ),
    ).toEqual(['advisor', 'dev']);
    await clickId('batch-task-dispatch-select');
    expect(byId('batch-task-queue-only').textContent).toBe('仅入队（3 条）');
    await clickId('batch-task-queue-only');

    // Line 1 & 3 succeeded; line 2 failed -> modal stays open with per-row status & Retry failed (1)
    expect(byId('batch-task-row-0').getAttribute('data-status')).toBe('created');
    expect(byId('batch-task-row-1').getAttribute('data-status')).toBe('failed');
    expect(byId('batch-task-row-2').getAttribute('data-status')).toBe('created');
    expect(byId('batch-task-row-error-1').textContent).toBeTruthy();
    expect(byId('batch-task-partial-banner').textContent).toContain('2 / 3');
    expect(byId('batch-task-retry-failed').textContent).toContain('1');
    expect(createTaskSpy).toHaveBeenCalledTimes(3);
    expect(onCloseFirst).not.toHaveBeenCalled();

    // Retry ONLY failed row (line 2) -> line 1 & line 3 MUST NOT be recreated!
    await clickId('batch-task-retry-failed');
    expect(createTaskSpy).toHaveBeenCalledTimes(4);
    expect(createTaskSpy.mock.calls.map((call) => call[1].title)).toEqual([
      'First task',
      'Second task',
      'Third task',
      'Second task',
    ]);
    expect(onCloseFirst).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().tasks.map((task) => task.title)).toEqual([
      'Second task',
      'Third task',
      'First task',
    ]);

    // Path B: Reopen NewTaskModal and test 1-click Queue-only batch creation
    const onClose = vi.fn();
    await act(async () =>
      root.render(createElement(NewTaskModal, { open: false, onClose })),
    );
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

  it('5b) Batch queue-only failure retry strictly stays queue-only (inbox, zero handoff) and reuses stable per-row clientRequestId', async () => {
    const devOnlyWs = makeWorkspace('ws-dev-only', 'DevOnly', [
      makePane('ws-dev-only', 'ws-dev-only-dev', 'Dev', 'dev', 0, 'Main'),
    ]);
    const handoffTask = vi.fn().mockResolvedValue(true);

    let seq = 0;
    let failSecondOnce = true;
    const createTaskSpy = vi
      .spyOn(apiClient, 'createTask')
      .mockImplementation(async (workspaceId, payload) => {
        if (payload.title === 'Queue Item 2' && failSecondOnce) {
          failSecondOnce = false;
          throw new Error('Connection dropped after 201');
        }
        seq += 1;
        return { task: makeTask(workspaceId, payload, `qtask-${seq}`, seq) };
      });

    useAppStore.setState({
      locale: 'zh-CN',
      activeWorkspaceId: devOnlyWs.id,
      activeWorkspace: devOnlyWs,
      workspaces: [devOnlyWs],
      tasks: [],
      handoffTask,
    });

    const onClose = vi.fn();
    await act(async () => root.render(createElement(NewTaskModal, { open: true, onClose })));
    await setControlValue(
      byId<HTMLTextAreaElement>('task-desc-input'),
      'Queue Item 1\nQueue Item 2\nQueue Item 3',
    );
    await clickId('new-task-batch-preview-toggle');

    // 下拉默认派给 Dev，用户点底栏的「仅入队」
    expect(byId('batch-task-dispatch-select').dataset.value).toBe('dev');
    await clickId('batch-task-queue-only');

    // 第 2 条失败：路线锁在仅入队，下拉收起，只留路线说明；重试沿用仅入队
    expect(byId('batch-task-row-1').getAttribute('data-status')).toBe('failed');
    expect(document.querySelector('[data-testid="batch-task-dispatch-select"]')).toBeNull();
    expect(byId('batch-task-summary').textContent).toContain('暂不派发，仅保存到「待分配」。');
    expect(handoffTask).not.toHaveBeenCalled();

    const firstAttemptLine2 = createTaskSpy.mock.calls[1]?.[1];
    expect(firstAttemptLine2?.status).toBe('inbox');
    expect(typeof firstAttemptLine2?.clientRequestId).toBe('string');
    expect(firstAttemptLine2?.clientRequestId?.length).toBeGreaterThan(0);

    // Retry failed item -> MUST stay 'inbox', reuse exact same clientRequestId, and NEVER handoff to Dev!
    await clickId('batch-task-retry-failed');
    expect(createTaskSpy).toHaveBeenCalledTimes(4);
    const retryAttemptLine2 = createTaskSpy.mock.calls[3]?.[1];
    expect(retryAttemptLine2?.title).toBe('Queue Item 2');
    expect(retryAttemptLine2?.status).toBe('inbox');
    expect(retryAttemptLine2?.clientRequestId).toBe(firstAttemptLine2?.clientRequestId);
    expect(handoffTask).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('5c) 批量重试锁住工作区、按 id 派给原定的窗格；那个窗格不在了只入队，不改派给别的窗格', async () => {
    const advisor = makePane('ws-retry', 'ws-retry-advisor', 'Advisor', 'advisor', 0, 'Main');
    const devA = makePane('ws-retry', 'ws-retry-dev-a', 'Dev A', 'dev', 1, 'Main');
    const devB = makePane('ws-retry', 'ws-retry-dev-b', 'Dev B', 'dev', 2, 'Main');
    const ws = makeWorkspace('ws-retry', 'Retry', [advisor, devA, devB]);
    const other = makeWorkspace('ws-other', 'Other');
    const handoffTask = vi.fn().mockResolvedValue(true);
    const failing = new Set(['Retry one', 'Retry two']);
    let seq = 0;
    const createTaskSpy = vi.spyOn(apiClient, 'createTask').mockImplementation(async (workspaceId, payload) => {
      if (failing.has(payload.title)) throw new Error('Network down');
      seq += 1;
      return { task: makeTask(workspaceId, payload, `retry-${seq}`, seq) };
    });
    useAppStore.setState({
      locale: 'zh-CN',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      workspaces: [ws, other],
      tasks: [],
      handoffTask,
    });

    await act(async () => root.render(createElement(NewTaskModal, { open: true, onClose: vi.fn() })));
    await setControlValue(byId<HTMLTextAreaElement>('task-desc-input'), 'Retry one\nRetry two');
    await clickId('new-task-batch-preview-toggle');
    await clickId('batch-task-dispatch-select');
    await act(async () => {
      document.querySelector<HTMLElement>('[data-testid="batch-task-dispatch-select-listbox"] [data-value="dev"]')!.click();
    });
    await clickId('batch-task-submit');
    expect(createTaskSpy).toHaveBeenCalledTimes(2);
    expect(byId('batch-task-row-0').getAttribute('data-status')).toBe('failed');
    // 首轮全部失败也锁住工作区和路线：重试不改投别的工作区，绕开按工作区的幂等校验
    expect(byId<HTMLButtonElement>('batch-task-workspace-select').disabled).toBe(true);
    expect(byId<HTMLButtonElement>('batch-task-dispatch-select').disabled).toBe(true);

    // 另一个客户端把 Dev B 排到前面：重试仍按 id 派给原定的 Dev A
    const reordered = { ...ws, panes: [advisor, { ...devB, order: 1 }, { ...devA, order: 2 }] };
    await act(async () => useAppStore.setState({ activeWorkspace: reordered, workspaces: [reordered, other] }));
    expect(byId('batch-task-dispatch-select').textContent).toContain('Dev A');
    failing.delete('Retry one');
    await clickId('batch-task-retry-failed');
    expect(createTaskSpy.mock.calls[2]?.[1]).toEqual(expect.objectContaining({ title: 'Retry one', status: 'active' }));
    expect(handoffTask).toHaveBeenCalledTimes(1);
    expect(handoffTask.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ toPaneId: devA.id }));

    // Dev A 被删：提示原定窗格不在了，重试只入队，不派给 Dev B 或 Advisor
    const withoutDevA = { ...ws, panes: [advisor, { ...devB, order: 1 }] };
    await act(async () => useAppStore.setState({ activeWorkspace: withoutDevA, workspaces: [withoutDevA, other] }));
    expect(byId('batch-task-route-pane-gone').textContent).toContain('Dev A');
    expect(document.querySelector('[data-testid="batch-task-dispatch-select"]')).toBeNull();
    failing.clear();
    // 先前那次其实已经建好、只是响应丢了：服务端按同一个 clientRequestId 返回原来那张「进行中」的卡
    createTaskSpy.mockImplementationOnce(async (workspaceId, payload) => ({
      task: { ...makeTask(workspaceId, payload, 'retry-existing', 99), status: 'active' },
    }));
    await clickId('batch-task-retry-failed');
    expect(createTaskSpy.mock.calls.at(-1)?.[1]).toEqual(expect.objectContaining({ title: 'Retry two', status: 'inbox' }));
    expect(handoffTask).toHaveBeenCalledTimes(1);
    // 没有窗格可派的「进行中」卡不当成正常入队：清单不自动关，行上写明，另发一条汇总提示
    expect(byId('batch-task-row-1').getAttribute('data-status')).toBe('created');
    expect(byId('batch-task-row-warning-1').textContent).toBe(
      '这条任务在先前的请求里已经建成「进行中」，原定的派发窗格已不在，请在看板上改派。',
    );
    expect(useAppStore.getState().pushToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: '1 条任务需要在看板上改派', description: 'Retry two', tone: 'warning' }),
    );
    expect(byId('batch-task-cancel').textContent).toBe('完成关闭');
  });

  it('5e) 「仅入队」的批次全部失败后关掉弹窗再打开，重试仍只入队、不派发', async () => {
    const dev = makePane('ws-reopen', 'ws-reopen-dev', 'Dev', 'dev', 0, 'Main');
    const ws = makeWorkspace('ws-reopen', 'Reopen', [dev]);
    const handoffTask = vi.fn().mockResolvedValue(true);
    let fail = true;
    let seq = 0;
    const createTaskSpy = vi.spyOn(apiClient, 'createTask').mockImplementation(async (workspaceId, payload) => {
      if (fail) throw new Error('Network down');
      seq += 1;
      return { task: makeTask(workspaceId, payload, `reopen-${seq}`, seq) };
    });
    useAppStore.setState({ locale: 'zh-CN', activeWorkspaceId: ws.id, activeWorkspace: ws, workspaces: [ws], tasks: [], handoffTask });

    const onClose = vi.fn();
    await act(async () => root.render(createElement(NewTaskModal, { open: true, onClose })));
    await setControlValue(byId<HTMLTextAreaElement>('task-desc-input'), 'Reopen one\nReopen two');
    await clickId('new-task-batch-preview-toggle');
    await clickId('batch-task-queue-only');
    expect(byId('batch-task-row-0').getAttribute('data-status')).toBe('failed');

    // 关掉弹窗再打开：失败行还在，路线也还是「仅入队」
    await clickId('batch-task-cancel');
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => root.render(createElement(NewTaskModal, { open: false, onClose })));
    await act(async () => root.render(createElement(NewTaskModal, { open: true, onClose })));
    expect(byId('batch-task-row-0').getAttribute('data-status')).toBe('failed');
    expect(document.querySelector('[data-testid="batch-task-dispatch-select"]')).toBeNull();

    fail = false;
    await clickId('batch-task-retry-failed');
    expect(createTaskSpy.mock.calls.slice(2).map((call) => call[1].status)).toEqual(['inbox', 'inbox']);
    expect(handoffTask).not.toHaveBeenCalled();
  });

  it('5d) 批次的路线在第一次提交时定下：之后补上的行只能按它提交，不再提供「仅入队」', async () => {
    const dev = makePane('ws-lock', 'ws-lock-dev', 'Dev', 'dev', 0, 'Main');
    const ws = makeWorkspace('ws-lock', 'Lock', [dev]);
    const handoffTask = vi.fn().mockResolvedValue(true);
    let seq = 0;
    vi.spyOn(apiClient, 'createTask').mockImplementation(async (workspaceId, payload) => {
      if (payload.title === 'Lock three') throw new Error('Network down');
      seq += 1;
      return { task: makeTask(workspaceId, payload, `lock-${seq}`, seq) };
    });
    useAppStore.setState({ locale: 'zh-CN', activeWorkspaceId: ws.id, activeWorkspace: ws, workspaces: [ws], tasks: [], handoffTask });

    await act(async () => root.render(createElement(NewTaskModal, { open: true, onClose: vi.fn() })));
    await setControlValue(byId<HTMLTextAreaElement>('task-desc-input'), 'Lock one\nLock two\nLock three');
    await clickId('new-task-batch-preview-toggle');
    // 第二行先清空不提交；第三行提交失败
    await setControlValue(byId<HTMLInputElement>('batch-task-row-input-1'), '   ');
    expect(byId('batch-task-queue-only')).toBeTruthy();
    await clickId('batch-task-submit');
    expect(byId('batch-task-row-0').getAttribute('data-status')).toBe('created');
    expect(byId('batch-task-row-2').getAttribute('data-status')).toBe('failed');

    // 补上第二行、移除失败的第三行：剩下的行按批次定下的派发提交，不再出现「仅入队」
    await setControlValue(byId<HTMLInputElement>('batch-task-row-input-1'), 'Lock two');
    await clickId('batch-task-row-remove-2');
    expect(document.querySelector('[data-testid="batch-task-queue-only"]')).toBeNull();
    expect(byId('batch-task-submit').textContent).toContain('Dev');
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
    await clickId('patrol-runs-show-heartbeats');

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
    // 关闭键由 DialogHeader 渲染，按名称找
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="patrol-output-modal"] [data-dialog-header] button[aria-label="关闭"]')!.click();
    });

    // Open inspector for runOlder -> distinct exact seconds & timezone displayed
    await clickId('patrol-run-view-run-older');
    expect(byId('patrol-output-exact-time').textContent).toContain(exactOlder);
    expect(byId('patrol-output-exact-time').getAttribute('dateTime')).toBe(runOlder.finishedAt);
  });
});
