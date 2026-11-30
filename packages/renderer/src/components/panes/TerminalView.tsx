import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ChevronDown, ChevronUp, X } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { wsClient } from '../../api/ws';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { getSearchDecorations, getThemePreset } from '../../theme/presets';
import { copyToClipboard } from '../../utils/format';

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
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const webglAddonRef = useRef<WebglAddon | null>(null);
  const webglUnsupportedRef = useRef<boolean>(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchFocusFrameRef = useRef<number | null>(null);
  const scheduleFitRef = useRef<((settleLayout?: boolean) => void) | null>(null);
  const resetFitRef = useRef<(() => void) | null>(null);
  const lastSizeRef = useRef<{ cols: number; rows: number }>({ cols: 0, rows: 0 });

  const { t } = useI18n();
  const themePreset = useAppStore((s) => s.themePreset);
  const terminalFontSize = useAppStore((s) => s.terminalFontSize ?? 13);
  const panePid = useAppStore((s) => s.panes.find((pane) => pane.paneId === paneId)?.pid ?? null);
  const paneStatus = useAppStore((s) => s.panes.find((pane) => pane.paneId === paneId)?.status ?? null);
  const paneRunning = paneStatus !== null && paneStatus !== 'exited';
  const previousPaneRef = useRef<{ pid: number | null; running: boolean } | null>(null);

  const [isDocumentVisible, setIsDocumentVisible] = useState<boolean>(readDocumentVisible);
  const effectivelyVisible = isPaneVisible && isDocumentVisible;
  const effectivelyVisibleRef = useRef<boolean>(effectivelyVisible);

  useLayoutEffect(() => {
    // Update at commit and on the visibility event itself, before a socket can replay a hidden pane's size.
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      const documentVisible = readDocumentVisible();
      const visible = isPaneVisible && documentVisible;
      if (effectivelyVisibleRef.current !== visible) {
        effectivelyVisibleRef.current = visible;
        if (visible) {
          scheduleFitRef.current?.(true);
        } else {
          wsClient.clearDesiredResize(paneId);
          resetFitRef.current?.();
        }
      }
      setIsDocumentVisible(documentVisible);
    };
    onVisibilityChange();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [isPaneVisible, paneId]);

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
    if (searchFocusFrameRef.current !== null) window.cancelAnimationFrame(searchFocusFrameRef.current);
    searchFocusFrameRef.current = window.requestAnimationFrame(() => {
      searchFocusFrameRef.current = null;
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
        decorations: getSearchDecorations(useAppStore.getState().themePreset),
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
      theme: getThemePreset(initialState.themePreset).xtermTheme,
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

    let cancelled = false;
    let refreshMetrics = false;
    let resizePending = false;
    const doFit = () => {
      if (cancelled || !effectivelyVisibleRef.current || !container.offsetWidth || !container.offsetHeight) return;
      try {
        if (refreshMetrics) {
          // FitAddon reads xterm's cached cell dimensions. Clearing the atlas alone leaves them stale.
          const core = (term as Terminal & { _core?: { _charSizeService?: { measure(): void } } })._core;
          core?._charSizeService?.measure();
          term.clearTextureAtlas?.();
        }
        fitAddon.fit();
        const cols = term.cols;
        const rows = term.rows;
        if (
          cols > 1 &&
          rows > 1 &&
          (resizePending || cols !== lastSizeRef.current.cols || rows !== lastSizeRef.current.rows)
        ) {
          // A failed send still updates the WS cache, even if the next fit returns to the last sent size.
          resizePending = !wsClient.sendResize(paneId, cols, rows);
          if (!resizePending) lastSizeRef.current = { cols, rows };
        }
        if (refreshMetrics) {
          refreshMetrics = false;
          term.refresh(0, Math.max(0, rows - 1));
        }
        syncScrollState();
      } catch {
        // ignore layout race
      }
    };

    let pendingRaf: number | null = null;
    let resizeTimer: number | null = null;
    let waitForLayout = false;
    const fitFrame = () => {
      pendingRaf = null;
      if (waitForLayout) {
        waitForLayout = false;
        pendingRaf = window.requestAnimationFrame(fitFrame);
        return;
      }
      doFit();
    };
    const scheduleFit = (settleLayout = false) => {
      if (cancelled || !effectivelyVisibleRef.current) return;
      waitForLayout ||= settleLayout;
      pendingRaf ??= window.requestAnimationFrame(fitFrame);
    };
    const resetFit = () => {
      if (pendingRaf !== null) window.cancelAnimationFrame(pendingRaf);
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      pendingRaf = null;
      resizeTimer = null;
      waitForLayout = false;
      resizePending = false;
      lastSizeRef.current = { cols: 0, rows: 0 };
    };
    scheduleFitRef.current = scheduleFit;
    resetFitRef.current = resetFit;
    scheduleFit();

    const fitWithFreshMetrics = () => {
      if (cancelled) return;
      refreshMetrics = true;
      scheduleFit();
    };
    const fonts = document.fonts;
    void fonts?.ready.then(fitWithFreshMetrics);
    fonts?.addEventListener?.('loadingdone', fitWithFreshMetrics);

    let dprQuery: MediaQueryList | undefined;
    const bindDpr = () => {
      dprQuery?.removeEventListener?.('change', onDprChange);
      dprQuery = window.matchMedia?.(`(resolution: ${window.devicePixelRatio}dppx)`);
      dprQuery?.addEventListener?.('change', onDprChange);
    };
    const onDprChange = () => {
      if (cancelled) return;
      bindDpr();
      fitWithFreshMetrics();
    };
    bindDpr();
    const onWindowResize = () => scheduleFit();
    window.addEventListener?.('resize', onWindowResize);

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

    const observer = new ResizeObserver(() => {
      if (cancelled || !effectivelyVisibleRef.current) return;
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        scheduleFit();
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
        term.write(chunk, () => {
          if (cancelled) return;
          syncScrollState();
          if (isReplay) scheduleFit();
        });
      } else if (isReplay) {
        scheduleFit();
      }
    });

    return () => {
      cancelled = true;
      resetFit();
      if (searchFocusFrameRef.current !== null) {
        window.cancelAnimationFrame(searchFocusFrameRef.current);
        searchFocusFrameRef.current = null;
      }
      fonts?.removeEventListener?.('loadingdone', fitWithFreshMetrics);
      dprQuery?.removeEventListener?.('change', onDprChange);
      window.removeEventListener?.('resize', onWindowResize);
      scheduleFitRef.current = null;
      resetFitRef.current = null;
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
      searchAddonRef.current = null;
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
          if (webglAddonRef.current !== addon) return;
          webglAddonRef.current = null;
          try {
            addon.dispose();
          } catch {
            // ignore
          }
          scheduleFitRef.current?.();
        });
        term.loadAddon(addon);
        webglAddonRef.current = addon;
        scheduleFitRef.current?.();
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

  const refreshSearchDecorations = useEffectEvent((term: Terminal) => {
    const addon = searchAddonRef.current;
    if (!searchOpen || !searchQuery || !addon) return;
    const viewportY = term.buffer.active.viewportY;
    // The addon caches highlights by query. Clearing them makes the next search
    // repaint every match and start at the current selection instead of advancing.
    addon.clearDecorations();
    runSearch('next', searchQuery, caseSensitive, true);
    if (term.buffer.active.viewportY !== viewportY) term.scrollToLine(viewportY);
  });

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = getThemePreset(themePreset).xtermTheme;
    refreshSearchDecorations(term);
  }, [themePreset]);

  // Reactively apply terminalFontSize zoom without recreating PTY terminal
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (term.options.fontSize !== terminalFontSize) {
      term.options.fontSize = terminalFontSize;
      scheduleFitRef.current?.();
    }
  }, [terminalFontSize]);

  // Let visibility changes and split layouts reach the DOM before measuring.
  useEffect(() => {
    if (effectivelyVisible) scheduleFitRef.current?.(true);
  }, [effectivelyVisible, layoutKey]);

  useEffect(() => {
    const previous = previousPaneRef.current;
    previousPaneRef.current = { pid: panePid, running: paneRunning };
    if (!previous) return;
    if ((panePid !== null && panePid !== previous.pid) || (paneRunning && !previous.running)) {
      lastSizeRef.current = { cols: 0, rows: 0 };
      scheduleFitRef.current?.();
    }
  }, [panePid, paneRunning]);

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
