import {
  DEFAULT_DAEMON_PORT,
  DEFAULT_DAEMON_URL,
  type WorkspaceConfig,
} from '@24hours/shared';
import {
  DEFAULT_UI_FONT_SIZE,
  UI_DESIGN_FONT_SIZE,
  migrateLegacyUiFontSize,
  nearestUiFontSize,
  type UiFontSize,
} from '../utils/uiFontSize';
import {
  TERMINAL_FONT_STORAGE_KEY,
  UI_FONT_STORAGE_KEY,
  normalizeTerminalFontFamily,
  normalizeUiFontFamily,
} from '../utils/fonts';
import { LOCALE_STORAGE_KEY, type Locale } from '../i18n/types';
import { getThemePreset, isThemePresetId, type ThemePresetId } from '../theme/presets';
import type { TerminalFontWeightPreference } from '../utils/platform';
import type { DaemonTargetConfig } from '../vite-env';
import { LOCAL_MACHINE_ID, hasDesktopMachinesBridge } from '../utils/machines';
import type {
  AppState,
  TerminalMinimumContrastRatio,
  TerminalRendererMode,
  ThemeMode,
} from './types';

export const TERMINAL_LINE_HEIGHT_STORAGE_KEY = '24hours:terminalLineHeight' as const;
export const TERMINAL_FONT_WEIGHT_STORAGE_KEY = '24hours:terminalFontWeight' as const;
export const TERMINAL_MIN_CONTRAST_STORAGE_KEY = '24hours:terminalMinContrast' as const;

export const STORAGE_KEYS = {
  theme: '24hours:theme',
  alternateTheme: '24hours:alternateTheme',
  locale: LOCALE_STORAGE_KEY,
  daemonUrl: '24hours:daemonUrl',
  authToken: '24hours:authToken',
  activeWorkspaceId: '24hours:activeWorkspaceId',
  paneLayout: '24hours:paneLayout',
  railCollapsed: '24hours:railCollapsed',
  // 档位制（12/13/14/16/18，按 档位 ÷ 13 缩放）的界面字号；旧键 24hours:uiFontSize 是按 字号 ÷ 12 缩放的连续值
  uiFontSize: '24hours:uiFontSize:v2',
  uiFontFamily: UI_FONT_STORAGE_KEY,
  // 只在终端字号单独设置（不跟随界面）时才有值
  terminalFontSize: '24hours:terminalFontSize:v2',
  terminalFontFamily: TERMINAL_FONT_STORAGE_KEY,
  terminalLineHeight: TERMINAL_LINE_HEIGHT_STORAGE_KEY,
  terminalFontWeight: TERMINAL_FONT_WEIGHT_STORAGE_KEY,
  terminalMinContrast: TERMINAL_MIN_CONTRAST_STORAGE_KEY,
  terminalRenderer: '24hours:terminalRenderer',
  changesDrawerOpen: '24hours:changesDrawerOpen',
  companionDrawerTab: '24hours:companionDrawerTab',
  workspaceOrder: '24hours:workspaceOrder',
} as const;

/** 换成档位制之前的存储键，读到后换算到新键并删除。 */
export const LEGACY_STORAGE_KEYS = {
  uiFontSize: '24hours:uiFontSize',
  terminalFontSize: '24hours:terminalFontSize',
} as const;
/** 旧版终端字号的默认值；旧版的“重置”也写入它，所以读到它视为没有单独设置过。 */
const LEGACY_DEFAULT_TERMINAL_FONT_SIZE = 14;

export const MIN_TERMINAL_FONT_SIZE = 10;
export const MAX_TERMINAL_FONT_SIZE = 22;

export const DEFAULT_TERMINAL_LINE_HEIGHT = 1.0;
export const MIN_TERMINAL_LINE_HEIGHT = 0.9;
export const MAX_TERMINAL_LINE_HEIGHT = 1.4;
export const TERMINAL_LINE_HEIGHT_STEP = 0.05;

export const DEFAULT_TERMINAL_FONT_WEIGHT: TerminalFontWeightPreference = 'auto';

export const DEFAULT_TERMINAL_MIN_CONTRAST: TerminalMinimumContrastRatio = 1;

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

export function clampTerminalFontSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_UI_FONT_SIZE;
  return Math.max(MIN_TERMINAL_FONT_SIZE, Math.min(MAX_TERMINAL_FONT_SIZE, Math.round(size)));
}

export function getPaneTabName(tab?: string | null): string {
  const trimmed = tab?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : 'Default';
}

export function resolveActiveTabAfterWorkspaceSync(
  workspace: WorkspaceConfig | null,
  currentActiveTab: string | null,
): string | null {
  if (!workspace || !currentActiveTab) return null;
  const groups = new Set((workspace.panes ?? []).map((p) => getPaneTabName(p.tab)));
  if (groups.size <= 1) return null;
  return groups.has(currentActiveTab) ? currentActiveTab : null;
}

export function resolveTabForPaneJump(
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

export function readStorage(key: string): string | null {
  try {
    return typeof window !== 'undefined' && window.localStorage
      ? window.localStorage.getItem(key)
      : null;
  } catch {
    return null;
  }
}

export function writeStorage(key: string, value: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // ignore storage quota errors
  }
}

export function removeStorage(key: string): void {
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

export function syncSavedWorkspaceOrder(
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

export function resolveInitialThemePreset(): ThemePresetId {
  const saved = readStorage(STORAGE_KEYS.theme);
  return isThemePresetId(saved) ? saved : 'dark';
}

export function resolveAlternateTheme(appearance: ThemeMode): ThemePresetId {
  const saved = readStorage(STORAGE_KEYS.alternateTheme);
  if (isThemePresetId(saved) && getThemePreset(saved).appearance !== appearance) return saved;
  return appearance === 'dark' ? 'light' : 'dark';
}

const NUMERIC_PREF = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

// index.html 里挂载前恢复界面字号的脚本与这里的解析和换算保持一致。
export function resolveInitialUiFontSize(): UiFontSize {
  const saved = readStorage(STORAGE_KEYS.uiFontSize)?.trim();
  if (saved && NUMERIC_PREF.test(saved)) return nearestUiFontSize(Number(saved));
  const legacy = readStorage(LEGACY_STORAGE_KEYS.uiFontSize)?.trim();
  if (legacy === null || legacy === undefined) return DEFAULT_UI_FONT_SIZE;
  removeStorage(LEGACY_STORAGE_KEYS.uiFontSize);
  if (!NUMERIC_PREF.test(legacy)) return DEFAULT_UI_FONT_SIZE;
  const migrated = migrateLegacyUiFontSize(Number(legacy));
  writeStorage(STORAGE_KEYS.uiFontSize, String(migrated));
  return migrated;
}

export function applyUiFontSizeToDocument(size: number): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.uiFontSize = String(size);
  root.style.setProperty('--ui-font-scale', String(size / UI_DESIGN_FONT_SIZE));
}

/** 单独设置过的终端字号；返回 null 表示跟随界面字号。 */
export function resolveInitialTerminalFontSize(): number | null {
  const saved = readStorage(STORAGE_KEYS.terminalFontSize)?.trim();
  if (saved && NUMERIC_PREF.test(saved)) return clampTerminalFontSize(Number(saved));
  const legacy = readStorage(LEGACY_STORAGE_KEYS.terminalFontSize)?.trim();
  if (legacy === null || legacy === undefined) return null;
  removeStorage(LEGACY_STORAGE_KEYS.terminalFontSize);
  if (!NUMERIC_PREF.test(legacy)) return null;
  const size = clampTerminalFontSize(Number(legacy));
  if (size === LEGACY_DEFAULT_TERMINAL_FONT_SIZE) return null;
  writeStorage(STORAGE_KEYS.terminalFontSize, String(size));
  return size;
}

export function resolveInitialUiFontFamily(): string {
  return normalizeUiFontFamily(readStorage(STORAGE_KEYS.uiFontFamily));
}

export function resolveInitialTerminalFontFamily(): string {
  return normalizeTerminalFontFamily(readStorage(STORAGE_KEYS.terminalFontFamily));
}

export function resolveInitialTerminalRenderer(): TerminalRendererMode {
  return normalizeTerminalRendererMode(readStorage(STORAGE_KEYS.terminalRenderer));
}

export function resolveInitialTerminalLineHeight(): number {
  return clampTerminalLineHeight(readStorage(STORAGE_KEYS.terminalLineHeight));
}

export function resolveInitialTerminalFontWeight(): TerminalFontWeightPreference {
  return normalizeTerminalFontWeight(readStorage(STORAGE_KEYS.terminalFontWeight));
}

export function resolveInitialTerminalMinContrast(): TerminalMinimumContrastRatio {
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

export function applyThemeToDocument(presetId: ThemePresetId): ThemeMode {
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

export function applyLocaleToDocument(locale: Locale): void {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = locale;
}

export function savedCompanionDrawer(
  workspaceId: string | null,
): Pick<AppState, 'changesDrawerOpen' | 'companionDrawerTab'> {
  const tab =
    workspaceId === null ? null : readStorage(`${STORAGE_KEYS.companionDrawerTab}:${workspaceId}`);
  return {
    changesDrawerOpen:
      workspaceId !== null && readStorage(`${STORAGE_KEYS.changesDrawerOpen}:${workspaceId}`) === '1',
    companionDrawerTab: tab === 'files' || tab === 'commits' || tab === 'gate' ? tab : 'changes',
  };
}
