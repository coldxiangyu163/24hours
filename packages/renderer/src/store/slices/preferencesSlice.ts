import {
  DEFAULT_CUSTOMIZABLE_SHORTCUTS,
  areShortcutBindingsEqual,
  findShortcutConflict,
  normalizeShortcutOverrides,
  validateShortcutBinding,
  type ShortcutOverrides,
  type TeamDraftMode,
} from '@24hours/shared';
import { DEFAULT_UI_FONT_SIZE } from '../../utils/uiFontSize';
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
import { translate } from '../../i18n/translate';
import { isThemePresetId, type ThemePresetId } from '../../theme/presets';
import type { NavViewId } from '../../vite-env';
import { loadShortcutOverrides, saveShortcutOverrides } from '../../utils/shortcuts';
import {
  DEFAULT_TERMINAL_FONT_SIZE,
  DEFAULT_TERMINAL_FONT_WEIGHT,
  DEFAULT_TERMINAL_LINE_HEIGHT,
  DEFAULT_TERMINAL_MIN_CONTRAST,
  STORAGE_KEYS,
  applyLocaleToDocument,
  applyThemeToDocument,
  applyUiFontSizeToDocument,
  clampTerminalFontSize,
  clampTerminalLineHeight,
  clampUiFontSize,
  normalizeTerminalFontWeight,
  normalizeTerminalMinContrast,
  normalizeTerminalRendererMode,
  readStorage,
  resolveInitialTerminalFontSize,
  resolveInitialTerminalFontWeight,
  resolveInitialTerminalLineHeight,
  resolveInitialTerminalMinContrast,
  resolveInitialTerminalRenderer,
  writeStorage,
} from '../storagePrefs';
import {
  MAX_TOASTS,
  TOAST_DEDUP_WINDOW_MS,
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
  | 'terminalFontFamily'
  | 'terminalLineHeight'
  | 'terminalFontWeight'
  | 'terminalMinContrast'
  | 'terminalRenderer'
  | 'explicitPatrolsFocusSeq'
  | 'newWorkspaceModalOpen'
  | 'teamDraftModalMode'
  | 'workspaceSetupPath'
  | 'addMachineModalOpen'
  | 'editingMachine'
  | 'alertsPopoverOpen'
  | 'paneQueueTarget'
  | 'setPaneQueueTarget'
  | 'shortcutsModalOpen'
  | 'shortcutOverrides'
  | 'toasts'
  | 'adapterPreferences'
  | 'setTheme'
  | 'setThemePreset'
  | 'toggleTheme'
  | 'setLocale'
  | 'setActiveView'
  | 'setSettingsTab'
  | 'setSettingsGuardrailsDirty'
  | 'requestSettingsNavigation'
  | 'confirmPendingSettingsNavigation'
  | 'cancelPendingSettingsNavigation'
  | 'openSettingsTab'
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
  | 'openTeamDraftModal'
  | 'closeTeamDraftModal'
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
  | 'handleNotificationTarget'
>;

export function createPreferencesSlice(
  initial: InitialPreferences,
): AppSliceCreator<PreferencesSlice> {
  let alternateThemePreset = initial.alternateThemePreset;

  return (set, get) => ({
    theme: initial.theme,
    themePreset: initial.themePreset,
    locale: initial.locale,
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
    changesDrawerOpen: false,
    companionDrawerTab: 'changes',
    uiFontSize: initial.uiFontSize,
    uiFontFamily: initial.uiFontFamily,
    terminalFontSize: resolveInitialTerminalFontSize(),
    terminalFontFamily: initial.terminalFontFamily,
    terminalLineHeight: resolveInitialTerminalLineHeight(),
    terminalFontWeight: resolveInitialTerminalFontWeight(),
    terminalMinContrast: resolveInitialTerminalMinContrast(),
    terminalRenderer: resolveInitialTerminalRenderer(),
    explicitPatrolsFocusSeq: 0,
    newWorkspaceModalOpen: false,
    teamDraftModalMode: null,
    workspaceSetupPath: '',
    addMachineModalOpen: false,
    editingMachine: null,
    alertsPopoverOpen: false,
    paneQueueTarget: null,
    setPaneQueueTarget: paneQueueTarget => set({ paneQueueTarget }),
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
        ++syncState.navigationSeq;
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

    setNewWorkspaceModalOpen: (newWorkspaceModalOpen, workspaceSetupPath = '') =>
      set({ newWorkspaceModalOpen, workspaceSetupPath }),
    openTeamDraftModal: (mode: TeamDraftMode, workspaceSetupPath = '') =>
      set({ teamDraftModalMode: mode, workspaceSetupPath, newWorkspaceModalOpen: false }),
    closeTeamDraftModal: () => set({ teamDraftModalMode: null, workspaceSetupPath: '' }),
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
          if (!keptIds.has(prev.id)) {
            const prevTimer = syncState.toastDismissTimers.get(prev.id);
            if (prevTimer !== undefined) {
              clearTimeout(prevTimer as ReturnType<typeof setTimeout>);
              syncState.toastDismissTimers.delete(prev.id);
            }
          }
        }
        return {
          toasts: [...kept, { ...toast, id, dedupKey }],
        };
      });
      if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
        const expire = () => {
          const notice = typeof document === 'undefined' ? null : document.getElementById(id);
          if (notice?.matches(':focus-within, :hover')) {
            syncState.toastDismissTimers.set(id, window.setTimeout(expire, 4000));
            return;
          }
          syncState.toastDismissTimers.delete(id);
          get().dismissToast(id);
        };
        syncState.toastDismissTimers.set(id, window.setTimeout(expire, 4000));
      }
    },

    dismissToast: (id) => {
      const timer = syncState.toastDismissTimers.get(id);
      if (timer !== undefined) {
        clearTimeout(timer as ReturnType<typeof setTimeout>);
        syncState.toastDismissTimers.delete(id);
      }
      set((state) => ({ toasts: state.toasts.filter((t) => t.id !== id) }));
    },

    handleNotificationTarget: async (target) => {
      const current = get();
      const daemon = syncState.workspaceTargetSeq;
      if (current.selectedTaskId && (target.taskId !== current.selectedTaskId || target.workspaceId !== current.activeWorkspace?.id)) {
        if (syncState.drawerLeave && !syncState.drawerLeave(() => void navigate())) return;
      }
      return navigate();
      function navigate() {
        if (daemon !== syncState.workspaceTargetSeq) return;
        return current.navigateToWorkspace(target.workspaceId, () => {
          if (daemon !== syncState.workspaceTargetSeq) return;
          const state = get();
          if (target.attentionKind) {
            const exists = target.taskId
              ? state.tasks.some(task => task.id === target.taskId && !task.archived && task.status !== 'done' && !task.mergedSha)
              : state.activeWorkspace?.panes.some(pane => pane.id === target.paneId);
            if (!exists || state.activeWorkspace?.id !== target.workspaceId) {
              state.pushToast({ title: translate(state.locale, 'inbox.gone'), tone: 'info' });
              return;
            }
          }
          if (target.taskId) {
            const action = target.attentionKind === 'requirement' ? 'feedback'
              : target.attentionKind === 'merge_ready' || target.attentionKind === 'merge_recovery' ? 'merge' : null;
            set({ activeView: 'board', selectedTaskId: target.taskId,
              taskDrawerRequest: action ? { taskId: target.taskId, action } : null });
            return;
          }
          set({ selectedTaskId: null, taskDrawerRequest: null });
          if (target.paneId) {
            state.jumpToPane(target.paneId);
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
        });
      }
    },
  });
}
