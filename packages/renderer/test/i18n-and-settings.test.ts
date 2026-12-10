import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_VERSION, type WorkspaceConfig } from '@24hours/shared';

// In Zustand v5, React.useSyncExternalStore's SSR snapshot reads api.getInitialState().
// Redirect getInitialState() to api.getState() in this SSR test suite so useAppStore.setState()
// updates are reflected cleanly in renderToStaticMarkup without modifying production store code.
vi.mock('zustand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zustand')>();
  const { createStore } = await import('zustand/vanilla');
  const wrapCreate = (createState?: unknown): unknown => {
    if (!createState) return wrapCreate;
    const api = createStore(createState as never);
    const ssrApi = { ...api, getInitialState: () => api.getState() };
    const useBoundStore = (selector?: (s: unknown) => unknown) =>
      actual.useStore(ssrApi as never, selector as never);
    return Object.assign(useBoundStore, api);
  };
  return {
    ...actual,
    create: wrapCreate,
  };
});

import {
  EN_MESSAGES,
  ZH_CN_MESSAGES,
  normalizeLocale,
  resolveInitialLocale,
  translate,
  type TranslationKey,
} from '../src/i18n';
import {
  AdaptersSection,
  formatDisplayBinaryPath,
} from '../src/components/settings/AdaptersSection';
import { DaemonConnectionSection } from '../src/components/settings/DaemonConnectionSection';
import { GeneralSection } from '../src/components/settings/GeneralSection';
import { GuardrailsSection } from '../src/components/settings/GuardrailsSection';
import { SettingsView } from '../src/components/settings/SettingsView';
import { SquadSection } from '../src/components/settings/SquadSection';
import {
  WorkspacesSection,
  filterWorkspaces,
  formatCompactHomePath,
} from '../src/components/settings/WorkspacesSection';
import { CommandPalette } from '../src/components/layout/CommandPalette';
import { PatrolsView } from '../src/components/patrols/PatrolsView';
import { apiClient } from '../src/api/client';
import { useAppStore } from '../src/store/appStore';
import { DEFAULT_UI_FONT_SIZE } from '../src/utils/uiFontSize';

function makeWorkspace(overrides?: Partial<WorkspaceConfig>): WorkspaceConfig {
  return {
    id: 'ws-demo',
    name: 'PulseLedger Demo',
    repoPath: '/tmp/pulseledger',
    defaultBranch: 'main',
    worktreeEnabled: true,
    worktreeBaseDir: '.24hours/worktrees',
    maxReviewRounds: 2,
    reviewMode: 'single',
    mergeAuthority: 'human',
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    verifyCommands: [
      {
        id: 'verify-1',
        name: 'Typecheck',
        command: 'pnpm typecheck',
        timeoutMs: 60_000,
        optional: false,
      },
    ],
    panes: [
      {
        id: 'pane-dev',
        workspaceId: 'ws-demo',
        name: 'Dev',
        role: 'dev',
        adapterId: 'claude',
        permissionScope: 'workspace-write',
        autoRestart: true,
        persistent: true,
        order: 0,
      },
      {
        id: 'pane-rev',
        workspaceId: 'ws-demo',
        name: 'Reviewer',
        role: 'review',
        adapterId: 'codex',
        permissionScope: 'read-only',
        autoRestart: true,
        persistent: true,
        order: 1,
      },
    ],
    patrols: [],
    autoStartPanes: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function extractPlaceholders(template: string): string[] {
  const matches = template.match(/\{([a-zA-Z0-9_]+)\}/g) ?? [];
  return [...new Set(matches)].sort();
}

describe('i18n core dictionaries & locale resolution', () => {
  it('enforces 100% key parity, non-empty values, and matching interpolation tokens between EN and ZH-CN', () => {
    const enKeys = Object.keys(EN_MESSAGES).sort() as TranslationKey[];
    const zhKeys = Object.keys(ZH_CN_MESSAGES).sort() as TranslationKey[];

    expect(zhKeys).toEqual(enKeys);
    expect(enKeys.length).toBeGreaterThan(0);

    for (const key of enKeys) {
      const enVal = EN_MESSAGES[key];
      const zhVal = ZH_CN_MESSAGES[key];
      expect(enVal.trim().length, `EN key "${key}" must be non-empty`).toBeGreaterThan(0);
      expect(zhVal.trim().length, `ZH-CN key "${key}" must be non-empty`).toBeGreaterThan(0);
      expect(
        extractPlaceholders(zhVal),
        `Placeholders for key "${key}" must match between EN and ZH-CN`,
      ).toEqual(extractPlaceholders(enVal));
    }
  });

  it('interpolates {param} placeholders cleanly in en and zh-CN', () => {
    expect(translate('en', 'settings.general.version', { version: '1.2.3' })).toBe('24hours v1.2.3');
    expect(translate('zh-CN', 'settings.policy.summaryRounds', { count: 3 })).toBe('3 轮');
    expect(translate('en', 'settings.adapters.detectedCount', { detected: 4, total: 8 })).toBe(
      '4/8 detected',
    );
    expect(translate('zh-CN', 'settings.adapters.detectedCount', { detected: 4, total: 8 })).toBe(
      '已检测 4/8',
    );
    // Unmatched tokens are preserved rather than silently erased
    expect(translate('en', 'settings.general.version', {})).toBe('24hours v{version}');
  });

  it('normalizeLocale and resolveInitialLocale handle zh-CN, zh-Hans, zh-TW, en-US, stored overrides, and fallbacks', () => {
    expect(normalizeLocale('zh')).toBe('zh-CN');
    expect(normalizeLocale('zh-CN')).toBe('zh-CN');
    expect(normalizeLocale('zh-Hans')).toBe('zh-CN');
    expect(normalizeLocale('zh-TW')).toBe('zh-CN');
    expect(normalizeLocale('zh_CN')).toBe('zh-CN');
    expect(normalizeLocale('en')).toBe('en');
    expect(normalizeLocale('en-US')).toBe('en');
    expect(normalizeLocale('en_GB')).toBe('en');
    expect(normalizeLocale('fr-FR')).toBeNull();
    expect(normalizeLocale('')).toBeNull();
    expect(normalizeLocale(null)).toBeNull();
    expect(normalizeLocale(undefined)).toBeNull();

    // Stored override wins over navigatorLanguage
    expect(resolveInitialLocale({ stored: 'en', navigatorLanguage: 'zh-CN' })).toBe('en');
    expect(resolveInitialLocale({ stored: 'zh-CN', navigatorLanguage: 'en-US' })).toBe('zh-CN');

    // Navigator language fallback when stored is null or invalid
    expect(resolveInitialLocale({ stored: null, navigatorLanguage: 'zh-Hans' })).toBe('zh-CN');
    expect(resolveInitialLocale({ stored: null, navigatorLanguage: 'zh-TW' })).toBe('zh-CN');
    expect(resolveInitialLocale({ stored: null, navigatorLanguage: 'en-US' })).toBe('en');
    expect(resolveInitialLocale({ stored: 'invalid-locale', navigatorLanguage: 'zh-CN' })).toBe(
      'zh-CN',
    );

    // Unsupported navigator language falls back to 'en'
    expect(resolveInitialLocale({ stored: null, navigatorLanguage: 'ja-JP' })).toBe('en');
    expect(resolveInitialLocale({ stored: null, navigatorLanguage: null })).toBe('en');
  });
});

describe('SettingsView discrete tab switching, GeneralSection, and GuardrailsSection', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'window', {
      value: {},
      configurable: true,
      writable: true,
    });
    useAppStore.setState({
      locale: 'en',
      theme: 'dark',
      settingsTab: 'general',
      terminalFontSize: DEFAULT_UI_FONT_SIZE,
      terminalFontSizeFollowsUi: true,
      activeWorkspace: makeWorkspace(),
      adapters: [
        {
          id: 'claude',
          name: 'Claude Code',
          command: 'claude',
          description: 'Anthropic coding CLI',
          detected: true,
          version: '1.0.24',
          binaryPath: '/usr/local/bin/claude',
          capabilities: { hooks: true, osc: true, resume: true, readOnly: true },
        },
        {
          id: 'codex',
          name: 'Codex CLI',
          command: 'codex',
          description: 'OpenAI coding CLI',
          detected: false,
          capabilities: { hooks: false, osc: false, resume: true, readOnly: true },
        },
      ],
      panes: [],
      health: {
        ok: true,
        version: APP_VERSION,
        pid: 4242,
        uptimeSeconds: 3600,
        platform: 'linux',
        nodeVersion: 'v24.0.0',
        sqliteDriver: 'better-sqlite3',
        ptyReady: true,
      },
      wsStatus: 'connected',
      daemonUrl: 'http://127.0.0.1:24042',
      authToken: '',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, 'window', {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
  });

  it('renders ONLY the active discrete tab in SettingsView with flush-left secondary rail and full-width unified canvas', () => {
    const generalHtml = renderToStaticMarkup(
      createElement(SettingsView, { activeTabOverride: 'general' }),
    );
    expect(generalHtml).toContain('data-testid="settings-view"');
    // Full-width outer desktop workbench canvas across all 6 settings sections (no split max-w-5xl width jumps or scrollbar width shift)
    expect(generalHtml).toContain('[scrollbar-gutter:stable]');
    expect(generalHtml).toContain('w-full px-5 py-5 sm:px-6 sm:py-5');
    expect(generalHtml).not.toContain('mx-auto');
    expect(generalHtml).not.toContain('max-w-3xl');
    expect(generalHtml).not.toContain('max-w-5xl');
    expect(generalHtml).toContain('data-testid="settings-tab-general"');
    expect(generalHtml).toContain('data-testid="settings-tab-workspaces"');
    expect(generalHtml).toContain('data-testid="settings-tools-toggle"');
    expect(generalHtml).not.toContain('data-testid="settings-tab-adapters"');
    expect(generalHtml).not.toContain('data-testid="settings-tab-daemon"');
    expect(generalHtml).toContain('data-testid="settings-tab-squad"');
    expect(generalHtml).toContain('data-testid="settings-tab-policy"');
    expect(generalHtml).toContain('data-testid="settings-tab-patrols"');
    expect(generalHtml).toContain('data-testid="settings-tab-mobile-general"');
    expect(generalHtml).toContain('data-testid="settings-tab-mobile-workspaces"');
    expect(generalHtml).toContain('data-testid="settings-mobile-tools-toggle"');
    expect(generalHtml).toContain('PulseLedger Demo');
    expect(generalHtml).toContain('data-testid="general-section"');
    expect(generalHtml).not.toContain('data-testid="workspaces-section"');
    expect(generalHtml).not.toContain('data-testid="adapters-section"');
    expect(generalHtml).not.toContain('data-testid="daemon-connection-section"');
    expect(generalHtml).not.toContain('data-testid="squad-section"');
    expect(generalHtml).not.toContain('data-testid="guardrails-section"');

    // Workspaces tab renders ONLY WorkspacesSection inside full-width canvas (no form max-w on table views)
    const workspacesHtml = renderToStaticMarkup(
      createElement(SettingsView, { activeTabOverride: 'workspaces' }),
    );
    expect(workspacesHtml).toContain('w-full px-5 py-5 sm:px-6 sm:py-5');
    expect(workspacesHtml).not.toContain('mx-auto');
    expect(workspacesHtml).not.toContain('max-w-5xl');
    expect(workspacesHtml).toContain('data-testid="workspaces-section"');
    expect(workspacesHtml).not.toContain('data-testid="general-section"');
    expect(workspacesHtml).not.toContain('data-testid="guardrails-section"');

    // Policy tab renders ONLY GuardrailsSection in the same full-width canvas (no max-w-5xl cap)
    const policyHtml = renderToStaticMarkup(
      createElement(SettingsView, { activeTabOverride: 'policy' }),
    );
    expect(policyHtml).toContain('w-full px-5 py-5 sm:px-6 sm:py-5');
    expect(policyHtml).not.toContain('mx-auto');
    expect(policyHtml).not.toContain('max-w-3xl');
    expect(policyHtml).not.toContain('max-w-5xl');
    expect(policyHtml).toContain('data-testid="guardrails-section"');
    expect(policyHtml).not.toContain('data-testid="general-section"');
    expect(policyHtml).not.toContain('data-testid="adapters-section"');
    expect(policyHtml).not.toContain('data-testid="daemon-connection-section"');
    expect(policyHtml).not.toContain('data-testid="squad-section"');

    // Adapters tab renders ONLY AdaptersSection (table layout stays full width) and auto-expands Tools & connections
    const adaptersHtml = renderToStaticMarkup(
      createElement(SettingsView, { activeTabOverride: 'adapters' }),
    );
    expect(adaptersHtml).toContain('data-testid="settings-tab-adapters"');
    expect(adaptersHtml).toContain('data-testid="settings-tab-daemon"');
    expect(adaptersHtml).toContain('w-full px-5 py-5 sm:px-6 sm:py-5');
    expect(adaptersHtml).not.toContain('mx-auto');
    expect(adaptersHtml).not.toContain('max-w-5xl');
    expect(adaptersHtml).toContain('data-testid="adapters-section"');
    expect(adaptersHtml).not.toContain('data-testid="general-section"');
    expect(adaptersHtml).not.toContain('data-testid="guardrails-section"');

    // Daemon tab renders ONLY DaemonConnectionSection in the same full-width canvas and auto-expands Tools & connections
    const daemonHtml = renderToStaticMarkup(
      createElement(SettingsView, { activeTabOverride: 'daemon' }),
    );
    expect(daemonHtml).toContain('data-testid="settings-tab-adapters"');
    expect(daemonHtml).toContain('data-testid="settings-tab-daemon"');
    expect(daemonHtml).toContain('w-full px-5 py-5 sm:px-6 sm:py-5');
    expect(daemonHtml).not.toContain('mx-auto');
    expect(daemonHtml).not.toContain('max-w-5xl');
    expect(daemonHtml).toContain('data-testid="daemon-connection-section"');
    expect(daemonHtml).toContain('data-testid="daemon-url-input"');
    expect(daemonHtml).toContain('data-testid="daemon-connect-button"');
    expect(daemonHtml).not.toContain('data-testid="general-section"');
    expect(daemonHtml).not.toContain('data-testid="open-shortcuts-button"');
    expect(daemonHtml).not.toContain('data-testid="tray-close-toggle"');

    // Squad tab renders ONLY SquadSection (table layout stays full width)
    const squadHtml = renderToStaticMarkup(
      createElement(SettingsView, { activeTabOverride: 'squad' }),
    );
    expect(squadHtml).toContain('w-full px-5 py-5 sm:px-6 sm:py-5');
    expect(squadHtml).not.toContain('mx-auto');
    expect(squadHtml).not.toContain('max-w-5xl');
    expect(squadHtml).toContain('data-testid="squad-section"');
    expect(squadHtml).not.toContain('data-testid="general-section"');
    expect(squadHtml).not.toContain('data-testid="guardrails-section"');
  });

  it('hides workspace group and falls back smoothly to general when activeWorkspace is null', () => {
    useAppStore.setState({ activeWorkspace: null, settingsTab: 'policy' });

    const html = renderToStaticMarkup(createElement(SettingsView));
    expect(html).toContain('data-testid="general-section"');
    expect(html).not.toContain('data-testid="guardrails-section"');
    expect(html).not.toContain('data-testid="settings-tab-squad"');
    expect(html).not.toContain('data-testid="settings-tab-policy"');
  });

  it('renders localized SettingsView navigation and GeneralSection controls in en and zh-CN', () => {
    // English
    useAppStore.setState({ locale: 'en', theme: 'light', terminalFontSize: 15, terminalFontSizeFollowsUi: false });
    const enHtml = renderToStaticMarkup(createElement(GeneralSection));
    expect(enHtml).toContain('data-testid="general-section"');
    expect(enHtml).toContain('Appearance &amp; Language');
    expect(enHtml).toContain('data-testid="locale-switch-zh"');
    expect(enHtml).toContain('data-testid="locale-switch-en"');
    expect(enHtml).toContain('data-testid="theme-switch-dark"');
    expect(enHtml).toContain('data-testid="theme-switch-light"');
    expect(enHtml).toContain('data-testid="font-size-decrease"');
    expect(enHtml).toContain('data-testid="font-size-increase"');
    expect(enHtml).toContain('15px');
    expect(enHtml).toContain('data-testid="font-size-reset"');
    expect(enHtml).toContain(`24hours v${APP_VERSION}`);
    expect(enHtml).toContain('data-testid="open-shortcuts-button"');
    expect(enHtml).toContain('Keyboard Shortcuts');
    // L3 Advanced performance & compatibility collapsed by default with 1-line summary
    expect(enHtml).toContain('data-testid="general-advanced-toggle"');
    expect(enHtml).toContain('aria-expanded="false"');
    expect(enHtml).toContain('data-testid="general-advanced-summary"');
    expect(enHtml).toContain('Drawing: Auto');
    expect(enHtml).not.toContain('data-testid="terminal-renderer-auto"');
    // Web mode omits tray toggles
    expect(enHtml).not.toContain('data-testid="tray-close-toggle"');
    expect(enHtml).not.toContain('data-testid="tray-suspend-toggle"');
    expect(enHtml).not.toContain('data-testid="launch-at-login-toggle"');

    // Chinese + Electron tray bridge
    Object.defineProperty(globalThis, 'window', {
      value: {
        twentyFourHours: {
          isElectron: true,
          getDesktopPreferences: vi
            .fn()
            .mockResolvedValue({ minimizeToTrayOnClose: true, suspendWindowInTray: true }),
          setDesktopPreferences: vi
            .fn()
            .mockResolvedValue({ minimizeToTrayOnClose: true, suspendWindowInTray: true }),
        },
      },
      configurable: true,
      writable: true,
    });
    useAppStore.setState({ locale: 'zh-CN', theme: 'dark', terminalFontSize: DEFAULT_UI_FONT_SIZE, terminalFontSizeFollowsUi: true });

    const zhSettingsHtml = renderToStaticMarkup(
      createElement(SettingsView, { activeTabOverride: 'general' }),
    );
    expect(zhSettingsHtml).toContain('应用');
    expect(zhSettingsHtml).toContain('通用');
    expect(zhSettingsHtml).toContain('工具与连接');
    expect(zhSettingsHtml).not.toContain('本地 CLI');
    expect(zhSettingsHtml).not.toContain('服务与远程');
    expect(zhSettingsHtml).toContain('团队与角色');
    expect(zhSettingsHtml).toContain('策略与合并');
    expect(zhSettingsHtml).toContain('24h 巡检');

    const zhAdaptersHtml = renderToStaticMarkup(
      createElement(SettingsView, { activeTabOverride: 'adapters' }),
    );
    expect(zhAdaptersHtml).toContain('本地 CLI');
    expect(zhAdaptersHtml).toContain('服务与远程');
    expect(zhSettingsHtml).toContain('外观与语言');
    expect(zhSettingsHtml).toContain('界面语言');
    expect(zhSettingsHtml).toContain('外观主题');
    expect(zhSettingsHtml).toContain('深色');
    expect(zhSettingsHtml).toContain('浅色');
    expect(zhSettingsHtml).toContain('终端字号');
    expect(zhSettingsHtml).toContain('桌面端与快捷键');
    expect(zhSettingsHtml).toContain('正在读取桌面偏好设置');
    expect(zhSettingsHtml).not.toContain('data-testid="tray-close-toggle"');
    expect(zhSettingsHtml).toContain('data-testid="general-advanced-toggle"');
    expect(zhSettingsHtml).toContain('高级性能与兼容');
    expect(zhSettingsHtml).not.toContain('托盘休眠：开启');
    expect(zhSettingsHtml).not.toContain('data-testid="tray-suspend-toggle"');
    expect(zhSettingsHtml).not.toContain('data-testid="launch-at-login-toggle"');
    expect(zhSettingsHtml).toContain('data-testid="open-shortcuts-button"');
    expect(zhSettingsHtml).toContain('快捷键');
    expect(zhSettingsHtml).not.toContain('data-testid="font-size-reset"');

    // DaemonConnectionSection keeps tray/shortcuts out even on Electron
    const daemonHtml = renderToStaticMarkup(createElement(DaemonConnectionSection));
    expect(daemonHtml).toContain('服务与远程');
    expect(daemonHtml).not.toContain('data-testid="tray-close-toggle"');
    expect(daemonHtml).not.toContain('data-testid="tray-suspend-toggle"');
    expect(daemonHtml).not.toContain('data-testid="launch-at-login-toggle"');
    expect(daemonHtml).not.toContain('data-testid="open-shortcuts-button"');
  });

  it('collapses GuardrailsSection Advanced Safeguards by default with localized summary pill', () => {
    // English default workspace
    useAppStore.setState({ locale: 'en', activeWorkspace: makeWorkspace() });
    const enHtml = renderToStaticMarkup(createElement(GuardrailsSection));
    expect(enHtml).toContain('data-testid="guardrails-section"');
    expect(enHtml).toContain('data-testid="guardrails-branch-input"');
    expect(enHtml).toContain('data-testid="guardrails-merge-authority"');
    expect(enHtml).toContain('data-testid="add-verify-command"');
    expect(enHtml).toContain('data-testid="guardrails-advisor-watchdog-switch"');
    expect(enHtml).toContain('data-testid="guardrails-advisor-watchdog-boundary"');
    expect(enHtml).toContain('data-testid="delete-workspace-button"');
    expect(enHtml).toContain('data-testid="guardrails-advanced-toggle"');
    expect(enHtml).toContain('aria-expanded="false"');
    expect(enHtml).toContain('data-testid="guardrails-advanced-summary"');
    expect(enHtml).toContain('Single · 2 rounds · 15s shield · 10m stall alert');
    // All L3 advanced fields (including worktree setup/paths, tmpdir, git push, watchdog intervals) hidden while collapsed
    expect(enHtml).not.toContain('data-testid="guardrails-review-mode"');
    expect(enHtml).not.toContain('data-testid="guardrails-max-rounds"');
    expect(enHtml).not.toContain('data-testid="guardrails-draft-wait"');
    expect(enHtml).not.toContain('data-testid="guardrails-stall-timeout"');
    expect(enHtml).not.toContain('data-testid="guardrails-worktree-link-paths"');
    expect(enHtml).not.toContain('data-testid="guardrails-worktree-setup-command"');
    expect(enHtml).not.toContain('data-testid="guardrails-short-tmpdir-switch"');
    expect(enHtml).not.toContain('data-testid="guardrails-block-git-push-switch"');
    expect(enHtml).not.toContain('data-testid="guardrails-advisor-watchdog-interval"');
    expect(enHtml).not.toContain('data-testid="guardrails-advisor-watchdog-cooldown"');
    expect(enHtml).not.toContain('data-testid="guardrails-dirty-bar"');

    // Chinese with custom watchdog off & dual consensus
    useAppStore.setState({
      locale: 'zh-CN',
      activeWorkspace: makeWorkspace({
        reviewMode: 'dual_consensus',
        maxReviewRounds: 4,
        draftWaitMs: 30_000,
        stallTimeoutMs: 0,
      }),
    });
    const zhHtml = renderToStaticMarkup(createElement(GuardrailsSection));
    expect(zhHtml).toContain('策略与合并');
    expect(zhHtml).toContain('工作区与 Git');
    expect(zhHtml).toContain('独立目录隔离');
    expect(zhHtml).toContain('合并权限');
    expect(zhHtml).toContain('校验命令');
    expect(zhHtml).toContain('高级护栏与调优');
    expect(zhHtml).toContain('aria-expanded="false"');
    expect(zhHtml).toContain('双人共识 · 4 轮 · 30s 防打断 · 卡顿检测关闭');
    expect(zhHtml).toContain('危险操作');
  });

  it('localizes adapter detection and squad management actions in zh-CN', () => {
    useAppStore.setState({ locale: 'zh-CN' });

    const adaptersHtml = renderToStaticMarkup(createElement(AdaptersSection));
    expect(adaptersHtml).toContain('data-testid="adapters-section"');
    expect(adaptersHtml).toContain('本地 CLI');
    expect(adaptersHtml).toContain('已检测 1/2');
    expect(adaptersHtml).toContain('重新扫描');
    expect(adaptersHtml).toContain('未找到');

    const squadHtml = renderToStaticMarkup(createElement(SquadSection));
    expect(squadHtml).toContain('data-testid="squad-section"');
    expect(squadHtml).toContain('团队与角色');
    expect(squadHtml).toContain('2 个窗格');
    expect(squadHtml).toContain('添加窗格');
    expect(squadHtml).toContain('窗格与角色');
    expect(squadHtml).toContain('CLI 与模型');
    expect(squadHtml).toContain('可写工作区');
    expect(squadHtml).toContain('仅只读');
    expect(squadHtml).not.toContain('>workspace-write<');
    expect(squadHtml).not.toContain('>read-only<');
  });

  it('shortens home-directory binary paths with ~/ while keeping full absolute path in tooltip', () => {
    expect(formatDisplayBinaryPath('/home/dev/.local/bin/claude')).toBe(
      '~/.local/bin/claude',
    );
    expect(formatDisplayBinaryPath('/Users/alice/.nvm/bin/codex')).toBe('~/.nvm/bin/codex');
    expect(formatDisplayBinaryPath('/usr/local/bin/claude')).toBe('/usr/local/bin/claude');

    useAppStore.setState({
      locale: 'zh-CN',
      adapters: [
        {
          id: 'claude',
          name: 'Claude Code',
          command: 'claude',
          description: 'Anthropic coding CLI',
          detected: true,
          version: '1.0.24',
          binaryPath: '/home/dev/.local/bin/claude',
          capabilities: { hooks: true, osc: true, resume: true, readOnly: true },
        },
      ],
    });
    const collapsedHtml = renderToStaticMarkup(createElement(AdaptersSection));
    expect(collapsedHtml).toContain('data-testid="adapter-toggle-claude"');
    expect(collapsedHtml).not.toContain('data-testid="adapter-details-claude"');

    const html = renderToStaticMarkup(
      createElement(AdaptersSection, { initialExpandedIds: ['claude'] }),
    );
    expect(html).toContain('>~/.local/bin/claude<');
    expect(html).toContain('title="点击复制：/home/dev/.local/bin/claude"');
  });

  it('localizes DaemonConnectionSection wsStatus and renders consistent 3-card headings', () => {
    useAppStore.setState({ locale: 'zh-CN', wsStatus: 'connected' });
    const zhConnected = renderToStaticMarkup(createElement(DaemonConnectionSection));
    expect(zhConnected).toContain('已连接 · 实时同步已连接');
    expect(zhConnected).not.toContain('WS connected');
    expect(zhConnected).toContain('服务连接地址');
    expect(zhConnected).toContain('目标服务地址');
    expect(zhConnected).toContain('运行诊断');

    useAppStore.setState({ locale: 'zh-CN', wsStatus: 'reconnecting' });
    const zhReconnecting = renderToStaticMarkup(createElement(DaemonConnectionSection));
    expect(zhReconnecting).toContain('已连接 · 实时同步重连中');

    useAppStore.setState({ locale: 'en', wsStatus: 'connected' });
    const enConnected = renderToStaticMarkup(createElement(DaemonConnectionSection));
    expect(enConnected).toContain('Connected · Live sync connected');
    expect(enConnected).toContain('Service Endpoint');
    expect(enConnected).toContain('Target Service');
    expect(enConnected).toContain('Service Diagnostics');
  });

  it('renders every configured patrol in the workbench', () => {
    const basePatrol = {
      id: 'patrol-1',
      workspaceId: 'ws-demo',
      name: 'Git Dirty Check',
      kind: 'git_status' as const,
      intervalSeconds: 300,
      enabled: true,
      autoCreateTask: true,
      createTaskSeverity: 'normal' as const,
      notifyOnTrigger: true,
      targetPaneId: 'pane-dev',
      createdAt: '2026-11-26T00:00:00.000Z',
      updatedAt: '2026-11-26T00:00:00.000Z',
    };

    useAppStore.setState({ locale: 'zh-CN', patrols: [basePatrol], patrolRuns: [] });
    const singleHtml = renderToStaticMarkup(createElement(PatrolsView));
    expect(singleHtml).toContain('data-testid="patrol-item-patrol-1"');
    expect(singleHtml).toContain('Git Dirty Check');

    useAppStore.setState({
      locale: 'zh-CN',
      patrols: [basePatrol, { ...basePatrol, id: 'patrol-2', name: 'Health Probe' }],
      patrolRuns: [],
    });
    const twoHtml = renderToStaticMarkup(createElement(PatrolsView));
    expect(twoHtml).toContain('Git Dirty Check');
    expect(twoHtml).toContain('Health Probe');

    useAppStore.setState({
      locale: 'zh-CN',
      patrols: [
        basePatrol,
        { ...basePatrol, id: 'patrol-2', name: 'Health Probe' },
        { ...basePatrol, id: 'patrol-3', name: 'Nightly Lint' },
      ],
      patrolRuns: [],
    });
    const threeHtml = renderToStaticMarkup(createElement(PatrolsView));
    expect(threeHtml).toContain('Git Dirty Check');
    expect(threeHtml).toContain('Health Probe');
    expect(threeHtml).toContain('Nightly Lint');
  });

  it('renders WorkspacesSection in zh-CN & en with live summaries, ~/ paths, search filtering, and CommandPalette entry', () => {
    const wsActive = makeWorkspace({
      id: 'ws-alpha',
      name: 'PulseLedger Core',
      repoPath: '/home/dev/projects/pulseledger',
      defaultBranch: 'main',
      worktreeEnabled: true,
      mergeAuthority: 'human',
    });
    const wsOther = makeWorkspace({
      id: 'ws-beta',
      name: 'Billing Gateway',
      repoPath: '/Users/alice/work/billing-api',
      defaultBranch: 'release/v2',
      worktreeEnabled: false,
      mergeAuthority: 'either',
      panes: [wsActive.panes[0]],
    });

    // Helper unit checks
    expect(formatCompactHomePath('/home/dev/projects/pulseledger')).toBe(
      '~/projects/pulseledger',
    );
    expect(formatCompactHomePath('/Users/alice/work/billing-api')).toBe('~/work/billing-api');
    expect(formatCompactHomePath('/opt/repos/demo')).toBe('/opt/repos/demo');

    expect(filterWorkspaces([wsActive, wsOther], '')).toHaveLength(2);
    expect(filterWorkspaces([wsActive, wsOther], 'billing').map((w) => w.id)).toEqual(['ws-beta']);
    expect(filterWorkspaces([wsActive, wsOther], 'release/v2').map((w) => w.id)).toEqual([
      'ws-beta',
    ]);
    expect(filterWorkspaces([wsActive, wsOther], 'pulseledger').map((w) => w.id)).toEqual([
      'ws-alpha',
    ]);
    expect(filterWorkspaces([wsActive, wsOther], 'nonexistent')).toHaveLength(0);

    // Set store with active workspace (live panes/tasks/patrols) + non-active workspace summary
    useAppStore.setState({
      locale: 'zh-CN',
      workspaces: [wsActive, wsOther],
      activeWorkspaceId: wsActive.id,
      activeWorkspace: wsActive,
      workspaceSummaries: {
        [wsOther.id]: { runningPaneCount: 1, openTaskCount: 3, enabledPatrolCount: 2 },
      },
      panes: [
        {
          paneId: wsActive.panes[0].id,
          workspaceId: wsActive.id,
          name: wsActive.panes[0].name,
          role: wsActive.panes[0].role,
          adapterId: wsActive.panes[0].adapterId,
          status: 'working',
          statusSource: 'hook',
          draftShieldActive: false,
          queuedMessageCount: 0,
        },
      ],
      tasks: [
        {
          id: 'task-1',
          workspaceId: wsActive.id,
          seq: 1,
          title: 'Open Task',
          description: '',
          status: 'active',
          priority: 'medium',
          source: 'manual',
          reviewRound: 0,
          reviewVerdicts: [],
          verifyResults: [],
          createdAt: '2026-11-26T00:00:00.000Z',
          updatedAt: '2026-11-26T00:00:00.000Z',
        },
      ],
      patrols: [],
    });

    const zhHtml = renderToStaticMarkup(createElement(WorkspacesSection));
    expect(zhHtml).toContain('data-testid="workspaces-section"');
    expect(zhHtml).toContain('工作区管理');
    expect(zhHtml).toContain('data-testid="workspaces-new-button"');
    expect(zhHtml).toContain('data-testid="workspaces-search"');
    expect(zhHtml).toContain('data-testid="workspace-active-badge-ws-alpha"');
    expect(zhHtml).toContain('当前');
    expect(zhHtml).toContain('data-testid="workspace-open-ws-alpha"');
    expect(zhHtml).toContain('进入终端');
    expect(zhHtml).toContain('data-testid="workspace-switch-ws-beta"');
    expect(zhHtml).toContain('切换');
    expect(zhHtml).toContain('data-testid="workspace-config-ws-beta"');
    expect(zhHtml).toContain('data-testid="workspace-rename-ws-beta"');
    expect(zhHtml).toContain('data-testid="workspace-delete-ws-beta"');
    expect(zhHtml).toContain('>~/projects/pulseledger<');
    expect(zhHtml).toContain('>~/work/billing-api<');
    expect(zhHtml).toContain('1/2 运行中');
    expect(zhHtml).toContain('1/1 运行中');
    expect(zhHtml).toContain('3 待办 · 2 巡检');
    expect(zhHtml).toContain('仅人工');
    expect(zhHtml).toContain('人工/顾问');

    // English rendering
    useAppStore.setState({ locale: 'en' });
    const enHtml = renderToStaticMarkup(createElement(WorkspacesSection));
    expect(enHtml).toContain('Workspaces');
    expect(enHtml).toContain('Active');
    expect(enHtml).toContain('Open Panes');
    expect(enHtml).toContain('Switch');
    expect(enHtml).toContain('1/2 running');
    expect(enHtml).toContain('3 open · 2 patrols');
    expect(enHtml).toContain('Human only');
    expect(enHtml).toContain('Human / Advisor');

    // Empty state
    useAppStore.setState({ loadingWorkspaces: false, workspaces: [], activeWorkspace: null, activeWorkspaceId: null });
    const emptyHtml = renderToStaticMarkup(createElement(WorkspacesSection));
    expect(emptyHtml).toContain('data-testid="workspaces-empty"');
    expect(emptyHtml).toContain('No workspaces configured yet');

    // CommandPalette exposes Manage Workspaces in en and zh-CN
    const enPalette = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        onClose: vi.fn(),
        onNewTask: vi.fn(),
        onNewPatrol: vi.fn(),
      }),
    );
    expect(enPalette).toContain('data-testid="command-item-action-manage-workspaces"');
    expect(enPalette).toContain('Manage Workspaces');

    useAppStore.setState({ locale: 'zh-CN' });
    const zhPalette = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        onClose: vi.fn(),
        onNewTask: vi.fn(),
        onNewPatrol: vi.fn(),
      }),
    );
    expect(zhPalette).toContain('data-testid="command-item-action-manage-workspaces"');
    expect(zhPalette).toContain('管理工作区');
  });

  it('renameWorkspace & deleteWorkspace update non-active workspaces without switching activeWorkspaceId', async () => {
    const wsA = makeWorkspace({ id: 'ws-a', name: 'Alpha' });
    const wsB = makeWorkspace({ id: 'ws-b', name: 'Beta' });

    useAppStore.setState({
      locale: 'zh-CN',
      workspaces: [wsA, wsB],
      workspaceSummaries: {
        'ws-a': { runningPaneCount: 1, openTaskCount: 0, enabledPatrolCount: 0 },
        'ws-b': { runningPaneCount: 0, openTaskCount: 2, enabledPatrolCount: 1 },
      },
      activeWorkspaceId: 'ws-a',
      activeWorkspace: wsA,
    });

    const updateSpy = vi
      .spyOn(apiClient, 'updateWorkspace')
      .mockResolvedValue({ workspace: { ...wsB, name: 'Beta Renamed' } });
    const deleteSpy = vi.spyOn(apiClient, 'deleteWorkspace').mockResolvedValue({ deleted: true });

    // Rename non-active workspace B -> active stays A
    await useAppStore.getState().renameWorkspace('ws-b', '  Beta Renamed  ');
    expect(updateSpy).toHaveBeenCalledWith('ws-b', { name: 'Beta Renamed' });
    expect(useAppStore.getState().activeWorkspaceId).toBe('ws-a');
    expect(useAppStore.getState().activeWorkspace?.name).toBe('Alpha');
    expect(useAppStore.getState().workspaces.find((w) => w.id === 'ws-b')?.name).toBe(
      'Beta Renamed',
    );

    // Delete non-active workspace B -> active stays A, summary cleaned up
    await useAppStore.getState().deleteWorkspace('ws-b');
    expect(deleteSpy).toHaveBeenCalledWith('ws-b');
    expect(useAppStore.getState().activeWorkspaceId).toBe('ws-a');
    expect(useAppStore.getState().workspaces.map((w) => w.id)).toEqual(['ws-a']);
    expect(useAppStore.getState().workspaceSummaries['ws-b']).toBeUndefined();
    expect(useAppStore.getState().workspaceSummaries['ws-a']).toEqual({
      runningPaneCount: 1,
      openTaskCount: 0,
      enabledPatrolCount: 0,
    });
  });

  it('keeps user-facing bilingual dictionaries free of internal engineering jargon and localizes permission scopes & CLI capability badges', async () => {
    const { getAdapterBadges, getPermissionScopeLabel } = await import('../src/utils/format');

    // Permission scopes localize cleanly in both locales while stored enum values stay unchanged
    expect(getPermissionScopeLabel('read-only', 'zh-CN')).toBe('仅只读');
    expect(getPermissionScopeLabel('workspace-write', 'zh-CN')).toBe('可写工作区');
    expect(getPermissionScopeLabel('full', 'zh-CN')).toBe('完全访问');
    expect(getPermissionScopeLabel('read-only', 'en')).toBe('Read-only');
    expect(getPermissionScopeLabel('workspace-write', 'en')).toBe('Workspace write');
    expect(getPermissionScopeLabel('full', 'en')).toBe('Full access');

    // CLI capability badges preserve stable ids while localizing visible labels
    const fullCaps = { capabilities: { hooks: true, resume: true, osc: true, readOnly: true } };
    expect(getAdapterBadges(fullCaps, 'zh-CN').map((b) => [b.id, b.label])).toEqual([
      ['hooks', '状态感知'],
      ['resume', '断点续聊'],
      ['osc', '实时状态'],
      ['readOnly', '支持只读'],
    ]);
    expect(getAdapterBadges(fullCaps, 'en').map((b) => [b.id, b.label])).toEqual([
      ['hooks', 'Status hooks'],
      ['resume', 'Session resume'],
      ['osc', 'Live status'],
      ['readOnly', 'Read-only mode'],
    ]);

    // AdaptersSection renders localized fallback badge for shell instead of raw "pty"
    useAppStore.setState({
      locale: 'zh-CN',
      adapters: [
        {
          id: 'shell',
          name: 'Shell',
          command: 'bash',
          description: 'Interactive shell',
          detected: true,
          capabilities: { hooks: false, osc: false, resume: false, readOnly: false },
        },
      ],
    });
    const shellHtml = renderToStaticMarkup(
      createElement(AdaptersSection, { initialExpandedIds: ['shell'] }),
    );
    expect(shellHtml).toContain('标准终端');
    expect(shellHtml).not.toContain('>pty<');

    // All user-facing values in EN & ZH-CN dictionaries remain free of banned engineering jargon
    const bannedPatterns: RegExp[] = [
      /\bdaemon\b/i,
      /守护进程/,
      /\bPTY\b/,
      /\bHEAD SHA\b/i,
      /\bMerge Gate\b/i,
      /\bff-only\b/i,
      /API\s*基址/,
      /渲染窗口/,
      /卡死看门狗/,
      /零\s*Token/i,
      /0-Token/i,
      /CLI\s*适配器/,
      /workspace-write/,
      /osc-7501/i,
      /worktreeSetupCommand/,
      /advisorWatchdogEnabled/,
      /autoStartPanes/,
      /通用\s*JSON/,
      /Generic JSON/,
    ];
    for (const [locale, dict] of [
      ['en', EN_MESSAGES],
      ['zh-CN', ZH_CN_MESSAGES],
    ] as const) {
      for (const [key, value] of Object.entries(dict)) {
        for (const pattern of bannedPatterns) {
          expect(value, `${locale}["${key}"] matched banned jargon ${pattern}`).not.toMatch(pattern);
        }
      }
    }
  });
});
