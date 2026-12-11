import { useId, useState } from 'react';
import { ArrowUpRight, GitPullRequest } from 'lucide-react';
import {
  EXTERNAL_PR_MERGE_STRATEGIES,
  MAX_EXTERNAL_PR_COMMENT_LENGTH,
  isSafeHttpUrl,
  normalizeExternalPrHeadSha,
  type ExternalPrActionRequest,
  type ExternalPrMergeStrategy,
  type ExternalPrRef,
  type Task,
} from '@24hours/shared';
import { apiClient, ApiClientError } from '../../api/client';
import { useI18n, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { CopyButton } from '../common/CopyButton';
import { ConfirmDialog } from '../layout/ConfirmDialog';

const ACTION_COPY = {
  request_changes: { label: 'board.externalPr.requestChanges', confirm: 'board.externalPr.confirmRequestChanges' },
  merge: { label: 'board.externalPr.merge', confirm: 'board.externalPr.confirmMerge' },
  mark_done: { label: 'board.externalPr.markDone', confirm: 'board.externalPr.confirmMarkDone' },
} as const;

const STRATEGY_LABEL: Record<ExternalPrMergeStrategy, TranslationKey> = {
  merge: 'board.merge.options.strategyMerge',
  squash: 'board.merge.options.strategySquash',
  rebase: 'board.externalPr.strategyRebase',
};

const ACTION_ERRORS: Readonly<Partial<Record<string, TranslationKey>>> = {
  EXTERNAL_PR_ACTION_FORBIDDEN_IN_PANE: 'board.externalPr.humanActionRequired',
  EXTERNAL_PR_ACTION_UNAVAILABLE: 'board.externalPr.actionUnavailable',
  EXTERNAL_PR_CHANGES_ALREADY_REQUESTED: 'board.externalPr.awaitingUpdate',
  EXTERNAL_PR_FULL_HEAD_REQUIRED: 'board.externalPr.fullHeadRequired',
  EXTERNAL_PR_HEAD_CHANGED: 'board.externalPr.headChanged',
  EXTERNAL_PR_MERGE_PENDING: 'board.externalPr.mergePending',
  GH_AUTH_REQUIRED: 'board.externalPr.ghAuthRequired',
  GH_CLI_NOT_FOUND: 'board.externalPr.ghCliRequired',
};

const BUTTON_CLASS = 'focus-ring inline-flex min-h-8 items-center justify-center rounded-md px-3 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50';
const SECONDARY_BUTTON_CLASS = `${BUTTON_CLASS} border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]`;

interface ExternalPrMergeGateCardProps {
  workspaceId: string;
  task: Task;
  pr: ExternalPrRef;
  onUpdated?: (task: Task) => void;
}

interface ReviewState {
  round: number;
  headSha?: string;
  editedDraft?: string;
  confirmation?: ExternalPrActionRequest;
  stillOpen?: boolean;
  error?: { cause: unknown; during: 'action' | 'sync' };
}

export function ExternalPrMergeGateCard({ workspaceId, task, pr, onUpdated }: ExternalPrMergeGateCardProps) {
  const { t } = useI18n();
  const panes = useAppStore((state) => state.activeWorkspace?.panes);
  const draftId = useId();
  const round = Math.max(1, task.reviewRound);
  const headSha = normalizeExternalPrHeadSha(pr.headSha);
  const [review, setReview] = useState<ReviewState>(() => ({ round, headSha }));
  const [strategy, setStrategy] = useState<ExternalPrMergeStrategy>('merge');
  const [busyAction, setBusyAction] = useState<'action' | 'sync' | null>(null);
  const busy = busyAction !== null;

  const previousHead = review.headSha;
  const headMatches = previousHead === undefined || (headSha !== undefined && (
    headSha.startsWith(previousHead) || previousHead.startsWith(headSha)
  ));
  if (review.round !== round || !headMatches) {
    setReview({ round, headSha });
  } else if (headSha && (!previousHead || headSha.length > previousHead.length)) {
    // Bind the draft to the first SHA and retain the most precise binding for this review.
    setReview({ ...review, headSha });
  }

  const { editedDraft, confirmation, error, stillOpen } = review;
  const draft = editedDraft ?? pr.draftReviewComment ?? '';
  const tooLong = draft.length > MAX_EXTERNAL_PR_COMMENT_LENGTH;
  const closed = task.archived || task.status === 'done';
  const completion = pr.remoteCompletion;
  const completionLabel = completion?.state === 'CLOSED' ? 'board.externalPr.closed'
    : completion?.state === 'MERGED' || pr.merge ? 'board.externalPr.merged'
      : 'board.externalPr.manuallyCompleted';
  const mergedSha = completion?.state === 'MERGED' ? completion.mergedSha : pr.merge?.mergedSha;
  const canRequestChanges = Boolean(headSha && !pr.changesRequest && draft.trim() && !tooLong);
  const votes = task.reviewVerdicts ?? (task.lastReviewVerdict ? [task.lastReviewVerdict] : []);
  const pending = confirmation && (
    busyAction === 'action' || (!closed && (confirmation.action === 'mark_done' || confirmation.headSha === headSha))
  ) ? confirmation : null;

  function prepare(request: ExternalPrActionRequest) {
    setReview((current) => ({ ...current, error: undefined, stillOpen: false, confirmation: request }));
  }

  async function confirmAction() {
    if (!pending || busy) return;
    setBusyAction('action');
    let error: ReviewState['error'];
    try {
      const { task: updated } = await apiClient.runExternalPrAction(workspaceId, task.id, pending);
      onUpdated?.(updated);
    } catch (err) {
      error = { cause: err, during: 'action' };
    } finally {
      setReview((current) => current.confirmation === pending ? {
        ...current,
        confirmation: undefined,
        error,
        editedDraft: !error && pending.action === 'request_changes' ? undefined : current.editedDraft,
      } : current);
      setBusyAction(null);
    }
  }

  async function syncStatus() {
    if (busy || closed) return;
    setBusyAction('sync');
    setReview((current) => ({ ...current, error: undefined, stillOpen: false }));
    try {
      const { task: updated, state } = await apiClient.syncExternalPrStatus(workspaceId, task.id);
      onUpdated?.(updated);
      if (state === 'OPEN') setReview((current) => ({ ...current, stillOpen: true }));
    } catch (err) {
      setReview((current) => ({ ...current, error: { cause: err, during: 'sync' } }));
    } finally {
      setBusyAction(null);
    }
  }

  const cliError = error?.cause instanceof ApiClientError ? error.cause : undefined;

  return (
    <section
      data-testid="drawer-external-pr"
      aria-busy={busy}
      className="min-w-0 space-y-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)]/45 p-3.5"
    >
      <header className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="min-w-0 space-y-1">
          <p className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
            <GitPullRequest className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="wrap-anywhere">{pr.repo}#{pr.number}</span>
          </p>
          <h3 className="wrap-anywhere text-sm font-semibold text-[var(--text-primary)]">{pr.title || task.title}</h3>
        </div>
        {isSafeHttpUrl(pr.url) && (
          <a
            href={pr.url}
            target="_blank"
            rel="noopener noreferrer"
            className="focus-ring inline-flex shrink-0 items-center gap-1 rounded-sm text-xs font-medium text-[var(--accent-fg)] hover:underline"
          >
            {t('board.externalPr.openGitHub')}
            <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
          </a>
        )}
      </header>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-[var(--text-secondary)]">
        {pr.author && <span className="wrap-anywhere">{t('board.externalPr.author', { author: pr.author })}</span>}
        {headSha ? <code className="font-mono-code break-all">{headSha}</code> : t('board.externalPr.awaitingHead')}
      </div>

      {votes.length > 0 ? (
        <ul className="space-y-2 border-t border-[var(--border-subtle)] pt-2.5 text-xs">
          {votes.map((vote) => (
            <li key={vote.reviewerPaneId} className="space-y-0.5">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className="wrap-anywhere font-medium text-[var(--text-primary)]">
                  {panes?.find((pane) => pane.id === vote.reviewerPaneId)?.name ?? t('board.externalPr.reviewer')}
                </span>
                <span className="text-[var(--text-secondary)]">{t(`board.verdict.decision.${vote.decision}`)}</span>
              </div>
              <p className="wrap-anywhere whitespace-pre-wrap text-[var(--text-secondary)]">{vote.summary}</p>
            </li>
          ))}
        </ul>
      ) : !closed && <p className="text-xs text-[var(--text-secondary)]">{t('board.externalPr.awaitingVerdicts')}</p>}

      {(!closed || draft) && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={draftId} className="text-xs font-medium text-[var(--text-primary)]">{t('board.externalPr.draft')}</label>
            {draft && <CopyButton text={draft} variant="secondary" size="xs" />}
          </div>
          <textarea
            id={draftId}
            data-testid="external-pr-draft"
            rows={3}
            maxLength={MAX_EXTERNAL_PR_COMMENT_LENGTH}
            value={draft}
            readOnly={closed || Boolean(pr.changesRequest)}
            disabled={busy}
            onChange={(event) => {
              const editedDraft = event.target.value;
              setReview((current) => ({ ...current, editedDraft }));
            }}
            className="focus-ring block w-full resize-y rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-2 text-xs leading-relaxed text-[var(--text-primary)] disabled:opacity-60"
          />
          {tooLong && <p className="text-xs text-[var(--text-secondary)]">{t('board.externalPr.draftTooLong', { max: MAX_EXTERNAL_PR_COMMENT_LENGTH })}</p>}
        </div>
      )}

      {task.status === 'done' ? (
        <div role="status" className="space-y-1 text-xs">
          <p className="font-medium text-[var(--text-primary)]">{t(completionLabel)}</p>
          {mergedSha && (
            <p className="flex flex-wrap items-baseline gap-x-2 text-[var(--text-secondary)]">
              <span>{t('board.externalPr.mergeCommit')}</span>
              <code className="font-mono-code break-all">{mergedSha}</code>
            </p>
          )}
        </div>
      ) : !closed && (
        <>
          {pr.changesRequest && <p role="status" className="text-xs text-[var(--text-secondary)]">{t('board.externalPr.awaitingUpdate')}</p>}
          {stillOpen && <p role="status" className="text-xs text-[var(--text-secondary)]">{t('board.externalPr.stillOpen')}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="external-pr-request-changes"
              disabled={busy || !canRequestChanges}
              onClick={() => headSha && prepare({ action: 'request_changes', confirmHumanApproval: true, headSha, comment: draft })}
              className={SECONDARY_BUTTON_CLASS}
            >
              {t(ACTION_COPY.request_changes.label)}
            </button>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <select
                aria-label={t('board.merge.options.strategy')}
                data-testid="external-pr-merge-strategy"
                value={strategy}
                disabled={busy || headSha?.length !== 40}
                onChange={(event) => setStrategy(event.target.value as ExternalPrMergeStrategy)}
                className="focus-ring min-h-8 max-w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] disabled:opacity-50"
              >
                {EXTERNAL_PR_MERGE_STRATEGIES.map((option) => <option key={option} value={option}>{t(STRATEGY_LABEL[option])}</option>)}
              </select>
              <button
                type="button"
                data-testid="external-pr-merge"
                disabled={busy || headSha?.length !== 40}
                onClick={() => headSha && prepare({ action: 'merge', confirmHumanApproval: true, headSha, strategy })}
                className={`${BUTTON_CLASS} bg-[var(--accent)] text-white hover:brightness-110`}
              >
                {t(ACTION_COPY.merge.label)}
              </button>
            </div>
            <button
              type="button"
              data-testid="external-pr-mark-done"
              disabled={busy}
              onClick={() => prepare({ action: 'mark_done' })}
              className={`${BUTTON_CLASS} text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]`}
            >
              {t(ACTION_COPY.mark_done.label)}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={syncStatus}
              className={`${BUTTON_CLASS} text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]`}
            >
              {t(busyAction === 'sync' ? 'board.externalPr.syncingStatus' : 'board.externalPr.syncStatus')}
            </button>
          </div>
          {headSha?.length !== 40 && <p className="text-xs text-[var(--text-secondary)]">{t('board.externalPr.fullHeadRequired')}</p>}
        </>
      )}

      {error && (
        <div role="alert" className="space-y-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-2 text-xs text-[var(--text-primary)]">
          <p className="font-medium">{t((cliError && ACTION_ERRORS[cliError.code]) || (
            error.during === 'sync' ? 'board.externalPr.syncFailed' : 'board.externalPr.actionFailed'
          ))}</p>
          {error.during === 'action' && cliError?.code === 'EXTERNAL_PR_GITHUB_FAILED' && (
            <p className="wrap-anywhere whitespace-pre-wrap text-[var(--text-secondary)]">{cliError.message}</p>
          )}
        </div>
      )}

      {pending && (
        <ConfirmDialog
          open
          manageFocus
          destructive={pending.action !== 'mark_done'}
          busy={busy}
          title={t(ACTION_COPY[pending.action].label)}
          description={t(ACTION_COPY[pending.action].confirm, {
            number: pr.number,
            strategy: pending.action === 'merge' ? t(STRATEGY_LABEL[pending.strategy]) : '',
          })}
          details={pending.action !== 'mark_done' && (
            <code className="font-mono-code mt-2 block break-all text-xs text-[var(--text-secondary)]">{pending.headSha}</code>
          )}
          onConfirm={confirmAction}
          onCancel={() => setReview((current) => ({ ...current, confirmation: undefined }))}
        />
      )}
    </section>
  );
}
