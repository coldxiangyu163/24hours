import { useState } from 'react';
import {
  ArrowUpRightIcon,
  DownloadIcon,
  LoadingIcon,
  RefreshIcon,
} from '../ui/icons';
import { APP_VERSION, type DesktopUpdateInstallResult } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { useDesktopUpdates } from '../../store/desktopUpdates';
import { CopyButton } from '../common/CopyButton';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { Field } from '../ui/field';
import { Notice } from '../ui/notice';
import { Switch } from '../ui/switch';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import {
  settingsHeadingClass,
  settingsHintClass,
  settingsLabelClass,
  settingsRowBoxClass,
} from './settingsStyles';

type InstallConfirmation = Extract<DesktopUpdateInstallResult, { status: 'confirmation-required' }>;

function UpdateCommand({ label, text, copyLabel, testId }: {
  label: string;
  text: string;
  copyLabel: string;
  testId: string;
}) {
  return (
    <div className={`space-y-2 ${settingsRowBoxClass}`}>
      <div className={settingsLabelClass}>{label}</div>
      <div className="flex items-start gap-2">
        <code className="font-mono-code min-w-0 flex-1 whitespace-pre-wrap rounded-lg bg-[var(--bg-app)] px-3 py-1.5 text-12 [overflow-wrap:anywhere] text-[var(--text-secondary)]">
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
    <div className="space-y-3" data-testid="software-update-section">
      <h2 className={settingsHeadingClass}>
        {t('settings.updates.title')}
      </h2>
      <Card padding="none" divided>
        <div className={`flex flex-wrap items-center justify-between gap-6 ${settingsRowBoxClass}`}>
          <div className="min-w-0">
            <div className={`flex flex-wrap items-baseline gap-2 ${settingsLabelClass}`}>
              {t('settings.updates.currentVersion')}
              <span className="text-12 font-normal tabular-nums text-[var(--text-muted)]">
                {t('settings.general.version', { version: state?.currentVersion ?? window.twentyFourHours?.version ?? APP_VERSION })}
              </span>
            </div>
            {state && (
              <p className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 ${settingsHintClass}`}>
                {t('settings.updates.installSource')}
                <span className="text-[var(--text-secondary)]">{t(`settings.updates.source.${state.source}`)}</span>
              </p>
            )}
          </div>
          {checkForUpdates && (
            <Button size="lg" data-testid="desktop-update-check" disabled={busy} onClick={() => void checkForUpdates()}>
              {status === 'checking' ? <LoadingIcon className="animate-spin" aria-hidden="true" /> : <RefreshIcon aria-hidden="true" />}
              {t('settings.updates.check')}
            </Button>
          )}
        </div>

        {state && setUpdatePolicy && (
          <Field
            layout="row"
            label={t('settings.updates.notify')}
            description={t('settings.updates.notifyHint')}
            className={settingsRowBoxClass}
          >
            <Switch
              data-testid="desktop-update-policy"
              checked={state.policy === 'notify'}
              disabled={pendingAction !== null || status === 'installing'}
              onChange={(next) => void setUpdatePolicy(next ? 'notify' : 'off')}
            />
          </Field>
        )}

        <div className={`flex flex-col justify-center gap-3 ${settingsRowBoxClass}`}>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <p role="status" data-testid="desktop-update-status" className={settingsLabelClass}>{statusLabel}</p>
            {release && <span className="text-12 tabular-nums text-[var(--text-muted)]">{t('settings.updates.releaseVersion', { version: release.version })}</span>}
          </div>
          {status === 'downloading' && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-12 text-[var(--text-muted)]">
                <span>{t('settings.updates.progress')}</span>
                {progress !== undefined && <span className="tabular-nums">{progress}%</span>}
              </div>
              <div role="progressbar" aria-label={t('settings.updates.progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress} className="h-1.5 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                {/* 例外：进度条填充用强调色 --accent。它表示用户刚发起的下载在推进，不是选中，也不是状态色能表达的结果 */}
                <div className={`h-full rounded-full bg-[var(--accent)] ${progress === undefined ? 'w-1/4 animate-pulse' : ''}`} style={progress === undefined ? undefined : { width: `${progress}%` }} />
              </div>
            </div>
          )}
          {displayError && (
            <p role="alert" data-testid="desktop-update-error" className="text-12 [overflow-wrap:anywhere] text-[var(--danger-fg)]">{displayError}</p>
          )}
          {ignored && release && (
            <p className={settingsHintClass}>{t('settings.updates.ignored', { version: release.version })}</p>
          )}

          {(release || canDownload || canInstall) && (
            <div className="flex flex-wrap items-center gap-2">
              {canDownload && (
                <Button
                  variant="tinted"
                  size="lg"
                  data-testid="desktop-update-download"
                  disabled={busy}
                  onClick={() => void downloadUpdate?.()}
                >
                  <DownloadIcon aria-hidden="true" />
                  {t('settings.updates.download')}
                </Button>
              )}
              {canInstall && (
                <Button
                  variant="tinted"
                  size="lg"
                  data-testid="desktop-update-install"
                  disabled={busy}
                  onClick={() => void handleInstall()}
                >
                  {t('settings.updates.install')}
                </Button>
              )}
              {release && (
                <Button size="lg" data-testid="desktop-update-release" onClick={() => void openRelease()}>
                  {t('settings.updates.openRelease')}
                  <ArrowUpRightIcon aria-hidden="true" />
                </Button>
              )}
              {release && ignoreUpdate && !ignored && (status === 'available' || status === 'downloaded' || status === 'error') && (
                <Button
                  size="lg"
                  data-testid="desktop-update-ignore"
                  disabled={busy}
                  onClick={() => void ignoreUpdate(release.version)}
                >
                  {t('settings.updates.ignore')}
                </Button>
              )}
            </div>
          )}
        </div>

        {state?.upgradeCommand && <UpdateCommand label={t('settings.updates.upgradeCommand')} text={state.upgradeCommand} copyLabel={t('settings.updates.copyUpgradeCommand')} testId="desktop-update-copy-upgrade" />}
        {state?.postInstallCommand && <UpdateCommand label={t('settings.updates.postInstallCommand')} text={state.postInstallCommand} copyLabel={t('settings.updates.copyPostInstallCommand')} testId="desktop-update-copy-post-install" />}
      </Card>

      <ConfirmDialog
        destructive
        open={confirmation !== null}
        title={t('settings.updates.confirmTitle')}
        description={t('settings.updates.confirmDescription')}
        details={confirmation && (
          <div className="mt-3 space-y-2 text-12 [overflow-wrap:anywhere] text-[var(--text-secondary)]">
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
              <Notice title={t('settings.updates.unknownPaneStatus')}>
                <p className="mt-1">{confirmation.probeError}</p>
              </Notice>
            )}
          </div>
        )}
        confirmLabel={t('settings.updates.forceInstall')}
        cancelLabel={t('settings.updates.postpone')}
        stopKeyPropagation
        busy={pendingAction === 'install'}
        onConfirm={() => handleInstall(true)}
        onCancel={() => setConfirmation(null)}
      />
    </div>
  );
}
