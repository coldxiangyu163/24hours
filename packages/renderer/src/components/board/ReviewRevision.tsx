import { useLayoutEffect, useState } from 'react';
import { latestReviewerVerdict, verdictRevision, type Task } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { shortSha } from '../../utils/format';
import type { ReviewDraft } from './detailDraft';

export function useReviewRevision(task: Task, reviewerId: string, writing: boolean, saved?: ReviewDraft) {
  const latest = latestReviewerVerdict(task, reviewerId);
  const current = verdictRevision(latest);
  const [base, setBase] = useState(() => saved?.reviewer
    ? { reviewerId: saved.reviewer.id, revision: saved.expectedVerdictRevision ?? null } : null);
  useLayoutEffect(() => {
    if (!writing) setBase(null);
    else if (reviewerId && base?.reviewerId !== reviewerId) setBase({ reviewerId, revision: current });
  }, [writing, reviewerId, base, current]);
  const expected = base?.reviewerId === reviewerId ? base.revision : current;
  return {
    latest, expected, changed: writing && expected !== current,
    acknowledge() { setBase({ reviewerId, revision: current }); },
  };
}

export function ReviewConflict({ revision, onChecked }: {
  revision: ReturnType<typeof useReviewRevision>;
  onChecked: () => void;
}) {
  const { t } = useI18n();
  const vote = revision.latest;
  return (
    <div data-testid="review-conflict" role="status"
      className="space-y-1.5 rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-xs leading-relaxed text-amber-800 dark:text-amber-300">
      <p>{t('board.reviewRevision.changed')}</p>
      {vote && (
        <div className="space-y-1 rounded bg-[var(--bg-surface)] px-2.5 py-2 text-[var(--text-secondary)]">
          <div className="flex flex-wrap items-center gap-2 text-[0.6875rem] font-medium">
            <span>R{vote.round} · {t(`board.verdict.decision.${vote.decision}`)}</span>
            {vote.headSha && <code title={vote.headSha}>{shortSha(vote.headSha)}</code>}
          </div>
          <p className="max-h-32 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{vote.summary}</p>
        </div>
      )}
      <button type="button" data-testid="review-conflict-checked" className="focus-ring min-h-7 font-medium text-[var(--accent-fg)] hover:underline pointer-coarse:min-h-10"
        onClick={() => { revision.acknowledge(); onChecked(); }}>
        {t('board.reviewRevision.checked')}
      </button>
    </div>
  );
}
