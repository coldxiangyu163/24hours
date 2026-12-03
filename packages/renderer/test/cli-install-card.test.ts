// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INSTALL_CONFLICT_ERROR_CODE,
  type CliInstallStatusResponse,
  type InstallCliAndSkillsResponse,
} from '@24hours/shared';
import { ApiClientError, apiClient } from '../src/api/client';
import { AdaptersSection } from '../src/components/settings/AdaptersSection';
import { CliInstallCard } from '../src/components/settings/CliInstallCard';
import { useAppStore } from '../src/store/appStore';

function makeStatus(overrides: Partial<CliInstallStatusResponse> = {}): CliInstallStatusResponse {
  return {
    platform: 'linux',
    packaged: true,
    cli: {
      status: 'not-installed',
      target: '/home/tester/.local/bin/24h',
      dir: '/home/tester/.local/bin',
      source: '/home/tester/.local/share/24hours/bin/24h',
      shimPath: '/home/tester/.local/share/24hours/bin/24h',
      entryPath: '/opt/24hours/resources/cli/dist/index.js',
      onPath: false,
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
        status: 'not-installed',
        installedMode: null,
        recommendedMode: 'copy',
      },
      {
        agent: 'Codex',
        root: '/home/tester/.codex/skills',
        target: '/home/tester/.codex/skills/24hours',
        detected: true,
        status: 'installed',
        installedMode: 'copy',
        recommendedMode: 'copy',
      },
    ],
    commands: {
      installCli: '/home/tester/.local/share/24hours/bin/24h install-bin',
      installSkill: '/home/tester/.local/share/24hours/bin/24h skill install --copy',
      addToPath: 'export PATH="/home/tester/.local/bin:$PATH"',
    },
    ...overrides,
  };
}

describe('CliInstallCard & AdaptersSection CLI/Skill installer UI', () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalLocale = useAppStore.getState().locale;
  const originalAdapters = useAppStore.getState().adapters;
  const originalPushToast = useAppStore.getState().pushToast;

  function query<T extends HTMLElement = HTMLElement>(id: string): T | null {
    return host.querySelector<T>(`[data-testid="${id}"]`);
  }

  function get<T extends HTMLElement = HTMLElement>(id: string): T {
    const el = query<T>(id);
    if (!el) throw new Error(`Missing [data-testid="${id}"]`);
    return el;
  }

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
      locale: originalLocale,
      adapters: originalAdapters,
      pushToast: originalPushToast,
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders global CLI & detected Agent Skill statuses inside AdaptersSection in en & zh-CN and executes one-click install', async () => {
    const initialStatus = makeStatus();
    const syncedStatus = makeStatus({
      cli: {
        ...initialStatus.cli,
        status: 'installed',
        onPath: true,
      },
      skills: initialStatus.skills.map((s) => ({
        ...s,
        status: 'installed',
        installedMode: 'copy',
      })),
      commands: {
        installCli: '24h install-bin',
        installSkill: '24h skill install --copy',
      },
    });

    const getStatusSpy = vi
      .spyOn(apiClient, 'getCliInstallStatus')
      .mockResolvedValue(initialStatus);
    const installSpy = vi
      .spyOn(apiClient, 'installCliAndSkills')
      .mockResolvedValue({
        ok: true,
        status: syncedStatus,
      } satisfies InstallCliAndSkillsResponse);
    const toastSpy = vi.fn();

    useAppStore.setState({
      locale: 'en',
      adapters: [],
      pushToast: toastSpy,
    });

    await act(async () => {
      root.render(createElement(AdaptersSection));
    });

    expect(getStatusSpy).toHaveBeenCalledTimes(1);
    expect(get('cli-install-card')).toBeTruthy();
    expect(get('cli-install-packaged-badge').textContent).toBe('Packaged');
    expect(get('cli-install-bin-status').getAttribute('data-status')).toBe('not-installed');
    expect(get('cli-install-not-on-path-hint').textContent).toContain('~/.local/bin');
    expect(get('cli-install-default-skill-mode').textContent).toBe('copy');
    expect(get('cli-install-skill-row-0').textContent).toContain('Claude Code');
    expect(get('cli-install-skill-row-1').textContent).toContain('Codex');
    expect(get('cli-install-cmd-cli').textContent).toContain('install-bin');
    expect(get('cli-install-cmd-skill').textContent).toContain('skill install --copy');
    expect(get('cli-install-cmd-path').textContent).toContain('export PATH=');

    // One-click Install / Update All sends { target: 'both' } without silent force
    await act(async () => {
      get<HTMLButtonElement>('cli-install-all-btn').click();
    });

    expect(installSpy).toHaveBeenCalledWith({ target: 'both' });
    expect(get('cli-install-bin-status').getAttribute('data-status')).toBe('installed');
    expect(get('cli-install-on-path-badge')).toBeTruthy();
    expect(query('cli-install-cmd-path')).toBeNull();
    expect(get<HTMLButtonElement>('cli-install-all-btn').disabled).toBe(true);
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ tone: 'success' }),
    );

    // Switch locale to zh-CN and verify localized strings render cleanly
    await act(async () => {
      useAppStore.setState({ locale: 'zh-CN' });
    });
    expect(get('cli-install-card').textContent).toContain('24h CLI 与 Agent Skills');
    expect(get('cli-install-card').textContent).toContain('已全部同步');
    expect(get('cli-install-packaged-badge').textContent).toBe('打包版');
  });

  it('requires explicit overwrite confirmation on 409 INSTALL_CONFLICT before retrying with force: true, and supports copying commands', async () => {
    const conflictStatus = makeStatus({
      cli: {
        ...makeStatus().cli,
        status: 'conflict',
        conflictReason: 'Refusing to overwrite existing file at /home/tester/.local/bin/24h.',
      },
      skills: [
        {
          agent: 'Claude Code',
          root: '/home/tester/.claude/skills',
          target: '/home/tester/.claude/skills/24hours',
          detected: true,
          status: 'conflict',
          installedMode: 'copy',
          recommendedMode: 'copy',
          conflictReason:
            'Refusing to overwrite existing directory at /home/tester/.claude/skills/24hours.',
        },
      ],
    });
    const resolvedStatus = makeStatus({
      cli: { ...conflictStatus.cli, status: 'installed', conflictReason: undefined, onPath: true },
      skills: [
        {
          ...conflictStatus.skills[0]!,
          status: 'installed',
          conflictReason: undefined,
        },
      ],
    });

    vi.spyOn(apiClient, 'getCliInstallStatus').mockResolvedValue(conflictStatus);
    const installSpy = vi
      .spyOn(apiClient, 'installCliAndSkills')
      .mockRejectedValueOnce(
        new ApiClientError(
          409,
          INSTALL_CONFLICT_ERROR_CODE,
          'Refusing to overwrite existing paths.',
          {
            conflicts: [
              {
                kind: 'cli',
                target: '/home/tester/.local/bin/24h',
                reason: 'Refusing to overwrite existing file at /home/tester/.local/bin/24h.',
              },
            ],
            status: conflictStatus,
          },
        ),
      )
      .mockResolvedValueOnce({
        ok: true,
        status: resolvedStatus,
      });

    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    useAppStore.setState({ locale: 'en', pushToast: vi.fn() });

    await act(async () => {
      root.render(createElement(CliInstallCard));
    });

    // Click CLI install button -> hits 409 conflict without force -> shows explicit confirmation banner
    await act(async () => {
      get<HTMLButtonElement>('cli-install-bin-btn').click();
    });

    expect(installSpy).toHaveBeenCalledTimes(1);
    expect(installSpy).toHaveBeenLastCalledWith({ target: 'cli' });

    const confirmBanner = get('cli-install-conflict-confirm');
    expect(confirmBanner.textContent).toContain('Existing files detected');
    expect(confirmBanner.textContent).toContain('~/.local/bin/24h');

    // Clicking Confirm Overwrite sends scoped forcePaths (NOT blanket force: true) and clears banner
    await act(async () => {
      get<HTMLButtonElement>('cli-install-conflict-confirm-btn').click();
    });

    expect(installSpy).toHaveBeenCalledTimes(2);
    expect(installSpy).toHaveBeenLastCalledWith({
      target: 'cli',
      forcePaths: ['/home/tester/.local/bin/24h'],
    });
    expect(query('cli-install-conflict-confirm')).toBeNull();
    expect(get('cli-install-bin-status').getAttribute('data-status')).toBe('installed');

    // Copyable CLI command button copies exact command to clipboard
    await act(async () => {
      get<HTMLButtonElement>('cli-install-copy-cli-cmd').click();
    });
    expect(writeTextMock).toHaveBeenCalledWith(resolvedStatus.commands.installCli);
  });

  it('clears stale pendingConflict on refresh, surfaces refresh errors, scopes Install All to available target, and labels Windows PowerShell PATH', async () => {
    const partialWinStatus = makeStatus({
      platform: 'win32',
      cli: {
        ...makeStatus().cli,
        status: 'unavailable',
        target: 'C:\\Users\\dev\\AppData\\Local\\24hours\\bin\\24h.cmd',
        dir: 'C:\\Users\\dev\\AppData\\Local\\24hours\\bin',
        onPath: false,
      },
      commands: {
        installCli: '24h install-bin',
        installSkill: '24h skill install --copy',
        addToPath:
          "$d = 'C:\\Users\\dev\\AppData\\Local\\24hours\\bin'; $p = [Environment]::GetEnvironmentVariable('Path', 'User')",
      },
    });

    const getStatusSpy = vi
      .spyOn(apiClient, 'getCliInstallStatus')
      .mockResolvedValueOnce(partialWinStatus)
      .mockRejectedValueOnce(new Error('Daemon offline'));

    const installSpy = vi
      .spyOn(apiClient, 'installCliAndSkills')
      .mockRejectedValueOnce(
        new ApiClientError(409, INSTALL_CONFLICT_ERROR_CODE, 'Skill conflict', {
          conflicts: [
            {
              kind: 'skill',
              target: '/home/tester/.claude/skills/24hours',
              reason: 'Existing directory.',
            },
          ],
          status: partialWinStatus,
        }),
      );

    useAppStore.setState({ locale: 'en', pushToast: vi.fn() });

    await act(async () => {
      root.render(createElement(CliInstallCard));
    });

    // Windows PowerShell PATH label & hint
    expect(get('cli-install-cmd-path-label').textContent).toBe('PowerShell');
    expect(get('cli-install-not-on-path-hint').textContent).toContain('PowerShell');

    // When CLI is unavailable, Install All sends only { target: 'skill' } (not 'both')
    await act(async () => {
      get<HTMLButtonElement>('cli-install-all-btn').click();
    });
    expect(installSpy).toHaveBeenCalledWith({ target: 'skill' });
    expect(get('cli-install-conflict-confirm')).toBeTruthy();

    // Clicking Refresh clears stale pendingConflict and surfaces refresh error banner
    await act(async () => {
      get<HTMLButtonElement>('cli-install-refresh-btn').click();
    });
    expect(getStatusSpy).toHaveBeenCalledTimes(2);
    expect(query('cli-install-conflict-confirm')).toBeNull();
    expect(get('cli-install-refresh-error').textContent).toContain('Daemon offline');
  });

  it('converges cleanly without ping-pong 409 loops when a new conflict appears during overwrite confirmation', async () => {
    const initialConflict = makeStatus({
      cli: { ...makeStatus().cli, status: 'conflict', conflictReason: 'Existing CLI file.' },
    });
    const expandedConflict = makeStatus({
      cli: { ...makeStatus().cli, status: 'conflict', conflictReason: 'Existing CLI file.' },
      skills: [
        {
          agent: 'Claude Code',
          root: '/home/tester/.claude/skills',
          target: '/home/tester/.claude/skills/24hours',
          detected: true,
          status: 'conflict',
          installedMode: 'copy',
          recommendedMode: 'copy',
          conflictReason: 'Existing skill directory.',
        },
      ],
    });
    const resolved = makeStatus({
      cli: { ...makeStatus().cli, status: 'installed', onPath: true },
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
    });

    vi.spyOn(apiClient, 'getCliInstallStatus').mockResolvedValue(initialConflict);
    const installSpy = vi
      .spyOn(apiClient, 'installCliAndSkills')
      .mockRejectedValueOnce(
        new ApiClientError(409, INSTALL_CONFLICT_ERROR_CODE, 'CLI conflict', {
          conflicts: [
            {
              kind: 'cli',
              target: '/home/tester/.local/bin/24h',
              reason: 'Existing CLI file.',
            },
          ],
          status: initialConflict,
        }),
      )
      .mockRejectedValueOnce(
        new ApiClientError(409, INSTALL_CONFLICT_ERROR_CODE, 'Expanded conflicts', {
          conflicts: [
            {
              kind: 'cli',
              target: '/home/tester/.local/bin/24h',
              reason: 'Existing CLI file.',
            },
            {
              kind: 'skill',
              target: '/home/tester/.claude/skills/24hours',
              reason: 'Existing skill directory.',
            },
          ],
          status: expandedConflict,
        }),
      )
      .mockResolvedValueOnce({ ok: true, status: resolved });

    useAppStore.setState({ locale: 'en', pushToast: vi.fn() });

    await act(async () => {
      root.render(createElement(CliInstallCard));
    });

    // 1. Initial Install All -> 409 listing CLI only
    await act(async () => {
      get<HTMLButtonElement>('cli-install-all-btn').click();
    });
    expect(installSpy).toHaveBeenNthCalledWith(1, { target: 'both' });

    // 2. Confirm CLI -> new skill conflict appeared -> server returns FULL [CLI, skill] list
    await act(async () => {
      get<HTMLButtonElement>('cli-install-conflict-confirm-btn').click();
    });
    expect(installSpy).toHaveBeenNthCalledWith(2, {
      target: 'both',
      forcePaths: ['/home/tester/.local/bin/24h'],
    });
    const bannerText = get('cli-install-conflict-confirm').textContent ?? '';
    expect(bannerText).toContain('~/.local/bin/24h');
    expect(bannerText).toContain('~/.claude/skills/24hours');

    // 3. Second confirm sends BOTH paths and completes cleanly
    await act(async () => {
      get<HTMLButtonElement>('cli-install-conflict-confirm-btn').click();
    });
    expect(installSpy).toHaveBeenNthCalledWith(3, {
      target: 'both',
      forcePaths: ['/home/tester/.local/bin/24h', '/home/tester/.claude/skills/24hours'],
    });
    expect(query('cli-install-conflict-confirm')).toBeNull();
  });

  it('keeps a conflict with unidentified paths read-only and retries without overwrite authorization', async () => {
    const status = makeStatus();
    vi.spyOn(apiClient, 'getCliInstallStatus').mockResolvedValue(status);
    const install = vi.spyOn(apiClient, 'installCliAndSkills')
      .mockRejectedValueOnce(new ApiClientError(409, INSTALL_CONFLICT_ERROR_CODE, 'Conflict'))
      .mockResolvedValueOnce({ ok: true, status });
    useAppStore.setState({ locale: 'en', pushToast: vi.fn() });
    await act(async () => root.render(createElement(CliInstallCard)));
    await act(async () => get<HTMLButtonElement>('cli-install-all-btn').click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('without identifying every path');
    expect(query('cli-install-conflict-confirm-btn')).toBeNull();
    await act(async () => get<HTMLButtonElement>('cli-install-refresh-btn').click());
    await act(async () => get<HTMLButtonElement>('cli-install-all-btn').click());
    expect(install.mock.calls).toEqual([[{ target: 'both' }], [{ target: 'both' }]]);
  });
});
