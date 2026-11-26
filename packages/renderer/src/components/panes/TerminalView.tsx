import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, ChevronDown, ChevronUp, X } from 'lucide-react';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { wsClient } from '../../api/ws';
import { useI18n } from '../../i18n';
import { useAppStore, type ThemeMode } from '../../store/appStore';
import { copyToClipboard } from '../../utils/format';

// Byte-identical to --bg-terminal in packages/renderer/src/index.css (.dark)
const DARK_XTERM_THEME: ITheme = {
  background: '#0a0a0c',
  foreground: '#e4e4e7',
  cursor: '#34d399',
  cursorAccent: '#0a0a0c',
  selectionBackground: 'rgba(16, 185, 129, 0.28)',
  black: '#18181b',
  red: '#f87171',
  green: '#34d399',
  yellow: '#fbbf24',
  blue: '#60a5fa',
  magenta: '#c084fc',
  cyan: '#22d3ee',
  white: '#d4d4d8',
  brightBlack: '#71717a',
  brightRed: '#fca5a5',
  brightGreen: '#6ee7b7',
  brightYellow: '#fcd34d',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#67e8f9',
  brightWhite: '#f4f4f6',
};

// Byte-identical to --bg-terminal in packages/renderer/src/index.css (:root)
// Deepened ANSI palette for WCAG AA contrast on #fafafa paper light canvas
const LIGHT_XTERM_THEME: ITheme = {
  background: '#fafafa',
  foreground: '#18181b',
  cursor: '#059669',
  cursorAccent: '#fafafa',
  selectionBackground: 'rgba(5, 150, 105, 0.20)',
  black: '#18181b',
  red: '#b91c1c',
  green: '#047857',
  yellow: '#b45309',
  blue: '#1d4ed8',
  magenta: '#7e22ce',
  cyan: '#0e7490',
  white: '#52525b',
  brightBlack: '#52525b',
  brightRed: '#dc2626',
  brightGreen: '#057a55',
  brightYellow: '#a16207',
  brightBlue: '#2563eb',
  brightMagenta: '#9333ea',
  brightCyan: '#0c7792',
  brightWhite: '#09090b',
};

const SEARCH_DECORATIONS_DARK: NonNullable<ISearchOptions['decorations']> = {
  matchBackground: '#27272a',
  matchBorder: '#52525b',
  matchOverviewRuler: '#52525b',
  activeMatchBackground: '#10b981',
  activeMatchBorder: '#34d399',
  activeMatchColorOverviewRuler: '#34d399',
};

const SEARCH_DECORATIONS_LIGHT: NonNullable<ISearchOptions['decorations']> = {
  matchBackground: '#e4e4e7',
  matchBorder: '#a1a1aa',
  matchOverviewRuler: '#a1a1aa',
  activeMatchBackground: '#059669',
  activeMatchBorder: '#047857',
  activeMatchColorOverviewRuler: '#047857',
};

function getXtermTheme(theme: ThemeMode): ITheme {
  return theme === 'light' ? LIGHT_XTERM_THEME : DARK_XTERM_THEME;
}

function getSearchDecorations(theme: ThemeMode): NonNullable<ISearchOptions['decorations']> {
  return theme === 'light' ? SEARCH_DECORATIONS_LIGHT : SEARCH_DECORATIONS_DARK;
}

export const DEFAULT_TERMINAL_SCROLLBACK = 3000;

export function shouldAttachWebgl(ctx: {
  isPaneVisible: boolean;
  isDocumentVisible: boolean;
  webglUnsupported: boolean;
}): boolean {
  return ctx.isPaneVisible && ctx.isDocumentVisible && !ctx.webglUnsupported;
}

function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

function readDocumentVisible(): boolean {
  if (typeof document === 'undefined') return true;
  return !document.hidden;
}

export interface TerminalViewProps {
  paneId: string;
  isFocused: boolean;
  isPaneVisible?: boolean;
  layoutKey?: string;
  searchRequestSeq?: number;
  onFocus: () => void;
}

export function TerminalView({
  paneId,
  isFocused,
  isPaneVisible = true,
  layoutKey,
  searchRequestSeq = 0,
  onFocus,
}: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const webglAddonRef = useRef<WebglAddon | null>(null);
  const webglUnsupportedRef = useRef<boolean>(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const scheduleFitRef = useRef<(() => void) | null>(null);
  const lastSizeRef = useRef<{ cols: number; rows: number }>({ cols: 0, rows: 0 });

  const { t } = useI18n();
  const theme = useAppStore((s) => s.theme);
  const terminalFontSize = useAppStore((s) => s.terminalFontSize ?? 13);

  const [isDocumentVisible, setIsDocumentVisible] = useState<boolean>(readDocumentVisible);
  const effectivelyVisible = isPaneVisible && isDocumentVisible;
  const effectivelyVisibleRef = useRef<boolean>(effectivelyVisible);
  effectivelyVisibleRef.current = effectivelyVisible;

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      setIsDocumentVisible(!document.hidden);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [searchMatch, setSearchMatch] = useState<{ index: number; count: number }>({
    index: -1,
    count: 0,
  });
  const [scrolledUp, setScrolledUp] = useState(false);

  const openSearch = useCallback(() => {
    setSearchOpen(true);
    window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, []);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchMatch({ index: -1, count: 0 });
    try {
      searchAddonRef.current?.clearDecorations();
    } catch {
      // ignore
    }
    termRef.current?.focus();
  }, []);

  const runSearch = useCallback(
    (
      direction: 'next' | 'prev',
      queryOverride?: string,
      caseOverride?: boolean,
      incremental = false,
    ) => {
      const addon = searchAddonRef.current;
      if (!addon) return;
      const q = queryOverride ?? searchQuery;
      const cs = caseOverride ?? caseSensitive;
      if (!q) {
        addon.clearDecorations();
        setSearchMatch({ index: -1, count: 0 });
        return;
      }
      const options: ISearchOptions = {
        caseSensitive: cs,
        incremental,
        decorations: getSearchDecorations(useAppStore.getState().theme),
      };
      const found =
        direction === 'prev' ? addon.findPrevious(q, options) : addon.findNext(q, options);
      if (!found) {
        setSearchMatch({ index: -1, count: 0 });
      }
    },
    [caseSensitive, searchQuery],
  );

  // Open search overlay when requested from PaneCard header Search button
  useEffect(() => {
    if (searchRequestSeq > 0) {
      openSearch();
    }
  }, [searchRequestSeq, openSearch]);

  // Initialize xterm instance, addons, shortcuts, ResizeObserver, and WS PTY subscription
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const initialState = useAppStore.getState();
    const term = new Terminal({
      fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, monospace",
      fontSize: initialState.terminalFontSize ?? 13,
      lineHeight: 1.32,
      cursorBlink: effectivelyVisibleRef.current,
      cursorStyle: 'bar',
      scrollback: DEFAULT_TERMINAL_SCROLLBACK,
      allowProposedApi: true,
      theme: getXtermTheme(initialState.theme),
    });

    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    const webLinksAddon = new WebLinksAddon((_event, uri) => {
      if (window.twentyFourHours?.openExternal) {
        void window.twentyFourHours.openExternal(uri);
      } else {
        window.open(uri, '_blank', 'noopener,noreferrer');
      }
    });

    term.loadAddon(fitAddon);
    term.loadAddon(searchAddon);
    term.loadAddon(webLinksAddon);
    term.open(container);

    termRef.current = term;
    fitRef.current = fitAddon;
    searchAddonRef.current = searchAddon;

    const syncScrollState = () => {
      try {
        const buf = term.buffer.active;
        const awayFromBottom = buf.baseY > 0 && buf.viewportY < buf.baseY;
        setScrolledUp((prev) => (prev === awayFromBottom ? prev : awayFromBottom));
      } catch {
        // ignore buffer inspection errors during dispose
      }
    };

    const doFit = () => {
      if (!container.offsetWidth || !container.offsetHeight) return;
      try {
        fitAddon.fit();
        const cols = term.cols;
        const rows = term.rows;
        if (
          cols > 1 &&
          rows > 1 &&
          (cols !== lastSizeRef.current.cols || rows !== lastSizeRef.current.rows)
        ) {
          lastSizeRef.current = { cols, rows };
          wsClient.sendResize(paneId, cols, rows);
        }
        syncScrollState();
      } catch {
        // ignore layout race
      }
    };

    let pendingRaf: number | null = null;
    const scheduleFit = () => {
      if (pendingRaf !== null) window.cancelAnimationFrame(pendingRaf);
      pendingRaf = window.requestAnimationFrame(() => {
        pendingRaf = null;
        doFit();
      });
    };
    scheduleFitRef.current = scheduleFit;
    scheduleFit();

    // Cross-platform terminal keyboard shortcuts
    const isMac = isMacPlatform();
    term.attachCustomKeyEventHandler((event) => {
      const key = event.key.toLowerCase();
      const isKeyDown = event.type === 'keydown';

      // Cmd+F on macOS; Ctrl+F / Cmd+F on Linux & Windows -> open terminal search bar
      const searchMod = isMac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey || event.metaKey;
      if (searchMod && !event.altKey && !event.shiftKey && key === 'f') {
        if (isKeyDown) {
          event.preventDefault();
          event.stopPropagation();
          openSearch();
        }
        return false;
      }

      // Cmd/Ctrl + (= / + / - / 0) -> terminal font size zoom / reset
      const zoomMod = isMac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey || event.metaKey;
      if (zoomMod && !event.altKey) {
        if (event.key === '=' || event.key === '+') {
          if (isKeyDown) {
            event.preventDefault();
            event.stopPropagation();
            useAppStore.getState().adjustTerminalFontSize?.(1);
          }
          return false;
        }
        if (event.key === '-' || event.key === '_') {
          if (isKeyDown) {
            event.preventDefault();
            event.stopPropagation();
            useAppStore.getState().adjustTerminalFontSize?.(-1);
          }
          return false;
        }
        if (event.key === '0' && !event.shiftKey) {
          if (isKeyDown) {
            event.preventDefault();
            event.stopPropagation();
            useAppStore.getState().resetTerminalFontSize?.();
          }
          return false;
        }
      }

      // Non-macOS clipboard & SIGINT guarantees
      if (!isMac) {
        // Ctrl+Shift+C -> copy terminal selection
        if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && key === 'c') {
          if (isKeyDown) {
            event.preventDefault();
            const selection = term.getSelection();
            if (selection) {
              void copyToClipboard(selection);
            }
          }
          return false;
        }

        // Ctrl+Shift+V -> paste clipboard text to PTY (respecting bracketed paste via term.paste)
        if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && key === 'v') {
          if (isKeyDown) {
            event.preventDefault();
            if (navigator.clipboard?.readText) {
              void navigator.clipboard
                .readText()
                .then((text) => {
                  if (text) {
                    term.paste(text);
                  }
                })
                .catch(() => {
                  // ignore clipboard read permission errors
                });
            }
          }
          return false;
        }

        // Bare Ctrl+C with no selection MUST always pass through to xterm as SIGINT (\x03)
        if (event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && key === 'c') {
          if (!term.hasSelection()) {
            return true;
          }
          return true;
        }
      }

      return true;
    });

    const searchResultsDisposable = searchAddon.onDidChangeResults((ev) => {
      setSearchMatch({ index: ev.resultIndex, count: ev.resultCount });
    });

    const scrollDisposable = term.onScroll(() => {
      syncScrollState();
    });

    const writeParsedDisposable = term.onWriteParsed(() => {
      syncScrollState();
    });

    let resizeTimer: number | null = null;
    const observer = new ResizeObserver(() => {
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        doFit();
      }, 45);
    });
    observer.observe(container);

    const dataDisposable = term.onData((data) => {
      wsClient.sendInput(paneId, data, true);
    });

    let hasOutput = false;
    const unsubscribePty = wsClient.subscribePane(paneId, (chunk, _seq, isReplay) => {
      if (isReplay && hasOutput) {
        term.reset();
      }
      if (chunk.length > 0) {
        hasOutput = true;
        term.write(chunk, syncScrollState);
      }
    });

    return () => {
      if (pendingRaf !== null) window.cancelAnimationFrame(pendingRaf);
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      scheduleFitRef.current = null;
      observer.disconnect();
      searchResultsDisposable.dispose();
      scrollDisposable.dispose();
      writeParsedDisposable.dispose();
      dataDisposable.dispose();
      unsubscribePty();
      try {
        searchAddon.clearDecorations();
        searchAddon.dispose();
      } catch {
        // ignore
      }
      try {
        webglAddonRef.current?.dispose();
      } catch {
        // ignore
      }
      webglAddonRef.current = null;
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      searchAddonRef.current = null;
      lastSizeRef.current = { cols: 0, rows: 0 };
    };
  }, [paneId, openSearch]);

  // Attach WebGL renderer & cursor blink ONLY while both the pane and window are visible.
  // Releasing WebGL when hidden frees GPU/renderer memory and prevents hitting Chromium's
  // per-page WebGL context ceiling across multi-tab / multi-pane workspaces.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;

    term.options.cursorBlink = effectivelyVisible;

    const detachWebgl = () => {
      const active = webglAddonRef.current;
      if (!active) return;
      webglAddonRef.current = null;
      try {
        active.dispose();
      } catch {
        // ignore dispose races
      }
    };

    if (
      !shouldAttachWebgl({
        isPaneVisible,
        isDocumentVisible,
        webglUnsupported: webglUnsupportedRef.current,
      })
    ) {
      detachWebgl();
      return;
    }

    if (webglAddonRef.current) {
      return;
    }

    let cancelled = false;
    const rafId = window.requestAnimationFrame(() => {
      if (cancelled || termRef.current !== term || webglAddonRef.current) return;
      if (webglUnsupportedRef.current) return;

      try {
        const addon = new WebglAddon();
        addon.onContextLoss(() => {
          if (webglAddonRef.current === addon) {
            webglAddonRef.current = null;
          }
          try {
            addon.dispose();
          } catch {
            // ignore
          }
        });
        term.loadAddon(addon);
        webglAddonRef.current = addon;
      } catch {
        // Silent DOM/Canvas fallback (critical for headless Chromium or GPU-less environments)
        webglUnsupportedRef.current = true;
        webglAddonRef.current = null;
      }
    });

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
    };
  }, [paneId, isPaneVisible, isDocumentVisible, effectivelyVisible]);

  // Sync dark/light color theme dynamically without recreating PTY terminal
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = getXtermTheme(theme);
    }
  }, [theme]);

  // Reactively apply terminalFontSize zoom without recreating PTY terminal
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (term.options.fontSize !== terminalFontSize) {
      term.options.fontSize = terminalFontSize;
      scheduleFitRef.current?.();
    }
  }, [terminalFontSize]);

  // Auto-fit cleanly whenever pane becomes visible or split layout/ratios change
  useEffect(() => {
    if (!isPaneVisible) return;
    scheduleFitRef.current?.();
  }, [isPaneVisible, layoutKey]);

  // Focus terminal when focused externally (e.g. clicking top status pill)
  useEffect(() => {
    if (isFocused && isPaneVisible && termRef.current && !searchOpen) {
      termRef.current.focus();
      scheduleFitRef.current?.();
    }
  }, [isFocused, isPaneVisible, searchOpen]);

  const matchLabel = !searchQuery
    ? ''
    : searchMatch.count > 0 && searchMatch.index >= 0
      ? `${searchMatch.index + 1}/${searchMatch.count}`
      : '0/0';

  return (
    <div className="relative h-full w-full overflow-hidden bg-[var(--bg-terminal)]">
      <div
        ref={containerRef}
        data-testid={`terminal-pane-${paneId}`}
        onMouseDown={onFocus}
        className="h-full w-full overflow-hidden bg-[var(--bg-terminal)]"
      />

      {/* Floating Search Overlay (Cmd/Ctrl+F) */}
      {searchOpen && (
        <div
          data-testid="terminal-search-bar"
          onMouseDown={(e) => e.stopPropagation()}
          className="absolute top-2 right-2 z-20 flex max-w-[calc(100%-1rem)] items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)]/95 px-2 py-1 shadow-lg backdrop-blur-xs"
        >
          <input
            ref={searchInputRef}
            type="text"
            data-testid="terminal-search-input"
            value={searchQuery}
            onChange={(e) => {
              const next = e.target.value;
              setSearchQuery(next);
              runSearch('next', next, caseSensitive, true);
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'f') {
                e.preventDefault();
                searchInputRef.current?.select();
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                closeSearch();
              } else if (e.key === 'Enter') {
                e.preventDefault();
                runSearch(e.shiftKey ? 'prev' : 'next');
              }
            }}
            placeholder={t('panes.terminal.searchPlaceholder')}
            aria-label={t('panes.terminal.searchPlaceholder')}
            className="w-36 min-w-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-0.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none sm:w-44"
          />

          {matchLabel && (
            <span
              data-testid="terminal-search-count"
              title={t('panes.terminal.matchCountTitle', { label: matchLabel })}
              className="font-mono-code tabular-nums shrink-0 px-1 text-[10px] text-[var(--text-muted)]"
            >
              {matchLabel}
            </span>
          )}

          <button
            type="button"
            data-testid="terminal-search-case"
            aria-pressed={caseSensitive}
            onClick={() => {
              const nextCase = !caseSensitive;
              setCaseSensitive(nextCase);
              if (searchQuery) {
                runSearch('next', searchQuery, nextCase, false);
              }
            }}
            className={`font-mono-code rounded px-1.5 py-0.5 text-[10px] font-semibold transition ${
              caseSensitive
                ? 'bg-[var(--accent-soft)] text-[var(--accent-fg)] ring-1 ring-[var(--accent-border)]'
                : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
            }`}
            title={t('panes.terminal.caseSensitiveTitle')}
          >
            Aa
          </button>

          <button
            type="button"
            data-testid="terminal-search-prev"
            disabled={!searchQuery}
            onClick={() => runSearch('prev')}
            className="rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
            title={t('panes.terminal.prevMatchTitle')}
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            data-testid="terminal-search-next"
            disabled={!searchQuery}
            onClick={() => runSearch('next')}
            className="rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
            title={t('panes.terminal.nextMatchTitle')}
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            data-testid="terminal-search-close"
            onClick={closeSearch}
            className="rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            title={t('panes.terminal.closeSearchTitle')}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Jump to Bottom Floating Pill */}
      {scrolledUp && (
        <button
          type="button"
          data-testid="terminal-jump-bottom"
          onClick={(e) => {
            e.stopPropagation();
            termRef.current?.scrollToBottom();
            setScrolledUp(false);
            termRef.current?.focus();
          }}
          className="absolute bottom-3 right-3 z-10 inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-[var(--border-default)] bg-[var(--bg-surface)]/95 px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] shadow-md backdrop-blur-xs transition hover:border-[var(--accent-border)] hover:bg-[var(--bg-elevated)] hover:text-[var(--accent-fg)]"
          title={t('panes.terminal.jumpBottomTitle')}
        >
          <ArrowDown className="h-3 w-3 text-[var(--accent-fg)]" />
          <span>{t('panes.terminal.jumpBottom')}</span>
        </button>
      )}
    </div>
  );
}
