import { useState } from 'react';
import { ArrowUpRight, Download, RefreshCw } from 'lucide-react';
import { APP_VERSION, type DesktopUpdateInstallResult } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { useDesktopUpdates } from '../../store/desktopUpdates';
import { CopyButton } from '../common/CopyButton';
import { Switch } from '../common/Switch';
import { ConfirmDialog } from '../layout/ConfirmDialog';

type InstallConfirmation = Extract<DesktopUpdateInstallResult, { status: 'confirmation-required' }>;

const secondaryButtonClass = 'focus-ring inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11';
const primaryButtonClass = 'focus-ring inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11';

function UpdateCommand({ label, text, copyLabel, testId }: {
  label: string;
  text: string;
  copyLabel: string;
  testId: string;
}) {
  return (
    <div className="space-y-2 px-4 py-3.5">
      <div className="text-xs font-medium text-[var(--text-primary)]">{label}</div>
      <div className="flex items-start gap-2">
        <code className="font-mono-code min-w-0 flex-1 whitespace-pre-wrap rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[0.6875rem] leading-relaxed [overflow-wrap:anywhere] text-[var(--text-secondary)]">
          {text}
        </code>
        <CopyButton text={text} aria-label={copyLabel} data-testid={testId} />
      </div>
    </div>
  );
}

export function SoftwareUpdateSection() {
  const { t } = useI18n();
  const {
    supported, state, pendingAction, error, checkForUpdates, setUpdatePolicy, ignoreUpdate,
    downloadUpdate, installUpdate,
  } = useDesktopUpdates();
  const pushToast = useAppStore((s) => s.pushToast);
  const [confirmation, setConfirmation] = useState<InstallConfirmation | null>(null);

  if (!supported) return null;

  const release = state?.release;
  const ignored = release !== undefined && release.version === state?.ignoredVersion;
  const status = pendingAction === 'check' ? 'checking' : pendingAction === 'download' ? 'downloading' : state?.status;
  const busy = pendingAction !== null || status === 'checking' || status === 'downloading' || status === 'installing';
  const progress = status === 'downloading' ? state?.progress : undefined;
  const displayError = error ?? (pendingAction === null ? state?.error : undefined);
  const canDownload = Boolean(state?.canAutoUpdate && downloadUpdate && (
    status === 'available' || (status === 'error' && release)
  ));
  const canInstall = Boolean(state?.canAutoUpdate && installUpdate && status === 'downloaded');
  let statusLabel = t('settings.updates.loading');
  if (pendingAction === 'install' && status !== 'installing') {
    statusLabel = t('settings.updates.preparingInstall');
  } else if (status) {
    statusLabel = t(`settings.updates.status.${status}`);
  } else if (error) {
    statusLabel = t('settings.updates.readError');
  }

  const openRelease = async () => {
    if (!release) return;
    try {
      if (window.twentyFourHours?.openExternal) {
        await window.twentyFourHours.openExternal(release.url);
      } else {
        window.open(release.url, '_blank', 'noopener,noreferrer');
      }
    } catch (reason) {
      pushToast({
        title: t('settings.updates.openReleaseError'),
        description: reason instanceof Error ? reason.message : String(reason),
        tone: 'error',
      });
    }
  };

  const handleInstall = async (force = false) => {
    const result = await installUpdate?.(force);
    setConfirmation(result?.status === 'confirmation-required' ? result : null);
  };

  return (
    <div className="space-y-2" data-testid="software-update-section">
      <h4 className="px-0.5 text-xs font-medium text-[var(--text-secondary)]">
        {t('settings.updates.title')}
      </h4>
      <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
              {t('settings.updates.currentVersion')}
              <span className="font-mono-code tabular-nums text-[var(--text-secondary)]">
                {t('settings.general.version', { version: state?.currentVersion ?? window.twentyFourHours?.version ?? APP_VERSION })}
              </span>
            </div>
            {state && (
              <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                {t('settings.updates.installSource')}
                <span className="text-[var(--text-secondary)]">{t(`settings.updates.source.${state.source}`)}</span>
              </p>
            )}
          </div>
          {checkForUpdates && (
            <button type="button" data-testid="desktop-update-check" className={secondaryButtonClass} disabled={busy} onClick={() => void checkForUpdates()}>
              <RefreshCw aria-hidden="true" className={`size-3.5 text-[var(--text-muted)] ${status === 'checking' ? 'motion-safe:animate-spin' : ''}`} />
              {t('settings.updates.check')}
            </button>
          )}
        </div>

        {state && setUpdatePolicy && (
          <div className="flex items-center justify-between gap-4 px-4 py-3.5">
            <div className="min-w-0">
              <label htmlFor="desktop-update-policy-input" className="cursor-pointer text-xs font-medium text-[var(--text-primary)]">
                {t('settings.updates.notify')}
              </label>
              <p className="mt-0.5 text-[0.6875rem] leading-relaxed text-[var(--text-muted)]">{t('settings.updates.notifyHint')}</p>
            </div>
            <Switch
              id="desktop-update-policy-input"
              data-testid="desktop-update-policy"
              checked={state.policy === 'notify'}
              disabled={pendingAction !== null || status === 'installing'}
              onChange={(next) => void setUpdatePolicy(next ? 'notify' : 'off')}
              aria-label={t('settings.updates.notify')}
            />
          </div>
        )}

        <div className="space-y-3 px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <p role="status" data-testid="desktop-update-status" className="text-xs font-medium text-[var(--text-primary)]">{statusLabel}</p>
            {release && <span className="font-mono-code tabular-nums text-[0.6875rem] text-[var(--text-secondary)]">{t('settings.updates.releaseVersion', { version: release.version })}</span>}
          </div>
          {status === 'downloading' && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-[0.6875rem] text-[var(--text-secondary)]">
                <span>{t('settings.updates.progress')}</span>
                {progress !== undefined && <span className="font-mono-code tabular-nums">{progress}%</span>}
              </div>
              <div role="progressbar" aria-label={t('settings.updates.progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress} className="h-1.5 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                <div className={`h-full rounded-full bg-[var(--accent)] ${progress === undefined ? 'w-1/4 motion-safe:animate-pulse' : ''}`} style={progress === undefined ? undefined : { width: `${progress}%` }} />
              </div>
            </div>
          )}
          {displayError && (
            <p role="alert" data-testid="desktop-update-error" className="text-xs leading-relaxed [overflow-wrap:anywhere] text-rose-700 dark:text-rose-300">{displayError}</p>
          )}
          {ignored && release && (
            <p className="text-[0.6875rem] text-[var(--text-muted)]">{t('settings.updates.ignored', { version: release.version })}</p>
          )}

          {(release || canDownload || canInstall) && (
            <div className="flex flex-wrap items-center gap-2">
              {canDownload && (
                <button
                  type="button"
                  data-testid="desktop-update-download"
                  className={primaryButtonClass}
                  disabled={busy}
                  onClick={() => void downloadUpdate?.()}
                >
                  <Download aria-hidden="true" className="size-3.5" />
                  {t('settings.updates.download')}
                </button>
              )}
              {canInstall && (
                <button
                  type="button"
                  data-testid="desktop-update-install"
                  className={primaryButtonClass}
                  disabled={busy}
                  onClick={() => void handleInstall()}
                >
                  {t('settings.updates.install')}
                </button>
              )}
              {release && (
                <button
                  type="button"
                  data-testid="desktop-update-release"
                  className={secondaryButtonClass}
                  onClick={() => void openRelease()}
                >
                  {t('settings.updates.openRelease')}
                  <ArrowUpRight aria-hidden="true" className="size-3.5 text-[var(--text-muted)]" />
                </button>
              )}
              {release && ignoreUpdate && !ignored && (status === 'available' || status === 'downloaded' || status === 'error') && (
                <button
                  type="button"
                  data-testid="desktop-update-ignore"
                  className="focus-ring inline-flex h-8 shrink-0 cursor-pointer items-center rounded-lg px-2 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11"
                  disabled={busy}
                  onClick={() => void ignoreUpdate(release.version)}
                >
                  {t('settings.updates.ignore')}
                </button>
              )}
            </div>
          )}
        </div>

        {state?.upgradeCommand && <UpdateCommand label={t('settings.updates.upgradeCommand')} text={state.upgradeCommand} copyLabel={t('settings.updates.copyUpgradeCommand')} testId="desktop-update-copy-upgrade" />}
        {state?.postInstallCommand && <UpdateCommand label={t('settings.updates.postInstallCommand')} text={state.postInstallCommand} copyLabel={t('settings.updates.copyPostInstallCommand')} testId="desktop-update-copy-post-install" />}
      </div>

      <ConfirmDialog
        open={confirmation !== null}
        title={t('settings.updates.confirmTitle')}
        description={t('settings.updates.confirmDescription')}
        details={confirmation && (
          <div className="mt-3 space-y-2 text-xs leading-relaxed [overflow-wrap:anywhere] text-[var(--text-secondary)]">
            {confirmation.panes.length > 0 && (
              <div>
                <p className="mb-1 font-medium text-[var(--text-primary)]">{t('settings.updates.workingPanes')}</p>
                <ul className="max-h-40 list-disc space-y-1 overflow-y-auto pl-4">
                  {confirmation.panes.map((pane) => (
                    <li key={`${pane.workspaceId}/${pane.paneId}`}>
                      <span className="font-medium text-[var(--text-primary)]">{pane.workspaceName}</span> · {pane.paneName}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {confirmation.probeError && (
              <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2">
                <p className="font-medium text-[var(--text-primary)]">{t('settings.updates.unknownPaneStatus')}</p>
                <p className="mt-1 text-[0.6875rem]">{confirmation.probeError}</p>
              </div>
            )}
          </div>
        )}
        confirmLabel={t('settings.updates.forceInstall')}
        cancelLabel={t('settings.updates.postpone')}
        manageFocus
        busy={pendingAction === 'install'}
        onConfirm={() => handleInstall(true)}
        onCancel={() => setConfirmation(null)}
      />
    </div>
  );
}
