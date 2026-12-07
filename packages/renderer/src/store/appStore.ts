import { create } from 'zustand';
import {
  ADAPTER_MODELS_TTL_MS,
  DEFAULT_DAEMON_PORT,
  DEFAULT_DAEMON_URL,
  DEFAULT_PTY_COLS,
  DEFAULT_PTY_ROWS,
  DEFAULT_CUSTOMIZABLE_SHORTCUTS,
  SQUAD_TEMPLATES,
  areShortcutBindingsEqual,
  findShortcutConflict,
  normalizeShortcutOverrides,
  validateShortcutBinding,
  type AdapterId,
  type Alert,
  type AuthSessionResponse,
  type CreateHandoffRequest,
  type CreatePaneRequest,
  type CreatePatrolRequest,
  type CreateTaskRequest,
  type CreateWebhookRequest,
  type CreateWorkspaceRequest,
  type CustomizableShortcutId,
  type DaemonHealth,
  type GetAdapterModelsResponse,
  type HandoffEvent,
  type InspectRepoResponse,
  type ListWorkspacesResponse,
  type PaneRuntimeState,
  type PatrolConfig,
  type PatrolRun,
  type RecordReviewRequest,
  type SendPaneMessageRequest,
  type ShortcutBinding,
  type ShortcutOverrides,
  type SquadTemplate,
  type Task,
  type TestWebhookResponse,
  type TransferTaskRequest,
  type TransferTaskResponse,
  type UpdatePaneRequest,
  type UpdatePatrolRequest,
  type UpdateTaskRequest,
  type UpdateWebhookRequest,
  type UpdateWorkspaceRequest,
  type WebhookTarget,
  type WorkspaceConfig,
  type WorkspaceRuntimeSummary,
  type WorkspaceSnapshotResponse,
  type WorkspaceTaskSummary,
  type WsServerEvent,
} from '@24hours/shared';
import { apiClient, ApiClientError, DaemonApiClient } from '../api/client';
import { wsClient, type WsConnectionStatus } from '../api/ws';
import {
  buildWorkspaceTabs,
  COMPANION_OVERLAY_QUERY,
  computeVisibleTabPaneIds,
  findWorkspaceTabForPane,
  loadWorkspaceTabOrder,
  resolveActiveWorkspaceTab,
  saveWorkspaceTabOrder,
} from '../components/panes/splitLayout';
import type { DetectedAdapter } from '../utils/format';
import {
  buildAttentionQueue,
  pickNextAttentionTarget,
  type AttentionTarget,
} from '../utils/attention';
import { DEFAULT_UI_FONT_SIZE, MAX_UI_FONT_SIZE, MIN_UI_FONT_SIZE } from '../utils/uiFontSize';
import {
  DEFAULT_TERMINAL_FONT_NAME,
  DEFAULT_UI_FONT_NAME,
  TERMINAL_FONT_STORAGE_KEY,
  UI_FONT_STORAGE_KEY,
  applyFontFamiliesToDocument,
  normalizeTerminalFontFamily,
  normalizeUiFontFamily,
} from '../utils/fonts';
import {
  DEFAULT_ADAPTER_PREFERENCES,
  loadAdapterPreferences,
  moveAdapterOrderPreference,
  saveAdapterPreferences,
  setAdapterHiddenPreference,
  togglePinAdapterPreference,
  type AdapterPreferences,
} from '../utils/adapterPreferences';
import { translate } from '../i18n/translate';
import {
  LOCALE_STORAGE_KEY,
  resolveInitialLocale,
  type Locale,
} from '../i18n/types';
import { getThemePreset, isThemePresetId, type ThemeAppearance, type ThemePresetId } from '../theme/presets';
import type { TerminalFontWeightPreference } from '../utils/platform';
import type {
  DaemonBridgeInfo,
  DaemonTargetConfig,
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
import {
  DEFAULT_LOCAL_MACHINE,
  LOCAL_MACHINE_ID,
  formatMachineErrorGuidance,
  getMachineDisplayName,
  hasDesktopMachinesBridge,
  resolveEffectiveActiveMachine,
} from '../utils/machines';
import {
  loadShortcutOverrides,
  saveShortcutOverrides,
} from '../utils/shortcuts';

export type ThemeMode = ThemeAppearance;
export type PaneLayoutMode = 'autopilot' | 'split3' | 'split2' | 'grid';
export type CompanionDrawerTab = 'changes' | 'files' | 'commits' | 'gate';
export type SettingsTabId =
  | 'general'
  | 'shortcuts'
  | 'workspaces'
  | 'adapters'
  | 'daemon'
  | 'webhooks'
  | 'squad'
  | 'policy';

export interface RendererWorkspaceSummary extends WorkspaceRuntimeSummary {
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
let sessionExpiryHandling = false;

const DESKTOP_NOTIFY_ALERT_KINDS: ReadonlySet<Alert['kind']> = new Set([
  'merge_ready',
  'review_escalated',
  'pane_exited',
  'pane_stalled',
  'human_input_needed',
]);

const VALID_NAV_VIEWS: ReadonlySet<string> = new Set(['panes', 'board', 'patrols', 'settings']);

export const TERMINAL_LINE_HEIGHT_STORAGE_KEY = '24hours:terminalLineHeight' as const;
export const TERMINAL_FONT_WEIGHT_STORAGE_KEY = '24hours:terminalFontWeight' as const;
export const TERMINAL_MIN_CONTRAST_STORAGE_KEY = '24hours:terminalMinContrast' as const;

const STORAGE_KEYS = {
  theme: '24hours:theme',
  alternateTheme: '24hours:alternateTheme',
  locale: LOCALE_STORAGE_KEY,
  daemonUrl: '24hours:daemonUrl',
  authToken: '24hours:authToken',
  activeWorkspaceId: '24hours:activeWorkspaceId',
  paneLayout: '24hours:paneLayout',
  railCollapsed: '24hours:railCollapsed',
  uiFontSize: '24hours:uiFontSize',
  uiFontFamily: UI_FONT_STORAGE_KEY,
  terminalFontSize: '24hours:terminalFontSize',
  terminalFontFamily: TERMINAL_FONT_STORAGE_KEY,
  terminalLineHeight: TERMINAL_LINE_HEIGHT_STORAGE_KEY,
  terminalFontWeight: TERMINAL_FONT_WEIGHT_STORAGE_KEY,
  terminalMinContrast: TERMINAL_MIN_CONTRAST_STORAGE_KEY,
  terminalRenderer: '24hours:terminalRenderer',
  changesDrawerOpen: '24hours:changesDrawerOpen',
  companionDrawerTab: '24hours:companionDrawerTab',
  workspaceOrder: '24hours:workspaceOrder',
} as const;

function clampUiFontSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_UI_FONT_SIZE;
  return Math.max(MIN_UI_FONT_SIZE, Math.min(MAX_UI_FONT_SIZE, Math.round(size)));
}

export const DEFAULT_TERMINAL_FONT_SIZE = 14;
export const MIN_TERMINAL_FONT_SIZE = 10;
export const MAX_TERMINAL_FONT_SIZE = 22;

export const DEFAULT_TERMINAL_LINE_HEIGHT = 1.0;
export const MIN_TERMINAL_LINE_HEIGHT = 0.9;
export const MAX_TERMINAL_LINE_HEIGHT = 1.4;
export const TERMINAL_LINE_HEIGHT_STEP = 0.05;

export const DEFAULT_TERMINAL_FONT_WEIGHT: TerminalFontWeightPreference = 'auto';

export type TerminalMinimumContrastRatio = 1 | 4.5 | 7;
export const DEFAULT_TERMINAL_MIN_CONTRAST: TerminalMinimumContrastRatio = 1;

export type TerminalRendererMode = 'auto' | 'webgl' | 'dom';
export const DEFAULT_TERMINAL_RENDERER: TerminalRendererMode = 'auto';
const VALID_TERMINAL_RENDERERS: ReadonlySet<string> = new Set(['auto', 'webgl', 'dom']);

export function normalizeTerminalRendererMode(raw: unknown): TerminalRendererMode {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (VALID_TERMINAL_RENDERERS.has(trimmed)) {
      return trimmed as TerminalRendererMode;
    }
  }
  return DEFAULT_TERMINAL_RENDERER;
}

export function clampTerminalLineHeight(raw: unknown): number {
  let value: number;
  if (typeof raw === 'number') {
    value = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) {
      return DEFAULT_TERMINAL_LINE_HEIGHT;
    }
    value = Number(trimmed);
  } else {
    return DEFAULT_TERMINAL_LINE_HEIGHT;
  }
  if (!Number.isFinite(value)) return DEFAULT_TERMINAL_LINE_HEIGHT;
  const clamped = Math.max(MIN_TERMINAL_LINE_HEIGHT, Math.min(MAX_TERMINAL_LINE_HEIGHT, value));
  return Math.round(clamped * 100) / 100;
}

export function normalizeTerminalFontWeight(raw: unknown): TerminalFontWeightPreference {
  if (raw === 'auto') return 'auto';
  if (raw === 400 || raw === 500 || raw === 600) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === 'auto') return 'auto';
    if (trimmed === '400') return 400;
    if (trimmed === '500') return 500;
    if (trimmed === '600') return 600;
  }
  return DEFAULT_TERMINAL_FONT_WEIGHT;
}

export function normalizeTerminalMinContrast(raw: unknown): TerminalMinimumContrastRatio {
  if (raw === 1 || raw === 4.5 || raw === 7) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '1' || trimmed === '1.0') return 1;
    if (trimmed === '4.5') return 4.5;
    if (trimmed === '7' || trimmed === '7.0') return 7;
  }
  return DEFAULT_TERMINAL_MIN_CONTRAST;
}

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

function removeStorage(key: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // ignore storage errors
  }
}

export function resolveWorkspaceOrderTargetKey(target: {
  activeMachineId?: string | null;
  daemonUrl?: string | null;
}): string {
  const machineId = target.activeMachineId?.trim();
  if (machineId && machineId !== LOCAL_MACHINE_ID) {
    return `machine:${machineId}`;
  }
  const rawUrl = target.daemonUrl?.trim().replace(/\/+$/, '');
  if (!rawUrl) return 'local';
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const normalizedHost = host === 'localhost' ? '127.0.0.1' : host;
    const port = parsed.port
      ? `:${parsed.port}`
      : parsed.protocol === 'https:'
        ? ':443'
        : parsed.protocol === 'http:'
          ? ':80'
          : '';
    const path =
      parsed.pathname && parsed.pathname !== '/'
        ? parsed.pathname.replace(/\/+$/, '')
        : '';
    return `${parsed.protocol}//${normalizedHost}${port}${path}`;
  } catch {
    return rawUrl.toLowerCase();
  }
}

export function getWorkspaceOrderStorageKey(targetKey: string): string {
  return `${STORAGE_KEYS.workspaceOrder}:${targetKey}`;
}

export function loadWorkspaceOrder(targetKey: string): string[] {
  const raw = readStorage(getWorkspaceOrderStorageKey(targetKey));
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const entry of parsed) {
      if (typeof entry !== 'string') continue;
      const trimmed = entry.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      deduped.push(trimmed);
    }
    return deduped;
  } catch {
    return [];
  }
}

export function saveWorkspaceOrder(targetKey: string, orderIds: readonly string[]): void {
  const key = getWorkspaceOrderStorageKey(targetKey);
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const entry of orderIds) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    deduped.push(trimmed);
  }
  if (deduped.length === 0) {
    removeStorage(key);
    return;
  }
  writeStorage(key, JSON.stringify(deduped));
}

export function applyWorkspaceOrder<T extends { id: string }>(
  workspaces: readonly T[],
  savedOrder: readonly string[],
): T[] {
  if (workspaces.length <= 1 || savedOrder.length === 0) {
    return workspaces.slice();
  }
  const byId = new Map<string, T>();
  for (const ws of workspaces) {
    if (!byId.has(ws.id)) byId.set(ws.id, ws);
  }
  const ordered: T[] = [];
  const placed = new Set<string>();
  for (const id of savedOrder) {
    if (placed.has(id)) continue;
    const ws = byId.get(id);
    if (!ws) continue;
    placed.add(id);
    ordered.push(ws);
  }
  for (const ws of workspaces) {
    if (placed.has(ws.id)) continue;
    placed.add(ws.id);
    ordered.push(ws);
  }
  return ordered;
}

export function reorderWorkspaceList<T extends { id: string }>(
  workspaces: readonly T[],
  fromId: string,
  toId: string,
  edge: 'before' | 'after',
): T[] {
  if (!fromId || !toId || fromId === toId) return workspaces as T[];
  const fromIdx = workspaces.findIndex((item) => item.id === fromId);
  if (fromIdx < 0 || !workspaces.some((item) => item.id === toId)) {
    return workspaces as T[];
  }
  const next = workspaces.slice();
  const [moved] = next.splice(fromIdx, 1);
  const targetIdx = next.findIndex((item) => item.id === toId);
  if (targetIdx < 0) return workspaces as T[];
  const insertIdx = edge === 'before' ? targetIdx : targetIdx + 1;
  if (insertIdx === fromIdx) return workspaces as T[];
  next.splice(insertIdx, 0, moved!);
  return next;
}

function syncSavedWorkspaceOrder(
  state: Pick<AppState, 'activeMachineId' | 'daemonUrl'>,
  orderedWorkspaceIds: readonly string[],
): void {
  if (!state.daemonUrl.trim() && state.activeMachineId === LOCAL_MACHINE_ID) {
    return;
  }
  const targetKey = resolveWorkspaceOrderTargetKey(state);
  const savedOrder = loadWorkspaceOrder(targetKey);
  if (savedOrder.length === 0) return;
  const changed =
    savedOrder.length !== orderedWorkspaceIds.length ||
    savedOrder.some((id, index) => id !== orderedWorkspaceIds[index]);
  if (changed) {
    saveWorkspaceOrder(targetKey, orderedWorkspaceIds);
  }
}

export function isDefaultLocalDaemonUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost') return false;
    if (parsed.port !== String(DEFAULT_DAEMON_PORT)) return false;
    if (parsed.pathname !== '' && parsed.pathname !== '/') return false;
    if (parsed.search || parsed.hash) return false;
    return true;
  } catch {
    return false;
  }
}

export function resolveDesktopDaemonTarget(
  rawUrl: string,
  rawToken = '',
): DaemonTargetConfig {
  const daemonUrl = rawUrl.trim().replace(/\/+$/, '');
  const authToken = rawToken.trim() || undefined;
  if (isDefaultLocalDaemonUrl(daemonUrl)) {
    const parsed = new URL(daemonUrl);
    return {
      mode: 'local',
      url: daemonUrl,
      host: parsed.hostname.toLowerCase(),
      port: DEFAULT_DAEMON_PORT,
      authToken,
    };
  }
  return {
    mode: 'remote',
    url: daemonUrl,
    authToken,
  };
}

export function hasHostedWebMeta(
  doc: Pick<Document, 'querySelector'> | undefined =
    typeof document !== 'undefined' ? document : undefined,
): boolean {
  if (!doc || typeof doc.querySelector !== 'function') return false;
  try {
    const meta = doc.querySelector('meta[name="24hours-hosted"]');
    return meta?.getAttribute?.('content')?.trim() === '1';
  } catch {
    return false;
  }
}

export function isHostedWebOrigin(
  loc?: Pick<Location, 'protocol' | 'origin' | 'hostname' | 'port'>,
  doc?: Pick<Document, 'querySelector'>,
): boolean {
  if (!loc) return false;
  if (loc.protocol !== 'http:' && loc.protocol !== 'https:') return false;
  if (!loc.origin || loc.origin === 'null') return false;
  if (hasHostedWebMeta(doc)) return true;
  const host = loc.hostname.toLowerCase();
  const isLocalDevPort =
    (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1') &&
    (loc.port === '5173' || loc.port === '3000' || loc.port === '');
  return !isLocalDevPort;
}

export function resolveInitialDaemonUrl(): string {
  if (typeof window === 'undefined') return DEFAULT_DAEMON_URL;

  // 1. Electron preload bridge takes precedence; never fall back to browser localStorage when present.
  const bridge = window.twentyFourHours;
  if (bridge) {
    const fromBridge = bridge.daemonUrl || bridge.getDaemonUrl?.();
    if (fromBridge && fromBridge.trim()) return fromBridge.trim().replace(/\/+$/, '');
    if (hasDesktopMachinesBridge(bridge)) return '';
    return DEFAULT_DAEMON_URL;
  }

  // 2. Opt-in daemon-hosted remote/local Web UI always binds to its serving origin first
  // so stale localStorage overrides never redirect same-origin Cookie/WS traffic elsewhere.
  if (isHostedWebOrigin(window.location)) {
    return window.location.origin.replace(/\/+$/, '');
  }

  // 3. Saved user override in localStorage (local Vite dev / browser mode only)
  const saved = readStorage(STORAGE_KEYS.daemonUrl);
  if (saved && saved.trim()) {
    return saved.trim().replace(/\/+$/, '');
  }

  return DEFAULT_DAEMON_URL;
}

export function resolveInitialAuthToken(): string {
  if (typeof window === 'undefined') return '';

  const bridge = window.twentyFourHours;
  if (bridge) {
    return bridge.authToken?.trim() ?? '';
  }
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

function resolveInitialThemePreset(): ThemePresetId {
  const saved = readStorage(STORAGE_KEYS.theme);
  return isThemePresetId(saved) ? saved : 'dark';
}

function resolveAlternateTheme(appearance: ThemeMode): ThemePresetId {
  const saved = readStorage(STORAGE_KEYS.alternateTheme);
  if (isThemePresetId(saved) && getThemePreset(saved).appearance !== appearance) return saved;
  return appearance === 'dark' ? 'light' : 'dark';
}

function resolveInitialUiFontSize(): number {
  const saved = readStorage(STORAGE_KEYS.uiFontSize)?.trim();
  // Keep the pre-paint preference in index.html in sync with this parser.
  return saved && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(saved)
    ? clampUiFontSize(Number(saved))
    : DEFAULT_UI_FONT_SIZE;
}

function applyUiFontSizeToDocument(size: number): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.uiFontSize = String(size);
  root.style.setProperty('--ui-font-scale', String(size / DEFAULT_UI_FONT_SIZE));
}

function resolveInitialTerminalFontSize(): number {
  const saved = readStorage(STORAGE_KEYS.terminalFontSize);
  if (!saved) return DEFAULT_TERMINAL_FONT_SIZE;
  return clampTerminalFontSize(Number(saved));
}

function resolveInitialUiFontFamily(): string {
  return normalizeUiFontFamily(readStorage(STORAGE_KEYS.uiFontFamily));
}

function resolveInitialTerminalFontFamily(): string {
  return normalizeTerminalFontFamily(readStorage(STORAGE_KEYS.terminalFontFamily));
}

function resolveInitialTerminalRenderer(): TerminalRendererMode {
  return normalizeTerminalRendererMode(readStorage(STORAGE_KEYS.terminalRenderer));
}

function resolveInitialTerminalLineHeight(): number {
  return clampTerminalLineHeight(readStorage(STORAGE_KEYS.terminalLineHeight));
}

function resolveInitialTerminalFontWeight(): TerminalFontWeightPreference {
  return normalizeTerminalFontWeight(readStorage(STORAGE_KEYS.terminalFontWeight));
}

function resolveInitialTerminalMinContrast(): TerminalMinimumContrastRatio {
  return normalizeTerminalMinContrast(readStorage(STORAGE_KEYS.terminalMinContrast));
}

export function syncNativeWindowTheme(presetId: ThemePresetId): void {
  if (typeof window === 'undefined') return;
  const setWindowTheme = window.twentyFourHours?.setWindowTheme;
  if (typeof setWindowTheme !== 'function') return;
  const { appearance, appBackground } = getThemePreset(presetId);
  try {
    void Promise.resolve(
      setWindowTheme({ theme: appearance, backgroundColor: appBackground }),
    ).catch(() => {
      // ignore IPC errors
    });
  } catch {
    // ignore synchronous bridge errors
  }
}

function applyThemeToDocument(presetId: ThemePresetId): ThemeMode {
  const { appearance } = getThemePreset(presetId);
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.dataset.theme = presetId;
    root.classList.toggle('dark', appearance === 'dark');
    root.style.colorScheme = appearance;
  }
  syncNativeWindowTheme(presetId);
  return appearance;
}

function applyLocaleToDocument(locale: Locale): void {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = locale;
}

export interface AdapterModelsState {
  loading: boolean;
  result?: GetAdapterModelsResponse;
  error?: string;
  expiresAt?: number;
}

const pendingModelRequests = new Map<AdapterId, Promise<void>>();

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

export interface WarmWorkspaceStageSnapshot {
  workspace: WorkspaceConfig;
  panes: PaneRuntimeState[];
  tasks: Task[];
  handoffs: HandoffEvent[];
  handoffsTotal: number | null;
  patrols: PatrolConfig[];
  recentPatrolRuns: PatrolRun[];
  alerts: Alert[];
  unseenCompletedPaneIds: string[];
  pendingPaneActions: PendingPaneActions;
  viewState: WorkspacePaneViewState;
}

const EMPTY_PANES: PaneRuntimeState[] = [];
const EMPTY_TASKS: Task[] = [];
const EMPTY_HANDOFFS: HandoffEvent[] = [];
const EMPTY_PATROL_RUNS: PatrolRun[] = [];
const EMPTY_STRING_LIST: string[] = [];

type PaneLifecycleAction = 'start' | 'stop' | 'restart' | 'interrupt';
type PendingPaneActions = Partial<Record<string, PaneLifecycleAction>>;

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
  newWorkspaceModalOpen: boolean;
  addMachineModalOpen: boolean;
  editingMachine: MachineProfile | null;
  alertsPopoverOpen: boolean;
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
  patrols: PatrolConfig[];
  recentPatrolRuns: PatrolRun[];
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
  setSelectedTaskId: (taskId: string | null) => void;
  openBoardWithFilters: (filters: { source?: BoardSourceFilter; status?: BoardStatusFilter }) => void;
  consumeBoardFilterPreset: (seq: number) => void;
  loadMoreHandoffs: (pageSize?: number) => Promise<{ loaded: number; hasMore: boolean }>;
  setNewWorkspaceModalOpen: (open: boolean) => void;
  openAddMachineModal: (machine?: MachineProfile | null) => void;
  closeAddMachineModal: () => void;
  setAlertsPopoverOpen: (open: boolean) => void;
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
  handleNotificationTarget: (target: NotificationTarget) => Promise<void>;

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
  trustRepoConfig: (workspaceId: string, trust: boolean) => Promise<WorkspaceConfig | null>;
  createWorkspace: (payload: CreateWorkspaceRequest) => Promise<WorkspaceConfig>;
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

  createTask: (payload: CreateTaskRequest, workspaceId?: string) => Promise<Task | null>;
  updateTask: (taskId: string, payload: UpdateTaskRequest) => Promise<Task | null>;
  deleteTask: (taskId: string) => Promise<void>;
  transferTask: (taskId: string, payload: TransferTaskRequest) => Promise<TransferTaskResponse>;
  handoffTask: (taskId: string, payload: CreateHandoffRequest, workspaceId?: string) => Promise<boolean>;
  recordReview: (taskId: string, payload: RecordReviewRequest) => Promise<boolean>;

  createPatrol: (payload: CreatePatrolRequest) => Promise<void>;
  updatePatrol: (patrolId: string, payload: UpdatePatrolRequest) => Promise<void>;
  deletePatrol: (patrolId: string) => Promise<void>;
  runPatrolNow: (patrolId: string) => Promise<PatrolRun | null>;

  ackAlert: (alertId: string, workspaceId?: string) => Promise<void>;
  ackAllAlerts: () => Promise<void>;

  fetchWebhooks: () => Promise<WebhookTarget[]>;
  createWebhook: (payload: CreateWebhookRequest) => Promise<WebhookTarget>;
  updateWebhook: (webhookId: string, payload: UpdateWebhookRequest) => Promise<WebhookTarget>;
  deleteWebhook: (webhookId: string) => Promise<boolean>;
  testWebhook: (webhookId: string) => Promise<TestWebhookResponse>;
}

const initialDaemonUrl = resolveInitialDaemonUrl();
const initialAuthToken = resolveInitialAuthToken();
const initialThemePreset = resolveInitialThemePreset();
const initialTheme = applyThemeToDocument(initialThemePreset);
let alternateThemePreset = resolveAlternateTheme(initialTheme);
const initialLocale = resolveInitialLocale();
const initialUiFontSize = resolveInitialUiFontSize();
const initialUiFontFamily = resolveInitialUiFontFamily();
const initialTerminalFontFamily = resolveInitialTerminalFontFamily();

apiClient.setConfig(initialDaemonUrl, initialAuthToken);
applyLocaleToDocument(initialLocale);
applyUiFontSizeToDocument(initialUiFontSize);
applyFontFamiliesToDocument(initialUiFontFamily, initialTerminalFontFamily);

function getErrorMessage(err: unknown): string {
  if (err instanceof ApiClientError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

function workspaceConnectionError(err: unknown) {
  return err instanceof ApiClientError && (err.status === 401 || err.status === 403)
    ? 'workspaceLoad.accessDenied' : 'workspaceLoad.unavailable';
}

function buildHandoffDeliveryToast(
  locale: Locale,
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
    ? translate(locale, 'toast.handoff.escalatedManual')
    : translate(locale, 'toast.handoff.escalatedCapReached');
  const errDetail = handoff.deliveryError || handoff.error || undefined;

  switch (handoff.deliveryStatus) {
    case 'delivered':
      return {
        title: escalated
          ? escalationTitle
          : isTaskHandoff
            ? translate(locale, 'toast.handoff.deliveredTask')
            : translate(locale, 'toast.handoff.deliveredPane'),
        description: fallbackDescription,
        tone: escalated ? 'warning' : 'success',
      };

    case 'waiting_draft_shield':
      return {
        title: escalated
          ? translate(locale, 'toast.handoff.escalatedDraftShield', { title: escalationTitle })
          : translate(locale, 'toast.handoff.deferredDraftShield'),
        description: errDetail || translate(locale, 'toast.handoff.draftShieldDesc'),
        tone: 'warning',
      };

    case 'waiting_idle':
      return {
        title: escalated
          ? translate(locale, 'toast.handoff.escalatedWaitingIdle', { title: escalationTitle })
          : translate(locale, 'toast.handoff.waitingIdle'),
        description: errDetail || fallbackDescription,
        tone: 'info',
      };

    case 'queued':
      return {
        title: escalated
          ? translate(locale, 'toast.handoff.escalatedQueued', { title: escalationTitle })
          : isTaskHandoff
            ? translate(locale, 'toast.handoff.queuedTask')
            : translate(locale, 'toast.handoff.queuedPane'),
        description: errDetail || translate(locale, 'toast.handoff.queuedDesc'),
        tone: 'warning',
      };

    case 'failed':
      return {
        title: isTaskHandoff
          ? translate(locale, 'toast.handoff.failedTask')
          : translate(locale, 'toast.handoff.failedPane'),
        description: errDetail || translate(locale, 'toast.handoff.failedDesc'),
        tone: 'error',
      };

    case 'cancelled':
      return {
        title: isTaskHandoff
          ? translate(locale, 'toast.handoff.cancelledTask')
          : translate(locale, 'toast.handoff.cancelledPane'),
        description: errDetail || fallbackDescription,
        tone: 'warning',
      };
  }
}

// List requests supersede one another. Live mutations only supersede affected records.
let workspaceListRequestSeq = 0;
let daemonConnectionAttempt = 0;
let machineSwitchSeq = 0;
let pendingMachineSwitchTargetId: string | null = null;
let alertHydrationSeq = 0;
let webhooksRequestSeq = 0;
let workspaceListSync: 'startup' | 'reconnect' | undefined;
// Request starts and live events share a clock for ordering equal server timestamps.
let workspaceEventSeq = 0;
let workspaceTargetSeq = 0;
interface TrackedTaskFlags {
  open: boolean;
  ready: boolean;
  status: Task['status'];
  archived: boolean;
  seq: number;
  synced: boolean;
}

const workspaceMutationSeq = new Map<string, number>();
const workspaceConfigCommitStartSeq = new Map<string, number>();
const workspaceDeletedSeq = new Map<string, number>();
const paneStatusMutationSeq = new Map<string, number>();
const paneActionRequests = new Map<string, { actions: PendingPaneActions }>();
const workspaceTaskMutationSeq = new Map<string, number>();
const workspaceTaskSummaryMutationSeq = new Map<string, number>();
const syntheticTaskSummaryWorkspaces = new Set<string>();
const alertMutationSeq = new Map<string, number>();
const trackedWorkspaceTasks = new Map<string, Map<string, TrackedTaskFlags>>();
const loadMoreHandoffsInFlight = new Set<string>();
const toastDismissTimers = new Map<string, ReturnType<typeof setTimeout> | number>();
let pendingLocalCreateCount = 0;
let selectionSeq = 0;
let snapshotRequestSeq = 0;
// Only a successful snapshot can supersede an earlier request for the same selection.
let committedSeqForSelection = 0;
let navigationSeq = 0;
let explicitPaneFocusSeq = 0;
function nextExplicitPaneFocus(
  prev: ExplicitPaneFocusSignal | null,
  paneId: string,
  claimResize = false,
): ExplicitPaneFocusSignal {
  explicitPaneFocusSeq = Math.max(explicitPaneFocusSeq, prev?.seq ?? 0) + 1;
  return claimResize
    ? { paneId, seq: explicitPaneFocusSeq, claimResize: true }
    : { paneId, seq: explicitPaneFocusSeq };
}
let explicitPatrolsFocusCounter = 0;
function nextExplicitPatrolsFocusSeq(prev: number): number {
  explicitPatrolsFocusCounter = Math.max(explicitPatrolsFocusCounter, prev) + 1;
  return explicitPatrolsFocusCounter;
}
// Only the current selection has waiters. A new selection releases them before advancing the sequence.
const selectionCommitWaiters = new Set<() => void>();

function waitForSelectionCommitted(sel: number): Promise<void> {
  if (sel !== selectionSeq || committedSeqForSelection !== 0) return Promise.resolve();
  return new Promise((resolve) => { selectionCommitWaiters.add(resolve); });
}

function settleSelectionWaiters(sel: number): void {
  if (sel !== selectionSeq) return;
  for (const resolve of selectionCommitWaiters) resolve();
  selectionCommitWaiters.clear();
}

function beginWorkspaceSelection(): number {
  settleSelectionWaiters(selectionSeq);
  committedSeqForSelection = 0;
  return ++selectionSeq;
}

export function resetWorkspaceSync(): void {
  workspaceTargetSeq = ++workspaceEventSeq;
  workspaceListRequestSeq++;
  alertHydrationSeq++;
  webhooksRequestSeq++;
  workspaceListSync = undefined;
  workspaceMutationSeq.clear();
  workspaceConfigCommitStartSeq.clear();
  workspaceDeletedSeq.clear();
  paneStatusMutationSeq.clear();
  paneActionRequests.clear();
  workspaceTaskMutationSeq.clear();
  workspaceTaskSummaryMutationSeq.clear();
  syntheticTaskSummaryWorkspaces.clear();
  alertMutationSeq.clear();
  trackedWorkspaceTasks.clear();
  loadMoreHandoffsInFlight.clear();
  for (const timer of toastDismissTimers.values()) {
    clearTimeout(timer as ReturnType<typeof setTimeout>);
  }
  toastDismissTimers.clear();
  recentToastKeys.clear();
  recentDesktopNotifKeys.clear();
  sessionExpiryHandling = false;
  pendingLocalCreateCount = 0;
  if (typeof useAppStore !== 'undefined') {
    const state = useAppStore.getState();
    const hasWarm =
      state.warmWorkspaceIds.length > 0 || Object.keys(state.warmWorkspaceSnapshots).length > 0;
    const hasToasts = state.toasts.length > 0;
    if (hasWarm || hasToasts) {
      useAppStore.setState({
        ...(hasWarm ? clearWarmWorkspaces() : {}),
        ...(hasToasts ? { toasts: [] } : {}),
      });
    }
  }
  beginWorkspaceSelection();
}

function toWorkspaceTaskSummary(task: Task): WorkspaceTaskSummary {
  return {
    id: task.id,
    ...(task.seq !== undefined ? { seq: task.seq } : {}),
    title: task.title,
  };
}

function toWorkspaceTaskSummaries(
  tasks: readonly Task[],
  panes: readonly PaneRuntimeState[] = [],
): WorkspaceTaskSummary[] {
  const boundTaskIds = new Set(
    panes
      .map((pane) => pane.activeTaskId)
      .filter((taskId): taskId is string => Boolean(taskId)),
  );
  return tasks
    .filter((task) => boundTaskIds.has(task.id) || (!task.archived && task.status !== 'done'))
    .map(toWorkspaceTaskSummary);
}

function upsertWorkspaceSummaryTask(
  existingTasks: readonly WorkspaceTaskSummary[] | undefined,
  task: Task,
  panes: readonly PaneRuntimeState[] | undefined,
): WorkspaceTaskSummary[] {
  const isBound = Boolean(panes?.some((pane) => pane.activeTaskId === task.id));
  const keep = isBound || (!task.archived && task.status !== 'done');
  const list = existingTasks ?? [];
  if (!keep) {
    return list.filter((item) => item.id !== task.id);
  }
  const nextEntry = toWorkspaceTaskSummary(task);
  if (list.some((item) => item.id === task.id)) {
    return list.map((item) => (item.id === task.id ? nextEntry : item));
  }
  return [nextEntry, ...list];
}

function removeWorkspaceSummaryTask(
  existingTasks: readonly WorkspaceTaskSummary[] | undefined,
  taskId: string,
): WorkspaceTaskSummary[] | undefined {
  if (!existingTasks) return undefined;
  return existingTasks.filter((item) => item.id !== taskId);
}

function mergeWorkspaceSummaryTasks(
  incoming: WorkspaceTaskSummary[] | undefined,
  existing: WorkspaceTaskSummary[] | undefined,
  hasLiveMutation: boolean,
  isSyntheticExisting: boolean,
): WorkspaceTaskSummary[] | undefined {
  if (!hasLiveMutation) {
    return incoming ?? existing;
  }
  if (!existing) return incoming;
  if (!isSyntheticExisting || !incoming) return existing;
  const byId = new Map(incoming.map((item) => [item.id, item]));
  for (const item of existing) {
    byId.set(item.id, item);
  }
  return [...byId.values()];
}

function toTrackedTaskFlags(task: Task, seq: number, synced = true): TrackedTaskFlags {
  return {
    open: !task.archived && task.status !== 'done',
    ready: !task.archived && task.status === 'ready',
    status: task.status,
    archived: Boolean(task.archived),
    seq,
    synced,
  };
}

function seedTrackedWorkspaceTasks(workspaceId: string, tasks: readonly Task[]): void {
  const seq = ++workspaceEventSeq;
  const map = new Map<string, TrackedTaskFlags>();
  for (const task of tasks) {
    map.set(task.id, toTrackedTaskFlags(task, seq, true));
  }
  trackedWorkspaceTasks.set(workspaceId, map);
}

function pruneStaleTrackedWorkspaceTasks(
  displayedId: string | null,
  validWorkspaceIds: ReadonlySet<string>,
  seqBefore: number,
): void {
  for (const [wid, taskMap] of trackedWorkspaceTasks) {
    if (!validWorkspaceIds.has(wid)) {
      trackedWorkspaceTasks.delete(wid);
      continue;
    }
    if (displayedId && wid === displayedId) continue;
    // Skip pruning workspaces whose counts came from newer live WS mutations after seqBefore.
    if ((workspaceTaskMutationSeq.get(wid) ?? 0) > seqBefore) continue;
    for (const [taskId, flags] of taskMap) {
      if (flags.seq <= seqBefore) taskMap.delete(taskId);
    }
    if (taskMap.size === 0) trackedWorkspaceTasks.delete(wid);
  }
}

function trimAlertWindow(alerts: readonly Alert[], limit = 100): Alert[] {
  const byId = new Map<string, Alert>();
  for (const alert of alerts) {
    byId.set(alert.id, alert);
  }
  const sorted = [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  let unackedCount = 0;
  for (const alert of sorted) {
    if (!alert.acknowledged) unackedCount += 1;
  }
  let remainingAckSlots = Math.max(0, limit - unackedCount);
  const kept: Alert[] = [];
  for (const alert of sorted) {
    if (!alert.acknowledged) {
      kept.push(alert);
    } else if (remainingAckSlots > 0) {
      remainingAckSlots -= 1;
      kept.push(alert);
    }
  }
  return kept;
}

function mergeHydratedWorkspaceAlerts(
  existingAlerts: readonly Alert[],
  fetchedAlerts: readonly Alert[],
  seqBefore: number,
): Alert[] {
  const byId = new Map<string, Alert>();
  for (const alert of fetchedAlerts) {
    byId.set(alert.id, alert);
  }
  for (const existing of existingAlerts) {
    if ((alertMutationSeq.get(existing.id) ?? 0) > seqBefore) {
      byId.set(existing.id, existing);
    }
  }
  return trimAlertWindow([...byId.values()]);
}

function applyAlertToSummary(
  existing: RendererWorkspaceSummary | undefined,
  alert: Alert,
  kind: 'created' | 'updated',
): RendererWorkspaceSummary {
  const prevAlerts = existing?.alerts ?? [];
  const prevEntry = prevAlerts.find((a) => a.id === alert.id);
  const nextAlerts =
    kind === 'created'
      ? trimAlertWindow([alert, ...prevAlerts.filter((a) => a.id !== alert.id)])
      : prevEntry
        ? trimAlertWindow(prevAlerts.map((a) => (a.id === alert.id ? alert : a)))
        : trimAlertWindow([...prevAlerts, alert]);

  const cachedUnacked = nextAlerts.filter((a) => !a.acknowledged).length;
  const baseCount =
    existing?.unackedAlertCount ?? prevAlerts.filter((a) => !a.acknowledged).length;
  let nextUnacked = baseCount;
  if (prevEntry) {
    if (!prevEntry.acknowledged && alert.acknowledged) {
      nextUnacked = Math.max(0, baseCount - 1);
    } else if (prevEntry.acknowledged && !alert.acknowledged) {
      nextUnacked = baseCount + 1;
    }
  } else if (!alert.acknowledged) {
    nextUnacked = baseCount + 1;
  } else if (kind === 'updated' && alert.acknowledged && baseCount > 0) {
    // Out-of-cache alert acknowledged: decrement baseCount without dropping below cached unacked alerts.
    nextUnacked = Math.max(0, baseCount - 1);
  }
  nextUnacked = Math.max(cachedUnacked, nextUnacked);

  return {
    runningPaneCount: existing?.runningPaneCount ?? 0,
    openTaskCount: existing?.openTaskCount ?? 0,
    enabledPatrolCount: existing?.enabledPatrolCount ?? 0,
    ...(existing?.readyTaskCount !== undefined
      ? { readyTaskCount: existing.readyTaskCount }
      : {}),
    ...(existing?.panes ? { panes: existing.panes } : {}),
    unackedAlertCount: nextUnacked,
    alerts: nextAlerts,
  };
}

export function getGlobalUnackedAlertCount(
  activeAlerts: readonly Alert[],
  currentWorkspaceId: string | null,
  workspaceSummaries: Readonly<Record<string, RendererWorkspaceSummary>>,
): number {
  let total = activeAlerts.filter((a) => !a.acknowledged).length;
  for (const [wid, summary] of Object.entries(workspaceSummaries)) {
    if (currentWorkspaceId && wid === currentWorkspaceId) continue;
    total +=
      summary.unackedAlertCount ??
      (summary.alerts ? summary.alerts.filter((a) => !a.acknowledged).length : 0);
  }
  return total;
}

export function getGlobalAlerts(
  activeAlerts: readonly Alert[],
  currentWorkspaceId: string | null,
  workspaceSummaries: Readonly<Record<string, RendererWorkspaceSummary>>,
): Alert[] {
  const seen = new Set<string>();
  const combined: Alert[] = [];
  for (const alert of activeAlerts) {
    if (seen.has(alert.id)) continue;
    seen.add(alert.id);
    combined.push(alert);
  }
  for (const [wid, summary] of Object.entries(workspaceSummaries)) {
    if (currentWorkspaceId && wid === currentWorkspaceId) continue;
    for (const alert of summary.alerts ?? []) {
      if (seen.has(alert.id)) continue;
      seen.add(alert.id);
      combined.push(alert);
    }
  }
  return combined.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function recordWorkspaceMutation(workspaceId: string): void {
  workspaceMutationSeq.set(workspaceId, ++workspaceEventSeq);
}

function recordWorkspaceDeletion(workspaceId: string): void {
  workspaceDeletedSeq.set(workspaceId, ++workspaceEventSeq);
  workspaceMutationSeq.delete(workspaceId);
  workspaceConfigCommitStartSeq.delete(workspaceId);
  workspaceTaskMutationSeq.delete(workspaceId);
  workspaceTaskSummaryMutationSeq.delete(workspaceId);
  trackedWorkspaceTasks.delete(workspaceId);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(`${STORAGE_KEYS.changesDrawerOpen}:${workspaceId}`);
      window.localStorage.removeItem(`${STORAGE_KEYS.companionDrawerTab}:${workspaceId}`);
    }
  } catch {
    // ignore unavailable storage
  }
}

function workspaceDeletedAfter(workspaceId: string, seq: number): boolean {
  return (workspaceDeletedSeq.get(workspaceId) ?? 0) > seq;
}

function workspaceMutatedAfter(workspaceId: string, seq: number): boolean {
  return (workspaceMutationSeq.get(workspaceId) ?? 0) > seq;
}

function workspaceConfigTimestamp(workspace: WorkspaceConfig): number {
  const updated = Date.parse(workspace.updatedAt);
  let latest = Number.isNaN(updated) ? -Infinity : updated;
  for (const configs of [workspace.panes, workspace.patrols]) {
    for (const config of configs) {
      if (!('updatedAt' in config) || typeof config.updatedAt !== 'string') continue;
      const timestamp = Date.parse(config.updatedAt);
      if (timestamp > latest) latest = timestamp;
    }
  }
  return latest === -Infinity ? 0 : latest;
}

function chooseWorkspaceConfig(
  current: WorkspaceConfig | undefined,
  incoming: WorkspaceConfig,
  startSeq: number,
): WorkspaceConfig {
  const { id } = incoming;
  if (current) {
    const incomingTs = workspaceConfigTimestamp(incoming);
    const currentTs = workspaceConfigTimestamp(current);
    if (incomingTs < currentTs || (incomingTs === currentTs &&
        ((workspaceConfigCommitStartSeq.get(id) ?? 0) > startSeq || workspaceMutatedAfter(id, startSeq)))) {
      return current;
    }
  }
  workspaceConfigCommitStartSeq.set(id, startSeq);
  return incoming;
}

function displayedWorkspaceId(state: AppState): string | null {
  return state.activeWorkspace?.id ?? state.activeWorkspaceId;
}

function isDisplayedWorkspace(state: AppState, wid: string): boolean {
  return displayedWorkspaceId(state) === wid;
}

function canRefreshWorkspace(state: AppState, wid: string): boolean {
  return state.activeWorkspaceId === wid && isDisplayedWorkspace(state, wid);
}

function setWorkspaceTarget(workspaceId: string | null): void {
  writeStorage(STORAGE_KEYS.activeWorkspaceId, workspaceId ?? '');
  wsClient.subscribeWorkspace(workspaceId);
}

function savedCompanionDrawer(workspaceId: string | null): Pick<AppState, 'changesDrawerOpen' | 'companionDrawerTab'> {
  const tab = workspaceId === null ? null : readStorage(`${STORAGE_KEYS.companionDrawerTab}:${workspaceId}`);
  return {
    changesDrawerOpen: workspaceId !== null && readStorage(`${STORAGE_KEYS.changesDrawerOpen}:${workspaceId}`) === '1',
    companionDrawerTab: tab === 'files' || tab === 'commits' || tab === 'gate' ? tab : 'changes',
  };
}

function workspacePaneSelection(
  state: AppState,
  workspace: WorkspaceConfig | null,
  isWorkspaceSwitch: boolean,
  preservedViewState?: WorkspacePaneViewState,
) {
  const panes = workspace?.panes ?? [];
  const order = workspace ? state.workspaceTabOrder[workspace.id] ?? loadWorkspaceTabOrder(workspace.id) : [];
  const tabs = buildWorkspaceTabs(panes, order);
  const validPaneIds = new Set(panes.map((pane) => pane.id));
  const validTabIds = new Set(tabs.map((tab) => tab.id));
  const source = isWorkspaceSwitch ? preservedViewState : state;
  const keepPane = (id: string | null | undefined) =>
    source && id && validPaneIds.has(id) ? id : null;
  const focusedPaneId = keepPane(source?.focusedPaneId);
  const tabId =
    source?.activeWorkspaceTabId && validTabIds.has(source.activeWorkspaceTabId)
      ? source.activeWorkspaceTabId
      : null;
  const tab = resolveActiveWorkspaceTab(tabs, tabId, focusedPaneId);
  return {
    focusedPaneId: focusedPaneId ?? tab?.paneIds[0] ?? null,
    activeWorkspaceTabId: tab?.id ?? null,
    activePaneTab: tabId && focusedPaneId
      ? resolveActiveTabAfterWorkspaceSync(workspace, source?.activePaneTab ?? null)
      : tab?.groupName ?? null,
    maximizedPaneId: keepPane(source?.maximizedPaneId),
    splitComparePaneId: keepPane(source?.splitComparePaneId),
  };
}

function captureDisplayedWorkspaceSnapshot(state: AppState): WarmWorkspaceStageSnapshot | null {
  if (!state.activeWorkspace) return null;
  const prevWsId = state.activeWorkspace.id;
  const existingWarm = state.warmWorkspaceSnapshots[prevWsId];
  // Prefer the latest workspace config from `state.workspaces` / `warmWorkspaceSnapshots`:
  // while an A -> B switch is in flight (`activeWorkspaceId !== prevWsId`), WS `workspace:updated`
  // events update `workspaces`, `workspaceSummaries`, and `warmWorkspaceSnapshots[prevWsId]`
  // without mutating `state.activeWorkspace`, so capturing stale `state.activeWorkspace` would
  // resurrect deleted panes as zombies.
  const latestWorkspace =
    state.workspaces.find((item) => item.id === prevWsId) ??
    existingWarm?.workspace ??
    state.activeWorkspace;
  const configChangedInFlight = latestWorkspace !== state.activeWorkspace;
  const runtimeById = new Map<string, PaneRuntimeState>();
  for (const pane of existingWarm?.panes ?? []) runtimeById.set(pane.paneId, pane);
  for (const pane of state.panes) runtimeById.set(pane.paneId, pane);
  for (const pane of state.workspaceSummaries[prevWsId]?.panes ?? []) {
    runtimeById.set(pane.paneId, pane);
  }
  const panes = mergeWorkspacePanes(latestWorkspace, runtimeById);
  const validPaneIds = new Set(panes.map((pane) => pane.paneId));
  const rawViewState: WorkspacePaneViewState = {
    focusedPaneId: state.focusedPaneId,
    activeWorkspaceTabId: state.activeWorkspaceTabId,
    activePaneTab: state.activePaneTab,
    maximizedPaneId: state.maximizedPaneId,
    splitComparePaneId: state.splitComparePaneId,
    changesDrawerOpen: state.changesDrawerOpen,
    companionDrawerTab: state.companionDrawerTab,
  };
  const validatedSelection = workspacePaneSelection(state, latestWorkspace, true, rawViewState);
  return {
    workspace: latestWorkspace,
    panes,
    tasks: state.tasks,
    handoffs: state.handoffs,
    handoffsTotal: state.handoffsTotal,
    patrols: configChangedInFlight ? latestWorkspace.patrols : state.patrols,
    recentPatrolRuns: state.recentPatrolRuns,
    alerts: state.alerts,
    unseenCompletedPaneIds: state.unseenCompletedPaneIds.filter((paneId) => validPaneIds.has(paneId)),
    pendingPaneActions: paneActionRequests.get(prevWsId)?.actions ?? state.pendingPaneActions,
    viewState: {
      ...rawViewState,
      ...validatedSelection,
    },
  };
}

function clearWarmWorkspaces(): Pick<AppState, 'warmWorkspaceIds' | 'warmWorkspaceSnapshots'> {
  return { warmWorkspaceIds: [], warmWorkspaceSnapshots: {} };
}

function upsertWarmWorkspace(
  prevIds: readonly string[],
  prevSnapshots: Readonly<Record<string, WarmWorkspaceStageSnapshot>>,
  workspaceId: string,
  snapshot: WarmWorkspaceStageSnapshot,
  maxWarm: number = MAX_WARM_WORKSPACES,
): Pick<AppState, 'warmWorkspaceIds' | 'warmWorkspaceSnapshots'> {
  const nextIds = [...prevIds.filter((id) => id !== workspaceId), workspaceId];
  const nextSnapshots: Record<string, WarmWorkspaceStageSnapshot> = {
    ...prevSnapshots,
    [workspaceId]: snapshot,
  };
  while (nextIds.length > maxWarm) {
    const evictedId = nextIds.shift();
    if (evictedId !== undefined) {
      delete nextSnapshots[evictedId];
    }
  }
  return {
    warmWorkspaceIds: nextIds,
    warmWorkspaceSnapshots: nextSnapshots,
  };
}

function removeWarmWorkspace(
  prevIds: readonly string[],
  prevSnapshots: Readonly<Record<string, WarmWorkspaceStageSnapshot>>,
  workspaceId: string,
): Pick<AppState, 'warmWorkspaceIds' | 'warmWorkspaceSnapshots'> {
  if (!prevIds.includes(workspaceId) && !Object.hasOwn(prevSnapshots, workspaceId)) {
    return {
      warmWorkspaceIds: prevIds as string[],
      warmWorkspaceSnapshots: prevSnapshots as Record<string, WarmWorkspaceStageSnapshot>,
    };
  }
  const nextIds = prevIds.filter((id) => id !== workspaceId);
  const nextSnapshots = { ...prevSnapshots };
  delete nextSnapshots[workspaceId];
  return { warmWorkspaceIds: nextIds, warmWorkspaceSnapshots: nextSnapshots };
}

function patchWarmWorkspaceSnapshot(
  prevSnapshots: Readonly<Record<string, WarmWorkspaceStageSnapshot>>,
  workspaceId: string,
  updater: (entry: WarmWorkspaceStageSnapshot) => WarmWorkspaceStageSnapshot,
): Record<string, WarmWorkspaceStageSnapshot> {
  const existing = prevSnapshots[workspaceId];
  if (!existing) return prevSnapshots as Record<string, WarmWorkspaceStageSnapshot>;
  const next = updater(existing);
  if (next === existing) return prevSnapshots as Record<string, WarmWorkspaceStageSnapshot>;
  return {
    ...prevSnapshots,
    [workspaceId]: next,
  };
}

export function selectWorkspaceConfig(
  state: Pick<AppState, 'activeWorkspace' | 'warmWorkspaceSnapshots' | 'workspaces'>,
  workspaceId?: string,
): WorkspaceConfig | null {
  if (!workspaceId) return state.activeWorkspace;
  if (state.activeWorkspace?.id === workspaceId) return state.activeWorkspace;
  return (
    state.warmWorkspaceSnapshots[workspaceId]?.workspace ??
    state.workspaces.find((w) => w.id === workspaceId) ??
    null
  );
}

export function selectWorkspacePanes(
  state: Pick<AppState, 'activeWorkspace' | 'panes' | 'warmWorkspaceSnapshots' | 'workspaceSummaries'>,
  workspaceId?: string,
): PaneRuntimeState[] {
  if (!workspaceId) return state.panes;
  if (state.activeWorkspace?.id === workspaceId) return state.panes;
  return (
    state.warmWorkspaceSnapshots[workspaceId]?.panes ??
    state.workspaceSummaries[workspaceId]?.panes ??
    EMPTY_PANES
  );
}

export function selectPaneRuntimeFromState(
  state: Pick<AppState, 'activeWorkspace' | 'panes' | 'warmWorkspaceSnapshots' | 'workspaceSummaries'>,
  paneId: string,
  workspaceId?: string,
): PaneRuntimeState | undefined {
  if (!workspaceId) {
    return state.panes.find((p) => p.paneId === paneId);
  }
  if (state.activeWorkspace?.id === workspaceId) {
    return (
      state.panes.find((p) => p.paneId === paneId) ??
      state.warmWorkspaceSnapshots[workspaceId]?.panes.find((p) => p.paneId === paneId) ??
      state.workspaceSummaries[workspaceId]?.panes?.find((p) => p.paneId === paneId)
    );
  }
  if (state.activeWorkspace !== null) {
    // Another workspace is currently displayed: strictly isolate reads to THIS workspace's snapshot/summary.
    return (
      state.warmWorkspaceSnapshots[workspaceId]?.panes.find((p) => p.paneId === paneId) ??
      state.workspaceSummaries[workspaceId]?.panes?.find((p) => p.paneId === paneId)
    );
  }
  // Standalone mount with activeWorkspace === null (e.g. isolated component unit tests).
  return (
    state.warmWorkspaceSnapshots[workspaceId]?.panes.find((p) => p.paneId === paneId) ??
    state.panes.find((p) => p.paneId === paneId && p.workspaceId === workspaceId) ??
    state.workspaceSummaries[workspaceId]?.panes?.find((p) => p.paneId === paneId)
  );
}

export function selectWorkspaceTasks(
  state: Pick<AppState, 'activeWorkspace' | 'tasks' | 'warmWorkspaceSnapshots'>,
  workspaceId?: string,
): Task[] {
  if (!workspaceId || state.activeWorkspace?.id === workspaceId) return state.tasks;
  if (state.activeWorkspace === null && !state.warmWorkspaceSnapshots[workspaceId]) {
    return state.tasks;
  }
  return state.warmWorkspaceSnapshots[workspaceId]?.tasks ?? EMPTY_TASKS;
}

export function selectWorkspaceHandoffs(
  state: Pick<AppState, 'activeWorkspace' | 'handoffs' | 'warmWorkspaceSnapshots'>,
  workspaceId?: string,
): HandoffEvent[] {
  if (!workspaceId || state.activeWorkspace?.id === workspaceId) return state.handoffs;
  if (state.activeWorkspace === null && !state.warmWorkspaceSnapshots[workspaceId]) {
    return state.handoffs;
  }
  return state.warmWorkspaceSnapshots[workspaceId]?.handoffs ?? EMPTY_HANDOFFS;
}

export function selectWorkspaceHandoffsTotal(
  state: Pick<AppState, 'activeWorkspace' | 'handoffsTotal' | 'warmWorkspaceSnapshots'>,
  workspaceId?: string,
): number | null {
  if (!workspaceId || state.activeWorkspace?.id === workspaceId) return state.handoffsTotal;
  if (state.activeWorkspace === null && !state.warmWorkspaceSnapshots[workspaceId]) {
    return state.handoffsTotal;
  }
  return state.warmWorkspaceSnapshots[workspaceId]?.handoffsTotal ?? null;
}

export function selectWorkspaceRecentPatrolRuns(
  state: Pick<AppState, 'activeWorkspace' | 'recentPatrolRuns' | 'warmWorkspaceSnapshots'>,
  workspaceId?: string,
): PatrolRun[] {
  if (!workspaceId || state.activeWorkspace?.id === workspaceId) return state.recentPatrolRuns;
  if (state.activeWorkspace === null && !state.warmWorkspaceSnapshots[workspaceId]) {
    return state.recentPatrolRuns;
  }
  return state.warmWorkspaceSnapshots[workspaceId]?.recentPatrolRuns ?? EMPTY_PATROL_RUNS;
}

export function selectWorkspaceUnseenCompletedPaneIds(
  state: Pick<AppState, 'activeWorkspace' | 'unseenCompletedPaneIds' | 'warmWorkspaceSnapshots'>,
  workspaceId?: string,
): string[] {
  if (!workspaceId || state.activeWorkspace?.id === workspaceId) return state.unseenCompletedPaneIds;
  if (state.activeWorkspace === null && !state.warmWorkspaceSnapshots[workspaceId]) {
    return state.unseenCompletedPaneIds;
  }
  return state.warmWorkspaceSnapshots[workspaceId]?.unseenCompletedPaneIds ?? EMPTY_STRING_LIST;
}

export function selectWorkspacePendingPaneAction(
  state: Pick<AppState, 'activeWorkspace' | 'pendingPaneActions' | 'warmWorkspaceSnapshots'>,
  paneId: string,
  workspaceId?: string,
): PaneLifecycleAction | undefined {
  if (!workspaceId || state.activeWorkspace?.id === workspaceId) {
    return state.pendingPaneActions[paneId];
  }
  if (state.activeWorkspace === null && !state.warmWorkspaceSnapshots[workspaceId]) {
    return state.pendingPaneActions[paneId];
  }
  return state.warmWorkspaceSnapshots[workspaceId]?.pendingPaneActions[paneId];
}

export function selectWorkspaceViewField<K extends keyof WorkspacePaneViewState>(
  state: Pick<AppState, 'activeWorkspace' | 'warmWorkspaceSnapshots' | keyof WorkspacePaneViewState>,
  field: K,
  workspaceId?: string,
): WorkspacePaneViewState[K] {
  if (!workspaceId || state.activeWorkspace?.id === workspaceId) {
    return state[field];
  }
  const warm = state.warmWorkspaceSnapshots[workspaceId];
  if (warm) return warm.viewState[field];
  if (state.activeWorkspace === null) return state[field];
  switch (field) {
    case 'changesDrawerOpen':
      return false as WorkspacePaneViewState[K];
    case 'companionDrawerTab':
      return 'changes' as WorkspacePaneViewState[K];
    default:
      return null as WorkspacePaneViewState[K];
  }
}

function mergeWorkspacePanes(workspace: WorkspaceConfig, runtimePanes: ReadonlyMap<string, PaneRuntimeState>): PaneRuntimeState[] {
  return workspace.panes.map((pane) => {
    const runtime = runtimePanes.get(pane.id) ?? {
      paneId: pane.id,
      workspaceId: workspace.id,
      status: 'exited' as const,
      statusSource: 'manual' as const,
      cwd: pane.cwd || workspace.repoPath,
      worktreePath: null,
      sessionId: pane.sessionId,
      cols: DEFAULT_PTY_COLS,
      rows: DEFAULT_PTY_ROWS,
      restartCount: 0,
      stalled: false,
    };
    return { ...runtime, name: pane.name, role: pane.role, adapterId: pane.adapterId };
  });
}

function applyWorkspaceConfig(state: AppState, workspace: WorkspaceConfig, updateDisplayed = false): Partial<AppState> {
  const { id } = workspace;
  const existing = state.workspaceSummaries[id];
  const displayed = state.activeWorkspace?.id === id;
  const runtimeById = new Map(existing?.panes?.map((pane) => [pane.paneId, pane]));
  if (displayed) for (const pane of state.panes) runtimeById.set(pane.paneId, pane);
  const panes = mergeWorkspacePanes(workspace, runtimeById);
  const paneIds = new Set(panes.map((pane) => pane.paneId));
  const paneStatusSince = { ...state.paneStatusSince };
  for (const paneId of runtimeById.keys()) {
    if (!paneIds.has(paneId)) delete paneStatusSince[paneId];
  }
  const now = Date.now();
  for (const paneId of paneIds) paneStatusSince[paneId] ??= now;
  const alreadyListed = state.workspaces.some((item) => item.id === id);
  let workspaces: WorkspaceConfig[];
  if (alreadyListed) {
    workspaces = state.workspaces.map((item) => (item.id === id ? workspace : item));
  } else {
    const targetKey = resolveWorkspaceOrderTargetKey(state);
    const savedOrder = loadWorkspaceOrder(targetKey);
    workspaces = applyWorkspaceOrder([...state.workspaces, workspace], savedOrder);
    if (savedOrder.length > 0 && !savedOrder.includes(id)) {
      saveWorkspaceOrder(targetKey, [
        ...savedOrder,
        ...workspaces.map((item) => item.id),
      ]);
    }
  }
  const displayedUpdate = displayed && (updateDisplayed || state.activeWorkspaceId === id);
  const displayedSelection = displayedUpdate ? workspacePaneSelection(state, workspace, false) : undefined;
  const displayedUnseen = displayedUpdate
    ? state.unseenCompletedPaneIds.filter((paneId) => paneIds.has(paneId))
    : undefined;
  const warmWorkspaceSnapshots = patchWarmWorkspaceSnapshot(
    state.warmWorkspaceSnapshots,
    id,
    (entry) => {
      const nextSelection = displayedSelection ?? workspacePaneSelection(state, workspace, true, entry.viewState);
      return {
        ...entry,
        workspace,
        panes,
        patrols: workspace.patrols,
        unseenCompletedPaneIds: displayedUnseen ?? entry.unseenCompletedPaneIds.filter((paneId) => paneIds.has(paneId)),
        viewState: {
          ...entry.viewState,
          ...nextSelection,
          ...(displayedUpdate
            ? {
                changesDrawerOpen: state.changesDrawerOpen,
                companionDrawerTab: state.companionDrawerTab,
              }
            : {}),
        },
      };
    },
  );
  return {
    workspaces,
    paneStatusSince,
    warmWorkspaceSnapshots,
    workspaceSummaries: {
      ...state.workspaceSummaries,
      [id]: {
        ...existing,
        openTaskCount: existing?.openTaskCount ?? 0,
        readyTaskCount: existing?.readyTaskCount ?? 0,
        panes,
        runningPaneCount: panes.filter((pane) => pane.status !== 'exited').length,
        enabledPatrolCount: workspace.patrols.filter((patrol) => patrol.enabled).length,
      },
    },
    ...(displayedUpdate ? {
      activeWorkspace: workspace,
      panes,
      unseenCompletedPaneIds: displayedUnseen,
      ...displayedSelection,
    } : {}),
  };
}

function commitWorkspaceEdit(workspace: WorkspaceConfig, seqBefore: number): boolean {
  const state = useAppStore.getState();
  const current = state.workspaces.find((item) => item.id === workspace.id);
  if (!current || seqBefore < workspaceTargetSeq || workspaceDeletedAfter(workspace.id, seqBefore)) return false;
  const chosen = chooseWorkspaceConfig(current, workspace, seqBefore);
  if (chosen !== current) {
    recordWorkspaceMutation(workspace.id);
    useAppStore.setState(applyWorkspaceConfig(state, chosen, true));
  }
  return true;
}

function mergeLivePaneStatuses(
  state: AppState,
  workspace: WorkspaceConfig,
  panes: PaneRuntimeState[] | undefined,
  seqBefore: number,
): PaneRuntimeState[] | undefined {
  let merged: Map<string, PaneRuntimeState> | undefined;
  for (const live of state.workspaceSummaries[workspace.id]?.panes ?? []) {
    if ((paneStatusMutationSeq.get(live.paneId) ?? 0) <= seqBefore) continue;
    const config = workspace.panes.find((pane) => pane.id === live.paneId);
    if (!config) continue;
    merged ??= new Map(panes?.map((pane) => [pane.paneId, pane]));
    merged.set(live.paneId, { ...live, name: config.name, role: config.role, adapterId: config.adapterId });
  }
  return merged ? [...merged.values()] : panes;
}

function applyWorkspaceList(
  state: AppState,
  { workspaces: listed = [], summaries = {} }: ListWorkspacesResponse,
  seqBefore: number,
): Partial<AppState> {
  const localById = new Map(state.workspaces.map((workspace) => [workspace.id, workspace]));
  const workspaces: WorkspaceConfig[] = [];
  const workspaceSummaries: AppState['workspaceSummaries'] = {};
  for (const workspace of listed) {
    const { id } = workspace;
    const current = localById.get(id);
    localById.delete(id);
    if (workspaceDeletedAfter(id, seqBefore)) continue;
    const chosen = chooseWorkspaceConfig(current, workspace, seqBefore);
    workspaces.push(chosen);

    const summary = summaries[id];
    const existing = state.workspaceSummaries[id];
    if (!summary && !existing) continue;
    const runtimePanes = mergeLivePaneStatuses(state, chosen, summary?.panes ?? existing?.panes, seqBefore);
    const panes = runtimePanes && mergeWorkspacePanes(
      chosen, new Map(runtimePanes.map((pane) => [pane.paneId, pane])),
    );
    const isSyntheticExisting = syntheticTaskSummaryWorkspaces.has(id);
    const liveTaskCounts =
      (workspaceTaskMutationSeq.get(id) ?? 0) > seqBefore &&
      existing !== undefined &&
      !isSyntheticExisting;
    const liveTaskSummaries = (workspaceTaskSummaryMutationSeq.get(id) ?? 0) > seqBefore;
    if (summary !== undefined && !liveTaskCounts) {
      syntheticTaskSummaryWorkspaces.delete(id);
    }
    const openTaskCount = liveTaskCounts
      ? existing.openTaskCount
      : (summary?.openTaskCount ?? existing?.openTaskCount ?? 0);
    const readyTaskCount = liveTaskCounts
      ? existing.readyTaskCount
      : (summary?.readyTaskCount ?? existing?.readyTaskCount);
    const summaryTasks = mergeWorkspaceSummaryTasks(
      summary?.tasks,
      existing?.tasks,
      liveTaskSummaries,
      isSyntheticExisting,
    );
    workspaceSummaries[id] = {
      openTaskCount,
      ...(readyTaskCount === undefined ? {} : { readyTaskCount }),
      enabledPatrolCount: chosen.patrols.filter((patrol) => patrol.enabled).length,
      ...(panes ? { panes } : {}),
      ...(summaryTasks === undefined ? {} : { tasks: summaryTasks }),
      runningPaneCount: panes
        ? panes.filter((pane) => pane.status !== 'exited').length
        : summary?.runningPaneCount ?? existing?.runningPaneCount ?? 0,
      ...(existing?.unackedAlertCount === undefined ? {} : { unackedAlertCount: existing.unackedAlertCount }),
      ...(existing?.alerts === undefined ? {} : { alerts: existing.alerts }),
    };
  }
  // Keep local arrivals missing from the captured list, in their existing order.
  for (const [id, workspace] of localById) {
    if (!workspaceMutatedAfter(id, seqBefore) || workspaceDeletedAfter(id, seqBefore)) {
      recordWorkspaceDeletion(id);
      continue;
    }
    workspaces.push(workspace);
    if (state.workspaceSummaries[id]) workspaceSummaries[id] = state.workspaceSummaries[id];
  }

  const orderedWorkspaces = applyWorkspaceOrder(
    workspaces,
    loadWorkspaceOrder(resolveWorkspaceOrderTargetKey(state)),
  );
  const paneStatusSince: Record<string, number> = {};
  const now = Date.now();
  for (const workspace of orderedWorkspaces) {
    for (const pane of workspace.panes) {
      paneStatusSince[pane.id] = state.paneStatusSince[pane.id] ?? now;
    }
  }
  const validWorkspaceIds = new Set(orderedWorkspaces.map((workspace) => workspace.id));
  syncSavedWorkspaceOrder(
    state,
    orderedWorkspaces.map((workspace) => workspace.id),
  );
  const workspacesById = new Map(orderedWorkspaces.map((workspace) => [workspace.id, workspace]));
  const warmWorkspaceIds = state.warmWorkspaceIds.filter((id) => validWorkspaceIds.has(id));
  const warmWorkspaceSnapshots: Record<string, WarmWorkspaceStageSnapshot> = {};
  for (const id of warmWorkspaceIds) {
    const entry = state.warmWorkspaceSnapshots[id];
    const wsConfig = workspacesById.get(id);
    if (!entry || !wsConfig) continue;
    const summaryPanes = workspaceSummaries[id]?.panes;
    const syncedPanes = summaryPanes ?? mergeWorkspacePanes(
      wsConfig,
      new Map(entry.panes.map((pane) => [pane.paneId, pane])),
    );
    const paneIds = new Set(syncedPanes.map((pane) => pane.paneId));
    warmWorkspaceSnapshots[id] = {
      ...entry,
      workspace: wsConfig,
      panes: syncedPanes,
      patrols: wsConfig.patrols,
      unseenCompletedPaneIds: entry.unseenCompletedPaneIds.filter((paneId) => paneIds.has(paneId)),
      viewState: {
        ...entry.viewState,
        ...workspacePaneSelection(state, wsConfig, true, entry.viewState),
      },
    };
  }
  const activeWorkspace = state.activeWorkspace?.id === state.activeWorkspaceId
    ? orderedWorkspaces.find((item) => item.id === state.activeWorkspaceId) ?? state.activeWorkspace
    : state.activeWorkspace;
  pruneStaleTrackedWorkspaceTasks(
    activeWorkspace?.id ?? state.activeWorkspaceId,
    validWorkspaceIds,
    seqBefore,
  );
  return {
    workspaces: orderedWorkspaces,
    workspaceSummaries,
    warmWorkspaceIds,
    warmWorkspaceSnapshots,
    paneStatusSince,
    activeWorkspace,
  };
}

async function hydrateBackgroundWorkspaceAlerts(): Promise<void> {
  const hydrationSeq = ++alertHydrationSeq;
  const targetSeq = workspaceTargetSeq;
  const initialState = useAppStore.getState();
  const currentId = displayedWorkspaceId(initialState);
  const targetIds = initialState.workspaces
    .map((workspace) => workspace.id)
    .filter((id) => id !== currentId && !workspaceDeletedSeq.has(id));
  if (targetIds.length === 0) return;

  type HydratedAlertBatchItem = { wid: string; seqBefore: number; alerts: Alert[] };
  let pendingBatch: HydratedAlertBatchItem[] = [];
  let flushScheduled = false;

  const flushBatch = () => {
    flushScheduled = false;
    if (pendingBatch.length === 0) return;
    const batch = pendingBatch;
    pendingBatch = [];

    useAppStore.setState((state) => {
      if (hydrationSeq !== alertHydrationSeq || targetSeq !== workspaceTargetSeq) {
        return state;
      }
      const workspaceIdSet = new Set(state.workspaces.map((w) => w.id));
      let nextSummaries: Record<string, RendererWorkspaceSummary> | null = null;
      for (const item of batch) {
        const { wid, seqBefore, alerts: fetchedAlerts } = item;
        if (
          workspaceDeletedAfter(wid, seqBefore) ||
          isDisplayedWorkspace(state, wid) ||
          !workspaceIdSet.has(wid)
        ) {
          continue;
        }
        const baseSummaries = nextSummaries ?? state.workspaceSummaries;
        const existing = baseSummaries[wid];
        if (!existing) syntheticTaskSummaryWorkspaces.add(wid);
        const mergedAlerts = mergeHydratedWorkspaceAlerts(
          existing?.alerts ?? [],
          fetchedAlerts,
          seqBefore,
        );
        if (!nextSummaries) {
          nextSummaries = { ...state.workspaceSummaries };
        }
        nextSummaries[wid] = {
          runningPaneCount: existing?.runningPaneCount ?? 0,
          openTaskCount: existing?.openTaskCount ?? 0,
          enabledPatrolCount: existing?.enabledPatrolCount ?? 0,
          ...(existing?.readyTaskCount !== undefined
            ? { readyTaskCount: existing.readyTaskCount }
            : {}),
          ...(existing?.panes ? { panes: existing.panes } : {}),
          ...(existing?.tasks !== undefined ? { tasks: existing.tasks } : {}),
          alerts: mergedAlerts,
          unackedAlertCount: mergedAlerts.filter((a) => !a.acknowledged).length,
        };
      }
      return nextSummaries ? { workspaceSummaries: nextSummaries } : state;
    });
  };

  await Promise.all(
    targetIds.map(async (wid) => {
      const seqBefore = ++workspaceEventSeq;
      const response = await apiClient.listAlerts(wid).catch(() => undefined);
      if (!response) return;
      pendingBatch.push({ wid, seqBefore, alerts: response.alerts ?? [] });
      if (!flushScheduled) {
        flushScheduled = true;
        queueMicrotask(flushBatch);
      }
    }),
  );
  if (pendingBatch.length > 0) {
    flushBatch();
  }
}

function isDesktopMachineDisconnected(state: AppState): boolean {
  return (
    hasDesktopMachinesBridge() &&
    state.machineRuntime.machineId === state.activeMachineId &&
    state.machineRuntime.status !== 'connected'
  );
}

async function loadWorkspaceList(
  sync?: 'startup' | 'reconnect',
  verifiedList?: ListWorkspacesResponse,
  seqBefore = ++workspaceEventSeq,
): Promise<void> {
  const currentState = useAppStore.getState();
  if (!verifiedList && (!currentState.daemonUrl.trim() || isDesktopMachineDisconnected(currentState))) {
    useAppStore.setState({ loadingWorkspaces: false });
    return;
  }
  const reqListSeq = ++workspaceListRequestSeq;
  // The winning GET also completes any startup or reconnect sync that it superseded.
  if (sync === 'startup' || !workspaceListSync) workspaceListSync = sync;
  if (sync === 'startup') useAppStore.setState({ loadingWorkspaces: true });
  let error: AppState['workspaceListError'] = null;
  const response = verifiedList ?? await apiClient.listWorkspaces().catch((err: unknown) => {
    error = workspaceConnectionError(err);
    return undefined;
  });
  if (reqListSeq !== workspaceListRequestSeq) return;

  const pendingSync = workspaceListSync;
  workspaceListSync = undefined;
  const sel = selectionSeq;
  useAppStore.setState((state) => response
    ? { ...applyWorkspaceList(state, response, seqBefore), loadingWorkspaces: false, workspaceListError: null }
    : { loadingWorkspaces: false, workspaceListError: pendingSync === 'startup' ? error : state.workspaceListError });
  if (!pendingSync || reqListSeq !== workspaceListRequestSeq || sel !== selectionSeq) return;

  if (!response) {
    if (pendingSync === 'startup') await selectWorkspaceIfEmpty();
  } else if (pendingSync === 'startup' || useAppStore.getState().wsStatus === 'connected') {
    await reconcileWorkspaceSelection();
    if (
      seqBefore >= workspaceTargetSeq &&
      (pendingSync === 'startup' || useAppStore.getState().wsStatus === 'connected')
    ) {
      void hydrateBackgroundWorkspaceAlerts();
    }
  }
}

function reconcileWorkspaceSelection(): Promise<void> | undefined {
  const state = useAppStore.getState();
  const { activeWorkspaceId, activeWorkspace, workspaces } = state;
  const displayed = workspaces.find((workspace) => workspace.id === activeWorkspace?.id);
  if (activeWorkspace && !displayed) {
    const sel = selectionSeq;
    useAppStore.setState(clearWorkspaceDisplay(state));
    if (sel !== selectionSeq) return;
  }
  if (activeWorkspaceId && workspaces.some((workspace) => workspace.id === activeWorkspaceId)) {
    return state.loadingSnapshot || displayed?.id === activeWorkspaceId
      ? state.refreshActiveWorkspace()
      : state.selectWorkspace(activeWorkspaceId, { skipDraftGuard: true });
  }
  if (activeWorkspaceId || displayed) {
    return state.selectWorkspace(displayed?.id ?? workspaces[0]?.id ?? null, { skipDraftGuard: true });
  }
  return selectWorkspaceIfEmpty();
}

function withoutPaneIds(
  current: readonly string[],
  toRemove: readonly (string | null | undefined)[],
): string[] {
  if (current.length === 0) return current as string[];
  const removeSet = new Set(toRemove.filter((id): id is string => Boolean(id)));
  if (removeSet.size === 0) return current as string[];
  const next = current.filter((id) => !removeSet.has(id));
  return next.length === current.length ? (current as string[]) : next;
}

function upsertHandoffState(
  state: Pick<AppState, 'handoffs' | 'handoffsTotal'>,
  handoff: HandoffEvent,
  opts: { serverTotal?: number; isKnownNew?: boolean } = {},
): Pick<AppState, 'handoffs' | 'handoffsTotal'> {
  const serverTotal =
    typeof opts.serverTotal === 'number' && Number.isFinite(opts.serverTotal) && opts.serverTotal >= 0
      ? opts.serverTotal
      : null;
  const exists = state.handoffs.some((item) => item.id === handoff.id);
  if (exists) {
    const handoffs = state.handoffs.map((item) => (item.id === handoff.id ? handoff : item));
    const handoffsTotal =
      serverTotal !== null
        ? Math.max(serverTotal, handoffs.length)
        : state.handoffsTotal !== null
          ? Math.max(state.handoffsTotal, handoffs.length)
          : null;
    return { handoffs, handoffsTotal };
  }

  // Delivery updates for older handoffs outside the currently loaded window must never
  // be prepended to the head or inflate handoffsTotal.
  const hasUnloadedOlder =
    (state.handoffsTotal !== null && state.handoffs.length < state.handoffsTotal) ||
    (serverTotal !== null && state.handoffs.length < serverTotal);
  if (!opts.isKnownNew && hasUnloadedOlder && state.handoffs.length > 0) {
    const serverSaysExisting =
      serverTotal !== null &&
      state.handoffsTotal !== null &&
      serverTotal <= state.handoffsTotal;
    const tail = state.handoffs[state.handoffs.length - 1]!;
    const handoffMs = Date.parse(handoff.createdAt);
    const tailMs = Date.parse(tail.createdAt);
    const olderThanWindowTail =
      Number.isFinite(handoffMs) && Number.isFinite(tailMs) && handoffMs < tailMs;
    if (serverSaysExisting || olderThanWindowTail) {
      const nextTotal =
        serverTotal !== null
          ? Math.max(serverTotal, state.handoffs.length)
          : state.handoffsTotal;
      return { handoffs: state.handoffs, handoffsTotal: nextTotal };
    }
  }

  const maxLen = Math.max(120, state.handoffs.length + 1);
  const handoffs = [handoff, ...state.handoffs].slice(0, maxLen);
  const handoffsTotal =
    serverTotal !== null
      ? Math.max(serverTotal, handoffs.length)
      : state.handoffsTotal === null
        ? null
        : Math.max(state.handoffsTotal + 1, handoffs.length);
  return { handoffs, handoffsTotal };
}

function clearWorkspaceDisplay(state: AppState): Partial<AppState> {
  return {
    activeWorkspace: null,
    panes: [],
    pendingPaneActions: {},
    tasks: [],
    handoffs: [],
    handoffsTotal: null,
    boardFilterPreset: null,
    patrols: [],
    recentPatrolRuns: [],
    alerts: [],
    unseenCompletedPaneIds: [],
    selectedTaskId: null,
    focusedPaneId: null,
    explicitPaneFocus: null,
    maximizedPaneId: null,
    activePaneTab: null,
    activeWorkspaceTabId: null,
    splitComparePaneId: null,
    changesDrawerOpen: false,
    companionDrawerTab: 'changes',
    ...(state.settingsTab === 'squad' || state.settingsTab === 'policy' ? {
      settingsTab: 'general', settingsGuardrailsDirty: false, pendingSettingsNavigation: null,
    } : {}),
  };
}

function clearWorkspaceView(state: AppState): Partial<AppState> {
  return {
    ...clearWorkspaceDisplay(state),
    ...clearWarmWorkspaces(),
    activeWorkspaceId: null,
    loadingSnapshot: false,
  };
}

function removeWorkspace(workspaceId: string): Promise<void> | undefined {
  const state = useAppStore.getState();
  paneActionRequests.delete(workspaceId);
  const workspace = state.workspaces.find((item) => item.id === workspaceId);
  const summary = state.workspaceSummaries[workspaceId];
  const deletingTarget = state.activeWorkspaceId === workspaceId;
  const deletingDisplayed = state.activeWorkspace?.id === workspaceId;
  if (!workspace && !summary && !deletingTarget && !deletingDisplayed) return;
  const sel = selectionSeq;

  const workspaces = state.workspaces.filter((item) => item.id !== workspaceId);
  const targetKey = resolveWorkspaceOrderTargetKey(state);
  const savedOrder = loadWorkspaceOrder(targetKey);
  if (savedOrder.includes(workspaceId)) {
    saveWorkspaceOrder(
      targetKey,
      savedOrder.filter((id) => id !== workspaceId),
    );
  }
  const workspaceSummaries = { ...state.workspaceSummaries };
  delete workspaceSummaries[workspaceId];
  const nextWorkspaceTabOrder =
    workspaceId in state.workspaceTabOrder
      ? (() => {
          const copy = { ...state.workspaceTabOrder };
          delete copy[workspaceId];
          return copy;
        })()
      : state.workspaceTabOrder;
  workspaceTaskMutationSeq.delete(workspaceId);
  workspaceTaskSummaryMutationSeq.delete(workspaceId);
  syntheticTaskSummaryWorkspaces.delete(workspaceId);
  trackedWorkspaceTasks.delete(workspaceId);
  const paneStatusSince = { ...state.paneStatusSince };
  const removedPaneIds: string[] = [];
  for (const pane of workspace?.panes ?? []) {
    delete paneStatusSince[pane.id];
    removedPaneIds.push(pane.id);
  }
  for (const pane of summary?.panes ?? []) {
    delete paneStatusSince[pane.paneId];
    removedPaneIds.push(pane.paneId);
  }
  if (deletingDisplayed) {
    for (const pane of state.activeWorkspace!.panes) {
      delete paneStatusSince[pane.id];
      removedPaneIds.push(pane.id);
    }
    for (const pane of state.panes) {
      delete paneStatusSince[pane.paneId];
      removedPaneIds.push(pane.paneId);
    }
  }
  useAppStore.setState({
    ...(deletingDisplayed ? clearWorkspaceDisplay(state) : {}),
    ...removeWarmWorkspace(state.warmWorkspaceIds, state.warmWorkspaceSnapshots, workspaceId),
    workspaces,
    workspaceSummaries,
    workspaceTabOrder: nextWorkspaceTabOrder,
    paneStatusSince,
    unseenCompletedPaneIds: deletingDisplayed
      ? []
      : withoutPaneIds(state.unseenCompletedPaneIds, removedPaneIds),
  });
  if (sel !== selectionSeq) return;
  if (!deletingTarget && (!deletingDisplayed || (state.activeWorkspaceId && state.loadingSnapshot))) return;
  const displayed = workspaces.find((item) => item.id === state.activeWorkspace?.id);
  return useAppStore.getState().selectWorkspace(displayed?.id ?? workspaces[0]?.id ?? null, { skipDraftGuard: true });
}

function selectWorkspaceIfEmpty(workspaceId?: string): Promise<void> | undefined {
  const state = useAppStore.getState();
  if (state.activeWorkspaceId || state.loadingWorkspaces || state.loadingSnapshot || pendingLocalCreateCount) return;
  const workspace = workspaceId
    ? state.workspaces.find((item) => item.id === workspaceId)
    : state.workspaces[0];
  if (workspace) return state.selectWorkspace(workspace.id, { skipDraftGuard: true });
}

interface WorkspaceSnapshotVersion {
  startSeq: number;
  listed: boolean;
}

function workspaceSnapshotVersion(state: AppState, workspaceId: string): WorkspaceSnapshotVersion {
  return {
    startSeq: ++workspaceEventSeq,
    listed: state.workspaces.some((workspace) => workspace.id === workspaceId),
  };
}

function applyWorkspaceSnapshot(
  state: AppState,
  workspaceId: string,
  sel: number,
  reqSeq: number,
  snap: WorkspaceSnapshotResponse,
  { startSeq, listed }: WorkspaceSnapshotVersion,
): Partial<AppState> {
  if (sel !== selectionSeq || reqSeq < committedSeqForSelection || state.activeWorkspaceId !== workspaceId ||
      workspaceDeletedAfter(workspaceId, startSeq)) return state;
  const currentConfig = state.workspaces.find((item) => item.id === workspaceId);
  if (listed && !currentConfig) return state;
  const isWorkspaceSwitch = state.activeWorkspace?.id !== workspaceId;
  const workspace = chooseWorkspaceConfig(currentConfig, snap.workspace, startSeq);
  const keepCurrentConfig = workspace !== snap.workspace;
  const runtimePanes = mergeLivePaneStatuses(state, workspace, snap.panes, startSeq) ?? snap.panes;
  const panes = keepCurrentConfig
    ? mergeWorkspacePanes(workspace, new Map(runtimePanes.map((pane) => [pane.paneId, pane])))
    : runtimePanes;
  const patrols = keepCurrentConfig ? workspace.patrols : snap.patrols;

  const now = Date.now();
  const paneStatusSince = { ...state.paneStatusSince };
  const previousStatuses = new Map(state.panes.map((p) => [p.paneId, p.status]));
  for (const pane of panes) {
    const previous = previousStatuses.get(pane.paneId);
    if (paneStatusSince[pane.paneId] === undefined || (previous !== undefined && previous !== pane.status)) {
      paneStatusSince[pane.paneId] = now;
    }
  }

  seedTrackedWorkspaceTasks(workspaceId, snap.tasks);
  syntheticTaskSummaryWorkspaces.delete(workspaceId);
  let prevWarmIds = state.warmWorkspaceIds;
  let prevWarmSnapshots = state.warmWorkspaceSnapshots;
  if (isWorkspaceSwitch && state.activeWorkspace) {
    const prevWsId = state.activeWorkspace.id;
    const prevStillListed =
      state.workspaces.some((item) => item.id === prevWsId) && !workspaceDeletedSeq.has(prevWsId);
    const capturedPrev = prevStillListed ? captureDisplayedWorkspaceSnapshot(state) : null;
    if (capturedPrev) {
      prevWarmSnapshots = { ...prevWarmSnapshots, [prevWsId]: capturedPrev };
      if (!prevWarmIds.includes(prevWsId)) {
        prevWarmIds = [...prevWarmIds, prevWsId];
      }
    }
  }
  const existingWarm = prevWarmSnapshots[workspaceId];
  const snapshotAlerts = trimAlertWindow(snap.alerts);
  const paneSelection = workspacePaneSelection(
    state,
    workspace,
    isWorkspaceSwitch,
    existingWarm?.viewState,
  );
  const validPaneIds = new Set(workspace.panes.map((p) => p.id));
  const unseenSource = isWorkspaceSwitch
    ? (existingWarm?.unseenCompletedPaneIds ?? [])
    : state.unseenCompletedPaneIds;
  const nextUnseenCompleted = unseenSource.filter((paneId) => {
    if (!validPaneIds.has(paneId)) return false;
    const rt = panes.find((p) => p.paneId === paneId);
    return rt?.status === 'done' || rt?.status === 'idle';
  });
  const nextHandoffs = (() => {
    if (isWorkspaceSwitch || state.handoffs.length <= snap.handoffs.length) {
      return snap.handoffs;
    }
    const freshIds = new Set(snap.handoffs.map((item) => item.id));
    const olderLoaded = state.handoffs.filter((item) => !freshIds.has(item.id));
    return [...snap.handoffs, ...olderLoaded];
  })();
  const nextHandoffsTotal =
    typeof snap.handoffTotal === 'number'
      ? Math.max(snap.handoffTotal, nextHandoffs.length)
      : null;
  const nextDrawerState = isWorkspaceSwitch
    ? savedCompanionDrawer(workspaceId)
    : {
        changesDrawerOpen: state.changesDrawerOpen,
        companionDrawerTab: state.companionDrawerTab,
      };
  const nextPendingPaneActions = isWorkspaceSwitch
    ? (paneActionRequests.get(workspaceId)?.actions ?? {})
    : state.pendingPaneActions;
  const warmUpdate = upsertWarmWorkspace(prevWarmIds, prevWarmSnapshots, workspaceId, {
    workspace,
    panes,
    tasks: snap.tasks,
    handoffs: nextHandoffs,
    handoffsTotal: nextHandoffsTotal,
    patrols,
    recentPatrolRuns: snap.recentPatrolRuns,
    alerts: snapshotAlerts,
    unseenCompletedPaneIds: nextUnseenCompleted,
    pendingPaneActions: nextPendingPaneActions,
    viewState: {
      ...paneSelection,
      ...nextDrawerState,
    },
  });
  workspaceTaskSummaryMutationSeq.set(workspaceId, ++workspaceEventSeq);
  const snapshot: Partial<AppState> = {
    activeWorkspace: workspace,
    workspaces: state.loadingSnapshot && !state.workspaces.some((w) => w.id === workspaceId)
      ? applyWorkspaceOrder(
          [...state.workspaces, workspace],
          loadWorkspaceOrder(resolveWorkspaceOrderTargetKey(state)),
        )
      : state.workspaces.map((w) => (w.id === workspaceId ? workspace : w)),
    workspaceSummaries: {
      ...state.workspaceSummaries,
      [workspaceId]: {
        runningPaneCount: panes.filter((p) => p.status !== 'exited').length,
        openTaskCount: snap.tasks.filter((t) => !t.archived && t.status !== 'done').length,
        readyTaskCount: snap.tasks.filter((t) => !t.archived && t.status === 'ready').length,
        enabledPatrolCount: patrols.filter((p) => p.enabled).length,
        panes,
        tasks: toWorkspaceTaskSummaries(snap.tasks, panes),
        unackedAlertCount: snapshotAlerts.filter((a) => !a.acknowledged).length,
        alerts: snapshotAlerts,
      },
    },
    ...warmUpdate,
    paneStatusSince,
    unseenCompletedPaneIds: nextUnseenCompleted,
    panes,
    tasks: snap.tasks,
    handoffs: nextHandoffs,
    handoffsTotal: nextHandoffsTotal,
    patrols,
    recentPatrolRuns: snap.recentPatrolRuns,
    alerts: snapshotAlerts,
    ...paneSelection,
    selectedTaskId: isWorkspaceSwitch ? null : state.selectedTaskId,
    ...(isWorkspaceSwitch ? {
      boardFilterPreset: null,
      ...nextDrawerState,
      pendingPaneActions: nextPendingPaneActions,
    } : {}),
    loadingSnapshot: false,
  };
  committedSeqForSelection = reqSeq;
  // Promise continuations run after Zustand publishes this snapshot to its subscribers.
  settleSelectionWaiters(sel);
  return snapshot;
}

export const useAppStore = create<AppState>((set, get) => ({
  theme: initialTheme,
  themePreset: initialThemePreset,
  locale: initialLocale,
  activeView: 'panes',
  settingsTab: 'general',
  settingsGuardrailsDirty: false,
  guardrailsDiscardSeq: 0,
  pendingSettingsNavigation: null,
  pendingSquadNewPane: false,
  railCollapsed: readStorage(STORAGE_KEYS.railCollapsed) === '1',
  sidebarResizing: false,
  companionDrawerResizing: false,
  windowFullScreen: false,
  paneLayout: (readStorage(STORAGE_KEYS.paneLayout) as PaneLayoutMode) || 'autopilot',
  activePaneTab: null,
  activeWorkspaceTabId: null,
  splitComparePaneId: null,
  workspaceTabOrder: {},
  changesDrawerOpen: false,
  companionDrawerTab: 'changes',
  uiFontSize: initialUiFontSize,
  uiFontFamily: initialUiFontFamily,
  terminalFontSize: resolveInitialTerminalFontSize(),
  terminalFontFamily: initialTerminalFontFamily,
  terminalLineHeight: resolveInitialTerminalLineHeight(),
  terminalFontWeight: resolveInitialTerminalFontWeight(),
  terminalMinContrast: resolveInitialTerminalMinContrast(),
  terminalRenderer: resolveInitialTerminalRenderer(),
  focusedPaneId: null,
  explicitPaneFocus: null,
  explicitPatrolsFocusSeq: 0,
  boardFilterPreset: null,
  maximizedPaneId: null,
  selectedTaskId: null,
  newWorkspaceModalOpen: false,
  addMachineModalOpen: false,
  editingMachine: null,
  alertsPopoverOpen: false,
  shortcutsModalOpen: false,
  shortcutOverrides: loadShortcutOverrides(),
  toasts: [],

  daemonUrl: initialDaemonUrl,
  authToken: initialAuthToken,
  daemonInfo: null,
  machines: [DEFAULT_LOCAL_MACHINE],
  activeMachineId: LOCAL_MACHINE_ID,
  machineRuntime: {
    machineId: LOCAL_MACHINE_ID,
    status: 'disconnected',
    reconnectAttempt: 0,
  },
  sshCandidates: [],
  sshAvailable: true,
  sshDiscoveryLoading: false,
  sshConfigPath: '',
  machineSwitching: false,
  health: null,
  webAuthSession: null,
  wsStatus: 'disconnected',
  _wsNeedsResync: false,
  adapters: [],
  adaptersLoading: false,
  adaptersError: null,
  adapterPreferences: loadAdapterPreferences(),
  adapterModels: new Map(),
  templates: [...SQUAD_TEMPLATES],

  loadingWorkspaces: true,
  workspaceListError: null,
  loadingSnapshot: false,
  workspaces: [],
  workspaceSummaries: {},
  warmWorkspaceIds: [],
  warmWorkspaceSnapshots: {},
  paneStatusSince: {},
  unseenCompletedPaneIds: [],
  activeWorkspaceId: readStorage(STORAGE_KEYS.activeWorkspaceId),
  activeWorkspace: null,
  panes: [],
  pendingPaneActions: {},
  tasks: [],
  handoffs: [],
  handoffsTotal: null,
  patrols: [],
  recentPatrolRuns: [],
  alerts: [],
  webhooks: [],
  webhooksLoading: false,

  setTheme: (presetId) => get().setThemePreset(presetId),

  setThemePreset: (value) => {
    const presetId = isThemePresetId(value) ? value : 'dark';
    const theme = applyThemeToDocument(presetId);
    const current = get();
    writeStorage(STORAGE_KEYS.theme, presetId);
    if (theme !== current.theme) {
      alternateThemePreset = current.themePreset;
      writeStorage(STORAGE_KEYS.alternateTheme, alternateThemePreset);
    }
    set({ theme, themePreset: presetId });
  },

  toggleTheme: () => get().setThemePreset(alternateThemePreset),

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

  setActiveView: (activeView) => {
    const state = get();
    if (
      activeView !== state.activeView &&
      state.activeView === 'settings' &&
      state.settingsGuardrailsDirty
    ) {
      set({ pendingSettingsNavigation: () => get().setActiveView(activeView) });
      return;
    }
    ++navigationSeq;
    set((curr) => ({
      activeView,
      ...(activeView === 'panes'
        ? {
            unseenCompletedPaneIds: withoutPaneIds(curr.unseenCompletedPaneIds, [
              curr.focusedPaneId,
              curr.splitComparePaneId,
            ]),
          }
        : {}),
    }));
  },

  setSettingsTab: (settingsTab) => {
    const state = get();
    if (
      settingsTab !== state.settingsTab &&
      state.activeView === 'settings' &&
      state.settingsGuardrailsDirty
    ) {
      set({ pendingSettingsNavigation: () => get().setSettingsTab(settingsTab) });
      return;
    }
    ++navigationSeq;
    set({ settingsTab });
  },

  setSettingsGuardrailsDirty: (dirty) =>
    set((state) => {
      if (state.settingsGuardrailsDirty === dirty && (!dirty || state.pendingSettingsNavigation === null)) {
        return state;
      }
      return dirty
        ? { settingsGuardrailsDirty: true }
        : { settingsGuardrailsDirty: false, pendingSettingsNavigation: null };
    }),

  requestSettingsNavigation: (action) => {
    const state = get();
    if (state.activeView === 'settings' && state.settingsGuardrailsDirty) {
      set({ pendingSettingsNavigation: action });
      return false;
    }
    action();
    return true;
  },

  confirmPendingSettingsNavigation: () => {
    const pending = get().pendingSettingsNavigation;
    set((state) => ({
      settingsGuardrailsDirty: false,
      guardrailsDiscardSeq: state.guardrailsDiscardSeq + 1,
      pendingSettingsNavigation: null,
    }));
    pending?.();
  },

  cancelPendingSettingsNavigation: () => {
    if (get().pendingSettingsNavigation !== null) {
      set({ pendingSettingsNavigation: null });
    }
  },

  openSettingsTab: (tab) => {
    const state = get();
    if (state.activeView === 'settings' && state.settingsTab === tab) return;
    get().requestSettingsNavigation(() => {
      ++navigationSeq;
      set({ settingsTab: tab, activeView: 'settings' });
    });
  },

  openAddPaneInSettings: () => {
    const state = get();
    if (state.activeView === 'settings' && state.settingsTab === 'squad') {
      set({ pendingSquadNewPane: true });
      return;
    }
    get().requestSettingsNavigation(() => {
      ++navigationSeq;
      set({
        settingsTab: 'squad',
        activeView: 'settings',
        pendingSquadNewPane: true,
      });
    });
  },

  consumePendingSquadNewPane: () => {
    if (get().pendingSquadNewPane) {
      set({ pendingSquadNewPane: false });
    }
  },

  toggleRailCollapsed: () => {
    const next = !get().railCollapsed;
    writeStorage(STORAGE_KEYS.railCollapsed, next ? '1' : '0');
    set({ railCollapsed: next });
  },

  setSidebarResizing: (sidebarResizing) => {
    if (get().sidebarResizing !== sidebarResizing) {
      set({ sidebarResizing });
    }
  },

  setCompanionDrawerResizing: (companionDrawerResizing) => {
    if (get().companionDrawerResizing !== companionDrawerResizing) {
      set({ companionDrawerResizing });
    }
  },

  setWindowFullScreen: (windowFullScreen) => set({ windowFullScreen }),

  setPaneLayout: (paneLayout) => {
    writeStorage(STORAGE_KEYS.paneLayout, paneLayout);
    set({ paneLayout, maximizedPaneId: null });
  },

  setActivePaneTab: (activePaneTab) => set({ activePaneTab }),

  selectWorkspaceTab: (tabId) => {
    get().requestSettingsNavigation(() => {
      ++navigationSeq;
      set((state) => {
        const ws = state.activeWorkspace;
        if (!ws) return { activeView: 'panes', activeWorkspaceTabId: tabId };
        const tabOrder = state.workspaceTabOrder[ws.id] ?? loadWorkspaceTabOrder(ws.id);
        const tabs = buildWorkspaceTabs(ws.panes, tabOrder);
        const targetTab = resolveActiveWorkspaceTab(tabs, tabId, state.focusedPaneId);
        if (!targetTab) return { activeView: 'panes', activeWorkspaceTabId: null };

        const keepFocus =
          state.focusedPaneId && targetTab.paneIds.includes(state.focusedPaneId)
            ? state.focusedPaneId
            : (targetTab.paneIds[0] ?? null);

        const nextCompare =
          targetTab.paneIds.length === 1 &&
          state.splitComparePaneId &&
          state.splitComparePaneId !== targetTab.paneIds[0]
            ? state.splitComparePaneId
            : null;

        return {
          activeView: 'panes',
          activeWorkspaceTabId: targetTab.id,
          activePaneTab: targetTab.kind === 'group' ? (targetTab.groupName ?? null) : null,
          focusedPaneId: keepFocus,
          maximizedPaneId: null,
          splitComparePaneId: nextCompare,
          unseenCompletedPaneIds: withoutPaneIds(state.unseenCompletedPaneIds, [
            keepFocus,
            nextCompare,
            ...targetTab.paneIds,
          ]),
        };
      });
    });
  },

  setSplitComparePaneId: (paneId) => {
    set((state) => {
      if (!paneId && !state.splitComparePaneId) return state;
      const ws = state.activeWorkspace;
      if (!ws) return { splitComparePaneId: null };
      const tabOrder = state.workspaceTabOrder[ws.id] ?? loadWorkspaceTabOrder(ws.id);
      const tabs = buildWorkspaceTabs(ws.panes, tabOrder);
      const activeTab = resolveActiveWorkspaceTab(
        tabs,
        state.activeWorkspaceTabId,
        state.focusedPaneId,
      );
      const primary = activeTab?.paneIds[0];
      const next = primary && activeTab.paneIds.length === 1 && paneId !== primary && paneId !== state.splitComparePaneId
        ? paneId : null;
      const restorePrimary = primary && state.splitComparePaneId && state.focusedPaneId === state.splitComparePaneId;
      return {
        activeView: paneId ? 'panes' : state.activeView,
        ...(restorePrimary ? {
          focusedPaneId: primary,
          explicitPaneFocus: nextExplicitPaneFocus(state.explicitPaneFocus, primary),
        } : {}),
        splitComparePaneId: next,
        maximizedPaneId: null,
        unseenCompletedPaneIds: next
          ? withoutPaneIds(state.unseenCompletedPaneIds, [next])
          : state.unseenCompletedPaneIds,
      };
    });
  },

  reorderWorkspaceTabs: (fromTabId, toTabId) => {
    if (!fromTabId || !toTabId || fromTabId === toTabId) return;
    set((state) => {
      const ws = state.activeWorkspace;
      if (!ws) return state;
      const existingOrder = state.workspaceTabOrder[ws.id] ?? loadWorkspaceTabOrder(ws.id);
      const tabs = buildWorkspaceTabs(ws.panes, existingOrder);
      const ids = tabs.map((t) => t.id);
      const fromIdx = ids.indexOf(fromTabId);
      const toIdx = ids.indexOf(toTabId);
      if (fromIdx < 0 || toIdx < 0) return state;
      const nextIds = ids.slice();
      const [moved] = nextIds.splice(fromIdx, 1);
      nextIds.splice(toIdx, 0, moved);
      saveWorkspaceTabOrder(ws.id, nextIds);
      return {
        workspaceTabOrder: {
          ...state.workspaceTabOrder,
          [ws.id]: nextIds,
        },
      };
    });
  },

  reorderWorkspaces: (fromId, toId, edge) => {
    if (!fromId || !toId || fromId === toId) return;
    set((state) => {
      const next = reorderWorkspaceList(state.workspaces, fromId, toId, edge);
      if (next === state.workspaces) return state;
      saveWorkspaceOrder(
        resolveWorkspaceOrderTargetKey(state),
        next.map((item) => item.id),
      );
      return { workspaces: next };
    });
  },

  moveWorkspaceOrder: (workspaceId, direction) => {
    if (!workspaceId) return;
    set((state) => {
      const index = state.workspaces.findIndex((item) => item.id === workspaceId);
      if (index < 0) return state;
      const targetIndex = direction === 'up' ? index - 1 : index + 1;
      if (targetIndex < 0 || targetIndex >= state.workspaces.length) return state;
      const next = state.workspaces.slice();
      const [moved] = next.splice(index, 1);
      next.splice(targetIndex, 0, moved!);
      saveWorkspaceOrder(
        resolveWorkspaceOrderTargetKey(state),
        next.map((item) => item.id),
      );
      return { workspaces: next };
    });
  },

  setChangesDrawerOpen: (open) => {
    const wid = displayedWorkspaceId(get());
    if (wid) {
      writeStorage(`${STORAGE_KEYS.changesDrawerOpen}:${wid}`, open ? '1' : '0');
    }
    set({ changesDrawerOpen: open });
  },

  toggleChangesDrawer: () => {
    const next = !get().changesDrawerOpen;
    get().setChangesDrawerOpen(next);
  },

  openCompanionDrawer: (companionDrawerTab) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    get().requestSettingsNavigation(() => {
      const currentWid = displayedWorkspaceId(get());
      if (!currentWid) return;
      ++navigationSeq;
      writeStorage(`${STORAGE_KEYS.changesDrawerOpen}:${currentWid}`, '1');
      writeStorage(`${STORAGE_KEYS.companionDrawerTab}:${currentWid}`, companionDrawerTab);
      set({ activeView: 'panes', changesDrawerOpen: true, companionDrawerTab });
    });
  },

  toggleCompanionDrawer: (tab) => {
    const { activeView, changesDrawerOpen, companionDrawerTab, setChangesDrawerOpen, openCompanionDrawer } = get();
    const isSameEntry =
      companionDrawerTab === tab ||
      (tab === 'changes' && (companionDrawerTab === 'gate' || companionDrawerTab === 'commits'));
    if (activeView === 'panes' && changesDrawerOpen && isSameEntry) {
      setChangesDrawerOpen(false);
    } else {
      openCompanionDrawer(tab);
    }
  },

  setUiFontSize: (size) => {
    const clamped = clampUiFontSize(size);
    writeStorage(STORAGE_KEYS.uiFontSize, String(clamped));
    applyUiFontSizeToDocument(clamped);
    set({ uiFontSize: clamped });
  },

  adjustUiFontSize: (delta) => {
    get().setUiFontSize(get().uiFontSize + delta);
  },

  resetUiFontSize: () => {
    get().setUiFontSize(DEFAULT_UI_FONT_SIZE);
  },

  setUiFontFamily: (fontFamily) => {
    const normalized = normalizeUiFontFamily(fontFamily);
    writeStorage(STORAGE_KEYS.uiFontFamily, normalized);
    applyFontFamiliesToDocument(normalized, get().terminalFontFamily);
    set({ uiFontFamily: normalized });
  },

  resetUiFontFamily: () => {
    get().setUiFontFamily(DEFAULT_UI_FONT_NAME);
  },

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

  setTerminalFontFamily: (fontFamily) => {
    const normalized = normalizeTerminalFontFamily(fontFamily);
    writeStorage(STORAGE_KEYS.terminalFontFamily, normalized);
    applyFontFamiliesToDocument(get().uiFontFamily, normalized);
    set({ terminalFontFamily: normalized });
  },

  resetTerminalFontFamily: () => {
    get().setTerminalFontFamily(DEFAULT_TERMINAL_FONT_NAME);
  },

  setTerminalLineHeight: (lineHeight) => {
    const clamped = clampTerminalLineHeight(lineHeight);
    writeStorage(STORAGE_KEYS.terminalLineHeight, clamped.toFixed(2));
    set({ terminalLineHeight: clamped });
  },

  adjustTerminalLineHeight: (delta) => {
    const current = get().terminalLineHeight ?? DEFAULT_TERMINAL_LINE_HEIGHT;
    get().setTerminalLineHeight(Math.round((current + delta) * 100) / 100);
  },

  resetTerminalLineHeight: () => {
    get().setTerminalLineHeight(DEFAULT_TERMINAL_LINE_HEIGHT);
  },

  setTerminalFontWeight: (weight) => {
    const normalized = normalizeTerminalFontWeight(weight);
    writeStorage(STORAGE_KEYS.terminalFontWeight, String(normalized));
    set({ terminalFontWeight: normalized });
  },

  resetTerminalFontWeight: () => {
    get().setTerminalFontWeight(DEFAULT_TERMINAL_FONT_WEIGHT);
  },

  setTerminalMinContrast: (ratio) => {
    const normalized = normalizeTerminalMinContrast(ratio);
    writeStorage(STORAGE_KEYS.terminalMinContrast, String(normalized));
    set({ terminalMinContrast: normalized });
  },

  resetTerminalMinContrast: () => {
    get().setTerminalMinContrast(DEFAULT_TERMINAL_MIN_CONTRAST);
  },

  setTerminalRenderer: (mode) => {
    const normalized = normalizeTerminalRendererMode(mode);
    writeStorage(STORAGE_KEYS.terminalRenderer, normalized);
    set({ terminalRenderer: normalized });
  },

  togglePinAdapter: (adapterId) => {
    set((state) => {
      const next = togglePinAdapterPreference(state.adapterPreferences, adapterId);
      saveAdapterPreferences(next);
      return { adapterPreferences: next };
    });
  },

  moveAdapterOrder: (adapterId, direction, visibleGroupIds) => {
    set((state) => {
      const next = moveAdapterOrderPreference(
        state.adapterPreferences,
        adapterId,
        direction,
        visibleGroupIds,
      );
      saveAdapterPreferences(next);
      return { adapterPreferences: next };
    });
  },

  setAdapterHidden: (adapterId, hidden) => {
    set((state) => {
      const next = setAdapterHiddenPreference(state.adapterPreferences, adapterId, hidden);
      saveAdapterPreferences(next);
      return { adapterPreferences: next };
    });
  },

  resetAdapterPreferences: () => {
    const next: AdapterPreferences = {
      pinnedIds: [...DEFAULT_ADAPTER_PREFERENCES.pinnedIds],
      orderIds: [...DEFAULT_ADAPTER_PREFERENCES.orderIds],
      hiddenIds: [...DEFAULT_ADAPTER_PREFERENCES.hiddenIds],
    };
    saveAdapterPreferences(next);
    set({ adapterPreferences: next });
  },

  jumpToPane: (paneId) => {
    get().requestSettingsNavigation(() => {
      ++navigationSeq;
      if (get().changesDrawerOpen && typeof window !== 'undefined' && window.matchMedia?.(COMPANION_OVERLAY_QUERY).matches) {
        get().setChangesDrawerOpen(false);
      }
      set((state) => {
        const ws = state.activeWorkspace;
        const tabOrder = ws ? (state.workspaceTabOrder[ws.id] ?? loadWorkspaceTabOrder(ws.id)) : [];
        const tabs = ws ? buildWorkspaceTabs(ws.panes, tabOrder) : [];
        const targetTab = findWorkspaceTabForPane(tabs, paneId);
        const nextCompare =
          targetTab && targetTab.paneIds.includes(state.splitComparePaneId ?? '')
            ? null
            : targetTab && targetTab.paneIds.length > 1
              ? null
              : state.splitComparePaneId;

        return {
          activeView: 'panes',
          focusedPaneId: paneId,
          explicitPaneFocus: nextExplicitPaneFocus(state.explicitPaneFocus, paneId),
          activeWorkspaceTabId: targetTab?.id ?? state.activeWorkspaceTabId,
          activePaneTab: resolveTabForPaneJump(
            state.activeWorkspace,
            paneId,
            state.activePaneTab,
          ),
          maximizedPaneId:
            state.maximizedPaneId && state.maximizedPaneId !== paneId
              ? null
              : state.maximizedPaneId,
          splitComparePaneId: nextCompare,
          unseenCompletedPaneIds: withoutPaneIds(state.unseenCompletedPaneIds, [paneId]),
        };
      });
    });
  },

  navigateToWorkspace: async (workspaceId, navigate) => {
    const state = get();
    if (state.activeView === 'settings' && state.settingsGuardrailsDirty) {
      set({
        pendingSettingsNavigation: () => {
          void get().navigateToWorkspace(workspaceId, navigate);
        },
      });
      return;
    }
    const selection = workspaceId && (state.activeWorkspaceId !== workspaceId || state.activeWorkspace?.id !== workspaceId)
      ? state.selectWorkspace(workspaceId, { skipDraftGuard: true }) : null;
    const expectedSel = selectionSeq;
    const expectedNav = ++navigationSeq;
    if (selection) {
      await Promise.race([selection, waitForSelectionCommitted(expectedSel)]);
      const current = get();
      if (expectedNav !== navigationSeq || expectedSel !== selectionSeq ||
          current.activeWorkspaceId !== workspaceId || current.activeWorkspace?.id !== workspaceId) return;
    }
    navigate();
  },

  jumpToWorkspacePane: (workspaceId, paneId) =>
    get().navigateToWorkspace(workspaceId, () => get().jumpToPane(paneId)),

  focusPane: (paneId, switchView = true) => {
    if (switchView) {
      get().jumpToPane(paneId);
      return;
    }
    const current = get();
    if (
      current.focusedPaneId === paneId &&
      (!current.maximizedPaneId || current.maximizedPaneId === paneId) &&
      !current.unseenCompletedPaneIds.includes(paneId)
    ) {
      return;
    }
    ++navigationSeq;
    set((state) => ({
      focusedPaneId: paneId,
      explicitPaneFocus: nextExplicitPaneFocus(state.explicitPaneFocus, paneId),
      maximizedPaneId:
        state.maximizedPaneId && state.maximizedPaneId !== paneId
          ? null
          : state.maximizedPaneId,
      unseenCompletedPaneIds: withoutPaneIds(state.unseenCompletedPaneIds, [paneId]),
    }));
  },

  toggleMaximizePane: (paneId) => {
    set((state) => {
      const nextMaximized = state.maximizedPaneId === paneId ? null : paneId;
      let layoutChanged = false;
      const ws = state.activeWorkspace;
      if (ws) {
        const orderedIds = ws.panes
          .slice()
          .sort((a, b) => a.order - b.order)
          .map((p) => p.id);
        const tabOrder = state.workspaceTabOrder[ws.id] ?? loadWorkspaceTabOrder(ws.id);
        const tabs = buildWorkspaceTabs(ws.panes, tabOrder);
        const activeTab = resolveActiveWorkspaceTab(
          tabs,
          state.activeWorkspaceTabId,
          state.focusedPaneId,
        );
        const validBeforeMax =
          state.maximizedPaneId && orderedIds.includes(state.maximizedPaneId)
            ? state.maximizedPaneId
            : null;
        const validAfterMax =
          nextMaximized && orderedIds.includes(nextMaximized) ? nextMaximized : null;
        const beforeVisible = computeVisibleTabPaneIds({
          activeTab,
          splitComparePaneId: state.splitComparePaneId,
          maximizedPaneId: validBeforeMax,
          allPaneIds: orderedIds,
        });
        const afterVisible = computeVisibleTabPaneIds({
          activeTab,
          splitComparePaneId: state.splitComparePaneId,
          maximizedPaneId: validAfterMax,
          allPaneIds: orderedIds,
        });
        layoutChanged =
          beforeVisible.length !== afterVisible.length ||
          beforeVisible.some((id, idx) => id !== afterVisible[idx]);
      }
      return {
        focusedPaneId: paneId,
        explicitPaneFocus: nextExplicitPaneFocus(state.explicitPaneFocus, paneId, layoutChanged),
        maximizedPaneId: nextMaximized,
        unseenCompletedPaneIds: withoutPaneIds(state.unseenCompletedPaneIds, [paneId]),
      };
    });
  },

  clearUnseenCompletedPane: (paneId) => {
    set((state) => ({
      unseenCompletedPaneIds: withoutPaneIds(state.unseenCompletedPaneIds, [paneId]),
    }));
  },

  jumpToNextAttentionItem: () => {
    const state = get();
    if (!state.activeWorkspace) return null;
    const queue = buildAttentionQueue({
      workspacePanes: state.activeWorkspace.panes,
      panes: state.panes,
      tasks: state.tasks,
      unseenCompletedPaneIds: state.unseenCompletedPaneIds,
    });
    const target = pickNextAttentionTarget({
      queue,
      activeView: state.activeView,
      focusedPaneId: state.focusedPaneId,
      selectedTaskId: state.selectedTaskId,
    });
    if (!target) {
      state.pushToast({
        title: translate(state.locale, 'attention.noneToast'),
        tone: 'info',
        dedupKey: 'attention:none',
      });
      return null;
    }
    if ('taskId' in target) {
      const targetTaskId = target.taskId;
      state.requestSettingsNavigation(() => {
        const curr = get();
        curr.setSelectedTaskId(targetTaskId);
        curr.setActiveView('board');
      });
    } else {
      state.jumpToPane(target.paneId);
    }
    return target;
  },

  setSelectedTaskId: (selectedTaskId) => {
    ++navigationSeq;
    set({ selectedTaskId });
  },

  openBoardWithFilters: (filters) => {
    get().requestSettingsNavigation(() => {
      const wid = displayedWorkspaceId(get());
      if (!wid) return;
      ++navigationSeq;
      set((state) => ({
        activeView: 'board',
        boardFilterPreset: {
          workspaceId: wid,
          ...(filters.source !== undefined ? { source: filters.source } : {}),
          ...(filters.status !== undefined ? { status: filters.status } : {}),
          seq: (state.boardFilterPreset?.seq ?? 0) + 1,
        },
      }));
    });
  },

  consumeBoardFilterPreset: (seq) => {
    set((state) => (state.boardFilterPreset?.seq === seq ? { boardFilterPreset: null } : state));
  },

  loadMoreHandoffs: async (pageSize = 50) => {
    const wid = displayedWorkspaceId(get());
    if (!wid || loadMoreHandoffsInFlight.has(wid)) return { loaded: 0, hasMore: false };
    const reqTargetSeq = workspaceTargetSeq;
    const currentHandoffs = get().handoffs;
    const tailId = currentHandoffs[currentHandoffs.length - 1]?.id;
    loadMoreHandoffsInFlight.add(wid);
    try {
      const res = await apiClient.listHandoffs(
        wid,
        tailId ? { limit: pageSize, beforeId: tailId } : { limit: pageSize, offset: 0 },
      );
      if (reqTargetSeq !== workspaceTargetSeq || !isDisplayedWorkspace(get(), wid)) {
        return { loaded: 0, hasMore: false };
      }
      let newlyAdded = 0;
      let totalAfter = res.total;
      set((state) => {
        const existingIds = new Set(state.handoffs.map((item) => item.id));
        const appended = res.handoffs.filter((item) => !existingIds.has(item.id));
        newlyAdded = appended.length;
        const merged = appended.length > 0 ? [...state.handoffs, ...appended] : state.handoffs;
        const nextTotal =
          typeof res.total === 'number'
            ? Math.max(res.total, merged.length)
            : state.handoffsTotal !== null
              ? Math.max(state.handoffsTotal, merged.length)
              : null;
        totalAfter = nextTotal ?? undefined;
        return {
          handoffs: merged,
          handoffsTotal: nextTotal,
        };
      });
      const currentLen = get().handoffs.length;
      const hasMore =
        typeof res.hasMore === 'boolean'
          ? res.hasMore
          : typeof totalAfter === 'number'
            ? currentLen < totalAfter
            : newlyAdded > 0 && res.handoffs.length >= pageSize;
      return { loaded: newlyAdded, hasMore };
    } finally {
      loadMoreHandoffsInFlight.delete(wid);
    }
  },
  setNewWorkspaceModalOpen: (newWorkspaceModalOpen) => set({ newWorkspaceModalOpen }),
  openAddMachineModal: (machine = null) =>
    set({ addMachineModalOpen: true, editingMachine: machine ?? null }),
  closeAddMachineModal: () => set({ addMachineModalOpen: false, editingMachine: null }),
  setAlertsPopoverOpen: (alertsPopoverOpen) => set({ alertsPopoverOpen }),
  setShortcutsModalOpen: (shortcutsModalOpen) => set({ shortcutsModalOpen }),
  setShortcutBinding: (id, binding) => {
    const next: ShortcutOverrides = { ...get().shortcutOverrides };
    if (binding === null) {
      next[id] = null;
    } else {
      const validated = validateShortcutBinding(binding, 'linux');
      if (!validated.ok) return;
      if (areShortcutBindingsEqual(validated.binding, DEFAULT_CUSTOMIZABLE_SHORTCUTS[id])) {
        delete next[id];
      } else {
        next[id] = validated.binding;
      }
    }
    const cleaned = normalizeShortcutOverrides(next);
    saveShortcutOverrides(cleaned);
    set({ shortcutOverrides: cleaned });
  },
  replaceShortcutBinding: (id, binding, conflictId) => {
    const validated = validateShortcutBinding(binding, 'linux');
    if (!validated.ok) return;
    const next: ShortcutOverrides = { ...get().shortcutOverrides };
    if (conflictId !== id) {
      next[conflictId] = null;
    }
    if (areShortcutBindingsEqual(validated.binding, DEFAULT_CUSTOMIZABLE_SHORTCUTS[id])) {
      delete next[id];
    } else {
      next[id] = validated.binding;
    }
    const cleaned = normalizeShortcutOverrides(next);
    saveShortcutOverrides(cleaned);
    set({ shortcutOverrides: cleaned });
  },
  resetShortcutBinding: (id) => {
    const next: ShortcutOverrides = { ...get().shortcutOverrides };
    const defaultBinding = DEFAULT_CUSTOMIZABLE_SHORTCUTS[id];
    const conflictId = findShortcutConflict(id, defaultBinding, next);
    if (conflictId) {
      next[conflictId] = null;
    }
    delete next[id];
    const cleaned = normalizeShortcutOverrides(next);
    saveShortcutOverrides(cleaned);
    set({ shortcutOverrides: cleaned });
  },
  resetAllShortcuts: () => {
    saveShortcutOverrides({});
    set({ shortcutOverrides: {} });
  },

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
    set((state) => {
      const kept = state.toasts.filter((t) => t.dedupKey !== dedupKey).slice(-(MAX_TOASTS - 1));
      const keptIds = new Set(kept.map((t) => t.id));
      for (const prev of state.toasts) {
        if (!keptIds.has(prev.id)) {
          const prevTimer = toastDismissTimers.get(prev.id);
          if (prevTimer !== undefined) {
            clearTimeout(prevTimer as ReturnType<typeof setTimeout>);
            toastDismissTimers.delete(prev.id);
          }
        }
      }
      return {
        toasts: [...kept, { ...toast, id, dedupKey }],
      };
    });
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
      const timer = window.setTimeout(() => {
        toastDismissTimers.delete(id);
        get().dismissToast(id);
      }, 4000);
      toastDismissTimers.set(id, timer);
    }
  },

  dismissToast: (id) => {
    const timer = toastDismissTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer as ReturnType<typeof setTimeout>);
      toastDismissTimers.delete(id);
    }
    set((state) => ({ toasts: state.toasts.filter((t) => t.id !== id) }));
  },

  handleNotificationTarget: (target) =>
    get().navigateToWorkspace(target.workspaceId, () => {
      if (target.taskId) {
        set({ activeView: 'board', selectedTaskId: target.taskId });
        return;
      }
      if (target.paneId) {
        get().jumpToPane(target.paneId);
        return;
      }
      if (target.view && VALID_NAV_VIEWS.has(target.view)) {
        const nextView = target.view as NavViewId;
        set((state) => ({
          activeView: nextView,
          ...(nextView === 'patrols'
            ? { explicitPatrolsFocusSeq: nextExplicitPatrolsFocusSeq(state.explicitPatrolsFocusSeq) }
            : {}),
        }));
      }
    }),

  setDaemonInfo: (daemonInfo) => set({ daemonInfo }),

  setDaemonTarget: async (rawUrl, rawToken = '', options) => {
    const daemonUrl = rawUrl.trim().replace(/\/+$/, '');
    const authToken = rawToken.trim();
    if (!daemonUrl) return;
    const attempt = ++daemonConnectionAttempt;
    const changed = get().daemonUrl !== daemonUrl || get().authToken !== authToken;
    const listVersion = workspaceListRequestSeq;
    const probeStart = ++workspaceEventSeq;
    let verifiedList: ListWorkspacesResponse | undefined;
    let switchedDaemonInfo: DaemonBridgeInfo | null | undefined;
    if (options?.persistToDesktop !== false) {
      const target = resolveDesktopDaemonTarget(daemonUrl, authToken);
      const nativeSwitch = typeof window !== 'undefined' ? window.twentyFourHours?.setDaemonTarget : undefined;
      const client = new DaemonApiClient(daemonUrl, authToken);
      const normalizeBridgeInfo = (res: DaemonBridgeInfo | { ok: boolean } | undefined): DaemonBridgeInfo | null =>
        res && typeof res === 'object' && ('mode' in res || 'embedded' in res || 'url' in res || 'daemonUrl' in res)
          ? (res as DaemonBridgeInfo)
          : null;
      try {
        let startedLocally = false;
        try {
          verifiedList = await client.listWorkspaces();
        } catch (err) {
          if (attempt !== daemonConnectionAttempt) return;
          // Only Electron can start an unavailable default local server. An auth error needs a corrected token.
          if (!(err instanceof TypeError) || target.mode !== 'local' || !nativeSwitch) throw err;
          switchedDaemonInfo = normalizeBridgeInfo(await nativeSwitch(target));
          if (attempt !== daemonConnectionAttempt) return;
          startedLocally = true;
          verifiedList = await client.listWorkspaces();
        }
        if (attempt !== daemonConnectionAttempt) return;
        const sameLocalSession = target.mode === 'local' && isDefaultLocalDaemonUrl(get().daemonUrl) && get().authToken === authToken;
        if (changed && nativeSwitch && !startedLocally && !sameLocalSession) {
          switchedDaemonInfo = normalizeBridgeInfo(await nativeSwitch(target));
        }
      } catch (err) {
        if (attempt !== daemonConnectionAttempt) return;
        throw new Error(translate(get().locale, workspaceConnectionError(err)));
      }
      if (attempt !== daemonConnectionAttempt) return;
    }

    writeStorage(STORAGE_KEYS.daemonUrl, daemonUrl);
    writeStorage(STORAGE_KEYS.authToken, authToken);
    apiClient.setConfig(daemonUrl, authToken);
    if (changed) {
      pendingModelRequests.clear();
      wsClient.disconnect();
      resetWorkspaceSync();
      set((state) => ({
        ...clearWorkspaceDisplay(state),
        ...clearWarmWorkspaces(),
        daemonUrl,
        authToken,
        ...(switchedDaemonInfo !== undefined ? { daemonInfo: switchedDaemonInfo } : {}),
        health: null,
        adapters: [],
        adaptersError: null,
        templates: [...SQUAD_TEMPLATES],
        adapterModels: new Map(),
        _wsNeedsResync: false,
        loadingWorkspaces: true,
        workspaceListError: null,
        loadingSnapshot: false,
        workspaces: [],
        workspaceSummaries: {},
        paneStatusSince: {},
        webhooks: [],
        webhooksLoading: false,
      }));
    } else if (switchedDaemonInfo !== undefined) {
      set({ daemonInfo: switchedDaemonInfo });
    }
    wsClient.connect(daemonUrl, authToken);
    const workspaces = verifiedList && (changed || listVersion === workspaceListRequestSeq)
      ? loadWorkspaceList('startup', verifiedList, changed ? undefined : probeStart)
      : get().fetchWorkspaces();
    await Promise.all([workspaces, get().fetchHealth(), get().fetchAdapters()]);
    if (attempt !== daemonConnectionAttempt) return;
    const error = get().workspaceListError;
    if (error && !options?.silent) throw new Error(translate(get().locale, error));

    if (attempt === daemonConnectionAttempt && !options?.silent) {
      get().pushToast({
        title: translate(get().locale, 'toast.daemon.targetUpdated'),
        description: daemonUrl,
        tone: 'success',
      });
    }
  },

  syncMachines: async () => {
    const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
    if (!hasDesktopMachinesBridge(bridge) || !bridge?.listMachines) return;

    const seq = machineSwitchSeq;
    try {
      const [listRes, infoRes] = await Promise.all([
        bridge.listMachines(),
        bridge.getDaemonInfo ? bridge.getDaemonInfo().catch(() => null) : Promise.resolve(null),
      ]);
      if (seq !== machineSwitchSeq) return;

      const machines =
        listRes.machines && listRes.machines.length > 0
          ? listRes.machines
          : [DEFAULT_LOCAL_MACHINE];
      const activeMachineId = listRes.activeMachineId || LOCAL_MACHINE_ID;
      const activeMachine = machines.find((m) => m.id === activeMachineId);
      const runtime = listRes.runtime ?? {
        machineId: activeMachineId,
        status: 'disconnected' as const,
        reconnectAttempt: 0,
      };

      const nextDaemonInfo: DaemonBridgeInfo | null =
        infoRes ??
        (activeMachine
          ? {
              mode: activeMachine.kind === 'local' ? 'embedded' : 'remote',
              embedded: activeMachine.kind === 'local',
              url: runtime.resolvedUrl ?? '',
              daemonUrl: runtime.resolvedUrl ?? '',
              connected: runtime.status === 'connected',
              ...(runtime.errorMessage ? { error: runtime.errorMessage } : {}),
            }
          : null);

      const nextUrl = (
        nextDaemonInfo?.daemonUrl ||
        nextDaemonInfo?.url ||
        runtime.resolvedUrl ||
        ''
      )
        .trim()
        .replace(/\/+$/, '');
      const nextToken = (nextDaemonInfo?.authToken ?? '').trim();
      const canConnect = Boolean(nextUrl) && runtime.status === 'connected';

      const prev = get();
      const machineChanged = prev.activeMachineId !== activeMachineId;
      const endpointChanged = nextUrl !== prev.daemonUrl || nextToken !== prev.authToken;

      apiClient.setConfig(canConnect ? nextUrl : '', canConnect ? nextToken : '');
      if (machineChanged || endpointChanged) {
        pendingModelRequests.clear();
        wsClient.disconnect();
        resetWorkspaceSync();
        set((state) => ({
          ...(machineChanged ? clearWorkspaceDisplay(state) : {}),
          ...clearWarmWorkspaces(),
          machines,
          activeMachineId,
          machineRuntime: runtime,
          daemonInfo: nextDaemonInfo,
          daemonUrl: nextUrl,
          authToken: nextToken,
          machineSwitching: false,
          health: null,
          adapters: machineChanged ? [] : state.adapters,
          adaptersError: null,
          templates: machineChanged ? [...SQUAD_TEMPLATES] : state.templates,
          adapterModels: new Map(),
          _wsNeedsResync: false,
          loadingWorkspaces: canConnect,
          workspaceListError: null,
          ...(machineChanged
            ? {
                loadingSnapshot: false,
                workspaces: [],
                workspaceSummaries: {},
                paneStatusSince: {},
                unseenCompletedPaneIds: [],
                activeWorkspaceId: null,
                webhooks: [],
                webhooksLoading: false,
              }
            : {}),
        }));
      } else {
        set({
          machines,
          activeMachineId,
          machineRuntime: runtime,
          daemonInfo: nextDaemonInfo,
          machineSwitching: false,
          ...(canConnect ? {} : { loadingWorkspaces: false, health: null, ...clearWarmWorkspaces() }),
        });
      }

      if (canConnect) {
        wsClient.connect(nextUrl, nextToken);
        await Promise.all([get().fetchWorkspaces(), get().fetchHealth(), get().fetchAdapters()]);
      } else {
        wsClient.disconnect();
      }
    } catch {
      // ignore IPC errors during startup sync
    }
  },

  discoverSshHosts: async () => {
    const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
    if (!bridge?.discoverSshHosts) {
      set({
        sshCandidates: [],
        sshAvailable: false,
        sshDiscoveryLoading: false,
        sshConfigPath: '',
      });
      return null;
    }
    set({ sshDiscoveryLoading: true });
    try {
      const result = await bridge.discoverSshHosts();
      set({
        sshCandidates: Array.isArray(result.candidates) ? result.candidates : [],
        sshAvailable: Boolean(result.sshAvailable),
        sshConfigPath: result.configPath ?? '',
        sshDiscoveryLoading: false,
      });
      return result;
    } catch {
      set({ sshDiscoveryLoading: false });
      return null;
    }
  },

  selectMachine: async (machineId, options) => {
    const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
    if (!bridge?.selectMachine) return null;

    const seq = ++machineSwitchSeq;
    ++daemonConnectionAttempt;
    const prev = get();
    const switchingDifferentMachine =
      prev.activeMachineId !== machineId || Boolean(prev.machineRuntime.envOverride);
    pendingMachineSwitchTargetId = machineId;

    if (switchingDifferentMachine) {
      pendingModelRequests.clear();
      wsClient.disconnect();
      resetWorkspaceSync();
      apiClient.setConfig('', '');
      set((state) => ({
        ...clearWorkspaceDisplay(state),
        ...clearWarmWorkspaces(),
        activeMachineId: machineId,
        machineSwitching: true,
        machineRuntime: {
          machineId,
          status: 'connecting',
          reconnectAttempt: 0,
        },
        daemonUrl: '',
        authToken: '',
        daemonInfo: null,
        health: null,
        adapters: [],
        adaptersLoading: false,
        adaptersError: null,
        templates: [...SQUAD_TEMPLATES],
        adapterModels: new Map(),
        _wsNeedsResync: false,
        loadingWorkspaces: true,
        workspaceListError: null,
        loadingSnapshot: false,
        workspaces: [],
        workspaceSummaries: {},
        paneStatusSince: {},
        unseenCompletedPaneIds: [],
        activeWorkspaceId: null,
        webhooks: [],
        webhooksLoading: false,
      }));
    } else {
      set({
        machineSwitching: true,
        machineRuntime: {
          machineId,
          status: 'connecting',
          reconnectAttempt: 0,
        },
      });
    }

    try {
      const res = await bridge.selectMachine(machineId);
      if (seq !== machineSwitchSeq) return null;

      const nextDaemonInfo = res.daemonInfo ?? null;
      const nextUrl = (
        nextDaemonInfo?.daemonUrl ||
        nextDaemonInfo?.url ||
        res.runtime.resolvedUrl ||
        ''
      )
        .trim()
        .replace(/\/+$/, '');
      const nextToken = (nextDaemonInfo?.authToken ?? '').trim();
      const canConnect = Boolean(nextUrl) && res.runtime.status === 'connected';
      const current = get();
      const endpointChanged = nextUrl !== current.daemonUrl || nextToken !== current.authToken;

      if (!switchingDifferentMachine && (endpointChanged || !canConnect)) {
        pendingModelRequests.clear();
        wsClient.disconnect();
        resetWorkspaceSync();
      }

      apiClient.setConfig(canConnect ? nextUrl : '', canConnect ? nextToken : '');
      set({
        activeMachineId: res.activeMachineId,
        machineRuntime: res.runtime,
        daemonInfo: nextDaemonInfo,
        daemonUrl: nextUrl,
        authToken: nextToken,
        machineSwitching: false,
        ...(!switchingDifferentMachine && (endpointChanged || !canConnect) ? clearWarmWorkspaces() : {}),
        ...(canConnect ? {} : { loadingWorkspaces: false, health: null }),
      });

      // Release IPC switch lock before async HTTP fetches so an SSH port-change push
      // arriving during initial workspace hydration can immediately rebind and recover.
      if (seq === machineSwitchSeq) {
        pendingMachineSwitchTargetId = null;
      }

      if (canConnect) {
        wsClient.connect(nextUrl, nextToken);
        await Promise.all([
          loadWorkspaceList(
            switchingDifferentMachine || get().workspaces.length === 0 ? 'startup' : 'reconnect',
          ),
          get().fetchHealth(),
          get().fetchAdapters(),
        ]);
        if (seq !== machineSwitchSeq) return null;

        if (!options?.silent) {
          const state = get();
          const target = state.machines.find((m) => m.id === res.activeMachineId);
          const displayName = getMachineDisplayName(
            target,
            (k, p) => translate(state.locale, k, p),
            true,
          );
          state.pushToast({
            title: translate(state.locale, 'machines.toast.switched', { name: displayName }),
            tone: 'success',
            dedupKey: `machine-switch:${res.activeMachineId}`,
          });
        }
      } else {
        wsClient.disconnect();
        if (!options?.silent && res.runtime.status === 'error') {
          const locale = get().locale;
          const guidance = formatMachineErrorGuidance(
            (k, p) => translate(locale, k, p),
            res.runtime.errorCode,
            res.runtime.errorMessage,
          );
          get().pushToast({
            title: guidance.title,
            description: guidance.detail,
            tone: 'error',
            dedupKey: `machine-error:${res.activeMachineId}`,
          });
        }
      }

      return res;
    } catch (err) {
      if (seq !== machineSwitchSeq) return null;
      const errorMessage = getErrorMessage(err);
      set({
        machineSwitching: false,
        loadingWorkspaces: false,
        machineRuntime: {
          machineId,
          status: 'error',
          errorCode: 'unknown',
          errorMessage,
          reconnectAttempt: 0,
        },
      });
      if (!options?.silent) {
        get().pushToast({
          title: translate(get().locale, 'machines.error.unknown'),
          description: errorMessage,
          tone: 'error',
        });
      }
      return null;
    } finally {
      if (seq === machineSwitchSeq) {
        pendingMachineSwitchTargetId = null;
      }
    }
  },

  saveMachine: async (input, options) => {
    const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
    if (!bridge?.saveMachine) return null;

    const isUpdate = Boolean(input.id);
    const editingActive = Boolean(input.id && input.id === get().activeMachineId);
    const startSeq = editingActive ? ++machineSwitchSeq : machineSwitchSeq;
    if (editingActive && input.id) {
      ++daemonConnectionAttempt;
      pendingMachineSwitchTargetId = input.id;
    }

    try {
      const res = await bridge.saveMachine(input);
      const machines =
        res.machines && res.machines.length > 0 ? res.machines : get().machines;

      // If another machine switch superseded this save while in flight, keep the saved
      // profile list up to date without clobbering the newer active machine state.
      if (startSeq !== machineSwitchSeq) {
        set({ machines });
        return {
          machine: res.machine,
          runtime: get().machineRuntime,
          connected: false,
          connectionAttempted: false,
        };
      }

      if (editingActive) {
        pendingMachineSwitchTargetId = null;
      }

      if (res.daemonInfo) {
        const seq = ++machineSwitchSeq;
        ++daemonConnectionAttempt;
        const prev = get();
        const nextUrl = (
          res.daemonInfo.daemonUrl ||
          res.daemonInfo.url ||
          res.runtime.resolvedUrl ||
          ''
        )
          .trim()
          .replace(/\/+$/, '');
        const nextToken = (res.daemonInfo.authToken ?? '').trim();
        const canConnect = Boolean(nextUrl) && res.runtime.status === 'connected';
        const endpointChanged = nextUrl !== prev.daemonUrl || nextToken !== prev.authToken;

        pendingModelRequests.clear();
        wsClient.disconnect();
        resetWorkspaceSync();
        apiClient.setConfig(canConnect ? nextUrl : '', canConnect ? nextToken : '');

        set((state) => ({
          ...(endpointChanged ? clearWorkspaceDisplay(state) : {}),
          ...(endpointChanged || !canConnect ? clearWarmWorkspaces() : {}),
          machines,
          activeMachineId: res.activeMachineId,
          machineRuntime: res.runtime,
          daemonInfo: res.daemonInfo,
          daemonUrl: nextUrl,
          authToken: nextToken,
          machineSwitching: false,
          ...(endpointChanged
            ? {
                health: null,
                adapters: [],
                adaptersError: null,
                templates: [...SQUAD_TEMPLATES],
                adapterModels: new Map(),
                _wsNeedsResync: false,
                loadingWorkspaces: canConnect,
                workspaceListError: null,
                loadingSnapshot: false,
                workspaces: [],
                workspaceSummaries: {},
                paneStatusSince: {},
                unseenCompletedPaneIds: [],
                activeWorkspaceId: null,
                webhooks: [],
                webhooksLoading: false,
              }
            : canConnect
              ? {}
              : { health: null, loadingWorkspaces: false }),
        }));

        if (canConnect) {
          wsClient.connect(nextUrl, nextToken);
          await Promise.all([
            loadWorkspaceList(
              endpointChanged || get().workspaces.length === 0 ? 'startup' : 'reconnect',
            ),
            get().fetchHealth(),
            get().fetchAdapters(),
          ]);
        } else {
          wsClient.disconnect();
        }
        if (seq !== machineSwitchSeq) return null;

        if (!options?.silent) {
          const locale = get().locale;
          if (canConnect) {
            get().pushToast({
              title: translate(locale, isUpdate ? 'machines.toast.updated' : 'machines.toast.saved', {
                name: res.machine.name,
              }),
              tone: 'success',
            });
          } else if (res.runtime.status === 'error') {
            const guidance = formatMachineErrorGuidance(
              (k, p) => translate(locale, k, p),
              res.runtime.errorCode,
              res.runtime.errorMessage,
            );
            get().pushToast({
              title: guidance.title,
              description: guidance.detail,
              tone: 'error',
              dedupKey: `machine-error:${res.activeMachineId}`,
            });
          }
        }

        return {
          machine: res.machine,
          runtime: res.runtime,
          connected: canConnect,
          connectionAttempted: true,
        };
      }

      set({
        machines,
        activeMachineId: res.activeMachineId,
        machineRuntime: res.runtime,
      });

      if (
        options?.connect &&
        (res.machine.id !== res.activeMachineId || res.runtime.status !== 'connected')
      ) {
        const selected = await get().selectMachine(res.machine.id, {
          silent: options?.silent ?? true,
        });
        const runtime = selected?.runtime ?? get().machineRuntime;
        const connected = runtime.status === 'connected';
        if (!options?.silent && connected) {
          const locale = get().locale;
          get().pushToast({
            title: translate(locale, 'machines.toast.switched', { name: res.machine.name }),
            tone: 'success',
            dedupKey: `machine-switch:${res.machine.id}`,
          });
        }
        return {
          machine: res.machine,
          runtime,
          connected,
          connectionAttempted: true,
        };
      }

      if (!options?.silent) {
        const locale = get().locale;
        get().pushToast({
          title: translate(locale, isUpdate ? 'machines.toast.updated' : 'machines.toast.saved', {
            name: res.machine.name,
          }),
          tone: 'success',
        });
      }

      return {
        machine: res.machine,
        runtime: res.runtime,
        connected: res.machine.id === res.activeMachineId && res.runtime.status === 'connected',
        connectionAttempted: false,
      };
    } finally {
      if (editingActive && startSeq === machineSwitchSeq) {
        pendingMachineSwitchTargetId = null;
      }
    }
  },

  removeMachine: async (machineId) => {
    const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
    if (!bridge?.removeMachine || machineId === LOCAL_MACHINE_ID) return false;

    const prev = get();
    const removedProfile = prev.machines.find((m) => m.id === machineId);
    const removingActive = prev.activeMachineId === machineId;
    const seq = removingActive ? ++machineSwitchSeq : machineSwitchSeq;
    if (removingActive) {
      ++daemonConnectionAttempt;
      pendingMachineSwitchTargetId = LOCAL_MACHINE_ID;
      set({ machineSwitching: true });
    }

    try {
      const res = await bridge.removeMachine(machineId);
      const machines =
        res.machines && res.machines.length > 0 ? res.machines : [DEFAULT_LOCAL_MACHINE];

      if (removingActive) {
        if (seq !== machineSwitchSeq) {
          set({ machines });
          return false;
        }

        const nextDaemonInfo = res.daemonInfo ?? null;
        const nextUrl = (
          nextDaemonInfo?.daemonUrl ||
          nextDaemonInfo?.url ||
          res.runtime.resolvedUrl ||
          ''
        )
          .trim()
          .replace(/\/+$/, '');
        const nextToken = (nextDaemonInfo?.authToken ?? '').trim();
        const canConnect = Boolean(nextUrl) && res.runtime.status === 'connected';

        pendingModelRequests.clear();
        wsClient.disconnect();
        resetWorkspaceSync();
        apiClient.setConfig(canConnect ? nextUrl : '', canConnect ? nextToken : '');

        set((state) => ({
          ...clearWorkspaceDisplay(state),
          ...clearWarmWorkspaces(),
          machines,
          activeMachineId: res.activeMachineId,
          machineRuntime: res.runtime,
          daemonInfo: nextDaemonInfo,
          daemonUrl: nextUrl,
          authToken: nextToken,
          machineSwitching: false,
          health: null,
          adapters: [],
          adaptersError: null,
          templates: [...SQUAD_TEMPLATES],
          adapterModels: new Map(),
          _wsNeedsResync: false,
          loadingWorkspaces: canConnect,
          workspaceListError: null,
          loadingSnapshot: false,
          workspaces: [],
          workspaceSummaries: {},
          paneStatusSince: {},
          unseenCompletedPaneIds: [],
          activeWorkspaceId: null,
          webhooks: [],
          webhooksLoading: false,
        }));

        if (seq === machineSwitchSeq) {
          pendingMachineSwitchTargetId = null;
        }

        if (canConnect) {
          wsClient.connect(nextUrl, nextToken);
          await Promise.all([get().fetchWorkspaces(), get().fetchHealth(), get().fetchAdapters()]);
        } else {
          wsClient.disconnect();
        }
      } else {
        // Removing an inactive machine: never clobber concurrent machine switches or runtime state.
        if (seq !== machineSwitchSeq || pendingMachineSwitchTargetId !== null) {
          set({ machines });
        } else {
          set({
            machines,
            activeMachineId: res.activeMachineId,
            machineRuntime: res.runtime,
          });
        }
      }

      if (machineId && machineId !== LOCAL_MACHINE_ID) {
        saveWorkspaceOrder(`machine:${machineId}`, []);
      }

      const locale = get().locale;
      get().pushToast({
        title: translate(locale, 'machines.toast.removed', {
          name: removedProfile?.name ?? machineId,
        }),
        tone: 'info',
      });
      return true;
    } catch (err) {
      if (removingActive && seq === machineSwitchSeq) {
        set({ machineSwitching: false });
      }
      get().pushToast({
        title: translate(get().locale, 'machines.error.unknown'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      return false;
    } finally {
      if (removingActive && seq === machineSwitchSeq) {
        pendingMachineSwitchTargetId = null;
      }
    }
  },

  reconnectMachine: async (options) => {
    const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
    if (!bridge?.reconnectMachine) return null;

    const activeId = get().activeMachineId;
    const prevEnvOverride = get().machineRuntime.envOverride;
    const seq = ++machineSwitchSeq;
    ++daemonConnectionAttempt;
    pendingMachineSwitchTargetId = activeId;
    set({
      machineSwitching: true,
      machineRuntime: {
        machineId: activeId,
        status: 'connecting',
        reconnectAttempt: 0,
        ...(prevEnvOverride ? { envOverride: true } : {}),
      },
    });

    try {
      const res = await bridge.reconnectMachine();
      if (seq !== machineSwitchSeq) return null;

      const nextDaemonInfo = res.daemonInfo ?? null;
      const nextUrl = (
        nextDaemonInfo?.daemonUrl ||
        nextDaemonInfo?.url ||
        res.runtime.resolvedUrl ||
        ''
      )
        .trim()
        .replace(/\/+$/, '');
      const nextToken = (nextDaemonInfo?.authToken ?? '').trim();
      const canConnect = Boolean(nextUrl) && res.runtime.status === 'connected';
      const current = get();
      const endpointChanged = nextUrl !== current.daemonUrl || nextToken !== current.authToken;

      if (endpointChanged || !canConnect) {
        pendingModelRequests.clear();
        wsClient.disconnect();
        resetWorkspaceSync();
      }

      apiClient.setConfig(canConnect ? nextUrl : '', canConnect ? nextToken : '');
      set({
        activeMachineId: res.activeMachineId,
        machineRuntime: res.runtime,
        daemonInfo: nextDaemonInfo,
        daemonUrl: nextUrl,
        authToken: nextToken,
        machineSwitching: false,
        ...(endpointChanged || !canConnect ? clearWarmWorkspaces() : {}),
        ...(canConnect ? {} : { health: null, loadingWorkspaces: false }),
      });

      // Release IPC switch lock before awaiting HTTP refreshes so subsequent SSH port-change pushes recover cleanly.
      if (seq === machineSwitchSeq) {
        pendingMachineSwitchTargetId = null;
      }

      if (canConnect) {
        wsClient.connect(nextUrl, nextToken);
        await Promise.all([
          loadWorkspaceList(get().workspaces.length === 0 ? 'startup' : 'reconnect'),
          get().fetchHealth(),
          get().fetchAdapters(),
        ]);
        if (seq !== machineSwitchSeq) return null;

        if (!options?.silent) {
          const state = get();
          const target = resolveEffectiveActiveMachine({
            machines: state.machines,
            activeMachineId: res.activeMachineId,
            daemonInfo: state.daemonInfo,
            daemonUrl: state.daemonUrl,
            isDesktop: true,
            machineRuntime: res.runtime,
          });
          const displayName = getMachineDisplayName(
            target,
            (k, p) => translate(state.locale, k, p),
            true,
          );
          state.pushToast({
            title: translate(state.locale, 'machines.toast.reconnected', { name: displayName }),
            tone: 'success',
            dedupKey: `machine-reconnect:${res.activeMachineId}`,
          });
        }
      } else {
        wsClient.disconnect();
        if (!options?.silent && res.runtime.status === 'error') {
          const locale = get().locale;
          const guidance = formatMachineErrorGuidance(
            (k, p) => translate(locale, k, p),
            res.runtime.errorCode,
            res.runtime.errorMessage,
          );
          get().pushToast({
            title: guidance.title,
            description: guidance.detail,
            tone: 'error',
            dedupKey: `machine-error:${res.activeMachineId}`,
          });
        }
      }

      return res;
    } catch (err) {
      if (seq !== machineSwitchSeq) return null;
      const errorMessage = getErrorMessage(err);
      set({
        machineSwitching: false,
        machineRuntime: {
          machineId: activeId,
          status: 'error',
          errorCode: 'unknown',
          errorMessage,
          reconnectAttempt: 0,
        },
      });
      if (!options?.silent) {
        get().pushToast({
          title: translate(get().locale, 'machines.error.unknown'),
          description: errorMessage,
          tone: 'error',
        });
      }
      return null;
    } finally {
      if (seq === machineSwitchSeq) {
        pendingMachineSwitchTargetId = null;
      }
    }
  },

  handleMachineStateChange: (event) => {
    if (!event || !event.activeMachineId || !event.runtime) return;

    // Ignore stale pushes from an old machine while switching to another machine.
    if (
      pendingMachineSwitchTargetId !== null &&
      event.activeMachineId !== pendingMachineSwitchTargetId
    ) {
      return;
    }

    // While selectMachine/reconnectMachine/saveMachine is awaiting IPC completion for this target,
    // reflect live runtime/daemonInfo updates without firing duplicate fetches.
    if (pendingMachineSwitchTargetId === event.activeMachineId) {
      set({
        machineRuntime: event.runtime,
        ...(event.daemonInfo ? { daemonInfo: event.daemonInfo } : {}),
      });
      return;
    }

    const prev = get();
    const machineChanged = prev.activeMachineId !== event.activeMachineId;
    const nextDaemonInfo = event.daemonInfo ?? (machineChanged ? null : prev.daemonInfo);
    const nextUrl = (
      nextDaemonInfo?.daemonUrl ||
      nextDaemonInfo?.url ||
      event.runtime.resolvedUrl ||
      ''
    )
      .trim()
      .replace(/\/+$/, '');
    const nextToken = (nextDaemonInfo?.authToken ?? '').trim();
    const endpointChanged = nextUrl !== prev.daemonUrl || nextToken !== prev.authToken;
    const statusChanged = event.runtime.status !== prev.machineRuntime.status;
    const canConnect = Boolean(nextUrl) && event.runtime.status === 'connected';

    // Advance sequence whenever authoritative state moves so a slow cold-start syncMachines
    // cannot overwrite an already-delivered SSH/machine push.
    if (machineChanged || endpointChanged || statusChanged) {
      ++machineSwitchSeq;
    }

    if (machineChanged) {
      pendingModelRequests.clear();
      wsClient.disconnect();
      resetWorkspaceSync();
      apiClient.setConfig(canConnect ? nextUrl : '', canConnect ? nextToken : '');
      set((state) => ({
        ...clearWorkspaceDisplay(state),
        ...clearWarmWorkspaces(),
        activeMachineId: event.activeMachineId,
        machineRuntime: event.runtime,
        daemonInfo: nextDaemonInfo,
        daemonUrl: nextUrl,
        authToken: nextToken,
        machineSwitching: false,
        health: null,
        adapters: [],
        adaptersError: null,
        templates: [...SQUAD_TEMPLATES],
        adapterModels: new Map(),
        _wsNeedsResync: false,
        loadingWorkspaces: canConnect,
        workspaceListError: null,
        loadingSnapshot: false,
        workspaces: [],
        workspaceSummaries: {},
        paneStatusSince: {},
        unseenCompletedPaneIds: [],
        activeWorkspaceId: null,
        webhooks: [],
        webhooksLoading: false,
      }));
      if (canConnect) {
        wsClient.connect(nextUrl, nextToken);
        void Promise.all([get().fetchWorkspaces(), get().fetchHealth(), get().fetchAdapters()]);
      }
      return;
    }

    // Same machine (e.g., SSH tunnel auto-reconnect after sleep onto a new local ephemeral port)
    if (endpointChanged) {
      pendingModelRequests.clear();
      wsClient.disconnect();
      resetWorkspaceSync();
    }

    set({
      machineRuntime: event.runtime,
      daemonInfo: nextDaemonInfo,
      daemonUrl: nextUrl,
      authToken: nextToken,
      ...(endpointChanged || !canConnect ? clearWarmWorkspaces() : {}),
      ...(canConnect ? {} : { health: null, loadingWorkspaces: false }),
    });

    if (canConnect) {
      apiClient.setConfig(nextUrl, nextToken);
      if (endpointChanged || prev.wsStatus !== 'connected') {
        wsClient.connect(nextUrl, nextToken);
      }
      if (endpointChanged || prev.machineRuntime.status !== 'connected') {
        const syncMode = prev.workspaces.length === 0 ? 'startup' : 'reconnect';
        void Promise.all([
          loadWorkspaceList(syncMode),
          get().fetchHealth(),
          get().fetchAdapters(),
        ]);
      }
    } else {
      apiClient.setConfig('', '');
      wsClient.disconnect();
    }
  },

  setWsStatus: (wsStatus) => {
    const prevStatus = get().wsStatus;
    const prevNeedsResync = get()._wsNeedsResync;

    if (wsStatus === 'reconnecting') {
      set({ wsStatus, _wsNeedsResync: true });
      const { webAuthSession } = get();
      if (
        prevStatus !== 'reconnecting' &&
        webAuthSession?.webUiEnabled &&
        webAuthSession.authRequired &&
        webAuthSession.authenticated &&
        !sessionExpiryHandling
      ) {
        void get().fetchAuthSession();
      }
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
      prevStatus !== 'connected' &&
      (prevStatus === 'reconnecting' ||
        prevStatus === 'disconnected' ||
        prevNeedsResync);

    set({ wsStatus, _wsNeedsResync: false });

    if (shouldRefresh) void loadWorkspaceList('reconnect');
  },

  fetchAuthSession: async () => {
    const state = get();
    if (!state.daemonUrl.trim() || isDesktopMachineDisconnected(state)) {
      set({ webAuthSession: null });
      return null;
    }
    const targetSeq = workspaceTargetSeq;
    try {
      const prevSession = get().webAuthSession;
      const session = await apiClient.getAuthSession();
      if (targetSeq !== workspaceTargetSeq) return null;
      if (session.authenticated) {
        sessionExpiryHandling = false;
      }
      set({ webAuthSession: session });
      if (
        prevSession?.webUiEnabled &&
        prevSession.authRequired &&
        prevSession.authenticated &&
        session.authRequired &&
        !session.authenticated
      ) {
        get().handleSessionExpired();
      }
      return session;
    } catch {
      return null;
    }
  },

  handleSessionExpired: (options) => {
    if (sessionExpiryHandling) return false;
    if (typeof window !== 'undefined' && window.twentyFourHours) {
      return false;
    }
    const state = get();
    const hostedOrigin =
      typeof window !== 'undefined' && isHostedWebOrigin(window.location);
    const isHostedAuthSession =
      Boolean(state.webAuthSession?.webUiEnabled && state.webAuthSession.authRequired) ||
      (hostedOrigin && state.webAuthSession === null && !state.authToken.trim());
    if (!isHostedAuthSession) {
      return false;
    }
    sessionExpiryHandling = true;
    wsClient.disconnect();
    set((prev) => ({
      webAuthSession: prev.webAuthSession
        ? { ...prev.webAuthSession, authenticated: false }
        : { authRequired: true, authenticated: false, webUiEnabled: true },
    }));
    const shouldReload = options?.reload ?? true;
    if (shouldReload && hostedOrigin) {
      try {
        window.location.reload();
      } catch {
        // ignore in non-browser test environments
      }
    }
    return true;
  },

  logoutWebSession: async (options) => {
    sessionExpiryHandling = true;
    wsClient.disconnect();
    try {
      await apiClient.logout();
    } catch {
      // ignore logout transport failure so local state still clears
    }
    set((state) => ({
      webAuthSession: state.webAuthSession
        ? { ...state.webAuthSession, authenticated: false }
        : null,
    }));
    const shouldReload = options?.reload ?? true;
    if (
      shouldReload &&
      typeof window !== 'undefined' &&
      !window.twentyFourHours &&
      isHostedWebOrigin(window.location)
    ) {
      try {
        window.location.reload();
      } catch {
        // ignore in non-browser test environments
      }
    }
  },

  fetchHealth: async () => {
    const state = get();
    if (!state.daemonUrl.trim() || isDesktopMachineDisconnected(state)) {
      set({ health: null });
      return null;
    }
    const targetSeq = workspaceTargetSeq;
    try {
      const health = await apiClient.getHealth();
      if (targetSeq !== workspaceTargetSeq) return null;
      set({ health });
      return health;
    } catch {
      if (targetSeq === workspaceTargetSeq) set({ health: null });
      return null;
    }
  },

  fetchAdapters: async (refresh = false) => {
    const state = get();
    if (!state.daemonUrl.trim() || isDesktopMachineDisconnected(state)) {
      set({ adapters: [], adaptersLoading: false, adaptersError: null });
      return;
    }
    const targetSeq = workspaceTargetSeq;
    set({ adaptersLoading: true });
    try {
      const { adapters, templates } = await apiClient.getAdapters(refresh);
      if (targetSeq !== workspaceTargetSeq) return;
      set({
        adapters,
        adaptersError: null,
        templates: templates.length > 0 ? templates : [...SQUAD_TEMPLATES],
        adaptersLoading: false,
      });
      if (refresh) {
        const count = adapters.filter((a) => a.detected).length;
        const locale = get().locale;
        get().pushToast({
          title: translate(locale, 'toast.adapters.scanComplete'),
          description: translate(locale, 'toast.adapters.scanCompleteDesc', {
            count,
            total: adapters.length,
          }),
          tone: 'info',
        });
      }
    } catch (err) {
      if (targetSeq !== workspaceTargetSeq) return;
      set({ adaptersLoading: false, adaptersError: getErrorMessage(err) });
      if (refresh) {
        get().pushToast({
          title: translate(get().locale, 'toast.adapters.scanFailed'),
          description: getErrorMessage(err),
          tone: 'error',
        });
      }
    }
  },

  fetchAdapterModels: (adapterId, refresh = false) => {
    if (!adapterId || adapterId === 'shell') return Promise.resolve();
    const pending = pendingModelRequests.get(adapterId);
    if (pending) return pending;
    const previous = get().adapterModels.get(adapterId);
    if (!refresh && (previous?.expiresAt ?? 0) > Date.now()) return Promise.resolve();

    const update = (entry: AdapterModelsState) =>
      set((state) => ({ adapterModels: new Map(state.adapterModels).set(adapterId, entry) }));
    const request = apiClient.getAdapterModels(adapterId, refresh).then(
      (result): AdapterModelsState => ({
        result,
        loading: false,
        expiresAt: Math.min(Date.now(), Date.parse(result.checkedAt)) + ADAPTER_MODELS_TTL_MS,
      }),
      (err): AdapterModelsState => ({ result: previous?.result, loading: false, error: getErrorMessage(err) }),
    ).then((entry) => {
      // A daemon or credential switch invalidates even an outstanding request for the same adapter.
      if (pendingModelRequests.get(adapterId) !== request) return;
      pendingModelRequests.delete(adapterId);
      update(entry);
    });
    pendingModelRequests.set(adapterId, request);
    update({ ...previous, loading: true, error: undefined });
    return request;
  },

  fetchWorkspaces: () => loadWorkspaceList('startup'),

  refreshWorkspaceSummaries: () => loadWorkspaceList(),

  selectWorkspace: async (workspaceId, options) => {
    const current = get();
    if (
      !options?.skipDraftGuard &&
      workspaceId !== current.activeWorkspaceId &&
      current.activeView === 'settings' &&
      current.settingsGuardrailsDirty
    ) {
      set({
        pendingSettingsNavigation: () => {
          void get().selectWorkspace(workspaceId, { skipDraftGuard: true });
        },
      });
      return;
    }
    const sel = beginWorkspaceSelection();
    const reqSeq = ++snapshotRequestSeq;
    setWorkspaceTarget(workspaceId);
    if (!workspaceId) {
      set(clearWorkspaceView);
      return;
    }

    // Keep the displayed workspace's navigation until a complete snapshot replaces it.
    set({ activeWorkspaceId: workspaceId, loadingSnapshot: true });

    const version = workspaceSnapshotVersion(get(), workspaceId);
    try {
      const snap = await apiClient.getWorkspaceSnapshot(workspaceId);
      if (sel === selectionSeq && version.listed && !get().workspaces.some((workspace) => workspace.id === workspaceId)) {
        await removeWorkspace(workspaceId);
        return;
      }
      set((state) => applyWorkspaceSnapshot(state, workspaceId, sel, reqSeq, snap, version));
    } catch (err) {
      const state = get();
      if (sel !== selectionSeq || committedSeqForSelection !== 0 || state.activeWorkspaceId !== workspaceId) return;
      const displayed = state.workspaces.find((workspace) => workspace.id === state.activeWorkspace?.id);
      const fallbackId = displayed?.id ?? state.workspaces.find((workspace) => workspace.id !== workspaceId)?.id ?? null;
      const rolledBack = fallbackId !== workspaceId;
      const settledSel = rolledBack ? beginWorkspaceSelection() : sel;
      if (rolledBack) setWorkspaceTarget(fallbackId);
      set({
        ...(displayed ? workspacePaneSelection(state, state.activeWorkspace, false) : clearWorkspaceView(state)),
        activeWorkspaceId: fallbackId,
        loadingSnapshot: Boolean(fallbackId && !displayed),
        ...(rolledBack ? savedCompanionDrawer(fallbackId) : {
          changesDrawerOpen: state.changesDrawerOpen,
          companionDrawerTab: state.companionDrawerTab,
        }),
      });
      // A subscriber can start another selection while the failure is being published.
      if (settledSel !== selectionSeq) return;
      if (rolledBack && fallbackId) {
        void get().refreshActiveWorkspace().then(() => {
          if (!displayed && settledSel === selectionSeq && get().loadingSnapshot) void get().selectWorkspace(null, { skipDraftGuard: true });
        });
      }
      get().pushToast({
        title: translate(get().locale, 'toast.workspace.loadFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
    } finally {
      settleSelectionWaiters(sel);
    }
  },

  refreshActiveWorkspace: async () => {
    const wid = get().activeWorkspaceId;
    const sel = selectionSeq;
    const reqSeq = ++snapshotRequestSeq;
    if (!wid) return;
    const version = workspaceSnapshotVersion(get(), wid);
    try {
      const snap = await apiClient.getWorkspaceSnapshot(wid);
      set((state) => applyWorkspaceSnapshot(state, wid, sel, reqSeq, snap, version));
    } catch {
      // A failed background request leaves any in-flight selection responsible for loading.
    }
  },

  handleWsEvent: (event) => {
    if (!('workspaceId' in event) || event.type === 'pty:data') return;
    if (event.type === 'workspace:updated') {
      const { workspaceId, action, workspace } = event;
      if (action === 'deleted') {
        recordWorkspaceDeletion(workspaceId);
        void removeWorkspace(workspaceId);
        return;
      }
      const seq = ++workspaceEventSeq;
      if (action === 'created') workspaceDeletedSeq.delete(workspaceId);
      if (workspaceDeletedSeq.has(workspaceId)) return;
      if (workspace) {
        const state = get();
        const current = state.workspaces.find((item) => item.id === workspaceId);
        const chosen = chooseWorkspaceConfig(current, workspace, seq);
        if (chosen !== current) {
          workspaceMutationSeq.set(workspaceId, seq);
          set(applyWorkspaceConfig(state, chosen));
        }
        if (action === 'created') void selectWorkspaceIfEmpty(workspaceId);
      } else {
        workspaceMutationSeq.set(workspaceId, seq);
        void get().refreshWorkspaceSummaries().then(() => {
          if (action === 'created') void selectWorkspaceIfEmpty(workspaceId);
        });
      }
      return;
    }
    const { activeWorkspaceId, activeWorkspace, loadingSnapshot } = get();
    const switching = loadingSnapshot && activeWorkspace?.id !== activeWorkspaceId;
    const isForDisplay = switching
      ? event.workspaceId === activeWorkspace?.id
      : Boolean(activeWorkspaceId) && event.workspaceId === activeWorkspaceId;

    switch (event.type) {
      case 'pty:status': {
        const seq = ++workspaceEventSeq;
        if (workspaceDeletedSeq.has(event.workspaceId)) return;
        // A status can precede the first list response for its workspace.
        paneStatusMutationSeq.set(event.paneId, seq);
        const receivingState = get();
        const affectsDisplay = isForDisplay && isDisplayedWorkspace(receivingState, event.workspaceId);
        const prevActivePane = affectsDisplay
          ? receivingState.panes.find((p) => p.paneId === event.paneId)
          : undefined;
        const prevSummaryPane = receivingState.workspaceSummaries[event.workspaceId]?.panes?.find((p) => p.paneId === event.paneId);
        const prevStatus = prevActivePane?.status ?? prevSummaryPane?.status;
        const now = Date.now();

        set((state) => {
          const existingSummary = state.workspaceSummaries[event.workspaceId];
          if (!existingSummary) syntheticTaskSummaryWorkspaces.add(event.workspaceId);
          const prevSummaryPanes = existingSummary?.panes ?? [];
          const nextSummaryPanes = prevSummaryPanes.some((p) => p.paneId === event.paneId)
            ? prevSummaryPanes.map((p) => (p.paneId === event.paneId ? event.state : p))
            : [...prevSummaryPanes, event.state];

          const nextSummaries: Record<string, RendererWorkspaceSummary> = {
            ...state.workspaceSummaries,
            [event.workspaceId]: {
              runningPaneCount: nextSummaryPanes.filter((p) => p.status !== 'exited').length,
              openTaskCount: existingSummary?.openTaskCount ?? 0,
              enabledPatrolCount: existingSummary?.enabledPatrolCount ?? 0,
              ...(existingSummary?.readyTaskCount !== undefined
                ? { readyTaskCount: existingSummary.readyTaskCount }
                : {}),
              ...(existingSummary?.unackedAlertCount !== undefined
                ? { unackedAlertCount: existingSummary.unackedAlertCount }
                : {}),
              ...(existingSummary?.alerts !== undefined
                ? { alerts: existingSummary.alerts }
                : {}),
              ...(existingSummary?.tasks !== undefined
                ? { tasks: existingSummary.tasks }
                : {}),
              panes: nextSummaryPanes,
            },
          };

          const statusChanged =
            prevStatus !== event.state.status || state.paneStatusSince[event.paneId] === undefined;
          const nextSince = statusChanged
            ? { ...state.paneStatusSince, [event.paneId]: now }
            : state.paneStatusSince;

          if (!affectsDisplay) {
            const warmWorkspaceSnapshots = patchWarmWorkspaceSnapshot(
              state.warmWorkspaceSnapshots,
              event.workspaceId,
              (entry) => {
                const exists = entry.panes.some((p) => p.paneId === event.paneId);
                const warmPanes = exists
                  ? entry.panes.map((p) => (p.paneId === event.paneId ? event.state : p))
                  : [...entry.panes, event.state];
                let warmUnseen = entry.unseenCompletedPaneIds;
                const nextStatus = event.state.status;
                if (prevStatus === 'working' && (nextStatus === 'done' || nextStatus === 'idle')) {
                  if (!warmUnseen.includes(event.paneId)) {
                    warmUnseen = [...warmUnseen, event.paneId];
                  }
                } else if (nextStatus !== 'done' && nextStatus !== 'idle') {
                  warmUnseen = withoutPaneIds(warmUnseen, [event.paneId]);
                }
                return {
                  ...entry,
                  panes: warmPanes,
                  unseenCompletedPaneIds: warmUnseen,
                };
              },
            );
            return {
              workspaceSummaries: nextSummaries,
              warmWorkspaceSnapshots,
              paneStatusSince: nextSince,
            };
          }

          const exists = state.panes.some((p) => p.paneId === event.paneId);
          const panes = exists
            ? state.panes.map((p) => (p.paneId === event.paneId ? event.state : p))
            : [...state.panes, event.state];
          if (prevActivePane?.activeTaskId !== event.state.activeTaskId) {
            nextSummaries[event.workspaceId] = {
              ...nextSummaries[event.workspaceId],
              tasks: toWorkspaceTaskSummaries(state.tasks, panes),
            };
          }

          let nextUnseen = state.unseenCompletedPaneIds;
          const nextStatus = event.state.status;
          if (
            prevStatus === 'working' &&
            (nextStatus === 'done' || nextStatus === 'idle')
          ) {
            const viewingPane =
              state.activeView === 'panes' &&
              (state.focusedPaneId === event.paneId || state.splitComparePaneId === event.paneId);
            if (!viewingPane && !nextUnseen.includes(event.paneId)) {
              nextUnseen = [...nextUnseen, event.paneId];
            }
          } else if (nextStatus !== 'done' && nextStatus !== 'idle') {
            nextUnseen = withoutPaneIds(nextUnseen, [event.paneId]);
          }

          return {
            panes,
            workspaceSummaries: nextSummaries,
            paneStatusSince: nextSince,
            unseenCompletedPaneIds: nextUnseen,
          };
        });

        if (
          !affectsDisplay &&
          event.state.activeTaskId &&
          prevSummaryPane?.activeTaskId !== event.state.activeTaskId &&
          receivingState.workspaceSummaries[event.workspaceId]?.tasks !== undefined &&
          !receivingState.workspaceSummaries[event.workspaceId]!.tasks!.some(
            (item) => item.id === event.state.activeTaskId,
          )
        ) {
          void get().refreshWorkspaceSummaries();
        }

        if (event.state.status === 'waiting_input' && prevStatus !== 'waiting_input') {
          const locale = get().locale;
          emitDesktopNotification(
            translate(locale, 'notif.paneWaitingInputTitle', { name: event.state.name }),
            event.state.statusDetail || translate(locale, 'notif.paneWaitingInputFallbackBody'),
            {
              workspaceId: event.workspaceId,
              paneId: event.paneId,
              view: 'panes',
            },
            `waiting_input:${event.paneId}`,
            (target) => get().handleNotificationTarget(target),
          );
        } else if (event.state.status === 'blocked' && prevStatus !== 'blocked') {
          const locale = get().locale;
          emitDesktopNotification(
            translate(locale, 'notif.paneBlockedTitle', { name: event.state.name }),
            event.state.statusDetail || translate(locale, 'notif.paneBlockedFallbackBody'),
            {
              workspaceId: event.workspaceId,
              paneId: event.paneId,
              view: 'panes',
            },
            `blocked:${event.paneId}`,
            (target) => get().handleNotificationTarget(target),
          );
        }
        break;
      }

      case 'board:updated': {
        if (workspaceDeletedSeq.has(event.workspaceId)) return;
        if (!isForDisplay) {
          const refreshingSwitchingTarget = switching && event.workspaceId === activeWorkspaceId;
          if (refreshingSwitchingTarget) {
            void get().refreshActiveWorkspace();
          }
          const hasTaskBaseline =
            get().workspaceSummaries[event.workspaceId] !== undefined &&
            !syntheticTaskSummaryWorkspaces.has(event.workspaceId);
          if (event.reason === 'task_deleted' && event.taskId) {
            const taskMap = trackedWorkspaceTasks.get(event.workspaceId);
            const prev = taskMap?.get(event.taskId);
            if (prev) taskMap?.delete(event.taskId);
            const deleteSeq = ++workspaceEventSeq;
            workspaceTaskSummaryMutationSeq.set(event.workspaceId, deleteSeq);
            if (prev?.synced && hasTaskBaseline) {
              workspaceTaskMutationSeq.set(event.workspaceId, deleteSeq);
              set((state) => {
                const existing = state.workspaceSummaries[event.workspaceId];
                const nextOpen = Math.max(0, (existing?.openTaskCount ?? 0) - (prev.open ? 1 : 0));
                const nextReady = Math.min(
                  nextOpen,
                  Math.max(0, (existing?.readyTaskCount ?? 0) - (prev.ready ? 1 : 0)),
                );
                const nextSummaryTasks = removeWorkspaceSummaryTask(existing?.tasks, event.taskId!);
                return {
                  workspaceSummaries: {
                    ...state.workspaceSummaries,
                    [event.workspaceId]: {
                      ...existing,
                      runningPaneCount: existing?.runningPaneCount ?? 0,
                      enabledPatrolCount: existing?.enabledPatrolCount ?? 0,
                      openTaskCount: nextOpen,
                      readyTaskCount: nextReady,
                      ...(nextSummaryTasks === undefined ? {} : { tasks: nextSummaryTasks }),
                    },
                  },
                  warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
                    state.warmWorkspaceSnapshots,
                    event.workspaceId,
                    (entry) => ({
                      ...entry,
                      tasks: entry.tasks.filter((t) => t.id !== event.taskId),
                    }),
                  ),
                };
              });
            } else {
              set((state) => {
                const existing = state.workspaceSummaries[event.workspaceId];
                const warmWorkspaceSnapshots = patchWarmWorkspaceSnapshot(
                  state.warmWorkspaceSnapshots,
                  event.workspaceId,
                  (entry) => ({
                    ...entry,
                    tasks: entry.tasks.filter((t) => t.id !== event.taskId),
                  }),
                );
                if (!existing?.tasks && warmWorkspaceSnapshots === state.warmWorkspaceSnapshots) return state;
                return {
                  ...(existing?.tasks
                    ? {
                        workspaceSummaries: {
                          ...state.workspaceSummaries,
                          [event.workspaceId]: {
                            ...existing,
                            tasks: removeWorkspaceSummaryTask(existing.tasks, event.taskId!),
                          },
                        },
                      }
                    : {}),
                  warmWorkspaceSnapshots,
                };
              });
              if (!refreshingSwitchingTarget) {
                void get().refreshWorkspaceSummaries();
              }
            }
          } else if (event.task) {
            const updated = event.task;
            let taskMap = trackedWorkspaceTasks.get(event.workspaceId);
            if (!taskMap) {
              taskMap = new Map();
              trackedWorkspaceTasks.set(event.workspaceId, taskMap);
            }
            const prev = taskMap.get(updated.id);
            const wasReady = prev ? prev.ready : false;
            const flagSeq = ++workspaceEventSeq;
            const canApplyIncremental =
              hasTaskBaseline && (Boolean(prev?.synced) || event.reason === 'task_created');
            const nextFlags = toTrackedTaskFlags(updated, flagSeq, canApplyIncremental);
            taskMap.set(updated.id, nextFlags);
            workspaceTaskSummaryMutationSeq.set(event.workspaceId, flagSeq);

            if (canApplyIncremental) {
              workspaceTaskMutationSeq.set(event.workspaceId, flagSeq);
              set((state) => {
                const existing = state.workspaceSummaries[event.workspaceId];
                const prevOpen = existing?.openTaskCount ?? 0;
                const prevReady = existing?.readyTaskCount ?? 0;
                const openDelta = prev?.synced
                  ? (nextFlags.open ? 1 : 0) - (prev.open ? 1 : 0)
                  : nextFlags.open ? 1 : 0;
                const readyDelta = prev?.synced
                  ? (nextFlags.ready ? 1 : 0) - (prev.ready ? 1 : 0)
                  : nextFlags.ready ? 1 : 0;
                const nextOpen = Math.max(0, prevOpen + openDelta);
                const nextReady = Math.min(nextOpen, Math.max(0, prevReady + readyDelta));

                return {
                  workspaceSummaries: {
                    ...state.workspaceSummaries,
                    [event.workspaceId]: {
                      ...existing,
                      runningPaneCount: existing?.runningPaneCount ?? 0,
                      enabledPatrolCount: existing?.enabledPatrolCount ?? 0,
                      openTaskCount: nextOpen,
                      readyTaskCount: nextReady,
                      tasks: upsertWorkspaceSummaryTask(existing?.tasks, updated, existing?.panes),
                    },
                  },
                  warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
                    state.warmWorkspaceSnapshots,
                    event.workspaceId,
                    (entry) => {
                      const exists = entry.tasks.some((t) => t.id === updated.id);
                      return {
                        ...entry,
                        tasks: exists
                          ? entry.tasks.map((t) => (t.id === updated.id ? updated : t))
                          : [updated, ...entry.tasks],
                      };
                    },
                  ),
                };
              });
            } else {
              set((state) => {
                const existing = state.workspaceSummaries[event.workspaceId];
                if (!existing) syntheticTaskSummaryWorkspaces.add(event.workspaceId);
                return {
                  workspaceSummaries: {
                    ...state.workspaceSummaries,
                    [event.workspaceId]: {
                      ...existing,
                      runningPaneCount: existing?.runningPaneCount ?? 0,
                      openTaskCount: existing?.openTaskCount ?? 0,
                      enabledPatrolCount: existing?.enabledPatrolCount ?? 0,
                      tasks: upsertWorkspaceSummaryTask(existing?.tasks, updated, existing?.panes),
                    },
                  },
                  warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
                    state.warmWorkspaceSnapshots,
                    event.workspaceId,
                    (entry) => {
                      const exists = entry.tasks.some((t) => t.id === updated.id);
                      return {
                        ...entry,
                        tasks: exists
                          ? entry.tasks.map((t) => (t.id === updated.id ? updated : t))
                          : [updated, ...entry.tasks],
                      };
                    },
                  ),
                };
              });
              if (!refreshingSwitchingTarget) {
                // Prior state unknown/unsynced or baseline not loaded yet: avoid fabricating counts
                // or raising workspaceTaskMutationSeq, and sync authoritative counts from the server.
                void get().refreshWorkspaceSummaries();
              }
            }

            if (nextFlags.ready && !wasReady) {
              const locale = get().locale;
              const prefix = typeof updated.seq === 'number' ? `#${updated.seq} ` : '';
              emitDesktopNotification(
                translate(locale, 'notif.readyToMergeTitle', {
                  task: `${prefix}${updated.title}`,
                }),
                updated.conclusion || translate(locale, 'notif.readyToMergeFallbackBody'),
                {
                  workspaceId: event.workspaceId,
                  taskId: updated.id,
                  view: 'board',
                },
                `merge_ready:${updated.id}`,
                (target) => get().handleNotificationTarget(target),
              );
            }
          }
          break;
        }

        if (event.reason === 'task_deleted' && event.taskId) {
          trackedWorkspaceTasks.get(event.workspaceId)?.delete(event.taskId);
          const deleteSeq = ++workspaceEventSeq;
          workspaceTaskMutationSeq.set(event.workspaceId, deleteSeq);
          workspaceTaskSummaryMutationSeq.set(event.workspaceId, deleteSeq);
          set((state) => {
            const nextTasks = state.tasks.filter((t) => t.id !== event.taskId);
            const existing = state.workspaceSummaries[event.workspaceId];
            return {
              tasks: nextTasks,
              selectedTaskId:
                state.selectedTaskId === event.taskId ? null : state.selectedTaskId,
              ...(existing
                ? {
                    workspaceSummaries: {
                      ...state.workspaceSummaries,
                      [event.workspaceId]: {
                        ...existing,
                        openTaskCount: nextTasks.filter((t) => !t.archived && t.status !== 'done').length,
                        readyTaskCount: nextTasks.filter((t) => !t.archived && t.status === 'ready').length,
                        tasks: toWorkspaceTaskSummaries(nextTasks, state.panes),
                      },
                    },
                  }
                : {}),
            };
          });
        } else if (event.task) {
          const updated = event.task;
          const prevTask = get().tasks.find((t) => t.id === updated.id);
          let taskMap = trackedWorkspaceTasks.get(event.workspaceId);
          if (!taskMap) {
            taskMap = new Map();
            trackedWorkspaceTasks.set(event.workspaceId, taskMap);
          }
          const flagSeq = ++workspaceEventSeq;
          taskMap.set(updated.id, toTrackedTaskFlags(updated, flagSeq));
          workspaceTaskMutationSeq.set(event.workspaceId, flagSeq);
          workspaceTaskSummaryMutationSeq.set(event.workspaceId, flagSeq);
          set((state) => {
            const exists = state.tasks.some((t) => t.id === updated.id);
            const nextTasks = exists
              ? state.tasks.map((t) => (t.id === updated.id ? updated : t))
              : [updated, ...state.tasks];
            const existing = state.workspaceSummaries[event.workspaceId];
            return {
              tasks: nextTasks,
              ...(existing
                ? {
                    workspaceSummaries: {
                      ...state.workspaceSummaries,
                      [event.workspaceId]: {
                        ...existing,
                        openTaskCount: nextTasks.filter((t) => !t.archived && t.status !== 'done').length,
                        readyTaskCount: nextTasks.filter((t) => !t.archived && t.status === 'ready').length,
                        tasks: toWorkspaceTaskSummaries(nextTasks, state.panes),
                      },
                    },
                  }
                : {}),
            };
          });
          if (
            updated.status === 'ready' &&
            !updated.archived &&
            !(prevTask?.status === 'ready' && !prevTask.archived)
          ) {
            const locale = get().locale;
            const prefix = typeof updated.seq === 'number' ? `#${updated.seq} ` : '';
            emitDesktopNotification(
              translate(locale, 'notif.readyToMergeTitle', {
                task: `${prefix}${updated.title}`,
              }),
              updated.conclusion || translate(locale, 'notif.readyToMergeFallbackBody'),
              {
                workspaceId: event.workspaceId,
                taskId: updated.id,
                view: 'board',
              },
              `merge_ready:${updated.id}`,
              (target) => get().handleNotificationTarget(target),
            );
          }
        } else if (!switching) {
          void get().refreshActiveWorkspace();
        }
        break;
      }

      case 'handoff:created': {
        if (!isForDisplay) {
          if (switching && event.workspaceId === activeWorkspaceId) void get().refreshActiveWorkspace();
          if (get().warmWorkspaceSnapshots[event.workspaceId]) {
            set((state) => ({
              warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
                state.warmWorkspaceSnapshots,
                event.workspaceId,
                (entry) => ({
                  ...entry,
                  ...upsertHandoffState(entry, event.handoff, { serverTotal: event.total }),
                }),
              ),
            }));
          }
          return;
        }
        const h = event.handoff;
        set((state) => upsertHandoffState(state, h, { serverTotal: event.total }));
        break;
      }

      case 'patrol:run': {
        if (!isForDisplay) {
          if (switching && event.workspaceId === activeWorkspaceId) void get().refreshActiveWorkspace();
          if (get().warmWorkspaceSnapshots[event.workspaceId]) {
            const run = event.run;
            set((state) => ({
              warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
                state.warmWorkspaceSnapshots,
                event.workspaceId,
                (entry) => {
                  if (!entry.patrols.some((patrol) => patrol.id === run.patrolId)) return entry;
                  return {
                    ...entry,
                    recentPatrolRuns: [
                      run,
                      ...entry.recentPatrolRuns.filter((r) => r.id !== run.id),
                    ].slice(0, 100),
                    patrols: entry.patrols.map((p) =>
                      p.id === run.patrolId
                        ? {
                            ...p,
                            lastRunAt: run.finishedAt || run.startedAt,
                            lastOutcome: run.outcome,
                            lastOutputHash: run.outputHash ?? p.lastOutputHash,
                          }
                        : p,
                    ),
                  };
                },
              ),
            }));
          }
          return;
        }
        const run = event.run;
        if (!get().patrols.some((patrol) => patrol.id === run.patrolId)) return;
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
        if (!isForDisplay) {
          if (switching && event.workspaceId === activeWorkspaceId) void get().refreshActiveWorkspace();
          if (get().warmWorkspaceSnapshots[event.workspaceId]) {
            set((state) => ({
              warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
                state.warmWorkspaceSnapshots,
                event.workspaceId,
                (entry) => {
                  if (event.action === 'deleted') {
                    return {
                      ...entry,
                      patrols: entry.patrols.filter((p) => p.id !== event.patrolId),
                      recentPatrolRuns: entry.recentPatrolRuns.filter((r) => r.patrolId !== event.patrolId),
                    };
                  }
                  if (event.patrol) {
                    const updatedPatrol = event.patrol;
                    const exists = entry.patrols.some((p) => p.id === updatedPatrol.id);
                    return {
                      ...entry,
                      patrols: exists
                        ? entry.patrols.map((p) => (p.id === updatedPatrol.id ? updatedPatrol : p))
                        : [...entry.patrols, updatedPatrol],
                    };
                  }
                  return entry;
                },
              ),
            }));
          }
          return;
        }
        if (event.action === 'deleted') {
          set((state) => ({
            patrols: state.patrols.filter((p) => p.id !== event.patrolId),
            recentPatrolRuns: state.recentPatrolRuns.filter((run) => run.patrolId !== event.patrolId),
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
        } else if (!switching) {
          void get().refreshActiveWorkspace();
        }
        break;
      }

      case 'alert:created': {
        if (workspaceDeletedSeq.has(event.workspaceId)) return;
        const alert = event.alert;
        alertMutationSeq.set(alert.id, ++workspaceEventSeq);
        if (!isForDisplay && switching && event.workspaceId === activeWorkspaceId) {
          void get().refreshActiveWorkspace();
        }
        set((state) => {
          const existingSummary = state.workspaceSummaries[event.workspaceId];
          if (!existingSummary) syntheticTaskSummaryWorkspaces.add(event.workspaceId);
          const nextSummaries = {
            ...state.workspaceSummaries,
            [event.workspaceId]: applyAlertToSummary(
              existingSummary,
              alert,
              'created',
            ),
          };
          if (!isForDisplay) {
            return {
              workspaceSummaries: nextSummaries,
              warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
                state.warmWorkspaceSnapshots,
                event.workspaceId,
                (entry) => ({
                  ...entry,
                  alerts: trimAlertWindow([alert, ...entry.alerts.filter((a) => a.id !== alert.id)]),
                }),
              ),
            };
          }
          return {
            alerts: trimAlertWindow([alert, ...state.alerts.filter((a) => a.id !== alert.id)]),
            workspaceSummaries: nextSummaries,
          };
        });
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
        if (workspaceDeletedSeq.has(event.workspaceId)) return;
        const updatedAlert = event.alert;
        alertMutationSeq.set(updatedAlert.id, ++workspaceEventSeq);
        if (!isForDisplay && switching && event.workspaceId === activeWorkspaceId) {
          void get().refreshActiveWorkspace();
        }
        set((state) => {
          const existingSummary = state.workspaceSummaries[event.workspaceId];
          if (!existingSummary) syntheticTaskSummaryWorkspaces.add(event.workspaceId);
          const nextSummaries = {
            ...state.workspaceSummaries,
            [event.workspaceId]: applyAlertToSummary(
              existingSummary,
              updatedAlert,
              'updated',
            ),
          };
          if (!isForDisplay) {
            return {
              workspaceSummaries: nextSummaries,
              warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
                state.warmWorkspaceSnapshots,
                event.workspaceId,
                (entry) => {
                  const exists = entry.alerts.some((a) => a.id === updatedAlert.id);
                  return {
                    ...entry,
                    alerts: exists
                      ? trimAlertWindow(entry.alerts.map((a) => (a.id === updatedAlert.id ? updatedAlert : a)))
                      : trimAlertWindow([...entry.alerts, updatedAlert]),
                  };
                },
              ),
            };
          }
          const exists = state.alerts.some((a) => a.id === updatedAlert.id);
          return {
            alerts: exists
              ? trimAlertWindow(state.alerts.map((a) => (a.id === updatedAlert.id ? updatedAlert : a)))
              : trimAlertWindow([...state.alerts, updatedAlert]),
            workspaceSummaries: nextSummaries,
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
    const seqBefore = ++workspaceEventSeq;
    try {
      const workspace = await apiClient.trustRepoConfig(workspaceId, trust);
      if (!commitWorkspaceEdit(workspace, seqBefore) || seqBefore < workspaceTargetSeq) return null;
      if (canRefreshWorkspace(get(), workspaceId)) {
        await get().refreshActiveWorkspace();
      }
      if (seqBefore < workspaceTargetSeq) return null;
      const locale = get().locale;
      get().pushToast(
        trust
          ? {
              title: translate(locale, 'toast.workspace.trustAppliedTitle'),
              description: translate(locale, 'toast.workspace.trustAppliedDesc'),
              tone: 'success',
            }
          : {
              title: translate(locale, 'toast.workspace.trustUntrustedTitle'),
              description: translate(locale, 'toast.workspace.trustUntrustedDesc'),
              tone: 'info',
            },
      );
      return workspace;
    } catch (err) {
      if (seqBefore < workspaceTargetSeq) return null;
      get().pushToast({
        title: translate(get().locale, 'toast.workspace.trustFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      return null;
    }
  },

  createWorkspace: async (payload) => {
    const createStartSeq = ++workspaceEventSeq;
    pendingLocalCreateCount++;
    try {
      const workspace = await apiClient.createWorkspace(payload);
      if (createStartSeq < workspaceTargetSeq) return workspace;
      if (workspaceDeletedAfter(workspace.id, createStartSeq)) {
        set({ newWorkspaceModalOpen: false });
        return workspace;
      }

      const state = get();
      const current = state.workspaces.find((item) => item.id === workspace.id);
      const chosen = chooseWorkspaceConfig(current, workspace, createStartSeq);
      if (chosen !== current) {
        workspaceDeletedSeq.delete(workspace.id);
        recordWorkspaceMutation(workspace.id);
      }
      set({
        ...(chosen === current ? {} : applyWorkspaceConfig(state, chosen)),
        newWorkspaceModalOpen: false,
      });
      if (get().activeWorkspaceId !== workspace.id) await get().selectWorkspace(workspace.id);
      if (createStartSeq < workspaceTargetSeq || workspaceDeletedAfter(workspace.id, createStartSeq)) return workspace;
      const locale = get().locale;
      get().pushToast({
        title: translate(locale, 'toast.workspace.createdTitle', { name: workspace.name }),
        description: translate(
          locale,
          workspace.panes.length === 1
            ? 'toast.workspace.panesConfiguredSingle'
            : 'toast.workspace.panesConfiguredPlural',
          { count: workspace.panes.length },
        ),
        tone: 'success',
      });
      return workspace;
    } finally {
      if (createStartSeq >= workspaceTargetSeq) {
        pendingLocalCreateCount--;
        void selectWorkspaceIfEmpty();
      }
    }
  },

  updateWorkspace: async (payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    const seqBefore = ++workspaceEventSeq;
    try {
      const { workspace } = await apiClient.updateWorkspace(wid, payload);
      if (!commitWorkspaceEdit(workspace, seqBefore) || seqBefore < workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.workspace.savedTitle'),
        tone: 'success',
      });
    } catch (err) {
      if (seqBefore < workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.workspace.updateFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  renameWorkspace: async (workspaceId, name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const seqBefore = ++workspaceEventSeq;
    try {
      const { workspace } = await apiClient.updateWorkspace(workspaceId, { name: trimmed });
      if (!commitWorkspaceEdit(workspace, seqBefore) || seqBefore < workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.workspace.renamedTitle', { name: workspace.name }),
        tone: 'success',
      });
    } catch (err) {
      if (seqBefore < workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.workspace.renameFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  deleteWorkspace: async (workspaceId) => {
    const seqBefore = ++workspaceEventSeq;
    try {
      await apiClient.deleteWorkspace(workspaceId);
      if (seqBefore < workspaceTargetSeq) return;
      recordWorkspaceDeletion(workspaceId);
      await removeWorkspace(workspaceId);
      if (seqBefore < workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.workspace.deletedTitle'),
        tone: 'info',
      });
    } catch (err) {
      if (seqBefore < workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.workspace.deleteFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  createPane: async (payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    try {
      const res = await apiClient.createPane(wid, payload);
      if (!isDisplayedWorkspace(get(), wid)) return;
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
      get().pushToast({
        title: translate(get().locale, 'toast.pane.addedTitle', { name: res.pane.name }),
        tone: 'success',
      });
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.pane.addFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  updatePane: async (paneId, payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    const seqBefore = workspaceEventSeq;
    try {
      await apiClient.updatePane(wid, paneId, payload);
      if (seqBefore < workspaceTargetSeq) return;
      if (canRefreshWorkspace(get(), wid)) await get().refreshActiveWorkspace();
      if (seqBefore < workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.pane.savedTitle'),
        tone: 'success',
      });
    } catch (err) {
      if (seqBefore < workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.pane.updateFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  batchUpdatePaneTabs: async (updates, toastTitle) => {
    const wid = displayedWorkspaceId(get());
    if (!wid || updates.length === 0) return;
    const seqBefore = workspaceEventSeq;
    try {
      const results = await Promise.allSettled(
        updates.map(({ paneId, tab }) => apiClient.updatePane(wid, paneId, { tab: tab?.trim() || null })),
      );
      if (seqBefore < workspaceTargetSeq) return;
      if (canRefreshWorkspace(get(), wid)) {
        await get().refreshActiveWorkspace();
        if (seqBefore < workspaceTargetSeq) return;
        if (canRefreshWorkspace(get(), wid)) set({ splitComparePaneId: null, maximizedPaneId: null });
      }
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
      if (toastTitle) {
        get().pushToast({ title: toastTitle, tone: 'success' });
      }
    } catch (err) {
      if (seqBefore < workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.pane.updateFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
    }
  },

  deletePane: async (paneId) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    const seqBefore = workspaceEventSeq;
    try {
      await apiClient.deletePane(wid, paneId);
      if (seqBefore < workspaceTargetSeq) return;
      wsClient.clearPaneCache(paneId);
      set((state) => ({
        unseenCompletedPaneIds: withoutPaneIds(state.unseenCompletedPaneIds, [paneId]),
      }));
      if (canRefreshWorkspace(get(), wid)) await get().refreshActiveWorkspace();
      if (seqBefore < workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.pane.removedTitle'),
        tone: 'info',
      });
    } catch (err) {
      if (seqBefore < workspaceTargetSeq) return;
      get().pushToast({
        title: translate(get().locale, 'toast.pane.removeFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
    }
  },

  paneAction: async (paneId, action) => {
    const workspace = get().activeWorkspace;
    if (!workspace?.panes.some((pane) => pane.id === paneId)) return;
    const wid = workspace.id;
    const requests = paneActionRequests.get(wid) ?? { actions: {} as PendingPaneActions };
    if (Object.hasOwn(requests.actions, paneId)) return;

    const selection = selectionSeq;
    const snapshotAtStart = snapshotRequestSeq;
    const startSeq = ++workspaceEventSeq;
    requests.actions = { ...requests.actions, [paneId]: action };
    paneActionRequests.set(wid, requests);
    set({ pendingPaneActions: requests.actions });

    const isCurrent = () => {
      const displayed = get().activeWorkspace;
      return selection === selectionSeq && paneActionRequests.get(wid) === requests &&
        displayed?.id === wid && displayed.panes.some((pane) => pane.id === paneId);
    };
    try {
      let res;
      if (action === 'start') res = await apiClient.startPane(wid, paneId);
      else if (action === 'stop') res = await apiClient.stopPane(wid, paneId);
      else if (action === 'restart') res = await apiClient.restartPane(wid, paneId);
      else res = await apiClient.interruptPane(wid, paneId);
      if (!isCurrent()) return;

      // A newer live status or a newer committed snapshot owns the displayed runtime.
      if (res?.runtime?.workspaceId === wid && res.runtime.paneId === paneId &&
          (paneStatusMutationSeq.get(paneId) ?? 0) <= startSeq && committedSeqForSelection <= snapshotAtStart) {
        get().handleWsEvent({ type: 'pty:status', workspaceId: wid, paneId, state: res.runtime, ts: new Date().toISOString() });
      }
      if (action === 'interrupt') {
        get().pushToast({
          title: translate(get().locale, 'toast.pane.interruptSent'),
          tone: 'info',
        });
      }
    } catch (err) {
      if (!isCurrent()) return;
      const actionFailedKey =
        action === 'start'
          ? 'toast.pane.actionFailed.start'
          : action === 'stop'
            ? 'toast.pane.actionFailed.stop'
            : action === 'restart'
              ? 'toast.pane.actionFailed.restart'
              : 'toast.pane.actionFailed.interrupt';
      get().pushToast({
        title: translate(get().locale, actionFailedKey),
        description: getErrorMessage(err),
        tone: 'error',
      });
    } finally {
      if (paneActionRequests.get(wid) === requests) {
        const remaining = { ...requests.actions };
        delete remaining[paneId];
        requests.actions = remaining;
        if (Object.keys(remaining).length === 0) paneActionRequests.delete(wid);
        if (isDisplayedWorkspace(get(), wid)) {
          set({ pendingPaneActions: remaining });
        } else if (get().warmWorkspaceSnapshots[wid]) {
          set((state) => ({
            warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
              state.warmWorkspaceSnapshots,
              wid,
              (entry) => ({ ...entry, pendingPaneActions: remaining }),
            ),
          }));
        }
      }
    }
  },

  sendPaneMessage: async (paneId, payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return null;
    try {
      const { handoff } = await apiClient.sendPaneMessage(wid, paneId, payload);
      if (!isDisplayedWorkspace(get(), wid)) return null;
      set((state) => upsertHandoffState(state, handoff, { isKnownNew: true }));
      const toast = buildHandoffDeliveryToast(get().locale, handoff, payload.text.slice(0, 90));
      get().pushToast({
        ...toast,
        dedupKey: `pane-send:${handoff.id}`,
      });
      return handoff;
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.pane.sendFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      return null;
    }
  },

  createTask: async (payload, workspaceId) => {
    const openingWorkspaceId = displayedWorkspaceId(get());
    const wid = workspaceId ?? openingWorkspaceId;
    if (!wid) return null;
    try {
      const { task } = await apiClient.createTask(wid, payload);
      const displayed = isDisplayedWorkspace(get(), wid);
      if (displayed) {
        set((state) => ({
          tasks: [task, ...state.tasks.filter((t) => t.id !== task.id)],
        }));
      }
      if (!displayed || openingWorkspaceId !== wid) void get().refreshWorkspaceSummaries();
      // Implicit callers may chain a handoff onto the currently displayed workspace.
      if (!displayed && !workspaceId) return null;
      get().pushToast({
        title: translate(get().locale, 'toast.task.createdTitle'),
        description: task.title,
        tone: 'success',
      });
      return task;
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.task.createFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      return null;
    }
  },

  updateTask: async (taskId, payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return null;
    try {
      const { task } = await apiClient.updateTask(wid, taskId, payload);
      if (!isDisplayedWorkspace(get(), wid)) return null;
      set((state) => ({
        tasks: state.tasks.map((t) => (t.id === task.id ? task : t)),
      }));
      return task;
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.task.updateFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      return null;
    }
  },

  deleteTask: async (taskId) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    try {
      await apiClient.deleteTask(wid, taskId);
      if (!isDisplayedWorkspace(get(), wid)) return;
      set((state) => ({
        tasks: state.tasks.filter((t) => t.id !== taskId),
        selectedTaskId: state.selectedTaskId === taskId ? null : state.selectedTaskId,
      }));
      get().pushToast({
        title: translate(get().locale, 'toast.task.deletedTitle'),
        tone: 'info',
      });
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.task.deleteFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  transferTask: async (taskId, payload) => {
    const sourceWorkspaceId = displayedWorkspaceId(get());
    if (!sourceWorkspaceId) throw new ApiClientError(404, 'WORKSPACE_NOT_FOUND', 'No workspace is selected.');

    const result = await apiClient.transferTask(sourceWorkspaceId, taskId, payload);
    const { task, deletedSourceTaskId, handoff } = result;
    set((state) => {
      if (isDisplayedWorkspace(state, sourceWorkspaceId)) {
        return {
          tasks: state.tasks.filter((item) => item.id !== deletedSourceTaskId),
          selectedTaskId: state.selectedTaskId === deletedSourceTaskId ? null : state.selectedTaskId,
        };
      }
      if (isDisplayedWorkspace(state, task.workspaceId)) {
        return {
          tasks: [task, ...state.tasks.filter((item) => item.id !== task.id)],
          ...(handoff ? upsertHandoffState(state, handoff, { isKnownNew: true }) : {}),
        };
      }
      return state;
    });
    void get().refreshWorkspaceSummaries();

    const { locale, workspaces } = get();
    const workspace = workspaces.find((item) => item.id === task.workspaceId)?.name ?? task.workspaceId;
    get().pushToast({
      title: translate(locale, 'toast.task.transferredTitle', { workspace }),
      description: task.title,
      tone: 'success',
      dedupKey: `task-transfer:${task.id}`,
    });
    if (handoff && handoff.deliveryStatus !== 'delivered') {
      get().pushToast(buildHandoffDeliveryToast(locale, handoff, task.title, { isTaskHandoff: true }));
    } else if (payload.dispatchToAdvisor && !handoff) {
      get().pushToast({ title: translate(locale, 'toast.task.transferNotDispatched'), tone: 'warning' });
    }
    return result;
  },

  handoffTask: async (taskId, payload, workspaceId) => {
    const wid = workspaceId ?? displayedWorkspaceId(get());
    if (!wid) return false;
    try {
      const res = await apiClient.handoffTask(wid, taskId, payload);
      const displayed = isDisplayedWorkspace(get(), wid);
      if (displayed) {
        set((state) => ({
          tasks: state.tasks.map((t) => (t.id === res.task.id ? res.task : t)),
          ...upsertHandoffState(state, res.handoff, { isKnownNew: true }),
        }));
      } else if (!workspaceId) {
        return false;
      }
      const toast = buildHandoffDeliveryToast(
        get().locale,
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
        title: translate(get().locale, 'toast.task.handoffFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      return false;
    }
  },

  recordReview: async (taskId, payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return false;
    try {
      const res = await apiClient.recordReview(wid, taskId, payload);
      if (!isDisplayedWorkspace(get(), wid)) return false;
      set((state) => ({
        tasks: state.tasks.map((t) => (t.id === res.task.id ? res.task : t)),
        ...(res.handoff ? upsertHandoffState(state, res.handoff, { isKnownNew: true }) : {}),
      }));
      const locale = get().locale;
      const notifyFailed = res.handoff?.deliveryStatus === 'failed';
      const notifyQueued =
        res.handoff?.deliveryStatus === 'queued' ||
        res.handoff?.deliveryStatus === 'waiting_draft_shield' ||
        res.handoff?.deliveryStatus === 'waiting_idle';
      const escalatedWithoutAdvisor = res.escalated && !res.handoff;
      const decisionLabel =
        res.verdict.decision === 'approved'
          ? translate(locale, 'toast.review.decision.approved')
          : res.verdict.decision === 'changes_requested'
            ? translate(locale, 'toast.review.decision.changes_requested')
            : res.verdict.decision === 'escalated'
              ? translate(locale, 'toast.review.decision.escalated')
              : String(res.verdict.decision).replace('_', ' ');
      const queuedStatusLabel =
        res.handoff?.deliveryStatus === 'queued'
          ? translate(locale, 'toast.review.deliveryStatus.queued')
          : res.handoff?.deliveryStatus === 'waiting_draft_shield'
            ? translate(locale, 'toast.review.deliveryStatus.waiting_draft_shield')
            : res.handoff?.deliveryStatus === 'waiting_idle'
              ? translate(locale, 'toast.review.deliveryStatus.waiting_idle')
              : (res.handoff?.deliveryStatus.replace(/_/g, ' ') ?? '');
      get().pushToast({
        title: escalatedWithoutAdvisor
          ? translate(locale, 'toast.review.humanNeeded')
          : res.escalated
            ? translate(locale, 'toast.review.escalated')
            : translate(locale, 'toast.review.recorded', { decision: decisionLabel }),
        description: notifyFailed
          ? translate(locale, 'toast.review.notifyFailed', {
              reason:
                res.handoff?.deliveryError ||
                res.handoff?.error ||
                translate(locale, 'toast.review.paneMayBeStopped'),
            })
          : notifyQueued
            ? translate(locale, 'toast.review.notifyQueued', { status: queuedStatusLabel })
            : res.verdict.summary.slice(0, 90),
        tone: notifyFailed ? 'error' : res.escalated || notifyQueued ? 'warning' : 'success',
        dedupKey: res.escalated ? `escalation:${taskId}` : `review:${taskId}:${res.verdict.round}`,
      });
      return true;
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.review.recordFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      return false;
    }
  },

  createPatrol: async (payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    try {
      const { patrol } = await apiClient.createPatrol(wid, payload);
      if (!isDisplayedWorkspace(get(), wid)) return;
      set((state) => ({
        patrols: [...state.patrols.filter((p) => p.id !== patrol.id), patrol],
      }));
      get().pushToast({
        title: translate(get().locale, 'toast.patrol.createdTitle', { name: patrol.name }),
        tone: 'success',
      });
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.patrol.createFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  updatePatrol: async (patrolId, payload) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    try {
      const { patrol } = await apiClient.updatePatrol(wid, patrolId, payload);
      if (!isDisplayedWorkspace(get(), wid)) return;
      set((state) => ({
        patrols: state.patrols.map((p) => (p.id === patrol.id ? patrol : p)),
      }));
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.patrol.updateFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  deletePatrol: async (patrolId) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return;
    try {
      await apiClient.deletePatrol(wid, patrolId);
      if (!isDisplayedWorkspace(get(), wid)) return;
      set((state) => ({
        patrols: state.patrols.filter((p) => p.id !== patrolId),
        recentPatrolRuns: state.recentPatrolRuns.filter((run) => run.patrolId !== patrolId),
      }));
      get().pushToast({
        title: translate(get().locale, 'toast.patrol.deletedTitle'),
        tone: 'info',
      });
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.patrol.deleteFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      throw err;
    }
  },

  runPatrolNow: async (patrolId) => {
    const wid = displayedWorkspaceId(get());
    if (!wid) return null;
    const targetSeq = workspaceTargetSeq;
    const stillDisplayed = () => targetSeq === workspaceTargetSeq && isDisplayedWorkspace(get(), wid)
      && get().patrols.some((patrol) => patrol.id === patrolId);
    try {
      const { run } = await apiClient.runPatrolNow(wid, patrolId);
      if (!stillDisplayed()) return null;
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
      const locale = get().locale;
      get().pushToast({
        title:
          run.outcome === 'quiet'
            ? translate(locale, 'toast.patrol.runQuiet')
            : run.outcome === 'triggered'
              ? translate(locale, 'toast.patrol.runTriggered')
              : run.outcome === 'skipped'
                ? translate(locale, 'toast.patrol.runSkipped')
                : run.outcome === 'error'
                  ? translate(locale, 'toast.patrol.runError')
                  : translate(locale, 'toast.patrol.runOutcome', { outcome: run.outcome }),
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
      if (!stillDisplayed()) return null;
      get().pushToast({
        title: translate(get().locale, 'toast.patrol.runFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
      return null;
    }
  },

  ackAlert: async (alertId, workspaceId) => {
    const wid = workspaceId ?? displayedWorkspaceId(get());
    if (!wid) return;
    try {
      const { alert } = await apiClient.ackAlert(wid, alertId);
      if (workspaceDeletedSeq.has(wid)) return;
      alertMutationSeq.set(alert.id, ++workspaceEventSeq);
      set((state) => {
        const nextSummaries = state.workspaceSummaries[wid]
          ? {
              ...state.workspaceSummaries,
              [wid]: applyAlertToSummary(state.workspaceSummaries[wid], alert, 'updated'),
            }
          : state.workspaceSummaries;
        if (!isDisplayedWorkspace(state, wid)) {
          return {
            workspaceSummaries: nextSummaries,
            warmWorkspaceSnapshots: patchWarmWorkspaceSnapshot(
              state.warmWorkspaceSnapshots,
              wid,
              (entry) => ({
                ...entry,
                alerts: entry.alerts.map((a) => (a.id === alert.id ? alert : a)),
              }),
            ),
          };
        }
        return {
          alerts: state.alerts.map((a) => (a.id === alert.id ? alert : a)),
          workspaceSummaries: nextSummaries,
        };
      });
    } catch (err) {
      get().pushToast({
        title: translate(get().locale, 'toast.alert.ackFailed'),
        description: getErrorMessage(err),
        tone: 'error',
      });
    }
  },

  ackAllAlerts: async () => {
    const state = get();
    const currentWid = displayedWorkspaceId(state);
    const unacked = getGlobalAlerts(state.alerts, currentWid, state.workspaceSummaries).filter(
      (a) => !a.acknowledged,
    );
    await Promise.all(unacked.map((a) => get().ackAlert(a.id, a.workspaceId)));
  },

  fetchWebhooks: async () => {
    const reqSeq = ++webhooksRequestSeq;
    set({ webhooksLoading: true });
    try {
      const { webhooks } = await apiClient.listWebhooks();
      if (reqSeq !== webhooksRequestSeq) return get().webhooks;
      set({ webhooks, webhooksLoading: false });
      return webhooks;
    } catch (err) {
      if (reqSeq === webhooksRequestSeq) {
        set({ webhooksLoading: false });
      }
      throw err;
    }
  },

  createWebhook: async (payload) => {
    const reqSeq = webhooksRequestSeq;
    const { webhook } = await apiClient.createWebhook(payload);
    if (reqSeq === webhooksRequestSeq) {
      set((state) => ({
        webhooks: [...state.webhooks.filter((w) => w.id !== webhook.id), webhook],
      }));
    }
    return webhook;
  },

  updateWebhook: async (webhookId, payload) => {
    const reqSeq = webhooksRequestSeq;
    const { webhook } = await apiClient.updateWebhook(webhookId, payload);
    if (reqSeq === webhooksRequestSeq) {
      set((state) => ({
        webhooks: state.webhooks.map((w) => (w.id === webhookId ? webhook : w)),
      }));
    }
    return webhook;
  },

  deleteWebhook: async (webhookId) => {
    const reqSeq = webhooksRequestSeq;
    const { deleted } = await apiClient.deleteWebhook(webhookId);
    if (deleted && reqSeq === webhooksRequestSeq) {
      set((state) => ({
        webhooks: state.webhooks.filter((w) => w.id !== webhookId),
      }));
    }
    return deleted;
  },

  testWebhook: async (webhookId) => {
    const reqSeq = webhooksRequestSeq;
    const result = await apiClient.testWebhook(webhookId);
    if (result.webhook && reqSeq === webhooksRequestSeq) {
      const updated = result.webhook;
      set((state) => ({
        webhooks: state.webhooks.map((w) => (w.id === webhookId ? updated : w)),
      }));
    }
    return result;
  },
}));
