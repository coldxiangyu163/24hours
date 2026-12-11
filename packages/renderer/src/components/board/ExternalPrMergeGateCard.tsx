import { useState } from 'react';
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
import { Button } from '../ui/button';
import { DetailRow, DetailRows, DetailSection, ExpandableText } from '../ui/detail';
import { Field } from '../ui/field';
import { ArrowUpRightIcon, PullRequestIcon } from '../ui/icons';
import { Textarea } from '../ui/input';
import { Select } from '../ui/listbox';
import { Notice } from '../ui/notice';

const ACTION_COPY = {
  request_changes: { label: 'board.externalPr.requestChanges', confirm: 'board.externalPr.confirmRequestChanges' },
  merge: { label: 'board.externalPr.merge', confirm: 'board.externalPr.confirmMerge' },
  mark_done: { label: 'board.externalPr.markDone', confirm: 'board.externalPr.confirmMarkDone' },
} as const;

const STRATEGY_LABEL: Record<ExternalPrMergeStrategy, TranslationKey> = {
  merge: 'board.merge.options.strategyShortMerge',
  squash: 'board.merge.options.strategyShortSquash',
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
  error?: Error;
}

export function ExternalPrMergeGateCard({ workspaceId, task, pr, onUpdated }: ExternalPrMergeGateCardProps) {
  const { t } = useI18n();
  const panes = useAppStore((state) => state.activeWorkspace?.panes);
  const round = Math.max(1, task.reviewRound);
  const headSha = normalizeExternalPrHeadSha(pr.headSha);
  const [review, setReview] = useState<ReviewState>(() => ({ round, headSha }));
  const [strategy, setStrategy] = useState<ExternalPrMergeStrategy>('merge');
  const [busy, setBusy] = useState(false);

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

  const { editedDraft, confirmation, error } = review;
  const draft = editedDraft ?? pr.draftReviewComment ?? '';
  const tooLong = draft.length > MAX_EXTERNAL_PR_COMMENT_LENGTH;
  const closed = task.archived || task.status === 'done';
  const canRequestChanges = Boolean(headSha && !pr.changesRequest && draft.trim() && !tooLong);
  const votes = task.reviewVerdicts ?? (task.lastReviewVerdict ? [task.lastReviewVerdict] : []);
  const pending = confirmation && (
    busy || (!closed && (confirmation.action === 'mark_done' || confirmation.headSha === headSha))
  ) ? confirmation : null;

  function prepare(request: ExternalPrActionRequest) {
    setReview((current) => ({ ...current, error: undefined, confirmation: request }));
  }

  async function confirmAction() {
    if (!pending || busy) return;
    setBusy(true);
    let actionError: Error | undefined;
    try {
      const { task: updated } = await apiClient.runExternalPrAction(workspaceId, task.id, pending);
      onUpdated?.(updated);
    } catch (err) {
      actionError = err instanceof Error ? err : new Error();
    } finally {
      setReview((current) => current.confirmation === pending ? {
        ...current,
        confirmation: undefined,
        error: actionError,
        editedDraft: !actionError && pending.action === 'request_changes' ? undefined : current.editedDraft,
      } : current);
      setBusy(false);
    }
  }

  return (
    <DetailSection
      data-testid="drawer-external-pr"
      aria-busy={busy}
      title={
        <span className="flex min-w-0 items-center gap-1.5">
          <PullRequestIcon className="size-3.5 shrink-0" />
          <span className="wrap-anywhere">{pr.repo}#{pr.number}</span>
        </span>
      }
      actions={
        isSafeHttpUrl(pr.url) && (
          <a
            href={pr.url}
            target="_blank"
            rel="noopener noreferrer"
            className="focus-ring inline-flex items-center gap-1 rounded-sm font-medium text-[var(--accent-fg)] hover:underline"
          >
            {t('board.externalPr.openGitHub')}
            <ArrowUpRightIcon className="size-3" />
          </a>
        )
      }
    >
      <div className="grid min-w-0 gap-1">
        <p className="wrap-anywhere text-13 font-medium text-[var(--text-primary)]">{pr.title || task.title}</p>
        <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-12 text-[var(--text-secondary)]">
          {pr.author && <span className="wrap-anywhere">{t('board.externalPr.author', { author: pr.author })}</span>}
          {headSha ? <code className="font-mono-code break-all">{headSha}</code> : <span>{t('board.externalPr.awaitingHead')}</span>}
        </p>
      </div>

      {votes.length > 0 ? (
        <DetailRows>
          {votes.map((vote) => (
            <DetailRow
              key={vote.reviewerPaneId}
              title={panes?.find((pane) => pane.id === vote.reviewerPaneId)?.name ?? t('board.externalPr.reviewer')}
              meta={t(`board.verdict.decision.${vote.decision}`)}
            >
              {vote.summary && <ExpandableText text={vote.summary} />}
            </DetailRow>
          ))}
        </DetailRows>
      ) : !closed && <p className="text-12 text-[var(--text-secondary)]">{t('board.externalPr.awaitingVerdicts')}</p>}

      {(!closed || draft) && (
        <Field
          label={t('board.externalPr.draft')}
          labelAction={draft && <CopyButton text={draft} variant="secondary" size="sm" />}
          error={tooLong ? t('board.externalPr.draftTooLong', { max: MAX_EXTERNAL_PR_COMMENT_LENGTH }) : undefined}
        >
          <Textarea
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
          />
        </Field>
      )}

      {task.status === 'done' ? (
        <p className="text-12 font-medium text-[var(--text-primary)]" role="status">
          {t(pr.merge ? 'board.externalPr.merged' : 'board.archive.status.done')}
        </p>
      ) : !closed && (
        <>
          {pr.changesRequest && <p role="status" className="text-12 text-[var(--text-secondary)]">{t('board.externalPr.awaitingUpdate')}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              data-testid="external-pr-request-changes"
              disabled={busy || !canRequestChanges}
              onClick={() => headSha && prepare({ action: 'request_changes', confirmHumanApproval: true, headSha, comment: draft })}
            >
              {t(ACTION_COPY.request_changes.label)}
            </Button>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Select
                aria-label={t('board.merge.options.strategy')}
                data-testid="external-pr-merge-strategy"
                value={strategy}
                disabled={busy || headSha?.length !== 40}
                onChange={setStrategy}
                options={EXTERNAL_PR_MERGE_STRATEGIES.map((option) => ({ value: option, label: t(STRATEGY_LABEL[option]) }))}
              />
              <Button
                variant="tinted"
                data-testid="external-pr-merge"
                disabled={busy || headSha?.length !== 40}
                onClick={() => headSha && prepare({ action: 'merge', confirmHumanApproval: true, headSha, strategy })}
              >
                {t(ACTION_COPY.merge.label)}
              </Button>
            </div>
            <Button
              variant="secondary"
              data-testid="external-pr-mark-done"
              disabled={busy}
              onClick={() => prepare({ action: 'mark_done' })}
            >
              {t(ACTION_COPY.mark_done.label)}
            </Button>
          </div>
          {headSha?.length !== 40 && <p className="text-12 text-[var(--text-secondary)]">{t('board.externalPr.fullHeadRequired')}</p>}
        </>
      )}

      {error && (
        <Notice tone="danger" title={t((error instanceof ApiClientError && ACTION_ERRORS[error.code]) || 'board.externalPr.actionFailed')}>
          {error instanceof ApiClientError && error.code === 'EXTERNAL_PR_GITHUB_FAILED' && (
            <span className="wrap-anywhere whitespace-pre-wrap">{error.message}</span>
          )}
        </Notice>
      )}

      {pending && (
        <ConfirmDialog
          open
          destructive={pending.action !== 'mark_done'}
          busy={busy}
          title={t(ACTION_COPY[pending.action].label)}
          description={t(ACTION_COPY[pending.action].confirm, {
            number: pr.number,
            strategy: pending.action === 'merge' ? t(STRATEGY_LABEL[pending.strategy]) : '',
          })}
          details={pending.action !== 'mark_done' && (
            <code className="font-mono-code mt-2 block break-all text-12 text-[var(--text-secondary)]">{pending.headSha}</code>
          )}
          onConfirm={confirmAction}
          onCancel={() => setReview((current) => ({ ...current, confirmation: undefined }))}
        />
      )}
    </DetailSection>
  );
}
