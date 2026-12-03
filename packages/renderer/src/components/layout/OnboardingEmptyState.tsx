import { useI18n } from '../../i18n';
import { BrandIcon } from '../common/BrandIcon';
import { WorkspaceCreatorForm } from './NewWorkspaceModal';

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
            <BrandIcon className="h-8 w-8" />
            <h2 className="mt-2.5 text-[1.25rem] font-semibold leading-tight tracking-[-0.025em] text-[var(--text-primary)]">
              {t('onboarding.title')}
            </h2>
            <p className="mt-1 max-w-lg text-[0.8125rem] leading-relaxed text-[var(--text-secondary)]">
              {t('onboarding.subtitle')}
            </p>
            <p className="mt-1.5 text-[0.71875rem] text-[var(--text-muted)]">
              {t('onboarding.highlights')}
            </p>
          </div>

          {/* Inline Creator */}
          <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 shadow-lg">
            <WorkspaceCreatorForm compact />
          </div>
        </div>
      </div>
    </div>
  );
}
