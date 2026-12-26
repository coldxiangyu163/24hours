// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepoConfigTrustSummary, WorkspaceConfig } from '@24hours/shared';
import {
  formatPausedRepoConfigFields,
  UntrustedRepoConfigBanner,
} from '../src/components/layout/SecurityBanners';
import { GuardrailsSection } from '../src/components/settings/GuardrailsSection';
import { useAppStore } from '../src/store/appStore';

function makeWorkspace(overrides: Partial<WorkspaceConfig> = {}): WorkspaceConfig {
  return {
    id: 'ws-watchdog',
    name: 'Watchdog Demo',
    repoPath: '/tmp/watchdog-demo',
    defaultBranch: 'main',
    worktreeEnabled: true,
    worktreeLinkPaths: [],
    shortTmpDirEnabled: true,
    maxReviewRounds: 2,
    reviewMode: 'single',
    mergeAuthority: 'human',
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    advisorWatchdogEnabled: false,
    advisorWatchdogIntervalSeconds: 120,
    advisorWatchdogCooldownSeconds: 600,
    verifyCommands: [],
    panes: [],
    patrols: [],
    autoStartPanes: false,
    repoConfigTrusted: true,
    untrustedRepoConfigSummary: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function setInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('GuardrailsSection Advisor Idle Auto-Wake Watchdog & SecurityBanners', () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalLocale = useAppStore.getState().locale;
  const originalWorkspace = useAppStore.getState().activeWorkspace;
  const originalUpdateWorkspace = useAppStore.getState().updateWorkspace;

  function query<T extends HTMLElement = HTMLElement>(id: string) {
    return host.querySelector<T>(`[data-testid="${id}"]`);
  }

  function get<T extends HTMLElement = HTMLElement>(id: string) {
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
      activeWorkspace: originalWorkspace,
      updateWorkspace: originalUpdateWorkspace,
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('explains missing Advisors without locking a team out of an existing adaptive policy', async () => {
    const workspace = makeWorkspace();
    useAppStore.setState({ locale: 'en', activeWorkspace: workspace });
    await act(() => root.render(createElement(GuardrailsSection)));
    await act(() => get('guardrails-advanced-toggle').click());
    const adaptive = () => get('guardrails-review-mode').querySelector<HTMLOptionElement>('option[value="adaptive"]')!;
    expect(adaptive().disabled).toBe(true);
    await act(() => useAppStore.setState({ activeWorkspace: { ...workspace, reviewMode: 'adaptive' } }));
    expect(get('policy-advisor-missing').textContent).toContain('No Advisor');
    expect(get<HTMLSelectElement>('guardrails-review-mode').disabled).toBe(false);
    await act(() => useAppStore.setState({ activeWorkspace: { ...workspace, panes: [{ id: 'adv', role: 'advisor' }] } }));
    expect(adaptive().disabled).toBe(false);
    expect(query('policy-advisor-missing')).toBeNull();
  });

  it('renders bilingual labels & boundary notice, validates interval/cooldown bounds live, and submits normalized config', async () => {
    const updateWorkspaceMock = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({
      locale: 'en',
      activeWorkspace: makeWorkspace(),
      updateWorkspace: updateWorkspaceMock,
    });

    await act(async () => root.render(createElement(GuardrailsSection)));

    const watchdogSwitch = get<HTMLButtonElement>('guardrails-advisor-watchdog-switch');
    expect(watchdogSwitch.getAttribute('aria-checked')).toBe('false');
    expect(query('guardrails-advisor-watchdog-interval')).toBeNull();
    expect(query('guardrails-advisor-watchdog-cooldown')).toBeNull();
    expect(host.textContent).toContain('Idle Auto-Resume');
    expect(get('guardrails-advisor-watchdog-boundary').textContent).toContain(
      'Never starts or touches unassigned inbox drafts',
    );

    // Enable watchdog at L2 top-level; interval & cooldown live inside collapsed L3 advanced panel
    await act(async () => {
      watchdogSwitch.click();
    });
    expect(get('guardrails-advanced-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(query('guardrails-advisor-watchdog-interval')).toBeNull();
    expect(query('guardrails-advisor-watchdog-cooldown')).toBeNull();

    // Expand L3 advanced panel -> interval & cooldown inputs appear with defaults
    await act(async () => {
      get<HTMLButtonElement>('guardrails-advanced-toggle').click();
    });
    expect(get('guardrails-advanced-toggle').getAttribute('aria-expanded')).toBe('true');
    const intervalInput = get<HTMLInputElement>('guardrails-advisor-watchdog-interval');
    const cooldownInput = get<HTMLInputElement>('guardrails-advisor-watchdog-cooldown');
    expect(intervalInput.value).toBe('120');
    expect(cooldownInput.value).toBe('600');

    // Invalid interval values (< 30, > 86400, non-integer, empty) show inline error & block save
    for (const invalidInterval of ['29', '86401', '45.5', '']) {
      await act(async () => {
        setInputValue(intervalInput, invalidInterval);
      });
      expect(get('guardrails-advisor-watchdog-interval-error')).toBeTruthy();
      expect(get<HTMLButtonElement>('save-guardrails-button').disabled).toBe(true);
      await act(async () => {
        get<HTMLButtonElement>('save-guardrails-button').click();
      });
      expect(updateWorkspaceMock).not.toHaveBeenCalled();
    }

    // Fix interval, test invalid cooldown (< 60, > 86400, empty)
    await act(async () => {
      setInputValue(intervalInput, '45');
      setInputValue(cooldownInput, '59');
    });
    expect(query('guardrails-advisor-watchdog-interval-error')).toBeNull();
    expect(get('guardrails-advisor-watchdog-cooldown-error')).toBeTruthy();
    expect(get<HTMLButtonElement>('save-guardrails-button').disabled).toBe(true);

    // Switch locale to zh-CN and verify localized copy & validation message
    await act(async () => {
      useAppStore.setState({ locale: 'zh-CN' });
    });
    expect(host.textContent).toContain('空闲自动续推');
    expect(host.textContent).toContain('检查间隔');
    expect(host.textContent).toContain('唤醒冷却');
    expect(get('guardrails-advisor-watchdog-boundary').textContent).toContain(
      '绝不擅自启动或触碰未指派的待分配草稿',
    );
    expect(get('guardrails-advisor-watchdog-cooldown-error').textContent).toContain(
      '唤醒冷却必须为 60 到 86400 之间的整数秒',
    );

    // Fix cooldown to valid integer and save
    await act(async () => {
      setInputValue(cooldownInput, '180');
    });
    expect(query('guardrails-advisor-watchdog-cooldown-error')).toBeNull();
    expect(get<HTMLButtonElement>('save-guardrails-button').disabled).toBe(false);

    await act(async () => {
      get<HTMLButtonElement>('save-guardrails-button').click();
    });
    expect(updateWorkspaceMock).toHaveBeenCalledTimes(1);
    expect(updateWorkspaceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        advisorWatchdogEnabled: true,
        advisorWatchdogIntervalSeconds: 45,
        advisorWatchdogCooldownSeconds: 180,
      }),
    );
  });

  it('omits advisorWatchdogEnabled when saving unrelated fields so repo_trust provenance is preserved', async () => {
    const updateWorkspaceMock = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({
      locale: 'en',
      activeWorkspace: makeWorkspace({
        advisorWatchdogEnabled: true,
        advisorWatchdogIntervalSeconds: 60,
        advisorWatchdogCooldownSeconds: 300,
      }),
      updateWorkspace: updateWorkspaceMock,
    });

    await act(async () => root.render(createElement(GuardrailsSection)));

    await act(async () => {
      setInputValue(get<HTMLInputElement>('guardrails-branch-input'), 'release');
    });
    await act(async () => {
      get<HTMLButtonElement>('save-guardrails-button').click();
    });
    expect(updateWorkspaceMock).toHaveBeenCalledTimes(1);
    const firstPayload = updateWorkspaceMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(firstPayload.defaultBranch).toBe('release');
    expect('advisorWatchdogEnabled' in firstPayload).toBe(false);
    expect('advisorWatchdogIntervalSeconds' in firstPayload).toBe(false);
    expect('advisorWatchdogCooldownSeconds' in firstPayload).toBe(false);

    // Explicitly toggling the switch includes advisorWatchdogEnabled in payload
    await act(async () => {
      get<HTMLButtonElement>('guardrails-advisor-watchdog-switch').click();
    });
    await act(async () => {
      get<HTMLButtonElement>('save-guardrails-button').click();
    });
    expect(updateWorkspaceMock).toHaveBeenCalledTimes(2);
    const secondPayload = updateWorkspaceMock.mock.calls[1]![0] as Record<string, unknown>;
    expect(secondPayload.advisorWatchdogEnabled).toBe(false);
  });

  it('omits advisorWatchdogEnabled after toggling on then back off and saving an unrelated edit (preserves default source)', async () => {
    const updateWorkspaceMock = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({
      locale: 'en',
      activeWorkspace: makeWorkspace({
        advisorWatchdogEnabled: false,
      }),
      updateWorkspace: updateWorkspaceMock,
    });

    await act(async () => root.render(createElement(GuardrailsSection)));

    const watchdogSwitch = get<HTMLButtonElement>('guardrails-advisor-watchdog-switch');
    // Toggle ON then back OFF -> final value still equals initial value (false)
    await act(async () => {
      watchdogSwitch.click();
    });
    expect(watchdogSwitch.getAttribute('aria-checked')).toBe('true');
    await act(async () => {
      watchdogSwitch.click();
    });
    expect(watchdogSwitch.getAttribute('aria-checked')).toBe('false');

    // Edit an unrelated field and save
    await act(async () => {
      setInputValue(get<HTMLInputElement>('guardrails-branch-input'), 'develop');
    });
    await act(async () => {
      get<HTMLButtonElement>('save-guardrails-button').click();
    });

    expect(updateWorkspaceMock).toHaveBeenCalledTimes(1);
    const payload = updateWorkspaceMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(payload.defaultBranch).toBe('develop');
    expect('advisorWatchdogEnabled' in payload).toBe(false);
    expect('advisorWatchdogIntervalSeconds' in payload).toBe(false);
    expect('advisorWatchdogCooldownSeconds' in payload).toBe(false);
  });

  it('defaults Advisor watchdog switch to ON when omitted and saves manual disable in en & zh-CN', async () => {
    const updateWorkspaceMock = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({
      locale: 'en',
      activeWorkspace: makeWorkspace({ advisorWatchdogEnabled: undefined }),
      updateWorkspace: updateWorkspaceMock,
    });

    await act(async () => root.render(createElement(GuardrailsSection)));
    const watchdogSwitch = get<HTMLButtonElement>('guardrails-advisor-watchdog-switch');
    expect(watchdogSwitch.getAttribute('aria-checked')).toBe('true');
    expect(host.textContent).toContain('On by default (uses no AI quota when idle)');

    await act(async () => {
      useAppStore.setState({ locale: 'zh-CN' });
    });
    expect(host.textContent).toContain('默认开启（无变化时不消耗 AI 额度）');

    await act(async () => {
      watchdogSwitch.click();
    });
    expect(watchdogSwitch.getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      get<HTMLButtonElement>('save-guardrails-button').click();
    });
    expect(updateWorkspaceMock).toHaveBeenCalledWith(
      expect.objectContaining({ advisorWatchdogEnabled: false }),
    );
  });

  it('surfaces enablesAdvisorWatchdog in formatPausedRepoConfigFields and UntrustedRepoConfigBanner (en & zh-CN)', async () => {
    const summary: RepoConfigTrustSummary = {
      hasVerifyCommands: false,
      hasCustomPaneCommands: false,
      hasPatrols: false,
      enablesAdvisorWatchdog: true,
      sourcePath: '/tmp/untrusted/.24hours/workspace.json',
      verifyCommandCount: 0,
      customPaneCommandCount: 0,
      patrolCount: 0,
    };

    expect(formatPausedRepoConfigFields(summary, 'en')).toEqual([
      'enable Advisor auto-wake',
    ]);
    expect(formatPausedRepoConfigFields(summary, 'zh-CN')).toEqual([
      '开启顾问自动唤醒',
    ]);

    useAppStore.setState({
      locale: 'en',
      activeWorkspace: makeWorkspace({
        repoConfigTrusted: false,
        untrustedRepoConfigSummary: summary,
      }),
    });

    await act(async () => root.render(createElement(UntrustedRepoConfigBanner)));
    expect(get('untrusted-repo-config-banner').textContent).toContain(
      'enable Advisor auto-wake',
    );

    await act(async () => {
      useAppStore.setState({ locale: 'zh-CN' });
    });
    expect(get('untrusted-repo-config-banner').textContent).toContain(
      '开启顾问自动唤醒',
    );
  });
});
