import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  DEFAULT_AGENT_LANGUAGE,
  DEFAULT_MERGE_AUTHORITY,
  DEFAULT_REVIEW_MODE,
  adapterSupportsReadOnlyMode,
  deriveVerifyStepName,
  type AgentLanguage,
  type GenerateTeamDraftRequest,
  type MergeAuthority,
  type PanePromptMode,
  type PaneRole,
  type ReviewMode,
  type TeamDraft,
  type TeamDraftClient,
  type TeamDraftGap,
  type TeamDraftPane,
  type TeamDraftPatrolReasonCode,
  type TeamDraftRolePrompt,
  type TeamDraftSectionId,
  type VerifyCommandConfig,
  type WorkspaceConfig,
} from '@24hours/shared';
import { DaemonHttpError } from './errors.js';
import type { DaemonRouteContext } from './server/context.js';
import {
  buildTeamDraftAiInputClients,
  generateTeamDraftWithAgentCli,
  type TeamDraftAiInput,
  type TeamDraftAiPaneSuggestion,
  type TeamDraftAiSuggestion,
} from './teamDraftAi.js';

const GUIDANCE_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  'README.md',
  'CONTRIBUTING.md',
  '.cursorrules',
  '.github/copilot-instructions.md',
];

const MAX_PROMPT_EVIDENCE_CHARS = 2000;

function truncateEvidenceText(value: string | undefined, maxChars = MAX_PROMPT_EVIDENCE_CHARS): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n…[truncated for bounded evidence]`;
}

function existingGuidanceFiles(repoRoot: string): string[] {
  return GUIDANCE_FILES.filter((file) => existsSync(join(repoRoot, file)));
}

function briefRequestsRemoval(brief: string): boolean {
  return /移除|删除|删掉|去掉|减少角色|精简|只保留|仅保留|只留|solo|single[- ](?:agent|role)|only one role|only\s+keep|remove\s+(?:a\s+|the\s+)?(?:role|agent|reviewer|advisor)|delete\s+(?:a\s+|the\s+)?(?:role|agent|reviewer|advisor)|drop\s+(?:a\s+|the\s+)?(?:role|agent|reviewer|advisor)|reduce\s+(?:the\s+)?team/i.test(
    brief,
  );
}

function briefRequestsClientChange(brief: string): boolean {
  return /(?:换|改|切换|更换|使用|用|switch|change|replace|use|move)[^\n。.;]{0,24}(?:claude|codex|pi|omp|opencode|gemini|agy|客户端|client|adapter|模型|model)/i.test(
    brief,
  ) || /(?:client|adapter|客户端)[^\n。.;]{0,16}(?:换成|改为|改到|切换|to\s+)/i.test(brief);
}

function briefRequestsRoleChange(brief: string): boolean {
  return /(?:重命名|改名|把.{0,12}(?:角色|role).{0,8}(?:改成|改为|换成)|rename\s+(?:the\s+)?role|change\s+(?:the\s+)?role)/i.test(
    brief,
  );
}

function briefMentionsGuidance(brief: string): boolean {
  return /指引|提示词|规章制度|约定|工作方式|prompt|guidance|instructions|conventions|rules?/i.test(brief);
}

function briefMentionsVerify(brief: string): boolean {
  return /验证|测试|构建|type-?check|lint|test|verify|verification|build|ci/i.test(brief);
}

function briefRequestsReviewModeChange(brief: string): boolean {
  return /双审|单审|共识|顾问汇总|评审(?:模式|方式|策略)|dual\s+review|single\s+review|consensus|advisor\s+synthesi[sz]|review\s+(?:mode|strategy|policy)|(?:change|switch|set)\s+(?:the\s+)?review\s+(?:mode|strategy|policy)/i.test(
    brief,
  );
}

function briefRequestsReviewRoundsChange(brief: string): boolean {
  return /评审(?:轮次|轮数|上限|最大轮次|最多轮次)|评审[^\n。.;]{0,12}(?:轮次|轮数|上限|最多|最大)|评审[^\n。.;]{0,12}(?:改为|改成|设为|调整到|调到)\s*[0-9一二三四五六七八九十两]+\s*轮|review\s+(?:rounds?|limit|cap|max(?:imum)?)|max(?:imum)?\s+(?:review\s+)?rounds?|(?:change|set|update|switch)\s+(?:the\s+)?review\s+(?:rounds?|limit|cap)/i.test(
    brief,
  );
}

function briefMentionsWorktree(brief: string): boolean {
  return /工作树|worktree|分支|branch|git/i.test(brief);
}

function briefMentionsLanguage(brief: string): boolean {
  return /语言|中文|英文|language|chinese|english/i.test(brief);
}

function briefNegativeWorktree(brief: string): boolean {
  return /仅关(?:闭)?\s*(?:隔离)?工作树|(?:关闭|关掉|不用|不使用|禁用|取消)(?:隔离)?工作树|no[-\s]?worktree|disable\s+worktree|turn\s+off\s+(?:the\s+)?worktree/i.test(
    brief,
  );
}

function briefNegativePatrol(brief: string): boolean {
  return /(?:不要|不用|不需要|不启用|关闭|禁用|别)[^\n。.;]{0,8}(?:巡检|patrol)|no\s+patrols?|don't\s+enable\s+patrols?|do\s+not\s+enable\s+patrols?/i.test(
    brief,
  );
}

function briefPositivePatrol(brief: string): boolean {
  return /巡检|patrol|定时检查|持续监控|watchdog|monitor/i.test(brief);
}

function defaultRoleName(role: PaneRole, index: number): string {
  if (role === 'dev') return 'Dev';
  if (role === 'review') return index > 0 ? `Review ${String.fromCharCode(65 + index)}` : 'Review';
  if (role === 'advisor') return 'Advisor';
  return `Agent ${index + 1}`;
}

function defaultTabForRole(role: PaneRole): string {
  return role === 'review' ? 'Review' : 'Main';
}

function normalizePrompt(
  promptMode: PanePromptMode | undefined,
  systemPrompt: string | undefined,
): { promptMode: PanePromptMode; systemPrompt?: string } {
  const mode = promptMode ?? 'inherit';
  const text = systemPrompt?.trim();
  if (mode === 'inherit' || !text) return { promptMode: 'inherit' };
  return { promptMode: mode, systemPrompt: text };
}

function normalizeDetectedClient(
  requestedId: string | undefined,
  requireReadOnly: boolean,
  detectedById: Map<string, TeamDraftClient>,
): {
  adapterId?: TeamDraftPane['adapterId'];
  gap?: { code: string; message: string };
} {
  if (!requestedId) return {};
  const client = detectedById.get(requestedId);
  if (!client) {
    return {
      gap: {
        code: 'requested-client-unavailable',
        message: `Suggested client "${requestedId}" is not detected locally and was not assigned.`,
      },
    };
  }
  if (requireReadOnly && !client.supportsReadOnly) {
    return {
      gap: {
        code: 'readonly-client-required',
        message: `"${client.name}" has no read-only launch mode; choose a compatible client for this read-only role.`,
      },
    };
  }
  return { adapterId: client.id };
}

function addGap(
  gaps: TeamDraftGap[],
  gap: TeamDraftGap,
): void {
  if (
    gaps.some(
      (existing) =>
        existing.code === gap.code &&
        existing.field === gap.field &&
        existing.detail === gap.detail,
    )
  ) {
    return;
  }
  gaps.push(gap);
}

function buildExistingAiWorkspace(workspace: WorkspaceConfig): TeamDraftAiInput['existingWorkspace'] {
  return {
    id: workspace.id,
    name: workspace.name,
    defaultBranch: workspace.defaultBranch,
    worktreeEnabled: workspace.worktreeEnabled,
    ...(truncateEvidenceText(workspace.projectGuidance)
      ? { projectGuidance: truncateEvidenceText(workspace.projectGuidance) }
      : {}),
    ...(workspace.inheritGlobalGuidance !== undefined
      ? { inheritGlobalGuidance: workspace.inheritGlobalGuidance }
      : {}),
    ...(workspace.agentLanguage ? { agentLanguage: workspace.agentLanguage } : {}),
    verifyCommands: workspace.verifyCommands.slice(0, 20).map((command) => command.command),
    ...(workspace.reviewMode ? { reviewMode: workspace.reviewMode } : {}),
    maxReviewRounds: workspace.maxReviewRounds,
    ...(workspace.mergeAuthority ? { mergeAuthority: workspace.mergeAuthority } : {}),
    panes: workspace.panes.map((pane) => ({
      id: pane.id,
      name: pane.name,
      role: pane.role,
      adapterId: pane.adapterId,
      ...(pane.model ? { model: pane.model } : {}),
      permissionScope: pane.permissionScope,
      ...(pane.promptMode ? { promptMode: pane.promptMode } : {}),
      ...(truncateEvidenceText(pane.systemPrompt, 1000)
        ? { systemPrompt: truncateEvidenceText(pane.systemPrompt, 1000) }
        : {}),
      order: pane.order ?? 0,
      ...(pane.tab ? { tab: pane.tab } : {}),
    })),
    enabledPatrolCount: workspace.patrols.filter((patrol) => patrol.enabled).length,
  };
}

function buildVerifyConfigs(commands: readonly string[]): VerifyCommandConfig[] {
  const seen = new Set<string>();
  const result: VerifyCommandConfig[] = [];
  for (const raw of commands) {
    const command = raw.trim();
    if (!command || seen.has(command)) continue;
    seen.add(command);
    result.push({
      id: `verify-suggest-${result.length + 1}`,
      name: deriveVerifyStepName(command),
      command,
      timeoutMs: 120_000,
      optional: false,
      cwdScope: 'workspace',
    });
  }
  return result;
}

function suggestedReviewMode(
  suggestion: TeamDraftAiSuggestion,
  updateMode: boolean,
  existingMode: ReviewMode | undefined,
): ReviewMode {
  if (updateMode) {
    return suggestion.review.reviewMode ?? existingMode ?? DEFAULT_REVIEW_MODE;
  }
  return suggestion.review.reviewMode ?? DEFAULT_REVIEW_MODE;
}

export async function generateTeamDraft(
  ctx: Pick<DaemonRouteContext, 'store' | 'gitManager' | 'scanner'>,
  input: GenerateTeamDraftRequest,
): Promise<TeamDraft> {
  const workspace = input.workspaceId ? ctx.store.getWorkspace(input.workspaceId) : undefined;
  if (input.workspaceId && !workspace) {
    throw new DaemonHttpError(
      404,
      'WORKSPACE_NOT_FOUND',
      `Workspace ${input.workspaceId} not found.`,
    );
  }
  if (workspace && input.repoPath && resolve(input.repoPath) !== resolve(workspace.repoPath)) {
    throw new DaemonHttpError(
      400,
      'REPO_WORKSPACE_MISMATCH',
      'repoPath does not match the selected workspace repository.',
    );
  }

  const repoPath = workspace?.repoPath ?? resolve(input.repoPath ?? '');
  const inspection = await ctx.gitManager.inspectRepo(repoPath);
  if (!inspection.valid) {
    throw new DaemonHttpError(
      400,
      'INVALID_REPO_PATH',
      inspection.error ?? `Invalid Git repository path: ${repoPath}`,
      inspection,
    );
  }
  const repoRoot = inspection.repoRoot ?? repoPath;
  const guidanceFiles = existingGuidanceFiles(repoRoot);
  const recommendedVerifyCommands = inspection.recommendedVerifyCommands ?? [];
  const scanned = await ctx.scanner.scan();
  const detectedClients: TeamDraftClient[] = scanned
    .filter((adapter) => adapter.detected && adapter.available !== false && adapter.id !== 'shell')
    .map((adapter) => ({
      id: adapter.id,
      name: adapter.name,
      ...(adapter.version ? { version: adapter.version } : {}),
      supportsReadOnly: adapterSupportsReadOnlyMode(adapter.id),
    }));
  const detectedById = new Map(detectedClients.map((client) => [client.id, client]));
  const mode: 'create' | 'update' = workspace ? 'update' : 'create';
  const suggestedName =
    workspace?.name ?? (basename(repoRoot) || basename(repoPath) || 'Workspace');

  const aiInput: TeamDraftAiInput = {
    mode,
    brief: input.brief,
    repo: {
      name: suggestedName,
      defaultBranch: existingDefaultBranch(inspection.defaultBranch, workspace?.defaultBranch),
      hasRepoConfig: inspection.hasRepoConfig,
      repoConfigTrusted: workspace
        ? workspace.repoConfigTrusted !== false
        : !inspection.repoConfigHasExecFields,
      repoConfigHasExecFields: inspection.repoConfigHasExecFields,
      existingGuidanceFiles: guidanceFiles,
      recommendedVerifyCommands: recommendedVerifyCommands.slice(0, 12),
    },
    ...(workspace ? { existingWorkspace: buildExistingAiWorkspace(workspace) } : {}),
    clients: buildTeamDraftAiInputClients(scanned),
  };

  const { suggestion, generator } = await generateTeamDraftWithAgentCli(aiInput, scanned);
  const gaps: TeamDraftGap[] = [];
  const untrustedRepoConfig = workspace
    ? workspace.repoConfigTrusted === false &&
      (inspection.hasRepoConfig || Boolean(workspace.untrustedRepoConfigSummary))
    : inspection.hasRepoConfig && inspection.repoConfigHasExecFields;
  if (untrustedRepoConfig) {
    addGap(gaps, {
      code: 'repo-config-untrusted',
      field: 'general',
      message:
        'Repository .24hours/workspace.json contains executable or override fields that remain untrusted. This draft does not trust, execute, or automatically adopt them.',
    });
  }
  if (detectedClients.length === 0) {
    addGap(gaps, {
      code: 'no-agent-clients',
      field: 'team',
      message:
        'No installed Agent CLI was detected on this machine; roles remain unassigned until you choose a client.',
    });
  }

  const explicitRemoval = briefRequestsRemoval(input.brief);
  const explicitClientChange = briefRequestsClientChange(input.brief);
  const explicitRoleChange = briefRequestsRoleChange(input.brief);
  const explicitGuidanceChange = briefMentionsGuidance(input.brief);
  const explicitVerifyChange = briefMentionsVerify(input.brief);
  const explicitReviewModeChange = briefRequestsReviewModeChange(input.brief);
  const explicitReviewRoundsChange = briefRequestsReviewRoundsChange(input.brief);
  const explicitWorktreeChange = briefMentionsWorktree(input.brief);
  const explicitLanguageChange = briefMentionsLanguage(input.brief);

  const existingById = new Map((workspace?.panes ?? []).map((pane) => [pane.id, pane]));
  const usedExistingIds = new Set<string>();
  const matchedSuggestions = new Map<string, TeamDraftAiPaneSuggestion>();
  const newPaneSuggestions: Array<{ suggestion: TeamDraftAiPaneSuggestion; index: number }> = [];

  const findExistingMatch = (suggestionPane: TeamDraftAiPaneSuggestion): string | undefined => {
    if (!workspace) return undefined;
    if (suggestionPane.existingPaneId) {
      const match = existingById.get(suggestionPane.existingPaneId);
      if (match && !usedExistingIds.has(match.id)) {
        usedExistingIds.add(match.id);
        return match.id;
      }
    }
    const normalizedName = suggestionPane.name.trim().toLowerCase();
    const byName = workspace.panes.find(
      (pane) =>
        !usedExistingIds.has(pane.id) && pane.name.trim().toLowerCase() === normalizedName,
    );
    if (byName) {
      usedExistingIds.add(byName.id);
      return byName.id;
    }
    return undefined;
  };

  for (let index = 0; index < suggestion.team.panes.length; index += 1) {
    const paneSuggestion = suggestion.team.panes[index]!;
    const matchedId = findExistingMatch(paneSuggestion);
    if (matchedId) {
      matchedSuggestions.set(matchedId, paneSuggestion);
    } else {
      newPaneSuggestions.push({ suggestion: paneSuggestion, index });
    }
  }

  const existingPanesOrdered = workspace
    ? [...workspace.panes].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    : [];
  const finalPanes: TeamDraftPane[] = [];
  const finalRolePrompts: TeamDraftRolePrompt[] = [];

  const finalizeExistingPane = (
    existing: WorkspaceConfig['panes'][number],
    suggestionPane: TeamDraftAiPaneSuggestion | undefined,
  ): void => {
    if (existing.adapterId && !detectedById.has(existing.adapterId)) {
      addGap(gaps, {
        code: 'existing-client-not-detected',
        field: 'team',
        detail: existing.name,
        message: `Existing role "${existing.name}" keeps ${existing.adapterId}, which is not detected in the current PATH.`,
      });
    }
    if (
      existing.permissionScope === 'read-only' &&
      !adapterSupportsReadOnlyMode(existing.adapterId)
    ) {
      addGap(gaps, {
        code: 'existing-readonly-client-incompatible',
        field: 'team',
        detail: existing.name,
        message: `Existing read-only role "${existing.name}" uses ${existing.adapterId}, which has no read-only launch mode; keep manual attention or choose a compatible client.`,
      });
    }
    let name = existing.name;
    const role = existing.role;
    let adapterId = existing.adapterId;
    let model = existing.model;
    if (explicitRoleChange && suggestionPane) {
      name = suggestionPane.name.trim() || existing.name;
    }
    if (explicitClientChange && suggestionPane?.adapterId) {
      const resolvedClient = normalizeDetectedClient(
        suggestionPane.adapterId.trim(),
        existing.permissionScope === 'read-only',
        detectedById,
      );
      if (resolvedClient.gap) {
        addGap(gaps, {
          code: resolvedClient.gap.code,
          field: 'team',
          detail: existing.name,
          message: `${existing.name}: ${resolvedClient.gap.message}`,
        });
      }
      if (resolvedClient.adapterId && resolvedClient.adapterId !== existing.adapterId) {
        adapterId = resolvedClient.adapterId;
        model = undefined;
      }
    }
    let promptMode: PanePromptMode =
      existing.promptMode ?? (existing.systemPrompt?.trim() ? 'replace' : 'inherit');
    let systemPrompt = existing.systemPrompt;
    if (
      explicitGuidanceChange &&
      suggestionPane &&
      (suggestionPane.promptMode !== undefined || suggestionPane.systemPrompt !== undefined)
    ) {
      const prompt = normalizePrompt(suggestionPane.promptMode, suggestionPane.systemPrompt);
      promptMode = prompt.promptMode;
      systemPrompt = prompt.systemPrompt;
    }
    finalPanes.push({
      key: existing.id,
      existingPaneId: existing.id,
      name,
      role,
      ...(adapterId ? { adapterId } : {}),
      ...(model ? { model } : {}),
      order: existing.order ?? finalPanes.length,
      ...(existing.tab ? { tab: existing.tab } : {}),
      persistent: existing.persistent,
      autoRestart: existing.autoRestart,
    });
    finalRolePrompts.push({
      paneKey: existing.id,
      promptMode,
      ...(systemPrompt ? { systemPrompt } : {}),
    });
  };

  if (workspace) {
    for (const existing of existingPanesOrdered) {
      const suggestionPane = matchedSuggestions.get(existing.id);
      if (!suggestionPane && explicitRemoval) continue;
      finalizeExistingPane(existing, suggestionPane);
    }
  }

  const nextExistingOrder = finalPanes.reduce((max, pane) => Math.max(max, pane.order), -1);
  for (const { suggestion: paneSuggestion, index } of newPaneSuggestions) {
    const role = paneSuggestion.role;
    const readOnlyRole = role === 'review' || role === 'advisor';
    const resolvedClient = normalizeDetectedClient(
      paneSuggestion.adapterId?.trim(),
      readOnlyRole,
      detectedById,
    );
    if (resolvedClient.gap) {
      addGap(gaps, {
        code: resolvedClient.gap.code,
        field: 'team',
        detail: paneSuggestion.name,
        message: `${paneSuggestion.name}: ${resolvedClient.gap.message}`,
      });
    }
    const prompt = normalizePrompt(paneSuggestion.promptMode, paneSuggestion.systemPrompt);
    const key = `new:${index}:${role}:${finalPanes.length}`;
    const order = nextExistingOrder + 1 + finalPanes.filter((p) => !p.existingPaneId).length;
    finalPanes.push({
      key,
      name: paneSuggestion.name.trim() || defaultRoleName(role, index),
      role,
      ...(resolvedClient.adapterId ? { adapterId: resolvedClient.adapterId } : {}),
      order,
      tab: paneSuggestion.tab?.trim() || defaultTabForRole(role),
      persistent: true,
      autoRestart: true,
    });
    finalRolePrompts.push({
      paneKey: key,
      promptMode: prompt.promptMode,
      ...(prompt.systemPrompt ? { systemPrompt: prompt.systemPrompt } : {}),
    });
  }

  for (const pane of finalPanes) {
    if (!pane.adapterId) {
      addGap(gaps, {
        code: 'role-client-unassigned',
        field: 'team',
        detail: pane.name,
        message: `Role "${pane.name}" has no compatible detected Agent CLI assigned; choose one manually before applying team changes.`,
      });
    }
    if (!pane.model) {
      addGap(gaps, {
        code: 'model-not-selected',
        field: 'team',
        detail: pane.name,
        message:
          'Model availability was not probed; new or changed model fields stay empty (CLI default or manual selection) instead of assuming an installed model.',
      });
    }
  }

  for (const note of suggestion.notes) {
    addGap(gaps, {
      code: 'ai-note',
      field: 'general',
      message: note,
    });
  }

  const projectGuidance = workspace
    ? explicitGuidanceChange
      ? suggestion.guidance.projectGuidance !== undefined
        ? suggestion.guidance.projectGuidance
        : workspace.projectGuidance ?? ''
      : workspace.projectGuidance ?? ''
    : suggestion.guidance.projectGuidance ?? '';
  const inheritGlobalGuidance = workspace
    ? explicitGuidanceChange && suggestion.guidance.inheritGlobalGuidance !== undefined
      ? suggestion.guidance.inheritGlobalGuidance
      : workspace.inheritGlobalGuidance ?? true
    : suggestion.guidance.inheritGlobalGuidance ?? true;
  const agentLanguage: AgentLanguage = workspace
    ? explicitGuidanceChange || explicitLanguageChange
      ? suggestion.guidance.agentLanguage ?? workspace.agentLanguage ?? DEFAULT_AGENT_LANGUAGE
      : workspace.agentLanguage ?? DEFAULT_AGENT_LANGUAGE
    : suggestion.guidance.agentLanguage ?? DEFAULT_AGENT_LANGUAGE;

  const allowedVerifySet = new Set(recommendedVerifyCommands);
  const suggestedVerify = buildVerifyConfigs(
    suggestion.verify.commands.filter((command) => allowedVerifySet.has(command)),
  );
  let verifyCommands: VerifyCommandConfig[];
  if (workspace) {
    verifyCommands = explicitVerifyChange && suggestedVerify.length > 0
      ? suggestedVerify
      : workspace.verifyCommands;
  } else {
    verifyCommands = suggestedVerify;
  }
  if (verifyCommands.length === 0) {
    addGap(gaps, {
      code: 'no-verification-evidence',
      field: 'verify',
      message:
        'No safe verification command was detected from repository manifests. Add steps manually if needed; no repository scripts were executed.',
    });
  }

  const defaultBranch = existingDefaultBranch(inspection.defaultBranch, workspace?.defaultBranch);
  let worktreeEnabled: boolean;
  if (briefNegativeWorktree(input.brief)) {
    worktreeEnabled = false;
  } else if (workspace) {
    worktreeEnabled = explicitWorktreeChange && suggestion.git.worktreeEnabled !== undefined
      ? suggestion.git.worktreeEnabled
      : workspace.worktreeEnabled;
  } else {
    worktreeEnabled = suggestion.git.worktreeEnabled ?? true;
  }

  const reviewMode = workspace
    ? explicitReviewModeChange
      ? suggestedReviewMode(suggestion, true, workspace.reviewMode)
      : workspace.reviewMode ?? DEFAULT_REVIEW_MODE
    : suggestedReviewMode(suggestion, false, undefined);
  const maxReviewRounds = workspace
    ? explicitReviewRoundsChange
      ? suggestion.review.maxReviewRounds ?? workspace.maxReviewRounds ?? 2
      : workspace.maxReviewRounds ?? suggestion.review.maxReviewRounds ?? 2
    : suggestion.review.maxReviewRounds ?? 2;
  const mergeAuthority: MergeAuthority =
    workspace?.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;

  const existingEnabledPatrolCount =
    workspace?.patrols.filter((patrol) => patrol.enabled).length ?? 0;
  let patrolRecommended: boolean = suggestion.patrol.recommended ?? false;
  if (briefNegativePatrol(input.brief)) patrolRecommended = false;
  else if (!briefPositivePatrol(input.brief)) patrolRecommended = false;
  const patrolReasonCode: TeamDraftPatrolReasonCode = patrolRecommended
    ? 'brief-requests-monitoring'
    : 'no-monitoring-requested';
  const patrolReason = patrolRecommended
    ? 'The brief mentions ongoing monitoring or patrol-like checks.'
    : 'No explicit ongoing monitoring request was found.';

  const draftId = randomUUID();
  const binding = {
    mode,
    repoPath,
    ...(workspace?.id ? { workspaceId: workspace.id } : {}),
    ...(workspace?.updatedAt ? { workspaceUpdatedAt: workspace.updatedAt } : {}),
    repoConfigRevision: inspection.repoConfigRevision ?? null,
  };

  return {
    draftId,
    name: suggestedName,
    generatedAt: new Date().toISOString(),
    mode,
    ...(workspace?.id ? { workspaceId: workspace.id } : {}),
    repoPath,
    brief: input.brief,
    binding,
    generator,
    evidence: {
      repoPath,
      ...(inspection.repoRoot ? { repoRoot: inspection.repoRoot } : {}),
      ...(inspection.repoConfigPath ? { repoConfigPath: inspection.repoConfigPath } : {}),
      ...(inspection.repoConfigRevision
        ? { repoConfigRevision: inspection.repoConfigRevision }
        : {}),
      hasRepoConfig: inspection.hasRepoConfig,
      repoConfigHasExecFields: inspection.repoConfigHasExecFields,
      ...(workspace ? { repoConfigTrusted: workspace.repoConfigTrusted !== false } : {}),
      existingGuidanceFiles: guidanceFiles,
      recommendedVerifyCommands,
      detectedClients,
      existingPaneCount: workspace?.panes.length ?? 0,
      existingPatrolEnabledCount: existingEnabledPatrolCount,
    },
    gaps,
    team: { panes: finalPanes },
    guidance: {
      projectGuidance: projectGuidance.trim(),
      inheritGlobalGuidance,
      agentLanguage,
      rolePrompts: finalRolePrompts,
    },
    git: { defaultBranch, worktreeEnabled },
    verify: { commands: verifyCommands },
    review: { reviewMode, maxReviewRounds },
    merge: { mergeAuthority },
    patrol: {
      recommended: patrolRecommended,
      reasonCode: patrolReasonCode,
      reason: patrolReason,
      advisoryOnly: true,
      existingEnabledCount: existingEnabledPatrolCount,
    },
  };
}

function existingDefaultBranch(
  inspectedBranch: string | undefined,
  workspaceBranch: string | undefined,
): string {
  return workspaceBranch?.trim() || inspectedBranch?.trim() || 'main';
}
