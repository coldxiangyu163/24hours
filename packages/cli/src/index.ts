#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  API_ROUTES,
  APP_VERSION,
  HANDOFF_KINDS,
  HOOK_ENV_VARS,
  KANBAN_COLUMNS,
  MERGE_STRATEGIES,
  TASK_PRIORITIES,
  isGitSha,
  isHandoffKind,
  isMergeStrategy,
  isTaskPriority,
  isTaskStatus,
  stripAnsi,
  type CreateHandoffRequest,
  type CreateHandoffResponse,
  type CreateTaskRequest,
  type CreateWorkspaceRequest,
  type DaemonHealth,
  type GetAdaptersResponse,
  type HandoffEvent,
  type HandoffKind,
  type HookEventPayload,
  type HookEventResponse,
  type ListTasksResponse,
  type ListWorkspacesResponse,
  type MergeTaskRequest,
  type PaneBufferResponse,
  type PaneRuntimeState,
  type RecordReviewRequest,
  type RecordReviewResponse,
  type SendPaneMessageRequest,
  type SendPaneMessageResponse,
  type TaskDetailResponse,
  type TaskResponse,
  type UpdateTaskRequest,
  type VerifyTaskResponse,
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
  resolveAuthToken,
  resolveDaemonUrl,
  resolveHookToken,
  resolvePaneId,
  resolvePaneTarget,
  type FetchLike,
} from './client.js';
import {
  formatAdapters,
  formatHandoffSummary,
  formatHealth,
  formatHumanReviewEscalation,
  formatMergePreview,
  formatMergeResult,
  formatPaneStatus,
  formatReviewResult,
  formatTaskDetail,
  formatTaskRef,
  formatTasksList,
  formatVerifyResult,
  formatWorkspaces,
  getHandoffDeliveryError,
  type EnrichedAdapter,
} from './format.js';

export { parseCliArgs, CliUsageError } from './args.js';
export {
  DaemonApiError,
  DaemonClient,
  resolveAuthToken,
  resolveDaemonUrl,
  resolveHookToken,
  resolvePaneId,
  resolvePaneTarget,
} from './client.js';

export interface CliRuntimeOptions {
  env?: NodeJS.ProcessEnv;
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
    '  --url <url>             Override daemon URL (env: TWENTYFOUR_API_URL / TWENTYFOUR_DAEMON_URL)',
    '  --workspace, -w <id>    Target workspace ID (env: TWENTYFOUR_WORKSPACE_ID)',
    '  --token <token>         Bearer auth token for remote daemon (env: TWENTYFOUR_AUTH_TOKEN)',
    '  --json                  Output raw JSON',
    '  -h, --help              Show this help',
    '  -v, --version           Print version',
    '',
    'Commands:',
    '  24h health',
    '      Check daemon health, uptime, SQLite/PTY status.',
    '  24h adapters',
    '      List detected local Agent CLIs and squad templates.',
    '  24h workspaces [list | create <name> <repoPath>]',
    '      List workspaces or create a new workspace (--branch, --template, --no-worktree, --auto-start).',
    '  24h status',
    '      Show live status of all panes in the workspace.',
    '  24h read <role-or-pane-id> [--lines 80] [--ansi]',
    '      Read ANSI-stripped scrollback lines from another pane (use --ansi / --raw for raw ANSI stream).',
    '  24h send <role-or-pane-id> <message...> [--if-idle] [--force] [--no-submit] [--queue]',
    '      Send text to another pane (respects human typing shield unless --force; --queue queues if stopped).',
    '  24h handoff <to-role-or-pane-id> <message...> [--task <id|#N>] [--kind <kind>] [--if-idle] [--force] [--queue]',
    '      Send a tracked handoff (auto-resolves active task from calling pane; enforces review-round cap).',
    '  24h escalate <reason...> [--task <id|#N>] [--if-idle] [--force] [--queue]',
    '      Escalate to the workspace Advisor pane, or flag for human review if no Advisor pane is configured.',
    '  24h tasks [list | show <id|#N> | create <title> | update <id|#N> | move <id|#N> <status> | archive <id|#N> | conclude <id|#N> <summary...> | verify <id|#N> | review <id|#N> <decision> <summary...> | merge-preview <id|#N> | merge <id|#N> --sha <sha>]',
    '      Manage 5-state Kanban tasks (inbox | active | review | ready | done).',
    '      create:        --desc <text> --priority <low|medium|high|urgent> --status <col> --conclusion <text> --label <l>',
    '      update:        --title <text> --desc <text> --priority <p> --status <col> --conclusion <text> --label <l>',
    '      archive:       [--unarchive] archive or restore a task',
    '      conclude:      set a concise 1-line conclusion surfaced on Kanban cards & handoffs',
    '      review:        <decision> is approved | changes_requested | escalated (--reviewer <id> --sha <sha>)',
    '      merge-preview: inspect branch, HEAD SHA, ahead/behind, conflicts, and mergeAuthority',
    '      merge:         --sha <sha> [--strategy merge|squash|ff-only] [--cleanup] [--message <msg>]',
    '  24h hook <event> [--detail <text>]',
    '      Scoped lifecycle hook reporter (silent no-op outside 24hours-managed panes).',
    '  24h help',
    '      Display this usage guide.',
  ].join('\n');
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

    if (!command || command === 'help' || globals.help) {
      writeOut(buildHelpText(baseUrl));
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

    // --- 24h workspaces [list|create <name> <repoPath>] ---
    if (command === 'workspaces') {
      const sub = rest[0] ?? 'list';
      if (sub === 'list') {
        const data = await client.request<ListWorkspacesResponse>('GET', API_ROUTES.WORKSPACES);
        printOutput(globals.json, data, formatWorkspaces(data.workspaces));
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
          repoPath: resolve(repoPathArg),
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

      throw new CliUsageError(
        `Unknown workspaces subcommand "${sub}". Use: 24h workspaces [list | create <name> <repoPath>]`,
      );
    }

    // --- 24h status ---
    if (command === 'status') {
      const workspaceId = await client.resolveWorkspaceId(globals, env);
      const panes = await client.listPanes(workspaceId);
      printOutput(globals.json, { workspaceId, panes }, formatPaneStatus(panes));
      return 0;
    }

    // --- 24h read <role-or-pane-id> [--lines 80] [--ansi] ---
    if (command === 'read') {
      const selector = rest[0];
      if (!selector) {
        throw new CliUsageError('Usage: 24h read <role-or-pane-id> [--lines 80] [--ansi]');
      }
      const linesCount = getPositiveIntOption(options, 'lines', 80)!;
      const includeAnsi = getBoolOption(options, 'ansi') || getBoolOption(options, 'raw');
      const workspaceId = await client.resolveWorkspaceId(globals, env);
      const panes = await client.listPanes(workspaceId);
      const target = resolvePaneTarget(panes, selector);

      const query = new URLSearchParams({ lines: String(linesCount) });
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

    // --- 24h send <role-or-pane-id> <message...> [--if-idle] [--force] [--no-submit] [--queue] ---
    if (command === 'send') {
      const [selector, ...messageParts] = rest;
      const text = messageParts.join(' ').trim();
      if (!selector || !text) {
        throw new CliUsageError(
          'Usage: 24h send <role-or-pane-id> <message...> [--if-idle] [--force] [--no-submit] [--queue]',
        );
      }

      const kindRaw = getStringOption(options, 'kind');
      if (kindRaw !== undefined && !isHandoffKind(kindRaw)) {
        throw new CliUsageError(
          `Invalid --kind "${kindRaw}". Valid kinds: ${HANDOFF_KINDS.join(', ')}`,
        );
      }

      const workspaceId = await client.resolveWorkspaceId(globals, env);
      const panes = await client.listPanes(workspaceId);
      const target = resolvePaneTarget(panes, selector);
      const queueIfStopped = getBoolOption(options, 'queue');

      const payload: SendPaneMessageRequest = {
        text,
        submit: !getBoolOption(options, 'no-submit'),
        respectDraftShield: !getBoolOption(options, 'force'),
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

    // --- 24h handoff <to-role-or-pane-id> <message...> [--task <id>] [--kind <HandoffKind>] [--if-idle] [--force] [--queue] ---
    if (command === 'handoff') {
      const [selector, ...messageParts] = rest;
      const message = messageParts.join(' ').trim();
      if (!selector || !message) {
        throw new CliUsageError(
          'Usage: 24h handoff <to-role-or-pane-id> <message...> [--task <id>] [--kind <HandoffKind>] [--if-idle] [--force] [--queue]',
        );
      }

      const workspaceId = await client.resolveWorkspaceId(globals, env);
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
      const respectDraftShield = !getBoolOption(options, 'force');
      const waitForIdle = getBoolOption(options, 'if-idle');
      const queueIfStopped = getBoolOption(options, 'queue');

      if (taskId) {
        const body: CreateHandoffRequest = {
          fromPaneId,
          toPaneId: target.paneId,
          kind,
          message,
          respectDraftShield,
          waitForIdle,
          ...(queueIfStopped
            ? { queueIfStopped: true, deliveryMode: 'queue_if_stopped' as const }
            : {}),
        };
        const data: CreateHandoffResponse = await client.handoffTask(workspaceId, taskId, body);
        return emitHandoffResult(globals.json, data, writeOut, writeErr, {
          escalated: data.escalated,
          taskStatus: data.task.status,
        });
      }

      const body: SendPaneMessageRequest = {
        text: message,
        submit: true,
        respectDraftShield,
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

      const workspaceId = await client.resolveWorkspaceId(globals, env);
      const panes = await client.listPanes(workspaceId);
      const advisorPanes = panes.filter((p) => p.role === 'advisor');
      const advisorPane = advisorPanes.find((p) => p.status !== 'exited') ?? advisorPanes[0];

      const fromPaneId =
        getStringOption(options, 'from')?.trim() || env[HOOK_ENV_VARS.PANE_ID]?.trim() || undefined;
      const fromPane = fromPaneId ? panes.find((p) => p.paneId === fromPaneId) : undefined;
      const taskId = resolveActiveTaskId(options, panes, env, fromPane);
      const respectDraftShield = !getBoolOption(options, 'force');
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
          waitForIdle,
          ...(queueIfStopped
            ? { queueIfStopped: true, deliveryMode: 'queue_if_stopped' as const }
            : {}),
        };
        const data: CreateHandoffResponse = await client.handoffTask(workspaceId, taskId, body);
        return emitHandoffResult(globals.json, data, writeOut, writeErr, {
          escalated: true,
          taskStatus: data.task.status,
        });
      }

      const body: SendPaneMessageRequest = {
        text: reason,
        submit: true,
        respectDraftShield,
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
      return emitHandoffResult(globals.json, data, writeOut, writeErr, { escalated: true });
    }

    // --- 24h tasks [...] ---
    if (command === 'tasks') {
      const workspaceId = await client.resolveWorkspaceId(globals, env);
      const sub = rest[0] ?? 'list';

      if (sub === 'list') {
        const includeArchived = getBoolOption(options, 'all') || getBoolOption(options, 'archived');
        const statusFilter = getStringOption(options, 'status');
        if (statusFilter !== undefined && !isTaskStatus(statusFilter)) {
          throw new CliUsageError(
            `Invalid --status "${statusFilter}". Valid Kanban columns: ${KANBAN_COLUMNS.join(', ')}`,
          );
        }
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
        printOutput(globals.json, { tasks: filtered }, formatTasksList(filtered));
        return 0;
      }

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
            'Usage: 24h tasks create <title> [--desc <text>] [--priority <low|medium|high|urgent>] [--status <col>] [--conclusion <text>]',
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
        const body: CreateTaskRequest = {
          title,
          description:
            getStringOption(options, 'desc') ?? getStringOption(options, 'description') ?? '',
          ...(conclusionRaw ? { conclusion: conclusionRaw } : {}),
          status: statusRaw,
          priority: priorityRaw,
          source: 'cli',
          labels: getStringListOption(options, 'label'),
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
            'Usage: 24h tasks update <id|#N> [--title <text>] [--desc <text>] [--priority <low|medium|high|urgent>] [--status <col>] [--conclusion <text>]',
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

        const body: UpdateTaskRequest = {};
        if (titleRaw !== undefined) body.title = titleRaw.trim();
        if (descRaw !== undefined) body.description = descRaw;
        if (priorityRaw !== undefined) body.priority = priorityRaw;
        if (statusRaw !== undefined) body.status = statusRaw;
        if (conclusionRaw !== undefined) {
          body.conclusion = conclusionRaw.trim().length > 0 ? conclusionRaw.trim() : null;
        }
        if (labels !== undefined) body.labels = labels;

        if (Object.keys(body).length === 0) {
          throw new CliUsageError(
            'Specify at least one field to update: --title, --desc, --priority, --status, --conclusion, or --label.',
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
        const commitMessage = getStringOption(options, 'message');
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

      throw new CliUsageError(
        `Unknown tasks subcommand "${sub}". Use: list | show | create | update | move | archive | conclude | verify | review | merge-preview | merge`,
      );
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
  runCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(
        `[24h] fatal error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    });
}
