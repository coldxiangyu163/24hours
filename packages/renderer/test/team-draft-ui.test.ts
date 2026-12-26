// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamDraft, WorkspaceConfig } from '@24hours/shared';
import { ApiClientError, apiClient } from '../src/api/client';
import { NewWorkspaceModal } from '../src/components/layout/NewWorkspaceModal';
import { TeamDraftModal } from '../src/components/layout/TeamDraftModal';
import { useAppStore } from '../src/store/appStore';
import {
  TeamDraftApplyError,
  buildTeamDraftCreatePayload,
  buildTeamDraftUpdatePlan,
  computeTeamDraftDiff,
  defaultTeamDraftSelection,
  type TeamDraftSelection,
} from '../src/utils/teamDraft';

const baseSelection: TeamDraftSelection = {
  team: true,
  guidance: true,
  git: true,
  verify: true,
  review: true,
  merge: true,
};

function makeDraft(overrides: Partial<TeamDraft> = {}): TeamDraft {
  const mode = overrides.mode ?? 'create';
  const repoPath = overrides.repoPath ?? '/tmp/draft-repo';
  const base: TeamDraft = {
    draftId: 'draft-1',
    name: 'Draft Workspace',
    generatedAt: '2026-12-18T00:00:00.000Z',
    mode,
    ...(overrides.workspaceId ? { workspaceId: overrides.workspaceId } : {}),
    repoPath,
    brief: 'A TypeScript team with a reviewer',
    binding: {
      mode,
      repoPath,
      ...(overrides.workspaceId
        ? { workspaceId: overrides.workspaceId, workspaceUpdatedAt: '2026-12-01T00:00:00.000Z' }
        : {}),
      repoConfigRevision: 'rev-1',
    },
    generator: { adapterId: 'claude', adapterName: 'Claude Code' },
    evidence: {
      repoPath: '/tmp/draft-repo',
      repoRoot: '/tmp/draft-repo',
      repoConfigRevision: 'rev-1',
      hasRepoConfig: false,
      repoConfigHasExecFields: false,
      existingGuidanceFiles: ['README.md'],
      recommendedVerifyCommands: ['pnpm test'],
      detectedClients: [
        { id: 'claude', name: 'Claude Code', version: '2.1.0', supportsReadOnly: true },
        { id: 'codex', name: 'Codex CLI', version: '0.169.0', supportsReadOnly: true },
      ],
      existingPaneCount: 0,
      existingPatrolEnabledCount: 0,
    },
    gaps: [],
    team: {
      panes: [
        {
          key: 'draft-1-dev',
          name: 'Dev',
          role: 'dev',
          adapterId: 'claude',
          order: 0,
          tab: 'Main',
          persistent: true,
          autoRestart: true,
        },
        {
          key: 'draft-2-review',
          name: 'Review',
          role: 'review',
          adapterId: 'codex',
          order: 1,
          tab: 'Review',
          persistent: true,
          autoRestart: true,
        },
      ],
    },
    guidance: {
      projectGuidance: 'Follow the brief.',
      inheritGlobalGuidance: true,
      agentLanguage: 'en',
      rolePrompts: [
        { paneKey: 'draft-1-dev', promptMode: 'inherit' },
        { paneKey: 'draft-2-review', promptMode: 'inherit' },
      ],
    },
    git: { defaultBranch: 'main', worktreeEnabled: true },
    verify: {
      commands: [
        {
          id: 'verify-suggest-1',
          name: 'test',
          command: 'pnpm test',
          timeoutMs: 120_000,
          optional: false,
          cwdScope: 'workspace',
        },
      ],
    },
    review: { reviewMode: 'single', maxReviewRounds: 2 },
    merge: { mergeAuthority: 'human' },
    patrol: {
      recommended: false,
      reasonCode: 'no-monitoring-requested',
      reason: 'No monitoring requested.',
      advisoryOnly: true,
      existingEnabledCount: 0,
    },
  };
  return { ...base, ...overrides };
}

function makeWorkspace(overrides: Partial<WorkspaceConfig> = {}): WorkspaceConfig {
  return {
    id: 'ws-draft',
    name: 'Existing Workspace',
    repoPath: '/tmp/draft-repo',
    defaultBranch: 'main',
    worktreeEnabled: true,
    maxReviewRounds: 2,
    reviewMode: 'single',
    mergeAuthority: 'human',
    agentLanguage: 'en',
    projectGuidance: 'Old guidance',
    inheritGlobalGuidance: true,
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    verifyCommands: [
      { id: 'v-old', name: 'old', command: 'npm test', timeoutMs: 60_000 },
    ],
    panes: [
      {
        id: 'pane-dev',
        workspaceId: 'ws-draft',
        name: 'Dev',
        role: 'dev',
        adapterId: 'claude',
        permissionScope: 'workspace-write',
        autoRestart: true,
        persistent: true,
        order: 0,
        tab: 'Main',
        command: 'manual-cli',
        env: { KEEP: '1' },
        systemPrompt: 'Manual dev prompt',
        promptMode: 'replace',
      },
      {
        id: 'pane-review',
        workspaceId: 'ws-draft',
        name: 'Review',
        role: 'review',
        adapterId: 'codex',
        permissionScope: 'read-only',
        autoRestart: true,
        persistent: true,
        order: 1,
        tab: 'Review',
      },
    ],
    patrols: [],
    autoStartPanes: false,
    repoConfigTrusted: true,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.restoreAllMocks();
  useAppStore.setState({
    teamDraftModalMode: null,
    workspaceSetupPath: '',
    inspectRepo: useAppStore.getInitialState().inspectRepo,
    activeWorkspace: null,
    workspaces: [],
    adapters: [],
    newWorkspaceModalOpen: false,
    daemonUrl: 'http://127.0.0.1:24042',
    authToken: '',
    activeMachineId: 'local',
    createWorkspace: vi.fn(),
    applyTeamDraft: vi.fn(),
  });
});

function query<T extends HTMLElement = HTMLElement>(testId: string): T | null {
  return host.querySelector<T>(`[data-testid="${testId}"]`);
}

function get<T extends HTMLElement = HTMLElement>(testId: string): T {
  const el = query<T>(testId);
  if (!el) throw new Error(`Missing [data-testid="${testId}"]`);
  return el;
}

async function setValue(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
): Promise<void> {
  const proto =
    el instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('Team draft helpers', () => {
  it('builds a partial create payload only from selected sections and never trusts repo config', () => {
    const draft = makeDraft();
    const payload = buildTeamDraftCreatePayload(draft, {
      team: true,
      guidance: false,
      git: false,
      verify: true,
      review: false,
      merge: false,
    });
    expect(payload).toMatchObject({
      name: 'Draft Workspace',
      repoPath: '/tmp/draft-repo',
      repoConfigRevision: 'rev-1',
      autoStartPanes: false,
    });
    expect(payload.panes).toHaveLength(2);
    expect(payload.panes?.[0]).toMatchObject({
      name: 'Dev',
      role: 'dev',
      adapterId: 'claude',
      permissionScope: 'workspace-write',
      autoApprove: false,
      promptMode: 'inherit',
    });
    expect(payload.verifyCommands?.map((command) => command.command)).toEqual(['pnpm test']);
    expect(payload).not.toHaveProperty('projectGuidance');
    expect(payload).not.toHaveProperty('reviewMode');
    expect(payload).not.toHaveProperty('mergeAuthority');
    expect(payload).not.toHaveProperty('defaultBranch');
    expect(payload).not.toHaveProperty('trustRepoConfig');
  });

  it('rejects create/update fixtures with missing clients, invalid verify commands, or role prompt gaps', () => {
    const missingClient = makeDraft();
    missingClient.team.panes[0]!.adapterId = undefined;
    expect(() => buildTeamDraftCreatePayload(missingClient, baseSelection)).toThrowError(
      TeamDraftApplyError,
    );
    try {
      buildTeamDraftCreatePayload(missingClient, baseSelection);
    } catch (error) {
      expect(error).toMatchObject({ code: 'clientRequired', detail: 'Dev' });
    }

    const invalidVerify = makeDraft();
    invalidVerify.verify.commands[0]!.command = '   ';
    expect(() =>
      buildTeamDraftCreatePayload(invalidVerify, {
        ...baseSelection,
        team: false,
        verify: true,
      }),
    ).toThrowError(TeamDraftApplyError);

    const workspace = makeWorkspace();
    const badPrompt = makeDraft({ mode: 'update', workspaceId: workspace.id });
    badPrompt.guidance.rolePrompts[0] = {
      paneKey: 'pane-dev',
      promptMode: 'append',
      systemPrompt: '   ',
    };
    expect(() =>
      buildTeamDraftUpdatePlan(
        badPrompt,
        { ...baseSelection, team: false, guidance: true },
        workspace,
      ),
    ).toThrowError(TeamDraftApplyError);
  });

  it('rejects read-only role assignments to clients without a read-only launch mode', () => {
    const createDraft = makeDraft();
    createDraft.team.panes[1]!.adapterId = 'pi';
    expect(() => buildTeamDraftCreatePayload(createDraft, baseSelection)).toThrowError(
      expect.objectContaining({ code: 'readonlyClientRequired' }),
    );

    const workspace = makeWorkspace();
    const updateDraft = makeDraft({
      mode: 'update',
      workspaceId: workspace.id,
      team: {
        panes: workspace.panes.map((pane, index) => ({
          key: pane.id,
          existingPaneId: pane.id,
          name: pane.name,
          role: pane.role,
          adapterId: pane.id === 'pane-review' ? 'pi' : pane.adapterId,
          order: index,
          tab: pane.tab,
          persistent: pane.persistent,
          autoRestart: pane.autoRestart,
        })),
      },
    });
    expect(() =>
      buildTeamDraftUpdatePlan(
        updateDraft,
        { ...baseSelection, guidance: false, git: false, verify: false, review: false, merge: false },
        workspace,
      ),
    ).toThrowError(expect.objectContaining({ code: 'readonlyClientRequired', detail: 'Review' }));
  });

  it('computes existing-workspace diffs and default selects only changed sections', () => {
    const workspace = makeWorkspace();
    const draft = makeDraft({
      mode: 'update',
      workspaceId: workspace.id,
      team: {
        panes: [
          {
            key: 'pane-dev',
            existingPaneId: 'pane-dev',
            name: 'Dev',
            role: 'dev',
            adapterId: 'claude',
            order: 0,
            tab: 'Main',
            persistent: true,
            autoRestart: true,
          },
          {
            key: 'draft-new-1',
            name: 'Advisor',
            role: 'advisor',
            adapterId: 'codex',
            order: 1,
            tab: 'Main',
            persistent: true,
            autoRestart: true,
          },
        ],
      },
      guidance: {
        projectGuidance: 'New guidance',
        inheritGlobalGuidance: true,
        agentLanguage: 'en',
        rolePrompts: [
          {
            paneKey: 'pane-dev',
            promptMode: 'append',
            systemPrompt: 'Extra role guidance',
          },
        ],
      },
      git: { defaultBranch: 'develop', worktreeEnabled: false },
      verify: {
        commands: [
          {
            id: 'verify-new',
            name: 'typecheck',
            command: 'pnpm typecheck',
            timeoutMs: 120_000,
            optional: false,
            cwdScope: 'workspace',
          },
        ],
      },
      review: { reviewMode: 'advisor_synthesizes', maxReviewRounds: 3 },
      merge: { mergeAuthority: 'advisor' },
    });
    const diff = computeTeamDraftDiff(draft, workspace);
    expect(diff.changed).toEqual({
      team: true,
      guidance: true,
      git: true,
      verify: true,
      review: true,
      merge: true,
    });
    expect(diff.lines.team.map((line) => line.field)).toEqual(
      expect.arrayContaining(['pane-added', 'pane-removed']),
    );
    expect(diff.lines.guidance.map((line) => line.field)).toEqual(
      expect.arrayContaining(['projectGuidance', 'rolePrompt']),
    );
    expect(diff.lines.git.map((line) => line.field)).toEqual(
      expect.arrayContaining(['defaultBranch', 'worktreeEnabled']),
    );
    expect(defaultTeamDraftSelection(draft, workspace)).toEqual({
      team: true,
      guidance: true,
      git: true,
      verify: true,
      review: true,
      merge: true,
    });

    const unchanged = makeDraft({
      mode: 'update',
      workspaceId: workspace.id,
      team: {
        panes: workspace.panes.map((pane, index) => ({
          key: pane.id,
          existingPaneId: pane.id,
          name: pane.name,
          role: pane.role,
          adapterId: pane.adapterId,
          order: index,
          tab: pane.tab,
          persistent: pane.persistent,
          autoRestart: pane.autoRestart,
        })),
      },
      guidance: {
        projectGuidance: 'Old guidance',
        inheritGlobalGuidance: true,
        agentLanguage: 'en',
        rolePrompts: [
          {
            paneKey: 'pane-dev',
            promptMode: 'replace',
            systemPrompt: 'Manual dev prompt',
          },
          { paneKey: 'pane-review', promptMode: 'inherit' },
        ],
      },
      git: { defaultBranch: 'main', worktreeEnabled: true },
      verify: {
        commands: [{ id: 'v-old', name: 'old', command: 'npm test', timeoutMs: 60_000 }],
      },
      review: { reviewMode: 'single', maxReviewRounds: 2 },
      merge: { mergeAuthority: 'human' },
    });
    expect(defaultTeamDraftSelection(unchanged, workspace)).toEqual({
      team: false,
      guidance: false,
      git: false,
      verify: false,
      review: false,
      merge: false,
    });
  });

  it('builds an update plan that preserves untouched fields and existing pane permissions/overrides', () => {
    const workspace = makeWorkspace();
    const draft = makeDraft({
      mode: 'update',
      workspaceId: workspace.id,
      team: {
        panes: [
          {
            key: 'pane-dev',
            existingPaneId: 'pane-dev',
            name: 'Lead Dev',
            role: 'dev',
            adapterId: 'codex',
            model: 'gpt-5-codex',
            order: 0,
            tab: 'Main',
            persistent: true,
            autoRestart: true,
          },
          {
            key: 'draft-new-1',
            name: 'Advisor',
            role: 'advisor',
            adapterId: 'claude',
            order: 1,
            tab: 'Main',
            persistent: true,
            autoRestart: true,
          },
        ],
      },
      guidance: {
        projectGuidance: 'New guidance',
        inheritGlobalGuidance: false,
        agentLanguage: 'zh-CN',
        rolePrompts: [
          {
            paneKey: 'pane-dev',
            promptMode: 'append',
            systemPrompt: 'Role supplement',
          },
          {
            paneKey: 'draft-new-1',
            promptMode: 'replace',
            systemPrompt: 'Custom advisor prompt',
          },
        ],
      },
      git: { defaultBranch: 'develop', worktreeEnabled: false },
      verify: {
        commands: [
          { id: 'v-new', name: 'typecheck', command: 'pnpm typecheck', optional: true },
        ],
      },
      review: { reviewMode: 'advisor_synthesizes', maxReviewRounds: 3 },
      merge: { mergeAuthority: 'either' },
    });

    const verifyOnly = buildTeamDraftUpdatePlan(
      draft,
      { team: false, guidance: false, git: false, verify: true, review: false, merge: false },
      workspace,
    );
    expect(verifyOnly.workspacePatch).toEqual({
      verifyCommands: [
        {
          id: 'v-new',
          name: 'typecheck',
          command: 'pnpm typecheck',
          optional: true,
        },
      ],
    });
    expect(verifyOnly.paneUpdates).toEqual([]);
    expect(verifyOnly.paneCreates).toEqual([]);
    expect(verifyOnly.paneDeletes).toEqual([]);

    const teamOnly = buildTeamDraftUpdatePlan(
      draft,
      { team: true, guidance: false, git: false, verify: false, review: false, merge: false },
      workspace,
    );
    expect(teamOnly.workspacePatch).toEqual({});
    expect(teamOnly.paneUpdates).toEqual([
      {
        paneId: 'pane-dev',
        payload: {
          name: 'Lead Dev',
          adapterId: 'codex',
          model: 'gpt-5-codex',
        },
      },
    ]);
    expect(teamOnly.paneUpdates[0]?.payload).not.toHaveProperty('permissionScope');
    expect(teamOnly.paneUpdates[0]?.payload).not.toHaveProperty('autoApprove');
    expect(teamOnly.paneUpdates[0]?.payload).not.toHaveProperty('command');
    expect(teamOnly.paneUpdates[0]?.payload).not.toHaveProperty('env');
    expect(teamOnly.paneUpdates[0]?.payload).not.toHaveProperty('systemPrompt');
    expect(teamOnly.paneCreates).toEqual([
      expect.objectContaining({
        name: 'Advisor',
        role: 'advisor',
        adapterId: 'claude',
        permissionScope: 'read-only',
        autoApprove: false,
        startImmediately: false,
        promptMode: 'inherit',
      }),
    ]);
    expect(teamOnly.paneDeletes).toEqual(['pane-review']);

    const combined = buildTeamDraftUpdatePlan(draft, baseSelection, workspace);
    expect(combined.workspacePatch).toEqual({
      projectGuidance: 'New guidance',
      inheritGlobalGuidance: false,
      agentLanguage: 'zh-CN',
      defaultBranch: 'develop',
      worktreeEnabled: false,
      verifyCommands: [
        { id: 'v-new', name: 'typecheck', command: 'pnpm typecheck', optional: true },
      ],
      reviewMode: 'advisor_synthesizes',
      maxReviewRounds: 3,
      mergeAuthority: 'either',
    });
    expect(combined.paneUpdates).toEqual([
      {
        paneId: 'pane-dev',
        payload: {
          name: 'Lead Dev',
          adapterId: 'codex',
          model: 'gpt-5-codex',
          promptMode: 'append',
          systemPrompt: 'Role supplement',
        },
      },
    ]);
    const createdAdvisor = combined.paneCreates.find((pane) => pane.name === 'Advisor');
    expect(createdAdvisor).toMatchObject({
      promptMode: 'replace',
      systemPrompt: 'Custom advisor prompt',
      startImmediately: false,
    });
  });
});

function mockApplyCreate() {
  const workspace = makeWorkspace({ id: 'ws-created', name: 'Draft Workspace' });
  const applyTeamDraft = vi.fn(async () => {
    useAppStore.setState({ teamDraftModalMode: null });
    return {
      workspace,
      appliedSections: ['team', 'guidance', 'git', 'verify', 'review', 'merge'],
    };
  });
  useAppStore.setState({ applyTeamDraft });
  return { applyTeamDraft, workspace };
}

describe('TeamDraftModal', () => {
  it('generates, edits, and applies a new-workspace draft through the atomic server apply action', async () => {
    const { applyTeamDraft } = mockApplyCreate();
    const draft = makeDraft({
      gaps: [
        { code: 'repo-config-untrusted', field: 'general', message: 'untrusted' },
        { code: 'model-not-selected', field: 'team', message: 'model gap' },
      ],
    });
    draft.evidence.detectedClients.push({
      id: 'pi',
      name: 'Pi Agent',
      version: '1.0.0',
      supportsReadOnly: false,
    });
    const generate = vi.spyOn(apiClient, 'generateTeamDraft').mockResolvedValue({ draft });
    const applyApi = vi.spyOn(apiClient, 'applyTeamDraft');
    useAppStore.setState({
      teamDraftModalMode: 'create',
      activeWorkspace: null,
      workspaces: [],
      adapters: [],
    });

    await act(async () => {
      root.render(createElement(TeamDraftModal));
    });
    await setValue(get('team-draft-repo-input'), '/tmp/draft-repo/');
    await setValue(get('team-draft-brief-input'), draft.brief);
    await act(async () => {
      get('team-draft-generate').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(generate).toHaveBeenCalledWith({ repoPath: '/tmp/draft-repo/', brief: draft.brief });
    expect(query('team-draft-gap-repo-config-untrusted')).toBeTruthy();
    expect(query('team-draft-gap-model-not-selected')).toBeTruthy();
    expect(get('team-draft-generator').textContent).toContain('Claude Code');
    expect(get<HTMLInputElement>('team-draft-select-team').checked).toBe(true);
    expect(applyTeamDraft).not.toHaveBeenCalled();
    expect(applyApi).not.toHaveBeenCalled();

    // Read-only Review role cannot select Pi (no read-only launch mode), while Dev can.
    const reviewClient = get<HTMLSelectElement>('team-draft-pane-client-draft-2-review');
    const reviewPi = [...reviewClient.options].find((option) => option.value === 'pi');
    expect(reviewPi?.disabled).toBe(true);
    const devClient = get<HTMLSelectElement>('team-draft-pane-client-draft-1-dev');
    const devPi = [...devClient.options].find((option) => option.value === 'pi');
    expect(devPi?.disabled).toBe(false);

    await setValue(get('team-draft-project-guidance'), 'Edited draft guidance');
    await setValue(get('team-draft-verify-command-0'), 'pnpm run test');
    await setValue(get('team-draft-merge-authority'), 'advisor');
    await act(async () => {
      get('team-draft-apply').click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(applyTeamDraft).toHaveBeenCalledTimes(1);
    const request = applyTeamDraft.mock.calls[0]?.[0] as {
      applyId: string;
      draft: TeamDraft;
      selection: TeamDraftSelection;
    };
    expect(request.applyId).toBeTruthy();
    expect(request.selection).toEqual(baseSelection);
    expect(request.draft.guidance.projectGuidance).toBe('Edited draft guidance');
    expect(request.draft.merge.mergeAuthority).toBe('advisor');
    expect(request.draft.verify.commands[0]?.command).toBe('pnpm run test');
    expect(request.draft).not.toHaveProperty('trustRepoConfig');
    expect(applyApi).not.toHaveBeenCalled();
    expect(useAppStore.getState().teamDraftModalMode).toBeNull();
  });

  it('cancels without writing and keeps generation failures side-effect free', async () => {
    const { applyTeamDraft } = mockApplyCreate();
    const generate = vi
      .spyOn(apiClient, 'generateTeamDraft')
      .mockRejectedValueOnce(new Error('inspection failed'))
      .mockResolvedValueOnce({ draft: makeDraft() });
    useAppStore.setState({
      teamDraftModalMode: 'create',
      activeWorkspace: null,
      workspaces: [],
      adapters: [],
    });

    await act(async () => {
      root.render(createElement(TeamDraftModal));
    });
    await setValue(get('team-draft-repo-input'), '/tmp/draft-repo');
    await setValue(get('team-draft-brief-input'), 'Brief');
    await act(async () => {
      get('team-draft-generate').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(query('team-draft-error')?.textContent).toContain('inspection failed');
    expect(query('team-draft-open-manual')).toBeTruthy();
    expect(get<HTMLButtonElement>('team-draft-apply').disabled).toBe(true);
    expect(applyTeamDraft).not.toHaveBeenCalled();

    await act(async () => {
      get('team-draft-generate').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(get<HTMLButtonElement>('team-draft-apply').disabled).toBe(false);
    await act(async () => {
      get('team-draft-cancel').click();
      await Promise.resolve();
    });
    expect(useAppStore.getState().teamDraftModalMode).toBeNull();
    expect(applyTeamDraft).not.toHaveBeenCalled();
  });

  it('shows differences for an existing workspace and applies only selected sections through the atomic apply action', async () => {
    const workspace = makeWorkspace();
    const applyTeamDraft = vi.fn(async () => {
      useAppStore.setState({ teamDraftModalMode: null });
      return { workspace, appliedSections: ['verify'], alreadyApplied: false };
    });
    const draft = makeDraft({
      mode: 'update',
      workspaceId: workspace.id,
      team: {
        panes: workspace.panes.map((pane, index) => ({
          key: pane.id,
          existingPaneId: pane.id,
          name: pane.name,
          role: pane.role,
          adapterId: pane.adapterId,
          order: index,
          tab: pane.tab,
          persistent: pane.persistent,
          autoRestart: pane.autoRestart,
        })),
      },
      guidance: {
        projectGuidance: 'Old guidance',
        inheritGlobalGuidance: true,
        agentLanguage: 'en',
        rolePrompts: [
          { paneKey: 'pane-dev', promptMode: 'replace', systemPrompt: 'Manual dev prompt' },
          { paneKey: 'pane-review', promptMode: 'inherit' },
        ],
      },
      git: { defaultBranch: 'main', worktreeEnabled: true },
      verify: {
        commands: [
          {
            id: 'v-new',
            name: 'typecheck',
            command: 'pnpm typecheck',
            timeoutMs: 120_000,
            optional: false,
            cwdScope: 'workspace',
          },
        ],
      },
      review: { reviewMode: 'single', maxReviewRounds: 2 },
      merge: { mergeAuthority: 'human' },
    });
    vi.spyOn(apiClient, 'generateTeamDraft').mockResolvedValue({ draft });
    useAppStore.setState({
      teamDraftModalMode: 'update',
      activeWorkspace: workspace,
      workspaces: [workspace],
      adapters: [],
      applyTeamDraft,
    });

    await act(async () => {
      root.render(createElement(TeamDraftModal));
    });
    expect(get('team-draft-modal').textContent).toContain('Adjust Existing Workspace');
    await setValue(get('team-draft-brief-input'), 'Change verification');
    await act(async () => {
      get('team-draft-generate').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(query('team-draft-diff-verify')?.textContent).toContain('npm test');
    expect(query('team-draft-diff-verify')?.textContent).toContain('pnpm typecheck');
    expect(query('team-draft-diff-team')?.textContent).toContain('Matches the current configuration');
    expect(get<HTMLInputElement>('team-draft-select-verify').checked).toBe(true);
    expect(get<HTMLInputElement>('team-draft-select-team').checked).toBe(false);
    expect(get<HTMLInputElement>('team-draft-select-guidance').checked).toBe(false);
    expect(get<HTMLSelectElement>('team-draft-pane-role-pane-dev').disabled).toBe(true);
    expect(get<HTMLSelectElement>('team-draft-pane-role-pane-review').disabled).toBe(true);

    await act(async () => {
      get('team-draft-apply').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(applyTeamDraft).toHaveBeenCalledTimes(1);
    expect(applyTeamDraft.mock.calls[0]?.[0]).toMatchObject({
      applyId: expect.any(String),
      selection: { team: false, guidance: false, git: false, verify: true, review: false, merge: false },
    });
    expect(useAppStore.getState().teamDraftModalMode).toBeNull();
  });

  it('clears a generated draft when the repository target changes', async () => {
    const { applyTeamDraft } = mockApplyCreate();
    vi.spyOn(apiClient, 'generateTeamDraft').mockResolvedValue({ draft: makeDraft() });
    useAppStore.setState({
      teamDraftModalMode: 'create',
      activeWorkspace: null,
      workspaces: [],
      adapters: [],
    });
    await act(async () => {
      root.render(createElement(TeamDraftModal));
    });
    await setValue(get('team-draft-repo-input'), '/tmp/draft-repo');
    await setValue(get('team-draft-brief-input'), 'Brief');
    await act(async () => {
      get('team-draft-generate').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(query('team-draft-section-team')).toBeTruthy();
    await setValue(get('team-draft-repo-input'), '/tmp/other-repo');
    expect(query('team-draft-section-team')).toBeNull();
    expect(get<HTMLButtonElement>('team-draft-apply').disabled).toBe(true);
    expect(applyTeamDraft).not.toHaveBeenCalled();
  });

  it('binds drafts to the active connection and ignores drafts/responses across A→B switching', async () => {
    const { applyTeamDraft } = mockApplyCreate();
    let resolveGenerate!: (value: { draft: TeamDraft }) => void;
    const pendingGenerate = new Promise<{ draft: TeamDraft }>((resolve) => {
      resolveGenerate = resolve;
    });
    const generate = vi
      .spyOn(apiClient, 'generateTeamDraft')
      .mockReturnValueOnce(pendingGenerate)
      .mockResolvedValueOnce({ draft: makeDraft({ brief: 'Connection B draft' }) });
    useAppStore.setState({
      teamDraftModalMode: 'create',
      activeWorkspace: null,
      workspaces: [],
      adapters: [],
      daemonUrl: 'http://127.0.0.1:41001',
      activeMachineId: 'machine-a',
    });
    await act(async () => {
      root.render(createElement(TeamDraftModal));
    });
    await setValue(get('team-draft-repo-input'), '/tmp/draft-repo');
    await setValue(get('team-draft-brief-input'), 'Connection A draft');
    await act(async () => {
      get('team-draft-generate').click();
      await Promise.resolve();
    });
    // Switch connection A→B while A's generation is in flight; late A response must be ignored.
    await act(async () => {
      useAppStore.setState({ daemonUrl: 'http://127.0.0.1:41002', activeMachineId: 'machine-b' });
      await Promise.resolve();
    });
    await act(async () => {
      resolveGenerate({ draft: makeDraft({ brief: 'Connection A late draft' }) });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(query('team-draft-section-team')).toBeNull();
    expect(get<HTMLButtonElement>('team-draft-apply').disabled).toBe(true);

    // Generate on B, then switch back to A: the displayed B draft must be cleared.
    await setValue(get('team-draft-repo-input'), '/tmp/draft-repo');
    await setValue(get('team-draft-brief-input'), 'Connection B draft');
    await act(async () => {
      get('team-draft-generate').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(query('team-draft-section-team')).toBeTruthy();
    await act(async () => {
      useAppStore.setState({ daemonUrl: 'http://127.0.0.1:41001', activeMachineId: 'machine-a' });
      await Promise.resolve();
    });
    expect(query('team-draft-section-team')).toBeNull();
    expect(applyTeamDraft).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('marks stale apply conflicts clearly and disables further apply attempts', async () => {
    const workspace = makeWorkspace();
    const applyTeamDraft = vi
      .fn()
      .mockRejectedValue(new ApiClientError(409, 'TEAM_DRAFT_STALE', 'stale draft'));
    const draft = makeDraft({ mode: 'update', workspaceId: workspace.id });
    vi.spyOn(apiClient, 'generateTeamDraft').mockResolvedValue({ draft });
    useAppStore.setState({
      teamDraftModalMode: 'update',
      activeWorkspace: workspace,
      workspaces: [workspace],
      adapters: [],
      applyTeamDraft,
    });
    await act(async () => {
      root.render(createElement(TeamDraftModal));
    });
    await setValue(get('team-draft-brief-input'), 'Update team');
    await act(async () => {
      get('team-draft-generate').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      get('team-draft-apply').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(query('team-draft-apply-error')?.textContent).toContain('stale');
    expect(get<HTMLButtonElement>('team-draft-apply').disabled).toBe(true);
    await act(async () => {
      get('team-draft-apply').click();
      await Promise.resolve();
    });
    expect(applyTeamDraft).toHaveBeenCalledTimes(1);
  });

  it('retries the same applyId for an unchanged draft and allocates a new one after edits', async () => {
    const { applyTeamDraft } = mockApplyCreate();
    applyTeamDraft
      .mockRejectedValueOnce(new Error('network down'))
      .mockRejectedValueOnce(new Error('network down again'))
      .mockImplementationOnce(async () => {
        useAppStore.setState({ teamDraftModalMode: null });
        return { workspace: makeWorkspace(), appliedSections: ['team'] };
      });
    vi.spyOn(apiClient, 'generateTeamDraft').mockResolvedValue({ draft: makeDraft() });
    useAppStore.setState({
      teamDraftModalMode: 'create',
      activeWorkspace: null,
      workspaces: [],
      adapters: [],
    });
    await act(async () => {
      root.render(createElement(TeamDraftModal));
    });
    await setValue(get('team-draft-repo-input'), '/tmp/draft-repo');
    await setValue(get('team-draft-brief-input'), 'Brief');
    await act(async () => {
      get('team-draft-generate').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      get('team-draft-apply').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(query('team-draft-apply-error')?.textContent).toContain('network down');
    await act(async () => {
      get('team-draft-apply').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const firstId = (applyTeamDraft.mock.calls[0]?.[0] as { applyId: string }).applyId;
    const secondId = (applyTeamDraft.mock.calls[1]?.[0] as { applyId: string }).applyId;
    expect(secondId).toBe(firstId);

    await setValue(get('team-draft-project-guidance'), 'Edited after retry');
    await act(async () => {
      get('team-draft-apply').click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const thirdId = (applyTeamDraft.mock.calls[2]?.[0] as { applyId: string }).applyId;
    expect(thirdId).not.toBe(firstId);
  });

  it('carries only the repository path across manual and AI setup and clears it on close', async () => {
    useAppStore.setState({ newWorkspaceModalOpen: true, adapters: [], teamDraftModalMode: null,
      workspaceSetupPath: '', inspectRepo: vi.fn().mockResolvedValue(null) });
    await act(() => root.render(createElement('div', null, createElement(NewWorkspaceModal), createElement(TeamDraftModal))));
    await setValue(get('workspace-repo-input'), '/local/team project');
    await act(() => get('new-workspace-open-team-draft-button').click());
    expect(get<HTMLInputElement>('team-draft-repo-input').value).toBe('/local/team project');
    await setValue(get('team-draft-repo-input'), 'C:\\Projects\\Next');
    await act(() => get('team-draft-open-manual').click());
    expect(get<HTMLInputElement>('workspace-repo-input').value).toBe('C:\\Projects\\Next');
    await act(() => useAppStore.getState().setNewWorkspaceModalOpen(false));
    expect(useAppStore.getState().workspaceSetupPath).toBe('');
  });

  it('shows explicit generator-unavailable guidance and keeps manual setup reachable', async () => {
    const { applyTeamDraft } = mockApplyCreate();
    vi.spyOn(apiClient, 'generateTeamDraft').mockRejectedValue(
      new ApiClientError(503, 'TEAM_DRAFT_GENERATOR_UNAVAILABLE', 'no generator'),
    );
    useAppStore.setState({
      teamDraftModalMode: 'create',
      activeWorkspace: null,
      workspaces: [],
      adapters: [],
      newWorkspaceModalOpen: false,
    });
    await act(async () => {
      root.render(createElement(TeamDraftModal));
    });
    await setValue(get('team-draft-repo-input'), '/tmp/draft-repo');
    await setValue(get('team-draft-brief-input'), 'Brief');
    await act(async () => {
      get('team-draft-generate').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(query('team-draft-error')?.textContent).toContain('No supported non-interactive');
    expect(get('team-draft-open-manual')).toBeTruthy();
    await act(async () => {
      get('team-draft-open-manual').click();
      await Promise.resolve();
    });
    expect(useAppStore.getState().teamDraftModalMode).toBeNull();
    expect(useAppStore.getState().newWorkspaceModalOpen).toBe(true);
    expect(applyTeamDraft).not.toHaveBeenCalled();
  });
});
