#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ALERT_KINDS,
  API_ROUTES,
  APP_VERSION,
  HANDOFF_KINDS,
  HOOK_ENV_VARS,
  KANBAN_COLUMNS,
  MERGE_STRATEGIES,
  PANE_BUFFER_READ_MODES,
  PATROL_KINDS,
  PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE,
  TASK_PRIORITIES,
  WEBHOOK_TEMPLATES,
  isAlertKind,
  isGitSha,
  isHandoffKind,
  isMergeStrategy,
  isPaneBufferReadMode,
  isTaskPriority,
  isTaskStatus,
  isValidGitBranchRefName,
  isValidGitRemoteName,
  isWebhookTemplate,
  normalizeCustomMergeCommitMessage,
  stripAnsi,
  validateDigestSinceHours,
  type AlertKind,
  type AlertResponse,
  type CreateHandoffRequest,
  type CreateHandoffResponse,
  type CreatePatrolRequest,
  type CreateTaskRequest,
  type CreateWebhookRequest,
  type CreateWorkspaceRequest,
  type DaemonHealth,
  type DeleteResponse,
  type ExportPrResponse,
  type ExportTaskPrRequest,
  type GetAdaptersResponse,
  type HandoffEvent,
  type HandoffKind,
  type HookEventPayload,
  type HookEventResponse,
  type ListAlertsResponse,
  type ListPatrolsResponse,
  type ListTasksResponse,
  type ListWebhooksResponse,
  type ListWorkspacesResponse,
  type MergeTaskRequest,
  type PaneBufferReadMode,
  type PaneBufferResponse,
  type PaneRuntimeResponse,
  type PaneRuntimeState,
  type PatrolConfig,
  type PatrolKind,
  type PatrolResponse,
  type PatrolRunResponse,
  type PrPreviewResponse,
  type RecordReviewRequest,
  type RecordReviewResponse,
  type SendPaneMessageRequest,
  type SendPaneMessageResponse,
  type SendWorkspaceDigestResponse,
  type TaskAttachment,
  type TaskDetailResponse,
  type TaskDiffResponse,
  type TaskResponse,
  type TestWebhookResponse,
  type UpdatePatrolRequest,
  type UpdateTaskRequest,
  type UpdateWebhookRequest,
  type UpdateWorkspaceRequest,
  type VerifyTaskResponse,
  type WebhookResponse,
  type WebhookTarget,
  type WorkspaceDigestResponse,
  type WorkspaceResponse,
} from '@24hours/shared';
import {
  CliUsageError,
  getBoolOption,
  getPositiveIntOption,
  getStringListOption,
  getStringOption,
  parseCliArgs,
  type ParsedArgs,
} from './args.js';
import {
  DaemonApiError,
  DaemonClient,
  matchWorkspaceByCwd,
  resolveAuthToken,
  resolveDaemonUrl,
  resolveHookToken,
  resolvePaneId,
  resolvePaneTarget,
  resolveWorkspaceRef,
  type FetchLike,
} from './client.js';
import {
  formatAdapters,
  formatAlertsList,
  formatCliBinInstallResult,
  formatHandoffSummary,
  formatHealth,
  formatHumanReviewEscalation,
  formatMergePreview,
  formatMergeResult,
  formatPaneStatus,
  formatPatrolRun,
  formatPatrolsList,
  formatPrExportResult,
  formatPrPreview,
  formatReviewResult,
  formatSkillInstallResult,
  formatTaskDetail,
  formatTaskDiff,
  formatTaskRef,
  formatTasksList,
  formatVerifyResult,
  formatWebhooksList,
  formatWebhookTestResult,
  formatWorkspaceDetail,
  formatWorkspaces,
  getHandoffDeliveryError,
  toCompactTask,
  type CompactTaskSummary,
  type EnrichedAdapter,
} from './format.js';
import {
  AGENT_SKILL_ROOT_CATALOG,
  DEFAULT_AGENT_SKILL_ROOTS,
  InstallConflictError,
  InstallSourceUnavailableError,
  buildWindowsAddToPathCommand,
  collectInstallConflicts,
  ensureCliShim,
  executeCliAndSkillsInstall,
  inspectCliAndSkillsStatus,
  inspectCliBinStatus,
  inspectSkillTargetsStatus,
  installCliBin,
  installSkill,
  isManagedCliShimContent,
  isPackagedOrEphemeralPath,
  readSkillMarkdown,
  resolveSkillDir,
  resolveSkillFilePath,
  syncDurableCliRuntime,
} from './install.js';

export { parseCliArgs, CliUsageError } from './args.js';
export { toCompactTask, type CompactTaskSummary } from './format.js';
export {
  DaemonApiError,
  DaemonClient,
  matchWorkspaceByCwd,
  resolveAuthToken,
  resolveDaemonUrl,
  resolveHookToken,
  resolvePaneId,
  resolvePaneTarget,
  resolveWorkspaceRef,
} from './client.js';
export {
  AGENT_SKILL_ROOT_CATALOG,
  DEFAULT_AGENT_SKILL_ROOTS,
  InstallConflictError,
  InstallSourceUnavailableError,
  buildWindowsAddToPathCommand,
  collectInstallConflicts,
  ensureCliShim,
  executeCliAndSkillsInstall,
  inspectCliAndSkillsStatus,
  inspectCliBinStatus,
  inspectSkillTargetsStatus,
  installCliBin,
  installSkill,
  isManagedCliShimContent,
  isPackagedOrEphemeralPath,
  readSkillMarkdown,
  resolveSkillDir,
  resolveSkillFilePath,
  syncDurableCliRuntime,
} from './install.js';

export interface CliRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  fetchImpl?: FetchLike;
}

export function getDaemonUrl(env: NodeJS.ProcessEnv = process.env): string {
  return resolveDaemonUrl(undefined, env);
}

export function buildHelpText(baseUrl: string): string {
  return [
    `24h CLI v${APP_VERSION} — Pane-native multi-agent control CLI (daemon: ${baseUrl})`,
    '',
    'Global Options:',
    '  --url <url>                Override daemon URL (env: TWENTYFOUR_API_URL / TWENTYFOUR_DAEMON_URL)',
    '  --workspace, -w <id|name>  Target workspace ID or name (env: TWENTYFOUR_WORKSPACE_ID; auto-detected from cwd)',
    '  --token <token>            Bearer auth token for remote daemon (env: TWENTYFOUR_AUTH_TOKEN)',
    '  --json                     Output raw JSON',
    '  --skill                    Print the canonical 24hours SKILL.md and exit 0 (offline)',
    '  -h, --help                 Show this help',
    '  -v, --version              Print version',
    '',
    'Commands:',
    '  24h health',
    '      Check daemon health, uptime, SQLite/PTY status.',
    '  24h adapters',
    '      List detected local Agent CLIs and squad templates.',
    '  24h workspaces [list | show [id-or-name] | create <name> <repoPath> | rename <id-or-name> <newName...> | delete <id-or-name> --yes]',
    '      List workspaces with live activity, show details, create (--branch, --template, --no-worktree, --auto-start), rename, or delete.',
    '  24h status',
    '      Show live status of all panes in the workspace.',
    '  24h panes [list | start <pane|all> | stop <pane|all> | restart <pane|all> | interrupt <pane>]',
    '      Inspect or control interactive PTY panes in the workspace.',
    '  24h read <role-or-pane-id> [--lines 80] [--mode unwrapped|recent|visible|raw] [--ansi]',
    '      Read clean mirror-rendered output from another pane (default: unwrapped; or recent|visible|raw; --ansi/--raw for raw ANSI stream).',
    '  24h send <role-or-pane-id> <message...> [--task <id|#N>] [--attach <path>] [--if-idle] [--force] [--no-submit] [--queue]',
    '      Send text/attachments to another pane (respects Draft Shield and waiting_input/blocked guard unless --force; --queue queues if stopped).',
    '  24h handoff <to-role-or-pane-id> <message...> [--task <id|#N>] [--kind <kind>] [--attach <path>] [--if-idle] [--force] [--queue]',
    '      Send a tracked handoff (auto-resolves active task; blocks waiting_input/blocked targets unless --force; enforces review-round cap).',
    '  24h escalate <reason...> [--task <id|#N>] [--if-idle] [--force] [--queue]',
    '      Escalate to the workspace Advisor pane, or flag for human review if no Advisor pane is configured.',
    '  24h tasks [list | show <id|#N> | create <title> | update <id|#N> | move <id|#N> <status> | archive <id|#N> | conclude <id|#N> <summary...> | diff <id|#N> | verify <id|#N> | review <id|#N> <decision> <summary...> | merge-preview <id|#N> | merge <id|#N> --sha <sha> | pr-preview <id|#N> | pr <id|#N> --confirm-push]',
    '      Manage 5-state Kanban tasks (inbox | active | review | ready | done).',
    '      list:          [--status <col>] [--all|--archived] [--limit <n>] [--compact]',
    '      create:        --desc <text> --priority <low|medium|high|urgent> --status <col> --conclusion <text> --label <l> --attach <path> --assign <pane>',
    '      update:        --title <text> --desc <text> --priority <p> --status <col> --conclusion <text> --label <l> --attach <path> --assign <pane>',
    '      archive:       [--unarchive] archive or restore a task',
    '      conclude:      set a concise 1-line conclusion surfaced on Kanban cards & handoffs',
    '      diff:          [--file <path>] [--max-lines <n>] inspect bounded unified diff',
    '      review:        <decision> is approved | changes_requested | escalated (--reviewer <id> --sha <sha>)',
    '      merge-preview: inspect branch, HEAD SHA, ahead/behind, conflicts, and mergeAuthority',
    '      merge:         --sha <sha> [--strategy merge|squash|ff-only] [--cleanup] [--message <msg>]',
    '      pr-preview:    inspect GitHub CLI readiness, remotes, HEAD SHA, and auto-generated PR summary (read-only)',
    '      pr / export-pr: [--remote origin] [--base main] [--draft] [--title <t>] [--body <b>] [--sha <sha>] --confirm-push (EXTERNAL HUMAN TERMINAL ONLY; forbidden in any managed pane)',
    '  24h tasks delete <id|#N> --yes [--workspace <id|name>] [--json]',
    '      Permanently delete the task record. Pass --yes to confirm.',
    "      24h tasks delete '#12' --yes",
    '      24h tasks delete task-123 --yes --workspace my-repo --json',
    '  24h patrols [list | create <name> --kind <k> [--pane <p>] [--cmd <c>] [--endpoint <url>] [--interval <s>] [--prompt <t>] | run <id|name> | enable <id|name> | disable <id|name> | delete <id|name> --yes]',
    '      Manage quiet-by-default 0-token background patrols (use --endpoint for HTTP probes; --url is global daemon URL).',
    '  24h alerts [list [--all] | ack <alertId|all>]',
    '      Inspect and acknowledge workspace alerts.',
    '  24h digest [--since <hours>] [--send] [--json]',
    '      Show autonomous delivery Morning Digest over the last N hours (default: 12; --send pushes to enabled webhooks).',
    '  24h webhooks [list | add <name> <endpointUrl> | update <id|name> | rm <id|name> --yes | test <id|name>]',
    '      Manage outbound alert webhooks (templates: generic|slack|discord|feishu|telegram; use --endpoint to avoid global --url).',
    '      add/update:    --template <t> --endpoint <url> --events <k1,k2> --secret <s> --clear-secret --chat-id <id> --allow-private-host --enable|--disable --global',
    '  24h skill [show | path | install [--target <dir>] [--copy] [--force] [--dry-run]]',
    '      Print, locate, or install the canonical 24hours Agent Skill (auto-defaults to copy in packaged builds, symlink in source checkouts).',
    '  24h install-bin [--dir <dir>] [--force] [--dry-run]',
    '      Install 24h CLI into ~/.local/bin/24h (or --dir), routing packaged/Electron builds via the stable <dataDir>/bin/24h shim.',
    '  24h hook <event> [--detail <text>]',
    '      Scoped lifecycle hook reporter (silent no-op outside 24hours-managed panes).',
    '  24h help',
    '      Display this usage guide.',
  ].join('\n');
}

const CLI_IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.svg',
  '.avif',
  '.ico',
  '.tif',
  '.tiff',
]);

function resolveCliAttachments(
  rawPaths: readonly string[] | undefined,
  cwd: string,
): TaskAttachment[] | undefined {
  if (!rawPaths || rawPaths.length === 0) return undefined;
  const seen = new Set<string>();
  const resolved: TaskAttachment[] = [];

  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const absPath = resolve(cwd, trimmed);
    if (!existsSync(absPath)) {
      throw new CliUsageError(`Attachment file not found: ${absPath}`);
    }
    const stats = statSync(absPath);
    if (!stats.isFile()) {
      throw new CliUsageError(`Attachment path is not a regular file: ${absPath}`);
    }
    if (seen.has(absPath)) continue;
    seen.add(absPath);

    const ext = extname(absPath).toLowerCase();
    resolved.push({
      id: `att_${randomBytes(6).toString('hex')}`,
      path: absPath,
      name: basename(absPath) || absPath,
      kind: CLI_IMAGE_EXTENSIONS.has(ext) ? 'image' : 'file',
      sizeBytes: stats.size,
      source: 'local',
    });
  }

  return resolved.length > 0 ? resolved : undefined;
}

function isPatrolKind(value: string): value is PatrolKind {
  return (PATROL_KINDS as readonly string[]).includes(value);
}

async function resolveAssignedPaneId(
  client: DaemonClient,
  workspaceId: string,
  selector: string | undefined,
): Promise<string | undefined> {
  if (selector === undefined) return undefined;
  if (!selector.trim()) {
    throw new CliUsageError('Option --assign requires a non-empty pane selector.');
  }
  const panes = await client.listPanes(workspaceId);
  return resolvePaneTarget(panes, selector).paneId;
}

function resolvePatrolTarget(patrols: readonly PatrolConfig[], selector: string): PatrolConfig {
  const trimmed = selector.trim();
  if (!trimmed) {
    throw new CliUsageError('Patrol ID or name cannot be empty.');
  }
  const byId = patrols.find((p) => p.id === trimmed);
  if (byId) return byId;

  const lower = trimmed.toLowerCase();
  const byIdCi = patrols.find((p) => p.id.toLowerCase() === lower);
  if (byIdCi) return byIdCi;

  const byName = patrols.filter((p) => p.name.toLowerCase() === lower);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    const matches = byName.map((p) => `  - ${p.id} (${p.name})`).join('\n');
    throw new CliUsageError(
      `Multiple patrols match name "${selector}"; specify an explicit patrol ID:\n${matches}`,
    );
  }

  const available =
    patrols.length > 0 ? patrols.map((p) => `${p.id} (${p.name})`).join(', ') : '(none)';
  throw new CliUsageError(`Patrol "${selector}" not found. Available patrols: ${available}`);
}

function inferHandoffKind(
  toPane: PaneRuntimeState,
  fromRole?: string,
): HandoffKind {
  if (toPane.role === 'advisor') return 'advisor_escalation';
  if (toPane.role === 'review') return 'review_request';
  if (fromRole === 'review') return 'review_feedback';
  if (fromRole === 'advisor') return 'advisor_guidance';
  return 'assign';
}

function resolveActiveTaskId(
  options: ParsedArgs['options'],
  panes: readonly PaneRuntimeState[],
  env: NodeJS.ProcessEnv,
  fromPane?: PaneRuntimeState,
): string | undefined {
  const explicit = getStringOption(options, 'task')?.trim();
  if (explicit) return explicit;

  const fromActive = fromPane?.activeTaskId?.trim();
  if (fromActive) return fromActive;

  const callerPaneId = env[HOOK_ENV_VARS.PANE_ID]?.trim();
  if (callerPaneId && callerPaneId !== fromPane?.paneId) {
    const callerPane = panes.find((p) => p.paneId === callerPaneId);
    const callerActive = callerPane?.activeTaskId?.trim();
    if (callerActive) return callerActive;
  }

  const envTaskId = env[HOOK_ENV_VARS.TASK_ID]?.trim();
  if (envTaskId) return envTaskId;

  return undefined;
}

function emitHandoffResult<T extends { handoff: HandoffEvent }>(
  jsonMode: boolean,
  data: T,
  writeOut: (chunk: string) => void,
  writeErr: (chunk: string) => void,
  summaryOptions?: { escalated?: boolean; taskStatus?: string },
): number {
  const deliveryError = getHandoffDeliveryError(data.handoff);
  const handoff: HandoffEvent = {
    ...data.handoff,
    deliveryError: deliveryError ?? data.handoff.deliveryError ?? null,
  };
  const jsonPayload = {
    ...data,
    handoff,
    deliveryStatus: handoff.deliveryStatus,
    deliveryError: deliveryError ?? null,
  };

  if (handoff.deliveryStatus === 'failed') {
    if (jsonMode) {
      writeOut(JSON.stringify(jsonPayload, null, 2));
      writeErr(
        `[24h] Delivery failed for ${handoff.toPaneId} (${handoff.toRole}): ${deliveryError ?? 'target pane unavailable'}`,
      );
    } else {
      writeErr(`[24h] Delivery failed: ${formatHandoffSummary(handoff, summaryOptions)}`);
    }
    return 1;
  }

  if (jsonMode) {
    writeOut(JSON.stringify(jsonPayload, null, 2));
  } else {
    writeOut(formatHandoffSummary(handoff, summaryOptions));
  }
  return 0;
}

export async function runCli(
  argv: string[],
  runtime: CliRuntimeOptions = {},
): Promise<number> {
  const env = runtime.env ?? process.env;
  const cwd = runtime.cwd ?? process.cwd();
  const writeOut = runtime.stdout ?? ((s: string) => process.stdout.write(`${s}\n`));
  const writeErr = runtime.stderr ?? ((s: string) => process.stderr.write(`${s}\n`));

  const printOutput = (jsonMode: boolean, data: unknown, formatted: string): void => {
    if (jsonMode) {
      writeOut(JSON.stringify(data, null, 2));
    } else {
      writeOut(formatted);
    }
  };

  try {
    const parsed = parseCliArgs(argv);
    const { globals, positionals, options } = parsed;
    const baseUrl = resolveDaemonUrl(globals, env);
    const authToken = resolveAuthToken(globals, env);
    const [command, ...rest] = positionals;

    if (globals.version) {
      writeOut(APP_VERSION);
      return 0;
    }

    if (globals.skill) {
      const content = readSkillMarkdown();
      if (globals.json) {
        writeOut(JSON.stringify({ path: resolveSkillFilePath(), content }, null, 2));
      } else {
        writeOut(content.trimEnd());
      }
      return 0;
    }

    if (!command || command === 'help' || globals.help) {
      writeOut(buildHelpText(baseUrl));
      return 0;
    }

    // --- Offline commands: skill & install-bin (no daemon required) ---
    if (command === 'skill') {
      const sub = rest[0] ?? 'show';
      if (sub === 'show') {
        const content = readSkillMarkdown();
        printOutput(globals.json, { path: resolveSkillFilePath(), content }, content.trimEnd());
        return 0;
      }
      if (sub === 'path') {
        const skillPath = resolveSkillFilePath();
        const skillDir = resolveSkillDir();
        printOutput(globals.json, { path: skillPath, dir: skillDir }, skillPath);
        return 0;
      }
      if (sub === 'install') {
        const result = installSkill({
          targets: getStringListOption(options, 'target'),
          copy: options.copy !== undefined ? getBoolOption(options, 'copy') : undefined,
          force: getBoolOption(options, 'force'),
          dryRun: getBoolOption(options, 'dry-run'),
          homeDir: env.HOME || undefined,
          env,
        });
        printOutput(globals.json, result, formatSkillInstallResult(result));
        return 0;
      }
      throw new CliUsageError(
        `Unknown skill subcommand "${sub}". Use: 24h skill [show | path | install [--target <dir>] [--copy] [--force] [--dry-run]]`,
      );
    }

    if (command === 'install-bin') {
      const result = installCliBin({
        dir: getStringOption(options, 'dir'),
        force: getBoolOption(options, 'force'),
        dryRun: getBoolOption(options, 'dry-run'),
        homeDir: env.HOME || undefined,
        pathEnv: env.PATH,
        env,
      });
      printOutput(globals.json, result, formatCliBinInstallResult(result));
      return 0;
    }

    const client = new DaemonClient({
      baseUrl,
      authToken,
      paneId: resolvePaneId(env),
      hookToken: resolveHookToken(env),
      fetchImpl: runtime.fetchImpl,
    });

    // --- 24h hook <event> [--detail <text>] ---
    // MUST stay 100% inert (exit 0 silently, zero network calls) outside 24hours-managed panes.
    if (command === 'hook') {
      const paneId = env[HOOK_ENV_VARS.PANE_ID]?.trim();
      const hookToken = env[HOOK_ENV_VARS.HOOK_TOKEN]?.trim();
      const workspaceId = globals.workspace?.trim() || env[HOOK_ENV_VARS.WORKSPACE_ID]?.trim();
      if (!paneId || !hookToken || !workspaceId) {
        return 0;
      }

      const eventName = rest[0]?.trim();
      if (!eventName) {
        return 0;
      }

      const payload: HookEventPayload = {
        workspaceId,
        paneId,
        hookToken,
        adapterId: getStringOption(options, 'adapter') || env[HOOK_ENV_VARS.ADAPTER_ID],
        event: eventName,
        detail: getStringOption(options, 'detail'),
        ts: new Date().toISOString(),
      };

      try {
        const res = await client.request<HookEventResponse>(
          'POST',
          API_ROUTES.HOOK_EVENT,
          payload,
          { timeoutMs: 3000 },
        );
        if (globals.json) {
          writeOut(JSON.stringify(res, null, 2));
        }
      } catch {
        // Hooks must never disrupt agent CLI execution if daemon is offline or restarting.
      }
      return 0;
    }

    // --- 24h health ---
    if (command === 'health') {
      const health = await client.request<DaemonHealth>('GET', API_ROUTES.HEALTH);
      printOutput(globals.json, health, formatHealth(health, baseUrl));
      return health.ok ? 0 : 1;
    }

    // --- 24h adapters ---
    if (command === 'adapters') {
      const data = await client.request<GetAdaptersResponse>('GET', API_ROUTES.ADAPTERS);
      printOutput(
        globals.json,
        data,
        formatAdapters(data.adapters as EnrichedAdapter[], data.templates),
      );
      return 0;
    }

    // --- 24h workspaces [list|show|create|rename|delete] (alias: workspace) ---
    if (command === 'workspaces' || command === 'workspace') {
      const sub = rest[0] ?? 'list';
      if (sub === 'list') {
        const data = await client.request<ListWorkspacesResponse>('GET', API_ROUTES.WORKSPACES);
        printOutput(globals.json, data, formatWorkspaces(data.workspaces, data.summaries));
        return 0;
      }

      if (sub === 'show') {
        const targetRef = rest[1];
        const wid = targetRef
          ? await client.resolveWorkspaceByRef(targetRef)
          : await client.resolveWorkspaceId(globals, env, cwd);
        const data = await client.request<WorkspaceResponse>('GET', API_ROUTES.workspace(wid));
        printOutput(globals.json, data, formatWorkspaceDetail(data.workspace));
        return 0;
      }

      if (sub === 'create') {
        const name = rest[1];
        const repoPathArg = rest[2];
        if (!name || !repoPathArg) {
          throw new CliUsageError('Usage: 24h workspaces create <name> <repoPath>');
        }
        const body: CreateWorkspaceRequest = {
          name,
          repoPath: resolve(cwd, repoPathArg),
          defaultBranch: getStringOption(options, 'branch'),
          squadTemplateId: getStringOption(options, 'template'),
          worktreeEnabled: getBoolOption(options, 'no-worktree') ? false : undefined,
          maxReviewRounds: getPositiveIntOption(options, 'max-review-rounds'),
          autoStartPanes: getBoolOption(options, 'auto-start') ? true : undefined,
        };
        const data = await client.request<WorkspaceResponse>('POST', API_ROUTES.WORKSPACES, body);
        printOutput(
          globals.json,
          data,
          `Created workspace ${data.workspace.id} (${data.workspace.name}) -> ${data.workspace.repoPath}`,
        );
        return 0;
      }

      if (sub === 'rename') {
        const targetRef = rest[1];
        const newName = rest.slice(2).join(' ').trim();
        if (!targetRef || !newName) {
          throw new CliUsageError('Usage: 24h workspaces rename <id-or-name> <newName...>');
        }
        const wid = await client.resolveWorkspaceByRef(targetRef);
        const body: UpdateWorkspaceRequest = { name: newName };
        const data = await client.request<WorkspaceResponse>(
          'PATCH',
          API_ROUTES.workspace(wid),
          body,
        );
        printOutput(
          globals.json,
          data,
          `Renamed workspace ${data.workspace.id} -> ${data.workspace.name}`,
        );
        return 0;
      }

      if (sub === 'delete') {
        const targetRef = rest[1];
        if (!targetRef) {
          throw new CliUsageError('Usage: 24h workspaces delete <id-or-name> --yes');
        }
        const confirmed = getBoolOption(options, 'yes') || getBoolOption(options, 'force');
        if (!confirmed) {
          throw new CliUsageError(
            'Refusing to delete workspace without --yes (or --force). Local Git files are never deleted.',
          );
        }
        const wid = await client.resolveWorkspaceByRef(targetRef);
        const data = await client.request<DeleteResponse>('DELETE', API_ROUTES.workspace(wid));
        printOutput(
          globals.json,
          { workspaceId: wid, ...data },
          data.deleted
            ? `Deleted workspace ${wid} from daemon database (local Git files untouched).`
            : `Workspace ${wid} was not deleted.`,
        );
        return data.deleted ? 0 : 1;
      }

      throw new CliUsageError(
        `Unknown workspaces subcommand "${sub}". Use: 24h workspaces [list | show [id-or-name] | create <name> <repoPath> | rename <id-or-name> <newName...> | delete <id-or-name> --yes]`,
      );
    }

    // --- 24h status ---
    if (command === 'status') {
      const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
      const panes = await client.listPanes(workspaceId);
      printOutput(globals.json, { workspaceId, panes }, formatPaneStatus(panes));
      return 0;
    }

    // --- 24h panes [list|start|stop|restart|interrupt] ---
    if (command === 'panes') {
      const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
      const sub = rest[0] ?? 'list';

      if (sub === 'list') {
        const panes = await client.listPanes(workspaceId);
        printOutput(globals.json, { workspaceId, panes }, formatPaneStatus(panes));
        return 0;
      }

      if (sub === 'start' || sub === 'stop' || sub === 'restart') {
        const selector = rest[1];
        if (!selector) {
          throw new CliUsageError(`Usage: 24h panes ${sub} <role-or-pane-id|all>`);
        }
        const panes = await client.listPanes(workspaceId);
        const routeFor = (paneId: string) =>
          sub === 'start'
            ? API_ROUTES.paneStart(workspaceId, paneId)
            : sub === 'stop'
              ? API_ROUTES.paneStop(workspaceId, paneId)
              : API_ROUTES.paneRestart(workspaceId, paneId);

        if (selector.trim().toLowerCase() === 'all') {
          const updated: PaneRuntimeState[] = [];
          for (const pane of panes) {
            const res = await client.request<PaneRuntimeResponse>('POST', routeFor(pane.paneId), {});
            updated.push(res.runtime);
          }
          const pastTense = sub === 'start' ? 'Started' : sub === 'stop' ? 'Stopped' : 'Restarted';
          printOutput(
            globals.json,
            { workspaceId, action: sub, panes: updated },
            updated.length > 0
              ? `${pastTense} ${updated.length} pane(s):\n${formatPaneStatus(updated)}`
              : 'No panes configured in this workspace.',
          );
          return 0;
        }

        const target = resolvePaneTarget(panes, selector);
        const data = await client.request<PaneRuntimeResponse>('POST', routeFor(target.paneId), {});
        const pastTense = sub === 'start' ? 'Started' : sub === 'stop' ? 'Stopped' : 'Restarted';
        printOutput(
          globals.json,
          data,
          `${pastTense} pane ${data.runtime.paneId} (${data.runtime.name}, role=${data.runtime.role}) -> ${data.runtime.status}`,
        );
        return 0;
      }

      if (sub === 'interrupt') {
        const selector = rest[1];
        if (!selector) {
          throw new CliUsageError('Usage: 24h panes interrupt <role-or-pane-id>');
        }
        const panes = await client.listPanes(workspaceId);
        const target = resolvePaneTarget(panes, selector);
        const data = await client.request<PaneRuntimeResponse>(
          'POST',
          API_ROUTES.paneInterrupt(workspaceId, target.paneId),
          {},
        );
        printOutput(
          globals.json,
          data,
          `Sent SIGINT to pane ${data.runtime.paneId} (${data.runtime.name}) -> ${data.runtime.status}`,
        );
        return 0;
      }

      throw new CliUsageError(
        `Unknown panes subcommand "${sub}". Use: 24h panes [list | start <pane|all> | stop <pane|all> | restart <pane|all> | interrupt <pane>]`,
      );
    }

    // --- 24h read <role-or-pane-id> [--lines 80] [--mode unwrapped|recent|visible|raw] [--ansi] ---
    if (command === 'read') {
      const selector = rest[0];
      if (!selector) {
        throw new CliUsageError(
          'Usage: 24h read <role-or-pane-id> [--lines 80] [--mode unwrapped|recent|visible|raw] [--ansi]',
        );
      }
      const linesCount = getPositiveIntOption(options, 'lines', 80)!;
      const modeRaw = getStringOption(options, 'mode');
      if (modeRaw !== undefined && !isPaneBufferReadMode(modeRaw)) {
        throw new CliUsageError(
          `Invalid --mode "${modeRaw}". Valid modes: ${PANE_BUFFER_READ_MODES.join(', ')}.`,
        );
      }
      const explicitAnsiFlag = getBoolOption(options, 'ansi') || getBoolOption(options, 'raw');
      if (explicitAnsiFlag && modeRaw !== undefined && modeRaw !== 'raw') {
        throw new CliUsageError(
          `Cannot combine --ansi/--raw with --mode ${modeRaw}. Use --mode raw or omit --ansi/--raw.`,
        );
      }
      const effectiveMode: PaneBufferReadMode = explicitAnsiFlag
        ? 'raw'
        : (modeRaw ?? 'unwrapped');
      const includeAnsi = effectiveMode === 'raw';
      const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
      const panes = await client.listPanes(workspaceId);
      const target = resolvePaneTarget(panes, selector);

      const query = new URLSearchParams({
        lines: String(linesCount),
        mode: effectiveMode,
      });
      if (includeAnsi) {
        query.set('raw', '1');
      }

      const data = await client.request<PaneBufferResponse>(
        'GET',
        `${API_ROUTES.paneBuffer(workspaceId, target.paneId)}?${query.toString()}`,
      );

      if (includeAnsi) {
        const rawText = data.raw ?? (Array.isArray(data.lines) ? data.lines.join('\n') : '');
        printOutput(globals.json, data, rawText);
        return 0;
      }

      const sourceLines =
        Array.isArray(data.cleanLines) && data.cleanLines.length > 0
          ? data.cleanLines
          : Array.isArray(data.lines)
            ? data.lines
            : [];
      const cleanLines = sourceLines.map((line) => stripAnsi(line));
      const cleanText =
        cleanLines.length > 0 ? cleanLines.join('\n') : stripAnsi(data.raw ?? '');
      const cleanPayload: PaneBufferResponse = {
        ...data,
        lines: cleanLines,
        cleanLines,
        ...(data.raw !== undefined ? { raw: stripAnsi(data.raw) } : {}),
      };
      printOutput(globals.json, cleanPayload, cleanText);
      return 0;
    }

    // --- 24h send <role-or-pane-id> <message...> [--attach <path>] [--if-idle] [--force] [--no-submit] [--queue] ---
    if (command === 'send') {
      const [selector, ...messageParts] = rest;
      const text = messageParts.join(' ').trim();
      const attachments = resolveCliAttachments(getStringListOption(options, 'attach'), cwd);
      if (!selector || (!text && !attachments?.length)) {
        throw new CliUsageError(
          'Usage: 24h send <role-or-pane-id> <message...> [--task <id|#N>] [--attach <path>] [--if-idle] [--force] [--no-submit] [--queue]',
        );
      }

      const kindRaw = getStringOption(options, 'kind');
      if (kindRaw !== undefined && !isHandoffKind(kindRaw)) {
        throw new CliUsageError(
          `Invalid --kind "${kindRaw}". Valid kinds: ${HANDOFF_KINDS.join(', ')}`,
        );
      }

      const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
      const panes = await client.listPanes(workspaceId);
      const target = resolvePaneTarget(panes, selector);
      const force = getBoolOption(options, 'force');
      const queueIfStopped = getBoolOption(options, 'queue');

      const payload: SendPaneMessageRequest = {
        text,
        ...(attachments ? { attachments } : {}),
        submit: !getBoolOption(options, 'no-submit'),
        respectDraftShield: !force,
        allowWhenBlocked: force,
        waitForIdle: getBoolOption(options, 'if-idle'),
        ...(queueIfStopped
          ? { queueIfStopped: true, deliveryMode: 'queue_if_stopped' as const }
          : {}),
        fromPaneId: getStringOption(options, 'from')?.trim() || env[HOOK_ENV_VARS.PANE_ID]?.trim() || undefined,
        kind: kindRaw,
        taskId: getStringOption(options, 'task')?.trim() || undefined,
      };

      const data = await client.request<SendPaneMessageResponse>(
        'POST',
        API_ROUTES.paneSend(workspaceId, target.paneId),
        payload,
      );
      return emitHandoffResult(globals.json, data, writeOut, writeErr);
    }

    // --- 24h handoff <to-role-or-pane-id> <message...> [--task <id>] [--kind <HandoffKind>] [--attach <path>] [--if-idle] [--force] [--queue] ---
    if (command === 'handoff') {
      const [selector, ...messageParts] = rest;
      const message = messageParts.join(' ').trim();
      const attachments = resolveCliAttachments(getStringListOption(options, 'attach'), cwd);
      if (!selector || (!message && !attachments?.length)) {
        throw new CliUsageError(
          'Usage: 24h handoff <to-role-or-pane-id> <message...> [--task <id>] [--kind <HandoffKind>] [--attach <path>] [--if-idle] [--force] [--queue]',
        );
      }

      const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
      const panes = await client.listPanes(workspaceId);
      const target = resolvePaneTarget(panes, selector);

      const fromPaneId =
        getStringOption(options, 'from')?.trim() || env[HOOK_ENV_VARS.PANE_ID]?.trim() || undefined;
      const fromPane = fromPaneId ? panes.find((p) => p.paneId === fromPaneId) : undefined;
      const fromRole = env[HOOK_ENV_VARS.PANE_ROLE]?.trim() || fromPane?.role;

      const kindRaw = getStringOption(options, 'kind');
      if (kindRaw !== undefined && !isHandoffKind(kindRaw)) {
        throw new CliUsageError(
          `Invalid --kind "${kindRaw}". Valid kinds: ${HANDOFF_KINDS.join(', ')}`,
        );
      }
      const kind: HandoffKind = kindRaw ?? inferHandoffKind(target, fromRole);

      const taskId = resolveActiveTaskId(options, panes, env, fromPane);
      const force = getBoolOption(options, 'force');
      const respectDraftShield = !force;
      const allowWhenBlocked = force;
      const waitForIdle = getBoolOption(options, 'if-idle');
      const queueIfStopped = getBoolOption(options, 'queue');

      if (taskId) {
        const body: CreateHandoffRequest = {
          fromPaneId,
          toPaneId: target.paneId,
          kind,
          message,
          ...(attachments ? { attachments } : {}),
          respectDraftShield,
          allowWhenBlocked,
          waitForIdle,
          ...(queueIfStopped
            ? { queueIfStopped: true, deliveryMode: 'queue_if_stopped' as const }
            : {}),
        };
        const data: CreateHandoffResponse = await client.handoffTask(workspaceId, taskId, body);
        return emitHandoffResult(globals.json, data, writeOut, writeErr, {
          escalated: data.escalated && data.handoff.deliveryStatus !== 'failed',
          taskStatus: data.task.status,
        });
      }

      const body: SendPaneMessageRequest = {
        text: message,
        ...(attachments ? { attachments } : {}),
        submit: true,
        respectDraftShield,
        allowWhenBlocked,
        waitForIdle,
        ...(queueIfStopped
          ? { queueIfStopped: true, deliveryMode: 'queue_if_stopped' as const }
          : {}),
        fromPaneId,
        kind,
      };
      const data = await client.request<SendPaneMessageResponse>(
        'POST',
        API_ROUTES.paneSend(workspaceId, target.paneId),
        body,
      );
      return emitHandoffResult(globals.json, data, writeOut, writeErr);
    }

    // --- 24h escalate <reason...> [--task <id>] [--if-idle] [--force] [--queue] ---
    if (command === 'escalate') {
      const reason = rest.join(' ').trim();
      if (!reason) {
        throw new CliUsageError(
          'Usage: 24h escalate <reason...> [--task <id>] [--if-idle] [--force] [--queue]',
        );
      }

      const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
      const panes = await client.listPanes(workspaceId);
      const advisorPanes = panes.filter((p) => p.role === 'advisor');
      const advisorPane = advisorPanes.find((p) => p.status !== 'exited') ?? advisorPanes[0];

      const fromPaneId =
        getStringOption(options, 'from')?.trim() || env[HOOK_ENV_VARS.PANE_ID]?.trim() || undefined;
      const fromPane = fromPaneId ? panes.find((p) => p.paneId === fromPaneId) : undefined;
      const taskId = resolveActiveTaskId(options, panes, env, fromPane);
      const force = getBoolOption(options, 'force');
      const respectDraftShield = !force;
      const allowWhenBlocked = force;
      const waitForIdle = getBoolOption(options, 'if-idle');
      const queueIfStopped = getBoolOption(options, 'queue');

      if (!advisorPane) {
        const placeholderPane = fromPane ?? panes[0];
        if (!taskId || !placeholderPane) {
          throw new CliUsageError(
            !placeholderPane
              ? `Workspace "${workspaceId}" has no advisor pane (or any panes) configured. Configure a pane with role "advisor", or add workspace panes and specify --task <id>.`
              : `Workspace "${workspaceId}" has no advisor pane configured. Configure a pane with role "advisor" or specify --task <id> to escalate for human review.`,
          );
        }

        const body: CreateHandoffRequest = {
          fromPaneId,
          toPaneId: placeholderPane.paneId,
          kind: 'advisor_escalation',
          message: reason,
          respectDraftShield,
          allowWhenBlocked,
          waitForIdle,
          ...(queueIfStopped
            ? { queueIfStopped: true, deliveryMode: 'queue_if_stopped' as const }
            : {}),
        };
        const data: CreateHandoffResponse = await client.handoffTask(workspaceId, taskId, body);
        const deliveryError = data.handoff ? getHandoffDeliveryError(data.handoff) : undefined;
        const handoff: HandoffEvent | undefined = data.handoff
          ? {
              ...data.handoff,
              deliveryError: deliveryError ?? data.handoff.deliveryError ?? null,
            }
          : undefined;

        if (globals.json) {
          writeOut(
            JSON.stringify(
              {
                ...data,
                ...(handoff ? { handoff } : {}),
                escalated: true,
                humanReviewNeeded: true,
                deliveryStatus: handoff?.deliveryStatus ?? 'failed',
                deliveryError: deliveryError ?? null,
                message: 'Escalated for human review (no Advisor pane configured)',
              },
              null,
              2,
            ),
          );
        } else {
          writeOut(formatHumanReviewEscalation(data.task, handoff));
        }
        return 0;
      }

      if (taskId) {
        const body: CreateHandoffRequest = {
          fromPaneId,
          toPaneId: advisorPane.paneId,
          kind: 'advisor_escalation',
          message: reason,
          respectDraftShield,
          allowWhenBlocked,
          waitForIdle,
          ...(queueIfStopped
            ? { queueIfStopped: true, deliveryMode: 'queue_if_stopped' as const }
            : {}),
        };
        const data: CreateHandoffResponse = await client.handoffTask(workspaceId, taskId, body);
        return emitHandoffResult(globals.json, data, writeOut, writeErr, {
          escalated: data.escalated && data.handoff.deliveryStatus !== 'failed',
          taskStatus: data.task.status,
        });
      }

      const body: SendPaneMessageRequest = {
        text: reason,
        submit: true,
        respectDraftShield,
        allowWhenBlocked,
        waitForIdle,
        ...(queueIfStopped
          ? { queueIfStopped: true, deliveryMode: 'queue_if_stopped' as const }
          : {}),
        fromPaneId,
        kind: 'advisor_escalation',
      };
      const data = await client.request<SendPaneMessageResponse>(
        'POST',
        API_ROUTES.paneSend(workspaceId, advisorPane.paneId),
        body,
      );
      return emitHandoffResult(globals.json, data, writeOut, writeErr, {
        escalated: data.handoff.deliveryStatus !== 'failed',
      });
    }

    // --- 24h tasks [...] (alias: task) ---
    if (command === 'tasks' || command === 'task') {
      const sub = rest[0] ?? 'list';

      if (sub === 'delete') {
        const taskRef = rest[1];
        if (!taskRef || rest.length !== 2) {
          throw new CliUsageError(
            'Usage: 24h tasks delete <id|#N> --yes [--workspace <id|name>] [--json]',
          );
        }
        if (!getBoolOption(options, 'yes')) {
          throw new CliUsageError('Pass --yes to confirm permanent deletion of the task record.');
        }

        const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
        const data = await client.deleteTask(workspaceId, taskRef);
        printOutput(
          globals.json,
          data,
          data.deleted ? `Deleted task ${taskRef}.` : `Task deletion failed for ${taskRef}.`,
        );
        return data.deleted ? 0 : 1;
      }

      if (sub === 'pr' || sub === 'export-pr') {
        // HARD GUARDRAIL: Never permit PR export (`git push`) from ANY 24hours-managed pane
        // (including Dev, Review, and Advisor). Must fail locally BEFORE resolveWorkspaceId
        // or any HTTP call (even when TWENTYFOUR_WORKSPACE_ID is unset or -w uses a name).
        const inManagedPane =
          Boolean(env[HOOK_ENV_VARS.PANE_ID]?.trim()) ||
          Boolean(env[HOOK_ENV_VARS.HOOK_TOKEN]?.trim()) ||
          env[HOOK_ENV_VARS.BLOCK_PUSH]?.trim() === '1' ||
          env[HOOK_ENV_VARS.BLOCK_GIT_PUSH]?.trim() === '1';
        if (inManagedPane) {
          throw new CliUsageError(
            `[${PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE}] "24h tasks pr" is strictly forbidden inside 24hours-managed panes (including Dev, Review, and Advisor). Run it manually from an external human terminal or use the desktop UI.`,
          );
        }

        const taskRef = rest[1];
        if (!taskRef) {
          throw new CliUsageError(
            'Usage: 24h tasks pr <id|#N> [--remote origin] [--base main] [--draft] [--title <t>] [--body <b>] [--sha <sha>] --confirm-push',
          );
        }

        const confirmed = getBoolOption(options, 'confirm-push') || getBoolOption(options, 'yes');
        if (!confirmed) {
          throw new CliUsageError(
            'Refusing to push branch and export GitHub PR without explicit --confirm-push (or --yes).',
          );
        }

        const remote = getStringOption(options, 'remote')?.trim();
        const baseBranch = getStringOption(options, 'base')?.trim();
        const title = getStringOption(options, 'title')?.trim();
        const bodyText = getStringOption(options, 'body');
        const draft = getBoolOption(options, 'draft');
        let expectedHeadSha = getStringOption(options, 'sha')?.trim();

        if (remote !== undefined && !isValidGitRemoteName(remote)) {
          throw new CliUsageError(`Invalid --remote "${remote}".`);
        }
        if (baseBranch !== undefined && !isValidGitBranchRefName(baseBranch)) {
          throw new CliUsageError(`Invalid --base "${baseBranch}".`);
        }
        if (expectedHeadSha !== undefined && !isGitSha(expectedHeadSha)) {
          throw new CliUsageError(
            `Invalid --sha "${expectedHeadSha}". Expected a 7-40 character hex Git SHA.`,
          );
        }

        const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);

        if (expectedHeadSha === undefined) {
          const qs = new URLSearchParams();
          if (remote) qs.set('remote', remote);
          if (baseBranch) qs.set('base', baseBranch);
          const query = qs.size > 0 ? `?${qs.toString()}` : '';
          const previewRes = await client.request<PrPreviewResponse>(
            'GET',
            `${API_ROUTES.taskPrPreview(workspaceId, taskRef)}${query}`,
          );
          expectedHeadSha = previewRes.preview.headSha;
        }

        const payload: ExportTaskPrRequest = {
          expectedHeadSha,
          ...(remote ? { remote } : {}),
          ...(baseBranch ? { baseBranch } : {}),
          ...(title ? { title } : {}),
          ...(bodyText !== undefined ? { body: bodyText } : {}),
          ...(draft ? { draft: true } : {}),
          confirmHumanApproval: true,
        };

        const data = await client.request<ExportPrResponse>(
          'POST',
          API_ROUTES.taskExportPr(workspaceId, taskRef),
          payload,
        );
        printOutput(globals.json, data, formatPrExportResult(data.result));
        return data.result.ok ? 0 : 1;
      }

      if (sub === 'list') {
        const includeArchived = getBoolOption(options, 'all') || getBoolOption(options, 'archived');
        const compact = getBoolOption(options, 'compact');
        const limit = getPositiveIntOption(options, 'limit');
        const statusFilter = getStringOption(options, 'status');
        if (statusFilter !== undefined && !isTaskStatus(statusFilter)) {
          throw new CliUsageError(
            `Invalid --status "${statusFilter}". Valid Kanban columns: ${KANBAN_COLUMNS.join(', ')}`,
          );
        }
        const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
        const query = new URLSearchParams();
        if (includeArchived) query.set('includeArchived', 'true');
        if (statusFilter) query.set('status', statusFilter);
        const qs = query.toString();
        const data = await client.request<ListTasksResponse>(
          'GET',
          `${API_ROUTES.tasks(workspaceId)}${qs ? `?${qs}` : ''}`,
        );
        const filtered = data.tasks.filter((t) => {
          if (!includeArchived && t.archived) return false;
          if (statusFilter && t.status !== statusFilter) return false;
          return true;
        });
        const total = filtered.length;
        const selected = limit !== undefined ? filtered.slice(0, limit) : filtered;
        const truncated = limit !== undefined ? selected.length < total : false;
        const jsonTasks = compact ? selected.map(toCompactTask) : selected;
        const jsonPayload =
          limit !== undefined
            ? { tasks: jsonTasks, total, truncated }
            : { tasks: jsonTasks };
        printOutput(
          globals.json,
          jsonPayload,
          formatTasksList(selected, limit !== undefined ? { total, truncated } : undefined),
        );
        return 0;
      }

      const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);

      if (sub === 'show') {
        const taskId = rest[1];
        if (!taskId) {
          throw new CliUsageError('Usage: 24h tasks show <id|#N>');
        }
        const data = await client.request<TaskDetailResponse | TaskResponse>(
          'GET',
          API_ROUTES.task(workspaceId, taskId),
        );
        const events = 'events' in data ? data.events : [];
        const handoffs = 'handoffs' in data ? data.handoffs : [];
        printOutput(globals.json, data, formatTaskDetail(data.task, events, handoffs));
        return 0;
      }

      if (sub === 'create') {
        const title = rest.slice(1).join(' ').trim();
        if (!title) {
          throw new CliUsageError(
            'Usage: 24h tasks create <title> [--desc <text>] [--priority <low|medium|high|urgent>] [--status <col>] [--conclusion <text>] [--assign <pane>]',
          );
        }
        const statusRaw = getStringOption(options, 'status');
        if (statusRaw !== undefined && !isTaskStatus(statusRaw)) {
          throw new CliUsageError(
            `Invalid --status "${statusRaw}". Valid Kanban columns: ${KANBAN_COLUMNS.join(', ')}`,
          );
        }
        const priorityRaw = getStringOption(options, 'priority');
        if (priorityRaw !== undefined && !isTaskPriority(priorityRaw)) {
          throw new CliUsageError(
            `Invalid --priority "${priorityRaw}". Valid priorities: ${TASK_PRIORITIES.join(', ')}`,
          );
        }
        const conclusionRaw = getStringOption(options, 'conclusion')?.trim();
        const attachments = resolveCliAttachments(getStringListOption(options, 'attach'), cwd);
        const assignedPaneId = await resolveAssignedPaneId(
          client,
          workspaceId,
          getStringOption(options, 'assign'),
        );
        const body: CreateTaskRequest = {
          title,
          description:
            getStringOption(options, 'desc') ?? getStringOption(options, 'description') ?? '',
          ...(conclusionRaw ? { conclusion: conclusionRaw } : {}),
          status: statusRaw,
          priority: priorityRaw,
          source: 'cli',
          labels: getStringListOption(options, 'label'),
          ...(attachments ? { attachments } : {}),
          ...(assignedPaneId ? { assignedPaneId } : {}),
          branchName: getStringOption(options, 'branch'),
          maxReviewRounds: getPositiveIntOption(options, 'max-review-rounds'),
        };
        const data = await client.request<TaskResponse>('POST', API_ROUTES.tasks(workspaceId), body);
        printOutput(
          globals.json,
          data,
          `Created task ${formatTaskRef(data.task)} [${data.task.status}] ${data.task.title}`,
        );
        return 0;
      }

      if (sub === 'update') {
        const taskRef = rest[1];
        if (!taskRef) {
          throw new CliUsageError(
            'Usage: 24h tasks update <id|#N> [--title <text>] [--desc <text>] [--priority <low|medium|high|urgent>] [--status <col>] [--conclusion <text>] [--assign <pane>]',
          );
        }

        const titleRaw = getStringOption(options, 'title');
        if (titleRaw !== undefined && titleRaw.trim().length === 0) {
          throw new CliUsageError('Option --title must be a non-empty string.');
        }

        const descRaw = getStringOption(options, 'desc') ?? getStringOption(options, 'description');

        const statusRaw = getStringOption(options, 'status');
        if (statusRaw !== undefined && !isTaskStatus(statusRaw)) {
          throw new CliUsageError(
            `Invalid --status "${statusRaw}". Valid Kanban columns: ${KANBAN_COLUMNS.join(', ')}`,
          );
        }

        const priorityRaw = getStringOption(options, 'priority');
        if (priorityRaw !== undefined && !isTaskPriority(priorityRaw)) {
          throw new CliUsageError(
            `Invalid --priority "${priorityRaw}". Valid priorities: ${TASK_PRIORITIES.join(', ')}`,
          );
        }

        const conclusionRaw = getStringOption(options, 'conclusion');
        const labels = getStringListOption(options, 'label');
        const attachments = resolveCliAttachments(getStringListOption(options, 'attach'), cwd);
        const assignedPaneId = await resolveAssignedPaneId(
          client,
          workspaceId,
          getStringOption(options, 'assign'),
        );

        const body: UpdateTaskRequest = {};
        if (titleRaw !== undefined) body.title = titleRaw.trim();
        if (descRaw !== undefined) body.description = descRaw;
        if (priorityRaw !== undefined) body.priority = priorityRaw;
        if (statusRaw !== undefined) body.status = statusRaw;
        if (conclusionRaw !== undefined) {
          body.conclusion = conclusionRaw.trim().length > 0 ? conclusionRaw.trim() : null;
        }
        if (labels !== undefined) body.labels = labels;
        if (attachments !== undefined) body.attachments = attachments;
        if (assignedPaneId !== undefined) body.assignedPaneId = assignedPaneId;

        if (Object.keys(body).length === 0) {
          throw new CliUsageError(
            'Specify at least one field to update: --title, --desc, --priority, --status, --conclusion, --label, --attach, or --assign.',
          );
        }

        const data = await client.request<TaskResponse>(
          'PATCH',
          API_ROUTES.task(workspaceId, taskRef),
          body,
        );
        printOutput(
          globals.json,
          data,
          `Updated task ${formatTaskRef(data.task)} [${data.task.status}] ${data.task.title}${data.task.conclusion ? ` — ${data.task.conclusion}` : ''}`,
        );
        return 0;
      }

      if (sub === 'archive') {
        const taskRef = rest[1];
        if (!taskRef) {
          throw new CliUsageError('Usage: 24h tasks archive <id|#N> [--unarchive]');
        }
        const archived = !getBoolOption(options, 'unarchive');
        const body: UpdateTaskRequest = { archived };
        const data = await client.request<TaskResponse>(
          'PATCH',
          API_ROUTES.task(workspaceId, taskRef),
          body,
        );
        printOutput(
          globals.json,
          data,
          `${archived ? 'Archived' : 'Unarchived'} task ${formatTaskRef(data.task)} (${data.task.title})`,
        );
        return 0;
      }

      if (sub === 'conclude') {
        const taskRef = rest[1];
        const summary = rest.slice(2).join(' ').trim();
        if (!taskRef || !summary) {
          throw new CliUsageError('Usage: 24h tasks conclude <id|#N> <summary...>');
        }
        const body: UpdateTaskRequest = { conclusion: summary };
        const data = await client.request<TaskResponse>(
          'PATCH',
          API_ROUTES.task(workspaceId, taskRef),
          body,
        );
        printOutput(
          globals.json,
          data,
          `Concluded task ${formatTaskRef(data.task)}: ${data.task.conclusion ?? summary}`,
        );
        return 0;
      }

      if (sub === 'move') {
        const taskId = rest[1];
        const nextStatus = rest[2];
        if (!taskId || !nextStatus) {
          throw new CliUsageError(
            `Usage: 24h tasks move <id|#N> <${KANBAN_COLUMNS.join('|')}>`,
          );
        }
        if (!isTaskStatus(nextStatus)) {
          throw new CliUsageError(
            `Invalid status "${nextStatus}". Valid Kanban columns: ${KANBAN_COLUMNS.join(', ')}`,
          );
        }
        const body: UpdateTaskRequest = { status: nextStatus };
        const data = await client.request<TaskResponse>(
          'PATCH',
          API_ROUTES.task(workspaceId, taskId),
          body,
        );
        printOutput(
          globals.json,
          data,
          `Moved task ${formatTaskRef(data.task)} -> ${data.task.status} (${data.task.title})`,
        );
        return 0;
      }

      if (sub === 'diff') {
        const taskRef = rest[1];
        if (!taskRef) {
          throw new CliUsageError(
            'Usage: 24h tasks diff <id|#N> [--file <path>] [--max-lines <n>]',
          );
        }
        const fileFilter = getStringOption(options, 'file')?.trim();
        const maxLines = getPositiveIntOption(options, 'max-lines');
        const query = new URLSearchParams();
        if (fileFilter) query.set('file', fileFilter);
        if (maxLines !== undefined) query.set('maxLines', String(maxLines));
        const qs = query.toString();
        const data = await client.request<TaskDiffResponse>(
          'GET',
          `${API_ROUTES.taskDiff(workspaceId, taskRef)}${qs ? `?${qs}` : ''}`,
        );
        printOutput(globals.json, data, formatTaskDiff(data));
        return 0;
      }

      if (sub === 'verify') {
        const taskId = rest[1];
        if (!taskId) {
          throw new CliUsageError('Usage: 24h tasks verify <id|#N>');
        }
        const data = await client.request<VerifyTaskResponse>(
          'POST',
          API_ROUTES.taskVerify(workspaceId, taskId),
          {},
        );
        printOutput(globals.json, data, formatVerifyResult(data.result, data.task));
        return data.result.passed ? 0 : 1;
      }

      if (sub === 'review') {
        const taskId = rest[1];
        const decision = rest[2];
        const summary = rest.slice(3).join(' ').trim();
        if (!taskId || !decision || !summary) {
          throw new CliUsageError(
            'Usage: 24h tasks review <id|#N> <approved|changes_requested|escalated> <summary...>',
          );
        }
        if (
          decision !== 'approved' &&
          decision !== 'changes_requested' &&
          decision !== 'escalated'
        ) {
          throw new CliUsageError(
            `Invalid review decision "${decision}". Must be one of: approved, changes_requested, escalated.`,
          );
        }

        const reviewerArg = getStringOption(options, 'reviewer');
        const notifyArg = getStringOption(options, 'notify');
        let reviewerPaneId = env[HOOK_ENV_VARS.PANE_ID]?.trim();
        let notifyPaneId: string | undefined;

        if (reviewerArg || notifyArg || !reviewerPaneId) {
          const panes = await client.listPanes(workspaceId).catch(() => [] as PaneRuntimeState[]);
          if (reviewerArg) {
            reviewerPaneId =
              panes.length > 0 ? resolvePaneTarget(panes, reviewerArg).paneId : reviewerArg;
          } else if (!reviewerPaneId) {
            reviewerPaneId = panes.find((p) => p.role === 'review')?.paneId ?? 'cli';
          }
          if (notifyArg) {
            notifyPaneId =
              panes.length > 0 ? resolvePaneTarget(panes, notifyArg).paneId : notifyArg;
          }
        }

        const body: RecordReviewRequest = {
          reviewerPaneId: reviewerPaneId || 'cli',
          decision,
          summary,
          headSha: getStringOption(options, 'sha'),
          notifyPaneId,
        };
        const data = await client.request<RecordReviewResponse>(
          'POST',
          API_ROUTES.taskReview(workspaceId, taskId),
          body,
        );
        printOutput(
          globals.json,
          data,
          formatReviewResult(data.verdict, data.task, data.escalated, data.handoff),
        );
        return 0;
      }

      if (sub === 'merge-preview') {
        const taskRef = rest[1];
        if (!taskRef) {
          throw new CliUsageError('Usage: 24h tasks merge-preview <id|#N>');
        }
        const data = await client.mergePreviewTask(workspaceId, taskRef);
        printOutput(globals.json, data, formatMergePreview(data.preview));
        return 0;
      }

      if (sub === 'merge') {
        const taskRef = rest[1];
        const sha = getStringOption(options, 'sha')?.trim();
        if (!taskRef || !sha) {
          throw new CliUsageError(
            'Usage: 24h tasks merge <id|#N> --sha <sha> [--strategy merge|squash|ff-only] [--cleanup] [--message <msg>]',
          );
        }
        if (!isGitSha(sha)) {
          throw new CliUsageError(
            `Invalid --sha "${sha}". Expected a 7-40 character hex Git SHA.`,
          );
        }

        const strategyRaw = getStringOption(options, 'strategy');
        if (strategyRaw !== undefined && !isMergeStrategy(strategyRaw)) {
          throw new CliUsageError(
            `Invalid --strategy "${strategyRaw}". Valid strategies: ${MERGE_STRATEGIES.join(', ')}`,
          );
        }

        const cleanupWorktree = getBoolOption(options, 'cleanup');
        const allowUnverified = getBoolOption(options, 'allow-unverified') ? true : undefined;
        const rawCommitMessage = getStringOption(options, 'message');
        let commitMessage: string | undefined;
        if (rawCommitMessage !== undefined) {
          const checked = normalizeCustomMergeCommitMessage(rawCommitMessage);
          if (!checked.ok) {
            throw new CliUsageError(`Invalid --message: ${checked.error}.`);
          }
          commitMessage = checked.message;
        }
        const callerPaneId = resolvePaneId(env);
        const hasPaneEnv = Boolean(callerPaneId || resolveHookToken(env));

        const body: MergeTaskRequest = {
          expectedHeadSha: sha,
          ...(strategyRaw !== undefined ? { strategy: strategyRaw } : {}),
          cleanupWorktree,
          ...(commitMessage !== undefined ? { commitMessage } : {}),
          ...(allowUnverified !== undefined ? { allowUnverified } : {}),
          ...(!hasPaneEnv
            ? { confirmHumanApproval: true }
            : callerPaneId
              ? { callerPaneId }
              : {}),
        };

        const data = await client.mergeTask(workspaceId, taskRef, body);
        printOutput(globals.json, data, formatMergeResult(data.result, data.task));
        return data.result.ok ? 0 : 1;
      }

      if (sub === 'pr-preview') {
        const taskRef = rest[1];
        if (!taskRef) {
          throw new CliUsageError(
            'Usage: 24h tasks pr-preview <id|#N> [--remote <name>] [--base <branch>]',
          );
        }
        const remote = getStringOption(options, 'remote')?.trim();
        const base = getStringOption(options, 'base')?.trim();
        if (remote !== undefined && !isValidGitRemoteName(remote)) {
          throw new CliUsageError(`Invalid --remote "${remote}".`);
        }
        if (base !== undefined && !isValidGitBranchRefName(base)) {
          throw new CliUsageError(`Invalid --base "${base}".`);
        }
        const qs = new URLSearchParams();
        if (remote) qs.set('remote', remote);
        if (base) qs.set('base', base);
        const query = qs.size > 0 ? `?${qs.toString()}` : '';
        const data = await client.request<PrPreviewResponse>(
          'GET',
          `${API_ROUTES.taskPrPreview(workspaceId, taskRef)}${query}`,
        );
        printOutput(globals.json, data, formatPrPreview(data.preview));
        return 0;
      }

      throw new CliUsageError(
        `Unknown tasks subcommand "${sub}". Use: list | show | create | update | move | archive | delete | conclude | diff | verify | review | merge-preview | merge | pr-preview | pr`,
      );
    }

    // --- 24h patrols [...] ---
    if (command === 'patrols') {
      const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
      const sub = rest[0] ?? 'list';

      if (sub === 'list') {
        const data = await client.request<ListPatrolsResponse>(
          'GET',
          API_ROUTES.patrols(workspaceId),
        );
        printOutput(globals.json, data, formatPatrolsList(data.patrols));
        return 0;
      }

      if (sub === 'create') {
        const name = rest.slice(1).join(' ').trim();
        const kindRaw = getStringOption(options, 'kind')?.trim();
        if (!name || !kindRaw) {
          throw new CliUsageError(
            'Usage: 24h patrols create <name> --kind <command|http_poll|git_status|issue_poll> [--pane <role-or-pane-id>] [--cmd <shellCmd>] [--endpoint <httpUrl>] [--interval <sec>] [--prompt <wakePrompt>]',
          );
        }
        if (!isPatrolKind(kindRaw)) {
          throw new CliUsageError(
            `Invalid --kind "${kindRaw}". Valid patrol kinds: ${PATROL_KINDS.join(', ')}`,
          );
        }

        const cmd = getStringOption(options, 'cmd')?.trim();
        const endpoint = getStringOption(options, 'endpoint')?.trim();
        if (kindRaw === 'command' && !cmd) {
          throw new CliUsageError('Option --cmd <shellCmd> is required when --kind is "command".');
        }
        if (kindRaw === 'http_poll' && !endpoint) {
          throw new CliUsageError(
            'Option --endpoint <httpUrl> is required when --kind is "http_poll".',
          );
        }

        const intervalSeconds = getPositiveIntOption(options, 'interval', 300)!;
        const paneSelector = getStringOption(options, 'pane')?.trim();
        let targetPaneId: string | undefined;
        if (paneSelector) {
          const panes = await client.listPanes(workspaceId);
          targetPaneId = resolvePaneTarget(panes, paneSelector).paneId;
        }
        const promptTemplate = getStringOption(options, 'prompt')?.trim();

        const body: CreatePatrolRequest = {
          name,
          kind: kindRaw,
          intervalSeconds,
          enabled: true,
          ...(cmd ? { command: cmd } : {}),
          ...(endpoint ? { url: endpoint } : {}),
          ...(targetPaneId ? { targetPaneId } : {}),
          ...(promptTemplate ? { promptTemplate } : {}),
        };
        const data = await client.request<PatrolResponse>(
          'POST',
          API_ROUTES.patrols(workspaceId),
          body,
        );
        printOutput(
          globals.json,
          data,
          `Created patrol ${data.patrol.id} (${data.patrol.name}) [${data.patrol.kind}, every ${data.patrol.intervalSeconds}s]`,
        );
        return 0;
      }

      if (sub === 'run' || sub === 'enable' || sub === 'disable' || sub === 'delete') {
        const selector = rest[1];
        if (!selector) {
          const extra = sub === 'delete' ? ' --yes' : '';
          throw new CliUsageError(`Usage: 24h patrols ${sub} <id-or-name>${extra}`);
        }
        if (sub === 'delete' && !getBoolOption(options, 'yes') && !getBoolOption(options, 'force')) {
          throw new CliUsageError('Refusing to delete patrol without --yes (or --force).');
        }

        const { patrols } = await client.request<ListPatrolsResponse>(
          'GET',
          API_ROUTES.patrols(workspaceId),
        );
        const patrol = resolvePatrolTarget(patrols, selector);

        if (sub === 'run') {
          const data = await client.request<PatrolRunResponse>(
            'POST',
            API_ROUTES.patrolRun(workspaceId, patrol.id),
            {},
          );
          printOutput(globals.json, data, formatPatrolRun(data.run, patrol.name));
          return data.run.outcome === 'error' ? 1 : 0;
        }

        if (sub === 'enable' || sub === 'disable') {
          const enabled = sub === 'enable';
          const body: UpdatePatrolRequest = { enabled };
          const data = await client.request<PatrolResponse>(
            'PATCH',
            API_ROUTES.patrol(workspaceId, patrol.id),
            body,
          );
          printOutput(
            globals.json,
            data,
            `${enabled ? 'Enabled' : 'Disabled'} patrol ${data.patrol.id} (${data.patrol.name})`,
          );
          return 0;
        }

        const data = await client.request<DeleteResponse>(
          'DELETE',
          API_ROUTES.patrol(workspaceId, patrol.id),
        );
        printOutput(
          globals.json,
          { patrolId: patrol.id, name: patrol.name, ...data },
          data.deleted
            ? `Deleted patrol ${patrol.id} (${patrol.name}).`
            : `Patrol ${patrol.id} was not deleted.`,
        );
        return data.deleted ? 0 : 1;
      }

      throw new CliUsageError(
        `Unknown patrols subcommand "${sub}". Use: 24h patrols [list | create | run | enable | disable | delete]`,
      );
    }

    // --- 24h alerts [list [--all] | ack <alertId|all>] ---
    if (command === 'alerts') {
      const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
      const sub = rest[0] ?? 'list';

      if (sub === 'list') {
        const includeAll = getBoolOption(options, 'all');
        const qs = includeAll ? '' : '?unacknowledged=true';
        const data = await client.request<ListAlertsResponse>(
          'GET',
          `${API_ROUTES.alerts(workspaceId)}${qs}`,
        );
        const filtered = includeAll
          ? data.alerts
          : data.alerts.filter((a) => !a.acknowledged);
        printOutput(
          globals.json,
          { alerts: filtered },
          formatAlertsList(filtered, includeAll),
        );
        return 0;
      }

      if (sub === 'ack') {
        const target = rest[1];
        if (!target) {
          throw new CliUsageError('Usage: 24h alerts ack <alertId|all>');
        }
        if (target.trim().toLowerCase() === 'all') {
          const { alerts } = await client.request<ListAlertsResponse>(
            'GET',
            `${API_ROUTES.alerts(workspaceId)}?unacknowledged=true`,
          );
          const unacked = alerts.filter((a) => !a.acknowledged);
          const acked = [];
          for (const alert of unacked) {
            const res = await client.request<AlertResponse>(
              'POST',
              API_ROUTES.alertAck(workspaceId, alert.id),
              {},
            );
            acked.push(res.alert);
          }
          printOutput(
            globals.json,
            { acknowledgedCount: acked.length, alerts: acked },
            acked.length > 0
              ? `Acknowledged ${acked.length} alert(s).`
              : 'No unacknowledged alerts to acknowledge.',
          );
          return 0;
        }

        const data = await client.request<AlertResponse>(
          'POST',
          API_ROUTES.alertAck(workspaceId, target),
          {},
        );
        printOutput(
          globals.json,
          data,
          `Acknowledged alert ${data.alert.id} (${data.alert.title}).`,
        );
        return 0;
      }

      throw new CliUsageError(
        `Unknown alerts subcommand "${sub}". Use: 24h alerts [list [--all] | ack <alertId|all>]`,
      );
    }

    // --- 24h webhooks [list | add | update | rm | test] (alias: webhook) ---
    if (command === 'webhooks' || command === 'webhook') {
      const sub = rest[0] ?? 'list';

      const parseEventsOption = (): AlertKind[] | undefined => {
        const rawEvents = [
          ...(getStringListOption(options, 'events') ?? []),
          ...(getStringListOption(options, 'alert-kinds') ?? []),
        ];
        if (rawEvents.length === 0) return undefined;
        const parsedKinds: AlertKind[] = [];
        for (const chunk of rawEvents) {
          for (const part of chunk.split(',')) {
            const trimmed = part.trim();
            if (!trimmed) continue;
            if (trimmed.toLowerCase() === 'all') {
              return [...ALERT_KINDS];
            }
            if (!isAlertKind(trimmed)) {
              throw new CliUsageError(
                `Invalid alert kind "${trimmed}". Valid kinds: ${ALERT_KINDS.join(', ')}`,
              );
            }
            if (!parsedKinds.includes(trimmed)) {
              parsedKinds.push(trimmed);
            }
          }
        }
        return parsedKinds;
      };

      const resolveOptionalWorkspaceScope = async (): Promise<string | undefined> => {
        if (!globals.workspace) return undefined;
        const { workspaces } = await client.request<ListWorkspacesResponse>(
          'GET',
          API_ROUTES.WORKSPACES,
        );
        return resolveWorkspaceRef(workspaces, globals.workspace).id;
      };

      const resolveWebhookTarget = (
        webhooks: readonly WebhookTarget[],
        selector: string,
      ): WebhookTarget => {
        const trimmed = selector.trim();
        const byId = webhooks.find((w) => w.id === trimmed);
        if (byId) return byId;
        const lower = trimmed.toLowerCase();
        const byName = webhooks.filter((w) => w.name.trim().toLowerCase() === lower);
        if (byName.length === 1) return byName[0]!;
        if (byName.length > 1) {
          throw new CliUsageError(
            `Multiple webhooks match "${selector}". Specify the webhook ID instead.`,
          );
        }
        throw new CliUsageError(`Webhook not found: ${selector}`);
      };

      if (sub === 'list') {
        const data = await client.request<ListWebhooksResponse>('GET', API_ROUTES.WEBHOOKS);
        printOutput(globals.json, data, formatWebhooksList(data.webhooks));
        return 0;
      }

      if (sub === 'add' || sub === 'create') {
        const name = (getStringOption(options, 'name') ?? rest[1] ?? '').trim();
        const endpointUrl = (
          getStringOption(options, 'endpoint') ??
          (getStringOption(options, 'name') ? rest[1] : rest[2]) ??
          ''
        ).trim();
        if (!name || !endpointUrl) {
          throw new CliUsageError(
            'Usage: 24h webhooks add <name> <endpointUrl> [--template generic|slack|discord|feishu|telegram] [--events <k1,k2>] [--secret <s>] [--chat-id <id>] [--allow-private-host] [-w <workspace>]',
          );
        }
        const templateRaw = getStringOption(options, 'template');
        if (templateRaw !== undefined && !isWebhookTemplate(templateRaw)) {
          throw new CliUsageError(
            `Invalid template "${templateRaw}". Valid templates: ${WEBHOOK_TEMPLATES.join(', ')}`,
          );
        }
        const alertKinds = parseEventsOption();
        const workspaceId = await resolveOptionalWorkspaceScope();
        const secret = getStringOption(options, 'secret');
        const chatId = getStringOption(options, 'chat-id');
        const disabled = getBoolOption(options, 'disabled') || getBoolOption(options, 'disable');
        const allowPrivateHost = getBoolOption(options, 'allow-private-host');

        const body: CreateWebhookRequest = {
          name,
          url: endpointUrl,
          ...(templateRaw ? { template: templateRaw } : {}),
          ...(disabled ? { enabled: false } : {}),
          ...(alertKinds !== undefined ? { alertKinds } : {}),
          ...(workspaceId ? { workspaceId } : {}),
          ...(chatId !== undefined ? { chatId } : {}),
          ...(allowPrivateHost ? { allowPrivateHost: true } : {}),
          ...(secret !== undefined ? { secret } : {}),
        };

        const data = await client.request<WebhookResponse>('POST', API_ROUTES.WEBHOOKS, body);
        printOutput(
          globals.json,
          data,
          `Created webhook ${data.webhook.id} (${data.webhook.name}) [${data.webhook.template}]`,
        );
        return 0;
      }

      if (sub === 'update') {
        const selector = rest[1];
        if (!selector) {
          throw new CliUsageError(
            'Usage: 24h webhooks update <id|name> [--name <n>] [--endpoint <url>] [--template <t>] [--events <k1,k2>] [--secret <s>|--clear-secret] [--chat-id <id>|--clear-chat-id] [--enable|--disable] [--allow-private-host|--disallow-private-host] [-w <ws>|--global]',
          );
        }
        const { webhooks } = await client.request<ListWebhooksResponse>(
          'GET',
          API_ROUTES.WEBHOOKS,
        );
        const target = resolveWebhookTarget(webhooks, selector);

        const body: UpdateWebhookRequest = {};
        const name = getStringOption(options, 'name');
        if (name !== undefined) body.name = name;

        const endpointUrl = getStringOption(options, 'endpoint');
        if (endpointUrl !== undefined) body.url = endpointUrl;

        const templateRaw = getStringOption(options, 'template');
        if (templateRaw !== undefined) {
          if (!isWebhookTemplate(templateRaw)) {
            throw new CliUsageError(
              `Invalid template "${templateRaw}". Valid templates: ${WEBHOOK_TEMPLATES.join(', ')}`,
            );
          }
          body.template = templateRaw;
        }

        const alertKinds = parseEventsOption();
        if (alertKinds !== undefined) body.alertKinds = alertKinds;

        if (getBoolOption(options, 'clear-secret')) {
          body.secret = null;
        } else {
          const secret = getStringOption(options, 'secret');
          if (secret !== undefined) body.secret = secret;
        }

        if (getBoolOption(options, 'clear-chat-id')) {
          body.chatId = null;
        } else {
          const chatId = getStringOption(options, 'chat-id');
          if (chatId !== undefined) body.chatId = chatId;
        }

        const enableFlag = getBoolOption(options, 'enable');
        const disableFlag = getBoolOption(options, 'disable') || getBoolOption(options, 'disabled');
        if (enableFlag && disableFlag) {
          throw new CliUsageError('Cannot pass both --enable and --disable.');
        }
        if (enableFlag) body.enabled = true;
        if (disableFlag) body.enabled = false;

        const allowPriv = getBoolOption(options, 'allow-private-host');
        const disallowPriv = getBoolOption(options, 'disallow-private-host');
        if (allowPriv && disallowPriv) {
          throw new CliUsageError(
            'Cannot pass both --allow-private-host and --disallow-private-host.',
          );
        }
        if (allowPriv) body.allowPrivateHost = true;
        if (disallowPriv) body.allowPrivateHost = false;

        if (getBoolOption(options, 'global')) {
          body.workspaceId = null;
        } else if (globals.workspace) {
          body.workspaceId = await resolveOptionalWorkspaceScope();
        }

        if (Object.keys(body).length === 0) {
          throw new CliUsageError('No update flags specified for "24h webhooks update".');
        }

        const data = await client.request<WebhookResponse>(
          'PATCH',
          API_ROUTES.webhook(target.id),
          body,
        );
        printOutput(
          globals.json,
          data,
          `Updated webhook ${data.webhook.id} (${data.webhook.name}) [${data.webhook.enabled ? 'enabled' : 'disabled'}]`,
        );
        return 0;
      }

      if (sub === 'rm' || sub === 'delete' || sub === 'remove') {
        const selector = rest[1];
        if (!selector) {
          throw new CliUsageError('Usage: 24h webhooks rm <id-or-name> --yes');
        }
        if (!getBoolOption(options, 'yes') && !getBoolOption(options, 'force')) {
          throw new CliUsageError('Refusing to remove webhook without --yes (or --force).');
        }
        const { webhooks } = await client.request<ListWebhooksResponse>(
          'GET',
          API_ROUTES.WEBHOOKS,
        );
        const target = resolveWebhookTarget(webhooks, selector);
        const data = await client.request<DeleteResponse>('DELETE', API_ROUTES.webhook(target.id));
        printOutput(
          globals.json,
          { webhookId: target.id, name: target.name, ...data },
          data.deleted
            ? `Removed webhook ${target.id} (${target.name}).`
            : `Webhook ${target.id} was not removed.`,
        );
        return data.deleted ? 0 : 1;
      }

      if (sub === 'test') {
        const selector = rest[1];
        if (!selector) {
          throw new CliUsageError('Usage: 24h webhooks test <id-or-name>');
        }
        const { webhooks } = await client.request<ListWebhooksResponse>(
          'GET',
          API_ROUTES.WEBHOOKS,
        );
        const target = resolveWebhookTarget(webhooks, selector);
        const data = await client.request<TestWebhookResponse>(
          'POST',
          API_ROUTES.webhookTest(target.id),
          {},
        );
        printOutput(globals.json, data, formatWebhookTestResult(data, target.name));
        return data.ok ? 0 : 1;
      }

      throw new CliUsageError(
        `Unknown webhooks subcommand "${sub}". Use: 24h webhooks [list | add | update | rm | test]`,
      );
    }

    // --- DIGEST ---
    if (command === 'digest') {
      if (rest.length > 0) {
        throw new CliUsageError('Usage: 24h digest [--since <hours>] [--send] [--json]');
      }
      const rawSince = getStringOption(options, 'since');
      const sinceValidated = validateDigestSinceHours(rawSince);
      if (!sinceValidated.ok) {
        throw new CliUsageError(`Invalid --since value: ${sinceValidated.errors.join(' ')}`);
      }
      const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
      if (getBoolOption(options, 'send')) {
        const sent = await client.request<SendWorkspaceDigestResponse>(
          'POST',
          API_ROUTES.workspaceDigestSend(workspaceId),
          { sinceHours: sinceValidated.data },
        );
        const deliveryLines = sent.deliveries.map(
          (d) =>
            `  - ${d.webhookName} [${d.template}]: ${d.ok ? `ok (HTTP ${d.statusCode ?? 200}, ${d.latencyMs}ms)` : `failed (${d.error ?? `HTTP ${d.statusCode ?? 'err'}`})`}`,
        );
        const text = [
          `Digest sent to ${sent.succeeded}/${sent.attempted} webhook target(s).`,
          ...deliveryLines,
          '',
          sent.digest.markdown,
        ].join('\n');
        printOutput(globals.json, sent, text);
        return sent.ok ? 0 : 1;
      }

      const data = await client.request<WorkspaceDigestResponse>(
        'GET',
        `${API_ROUTES.workspaceDigest(workspaceId)}?sinceHours=${encodeURIComponent(String(sinceValidated.data))}`,
      );
      printOutput(globals.json, data, data.digest.markdown);
      return 0;
    }

    throw new CliUsageError(`Unknown command: "${command}". Run "24h help" for usage.`);
  } catch (err) {
    if (err instanceof CliUsageError) {
      writeErr(`[24h] ${err.message}`);
      return 2;
    }
    if (err instanceof DaemonApiError) {
      writeErr(`[24h] ${err.message}`);
      return 1;
    }
    writeErr(`[24h] ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

const BROKEN_PIPE_ERROR_CODES = new Set([
  'EPIPE',
  'EOF',
  'ECONNRESET',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
]);

function isBrokenPipeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as NodeJS.ErrnoException).code;
  return typeof code === 'string' && BROKEN_PIPE_ERROR_CODES.has(code);
}

export interface TrackedStreamWriter {
  writeLine: (line: string) => void;
  flush: () => Promise<void>;
  hasBrokenPipe: () => boolean;
  getUnexpectedError: () => Error | undefined;
}

/**
 * Tracks all writes to a process output stream (`stdout` / `stderr`) so non-TTY pipe
 * outputs larger than the 64KB kernel pipe buffer flush completely before process exit,
 * while gracefully absorbing downstream `EPIPE` closures without crashing.
 */
export function createTrackedStreamWriter(
  stream: Pick<
    NodeJS.WriteStream,
    | 'write'
    | 'on'
    | 'once'
    | 'off'
    | 'destroyed'
    | 'writableEnded'
    | 'writableLength'
    | 'writableNeedDrain'
  >,
): TrackedStreamWriter {
  let brokenPipe = false;
  let unexpectedError: Error | undefined;
  const pendingWrites: Promise<void>[] = [];

  const onError = (err: unknown): void => {
    if (isBrokenPipeError(err)) {
      brokenPipe = true;
      return;
    }
    unexpectedError ??= err instanceof Error ? err : new Error(String(err));
  };
  stream.on('error', onError);

  const writeLine = (line: string): void => {
    if (brokenPipe || stream.destroyed || stream.writableEnded) return;
    const done = new Promise<void>((resolveWrite) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        stream.off('close', finish);
        resolveWrite();
      };
      stream.once('close', finish);
      try {
        stream.write(`${line}\n`, (err) => {
          if (err) {
            if (isBrokenPipeError(err)) {
              brokenPipe = true;
            } else {
              unexpectedError ??= err;
            }
          }
          finish();
        });
      } catch (err) {
        if (isBrokenPipeError(err)) {
          brokenPipe = true;
        } else {
          unexpectedError ??= err instanceof Error ? err : new Error(String(err));
        }
        finish();
      }
    });
    pendingWrites.push(done);
  };

  const flush = async (): Promise<void> => {
    if (pendingWrites.length > 0) {
      await Promise.all(pendingWrites.splice(0, pendingWrites.length));
    }
    if (
      !brokenPipe &&
      !stream.destroyed &&
      !stream.writableEnded &&
      (stream.writableLength > 0 || stream.writableNeedDrain)
    ) {
      await new Promise<void>((resolveDrain) => {
        const finish = (): void => {
          stream.off('drain', finish);
          stream.off('close', finish);
          stream.off('error', onDrainErr);
          resolveDrain();
        };
        const onDrainErr = (err: unknown): void => {
          onError(err);
          finish();
        };
        stream.once('drain', finish);
        stream.once('close', finish);
        stream.once('error', onDrainErr);
      });
    }
  };

  return {
    writeLine,
    flush,
    hasBrokenPipe: () => brokenPipe,
    getUnexpectedError: () => unexpectedError,
  };
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  }
}

if (isExecutedDirectly()) {
  const stdoutWriter = createTrackedStreamWriter(process.stdout);
  const stderrWriter = createTrackedStreamWriter(process.stderr);

  runCli(process.argv.slice(2), {
    stdout: stdoutWriter.writeLine,
    stderr: stderrWriter.writeLine,
  })
    .then(async (code) => {
      await Promise.all([stdoutWriter.flush(), stderrWriter.flush()]);
      const exitCode =
        code === 0 && (stdoutWriter.getUnexpectedError() || stderrWriter.getUnexpectedError())
          ? 1
          : code;
      process.exit(exitCode);
    })
    .catch(async (err) => {
      stderrWriter.writeLine(
        `[24h] fatal error: ${err instanceof Error ? err.message : String(err)}`,
      );
      await Promise.all([stdoutWriter.flush(), stderrWriter.flush()]);
      process.exit(1);
    });
}
