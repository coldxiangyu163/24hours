import { MAX_PROMPT_GUIDANCE_LENGTH, PANE_PROMPT_MODES, PANE_ROLES } from './constants.js';
import { adapterSupportsReadOnlyMode } from './presets.js';
import type {
  PanePermissionScope,
  PanePromptMode,
  PaneRole,
  VerifyCommandConfig,
  WorkspaceConfig,
} from './types/domain.js';
import type {
  CreatePaneRequest,
  CreateWorkspaceRequest,
  UpdatePaneRequest,
  UpdateWorkspaceRequest,
} from './types/api.js';
import type {
  TeamDraft,
  TeamDraftSelection,
  TeamDraftUpdatePlan,
} from './types/teamDraft.js';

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

function paneCurrentPromptMode(pane: WorkspaceConfig['panes'][number]): PanePromptMode {
  return pane.promptMode ?? (pane.systemPrompt?.trim() ? 'replace' : 'inherit');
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

function assertReadOnlyCapability(
  adapterId: string,
  permissionScope: PanePermissionScope,
  roleName: string,
  preservingExistingAdapterId?: string,
): void {
  if (permissionScope !== 'read-only') return;
  if (adapterSupportsReadOnlyMode(adapterId)) return;
  // Preserve an explicitly existing manual configuration untouched; replacement/new roles must be compatible.
  if (preservingExistingAdapterId !== undefined && preservingExistingAdapterId === adapterId) return;
  throw new TeamDraftApplyError(
    'readonlyClientRequired',
    `Role "${roleName}" is read-only, but "${adapterId}" has no read-only launch mode. Choose a compatible client.`,
    roleName,
  );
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
  const repoConfigRevision =
    draft.binding.repoConfigRevision ?? draft.evidence.repoConfigRevision;
  const payload: CreateWorkspaceRequest = {
    name,
    repoPath: draft.repoPath,
    autoStartPanes: false,
    ...(repoConfigRevision ? { repoConfigRevision } : {}),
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
      const permissionScope = rolePermissionScope(pane.role);
      const adapterId = pane.adapterId!.trim();
      assertReadOnlyCapability(adapterId, permissionScope, pane.name.trim());
      return {
        name: pane.name.trim(),
        role: pane.role,
        adapterId,
        ...(pane.model?.trim() ? { model: pane.model.trim() } : {}),
        order: pane.order ?? index,
        ...(pane.tab?.trim() ? { tab: pane.tab.trim() } : {}),
        persistent: pane.persistent ?? true,
        autoRestart: pane.autoRestart ?? true,
        permissionScope,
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
        if (pane.role !== existing.role) {
          throw new TeamDraftApplyError(
            'existingRoleConversionNotAllowed',
            `Existing role "${existing.name}" cannot switch from ${existing.role} to ${pane.role} through a team draft. Change its permission explicitly in the team editor instead.`,
            existing.name,
          );
        }
        const permissionScope = existing.permissionScope;
        const adapterId = pane.adapterId!.trim();
        assertReadOnlyCapability(
          adapterId,
          permissionScope,
          pane.name.trim(),
          existing.adapterId,
        );
        const patch: UpdatePaneRequest = {};
        if (pane.name.trim() !== existing.name) patch.name = pane.name.trim();
        if (adapterId !== existing.adapterId) patch.adapterId = adapterId;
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
        const permissionScope = rolePermissionScope(pane.role);
        const adapterId = pane.adapterId!.trim();
        assertReadOnlyCapability(adapterId, permissionScope, pane.name.trim());
        paneCreatesByKey.set(pane.key, {
          name: pane.name.trim(),
          role: pane.role,
          adapterId,
          ...(pane.model?.trim() ? { model: pane.model.trim() } : {}),
          order: pane.order ?? index,
          ...(pane.tab?.trim() ? { tab: pane.tab.trim() } : {}),
          persistent: pane.persistent ?? true,
          autoRestart: pane.autoRestart ?? true,
          permissionScope,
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
