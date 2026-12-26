import { ArrowRight, ChevronRight, Compass } from 'lucide-react';
import type { MergeGateBlocker, MergePreview } from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import { formatExactTimestamp, formatRelativeTime, shortSha } from '../../utils/format';

const instructions: Readonly<Partial<Record<string, TranslationKey>>> = {
  REVIEW_DECISION_MISSING: 'board.decision.missing',
  REVIEW_DECISION_STALE: 'board.decision.stale',
  TARGET_CHANGED: 'board.decision.targetChanged',
  TARGET_SNAPSHOT_MISSING: 'board.decision.targetMissing',
  REVIEW_CONSTRAINT_VIOLATION: 'board.decision.requireReview',
  REVIEW_PANES_UNAVAILABLE: 'board.decision.addReviewers',
  REVIEW_REQUIRED: 'board.decision.waitReview',
  BLOCKING_REVIEW_VERDICT: 'board.decision.changesRequested',
  ESCALATION_UNRESOLVED: 'board.decision.escalated',
  VERIFICATION_CONSTRAINT_VIOLATION: 'board.decision.requireChecks',
  VERIFICATION_CONFIG_MISSING: 'board.decision.configure',
  VERIFICATION_REQUIRED: 'board.decision.run',
  VERIFICATION_FAILED: 'board.decision.failed',
  VERIFICATION_STALE: 'board.decision.verifyStale',
  VERIFICATION_POLICY_CHANGED: 'board.decision.verifyPolicy',
};

export function decisionBlockerLabel(blocker: MergeGateBlocker, t: (key: TranslationKey) => string) {
  const key = Object.hasOwn(instructions, blocker.code) && instructions[blocker.code];
  return key ? t(key) : blocker.message;
}

export function AdvisorDecision({ preview, blockers, needsDecision, advisorId, onOpenAdvisor, onOpenPolicy }: {
  preview: MergePreview;
  blockers: MergeGateBlocker[];
  needsDecision: boolean;
  advisorId?: string;
  onOpenAdvisor?: (id?: string) => void;
  onOpenPolicy?: () => void;
}) {
  const { locale, t } = useI18n();
  const decision = preview.reviewDecision;
  const scope = preview.reviewScope ?? decision?.scope;
  const needsChecks = blockers.some(blocker => blocker.code === 'VERIFICATION_CONFIG_MISSING');
  const missingAdvisor = needsDecision && !advisorId;
  const messages = new Set(blockers.map(blocker => decisionBlockerLabel(blocker, t)));
  if (missingAdvisor) messages.delete(t('board.decision.missing'));
  if (needsDecision && !missingAdvisor && !messages.size) messages.add(t('board.decision.missing'));
  const action = 'focus-ring inline-flex min-h-7 shrink-0 items-center gap-1 rounded-sm text-xs font-medium text-[var(--accent-fg)] hover:underline pointer-coarse:min-h-9';

  return (
    <section data-testid="merge-adaptive-gate" className="space-y-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3 py-2 text-xs leading-relaxed text-[var(--text-secondary)] [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h3 className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
          <Compass aria-hidden="true" className="size-3.5 text-[var(--accent-fg)]" />
          {t('board.merge.adaptive.title')}
        </h3>
        {decision && (
          <span className="text-[0.6875rem] text-[var(--text-muted)]">
            {decision.byPaneName || decision.byPaneId} · <code title={decision.headSha}>{shortSha(decision.headSha)}</code> ·{' '}
            <time dateTime={decision.recordedAt} title={formatExactTimestamp(decision.recordedAt, locale)}>
              {formatRelativeTime(decision.recordedAt, locale)}
            </time>
          </span>
        )}
        {!needsDecision && scope && <span className="text-[0.6875rem]">
          {t(`board.decision.scope.${scope}`)}
          {Boolean(preview.requiredReviewCount) && ` · ${preview.approvedReviewerCount ?? 0}/${preview.requiredReviewCount}`}
        </span>}
      </div>
      {decision && (
        <p className={`whitespace-pre-wrap ${needsDecision ? 'text-[var(--text-muted)]' : ''}`}>
          {needsDecision && <span className="font-medium">{t('board.decision.previous')} · </span>}
          {decision.rationale}
        </p>
      )}
      {(needsDecision || messages.size > 0) && (
        <div data-testid="merge-advisor-next-step" className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-md bg-amber-500/[0.08] px-2.5 py-1.5 text-amber-800 dark:text-amber-300">
          <div className="min-w-0 flex-1 basis-48">
            {missingAdvisor && <p>{t('settings.policy.noAdvisor')}</p>}
            {[...messages].map(message => <p key={message}>{message}</p>)}
          </div>
          {needsDecision && onOpenAdvisor && (
            <button type="button" className={action} onClick={() => onOpenAdvisor(advisorId)}>
              {t(advisorId ? 'board.merge.openAdvisor' : 'board.merge.setupAdvisor')}
              <ArrowRight className="size-3" aria-hidden="true" />
            </button>
          )}
          {needsChecks && onOpenPolicy && (
            <button type="button" className={action} onClick={onOpenPolicy}>
              {t('board.decision.openPolicy')}<ArrowRight className="size-3" aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      {(decision || blockers.length > 0) && (
        <details className="group/decision space-y-1 text-[0.6875rem] text-[var(--text-muted)]">
          <summary className="focus-ring flex min-h-6 cursor-pointer list-none items-center gap-1 rounded-sm hover:text-[var(--text-primary)]">
            <ChevronRight aria-hidden="true" className="size-3 group-open/decision:rotate-90" />
            {t('board.decision.details')}
          </summary>
          {decision && (
            <>
              <p>{t('board.merge.adaptive.scope', { scope: t(`board.decision.scope.${decision.scope}`) })}</p>
              <p>{t('board.merge.adaptive.verification', { status: t(decision.verification === 'required'
                ? 'board.decision.verificationRequired' : 'board.decision.verificationOptional') })}</p>
              <p>{t('board.feedback.boundSha')} · <code>{decision.headSha}</code></p>
              {decision.targetBranch && <p>{decision.targetBranch} · <code>{decision.targetSha}</code></p>}
              {decision.adjudication && <p className="whitespace-pre-wrap">{decision.adjudication}</p>}
              {decision.reusedEvidence?.map((text, index) => <p key={index} className="whitespace-pre-wrap">{text}</p>)}
            </>
          )}
          {blockers.map((blocker, index) => <p key={index}><code>{blocker.code}</code> · {blocker.message}</p>)}
        </details>
      )}
    </section>
  );
}
