import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, RotateCcw, Search, X } from 'lucide-react';
import {
  CUSTOMIZABLE_SHORTCUT_GROUPS,
  countCustomizedShortcuts,
  findShortcutConflict,
  formatShortcutBinding,
  formatTopBarNumberShortcutHint,
  getEffectiveShortcutLabel,
  getFixedShortcutItems,
  getShortcutActionLabel,
  isShortcutCustomized,
  validateShortcutBinding,
  type CustomizableShortcutId,
  type ShortcutActionId,
  type ShortcutBinding,
  type ShortcutSettingsGroupId,
} from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { detectRendererPlatform } from '../../utils/platform';
import {
  isImeComposingEvent,
  parseRecordedShortcutEvent,
  setShortcutRecordingActive,
} from '../../utils/shortcuts';
import { hasBlockingModalOver, hasOverlayAbove } from '../common/overlayStack';
import { buildWorkspaceTabs, loadWorkspaceTabOrder } from '../panes/splitLayout';
import { settingsToolbarClass, settingsToolbarEndClass } from './settingsStyles';

const ACTION_LABEL_KEYS: Record<ShortcutActionId, TranslationKey> = {
  command_palette: 'palette.title',
  jump_next_attention: 'shortcuts.jumpNextAttention',
  live_panes: 'nav.panes',
  kanban_board: 'shortcuts.kanbanBoard',
  patrols_view: 'nav.patrols',
  settings: 'nav.settings',
  toggle_sidebar: 'shortcuts.toggleSidebar',
  new_task: 'palette.newTask',
  new_patrol: 'palette.newPatrol',
  new_workspace: 'shortcuts.newWorkspace',
  switch_top_tab: 'shortcuts.switchTopTab',
  prev_next_tab: 'shortcuts.prevNextTab',
  switch_workspace: 'shortcuts.switchWorkspace',
  toggle_pane_zoom: 'shortcuts.togglePaneZoom',
  toggle_changes_drawer: 'shortcuts.toggleChangesDrawer',
  toggle_files_drawer: 'shortcuts.toggleFilesDrawer',
  open_commits_drawer: 'palette.openCommitsDrawer',
  search_scrollback: 'shortcuts.searchScrollback',
  terminal_font_size: 'shortcuts.terminalFontSize',
  ui_font_increase: 'palette.uiFontIncrease',
  ui_font_decrease: 'palette.uiFontDecrease',
  ui_font_reset: 'shortcuts.uiFontReset',
  copy_paste: 'shortcuts.copyPaste',
  send_sigint: 'shortcuts.sendSigint',
  quit_app: 'shortcuts.quitApp',
  toggle_fullscreen: 'shortcuts.toggleFullscreen',
  toggle_devtools: 'shortcuts.toggleDevTools',
};

const GROUP_TITLE_KEYS: Record<ShortcutSettingsGroupId, TranslationKey> = {
  views: 'settings.shortcuts.group.views',
  create: 'settings.shortcuts.group.create',
  workspace: 'settings.shortcuts.group.workspace',
  fixed: 'settings.shortcuts.group.fixed',
};

interface ShortcutInlineError {
  id: CustomizableShortcutId;
  message: string;
}

interface ShortcutPendingConflict {
  targetId: CustomizableShortcutId;
  binding: ShortcutBinding;
  conflictActionId: CustomizableShortcutId;
}

export function ShortcutsSection() {
  const { locale, t } = useI18n();
  const shortcutOverrides = useAppStore((s) => s.shortcutOverrides);
  const setShortcutBinding = useAppStore((s) => s.setShortcutBinding);
  const replaceShortcutBinding = useAppStore((s) => s.replaceShortcutBinding);
  const resetShortcutBinding = useAppStore((s) => s.resetShortcutBinding);
  const resetAllShortcuts = useAppStore((s) => s.resetAllShortcuts);
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const workspaceTabOrder = useAppStore((s) => s.workspaceTabOrder);

  const [query, setQuery] = useState('');
  const [recordingId, setRecordingId] = useState<CustomizableShortcutId | null>(null);
  const [inlineError, setInlineError] = useState<ShortcutInlineError | null>(null);
  const [pendingConflict, setPendingConflict] = useState<ShortcutPendingConflict | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const triggerRefs = useRef<Partial<Record<CustomizableShortcutId, HTMLButtonElement | null>>>({});

  const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
  const isElectron = Boolean(bridge?.isElectron);
  const platform = detectRendererPlatform({
    bridge,
    navigatorPlatform: typeof navigator !== 'undefined' ? navigator.platform : undefined,
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
  });
  const isMac = platform === 'darwin';
  const primaryModLabel = isMac ? '⌘' : 'Ctrl';

  const customizedCount = useMemo(
    () => countCustomizedShortcuts(shortcutOverrides),
    [shortcutOverrides],
  );

  const topBarTabs = useMemo(
    () =>
      activeWorkspace
        ? [
            ...buildWorkspaceTabs(
              activeWorkspace.panes,
              workspaceTabOrder[activeWorkspace.id] ?? loadWorkspaceTabOrder(activeWorkspace.id),
            ).map((tab) => tab.label),
            t('nav.board'),
          ]
        : undefined,
    [activeWorkspace, workspaceTabOrder, t],
  );

  const topTabHint = useMemo(
    () => formatTopBarNumberShortcutHint({ platform, locale, topBarTabs }),
    [platform, locale, topBarTabs],
  );

  const getLabel = useCallback(
    (id: ShortcutActionId): string => t(ACTION_LABEL_KEYS[id]),
    [t],
  );

  const clearFeedback = useCallback(() => {
    setInlineError(null);
    setPendingConflict(null);
  }, []);

  const stopRecording = useCallback(
    (restoreFocusFor?: CustomizableShortcutId) => {
      setRecordingId(null);
      setInlineError(null);
      if (restoreFocusFor) {
        triggerRefs.current[restoreFocusFor]?.focus?.({ preventScroll: true });
      }
    },
    [],
  );

  // Capture-phase keydown listener while recording so global shortcuts never fire mid-record
  useEffect(() => {
    if (!recordingId) return;
    setShortcutRecordingActive(true);

    const handleRecordKeyDown = (event: KeyboardEvent) => {
      if (isImeComposingEvent(event)) return;

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();

      const parsed = parseRecordedShortcutEvent(event, isMac);
      if (parsed.kind === 'ignore') return;

      if (parsed.kind === 'cancel') {
        stopRecording(recordingId);
        return;
      }

      if (parsed.kind === 'clear') {
        setShortcutBinding(recordingId, null);
        setPendingConflict(null);
        stopRecording(recordingId);
        return;
      }

      if (parsed.kind === 'ctrl-on-mac') {
        setInlineError({
          id: recordingId,
          message: t('settings.shortcuts.errorCtrlOnMac'),
        });
        return;
      }

      if (parsed.kind === 'unsupported-key') {
        setInlineError({
          id: recordingId,
          message: t('settings.shortcuts.errorUnsupportedKey'),
        });
        return;
      }

      const validated = validateShortcutBinding(parsed.binding, platform);
      if (!validated.ok) {
        let message: string;
        switch (validated.reason) {
          case 'missing_modifier':
            message = t('settings.shortcuts.errorMissingModifier', { mod: primaryModLabel });
            break;
          case 'terminal_conflict':
            message = t('settings.shortcuts.errorTerminalConflict');
            break;
          case 'system_reserved':
            message = t('settings.shortcuts.errorSystemReserved');
            break;
          case 'fixed_shortcut':
            message = t('settings.shortcuts.errorFixedShortcut', {
              command: validated.conflictFixedId
                ? getLabel(validated.conflictFixedId)
                : t('settings.shortcuts.group.fixed'),
            });
            break;
          default:
            message = t('settings.shortcuts.errorUnsupportedKey');
            break;
        }
        setInlineError({ id: recordingId, message });
        return;
      }

      const conflictActionId = findShortcutConflict(
        recordingId,
        validated.binding,
        shortcutOverrides,
      );
      if (conflictActionId) {
        setRecordingId(null);
        setInlineError(null);
        setPendingConflict({
          targetId: recordingId,
          binding: validated.binding,
          conflictActionId,
        });
        return;
      }

      setShortcutBinding(recordingId, validated.binding);
      setPendingConflict(null);
      stopRecording(recordingId);
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      const activeRow = target?.closest?.(`[data-testid="shortcut-row-${recordingId}"]`);
      if (!activeRow) {
        stopRecording();
      }
    };

    const handleWindowBlur = () => {
      stopRecording();
    };

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        stopRecording();
      }
    };

    window.addEventListener('keydown', handleRecordKeyDown, true);
    window.addEventListener('blur', handleWindowBlur);
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      setShortcutRecordingActive(false);
      window.removeEventListener('keydown', handleRecordKeyDown, true);
      window.removeEventListener('blur', handleWindowBlur);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [
    recordingId,
    isMac,
    platform,
    primaryModLabel,
    shortcutOverrides,
    setShortcutBinding,
    stopRecording,
    getLabel,
    t,
  ]);

  // Allow Esc to dismiss an open conflict confirmation prompt cleanly without stealing Esc from foreground overlays
  useEffect(() => {
    if (!pendingConflict || recordingId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposingEvent(event) || event.defaultPrevented) return;
      if (event.key === 'Escape') {
        // 快捷键页在设置浮层里：所在的浮层不算挡住，只有在它上面再打开的浮层或弹窗才让出 Esc
        const section = sectionRef.current;
        if (hasOverlayAbove(section) || hasBlockingModalOver(section)) return;
        event.preventDefault();
        event.stopPropagation();
        const targetId = pendingConflict.targetId;
        setPendingConflict(null);
        triggerRefs.current[targetId]?.focus?.({ preventScroll: true });
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [pendingConflict, recordingId]);

  const normalizedQuery = query.trim().toLowerCase();

  const matchesSearch = useCallback(
    (id: ShortcutActionId, keys: readonly string[], extra?: string): boolean => {
      if (!normalizedQuery) return true;
      const hay = [
        getLabel(id),
        getShortcutActionLabel(id, 'en'),
        getShortcutActionLabel(id, 'zh-CN'),
        ...keys,
        keys.length === 0 ? t('shortcuts.unbound') : '',
        extra ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(normalizedQuery);
    },
    [normalizedQuery, getLabel, t],
  );

  const visibleCustomizableGroups = useMemo(
    () =>
      CUSTOMIZABLE_SHORTCUT_GROUPS.map((group) => ({
        id: group.id,
        title: t(GROUP_TITLE_KEYS[group.id]),
        items: group.items.filter((id) => {
          const label = getEffectiveShortcutLabel(id, platform, shortcutOverrides);
          return matchesSearch(id, label ? [label] : []);
        }),
      })).filter((group) => group.items.length > 0),
    [platform, shortcutOverrides, matchesSearch, t],
  );

  const visibleFixedItems = useMemo(() => {
    const items = getFixedShortcutItems({
      platform,
      runtime: isElectron ? 'electron' : 'browser',
    });
    return items.filter((item) =>
      matchesSearch(
        item.id,
        item.keys,
        item.id === 'switch_top_tab' ? topTabHint : undefined,
      ),
    );
  }, [platform, isElectron, matchesSearch, topTabHint]);

  const hasAnyResults = visibleCustomizableGroups.length > 0 || visibleFixedItems.length > 0;

  return (
    <section
      ref={sectionRef}
      id="settings-shortcuts"
      data-testid="shortcuts-section"
      className="@container space-y-5"
    >
      {/* Header Row */}
      <div className="min-w-0">
        <h3 className="text-base font-semibold leading-6 tracking-[-0.02em] text-[var(--text-primary)]">
          {t('settings.tab.shortcuts')}
        </h3>
        <p className="mt-1 text-xs text-[var(--text-muted)]">
          {t('settings.shortcuts.subtitle')}
        </p>
      </div>

      {/* 列表工具栏：左边搜索，右边“全部恢复默认”（改过快捷键才出现） */}
      <div className={settingsToolbarClass}>
        <div className="relative w-full @[26rem]:w-80">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-faint)]"
          />
          <input
            ref={searchInputRef}
            type="text"
            data-testid="shortcuts-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('settings.shortcuts.searchPlaceholder')}
            aria-label={t('settings.shortcuts.searchPlaceholder')}
            className="focus-ring-inset h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] pl-8 pr-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition focus:border-[var(--accent-fg)]"
          />
          {query.trim().length > 0 && (
            <button
              type="button"
              data-testid="shortcuts-search-clear"
              onClick={() => {
                setQuery('');
                searchInputRef.current?.focus();
              }}
              aria-label={t('settings.shortcuts.clearSearch')}
              className="focus-ring absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
        {customizedCount > 0 && (
          <div className={settingsToolbarEndClass}>
            <button
              type="button"
              data-testid="shortcuts-reset-all"
              onClick={() => {
                resetAllShortcuts();
                setRecordingId(null);
                clearFeedback();
              }}
              className="focus-ring inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]"
            >
              <RotateCcw className="h-3.5 w-3.5 text-[var(--text-muted)]" aria-hidden="true" />
              <span>{t('settings.shortcuts.resetAll')}</span>
            </button>
          </div>
        )}
      </div>

      {!hasAnyResults ? (
        <div
          data-testid="shortcuts-empty"
          className="flex flex-col items-center justify-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-8 text-center"
        >
          <p className="text-xs text-[var(--text-muted)]">
            {t('settings.shortcuts.emptyTitle', { query: query.trim() })}
          </p>
          <button
            type="button"
            data-testid="shortcuts-empty-reset"
            onClick={() => {
              setQuery('');
              searchInputRef.current?.focus();
            }}
            className="focus-ring inline-flex h-7 cursor-pointer items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)]/60 px-2.5 text-[0.6875rem] font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]"
          >
            {t('settings.shortcuts.emptyReset')}
          </button>
        </div>
      ) : (
        <>
          {/* Customizable Groups 1–3 */}
          {visibleCustomizableGroups.map((group) => (
            <div key={group.id} data-testid={`shortcuts-group-${group.id}`} className="space-y-2">
              <h4 className="px-0.5 text-xs font-medium text-[var(--text-secondary)]">
                {group.title}
              </h4>
              <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                {group.items.map((id) => {
                  const label = getLabel(id);
                  const activeShortcut = getEffectiveShortcutLabel(id, platform, shortcutOverrides);
                  const customized = isShortcutCustomized(id, shortcutOverrides);
                  const isRecording = recordingId === id;
                  const rowError = inlineError?.id === id ? inlineError : null;
                  const rowConflict = pendingConflict?.targetId === id ? pendingConflict : null;

                  return (
                    <div
                      key={id}
                      data-testid={`shortcut-row-${id}`}
                      data-customized={customized ? 'true' : 'false'}
                      className="px-4 py-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 sm:flex-nowrap">
                        <div className="min-w-0 flex-1">
                          <span className="block wrap-anywhere text-xs font-medium text-[var(--text-primary)]">
                            {label}
                          </span>
                        </div>

                        <div className="ml-auto flex shrink-0 items-center justify-end gap-2">
                          {customized && !isRecording && (
                            <button
                              type="button"
                              data-testid={`shortcut-reset-${id}`}
                              onClick={() => {
                                resetShortcutBinding(id);
                                clearFeedback();
                                triggerRefs.current[id]?.focus?.({ preventScroll: true });
                              }}
                              aria-label={t('settings.shortcuts.resetItemAria', { name: label })}
                              className="focus-ring inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-md px-2 text-[0.6875rem] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                            >
                              <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
                              <span>{t('settings.shortcuts.resetItem')}</span>
                            </button>
                          )}

                          <button
                            ref={(el) => {
                              triggerRefs.current[id] = el;
                            }}
                            type="button"
                            data-testid={`shortcut-bind-${id}`}
                            data-recording={isRecording ? 'true' : 'false'}
                            aria-pressed={isRecording}
                            aria-label={
                              isRecording
                                ? t('settings.shortcuts.recordingAria', { name: label })
                                : t('settings.shortcuts.editAria', {
                                    name: label,
                                    shortcut: activeShortcut ?? t('shortcuts.unbound'),
                                  })
                            }
                            onClick={() => {
                              clearFeedback();
                              setRecordingId((prev) => (prev === id ? null : id));
                            }}
                            className={
                              isRecording
                                ? 'focus-ring inline-flex h-7 min-w-[7.25rem] shrink-0 cursor-pointer items-center justify-center rounded-md border border-[var(--accent-fg)] bg-[var(--accent-soft)] px-2.5 text-[0.6875rem] font-medium text-[var(--accent-fg)] ring-2 ring-[var(--accent)]/25'
                                : activeShortcut
                                  ? 'focus-ring inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)]/65 px-2.5 transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]'
                                  : 'focus-ring inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-dashed border-[var(--border-default)] bg-transparent px-2.5 text-[0.6875rem] text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]/50 hover:text-[var(--text-primary)]'
                            }
                          >
                            {isRecording ? (
                              <span>{t('settings.shortcuts.pressKeys')}</span>
                            ) : activeShortcut ? (
                              <kbd className="font-mono-code text-[0.6875rem] font-medium leading-none text-[var(--text-primary)]">
                                {activeShortcut}
                              </kbd>
                            ) : (
                              <span>{t('shortcuts.unbound')}</span>
                            )}
                          </button>
                        </div>
                      </div>

                      {isRecording && (
                        <div
                          data-testid={`shortcut-recording-hint-${id}`}
                          className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[0.6875rem] text-[var(--text-muted)]"
                        >
                          <span className="min-w-0 wrap-anywhere">
                            {t('settings.shortcuts.recordingHint')}
                          </span>
                          <div className="ml-auto flex shrink-0 items-center gap-1.5">
                            {activeShortcut && (
                              <button
                                type="button"
                                data-testid={`shortcut-clear-${id}`}
                                onClick={() => {
                                  setShortcutBinding(id, null);
                                  setPendingConflict(null);
                                  stopRecording(id);
                                }}
                                className="focus-ring cursor-pointer rounded px-1.5 py-0.5 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                              >
                                {t('settings.shortcuts.clearBinding')}
                              </button>
                            )}
                            <button
                              type="button"
                              data-testid={`shortcut-cancel-record-${id}`}
                              onClick={() => stopRecording(id)}
                              className="focus-ring cursor-pointer rounded px-1.5 py-0.5 text-[0.6875rem] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                            >
                              {t('settings.shortcuts.cancelRecording')}
                            </button>
                          </div>
                        </div>
                      )}

                      {rowError && (
                        <div
                          role="alert"
                          data-testid={`shortcut-error-${id}`}
                          className="mt-2 flex items-start gap-1.5 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[0.6875rem] leading-snug text-rose-700 dark:text-rose-300"
                        >
                          <AlertCircle
                            className="mt-0.5 h-3.5 w-3.5 shrink-0"
                            aria-hidden="true"
                          />
                          <span className="min-w-0 wrap-anywhere">{rowError.message}</span>
                        </div>
                      )}

                      {rowConflict && (
                        <div
                          role="alert"
                          data-testid={`shortcut-conflict-${id}`}
                          className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-[0.6875rem] leading-snug text-amber-800 dark:text-amber-200"
                        >
                          <div className="flex min-w-0 flex-1 items-start gap-1.5">
                            <AlertTriangle
                              className="mt-0.5 h-3.5 w-3.5 shrink-0"
                              aria-hidden="true"
                            />
                            <span className="min-w-0 wrap-anywhere">
                              {t('settings.shortcuts.conflictMessage', {
                                shortcut: formatShortcutBinding(rowConflict.binding, platform),
                                command: getLabel(rowConflict.conflictActionId),
                              })}
                            </span>
                          </div>
                          <div className="ml-auto flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              data-testid={`shortcut-conflict-replace-${id}`}
                              onClick={() => {
                                replaceShortcutBinding(
                                  id,
                                  rowConflict.binding,
                                  rowConflict.conflictActionId,
                                );
                                setPendingConflict(null);
                                triggerRefs.current[id]?.focus?.({ preventScroll: true });
                              }}
                              className="focus-ring cursor-pointer rounded-md bg-[var(--accent)] px-2 py-0.5 text-[0.6875rem] font-medium text-white transition hover:brightness-110"
                            >
                              {t('settings.shortcuts.conflictReplace')}
                            </button>
                            <button
                              type="button"
                              data-testid={`shortcut-conflict-cancel-${id}`}
                              onClick={() => {
                                setPendingConflict(null);
                                triggerRefs.current[id]?.focus?.({ preventScroll: true });
                              }}
                              className="focus-ring cursor-pointer rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)]"
                            >
                              {t('settings.shortcuts.conflictCancel')}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}

          {/* Group 4: Fixed Terminal & Desktop Shortcuts */}
          {visibleFixedItems.length > 0 && (
            <div data-testid="shortcuts-group-fixed" className="space-y-2">
              <h4 className="px-0.5 text-xs font-medium text-[var(--text-secondary)]">
                {t('settings.shortcuts.group.fixed')}
              </h4>
              <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                {visibleFixedItems.map((item) => (
                  <div
                    key={item.id}
                    data-testid={`shortcut-fixed-row-${item.id}`}
                    className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-4 py-3 sm:flex-nowrap"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="block wrap-anywhere text-xs font-medium text-[var(--text-primary)]">
                        {getLabel(item.id)}
                      </span>
                      {item.id === 'switch_top_tab' && (
                        <p
                          data-testid="settings-shortcut-top-tab-hint"
                          className="mt-0.5 text-[0.6875rem] leading-snug wrap-anywhere text-[var(--text-muted)]"
                        >
                          {topTabHint}
                        </p>
                      )}
                    </div>

                    <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1">
                      {item.keys.map((combo, idx) => (
                        <span key={combo} className="inline-flex items-center gap-1">
                          {idx > 0 && (
                            <span className="text-[0.625rem] text-[var(--text-faint)]">/</span>
                          )}
                          <kbd className="font-mono-code rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/55 px-2 py-1 text-[0.6875rem] font-medium leading-none text-[var(--text-secondary)]">
                            {combo}
                          </kbd>
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
