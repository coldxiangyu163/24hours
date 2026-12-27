import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  BUILTIN_TEMPLATE_SYSTEM_PROMPTS,
  DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
  DEFAULT_ADVISOR_WATCHDOG_ENABLED,
  DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
  DEFAULT_AGENT_LANGUAGE,
  DEFAULT_MERGE_AUTHORITY,
  DEFAULT_REVIEW_MODE,
  sanitizeWorktreeLinkPaths,
  type AgentLanguage,
  type CreatePatrolRequest,
  type MergeAuthority,
  type PaneConfig,
  type PaneRole,
  type RepoConfigTrustSummary,
  type ReviewMode,
  type VerifyCommandConfig,
  type WorkspaceConfig,
} from '@24hours/shared';
import { asTrimmedOptionalString } from './rowMappers.js';

export interface RepoWorkspaceFile {
  name?: string;
  defaultBranch?: string;
  worktreeBaseDir?: string;
  worktreeEnabled?: boolean;
  worktreeLinkPaths?: string[];
  worktreeSetupCommand?: string;
  shortTmpDirEnabled?: boolean;
  blockGitPush?: boolean;
  maxReviewRounds?: number;
  reviewMode?: ReviewMode;
  mergeAuthority?: MergeAuthority;
  agentLanguage?: AgentLanguage;
  draftWaitMs?: number;
  stallTimeoutMs?: number;
  advisorWatchdogEnabled?: boolean;
  advisorWatchdogIntervalSeconds?: number;
  advisorWatchdogCooldownSeconds?: number;
  verifyCommands?: VerifyCommandConfig[];
  autoStartPanes?: boolean;
  panes?: Array<Omit<PaneConfig, 'id' | 'workspaceId'>>;
  patrols?: Array<CreatePatrolRequest>;
}

export interface RepoWorkspaceInspection {
  path: string;
  revision: string;
  error?: string;
  raw: RepoWorkspaceFile | null;
  hasRepoConfig: boolean;
  hasExecFields: boolean;
  summary: RepoConfigTrustSummary | null;
}

export type PaneAutoApproveSource = 'default' | 'user' | 'repo_trust';

export type InitialPaneWithSource = Omit<PaneConfig, 'id' | 'workspaceId'> & {
  _autoApproveSource?: PaneAutoApproveSource;
};

export function isReplaceableSystemPrompt(prompt: string | undefined | null): boolean {
  if (prompt === undefined || prompt === null) return true;
  const trimmed = prompt.trim();
  return trimmed.length === 0 || BUILTIN_TEMPLATE_SYSTEM_PROMPTS.has(trimmed);
}

export function isPaneAutoApproveSource(value: unknown): value is PaneAutoApproveSource {
  return value === 'default' || value === 'user' || value === 'repo_trust';
}

export function hasPaneExecOrOverrideFields(
  p: Partial<Omit<PaneConfig, 'id' | 'workspaceId'>> | undefined,
): boolean {
  if (!p || typeof p !== 'object') return false;
  const rawAutoApprove = (p as { autoApprove?: unknown }).autoApprove;
  return (
    (typeof p.command === 'string' && p.command.trim().length > 0) ||
    (Array.isArray(p.args) && p.args.length > 0) ||
    (typeof p.env === 'object' &&
      p.env !== null &&
      !Array.isArray(p.env) &&
      Object.keys(p.env).length > 0) ||
    (typeof p.systemPrompt === 'string' && p.systemPrompt.trim().length > 0) ||
    (typeof p.cwd === 'string' && p.cwd.trim().length > 0) ||
    rawAutoApprove === true ||
    (rawAutoApprove !== undefined && typeof rawAutoApprove !== 'boolean')
  );
}

export function findMatchingPaneIndex<T extends { name: string; role: PaneRole; order?: number }>(
  candidates: readonly T[],
  rp: Partial<Omit<PaneConfig, 'id' | 'workspaceId'>>,
  repoIndex: number,
  usedIndices: Set<number>,
): number {
  const byNameAndRole = candidates.findIndex(
    (ep, idx) => !usedIndices.has(idx) && ep.name === rp.name && ep.role === rp.role,
  );
  if (byNameAndRole !== -1) return byNameAndRole;

  const byRoleAndOrder = candidates.findIndex(
    (ep, idx) =>
      !usedIndices.has(idx) &&
      ep.role === rp.role &&
      (ep.order ?? idx) === (rp.order ?? repoIndex),
  );
  if (byRoleAndOrder !== -1) return byRoleAndOrder;

  const byRole = candidates.findIndex(
    (ep, idx) => !usedIndices.has(idx) && ep.role === rp.role,
  );
  if (byRole !== -1) return byRole;

  if (repoIndex < candidates.length && !usedIndices.has(repoIndex)) {
    return repoIndex;
  }
  return -1;
}

export function mergeTrustedRepoPaneFields(
  basePanes: ReadonlyArray<Omit<PaneConfig, 'id' | 'workspaceId'>>,
  repoPanes: ReadonlyArray<Omit<PaneConfig, 'id' | 'workspaceId'>>,
): InitialPaneWithSource[] {
  const merged: InitialPaneWithSource[] = basePanes.map((p) => ({
    ...p,
    _autoApproveSource: p.autoApprove === true ? 'user' : 'default',
  }));
  const usedIndices = new Set<number>();

  for (let i = 0; i < repoPanes.length; i += 1) {
    const rp = repoPanes[i];
    if (!hasPaneExecOrOverrideFields(rp)) continue;

    const matchIdx = findMatchingPaneIndex(merged, rp, i, usedIndices);
    if (matchIdx === -1) continue;
    usedIndices.add(matchIdx);

    const target = merged[matchIdx];
    const next: InitialPaneWithSource = { ...target };

    if (
      (!next.command || next.command.trim().length === 0) &&
      typeof rp.command === 'string' &&
      rp.command.trim().length > 0
    ) {
      next.command = rp.command.trim();
    }
    if (next.args === undefined && Array.isArray(rp.args) && rp.args.length > 0) {
      next.args = [...rp.args];
    }
    if (
      typeof rp.env === 'object' &&
      rp.env !== null &&
      !Array.isArray(rp.env) &&
      Object.keys(rp.env).length > 0
    ) {
      next.env = next.env ? { ...rp.env, ...next.env } : { ...rp.env };
    }
    if (
      isReplaceableSystemPrompt(next.systemPrompt) &&
      typeof rp.systemPrompt === 'string' &&
      rp.systemPrompt.trim().length > 0
    ) {
      next.systemPrompt = rp.systemPrompt;
      next.promptMode = rp.promptMode === 'append' ? 'append' : 'replace';
    }
    if (
      (!next.cwd || next.cwd.trim().length === 0) &&
      typeof rp.cwd === 'string' &&
      rp.cwd.trim().length > 0
    ) {
      next.cwd = rp.cwd.trim();
    }
    if (
      next.autoApprove === undefined &&
      rp.autoApprove === true &&
      next.permissionScope !== 'read-only'
    ) {
      next.autoApprove = true;
      next._autoApproveSource = 'repo_trust';
    }

    merged[matchIdx] = next;
  }

  return merged;
}

function configPath(repoPath: string): string {
  return join(resolve(repoPath), '.24hours', 'workspace.json');
}

export function repoConfigRevision(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function paneRef(pane: PaneConfig): string {
  return 'pane:' + JSON.stringify([pane.role, pane.name]);
}

export function resolveRepoPatrol(patrol: CreatePatrolRequest, panes: PaneConfig[]): CreatePatrolRequest {
  if (!patrol.targetPaneId) return patrol;
  const matches = panes.filter(p => paneRef(p) === patrol.targetPaneId || p.id === patrol.targetPaneId);
  return matches.length === 1 ? { ...patrol, targetPaneId: matches[0].id } : { ...patrol, wakePaneOnTrigger: false };
}

/**
 * Inspects `<repoPath>/.24hours/workspace.json` and summarizes any executable or sensitive
 * override fields (`verifyCommands`, custom pane `command`/`args`/`env`/`systemPrompt`/`cwd`,
 * `patrols`) that must not apply silently without explicit user trust.
 */
export function inspectRepoWorkspaceConfig(repoPath: string): RepoWorkspaceInspection {
  const path = configPath(repoPath);
  const empty = { path, raw: null, hasExecFields: false, summary: null };
  let parsed: RepoWorkspaceFile;
  let digest = 'unreadable';
  try {
    const raw = readFileSync(path, 'utf8');
    digest = repoConfigRevision(raw);
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('Expected a JSON object');
    parsed = obj;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ...empty, hasRepoConfig: false, revision: 'missing' };
    }
    return { ...empty, hasRepoConfig: true, revision: digest, error: path + ' — ' + String(err) };
  }

  const verifyCommandCount = Array.isArray(parsed.verifyCommands)
    ? parsed.verifyCommands.length
    : 0;
  // Inspect raw panes BEFORE stripping malformed non-boolean autoApprove values so
  // suspicious payloads like `autoApprove: 1` or `autoApprove: "true"` still trip the trust gate.
  const customPaneCommandCount = Array.isArray(parsed.panes)
    ? parsed.panes.filter((p) => hasPaneExecOrOverrideFields(p)).length
    : 0;

  if (Array.isArray(parsed.panes)) {
    parsed = {
      ...parsed,
      panes: parsed.panes.map((pane) => {
        if (!pane || typeof pane !== 'object') return pane;
        const rawPane = pane as Omit<PaneConfig, 'id' | 'workspaceId'> & {
          tab?: unknown;
          autoApprove?: unknown;
        };
        const normalizedTab = asTrimmedOptionalString(rawPane.tab);
        const normalizedAutoApprove =
          typeof rawPane.autoApprove === 'boolean' ? rawPane.autoApprove : undefined;
        const { tab: _rawTab, autoApprove: _rawAutoApprove, ...rest } = rawPane;
        return {
          ...rest,
          ...(normalizedAutoApprove !== undefined ? { autoApprove: normalizedAutoApprove } : {}),
          ...(normalizedTab !== undefined ? { tab: normalizedTab } : {}),
        };
      }),
    };
  }

  if (parsed.worktreeLinkPaths !== undefined) {
    parsed = {
      ...parsed,
      worktreeLinkPaths: sanitizeWorktreeLinkPaths(parsed.worktreeLinkPaths),
    };
  }

  const autoApprovePaneCount = Array.isArray(parsed.panes)
    ? parsed.panes.filter(pane => pane?.autoApprove === true).length : 0;
  const patrolCount = Array.isArray(parsed.patrols) ? parsed.patrols.length : 0;

  const hasVerifyCommands = verifyCommandCount > 0;
  const hasCustomPaneCommands = customPaneCommandCount > 0;
  const hasPatrols = patrolCount > 0;
  const disablesBlockGitPush = parsed.blockGitPush === false;
  const hasWorktreeSetupCommand =
    typeof parsed.worktreeSetupCommand === 'string' &&
    parsed.worktreeSetupCommand.trim().length > 0;
  const enablesAdvisorWatchdog = parsed.advisorWatchdogEnabled === true;
  const hasExecFields =
    hasVerifyCommands ||
    hasCustomPaneCommands ||
    hasPatrols ||
    disablesBlockGitPush ||
    hasWorktreeSetupCommand ||
    enablesAdvisorWatchdog;

  const summary: RepoConfigTrustSummary | null = hasExecFields
    ? {
        hasVerifyCommands,
        hasCustomPaneCommands,
        hasPatrols,
        ...(disablesBlockGitPush ? { disablesBlockGitPush: true } : {}),
        ...(hasWorktreeSetupCommand ? { hasWorktreeSetupCommand: true } : {}),
        ...(enablesAdvisorWatchdog ? { enablesAdvisorWatchdog: true } : {}),
        sourcePath: path,
        verifyCommandCount,
        customPaneCommandCount,
        ...(autoApprovePaneCount ? { autoApprovePaneCount } : {}),
        patrolCount,
      }
    : null;

  return {
    path, revision: digest,
    raw: parsed,
    hasRepoConfig: true,
    hasExecFields,
    summary,
  };
}

export function isRepoWorkspaceConfigGitTracked(repoRoot: string): boolean {
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', '.24hours/workspace.json'], {
      cwd: repoRoot,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Syncs workspace settings to `<repoPath>/.24hours/workspace.json`.
 * Only writes if the file already exists (opt-in) or `force` is true, never
 * overwrites an untrusted `.24hours/workspace.json`, and when `force` is false
 * refuses to silently dirty a Git-tracked `.24hours/workspace.json` (which
 * would self-lock the Merge Gate on main repo modifications).
 */
export function syncRepoWorkspaceConfigToDisk(
  workspace: WorkspaceConfig,
  readAdvisorWatchdogEnabledSource: (workspaceId: string) => unknown,
  expectedRevision: string | undefined,
  onWritten: (digest: string) => void,
  force = false,
): boolean {
  if (!force && workspace.repoConfigTrusted === false) {
    return false;
  }
  const repoRoot = resolve(workspace.repoPath);
  const dirPath = join(repoRoot, '.24hours');
  const filePath = configPath(repoRoot);
  if (!force && (!expectedRevision || expectedRevision === 'missing')) return false;

  if (!force && isRepoWorkspaceConfigGitTracked(repoRoot)) {
    return false;
  }

  const temporary = filePath + '.' + randomUUID() + '.tmp';
  try {
    mkdirSync(dirPath, { recursive: true });
    if (!lstatSync(dirPath).isDirectory()) return false;
    const original = lstatSync(filePath, { throwIfNoEntry: false });
    if (original && (!original.isFile() || !(original.mode & 0o222))) return false;
    if (!original && !force) return false;
    const serializedPatrols: CreatePatrolRequest[] = workspace.patrols.map((p) => {
      const entry: CreatePatrolRequest = {
        name: p.name,
        enabled: p.enabled,
        kind: p.kind,
        intervalSeconds: p.intervalSeconds,
        createTaskOnTrigger: p.createTaskOnTrigger,
        wakePaneOnTrigger: p.wakePaneOnTrigger,
        dedupWindowSeconds: p.dedupWindowSeconds,
      };
      if (p.diffMode === 'new_lines') entry.diffMode = p.diffMode;
      if (p.command !== undefined) entry.command = p.command;
      if (p.url !== undefined) entry.url = p.url;
      if (p.targetPaneId !== undefined) {
        const target = workspace.panes.find(pane => pane.id === p.targetPaneId);
        entry.targetPaneId = target ? paneRef(target) : p.targetPaneId;
      }
      if (p.promptTemplate !== undefined) entry.promptTemplate = p.promptTemplate;
      if (p.timeoutMs !== undefined) entry.timeoutMs = p.timeoutMs;
      return entry;
    });
    const advisorWatchdogEnabledSource = readAdvisorWatchdogEnabledSource(workspace.id);
    const includeAdvisorWatchdogEnabled =
      workspace.advisorWatchdogEnabled === false ||
      advisorWatchdogEnabledSource === 'repo_trust';

    const payload: RepoWorkspaceFile = {
      name: workspace.name,
      defaultBranch: workspace.defaultBranch,
      worktreeBaseDir: workspace.worktreeBaseDir,
      worktreeEnabled: workspace.worktreeEnabled,
      worktreeLinkPaths: sanitizeWorktreeLinkPaths(workspace.worktreeLinkPaths ?? []),
      ...(workspace.worktreeSetupCommand !== undefined
        ? { worktreeSetupCommand: workspace.worktreeSetupCommand }
        : {}),
      shortTmpDirEnabled: workspace.shortTmpDirEnabled ?? true,
      blockGitPush: workspace.blockGitPush ?? true,
      maxReviewRounds: workspace.maxReviewRounds,
      reviewMode: workspace.reviewMode ?? DEFAULT_REVIEW_MODE,
      mergeAuthority: workspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY,
      agentLanguage: workspace.agentLanguage ?? DEFAULT_AGENT_LANGUAGE,
      draftWaitMs: workspace.draftWaitMs,
      stallTimeoutMs: workspace.stallTimeoutMs,
      ...(includeAdvisorWatchdogEnabled
        ? {
            advisorWatchdogEnabled:
              workspace.advisorWatchdogEnabled ?? DEFAULT_ADVISOR_WATCHDOG_ENABLED,
          }
        : {}),
      advisorWatchdogIntervalSeconds:
        workspace.advisorWatchdogIntervalSeconds ?? DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
      advisorWatchdogCooldownSeconds:
        workspace.advisorWatchdogCooldownSeconds ?? DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
      verifyCommands: workspace.verifyCommands,
      autoStartPanes: workspace.autoStartPanes,
      panes: workspace.panes.map(
        ({ id: _id, workspaceId: _wid, sessionId: _sessionId, tab, autoApprove, ...rest }) => {
          const normalizedTab = asTrimmedOptionalString(tab);
          return {
            ...rest,
            ...(autoApprove ? { autoApprove: true } : {}),
            ...(normalizedTab !== undefined ? { tab: normalizedTab } : {}),
          };
        },
      ),
      ...(serializedPatrols.length > 0 ? { patrols: serializedPatrols } : {}),
    };
    const serialized = JSON.stringify(payload, null, 2) + '\n';
    writeFileSync(temporary, serialized, { flag: 'wx', mode: 0o600 });
    if (original) chmodSync(temporary, original.mode & 0o777);
    const current = lstatSync(filePath, { throwIfNoEntry: false });
    if (current?.ino !== original?.ino || current?.mode !== original?.mode) return false;
    if (!force && repoConfigRevision(readFileSync(filePath, 'utf8')) !== expectedRevision) return false;
    renameSync(temporary, filePath);
    onWritten(repoConfigRevision(serialized));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(temporary, { force: true });
  }
}
