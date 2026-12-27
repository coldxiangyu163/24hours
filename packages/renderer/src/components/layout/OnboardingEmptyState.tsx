import { FolderSync, LoaderCircle } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { BrandIcon } from '../common/BrandIcon';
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
      <div role="status" className="m-auto flex items-center gap-2 p-5 text-sm text-[var(--text-secondary)]">
        <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
        {t('workspaceLoad.loading')}
      </div>
    );
  }

  if (error || hasWorkspaces) {
    return (
      <section className="m-auto w-full max-w-sm p-6">
        <FolderSync aria-hidden="true" className="mb-3 size-6 text-[var(--text-muted)]" />
        <div role="alert">
          <h2 className="text-base font-semibold">{t('workspaceLoad.title')}</h2>
          <p className="mt-1 text-sm text-[var(--text-secondary)]">{t(error ?? 'workspaceLoad.selectAgain')}</p>
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="button" onClick={() => void fetchWorkspaces()} className="focus-ring rounded-md bg-[var(--accent)] px-3 py-2 text-xs font-medium text-white">
            {t('workspaceLoad.retry')}
          </button>
          <button type="button" onClick={() => openSettingsTab('daemon')} className="focus-ring rounded-md border border-[var(--border-default)] px-3 py-2 text-xs font-medium hover:bg-[var(--bg-elevated)]">
            {t('workspaceLoad.settings')}
          </button>
        </div>
      </section>
    );
  }

  return <OnboardingEmptyState />;
}

export function OnboardingEmptyState() {
  const { t } = useI18n();

  return (
    <div
      data-testid="onboarding-empty-state"
      className="workspace-landing h-full min-h-0 flex-1 overflow-y-auto p-[12px] sm:p-6"
    >
      <div className="mx-auto my-auto flex min-h-full max-w-2xl flex-col justify-center">
        <div className="space-y-3 sm:space-y-4">
          {/* Compact Hero */}
          <div className="workspace-intro flex flex-col items-center text-center text-balance">
            <BrandIcon className="size-6 shrink-0 sm:size-8" />
            <h2 className="mt-1.5 text-[1.05rem] font-semibold leading-tight tracking-[-0.025em] sm:mt-2.5 sm:text-[1.25rem] text-[var(--text-primary)]">
              {t('onboarding.title')}
            </h2>
            <p className="mt-1 max-w-lg text-xs leading-normal sm:text-[0.8125rem] sm:leading-relaxed text-[var(--text-secondary)]">
              {t('onboarding.subtitle')}
            </p>
          </div>

          {/* Inline Creator */}
          <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-[14px] shadow-lg sm:p-5">
            <WorkspaceCreatorForm compact />
          </div>
        </div>
      </div>
    </div>
  );
}
