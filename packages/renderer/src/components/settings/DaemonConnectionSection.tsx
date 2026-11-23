import { useState, useEffect, type FormEvent } from 'react';
import {
  AlertTriangle,
  Copy,
  Globe,
  KeyRound,
  Link2,
  MonitorDown,
  Server,
  ShieldAlert,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { DEFAULT_DAEMON_URL } from '@24hours/shared';
import { useAppStore } from '../../store/appStore';
import { copyToClipboard } from '../../utils/format';

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(rawUrl.trim());
  }
}

export function DaemonConnectionSection() {
  const daemonUrl = useAppStore((s) => s.daemonUrl);
  const authToken = useAppStore((s) => s.authToken);
  const health = useAppStore((s) => s.health);
  const wsStatus = useAppStore((s) => s.wsStatus);
  const setDaemonTarget = useAppStore((s) => s.setDaemonTarget);
  const pushToast = useAppStore((s) => s.pushToast);

  const [urlInput, setUrlInput] = useState(daemonUrl);
  const [tokenInput, setTokenInput] = useState(authToken);
  const [switching, setSwitching] = useState(false);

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
        title: next
          ? 'Minimize to tray enabled (24/7 mode)'
          : 'Window close will quit app',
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
      className="space-y-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
            <Globe className="h-4 w-4 text-emerald-500" />
            <span>Remote Browser Access &amp; Daemon Connection</span>
          </h3>
          <p className="mt-0.5 text-xs text-[var(--text-muted)]">
            Connect from MacBook or phone over LAN / Tailscale directly to your 24/7 daemon — zero
            plugin syncing needed.
          </p>
        </div>

        <span
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${
            health?.ok
              ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
              : 'border-rose-500/35 bg-rose-500/12 text-rose-600 dark:text-rose-300'
          }`}
        >
          {health?.ok ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
          <span>{health?.ok ? `Connected · WS ${wsStatus}` : 'Disconnected'}</span>
        </span>
      </div>

      {/* Shareable Web URL — Anti-Leak Explicit Split */}
      <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3.5 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Web UI / Remote Browser Link
            </div>
            <code className="font-mono-code block truncate text-xs text-[var(--text-primary)]">
              {baseShareUrl}
            </code>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="copy-base-url"
              onClick={async () => {
                const ok = await copyToClipboard(baseShareUrl);
                pushToast({
                  title: ok ? 'Copied base URL (no secret token)' : 'Copy failed',
                  description: baseShareUrl,
                  tone: ok ? 'success' : 'error',
                });
              }}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
            >
              <Copy className="h-3.5 w-3.5 text-emerald-500" />
              <span>Copy Base URL</span>
            </button>

            {hasAuthToken && (
              <button
                type="button"
                data-testid="copy-auth-url"
                onClick={async () => {
                  const ok = await copyToClipboard(authShareUrl);
                  pushToast({
                    title: ok ? 'Copied authenticated link' : 'Copy failed',
                    description: 'Contains plaintext secret token — share only over trusted channels.',
                    tone: ok ? 'warning' : 'error',
                  });
                }}
                className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/45 bg-amber-500/12 px-3 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-500/20 dark:text-amber-200"
              >
                <KeyRound className="h-3.5 w-3.5 text-amber-500" />
                <span>Copy Authenticated Link</span>
              </button>
            )}
          </div>
        </div>

        {hasAuthToken && (
          <div
            data-testid="auth-link-warning"
            className="flex items-start gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-200"
          >
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
            <span>
              <strong>Authenticated Link Warning:</strong> Includes plaintext secret token — share
              only over trusted channels. The browser automatically saves and erases{' '}
              <code className="font-mono-code">?token=</code> from the address bar on load.
            </span>
          </div>
        )}
      </div>

      {/* Localhost / Loopback Remote Access Guidance */}
      {isLoopback && (
        <div
          data-testid="localhost-remote-callout"
          className="flex items-start gap-2 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3.5 py-2.5 text-xs text-sky-900 dark:text-sky-200"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-sky-500" />
          <div className="space-y-0.5">
            <div className="font-semibold">Loopback address detected ({daemonUrl})</div>
            <p className="text-[11px] leading-relaxed text-sky-800/90 dark:text-sky-200/85">
              This URL is only reachable from this machine. For remote MacBook or mobile access over
              LAN or Tailscale, start the daemon bound to a network interface with token auth:{' '}
              <code className="font-mono-code rounded bg-sky-500/15 px-1 py-0.5 text-[10.5px]">
                TWENTYFOUR_HOST=0.0.0.0 TWENTYFOUR_AUTH_TOKEN=&lt;secret&gt;
              </code>{' '}
              and connect using your machine&apos;s LAN or Tailscale IP.
            </p>
          </div>
        </div>
      )}

      {/* Target Daemon Switcher */}
      <form onSubmit={handleConnect} className="grid grid-cols-1 gap-3 sm:grid-cols-12">
        <div className="sm:col-span-6">
          <label className="mb-1 flex items-center gap-1 text-xs font-medium text-[var(--text-secondary)]">
            <Link2 className="h-3 w-3" />
            <span>Daemon URL {isElectron ? '(Local or Remote Host)' : ''}</span>
          </label>
          <input
            type="url"
            data-testid="daemon-url-input"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder={DEFAULT_DAEMON_URL}
            className="font-mono-code w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
          />
        </div>

        <div className="sm:col-span-4">
          <label className="mb-1 flex items-center gap-1 text-xs font-medium text-[var(--text-secondary)]">
            <KeyRound className="h-3 w-3" />
            <span>Auth Token (optional)</span>
          </label>
          <input
            type="password"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder="Bearer token for remote LAN"
            className="font-mono-code w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
          />
        </div>

        <div className="flex items-end sm:col-span-2">
          <button
            type="submit"
            data-testid="daemon-connect-button"
            disabled={switching}
            className="w-full rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            {switching ? 'Connecting...' : 'Connect'}
          </button>
        </div>
      </form>

      {/* Electron Desktop 24/7 Tray Mode Toggle */}
      {hasDesktopPrefsBridge && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]/70 px-3.5 py-2.5">
          <div className="flex items-start gap-2.5">
            <MonitorDown className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" />
            <div>
              <label
                htmlFor="tray-close-toggle-input"
                className="cursor-pointer text-xs font-medium text-[var(--text-primary)]"
              >
                Minimize to tray on window close (24/7 background mode)
              </label>
              <p className="text-[11px] text-[var(--text-muted)]">
                Keep the embedded daemon, patrols, and live interactive agent panes running in the
                system tray when closing the desktop window.
              </p>
            </div>
          </div>

          <input
            id="tray-close-toggle-input"
            type="checkbox"
            data-testid="tray-close-toggle"
            disabled={trayPrefLoading || trayPrefSaving}
            checked={minimizeToTrayOnClose}
            onChange={(e) => void handleToggleTrayClose(e.target.checked)}
            className="h-4 w-4 shrink-0 cursor-pointer rounded accent-emerald-500 disabled:opacity-50"
          />
        </div>
      )}

      {/* Live Daemon Diagnostics */}
      {health && (
        <div className="grid grid-cols-2 gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]/70 p-3 text-xs sm:grid-cols-4">
          <div>
            <div className="text-[10px] text-[var(--text-muted)]">Runtime</div>
            <div className="font-mono-code font-medium text-[var(--text-primary)]">
              {health.platform} · {health.nodeVersion}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-[var(--text-muted)]">Storage / PTY</div>
            <div className="font-mono-code font-medium text-[var(--text-primary)]">
              {health.sqliteDriver} · PTY {health.ptyReady ? 'ready' : 'off'}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-[var(--text-muted)]">Daemon PID / Uptime</div>
            <div className="font-mono-code font-medium text-[var(--text-primary)]">
              #{health.pid} · {Math.floor(health.uptimeSeconds / 60)}m
            </div>
          </div>
          <div>
            <div className="text-[10px] text-[var(--text-muted)]">Client Mode</div>
            <div className="font-mono-code flex items-center gap-1 font-medium text-[var(--text-primary)]">
              <Server className="h-3 w-3 text-emerald-500" />
              <span>{isElectron ? 'Electron Desktop' : 'Web Browser'}</span>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
