import { realpathSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import {
  API_ROUTES,
  DEFAULT_DAEMON_URL,
  HOOK_ENV_VARS,
  type ApiErrorResponse,
  type CreateHandoffRequest,
  type CreateHandoffResponse,
  type DeleteResponse,
  type ListPanesResponse,
  type ListWorkspacesResponse,
  type MergePreviewResponse,
  type MergeTaskRequest,
  type MergeTaskResponse,
  type PaneRuntimeState,
  type WorkspaceConfig,
} from '@24hours/shared';
import { CliUsageError, type GlobalFlags } from './args.js';

function safeRealPath(input: string): string {
  try {
    return realpathSync(input);
  } catch {
    return resolve(input);
  }
}

function stripTrailingSep(p: string): string {
  if (p.length <= 1) return p;
  return p.endsWith(sep) ? p.slice(0, -1) : p;
}

function isPathInsideOrEqual(candidate: string, base: string): boolean {
  const normCandidate = stripTrailingSep(candidate);
  const normBase = stripTrailingSep(base);
  if (process.platform === 'win32') {
    const c = normCandidate.toLowerCase();
    const b = normBase.toLowerCase();
    return c === b || c.startsWith(`${b}${sep}`);
  }
  return normCandidate === normBase || normCandidate.startsWith(`${normBase}${sep}`);
}

export function resolveWorkspaceRef(
  workspaces: readonly WorkspaceConfig[],
  ref: string,
): WorkspaceConfig {
  const trimmed = ref.trim();
  if (!trimmed) {
    throw new CliUsageError('Workspace identifier or name cannot be empty.');
  }

  const exactId = workspaces.find((w) => w.id === trimmed);
  if (exactId) return exactId;

  const lower = trimmed.toLowerCase();
  const idCi = workspaces.find((w) => w.id.toLowerCase() === lower);
  if (idCi) return idCi;

  const exactName = workspaces.filter((w) => w.name.toLowerCase() === lower);
  if (exactName.length === 1) return exactName[0]!;
  if (exactName.length > 1) {
    const matches = exactName.map((w) => `  - ${w.id} (${w.name}) -> ${w.repoPath}`).join('\n');
    throw new CliUsageError(
      `Multiple workspaces match name "${ref}"; specify an explicit workspace ID:\n${matches}`,
    );
  }

  const available =
    workspaces.length > 0
      ? workspaces.map((w) => `  - ${w.id} (${w.name}) -> ${w.repoPath}`).join('\n')
      : '  (none)';
  throw new CliUsageError(`Workspace "${ref}" not found. Available workspaces:\n${available}`);
}

export function matchWorkspaceByCwd(
  workspaces: readonly WorkspaceConfig[],
  cwd: string,
): WorkspaceConfig | undefined {
  if (!cwd || workspaces.length === 0) return undefined;
  const cwdReal = stripTrailingSep(safeRealPath(cwd));

  let bestMatch: { workspace: WorkspaceConfig; prefixLen: number } | undefined;
  for (const ws of workspaces) {
    const roots = [ws.repoPath];
    if (ws.worktreeBaseDir && isAbsolute(ws.worktreeBaseDir)) {
      roots.push(ws.worktreeBaseDir);
    }
    for (const root of roots) {
      if (!root?.trim()) continue;
      const rootReal = stripTrailingSep(safeRealPath(root));
      if (isPathInsideOrEqual(cwdReal, rootReal)) {
        if (!bestMatch || rootReal.length > bestMatch.prefixLen) {
          bestMatch = { workspace: ws, prefixLen: rootReal.length };
        }
      }
    }
  }
  return bestMatch?.workspace;
}

export type FetchLike = typeof fetch;

export interface DaemonClientConfig {
  baseUrl: string;
  authToken?: string;
  paneId?: string;
  hookToken?: string;
  actorSource?: string;
  patrolId?: string;
  fetchImpl?: FetchLike;
}

export class DaemonApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'DaemonApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function resolveDaemonUrl(
  globals?: Partial<GlobalFlags>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw =
    globals?.url?.trim() ||
    env.TWENTYFOUR_API_URL?.trim() ||
    env[HOOK_ENV_VARS.DAEMON_URL]?.trim() ||
    DEFAULT_DAEMON_URL;
  return raw.replace(/\/+$/, '');
}

export function resolveAuthToken(
  globals?: Partial<GlobalFlags>,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const raw = globals?.token?.trim() || env[HOOK_ENV_VARS.AUTH_TOKEN]?.trim();
  return raw && raw.length > 0 ? raw : undefined;
}

export function resolvePaneId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env[HOOK_ENV_VARS.PANE_ID]?.trim();
  return raw && raw.length > 0 ? raw : undefined;
}

export function resolveHookToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env[HOOK_ENV_VARS.HOOK_TOKEN]?.trim();
  return raw && raw.length > 0 ? raw : undefined;
}

export class DaemonClient {
  readonly baseUrl: string;
  readonly authToken?: string;
  readonly paneId?: string;
  readonly hookToken?: string;
  readonly actorSource?: string;
  readonly patrolId?: string;
  private readonly fetchImpl: FetchLike;

  constructor(config: DaemonClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.authToken = config.authToken;
    this.paneId = config.paneId?.trim() || undefined;
    this.hookToken = config.hookToken?.trim() || undefined;
    this.actorSource =
      config.actorSource?.trim() ||
      process.env.TWENTYFOUR_ACTOR_SOURCE?.trim() ||
      undefined;
    this.patrolId =
      config.patrolId?.trim() ||
      process.env.TWENTYFOUR_PATROL_ID?.trim() ||
      undefined;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
  }

  async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    options?: { timeoutMs?: number },
  ): Promise<T> {
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.authToken) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }
    if (this.paneId) {
      headers['X-Pane-Id'] = this.paneId;
    }
    if (this.hookToken) {
      headers['X-Hook-Token'] = this.hookToken;
    }
    if (this.actorSource) {
      headers['X-24h-Source'] = this.actorSource;
    }
    if (this.patrolId) {
      headers['X-Patrol-Id'] = this.patrolId;
      if (!this.actorSource) headers['X-24h-Source'] = 'patrol';
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: options?.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new DaemonApiError(
        0,
        'CONNECTION_FAILED',
        `Unable to reach 24hours daemon at ${this.baseUrl} (${reason}). Is the daemon running?`,
      );
    }

    const text = await response.text();
    let parsed: unknown = undefined;
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }

    if (!response.ok) {
      const apiErr = parsed as ApiErrorResponse | undefined;
      const code = apiErr?.error?.code || `HTTP_${response.status}`;
      const message =
        apiErr?.error?.message ||
        (text.trim().length > 0 ? text.trim() : `Daemon returned HTTP ${response.status}`);
      throw new DaemonApiError(response.status, code, message, apiErr?.error?.details);
    }

    return parsed as T;
  }

  async resolveWorkspaceId(
    globals: GlobalFlags,
    env: NodeJS.ProcessEnv = process.env,
    cwd: string = process.cwd(),
  ): Promise<string> {
    const flagWorkspace = globals.workspace?.trim();
    if (flagWorkspace) {
      return this.resolveWorkspaceByRef(flagWorkspace);
    }

    const envWorkspace = env[HOOK_ENV_VARS.WORKSPACE_ID]?.trim();
    if (envWorkspace) return envWorkspace;

    const { workspaces } = await this.request<ListWorkspacesResponse>(
      'GET',
      API_ROUTES.WORKSPACES,
    );
    if (workspaces.length === 0) {
      throw new CliUsageError(
        'No workspaces found. Create one first with: 24h workspaces create <name> <repoPath>',
      );
    }

    const cwdMatch = matchWorkspaceByCwd(workspaces, cwd);
    if (cwdMatch) {
      return cwdMatch.id;
    }

    if (workspaces.length === 1) {
      return workspaces[0]!.id;
    }

    const summary = workspaces
      .map((w) => `  - ${w.id} (${w.name}) -> ${w.repoPath}`)
      .join('\n');
    throw new CliUsageError(
      `Multiple workspaces exist; specify one with --workspace <id-or-name> or TWENTYFOUR_WORKSPACE_ID:\n${summary}`,
    );
  }

  async resolveWorkspaceByRef(ref: string): Promise<string> {
    const trimmed = ref.trim();
    if (!trimmed) {
      throw new CliUsageError('Workspace ID or name is required.');
    }
    const { workspaces } = await this.request<ListWorkspacesResponse>(
      'GET',
      API_ROUTES.WORKSPACES,
    );
    return resolveWorkspaceRef(workspaces, trimmed).id;
  }

  async listPanes(workspaceId: string): Promise<PaneRuntimeState[]> {
    const data = await this.request<ListPanesResponse>('GET', API_ROUTES.panes(workspaceId));
    return data.panes ?? [];
  }

  async deleteTask(workspaceId: string, taskRef: string): Promise<DeleteResponse> {
    return this.request<DeleteResponse>('DELETE', API_ROUTES.task(workspaceId, taskRef));
  }

  async handoffTask(
    workspaceId: string,
    taskId: string,
    body: CreateHandoffRequest,
  ): Promise<CreateHandoffResponse> {
    return this.request<CreateHandoffResponse>(
      'POST',
      API_ROUTES.taskHandoff(workspaceId, taskId),
      body,
    );
  }

  async mergePreviewTask(
    workspaceId: string,
    taskRef: string,
  ): Promise<MergePreviewResponse> {
    return this.request<MergePreviewResponse>(
      'GET',
      API_ROUTES.taskMergePreview(workspaceId, taskRef),
    );
  }

  async mergeTask(
    workspaceId: string,
    taskRef: string,
    body: MergeTaskRequest,
  ): Promise<MergeTaskResponse> {
    return this.request<MergeTaskResponse>(
      'POST',
      API_ROUTES.taskMerge(workspaceId, taskRef),
      body,
    );
  }
}

const ROLE_ALIASES: Readonly<Record<string, string>> = {
  developer: 'dev',
  coder: 'dev',
  reviewer: 'review',
  adv: 'advisor',
  supervisor: 'advisor',
};

/**
 * Resolves a pane selector by exact paneId, pane name (case-insensitive),
 * or role (e.g. `dev`, `review`, `advisor`, plus common aliases).
 */
export function resolvePaneTarget(
  panes: readonly PaneRuntimeState[],
  selector: string,
): PaneRuntimeState {
  const trimmed = selector.trim();
  if (!trimmed) {
    throw new CliUsageError('Target pane selector cannot be empty.');
  }

  // 1. Exact paneId match
  const byId = panes.find((p) => p.paneId === trimmed);
  if (byId) return byId;

  const lower = trimmed.toLowerCase();

  // 2. Case-insensitive paneId match
  const byIdCi = panes.find((p) => p.paneId.toLowerCase() === lower);
  if (byIdCi) return byIdCi;

  // 3. Case-insensitive pane name match
  const byName = panes.filter((p) => p.name.toLowerCase() === lower);
  if (byName.length > 0) {
    return byName.find((p) => p.status !== 'exited') ?? byName[0]!;
  }

  // 4. Exact role match (or friendly role alias)
  const targetRole = ROLE_ALIASES[lower] ?? lower;
  const byRole = panes.filter((p) => p.role.toLowerCase() === targetRole);
  if (byRole.length > 0) {
    return byRole.find((p) => p.status !== 'exited') ?? byRole[0]!;
  }

  const available =
    panes.length > 0
      ? panes.map((p) => `${p.paneId} (role=${p.role}, name=${p.name})`).join(', ')
      : '(none)';
  throw new CliUsageError(`Pane "${selector}" not found. Available panes: ${available}`);
}
