import { FolderSyncIcon } from '../ui/icons';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { BrandIcon } from '../common/BrandIcon';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { EmptyState } from '../ui/empty-state';
import { Spinner } from '../ui/spinner';
import { WorkspaceCreatorForm } from './NewWorkspaceModal';

export function WorkspaceLanding() {
  const { t } = useI18n();
  const loading = useAppStore((s) => s.loadingWorkspaces || s.loadingSnapshot);
  const error = useAppStore((s) => s.workspaceListError);
  const hasWorkspaces = useAppStore((s) => s.workspaces.length > 0);
  const fetchWorkspaces = useAppStore((s) => s.fetchWorkspaces);
  const openSettingsTab = useAppStore((s) => s.openSettingsTab);

  if (loading) {
    return (
      <div className="m-auto flex items-center gap-2 p-5 text-13 text-[var(--text-secondary)]">
        <Spinner size={16} label={t('workspaceLoad.loading')} />
        <span aria-hidden="true">{t('workspaceLoad.loading')}</span>
      </div>
    );
  }

  if (error || hasWorkspaces) {
    return (
      <EmptyState
        kind={error ? 'error' : 'empty'}
        icon={<FolderSyncIcon />}
        role="alert"
        className="m-auto w-full max-w-sm px-6"
        title={t('workspaceLoad.title')}
        description={t(error ?? 'workspaceLoad.selectAgain')}
        action={
          <>
            <Button variant="tinted" size="md" onClick={() => void fetchWorkspaces()}>
              {t('workspaceLoad.retry')}
            </Button>
            <Button variant="secondary" size="md" onClick={() => openSettingsTab('daemon')}>
              {t('workspaceLoad.settings')}
            </Button>
          </>
        }
      />
    );
  }

  return <OnboardingEmptyState />;
}

export function OnboardingEmptyState() {
  const { t } = useI18n();

  return (
    <div
      data-testid="onboarding-empty-state"
      className="h-full min-h-0 flex-1 overflow-y-auto px-6 py-6"
    >
      <div className="mx-auto my-auto flex min-h-full max-w-2xl flex-col justify-center">
        <div className="space-y-4">
          {/* Compact Hero */}
          <div className="flex flex-col items-center text-center">
            <BrandIcon size={32} />
            <h2 className="mt-2 text-20 font-semibold tracking-[-0.025em] text-[var(--text-primary)]">
              {t('onboarding.title')}
            </h2>
            <p className="mt-1 max-w-lg text-13 text-[var(--text-secondary)]">
              {t('onboarding.subtitle')}
            </p>
          </div>

          {/* Inline Creator */}
          <Card>
            <WorkspaceCreatorForm compact />
          </Card>
        </div>
      </div>
    </div>
  );
}
