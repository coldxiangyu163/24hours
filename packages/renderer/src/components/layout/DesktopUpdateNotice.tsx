import { Download } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { useDesktopUpdates } from '../../store/desktopUpdates';
import { isWorkspaceSettingsTab } from '../../store/settingsTabs';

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
    <div data-testid="desktop-update-notice" className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <p role="status" className="flex min-w-0 items-center gap-2 text-xs text-[var(--text-secondary)]">
          <Download aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-muted)]" />
          {t('settings.updates.notice', { version })}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" data-testid="desktop-update-review" className="focus-ring inline-flex h-7 shrink-0 cursor-pointer items-center rounded-md border border-[var(--border-default)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)] pointer-coarse:min-h-11" onClick={() => openSettingsTab('general')}>
            {t('settings.updates.review')}
          </button>
          {ignoreUpdate && (
            <button type="button" data-testid="desktop-update-notice-ignore" className="focus-ring inline-flex h-7 shrink-0 cursor-pointer items-center rounded-md px-2 text-xs text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11" disabled={pendingAction !== null} onClick={() => void ignoreUpdate(version)}>
              {t('settings.updates.ignore')}
            </button>
          )}
        </div>
      </div>
      {error && <p role="alert" className="mt-1 text-[0.6875rem] [overflow-wrap:anywhere] text-rose-700 dark:text-rose-300">{error}</p>}
    </div>
  );
}
