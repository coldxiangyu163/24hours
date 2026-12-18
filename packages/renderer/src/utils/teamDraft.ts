import type {
  TeamDraft,
  TeamDraftSelection,
  TeamDraftSectionId,
  VerifyCommandConfig,
  WorkspaceConfig,
} from '@24hours/shared';

export {
  TeamDraftApplyError,
  buildTeamDraftCreatePayload,
  buildTeamDraftUpdatePlan,
  type TeamDraftSelection,
  type TeamDraftUpdatePlan,
} from '@24hours/shared';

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

function emptyDiff(): TeamDraftDiff {
  return {
    changed: { team: false, guidance: false, git: false, verify: false, review: false, merge: false },
    lines: { team: [], guidance: [], git: [], verify: [], review: [], merge: [] },
  };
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
    const currentMode = existingPane.promptMode ?? (existingPane.systemPrompt?.trim() ? 'replace' : 'inherit');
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
