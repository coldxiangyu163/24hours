// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonHealth,
  InspectRepoResponse,
  PatrolConfig,
  PatrolRun,
  SquadTemplate,
  WorkspaceConfig,
} from '@24hours/shared';
import { CommandPalette } from '../src/components/layout/CommandPalette';
import { WorkspaceCreatorForm } from '../src/components/layout/NewWorkspaceModal';
import { SidebarRail } from '../src/components/layout/SidebarRail';
import { PatrolsView } from '../src/components/patrols/PatrolsView';
import { DaemonConnectionSection } from '../src/components/settings/DaemonConnectionSection';
import { SettingsView } from '../src/components/settings/SettingsView';
import { translate } from '../src/i18n';
import { useAppStore } from '../src/store/appStore';

const timestamp = '2026-12-05T12:00:00.000Z';
const initialState = useAppStore.getState();

let host: HTMLDivElement;
let root: Root;

function makeWorkspace(id = 'ws-1', name = 'Alpha'): WorkspaceConfig {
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
        id: `${id}-dev`,
        workspaceId: id,
        role: 'dev',
        name: 'Dev',
        order: 0,
        adapterId: 'claude',
        permissionScope: 'workspace-write',
        autoRestart: false,
        persistent: true,
      },
    ],
  };
}

function makePatrol(id = 'pat-1', enabled = true): PatrolConfig {
  return {
    id,
    workspaceId: 'ws-1',
    name: 'CI Watchdog',
    kind: 'shell_check',
    enabled,
    intervalSec: 300,
    command: 'echo ok',
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function makePatrolRun(id = 'run-1', outcome: PatrolRun['outcome'] = 'quiet'): PatrolRun {
  return {
    id,
    patrolId: 'pat-1',
    workspaceId: 'ws-1',
    outcome,
    startedAt: timestamp,
    finishedAt: timestamp,
    durationMs: 120,
    exitCode: 0,
  };
}

function makeHealth(overrides: Partial<DaemonHealth> = {}): DaemonHealth {
  return {
    ok: true,
    pid: 4242,
    version: '0.1.0',
    uptimeSeconds: 3720,
    platform: 'linux',
    nodeVersion: 'v22.14.0',
    sqliteDriver: 'node:sqlite',
    ptyReady: true,
    ...overrides,
  } as DaemonHealth;
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = host.querySelector<T>(`[data-testid="${id}"]`);
  if (!el) throw new Error(`Missing [data-testid="${id}"]`);
  return el;
}

function query<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return host.querySelector<T>(`[data-testid="${id}"]`);
}

function click(el: HTMLElement) {
  return act(async () => {
    el.click();
  });
}

function fill(control: HTMLInputElement, value: string) {
  return act(async () => {
    Reflect.set(Object.getPrototypeOf(control), 'value', value, control);
    control.dispatchEvent(new Event('input', { bubbles: true }));
    control.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected network request')));
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  window.location.hash = '';
  useAppStore.setState(initialState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Task #84 Part 1: First-run WorkspaceCreatorForm & empty SidebarRail', () => {
  it.each(['en', 'zh-CN'] as const)(
    'collapses team templates behind Change team, preserves repo trust boundaries, and streamlines customize summary in %s',
    async (locale) => {
      const customTemplate: SquadTemplate = {
        id: 'custom-research-squad',
        name: 'Custom Research Team',
        description: 'Custom unknown template',
        panes: [{ role: 'dev', name: 'Researcher', adapterId: 'claude', permissionScope: 'workspace-write', autoRestart: false, persistent: true, order: 0 }],
      };
      const inspectResult: InspectRepoResponse = {
        valid: true,
        exists: true,
        isGitRepo: true,
        defaultBranch: 'develop',
        hasRepoConfig: true,
        repoConfigHasExecFields: true,
        repoConfigSummary: {
          sourcePath: '.24hours/workspace.json',
          hasVerifyCommands: false,
          hasCustomPaneCommands: true,
          customPaneCount: 2,
          hasPatrols: false,
        },
        recommendedVerifyCommands: ['pnpm test'],
      };
      const inspectRepo = vi.fn().mockResolvedValue(inspectResult);
      const createWorkspace = vi.fn().mockResolvedValue(makeWorkspace());

      await act(async () => {
        useAppStore.setState({
          locale,
          adapters: [
            { id: 'claude', name: 'Claude Code', detected: true, command: 'claude', defaultArgs: [] },
            { id: 'codex', name: 'Codex CLI', detected: true, command: 'codex', defaultArgs: [] },
          ],
          templates: [customTemplate],
          inspectRepo,
          createWorkspace,
        });
        root.render(createElement(WorkspaceCreatorForm));
      });

      // Unknown template falls back to its own name; templates are collapsed out of DOM/Tab order
      expect(byId('workspace-selected-team-name').textContent).toBe('Custom Research Team');
      const changeTeamBtn = byId<HTMLButtonElement>('workspace-change-team-toggle');
      expect(changeTeamBtn.tagName).toBe('BUTTON');
      expect(changeTeamBtn.getAttribute('aria-expanded')).toBe('false');
      expect(changeTeamBtn.textContent).toContain(translate(locale, 'newWorkspace.changeTeam'));
      expect(query('workspace-team-picker')).toBeNull();
      expect(byId('workspace-launch-preview').textContent).toContain('Claude Code');
      expect(query('workspace-customize-summary')).toBeNull();

      // Enter repo path & inspect -> recommended verify + trust confirmation stay beside repo path
      await fill(byId<HTMLInputElement>('workspace-repo-input'), '/tmp/my-repo');
      await act(async () => {
        byId('workspace-repo-input').focus();
        byId('workspace-change-team-toggle').focus();
        await Promise.resolve();
      });
      await vi.waitFor(() => expect(byId('repo-config-trust-panel')).toBeTruthy());
      expect(byId('repo-recommended-verify-panel').textContent).toContain('pnpm test');
      expect(byId('workspace-customize-summary').textContent).toBe('my-repo · develop');

      // Toggling team/customize disclosures NEVER grants repo config trust
      const trustCheckbox = byId<HTMLInputElement>('trust-repo-config-checkbox');
      expect(trustCheckbox.checked).toBe(false);
      await click(changeTeamBtn);
      expect(byId('workspace-team-picker')).toBeTruthy();
      expect(trustCheckbox.checked).toBe(false);
      await click(changeTeamBtn);
      expect(query('workspace-team-picker')).toBeNull();
      expect(trustCheckbox.checked).toBe(false);

      // Explicitly trusting repo config switches team label to summaryRepoPanes; toggling Change team without picking keeps it
      await click(trustCheckbox);
      expect(byId('workspace-selected-team-name').textContent).toBe(
        translate(locale, 'newWorkspace.summaryRepoPanes'),
      );
      await click(changeTeamBtn);
      await click(changeTeamBtn);
      expect(byId('workspace-selected-team-name').textContent).toBe(
        translate(locale, 'newWorkspace.summaryRepoPanes'),
      );

      // Selecting a template overrides repo panes, collapses picker, and returns focus to Change team
      await click(changeTeamBtn);
      await click(byId(`squad-template-${customTemplate.id}`));
      expect(query('workspace-team-picker')).toBeNull();
      expect(changeTeamBtn.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(changeTeamBtn);
      expect(byId('workspace-selected-team-name').textContent).toBe('Custom Research Team');

      // Disabling worktree & changing max review rounds appends summaryWorktreeOff & maxReviewRounds
      await click(byId('workspace-customize-toggle'));
      await click(byId('workspace-worktree-toggle'));
      // 最大评审轮数是步进器（默认 2）：加两次到 4
      const increaseRounds = byId('workspace-max-rounds-input').querySelector<HTMLButtonElement>('[data-step="increment"]')!;
      await click(increaseRounds);
      await click(increaseRounds);
      // 摘要只在收起时显示
      expect(query('workspace-customize-summary')).toBeNull();
      await click(byId('workspace-customize-toggle'));
      const summary = byId('workspace-customize-summary').textContent ?? '';
      expect(summary).toContain('my-repo');
      expect(summary).toContain('develop');
      expect(summary).toContain(translate(locale, 'newWorkspace.summaryWorktreeOff'));
      expect(summary).toContain(translate(locale, 'newWorkspace.maxReviewRounds'));
      expect(summary).toContain('4');
    },
  );

  it('hides workspace create/manage buttons and empty dashed button in SidebarRail when workspace list is empty', async () => {
    await act(async () => {
      useAppStore.setState({
        locale: 'en',
        workspaces: [],
        activeWorkspace: null,
        activeWorkspaceId: null,
        railCollapsed: false,
      });
      root.render(createElement(SidebarRail));
    });

    expect(byId('sidebar-header')).toBeTruthy();
    expect(query('new-workspace-button')).toBeNull();
    expect(query('manage-workspaces-button')).toBeNull();
    expect(host.querySelector('section[data-testid="sidebar-workspaces"] button.border-dashed')).toBeNull();

    // Collapsed empty sidebar also omits new-workspace-button
    await act(async () => useAppStore.setState({ railCollapsed: true }));
    expect(query('new-workspace-button')).toBeNull();

    // Once a workspace exists, header & collapsed new-workspace controls appear
    const ws = makeWorkspace();
    await act(async () => useAppStore.setState({ workspaces: [ws], activeWorkspace: ws, activeWorkspaceId: ws.id, railCollapsed: false }));
    expect(byId('new-workspace-button')).toBeTruthy();
    expect(byId('manage-workspaces-button')).toBeTruthy();
    await act(async () => useAppStore.setState({ railCollapsed: true }));
    expect(byId('new-workspace-button')).toBeTruthy();
  });
});

describe('Task #84 Part 2: SettingsView Tools & connections disclosure & DaemonConnectionSection diagnostics', () => {
  it('shares Tools & connections expanded state with separate desktop/mobile IDs, preserves daemon draft when collapsed, and keeps #settings-verify scroll', async () => {
    const ws = makeWorkspace();
    const scrollSpy = vi.fn();
    const origScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollSpy;

    try {
      await act(async () => {
        useAppStore.setState({
          locale: 'en',
          activeView: 'settings',
          settingsTab: 'general',
          activeWorkspaceId: ws.id,
          activeWorkspace: ws,
          workspaces: [ws],
          daemonUrl: 'http://127.0.0.1:24042',
          authToken: '',
          health: makeHealth(),
          wsStatus: 'connected',
        });
        root.render(createElement(SettingsView));
      });

      const desktopToggle = byId<HTMLButtonElement>('settings-tools-toggle');
      const mobileToggle = byId<HTMLButtonElement>('settings-mobile-tools-toggle');
      expect(desktopToggle.getAttribute('aria-expanded')).toBe('false');
      expect(mobileToggle.getAttribute('aria-expanded')).toBe('false');
      expect(desktopToggle.getAttribute('aria-controls')).not.toBe(
        mobileToggle.getAttribute('aria-controls'),
      );
      expect(query('settings-tab-adapters')).toBeNull();
      expect(query('settings-tab-daemon')).toBeNull();

      // Direct switch into daemon auto-expands Tools & connections
      await act(async () => useAppStore.getState().openSettingsTab('daemon'));
      expect(desktopToggle.getAttribute('aria-expanded')).toBe('true');
      expect(mobileToggle.getAttribute('aria-expanded')).toBe('true');
      expect(byId('settings-tab-daemon')).toBeTruthy();
      expect(byId('daemon-url-input')).toBeTruthy();

      // Edit daemon URL draft, then manually collapse Tools & connections
      await fill(byId<HTMLInputElement>('daemon-url-input'), 'http://127.0.0.1:29999');
      expect(useAppStore.getState().settingsGuardrailsDirty).toBe(true);

      await click(desktopToggle);
      expect(desktopToggle.getAttribute('aria-expanded')).toBe('false');
      expect(mobileToggle.getAttribute('aria-expanded')).toBe('false');
      expect(query('settings-tab-daemon')).toBeNull();
      // Active sub-page name is indicated on the collapsed toggle, content & draft stay mounted
      expect(byId('settings-tools-active-label').textContent).toBe('Service & Remote');
      expect(byId('settings-mobile-tools-active-label').textContent).toContain('Service & Remote');
      // Mobile app nav row wraps rather than clipping Tools & connections off to the right on narrow viewports
      const mobileAppRow = mobileToggle.parentElement!;
      expect(mobileAppRow.classList.contains('flex-wrap')).toBe(true);
      expect(mobileAppRow.classList.contains('overflow-x-auto')).toBe(false);
      expect(mobileToggle.classList.contains('max-w-full')).toBe(true);
      expect(mobileToggle.classList.contains('flex-wrap')).toBe(true);
      expect(byId<HTMLInputElement>('daemon-url-input').value).toBe('http://127.0.0.1:29999');
      expect(useAppStore.getState().settingsGuardrailsDirty).toBe(true);

      // Navigating via Workspace -> 24h Patrols entry is protected by the draft guard
      await click(byId('settings-tab-patrols'));
      expect(byId('confirm-dialog')).toBeTruthy();
      expect(useAppStore.getState().activeView).toBe('settings');
      await click(byId('confirm-dialog-confirm'));
      expect(useAppStore.getState()).toMatchObject({ activeView: 'settings', settingsTab: 'patrols' });

      // #settings-verify hash routes to policy and scrolls to #settings-verify
      await act(async () => root.unmount());
      window.location.hash = '#settings-verify';
      root = createRoot(host);
      await act(async () => {
        useAppStore.setState({ activeView: 'settings', settingsTab: 'general' });
        root.render(createElement(SettingsView));
      });
      expect(useAppStore.getState().settingsTab).toBe('policy');
      expect(scrollSpy).toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = origScroll;
    }
  });

  it.each(['en', 'zh-CN'] as const)(
    'collapses Runtime Diagnostics by default and surfaces PTY status beside collapsed heading when ptyReady is false in %s',
    async (locale) => {
      await act(async () => {
        useAppStore.setState({
          locale,
          daemonUrl: 'http://127.0.0.1:24042',
          health: makeHealth({ ptyReady: true }),
          wsStatus: 'connected',
        });
        root.render(createElement(DaemonConnectionSection));
      });

      const toggle = byId<HTMLButtonElement>('daemon-diagnostics-toggle');
      expect(toggle.tagName).toBe('BUTTON');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(toggle.classList.contains('focus-ring-inset')).toBe(true);
      // 开关是贴边的行：卡片不留内边距、按圆角裁切悬停底，焦点框画在按钮里面，不会被裁掉
      const card = toggle.parentElement!;
      expect(card.dataset.padding).toBe('none');
      expect(toggle.textContent).toContain(translate(locale, 'settings.daemon.diagnosticsCardTitle'));
      expect(query('daemon-diagnostics-panel')).toBeNull();
      expect(query('daemon-diagnostics-pty-status')).toBeNull();

      // When ptyReady is false, collapsed header explicitly shows terminal off status
      await act(async () => {
        useAppStore.setState({ health: makeHealth({ ptyReady: false }) });
      });
      const ptyWarn = byId('daemon-diagnostics-pty-status');
      expect(ptyWarn.textContent).not.toContain('PTY');
      expect(ptyWarn.textContent).toContain(translate(locale, 'settings.daemon.ptyOff'));

      // Expanding reveals platform, node, sqlite, PTY, PID, uptime, and client
      await click(toggle);
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      // 展开的面板是同一张卡的下一行，由卡片的行分隔线隔开
      expect(card.hasAttribute('data-divided')).toBe(true);
      expect(byId('daemon-diagnostics-panel').parentElement).toBe(card);
      const panelText = byId('daemon-diagnostics-panel').textContent ?? '';
      expect(panelText).toContain('linux');
      expect(panelText).toContain('v22.14.0');
      expect(panelText).toContain('node:sqlite');
      expect(panelText).toContain('#4242');
    },
  );
});

describe('Task #84 Part 3: CommandPalette view scoping & PatrolsView history filter disclosure', () => {
  it('omits panes/board/patrols commands when no workspace is active while keeping Settings and New Workspace', async () => {
    await act(async () => {
      useAppStore.setState({
        locale: 'en',
        workspaces: [],
        activeWorkspace: null,
        activeWorkspaceId: null,
      });
      root.render(
        createElement(CommandPalette, {
          open: true,
          onClose: () => {},
          onNewTask: () => {},
          onNewPatrol: () => {},
        }),
      );
    });

    expect(query('command-item-view-panes')).toBeNull();
    expect(query('command-item-view-board')).toBeNull();
    expect(query('command-item-view-patrols')).toBeNull();
    expect(byId('command-item-view-settings')).toBeTruthy();
    expect(byId('command-item-action-new-workspace')).toBeTruthy();

    const ws = makeWorkspace();
    await act(async () => {
      useAppStore.setState({ workspaces: [ws], activeWorkspace: ws, activeWorkspaceId: ws.id });
    });
    expect(byId('command-item-view-panes')).toBeTruthy();
    expect(byId('command-item-view-board')).toBeTruthy();
    expect(byId('command-item-view-patrols')).toBeTruthy();
  });

  it('hides PatrolsView run history filters when recentPatrolRuns is empty and keeps clear filters when filtered result is empty', async () => {
    const ws = makeWorkspace();
    await act(async () => {
      useAppStore.setState({
        locale: 'en',
        activeWorkspace: ws,
        activeWorkspaceId: ws.id,
        workspaces: [ws],
        patrols: [makePatrol()],
        recentPatrolRuns: [],
        tasks: [],
        handoffs: [],
      });
      root.render(createElement(PatrolsView));
    });

    expect(byId('patrol-runs-list')).toBeTruthy();
    expect(query('patrol-runs-filters')).toBeNull();
    expect(query('patrol-runs-outcome-filter')).toBeNull();
    expect(query('patrol-runs-patrol-filter')).toBeNull();

    // Once runs exist, filter controls appear; filtering to an outcome with 0 matches shows Reset filters
    await act(async () => {
      useAppStore.setState({ recentPatrolRuns: [makePatrolRun('run-1', 'quiet')] });
    });
    expect(byId('patrol-runs-filters')).toBeTruthy();
    await click(byId('patrol-runs-outcome-filter').querySelector<HTMLElement>('[data-value="error"]')!);
    const resetBtn = Array.from(byId('patrol-runs-list').querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.includes(translate('en', 'patrols.runs.resetFilters')),
    );
    expect(resetBtn).toBeTruthy();
    await click(resetBtn!);
    expect(query('patrol-run-row-run-1')).toBeNull();
    await click(byId('patrol-runs-show-heartbeats'));
    expect(byId('patrol-run-row-run-1')).toBeTruthy();
  });
});
