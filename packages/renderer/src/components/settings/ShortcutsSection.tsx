import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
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
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { SearchInput } from '../ui/input';
import { Notice } from '../ui/notice';
import { PageHeader, SectionLabel } from '../ui/page-header';
import { ToggleButton } from '../ui/toggle-button';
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
      <PageHeader title={t('settings.tab.shortcuts')} subtitle={t('settings.shortcuts.subtitle')} />

      {/* 列表工具栏：左边搜索，右边“全部恢复默认”（改过快捷键才出现） */}
      <div className={settingsToolbarClass}>
        <SearchInput
          ref={searchInputRef}
          data-testid="shortcuts-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('settings.shortcuts.searchPlaceholder')}
          aria-label={t('settings.shortcuts.searchPlaceholder')}
          className="w-full @[26rem]:w-80"
        />
        {customizedCount > 0 && (
          <div className={settingsToolbarEndClass}>
            <Button
              size="lg"
              data-testid="shortcuts-reset-all"
              onClick={() => {
                resetAllShortcuts();
                setRecordingId(null);
                clearFeedback();
              }}
            >
              <RotateCcw aria-hidden="true" />
              <span>{t('settings.shortcuts.resetAll')}</span>
            </Button>
          </div>
        )}
      </div>

      {!hasAnyResults ? (
        <EmptyState
          kind="no-results"
          data-testid="shortcuts-empty"
          title={<span className="[overflow-wrap:anywhere]">{t('settings.shortcuts.emptyTitle', { query: query.trim() })}</span>}
          action={
            <Button
              data-testid="shortcuts-empty-reset"
              onClick={() => {
                setQuery('');
                searchInputRef.current?.focus();
              }}
            >
              {t('settings.shortcuts.emptyReset')}
            </Button>
          }
        />
      ) : (
        <>
          {/* Customizable Groups 1–3 */}
          {visibleCustomizableGroups.map((group) => (
            <div key={group.id} data-testid={`shortcuts-group-${group.id}`} className="space-y-2">
              <SectionLabel className="px-0.5">{group.title}</SectionLabel>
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
                          <span className="block wrap-anywhere text-12 font-medium text-[var(--text-primary)]">
                            {label}
                          </span>
                        </div>

                        <div className="ml-auto flex shrink-0 items-center justify-end gap-2">
                          {customized && !isRecording && (
                            <Button
                              data-testid={`shortcut-reset-${id}`}
                              onClick={() => {
                                resetShortcutBinding(id);
                                clearFeedback();
                                triggerRefs.current[id]?.focus?.({ preventScroll: true });
                              }}
                              aria-label={t('settings.shortcuts.resetItemAria', { name: label })}
                            >
                              <RotateCcw aria-hidden="true" />
                              <span>{t('settings.shortcuts.resetItem')}</span>
                            </Button>
                          )}

                          {/* 录制开关：按下（正在录制）用中性的选中底，未绑定时只显示弱化文字 */}
                          <ToggleButton
                            ref={(el) => {
                              triggerRefs.current[id] = el;
                            }}
                            pressed={isRecording}
                            data-testid={`shortcut-bind-${id}`}
                            data-recording={isRecording ? 'true' : 'false'}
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
                            className={isRecording ? 'min-w-[7.25rem]' : undefined}
                          >
                            {isRecording ? (
                              <span>{t('settings.shortcuts.pressKeys')}</span>
                            ) : activeShortcut ? (
                              <kbd className="font-mono-code text-12 text-[var(--text-primary)]">{activeShortcut}</kbd>
                            ) : (
                              <span className="text-[var(--text-muted)]">{t('shortcuts.unbound')}</span>
                            )}
                          </ToggleButton>
                        </div>
                      </div>

                      {isRecording && (
                        <div
                          data-testid={`shortcut-recording-hint-${id}`}
                          className="mt-2 flex flex-wrap items-center justify-between gap-2 text-12 text-[var(--text-muted)]"
                        >
                          <span className="min-w-0 wrap-anywhere">
                            {t('settings.shortcuts.recordingHint')}
                          </span>
                          <div className="ml-auto flex shrink-0 items-center gap-1.5">
                            {activeShortcut && (
                              <Button
                                size="sm"
                                data-testid={`shortcut-clear-${id}`}
                                onClick={() => {
                                  setShortcutBinding(id, null);
                                  setPendingConflict(null);
                                  stopRecording(id);
                                }}
                              >
                                {t('settings.shortcuts.clearBinding')}
                              </Button>
                            )}
                            <Button
                              size="sm"
                              data-testid={`shortcut-cancel-record-${id}`}
                              onClick={() => stopRecording(id)}
                            >
                              {t('settings.shortcuts.cancelRecording')}
                            </Button>
                          </div>
                        </div>
                      )}

                      {rowError && (
                        <Notice tone="danger" data-testid={`shortcut-error-${id}`} className="mt-2">
                          <span className="wrap-anywhere">{rowError.message}</span>
                        </Notice>
                      )}

                      {rowConflict && (
                        <Notice
                          tone="warn"
                          data-testid={`shortcut-conflict-${id}`}
                          className="mt-2"
                          action={
                            <>
                              <Button
                                variant="tinted"
                                size="sm"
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
                              >
                                {t('settings.shortcuts.conflictReplace')}
                              </Button>
                              <Button
                                size="sm"
                                data-testid={`shortcut-conflict-cancel-${id}`}
                                onClick={() => {
                                  setPendingConflict(null);
                                  triggerRefs.current[id]?.focus?.({ preventScroll: true });
                                }}
                              >
                                {t('settings.shortcuts.conflictCancel')}
                              </Button>
                            </>
                          }
                        >
                          <span className="wrap-anywhere">
                            {t('settings.shortcuts.conflictMessage', {
                              shortcut: formatShortcutBinding(rowConflict.binding, platform),
                              command: getLabel(rowConflict.conflictActionId),
                            })}
                          </span>
                        </Notice>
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
              <SectionLabel className="px-0.5">{t('settings.shortcuts.group.fixed')}</SectionLabel>
              <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                {visibleFixedItems.map((item) => (
                  <div
                    key={item.id}
                    data-testid={`shortcut-fixed-row-${item.id}`}
                    className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-4 py-3 sm:flex-nowrap"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="block wrap-anywhere text-12 font-medium text-[var(--text-primary)]">
                        {getLabel(item.id)}
                      </span>
                      {item.id === 'switch_top_tab' && (
                        <p
                          data-testid="settings-shortcut-top-tab-hint"
                          className="mt-0.5 text-12 wrap-anywhere text-[var(--text-muted)]"
                        >
                          {topTabHint}
                        </p>
                      )}
                    </div>

                    <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1">
                      {item.keys.map((combo, idx) => (
                        <span key={combo} className="inline-flex items-center gap-1">
                          {idx > 0 && (
                            <span className="text-11 text-[var(--text-faint)]">/</span>
                          )}
                          <kbd className="rounded-sm border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/55 px-2 py-0.5 font-mono-code text-11 font-medium text-[var(--text-secondary)]">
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
