import { create } from 'zustand';
import {
  DEFAULT_DAEMON_URL,
  SQUAD_TEMPLATES,
  type Alert,
  type CreateHandoffRequest,
  type CreatePaneRequest,
  type CreatePatrolRequest,
  type CreateTaskRequest,
  type CreateWorkspaceRequest,
  type DaemonHealth,
  type HandoffEvent,
  type InspectRepoResponse,
  type PaneRuntimeState,
  type PatrolConfig,
  type PatrolRun,
  type RecordReviewRequest,
  type SendPaneMessageRequest,
  type SquadTemplate,
  type Task,
  type UpdatePaneRequest,
  type UpdatePatrolRequest,
  type UpdateTaskRequest,
  type UpdateWorkspaceRequest,
  type WorkspaceConfig,
  type WsServerEvent,
} from '@24hours/shared';
import { apiClient, ApiClientError } from '../api/client';
import { wsClient, type WsConnectionStatus } from '../api/ws';
import type { DetectedAdapter } from '../utils/format';
import { extractAndStripUrlToken } from '../utils/urlToken';
import {
  LOCALE_STORAGE_KEY,
  resolveInitialLocale,
  type Locale,
} from '../i18n/types';
import type { NavViewId, NotificationTarget } from '../vite-env';

export type ThemeMode = 'dark' | 'light';
export type PaneLayoutMode = 'autopilot' | 'split3' | 'split2' | 'grid';
export type SettingsTabId = 'general' | 'adapters' | 'daemon' | 'squad' | 'policy';

export interface ToastItem {
  id: string;
  title: string;
  description?: string;
  tone: 'info' | 'success' | 'warning' | 'error';
  dedupKey?: string;
}

const MAX_TOASTS = 3;
const TOAST_DEDUP_WINDOW_MS = 4000;
const DESKTOP_NOTIF_DEDUP_WINDOW_MS = 10_000;
const recentToastKeys = new Map<string, number>();
const recentDesktopNotifKeys = new Map<string, number>();

const DESKTOP_NOTIFY_ALERT_KINDS: ReadonlySet<Alert['kind']> = new Set([
  'merge_ready',
  'review_escalated',
  'pane_exited',
  'pane_stalled',
  'human_input_needed',
]);

const VALID_NAV_VIEWS: ReadonlySet<string> = new Set(['panes', 'board', 'patrols', 'settings']);

const STORAGE_KEYS = {
  theme: '24hours:theme',
  locale: LOCALE_STORAGE_KEY,
  daemonUrl: '24hours:daemonUrl',
  authToken: '24hours:authToken',
  activeWorkspaceId: '24hours:activeWorkspaceId',
  paneLayout: '24hours:paneLayout',
  railCollapsed: '24hours:railCollapsed',
  terminalFontSize: '24hours:terminalFontSize',
} as const;

export const DEFAULT_TERMINAL_FONT_SIZE = 13;
export const MIN_TERMINAL_FONT_SIZE = 10;
export const MAX_TERMINAL_FONT_SIZE = 22;

function clampTerminalFontSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_TERMINAL_FONT_SIZE;
  return Math.max(MIN_TERMINAL_FONT_SIZE, Math.min(MAX_TERMINAL_FONT_SIZE, Math.round(size)));
}

function getPaneTabName(tab?: string | null): string {
  const trimmed = tab?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : 'Default';
}

function resolveActiveTabAfterWorkspaceSync(
  workspace: WorkspaceConfig | null,
  currentActiveTab: string | null,
): string | null {
  if (!workspace || !currentActiveTab) return null;
  const groups = new Set((workspace.panes ?? []).map((p) => getPaneTabName(p.tab)));
  if (groups.size <= 1) return null;
  return groups.has(currentActiveTab) ? currentActiveTab : null;
}

function resolveTabForPaneJump(
  workspace: WorkspaceConfig | null,
  paneId: string,
  currentActiveTab: string | null,
): string | null {
  if (!workspace) return currentActiveTab;
  const panes = workspace.panes ?? [];
  const groups = new Set(panes.map((p) => getPaneTabName(p.tab)));
  if (groups.size <= 1) return null;
  const target = panes.find((p) => p.id === paneId);
  return target ? getPaneTabName(target.tab) : currentActiveTab;
}

function readStorage(key: string): string | null {
  try {
    return typeof window !== 'undefined' && window.localStorage
      ? window.localStorage.getItem(key)
      : null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // ignore storage quota errors
  }
}

function resolveInitialDaemonUrl(): string {
  if (typeof window === 'undefined') return DEFAULT_DAEMON_URL;

  // 1. Electron preload bridge takes precedence when available
  const bridge = window.twentyFourHours;
  if (bridge) {
    const fromBridge = bridge.daemonUrl || bridge.getDaemonUrl?.();
    if (fromBridge && fromBridge.trim()) return fromBridge.trim().replace(/\/+$/, '');
  }

  // 2. Query string override (?daemon=http://...)
  const params = new URLSearchParams(window.location.search);
  const queryDaemon = params.get('daemon');
  if (queryDaemon && queryDaemon.trim()) {
    return queryDaemon.trim().replace(/\/+$/, '');
  }

  // 3. Saved user override in localStorage
  const saved = readStorage(STORAGE_KEYS.daemonUrl);
  if (saved && saved.trim()) {
    return saved.trim().replace(/\/+$/, '');
  }

  // 4. Remote browser served directly by the 24hours daemon (not Vite dev server on 5173)
  const origin = window.location.origin;
  if (
    origin.startsWith('http://') ||
    origin.startsWith('https://')
  ) {
    const port = window.location.port;
    if (port !== '5173' && port !== '4173') {
      return origin.replace(/\/+$/, '');
    }
  }

  return DEFAULT_DAEMON_URL;
}

function resolveInitialAuthToken(): string {
  if (typeof window === 'undefined') return '';

  // Extract ?token= / #token= on startup, persist to localStorage, and erase from the URL bar immediately
  let urlToken: string | null = null;
  if (window.location?.href) {
    const extracted = extractAndStripUrlToken(window.location.href);
    if (extracted.cleanedUrl !== window.location.href) {
      try {
        window.history?.replaceState?.(null, '', extracted.cleanedUrl);
      } catch {
        // ignore history API errors in restricted environments
      }
    }
    if (extracted.token) {
      urlToken = extracted.token;
      writeStorage(STORAGE_KEYS.authToken, extracted.token);
    }
  }

  if (window.twentyFourHours?.authToken) return window.twentyFourHours.authToken;
  if (urlToken) return urlToken;
  return readStorage(STORAGE_KEYS.authToken) ?? '';
}

function shouldEmitDesktopNotification(): boolean {
  if (typeof document === 'undefined') return true;
  if (document.hidden) return true;
  if (typeof document.hasFocus === 'function') {
    return !document.hasFocus();
  }
  return false;
}

function emitDesktopNotification(
  title: string,
  body: string,
  target: NotificationTarget,
  dedupKey: string,
  onClickTarget: (target: NotificationTarget) => void,
): void {
  if (!shouldEmitDesktopNotification()) return;

  const now = Date.now();
  const prevTs = recentDesktopNotifKeys.get(dedupKey);
  if (prevTs !== undefined && now - prevTs < DESKTOP_NOTIF_DEDUP_WINDOW_MS) {
    return;
  }
  recentDesktopNotifKeys.set(dedupKey, now);
  if (recentDesktopNotifKeys.size > 50) {
    for (const [k, ts] of recentDesktopNotifKeys) {
      if (now - ts >= DESKTOP_NOTIF_DEDUP_WINDOW_MS) recentDesktopNotifKeys.delete(k);
    }
  }

  const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
  if (bridge?.showNotification) {
    void bridge.showNotification(title, body, target);
    return;
  }

  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    try {
      const notif = new Notification(title, { body });
      notif.onclick = () => {
        try {
          if (typeof window !== 'undefined') window.focus?.();
        } catch {
          // ignore focus restrictions
        }
        onClickTarget(target);
        try {
          notif.close();
        } catch {
          // ignore close errors
        }
      };
    } catch {
      // ignore Notification constructor errors in restricted browsers
    }
  }
}

function resolveInitialTheme(): ThemeMode {
  const saved = readStorage(STORAGE_KEYS.theme);
  return saved === 'light' ? 'light' : 'dark';
}

function resolveInitialTerminalFontSize(): number {
  const saved = readStorage(STORAGE_KEYS.terminalFontSize);
  if (!saved) return DEFAULT_TERMINAL_FONT_SIZE;
  return clampTerminalFontSize(Number(saved));
}

function applyThemeToDocument(theme: ThemeMode): void {
  if (typeof document === 'undefined') return;
  document.documentElement.classList.toggle('dark', theme === 'dark');
}

function applyLocaleToDocument(locale: Locale): void {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = locale;
}

export interface AppState {
  // UI Shell
  theme: ThemeMode;
  locale: Locale;
  activeView: NavViewId;
  settingsTab: SettingsTabId;
  railCollapsed: boolean;
  paneLayout: PaneLayoutMode;
  activePaneTab: string | null;
  terminalFontSize: number;
  focusedPaneId: string | null;
  maximizedPaneId: string | null;
  selectedTaskId: string | null;
  newWorkspaceModalOpen: boolean;
  alertsPopoverOpen: boolean;
  shortcutsModalOpen: boolean;
  quickSendTargetPaneId: string | null;
  toasts: ToastItem[];

  // Connection & Catalog
  daemonUrl: string;
  authToken: string;
  health: DaemonHealth | null;
  wsStatus: WsConnectionStatus;
  /** Internal flag tracking whether WS disconnected/reconnected and needs a workspace resync on connect. */
  _wsNeedsResync: boolean;
  adapters: DetectedAdapter[];
  adaptersLoading: boolean;
  templates: SquadTemplate[];

  // Workspace Data
  loadingWorkspaces: boolean;
  loadingSnapshot: boolean;
  workspaces: WorkspaceConfig[];
  activeWorkspaceId: string | null;
  activeWorkspace: WorkspaceConfig | null;
  panes: PaneRuntimeState[];
  tasks: Task[];
  handoffs: HandoffEvent[];
  patrols: PatrolConfig[];
  recentPatrolRuns: PatrolRun[];
  alerts: Alert[];

  // Actions: UI
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setLocale: (locale: Locale) => void;
  setActiveView: (view: NavViewId) => void;
  setSettingsTab: (tab: SettingsTabId) => void;
  toggleRailCollapsed: () => void;
  setPaneLayout: (layout: PaneLayoutMode) => void;
  setActivePaneTab: (tab: string | null) => void;
  setTerminalFontSize: (size: number) => void;
  adjustTerminalFontSize: (delta: number) => void;
  resetTerminalFontSize: () => void;
  jumpToPane: (paneId: string) => void;
  focusPane: (paneId: string, switchView?: boolean) => void;
  toggleMaximizePane: (paneId: string) => void;
  setSelectedTaskId: (taskId: string | null) => void;
  setNewWorkspaceModalOpen: (open: boolean) => void;
  setAlertsPopoverOpen: (open: boolean) => void;
  setShortcutsModalOpen: (open: boolean) => void;
  setQuickSendTargetPaneId: (paneId: string | null) => void;
  pushToast: (toast: Omit<ToastItem, 'id'>) => void;
  dismissToast: (id: string) => void;
  handleNotificationTarget: (target: NotificationTarget) => void;

  // Actions: Connection & Sync
  setDaemonTarget: (daemonUrl: string, authToken?: string) => Promise<void>;
  setWsStatus: (status: WsConnectionStatus) => void;
  fetchHealth: () => Promise<DaemonHealth | null>;
  fetchAdapters: (refresh?: boolean) => Promise<void>;
  fetchWorkspaces: () => Promise<void>;
  selectWorkspace: (workspaceId: string | null) => Promise<void>;
  refreshActiveWorkspace: () => Promise<void>;
  handleWsEvent: (event: WsServerEvent) => void;

  // Actions: Domain CRUD
  inspectRepo: (repoPath: string) => Promise<InspectRepoResponse>;
  trustRepoConfig: (workspaceId: string, trust: boolean) => Promise<WorkspaceConfig | null>;
  createWorkspace: (payload: CreateWorkspaceRequest) => Promise<WorkspaceConfig>;
  updateWorkspace: (payload: UpdateWorkspaceRequest) => Promise<void>;
  deleteWorkspace: (workspaceId: string) => Promise<void>;

  createPane: (payload: CreatePaneRequest) => Promise<void>;
  updatePane: (paneId: string, payload: UpdatePaneRequest) => Promise<void>;
  deletePane: (paneId: string) => Promise<void>;
  paneAction: (paneId: string, action: 'start' | 'stop' | 'restart' | 'interrupt') => Promise<void>;
  sendPaneMessage: (paneId: string, payload: SendPaneMessageRequest) => Promise<HandoffEvent | null>;

  createTask: (payload: CreateTaskRequest) => Promise<Task | null>;
  updateTask: (taskId: string, payload: UpdateTaskRequest) => Promise<Task | null>;
  deleteTask: (taskId: string) => Promise<void>;
  handoffTask: (taskId: string, payload: CreateHandoffRequest) => Promise<boolean>;
  recordReview: (taskId: string, payload: RecordReviewRequest) => Promise<boolean>;

  createPatrol: (payload: CreatePatrolRequest) => Promise<void>;
  updatePatrol: (patrolId: string, payload: UpdatePatrolRequest) => Promise<void>;
  deletePatrol: (patrolId: string) => Promise<void>;
  runPatrolNow: (patrolId: string) => Promise<PatrolRun | null>;

  ackAlert: (alertId: string) => Promise<void>;
  ackAllAlerts: () => Promise<void>;
}

const initialDaemonUrl = resolveInitialDaemonUrl();
const initialAuthToken = resolveInitialAuthToken();
const initialTheme = resolveInitialTheme();
const initialLocale = resolveInitialLocale();

apiClient.setConfig(initialDaemonUrl, initialAuthToken);
applyThemeToDocument(initialTheme);
applyLocaleToDocument(initialLocale);

function getErrorMessage(err: unknown): string {
  if (err instanceof ApiClientError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

function buildHandoffDeliveryToast(
  handoff: HandoffEvent,
  fallbackDescription: string,
  options?: {
    isTaskHandoff?: boolean;
    escalated?: boolean;
    manualEscalation?: boolean;
  },
): Omit<ToastItem, 'id'> {
  const isTaskHandoff = Boolean(options?.isTaskHandoff);
  const escalated = Boolean(options?.escalated);
  const escalationTitle = options?.manualEscalation
    ? 'Escalated to Advisor'
    : 'Review cap reached — Escalated to Advisor';
  const errDetail = handoff.deliveryError || handoff.error || undefined;

  switch (handoff.deliveryStatus) {
    case 'delivered':
      return {
        title: escalated
          ? escalationTitle
          : isTaskHandoff
            ? 'Handoff delivered'
            : 'Delivered to pane',
        description: fallbackDescription,
        tone: escalated ? 'warning' : 'success',
      };

    case 'waiting_draft_shield':
      return {
        title: escalated
          ? `${escalationTitle} (deferred by Draft Shield)`
          : 'Deferred by Human-Typing Shield',
        description:
          errDetail || 'Queued until human typing pauses in the target pane.',
        tone: 'warning',
      };

    case 'waiting_idle':
      return {
        title: escalated
          ? `${escalationTitle} (queued until idle)`
          : 'Queued until pane is idle',
        description: errDetail || fallbackDescription,
        tone: 'info',
      };

    case 'queued':
      return {
        title: escalated
          ? `${escalationTitle} (queued)`
          : isTaskHandoff
            ? 'Handoff queued'
            : 'Message queued',
        description:
          errDetail ||
          'Queued until target pane starts or becomes ready to receive input.',
        tone: 'warning',
      };

    case 'failed':
      return {
        title: isTaskHandoff ? 'Handoff delivery failed' : 'Message delivery failed',
        description: errDetail || 'Failed to deliver message (pane may be stopped)',
        tone: 'error',
      };

    case 'cancelled':
      return {
        title: isTaskHandoff ? 'Handoff cancelled' : 'Message delivery cancelled',
        description: errDetail || fallbackDescription,
        tone: 'warning',
      };
  }
}

export const useAppStore = create<AppState>((set, get) => ({
  theme: initialTheme,
  locale: initialLocale,
  activeView: 'panes',
  settingsTab: 'general',
  railCollapsed: readStorage(STORAGE_KEYS.railCollapsed) === '1',
  paneLayout: (readStorage(STORAGE_KEYS.paneLayout) as PaneLayoutMode) || 'autopilot',
  activePaneTab: null,
  terminalFontSize: resolveInitialTerminalFontSize(),
  focusedPaneId: null,
  maximizedPaneId: null,
  selectedTaskId: null,
  newWorkspaceModalOpen: false,
  alertsPopoverOpen: false,
  shortcutsModalOpen: false,
  quickSendTargetPaneId: null,
  toasts: [],

  daemonUrl: initialDaemonUrl,
  authToken: initialAuthToken,
  health: null,
  wsStatus: 'disconnected',
  _wsNeedsResync: false,
  adapters: [],
  adaptersLoading: false,
  templates: [...SQUAD_TEMPLATES],

  loadingWorkspaces: false,
  loadingSnapshot: false,
  workspaces: [],
  activeWorkspaceId: readStorage(STORAGE_KEYS.activeWorkspaceId),
  activeWorkspace: null,
  panes: [],
  tasks: [],
  handoffs: [],
  patrols: [],
  recentPatrolRuns: [],
  alerts: [],

  setTheme: (theme) => {
    writeStorage(STORAGE_KEYS.theme, theme);
    applyThemeToDocument(theme);
    set({ theme });
  },

  toggleTheme: () => {
    const next: ThemeMode = get().theme === 'dark' ? 'light' : 'dark';
    get().setTheme(next);
  },

  setLocale: (locale) => {
    writeStorage(STORAGE_KEYS.locale, locale);
    applyLocaleToDocument(locale);
    set({ locale });
    if (typeof window !== 'undefined' && window.twentyFourHours?.setDesktopPreferences) {
      void Promise.resolve(window.twentyFourHours.setDesktopPreferences({ locale })).catch(() => {
        // ignore IPC errors
      });
    }
  },

  setActiveView: (activeView) => set({ activeView }),

  setSettingsTab: (settingsTab) => set({ settingsTab }),

  toggleRailCollapsed: () => {
    const next = !get().railCollapsed;
    writeStorage(STORAGE_KEYS.railCollapsed, next ? '1' : '0');
    set({ railCollapsed: next });
  },

  setPaneLayout: (paneLayout) => {
    writeStorage(STORAGE_KEYS.paneLayout, paneLayout);
    set({ paneLayout, maximizedPaneId: null });
  },

  setActivePaneTab: (activePaneTab) => set({ activePaneTab }),

  setTerminalFontSize: (size) => {
    const clamped = clampTerminalFontSize(size);
    writeStorage(STORAGE_KEYS.terminalFontSize, String(clamped));
    set({ terminalFontSize: clamped });
  },

  adjustTerminalFontSize: (delta) => {
    get().setTerminalFontSize(get().terminalFontSize + delta);
  },

  resetTerminalFontSize: () => {
    get().setTerminalFontSize(DEFAULT_TERMINAL_FONT_SIZE);
  },

  jumpToPane: (paneId) => {
    set((state) => ({
      activeView: 'panes',
      focusedPaneId: paneId,
      activePaneTab: resolveTabForPaneJump(
        state.activeWorkspace,
        paneId,
        state.activePaneTab,
      ),
      maximizedPaneId:
        state.maximizedPaneId && state.maximizedPaneId !== paneId
          ? null
          : state.maximizedPaneId,
    }));
  },

  focusPane: (paneId, switchView = true) => {
    if (switchView) {
      get().jumpToPane(paneId);
      return;
    }
    set((state) => ({
      focusedPaneId: paneId,
      maximizedPaneId:
        state.maximizedPaneId && state.maximizedPaneId !== paneId
          ? null
          : state.maximizedPaneId,
    }));
  },

  toggleMaximizePane: (paneId) => {
    set((state) => ({
      focusedPaneId: paneId,
      maximizedPaneId: state.maximizedPaneId === paneId ? null : paneId,
    }));
  },

  setSelectedTaskId: (selectedTaskId) => set({ selectedTaskId }),
  setNewWorkspaceModalOpen: (newWorkspaceModalOpen) => set({ newWorkspaceModalOpen }),
  setAlertsPopoverOpen: (alertsPopoverOpen) => set({ alertsPopoverOpen }),
  setShortcutsModalOpen: (shortcutsModalOpen) => set({ shortcutsModalOpen }),
  setQuickSendTargetPaneId: (quickSendTargetPaneId) => set({ quickSendTargetPaneId }),

  pushToast: (toast) => {
    const now = Date.now();
    const dedupKey = toast.dedupKey ?? `${toast.tone}:${toast.title}`;
    const prevTs = recentToastKeys.get(dedupKey);
    if (prevTs !== undefined && now - prevTs < TOAST_DEDUP_WINDOW_MS) {
      return;
    }
    recentToastKeys.set(dedupKey, now);
    if (recentToastKeys.size > 40) {
      for (const [k, ts] of recentToastKeys) {
        if (now - ts >= TOAST_DEDUP_WINDOW_MS) recentToastKeys.delete(k);
      }
    }

    const id = `toast-${now}-${Math.random().toString(36).slice(2, 7)}`;
    set((state) => ({
      toasts: [
        ...state.toasts.filter((t) => t.dedupKey !== dedupKey).slice(-(MAX_TOASTS - 1)),
        { ...toast, id, dedupKey },
      ],
    }));
    if (typeof window !== 'undefined') {
      window.setTimeout(() => {
        get().dismissToast(id);
      }, 4000);
    }
  },

  dismissToast: (id) => {
    set((state) => ({ toasts: state.toasts.filter((t) => t.id !== id) }));
  },

  handleNotificationTarget: (target) => {
    const applyNavigation = () => {
      if (target.taskId) {
        set({ activeView: 'board', selectedTaskId: target.taskId });
        return;
      }
      if (target.paneId) {
        get().jumpToPane(target.paneId);
        return;
      }
      if (target.view && VALID_NAV_VIEWS.has(target.view)) {
        set({ activeView: target.view as NavViewId });
      }
    };

    if (target.workspaceId && target.workspaceId !== get().activeWorkspaceId) {
      void get()
        .selectWorkspace(target.workspaceId)
        .then(() => {
          applyNavigation();
        });
      return;
    }

    applyNavigation();
  },

  setDaemonTarget: async (rawUrl, rawToken = '') => {
    const daemonUrl = rawUrl.trim().replace(/\/+$/, '');
    const authToken = rawToken.trim();
    if (!daemonUrl) return;

    writeStorage(STORAGE_KEYS.daemonUrl, daemonUrl);
    writeStorage(STORAGE_KEYS.authToken, authToken);
    apiClient.setConfig(daemonUrl, authToken);

    if (window.twentyFourHours?.setDaemonTarget) {
      try {
        const isLocal =
          daemonUrl === DEFAULT_DAEMON_URL ||
          /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(daemonUrl);
        await window.twentyFourHours.setDaemonTarget({
          mode: isLocal ? 'local' : 'remote',
          url: daemonUrl,
          authToken: authToken || undefined,
        });
      } catch {
        // Non-fatal; renderer target still switched
      }
    }

    set({ daemonUrl, authToken });
    wsClient.connect(daemonUrl, authToken);
    await Promise.all([get().fetchHealth(), get().fetchAdapters(), get().fetchWorkspaces()]);
    get().pushToast({
      title: 'Daemon target updated',
      description: daemonUrl,
      tone: 'success',
    });
  },

  setWsStatus: (wsStatus) => {
    const prevStatus = get().wsStatus;
    const prevNeedsResync = get()._wsNeedsResync;
    const hasWorkspace = Boolean(get().activeWorkspaceId);

    if (wsStatus === 'reconnecting') {
      set({ wsStatus, _wsNeedsResync: true });
      return;
    }

    if (wsStatus === 'disconnected') {
      const leavingConnected = prevStatus === 'connected';
      set({ wsStatus, _wsNeedsResync: prevNeedsResync || leavingConnected });
      return;
    }

    if (wsStatus === 'connecting') {
      set({ wsStatus });
      return;
    }

    // wsStatus === 'connected'
    const shouldRefresh =
      hasWorkspace &&
      prevStatus !== 'connected' &&
      (prevStatus === 'reconnecting' ||
        prevStatus === 'disconnected' ||
        prevNeedsResync);

    set({ wsStatus, _wsNeedsResync: false });

    if (shouldRefresh) {
      void get().refreshActiveWorkspace();
    }
  },

  fetchHealth: async () => {
    try {
      const health = await apiClient.getHealth();
      set({ health });
      return health;
    } catch {
      set({ health: null });
      return null;
    }
  },

  fetchAdapters: async (refresh = false) => {
    set({ adaptersLoading: true });
    try {
      const { adapters, templates } = await apiClient.getAdapters(refresh);
      set({
        adapters,
        templates: templates.length > 0 ? templates : [...SQUAD_TEMPLATES],
        adaptersLoading: false,
      });
      if (refresh) {
        const count = adapters.filter((a) => a.detected).length;
        get().pushToast({
          title: 'CLI scan complete',
          description: `${count} of ${adapters.length} local runtimes detected.`,
          tone: 'info',
        });
      }
    } catch (err) {
      set({ adaptersLoading: false });
      if (refresh) {
        get().pushToast({
          title: 'Failed to scan CLIs',
          description: getErrorMessage(err),
          tone: 'error',
        });
      }
    }
  },

  fetchWorkspaces: async () => {
    set({ loadingWorkspaces: true });
    try {
      const res = await apiClient.listWorkspaces();
      const workspaces = res.workspaces ?? [];
      const currentId = get().activeWorkspaceId;
      const validCurrent = workspaces.find((w) => w.id === currentId);
      const nextId = validCurrent ? validCurrent.id : (workspaces[0]?.id ?? null);

      set({ workspaces, loadingWorkspaces: false });

      if (nextId) {
        await get().selectWorkspace(nextId);
      } else {
        set({
          activeWorkspaceId: null,
          activeWorkspace: null,
          panes: [],
          tasks: [],
          handoffs: [],
          patrols: [],
          recentPatrolRuns: [],
          alerts: [],
        });
        wsClient.subscribeWorkspace(null);
      }
    } catch {
      set({ loadingWorkspaces: false });
    }
  },

  selectWorkspace: async (workspaceId) => {
    if (!workspaceId) {
      writeStorage(STORAGE_KEYS.activeWorkspaceId, '');
      wsClient.subscribeWorkspace(null);
      set((state) => ({
        activeWorkspaceId: null,
        activeWorkspace: null,
        panes: [],
        tasks: [],
        handoffs: [],
        patrols: [],
        recentPatrolRuns: [],
        alerts: [],
        selectedTaskId: null,
        focusedPaneId: null,
        maximizedPaneId: null,
        activePaneTab: null,
        settingsTab:
          state.settingsTab === 'squad' || state.settingsTab === 'policy'
            ? 'general'
            : state.settingsTab,
      }));
      return;
    }

    writeStorage(STORAGE_KEYS.activeWorkspaceId, workspaceId);
    set({
      activeWorkspaceId: workspaceId,
      loadingSnapshot: true,
      selectedTaskId: null,
      maximizedPaneId: null,
      activePaneTab: null,
    });
    wsClient.subscribeWorkspace(workspaceId);

    try {
      const snap = await apiClient.getWorkspaceSnapshot(workspaceId);
      set((state) => ({
        activeWorkspace: snap.workspace,
        workspaces: state.workspaces.some((w) => w.id === snap.workspace.id)
          ? state.workspaces.map((w) => (w.id === snap.workspace.id ? snap.workspace : w))
          : [...state.workspaces, snap.workspace],
        panes: snap.panes,
        tasks: snap.tasks,
        handoffs: snap.handoffs,
        patrols: snap.patrols,
        recentPatrolRuns: snap.recentPatrolRuns,
        alerts: snap.alerts,
        focusedPaneId: snap.panes[0]?.paneId ?? snap.workspace.panes[0]?.id ?? null,
        loadingSnapshot: false,
      }));
    } catch (err) {
      set({ loadingSnapshot: false });
      get().pushToast({
        title: 'Failed to load workspace',
        description: getErrorMessage(err),
        tone: 'error',
      });
    }
  },

  refreshActiveWorkspace: async () => {
    const wid = get().activeWorkspaceId;
    if (!wid) return;
    try {
      const snap = await apiClient.getWorkspaceSnapshot(wid);
      set((state) => ({
        activeWorkspace: snap.workspace,
        workspaces: state.workspaces.map((w) => (w.id === snap.workspace.id ? snap.workspace : w)),
        panes: snap.panes,
        tasks: snap.tasks,
        handoffs: snap.handoffs,
        patrols: snap.patrols,
        recentPatrolRuns: snap.recentPatrolRuns,
        alerts: snap.alerts,
        activePaneTab: resolveActiveTabAfterWorkspaceSync(snap.workspace, state.activePaneTab),
      }));
    } catch {
      // silent background refresh error
    }
  },

  handleWsEvent: (event) => {
    const activeId = get().activeWorkspaceId;

    switch (event.type) {
      case 'pty:status': {
        if (activeId && event.workspaceId !== activeId) return;
        const prevPane = get().panes.find((p) => p.paneId === event.paneId);
        set((state) => {
          const exists = state.panes.some((p) => p.paneId === event.paneId);
          const panes = exists
            ? state.panes.map((p) => (p.paneId === event.paneId ? event.state : p))
            : [...state.panes, event.state];
          return { panes };
        });
        if (
          event.state.status === 'waiting_input' &&
          prevPane?.status !== 'waiting_input'
        ) {
          emitDesktopNotification(
            `${event.state.name} waiting for input`,
            event.state.statusDetail || 'Interactive pane requires your input.',
            {
              workspaceId: event.workspaceId,
              paneId: event.paneId,
              view: 'panes',
            },
            `waiting_input:${event.paneId}`,
            (target) => get().handleNotificationTarget(target),
          );
        }
        break;
      }

      case 'board:updated': {
        if (activeId && event.workspaceId !== activeId) return;
        if (event.reason === 'task_deleted' && event.taskId) {
          set((state) => ({
            tasks: state.tasks.filter((t) => t.id !== event.taskId),
            selectedTaskId:
              state.selectedTaskId === event.taskId ? null : state.selectedTaskId,
          }));
        } else if (event.task) {
          const updated = event.task;
          const prevTask = get().tasks.find((t) => t.id === updated.id);
          set((state) => {
            const exists = state.tasks.some((t) => t.id === updated.id);
            return {
              tasks: exists
                ? state.tasks.map((t) => (t.id === updated.id ? updated : t))
                : [updated, ...state.tasks],
            };
          });
          if (
            updated.status === 'ready' &&
            !updated.archived &&
            prevTask?.status !== 'ready'
          ) {
            const prefix = typeof updated.seq === 'number' ? `#${updated.seq} ` : '';
            emitDesktopNotification(
              `Ready to Merge: ${prefix}${updated.title}`,
              updated.conclusion || 'Verified & reviewed — ready for local merge.',
              {
                workspaceId: event.workspaceId,
                taskId: updated.id,
                view: 'board',
              },
              `merge_ready:${updated.id}`,
              (target) => get().handleNotificationTarget(target),
            );
          }
        } else {
          void get().refreshActiveWorkspace();
        }
        break;
      }

      case 'handoff:created': {
        if (activeId && event.workspaceId !== activeId) return;
        const h = event.handoff;
        set((state) => {
          const exists = state.handoffs.some((item) => item.id === h.id);
          return {
            handoffs: exists
              ? state.handoffs.map((item) => (item.id === h.id ? h : item))
              : [h, ...state.handoffs].slice(0, 120),
          };
        });
        break;
      }

      case 'patrol:run': {
        if (activeId && event.workspaceId !== activeId) return;
        const run = event.run;
        set((state) => ({
          recentPatrolRuns: [
            run,
            ...state.recentPatrolRuns.filter((r) => r.id !== run.id),
          ].slice(0, 100),
          patrols: state.patrols.map((p) =>
            p.id === run.patrolId
              ? {
                  ...p,
                  lastRunAt: run.finishedAt || run.startedAt,
                  lastOutcome: run.outcome,
                  lastOutputHash: run.outputHash ?? p.lastOutputHash,
                }
              : p,
          ),
        }));
        break;
      }

      case 'patrol:updated': {
        if (activeId && event.workspaceId !== activeId) return;
        if (event.action === 'deleted') {
          set((state) => ({
            patrols: state.patrols.filter((p) => p.id !== event.patrolId),
          }));
        } else if (event.patrol) {
          const updatedPatrol = event.patrol;
          set((state) => {
            const exists = state.patrols.some((p) => p.id === updatedPatrol.id);
            return {
              patrols: exists
                ? state.patrols.map((p) => (p.id === updatedPatrol.id ? updatedPatrol : p))
                : [...state.patrols, updatedPatrol],
            };
          });
        } else {
          void get().refreshActiveWorkspace();
        }
        break;
      }

      case 'alert:created': {
        if (activeId && event.workspaceId !== activeId) return;
        const alert = event.alert;
        set((state) => ({
          alerts: [alert, ...state.alerts.filter((a) => a.id !== alert.id)].slice(0, 100),
        }));
        const dedupKey =
          alert.kind === 'review_escalated' && alert.taskId
            ? `escalation:${alert.taskId}`
            : alert.kind === 'patrol_triggered' && alert.patrolId
              ? `patrol:${alert.patrolId}`
              : `alert:${alert.id}`;
        get().pushToast({
          title: alert.title,
          description: alert.message,
          tone:
            alert.severity === 'critical' || alert.severity === 'error'
              ? 'error'
              : alert.severity === 'warning'
                ? 'warning'
                : 'info',
          dedupKey,
        });
        if (DESKTOP_NOTIFY_ALERT_KINDS.has(alert.kind)) {
          const notifDedupKey =
            alert.kind === 'merge_ready' && alert.taskId
              ? `merge_ready:${alert.taskId}`
              : alert.kind === 'human_input_needed' && alert.paneId
                ? `waiting_input:${alert.paneId}`
                : `alert:${alert.id}`;
          emitDesktopNotification(
            alert.title,
            alert.message,
            {
              workspaceId: alert.workspaceId,
              taskId: alert.taskId,
              paneId: alert.paneId,
              view: alert.taskId ? 'board' : alert.paneId ? 'panes' : undefined,
            },
            notifDedupKey,
            (target) => get().handleNotificationTarget(target),
          );
        }
        break;
      }

      case 'alert:updated': {
        if (activeId && event.workspaceId !== activeId) return;
        const updatedAlert = event.alert;
        set((state) => {
          const exists = state.alerts.some((a) => a.id === updatedAlert.id);
          return {
            alerts: exists
              ? state.alerts.map((a) => (a.id === updatedAlert.id ? updatedAlert : a))
              : [updatedAlert, ...state.alerts].slice(0, 100),
          };
        });
        break;
      }

      default:
        break;
    }
  },

  inspectRepo: async (repoPath) => {
    return apiClient.inspectRepo(repoPath);
  },

  trustRepoConfig: async (workspaceId, trust) => {
    try {
      const workspace = await apiClient.trustRepoConfig(workspaceId, trust);
      set((state) => ({
        activeWorkspace:
          state.activeWorkspaceId === workspace.id ? workspace : state.activeWorkspace,
        workspaces: state.workspaces.map((w) => (w.id === workspace.id ? workspace : w)),
      }));
      if (workspaceId === get().activeWorkspaceId) {
        await get().refreshActiveWorkspace();
      }
      get().pushToast(
        trust
          ? {
              title: 'Repo config trusted & applied',
              description: '.24hours/workspace.json commands and patrols are now enabled.',
              tone: 'success',
            }
          : {
              title: 'Repo config remains untrusted',
              description: 'Repo-defined executable commands stay paused.',
              tone: 'info',
            },
      );
      return workspace;
    } catch (err) {
      get().pushToast({
        title: 'Failed to update repo trust',
        description: getErrorMessage(err),
        tone: 'error',
      });
      return null;
    }
  },

  createWorkspace: async (payload) => {
    const workspace = await apiClient.createWorkspace(payload);
    set((state) => ({
      workspaces: [...state.workspaces.filter((w) => w.id !== workspace.id), workspace],
      newWorkspaceModalOpen: false,
    }));
    await get().selectWorkspace(workspace.id);
    get().pushToast({
      title: `Workspace "${workspace.name}" created`,
      description: `${workspace.panes.length} pane${workspace.panes.length === 1 ? '' : 's'} configured.`,
      tone: 'success',
    });
    return workspace;
  },

  updateWorkspace: async (payload) => {
    const wid = get().activeWorkspaceId;
    if (!wid) return;
    try {
      const { workspace } = await apiClient.updateWorkspace(wid, payload);
      set((state) => ({
        activeWorkspace: workspace,
        workspaces: state.workspaces.map((w) => (w.id === workspace.id ? workspace : w)),
      }));
      get().pushToast({ title: 'Workspace settings saved', tone: 'success' });
    } catch (err) {
      get().pushToast({
        title: 'Failed to update workspace',
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  deleteWorkspace: async (workspaceId) => {
    try {
      await apiClient.deleteWorkspace(workspaceId);
      const remaining = get().workspaces.filter((w) => w.id !== workspaceId);
      set({ workspaces: remaining });
      await get().selectWorkspace(remaining[0]?.id ?? null);
      get().pushToast({ title: 'Workspace deleted', tone: 'info' });
    } catch (err) {
      get().pushToast({
        title: 'Failed to delete workspace',
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  createPane: async (payload) => {
    const wid = get().activeWorkspaceId;
    if (!wid) return;
    try {
      const res = await apiClient.createPane(wid, payload);
      set((state) => ({
        panes: [...state.panes.filter((p) => p.paneId !== res.runtime.paneId), res.runtime],
        activeWorkspace: state.activeWorkspace
          ? {
              ...state.activeWorkspace,
              panes: [
                ...state.activeWorkspace.panes.filter((p) => p.id !== res.pane.id),
                res.pane,
              ],
            }
          : null,
      }));
      get().pushToast({ title: `Pane "${res.pane.name}" added`, tone: 'success' });
    } catch (err) {
      get().pushToast({
        title: 'Failed to add pane',
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  updatePane: async (paneId, payload) => {
    const wid = get().activeWorkspaceId;
    if (!wid) return;
    try {
      await apiClient.updatePane(wid, paneId, payload);
      await get().refreshActiveWorkspace();
      get().pushToast({ title: 'Pane configuration saved', tone: 'success' });
    } catch (err) {
      get().pushToast({
        title: 'Failed to update pane',
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  deletePane: async (paneId) => {
    const wid = get().activeWorkspaceId;
    if (!wid) return;
    try {
      await apiClient.deletePane(wid, paneId);
      wsClient.clearPaneCache(paneId);
      await get().refreshActiveWorkspace();
      get().pushToast({ title: 'Pane removed', tone: 'info' });
    } catch (err) {
      get().pushToast({
        title: 'Failed to remove pane',
        description: getErrorMessage(err),
        tone: 'error',
      });
    }
  },

  paneAction: async (paneId, action) => {
    const wid = get().activeWorkspaceId;
    if (!wid) return;
    try {
      let res;
      if (action === 'start') res = await apiClient.startPane(wid, paneId);
      else if (action === 'stop') res = await apiClient.stopPane(wid, paneId);
      else if (action === 'restart') res = await apiClient.restartPane(wid, paneId);
      else res = await apiClient.interruptPane(wid, paneId);

      if (res?.runtime) {
        set((state) => ({
          panes: state.panes.some((p) => p.paneId === res.runtime.paneId)
            ? state.panes.map((p) => (p.paneId === res.runtime.paneId ? res.runtime : p))
            : [...state.panes, res.runtime],
        }));
      }
      if (action === 'interrupt') {
        get().pushToast({ title: 'Sent Ctrl+C interrupt', tone: 'info' });
      }
    } catch (err) {
      get().pushToast({
        title: `Pane ${action} failed`,
        description: getErrorMessage(err),
        tone: 'error',
      });
    }
  },

  sendPaneMessage: async (paneId, payload) => {
    const wid = get().activeWorkspaceId;
    if (!wid) return null;
    try {
      const { handoff } = await apiClient.sendPaneMessage(wid, paneId, payload);
      set((state) => ({
        handoffs: [handoff, ...state.handoffs.filter((h) => h.id !== handoff.id)].slice(0, 120),
      }));
      const toast = buildHandoffDeliveryToast(handoff, payload.text.slice(0, 90));
      get().pushToast({
        ...toast,
        dedupKey: `pane-send:${handoff.id}`,
      });
      return handoff;
    } catch (err) {
      get().pushToast({
        title: 'Failed to send message',
        description: getErrorMessage(err),
        tone: 'error',
      });
      return null;
    }
  },

  createTask: async (payload) => {
    const wid = get().activeWorkspaceId;
    if (!wid) return null;
    try {
      const { task } = await apiClient.createTask(wid, payload);
      set((state) => ({
        tasks: [task, ...state.tasks.filter((t) => t.id !== task.id)],
      }));
      get().pushToast({ title: 'Task created', description: task.title, tone: 'success' });
      return task;
    } catch (err) {
      get().pushToast({
        title: 'Failed to create task',
        description: getErrorMessage(err),
        tone: 'error',
      });
      return null;
    }
  },

  updateTask: async (taskId, payload) => {
    const wid = get().activeWorkspaceId;
    if (!wid) return null;
    try {
      const { task } = await apiClient.updateTask(wid, taskId, payload);
      set((state) => ({
        tasks: state.tasks.map((t) => (t.id === task.id ? task : t)),
      }));
      return task;
    } catch (err) {
      get().pushToast({
        title: 'Failed to update task',
        description: getErrorMessage(err),
        tone: 'error',
      });
      return null;
    }
  },

  deleteTask: async (taskId) => {
    const wid = get().activeWorkspaceId;
    if (!wid) return;
    try {
      await apiClient.deleteTask(wid, taskId);
      set((state) => ({
        tasks: state.tasks.filter((t) => t.id !== taskId),
        selectedTaskId: state.selectedTaskId === taskId ? null : state.selectedTaskId,
      }));
      get().pushToast({ title: 'Task deleted', tone: 'info' });
    } catch (err) {
      get().pushToast({
        title: 'Failed to delete task',
        description: getErrorMessage(err),
        tone: 'error',
      });
    }
  },

  handoffTask: async (taskId, payload) => {
    const wid = get().activeWorkspaceId;
    if (!wid) return false;
    try {
      const res = await apiClient.handoffTask(wid, taskId, payload);
      set((state) => ({
        tasks: state.tasks.map((t) => (t.id === res.task.id ? res.task : t)),
        handoffs: [res.handoff, ...state.handoffs.filter((h) => h.id !== res.handoff.id)].slice(
          0,
          120,
        ),
      }));
      const toast = buildHandoffDeliveryToast(
        res.handoff,
        res.handoff.message.slice(0, 100),
        {
          isTaskHandoff: true,
          escalated: res.escalated,
          manualEscalation: payload.kind === 'advisor_escalation',
        },
      );
      get().pushToast({
        ...toast,
        dedupKey:
          res.handoff.deliveryStatus === 'failed'
            ? `handoff-fail:${res.handoff.id}`
            : res.escalated
              ? `escalation:${taskId}`
              : `handoff:${res.handoff.id}`,
      });
      return res.handoff.deliveryStatus !== 'failed';
    } catch (err) {
      get().pushToast({
        title: 'Handoff failed',
        description: getErrorMessage(err),
        tone: 'error',
      });
      return false;
    }
  },

  recordReview: async (taskId, payload) => {
    const wid = get().activeWorkspaceId;
    if (!wid) return false;
    try {
      const res = await apiClient.recordReview(wid, taskId, payload);
      set((state) => ({
        tasks: state.tasks.map((t) => (t.id === res.task.id ? res.task : t)),
        handoffs: res.handoff
          ? [res.handoff, ...state.handoffs.filter((h) => h.id !== res.handoff!.id)].slice(0, 120)
          : state.handoffs,
      }));
      const notifyFailed = res.handoff?.deliveryStatus === 'failed';
      const notifyQueued =
        res.handoff?.deliveryStatus === 'queued' ||
        res.handoff?.deliveryStatus === 'waiting_draft_shield' ||
        res.handoff?.deliveryStatus === 'waiting_idle';
      const escalatedWithoutAdvisor = res.escalated && !res.handoff;
      get().pushToast({
        title: escalatedWithoutAdvisor
          ? 'Human review needed (no Advisor pane)'
          : res.escalated
            ? 'Review escalated to Advisor'
            : `Review recorded: ${res.verdict.decision.replace('_', ' ')}`,
        description: notifyFailed
          ? `Verdict saved, but pane notification failed: ${res.handoff?.deliveryError || res.handoff?.error || 'pane may be stopped'}`
          : notifyQueued
            ? `Verdict saved (follow-up handoff queued: ${res.handoff?.deliveryStatus.replace(/_/g, ' ')})`
            : res.verdict.summary.slice(0, 90),
        tone: notifyFailed ? 'error' : res.escalated || notifyQueued ? 'warning' : 'success',
        dedupKey: res.escalated ? `escalation:${taskId}` : `review:${taskId}:${res.verdict.round}`,
      });
      return true;
    } catch (err) {
      get().pushToast({
        title: 'Failed to record review',
        description: getErrorMessage(err),
        tone: 'error',
      });
      return false;
    }
  },

  createPatrol: async (payload) => {
    const wid = get().activeWorkspaceId;
    if (!wid) return;
    try {
      const { patrol } = await apiClient.createPatrol(wid, payload);
      set((state) => ({
        patrols: [...state.patrols.filter((p) => p.id !== patrol.id), patrol],
      }));
      get().pushToast({ title: `Patrol "${patrol.name}" created`, tone: 'success' });
    } catch (err) {
      get().pushToast({
        title: 'Failed to create patrol',
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  updatePatrol: async (patrolId, payload) => {
    const wid = get().activeWorkspaceId;
    if (!wid) return;
    try {
      const { patrol } = await apiClient.updatePatrol(wid, patrolId, payload);
      set((state) => ({
        patrols: state.patrols.map((p) => (p.id === patrol.id ? patrol : p)),
      }));
    } catch (err) {
      get().pushToast({
        title: 'Failed to update patrol',
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  deletePatrol: async (patrolId) => {
    const wid = get().activeWorkspaceId;
    if (!wid) return;
    try {
      await apiClient.deletePatrol(wid, patrolId);
      set((state) => ({
        patrols: state.patrols.filter((p) => p.id !== patrolId),
      }));
      get().pushToast({ title: 'Patrol deleted', tone: 'info' });
    } catch (err) {
      get().pushToast({
        title: 'Failed to delete patrol',
        description: getErrorMessage(err),
        tone: 'error',
      });
    }
  },

  runPatrolNow: async (patrolId) => {
    const wid = get().activeWorkspaceId;
    if (!wid) return null;
    try {
      const { run } = await apiClient.runPatrolNow(wid, patrolId);
      set((state) => ({
        recentPatrolRuns: [
          run,
          ...state.recentPatrolRuns.filter((r) => r.id !== run.id),
        ].slice(0, 100),
        patrols: state.patrols.map((p) =>
          p.id === patrolId
            ? {
                ...p,
                lastRunAt: run.finishedAt || run.startedAt,
                lastOutcome: run.outcome,
                lastOutputHash: run.outputHash ?? p.lastOutputHash,
              }
            : p,
        ),
      }));
      get().pushToast({
        title:
          run.outcome === 'quiet'
            ? 'Patrol quiet (0 tokens)'
            : run.outcome === 'triggered'
              ? 'Patrol triggered — woke agent'
              : `Patrol ${run.outcome}`,
        description: run.error || run.outputSnippet?.slice(0, 100),
        tone:
          run.outcome === 'error'
            ? 'error'
            : run.outcome === 'triggered'
              ? 'warning'
              : 'success',
        dedupKey: run.outcome === 'triggered' ? `patrol:${patrolId}` : `patrol-run:${run.id}`,
      });
      return run;
    } catch (err) {
      get().pushToast({
        title: 'Patrol run failed',
        description: getErrorMessage(err),
        tone: 'error',
      });
      return null;
    }
  },

  ackAlert: async (alertId) => {
    const wid = get().activeWorkspaceId;
    if (!wid) return;
    try {
      const { alert } = await apiClient.ackAlert(wid, alertId);
      set((state) => ({
        alerts: state.alerts.map((a) => (a.id === alert.id ? alert : a)),
      }));
    } catch (err) {
      get().pushToast({
        title: 'Failed to acknowledge alert',
        description: getErrorMessage(err),
        tone: 'error',
      });
    }
  },

  ackAllAlerts: async () => {
    const unacked = get().alerts.filter((a) => !a.acknowledged);
    await Promise.all(unacked.map((a) => get().ackAlert(a.id)));
  },
}));
