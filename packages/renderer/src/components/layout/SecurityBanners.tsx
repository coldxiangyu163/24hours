import { useState } from 'react';
import { ShieldAlert, ShieldCheck, TriangleAlert } from 'lucide-react';
import type { RepoConfigTrustSummary } from '@24hours/shared';
import { translate, useI18n, type Locale } from '../../i18n';
import { useAppStore } from '../../store/appStore';

export function formatPausedRepoConfigFields(
  summary: RepoConfigTrustSummary,
  locale: Locale = 'en',
): string[] {
  const fields: string[] = [];
  if (summary.hasVerifyCommands) {
    fields.push(
      summary.verifyCommandCount !== undefined
        ? translate(locale, 'banners.pausedVerifyCommandsCount', {
            count: summary.verifyCommandCount,
          })
        : translate(locale, 'banners.pausedVerifyCommands'),
    );
  }
  if (summary.hasCustomPaneCommands) {
    fields.push(
      summary.customPaneCommandCount !== undefined
        ? translate(locale, 'banners.pausedCustomPanesCount', {
            count: summary.customPaneCommandCount,
          })
        : translate(locale, 'banners.pausedCustomPanes'),
    );
  }
  if (summary.hasPatrols) {
    fields.push(
      summary.patrolCount !== undefined
        ? translate(locale, 'banners.pausedPatrolsCount', { count: summary.patrolCount })
        : translate(locale, 'banners.pausedPatrols'),
    );
  }
  if (summary.disablesBlockGitPush) {
    fields.push(translate(locale, 'banners.pausedDisablesBlockGitPush'));
  }
  if (summary.hasWorktreeSetupCommand) {
    fields.push(translate(locale, 'banners.pausedWorktreeSetupCommand'));
  }
  if (summary.enablesAdvisorWatchdog) {
    fields.push(translate(locale, 'banners.pausedEnablesAdvisorWatchdog'));
  }
  return fields;
}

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
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const trustRepoConfig = useAppStore((s) => s.trustRepoConfig);
  const [trusting, setTrusting] = useState(false);

  const summary = activeWorkspace?.untrustedRepoConfigSummary;
  if (!activeWorkspace || activeWorkspace.repoConfigTrusted !== false || !summary) {
    return null;
  }

  const pausedFields = formatPausedRepoConfigFields(summary, locale);

  const handleTrust = async () => {
    setTrusting(true);
    try {
      await trustRepoConfig(activeWorkspace.id, true);
    } finally {
      setTrusting(false);
    }
  };

  return (
    <div
      data-testid="untrusted-repo-config-banner"
      role="status"
      className="shrink-0 border-b border-[var(--border-subtle)] border-l-2 border-l-amber-500 bg-[var(--bg-surface)] px-3.5 py-2 text-xs text-[var(--text-primary)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
          <div className="min-w-0 space-y-0.5">
            <div className="font-semibold text-[var(--text-primary)]">
              {t('banners.untrustedTitlePrefix')}
              <code className="font-mono-code rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1 py-0.5 text-[0.6875rem]">
                {summary.sourcePath || '.24hours/workspace.json'}
              </code>
            </div>
            <p className="text-[0.6875rem] leading-relaxed text-[var(--text-secondary)]">
              {pausedFields.length > 0 ? (
                <>
                  {t('banners.untrustedPausedPrefix')}
                  <span className="font-medium text-[var(--text-primary)]">
                    {pausedFields.join(', ')}
                  </span>
                  {t('banners.untrustedPlusAutoStart')}
                  <code className="font-mono-code">autoStartPanes</code>
                  {t('banners.untrustedPlusAutoStartEnd')}
                </>
              ) : (
                <>
                  {t('banners.untrustedFallbackPrefix')}
                  <code className="font-mono-code">command</code>/
                  <code className="font-mono-code">args</code>/
                  <code className="font-mono-code">env</code>/
                  <code className="font-mono-code">systemPrompt</code>/
                  <code className="font-mono-code">cwd</code>
                  {t('banners.untrustedFallbackMid')}
                  <code className="font-mono-code">autoStartPanes</code>
                  {t('banners.untrustedFallbackEnd')}
                </>
              )}{' '}
              {t('banners.untrustedInspectHint')}
            </p>
          </div>
        </div>

        <button
          type="button"
          data-testid="trust-repo-config-button"
          disabled={trusting}
          onClick={() => void handleTrust()}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-amber-500/35 bg-amber-800 px-3 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-amber-700 disabled:opacity-50"
        >
          <ShieldCheck className="h-3.5 w-3.5" />
          <span>{trusting ? t('banners.applying') : t('banners.trustAndApply')}</span>
        </button>
      </div>
    </div>
  );
}
