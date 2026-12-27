import {
  API_ROUTES,
  type OrderReceipt, type OrderBasePreview, type OrderBaseConfirmation,
  type DeliveryOverview,
  type DeliveryRecords,
  auditPageQuery, type DeliveryAudit, type DeliveryAuditPage,
  type IntakeResult,
  type PlanReceipt, type PlanStepPreview, type PlanEvidence,
  type ProjectNote,
  type ProjectNoteInput,
  type ResourceReport,
  type ResourceProfile,
  type ResourceUpdate,
  type OrderRetry,
  type OrderDecision,
  MAX_ATTACHMENT_UPLOAD_BYTES,
  isPatrolDryRunResponse,
  feedbackIdForRequest,
  getTaskUserFeedback,
  localMergeReceipt,
  normalizeFullGitSha,
  type UserFeedbackEntry,
  type AdapterId,
  type AlertResponse,
  type ApiErrorResponse,
  type ApplyTeamDraftRequest,
  type ApplyTeamDraftResponse,
  type AuthLogoutResponse,
  type AuthSessionResponse,
  type AuthWsTicketResponse,
  type CheckHandoffRequest,
  type CliInstallStatusResponse,
  type CollaborationPreferencesResponse,
  type AddUserFeedbackRequest,
  type AddUserFeedbackResponse,
  type CreateHandoffRequest,
  type CreateHandoffResponse,
  type CreatePaneRequest,
  type CreatePaneResponse,
  type CreatePatrolRequest,
  type CreateTaskRequest,
  type CreateWebhookRequest,
  type CreateWorkspaceRequest,
  type DaemonHealth,
  type DeletePatrolResponse,
  type DeleteResponse,
  type ExportPrResponse,
  type ExportTaskPrRequest,
  type ExternalPrActionRequest,
  type GenerateTeamDraftRequest,
  type GenerateTeamDraftResponse,
  type GetAdapterModelsResponse,
  type InspectRepoResponse,
  type InstallCliAndSkillsRequest,
  type InstallCliAndSkillsResponse,
  type ListAlertsResponse,
  type WorkspaceRecoveryResponse,
  type WorkspacesAttentionResponse,
  type ListHandoffsResponse,
  type ListPanesResponse,
  type ListPatrolsResponse,
  type ListTasksResponse,
  type ListWebhooksResponse,
  type ListWorkspacesResponse,
  type MergePreviewResponse,
  type MergeTaskRequest,
  type MergeTaskResponse,
  type PaneBufferResponse,
  type PaneRuntimeResponse,
  type PaneQueueResponse,
  type PatrolDryRunResponse,
  type PatrolResponse,
  type PatrolRunResponse,
  type PrPreviewResponse,
  type RecordReviewRequest,
  type ResolveUserFeedbackRequest,
  type ResolveUserFeedbackResponse,
  type RecordReviewResponse,
  type ResolveCommandsRequest,
  type ResolveCommandsResponse,
  type ScheduleExternalPrReviewRequest,
  type ScheduleExternalPrReviewResponse,
  type SendPaneMessageRequest,
  type SendPaneMessageResponse,
  type SendWorkspaceDigestRequest,
  type SendWorkspaceDigestResponse,
  type SquadTemplate,
  type SyncExternalPrStatusResponse,
  type TaskAttachment,
  type TaskAttachmentSource,
  type TaskDetailResponse,
  type TaskDiffResponse,
  type TaskResponse,
  type TaskCreationResponse,
  type TestWebhookResponse,
  type TransferTaskRequest,
  type TransferTaskResponse,
  type TrustRepoConfigRequest,
  type RepoConfigReview,
  type UpdateCollaborationPreferencesRequest,
  type UpdatePaneRequest,
  type UpdatePatrolRequest,
  type UpdateTaskRequest,
  type UpdateWebhookRequest,
  type UpdateWorkspaceRequest,
  type UploadAttachmentResponse,
  type VerifyTaskResponse,
  type WebhookResponse,
  type WorkspaceConfig,
  type WorkspaceDigestResponse,
  type WorkspaceFileContentQuery,
  type WorkspaceFileContentResponse,
  type WorkspaceFileSearchQuery,
  type WorkspaceFileSearchResponse,
  type WorkspaceFilesQuery,
  type WorkspaceFilesResponse,
  type WorkspaceGitChangesResponse,
  type WorkspaceGitCommitDetailQuery,
  type WorkspaceGitCommitDetailResponse,
  type WorkspaceGitCommitsQuery,
  type WorkspaceGitCommitsResponse,
  type WorkspaceResponse,
  type WorkspaceReadScope,
  type WorkspaceSnapshotResponse,
} from '@24hours/shared';
import { normalizeAdapters, type DetectedAdapter } from '../utils/format';

export class ApiClientError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function isTaskCheckoutError(error: unknown) {
  return error instanceof ApiClientError && (error.code === 'WORKTREE_CHANGED' || error.code === 'TASK_NOT_FOUND');
}

export interface AdaptersCatalogResult {
  adapters: DetectedAdapter[];
  templates: SquadTemplate[];
}

export class DaemonApiClient {
  private baseUrl: string;
  private authToken: string;
  private configListeners = new Set<() => void>();
  private unauthorizedListeners = new Set<(path: string) => void>();

  constructor(baseUrl: string, authToken = '') {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.authToken = authToken;
  }

  setConfig(baseUrl: string, authToken = ''): void {
    const nextUrl = baseUrl.replace(/\/+$/, '');
    const nextToken = authToken;
    const changed = this.baseUrl !== nextUrl || this.authToken !== nextToken;
    this.baseUrl = nextUrl;
    this.authToken = nextToken;
    if (changed) {
      for (const listener of this.configListeners) {
        try {
          listener();
        } catch {
          // ignore listener errors
        }
      }
    }
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  getAuthToken(): string {
    return this.authToken;
  }

  onConfigChange(listener: () => void): () => void {
    this.configListeners.add(listener);
    return () => {
      this.configListeners.delete(listener);
    };
  }

  onUnauthorized(listener: (path: string) => void): () => void {
    this.unauthorizedListeners.add(listener);
    return () => {
      this.unauthorizedListeners.delete(listener);
    };
  }

  private notifyUnauthorized(path: string): void {
    const normalizedPath = path.split('?')[0] ?? path;
    if (normalizedPath === API_ROUTES.AUTH_LOGIN) return;
    for (const listener of this.unauthorizedListeners) {
      try {
        listener(normalizedPath);
      } catch {
        // ignore listener errors
      }
    }
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    if (this.authToken.trim().length > 0) {
      headers.set('Authorization', `Bearer ${this.authToken.trim()}`);
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      credentials: init.credentials ?? 'same-origin',
      headers,
    });

    const contentType = res.headers.get('content-type') ?? '';
    const isJson = contentType.includes('application/json');
    const data = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '');

    if (!res.ok) {
      if (res.status === 401) {
        this.notifyUnauthorized(path);
      }
      const errBody = data as ApiErrorResponse | null;
      const code = errBody?.error?.code ?? `HTTP_${res.status}`;
      const message =
        errBody?.error?.message ??
        (typeof data === 'string' && data.trim() ? data.trim() : res.statusText || 'Request failed');
      throw new ApiClientError(res.status, code, message, errBody?.error?.details);
    }

    return data as T;
  }

  // --- Health, Auth & Adapters ---

  getAuthSession(): Promise<AuthSessionResponse> {
    return this.request<AuthSessionResponse>(API_ROUTES.AUTH_SESSION, { cache: 'no-store', signal: AbortSignal.timeout(5_000) });
  }

  login(token: string): Promise<AuthSessionResponse> {
    return this.request<AuthSessionResponse>(API_ROUTES.AUTH_LOGIN, {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
  }

  logout(): Promise<AuthLogoutResponse> {
    return this.request<AuthLogoutResponse>(API_ROUTES.AUTH_LOGOUT, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({}),
    });
  }

  createWsTicket(): Promise<AuthWsTicketResponse> {
    return this.request<AuthWsTicketResponse>(API_ROUTES.AUTH_WS_TICKET, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  getHealth(): Promise<DaemonHealth> {
    return this.request<DaemonHealth>(API_ROUTES.HEALTH, { cache: 'no-store' });
  }

  async getAdapters(refresh = false): Promise<AdaptersCatalogResult> {
    const qs = refresh ? '?refresh=1' : '';
    const raw = await this.request<Record<string, unknown>>(`${API_ROUTES.ADAPTERS}${qs}`);
    const adapters = normalizeAdapters(raw);
    const templates = Array.isArray(raw.templates) ? (raw.templates as SquadTemplate[]) : [];
    return { adapters, templates };
  }

  getAdapterModels(adapterId: AdapterId, refresh = false): Promise<GetAdapterModelsResponse> {
    const path = API_ROUTES.adapterModels(adapterId);
    return this.request<GetAdapterModelsResponse>(refresh ? `${path}?refresh=1` : path);
  }

  getCliInstallStatus(): Promise<CliInstallStatusResponse> {
    return this.request<CliInstallStatusResponse>(API_ROUTES.CLI_INSTALL_STATUS, {
      cache: 'no-store',
    });
  }

  installCliAndSkills(
    payload: InstallCliAndSkillsRequest,
  ): Promise<InstallCliAndSkillsResponse> {
    return this.request<InstallCliAndSkillsResponse>(API_ROUTES.CLI_INSTALL, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // --- Collaboration preferences ---

  getCollaborationPreferences(): Promise<CollaborationPreferencesResponse> {
    return this.request<CollaborationPreferencesResponse>(API_ROUTES.COLLABORATION_PREFERENCES, {
      cache: 'no-store',
    });
  }

  updateCollaborationPreferences(
    payload: UpdateCollaborationPreferencesRequest,
  ): Promise<CollaborationPreferencesResponse> {
    return this.request<CollaborationPreferencesResponse>(API_ROUTES.COLLABORATION_PREFERENCES, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  resolveCommands(payload: ResolveCommandsRequest): Promise<ResolveCommandsResponse> {
    return this.request<ResolveCommandsResponse>(API_ROUTES.COMMAND_RESOLVE, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // --- Workspaces ---

  async listWorkspaces(): Promise<ListWorkspacesResponse> {
    const result = await this.request<ListWorkspacesResponse>(API_ROUTES.WORKSPACES, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!Array.isArray(result?.workspaces)) throw new Error('Invalid daemon workspace list');
    return result;
  }

  async workspacesAttention(signal: AbortSignal): Promise<WorkspacesAttentionResponse> {
    const report = await this.request<WorkspacesAttentionResponse>(API_ROUTES.WORKSPACES_ATTENTION, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!Array.isArray(report?.workspaces) || !report.workspaces.every(ws => Array.isArray(ws?.items))) {
      throw new Error('Invalid workspace attention report');
    }
    return report;
  }

  inspectRepo(repoPath: string): Promise<InspectRepoResponse> {
    return this.request<InspectRepoResponse>(API_ROUTES.WORKSPACES_INSPECT_REPO, {
      method: 'POST',
      body: JSON.stringify({ repoPath }),
      signal: AbortSignal.timeout(15_000),
    });
  }

  generateTeamDraft(payload: GenerateTeamDraftRequest): Promise<GenerateTeamDraftResponse> {
    return this.request<GenerateTeamDraftResponse>(API_ROUTES.TEAM_DRAFTS, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  applyTeamDraft(payload: ApplyTeamDraftRequest): Promise<ApplyTeamDraftResponse> {
    return this.request<ApplyTeamDraftResponse>(API_ROUTES.TEAM_DRAFTS_APPLY, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async reviewRepoConfig(workspaceId: string, signal: AbortSignal, sourceRevision?: string): Promise<RepoConfigReview> {
    const query = sourceRevision ? '?source=' + encodeURIComponent(sourceRevision) : '';
    const result = await this.request<RepoConfigReview>(API_ROUTES.workspaceTrustConfig(workspaceId) + query, {
      cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (result?.workspaceId !== workspaceId || !/^(?:missing|[a-f0-9]{64})$/.test(result.repoConfigRevision) ||
        typeof result.hasRepoConfig !== 'boolean' || typeof result.autoStartPanes !== 'boolean' ||
        (sourceRevision && (result.repoConfigRevision !== sourceRevision || typeof result.source !== 'string'))) {
      throw new Error('Unexpected repository configuration preview.');
    }
    return result;
  }

  async trustRepoConfig(workspaceId: string, trust: boolean, repoConfigRevision?: string): Promise<WorkspaceConfig> {
    const payload: TrustRepoConfigRequest = { trust, repoConfigRevision };
    const res = await this.request<WorkspaceResponse | WorkspaceConfig>(
      API_ROUTES.workspaceTrustConfig(workspaceId),
      {
        method: 'POST', signal: AbortSignal.timeout(15_000),
        body: JSON.stringify(payload),
      },
    );
    return 'workspace' in res ? res.workspace : res;
  }

  async createWorkspace(payload: CreateWorkspaceRequest): Promise<WorkspaceConfig> {
    const res = await this.request<WorkspaceResponse | WorkspaceConfig>(API_ROUTES.WORKSPACES, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return 'workspace' in res ? res.workspace : res;
  }

  async getWorkspaceSnapshot(workspaceId: string, signal?: AbortSignal): Promise<WorkspaceSnapshotResponse> {
    const raw = await this.request<Partial<WorkspaceSnapshotResponse>>(
      `${API_ROUTES.workspace(workspaceId)}?view=active&includeArchived=true`,
      { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000) },
    );
    const workspace = raw.workspace as WorkspaceConfig;

    // Fetch any missing slices defensively if daemon returns a partial workspace response
    const [panesRes, tasksRes, handoffsRes, patrolsRes, alertsRes] = await Promise.all([
      raw.panes
        ? Promise.resolve({ panes: raw.panes })
        : this.listPanes(workspaceId).catch(() => ({ panes: [] })),
      raw.tasks
        ? Promise.resolve({ tasks: raw.tasks })
        : this.listTasks(workspaceId, true).catch(() => ({ tasks: [] })),
      raw.handoffs
        ? Promise.resolve({ handoffs: raw.handoffs, total: raw.handoffTotal })
        : this.listHandoffs(workspaceId).catch(
            (): ListHandoffsResponse => ({ handoffs: [] }),
          ),
      (raw.patrols ?? workspace.patrols) && raw.recentPatrolRuns
        ? Promise.resolve<ListPatrolsResponse>({
            patrols: raw.patrols ?? workspace.patrols,
            recentRuns: raw.recentPatrolRuns,
            patrolStats24h: raw.patrolStats24h,
          })
        : this.listPatrols(workspaceId).catch((): ListPatrolsResponse => ({ patrols: [], recentRuns: [] })),
      raw.alerts
        ? Promise.resolve({ alerts: raw.alerts })
        : this.listAlerts(workspaceId).catch(() => ({ alerts: [] })),
    ]);
    const patrolStats24h = patrolsRes.patrolStats24h ?? raw.patrolStats24h;

    return {
      workspace,
      panes: panesRes.panes,
      tasks: tasksRes.tasks,
      taskHistory: raw.taskHistory,
      handoffs: handoffsRes.handoffs,
      outstandingDeliveries: raw.outstandingDeliveries,
      ...(typeof handoffsRes.total === 'number' ? { handoffTotal: handoffsRes.total } : {}),
      patrols: patrolsRes.patrols,
      recentPatrolRuns: patrolsRes.recentRuns,
      ...(patrolStats24h ? { patrolStats24h } : {}),
      alerts: alertsRes.alerts,
      unackedAlertCount: raw.unackedAlertCount,
    };
  }

  updateWorkspace(
    workspaceId: string,
    payload: UpdateWorkspaceRequest,
  ): Promise<WorkspaceResponse> {
    return this.request<WorkspaceResponse>(API_ROUTES.workspace(workspaceId), {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  deleteWorkspace(workspaceId: string): Promise<DeleteResponse> {
    return this.request<DeleteResponse>(API_ROUTES.workspace(workspaceId), {
      method: 'DELETE',
    });
  }

  private async readWorkspacePath<T extends WorkspaceReadScope & { workspaceId: string }>(
    workspaceId: string,
    route: string,
    params: URLSearchParams,
    { paneId, taskId, signal }: WorkspaceReadScope & { signal?: AbortSignal },
  ): Promise<T> {
    if (paneId !== undefined) params.set('paneId', paneId);
    if (taskId !== undefined) params.set('taskId', taskId);
    const response = await this.request<T>(route + (params.size ? `?${params}` : ''), { signal, cache: 'no-store' });
    // An older daemon may ignore an unknown query and return the main checkout.
    if (taskId !== undefined && (response?.taskId !== taskId || response.workspaceId !== workspaceId || response.paneId !== undefined)) {
      throw new ApiClientError(409, 'WORKTREE_CHANGED', 'Cannot verify the selected task checkout.');
    }
    return response;
  }

  listWorkspaceFiles(
    workspaceId: string,
    opts: WorkspaceFilesQuery & { signal?: AbortSignal } = {},
  ): Promise<WorkspaceFilesResponse> {
    const params = new URLSearchParams();
    if (opts.path !== undefined) params.set('path', opts.path);
    if (opts.maxEntries !== undefined) params.set('maxEntries', String(opts.maxEntries));
    return this.readWorkspacePath(workspaceId, API_ROUTES.workspaceFiles(workspaceId), params, opts);
  }

  readWorkspaceFileContent(
    workspaceId: string,
    opts: WorkspaceFileContentQuery & { signal?: AbortSignal },
  ): Promise<WorkspaceFileContentResponse> {
    const params = new URLSearchParams({ path: opts.path });
    if (opts.maxBytes !== undefined) params.set('maxBytes', String(opts.maxBytes));
    if (typeof opts.offsetBytes === 'number' && opts.offsetBytes > 0) params.set('offsetBytes', String(opts.offsetBytes));
    return this.readWorkspacePath(workspaceId, API_ROUTES.workspaceFileContent(workspaceId), params, opts);
  }

  searchWorkspaceFiles(
    workspaceId: string,
    opts: WorkspaceFileSearchQuery & { signal?: AbortSignal },
  ): Promise<WorkspaceFileSearchResponse> {
    const params = new URLSearchParams({ q: opts.q });
    if (opts.path !== undefined) params.set('path', opts.path);
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    return this.readWorkspacePath(workspaceId, API_ROUTES.workspaceFilesSearch(workspaceId), params, opts);
  }

  getWorkspaceGitChanges(
    workspaceId: string,
    opts: WorkspaceReadScope & { file?: string; files?: string[]; previewId?: string; maxBytes?: number; maxLines?: number; signal?: AbortSignal } = {},
  ): Promise<WorkspaceGitChangesResponse> {
    const params = new URLSearchParams();
    if (opts.file) params.set('file', opts.file);
    for (const path of opts.files ?? []) params.append('file', path);
    if (opts.previewId) params.set('previewId', opts.previewId);
    if (typeof opts.maxBytes === 'number') params.set('maxBytes', String(opts.maxBytes));
    if (typeof opts.maxLines === 'number') params.set('maxLines', String(opts.maxLines));
    return this.readWorkspacePath(workspaceId, API_ROUTES.workspaceGitChanges(workspaceId), params, opts);
  }

  getWorkspaceGitCommits(
    workspaceId: string,
    opts: WorkspaceGitCommitsQuery & { signal?: AbortSignal } = {},
  ): Promise<WorkspaceGitCommitsResponse> {
    const params = new URLSearchParams();
    if (typeof opts.limit === 'number') params.set('limit', String(opts.limit));
    if (typeof opts.skip === 'number') params.set('skip', String(opts.skip));
    if (opts.scope) params.set('scope', opts.scope);
    return this.readWorkspacePath(workspaceId, API_ROUTES.workspaceGitCommits(workspaceId), params, opts);
  }

  getWorkspaceGitCommitDetail(
    workspaceId: string,
    sha: string,
    opts: WorkspaceGitCommitDetailQuery & { signal?: AbortSignal } = {},
  ): Promise<WorkspaceGitCommitDetailResponse> {
    const params = new URLSearchParams();
    if (opts.file) params.set('file', opts.file);
    if (typeof opts.maxBytes === 'number') params.set('maxBytes', String(opts.maxBytes));
    if (typeof opts.maxLines === 'number') params.set('maxLines', String(opts.maxLines));
    return this.readWorkspacePath(workspaceId, API_ROUTES.workspaceGitCommitDetail(workspaceId, sha), params, opts);
  }

  // --- Panes ---

  listPanes(workspaceId: string): Promise<ListPanesResponse> {
    return this.request<ListPanesResponse>(API_ROUTES.panes(workspaceId));
  }

  createPane(workspaceId: string, payload: CreatePaneRequest): Promise<CreatePaneResponse> {
    return this.request<CreatePaneResponse>(API_ROUTES.panes(workspaceId), {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  updatePane(
    workspaceId: string,
    paneId: string,
    payload: UpdatePaneRequest,
  ): Promise<{ pane?: unknown; runtime?: unknown }> {
    return this.request(API_ROUTES.pane(workspaceId, paneId), {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  deletePane(workspaceId: string, paneId: string): Promise<DeleteResponse> {
    return this.request<DeleteResponse>(API_ROUTES.pane(workspaceId, paneId), {
      method: 'DELETE',
    });
  }

  startPane(workspaceId: string, paneId: string): Promise<PaneRuntimeResponse> {
    return this.request<PaneRuntimeResponse>(API_ROUTES.paneStart(workspaceId, paneId), {
      method: 'POST',
    });
  }

  stopPane(workspaceId: string, paneId: string): Promise<PaneRuntimeResponse> {
    return this.request<PaneRuntimeResponse>(API_ROUTES.paneStop(workspaceId, paneId), {
      method: 'POST',
    });
  }

  restartPane(workspaceId: string, paneId: string): Promise<PaneRuntimeResponse> {
    return this.request<PaneRuntimeResponse>(API_ROUTES.paneRestart(workspaceId, paneId), {
      method: 'POST',
    });
  }

  interruptPane(workspaceId: string, paneId: string): Promise<PaneRuntimeResponse> {
    return this.request<PaneRuntimeResponse>(API_ROUTES.paneInterrupt(workspaceId, paneId), {
      method: 'POST',
    });
  }

  async paneQueue(workspaceId: string, paneId: string, signal: AbortSignal): Promise<PaneQueueResponse> {
    const result = await this.request<PaneQueueResponse>(API_ROUTES.paneQueue(workspaceId, paneId), {
      cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (result?.workspaceId !== workspaceId || result.paneId !== paneId || !Array.isArray(result.items)) {
      throw new Error('Invalid pane queue response');
    }
    return result;
  }

  async getHandoff(workspaceId: string, handoffId: string, signal?: AbortSignal): Promise<SendPaneMessageResponse> {
    const timeout = AbortSignal.timeout(5_000);
    const result = await this.request<SendPaneMessageResponse>(API_ROUTES.handoff(workspaceId, handoffId), {
      cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (result?.handoff?.workspaceId !== workspaceId || result.handoff.id !== handoffId) {
      throw new Error('Unexpected handoff receipt');
    }
    return result;
  }

  async checkHandoff(workspaceId: string, handoffId: string, payload: CheckHandoffRequest) {
    const response = await this.request<SendPaneMessageResponse>(API_ROUTES.handoff(workspaceId, handoffId), {
      method: 'PATCH', body: JSON.stringify(payload), signal: AbortSignal.timeout(8_000),
    });
    const item = response?.handoff;
    if (item?.workspaceId !== workspaceId || item.id !== handoffId || item.taskId !== payload.taskId ||
        item.deliveryStatus !== 'unconfirmed' || Boolean(item.deliveryCheckedAt) !== payload.checked ||
        item.deliveryVersion !== payload.expectedVersion + 1) throw new Error('Unexpected handoff check result');
    return response;
  }

  withdrawHandoff(workspaceId: string, paneId: string, handoffId: string): Promise<SendPaneMessageResponse> {
    return this.request(API_ROUTES.queuedHandoff(workspaceId, paneId, handoffId), {
      method: 'DELETE', signal: AbortSignal.timeout(10_000),
    });
  }

  sendPaneMessage(
    workspaceId: string,
    paneId: string,
    payload: SendPaneMessageRequest,
  ): Promise<SendPaneMessageResponse> {
    return this.request<SendPaneMessageResponse>(API_ROUTES.paneSend(workspaceId, paneId), {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  getPaneBuffer(workspaceId: string, paneId: string, lines = 500): Promise<PaneBufferResponse> {
    return this.request<PaneBufferResponse>(
      `${API_ROUTES.paneBuffer(workspaceId, paneId)}?lines=${lines}`,
    );
  }

  // --- Tasks & Handoffs ---

  getHistoryTasks(workspaceId: string, ids: string[], signal: AbortSignal): Promise<ListTasksResponse> {
    const query = new URLSearchParams({ includeArchived: 'true' });
    for (const id of ids) query.append('id', id);
    return this.request(`${API_ROUTES.tasks(workspaceId)}?${query}`, { signal });
  }

  listTasks(workspaceId: string, includeArchived = true): Promise<ListTasksResponse> {
    const qs = includeArchived ? '?includeArchived=true' : '';
    return this.request<ListTasksResponse>(`${API_ROUTES.tasks(workspaceId)}${qs}`);
  }

  async createTask(workspaceId: string, payload: CreateTaskRequest): Promise<TaskCreationResponse> {
    const { clientRequestId } = payload;
    const { baseUrl, authToken } = this;
    const valid = (result: TaskCreationResponse) => result?.task?.workspaceId === workspaceId && Boolean(result.task.id);
    try {
      const result = await this.request<TaskCreationResponse>(API_ROUTES.tasks(workspaceId), {
        method: 'POST',
        ...(clientRequestId ? { headers: { 'Idempotency-Key': clientRequestId }, signal: AbortSignal.timeout(15_000) } : {}),
        body: JSON.stringify(payload),
      });
      if (!valid(result)) throw new Error('Unexpected create task result');
      return result;
    } catch (reason) {
      if (!clientRequestId || this.baseUrl !== baseUrl || this.authToken !== authToken ||
          (reason instanceof ApiClientError && reason.status < 500 && reason.status !== 408)) throw reason;
      // The daemon may have committed the task before the connection failed.
      // Read once, without another create or a search by ambiguous title.
      const saved = await this.findCreatedTask(workspaceId, clientRequestId).catch(() => null);
      if (!saved || !valid(saved)) throw reason;
      return saved;
    }
  }

  async findCreatedTask(workspaceId: string, key: string, signal?: AbortSignal): Promise<TaskCreationResponse> {
    const timeout = AbortSignal.timeout(5_000);
    const result = await this.request<TaskCreationResponse>(API_ROUTES.taskCreation(workspaceId), {
      headers: { 'Idempotency-Key': key }, cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (result?.recovered !== true || result.task?.workspaceId !== workspaceId || !result.task.id) {
      throw new Error('Unexpected task creation receipt');
    }
    return result;
  }

  scheduleExternalPrReview(
    workspaceId: string, payload: ScheduleExternalPrReviewRequest,
  ): Promise<ScheduleExternalPrReviewResponse> {
    return this.request<ScheduleExternalPrReviewResponse>(API_ROUTES.externalPrReview(workspaceId), {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  runExternalPrAction(workspaceId: string, taskId: string, payload: ExternalPrActionRequest): Promise<TaskResponse> {
    return this.request<TaskResponse>(API_ROUTES.taskExternalPrAction(workspaceId, taskId), {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  syncExternalPrStatus(workspaceId: string, taskId: string): Promise<SyncExternalPrStatusResponse> {
    return this.request<SyncExternalPrStatusResponse>(API_ROUTES.taskExternalPrSync(workspaceId, taskId), { method: 'POST' });
  }

  saveProjectNote(workspaceId: string, input: ProjectNoteInput): Promise<ProjectNote> {
    return this.request(API_ROUTES.memory(workspaceId), { method: 'POST', body: JSON.stringify(input) });
  }

  reviewProjectNote(workspaceId: string, id: string, action: 'confirm' | 'archive', expectedRevision: number, headSha?: string): Promise<ProjectNote> {
    return this.request(API_ROUTES.note(workspaceId, id) + '/' + action, {
      method: 'POST', body: JSON.stringify({ expectedRevision, headSha }),
    });
  }

  reviewIntake(workspaceId: string, document: IntakeResult['document'], stamp?: string): Promise<IntakeResult> {
    return this.request(API_ROUTES.intake(workspaceId), { method: 'POST', body: JSON.stringify(
      stamp ? { stage: 'confirm', document, stamp } : { stage: 'preview', document },
    ) });
  }

  getDeliveryAudit(workspaceId: string, hours: 24 | 168, signal?: AbortSignal, page: DeliveryAuditPage = {}): Promise<DeliveryAudit> {
    return this.request(API_ROUTES.deliveryAudit(workspaceId) + auditPageQuery(hours, page), { cache: 'no-store', signal });
  }

  getDeliveryRecords(workspaceId: string, kind: DeliveryRecords['kind'], query: string, before?: string,
    signal?: AbortSignal): Promise<DeliveryRecords> {
    const params = new URLSearchParams({ kind });
    if (query) params.set('q', query);
    if (before) params.set('before', before);
    return this.request(API_ROUTES.deliveryRecords(workspaceId) + '?' + params, { cache: 'no-store', signal });
  }

  getDelivery(workspaceId: string, hours: 24 | 168, signal?: AbortSignal): Promise<DeliveryOverview> {
    return this.request(API_ROUTES.delivery(workspaceId) + '?hours=' + hours, { cache: 'no-store', signal });
  }

  getPlan(workspaceId: string, id: string, signal?: AbortSignal): Promise<PlanReceipt> {
    const timeout = AbortSignal.timeout(15_000);
    return this.request(API_ROUTES.plan(workspaceId, id), {
      cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  }

  getPlanEvidence(workspaceId: string, id: string, signal: AbortSignal): Promise<PlanEvidence> {
    return this.request(API_ROUTES.plan(workspaceId, id) + '/evidence', {
      cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    });
  }

  getNextPlanStep(workspaceId: string, id: string, signal?: AbortSignal): Promise<PlanStepPreview> {
    const timeout = AbortSignal.timeout(15_000);
    return this.request(API_ROUTES.plan(workspaceId, id) + '/next', {
      cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  }

  managePlan(workspaceId: string, id: string, request: { expectedControlVersion?: number } & (
    { action: 'advance'; stepId: string; baseSha: string; previewStamp: string } | { action: 'pause' | 'resume' })): Promise<PlanReceipt> {
    const { action, ...data } = request;
    return this.request(API_ROUTES.plan(workspaceId, id) + '/' + action, {
      method: 'POST', body: JSON.stringify(data), signal: AbortSignal.timeout(45_000),
    });
  }

  getResources(workspaceId: string, skills: string[] = [], channel?: string, signal?: AbortSignal): Promise<ResourceReport> {
    const query = new URLSearchParams();
    for (const skill of skills) query.append('skill', skill);
    if (channel) query.set('channel', channel);
    return this.request(API_ROUTES.resources(workspaceId) + '?' + query, { cache: 'no-store', signal });
  }

  editResource(workspaceId: string, id: string, patch: ResourceUpdate): Promise<{
    workspaceId: string; paneId: string; profile: ResourceProfile;
  }> {
    return this.request(API_ROUTES.resource(workspaceId, id), { method: 'PATCH', body: JSON.stringify(patch) });
  }

  getOrder(workspaceId: string, externalId: string, signal?: AbortSignal): Promise<OrderReceipt> {
    return this.request(API_ROUTES.order(workspaceId, externalId), { cache: 'no-store', signal });
  }

  getOrderInput(workspaceId: string, externalId: string, signal?: AbortSignal): Promise<OrderBasePreview> {
    return this.request(API_ROUTES.order(workspaceId, externalId) + '/input', { cache: 'no-store', signal });
  }

  manageOrder(workspaceId: string, externalId: string, request:
    | ({ action: 'confirm-base'; confirmHumanApproval: true } & OrderBaseConfirmation)
    | { action: 'start'; attemptId: string }
    | { action: 'retry-review'; attemptId: string; handoffId: string }
    | ({ action: 'resolve'; confirmHumanApproval: true } & OrderDecision)
    | ({ action: 'retry' } & OrderRetry),
  ): Promise<OrderReceipt> {
    const { action, ...payload } = request;
    return this.request(API_ROUTES.order(workspaceId, externalId) + '/' + action, {
      method: 'POST', body: JSON.stringify(payload),
    });
  }

  getTaskDetail(workspaceId: string, taskId: string): Promise<TaskDetailResponse> {
    return this.request<TaskDetailResponse>(API_ROUTES.task(workspaceId, taskId));
  }

  updateTask(
    workspaceId: string,
    taskId: string,
    payload: UpdateTaskRequest,
  ): Promise<TaskResponse> {
    return this.request<TaskResponse>(API_ROUTES.task(workspaceId, taskId), {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  deleteTask(workspaceId: string, taskId: string): Promise<DeleteResponse> {
    return this.request<DeleteResponse>(API_ROUTES.task(workspaceId, taskId), {
      method: 'DELETE',
    });
  }

  transferTask(workspaceId: string, taskId: string, payload: TransferTaskRequest): Promise<TransferTaskResponse> {
    return this.request<TransferTaskResponse>(API_ROUTES.taskTransfer(workspaceId, taskId), {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  handoffTask(
    workspaceId: string,
    taskId: string,
    payload: CreateHandoffRequest,
  ): Promise<CreateHandoffResponse> {
    return this.request<CreateHandoffResponse>(API_ROUTES.taskHandoff(workspaceId, taskId), {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  verifyTask(workspaceId: string, taskId: string): Promise<VerifyTaskResponse> {
    return this.request<VerifyTaskResponse>(API_ROUTES.taskVerify(workspaceId, taskId), {
      method: 'POST',
    });
  }

  async recordReview(
    workspaceId: string,
    taskId: string,
    payload: RecordReviewRequest,
  ): Promise<RecordReviewResponse> {
    const { baseUrl, authToken } = this;
    const key = payload.clientRequestId;
    try {
      const saved = await this.request<RecordReviewResponse>(API_ROUTES.taskReview(workspaceId, taskId), {
        method: 'POST',
        body: JSON.stringify(payload),
        ...(key ? { headers: { 'Idempotency-Key': key }, signal: AbortSignal.timeout(20_000) } : {}),
      });
      if (!saved?.verdict || saved.task?.id !== taskId || saved.task.workspaceId !== workspaceId ||
          (saved.clientRequestId !== undefined && saved.clientRequestId !== key)) {
        throw new Error('Unexpected review response');
      }
      return saved;
    } catch (error) {
      if (!key || baseUrl !== this.baseUrl || authToken !== this.authToken ||
          (error instanceof ApiClientError && error.status < 500 && error.status !== 408)) throw error;
      try {
        return await this.getReviewReceipt(workspaceId, taskId, key);
      } catch (readError) {
        if (readError instanceof ApiClientError && readError.code === 'REVIEW_RECEIPT_NOT_FOUND') throw readError;
        throw new ApiClientError(0, 'REVIEW_RESULT_UNKNOWN', 'The review could not be confirmed.');
      }
    }
  }

  async getReviewReceipt(workspaceId: string, taskId: string, key: string, signal?: AbortSignal): Promise<RecordReviewResponse> {
    const timeout = AbortSignal.timeout(5_000);
    const receipt = await this.request<RecordReviewResponse>(API_ROUTES.taskReview(workspaceId, taskId), {
      cache: 'no-store', headers: { 'Idempotency-Key': key },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!receipt?.recovered || receipt.clientRequestId !== key || !receipt.verdict ||
        receipt.task?.id !== taskId || receipt.task.workspaceId !== workspaceId) {
      throw new Error('Unexpected review receipt');
    }
    return receipt;
  }

  private async postFeedback(
    workspaceId: string, taskId: string, path: string,
    payload: AddUserFeedbackRequest | ResolveUserFeedbackRequest,
    matches: (entry: UserFeedbackEntry) => boolean,
  ): Promise<AddUserFeedbackResponse | ResolveUserFeedbackResponse> {
    const { baseUrl, authToken } = this;
    try {
      const result = await this.request<AddUserFeedbackResponse | ResolveUserFeedbackResponse>(path, {
        method: 'POST', body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000),
      });
      if (!result?.feedback?.id || result.task?.id !== taskId || result.task.workspaceId !== workspaceId) {
        throw new Error('Unexpected feedback receipt');
      }
      return result;
    } catch (reason) {
      if (baseUrl !== this.baseUrl || authToken !== this.authToken ||
          (reason instanceof ApiClientError && reason.status < 500 && reason.status !== 408)) throw reason;
      // Fetch the exact task once. Never use text alone to identify a
      // submission or repeat a write when a response may have been lost.
      const read = await this.request<TaskDetailResponse>(API_ROUTES.task(workspaceId, taskId), {
        cache: 'no-store', signal: AbortSignal.timeout(5_000),
      }).catch(() => null);
      const task = read?.task;
      if (!task || task.id !== taskId || task.workspaceId !== workspaceId ||
          baseUrl !== this.baseUrl || authToken !== this.authToken) throw reason;
      const feedback = getTaskUserFeedback(task).find(matches);
      if (!feedback) throw reason;
      return { task, feedback };
    }
  }

  addUserFeedback(
    workspaceId: string,
    taskId: string,
    payload: AddUserFeedbackRequest,
  ): Promise<AddUserFeedbackResponse> {
    const id = payload.clientRequestId && feedbackIdForRequest(payload.clientRequestId);
    return this.postFeedback(workspaceId, taskId, API_ROUTES.taskFeedback(workspaceId, taskId), payload,
      entry => entry.id === id && entry.text === payload.text && entry.kind === payload.kind);
  }

  resolveUserFeedback(
    workspaceId: string,
    taskId: string,
    feedbackId: string,
    payload: ResolveUserFeedbackRequest,
  ): Promise<ResolveUserFeedbackResponse> {
    return this.postFeedback(workspaceId, taskId, API_ROUTES.taskFeedbackResolve(workspaceId, taskId, feedbackId),
      payload, entry => {
        const receipt = entry.resolution;
        return entry.id === feedbackId && receipt?.resolvedBy.type === 'human' &&
          receipt.headSha === payload.headSha && receipt.conclusion === payload.conclusion.trim() &&
          receipt.evidence === payload.evidence.trim();
      });
  }

  getMergePreview(workspaceId: string, taskId: string): Promise<MergePreviewResponse> {
    return this.request<MergePreviewResponse>(API_ROUTES.taskMergePreview(workspaceId, taskId));
  }

  async getTaskDiff(
    workspaceId: string,
    taskId: string,
    fileOrOpts?: string | { file?: string; maxBytes?: number; maxLines?: number },
  ): Promise<TaskDiffResponse> {
    const params = new URLSearchParams();
    if (typeof fileOrOpts === 'string') {
      if (fileOrOpts.trim()) params.set('file', fileOrOpts);
    } else if (fileOrOpts) {
      if (fileOrOpts.file?.trim()) params.set('file', fileOrOpts.file);
      if (typeof fileOrOpts.maxBytes === 'number') params.set('maxBytes', String(fileOrOpts.maxBytes));
      if (typeof fileOrOpts.maxLines === 'number') params.set('maxLines', String(fileOrOpts.maxLines));
    }
    const qs = params.toString();
    const path = `${API_ROUTES.taskDiff(workspaceId, taskId)}${qs ? `?${qs}` : ''}`;
    const res = await this.request<TaskDiffResponse | { diff: TaskDiffResponse }>(path);
    return 'diff' in res && res.diff ? res.diff : (res as TaskDiffResponse);
  }

  async mergeTask(
    workspaceId: string,
    taskId: string,
    payload: MergeTaskRequest,
  ): Promise<MergeTaskResponse> {
    const { baseUrl, authToken } = this;
    try {
      const response = await this.request<MergeTaskResponse>(API_ROUTES.taskMerge(workspaceId, taskId), {
        method: 'POST', body: JSON.stringify(payload),
      });
      if (response?.result?.taskId !== taskId || response.task?.id !== taskId || response.task.workspaceId !== workspaceId) {
        throw new Error('Unexpected merge result');
      }
      return response;
    } catch (error) {
      if (baseUrl !== this.baseUrl || authToken !== this.authToken ||
          (error instanceof ApiClientError && error.status < 500 && error.status !== 408)) throw error;
      // A dropped reply does not authorize another merge. The recorded
      // source, target, strategy and result must all match this operation.
      const detail = await this.request<TaskDetailResponse>(API_ROUTES.task(workspaceId, taskId), {
        cache: 'no-store', signal: AbortSignal.timeout(8_000),
      }).catch(() => null);
      if (baseUrl !== this.baseUrl || authToken !== this.authToken) throw error;
      if (detail?.task?.id === taskId && detail.task.workspaceId === workspaceId) {
        const receipt = detail.mergeReceipt ??
          localMergeReceipt(detail.task, detail.events?.find(event => event.type === 'merged'));
        if (receipt?.ok && receipt.taskId === taskId && receipt.pushed === false &&
            detail.task.status === 'done' && normalizeFullGitSha(receipt.mergedSha) &&
            receipt.mergedSha === detail.task.mergedSha && receipt.headSha === payload.expectedHeadSha &&
            receipt.strategy === (payload.strategy ?? 'merge') &&
            (!payload.expectedTargetBranch || receipt.targetBranch === payload.expectedTargetBranch) &&
            (!payload.expectedTargetSha || receipt.targetBefore === payload.expectedTargetSha ||
              receipt.mergedSha === payload.expectedTargetSha)) {
          return { task: detail.task, result: receipt, recovered: true };
        }
      }
      throw new ApiClientError(0, 'MERGE_RESULT_UNKNOWN', 'The local merge result could not be confirmed.');
    }
  }

  getTaskPrPreview(
    workspaceId: string,
    taskId: string,
    opts?: { remote?: string; base?: string },
  ): Promise<PrPreviewResponse> {
    const params = new URLSearchParams();
    if (opts?.remote?.trim()) params.set('remote', opts.remote.trim());
    if (opts?.base?.trim()) params.set('base', opts.base.trim());
    const qs = params.toString();
    return this.request<PrPreviewResponse>(
      `${API_ROUTES.taskPrPreview(workspaceId, taskId)}${qs ? `?${qs}` : ''}`,
      { cache: 'no-store' },
    );
  }

  exportTaskPr(
    workspaceId: string,
    taskId: string,
    payload: ExportTaskPrRequest,
  ): Promise<ExportPrResponse> {
    return this.request<ExportPrResponse>(API_ROUTES.taskExportPr(workspaceId, taskId), {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  listHandoffs(
    workspaceId: string,
    opts?: { taskId?: string; limit?: number; offset?: number; beforeId?: string },
  ): Promise<ListHandoffsResponse> {
    const params = new URLSearchParams();
    if (opts?.taskId) params.set('taskId', opts.taskId);
    if (typeof opts?.limit === 'number') params.set('limit', String(opts.limit));
    if (opts?.beforeId) params.set('beforeId', opts.beforeId);
    else if (typeof opts?.offset === 'number') params.set('offset', String(opts.offset));
    const qs = params.toString();
    return this.request<ListHandoffsResponse>(
      `${API_ROUTES.handoffs(workspaceId)}${qs ? `?${qs}` : ''}`,
    );
  }

  // --- Patrols ---

  listPatrols(workspaceId: string): Promise<ListPatrolsResponse> {
    return this.request<ListPatrolsResponse>(API_ROUTES.patrols(workspaceId));
  }

  createPatrol(workspaceId: string, payload: CreatePatrolRequest): Promise<PatrolResponse> {
    return this.request<PatrolResponse>(API_ROUTES.patrols(workspaceId), {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  updatePatrol(
    workspaceId: string,
    patrolId: string,
    payload: UpdatePatrolRequest,
  ): Promise<PatrolResponse> {
    return this.request<PatrolResponse>(API_ROUTES.patrol(workspaceId, patrolId), {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  deletePatrol(workspaceId: string, patrolId: string): Promise<DeletePatrolResponse> {
    return this.request<DeletePatrolResponse>(API_ROUTES.patrol(workspaceId, patrolId), {
      method: 'DELETE',
    });
  }

  runPatrolNow(workspaceId: string, patrolId: string): Promise<PatrolRunResponse> {
    return this.request<PatrolRunResponse>(API_ROUTES.patrolRun(workspaceId, patrolId), {
      method: 'POST',
    });
  }

  async previewPatrolRun(workspaceId: string, patrolId: string): Promise<PatrolDryRunResponse> {
    const result = await this.request<unknown>(API_ROUTES.patrolRun(workspaceId, patrolId), {
      method: 'POST',
      body: JSON.stringify({ dryRun: true }),
    });
    if (!isPatrolDryRunResponse(result)) throw new Error('Invalid patrol preview response.');
    return result;
  }

  // --- Alerts ---

  workspaceRecovery(workspaceId: string, quality: boolean, signal: AbortSignal): Promise<WorkspaceRecoveryResponse> {
    return this.request(API_ROUTES.recovery(workspaceId) + (quality ? '?quality=true' : ''), { signal });
  }

  listAlerts(workspaceId: string, beforeId?: string): Promise<ListAlertsResponse> {
    return this.request<ListAlertsResponse>(API_ROUTES.alerts(workspaceId) + (beforeId ? '?beforeId=' + encodeURIComponent(beforeId) : ''));
  }

  ackAllAlerts(workspaceId: string, beforeId: string): Promise<ListAlertsResponse> {
    return this.request<ListAlertsResponse>(API_ROUTES.alertsAckAll(workspaceId) + '?beforeId=' + encodeURIComponent(beforeId), { method: 'POST', body: '{}' });
  }

  ackAlert(workspaceId: string, alertId: string): Promise<AlertResponse> {
    return this.request<AlertResponse>(API_ROUTES.alertAck(workspaceId, alertId), {
      method: 'POST',
    });
  }

  // --- Autonomous Delivery Morning Digest ---

  getWorkspaceDigest(
    workspaceId: string,
    sinceHours?: number,
  ): Promise<WorkspaceDigestResponse> {
    const query =
      sinceHours !== undefined
        ? `?sinceHours=${encodeURIComponent(String(sinceHours))}`
        : '';
    return this.request<WorkspaceDigestResponse>(
      `${API_ROUTES.workspaceDigest(workspaceId)}${query}`,
    );
  }

  sendWorkspaceDigest(
    workspaceId: string,
    body: SendWorkspaceDigestRequest = {},
  ): Promise<SendWorkspaceDigestResponse> {
    return this.request<SendWorkspaceDigestResponse>(
      API_ROUTES.workspaceDigestSend(workspaceId),
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
  }

  // --- Remote / Web Attachments ---

  async uploadAttachment(input: {
    data: Blob | Uint8Array | ArrayBuffer;
    name: string;
    mimeType?: string;
    source?: TaskAttachmentSource;
  }): Promise<TaskAttachment> {
    const byteLength = input.data instanceof Blob ? input.data.size : input.data.byteLength;
    if (byteLength === 0) {
      throw new ApiClientError(400, 'EMPTY_ATTACHMENT', 'Attachment upload body is empty.');
    }
    if (byteLength > MAX_ATTACHMENT_UPLOAD_BYTES) {
      throw new ApiClientError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Attachment exceeds the ${Math.round(MAX_ATTACHMENT_UPLOAD_BYTES / (1024 * 1024))} MB upload limit.`,
      );
    }

    const mimeType = input.mimeType?.trim() || '';
    const headers: Record<string, string> = {
      'Content-Type': mimeType || 'application/octet-stream',
      'X-Attachment-Name': encodeURIComponent(input.name || 'attachment'),
      'X-Attachment-Source': input.source === 'clipboard' ? 'clipboard' : 'local',
    };
    if (mimeType) {
      headers['X-Attachment-Mime'] = encodeURIComponent(mimeType);
    }

    const body: BodyInit =
      input.data instanceof Blob
        ? input.data
        : input.data instanceof ArrayBuffer
          ? new Uint8Array(input.data)
          : new Uint8Array(input.data);

    const res = await this.request<UploadAttachmentResponse>(API_ROUTES.ATTACHMENTS_UPLOAD, {
      method: 'POST',
      headers,
      body,
    });
    return res.attachment;
  }

  async fetchAttachmentContent(filePath: string): Promise<{
    blob: Blob;
    contentType: string;
    contentDisposition: string | null;
  }> {
    const headers = new Headers();
    if (this.authToken.trim().length > 0) {
      headers.set('Authorization', `Bearer ${this.authToken.trim()}`);
    }
    const res = await fetch(
      `${this.baseUrl}${API_ROUTES.ATTACHMENTS_CONTENT}?path=${encodeURIComponent(filePath)}`,
      { method: 'GET', credentials: 'same-origin', headers },
    );
    if (!res.ok) {
      if (res.status === 401) {
        this.notifyUnauthorized(API_ROUTES.ATTACHMENTS_CONTENT);
      }
      const contentType = res.headers.get('content-type') ?? '';
      const isJson = contentType.includes('application/json');
      const data = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '');
      const errBody = data as ApiErrorResponse | null;
      const code = errBody?.error?.code ?? `HTTP_${res.status}`;
      const message =
        errBody?.error?.message ??
        (typeof data === 'string' && data.trim() ? data.trim() : res.statusText || 'Request failed');
      throw new ApiClientError(res.status, code, message, errBody?.error?.details);
    }
    return {
      blob: await res.blob(),
      contentType: res.headers.get('content-type') || 'application/octet-stream',
      contentDisposition: res.headers.get('content-disposition'),
    };
  }

  async headAttachmentContent(filePath: string): Promise<{ ok: boolean; status: number }> {
    const headers = new Headers();
    if (this.authToken.trim().length > 0) {
      headers.set('Authorization', `Bearer ${this.authToken.trim()}`);
    }
    const res = await fetch(
      `${this.baseUrl}${API_ROUTES.ATTACHMENTS_CONTENT}?path=${encodeURIComponent(filePath)}`,
      { method: 'HEAD', credentials: 'same-origin', headers },
    );
    if (res.status === 401) {
      this.notifyUnauthorized(API_ROUTES.ATTACHMENTS_CONTENT);
    }
    return { ok: res.ok, status: res.status };
  }

  // --- Outbound Webhooks ---

  listWebhooks(): Promise<ListWebhooksResponse> {
    return this.request<ListWebhooksResponse>(API_ROUTES.WEBHOOKS, { cache: 'no-store' });
  }

  createWebhook(payload: CreateWebhookRequest): Promise<WebhookResponse> {
    return this.request<WebhookResponse>(API_ROUTES.WEBHOOKS, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  updateWebhook(webhookId: string, payload: UpdateWebhookRequest): Promise<WebhookResponse> {
    return this.request<WebhookResponse>(API_ROUTES.webhook(webhookId), {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  deleteWebhook(webhookId: string): Promise<DeleteResponse> {
    return this.request<DeleteResponse>(API_ROUTES.webhook(webhookId), {
      method: 'DELETE',
    });
  }

  testWebhook(webhookId: string): Promise<TestWebhookResponse> {
    return this.request<TestWebhookResponse>(API_ROUTES.webhookTest(webhookId), {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }
}

export const apiClient = new DaemonApiClient('');
