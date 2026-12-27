import { useState } from 'react';
import { CheckCircle2, GitMerge, Info } from 'lucide-react';
import type { LocalMergeReceipt, Task } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { formatExactTimestamp, shortSha } from '../../utils/format';
import { CopyButton } from '../common/CopyButton';

export function CompletedMerge({ task, receipt, onOpenFeedback }: {
  task: Task;
  receipt: LocalMergeReceipt;
  onOpenFeedback?: () => void;
}) {
  const { locale, t } = useI18n();
  const [showSummary, setShowSummary] = useState(false);
  const { checks, headSha, mergedSha, mergedAt, targetBefore, targetBranch, sourceBranch } = receipt;
  const when = formatExactTimestamp(mergedAt, locale);
  const actor = t(receipt.mergedBy === 'advisor' ? 'board.feedback.advisor' : 'board.feedback.human');
  const strategy = t(receipt.strategy === 'ff-only' ? 'board.merge.options.strategyShortFfOnly'
    : receipt.strategy === 'squash' ? 'board.merge.options.strategyShortSquash' : 'board.merge.options.strategyShortMerge');
  const commits = [
    { id: 'candidate', label: t('board.merge.receipt.candidate'), sha: headSha },
    ...(targetBefore ? [{ id: 'before', label: t('board.merge.receipt.before'), sha: targetBefore }] : []),
    { id: 'result', label: t('board.merge.receipt.result'), sha: mergedSha },
  ];
  const facts = checks ? [
    { label: t('board.merge.trustStrip.verify'), text: t(`board.merge.receipt.${checks.verification}`),
      passed: checks.verification === 'passed' },
    { label: t('board.merge.trustStrip.review'), text: t(`board.merge.receipt.${checks.review}`),
      passed: checks.review === 'approved' },
    ...(checks.requirements ? [{ label: t('board.feedback.title'),
      text: t('board.merge.receipt.requirements', { count: checks.requirements }), passed: true }] : []),
  ] : [];
  const title = t('board.merge.receipt.title', { branch: targetBranch });
  const summary = [
    (task.seq ? '#' + task.seq + ' ' : '') + task.title,
    title + ' · ' + t('board.merge.localOnly'),
    sourceBranch + ' → ' + targetBranch,
    ...commits.map(({ label, sha }) => label + ' · ' + sha),
    ...facts.map(({ label, text }) => label + ' · ' + text),
    [actor, strategy, when].join(' · '),
  ].join('\n');

  return (
    <section data-testid="merge-gate-card" className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 text-xs leading-relaxed text-[var(--text-secondary)] [overflow-wrap:anywhere] @[32rem]:p-6">
      <article data-testid="merge-gate-merged-banner" className="overflow-hidden rounded-xl border border-[var(--border-default)]">
        <header className="flex flex-wrap items-center gap-3 border-b border-[var(--border-subtle)] bg-emerald-500/[0.055] p-4">
          <GitMerge aria-hidden className="size-5 shrink-0 text-emerald-700 dark:text-emerald-400" />
          <div className="min-w-0 flex-1 basis-44">
            <h3 className="text-sm font-semibold text-[var(--text-primary)]"><span role="status">{title}</span></h3>
            <p className="mt-1 text-[0.6875rem]">{t('board.merge.receipt.local')} · <time dateTime={mergedAt}>{when}</time></p>
          </div>
          <CopyButton data-testid="merge-receipt-copy" text={summary} label={t('board.merge.receipt.copy')}
            onCopyFailed={() => setShowSummary(true)} onCopied={() => setShowSummary(false)} />
        </header>
        <div className="flex flex-col gap-3 p-4">
          {showSummary && (
            <label className="space-y-1.5">
              <span role="status">{t('board.merge.receipt.manual')}</span>
              <textarea readOnly value={summary} rows={5} data-testid="merge-receipt-text"
                onFocus={event => event.currentTarget.select()}
                className="focus-ring block w-full resize-y rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] p-2 text-xs text-[var(--text-primary)]" />
            </label>
          )}
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <code className="font-mono-code min-w-0">{sourceBranch}</code>
            <span aria-hidden>→</span>
            <code className="font-mono-code min-w-0 font-medium text-[var(--text-primary)]">{targetBranch}</code>
            <span className="text-[0.6875rem] text-[var(--text-muted)]">{actor} · {strategy}</span>
          </p>
          <dl className="order-last divide-y divide-[var(--border-subtle)] rounded-lg bg-[var(--bg-app)] px-3 @[32rem]:order-none">
            {commits.map(({ id, label, sha }) => (
              <div key={id} className="flex flex-wrap items-center gap-x-3 py-1.5">
                <dt className="min-w-28 flex-1">{label}</dt>
                <dd className="flex min-w-0 max-w-full items-center gap-1.5">
                  <code data-testid={'merge-receipt-' + id} className="font-mono-code min-w-0 select-all break-all text-[0.6875rem] text-[var(--text-primary)]">{sha}</code>
                  <CopyButton iconOnly size="xs" variant="ghost" text={sha} aria-label={t('board.merge.receipt.copyCommit', { label })} />
                </dd>
              </div>
            ))}
          </dl>
          {checks ? (
            <>
              <h4 className="font-semibold text-[var(--text-primary)]">{t('board.merge.receipt.checks', { sha: shortSha(headSha) })}</h4>
              <dl data-testid="merge-receipt-checks" className="space-y-2">
                {facts.map(({ label, text, passed }) => (
                  <div key={label} className="flex flex-wrap items-center justify-between gap-1">
                    <dt>{label}</dt>
                    <dd className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                      {passed ? <CheckCircle2 aria-hidden className="size-3.5 text-emerald-700 dark:text-emerald-400" />
                        : <Info aria-hidden className="size-3.5 text-[var(--text-muted)]" />}
                      {text}
                    </dd>
                  </div>
                ))}
              </dl>
            </>
          ) : <p>{t('board.merge.receipt.legacy')}</p>}
          {Boolean(checks?.requirements && onOpenFeedback) && (
            <button type="button" className="focus-ring min-h-7 self-start text-[var(--accent-fg)] hover:underline pointer-coarse:min-h-10"
              data-testid="merge-receipt-feedback" onClick={onOpenFeedback}>{t('board.merge.receipt.feedback')}</button>
          )}
        </div>
      </article>
    </section>
  );
}
