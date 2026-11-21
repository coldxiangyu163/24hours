import { useState, useEffect, type FormEvent } from 'react';
import { Copy, Globe, KeyRound, Link2, Server, Wifi, WifiOff } from 'lucide-react';
import { DEFAULT_DAEMON_URL } from '@24hours/shared';
import { useAppStore } from '../../store/appStore';
import { copyToClipboard } from '../../utils/format';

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

  useEffect(() => {
    setUrlInput(daemonUrl);
    setTokenInput(authToken);
  }, [daemonUrl, authToken]);

  const isElectron = Boolean(window.twentyFourHours?.isElectron || window.twentyFourHours?.versions?.electron);
  const browserShareUrl = authToken
    ? `${daemonUrl}/?token=${encodeURIComponent(authToken)}`
    : `${daemonUrl}/`;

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
            <span>Remote Browser Access & Daemon Connection</span>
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
          <span>
            {health?.ok ? `Connected · WS ${wsStatus}` : 'Disconnected'}
          </span>
        </span>
      </div>

      {/* Shareable Web URL */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3.5 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Web UI / Remote Browser Link
          </div>
          <code className="font-mono-code block truncate text-xs text-[var(--text-primary)]">
            {daemonUrl}/
          </code>
        </div>
        <button
          type="button"
          data-testid="copy-daemon-url-button"
          onClick={async () => {
            const ok = await copyToClipboard(browserShareUrl);
            pushToast({
              title: ok ? 'Copied daemon link' : 'Copy failed',
              description: daemonUrl,
              tone: ok ? 'success' : 'error',
            });
          }}
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
        >
          <Copy className="h-3.5 w-3.5 text-emerald-500" />
          <span>Copy Link</span>
        </button>
      </div>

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
