import type { StateCreator } from 'zustand';
import type {
  AdapterId,
  Alert,
  ApplyTeamDraftRequest,
  ApplyTeamDraftResponse,
  AuthSessionResponse,
  CreateHandoffRequest,
  CreatePaneRequest,
  CreatePatrolRequest,
  CreateTaskRequest,
  CreateWebhookRequest,
  CreateWorkspaceRequest,
  CustomizableShortcutId,
  DaemonHealth,
  GetAdapterModelsResponse,
  HandoffEvent,
  InspectRepoResponse,
  PaneRuntimeState,
  PatrolConfig,
  PatrolRun,
  PatrolStats24h,
  RecordReviewRequest,
  ScheduleExternalPrReviewRequest,
  SendPaneMessageRequest,
  ShortcutBinding,
  ShortcutOverrides,
  SquadTemplate,
  Task,
  TeamDraftMode,
  WorkspaceSnapshotResponse,
  TestWebhookResponse,
  TransferTaskRequest,
  TransferTaskResponse,
  UpdatePaneRequest,
  UpdatePatrolRequest,
  UpdateTaskRequest,
  UpdateWebhookRequest,
  UpdateWorkspaceRequest,
  WebhookTarget,
  WorkspaceConfig,
  WorkspaceAttentionItem,
  WorkspaceRuntimeSummary,
  WsServerEvent,
} from '@24hours/shared';
import type { WsConnectionStatus } from '../api/ws';
import type { DetectedAdapter } from '../utils/format';
import type { AttentionTarget } from '../utils/attention';
import type { AdapterPreferences } from '../utils/adapterPreferences';
import type { Locale } from '../i18n/types';
import type { ThemeAppearance, ThemePresetId } from '../theme/presets';
import type { TerminalFontWeightPreference } from '../utils/platform';
import type {
  DaemonBridgeInfo,
  MachineProfile,
  MachineRuntimeState,
  MachineStateChangeEvent,
  NavViewId,
  NotificationTarget,
  SaveMachineInput,
  SelectMachineResult,
  SshConfigHostCandidate,
  SshDiscoveryResult,
} from '../vite-env';

export type ThemeMode = ThemeAppearance;
export type PaneLayoutMode = 'autopilot' | 'split3' | 'split2' | 'grid';
export type CompanionDrawerTab = 'changes' | 'files' | 'commits' | 'gate';
export type TaskDrawerAction = 'feedback' | 'merge' | 'advisor' | 'verdict';

export type SettingsTabId =
  | 'general'
  | 'prompts'
  | 'shortcuts'
  | 'workspaces'
  | 'adapters'
  | 'daemon'
  | 'webhooks'
  | 'squad'
  | 'policy';

export interface RendererWorkspaceSummary extends WorkspaceRuntimeSummary {
  taskHistory?: WorkspaceSnapshotResponse['taskHistory'];
  /** Unacknowledged alert count tracked across snapshots and live cross-workspace alert events. */
  unackedAlertCount?: number;
  /** Cached alerts for cross-workspace global bell/popover display. */
  alerts?: Alert[];
}

export interface ExplicitPaneFocusSignal {
  paneId: string;
  seq: number;
  claimResize?: boolean;
}

export interface DeliveryNotice {
  workspaceId: string;
  id: string;
  deliveryVersion?: number;
  isTaskHandoff?: boolean;
  escalated?: boolean;
  manualEscalation?: boolean;
  review?: boolean;
}

export interface ToastItem {
  id: string;
  title: string;
  description?: string;
  tone: 'info' | 'success' | 'warning' | 'error';
  dedupKey?: string;
  /** While visible, follow this receipt without creating more notifications. */
  receipt?: DeliveryNotice;
  alert?: Alert;
}

export type TerminalMinimumContrastRatio = 1 | 4.5 | 7;
export type TerminalRendererMode = 'auto' | 'webgl' | 'dom';

export interface AdapterModelsState {
  loading: boolean;
  refreshing?: boolean;
  result?: GetAdapterModelsResponse;
  error?: string;
  expiresAt?: number;
}

export const MAX_WARM_WORKSPACES = 6;

export interface WorkspacePaneViewState {
  focusedPaneId: string | null;
  activeWorkspaceTabId: string | null;
  activePaneTab: string | null;
  maximizedPaneId: string | null;
  splitComparePaneId: string | null;
  changesDrawerOpen: boolean;
  companionDrawerTab: CompanionDrawerTab;
}

export type PaneLifecycleAction = 'start' | 'stop' | 'restart' | 'interrupt';
export type PendingPaneActions = Partial<Record<string, PaneLifecycleAction>>;

/** Versioned delivery fields only. Keep the history page and its cursor intact. */
export type ReceiptUpdates = ReadonlyMap<string, Pick<HandoffEvent,
  'deliveryStatus' | 'deliveryVersion' | 'deliveryCheckedAt' | 'writePending' | 'deliveredAt' | 'deliveryError' | 'error'>>;

export interface WarmWorkspaceStageSnapshot {
  workspace: WorkspaceConfig;
  panes: PaneRuntimeState[];
  tasks: Task[];
  handoffs: HandoffEvent[];
  handoffsTotal: number | null;
  /** Complete active set, including updates that fall outside the history page. */
  outstandingDeliveries?: WorkspaceSnapshotResponse['outstandingDeliveries'];
  receiptUpdates?: ReceiptUpdates;
  patrols: PatrolConfig[];
  recentPatrolRuns: PatrolRun[];
  patrolStats24h?: PatrolStats24h;
  alerts: Alert[];
  unseenCompletedPaneIds: string[];
  pendingPaneActions: PendingPaneActions;
  viewState: WorkspacePaneViewState;
}

export type BoardSourceFilter = 'all' | 'manual' | 'patrol' | 'cli' | 'agent';
export type BoardStatusFilter = 'all' | 'inbox' | 'active' | 'review' | 'ready' | 'done';

export interface BoardFilterPreset {
  workspaceId: string;
  source?: BoardSourceFilter;
  status?: BoardStatusFilter;
  seq: number;
}

export interface AppState {
  // UI Shell
  theme: ThemeMode;
  themePreset: ThemePresetId;
  locale: Locale;
  activeView: NavViewId;
  settingsTab: SettingsTabId;
  settingsGuardrailsDirty: boolean;
  guardrailsDiscardSeq: number;
  pendingSettingsNavigation: (() => void) | null;
  pendingSquadNewPane: boolean;
  railCollapsed: boolean;
  sidebarResizing: boolean;
  companionDrawerResizing: boolean;
  windowFullScreen: boolean;
  paneLayout: PaneLayoutMode;
  activePaneTab: string | null;
  activeWorkspaceTabId: string | null;
  splitComparePaneId: string | null;
  workspaceTabOrder: Record<string, string[]>;
  changesDrawerOpen: boolean;
  companionDrawerTab: CompanionDrawerTab;
  uiFontSize: number;
  uiFontFamily: string;
  terminalFontSize: number;
  terminalFontFamily: string;
  terminalLineHeight: number;
  terminalFontWeight: TerminalFontWeightPreference;
  terminalMinContrast: TerminalMinimumContrastRatio;
  terminalRenderer: TerminalRendererMode;
  focusedPaneId: string | null;
  explicitPaneFocus: ExplicitPaneFocusSignal | null;
  explicitPatrolsFocusSeq: number;
  boardFilterPreset: BoardFilterPreset | null;
  maximizedPaneId: string | null;
  selectedTaskId: string | null;
  /** Mounted task details can originate from either the board or Delivery. */
  visibleTaskDrawer?: { taskId: string; workspaceId: string };
  taskDrawerRequest: { taskId: string; action: TaskDrawerAction } | null;
  newWorkspaceModalOpen: boolean;
  teamDraftModalMode: TeamDraftMode | null;
  workspaceSetupPath: string;
  addMachineModalOpen: boolean;
  editingMachine: MachineProfile | null;
  alertsPopoverOpen: boolean;
  paneQueueTarget: { workspaceId: string; paneId: string; handoffId?: string } | null;
  shortcutsModalOpen: boolean;
  shortcutOverrides: ShortcutOverrides;
  toasts: ToastItem[];

  // Connection & Catalog
  daemonUrl: string;
  authToken: string;
  daemonInfo: DaemonBridgeInfo | null;
  machines: MachineProfile[];
  activeMachineId: string;
  machineRuntime: MachineRuntimeState;
  sshCandidates: SshConfigHostCandidate[];
  sshAvailable: boolean;
  sshDiscoveryLoading: boolean;
  sshConfigPath: string;
  machineSwitching: boolean;
  health: DaemonHealth | null;
  webAuthSession: AuthSessionResponse | null;
  webSessionExit: 'pending' | 'unconfirmed' | 'signedOut' | 'expired' | null;
  wsStatus: WsConnectionStatus;
  /** Internal flag tracking whether WS disconnected/reconnected and needs a workspace resync on connect. */
  _wsNeedsResync: boolean;
  adapters: DetectedAdapter[];
  adaptersLoading: boolean;
  adaptersError: string | null;
  adapterPreferences: AdapterPreferences;
  adapterModels: ReadonlyMap<AdapterId, AdapterModelsState>;
  templates: SquadTemplate[];

  // Workspace Data
  loadingWorkspaces: boolean;
  workspaceListError: 'workspaceLoad.accessDenied' | 'workspaceLoad.unavailable' | null;
  loadingSnapshot: boolean;
  workspaces: WorkspaceConfig[];
  workspaceSummaries: Record<string, RendererWorkspaceSummary>;
  /** LRU order (oldest -> newest) of up to MAX_WARM_WORKSPACES kept mounted as warm terminal stages. */
  warmWorkspaceIds: string[];
  /** Per-workspace isolated snapshots & view states for warm terminal stages. */
  warmWorkspaceSnapshots: Record<string, WarmWorkspaceStageSnapshot>;
  paneStatusSince: Record<string, number>;
  unseenCompletedPaneIds: string[];
  activeWorkspaceId: string | null;
  activeWorkspace: WorkspaceConfig | null;
  panes: PaneRuntimeState[];
  pendingPaneActions: PendingPaneActions;
  tasks: Task[];
  handoffs: HandoffEvent[];
  handoffsTotal: number | null;
  /** Complete active set, including updates that fall outside the history page. */
  outstandingDeliveries?: WorkspaceSnapshotResponse['outstandingDeliveries'];
  receiptUpdates?: ReceiptUpdates;
  patrols: PatrolConfig[];
  recentPatrolRuns: PatrolRun[];
  patrolStats24h?: PatrolStats24h;
  alerts: Alert[];
  webhooks: WebhookTarget[];
  webhooksLoading: boolean;

  // Actions: UI
  setTheme: (presetId: ThemePresetId) => void;
  setThemePreset: (presetId: ThemePresetId) => void;
  toggleTheme: () => void;
  setLocale: (locale: Locale) => void;
  setActiveView: (view: NavViewId) => void;
  setSettingsTab: (tab: SettingsTabId) => void;
  setSettingsGuardrailsDirty: (dirty: boolean) => void;
  requestSettingsNavigation: (action: () => void) => boolean;
  confirmPendingSettingsNavigation: () => void;
  cancelPendingSettingsNavigation: () => void;
  openSettingsTab: (tab: SettingsTabId) => void;
  openAddPaneInSettings: () => void;
  consumePendingSquadNewPane: () => void;
  toggleRailCollapsed: () => void;
  setSidebarResizing: (resizing: boolean) => void;
  setCompanionDrawerResizing: (resizing: boolean) => void;
  setWindowFullScreen: (fullScreen: boolean) => void;
  setPaneLayout: (layout: PaneLayoutMode) => void;
  setActivePaneTab: (tab: string | null) => void;
  selectWorkspaceTab: (tabId: string) => void;
  setSplitComparePaneId: (paneId: string | null) => void;
  reorderWorkspaceTabs: (fromTabId: string, toTabId: string) => void;
  reorderWorkspaces: (fromId: string, toId: string, edge: 'before' | 'after') => void;
  moveWorkspaceOrder: (workspaceId: string, direction: 'up' | 'down') => void;
  setChangesDrawerOpen: (open: boolean) => void;
  toggleChangesDrawer: () => void;
  openCompanionDrawer: (tab: CompanionDrawerTab) => void;
  toggleCompanionDrawer: (tab: CompanionDrawerTab) => void;
  setUiFontSize: (size: number) => void;
  adjustUiFontSize: (delta: number) => void;
  resetUiFontSize: () => void;
  setUiFontFamily: (fontFamily: string) => void;
  resetUiFontFamily: () => void;
  setTerminalFontSize: (size: number) => void;
  adjustTerminalFontSize: (delta: number) => void;
  resetTerminalFontSize: () => void;
  setTerminalFontFamily: (fontFamily: string) => void;
  resetTerminalFontFamily: () => void;
  setTerminalLineHeight: (lineHeight: number) => void;
  adjustTerminalLineHeight: (delta: number) => void;
  resetTerminalLineHeight: () => void;
  setTerminalFontWeight: (weight: TerminalFontWeightPreference) => void;
  resetTerminalFontWeight: () => void;
  setTerminalMinContrast: (ratio: TerminalMinimumContrastRatio) => void;
  resetTerminalMinContrast: () => void;
  setTerminalRenderer: (mode: TerminalRendererMode) => void;
  togglePinAdapter: (adapterId: string) => void;
  moveAdapterOrder: (
    adapterId: string,
    direction: 'up' | 'down',
    visibleGroupIds: readonly string[],
  ) => void;
  setAdapterHidden: (adapterId: string, hidden: boolean) => void;
  resetAdapterPreferences: () => void;
  jumpToPane: (paneId: string) => void;
  navigateToWorkspace: (workspaceId: string | undefined, navigate: () => void) => Promise<void>;
  jumpToWorkspacePane: (workspaceId: string, paneId: string) => Promise<void>;
  focusPane: (paneId: string, switchView?: boolean) => void;
  toggleMaximizePane: (paneId: string) => void;
  clearUnseenCompletedPane: (paneId: string) => void;
  jumpToNextAttentionItem: () => AttentionTarget | null;
  setSelectedTaskId: (taskId: string | null, action?: TaskDrawerAction) => void;
  consumeTaskDrawerRequest: () => void;
  openBoardWithFilters: (filters: { source?: BoardSourceFilter; status?: BoardStatusFilter }) => void;
  consumeBoardFilterPreset: (seq: number) => void;
  scheduleExternalPrReview: (workspaceId: string, payload: ScheduleExternalPrReviewRequest) => Promise<Task | null>;
  loadMoreHandoffs: (pageSize?: number) => Promise<{ loaded: number; hasMore: boolean }>;
  setNewWorkspaceModalOpen: (open: boolean, repoPath?: string) => void;
  openTeamDraftModal: (mode: TeamDraftMode, repoPath?: string) => void;
  closeTeamDraftModal: () => void;
  openAddMachineModal: (machine?: MachineProfile | null) => void;
  closeAddMachineModal: () => void;
  setAlertsPopoverOpen: (open: boolean) => void;
  setPaneQueueTarget: (target: AppState['paneQueueTarget']) => void;
  setShortcutsModalOpen: (open: boolean) => void;
  setShortcutBinding: (id: CustomizableShortcutId, binding: ShortcutBinding | null) => void;
  replaceShortcutBinding: (
    id: CustomizableShortcutId,
    binding: ShortcutBinding,
    conflictId: CustomizableShortcutId,
  ) => void;
  resetShortcutBinding: (id: CustomizableShortcutId) => void;
  resetAllShortcuts: () => void;
  pushToast: (toast: Omit<ToastItem, 'id'>) => void;
  dismissToast: (id: string) => void;
  handleNotificationTarget: (target: NotificationTarget & { attentionKind?: WorkspaceAttentionItem['kind'] }) => Promise<void>;

  // Actions: Connection & Sync
  setDaemonInfo: (info: DaemonBridgeInfo | null) => void;
  setDaemonTarget: (
    daemonUrl: string,
    authToken?: string,
    options?: { persistToDesktop?: boolean; silent?: boolean },
  ) => Promise<void>;
  syncMachines: () => Promise<void>;
  discoverSshHosts: () => Promise<SshDiscoveryResult | null>;
  selectMachine: (
    machineId: string,
    options?: { silent?: boolean },
  ) => Promise<SelectMachineResult | null>;
  saveMachine: (
    input: SaveMachineInput,
    options?: { connect?: boolean; silent?: boolean },
  ) => Promise<{
    machine: MachineProfile;
    runtime: MachineRuntimeState;
    connected: boolean;
    connectionAttempted: boolean;
  } | null>;
  removeMachine: (machineId: string) => Promise<boolean>;
  reconnectMachine: (options?: { silent?: boolean }) => Promise<SelectMachineResult | null>;
  handleMachineStateChange: (event: MachineStateChangeEvent) => void;
  setWsStatus: (status: WsConnectionStatus) => void;
  fetchAuthSession: () => Promise<AuthSessionResponse | null>;
  logoutWebSession: (options?: { reload?: boolean }) => Promise<void>;
  handleSessionExpired: (options?: { reload?: boolean }) => boolean;
  fetchHealth: () => Promise<DaemonHealth | null>;
  fetchAdapters: (refresh?: boolean) => Promise<void>;
  fetchAdapterModels: (adapterId: AdapterId, refresh?: boolean) => Promise<void>;
  fetchWorkspaces: () => Promise<void>;
  refreshWorkspaceSummaries: () => Promise<void>;
  selectWorkspace: (
    workspaceId: string | null,
    options?: { skipDraftGuard?: boolean },
  ) => Promise<void>;
  refreshActiveWorkspace: () => Promise<void>;
  handleWsEvent: (event: WsServerEvent) => void;

  // Actions: Domain CRUD
  inspectRepo: (repoPath: string) => Promise<InspectRepoResponse>;
  trustRepoConfig: (workspaceId: string, trust: boolean, repoConfigRevision?: string) => Promise<WorkspaceConfig | null>;
  createWorkspace: (payload: CreateWorkspaceRequest) => Promise<WorkspaceConfig>;
  applyTeamDraft: (payload: ApplyTeamDraftRequest) => Promise<ApplyTeamDraftResponse>;
  updateWorkspace: (payload: UpdateWorkspaceRequest) => Promise<void>;
  renameWorkspace: (workspaceId: string, name: string) => Promise<void>;
  deleteWorkspace: (workspaceId: string) => Promise<void>;

  createPane: (payload: CreatePaneRequest) => Promise<void>;
  updatePane: (paneId: string, payload: UpdatePaneRequest) => Promise<void>;
  batchUpdatePaneTabs: (
    updates: Array<{ paneId: string; tab?: string | null }>,
    toastTitle?: string,
  ) => Promise<void>;
  deletePane: (paneId: string) => Promise<void>;
  paneAction: (paneId: string, action: PaneLifecycleAction) => Promise<void>;
  sendPaneMessage: (paneId: string, payload: SendPaneMessageRequest) => Promise<HandoffEvent | null>;

  createTask: (payload: CreateTaskRequest, workspaceId?: string, feedback?: 'inline') => Promise<Task | null>;
  updateTask: (taskId: string, payload: UpdateTaskRequest) => Promise<Task | null>;
  deleteTask: (taskId: string) => Promise<void>;
  transferTask: (taskId: string, payload: TransferTaskRequest) => Promise<TransferTaskResponse>;
  handoffTask: (taskId: string, payload: CreateHandoffRequest, workspaceId?: string, feedback?: 'inline') => Promise<boolean>;
  recordReview: (taskId: string, payload: RecordReviewRequest) => Promise<boolean | 'unconfirmed' | 'missing'>;
  checkReviewReceipt: (taskId: string, requestId: string, signal: AbortSignal) => Promise<'recorded' | 'missing' | 'unconfirmed'>;

  createPatrol: (payload: CreatePatrolRequest) => Promise<void>;
  updatePatrol: (patrolId: string, payload: UpdatePatrolRequest) => Promise<void>;
  deletePatrol: (patrolId: string) => Promise<void>;
  runPatrolNow: (patrolId: string) => Promise<PatrolRun | null>;

  ackAlert: (alertId: string, workspaceId?: string) => Promise<void>;
  ackAllAlerts: (onAcknowledged?: (workspaceId: string, changed: ReadonlyMap<string, Alert>) => void) => Promise<void>;

  fetchWebhooks: () => Promise<WebhookTarget[]>;
  createWebhook: (payload: CreateWebhookRequest) => Promise<WebhookTarget>;
  updateWebhook: (webhookId: string, payload: UpdateWebhookRequest) => Promise<WebhookTarget>;
  deleteWebhook: (webhookId: string) => Promise<boolean>;
  testWebhook: (webhookId: string) => Promise<TestWebhookResponse>;
}

export type AppSliceCreator<T> = StateCreator<AppState, [], [], T>;
