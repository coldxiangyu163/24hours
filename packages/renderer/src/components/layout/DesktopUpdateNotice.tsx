import { DownloadIcon } from '../ui/icons';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { useDesktopUpdates } from '../../store/desktopUpdates';
import { isWorkspaceSettingsTab } from '../../store/settingsTabs';
import { Button } from '../ui/button';
import { Banner } from '../ui/notice';

export function DesktopUpdateNotice() {
  const { t } = useI18n();
  const { supported, state, pendingAction, error, ignoreUpdate } = useDesktopUpdates();
  const openSettingsTab = useAppStore((s) => s.openSettingsTab);
  const generalVisible = useAppStore((s) => s.activeView === 'settings' && (
    s.settingsTab === 'general' || (!s.activeWorkspace && isWorkspaceSettingsTab(s.settingsTab))
  ));

  if (
    !supported || generalVisible || state?.policy !== 'notify' || state.status !== 'available' ||
    !state.release || state.release.version === state.ignoredVersion
  ) {
    return null;
  }

  const version = state.release.version;
  return (
    <Banner
      data-testid="desktop-update-notice"
      tone="neutral"
      icon={<DownloadIcon />}
      className="shrink-0"
      action={
        <>
          <Button variant="secondary" size="sm" data-testid="desktop-update-review" onClick={() => openSettingsTab('general')}>
            {t('settings.updates.review')}
          </Button>
          {ignoreUpdate && (
            <Button
              variant="secondary"
              size="sm"
              data-testid="desktop-update-notice-ignore"
              disabled={pendingAction !== null}
              onClick={() => void ignoreUpdate(version)}
            >
              {t('settings.updates.ignore')}
            </Button>
          )}
        </>
      }
    >
      <p>{t('settings.updates.notice', { version })}</p>
      {error && <p role="alert" className="mt-1 [overflow-wrap:anywhere] text-[var(--danger-fg)]">{error}</p>}
    </Banner>
  );
}
