import {
  MAX_PROMPT_GUIDANCE_LENGTH,
  PANE_ROLES,
  PANE_PROMPT_MODES,
  type CreatePaneRequest,
  type CreateWorkspaceRequest,
  type PanePermissionScope,
  type PanePromptMode,
  type PaneRole,
  type TeamDraft,
  type TeamDraftSectionId,
  type UpdatePaneRequest,
  type UpdateWorkspaceRequest,
  type VerifyCommandConfig,
  type WorkspaceConfig,
} from '@24hours/shared';

export type TeamDraftSelection = Record<TeamDraftSectionId, boolean>;

export interface TeamDraftDiffLine {
  field:
    | 'pane-added'
    | 'pane-removed'
    | 'pane-updated'
    | 'projectGuidance'
    | 'inheritGlobalGuidance'
    | 'agentLanguage'
    | 'rolePrompt'
    | 'defaultBranch'
    | 'worktreeEnabled'
    | 'verifyCommands'
    | 'reviewMode'
    | 'maxReviewRounds'
    | 'mergeAuthority';
  detail?: string;
  before?: string;
  after?: string;
}

export interface TeamDraftDiff {
  changed: Record<TeamDraftSectionId, boolean>;
  lines: Record<TeamDraftSectionId, TeamDraftDiffLine[]>;
}

export interface TeamDraftUpdatePlan {
  workspacePatch: UpdateWorkspaceRequest;
  paneUpdates: Array<{ paneId: string; payload: UpdatePaneRequest }>;
  paneCreates: CreatePaneRequest[];
  paneDeletes: string[];
}

export class TeamDraftApplyError extends Error {
  readonly code: string;
  readonly detail?: string;

  constructor(code: string, message: string, detail?: string) {
    super(message);
    this.name = 'TeamDraftApplyError';
    this.code = code;
    this.detail = detail;
  }
}

function emptyDiff(): TeamDraftDiff {
  return {
    changed: { team: false, guidance: false, git: false, verify: false, review: false, merge: false },
    lines: { team: [], guidance: [], git: [], verify: [], review: [], merge: [] },
  };
}

function paneCurrentPromptMode(pane: WorkspaceConfig['panes'][number]): PanePromptMode {
  return pane.promptMode ?? (pane.systemPrompt?.trim() ? 'replace' : 'inherit');
}

function commandsSummary(commands: readonly VerifyCommandConfig[]): string {
  if (commands.length === 0) return '0';
  return commands.map((command) => command.command.trim()).filter(Boolean).join('; ');
}

function normalizeVerifyCommandsForCompare(commands: readonly VerifyCommandConfig[]): string {
  return JSON.stringify(
    commands.map((command) => ({
      id: command.id,
      name: command.name,
      command: command.command,
      timeoutMs: command.timeoutMs ?? null,
      optional: command.optional ?? false,
      cwdScope: command.cwdScope ?? null,
    })),
  );
}

export function computeTeamDraftDiff(draft: TeamDraft, workspace: WorkspaceConfig): TeamDraftDiff {
  const diff = emptyDiff();
  const existingById = new Map(workspace.panes.map((pane) => [pane.id, pane]));
  const referencedExisting = new Set<string>();

  for (const pane of draft.team.panes) {
    if (!pane.existingPaneId || !existingById.has(pane.existingPaneId)) {
      diff.lines.team.push({
        field: 'pane-added',
        detail: pane.name,
        after: `${pane.role} · ${pane.adapterId ?? ''}`.trim(),
      });
      continue;
    }
    const existing = existingById.get(pane.existingPaneId)!;
    referencedExisting.add(existing.id);
    const changes: string[] = [];
    if (pane.name.trim() !== existing.name) changes.push('name');
    if (pane.role !== existing.role) changes.push('role');
    if ((pane.adapterId ?? '') !== existing.adapterId) changes.push('client');
    if ((pane.model ?? '').trim() !== (existing.model ?? '').trim()) changes.push('model');
    if ((pane.order ?? 0) !== (existing.order ?? 0)) changes.push('order');
    if ((pane.tab ?? '') !== (existing.tab ?? '')) changes.push('tab');
    if (changes.length > 0) {
      diff.lines.team.push({
        field: 'pane-updated',
        detail: `${pane.name}: ${changes.join(', ')}`,
        before: `${existing.name} · ${existing.role} · ${existing.adapterId}${existing.model ? ` · ${existing.model}` : ''}`,
        after: `${pane.name} · ${pane.role} · ${pane.adapterId ?? ''}${pane.model ? ` · ${pane.model}` : ''}`,
      });
    }
  }
  for (const existing of workspace.panes) {
    if (!referencedExisting.has(existing.id)) {
      diff.lines.team.push({
        field: 'pane-removed',
        detail: existing.name,
        before: `${existing.role} · ${existing.adapterId}`,
      });
    }
  }

  if ((draft.guidance.projectGuidance ?? '').trim() !== (workspace.projectGuidance ?? '').trim()) {
    diff.lines.guidance.push({
      field: 'projectGuidance',
      before: (workspace.projectGuidance ?? '').trim(),
      after: (draft.guidance.projectGuidance ?? '').trim(),
    });
  }
  if (draft.guidance.inheritGlobalGuidance !== (workspace.inheritGlobalGuidance ?? true)) {
    diff.lines.guidance.push({
      field: 'inheritGlobalGuidance',
      before: String(workspace.inheritGlobalGuidance ?? true),
      after: String(draft.guidance.inheritGlobalGuidance),
    });
  }
  if (draft.guidance.agentLanguage !== (workspace.agentLanguage ?? 'auto')) {
    diff.lines.guidance.push({
      field: 'agentLanguage',
      before: workspace.agentLanguage ?? 'auto',
      after: draft.guidance.agentLanguage,
    });
  }
  for (const rolePrompt of draft.guidance.rolePrompts) {
    const draftPane = draft.team.panes.find((pane) => pane.key === rolePrompt.paneKey);
    const existingPane = draftPane?.existingPaneId
      ? existingById.get(draftPane.existingPaneId)
      : existingById.get(rolePrompt.paneKey);
    if (!existingPane) continue;
    const currentMode = paneCurrentPromptMode(existingPane);
    const currentPrompt = existingPane.systemPrompt ?? '';
    const nextPrompt = rolePrompt.systemPrompt ?? '';
    if (
      currentMode !== rolePrompt.promptMode ||
      (rolePrompt.promptMode !== 'inherit' && currentPrompt.trim() !== nextPrompt.trim())
    ) {
      diff.lines.guidance.push({
        field: 'rolePrompt',
        detail: existingPane.name,
        before: `${currentMode}${currentPrompt ? `: ${currentPrompt}` : ''}`,
        after: `${rolePrompt.promptMode}${nextPrompt ? `: ${nextPrompt}` : ''}`,
      });
    }
  }

  if ((draft.git.defaultBranch ?? '').trim() !== workspace.defaultBranch) {
    diff.lines.git.push({
      field: 'defaultBranch',
      before: workspace.defaultBranch,
      after: draft.git.defaultBranch.trim(),
    });
  }
  if (draft.git.worktreeEnabled !== workspace.worktreeEnabled) {
    diff.lines.git.push({
      field: 'worktreeEnabled',
      before: String(workspace.worktreeEnabled),
      after: String(draft.git.worktreeEnabled),
    });
  }

  if (
    normalizeVerifyCommandsForCompare(draft.verify.commands) !==
    normalizeVerifyCommandsForCompare(workspace.verifyCommands)
  ) {
    diff.lines.verify.push({
      field: 'verifyCommands',
      before: commandsSummary(workspace.verifyCommands),
      after: commandsSummary(draft.verify.commands),
    });
  }

  if (draft.review.reviewMode !== (workspace.reviewMode ?? 'single')) {
    diff.lines.review.push({
      field: 'reviewMode',
      before: workspace.reviewMode ?? 'single',
      after: draft.review.reviewMode,
    });
  }
  if (draft.review.maxReviewRounds !== workspace.maxReviewRounds) {
    diff.lines.review.push({
      field: 'maxReviewRounds',
      before: String(workspace.maxReviewRounds),
      after: String(draft.review.maxReviewRounds),
    });
  }
  if (draft.merge.mergeAuthority !== (workspace.mergeAuthority ?? 'human')) {
    diff.lines.merge.push({
      field: 'mergeAuthority',
      before: workspace.mergeAuthority ?? 'human',
      after: draft.merge.mergeAuthority,
    });
  }

  for (const section of Object.keys(diff.changed) as TeamDraftSectionId[]) {
    diff.changed[section] = diff.lines[section].length > 0;
  }
  return diff;
}

export function defaultTeamDraftSelection(
  draft: TeamDraft,
  workspace: WorkspaceConfig | null,
): TeamDraftSelection {
  if (!workspace || draft.mode === 'create') {
    return { team: true, guidance: true, git: true, verify: true, review: true, merge: true };
  }
  const diff = computeTeamDraftDiff(draft, workspace);
  return { ...diff.changed };
}

function normalizeVerifyCommands(commands: readonly VerifyCommandConfig[]): VerifyCommandConfig[] {
  const seenIds = new Set<string>();
  return commands.map((entry, index) => {
    const command = entry.command.trim();
    const name = entry.name.trim() || command;
    if (!command) {
      throw new TeamDraftApplyError(
        'invalidVerifyCommand',
        `Verification step ${index + 1} requires a command.`,
      );
    }
    let id = entry.id.trim() || `verify-draft-${index + 1}`;
    while (seenIds.has(id)) id = `${id}-${index + 1}`;
    seenIds.add(id);
    if (entry.timeoutMs !== undefined && (!Number.isInteger(entry.timeoutMs) || entry.timeoutMs <= 0)) {
      throw new TeamDraftApplyError(
        'invalidVerifyTimeout',
        `Verification step ${index + 1} requires a positive timeout.`,
      );
    }
    return {
      id,
      name,
      command,
      ...(entry.timeoutMs !== undefined ? { timeoutMs: entry.timeoutMs } : {}),
      ...(entry.optional !== undefined ? { optional: entry.optional } : {}),
      ...(entry.cwdScope !== undefined ? { cwdScope: entry.cwdScope } : {}),
    };
  });
}

function validateDraftPane(pane: TeamDraft['team']['panes'][number]): void {
  const name = pane.name.trim();
  if (!name) {
    throw new TeamDraftApplyError('roleNameRequired', 'Every team role needs a name.');
  }
  if (!PANE_ROLES.includes(pane.role)) {
    throw new TeamDraftApplyError('invalidRole', `Unknown role for ${name}.`);
  }
  if (!pane.adapterId?.trim()) {
    throw new TeamDraftApplyError(
      'clientRequired',
      `Role "${name}" needs an Agent CLI client before applying.`,
      name,
    );
  }
}

function rolePermissionScope(role: PaneRole): PanePermissionScope {
  return role === 'review' || role === 'advisor' ? 'read-only' : 'workspace-write';
}

function validateDraftGuidance(draft: TeamDraft): void {
  if (draft.guidance.projectGuidance.length > MAX_PROMPT_GUIDANCE_LENGTH) {
    throw new TeamDraftApplyError(
      'guidanceTooLong',
      `Project guidance must be at most ${MAX_PROMPT_GUIDANCE_LENGTH} characters.`,
    );
  }
  for (const prompt of draft.guidance.rolePrompts) {
    if (!PANE_PROMPT_MODES.includes(prompt.promptMode)) {
      throw new TeamDraftApplyError('invalidPromptMode', 'Invalid role prompt mode.');
    }
    if (prompt.promptMode !== 'inherit' && !(prompt.systemPrompt ?? '').trim()) {
      throw new TeamDraftApplyError(
        'rolePromptRequired',
        'Append/replace role guidance requires non-empty text.',
      );
    }
  }
}

function promptFieldsFor(
  draft: TeamDraft,
  paneKey: string,
): { promptMode: PanePromptMode; systemPrompt?: string } {
  const prompt = draft.guidance.rolePrompts.find((entry) => entry.paneKey === paneKey);
  if (!prompt) return { promptMode: 'inherit' };
  const systemPrompt = prompt.systemPrompt?.trim();
  if (prompt.promptMode === 'inherit' || !systemPrompt) return { promptMode: 'inherit' };
  return { promptMode: prompt.promptMode, systemPrompt };
}

export function buildTeamDraftCreatePayload(
  draft: TeamDraft,
  selection: TeamDraftSelection,
): CreateWorkspaceRequest {
  const name = draft.name.trim();
  if (!name) throw new TeamDraftApplyError('workspaceNameRequired', 'Workspace name is required.');
  if (!draft.repoPath.trim()) {
    throw new TeamDraftApplyError('repoPathRequired', 'Repository path is required.');
  }
  const payload: CreateWorkspaceRequest = {
    name,
    repoPath: draft.repoPath,
    autoStartPanes: false,
    ...(draft.evidence.repoConfigRevision
      ? { repoConfigRevision: draft.evidence.repoConfigRevision }
      : {}),
  };
  if (selection.git) {
    const branch = draft.git.defaultBranch.trim();
    if (!branch) throw new TeamDraftApplyError('branchRequired', 'Target branch is required.');
    payload.defaultBranch = branch;
    payload.worktreeEnabled = draft.git.worktreeEnabled;
  }
  if (selection.guidance) {
    validateDraftGuidance(draft);
    const guidance = draft.guidance.projectGuidance.trim();
    if (guidance) payload.projectGuidance = guidance;
    payload.inheritGlobalGuidance = draft.guidance.inheritGlobalGuidance;
    payload.agentLanguage = draft.guidance.agentLanguage;
  }
  if (selection.verify) {
    payload.verifyCommands = normalizeVerifyCommands(draft.verify.commands);
  }
  if (selection.review) {
    const rounds = draft.review.maxReviewRounds;
    if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) {
      throw new TeamDraftApplyError('invalidReviewRounds', 'Review rounds must be an integer from 1 to 10.');
    }
    payload.reviewMode = draft.review.reviewMode;
    payload.maxReviewRounds = rounds;
  }
  if (selection.merge) {
    payload.mergeAuthority = draft.merge.mergeAuthority;
  }
  if (selection.team) {
    if (draft.team.panes.length === 0) {
      throw new TeamDraftApplyError('teamRequired', 'At least one team role is required.');
    }
    draft.team.panes.forEach(validateDraftPane);
    payload.panes = draft.team.panes.map((pane, index) => {
      const prompt = selection.guidance ? promptFieldsFor(draft, pane.key) : { promptMode: 'inherit' as const };
      return {
        name: pane.name.trim(),
        role: pane.role,
        adapterId: pane.adapterId!.trim(),
        ...(pane.model?.trim() ? { model: pane.model.trim() } : {}),
        order: pane.order ?? index,
        ...(pane.tab?.trim() ? { tab: pane.tab.trim() } : {}),
        persistent: pane.persistent ?? true,
        autoRestart: pane.autoRestart ?? true,
        permissionScope: rolePermissionScope(pane.role),
        autoApprove: false,
        ...prompt,
      };
    });
  }
  return payload;
}

export function buildTeamDraftUpdatePlan(
  draft: TeamDraft,
  selection: TeamDraftSelection,
  workspace: WorkspaceConfig,
): TeamDraftUpdatePlan {
  const workspacePatch: UpdateWorkspaceRequest = {};
  if (selection.guidance) {
    validateDraftGuidance(draft);
    workspacePatch.projectGuidance =
      draft.guidance.projectGuidance.trim().length > 0 ? draft.guidance.projectGuidance : null;
    workspacePatch.inheritGlobalGuidance = draft.guidance.inheritGlobalGuidance;
    workspacePatch.agentLanguage = draft.guidance.agentLanguage;
  }
  if (selection.git) {
    const branch = draft.git.defaultBranch.trim();
    if (!branch) throw new TeamDraftApplyError('branchRequired', 'Target branch is required.');
    workspacePatch.defaultBranch = branch;
    workspacePatch.worktreeEnabled = draft.git.worktreeEnabled;
  }
  if (selection.verify) {
    workspacePatch.verifyCommands = normalizeVerifyCommands(draft.verify.commands);
  }
  if (selection.review) {
    const rounds = draft.review.maxReviewRounds;
    if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) {
      throw new TeamDraftApplyError('invalidReviewRounds', 'Review rounds must be an integer from 1 to 10.');
    }
    workspacePatch.reviewMode = draft.review.reviewMode;
    workspacePatch.maxReviewRounds = rounds;
  }
  if (selection.merge) {
    workspacePatch.mergeAuthority = draft.merge.mergeAuthority;
  }

  const existingById = new Map(workspace.panes.map((pane) => [pane.id, pane]));
  const paneUpdates = new Map<string, UpdatePaneRequest>();
  const paneCreatesByKey = new Map<string, CreatePaneRequest>();
  const paneDeletes: string[] = [];
  const mergeUpdate = (paneId: string, patch: UpdatePaneRequest) => {
    const previous = paneUpdates.get(paneId);
    paneUpdates.set(paneId, { ...previous, ...patch });
  };

  if (selection.team) {
    if (draft.team.panes.length === 0) {
      throw new TeamDraftApplyError('teamRequired', 'At least one team role is required.');
    }
    draft.team.panes.forEach(validateDraftPane);
    const referencedExisting = new Set<string>();
    for (let index = 0; index < draft.team.panes.length; index += 1) {
      const pane = draft.team.panes[index]!;
      const existing = pane.existingPaneId ? existingById.get(pane.existingPaneId) : undefined;
      if (existing) {
        referencedExisting.add(existing.id);
        const patch: UpdatePaneRequest = {};
        if (pane.name.trim() !== existing.name) patch.name = pane.name.trim();
        if (pane.role !== existing.role) patch.role = pane.role;
        if ((pane.adapterId ?? '').trim() !== existing.adapterId) {
          patch.adapterId = pane.adapterId!.trim();
        }
        if ((pane.model ?? '').trim() !== (existing.model ?? '').trim()) {
          patch.model = pane.model?.trim() ? pane.model.trim() : null;
        }
        if ((pane.order ?? index) !== (existing.order ?? index)) {
          patch.order = pane.order ?? index;
        }
        if ((pane.tab ?? '') !== (existing.tab ?? '')) {
          patch.tab = pane.tab?.trim() ? pane.tab.trim() : null;
        }
        if (Object.keys(patch).length > 0) mergeUpdate(existing.id, patch);
      } else {
        const prompt = selection.guidance ? promptFieldsFor(draft, pane.key) : { promptMode: 'inherit' as const };
        paneCreatesByKey.set(pane.key, {
          name: pane.name.trim(),
          role: pane.role,
          adapterId: pane.adapterId!.trim(),
          ...(pane.model?.trim() ? { model: pane.model.trim() } : {}),
          order: pane.order ?? index,
          ...(pane.tab?.trim() ? { tab: pane.tab.trim() } : {}),
          persistent: pane.persistent ?? true,
          autoRestart: pane.autoRestart ?? true,
          permissionScope: rolePermissionScope(pane.role),
          autoApprove: false,
          startImmediately: false,
          ...prompt,
        });
      }
    }
    for (const existing of workspace.panes) {
      if (!referencedExisting.has(existing.id)) paneDeletes.push(existing.id);
    }
  }

  if (selection.guidance) {
    for (const prompt of draft.guidance.rolePrompts) {
      const draftPane = draft.team.panes.find((pane) => pane.key === prompt.paneKey);
      const existingPane =
        (draftPane?.existingPaneId ? existingById.get(draftPane.existingPaneId) : undefined) ??
        existingById.get(prompt.paneKey);
      const systemPrompt =
        prompt.promptMode === 'inherit' ? null : (prompt.systemPrompt ?? '').trim() || null;
      if (prompt.promptMode !== 'inherit' && !systemPrompt) {
        throw new TeamDraftApplyError(
          'rolePromptRequired',
          `Role guidance for "${existingPane?.name ?? prompt.paneKey}" requires text.`,
        );
      }
      if (existingPane) {
        if (
          prompt.promptMode !== paneCurrentPromptMode(existingPane) ||
          (prompt.promptMode !== 'inherit' &&
            (existingPane.systemPrompt ?? '').trim() !== (systemPrompt ?? '').trim())
        ) {
          mergeUpdate(existingPane.id, {
            promptMode: prompt.promptMode,
            systemPrompt,
          });
        }
      } else if (draftPane && paneCreatesByKey.has(draftPane.key)) {
        const create = paneCreatesByKey.get(draftPane.key)!;
        paneCreatesByKey.set(draftPane.key, {
          ...create,
          promptMode: prompt.promptMode,
          ...(systemPrompt ? { systemPrompt } : {}),
        });
      }
    }
  }

  return {
    workspacePatch,
    paneUpdates: [...paneUpdates.entries()].map(([paneId, payload]) => ({ paneId, payload })),
    paneCreates: [...paneCreatesByKey.values()],
    paneDeletes,
  };
}
