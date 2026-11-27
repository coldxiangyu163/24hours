import { useEffect } from 'react';
import { X } from 'lucide-react';
import { APP_NAME, APP_VERSION } from '@24hours/shared';
import { translate, useI18n, type Locale } from '../../i18n';
import { useAppStore } from '../../store/appStore';

export interface ShortcutRow {
  label: string;
  keys: string[];
}

export interface ShortcutSection {
  id: 'navigation' | 'terminal' | 'desktop';
  title: string;
  rows: ShortcutRow[];
}

export function buildShortcutSections(options: {
  isMac: boolean;
  isElectron: boolean;
  locale?: Locale;
}): ShortcutSection[] {
  const { isMac, isElectron, locale = 'en' } = options;
  const mod = isMac ? '⌘' : 'Ctrl+';

  const sections: ShortcutSection[] = [
    {
      id: 'navigation',
      title: translate(locale, 'shortcuts.sectionNavigation'),
      rows: [
        { label: translate(locale, 'palette.title'), keys: [`${mod}K`] },
        { label: translate(locale, 'shortcuts.switchTopTab'), keys: [`${mod}1–9`] },
        { label: translate(locale, 'shortcuts.prevNextTab'), keys: ['Alt+[', 'Alt+]'] },
        { label: translate(locale, 'shortcuts.switchWorkspace'), keys: ['Alt+1–9'] },
        {
          label: translate(locale, 'shortcuts.toggleSidebar'),
          keys: [isMac ? '⇧⌘B' : 'Ctrl+Shift+B'],
        },
        { label: translate(locale, 'nav.settings'), keys: [`${mod},`] },
      ],
    },
    {
      id: 'terminal',
      title: translate(locale, 'shortcuts.sectionTerminal'),
      rows: [
        {
          label: translate(locale, 'shortcuts.toggleHandoffDock'),
          keys: [isMac ? '⇧⌘J' : 'Ctrl+Shift+J'],
        },
        {
          label: translate(locale, 'shortcuts.togglePaneZoom'),
          keys: [isMac ? '⇧⌘Z' : 'Ctrl+Shift+Z'],
        },
        {
          label: translate(locale, 'shortcuts.toggleChangesDrawer'),
          keys: [isMac ? '⇧⌘D' : 'Ctrl+Shift+D'],
        },
        { label: translate(locale, 'shortcuts.searchScrollback'), keys: [`${mod}F`] },
        {
          label: translate(locale, 'shortcuts.terminalFontSize'),
          keys: [`${mod}=`, `${mod}-`, `${mod}0`],
        },
        {
          label: translate(locale, 'shortcuts.copyPaste'),
          keys: isMac ? ['⌘C', '⌘V'] : ['Ctrl+Shift+C', 'Ctrl+Shift+V'],
        },
        { label: translate(locale, 'shortcuts.sendSigint'), keys: ['Ctrl+C'] },
      ],
    },
  ];

  if (isElectron) {
    sections.push({
      id: 'desktop',
      title: translate(locale, 'shortcuts.sectionDesktop'),
      rows: [
        { label: translate(locale, 'shortcuts.quitApp'), keys: [`${mod}Q`] },
        {
          label: translate(locale, 'shortcuts.toggleFullscreen'),
          keys: [isMac ? '⌃⌘F' : 'F11'],
        },
        {
          label: translate(locale, 'shortcuts.toggleDevTools'),
          keys: isMac ? ['⌥⌘I'] : ['F12', 'Ctrl+Shift+I'],
        },
      ],
    });
  }

  return sections;
}

export function handleShortcutsModalKeyDown(
  e: Pick<KeyboardEvent, 'key' | 'preventDefault'>,
  close: () => void,
): boolean {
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

export function ShortcutsAboutModal({
  open: openProp,
  onClose,
}: ShortcutsAboutModalProps = {}) {
  const { locale, t } = useI18n();
  const storeOpen = useAppStore((s) => s.shortcutsModalOpen);
  const setStoreOpen = useAppStore((s) => s.setShortcutsModalOpen);
  const open = openProp ?? storeOpen;
  const close = onClose ?? (() => setStoreOpen(false));

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      handleShortcutsModalKeyDown(e, close);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, close]);

  if (!open) return null;

  const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
  const isElectron = Boolean(bridge?.isElectron || bridge?.versions?.electron);
  const isMac =
    bridge?.platform === 'darwin' ||
    (typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform));
  const versionLabel = bridge?.version || APP_VERSION;

  const runtimeVersions = [
    bridge?.versions?.electron ? `Electron ${bridge.versions.electron}` : null,
    bridge?.versions?.chrome ? `Chrome ${bridge.versions.chrome}` : null,
    bridge?.versions?.node ? `Node ${bridge.versions.node}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const sections = buildShortcutSections({ isMac, isElectron, locale });

  return (
    <div
      data-testid="shortcuts-about-modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('palette.shortcutsAbout')}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 px-3 backdrop-blur-xs sm:px-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="flex max-h-[84vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3.5">
          <div className="flex min-w-0 items-center gap-3">
            <img src="./favicon.svg" alt="" className="h-7 w-7 shrink-0 rounded-md" />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
                  {APP_NAME}
                </h2>
                <span className="font-mono-code tabular-nums rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-[var(--text-secondary)]">
                  v{versionLabel}
                </span>
              </div>
              <p className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                {isElectron
                  ? runtimeVersions
                    ? t('shortcuts.electronDesktopWithVersions', { versions: runtimeVersions })
                    : t('shortcuts.electronDesktop')
                  : t('shortcuts.webClient')}
              </p>
            </div>
          </div>

          <button
            type="button"
            data-testid="shortcuts-about-close"
            onClick={close}
            aria-label={t('shortcuts.closeAria')}
            className="rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Grouped Shortcut Reference */}
        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3.5">
          {sections.map((section) => (
            <section key={section.id} className="space-y-1.5">
              <h3 className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {section.title}
              </h3>
              <div className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/35">
                {section.rows.map((row) => (
                  <div
                    key={row.label}
                    className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                  >
                    <span className="min-w-0 text-[var(--text-secondary)]">{row.label}</span>
                    <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                      {row.keys.map((combo, idx) => (
                        <span key={combo} className="inline-flex items-center gap-1">
                          {idx > 0 && (
                            <span className="text-[10px] text-[var(--text-faint)]">/</span>
                          )}
                          <kbd className="font-mono-code rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-[var(--text-primary)]">
                            {combo}
                          </kbd>
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-[var(--border-subtle)] bg-[var(--bg-rail)] px-4 py-2 text-[11px] text-[var(--text-muted)]">
          <span className="min-w-0 truncate">
            {isElectron ? t('shortcuts.footerElectron') : t('shortcuts.footerWeb')}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1">
            <kbd className="font-mono-code rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] leading-none text-[var(--text-secondary)]">
              Esc
            </kbd>
            <span>{t('common.close')}</span>
          </span>
        </div>
      </div>
    </div>
  );
}
