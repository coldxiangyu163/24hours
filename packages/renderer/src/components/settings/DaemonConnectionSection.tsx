import { useEffect, useState, type FormEvent } from 'react';
import { Check, ChevronRight, Copy, Info, KeyRound } from 'lucide-react';
import { DEFAULT_DAEMON_URL } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { CopyButton, useCopyFeedback } from '../common/CopyButton';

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
  const { t } = useI18n();
  const daemonUrl = useAppStore((s) => s.daemonUrl);
  const authToken = useAppStore((s) => s.authToken);
  const health = useAppStore((s) => s.health);
  const wsStatus = useAppStore((s) => s.wsStatus);
  const setDaemonTarget = useAppStore((s) => s.setDaemonTarget);
  const pushToast = useAppStore((s) => s.pushToast);

  const [urlInput, setUrlInput] = useState(daemonUrl);
  const [tokenInput, setTokenInput] = useState(authToken);
  const [switching, setSwitching] = useState(false);
  const [loopbackHelpOpen, setLoopbackHelpOpen] = useState(false);

  const baseCopy = useCopyFeedback(2000);
  const authCopy = useCopyFeedback(2000);

  useEffect(() => {
    setUrlInput(daemonUrl);
    setTokenInput(authToken);
  }, [daemonUrl, authToken]);

  const isElectron = Boolean(
    typeof window !== 'undefined' &&
      (window.twentyFourHours?.isElectron || window.twentyFourHours?.versions?.electron),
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
        title: t('settings.daemon.copyFailed'),
        description: baseShareUrl,
        tone: 'error',
      });
    }
  };

  const handleCopyAuthUrl = async () => {
    const ok = await authCopy.copy(authShareUrl);
    if (!ok) {
      pushToast({
        title: t('settings.daemon.copyFailed'),
        description: t('settings.daemon.copyAuthFailedDesc'),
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

  const wsStatusLabel =
    wsStatus === 'connected'
      ? t('settings.daemon.wsConnected')
      : wsStatus === 'connecting' || wsStatus === 'reconnecting'
        ? t('settings.daemon.wsReconnecting')
        : t('settings.daemon.wsDisconnected');

  return (
    <section
      id="settings-daemon"
      data-testid="daemon-connection-section"
      className="space-y-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 sm:flex-nowrap">
        <div className="min-w-0 flex-1">
          <h3 className="text-base font-semibold leading-6 tracking-[-0.02em] text-[var(--text-primary)]">
            {t('settings.tab.daemon')}
          </h3>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            {t('settings.daemon.subtitle')}
          </p>
        </div>

        <span
          data-testid="daemon-connection-status"
          className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium"
        >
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
            {isOnline
              ? t('settings.daemon.connected', { status: wsStatusLabel })
              : t('settings.daemon.disconnected')}
          </span>
        </span>
      </div>

      {/* Card 1: Shareable Web URL + Collapsible Loopback Disclosure */}
      <div className="space-y-2">
        <h4 className="px-0.5 text-xs font-medium text-[var(--text-secondary)]">
          {t('settings.daemon.remoteAccessCardTitle')}
        </h4>
        <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-[11px] font-medium text-[var(--text-muted)]">
                {t('settings.daemon.webUiLink')}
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
                <span>
                  {baseCopy.copied ? t('settings.daemon.copied') : t('settings.daemon.copyBaseUrl')}
                </span>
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
                  <span>
                    {authCopy.copied
                      ? t('settings.daemon.copied')
                      : t('settings.daemon.copyAuthLink')}
                  </span>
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
                {t('settings.daemon.authLinkWarningPrefix')}{' '}
                <code className="font-mono-code">?token=</code>{' '}
                {t('settings.daemon.authLinkWarningSuffix')}
              </span>
            </p>
          )}
        </div>

        {/* Compact 1-line expandable Loopback disclosure */}
        {isLoopback && (
          <div data-testid="localhost-remote-callout" className="px-4 py-3">
            <button
              type="button"
              aria-expanded={loopbackHelpOpen}
              onClick={() => setLoopbackHelpOpen((prev) => !prev)}
              className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
            >
              <Info className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              <span>{t('settings.daemon.loopbackToggle')}</span>
              <ChevronRight
                className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ${
                  loopbackHelpOpen ? 'rotate-90' : ''
                }`}
              />
            </button>

            {loopbackHelpOpen && (
              <div className="mt-2.5 space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3">
                <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                  {t('settings.daemon.loopbackDesc', { url: daemonUrl })}
                </p>
                <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
                  <code className="font-mono-code min-w-0 flex-1 overflow-x-auto whitespace-nowrap text-[11px] text-[var(--text-primary)]">
                    {LAN_DAEMON_COMMAND}
                  </code>
                  <CopyButton
                    text={LAN_DAEMON_COMMAND}
                    label={t('settings.daemon.copy')}
                    copiedLabel={t('settings.daemon.copied')}
                    size="xs"
                    variant="secondary"
                  />
                </div>
              </div>
            )}
          </div>
        )}
        </div>
      </div>

      {/* Card 2: Target Daemon Switcher */}
      <div className="space-y-2">
        <h4 className="px-0.5 text-xs font-medium text-[var(--text-secondary)]">
          {t('settings.daemon.targetCardTitle')}
        </h4>
        <form
          onSubmit={handleConnect}
          className="grid grid-cols-1 gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto]"
        >
          <div className="min-w-0">
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              {isElectron
                ? t('settings.daemon.urlLabelElectron')
                : t('settings.daemon.urlLabel')}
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

          <div className="min-w-0">
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              {t('settings.daemon.tokenLabel')}
            </label>
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder={t('settings.daemon.tokenPlaceholder')}
              className={INPUT_CLASS}
            />
          </div>

          <div className="flex items-end">
            <button
              type="submit"
              data-testid="daemon-connect-button"
              disabled={switching}
              className="h-[30px] w-full cursor-pointer whitespace-nowrap rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-4 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto sm:min-w-[96px]"
            >
              {switching ? t('settings.daemon.connecting') : t('settings.daemon.connect')}
            </button>
          </div>
        </form>
      </div>

      {/* Card 3: Compact 4-cell Daemon Diagnostics Strip */}
      {health && (
        <div className="space-y-2">
          <h4 className="px-0.5 text-xs font-medium text-[var(--text-secondary)]">
            {t('settings.daemon.diagnosticsCardTitle')}
          </h4>
          <div className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5 text-xs sm:grid-cols-4">
            <div className="min-w-0">
              <div className="text-[11px] text-[var(--text-muted)]">
                {t('settings.daemon.diagPlatform')}
              </div>
              <div className="font-mono-code tabular-nums mt-0.5 truncate font-medium text-[var(--text-primary)]">
                {health.platform} · {health.nodeVersion}
              </div>
            </div>

            <div className="min-w-0">
              <div className="text-[11px] text-[var(--text-muted)]">
                {t('settings.daemon.diagStoragePty')}
              </div>
              <div className="font-mono-code tabular-nums mt-0.5 truncate font-medium text-[var(--text-primary)]">
                {health.sqliteDriver} · PTY{' '}
                {health.ptyReady ? t('settings.daemon.ptyReady') : t('settings.daemon.ptyOff')}
              </div>
            </div>

            <div className="min-w-0">
              <div className="text-[11px] text-[var(--text-muted)]">
                {t('settings.daemon.diagPidUptime')}
              </div>
              <div className="font-mono-code tabular-nums mt-0.5 truncate font-medium text-[var(--text-primary)]">
                #{health.pid} · {formatUptime(health.uptimeSeconds)}
              </div>
            </div>

            <div className="min-w-0">
              <div className="text-[11px] text-[var(--text-muted)]">
                {t('settings.daemon.diagClient')}
              </div>
              <div className="font-mono-code mt-0.5 truncate font-medium text-[var(--text-primary)]">
                {isElectron ? t('settings.daemon.clientElectron') : t('settings.daemon.clientWeb')}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
