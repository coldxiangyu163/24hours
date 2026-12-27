// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CLI_ADAPTERS,
  DEFAULT_SQUAD_TEMPLATE,
  SQUAD_DUAL_REVIEW_TEMPLATE,
  SQUAD_TEMPLATES,
  type InspectRepoResponse,
  type WorkspaceConfig,
} from '@24hours/shared';
import { WorkspaceCreatorForm } from '../src/components/layout/NewWorkspaceModal';
import { translate } from '../src/i18n';
import { useAppStore } from '../src/store/appStore';
import { DEFAULT_ADAPTER_PREFERENCES } from '../src/utils/adapterPreferences';
import { recommendSquadPaneAdapters } from '../src/utils/cliRecommendation';
import { normalizeAdapters, type DetectedAdapter } from '../src/utils/format';

function makeAdapters(detectedIds: readonly string[]): DetectedAdapter[] {
  const detectedSet = new Set(detectedIds);
  return normalizeAdapters({
    adapters: Object.values(DEFAULT_CLI_ADAPTERS).map((preset) => ({
      ...preset,
      detected: detectedSet.has(preset.id),
    })),
  });
}

describe('recommendSquadPaneAdapters pure strategy', () => {
  it('assigns heterogeneous Dev and Review CLIs when >= 2 local CLIs are detected without codex', () => {
    const adapters = makeAdapters(['claude', 'gemini', 'shell']);
    const result = recommendSquadPaneAdapters(DEFAULT_SQUAD_TEMPLATE.panes, adapters);

    expect(result.strategy).toBe('heterogeneous');
    expect(result.panes.map((p) => [p.role, p.adapterId])).toEqual([
      ['dev', 'claude'],
      ['review', 'gemini'],
      ['advisor', 'claude'],
    ]);
  });

  it('avoids collapsing to homogeneous codex when claude is absent and [codex, gemini] are detected', () => {
    const adapters = makeAdapters(['codex', 'gemini', 'shell']);
    const result = recommendSquadPaneAdapters(DEFAULT_SQUAD_TEMPLATE.panes, adapters);

    expect(result.strategy).toBe('heterogeneous');
    expect(result.panes.map((p) => [p.role, p.adapterId])).toEqual([
      ['dev', 'codex'],
      ['review', 'gemini'],
      ['advisor', 'codex'],
    ]);
  });

  it('assigns 3-way heterogeneous Dev / Review A / Review B for dual review when >= 3 CLIs are detected', () => {
    const adapters = makeAdapters(['agy', 'omp', 'gemini', 'shell']);
    const result = recommendSquadPaneAdapters(SQUAD_DUAL_REVIEW_TEMPLATE.panes, adapters);

    expect(result.strategy).toBe('heterogeneous');
    const byName = Object.fromEntries(result.panes.map((p) => [p.name, p.adapterId]));
    expect(byName.Dev).toBe('agy');
    expect(byName['Review A']).toBe('omp');
    expect(byName['Review B']).toBe('gemini');
    expect(byName.Dev).not.toBe(byName['Review A']);
    expect(byName.Dev).not.toBe(byName['Review B']);
    expect(byName['Review A']).not.toBe(byName['Review B']);
  });

  it('respects user adapterPreferences (pinnedIds, orderIds, hiddenIds)', () => {
    const adapters = makeAdapters(['claude', 'codex', 'agy', 'gemini', 'shell']);
    const pinnedResult = recommendSquadPaneAdapters(DEFAULT_SQUAD_TEMPLATE.panes, adapters, {
      pinnedIds: ['codex', 'agy'],
      orderIds: [],
      hiddenIds: [],
    });

    expect(pinnedResult.strategy).toBe('heterogeneous');
    expect(pinnedResult.panes.map((p) => [p.role, p.adapterId])).toEqual([
      ['dev', 'codex'],
      ['review', 'agy'],
      ['advisor', 'codex'],
    ]);

    const hiddenResult = recommendSquadPaneAdapters(DEFAULT_SQUAD_TEMPLATE.panes, adapters, {
      pinnedIds: [],
      orderIds: [],
      hiddenIds: ['codex'],
    });
    expect(hiddenResult.panes.map((p) => p.adapterId)).not.toContain('codex');
    expect(hiddenResult.panes[0]?.adapterId).toBe('claude');
    expect(hiddenResult.panes[1]?.adapterId).toBe('agy');
  });

  it('reuses a single detected CLI cleanly across roles', () => {
    const adapters = makeAdapters(['gemini', 'shell']);
    const result = recommendSquadPaneAdapters(DEFAULT_SQUAD_TEMPLATE.panes, adapters);

    expect(result.strategy).toBe('single_cli');
    expect(result.panes.map((p) => p.adapterId)).toEqual(['gemini', 'gemini', 'gemini']);
  });

  it('falls back gracefully to shell when 0 non-shell CLIs are detected and preserves explicit shell panes', () => {
    const zeroCliAdapters = makeAdapters(['shell']);
    const fallback = recommendSquadPaneAdapters(DEFAULT_SQUAD_TEMPLATE.panes, zeroCliAdapters);

    expect(fallback.strategy).toBe('shell_fallback');
    expect(fallback.panes.map((p) => p.adapterId)).toEqual(['shell', 'shell', 'shell']);

    const explicitShellTemplate = [
      { ...DEFAULT_SQUAD_TEMPLATE.panes[0]!, adapterId: 'omp', model: 'omp/custom' },
      { ...DEFAULT_SQUAD_TEMPLATE.panes[1]!, adapterId: 'shell', model: 'stale' },
    ];
    const mixed = recommendSquadPaneAdapters(explicitShellTemplate, makeAdapters(['claude', 'shell']));
    expect(mixed.panes[0]).toMatchObject({ adapterId: 'claude', model: undefined });
    expect(mixed.panes[1]).toMatchObject({ adapterId: 'shell', model: undefined });
  });
});

describe('WorkspaceCreatorForm smart CLI recommendation UI', () => {
  const initialState = useAppStore.getState();
  let host: HTMLDivElement;
  let root: Root;

  const stubWorkspace: WorkspaceConfig = {
    id: 'ws-rec',
    name: 'demo',
    repoPath: '/tmp/demo',
    defaultBranch: 'main',
    worktreeEnabled: true,
    maxReviewRounds: 2,
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    verifyCommands: [],
    autoStartPanes: true,
    patrols: [],
    panes: [],
    createdAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
  };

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
    useAppStore.setState(initialState, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['en', 'zh-CN'] as const)(
    'pre-fills heterogeneous CLIs, supports manual override + reset, and preserves trusted repo panes in %s',
    async (locale) => {
      const createWorkspace = vi.fn().mockResolvedValue(stubWorkspace);
      const inspectRepo = vi.fn().mockResolvedValue({
        valid: true,
        exists: true,
        isGitRepo: true,
        defaultBranch: 'main',
        hasRepoConfig: true,
        repoConfigHasExecFields: true,
        repoConfigSummary: {
          sourcePath: '.24hours/workspace.json',
          hasVerifyCommands: false,
          hasCustomPaneCommands: true,
          customPaneCommandCount: 2,
          hasPatrols: false,
        },
      } satisfies InspectRepoResponse);

      await act(async () => {
        useAppStore.setState({
          locale,
          adapters: makeAdapters(['claude', 'gemini', 'shell']),
          adapterPreferences: DEFAULT_ADAPTER_PREFERENCES,
          templates: [...SQUAD_TEMPLATES],
          createWorkspace,
          inspectRepo,
        });
        root.render(createElement(WorkspaceCreatorForm));
      });

      const note = host.querySelector('[data-testid="workspace-cli-recommendation-note"]');
      expect(note?.textContent).toBe(
        translate(locale, 'newWorkspace.recommendationHeterogeneous', { count: 2 }),
      );

      // Expand Customize -> verify auto-matched Dev=claude, Review=gemini
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="workspace-customize-toggle"]')!.click();
      });
      const devSelect = host.querySelector<HTMLButtonElement>('[data-testid="role-adapter-dev"]')!;
      const reviewSelect = host.querySelector<HTMLButtonElement>('[data-testid="role-adapter-review"]')!;
      expect(devSelect.dataset.value).toBe('claude');
      expect(reviewSelect.dataset.value).toBe('gemini');

      // Manual override hides recommendation note and exposes reset button
      await act(async () => reviewSelect.click());
      await act(async () => {
        document.querySelector<HTMLElement>('[data-testid="role-adapter-review-option-claude"]')!.click();
      });
      expect(reviewSelect.dataset.value).toBe('claude');
      expect(host.querySelector('[data-testid="workspace-cli-recommendation-note"]')).toBeNull();
      const resetBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-reset-cli-recommendation"]')!;
      expect(resetBtn).not.toBeNull();

      // Clicking reset restores heterogeneous auto-match
      await act(async () => resetBtn.click());
      expect(reviewSelect.dataset.value).toBe('gemini');
      expect(host.querySelector('[data-testid="workspace-cli-recommendation-note"]')).not.toBeNull();

      // Trusted repo panes still take precedence over auto-recommended template panes
      const repoInput = host.querySelector<HTMLInputElement>('[data-testid="workspace-repo-input"]')!;
      await act(async () => {
        Reflect.set(Object.getPrototypeOf(repoInput), 'value', '/tmp/demo', repoInput);
        repoInput.dispatchEvent(new Event('input', { bubbles: true }));
        repoInput.dispatchEvent(new Event('change', { bubbles: true }));
        repoInput.focus();
        host.querySelector<HTMLButtonElement>('[data-testid="workspace-change-team-toggle"]')!.focus();
        await Promise.resolve();
      });
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="trust-repo-config-checkbox"]')).not.toBeNull(),
      );
      await act(async () => {
        host.querySelector<HTMLInputElement>('[data-testid="trust-repo-config-checkbox"]')!.click();
      });
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="use-repo-panes-button"]')?.click();
      });
      expect(host.querySelector('[data-testid="workspace-cli-recommendation-note"]')).toBeNull();

      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="create-workspace-submit"]')!.click();
      });
      expect(createWorkspace).toHaveBeenCalledTimes(1);
      expect(createWorkspace.mock.calls[0]?.[0]).toMatchObject({
        trustRepoConfig: true,
        panes: undefined,
      });
    },
  );

  it('checks generation support separately from interactive roles and reports missing read-only options', async () => {
    const fetchAdapters = vi.fn();
    useAppStore.setState({ locale: 'en', adapters: makeAdapters(['agy']), templates: [...SQUAD_TEMPLATES], fetchAdapters });
    await act(() => root.render(createElement(WorkspaceCreatorForm)));
    expect(host.querySelector('[data-testid="workspace-readonly-warning"]')?.textContent).toContain('Review');
    expect(host.querySelector('[data-testid="new-workspace-open-team-draft-button"]')).toBeNull();
    await act(() => host.querySelector<HTMLButtonElement>('[data-testid="team-draft-rescan"]')!.click());
    expect(fetchAdapters).toHaveBeenCalledWith(true);
    await act(() => useAppStore.setState({ adapters: makeAdapters(['codex', 'agy']) }));
    await act(() => host.querySelector<HTMLButtonElement>('[data-testid="workspace-use-read-only-client"]')!.click());
    expect(host.querySelector('[data-testid="workspace-readonly-warning"]')).toBeNull();
    expect(host.querySelector('[data-testid="workspace-launch-preview"]')?.textContent).toContain('Codex');
    await act(() => useAppStore.setState({ adapters: makeAdapters(['claude', 'gemini']).filter(a => a.id !== 'codex') }));
    expect(host.querySelector('[data-testid="new-workspace-open-team-draft-button"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="workspace-readonly-warning"]')).toBeNull();
    expect(host.querySelector('[data-testid="workspace-prompt-warning"]')?.textContent).toContain('Review');
  });

  it('shows shell fallback note when 0 coding CLIs are detected locally', async () => {
    await act(async () => {
      useAppStore.setState({
        locale: 'en',
        adapters: makeAdapters(['shell']),
        adapterPreferences: DEFAULT_ADAPTER_PREFERENCES,
        templates: [...SQUAD_TEMPLATES],
      });
      root.render(createElement(WorkspaceCreatorForm));
    });

    expect(
      host.querySelector('[data-testid="workspace-cli-recommendation-note"]')?.textContent,
    ).toBe(translate('en', 'newWorkspace.recommendationShellFallback'));
    expect(host.querySelector('[data-testid="workspace-launch-preview"]')?.textContent).toContain(
      'Interactive Shell',
    );
    const button = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
    expect(button('create-workspace-submit').textContent).toContain('3 terminals');
    expect(button('workspace-readonly-warning').textContent).toContain('Review');
    await act(() => button('workspace-shell-solo').click());
    expect(document.activeElement).toBe(button('workspace-change-team-toggle'));
    expect(button('workspace-readonly-warning')).toBeNull();
    expect(host.querySelectorAll('[data-testid="workspace-launch-preview-pane"]')).toHaveLength(1);
    expect(button('team-draft-rescan')).toBeTruthy();
    await act(() => useAppStore.setState({ adapters: makeAdapters(['codex', 'shell']) }));
    expect(button('workspace-launch-preview').textContent).toContain('Codex');
    expect(host.querySelectorAll('[data-testid="workspace-launch-preview-pane"]')).toHaveLength(1);
  });
});
