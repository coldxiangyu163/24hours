import type { RepoConfigTrustSummary } from '@24hours/shared';
import { translate, type Locale } from '../i18n';

export function formatPausedRepoConfigFields(
  summary: RepoConfigTrustSummary,
  locale: Locale = 'en',
): string[] {
  const fields: string[] = [];
  if (summary.disablesBlockGitPush) {
    fields.push(translate(locale, 'banners.pausedDisablesBlockGitPush'));
  }
  if (summary.autoApprovePaneCount) {
    fields.push(translate(locale, 'banners.pausedAutoApprove', { count: summary.autoApprovePaneCount }));
  }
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
  if (summary.hasWorktreeSetupCommand) {
    fields.push(translate(locale, 'banners.pausedWorktreeSetupCommand'));
  }
  if (summary.enablesAdvisorWatchdog) {
    fields.push(translate(locale, 'banners.pausedEnablesAdvisorWatchdog'));
  }
  return fields;
}
