import { useEffect, useState, type FormEvent } from 'react';
import { Check, ChevronRight, Copy, Info, Keyboard, KeyRound } from 'lucide-react';
import { APP_NAME, APP_VERSION, DEFAULT_DAEMON_URL } from '@24hours/shared';
import { useAppStore } from '../../store/appStore';
import { CopyButton, useCopyFeedback } from '../common/CopyButton';
import { Switch } from '../common/Switch';

const LAN_DAEMON_COMMAND =
  'TWENTYFOUR_HOST=0.0.0.0 TWENTYFOUR_AUTH_TOKEN=<secret> node packages/daemon/dist/index.js';

const INPUT_CLASS =
  'font-mono-code w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition focus:border-[var(--accent)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/20';

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(rawUrl.trim());
  }
}

function formatUptime(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

export function DaemonConnectionSection() {
  const daemonUrl = useAppStore((s) => s.daemonUrl);
  const authToken = useAppStore((s) => s.authToken);
  const health = useAppStore((s) => s.health);
  const wsStatus = useAppStore((s) => s.wsStatus);
  const setDaemonTarget = useAppStore((s) => s.setDaemonTarget);
  const setShortcutsModalOpen = useAppStore((s) => s.setShortcutsModalOpen);
  const pushToast = useAppStore((s) => s.pushToast);

  const [urlInput, setUrlInput] = useState(daemonUrl);
  const [tokenInput, setTokenInput] = useState(authToken);
  const [switching, setSwitching] = useState(false);
  const [loopbackHelpOpen, setLoopbackHelpOpen] = useState(false);

  const baseCopy = useCopyFeedback(2000);
  const authCopy = useCopyFeedback(2000);

  const hasDesktopPrefsBridge = Boolean(
    typeof window !== 'undefined' && window.twentyFourHours?.getDesktopPreferences,
  );
  const [minimizeToTrayOnClose, setMinimizeToTrayOnClose] = useState<boolean>(true);
  const [trayPrefLoading, setTrayPrefLoading] = useState<boolean>(hasDesktopPrefsBridge);
  const [trayPrefSaving, setTrayPrefSaving] = useState<boolean>(false);

  useEffect(() => {
    setUrlInput(daemonUrl);
    setTokenInput(authToken);
  }, [daemonUrl, authToken]);

  useEffect(() => {
    const getPrefs = window.twentyFourHours?.getDesktopPreferences;
    if (!getPrefs) return;
    let active = true;
    setTrayPrefLoading(true);
    void getPrefs()
      .then((prefs) => {
        if (active && typeof prefs?.minimizeToTrayOnClose === 'boolean') {
          setMinimizeToTrayOnClose(prefs.minimizeToTrayOnClose);
        }
      })
      .catch(() => {
        // fallback to default true
      })
      .finally(() => {
        if (active) setTrayPrefLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const isElectron = Boolean(
    window.twentyFourHours?.isElectron || window.twentyFourHours?.versions?.electron,
  );
  const baseShareUrl = `${daemonUrl}/`;
  const trimmedToken = authToken.trim();
  const hasAuthToken = trimmedToken.length > 0;
  const authShareUrl = hasAuthToken
    ? `${daemonUrl}/?token=${encodeURIComponent(trimmedToken)}`
    : baseShareUrl;
  const isLoopback = isLoopbackUrl(daemonUrl);
  const isOnline = Boolean(health?.ok);
  const isWsLive = wsStatus === 'connected';

  const handleCopyBaseUrl = async () => {
    const ok = await baseCopy.copy(baseShareUrl);
    if (!ok) {
      pushToast({
        title: 'Copy failed',
        description: baseShareUrl,
        tone: 'error',
      });
    }
  };

  const handleCopyAuthUrl = async () => {
    const ok = await authCopy.copy(authShareUrl);
    if (!ok) {
      pushToast({
        title: 'Copy failed',
        description: 'Could not copy authenticated link to clipboard.',
        tone: 'error',
      });
    }
  };

  const handleConnect = async (e: FormEvent) => {
    e.preventDefault();
    if (!urlInput.trim()) return;
    setSwitching(true);
    try {
      await setDaemonTarget(urlInput, tokenInput);
    } finally {
      setSwitching(false);
    }
  };

  const handleToggleTrayClose = async (next: boolean) => {
    const setPrefs = window.twentyFourHours?.setDesktopPreferences;
    if (!setPrefs) return;
    const prev = minimizeToTrayOnClose;
    setMinimizeToTrayOnClose(next);
    setTrayPrefSaving(true);
    try {
      const updated = await setPrefs({ minimizeToTrayOnClose: next });
      if (typeof updated?.minimizeToTrayOnClose === 'boolean') {
        setMinimizeToTrayOnClose(updated.minimizeToTrayOnClose);
      }
      pushToast({
        title: next ? 'Minimize to tray enabled (24/7 mode)' : 'Window close will quit app',
        tone: 'info',
      });
    } catch (err) {
      setMinimizeToTrayOnClose(prev);
      pushToast({
        title: 'Failed to update tray preference',
        description: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setTrayPrefSaving(false);
    }
  };

  return (
    <section
      id="settings-daemon"
      data-testid="daemon-connection-section"
      className="scroll-mt-14 space-y-5 lg:scroll-mt-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 sm:flex-nowrap">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
            Remote Access &amp; Daemon
          </h3>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            Connect from MacBook or phone over LAN / Tailscale directly to your 24/7 daemon — zero
            plugin syncing needed.
          </p>
        </div>

        <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs font-medium">
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
              isOnline && isWsLive
                ? 'bg-emerald-500'
                : isOnline
                  ? 'bg-amber-500 animate-pulse'
                  : 'bg-rose-500'
            }`}
          />
          <span
            className={
              isOnline && isWsLive
                ? 'text-[var(--text-secondary)]'
                : isOnline
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-rose-600 dark:text-rose-400'
            }
          >
            {isOnline ? `Connected · WS ${wsStatus}` : 'Disconnected'}
          </span>
        </span>
      </div>

      {/* Shareable Web URL Strip */}
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-[11px] font-medium text-[var(--text-muted)]">
              Web UI / Remote Browser Link
            </div>
            <code className="font-mono-code mt-0.5 block truncate text-xs text-[var(--text-primary)]">
              {baseShareUrl}
            </code>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="copy-base-url"
              data-copied={baseCopy.copied ? 'true' : 'false'}
              onClick={() => void handleCopyBaseUrl()}
              className={`inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 ${
                baseCopy.copied
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-emerald-700 dark:text-emerald-300'
                  : 'border-[var(--border-default)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]'
              }`}
            >
              {baseCopy.copied ? (
                <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              <span>{baseCopy.copied ? 'Copied' : 'Copy Base URL'}</span>
            </button>

            {hasAuthToken && (
              <button
                type="button"
                data-testid="copy-auth-url"
                data-copied={authCopy.copied ? 'true' : 'false'}
                onClick={() => void handleCopyAuthUrl()}
                className={`inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 ${
                  authCopy.copied
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-emerald-700 dark:text-emerald-300'
                    : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
                }`}
              >
                {authCopy.copied ? (
                  <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <KeyRound className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                )}
                <span>{authCopy.copied ? 'Copied' : 'Copy Auth Link'}</span>
              </button>
            )}
          </div>
        </div>

        {hasAuthToken && (
          <p
            data-testid="auth-link-warning"
            className="mt-2.5 flex items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2 text-[11px] text-[var(--text-muted)]"
          >
            <KeyRound className="h-3 w-3 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>
              Includes secret token — browser strips <code className="font-mono-code">?token=</code>{' '}
              on load.
            </span>
          </p>
        )}
      </div>

      {/* Compact 1-line expandable Loopback disclosure */}
      {isLoopback && (
        <div data-testid="localhost-remote-callout" className="space-y-2">
          <button
            type="button"
            aria-expanded={loopbackHelpOpen}
            onClick={() => setLoopbackHelpOpen((prev) => !prev)}
            className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
          >
            <Info className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            <span>Loopback only — how to enable LAN / Tailscale access</span>
            <ChevronRight
              className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ${
                loopbackHelpOpen ? 'rotate-90' : ''
              }`}
            />
          </button>

          {loopbackHelpOpen && (
            <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3">
              <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                Bound to <code className="font-mono-code">{daemonUrl}</code> (local machine only).
                Restart the daemon bound to all interfaces with a bearer token, then open via your
                LAN or Tailscale IP:
              </p>
              <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
                <code className="font-mono-code min-w-0 flex-1 overflow-x-auto whitespace-nowrap text-[11px] text-[var(--text-primary)]">
                  {LAN_DAEMON_COMMAND}
                </code>
                <CopyButton
                  text={LAN_DAEMON_COMMAND}
                  label="Copy"
                  copiedLabel="Copied"
                  size="xs"
                  variant="secondary"
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Target Daemon Switcher */}
      <form onSubmit={handleConnect} className="grid grid-cols-1 gap-3 sm:grid-cols-12">
        <div className="sm:col-span-6">
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            Daemon URL {isElectron ? '(Local or Remote Host)' : ''}
          </label>
          <input
            type="url"
            data-testid="daemon-url-input"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder={DEFAULT_DAEMON_URL}
            className={INPUT_CLASS}
          />
        </div>

        <div className="sm:col-span-4">
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            Auth Token (optional)
          </label>
          <input
            type="password"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder="Bearer token for remote LAN"
            className={INPUT_CLASS}
          />
        </div>

        <div className="flex items-end sm:col-span-2">
          <button
            type="submit"
            data-testid="daemon-connect-button"
            disabled={switching}
            className="h-[30px] w-full cursor-pointer rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {switching ? 'Connecting...' : 'Connect'}
          </button>
        </div>
      </form>

      {/* Electron Desktop 24/7 Tray Mode Toggle */}
      {hasDesktopPrefsBridge && (
        <div className="flex items-center justify-between gap-4 border-t border-[var(--border-subtle)] pt-4">
          <div className="min-w-0">
            <label
              htmlFor="tray-close-toggle-input"
              className="cursor-pointer text-xs font-medium text-[var(--text-primary)]"
            >
              Minimize to tray on window close (24/7 background mode)
            </label>
            <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
              Keep the embedded daemon, patrols, and live interactive agent panes running in the
              system tray when closing the desktop window.
            </p>
          </div>

          <Switch
            id="tray-close-toggle-input"
            data-testid="tray-close-toggle"
            disabled={trayPrefLoading || trayPrefSaving}
            checked={minimizeToTrayOnClose}
            onChange={(next) => void handleToggleTrayClose(next)}
            aria-label="Minimize to tray on window close"
          />
        </div>
      )}

      {/* Sleek hairline-separated Daemon Diagnostics footer strip */}
      {health && (
        <div className="grid grid-cols-2 gap-x-4 gap-y-3 border-t border-[var(--border-subtle)] pt-4 text-xs sm:grid-cols-4">
          <div className="min-w-0">
            <div className="text-[11px] text-[var(--text-muted)]">Platform</div>
            <div className="font-mono-code tabular-nums mt-0.5 truncate font-medium text-[var(--text-primary)]">
              {health.platform} · {health.nodeVersion}
            </div>
          </div>

          <div className="min-w-0">
            <div className="text-[11px] text-[var(--text-muted)]">Storage &amp; PTY</div>
            <div className="font-mono-code tabular-nums mt-0.5 truncate font-medium text-[var(--text-primary)]">
              {health.sqliteDriver} · PTY {health.ptyReady ? 'ready' : 'off'}
            </div>
          </div>

          <div className="min-w-0">
            <div className="text-[11px] text-[var(--text-muted)]">PID / Uptime</div>
            <div className="font-mono-code tabular-nums mt-0.5 truncate font-medium text-[var(--text-primary)]">
              #{health.pid} · {formatUptime(health.uptimeSeconds)}
            </div>
          </div>

          <div className="min-w-0">
            <div className="text-[11px] text-[var(--text-muted)]">Client</div>
            <div className="font-mono-code mt-0.5 truncate font-medium text-[var(--text-primary)]">
              {isElectron ? 'Electron Desktop' : 'Web Browser'}
            </div>
          </div>
        </div>
      )}

      {/* Version & Keyboard Shortcuts footer strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] pt-3.5 text-xs">
        <span className="font-mono-code tabular-nums text-[11px] text-[var(--text-muted)]">
          {APP_NAME} v{APP_VERSION}
        </span>
        <button
          type="button"
          data-testid="open-shortcuts-button"
          onClick={() => setShortcutsModalOpen(true)}
          className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
        >
          <Keyboard className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          <span>Keyboard Shortcuts</span>
        </button>
      </div>
    </section>
  );
}
