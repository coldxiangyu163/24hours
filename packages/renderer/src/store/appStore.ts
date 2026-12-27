import { create } from 'zustand';
import { apiClient } from '../api/client';
import { applyFontFamiliesToDocument } from '../utils/fonts';
import { resolveInitialLocale } from '../i18n/types';
import {
  applyLocaleToDocument,
  applyThemeToDocument,
  applyUiFontSizeToDocument,
  resolveAlternateTheme,
  resolveInitialAuthToken,
  resolveInitialDaemonUrl,
  resolveInitialTerminalFontFamily,
  resolveInitialThemePreset,
  resolveInitialUiFontFamily,
  resolveInitialUiFontSize,
} from './storagePrefs';
import { bindStoreAccess } from './syncRuntime';
import type { AppState } from './types';
import { createBoardSlice } from './slices/boardSlice';
import { createMachinesSlice } from './slices/machinesSlice';
import { createPanesSlice } from './slices/panesSlice';
import { createPatrolsAlertsSlice } from './slices/patrolsAlertsSlice';
import { createPreferencesSlice } from './slices/preferencesSlice';
import { createWorkspacesSlice } from './slices/workspacesSlice';
import { createWsSyncSlice } from './slices/wsSyncSlice';

export {
  MAX_WARM_WORKSPACES,
  type AdapterModelsState,
  type AppState,
  type BoardFilterPreset,
  type BoardSourceFilter,
  type BoardStatusFilter,
  type CompanionDrawerTab,
  type ExplicitPaneFocusSignal,
  type PaneLayoutMode,
  type RendererWorkspaceSummary,
  type SettingsTabId,
  type TerminalMinimumContrastRatio,
  type TerminalRendererMode,
  type ThemeMode,
  type ToastItem,
  type WarmWorkspaceStageSnapshot,
  type WorkspacePaneViewState,
} from './types';

export {
  DEFAULT_TERMINAL_FONT_SIZE,
  DEFAULT_TERMINAL_FONT_WEIGHT,
  DEFAULT_TERMINAL_LINE_HEIGHT,
  DEFAULT_TERMINAL_MIN_CONTRAST,
  DEFAULT_TERMINAL_RENDERER,
  MAX_TERMINAL_FONT_SIZE,
  MAX_TERMINAL_LINE_HEIGHT,
  MIN_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_LINE_HEIGHT,
  TERMINAL_FONT_WEIGHT_STORAGE_KEY,
  TERMINAL_LINE_HEIGHT_STEP,
  TERMINAL_LINE_HEIGHT_STORAGE_KEY,
  TERMINAL_MIN_CONTRAST_STORAGE_KEY,
  applyWorkspaceOrder,
  clampTerminalLineHeight,
  getWorkspaceOrderStorageKey,
  hasHostedWebMeta,
  isDefaultLocalDaemonUrl,
  isHostedWebOrigin,
  loadWorkspaceOrder,
  normalizeTerminalFontWeight,
  normalizeTerminalMinContrast,
  normalizeTerminalRendererMode,
  reorderWorkspaceList,
  resolveDesktopDaemonTarget,
  resolveInitialAuthToken,
  resolveInitialDaemonUrl,
  resolveWorkspaceOrderTargetKey,
  saveWorkspaceOrder,
  syncNativeWindowTheme,
} from './storagePrefs';

export {
  resetWorkspaceSync,
  selectPaneRuntimeFromState,
  selectWorkspaceConfig,
  selectWorkspaceHandoffs,
  selectWorkspaceDeliveries,
  selectWorkspaceHandoffsTotal,
  selectWorkspacePanes,
  selectWorkspacePendingPaneAction,
  selectWorkspaceRecentPatrolRuns,
  selectWorkspaceTasks,
  selectWorkspaceUnseenCompletedPaneIds,
  selectWorkspaceViewField,
} from './syncRuntime';

export { getGlobalAlerts, getGlobalUnackedAlertCount } from './slices/patrolsAlertsSlice';

const initialDaemonUrl = resolveInitialDaemonUrl();
const initialAuthToken = resolveInitialAuthToken();
const initialThemePreset = resolveInitialThemePreset();
const initialTheme = applyThemeToDocument(initialThemePreset);
const initialAlternateThemePreset = resolveAlternateTheme(initialTheme);
const initialLocale = resolveInitialLocale();
const initialUiFontSize = resolveInitialUiFontSize();
const initialUiFontFamily = resolveInitialUiFontFamily();
const initialTerminalFontFamily = resolveInitialTerminalFontFamily();

apiClient.setConfig(initialDaemonUrl, initialAuthToken);
applyLocaleToDocument(initialLocale);
applyUiFontSizeToDocument(initialUiFontSize);
applyFontFamiliesToDocument(initialUiFontFamily, initialTerminalFontFamily);

export const useAppStore = create<AppState>((...args) => ({
  ...createPreferencesSlice({
    theme: initialTheme,
    themePreset: initialThemePreset,
    alternateThemePreset: initialAlternateThemePreset,
    locale: initialLocale,
    uiFontSize: initialUiFontSize,
    uiFontFamily: initialUiFontFamily,
    terminalFontFamily: initialTerminalFontFamily,
  })(...args),
  ...createMachinesSlice({
    daemonUrl: initialDaemonUrl,
    authToken: initialAuthToken,
  })(...args),
  ...createWorkspacesSlice(...args),
  ...createPanesSlice(...args),
  ...createBoardSlice(...args),
  ...createPatrolsAlertsSlice(...args),
  ...createWsSyncSlice(...args),
}));

bindStoreAccess(useAppStore);
