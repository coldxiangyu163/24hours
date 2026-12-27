import { resolve } from 'node:path';
import {
  DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
  DEFAULT_ADVISOR_WATCHDOG_ENABLED,
  DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
  DEFAULT_AGENT_LANGUAGE,
  DEFAULT_DRAFT_WAIT_MS,
  DEFAULT_MAX_REVIEW_ROUNDS,
  DEFAULT_MERGE_AUTHORITY,
  DEFAULT_REVIEW_MODE,
  DEFAULT_SQUAD_TEMPLATE,
  DEFAULT_STALL_TIMEOUT_MS,
  getSquadTemplate,
  isAgentLanguage,
  isLocalTaskReadyForMerge,
  isMergeAuthority,
  isPanePromptMode,
  isReviewMode,
  isTaskStatus,
  isValidAdvisorWatchdogCooldownSeconds,
  isValidAdvisorWatchdogIntervalSeconds,
  sanitizeWorktreeLinkPaths,
  type AgentLanguage,
  type CreatePaneRequest,
  type CreateWorkspaceRequest,
  type MergeAuthority,
  type PaneConfig,
  type PanePermissionScope,
  type PanePromptMode,
  type PaneRole,
  type PatrolConfig,
  type ReviewMode,
  type UpdatePaneRequest,
  type UpdateWorkspaceRequest,
  type WorkspaceConfig,
} from '@24hours/shared';
import { DaemonHttpError } from '../../errors.js';
import { newId } from '../../execUtil.js';
import type {
  LightweightTaskSummaryRow,
  StoreContext,
  WorkspaceScalars,
} from '../context.js';
import {
  findMatchingPaneIndex,
  hasPaneExecOrOverrideFields,
  inspectRepoWorkspaceConfig,
  isPaneAutoApproveSource,
  isReplaceableSystemPrompt,
  mergeTrustedRepoPaneFields,
  resolveRepoPatrol,
  type InitialPaneWithSource,
  type PaneAutoApproveSource,
} from '../repoConfig.js';
import {
  asOptionalNumber,
  asOptionalString,
  asTrimmedOptionalString,
  mapPane,
  mapPatrol,
  mapWorkspace,
  nextWorkspaceUpdatedAt,
  parseJson,
  resolveNullableString,
  sanitizeWorktreeSetupCommand,
  toBool,
  type Row,
} from '../rowMappers.js';

// --- Workspaces ---

export function countWorkspaces(ctx: StoreContext): number {
  const row = ctx.stmt('SELECT COUNT(*) AS cnt FROM workspaces').get() as { cnt?: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export function getWorkspaceScalars(ctx: StoreContext, id: string): WorkspaceScalars | undefined {
  const row = ctx.stmt(
    `SELECT id, repo_path, default_branch, worktree_enabled, max_review_rounds, draft_wait_ms, stall_timeout_ms, auto_start_panes
     FROM workspaces WHERE id = ?`,
  ).get(id) as Row | undefined;
  if (!row) return undefined;
  return {
    id: String(row.id),
    repoPath: String(row.repo_path),
    defaultBranch: String(row.default_branch),
    worktreeEnabled: toBool(row.worktree_enabled),
    maxReviewRounds: Number(row.max_review_rounds),
    draftWaitMs: Number(row.draft_wait_ms),
    stallTimeoutMs: Number(row.stall_timeout_ms),
    autoStartPanes: toBool(row.auto_start_panes),
  };
}

export function listAllWorkspaceTaskSummaries(
  ctx: StoreContext,
): Map<string, LightweightTaskSummaryRow[]> {
  const rows = ctx.stmt(
    `SELECT id, workspace_id, seq, title, status, archived,
       CASE WHEN status = 'ready' THEN metadata_json END AS ready_metadata_json
     FROM tasks
     WHERE archived = 0
     ORDER BY updated_at DESC`,
  ).all() as Row[];
  const byWs = new Map<string, LightweightTaskSummaryRow[]>();
  for (const row of rows) {
    const wsId = String(row.workspace_id);
    const statusRaw = String(row.status);
    const status = isTaskStatus(statusRaw) ? statusRaw : 'inbox';
    const archived = toBool(row.archived);
    const item: LightweightTaskSummaryRow = {
      id: String(row.id),
      workspaceId: wsId,
      ...(asOptionalNumber(row.seq) !== undefined ? { seq: asOptionalNumber(row.seq) } : {}),
      title: String(row.title),
      status,
      archived,
      readyForMerge: isLocalTaskReadyForMerge({ status, archived, metadata: parseJson(row.ready_metadata_json, undefined) }),
    };
    let list = byWs.get(wsId);
    if (!list) {
      list = [];
      byWs.set(wsId, list);
    }
    list.push(item);
  }
  return byWs;
}

export function listWorkspaces(ctx: StoreContext): WorkspaceConfig[] {
  const rows = ctx.stmt('SELECT * FROM workspaces ORDER BY created_at DESC').all() as Row[];
  if (rows.length === 0) return [];
  const paneRows = ctx.stmt(
    'SELECT * FROM panes ORDER BY workspace_id ASC, sort_order ASC, created_at ASC',
  ).all() as Row[];
  const patrolRows = ctx.stmt(
    'SELECT * FROM patrols ORDER BY workspace_id ASC, created_at ASC',
  ).all() as Row[];
  const panesByWs = new Map<string, PaneConfig[]>();
  for (const pr of paneRows) {
    const pane = mapPane(pr);
    let list = panesByWs.get(pane.workspaceId);
    if (!list) {
      list = [];
      panesByWs.set(pane.workspaceId, list);
    }
    list.push(pane);
  }
  const patrolsByWs = new Map<string, PatrolConfig[]>();
  for (const pat of patrolRows) {
    const patrol = mapPatrol(pat);
    let list = patrolsByWs.get(patrol.workspaceId);
    if (!list) {
      list = [];
      patrolsByWs.set(patrol.workspaceId, list);
    }
    list.push(patrol);
  }
  return rows.map((row) => {
    const id = String(row.id);
    return mapWorkspace(row, panesByWs.get(id) ?? [], patrolsByWs.get(id) ?? []);
  });
}

export function getWorkspace(ctx: StoreContext, id: string): WorkspaceConfig | undefined {
  const row = ctx.stmt('SELECT * FROM workspaces WHERE id = ?').get(id) as Row | undefined;
  return row ? mapWorkspace(row, listPanes(ctx, id), ctx.listPatrols(id)) : undefined;
}

export function createWorkspace(ctx: StoreContext, req: CreateWorkspaceRequest): WorkspaceConfig {
  const repoPath = resolve(req.repoPath.trim());
  const inspection = inspectRepoWorkspaceConfig(repoPath);
  if (req.repoConfigRevision !== undefined && req.repoConfigRevision !== inspection.revision) {
    throw new Error(inspection.path + ' changed since preview. Inspect the repository again.');
  }
  const repoCfg = inspection.raw;

  const repoConfigTrusted = !inspection.hasExecFields || req.trustRepoConfig === true;
  const untrustedSummary = repoConfigTrusted ? null : inspection.summary;

  const id = newId('ws');
  const now = new Date().toISOString();
  const defaultBranch = req.defaultBranch?.trim() || repoCfg?.defaultBranch || 'main';
  const worktreeBaseDir = req.worktreeBaseDir ?? repoCfg?.worktreeBaseDir;
  const worktreeEnabled = req.worktreeEnabled ?? repoCfg?.worktreeEnabled ?? true;
  const worktreeLinkPaths =
    req.worktreeLinkPaths !== undefined
      ? sanitizeWorktreeLinkPaths(req.worktreeLinkPaths)
      : repoCfg?.worktreeLinkPaths !== undefined
        ? sanitizeWorktreeLinkPaths(repoCfg.worktreeLinkPaths)
        : [];
  const repoWorktreeSetupCommand = sanitizeWorktreeSetupCommand(repoCfg?.worktreeSetupCommand);
  // Never silently adopt worktreeSetupCommand from an untrusted .24hours/workspace.json
  const worktreeSetupCommand =
    req.worktreeSetupCommand !== undefined
      ? sanitizeWorktreeSetupCommand(req.worktreeSetupCommand)
      : repoConfigTrusted
        ? repoWorktreeSetupCommand
        : undefined;
  const worktreeSetupCommandSource: 'default' | 'local' | 'repo_trust' =
    req.worktreeSetupCommand !== undefined
      ? 'local'
      : repoConfigTrusted && repoWorktreeSetupCommand !== undefined
        ? 'repo_trust'
        : 'default';
  const shortTmpDirEnabled =
    req.shortTmpDirEnabled ??
    (typeof repoCfg?.shortTmpDirEnabled === 'boolean' ? repoCfg.shortTmpDirEnabled : undefined) ??
    true;
  // Never silently disable blockGitPush from an untrusted .24hours/workspace.json
  const blockGitPush =
    req.blockGitPush ??
    (repoConfigTrusted && typeof repoCfg?.blockGitPush === 'boolean'
      ? repoCfg.blockGitPush
      : undefined) ??
    true;
  const blockGitPushSource: 'default' | 'local' | 'repo_trust' =
    req.blockGitPush !== undefined
      ? 'local'
      : repoConfigTrusted && repoCfg?.blockGitPush === false
        ? 'repo_trust'
        : 'default';
  const maxReviewRounds =
    req.maxReviewRounds ?? repoCfg?.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
  const draftWaitMs = req.draftWaitMs ?? repoCfg?.draftWaitMs ?? DEFAULT_DRAFT_WAIT_MS;
  const stallTimeoutMs =
    req.stallTimeoutMs ?? repoCfg?.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  // Never silently enable advisorWatchdogEnabled from an untrusted .24hours/workspace.json
  const repoWatchdogEnabled =
    typeof repoCfg?.advisorWatchdogEnabled === 'boolean'
      ? repoCfg.advisorWatchdogEnabled === false
        ? false
        : repoConfigTrusted
          ? true
          : false
      : undefined;
  const advisorWatchdogEnabled =
    req.advisorWatchdogEnabled ?? repoWatchdogEnabled ?? DEFAULT_ADVISOR_WATCHDOG_ENABLED;
  const advisorWatchdogEnabledSource: 'default' | 'local' | 'repo_trust' =
    req.advisorWatchdogEnabled !== undefined
      ? 'local'
      : repoConfigTrusted && repoCfg?.advisorWatchdogEnabled === true
        ? 'repo_trust'
        : 'default';
  const repoWatchdogInterval = isValidAdvisorWatchdogIntervalSeconds(
    repoCfg?.advisorWatchdogIntervalSeconds,
  )
    ? repoCfg!.advisorWatchdogIntervalSeconds
    : undefined;
  const advisorWatchdogIntervalSeconds =
    req.advisorWatchdogIntervalSeconds ??
    repoWatchdogInterval ??
    DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS;
  const repoWatchdogCooldown = isValidAdvisorWatchdogCooldownSeconds(
    repoCfg?.advisorWatchdogCooldownSeconds,
  )
    ? repoCfg!.advisorWatchdogCooldownSeconds
    : undefined;
  const advisorWatchdogCooldownSeconds =
    req.advisorWatchdogCooldownSeconds ??
    repoWatchdogCooldown ??
    DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS;

  // Never silently adopt verifyCommands from an untrusted .24hours/workspace.json
  const verifyCommands =
    req.verifyCommands !== undefined
      ? req.verifyCommands
      : repoConfigTrusted && repoCfg?.verifyCommands
        ? repoCfg.verifyCommands
        : [];

  const selectedTemplate = req.squadTemplateId
    ? (getSquadTemplate(req.squadTemplateId) ?? DEFAULT_SQUAD_TEMPLATE)
    : undefined;
  const repoReviewMode = isReviewMode(repoCfg?.reviewMode) ? repoCfg.reviewMode : undefined;
  const reviewMode: ReviewMode =
    req.reviewMode ??
    selectedTemplate?.defaultReviewMode ??
    repoReviewMode ??
    DEFAULT_REVIEW_MODE;
  // Never silently escalate mergeAuthority from an untrusted .24hours/workspace.json
  const repoMergeAuthority =
    repoConfigTrusted && isMergeAuthority(repoCfg?.mergeAuthority)
      ? repoCfg.mergeAuthority
      : undefined;
  const mergeAuthority: MergeAuthority =
    req.mergeAuthority ?? repoMergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
  const repoAgentLanguage = isAgentLanguage(repoCfg?.agentLanguage)
    ? repoCfg.agentLanguage
    : undefined;
  const agentLanguage: AgentLanguage =
    req.agentLanguage ?? repoAgentLanguage ?? DEFAULT_AGENT_LANGUAGE;
  const projectGuidance = asTrimmedOptionalString(req.projectGuidance);
  const inheritGlobalGuidance = req.inheritGlobalGuidance ?? true;

  const autoStartPanes =
    req.autoStartPanes ?? (repoConfigTrusted ? repoCfg?.autoStartPanes : undefined) ?? false;

  let initialPanes: InitialPaneWithSource[];
  if (req.panes !== undefined) {
    initialPanes =
      req.trustRepoConfig === true && repoCfg?.panes && repoCfg.panes.length > 0
        ? mergeTrustedRepoPaneFields(req.panes, repoCfg.panes)
        : req.panes.map((pane) => ({
            ...pane,
            _autoApproveSource: pane.autoApprove === true ? 'user' : 'default',
          }));
  } else if (selectedTemplate) {
    initialPanes =
      req.trustRepoConfig === true && repoCfg?.panes && repoCfg.panes.length > 0
        ? mergeTrustedRepoPaneFields([...selectedTemplate.panes], repoCfg.panes)
        : selectedTemplate.panes.map((pane) => ({
            ...pane,
            _autoApproveSource: 'default',
          }));
  } else if (repoCfg?.panes && repoCfg.panes.length > 0) {
    initialPanes = repoConfigTrusted
      ? repoCfg.panes.map((pane) => ({
          ...pane,
          _autoApproveSource: pane.autoApprove === true ? 'repo_trust' : 'default',
        }))
      : repoCfg.panes.map(
          ({
            command: _cmd,
            args: _args,
            env: _env,
            systemPrompt: _sp,
            promptMode: _promptMode,
            cwd: _cwd,
            autoApprove: _autoApprove,
            ...safeRest
          }) => ({ ...safeRest, _autoApproveSource: 'default' }),
        );
  } else {
    initialPanes = DEFAULT_SQUAD_TEMPLATE.panes.map((pane) => ({
      ...pane,
      _autoApproveSource: 'default',
    }));
  }

  const created = ctx.runInTransaction(() => {
    ctx.stmt(
        `INSERT INTO workspaces (
          id, name, repo_path, default_branch, worktree_base_dir, worktree_enabled,
          worktree_link_paths_json, worktree_setup_command, worktree_setup_command_source, short_tmp_dir_enabled,
          block_git_push, block_git_push_source, max_review_rounds, review_mode, merge_authority, agent_language,
          project_guidance, inherit_global_guidance, draft_wait_ms,
          stall_timeout_ms, advisor_watchdog_enabled, advisor_watchdog_enabled_source,
          advisor_watchdog_interval_seconds, advisor_watchdog_cooldown_seconds,
          verify_commands_json, auto_start_panes, repo_config_trusted,
          untrusted_repo_config_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        req.name.trim(),
        repoPath,
        defaultBranch,
        worktreeBaseDir ?? null,
        worktreeEnabled ? 1 : 0,
        JSON.stringify(worktreeLinkPaths),
        worktreeSetupCommand ?? null,
        worktreeSetupCommandSource,
        shortTmpDirEnabled ? 1 : 0,
        blockGitPush ? 1 : 0,
        blockGitPushSource,
        maxReviewRounds,
        reviewMode,
        mergeAuthority,
        agentLanguage,
        projectGuidance ?? null,
        inheritGlobalGuidance ? 1 : 0,
        draftWaitMs,
        stallTimeoutMs,
        advisorWatchdogEnabled ? 1 : 0,
        advisorWatchdogEnabledSource,
        advisorWatchdogIntervalSeconds,
        advisorWatchdogCooldownSeconds,
        JSON.stringify(verifyCommands),
        autoStartPanes ? 1 : 0,
        repoConfigTrusted ? 1 : 0,
        untrustedSummary ? JSON.stringify(untrustedSummary) : null,
        now,
        now,
      );

    initialPanes.forEach(({ _autoApproveSource, ...pane }, idx) => {
      insertPaneRow(
        ctx,
        id,
        {
          ...pane,
          order: pane.order ?? idx,
        },
        _autoApproveSource ?? 'default',
      );
    });

    // Never silently install patrols from an untrusted .24hours/workspace.json
    if (repoConfigTrusted && repoCfg?.patrols && repoCfg.patrols.length > 0) {
      const panes = listPanes(ctx, id);
      for (const p of repoCfg.patrols) {
        ctx.insertPatrolRow(id, resolveRepoPatrol(p, panes));
      }
    }

    if (repoCfg) {
      ctx.stmt('INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)')
        .run('repo-config:' + id, inspection.revision, now);
    }
    return getWorkspace(ctx, id)!;
  });

  ctx.syncRepoWorkspaceConfig(created, false);
  return created;
}

/**
 * Explicitly trusts or untrusts executable fields from `<repoPath>/.24hours/workspace.json`.
 * When `trust === true`, marks `repoConfigTrusted: true`, clears `untrustedRepoConfigSummary`,
 * and applies the repo config's verifyCommands, custom pane command/args, and patrols.
 */
export function setWorkspaceRepoConfigTrust(
  ctx: StoreContext,
  workspaceId: string,
  trust: boolean,
  expectedRevision?: string,
): { workspace: WorkspaceConfig; appliedPatrols: PatrolConfig[] } | undefined {
  const existing = getWorkspace(ctx, workspaceId);
  if (!existing) return undefined;

  const inspection = inspectRepoWorkspaceConfig(existing.repoPath);
  // Compare the same read that supplies the values applied below. An HTTP
  // preflight alone leaves a gap between deciding and loading the settings.
  if ((expectedRevision !== undefined && expectedRevision !== inspection.revision) || (trust && inspection.error)) {
    throw new DaemonHttpError(409, 'REPO_CONFIG_CHANGED', 'Check the current repository configuration before applying it.');
  }
  const repoCfg = inspection.raw;
  const now = nextWorkspaceUpdatedAt(existing.updatedAt);
  const appliedPatrols: PatrolConfig[] = [];

  const sourceRow = ctx.stmt(
      'SELECT block_git_push_source, worktree_setup_command_source, advisor_watchdog_enabled_source FROM workspaces WHERE id = ?',
    )
    .get(workspaceId) as Row | undefined;
  const currentBlockGitPushSource: 'default' | 'local' | 'repo_trust' =
    sourceRow?.block_git_push_source === 'local' ||
    sourceRow?.block_git_push_source === 'repo_trust'
      ? sourceRow.block_git_push_source
      : 'default';
  const currentWorktreeSetupCommandSource: 'default' | 'local' | 'repo_trust' =
    sourceRow?.worktree_setup_command_source === 'local' ||
    sourceRow?.worktree_setup_command_source === 'repo_trust'
      ? sourceRow.worktree_setup_command_source
      : 'default';
  const currentAdvisorWatchdogSource: 'default' | 'local' | 'repo_trust' =
    sourceRow?.advisor_watchdog_enabled_source === 'local' ||
    sourceRow?.advisor_watchdog_enabled_source === 'repo_trust'
      ? sourceRow.advisor_watchdog_enabled_source
      : 'default';
  const repoWorktreeSetupCommand = sanitizeWorktreeSetupCommand(repoCfg?.worktreeSetupCommand);

  const updated = ctx.runInTransaction(() => {
    if (trust) {
      let mergedVerifyCommands = [...existing.verifyCommands];
      if (repoCfg?.verifyCommands && repoCfg.verifyCommands.length > 0) {
        const existingIds = new Set(mergedVerifyCommands.map((v) => v.id));
        for (const cmd of repoCfg.verifyCommands) {
          if (!existingIds.has(cmd.id)) {
            mergedVerifyCommands.push(cmd);
            existingIds.add(cmd.id);
          }
        }
      }

      const nextAutoStartPanes = existing.autoStartPanes || repoCfg?.autoStartPanes === true;
      const applyRepoDisable =
        repoCfg?.blockGitPush === false && currentBlockGitPushSource !== 'local';
      const nextBlockGitPush = applyRepoDisable ? false : (existing.blockGitPush ?? true);
      const nextBlockGitPushSource = applyRepoDisable
        ? 'repo_trust'
        : currentBlockGitPushSource;

      const applyRepoSetupCommand =
        repoWorktreeSetupCommand !== undefined && currentWorktreeSetupCommandSource !== 'local';
      const nextWorktreeSetupCommand = applyRepoSetupCommand
        ? repoWorktreeSetupCommand
        : existing.worktreeSetupCommand;
      const nextWorktreeSetupCommandSource = applyRepoSetupCommand
        ? 'repo_trust'
        : currentWorktreeSetupCommandSource;

      let nextAdvisorWatchdogEnabled =
        existing.advisorWatchdogEnabled ?? DEFAULT_ADVISOR_WATCHDOG_ENABLED;
      let nextAdvisorWatchdogSource = currentAdvisorWatchdogSource;
      let nextAdvisorWatchdogIntervalSeconds =
        existing.advisorWatchdogIntervalSeconds ?? DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS;
      let nextAdvisorWatchdogCooldownSeconds =
        existing.advisorWatchdogCooldownSeconds ?? DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS;

      if (currentAdvisorWatchdogSource !== 'local') {
        if (repoCfg?.advisorWatchdogEnabled === true) {
          nextAdvisorWatchdogEnabled = true;
          nextAdvisorWatchdogSource = 'repo_trust';
        } else if (
          repoCfg?.advisorWatchdogEnabled === false ||
          currentAdvisorWatchdogSource === 'repo_trust'
        ) {
          nextAdvisorWatchdogEnabled = false;
          nextAdvisorWatchdogSource = 'default';
        }

        if (isValidAdvisorWatchdogIntervalSeconds(repoCfg?.advisorWatchdogIntervalSeconds)) {
          nextAdvisorWatchdogIntervalSeconds = repoCfg.advisorWatchdogIntervalSeconds;
        }
        if (isValidAdvisorWatchdogCooldownSeconds(repoCfg?.advisorWatchdogCooldownSeconds)) {
          nextAdvisorWatchdogCooldownSeconds = repoCfg.advisorWatchdogCooldownSeconds;
        }
      }

      ctx.stmt(
          `UPDATE workspaces
           SET repo_config_trusted = 1,
               untrusted_repo_config_json = NULL,
               verify_commands_json = ?,
               auto_start_panes = ?,
               block_git_push = ?,
               block_git_push_source = ?,
               worktree_setup_command = ?,
               worktree_setup_command_source = ?,
               advisor_watchdog_enabled = ?,
               advisor_watchdog_enabled_source = ?,
               advisor_watchdog_interval_seconds = ?,
               advisor_watchdog_cooldown_seconds = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          JSON.stringify(mergedVerifyCommands),
          nextAutoStartPanes ? 1 : 0,
          nextBlockGitPush ? 1 : 0,
          nextBlockGitPushSource,
          nextWorktreeSetupCommand ?? null,
          nextWorktreeSetupCommandSource,
          nextAdvisorWatchdogEnabled ? 1 : 0,
          nextAdvisorWatchdogSource,
          nextAdvisorWatchdogIntervalSeconds,
          nextAdvisorWatchdogCooldownSeconds,
          now,
          workspaceId,
        );

      // Apply custom pane command/args/env/systemPrompt/cwd from repo config to matching panes
      if (repoCfg?.panes && repoCfg.panes.length > 0) {
        const existingPanes = listPanes(ctx, workspaceId);
        const usedIndices = new Set<number>();
        for (let i = 0; i < repoCfg.panes.length; i += 1) {
          const rp = repoCfg.panes[i];
          if (!hasPaneExecOrOverrideFields(rp)) continue;

          const matchIdx = findMatchingPaneIndex(existingPanes, rp, i, usedIndices);
          if (matchIdx === -1) continue;
          usedIndices.add(matchIdx);
          const match = existingPanes[matchIdx];

          const rpCommand =
            typeof rp.command === 'string' && rp.command.trim().length > 0
              ? rp.command.trim()
              : null;
          const rpArgs =
            Array.isArray(rp.args) && rp.args.length > 0 ? JSON.stringify(rp.args) : null;
          const rpEnv =
            typeof rp.env === 'object' &&
            rp.env !== null &&
            !Array.isArray(rp.env) &&
            Object.keys(rp.env).length > 0
              ? JSON.stringify(rp.env)
              : null;
          const rpSystemPrompt =
            typeof rp.systemPrompt === 'string' && rp.systemPrompt.trim().length > 0
              ? rp.systemPrompt
              : null;
          const rpCwd =
            typeof rp.cwd === 'string' && rp.cwd.trim().length > 0 ? rp.cwd.trim() : null;

          const nextSystemPrompt =
            rpSystemPrompt !== null && isReplaceableSystemPrompt(match.systemPrompt)
              ? rpSystemPrompt
              : (match.systemPrompt ?? null);
          const nextPromptMode: PanePromptMode =
            nextSystemPrompt === null
              ? 'inherit'
              : rpSystemPrompt !== null && isReplaceableSystemPrompt(match.systemPrompt)
                ? rp.promptMode === 'append'
                  ? 'append'
                  : 'replace'
                : match.promptMode ?? 'replace';
          const paneSourceRow = ctx.stmt(
            'SELECT auto_approve_source FROM panes WHERE workspace_id = ? AND id = ?',
          ).get(workspaceId, match.id) as { auto_approve_source?: unknown } | undefined;
          const currentAutoApproveSource: PaneAutoApproveSource = isPaneAutoApproveSource(
            paneSourceRow?.auto_approve_source,
          )
            ? paneSourceRow.auto_approve_source
            : 'default';
          let nextAutoApprove = match.autoApprove === true ? 1 : 0;
          let nextAutoApproveSource: PaneAutoApproveSource = currentAutoApproveSource;
          if (match.permissionScope === 'read-only') {
            nextAutoApprove = 0;
            nextAutoApproveSource = 'default';
          } else if (rp.autoApprove === true && currentAutoApproveSource !== 'user') {
            nextAutoApprove = 1;
            nextAutoApproveSource = 'repo_trust';
          }

          ctx.stmt(
              `UPDATE panes
               SET command = COALESCE(command, ?),
                   args_json = COALESCE(args_json, ?),
                   env_json = COALESCE(env_json, ?),
                   system_prompt = ?,
                   prompt_mode = ?,
                   cwd = COALESCE(cwd, ?),
                   auto_approve = ?,
                   auto_approve_source = ?,
                   updated_at = ?
               WHERE workspace_id = ? AND id = ?`,
            )
            .run(
              rpCommand,
              rpArgs,
              rpEnv,
              nextSystemPrompt,
              nextPromptMode,
              rpCwd,
              nextAutoApprove,
              nextAutoApproveSource,
              now,
              workspaceId,
              match.id,
            );
        }
      }

      // Apply repo patrols that are not already registered by name
      if (repoCfg?.patrols && repoCfg.patrols.length > 0) {
        const existingNames = new Set(existing.patrols.map((p) => p.name));
        for (const rp of repoCfg.patrols) {
          if (!existingNames.has(rp.name.trim())) {
            const inserted = ctx.insertPatrolRow(workspaceId, resolveRepoPatrol(rp, existing.panes));
            appliedPatrols.push(inserted);
            existingNames.add(inserted.name);
          }
        }
      }
    } else {
      const shouldRevertToProtected =
        currentBlockGitPushSource === 'repo_trust' ||
        (currentBlockGitPushSource === 'default' &&
          existing.repoConfigTrusted === true &&
          existing.blockGitPush === false &&
          repoCfg?.blockGitPush === false);
      const nextBlockGitPush = shouldRevertToProtected ? true : (existing.blockGitPush ?? true);
      const nextBlockGitPushSource = shouldRevertToProtected ? 'default' : currentBlockGitPushSource;

      const revertRepoSetupCommand = currentWorktreeSetupCommandSource === 'repo_trust';
      const nextWorktreeSetupCommand = revertRepoSetupCommand
        ? undefined
        : existing.worktreeSetupCommand;
      const nextWorktreeSetupCommandSource = revertRepoSetupCommand
        ? 'default'
        : currentWorktreeSetupCommandSource;

      const revertRepoAdvisorWatchdog = currentAdvisorWatchdogSource === 'repo_trust';
      const nextAdvisorWatchdogEnabled = revertRepoAdvisorWatchdog
        ? false
        : (existing.advisorWatchdogEnabled ?? DEFAULT_ADVISOR_WATCHDOG_ENABLED);
      const nextAdvisorWatchdogSource = revertRepoAdvisorWatchdog
        ? 'default'
        : currentAdvisorWatchdogSource;

      ctx.stmt(
          `UPDATE workspaces
           SET repo_config_trusted = 0,
               untrusted_repo_config_json = ?,
               block_git_push = ?,
               block_git_push_source = ?,
               worktree_setup_command = ?,
               worktree_setup_command_source = ?,
               advisor_watchdog_enabled = ?,
               advisor_watchdog_enabled_source = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          inspection.summary ? JSON.stringify(inspection.summary) : null,
          nextBlockGitPush ? 1 : 0,
          nextBlockGitPushSource,
          nextWorktreeSetupCommand ?? null,
          nextWorktreeSetupCommandSource,
          nextAdvisorWatchdogEnabled ? 1 : 0,
          nextAdvisorWatchdogSource,
          now,
          workspaceId,
        );

      // Revoking repo trust rolls back any pane auto_approve adopted from `.24hours/workspace.json`
      // while preserving panes explicitly enabled by the user (`auto_approve_source = 'user'`).
      ctx.stmt(
        `UPDATE panes
         SET auto_approve = 0,
             auto_approve_source = 'default',
             updated_at = ?
         WHERE workspace_id = ?
           AND auto_approve_source = 'repo_trust'`,
      ).run(now, workspaceId);
    }

    return getWorkspace(ctx, workspaceId)!;
  });

  return { workspace: updated, appliedPatrols };
}

export function updateWorkspace(
  ctx: StoreContext,
  id: string,
  req: UpdateWorkspaceRequest,
): WorkspaceConfig | undefined {
  const existing = getWorkspace(ctx, id);
  if (!existing) return undefined;

  const now = nextWorkspaceUpdatedAt(existing.updatedAt);
  const name = req.name !== undefined ? req.name.trim() : existing.name;
  const defaultBranch =
    req.defaultBranch !== undefined ? req.defaultBranch.trim() : existing.defaultBranch;
  const worktreeBaseDir = resolveNullableString(req.worktreeBaseDir, existing.worktreeBaseDir, {
    trim: true,
  });
  const worktreeEnabled = req.worktreeEnabled ?? existing.worktreeEnabled;
  const worktreeLinkPaths =
    req.worktreeLinkPaths !== undefined
      ? sanitizeWorktreeLinkPaths(req.worktreeLinkPaths)
      : (existing.worktreeLinkPaths ?? []);
  const existingWorktreeSetupCommand = existing.worktreeSetupCommand;
  const worktreeSetupCommand = sanitizeWorktreeSetupCommand(
    resolveNullableString(req.worktreeSetupCommand, existingWorktreeSetupCommand, { trim: true }),
  );
  const hasExplicitWorktreeSetupCommand = req.worktreeSetupCommand !== undefined;
  const worktreeSetupCommandChanged =
    hasExplicitWorktreeSetupCommand && worktreeSetupCommand !== existingWorktreeSetupCommand;
  const shortTmpDirEnabled = req.shortTmpDirEnabled ?? existing.shortTmpDirEnabled ?? true;
  const existingBlockGitPush = existing.blockGitPush ?? true;
  const blockGitPush = req.blockGitPush ?? existingBlockGitPush;
  const hasExplicitBlockGitPush = req.blockGitPush !== undefined;
  const blockGitPushChanged = hasExplicitBlockGitPush && blockGitPush !== existingBlockGitPush;
  const maxReviewRounds = req.maxReviewRounds ?? existing.maxReviewRounds;
  const reviewMode = req.reviewMode ?? existing.reviewMode ?? DEFAULT_REVIEW_MODE;
  const mergeAuthority = req.mergeAuthority ?? existing.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
  const agentLanguage = req.agentLanguage ?? existing.agentLanguage ?? DEFAULT_AGENT_LANGUAGE;
  const projectGuidance =
    req.projectGuidance !== undefined
      ? asTrimmedOptionalString(req.projectGuidance)
      : existing.projectGuidance;
  const inheritGlobalGuidance =
    req.inheritGlobalGuidance ?? existing.inheritGlobalGuidance ?? true;
  const draftWaitMs = req.draftWaitMs ?? existing.draftWaitMs;
  const stallTimeoutMs = req.stallTimeoutMs ?? existing.stallTimeoutMs;
  const existingAdvisorWatchdogEnabled =
    existing.advisorWatchdogEnabled ?? DEFAULT_ADVISOR_WATCHDOG_ENABLED;
  const advisorWatchdogEnabled =
    req.advisorWatchdogEnabled ?? existingAdvisorWatchdogEnabled;
  const hasExplicitAdvisorWatchdogEnabled = req.advisorWatchdogEnabled !== undefined;
  const advisorWatchdogEnabledChanged =
    hasExplicitAdvisorWatchdogEnabled &&
    advisorWatchdogEnabled !== existingAdvisorWatchdogEnabled;
  const advisorWatchdogIntervalSeconds =
    req.advisorWatchdogIntervalSeconds ??
    existing.advisorWatchdogIntervalSeconds ??
    DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS;
  const advisorWatchdogCooldownSeconds =
    req.advisorWatchdogCooldownSeconds ??
    existing.advisorWatchdogCooldownSeconds ??
    DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS;
  const verifyCommands = req.verifyCommands ?? existing.verifyCommands;
  const autoStartPanes = req.autoStartPanes ?? existing.autoStartPanes;

  ctx.stmt(
      `UPDATE workspaces SET
        name = ?, default_branch = ?, worktree_base_dir = ?, worktree_enabled = ?,
        worktree_link_paths_json = ?,
        worktree_setup_command = ?,
        worktree_setup_command_source = CASE
          WHEN ? = 1 AND (? = 1 OR worktree_setup_command_source != 'repo_trust') THEN 'local'
          ELSE worktree_setup_command_source
        END,
        short_tmp_dir_enabled = ?,
        block_git_push = ?,
        block_git_push_source = CASE
          WHEN ? = 1 AND (? = 1 OR block_git_push_source != 'repo_trust') THEN 'local'
          ELSE block_git_push_source
        END,
        max_review_rounds = ?, review_mode = ?, merge_authority = ?, agent_language = ?,
        project_guidance = ?, inherit_global_guidance = ?,
        draft_wait_ms = ?, stall_timeout_ms = ?,
        advisor_watchdog_enabled = ?,
        advisor_watchdog_enabled_source = CASE
          WHEN ? = 1 AND (? = 1 OR advisor_watchdog_enabled_source != 'repo_trust') THEN 'local'
          ELSE advisor_watchdog_enabled_source
        END,
        advisor_watchdog_interval_seconds = ?,
        advisor_watchdog_cooldown_seconds = ?,
        verify_commands_json = ?, auto_start_panes = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      name,
      defaultBranch,
      worktreeBaseDir ?? null,
      worktreeEnabled ? 1 : 0,
      JSON.stringify(worktreeLinkPaths),
      worktreeSetupCommand ?? null,
      hasExplicitWorktreeSetupCommand ? 1 : 0,
      worktreeSetupCommandChanged ? 1 : 0,
      shortTmpDirEnabled ? 1 : 0,
      blockGitPush ? 1 : 0,
      hasExplicitBlockGitPush ? 1 : 0,
      blockGitPushChanged ? 1 : 0,
      maxReviewRounds,
      reviewMode,
      mergeAuthority,
      agentLanguage,
      projectGuidance ?? null,
      inheritGlobalGuidance ? 1 : 0,
      draftWaitMs,
      stallTimeoutMs,
      advisorWatchdogEnabled ? 1 : 0,
      hasExplicitAdvisorWatchdogEnabled ? 1 : 0,
      advisorWatchdogEnabledChanged ? 1 : 0,
      advisorWatchdogIntervalSeconds,
      advisorWatchdogCooldownSeconds,
      JSON.stringify(verifyCommands),
      autoStartPanes ? 1 : 0,
      now,
      id,
    );

  const updated = getWorkspace(ctx, id);
  if (!updated) return undefined;
  ctx.syncRepoWorkspaceConfig(updated, false);
  return updated;
}

export function deleteWorkspace(ctx: StoreContext, id: string): boolean {
  const paneRows = ctx.stmt('SELECT id FROM panes WHERE workspace_id = ?').all(id) as Array<{
    id?: unknown;
  }>;
  const res = ctx.stmt('DELETE FROM workspaces WHERE id = ?').run(id);
  const deleted = Number(res.changes ?? 0) > 0;
  if (deleted) {
    ctx.stmt('DELETE FROM meta WHERE key = ?').run('repo-config:' + id);
    for (const row of paneRows) {
      if (typeof row.id === 'string' && row.id.length > 0) {
        ctx.panesWithPermissionAlerts.delete(row.id);
      }
    }
  }
  return deleted;
}

// --- Panes ---

export function insertPaneRow(
  ctx: StoreContext,
  workspaceId: string,
  req: CreatePaneRequest,
  autoApproveSourceOverride?: PaneAutoApproveSource,
): PaneConfig {
  const id = newId('pane');
  const now = new Date().toISOString();
  const existingCountRow = ctx.stmt('SELECT COUNT(*) as cnt FROM panes WHERE workspace_id = ?')
    .get(workspaceId) as Row | undefined;
  const defaultOrder = Number(existingCountRow?.cnt ?? 0);
  const tab = asTrimmedOptionalString(req.tab);
  const permissionScope: PanePermissionScope =
    req.permissionScope ??
    (req.role === 'review' || req.role === 'advisor' ? 'read-only' : 'workspace-write');
  const autoApprove = permissionScope === 'read-only' ? false : req.autoApprove === true;
  const autoApproveSource: PaneAutoApproveSource =
    permissionScope === 'read-only'
      ? 'default'
      : autoApproveSourceOverride ?? (autoApprove ? 'user' : 'default');
  const rawSystemPrompt = req.systemPrompt;
  const hasRawSystemPrompt =
    typeof rawSystemPrompt === 'string' && rawSystemPrompt.trim().length > 0;
  let promptMode: PanePromptMode = isPanePromptMode(req.promptMode)
    ? req.promptMode
    : hasRawSystemPrompt
      ? 'replace'
      : 'inherit';
  let systemPrompt = typeof rawSystemPrompt === 'string' ? rawSystemPrompt : undefined;
  if (promptMode === 'inherit') {
    if (req.promptMode === 'inherit') systemPrompt = undefined;
  } else if (!hasRawSystemPrompt) {
    promptMode = 'inherit';
    systemPrompt = undefined;
  }

  ctx.stmt(
      `INSERT INTO panes (
        id, workspace_id, name, role, adapter_id, command, args_json, model, cwd,
        env_json, system_prompt, prompt_mode, tab, permission_scope, auto_approve, auto_approve_source, auto_restart, persistent, sort_order,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      workspaceId,
      req.name.trim(),
      req.role,
      req.adapterId,
      req.command ?? null,
      req.args ? JSON.stringify(req.args) : null,
      req.model ?? null,
      req.cwd ?? null,
      req.env ? JSON.stringify(req.env) : null,
      systemPrompt ?? null,
      promptMode,
      tab ?? null,
      permissionScope,
      autoApprove ? 1 : 0,
      autoApproveSource,
      (req.autoRestart ?? true) ? 1 : 0,
      (req.persistent ?? true) ? 1 : 0,
      req.order ?? defaultOrder,
      now,
      now,
    );

  return getPane(ctx, id)!;
}

export function listPanes(ctx: StoreContext, workspaceId: string): PaneConfig[] {
  const rows = ctx.stmt('SELECT * FROM panes WHERE workspace_id = ? ORDER BY sort_order ASC, created_at ASC')
    .all(workspaceId) as Row[];
  return rows.map((row) => mapPane(row));
}

export function getPane(ctx: StoreContext, paneId: string): PaneConfig | undefined {
  const row = ctx.stmt('SELECT * FROM panes WHERE id = ?').get(paneId) as Row | undefined;
  return row ? mapPane(row) : undefined;
}

export function getPaneInWorkspace(
  ctx: StoreContext,
  workspaceId: string,
  paneId: string,
): PaneConfig | undefined {
  const row = ctx.stmt('SELECT * FROM panes WHERE workspace_id = ? AND id = ?')
    .get(workspaceId, paneId) as Row | undefined;
  return row ? mapPane(row) : undefined;
}

export function findPaneByRole(
  ctx: StoreContext,
  workspaceId: string,
  role: PaneRole,
): PaneConfig | undefined {
  const row = ctx.stmt(
      'SELECT * FROM panes WHERE workspace_id = ? AND role = ? ORDER BY sort_order ASC LIMIT 1',
    )
    .get(workspaceId, role) as Row | undefined;
  return row ? mapPane(row) : undefined;
}

export function createPane(
  ctx: StoreContext,
  workspaceId: string,
  req: CreatePaneRequest,
): PaneConfig | undefined {
  const ws = getWorkspace(ctx, workspaceId);
  if (!ws) return undefined;
  const pane = ctx.writeWorkspaceChild(workspaceId, () => insertPaneRow(ctx, workspaceId, req));
  return pane;
}

export function updatePane(
  ctx: StoreContext,
  workspaceId: string,
  paneId: string,
  req: UpdatePaneRequest,
): PaneConfig | undefined {
  const existing = getPaneInWorkspace(ctx, workspaceId, paneId);
  if (!existing) return undefined;

  const now = new Date().toISOString();
  const name = req.name !== undefined ? req.name.trim() : existing.name;
  const role = req.role ?? existing.role;
  const adapterId = req.adapterId ?? existing.adapterId;
  const command = resolveNullableString(req.command, existing.command, { trim: true });
  const args = req.args === undefined ? existing.args : (req.args ?? undefined);
  const model = resolveNullableString(req.model, existing.model, { trim: true });
  const cwd = resolveNullableString(req.cwd, existing.cwd, { trim: true });
  const env = req.env === undefined ? existing.env : (req.env ?? undefined);
  const existingPromptMode: PanePromptMode = isPanePromptMode(existing.promptMode)
    ? existing.promptMode
    : existing.systemPrompt && existing.systemPrompt.trim().length > 0
      ? 'replace'
      : 'inherit';
  let promptMode: PanePromptMode;
  let systemPrompt: string | undefined;
  if (req.promptMode !== undefined) {
    promptMode = req.promptMode;
    if (promptMode === 'inherit') {
      systemPrompt = undefined;
    } else {
      const candidate =
        req.systemPrompt === undefined
          ? existing.systemPrompt
          : resolveNullableString(req.systemPrompt, existing.systemPrompt);
      if (candidate && candidate.trim().length > 0) {
        systemPrompt = candidate;
      } else {
        promptMode = 'inherit';
        systemPrompt = undefined;
      }
    }
  } else if (req.systemPrompt !== undefined) {
    const candidate = resolveNullableString(req.systemPrompt, existing.systemPrompt);
    if (candidate && candidate.trim().length > 0) {
      promptMode = 'replace';
      systemPrompt = candidate;
    } else {
      promptMode = 'inherit';
      systemPrompt = candidate;
    }
  } else {
    promptMode = existingPromptMode;
    systemPrompt = existing.systemPrompt;
    if (promptMode !== 'inherit' && !systemPrompt?.trim()) {
      promptMode = 'inherit';
      systemPrompt = undefined;
    }
  }
  const tab = resolveNullableString(req.tab, existing.tab, { trim: true });
  const permissionScope = req.permissionScope ?? existing.permissionScope;
  if (req.autoApprove === true && permissionScope === 'read-only') {
    throw new DaemonHttpError(
      400,
      'VALIDATION_ERROR',
      'autoApprove cannot be enabled when permissionScope is "read-only".',
    );
  }
  const existingSourceRow = ctx.stmt(
    'SELECT auto_approve_source FROM panes WHERE workspace_id = ? AND id = ?',
  ).get(workspaceId, paneId) as { auto_approve_source?: unknown } | undefined;
  const existingAutoApproveSource: PaneAutoApproveSource = isPaneAutoApproveSource(
    existingSourceRow?.auto_approve_source,
  )
    ? existingSourceRow.auto_approve_source
    : 'default';
  const autoApprove =
    permissionScope === 'read-only'
      ? false
      : req.autoApprove !== undefined
        ? req.autoApprove === true
        : existing.autoApprove === true;
  const autoApproveChanged =
    req.autoApprove !== undefined &&
    (req.autoApprove === true) !== (existing.autoApprove === true);
  const autoApproveSource: PaneAutoApproveSource =
    permissionScope === 'read-only'
      ? 'default'
      : autoApproveChanged
        ? 'user'
        : existingAutoApproveSource;
  const autoRestart = req.autoRestart ?? existing.autoRestart;
  const persistent = req.persistent ?? existing.persistent;
  const order = req.order ?? existing.order;
  const adapterChanged = adapterId !== existing.adapterId;

  const update = ctx.stmt(
    `UPDATE panes SET
      name = ?, role = ?, adapter_id = ?, command = ?, args_json = ?, model = ?, cwd = ?,
      env_json = ?, system_prompt = ?, prompt_mode = ?, tab = ?, permission_scope = ?, auto_approve = ?, auto_approve_source = ?, auto_restart = ?,
      persistent = ?, session_id = ?, sort_order = ?, updated_at = ?
     WHERE workspace_id = ? AND id = ?`,
  );
  ctx.writeWorkspaceChild(workspaceId, () => Number(update.run(
    name,
    role,
    adapterId,
    command ?? null,
    args ? JSON.stringify(args) : null,
    model ?? null,
    cwd ?? null,
    env ? JSON.stringify(env) : null,
    systemPrompt ?? null,
    promptMode,
    tab ?? null,
    permissionScope,
    autoApprove ? 1 : 0,
    autoApproveSource,
    autoRestart ? 1 : 0,
    persistent ? 1 : 0,
    adapterChanged ? null : (existing.sessionId ?? null),
    order,
    now,
    workspaceId,
    paneId,
  ).changes) > 0);

  const updated = getPane(ctx, paneId)!;
  return updated;
}

/**
 * Persists (or clears) a pane's local CLI session/conversation ID in SQLite without
 * rewriting `.24hours/workspace.json` (session IDs are strictly machine-local runtime state).
 */
export function setPaneSessionId(
  ctx: StoreContext,
  paneId: string,
  sessionId: string | null,
): PaneConfig | undefined {
  const existing = getPane(ctx, paneId);
  if (!existing) return undefined;
  const normalized = sessionId ? asTrimmedOptionalString(sessionId) ?? null : null;
  if ((existing.sessionId ?? null) === normalized) {
    return existing;
  }
  const now = new Date().toISOString();
  ctx.stmt('UPDATE panes SET session_id = ?, updated_at = ? WHERE id = ?')
    .run(normalized, now, paneId);
  return getPane(ctx, paneId);
}

export function getPaneDimensions(
  ctx: StoreContext,
  paneId: string,
): { cols: number; rows: number } | undefined {
  const row = ctx.stmt('SELECT last_cols, last_rows FROM panes WHERE id = ?')
    .get(paneId) as { last_cols: number | null; last_rows: number | null } | undefined;
  if (row && row.last_cols !== null && row.last_rows !== null) {
    return { cols: row.last_cols, rows: row.last_rows };
  }
}

export function setPaneDimensions(
  ctx: StoreContext,
  paneId: string,
  cols: number,
  rows: number,
): void {
  ctx.stmt('UPDATE panes SET last_cols = ?, last_rows = ? WHERE id = ?').run(cols, rows, paneId);
}

export function deletePane(ctx: StoreContext, workspaceId: string, paneId: string): boolean {
  const remove = ctx.stmt('DELETE FROM panes WHERE workspace_id = ? AND id = ?');
  const deleted = ctx.writeWorkspaceChild(workspaceId, () => Number(remove.run(workspaceId, paneId).changes) > 0);
  if (deleted) {
    ctx.prunePanePermissionTrackingIfClear(workspaceId, paneId);
  }
  return deleted;
}
