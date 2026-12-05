import { useId, useRef, useState, type FormEvent } from 'react';
import { Check, ChevronRight, Copy, Info } from 'lucide-react';
import { DEFAULT_DAEMON_URL } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { CopyButton, useCopyFeedback } from '../common/CopyButton';
import { useSettingsDraftGuard } from './useSettingsDraftGuard';

const LAN_DAEMON_COMMAND =
  'TWENTYFOUR_HOST=0.0.0.0 TWENTYFOUR_AUTH_TOKEN=<secret> node packages/daemon/dist/index.js';

const INPUT_CLASS =
  'font-mono-code w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition focus:border-[var(--accent-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-fg)]/20';

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(rawUrl.trim());
  }
}

function parseDaemonUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if (!/^https?:\/\//i.test(value.trim()) || url.username || url.password || url.search || url.hash) return null;
    return url;
  } catch {
    return null;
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

  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [tokenDraft, setTokenDraft] = useState<{ origin: string | null; value: string } | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const connectingRef = useRef(false);
  const urlInput = urlDraft ?? daemonUrl;
  const target = parseDaemonUrl(urlInput);
  const current = parseDaemonUrl(daemonUrl);
  const origin = target?.origin ?? null;
  const sameOrigin = origin !== null && origin === current?.origin;
  const tokenInput = tokenDraft && tokenDraft.origin === origin ? tokenDraft.value : sameOrigin ? authToken : '';
  const changed = (target?.href ?? urlInput.trim()).replace(/\/+$/, '') !== (current?.href ?? daemonUrl).replace(/\/+$/, '') || tokenInput.trim() !== authToken;
  const [switching, setSwitching] = useState(false);
  const [loopbackHelpOpen, setLoopbackHelpOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const diagnosticsPanelId = useId();

  const baseCopy = useCopyFeedback(2000);

  const resetDraft = () => {
    setUrlDraft(null);
    setTokenDraft(null);
    setConnectError(null);
  };
  useSettingsDraftGuard(changed && !switching, resetDraft);

  const apiEndpointUrl = daemonUrl;
  const isLoopback = isLoopbackUrl(daemonUrl);
  const isOnline = Boolean(health?.ok);
  const isWsLive = wsStatus === 'connected';
  const alreadyConnected = !changed && isOnline && isWsLive;

  const handleCopyEndpoint = async () => {
    const ok = await baseCopy.copy(apiEndpointUrl);
    if (!ok) {
      pushToast({
        title: t('settings.daemon.copyFailed'),
        description: apiEndpointUrl,
        tone: 'error',
      });
    }
  };

  const handleConnect = async (e: FormEvent) => {
    e.preventDefault();
    if (connectingRef.current || alreadyConnected) return;
    if (!origin) {
      setConnectError(t('settings.daemon.invalidUrl'));
      urlRef.current?.focus();
      return;
    }
    connectingRef.current = true;
    setConnectError(null);
    setSwitching(true);
    try {
      await setDaemonTarget(urlInput, tokenInput);
      resetDraft();
    } catch (error) {
      setConnectError(error instanceof Error ? error.message : t('settings.daemon.connectionFailed'));
    } finally {
      connectingRef.current = false;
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
      className="@container max-w-5xl space-y-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_12rem]">
          <h3 className="text-base font-semibold leading-6 tracking-[-0.02em] text-[var(--text-primary)]">
            {t('settings.tab.daemon')}
          </h3>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            {t('settings.daemon.subtitle')}
          </p>
        </div>

        <span
          data-testid="daemon-connection-status"
          role="status"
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

      {/* Card 1: Local / Remote Daemon API Endpoint + Collapsible Loopback Disclosure */}
      <div className="space-y-2">
        <h4 className="px-0.5 text-xs font-medium text-[var(--text-secondary)]">
          {t('settings.daemon.remoteAccessCardTitle')}
        </h4>
        <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-[1_1_13rem]">
              <div className="text-[0.6875rem] font-medium text-[var(--text-muted)]">
                {t('settings.daemon.apiEndpoint')}
              </div>
              <code className="font-mono-code mt-0.5 block text-xs [overflow-wrap:anywhere] text-[var(--text-primary)]">
                {apiEndpointUrl}
              </code>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="copy-base-url"
                data-copied={baseCopy.copied ? 'true' : 'false'}
                onClick={() => void handleCopyEndpoint()}
                className={`inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 ${
                  baseCopy.copied
                    ? 'border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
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
            </div>
          </div>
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
                <p className="text-[0.6875rem] leading-relaxed text-[var(--text-muted)]">
                  {t('settings.daemon.loopbackDesc', { url: daemonUrl })}
                </p>
                <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
                  <code className="font-mono-code min-w-0 flex-1 overflow-x-auto whitespace-nowrap text-[0.6875rem] text-[var(--text-primary)]">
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
          noValidate
          aria-busy={switching}
          className="grid grid-cols-1 gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 @[31rem]:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto]"
        >
          <div className="min-w-0">
            <label htmlFor="daemon-target-url" className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              {t('settings.daemon.urlLabelElectron')}
            </label>
            <input
              id="daemon-target-url"
              ref={urlRef}
              required
              disabled={switching}
              aria-invalid={Boolean(connectError) && !origin}
              aria-describedby={connectError ? 'daemon-connect-error' : undefined}
              type="url"
              data-testid="daemon-url-input"
              value={urlInput}
              onChange={(e) => { setUrlDraft(e.target.value); setConnectError(null); }}
              placeholder={DEFAULT_DAEMON_URL}
              className={INPUT_CLASS}
            />
          </div>

          <div className="min-w-0">
            <label htmlFor="daemon-target-token" className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              {t('settings.daemon.tokenLabel')}
            </label>
            <input
              id="daemon-target-token"
              disabled={switching}
              autoComplete="off"
              aria-describedby={connectError ? 'daemon-connect-error' : undefined}
              type="password"
              value={tokenInput}
              onChange={(e) => { setTokenDraft({ origin, value: e.target.value }); setConnectError(null); }}
              placeholder={t('settings.daemon.tokenPlaceholder')}
              className={INPUT_CLASS}
            />
            {!sameOrigin && origin && authToken && <p className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">{t('settings.daemon.newHostToken')}</p>}
          </div>

          <div className="flex items-end">
            <button
              type="submit"
              data-testid="daemon-connect-button"
              disabled={switching || alreadyConnected}
              className="h-[1.875rem] w-full cursor-pointer whitespace-nowrap rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-4 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-50 @[31rem]:w-auto @[31rem]:min-w-[6rem]"
            >
              {switching ? t('settings.daemon.connecting') : alreadyConnected ? t('settings.daemon.alreadyConnected') : t('settings.daemon.connect')}
            </button>
          </div>
          {connectError && <p id="daemon-connect-error" role="alert" className="col-span-full text-xs [overflow-wrap:anywhere] text-rose-600 dark:text-rose-400">{connectError}</p>}
        </form>
      </div>

      {/* Card 3: Default-Collapsed Daemon Runtime Diagnostics */}
      {health && (
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          <button
            type="button"
            data-testid="daemon-diagnostics-toggle"
            aria-expanded={diagnosticsOpen}
            aria-controls={diagnosticsPanelId}
            onClick={() => setDiagnosticsOpen((prev) => !prev)}
            className={`focus-ring-inset flex w-full cursor-pointer items-center justify-between gap-2 px-4 py-3 text-left text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)]/60 hover:text-[var(--text-primary)] ${
              diagnosticsOpen ? 'rounded-t-xl' : 'rounded-xl'
            }`}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <ChevronRight
                aria-hidden="true"
                className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ${
                  diagnosticsOpen ? 'rotate-90' : ''
                }`}
              />
              <span>{t('settings.daemon.diagnosticsCardTitle')}</span>
            </span>
            {health.ptyReady === false && (
              <span
                data-testid="daemon-diagnostics-pty-status"
                className="font-mono-code shrink-0 rounded border border-rose-500/30 bg-rose-500/10 px-1.5 py-0.5 text-[0.65625rem] font-medium text-rose-600 dark:text-rose-400"
              >
                PTY {t('settings.daemon.ptyOff')}
              </span>
            )}
          </button>

          {diagnosticsOpen && (
            <div
              id={diagnosticsPanelId}
              data-testid="daemon-diagnostics-panel"
              className="grid grid-cols-2 gap-x-4 gap-y-3 border-t border-[var(--border-subtle)] px-4 py-3.5 text-xs @[31rem]:grid-cols-4"
            >
              <div className="min-w-0">
                <div className="text-[0.6875rem] text-[var(--text-muted)]">
                  {t('settings.daemon.diagPlatform')}
                </div>
                <div className="font-mono-code tabular-nums mt-0.5 font-medium [overflow-wrap:anywhere] text-[var(--text-primary)]">
                  {health.platform} · {health.nodeVersion}
                </div>
              </div>

              <div className="min-w-0">
                <div className="text-[0.6875rem] text-[var(--text-muted)]">
                  {t('settings.daemon.diagStoragePty')}
                </div>
                <div className="font-mono-code tabular-nums mt-0.5 font-medium [overflow-wrap:anywhere] text-[var(--text-primary)]">
                  {health.sqliteDriver} · PTY{' '}
                  {health.ptyReady ? t('settings.daemon.ptyReady') : t('settings.daemon.ptyOff')}
                </div>
              </div>

              <div className="min-w-0">
                <div className="text-[0.6875rem] text-[var(--text-muted)]">
                  {t('settings.daemon.diagPidUptime')}
                </div>
                <div className="font-mono-code tabular-nums mt-0.5 font-medium [overflow-wrap:anywhere] text-[var(--text-primary)]">
                  #{health.pid} · {formatUptime(health.uptimeSeconds)}
                </div>
              </div>

              <div className="min-w-0">
                <div className="text-[0.6875rem] text-[var(--text-muted)]">
                  {t('settings.daemon.diagClient')}
                </div>
                <div className="font-mono-code mt-0.5 font-medium [overflow-wrap:anywhere] text-[var(--text-primary)]">
                  {t(typeof window !== 'undefined' && window.twentyFourHours?.isElectron ? 'settings.daemon.clientElectron' : 'settings.daemon.clientBrowser')}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
