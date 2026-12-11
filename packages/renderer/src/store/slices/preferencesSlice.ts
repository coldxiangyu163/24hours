import {
  DEFAULT_CUSTOMIZABLE_SHORTCUTS,
  areShortcutBindingsEqual,
  findShortcutConflict,
  normalizeShortcutOverrides,
  validateShortcutBinding,
  type ShortcutOverrides,
} from '@24hours/shared';
import { DEFAULT_UI_FONT_SIZE, nearestUiFontSize, stepUiFontSize } from '../../utils/uiFontSize';
import {
  DEFAULT_TERMINAL_FONT_NAME,
  DEFAULT_UI_FONT_NAME,
  applyFontFamiliesToDocument,
  normalizeTerminalFontFamily,
  normalizeUiFontFamily,
} from '../../utils/fonts';
import {
  DEFAULT_ADAPTER_PREFERENCES,
  loadAdapterPreferences,
  moveAdapterOrderPreference,
  saveAdapterPreferences,
  setAdapterHiddenPreference,
  togglePinAdapterPreference,
  type AdapterPreferences,
} from '../../utils/adapterPreferences';
import type { Locale } from '../../i18n/types';
import { isThemePresetId, type ThemePresetId } from '../../theme/presets';
import type { NavViewId } from '../../vite-env';
import { loadShortcutOverrides, saveShortcutOverrides } from '../../utils/shortcuts';
import {
  DEFAULT_TERMINAL_FONT_WEIGHT,
  DEFAULT_TERMINAL_LINE_HEIGHT,
  DEFAULT_TERMINAL_MIN_CONTRAST,
  STORAGE_KEYS,
  applyLocaleToDocument,
  applyThemeToDocument,
  applyUiFontSizeToDocument,
  clampTerminalFontSize,
  clampTerminalLineHeight,
  normalizeTerminalFontWeight,
  normalizeTerminalMinContrast,
  normalizeTerminalRendererMode,
  readStorage,
  resolveInitialTerminalFontSize,
  resolveInitialTerminalFontWeight,
  resolveInitialTerminalLineHeight,
  resolveInitialTerminalMinContrast,
  resolveInitialTerminalRenderer,
  removeStorage,
  writeStorage,
} from '../storagePrefs';
import {
  MAX_TOASTS,
  TOAST_DEDUP_WINDOW_MS,
  TOAST_DURATION_MS,
  VALID_NAV_VIEWS,
  displayedWorkspaceId,
  nextExplicitPatrolsFocusSeq,
  syncState,
  withoutPaneIds,
} from '../syncRuntime';
import type { AppSliceCreator, AppState, PaneLayoutMode, ThemeMode } from '../types';

export interface InitialPreferences {
  theme: ThemeMode;
  themePreset: ThemePresetId;
  alternateThemePreset: ThemePresetId;
  locale: Locale;
  uiFontSize: number;
  uiFontFamily: string;
  terminalFontFamily: string;
}

export type PreferencesSlice = Pick<
  AppState,
  | 'theme'
  | 'themePreset'
  | 'locale'
  | 'activeView'
  | 'settingsReturnView'
  | 'settingsTab'
  | 'settingsGuardrailsDirty'
  | 'guardrailsDiscardSeq'
  | 'pendingSettingsNavigation'
  | 'pendingSquadNewPane'
  | 'railCollapsed'
  | 'sidebarResizing'
  | 'companionDrawerResizing'
  | 'windowFullScreen'
  | 'paneLayout'
  | 'changesDrawerOpen'
  | 'companionDrawerTab'
  | 'uiFontSize'
  | 'uiFontFamily'
  | 'terminalFontSize'
  | 'terminalFontSizeFollowsUi'
  | 'terminalFontFamily'
  | 'terminalLineHeight'
  | 'terminalFontWeight'
  | 'terminalMinContrast'
  | 'terminalRenderer'
  | 'explicitPatrolsFocusSeq'
  | 'newWorkspaceModalOpen'
  | 'addMachineModalOpen'
  | 'editingMachine'
  | 'alertsPopoverOpen'
  | 'shortcutsModalOpen'
  | 'shortcutOverrides'
  | 'toasts'
  | 'adapterPreferences'
  | 'setTheme'
  | 'setThemePreset'
  | 'toggleTheme'
  | 'setLocale'
  | 'setActiveView'
  | 'closeSettings'
  | 'setSettingsTab'
  | 'setSettingsGuardrailsDirty'
  | 'requestSettingsNavigation'
  | 'confirmPendingSettingsNavigation'
  | 'cancelPendingSettingsNavigation'
  | 'openSettingsTab'
  | 'openPatrols'
  | 'openAddPaneInSettings'
  | 'consumePendingSquadNewPane'
  | 'toggleRailCollapsed'
  | 'setSidebarResizing'
  | 'setCompanionDrawerResizing'
  | 'setWindowFullScreen'
  | 'setPaneLayout'
  | 'setChangesDrawerOpen'
  | 'toggleChangesDrawer'
  | 'openCompanionDrawer'
  | 'toggleCompanionDrawer'
  | 'setUiFontSize'
  | 'adjustUiFontSize'
  | 'resetUiFontSize'
  | 'setUiFontFamily'
  | 'resetUiFontFamily'
  | 'setTerminalFontSize'
  | 'adjustTerminalFontSize'
  | 'resetTerminalFontSize'
  | 'setTerminalFontFamily'
  | 'resetTerminalFontFamily'
  | 'setTerminalLineHeight'
  | 'adjustTerminalLineHeight'
  | 'resetTerminalLineHeight'
  | 'setTerminalFontWeight'
  | 'resetTerminalFontWeight'
  | 'setTerminalMinContrast'
  | 'resetTerminalMinContrast'
  | 'setTerminalRenderer'
  | 'togglePinAdapter'
  | 'moveAdapterOrder'
  | 'setAdapterHidden'
  | 'resetAdapterPreferences'
  | 'setNewWorkspaceModalOpen'
  | 'openAddMachineModal'
  | 'closeAddMachineModal'
  | 'setAlertsPopoverOpen'
  | 'setShortcutsModalOpen'
  | 'setShortcutBinding'
  | 'replaceShortcutBinding'
  | 'resetShortcutBinding'
  | 'resetAllShortcuts'
  | 'pushToast'
  | 'dismissToast'
  | 'pauseToasts'
  | 'resumeToasts'
  | 'handleNotificationTarget'
>;

// 提示的计时放在 syncState，切换工作区时 resetWorkspaceSync 一并清掉
/**
 * 进入设置：记下进入前的视图，关闭设置时回到那里。切视图、打开某个设置页、从别处「添加窗格」都经它，
 * 免得哪个入口漏记，关掉设置落到别的视图。
 */
function enterSettings(curr: { activeView: NavViewId }): Pick<AppState, 'activeView'> & Partial<Pick<AppState, 'settingsReturnView'>> {
  return curr.activeView === 'settings'
    ? { activeView: 'settings' }
    : { activeView: 'settings', settingsReturnView: curr.activeView };
}

function startToastTimer(id: string, dismiss: (id: string) => void): void {
  const timer = syncState.toastDismissTimers.get(id);
  if (!timer || timer.handle !== null) return;
  timer.startedAt = Date.now();
  timer.handle = window.setTimeout(() => {
    syncState.toastDismissTimers.delete(id);
    dismiss(id);
  }, timer.remainingMs);
}

function clearToastTimer(id: string): void {
  const timer = syncState.toastDismissTimers.get(id);
  if (!timer) return;
  if (timer.handle !== null) clearTimeout(timer.handle as ReturnType<typeof setTimeout>);
  syncState.toastDismissTimers.delete(id);
}

export function createPreferencesSlice(
  initial: InitialPreferences,
): AppSliceCreator<PreferencesSlice> {
  let alternateThemePreset = initial.alternateThemePreset;
  // null 表示终端字号跟随界面字号（照 Tern：两者默认同号，单独调过终端才分开）
  const pinnedTerminalFontSize = resolveInitialTerminalFontSize();

  return (set, get) => ({
    theme: initial.theme,
    themePreset: initial.themePreset,
    locale: initial.locale,
    activeView: 'panes',
    settingsReturnView: 'panes',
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
    changesDrawerOpen: false,
    companionDrawerTab: 'changes',
    uiFontSize: initial.uiFontSize,
    uiFontFamily: initial.uiFontFamily,
    terminalFontSize: pinnedTerminalFontSize ?? clampTerminalFontSize(initial.uiFontSize),
    terminalFontSizeFollowsUi: pinnedTerminalFontSize === null,
    terminalFontFamily: initial.terminalFontFamily,
    terminalLineHeight: resolveInitialTerminalLineHeight(),
    terminalFontWeight: resolveInitialTerminalFontWeight(),
    terminalMinContrast: resolveInitialTerminalMinContrast(),
    terminalRenderer: resolveInitialTerminalRenderer(),
    explicitPatrolsFocusSeq: 0,
    newWorkspaceModalOpen: false,
    addMachineModalOpen: false,
    editingMachine: null,
    alertsPopoverOpen: false,
    shortcutsModalOpen: false,
    shortcutOverrides: loadShortcutOverrides(),
    toasts: [],
    adapterPreferences: loadAdapterPreferences(),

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
      ++syncState.navigationSeq;
      set((curr) => ({
        ...(activeView === 'settings' ? enterSettings(curr) : { activeView }),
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

    openPatrols: () => {
      get().openSettingsTab('patrols');
    },

    closeSettings: () => {
      if (get().activeView === 'settings') get().setActiveView(get().settingsReturnView);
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
      ++syncState.navigationSeq;
      set({ settingsTab });
    },

    setSettingsGuardrailsDirty: (dirty) =>
      set((state) => {
        if (
          state.settingsGuardrailsDirty === dirty &&
          (!dirty || state.pendingSettingsNavigation === null)
        ) {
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
        ++syncState.navigationSeq;
        set((curr) => ({ settingsTab: tab, ...enterSettings(curr) }));
      });
    },

    openAddPaneInSettings: () => {
      const state = get();
      if (state.activeView === 'settings' && state.settingsTab === 'squad') {
        set({ pendingSquadNewPane: true });
        return;
      }
      get().requestSettingsNavigation(() => {
        ++syncState.navigationSeq;
        set((curr) => ({ settingsTab: 'squad', pendingSquadNewPane: true, ...enterSettings(curr) }));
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
        ++syncState.navigationSeq;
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
      const level = nearestUiFontSize(size);
      writeStorage(STORAGE_KEYS.uiFontSize, String(level));
      applyUiFontSizeToDocument(level);
      // 跟随中的终端一起换档；单独设置过的终端保持不变
      set(
        get().terminalFontSizeFollowsUi
          ? { uiFontSize: level, terminalFontSize: clampTerminalFontSize(level) }
          : { uiFontSize: level },
      );
    },

    adjustUiFontSize: (delta) => {
      get().setUiFontSize(stepUiFontSize(get().uiFontSize, delta));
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

    // 单独设置终端字号：从此不再跟随界面，直到恢复跟随
    setTerminalFontSize: (size) => {
      const clamped = clampTerminalFontSize(size);
      writeStorage(STORAGE_KEYS.terminalFontSize, String(clamped));
      set({ terminalFontSize: clamped, terminalFontSizeFollowsUi: false });
    },

    adjustTerminalFontSize: (delta) => {
      get().setTerminalFontSize(get().terminalFontSize + delta);
    },

    // 恢复跟随界面字号
    resetTerminalFontSize: () => {
      removeStorage(STORAGE_KEYS.terminalFontSize);
      set({
        terminalFontSize: clampTerminalFontSize(get().uiFontSize),
        terminalFontSizeFollowsUi: true,
      });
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
      const prevTs = syncState.recentToastKeys.get(dedupKey);
      if (prevTs !== undefined && now - prevTs < TOAST_DEDUP_WINDOW_MS) {
        return;
      }
      syncState.recentToastKeys.set(dedupKey, now);
      if (syncState.recentToastKeys.size > 40) {
        for (const [k, ts] of syncState.recentToastKeys) {
          if (now - ts >= TOAST_DEDUP_WINDOW_MS) syncState.recentToastKeys.delete(k);
        }
      }

      const id = `toast-${now}-${Math.random().toString(36).slice(2, 7)}`;
      set((state) => {
        const kept = state.toasts.filter((t) => t.dedupKey !== dedupKey).slice(-(MAX_TOASTS - 1));
        const keptIds = new Set(kept.map((t) => t.id));
        for (const prev of state.toasts) {
          if (!keptIds.has(prev.id)) clearToastTimer(prev.id);
        }
        return {
          toasts: [...kept, { ...toast, id, dedupKey }],
        };
      });
      // 错误提示常驻到手动关闭；其余按 TOAST_DURATION_MS 计时，暂停期间推来的先不计时
      if (toast.tone !== 'error' && typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
        syncState.toastDismissTimers.set(id, { handle: null, remainingMs: TOAST_DURATION_MS, startedAt: 0 });
        if (!syncState.toastsPaused) startToastTimer(id, get().dismissToast);
      }
    },

    dismissToast: (id) => {
      clearToastTimer(id);
      set((state) => ({ toasts: state.toasts.filter((t) => t.id !== id) }));
    },

    pauseToasts: () => {
      syncState.toastsPaused = true;
      const now = Date.now();
      for (const timer of syncState.toastDismissTimers.values()) {
        if (timer.handle === null) continue;
        clearTimeout(timer.handle as ReturnType<typeof setTimeout>);
        timer.handle = null;
        timer.remainingMs = Math.max(0, timer.remainingMs - (now - timer.startedAt));
      }
    },

    resumeToasts: () => {
      syncState.toastsPaused = false;
      for (const id of syncState.toastDismissTimers.keys()) startToastTimer(id, get().dismissToast);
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
        // 通知里的 'patrols' 是跳转目标，不是视图：打开设置里的巡检页签并把焦点交给它
        if (target.view === 'patrols') {
          get().openPatrols();
          set((state) => ({
            explicitPatrolsFocusSeq: nextExplicitPatrolsFocusSeq(state.explicitPatrolsFocusSeq),
          }));
          return;
        }
        if (target.view && VALID_NAV_VIEWS.has(target.view)) {
          set({ activeView: target.view as NavViewId });
        }
      }),
  });
}
