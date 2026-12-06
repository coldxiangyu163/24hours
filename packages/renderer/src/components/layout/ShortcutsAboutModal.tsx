import { useRef } from 'react';
import { SlidersHorizontal, X } from 'lucide-react';
import {
  APP_NAME,
  APP_VERSION,
  formatTopBarNumberShortcutHint,
  getSharedShortcutDefinitions,
  resolveShortcutPlatform,
  type ShortcutActionId,
  type ShortcutOverrides,
  type ShortcutPlatform,
  type ShortcutSectionId,
} from '@24hours/shared';
import { translate, useI18n, type Locale, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { detectRendererPlatform } from '../../utils/platform';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { BrandIcon } from '../common/BrandIcon';
import { ModalShell } from '../common/ModalShell';
import { buildWorkspaceTabs, loadWorkspaceTabOrder } from '../panes/splitLayout';

export interface ShortcutRow {
  id: ShortcutActionId;
  label: string;
  description?: string;
  keys: string[];
}

export interface ShortcutSection {
  id: ShortcutSectionId;
  title: string;
  rows: ShortcutRow[];
}

const SECTION_TITLE_KEYS: Record<ShortcutSectionId, TranslationKey> = {
  navigation: 'shortcuts.sectionNavigation',
  terminal: 'shortcuts.sectionTerminal',
  desktop: 'shortcuts.sectionDesktop',
};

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

export function detectBrowserEnvironmentDetails(options: {
  userAgent?: string;
  platform: ShortcutPlatform;
}): string {
  const ua = options.userAgent ?? '';
  let browser = '';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Chrome\//i.test(ua) && !/Chromium\//i.test(ua)) browser = 'Chrome';
  else if (/Chromium\//i.test(ua)) browser = 'Chromium';
  else if (/Safari\//i.test(ua) && !/Chrome|Chromium|Edg/i.test(ua)) browser = 'Safari';

  const os =
    options.platform === 'darwin'
      ? 'macOS'
      : options.platform === 'win32'
        ? 'Windows'
        : 'Linux';

  return browser ? `${browser} · ${os}` : os;
}

export function buildShortcutSections(options: {
  isMac?: boolean;
  platform?: ShortcutPlatform;
  isElectron?: boolean;
  locale?: Locale;
  topBarTabs?: readonly string[];
  overrides?: ShortcutOverrides;
}): ShortcutSection[] {
  const { locale = 'en', isElectron = true, topBarTabs, overrides } = options;
  const platform: ShortcutPlatform =
    options.platform ?? (options.isMac ? 'darwin' : 'linux');
  const runtime = isElectron ? 'electron' : 'browser';
  const definitions = getSharedShortcutDefinitions({ platform, runtime, overrides });

  return definitions.map((section) => ({
    id: section.id,
    title: translate(locale, SECTION_TITLE_KEYS[section.id]),
    rows: section.items.map((item) => ({
      id: item.id,
      label: translate(locale, ACTION_LABEL_KEYS[item.id]),
      ...(item.id === 'switch_top_tab'
        ? {
            description: formatTopBarNumberShortcutHint({
              platform,
              locale,
              topBarTabs,
            }),
          }
        : {}),
      keys: item.keys,
    })),
  }));
}

export function handleShortcutsModalKeyDown(
  e: Pick<KeyboardEvent, 'key' | 'preventDefault'> & { isComposing?: boolean; keyCode?: number },
  close: () => void,
): boolean {
  if (isImeComposingEvent(e)) return false;
  if (e.key === 'Escape') {
    e.preventDefault();
    close();
    return true;
  }
  return false;
}

export interface ShortcutsAboutModalProps {
  open?: boolean;
  onClose?: () => void;
}

export function resolveIsMacPlatform(
  bridgePlatform?: string,
  navigatorPlatform?: string,
): boolean {
  if (typeof bridgePlatform === 'string' && bridgePlatform.trim().length > 0) {
    return resolveShortcutPlatform(bridgePlatform) === 'darwin';
  }
  return resolveShortcutPlatform(navigatorPlatform) === 'darwin';
}

export function ShortcutsAboutModal({
  open: openProp,
  onClose,
}: ShortcutsAboutModalProps = {}) {
  const { locale, t } = useI18n();
  const storeOpen = useAppStore((s) => s.shortcutsModalOpen);
  const setStoreOpen = useAppStore((s) => s.setShortcutsModalOpen);
  const openSettingsTab = useAppStore((s) => s.openSettingsTab);
  const shortcutOverrides = useAppStore((s) => s.shortcutOverrides);
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const workspaceTabOrder = useAppStore((s) => s.workspaceTabOrder);
  const open = openProp ?? storeOpen;
  const close = onClose ?? (() => setStoreOpen(false));
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  if (!open) return null;

  const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
  const isElectron = Boolean(bridge?.isElectron);
  const navigatorPlatform = typeof navigator !== 'undefined' ? navigator.platform : undefined;
  const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : undefined;
  const platform = detectRendererPlatform({
    bridge,
    navigatorPlatform,
    userAgent,
  });
  const versionLabel = bridge?.version || APP_VERSION;

  const runtimeVersions = isElectron
    ? [
        bridge?.versions?.electron ? `Electron ${bridge.versions.electron}` : null,
        bridge?.versions?.chrome ? `Chrome ${bridge.versions.chrome}` : null,
        bridge?.versions?.node ? `Node ${bridge.versions.node}` : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  const browserDetails = !isElectron
    ? detectBrowserEnvironmentDetails({ userAgent, platform })
    : '';
  const runtimeSubtitle = isElectron
    ? runtimeVersions
      ? t('shortcuts.electronDesktopWithVersions', { versions: runtimeVersions })
      : t('shortcuts.electronDesktop')
    : browserDetails
      ? t('shortcuts.webBrowserWithDetails', { details: browserDetails })
      : t('shortcuts.webBrowser');

  const topBarTabs = activeWorkspace
    ? [
        ...buildWorkspaceTabs(
          activeWorkspace.panes,
          workspaceTabOrder[activeWorkspace.id] ?? loadWorkspaceTabOrder(activeWorkspace.id),
        ).map((tab) => tab.label),
        t('nav.board'),
      ]
    : undefined;

  const sections = buildShortcutSections({
    platform,
    isElectron,
    locale,
    topBarTabs,
    overrides: shortcutOverrides,
  });

  return (
    <ModalShell
      open={open}
      onClose={close}
      initialFocusRef={closeBtnRef}
      testId="shortcuts-about-modal"
      ariaLabel={t('palette.shortcutsAbout')}
      backdropClassName="z-50 flex items-center justify-center bg-black/55 px-3 backdrop-blur-xs sm:px-4"
      panelClassName="flex max-h-[84vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3.5">
        <div className="flex min-w-0 items-center gap-3">
          <BrandIcon className="h-7 w-7 shrink-0" />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
                {APP_NAME}
              </h2>
              <span className="font-mono-code tabular-nums rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.65625rem] font-medium leading-none text-[var(--text-secondary)]">
                v{versionLabel}
              </span>
            </div>
            <p
              data-testid="shortcuts-runtime-env"
              className="mt-0.5 text-[0.6875rem] wrap-anywhere text-[var(--text-muted)]"
            >
              {runtimeSubtitle}
            </p>
          </div>
        </div>

        <button
          ref={closeBtnRef}
          type="button"
          data-testid="shortcuts-about-close"
          onClick={close}
          aria-label={t('shortcuts.closeAria')}
          className="focus-ring shrink-0 rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Grouped Shortcut Reference */}
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3.5">
        {sections.map((section) => (
          <section key={section.id} data-testid={`shortcuts-section-${section.id}`} className="space-y-1.5">
            <h3 className="text-[0.625rem] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              {section.title}
            </h3>
            <div className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/35">
              {section.rows.map((row) => (
                <div
                  key={row.id}
                  className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <span className="block wrap-anywhere text-[var(--text-secondary)]">{row.label}</span>
                    {row.description && (
                      <p
                        data-testid={row.id === 'switch_top_tab' ? 'shortcut-top-tab-hint' : undefined}
                        className="mt-0.5 text-[0.6875rem] leading-snug wrap-anywhere text-[var(--text-muted)]"
                      >
                        {row.description}
                      </p>
                    )}
                  </div>
                  <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1">
                    {row.keys.length === 0 ? (
                      <span className="rounded border border-dashed border-[var(--border-subtle)] px-1.5 py-0.5 text-[0.65625rem] leading-none text-[var(--text-faint)]">
                        {t('shortcuts.unbound')}
                      </span>
                    ) : (
                      row.keys.map((combo, idx) => (
                        <span key={combo} className="inline-flex items-center gap-1">
                          {idx > 0 && (
                            <span className="text-[0.625rem] text-[var(--text-faint)]">/</span>
                          )}
                          <kbd className="font-mono-code rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[0.65625rem] font-medium leading-none text-[var(--text-primary)]">
                            {combo}
                          </kbd>
                        </span>
                      ))
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>

      {/* Footer */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-rail)] px-4 py-2 text-[0.6875rem] text-[var(--text-muted)]">
        <span data-testid="shortcuts-footer-note" className="min-w-0 flex-1 wrap-anywhere">
          {isElectron ? t('shortcuts.footerElectron') : t('shortcuts.footerBrowser')}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-3">
          <button
            type="button"
            data-testid="shortcuts-customize-button"
            onClick={() => {
              close();
              openSettingsTab('shortcuts');
            }}
            className="focus-ring inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[0.6875rem] font-medium text-[var(--accent-fg)] transition hover:bg-[var(--bg-hover)] hover:underline"
          >
            <SlidersHorizontal className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t('shortcuts.customize')}</span>
          </button>
          <span className="inline-flex shrink-0 items-center gap-1">
            <kbd className="font-mono-code rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[0.625rem] leading-none text-[var(--text-secondary)]">
              Esc
            </kbd>
            <span>{t('common.close')}</span>
          </span>
        </div>
      </div>
    </ModalShell>
  );
}
