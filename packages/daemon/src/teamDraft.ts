import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  DEFAULT_AGENT_LANGUAGE,
  DEFAULT_MERGE_AUTHORITY,
  DEFAULT_REVIEW_MODE,
  deriveVerifyStepName,
  type AdapterId,
  type AgentLanguage,
  type GenerateTeamDraftRequest,
  type PaneConfig,
  type PanePromptMode,
  type PaneRole,
  type ReviewMode,
  type TeamDraft,
  type TeamDraftClient,
  type TeamDraftGap,
  type TeamDraftPane,
  type TeamDraftRolePrompt,
  type VerifyCommandConfig,
  type WorkspaceConfig,
} from '@24hours/shared';
import { DaemonHttpError } from './errors.js';
import type { DaemonRouteContext } from './server/context.js';
import type { DetectedCliAdapter } from './scanner.js';

const EVIDENCE_GUIDANCE_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  'README.md',
  'CONTRIBUTING.md',
  '.cursorrules',
  '.github/copilot-instructions.md',
] as const;

const CLIENT_PREFERENCE = ['claude', 'codex', 'omp', 'opencode', 'gemini', 'pi', 'agy'] as const;

const CLIENT_ALIASES: Array<{ id: string; re: RegExp }> = [
  { id: 'claude', re: /\bclaude\b|克劳德/i },
  { id: 'codex', re: /\bcodex\b/i },
  { id: 'gemini', re: /\bgemini\b|双子/i },
  { id: 'opencode', re: /\bopencode\b/i },
  { id: 'omp', re: /\bomp\b|oh[\s-]*my[\s-]*pi/i },
  { id: 'agy', re: /\bagy\b|antigravity/i },
  { id: 'pi', re: /\bpi\b/i },
];

const NON_DEV_RE =
  /小说|写作|文案|剧本|创作|故事|文章|审校|编辑|翻译|脚本创作|novel|fiction|writing|writer|copywriting|screenplay|story|editorial|translation|blog|content/i;
const DEV_RE =
  /代码|开发|软件|测试|重构|缺陷|bug|feature|api|typescript|javascript|python|rust|repo|repository|commit|ci|pull request|merge|program|工程/i;
const REVIEW_RE = /评审|审查|审阅|review|reviewer|code review/i;
const DEV_ROLE_RE = /开发|实现|编码|写代码|dev|developer|implement|build|code/i;
const ADVISOR_ROLE_RE = /顾问|主管|架构|advisor|supervisor|orchestrat|主管/i;
const SOLO_RE = /单人|一个人|单个|独立完成|solo|single[\s-]*(?:agent|pane|role)|just one|only (?:me|one)/i;
const PAIR_RE = /双人|两人|两位|2[\s-]*(?:pane|role|人)|pair|two[\s-]*(?:pane|role|人)/i;
const DUAL_REVIEW_RE = /双审|双评|两位评审|两名评审|dual[\s-]*review|two reviewers|second review|再加一个评审|增加一个评审|加一个评审/i;
const TEAM_CHANGE_RE =
  /加.{0,4}评审|增加.{0,6}角色|新增.{0,6}角色|去掉|删除.{0,6}角色|移除.{0,6}角色|精简|改成|改为|调整团队|调整角色|add.{0,8}review|add.{0,8}advisor|add.{0,8}role|remove.{0,8}(?:role|pane|advisor|review)|dual[\s-]*review|two reviewers|solo|single[\s-]*pane|pair|two[\s-]*(?:pane|role)|three[\s-]*(?:pane|role)|4[\s-]*pane|三[\s-]*人|四[\s-]*人|2[\s-]*人/i;
const ADVISOR_RE = /顾问|主管|advisor|supervisor/i;
const NEGATIVE_PATROL_RE =
  /(?:不需要|无需|不用|不启用|关闭|不要|no|without|don't|do not).{0,10}(?:巡检|巡逻|监控|patrol|monitor|watch|poll)|(?:巡检|巡逻|监控|patrol|monitor|watch|poll).{0,10}(?:不需要|无需|不用|关闭|disable|off)/i;
const POSITIVE_PATROL_RE = /巡检|巡逻|监控|定时检查|定时巡检|patrol|monitor|watch|poll|continuous check/i;
const BRANCH_RE = /(?:默认分支|目标分支|基础分支|base branch|target branch|default branch|branch)\s*[:：]?\s*([A-Za-z0-9._/-]+)/i;
const ROUNDS_RE = /(?:最多|最多审)?\s*(\d+)\s*(?:轮|次审|rounds?)/i;

interface BriefPlan {
  isNonDev: boolean;
  language: AgentLanguage;
  pattern: PaneRole[];
  explicitTeamChange: boolean;
  dualReview: boolean;
  worktree?: boolean;
  branch?: string;
  maxReviewRounds?: number;
  reviewMode?: ReviewMode;
  patrolRecommended: boolean;
  mentionedClientId?: string;
  mentionRole?: 'dev' | 'review' | 'advisor';
}

function countMatches(text: string, re: RegExp): number {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  return text.match(new RegExp(re.source, flags))?.length ?? 0;
}

function detectLanguage(brief: string): AgentLanguage {
  const cjk = countMatches(brief, /[\u3400-\u9fff]/);
  const latin = countMatches(brief, /[A-Za-z]/);
  if (cjk >= 2 && cjk * 2 >= latin) return 'zh-CN';
  if (latin >= 4 && cjk === 0) return 'en';
  return DEFAULT_AGENT_LANGUAGE;
}

function planFromBrief(brief: string): BriefPlan {
  const isNonDev = countMatches(brief, NON_DEV_RE) > 0 && countMatches(brief, NON_DEV_RE) >= countMatches(brief, DEV_RE);
  const language = detectLanguage(brief);
  const dualReview = DUAL_REVIEW_RE.test(brief);
  const explicitTeamChange = TEAM_CHANGE_RE.test(brief);
  let pattern: PaneRole[];
  if (SOLO_RE.test(brief)) {
    pattern = ['dev'];
  } else if (dualReview) {
    pattern = ADVISOR_RE.test(brief) || !isNonDev
      ? ['dev', 'review', 'review', 'advisor']
      : ['dev', 'review', 'review'];
  } else if (PAIR_RE.test(brief)) {
    pattern = ['dev', 'review'];
  } else if (explicitTeamChange) {
    pattern = isNonDev ? ['dev', 'review'] : ['dev', 'review', 'advisor'];
    if (ADVISOR_RE.test(brief) && !pattern.includes('advisor')) pattern.push('advisor');
  } else {
    pattern = isNonDev ? ['dev', 'review'] : ['dev', 'review', 'advisor'];
  }
  let worktree: boolean | undefined;
  if (/(?:不用|不使用|关闭|不要)\s*工作树|no\s+worktree|without\s+worktree|disable\s+worktree/i.test(brief)) {
    worktree = false;
  } else if (/工作树|worktree/i.test(brief)) {
    worktree = true;
  }
  const branchMatch = BRANCH_RE.exec(brief);
  const roundsMatch = ROUNDS_RE.exec(brief);
  const roundsParsed = roundsMatch ? Number.parseInt(roundsMatch[1]!, 10) : undefined;
  let reviewMode: ReviewMode | undefined;
  if (/双审一致|共识|consensus/i.test(brief)) reviewMode = 'dual_consensus';
  else if (/顾问汇总|advisor\s*synthesi|synthesi[sz]e/i.test(brief)) reviewMode = 'advisor_synthesizes';
  else if (/单审|single\s+review/i.test(brief)) reviewMode = 'single';
  else if (dualReview) reviewMode = pattern.includes('advisor') ? 'advisor_synthesizes' : 'dual_consensus';

  let mentionedClientId: string | undefined;
  for (const alias of CLIENT_ALIASES) {
    if (alias.re.test(brief)) {
      mentionedClientId = alias.id;
      break;
    }
  }
  let mentionRole: BriefPlan['mentionRole'];
  if (mentionedClientId) {
    const lower = brief.toLowerCase();
    const clientIndex = lower.search(new RegExp(mentionedClientId));
    const windowText = clientIndex >= 0
      ? brief.slice(Math.max(0, clientIndex - 40), clientIndex + 60)
      : brief;
    if (ADVISOR_ROLE_RE.test(windowText)) mentionRole = 'advisor';
    else if (REVIEW_RE.test(windowText)) mentionRole = 'review';
    else if (DEV_ROLE_RE.test(windowText)) mentionRole = 'dev';
  }

  const patrolRecommended = POSITIVE_PATROL_RE.test(brief) && !NEGATIVE_PATROL_RE.test(brief);
  return {
    isNonDev,
    language,
    pattern,
    explicitTeamChange,
    dualReview,
    ...(worktree !== undefined ? { worktree } : {}),
    ...(branchMatch?.[1] ? { branch: branchMatch[1] } : {}),
    ...(roundsParsed !== undefined && Number.isFinite(roundsParsed)
      ? { maxReviewRounds: Math.min(10, Math.max(1, roundsParsed)) }
      : {}),
    ...(reviewMode ? { reviewMode } : {}),
    patrolRecommended,
    ...(mentionedClientId ? { mentionedClientId } : {}),
    ...(mentionRole ? { mentionRole } : {}),
  };
}

function orderDetectedClients(detected: DetectedCliAdapter[]): TeamDraftClient[] {
  return [...detected]
    .filter((adapter) => adapter.id !== 'shell' && adapter.detected && adapter.available !== false)
    .sort((a, b) => {
      const ai = CLIENT_PREFERENCE.indexOf(a.id as (typeof CLIENT_PREFERENCE)[number]);
      const bi = CLIENT_PREFERENCE.indexOf(b.id as (typeof CLIENT_PREFERENCE)[number]);
      const rankA = ai === -1 ? CLIENT_PREFERENCE.length : ai;
      const rankB = bi === -1 ? CLIENT_PREFERENCE.length : bi;
      return rankA - rankB || a.name.localeCompare(b.name);
    })
    .map((adapter) => ({
      id: adapter.id,
      name: adapter.name,
      ...(adapter.version ? { version: adapter.version } : {}),
    }));
}

function defaultRoleName(role: PaneRole, index: number, reviewSeen: number, isNonDev: boolean, language: AgentLanguage): string {
  if (role === 'dev') {
    if (isNonDev) return language === 'zh-CN' ? '撰写' : 'Writer';
    return 'Dev';
  }
  if (role === 'review') {
    if (reviewSeen > 0) return `Review ${String.fromCharCode(65 + reviewSeen)}`;
    if (isNonDev) return language === 'zh-CN' ? '审校' : 'Editor';
    return 'Review';
  }
  if (role === 'advisor') return isNonDev && language === 'zh-CN' ? '顾问' : 'Advisor';
  return `Agent ${index + 1}`;
}

function defaultPaneTab(role: PaneRole): string {
  return role === 'review' ? 'Review' : 'Main';
}

function findExistingPaneMatch(
  existingPanes: readonly PaneConfig[],
  role: PaneRole,
  usedIds: ReadonlySet<string>,
  orderIndex: number,
): PaneConfig | undefined {
  const candidates = existingPanes.filter(
    (pane) => !usedIds.has(pane.id) && pane.role === role,
  );
  return (
    candidates.find((pane) => (pane.order ?? 0) === orderIndex) ??
    candidates[0]
  );
}

function existingToDraftPane(pane: PaneConfig, index: number): TeamDraftPane {
  const adapterId = pane.adapterId || undefined;
  return {
    key: pane.id,
    existingPaneId: pane.id,
    name: pane.name,
    role: pane.role,
    ...(adapterId ? { adapterId } : {}),
    ...(pane.model?.trim() ? { model: pane.model.trim() } : {}),
    order: pane.order ?? index,
    ...(pane.tab ? { tab: pane.tab } : {}),
    persistent: pane.persistent,
    autoRestart: pane.autoRestart,
  };
}

function suggestedVerifyCommands(
  existing: readonly VerifyCommandConfig[],
  repoRecommended: readonly string[],
): VerifyCommandConfig[] {
  if (existing.length > 0) return existing.map((command) => ({ ...command }));
  return repoRecommended.slice(0, 3).map((command, index) => ({
    id: `verify-suggest-${index + 1}`,
    name: deriveVerifyStepName(command),
    command,
    timeoutMs: 120_000,
    optional: false,
    cwdScope: 'workspace',
  }));
}

function detectExistingGuidanceFiles(repoRoot: string): string[] {
  return EVIDENCE_GUIDANCE_FILES.filter((file) => existsSync(join(repoRoot, file)));
}

function deriveProjectGuidance(
  existingGuidance: string | undefined,
  brief: string,
  language: AgentLanguage,
): string {
  const existing = existingGuidance?.trim();
  if (existing) return existing;
  return language === 'zh-CN'
    ? `工作方式说明：\n${brief}`
    : `Working style:\n${brief}`;
}

function defaultRoleExcerpt(isNonDev: boolean, language: AgentLanguage): string | undefined {
  if (!isNonDev) return undefined;
  return language === 'zh-CN'
    ? '按项目共同指引与用户描述推进该领域工作，交付前先自检。'
    : 'Follow the project guidance and the user-described domain workflow; check deliverables before handoff.';
}

function buildDraftPanes(params: {
  workspace?: WorkspaceConfig;
  plan: BriefPlan;
  clients: TeamDraftClient[];
  gaps: TeamDraftGap[];
  requestedClientId?: string;
}): TeamDraftPane[] {
  const { workspace, plan, clients, gaps, requestedClientId } = params;
  const existingPanes = workspace?.panes ?? [];
  const detectedById = new Map(clients.map((client) => [client.id, client]));
  const primaryId = (() => {
    if (plan.mentionedClientId && detectedById.has(plan.mentionedClientId)) {
      return plan.mentionedClientId;
    }
    return clients[0]?.id;
  })();
  if (plan.mentionedClientId && !detectedById.has(plan.mentionedClientId)) {
    gaps.push({
      code: 'requested-client-unavailable',
      field: 'team',
      detail: plan.mentionedClientId,
      message: `The brief mentions ${plan.mentionedClientId}, but that CLI was not detected locally. It was not assigned automatically.`,
    });
  }

  const preserveExisting = Boolean(workspace) && !plan.explicitTeamChange;
  if (preserveExisting && workspace) {
    const panes = existingPanes
      .slice()
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((pane, index) => existingToDraftPane(pane, index));
    // Preserve manual adapter/model assignments by default; still allow explicit client mention to target a role.
    if (requestedClientId && detectedById.has(requestedClientId) && plan.mentionRole) {
      for (const pane of panes) {
        if (pane.role === plan.mentionRole) {
          pane.adapterId = requestedClientId;
          pane.model = undefined;
        }
      }
    }
    for (const pane of panes) {
      if (pane.adapterId && !detectedById.has(pane.adapterId)) {
        gaps.push({
          code: 'existing-client-not-detected',
          field: 'team',
          detail: pane.name,
          message: `Existing role "${pane.name}" keeps ${pane.adapterId}, which is not detected in the current PATH.`,
        });
      }
    }
    if (clients.length === 0) {
      gaps.push({
        code: 'no-agent-clients',
        field: 'team',
        message:
          'No installed Agent CLI was detected on this machine; existing pane clients were preserved but new roles are left unassigned.',
      });
    }
    return panes;
  }

  const usedExistingIds = new Set<string>();
  const reviewSeenRef = { count: 0 };
  const panes: TeamDraftPane[] = [];
  const reviewCandidates = clients.filter((client) => client.id !== primaryId);
  for (let index = 0; index < plan.pattern.length; index += 1) {
    const role = plan.pattern[index]!;
    const existingMatch = workspace
      ? findExistingPaneMatch(existingPanes, role, usedExistingIds, index)
      : undefined;
    if (existingMatch) usedExistingIds.add(existingMatch.id);
    const reviewSeen = role === 'review' ? reviewSeenRef.count++ : 0;
    let adapterId: AdapterId | undefined;
    if (existingMatch?.adapterId) {
      adapterId = existingMatch.adapterId;
    } else if (role === 'review') {
      adapterId =
        plan.mentionedClientId && detectedById.has(plan.mentionedClientId) && plan.mentionRole === 'review'
          ? plan.mentionedClientId
          : reviewCandidates[reviewSeen]?.id ??
            primaryId ??
            (plan.mentionedClientId && detectedById.has(plan.mentionedClientId)
              ? plan.mentionedClientId
              : undefined);
    } else if (role === 'advisor') {
      adapterId = primaryId;
    } else {
      adapterId =
        plan.mentionedClientId && detectedById.has(plan.mentionedClientId)
          ? plan.mentionedClientId
          : primaryId;
    }
    const baseName = existingMatch?.name ?? defaultRoleName(role, index, reviewSeen, plan.isNonDev, plan.language);
    const draftPane: TeamDraftPane = {
      key: existingMatch?.id ?? `draft-${index + 1}-${role}`,
      ...(existingMatch ? { existingPaneId: existingMatch.id } : {}),
      name: baseName,
      role,
      ...(adapterId ? { adapterId } : {}),
      ...(existingMatch?.model?.trim() ? { model: existingMatch.model.trim() } : {}),
      order: index,
      tab: existingMatch?.tab ?? defaultPaneTab(role),
      persistent: existingMatch?.persistent ?? true,
      autoRestart: existingMatch?.autoRestart ?? true,
    };
    if (!adapterId) {
      gaps.push({
        code: 'role-client-unassigned',
        field: 'team',
        detail: baseName,
        message: `No detected Agent CLI could be assigned to role "${baseName}". Choose an installed client manually before applying team changes.`,
      });
    }
    panes.push(draftPane);
  }
  if (clients.length === 0 && !panes.some((pane) => pane.adapterId)) {
    gaps.push({
      code: 'no-agent-clients',
      field: 'team',
      message:
        'No installed Agent CLI was detected on this machine; role clients are left unassigned instead of assuming an installation.',
    });
  }
  if (plan.dualReview) {
    const reviewAdapters = new Set(
      panes.filter((pane) => pane.role === 'review' && pane.adapterId).map((pane) => pane.adapterId),
    );
    if (reviewAdapters.size < 2) {
      gaps.push({
        code: 'heterogeneous-review-unavailable',
        field: 'team',
        message:
          'Dual review was requested, but fewer than two distinct review clients are available locally; Review panes may share a client.',
      });
    }
  }
  return panes;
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
  if (
    workspace &&
    input.repoPath &&
    resolve(input.repoPath) !== resolve(workspace.repoPath)
  ) {
    throw new DaemonHttpError(
      400,
      'VALIDATION_ERROR',
      'repoPath does not match the selected workspace.',
    );
  }
  const repoPath = workspace?.repoPath ?? input.repoPath?.trim() ?? '';
  const inspection = await ctx.gitManager.inspectRepo(repoPath);
  if (!inspection.valid) {
    throw new DaemonHttpError(
      400,
      'INVALID_REPO_PATH',
      inspection.error ?? `Invalid Git repository path: ${repoPath}`,
    );
  }
  const scanned = await ctx.scanner.scan();
  const clients = orderDetectedClients(scanned);
  const gaps: TeamDraftGap[] = [];
  const plan = planFromBrief(input.brief);
  const repoRoot = inspection.repoRoot ?? resolve(repoPath);
  const existingGuidanceFiles = detectExistingGuidanceFiles(repoRoot);
  const existingPatrolEnabledCount = workspace
    ? workspace.patrols.filter((patrol) => patrol.enabled).length
    : 0;

  const repoConfigUntrusted = workspace
    ? workspace.repoConfigTrusted === false &&
      (inspection.hasRepoConfig || Boolean(workspace.untrustedRepoConfigSummary))
    : inspection.hasRepoConfig && inspection.repoConfigHasExecFields;
  if (repoConfigUntrusted) {
    gaps.push({
      code: 'repo-config-untrusted',
      field: 'general',
      message:
        'Repository .24hours/workspace.json contains executable or override fields that remain untrusted. This draft does not trust, execute, or automatically adopt them.',
    });
  }

  const panes = buildDraftPanes({
    ...(workspace ? { workspace } : {}),
    plan,
    clients,
    gaps,
    ...(plan.mentionedClientId ? { requestedClientId: plan.mentionedClientId } : {}),
  });
  const agentLanguage = workspace?.agentLanguage ?? plan.language;
  const projectGuidance = deriveProjectGuidance(workspace?.projectGuidance, input.brief, agentLanguage);
  const inheritGlobalGuidance = workspace?.inheritGlobalGuidance ?? true;
  const rolePrompts: TeamDraftRolePrompt[] = panes.map((pane) => {
    const existingPane = workspace?.panes.find((candidate) => candidate.id === pane.existingPaneId);
    if (existingPane) {
      return {
        paneKey: pane.key,
        promptMode: (existingPane.promptMode ?? 'inherit') as PanePromptMode,
        ...(existingPane.systemPrompt ? { systemPrompt: existingPane.systemPrompt } : {}),
      };
    }
    const excerpt = defaultRoleExcerpt(plan.isNonDev, agentLanguage);
    return excerpt
      ? { paneKey: pane.key, promptMode: 'append', systemPrompt: excerpt }
      : { paneKey: pane.key, promptMode: 'inherit' };
  });
  if (panes.some((pane) => !pane.model?.trim())) {
    gaps.push({
      code: 'model-not-selected',
      field: 'team',
      message:
        'Model availability was not probed; model fields are left empty (CLI default or manual selection) instead of assuming an installed model.',
    });
  }

  const verifyCommands = suggestedVerifyCommands(
    workspace?.verifyCommands ?? [],
    inspection.recommendedVerifyCommands ?? [],
  );
  if (verifyCommands.length === 0) {
    gaps.push({
      code: 'no-verification-evidence',
      field: 'verify',
      message:
        'No safe verification command was detected from repository manifests. Add verification steps manually if needed; no repository scripts were executed.',
    });
  }
  const defaultBranch =
    plan.branch ?? workspace?.defaultBranch ?? inspection.defaultBranch ?? 'main';
  const worktreeEnabled =
    plan.worktree ?? workspace?.worktreeEnabled ?? true;
  const reviewPanes = panes.filter((pane) => pane.role === 'review').length;
  const hasAdvisor = panes.some((pane) => pane.role === 'advisor');
  const existingReviewMode = workspace?.reviewMode ?? DEFAULT_REVIEW_MODE;
  const reviewMode: ReviewMode = plan.reviewMode ?? (
    workspace
      ? existingReviewMode
      : reviewPanes >= 2
        ? hasAdvisor
          ? 'advisor_synthesizes'
          : 'dual_consensus'
        : 'single'
  );
  const maxReviewRounds =
    plan.maxReviewRounds ?? workspace?.maxReviewRounds ?? 2;
  const mergeAuthority = workspace?.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
  const suggestedName =
    workspace?.name ?? (basename(repoRoot) || basename(resolve(repoPath)) || 'Workspace');
  const patrolRecommended = plan.patrolRecommended;
  return {
    name: suggestedName,
    generatedAt: new Date().toISOString(),
    mode: workspace ? 'update' : 'create',
    ...(workspace ? { workspaceId: workspace.id } : {}),
    repoPath,
    brief: input.brief.trim(),
    evidence: {
      repoPath,
      repoRoot,
      ...(inspection.repoConfigPath ? { repoConfigPath: inspection.repoConfigPath } : {}),
      ...(inspection.repoConfigRevision
        ? { repoConfigRevision: inspection.repoConfigRevision }
        : {}),
      hasRepoConfig: inspection.hasRepoConfig,
      repoConfigHasExecFields: inspection.repoConfigHasExecFields,
      ...(workspace ? { repoConfigTrusted: workspace.repoConfigTrusted !== false } : {}),
      existingGuidanceFiles,
      recommendedVerifyCommands: inspection.recommendedVerifyCommands ?? [],
      detectedClients: clients,
      existingPaneCount: workspace?.panes.length ?? 0,
      existingPatrolEnabledCount,
    },
    gaps,
    team: { panes },
    guidance: {
      projectGuidance,
      inheritGlobalGuidance,
      agentLanguage,
      rolePrompts,
    },
    git: {
      defaultBranch,
      worktreeEnabled,
    },
    verify: { commands: verifyCommands },
    review: {
      reviewMode,
      maxReviewRounds,
    },
    merge: {
      mergeAuthority,
    },
    patrol: {
      recommended: patrolRecommended,
      reasonCode: patrolRecommended
        ? 'brief-requests-monitoring'
        : 'no-monitoring-requested',
      reason: patrolRecommended
        ? 'The brief mentions monitoring or patrol-like checks; patrols are advisory only and must be configured manually.'
        : 'No explicit ongoing monitoring request was found; patrols are not enabled automatically.',
      advisoryOnly: true,
      existingEnabledCount: existingPatrolEnabledCount,
    },
  };
}

