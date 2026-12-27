import { resolve } from 'node:path';
import {
  API_ROUTES,
  HOOK_ENV_VARS,
  type CreateWorkspaceRequest,
  type DaemonHealth,
  type DeleteResponse,
  type GetAdaptersResponse,
  type HookEventPayload,
  type HookEventResponse,
  type ListWorkspacesResponse,
  type UpdateWorkspaceRequest,
  type WorkspaceResponse,
  type ProjectMemory,
  type WorkspacesAttentionResponse,
} from '@24hours/shared';
import {
  CliUsageError,
  getBoolOption,
  getPositiveIntOption,
  getStringOption,
} from '../args.js';
import {
  formatAdapters,
  formatHealth,
  formatWorkspaceDetail,
  formatWorkspaces,
  formatWorkspaceAttention,
  type EnrichedAdapter,
} from '../format.js';
import type { CliCommandContext } from './context.js';

// --- 24h hook <event> [--detail <text>] ---
// MUST stay 100% inert (exit 0 silently, zero network calls) outside 24hours-managed panes.
export async function handleHookCommand(ctx: CliCommandContext): Promise<number> {
  const { client, globals, options, rest, env, writeOut } = ctx;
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
export async function handleHealthCommand(ctx: CliCommandContext): Promise<number> {
  const { client, globals, baseUrl, printOutput } = ctx;
  const health = await client.request<DaemonHealth>('GET', API_ROUTES.HEALTH);
  printOutput(globals.json, health, formatHealth(health, baseUrl));
  return health.ok ? 0 : 1;
}

// --- 24h adapters ---
export async function handleAdaptersCommand(ctx: CliCommandContext): Promise<number> {
  const { client, globals, printOutput } = ctx;
  const data = await client.request<GetAdaptersResponse>('GET', API_ROUTES.ADAPTERS);
  printOutput(
    globals.json,
    data,
    formatAdapters(data.adapters as EnrichedAdapter[], data.templates),
  );
  return 0;
}

// --- 24h workspaces [list|show|create|rename|delete] (alias: workspace) ---
export async function handleWorkspacesCommand(ctx: CliCommandContext): Promise<number> {
  const { client, globals, options, rest, env, cwd, printOutput } = ctx;
  const sub = rest[0] ?? 'list';
  if (sub === 'list') {
    const data = await client.request<ListWorkspacesResponse>('GET', API_ROUTES.WORKSPACES);
    printOutput(globals.json, data, formatWorkspaces(data.workspaces, data.summaries));
    return 0;
  }

  if (sub === 'attention') {
    if (rest.length !== 1) throw new CliUsageError('Usage: 24h workspaces attention');
    const data = await client.request<WorkspacesAttentionResponse>('GET', API_ROUTES.WORKSPACES_ATTENTION);
    if (!Array.isArray(data?.workspaces) || !data.workspaces.every(ws => Array.isArray(ws?.items))) {
      throw new Error('Daemon returned an invalid workspace attention report.');
    }
    printOutput(globals.json, data, formatWorkspaceAttention(data));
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
    if (!targetRef || rest.length !== 2) {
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
    `Unknown workspaces subcommand "${sub}". Use: 24h workspaces [list | attention | show [id-or-name] | create <name> <repoPath> | rename <id-or-name> <newName...> | delete <id-or-name> --yes]`,
  );
}

export async function handleMemoryCommand({ client, globals, env, cwd, rest, options, printOutput }: CliCommandContext) {
  if (Object.keys(options).length || rest.length > 1 || (rest.length && rest[0] !== 'archived')) {
    throw new CliUsageError('Use 24h memory [archived] [--json]. Review and change notes in Delivery.');
  }
  const id = await client.resolveWorkspaceId(globals, env, cwd);
  const memory = await client.request<ProjectMemory>('GET', API_ROUTES.memory(id) + (rest[0] ? '?archived=true' : ''));
  if (memory?.workspaceId !== id || !Array.isArray(memory.notes)) throw new Error('Project memory unavailable.');
  const rows = memory.notes.map(n => [
    '[' + n.state + '] ' + n.kind + ' ' + n.id + ' · v' + n.revision + ' @ ' + (n.confirmations.at(-1)?.headSha ?? n.baseSha),
    n.text, 'Files: ' + n.files.join(', '), 'Revisit: ' + n.revisitWhen,
    ...(n.changedFiles.length ? ['Changed: ' + n.changedFiles.join(', ')] : []),
  ].join('\n'));
  printOutput(globals.json, memory, [
    memory.targetBranch + ' @ ' + (memory.headSha ?? 'unknown') + ' · ' + rows.length + ' notes', ...rows,
  ].join('\n\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' '));
  return 0;
}
