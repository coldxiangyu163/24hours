import { useState } from 'react';
import { ShieldAlert, ShieldCheck } from 'lucide-react';
import type { RepoConfigTrustSummary } from '@24hours/shared';
import { translate, useI18n, type Locale } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { Button } from '../ui/button';
import { Banner } from '../ui/notice';

// 标题里的主机名、配置路径：等宽小标签
const CODE_CHIP_CLASS =
  'font-mono-code rounded-sm border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1 py-0.5 text-11 font-normal';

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
    <Banner
      data-testid="insecure-network-banner"
      tone="danger"
      icon={<ShieldAlert />}
      className="shrink-0"
      title={
        <>
          {t('banners.insecureTitlePrefix')}
          <code className={CODE_CHIP_CLASS}>{host}</code>
          {t('banners.insecureTitleMiddle')}
          <code className="font-mono-code text-11">TWENTYFOUR_AUTH_TOKEN</code>
          {t('banners.insecureTitleSuffix')}
        </>
      }
    >
      <p>
        {t('banners.insecureBodyPrefix')}
        <code className="font-mono-code">TWENTYFOUR_AUTH_TOKEN</code>
        {t('banners.insecureBodyMiddle')}
        <code className="font-mono-code">127.0.0.1</code>
        {t('banners.insecureBodySuffix')}
      </p>
      {warnings.length > 0 && (
        <ul className="mt-1 list-disc space-y-0.5 pl-4">
          {warnings.map((warning, idx) => (
            <li key={idx}>{warning}</li>
          ))}
        </ul>
      )}
    </Banner>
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
    <Banner
      data-testid="untrusted-repo-config-banner"
      tone="warn"
      className="shrink-0"
      title={
        <>
          {t('banners.untrustedTitlePrefix')}
          <code className={CODE_CHIP_CLASS}>{summary.sourcePath || '.24hours/workspace.json'}</code>
        </>
      }
      action={
        <Button
          variant="secondary"
          size="sm"
          data-testid="trust-repo-config-button"
          disabled={trusting}
          onClick={() => void handleTrust()}
        >
          <ShieldCheck aria-hidden="true" />
          <span>{trusting ? t('banners.applying') : t('banners.trustAndApply')}</span>
        </Button>
      }
    >
      <p>
        {pausedFields.length > 0 ? (
          <>
            {t('banners.untrustedPausedPrefix')}
            <span className="font-medium text-[var(--text-primary)]">{pausedFields.join(', ')}</span>
            {t('banners.untrustedPlusAutoStart')}
            {t('banners.untrustedPlusAutoStartEnd')}
          </>
        ) : (
          <>
            {t('banners.untrustedFallbackPrefix')}
            {t('banners.untrustedFallbackMid')}
            {t('banners.untrustedFallbackEnd')}
          </>
        )}{' '}
        {t('banners.untrustedInspectHint')}
      </p>
    </Banner>
  );
}
