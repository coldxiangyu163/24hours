// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Alert,
  CliInstallStatusResponse,
  MergePreview,
  PaneConfig,
  PatrolConfig,
  PatrolRun,
  Task,
  WorkspaceConfig,
  WorkspaceGitChangesResponse,
} from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { BoardView } from '../src/components/board/BoardView';
import { MergeGateCard } from '../src/components/board/MergeGateCard';
import { resolveTaskTargetPane } from '../src/components/board/TaskCard';
import { AlertsPopover } from '../src/components/layout/AlertsPopover';
import { ToastContainer } from '../src/components/layout/ToastContainer';
import { ChangesCompanionDrawer } from '../src/components/panes/ChangesCompanionDrawer';
import { PatrolsView } from '../src/components/patrols/PatrolsView';
import { CliInstallCard } from '../src/components/settings/CliInstallCard';
import { useAppStore } from '../src/store/appStore';
import { formatPaneWithRole } from '../src/utils/format';

const TS = '2026-01-01T00:00:00.000Z';

function makePane(overrides: Partial<PaneConfig> & Pick<PaneConfig, 'id' | 'name' | 'role'>): PaneConfig {
  return {
    adapterId: 'shell',
    cwd: '/tmp/repo',
    order: 0,
    ...overrides,
  };
}

function makeWorkspace(overrides: Partial<WorkspaceConfig> = {}): WorkspaceConfig {
  return {
    id: 'ws-ux',
    name: 'acme-web',
    repoPath: '/tmp/repo',
    defaultBranch: 'main',
    useWorktrees: true,
    verifyCommands: [],
    panes: [
      makePane({ id: 'p-dev', name: 'Dev', role: 'dev', order: 0 }),
      makePane({ id: 'p-rev', name: 'Review', role: 'review', order: 1 }),
      makePane({ id: 'p-adv', name: 'Advisor', role: 'advisor', order: 2 }),
    ],
    patrols: [],
    autoStartPanes: true,
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 't-ux-1',
    workspaceId: 'ws-ux',
    seq: 1,
    title: 'Sample Task',
    description: 'Description',
    status: 'review',
    priority: 'medium',
    source: 'manual',
    labels: [],
    archived: false,
    reviewRound: 1,
    maxReviewRounds: 2,
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  };
}

describe('UX audit high-priority fixes', () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalState = useAppStore.getState();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useAppStore.setState({
      locale: originalState.locale,
      activeWorkspace: originalState.activeWorkspace,
      activeWorkspaceId: originalState.activeWorkspaceId,
      workspaces: originalState.workspaces,
      workspaceSummaries: originalState.workspaceSummaries,
      panes: originalState.panes,
      tasks: originalState.tasks,
      patrols: originalState.patrols,
      recentPatrolRuns: originalState.recentPatrolRuns,
      alerts: originalState.alerts,
      alertsPopoverOpen: originalState.alertsPopoverOpen,
      selectedTaskId: originalState.selectedTaskId,
      toasts: originalState.toasts,
      changesDrawerOpen: originalState.changesDrawerOpen,
      companionDrawerTab: originalState.companionDrawerTab,
      activeView: originalState.activeView,
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('sorts unread alerts first, supports All/Unread filtering, and links patrol alerts to Patrols view', async () => {
    const ws = makeWorkspace();
    const ackedNewer: Alert = {
      id: 'al-acked-new',
      workspaceId: ws.id,
      kind: 'pane_error',
      severity: 'info',
      title: 'Older issue already acked',
      message: 'Resolved earlier',
      acknowledged: true,
      createdAt: '2026-01-01T00:10:00.000Z',
    };
    const unreadPatrol: Alert = {
      id: 'al-patrol-unread',
      workspaceId: ws.id,
      kind: 'patrol_triggered',
      severity: 'warning',
      title: 'Patrol triggered: Dirty Tree',
      message: 'Uncommitted files detected',
      acknowledged: false,
      createdAt: '2026-01-01T00:05:00.000Z',
    };

    const targetSpy = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({
      locale: 'zh-CN',
      activeWorkspace: ws,
      activeWorkspaceId: ws.id,
      workspaces: [ws],
      workspaceSummaries: {},
      alerts: [ackedNewer, unreadPatrol],
      alertsPopoverOpen: true,
      handleNotificationTarget: targetSpy,
    });

    await act(async () => {
      root.render(createElement(AlertsPopover));
    });

    const items = Array.from(host.querySelectorAll<HTMLElement>('[data-testid^="alert-item-"]'));
    expect(items.map((el) => el.dataset.testid)).toEqual([
      'alert-item-al-patrol-unread',
      'alert-item-al-acked-new',
    ]);

    // Filter to unread only
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="alerts-filter-unread"]')?.click();
    });
    expect(host.querySelectorAll('[data-testid^="alert-item-"]').length).toBe(1);

    // Click "Open Patrols" action on patrol alert without taskId/paneId
    const openPatrolsBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="alert-open-patrols-al-patrol-unread"]',
    );
    expect(openPatrolsBtn?.textContent).toContain('查看巡检');
    await act(async () => {
      openPatrolsBtn?.click();
    });
    expect(targetSpy).toHaveBeenCalledWith({ workspaceId: ws.id, view: 'patrols' });
  });

  it('highlights patrol errors, keeps card actions visible, and deduplicates identical error/output', async () => {
    const ws = makeWorkspace();
    const patrol: PatrolConfig = {
      id: 'pat-1',
      workspaceId: ws.id,
      name: 'Staging Health Probe',
      enabled: true,
      kind: 'http_poll',
      intervalSeconds: 300,
      url: 'https://example.invalid/health',
      createTaskOnTrigger: true,
      wakePaneOnTrigger: false,
      dedupWindowSeconds: 1800,
      timeoutMs: 10_000,
      lastOutcome: 'error',
      lastRunAt: TS,
      createdAt: TS,
      updatedAt: TS,
    };
    const errorRun: PatrolRun = {
      id: 'run-err-1',
      patrolId: patrol.id,
      workspaceId: ws.id,
      startedAt: TS,
      finishedAt: TS,
      durationMs: 120,
      outcome: 'error',
      error: 'fetch failed',
      outputSnippet: 'fetch failed',
    };

    useAppStore.setState({
      locale: 'zh-CN',
      activeWorkspace: ws,
      activeWorkspaceId: ws.id,
      patrols: [patrol],
      recentPatrolRuns: [errorRun],
      patrolStats24h: {
        totalRuns: 1, triggeredRuns: 0, wakeCount: 0, errorRuns: 1, quietRuns: 0, skippedRuns: 0,
        quietRatePct: 0, windowHours: 24, generatedAt: TS,
      },
      tasks: [],
    });

    await act(async () => {
      root.render(createElement(PatrolsView));
    });

    const errors = host.querySelector<HTMLElement>('[data-testid="patrol-stat-errors"]');
    expect(errors?.textContent).toBe('1');
    expect(errors?.className).toContain('text-rose-600');
    expect(host.querySelector('[data-testid="patrol-quiet-rate-value"]')?.textContent).toBe('0%');

    // Delete action remains subtly visible (sm:opacity-55, not hidden sm:opacity-0)
    const deleteBtn = host.querySelector<HTMLButtonElement>('[data-testid="patrol-delete-pat-1"]');
    expect(deleteBtn?.className).toContain('sm:opacity-55');
    expect(deleteBtn?.className).not.toContain('sm:opacity-0');

    // Identical error and outputSnippet renders only once in run row
    const runRow = host.querySelector<HTMLElement>('[data-testid="patrol-run-row-run-err-1"]');
    expect(runRow?.textContent?.match(/fetch failed/g)?.length).toBe(1);

    // Output inspector also deduplicates identical error and outputSnippet
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="patrol-run-view-run-err-1"]')?.click();
    });
    const modal = host.querySelector<HTMLElement>('[data-testid="patrol-output-modal"]');
    expect(modal?.textContent?.match(/fetch failed/g)?.length).toBe(1);
    expect(host.querySelector('[data-testid="patrol-output-content"]')?.textContent).toBe(
      'fetch failed',
    );
  });

  it('shows Synced label on CliInstallCard Skills button when all skills are installed', async () => {
    const syncedStatus: CliInstallStatusResponse = {
      platform: 'linux',
      packaged: true,
      cli: {
        status: 'installed',
        target: '/home/tester/.local/bin/24h',
        dir: '/home/tester/.local/bin',
        source: '/home/tester/.local/share/24hours/bin/24h',
        shimPath: '/home/tester/.local/share/24hours/bin/24h',
        entryPath: '/opt/24hours/resources/cli/dist/index.js',
        onPath: true,
        mode: 'symlink',
      },
      skillSource: '/opt/24hours/resources/cli/skills/24hours',
      skillSourceAvailable: true,
      defaultSkillMode: 'copy',
      skills: [
        {
          agent: 'Claude Code',
          root: '/home/tester/.claude/skills',
          target: '/home/tester/.claude/skills/24hours',
          detected: true,
          status: 'installed',
          installedMode: 'copy',
          recommendedMode: 'copy',
        },
      ],
      commands: {
        installCli: '24h install-bin',
        installSkill: '24h skill install --copy',
      },
    };
    vi.spyOn(apiClient, 'getCliInstallStatus').mockResolvedValue(syncedStatus);
    useAppStore.setState({ locale: 'zh-CN' });

    await act(async () => {
      root.render(createElement(CliInstallCard));
    });

    const skillsBtn = host.querySelector<HTMLButtonElement>('[data-testid="cli-install-skills-btn"]');
    expect(skillsBtn?.disabled).toBe(true);
    expect(skillsBtn?.textContent).toBe('已同步');
  });

  it('explains why MergeGateCard approve button is disabled inline and in title', async () => {
    const ws = makeWorkspace();
    const task = makeTask({
      id: 't-merge-blocked',
      status: 'ready',
      branchName: 'feat/export',
      worktreePath: '/tmp/repo-wt',
    });
    const preview: MergePreview = {
      taskId: task.id,
      workspaceId: ws.id,
      sourceBranch: 'feat/export',
      targetBranch: 'main',
      worktreePath: '/tmp/repo-wt',
      headSha: 'abcdef1234567890',
      targetSha: '1234567890abcdef',
      shaMatchesVerification: true,
      shaMatchesReview: true,
      verificationOptional: true,
      canMerge: false,
      hasWorktreeChanges: false,
      hasMainRepoChanges: true,
      aheadCount: 1,
      behindCount: 0,
      canFastForward: false,
      conflictFiles: [],
      diffStat: '1 file changed',
      filesChanged: [],
      warnings: ['Main repo has uncommitted edits'],
    };

    vi.spyOn(apiClient, 'getMergePreview').mockResolvedValue({ preview });
    useAppStore.setState({ locale: 'zh-CN', activeWorkspace: ws, activeWorkspaceId: ws.id });

    await act(async () => {
      root.render(
        createElement(MergeGateCard, {
          workspaceId: ws.id,
          task,
          onMerged: vi.fn(),
        }),
      );
    });

    const btn = host.querySelector<HTMLButtonElement>('[data-testid="merge-approve-start"]');
    const hint = host.querySelector<HTMLElement>('[data-testid="merge-blocker-hint"]');
    expect(btn?.disabled).toBe(true);
    expect(hint?.textContent).toContain('主仓库');
    expect(hint?.textContent).toContain('git stash');
    expect(btn?.title).toBe(hint?.textContent);
  });

  it('aligns inbox target pane to advisor, deduplicates pane role labels, and opens review card CTAs into drawer forms', async () => {
    const ws = makeWorkspace();
    expect(resolveTaskTargetPane({ status: 'inbox' }, ws.panes)?.id).toBe('p-adv');
    expect(formatPaneWithRole({ name: 'Review', role: 'review' }, 'zh-CN')).toBe('Review');
    expect(formatPaneWithRole({ name: 'Primary Dev', role: 'dev' }, 'en')).toBe('Primary Dev (Dev)');

    const normalReview = makeTask({
      id: 't-rev-normal',
      seq: 2,
      status: 'review',
      reviewRound: 1,
      maxReviewRounds: 2,
      assignedPaneId: 'p-rev',
    });
    const escalatedReview = makeTask({
      id: 't-rev-esc',
      seq: 3,
      status: 'review',
      reviewRound: 2,
      maxReviewRounds: 2,
      assignedPaneId: 'p-rev',
    });

    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({
      task: normalReview,
      events: [],
      handoffs: [],
    });
    useAppStore.setState({
      locale: 'zh-CN',
      activeWorkspace: ws,
      activeWorkspaceId: ws.id,
      workspaces: [ws],
      tasks: [normalReview, escalatedReview],
      panes: [],
      alerts: [],
      selectedTaskId: null,
    });

    await act(async () => {
      root.render(createElement(BoardView, { newTaskModalOpen: false }));
    });

    // Normal review card exposes Record Verdict CTA; escalated review card exposes Ask Advisor CTA
    const verdictBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="task-quick-verdict-t-rev-normal"]',
    );
    const advisorBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="task-quick-advisor-t-rev-esc"]',
    );
    expect(verdictBtn?.textContent).toContain('记录结论');
    expect(advisorBtn?.textContent).toContain('请示顾问');

    // Clicking Record Verdict opens TaskDetailDrawer with the verdict form already expanded
    await act(async () => {
      verdictBtn?.click();
    });
    expect(host.querySelector('[data-testid="record-review-form"]')).toBeTruthy();
    // Assigned pane button must NOT duplicate "Review (Review)"
    expect(host.textContent).not.toContain('Review (Review)');
    const summary = host.querySelector<HTMLTextAreaElement>('[data-testid="review-summary-input"]')!;
    const select = host.querySelector<HTMLSelectElement>('[data-testid="review-decision-select"]')!;
    const read = vi.spyOn(apiClient, 'getPaneBuffer');
    const click = async (id: string) => act(async () => { host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click(); });
    for (const change of ['edit', 'reviewer', 'reopen']) {
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof apiClient.getPaneBuffer>>>();
      read.mockReturnValueOnce(pending.promise);
      await click('pull-review-from-pane');
      if (change === 'reopen') {
        await click('task-record-review-toggle');
        await click('task-record-review-toggle');
      } else await act(async () => {
        if (change === 'edit') {
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(summary, 'draft');
          summary.dispatchEvent(new Event('input', { bubbles: true }));
        } else {
          const reviewer = host.querySelector<HTMLSelectElement>('[data-testid="record-review-form"] select')!;
          reviewer.value = 'p-adv';
          reviewer.dispatchEvent(new Event('change', { bubbles: true }));
        }
      });
      await act(async () => pending.resolve({ lines: ['APPROVED'] } as Awaited<ReturnType<typeof apiClient.getPaneBuffer>>));
      expect(host.querySelector<HTMLTextAreaElement>('[data-testid="review-summary-input"]')!.value).toBe('draft');
      expect(select.value).toBe('');
    }
  });

  it('provides Wrap Lines and Expand/Collapse All controls in ChangesCompanionDrawer', async () => {
    const ws = makeWorkspace();
    const changesResponse: WorkspaceGitChangesResponse = {
      workspaceId: ws.id,
      cwd: ws.repoPath,
      branch: 'main',
      headSha: 'abc1234',
      clean: false,
      totalAdditions: 2,
      totalDeletions: 0,
      truncated: false,
      files: [
        {
          path: 'src/a.ts',
          status: 'modified',
          staged: false,
          isBinary: false,
          additions: 1,
          deletions: 0,
          hunks: [
            {
              header: '@@ -1,1 +1,2 @@',
              lines: [{ kind: 'add', newLineNumber: 2, content: 'export const longLine = true;' }],
            },
          ],
        },
        {
          path: 'src/b.ts',
          status: 'modified',
          staged: false,
          isBinary: false,
          additions: 1,
          deletions: 0,
          hunks: [
            {
              header: '@@ -1,1 +1,2 @@',
              lines: [{ kind: 'add', newLineNumber: 2, content: 'export const second = 2;' }],
            },
          ],
        },
      ],
    };

    vi.spyOn(apiClient, 'getWorkspaceGitChanges').mockResolvedValue(changesResponse);
    useAppStore.setState({
      locale: 'zh-CN',
      activeWorkspace: ws,
      activeWorkspaceId: ws.id,
      changesDrawerOpen: true,
      companionDrawerTab: 'changes',
      tasks: [],
      panes: [],
    });

    await act(async () => {
      root.render(createElement(ChangesCompanionDrawer));
    });

    // Toggle Wrap Lines
    const wrapBtn = host.querySelector<HTMLButtonElement>('[data-testid="changes-wrap-toggle"]');
    expect(wrapBtn?.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      wrapBtn?.click();
    });
    expect(wrapBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(host.innerHTML).toContain('whitespace-pre-wrap');

    // Expand all -> both files open; click again -> collapses all
    const expandAllBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="changes-expand-all-toggle"]',
    );
    expect(expandAllBtn?.textContent).toBe('全部展开');
    await act(async () => {
      expandAllBtn?.click();
    });
    expect(expandAllBtn?.textContent).toBe('全部折叠');
    expect(host.textContent).toContain('export const second = 2;');

    await act(async () => {
      expandAllBtn?.click();
    });
    expect(expandAllBtn?.textContent).toBe('全部展开');
  });

  it('localizes ToastContainer dismiss aria-label in zh-CN and en', async () => {
    useAppStore.setState({
      locale: 'zh-CN',
      toasts: [{ id: 'toast-1', title: 'Saved', tone: 'success' }],
    });
    await act(async () => {
      root.render(createElement(ToastContainer));
    });
    expect(host.querySelector('button[aria-label="关闭通知"]')).toBeTruthy();

    await act(async () => {
      useAppStore.setState({ locale: 'en' });
    });
    expect(host.querySelector('button[aria-label="Dismiss notification"]')).toBeTruthy();
  });
});
