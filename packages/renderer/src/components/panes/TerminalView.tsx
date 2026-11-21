import { useEffect, useRef } from 'react';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { wsClient } from '../../api/ws';
import { useAppStore, type ThemeMode } from '../../store/appStore';

const DARK_XTERM_THEME: ITheme = {
  background: '#0a0d14',
  foreground: '#e4eaf5',
  cursor: '#34d399',
  cursorAccent: '#0a0d14',
  selectionBackground: 'rgba(52, 211, 153, 0.25)',
  black: '#161b26',
  red: '#f87171',
  green: '#34d399',
  yellow: '#fbbf24',
  blue: '#60a5fa',
  magenta: '#c084fc',
  cyan: '#22d3ee',
  white: '#d4dce8',
  brightBlack: '#52607a',
  brightRed: '#fca5a5',
  brightGreen: '#6ee7b7',
  brightYellow: '#fcd34d',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#67e8f9',
  brightWhite: '#f8fafc',
};

const LIGHT_XTERM_THEME: ITheme = {
  background: '#ffffff',
  foreground: '#1e293b',
  cursor: '#059669',
  cursorAccent: '#ffffff',
  selectionBackground: 'rgba(16, 185, 129, 0.2)',
  black: '#0f172a',
  red: '#dc2626',
  green: '#059669',
  yellow: '#d97706',
  blue: '#2563eb',
  magenta: '#9333ea',
  cyan: '#0891b2',
  white: '#e2e8f0',
  brightBlack: '#64748b',
  brightRed: '#ef4444',
  brightGreen: '#10b981',
  brightYellow: '#f59e0b',
  brightBlue: '#3b82f6',
  brightMagenta: '#a855f7',
  brightCyan: '#06b6d4',
  brightWhite: '#0f172a',
};

function getXtermTheme(theme: ThemeMode): ITheme {
  return theme === 'light' ? LIGHT_XTERM_THEME : DARK_XTERM_THEME;
}

interface TerminalViewProps {
  paneId: string;
  isFocused: boolean;
  onFocus: () => void;
}

export function TerminalView({ paneId, isFocused, onFocus }: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const lastSizeRef = useRef<{ cols: number; rows: number }>({ cols: 0, rows: 0 });
  const theme = useAppStore((s) => s.theme);

  // Initialize xterm instance, addons, ResizeObserver, and WS PTY subscription
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const term = new Terminal({
      fontFamily:
        "'JetBrains Mono', 'SFMono-Regular', Menlo, Monaco, Consolas, 'Liberation Mono', monospace",
      fontSize: 12.5,
      lineHeight: 1.32,
      cursorBlink: true,
      cursorStyle: 'bar',
      scrollback: 5000,
      allowProposedApi: true,
      theme: getXtermTheme(useAppStore.getState().theme),
    });

    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon((_event, uri) => {
      if (window.twentyFourHours?.openExternal) {
        void window.twentyFourHours.openExternal(uri);
      } else {
        window.open(uri, '_blank', 'noopener,noreferrer');
      }
    });

    term.loadAddon(fitAddon);
    term.loadAddon(webLinksAddon);
    term.open(container);

    // Optional WebGL accelerator with silent DOM/Canvas fallback (critical for headless Chromium)
    let webglAddon: WebglAddon | null = null;
    try {
      webglAddon = new WebglAddon();
      webglAddon.onContextLoss(() => {
        try {
          webglAddon?.dispose();
        } catch {
          // ignore
        }
        webglAddon = null;
      });
      term.loadAddon(webglAddon);
    } catch {
      webglAddon = null;
    }

    termRef.current = term;
    fitRef.current = fitAddon;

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
      } catch {
        // ignore layout race
      }
    };

    const rafId = window.requestAnimationFrame(doFit);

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
        term.write(chunk);
      }
    });

    return () => {
      window.cancelAnimationFrame(rafId);
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      observer.disconnect();
      dataDisposable.dispose();
      unsubscribePty();
      try {
        webglAddon?.dispose();
      } catch {
        // ignore
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      lastSizeRef.current = { cols: 0, rows: 0 };
    };
  }, [paneId]);

  // Sync dark/light color theme dynamically without recreating PTY terminal
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = getXtermTheme(theme);
    }
  }, [theme]);

  // Focus terminal when focused externally (e.g. clicking top status pill)
  useEffect(() => {
    if (isFocused && termRef.current) {
      termRef.current.focus();
      try {
        fitRef.current?.fit();
      } catch {
        // ignore
      }
    }
  }, [isFocused]);

  return (
    <div
      ref={containerRef}
      data-testid={`terminal-pane-${paneId}`}
      onMouseDown={onFocus}
      className="h-full w-full overflow-hidden bg-[var(--bg-terminal)]"
    />
  );
}
