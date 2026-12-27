import { useEffect, useState } from 'react';
import { ShieldAlert, TriangleAlert } from 'lucide-react';
import { useI18n } from '../../i18n';
import { formatPausedRepoConfigFields } from '../../utils/repoConfig';
import { RepoConfigDialog } from './RepoConfigDialog';
import { useAppStore } from '../../store/appStore';

export { formatPausedRepoConfigFields };

export function InsecureNetworkBanner() {
  const { t } = useI18n();
  const health = useAppStore((s) => s.health);

  if (!health?.insecureNonLoopback) return null;

  const host = health.host || t('banners.nonLoopbackHostFallback');
  const warnings = (health.securityWarnings ?? []).filter(
    (w) => typeof w === 'string' && w.trim().length > 0,
  );

  return (
    <div
      data-testid="insecure-network-banner"
      role="alert"
      className="shrink-0 border-b border-[var(--border-subtle)] border-l-2 border-l-rose-500 bg-[var(--bg-surface)] px-3.5 py-2 text-xs text-[var(--text-primary)]"
    >
      <div className="flex items-start gap-2.5">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="font-semibold text-[var(--text-primary)]">
            {t('banners.insecureTitlePrefix')}
            <code className="font-mono-code rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1 py-0.5 text-[0.6875rem]">
              {host}
            </code>
            {t('banners.insecureTitleMiddle')}
            <code className="font-mono-code text-[0.6875rem]">TWENTYFOUR_AUTH_TOKEN</code>
            {t('banners.insecureTitleSuffix')}
          </div>
          <p className="text-[0.6875rem] leading-relaxed text-[var(--text-secondary)]">
            {t('banners.insecureBodyPrefix')}
            <code className="font-mono-code">TWENTYFOUR_AUTH_TOKEN</code>
            {t('banners.insecureBodyMiddle')}
            <code className="font-mono-code">127.0.0.1</code>
            {t('banners.insecureBodySuffix')}
          </p>
          {warnings.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-4 text-[0.6875rem] text-[var(--text-secondary)]">
              {warnings.map((warning, idx) => (
                <li key={idx}>{warning}</li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

export function UntrustedRepoConfigBanner() {
  const { locale, t } = useI18n();
  const workspace = useAppStore(s => s.activeWorkspace);
  const [reviewId, setReviewId] = useState<string | null>(null);
  useEffect(() => setReviewId(null), [workspace?.id, workspace?.repoConfigTrusted]);
  const summary = workspace?.untrustedRepoConfigSummary;
  if (!workspace || workspace.repoConfigTrusted !== false || !summary) return null;

  const fields = formatPausedRepoConfigFields(summary, locale).join(' · ');
  return (
    <>
      <div data-testid="untrusted-repo-config-banner" className="@container shrink-0 border-b border-[var(--border-subtle)] border-l-2 border-l-amber-500 bg-[var(--bg-surface)]">
        <div className="flex min-h-9 items-center gap-2 px-2 text-xs @min-[24rem]:px-3.5">
          <TriangleAlert aria-hidden className="size-4 shrink-0 text-amber-700 dark:text-amber-300" />
          <span role="status" className="min-w-0 flex-1 truncate">
            <span className="font-medium text-[var(--text-primary)]">{t('repoReview.paused')}</span>
            <span className="ml-3 hidden text-[var(--text-secondary)] @min-[32rem]:inline" title={fields}>{fields}</span>
          </span>
          <button type="button" data-testid="trust-repo-config-button" aria-haspopup="dialog"
            onClick={() => setReviewId(workspace.id)} title={t('repoReview.inspectTitle')}
            className="focus-ring min-h-7 shrink-0 rounded-md px-2 font-medium text-[var(--accent-fg)] hover:bg-[var(--bg-hover)] pointer-coarse:min-h-[44px]">
            {t('repoReview.inspect')}
          </button>
        </div>
      </div>
      {reviewId === workspace.id && <RepoConfigDialog key={workspace.id} workspace={workspace}
        onClose={() => setReviewId(null)} />}
    </>
  );
}
