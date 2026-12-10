// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliInstallStatusResponse, WorkspaceConfig } from '@24hours/shared';
import { apiClient } from '../src/api/client';
import {
  CliBrandIcon,
  isFullBleedTileBrand,
  normalizeCliBrandId,
  resolveSkillBrandId,
  type CliBrandId,
} from '../src/components/common/CliBrandIcon';
import { NewWorkspaceModal } from '../src/components/layout/NewWorkspaceModal';
import { translate } from '../src/i18n';
import { AdaptersSection } from '../src/components/settings/AdaptersSection';
import { CliInstallCard } from '../src/components/settings/CliInstallCard';
import { SquadSection } from '../src/components/settings/SquadSection';
import { useAppStore } from '../src/store/appStore';
import {
  ADAPTER_PREFS_STORAGE_KEY,
  DEFAULT_ADAPTER_PREFERENCES,
  arrangeAdapters,
  loadAdapterPreferences,
  moveAdapterOrderPreference,
  saveAdapterPreferences,
  setAdapterHiddenPreference,
  togglePinAdapterPreference,
} from '../src/utils/adapterPreferences';
import type { DetectedAdapter } from '../src/utils/format';

function makeAdapters(): DetectedAdapter[] {
  return [
    {
      id: 'claude',
      name: 'Claude Code',
      command: 'claude',
      description: 'Anthropic Claude Code interactive terminal agent with session-scoped --settings hooks.',
      detected: true,
      version: '2.1.318',
      binaryPath: '/home/host/.local/bin/claude',
      capabilities: { hooks: true, osc: false, resume: true, readOnly: true },
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      command: 'codex',
      description: 'OpenAI Codex interactive CLI with sandbox modes and TOML config overrides.',
      detected: true,
      version: '0.169.0',
      binaryPath: '/home/host/.local/bin/codex',
      capabilities: { hooks: true, osc: false, resume: true, readOnly: true },
    },
    {
      id: 'agy',
      name: 'Antigravity CLI (agy)',
      command: 'agy',
      description: 'Antigravity interactive agent CLI with autonomous tool approval and OSC status.',
      detected: true,
      version: '1.5.25',
      binaryPath: '/home/host/.local/bin/agy',
      capabilities: { hooks: true, osc: true, resume: true, readOnly: false },
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      command: 'opencode',
      description: 'OpenCode multi-provider interactive TUI coding agent.',
      detected: false,
      capabilities: { hooks: false, osc: false, resume: true, readOnly: true },
    },
    {
      id: 'shell',
      name: 'Interactive Shell',
      command: 'auto',
      description: 'Cross-platform interactive shell (bash/zsh on POSIX, PowerShell/cmd on Windows).',
      detected: true,
      version: 'zsh 5.9.2',
      binaryPath: '/usr/bin/zsh',
      capabilities: { hooks: false, osc: true, resume: false, readOnly: false },
    },
  ];
}

function makeWorkspace(): WorkspaceConfig {
  return {
    id: 'ws-brand-test',
    name: 'Brand Test Repo',
    repoPath: '/home/host/project/repo',
    defaultBranch: 'main',
    autoStartPanes: false,
    panes: [
      {
        id: 'pane-dev',
        name: 'Dev',
        role: 'dev',
        adapterId: 'claude',
        model: 'claude-sonnet-4-5',
        permissionScope: 'workspace-write',
        order: 0,
        autoRestart: true,
        persistent: true,
      },
    ],
    policy: {
      worktreeIsolation: true,
      mergeAuthority: 'human',
      reviewMode: 'single',
      maxReviewRounds: 3,
      draftShieldSeconds: 20,
      stallWatchdogMinutes: 15,
      verifyCommands: [],
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('CliBrandIcon, adapterPreferences, AdaptersSection workbench & CliInstallCard icons', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    useAppStore.setState({
      locale: 'zh-CN',
      adapters: makeAdapters(),
      adaptersLoading: false,
      adaptersError: null,
      adapterPreferences: { ...DEFAULT_ADAPTER_PREFERENCES },
      activeWorkspace: makeWorkspace(),
      activeWorkspaceId: 'ws-brand-test',
      workspaces: [makeWorkspace()],
      panes: [],
      newWorkspaceModalOpen: false,
    });
    vi.spyOn(apiClient, 'getCliInstallStatus').mockRejectedValue(new Error('skip network'));
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('renders all 8 built-in CLI icons, 24hours, and universal skill targets with correct render modes and optical tile scaling', () => {
    const colorIds: readonly CliBrandId[] = ['claude', 'codex', 'agy', 'gemini'];
    const monoIds: readonly CliBrandId[] = ['opencode', 'omp', 'pi', 'shell', 'universal'];

    act(() => {
      root.render(
        createElement(
          'div',
          null,
          ...colorIds.map((id) =>
            createElement(CliBrandIcon, { key: id, id, size: 'md', framed: true, status: 'detected' }),
          ),
          ...monoIds.map((id) =>
            createElement(CliBrandIcon, { key: id, id, size: 'md', framed: true, status: 'missing' }),
          ),
          createElement(CliBrandIcon, { key: '24hours', id: '24hours', size: 'md', framed: true, status: 'warning' }),
        ),
      );
    });

    for (const id of colorIds) {
      const el = host.querySelector<HTMLElement>(`[data-cli-icon="${id}"]`)!;
      expect(el).not.toBeNull();
      expect(el.dataset.renderMode).toBe('img');
      const img = el.querySelector('img')!;
      expect(img).not.toBeNull();
      expect(img.getAttribute('src')).toBeTruthy();
      expect(img.getAttribute('src')).not.toMatch(/^https?:\/\//);
      if (isFullBleedTileBrand(id)) {
        expect(el.dataset.opticalScale).toBe('tile');
        expect(img.style.width).toBe('84%');
        expect(img.style.height).toBe('84%');
      } else {
        expect(el.dataset.opticalScale).toBe('normal');
      }
    }

    for (const id of monoIds) {
      const el = host.querySelector<HTMLElement>(`[data-cli-icon="${id}"]`)!;
      expect(el).not.toBeNull();
      expect(el.dataset.renderMode).toBe('svg');
      const svg = el.querySelector('svg')!;
      expect(svg).not.toBeNull();
      expect(svg.getAttribute('class')).toContain('forced-colors:text-[CanvasText]');
      const frame = host.querySelector<HTMLElement>(`[data-cli-icon-frame="${id}"]`)!;
      expect(frame.className).toContain('forced-colors:opacity-100');
      expect(frame.className).toContain('forced-colors:bg-[Canvas]');
    }

    const brandEl = host.querySelector<HTMLElement>('[data-cli-icon="24hours"]')!;
    expect(brandEl.dataset.renderMode).toBe('mask');
    const brandMask = brandEl.querySelector<HTMLElement>('[data-brand-icon="night-watch"]')!;
    expect(brandMask).not.toBeNull();
    expect(brandMask.dataset.size).toBe('fill');

    // Skill target resolution covers every target cleanly without false positives on substrings
    expect(resolveSkillBrandId('Agents (Universal)', '.agents/skills')).toBe('universal');
    expect(resolveSkillBrandId('Agents (Universal)', '/home/host/strategy/.agents/skills')).toBe(
      'universal',
    );
    expect(resolveSkillBrandId('Agents (Universal)', '/home/host/pagy-app/.agents/skills')).toBe(
      'universal',
    );
    expect(resolveSkillBrandId('Claude Code', '.claude/skills')).toBe('claude');
    expect(resolveSkillBrandId('Codex', '.codex/skills')).toBe('codex');
    expect(resolveSkillBrandId('OpenCode', '.config/opencode/skills')).toBe('opencode');
    expect(resolveSkillBrandId('Gemini CLI', '.gemini/skills')).toBe('gemini');
    expect(resolveSkillBrandId('OMP', '.omp/agent/skills')).toBe('omp');
    expect(resolveSkillBrandId('Pi', '.pi/agent/skills')).toBe('pi');
    expect(resolveSkillBrandId('Antigravity', '.agy/skills')).toBe('agy');
    expect(resolveSkillBrandId('agy', '.agents/skills')).toBe('agy');
    expect(normalizeCliBrandId('unknown-custom-cli')).toBe('shell');
  });

  it('persists pin, reorder, hide, restore, and reset preferences and updates pickerOrder for SquadSection & NewWorkspaceModal', () => {
    const adapters = makeAdapters();
    let prefs = loadAdapterPreferences();
    expect(prefs).toEqual(DEFAULT_ADAPTER_PREFERENCES);

    prefs = togglePinAdapterPreference(prefs, 'agy');
    prefs = togglePinAdapterPreference(prefs, 'codex');
    prefs = moveAdapterOrderPreference(prefs, 'codex', 'up', ['agy', 'codex', 'claude', 'shell']);
    prefs = setAdapterHiddenPreference(prefs, 'shell', true);
    saveAdapterPreferences(prefs);

    expect(localStorage.getItem(ADAPTER_PREFS_STORAGE_KEY)).toBeTruthy();
    const reloaded = loadAdapterPreferences();
    expect(reloaded.pinnedIds).toEqual(['codex', 'agy']);
    expect(reloaded.hiddenIds).toEqual(['shell']);

    const arranged = arrangeAdapters(adapters, reloaded);
    expect(arranged.active.map((a) => a.id)).toEqual(['codex', 'agy', 'claude']);
    expect(arranged.undetected.map((a) => a.id)).toEqual(['opencode']);
    expect(arranged.hidden.map((a) => a.id)).toEqual(['shell']);
    expect(arranged.pickerOrder.map((a) => a.id)).toEqual(['codex', 'agy', 'claude', 'opencode', 'shell']);

    // Corrupted localStorage falls back safely
    localStorage.setItem(ADAPTER_PREFS_STORAGE_KEY, '{broken json');
    expect(loadAdapterPreferences()).toEqual(DEFAULT_ADAPTER_PREFERENCES);

    // SquadSection pane editor & NewWorkspaceModal reflect preferred pickerOrder and show CliBrandIcon
    useAppStore.setState({ adapterPreferences: reloaded, newWorkspaceModalOpen: true });
    act(() => root.render(createElement(SquadSection)));
    expect(host.querySelector('[data-testid="squad-pane-pane-dev"] [data-cli-icon="claude"]')).not.toBeNull();
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="add-pane-button"]')!.click());
    const squadPicker = host.querySelector<HTMLButtonElement>('[data-testid="pane-form-adapter"]')!;
    expect(squadPicker.getAttribute('role')).toBe('combobox');
    expect(squadPicker.dataset.value).toBe('codex');
    expect(squadPicker.querySelector('[data-cli-icon="codex"]')).not.toBeNull();
    act(() => squadPicker.click());
    const squadOptions = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    // Detected runtimes keep pickerOrder (pinned codex/agy first; hidden shell last), then not-installed ones.
    expect(squadOptions.map((o) => o.dataset.value)).toEqual(['codex', 'agy', 'claude', 'shell', 'opencode']);
    expect(squadOptions.map((o) => o.querySelector('[data-cli-icon]')?.getAttribute('data-cli-icon'))).toEqual([
      'codex', 'agy', 'claude', 'shell', 'opencode',
    ]);
    expect(document.querySelector('[data-cli-picker-pinned="codex"]')).not.toBeNull();
    expect(document.querySelector('[data-cli-picker-pinned="claude"]')).toBeNull();
    act(() => squadPicker.click());

    act(() => root.unmount());
    root = createRoot(host);
    act(() => root.render(createElement(NewWorkspaceModal)));
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="workspace-customize-toggle"]')!.click());
    const wsPicker = document.body.querySelector<HTMLButtonElement>('[data-testid="role-adapter-dev"]')!;
    act(() => wsPicker.click());
    expect([...document.querySelectorAll<HTMLElement>('[role="option"]')].map((o) => o.dataset.value)).toEqual([
      'codex', 'agy', 'claude', 'shell', 'opencode',
    ]);
  });

  it('supports in-place progressive details, capability explanations, pin/reorder/hide/restore, search, and clean accessibility in AdaptersSection', () => {
    act(() => root.render(createElement(AdaptersSection)));

    // Collapsed by default: zero hidden CopyablePath / focusable details inside DOM, no nested buttons
    expect(host.querySelector('[data-testid="adapter-details-claude"]')).toBeNull();
    expect(host.querySelectorAll('button button').length).toBe(0);

    // Undetected CLI automatically separated into undetected group
    const undetectedGroup = host.querySelector('[data-testid="adapters-undetected-group"]')!;
    expect(undetectedGroup).not.toBeNull();
    expect(undetectedGroup.querySelector('[data-testid="adapter-card-opencode"]')).not.toBeNull();

    // Expand Claude Code -> shows full description, copyable path, and capability tooltips/explanations
    const claudeToggle = host.querySelector<HTMLButtonElement>('[data-testid="adapter-toggle-claude"]')!;
    expect(claudeToggle.getAttribute('aria-expanded')).toBe('false');
    act(() => claudeToggle.click());
    expect(claudeToggle.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('[data-testid="adapter-details-claude"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="adapter-path-claude-text"]')?.textContent).toBe('~/.local/bin/claude');
    const hooksCap = host.querySelector<HTMLElement>('[data-testid="adapter-cap-claude-hooks"]')!;
    expect(hooksCap.textContent).toContain('状态感知');
    expect(hooksCap.getAttribute('title')).toContain('状态感知');
    const resumeCap = host.querySelector<HTMLElement>('[data-testid="adapter-cap-claude-resume"]')!;
    expect(resumeCap.textContent).toContain('断点续聊');
    const readOnlyCap = host.querySelector<HTMLElement>('[data-testid="adapter-cap-claude-readOnly"]')!;
    expect(readOnlyCap.textContent).toContain('支持只读');

    // Expand undetected OpenCode -> shows friendly install guide & copyable command
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="adapter-toggle-opencode"]')!.click());
    expect(host.querySelector('[data-testid="adapter-install-guide-opencode"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="adapter-install-copy-opencode"]')).not.toBeNull();

    // Pin agy -> jumps to top with Pinned badge and reveals Reset Order button
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="adapter-pin-agy"]')!.click());
    expect(host.querySelector('[data-testid="adapter-pinned-badge-agy"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="adapters-reset-prefs-btn"]')).not.toBeNull();
    const firstActiveCard = host.querySelector<HTMLElement>('[data-testid^="adapter-card-"]')!;
    expect(firstActiveCard.dataset.testid).toBe('adapter-card-agy');

    // Hide shell -> moves into default-collapsed Hidden (1) disclosure; expanding reveals Show button
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="adapter-hide-shell"]')!.click());
    const hiddenToggle = host.querySelector<HTMLButtonElement>('[data-testid="adapters-hidden-toggle"]')!;
    expect(hiddenToggle).not.toBeNull();
    expect(hiddenToggle.getAttribute('aria-expanded')).toBe('false');
    expect(host.querySelector('[data-testid="adapters-hidden-list"]')).toBeNull();

    act(() => hiddenToggle.click());
    expect(hiddenToggle.getAttribute('aria-expanded')).toBe('true');
    const restoreBtn = host.querySelector<HTMLButtonElement>('[data-testid="adapter-restore-shell"]')!;
    expect(restoreBtn).not.toBeNull();
    act(() => restoreBtn.click());
    expect(host.querySelector('[data-testid="adapters-hidden-toggle"]')).toBeNull();

    // Search filters list & clear restores (including legacy capability aliases read-only / osc-7501 & localized labels)
    const searchInput = host.querySelector<HTMLInputElement>('[data-testid="adapters-search-input"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(searchInput, 'codex');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="adapter-card-codex"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="adapter-card-claude"]')).toBeNull();

    // Legacy capability alias "read-only" still matches in zh-CN
    act(() => {
      setter.call(searchInput, 'read-only');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="adapter-card-claude"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="adapter-card-codex"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="adapter-card-agy"]')).toBeNull();

    // Localized capability label "支持只读" also matches in zh-CN
    act(() => {
      setter.call(searchInput, '支持只读');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="adapter-card-claude"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="adapter-card-agy"]')).toBeNull();

    // Legacy capability alias "osc-7501" matches in both zh-CN and en
    act(() => {
      setter.call(searchInput, 'osc-7501');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="adapter-card-agy"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="adapter-card-claude"]')).toBeNull();
    act(() => {
      useAppStore.setState({ locale: 'en' });
    });
    expect(host.querySelector('[data-testid="adapter-card-agy"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="adapter-card-claude"]')).toBeNull();
    act(() => {
      useAppStore.setState({ locale: 'zh-CN' });
    });

    act(() => {
      setter.call(searchInput, 'nonexistent-cli-xyz');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="adapters-no-matches"]')).not.toBeNull();
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="adapters-reset-filter-btn"]')!.click());
    expect(host.querySelector('[data-testid="adapter-card-claude"]')).not.toBeNull();

    // Reset order clears preferences
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="adapters-reset-prefs-btn"]')!.click());
    expect(host.querySelector('[data-testid="adapters-reset-prefs-btn"]')).toBeNull();
    expect(useAppStore.getState().adapterPreferences).toEqual(DEFAULT_ADAPTER_PREFERENCES);
  });

  it('supports collapsing/re-expanding Hidden group while searching, preserves 44px coarse targets, forced-colors opacity, and updated Pi install command', () => {
    const withUndetectedPi: DetectedAdapter[] = [
      ...makeAdapters(),
      {
        id: 'pi',
        name: 'Pi Agent',
        command: 'pi',
        description: 'Lightweight Pi interactive CLI agent with per-pane session isolation.',
        detected: false,
        capabilities: { hooks: false, osc: false, resume: true, readOnly: false },
      },
    ];
    useAppStore.setState({ adapters: withUndetectedPi });
    act(() => root.render(createElement(AdaptersSection)));

    // Undetected row keeps forced-colors:opacity-100 & shows updated @earendil-works/pi-coding-agent install command with 44px coarse target
    const piCard = host.querySelector<HTMLElement>('[data-testid="adapter-card-pi"]')!;
    expect(piCard.className).toContain('forced-colors:opacity-100');
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="adapter-toggle-pi"]')!.click());
    const piGuide = host.querySelector<HTMLElement>('[data-testid="adapter-install-guide-pi"]')!;
    expect(piGuide.textContent).toContain('npm install -g @earendil-works/pi-coding-agent');
    expect(piGuide.textContent).not.toContain('@mariozechner/pi-coding-agent');
    const installCopyBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="adapter-install-copy-pi"]',
    )!;
    // 触屏 44 的点击区由 Button 统一提供，这里只确认它是组件里的 sm 按钮
    expect(installCopyBtn.dataset.variant).toBe('secondary');
    expect(installCopyBtn.dataset.size).toBe('sm');

    // Hide shell & codex
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="adapter-hide-shell"]')!.click());
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="adapter-hide-codex"]')!.click());

    // Search "shell" -> search clear button has 44px target & Hidden group auto-expands
    const searchInput = host.querySelector<HTMLInputElement>('[data-testid="adapters-search-input"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(searchInput, 'shell');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // 清除键由 SearchInput 提供：组件里的 sm 图标按钮，触屏 44 的点击区由 Button 统一放大
    const clearBtn = searchInput.parentElement!.querySelector<HTMLButtonElement>('button')!;
    expect(clearBtn.getAttribute('aria-label')).toBe(translate(useAppStore.getState().locale, 'common.clearSearch'));
    expect(clearBtn.dataset.size).toBe('sm');

    const hiddenToggle = host.querySelector<HTMLButtonElement>('[data-testid="adapters-hidden-toggle"]')!;
    expect(hiddenToggle.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('[data-testid="adapters-hidden-list"]')).not.toBeNull();
    const hiddenShellCard = host.querySelector<HTMLElement>('[data-testid="adapter-card-shell"]')!;
    expect(hiddenShellCard.className).toContain('forced-colors:opacity-100');

    // Clicking Hidden toggle while searching collapses it cleanly and syncs aria-expanded
    act(() => hiddenToggle.click());
    expect(hiddenToggle.getAttribute('aria-expanded')).toBe('false');
    expect(host.querySelector('[data-testid="adapters-hidden-list"]')).toBeNull();

    // Clicking again re-expands under the same search query
    act(() => hiddenToggle.click());
    expect(hiddenToggle.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('[data-testid="adapters-hidden-list"]')).not.toBeNull();

    // Collapsing under "shell", then switching to a new query "codex" auto-expands again
    act(() => hiddenToggle.click());
    expect(hiddenToggle.getAttribute('aria-expanded')).toBe('false');
    act(() => {
      setter.call(searchInput, 'codex');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      host.querySelector<HTMLButtonElement>('[data-testid="adapters-hidden-toggle"]')!.getAttribute(
        'aria-expanded',
      ),
    ).toBe('true');
    expect(host.querySelector('[data-testid="adapter-restore-codex"]')).not.toBeNull();
  });

  it('renders 24hours brand icon and matching CLI brand icons on every CliInstallCard skill row without breaking testIds', async () => {
    const mockStatus: CliInstallStatusResponse = {
      platform: 'linux',
      packaged: false,
      skillSourceAvailable: true,
      defaultSkillMode: 'symlink',
      cli: {
        status: 'installed',
        target: '/home/host/.local/bin/24h',
        dir: '/home/host/.local/bin',
        onPath: true,
        mode: 'symlink',
      },
      skills: [
        {
          agent: 'Agents (Universal)',
          root: '.agents/skills',
          target: '/home/host/.agents/skills/24hours',
          detected: true,
          status: 'installed',
          installedMode: 'symlink',
        },
        {
          agent: 'Claude Code',
          root: '.claude/skills',
          target: '/home/host/.claude/skills/24hours',
          detected: true,
          status: 'installed',
          installedMode: 'symlink',
        },
        {
          agent: 'Codex',
          root: '.codex/skills',
          target: '/home/host/.codex/skills/24hours',
          detected: true,
          status: 'installed',
          installedMode: 'symlink',
        },
        {
          agent: 'Gemini CLI',
          root: '.gemini/skills',
          target: '/home/host/.gemini/skills/24hours',
          detected: true,
          status: 'outdated',
          installedMode: 'symlink',
        },
      ],
      commands: {
        installCli: '24h install-bin',
        installSkill: '24h skill install',
      },
    };
    vi.spyOn(apiClient, 'getCliInstallStatus').mockResolvedValueOnce(mockStatus);

    await act(async () => {
      root.render(createElement(CliInstallCard));
      await flushMicrotasks();
    });

    expect(host.querySelector('[data-testid="cli-install-bin-row"] [data-cli-icon="24hours"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="cli-install-skill-row-0"] [data-cli-icon="universal"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="cli-install-skill-row-1"] [data-cli-icon="claude"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="cli-install-skill-row-2"] [data-cli-icon="codex"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="cli-install-skill-row-3"] [data-cli-icon="gemini"]')).not.toBeNull();
  });
});
