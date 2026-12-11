// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CliInstallStatusResponse,
  PaneConfig,
  Task,
  WorkspaceConfig,
} from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { BoardView } from '../src/components/board/BoardView';
import { AdaptersSection } from '../src/components/settings/AdaptersSection';
import { CliInstallCard } from '../src/components/settings/CliInstallCard';
import { SettingsView } from '../src/components/settings/SettingsView';
import { WorkspacesSection } from '../src/components/settings/WorkspacesSection';
import { translate } from '../src/i18n';
import { resetWorkspaceSync, useAppStore } from '../src/store/appStore';

const TS = '2026-06-01T00:00:00.000Z';

function makePane(workspaceId: string, id: string, name = 'Dev'): PaneConfig {
  return {
    id,
    workspaceId,
    name,
    role: 'dev',
    adapterId: 'shell',
    permissionScope: 'workspace-write',
    autoRestart: false,
    persistent: true,
    order: 0,
  };
}

function makeWorkspace(id: string, name: string, repoPath: string): WorkspaceConfig {
  return {
    id,
    name,
    repoPath,
    defaultBranch: 'main',
    worktreeEnabled: true,
    maxReviewRounds: 3,
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    verifyCommands: [],
    panes: [makePane(id, `${id}-dev`)],
    patrols: [],
    autoStartPanes: false,
    createdAt: TS,
    updatedAt: TS,
  };
}

function makeTask(workspaceId: string, id: string, title: string, status: Task['status']): Task {
  return {
    id,
    workspaceId,
    seq: 12,
    title,
    description: 'Verify resilience behavior',
    status,
    priority: 'medium',
    source: 'manual',
    labels: [],
    archived: false,
    reviewRound: 0,
    maxReviewRounds: 3,
    createdAt: TS,
    updatedAt: TS,
  };
}

function makeCliStatus(): CliInstallStatusResponse {
  return {
    platform: 'linux',
    packaged: false,
    skillSourceAvailable: true,
    defaultSkillMode: 'symlink',
    cli: {
      status: 'installed',
      target: '/home/tester/.local/bin/24h',
      dir: '/home/tester/.local/bin',
      onPath: false,
      mode: 'symlink',
      source: '/opt/24hours/packages/cli/dist/index.js',
    },
    skills: [
      {
        agent: 'Claude Code',
        root: '/home/tester/.claude/skills',
        target: '/home/tester/.claude/skills/24hours',
        detected: true,
        status: 'installed',
        installedMode: 'symlink',
      },
    ],
    commands: {
      installCli: 'pnpm --filter @24hours/cli run install-bin',
      installSkill: '24h skill install',
      addToPath: 'export PATH="/home/tester/.local/bin:$PATH"',
    },
  };
}

describe('P2 narrow-viewport IA and error resilience', () => {
  let host: HTMLDivElement;
  let root: Root;
  const hadScrollIntoView = Boolean(Element.prototype.scrollIntoView);
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');

  function byTestId<T extends HTMLElement = HTMLElement>(testId: string): T {
    const el = host.querySelector<T>(`[data-testid="${testId}"]`)
      ?? document.body.querySelector<T>(`[data-testid="${testId}"]`);
    if (!el) throw new Error(`Missing [data-testid="${testId}"]`);
    return el;
  }

  function queryTestId<T extends HTMLElement = HTMLElement>(testId: string): T | null {
    return host.querySelector<T>(`[data-testid="${testId}"]`)
      ?? document.body.querySelector<T>(`[data-testid="${testId}"]`);
  }

  function denyAllClipboardCopy() {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn().mockRejectedValue(new DOMException('Clipboard denied', 'NotAllowedError')),
      },
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: vi.fn().mockReturnValue(false),
    });
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    if (!hadScrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }
    vi.spyOn(apiClient, 'inspectRepo').mockResolvedValue({
      valid: true,
      isGitRepo: true,
      defaultBranch: 'main',
      recommendedVerifyCommands: [],
    });
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({
      task: makeTask('ws-a', 't-1', 'Sample', 'inbox'),
      events: [],
      handoffs: [],
    });
    vi.spyOn(apiClient, 'getMergePreview').mockRejectedValue(new Error('offline stub'));
    resetWorkspaceSync();
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useAppStore.setState(useAppStore.getInitialState(), true);
    if (!hadScrollIntoView) {
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
    if (originalClipboard) {
      Object.defineProperty(navigator, 'clipboard', originalClipboard);
    } else {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
    if (originalExecCommand) {
      Object.defineProperty(document, 'execCommand', originalExecCommand);
    } else {
      Reflect.deleteProperty(document, 'execCommand');
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('1) SettingsView groups app vs workspace tabs on narrow viewports and shows truncated active workspace scope beside Squad/Policy titles without squeezing Save', async () => {
    const wsA = makeWorkspace('ws-a', 'Workspace Alpha', '/home/tester/alpha');
    const longName =
      'Workspace-Beta-Very-Long-Enterprise-Monorepo-Name-Without-Spaces-To-Test-Truncation-At-390px';
    const wsB = makeWorkspace('ws-b', longName, '/home/tester/beta');

    useAppStore.setState(
      {
        ...useAppStore.getInitialState(),
        locale: 'en',
        activeView: 'settings',
        settingsTab: 'policy',
        activeWorkspaceId: wsA.id,
        activeWorkspace: wsA,
        workspaces: [wsA, wsB],
      },
      true,
    );

    await act(async () => {
      root.render(createElement(SettingsView));
    });

    // Narrow mobile nav separates App group (General, Workspaces + collapsible Tools & connections) from Workspace group (Squad, Policy + Patrols entry)
    const appGroup = byTestId('settings-mobile-group-app');
    const workspaceGroup = byTestId('settings-mobile-group-workspace');
    expect(appGroup.getAttribute('role')).toBe('group');
    expect(workspaceGroup.getAttribute('role')).toBe('group');
    expect(
      Array.from(appGroup.querySelectorAll<HTMLElement>('[data-testid^="settings-tab-mobile-"]')).map(
        (el) => el.dataset.testid,
      ),
    ).toEqual([
      'settings-tab-mobile-general',
      'settings-tab-mobile-shortcuts',
      'settings-tab-mobile-workspaces',
    ]);
    const mobileToolsToggle = byTestId('settings-mobile-tools-toggle');
    expect(mobileToolsToggle.getAttribute('aria-expanded')).toBe('false');
    await act(async () => mobileToolsToggle.click());
    expect(mobileToolsToggle.getAttribute('aria-expanded')).toBe('true');
    expect(
      Array.from(appGroup.querySelectorAll<HTMLElement>('[data-testid^="settings-tab-mobile-"]')).map(
        (el) => el.dataset.testid,
      ),
    ).toEqual([
      'settings-tab-mobile-general',
      'settings-tab-mobile-shortcuts',
      'settings-tab-mobile-workspaces',
      'settings-tab-mobile-adapters',
      'settings-tab-mobile-daemon',
      'settings-tab-mobile-webhooks',
    ]);
    expect(
      Array.from(
        workspaceGroup.querySelectorAll<HTMLElement>('[data-testid^="settings-tab-mobile-"]'),
      ).map((el) => el.dataset.testid),
    ).toEqual(['settings-tab-mobile-squad', 'settings-tab-mobile-policy', 'settings-tab-mobile-patrols']);

    expect(byTestId('settings-mobile-workspace-name').textContent).toBe(wsA.name);
    expect(byTestId('policy-workspace-scope-badge').textContent).toContain(wsA.name);

    // Switch from workspace A to workspace B with a very long name and inspect Policy & Squad headings
    await act(async () => {
      useAppStore.setState({ activeWorkspaceId: wsB.id, activeWorkspace: wsB });
    });

    const mobileWsName = byTestId('settings-mobile-workspace-name');
    expect(mobileWsName.textContent).toBe(longName);
    expect(mobileWsName.className).toContain('truncate');

    const policyBadge = byTestId('policy-workspace-scope-badge');
    expect(policyBadge.textContent).toContain(longName);
    expect(policyBadge.getAttribute('title')).toBe(longName);
    expect(policyBadge.querySelector('span')?.className).toContain('truncate');
    expect(policyBadge.className).toContain('min-w-0');
    expect(policyBadge.className).toContain('max-w-full');

    // Editing a policy field shows the dirty save bar with Save button preserved and unclipped
    const branchInput = byTestId<HTMLInputElement>('guardrails-branch-input');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(branchInput, 'release');
      branchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveButton = byTestId<HTMLButtonElement>('save-guardrails-button');
    expect(saveButton.disabled).toBe(false);
    expect(saveButton.parentElement?.className).toContain('shrink-0');

    // Squad tab also displays the active workspace scope badge beside its heading
    await act(async () => {
      useAppStore.setState({ settingsTab: 'squad', settingsGuardrailsDirty: false });
    });
    const squadBadge = byTestId('squad-workspace-scope-badge');
    expect(squadBadge.textContent).toContain(longName);
    expect(squadBadge.querySelector('span')?.className).toContain('truncate');
  });

  it('2) BoardView collapses empty columns in single-column narrow layout while keeping headers and drag-drop targets active', async () => {
    const ws = makeWorkspace('ws-board', 'Board WS', '/home/tester/board');
    const readyTask = makeTask(ws.id, 'task-ready-1', 'Ready merge task', 'ready');
    const updateTaskSpy = vi.fn().mockResolvedValue(readyTask);

    useAppStore.setState(
      {
        ...useAppStore.getInitialState(),
        locale: 'en',
        activeView: 'board',
        activeWorkspaceId: ws.id,
        activeWorkspace: ws,
        workspaces: [ws],
        tasks: [readyTask],
        updateTask: updateTaskSpy,
      },
      true,
    );

    await act(async () => {
      root.render(createElement(BoardView, { newTaskModalOpen: false }));
    });

    const boardGrid = byTestId('kanban-board');
    expect(boardGrid.className).toContain('grid-cols-1');
    expect(boardGrid.className).toContain('content-start');

    // Empty columns collapse their bodies and drop the 13.75rem single-column min-height
    for (const emptyColId of ['inbox', 'active', 'review'] as const) {
      const col = byTestId(`kanban-col-${emptyColId}`);
      const body = byTestId(`kanban-col-body-${emptyColId}`);
      expect(col.dataset.empty).toBe('true');
      expect(col.dataset.collapsedSingleCol).toBe('true');
      expect(col.className).toContain('min-h-0');
      expect(col.className).not.toMatch(/(^|\s)min-h-\[13\.75rem\]/);
      expect(col.className).toContain('md:@[26rem]:min-h-[13.75rem]');
      expect(body.className).toContain('hidden');
      expect(body.className).toContain('md:@[26rem]:block');
      expect(col.querySelector('h3')?.textContent?.trim()).toBeTruthy();
      expect(col.querySelector('header')?.textContent).toContain('0');
    }

    // Non-empty Ready column stays expanded with its card immediately reachable
    const readyCol = byTestId('kanban-col-ready');
    const readyBody = byTestId('kanban-col-body-ready');
    expect(readyCol.dataset.empty).toBe('false');
    expect(readyCol.dataset.collapsedSingleCol).toBe('false');
    expect(readyBody.className).not.toContain('hidden');
    expect(readyCol.textContent).toContain('Ready merge task');

    // Dragging a task onto a collapsed empty column expands its drop cue and accepts the drop
    const inboxCol = byTestId('kanban-col-inbox');
    const dragOverEvent = new Event('dragover', { bubbles: true, cancelable: true }) as Event & {
      dataTransfer: { dropEffect: string };
    };
    Object.defineProperty(dragOverEvent, 'dataTransfer', {
      value: { dropEffect: 'none' },
    });
    act(() => {
      inboxCol.dispatchEvent(dragOverEvent);
    });
    expect(inboxCol.dataset.dropActive).toBe('true');
    expect(inboxCol.dataset.collapsedSingleCol).toBe('false');
    expect(byTestId('kanban-col-body-inbox').className).not.toContain('hidden');

    const dropEvent = new Event('drop', { bubbles: true, cancelable: true }) as Event & {
      dataTransfer: { getData: (type: string) => string };
    };
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: { getData: () => readyTask.id },
    });
    act(() => {
      inboxCol.dispatchEvent(dropEvent);
    });
    expect(updateTaskSpy).toHaveBeenCalledWith(readyTask.id, { status: 'inbox' });
  });

  it('2b) BoardView caps expanded global Done bar proportionally with max-h-[min(42%,22rem)] so active lanes stay usable on short/large-font viewports', async () => {
    const ws = makeWorkspace('ws-done-narrow', 'Done Narrow WS', '/home/tester/done-narrow');
    const doneTask = makeTask(ws.id, 'task-done-1', 'Completed release verification', 'done');

    useAppStore.setState(
      {
        ...useAppStore.getInitialState(),
        locale: 'en',
        activeView: 'board',
        activeWorkspaceId: ws.id,
        activeWorkspace: ws,
        workspaces: [ws],
        tasks: [doneTask],
      },
      true,
    );

    await act(async () => {
      root.render(createElement(BoardView, { newTaskModalOpen: false }));
    });

    const readyCol = byTestId('kanban-col-ready');
    expect(readyCol.dataset.empty).toBe('true');
    expect(readyCol.dataset.collapsedSingleCol).toBe('true');

    // Bottom Done bar is retired (100% height for active lanes); top switcher toggles full-screen Archive view
    expect(host.querySelector('[data-testid="kanban-col-done"]')).toBeNull();
    // 看板 / 归档页签按 data-value 找；计数是页签里的最后一个元素
    const viewTab = (mode: 'board' | 'archive') =>
      byTestId('board-view-switcher').querySelector<HTMLButtonElement>(`[data-value="${mode}"]`)!;
    expect(viewTab('board').getAttribute('aria-selected')).toBe('true');
    expect(viewTab('archive').lastElementChild?.textContent).toBe('1');

    await act(async () => {
      viewTab('archive').click();
    });

    expect(viewTab('archive').getAttribute('aria-selected')).toBe('true');
    const archiveView = byTestId('board-archive-view');
    expect(archiveView.textContent).toContain(doneTask.title);
  });

  it('3) DeleteTaskDialog stays open with task title, error, cancel, and in-place retry when deletion fails, then closes and returns to board on retry success', async () => {
    const ws = makeWorkspace('ws-del', 'Delete WS', '/home/tester/del');
    const task = makeTask(ws.id, 'task-del-1', 'Critical release task', 'inbox');

    const deleteApiSpy = vi
      .spyOn(apiClient, 'deleteTask')
      .mockRejectedValueOnce(new Error('Database locked'))
      .mockResolvedValueOnce({ deleted: true });

    useAppStore.setState(
      {
        ...useAppStore.getInitialState(),
        locale: 'en',
        activeView: 'board',
        activeWorkspaceId: ws.id,
        activeWorkspace: ws,
        workspaces: [ws],
        tasks: [task],
        selectedTaskId: task.id,
      },
      true,
    );

    await act(async () => {
      root.render(createElement(BoardView, { newTaskModalOpen: false }));
    });

    // Open TaskDetailDrawer overflow menu -> click Delete task
    const actionsBtn = byTestId<HTMLButtonElement>('drawer-overflow-menu');
    await act(async () => {
      actionsBtn.click();
    });
    // 菜单项不带 testid，按角色和名称找
    const deleteItem = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
      (item) => item.textContent?.trim() === translate(useAppStore.getState().locale, 'board.drawer.deleteTask'),
    );
    await act(async () => {
      deleteItem!.click();
    });

    // 1st attempt fails -> dialog MUST stay open with task title, role="alert" error, cancel button, and Retry label
    await act(async () => {
      byTestId('confirm-dialog-confirm').click();
    });

    const dialog = byTestId('confirm-dialog');
    expect(dialog.textContent).toContain(task.title);
    const errBanner = byTestId('confirm-dialog-error');
    // 错误用 Notice danger：播报区（role=alert）在提示框里面
    expect(errBanner.querySelector('[role="alert"]')).not.toBeNull();
    expect(errBanner.textContent).toContain('Database locked');
    expect(byTestId<HTMLButtonElement>('confirm-dialog-cancel').disabled).toBe(false);
    const retryBtn = byTestId<HTMLButtonElement>('confirm-dialog-confirm');
    expect(retryBtn.disabled).toBe(false);
    expect(retryBtn.textContent).toBe('Retry Delete');
    expect(useAppStore.getState().tasks).toHaveLength(1);
    expect(queryTestId('task-detail-drawer')).not.toBeNull();

    // 2nd attempt (retry) succeeds -> dialog and drawer both close, task is removed, focus returns to board
    await act(async () => {
      retryBtn.click();
    });
    expect(deleteApiSpy).toHaveBeenCalledTimes(2);
    expect(queryTestId('confirm-dialog')).toBeNull();
    expect(queryTestId('task-detail-drawer')).toBeNull();
    expect(useAppStore.getState().tasks).toHaveLength(0);
    expect(document.activeElement).toBe(byTestId('board-filter-trigger'));
  });

  it('4) Workspace, Agent CLI, and CLI install paths/commands preserve whitespace on fallback, retain focus, and reset button + fallback state together on refresh', async () => {
    denyAllClipboardCopy();
    const fullRepoPath = '/home/tester/projects/repo  with  spaces/super-long-path';
    const fullAdapterPath = '/home/tester/.local/bin/claude  code-cli';
    const ws = makeWorkspace('ws-copy', 'Copy WS', fullRepoPath);
    const cliStatus = makeCliStatus();
    const getStatusSpy = vi.spyOn(apiClient, 'getCliInstallStatus').mockResolvedValue(cliStatus);

    useAppStore.setState(
      {
        ...useAppStore.getInitialState(),
        locale: 'en',
        activeView: 'settings',
        activeWorkspaceId: ws.id,
        activeWorkspace: ws,
        workspaces: [ws],
        loadingWorkspaces: false,
        adapters: [
          {
            id: 'claude',
            name: 'Claude Code',
            command: 'claude',
            description: 'Claude CLI',
            detected: true,
            binaryPath: fullAdapterPath,
            version: '1.0.0',
            defaultArgs: [],
            supportsInteractivePty: true,
            capabilities: {
              hooks: true,
              osc: true,
              resume: true,
              readOnly: true,
            },
          },
        ],
        refreshWorkspaceSummaries: vi.fn().mockResolvedValue(undefined),
      },
      true,
    );

    // A) WorkspacesSection path copy failure preserves consecutive spaces
    await act(async () => {
      root.render(createElement(WorkspacesSection));
    });
    const wsCopyBtn = byTestId<HTMLButtonElement>(`workspace-path-${ws.id}-copy`);
    act(() => wsCopyBtn.focus());
    await act(async () => {
      wsCopyBtn.click();
    });
    const wsPathText = byTestId(`workspace-path-${ws.id}-text`);
    expect(wsPathText.textContent).toBe(fullRepoPath);
    expect(wsPathText.className).toContain('select-text');
    expect(wsPathText.className).toContain('whitespace-pre-wrap');
    expect(wsPathText.className).toContain('break-all');
    expect(wsPathText.className).not.toContain('truncate');
    expect(wsCopyBtn.dataset.copyFailed).toBe('true');
    expect(byTestId(`workspace-path-${ws.id}-error`).getAttribute('role')).toBe('alert');
    expect(document.activeElement).toBe(wsCopyBtn);

    // B) AdaptersSection binary path copy failure preserves consecutive spaces
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => {
      root.render(createElement(AdaptersSection));
    });
    await act(async () => {
      byTestId<HTMLButtonElement>('adapter-toggle-claude').click();
    });
    const adapterCopyBtn = byTestId<HTMLButtonElement>('adapter-path-claude-copy');
    act(() => adapterCopyBtn.focus());
    await act(async () => {
      adapterCopyBtn.click();
    });
    const adapterPathText = byTestId('adapter-path-claude-text');
    expect(adapterPathText.textContent).toBe(fullAdapterPath);
    expect(adapterPathText.className).toContain('select-text');
    expect(adapterPathText.className).toContain('whitespace-pre-wrap');
    expect(adapterPathText.className).toContain('break-all');
    expect(adapterPathText.className).not.toContain('truncate');
    expect(adapterCopyBtn.dataset.copyFailed).toBe('true');
    expect(byTestId('adapter-path-claude-error').getAttribute('role')).toBe('alert');
    expect(document.activeElement).toBe(adapterCopyBtn);

    // C) CliInstallCard binary path + command copy failures stay synced with button state on refresh
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => {
      root.render(createElement(CliInstallCard));
    });
    const cliBinCopyBtn = byTestId<HTMLButtonElement>('cli-install-bin-path-copy');
    act(() => cliBinCopyBtn.focus());
    await act(async () => {
      cliBinCopyBtn.click();
    });
    const cliBinPathText = byTestId('cli-install-bin-path-text');
    expect(cliBinPathText.textContent).toBe(cliStatus.cli.target);
    expect(cliBinPathText.className).toContain('select-text');
    expect(cliBinPathText.className).toContain('whitespace-pre-wrap');
    expect(cliBinCopyBtn.dataset.copyFailed).toBe('true');
    expect(byTestId('cli-install-bin-path-error').getAttribute('role')).toBe('alert');
    expect(document.activeElement).toBe(cliBinCopyBtn);

    const pathCmdCopyBtn = byTestId<HTMLButtonElement>('cli-install-copy-path-cmd');
    act(() => pathCmdCopyBtn.focus());
    await act(async () => {
      pathCmdCopyBtn.click();
    });
    const pathCmdCode = byTestId('cli-install-cmd-path');
    expect(pathCmdCode.textContent).toBe(cliStatus.commands.addToPath);
    expect(pathCmdCode.className).toContain('select-text');
    expect(pathCmdCode.className).toContain('whitespace-pre-wrap');
    expect(pathCmdCode.className).not.toContain('truncate');
    expect(pathCmdCopyBtn.dataset.copyFailed).toBe('true');
    expect(byTestId('cli-install-copy-error-path').getAttribute('role')).toBe('alert');
    expect(document.activeElement).toBe(pathCmdCopyBtn);

    // Refreshing status with identical payload resets both fallback alerts AND CopyButton/CopyablePath state in-place
    getStatusSpy.mockClear();
    await act(async () => {
      byTestId<HTMLButtonElement>('cli-install-refresh-btn').click();
    });
    expect(getStatusSpy).toHaveBeenCalledTimes(1);
    expect(byTestId<HTMLButtonElement>('cli-install-bin-path-copy')).toBe(cliBinCopyBtn);
    expect(byTestId<HTMLButtonElement>('cli-install-copy-path-cmd')).toBe(pathCmdCopyBtn);
    expect(cliBinCopyBtn.dataset.copyFailed).toBe('false');
    expect(queryTestId('cli-install-bin-path-error')).toBeNull();
    expect(byTestId('cli-install-bin-path-text').className).toContain('truncate');
    expect(pathCmdCopyBtn.dataset.copyFailed).toBe('false');
    expect(queryTestId('cli-install-copy-error-path')).toBeNull();
    expect(byTestId('cli-install-cmd-path').className).toContain('truncate');
    expect(byTestId('cli-install-cmd-path').className).not.toContain('whitespace-pre-wrap');
  });
});
