import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { AlertTriangle, CheckCircle2, ListChecks, Loader2, RotateCcw, Send, Trash2 } from 'lucide-react';
import type { PaneConfig, Task, TaskAttachment, TaskPriority, WorkspaceConfig } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { selectWorkspacePanes, useAppStore } from '../../store/appStore';
import { dispatchNotice, dispatchPolicy } from '../../utils/deliveries';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { runTaskHandoff } from './pendingTaskHandoffs';
import { DispatchRecipient, type DispatchRole as BatchDispatchTarget, type taskDispatchPlan } from './DispatchRecipient';

export interface BatchTaskRow {
  id: string;
  clientRequestId: string;
  title: string;
  status: 'pending' | 'creating' | 'created' | 'failed';
  createdTask?: Task;
  error?: string;
  handoffError?: true | string;
}

const CHECKLIST_PREFIX_PATTERN = /^(?:[-*•]\s+(?:\[[ xX]\]\s+)?|\[\s?[xX]?\]\s+|\d+[.)]\s+)/;

/**
 * Splits pasted multi-line text into individual task titles, stripping blank lines
 * and common bullet/numbered/checklist prefixes when they leave non-empty text.
 */
export function parseBatchTaskLines(rawText: string): string[] {
  return rawText
    .split(/\r\n|\r|\n|\u2028|\u2029/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return '';
      const cleaned = trimmed.replace(CHECKLIST_PREFIX_PATTERN, '').trim();
      return cleaned || trimmed;
    })
    .filter((line) => line.length > 0);
}

let batchRowCounter = 0;

export function nextClientRequestId(prefix: 'task' | 'batch' = 'batch'): string {
  batchRowCounter += 1;
  const randomPart =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '')
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${randomPart}_${batchRowCounter}`;
}

export function createBatchTaskRows(lines: readonly string[]): BatchTaskRow[] {
  return lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((title) => {
      const clientRequestId = nextClientRequestId();
      return {
        id: `batch-row-${batchRowCounter}`,
        clientRequestId,
        title,
        status: 'pending',
      };
    });
}

export interface BatchTaskChecklistViewProps {
  rows: BatchTaskRow[];
  onChangeRows: (updater: (prev: BatchTaskRow[]) => BatchTaskRow[]) => void;
  workspaces: readonly WorkspaceConfig[];
  activeWorkspace: WorkspaceConfig;
  selectedWorkspaceId: string | null;
  onSelectWorkspaceId: (id: string) => void;
  plan: ReturnType<typeof taskDispatchPlan>;
  onSelectDispatchTarget: (target: BatchDispatchTarget, pane?: PaneConfig) => void;
  priority?: TaskPriority;
  labels?: readonly string[];
  attachments?: readonly TaskAttachment[];
  uploadingAttachments?: boolean;
  submitting: boolean;
  onSubmittingChange: (submitting: boolean) => void;
  onCancel: () => void;
  onAllCreated: () => void;
  onSwitchToSingle?: () => void;
  isSessionActive: () => boolean;
}

export function BatchTaskChecklistView({
  rows,
  onChangeRows,
  workspaces,
  activeWorkspace,
  selectedWorkspaceId,
  onSelectWorkspaceId,
  plan,
  onSelectDispatchTarget,
  priority = 'medium',
  labels = [],
  attachments = [],
  uploadingAttachments = false,
  submitting,
  onSubmittingChange,
  onCancel,
  onAllCreated,
  onSwitchToSingle,
  isSessionActive,
}: BatchTaskChecklistViewProps) {
  const { t, locale } = useI18n();
  const createTask = useAppStore((s) => s.createTask);
  const handoffTask = useAppStore((s) => s.handoffTask);

  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const uploadingAttachmentsRef = useRef(uploadingAttachments);
  uploadingAttachmentsRef.current = uploadingAttachments;
  const runningRef = useRef(false);
  const [committedDispatchTarget, setCommittedDispatchTarget] = useState<BatchDispatchTarget | null>(
    null,
  );
  const committedDispatchTargetRef = useRef<BatchDispatchTarget | null>(null);

  const hasAnyAttemptedRow = rows.some((row) => row.status !== 'pending');
  useEffect(() => {
    if (!hasAnyAttemptedRow && committedDispatchTargetRef.current !== null) {
      committedDispatchTargetRef.current = null;
      setCommittedDispatchTarget(null);
    }
  }, [hasAnyAttemptedRow]);

  const targetWorkspaceId = selectedWorkspaceId ?? activeWorkspace.id;
  const selectedWorkspace =
    targetWorkspaceId === activeWorkspace.id
      ? activeWorkspace
      : workspaces.find((ws) => ws.id === targetWorkspaceId);
  const { advisorPane, devPane, effectiveDispatchTarget, routes, activeRoute, notice, missing } = plan;
  const runtimes = useAppStore(s => selectWorkspacePanes(s, targetWorkspaceId));
  const createdCount = rows.filter((row) => row.status === 'created').length;
  const failedCount = rows.filter((row) => row.status === 'failed').length;
  const pendingValidCount = rows.filter(
    (row) => row.status === 'pending' && row.title.trim().length > 0,
  ).length;
  const retryableFailedCount = rows.filter(
    (row) => row.status === 'failed' && row.title.trim().length > 0,
  ).length;
  const hasCreatedAny = createdCount > 0;
  const isRetryPhase = failedCount > 0;
  const totalCount = rows.length;

  const runRows = async (
    targetStatuses: ReadonlySet<'pending' | 'failed'>,
    overrideRoute?: BatchDispatchTarget,
  ) => {
    if (!selectedWorkspace || runningRef.current || uploadingAttachmentsRef.current || !isSessionActive()) {
      return;
    }
    const submitWorkspaceId = selectedWorkspace.id;
    const resolvedRoute =
      overrideRoute ?? committedDispatchTargetRef.current ?? effectiveDispatchTarget;
    if ((missing && resolvedRoute !== 'none') || dispatchNotice(routes[resolvedRoute].pane, runtimes, locale)?.blocked) return;
    if (committedDispatchTargetRef.current === null) {
      committedDispatchTargetRef.current = resolvedRoute;
      setCommittedDispatchTarget(resolvedRoute);
      onSelectDispatchTarget(resolvedRoute, routes[resolvedRoute].pane);
    }
    const routeSpec = routes[resolvedRoute];
    const resolvedTargetPane = routeSpec.pane;

    const candidates = rowsRef.current.filter(
      (row) =>
        (row.status === 'pending' || row.status === 'failed') &&
        targetStatuses.has(row.status) &&
        !row.createdTask &&
        row.title.trim().length > 0,
    );
    if (candidates.length === 0) return;

    runningRef.current = true;
    onSubmittingChange(true);

    let handoffFailed = rowsRef.current.some(row => row.handoffError);
    const statusTracker = new Map<string, BatchTaskRow['status']>(
      rowsRef.current.map((row) => [row.id, row.status]),
    );

    try {
      for (const candidate of candidates) {
        if (!isSessionActive()) break;
        const currentRow = rowsRef.current.find((r) => r.id === candidate.id);
        // Never re-create a card that has already succeeded or been removed.
        if (!currentRow || currentRow.status === 'created' || currentRow.createdTask) continue;
        const trimmedTitle = currentRow.title.trim();
        if (!trimmedTitle) continue;

        statusTracker.set(currentRow.id, 'creating');
        onChangeRows((prev) =>
          prev.map((row) =>
            row.id === currentRow.id
              ? { ...row, status: 'creating', error: undefined }
              : row,
          ),
        );

        let created: Task | null = null;
        let createErrMessage: string | undefined;
        try {
          created = await createTask(
            {
              source: 'manual',
              title: trimmedTitle,
              description: '',
              priority,
              status: 'inbox',
              labels: [...labels],
              clientRequestId: currentRow.clientRequestId,
              ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
            },
            submitWorkspaceId,
          );
        } catch (err) {
          created = null;
          createErrMessage = err instanceof Error && err.message.trim() ? err.message.trim() : undefined;
        }

        if (!created) {
          statusTracker.set(currentRow.id, 'failed');
          if (isSessionActive()) {
            onChangeRows((prev) =>
              prev.map((row) =>
                row.id === currentRow.id
                  ? {
                      ...row,
                      status: 'failed',
                      error: createErrMessage || t('board.batchCreate.rowFailedFallback'),
                    }
                  : row,
              ),
            );
          }
          continue;
        }

        statusTracker.set(currentRow.id, 'created');
        if (isSessionActive()) {
          onChangeRows((prev) =>
            prev.map((row) =>
              row.id === currentRow.id
                ? { ...row, status: 'created', createdTask: created, error: undefined }
                : row,
            ),
          );
        }

        if (created.workspaceId === submitWorkspaceId && resolvedTargetPane) {
          const message =
            resolvedRoute === 'advisor'
              ? `New incoming task [${created.title}]: Please inspect the board and codebase, triage/split if needed, and assign Dev via \`24h handoff dev ... --kind assign\`.`
              : `Task [${created.title}]: Please inspect and implement according to repo conventions.`;
          try {
            await runTaskHandoff(created, async (saved) => {
              const delivered = await handoffTask(
                saved.id,
                {
                  toPaneId: resolvedTargetPane.id,
                  creationRequestId: currentRow.clientRequestId,
                  kind: 'assign',
                  message,
                  ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
                  ...dispatchPolicy(resolvedTargetPane),
                },
                saved.workspaceId,
              );
              if (!delivered) {
                handoffFailed = true;
                if (isSessionActive()) onChangeRows(prev => prev.map(row =>
                  row.id === currentRow.id ? { ...row, handoffError: true } : row,
                ));
              }
            });
          } catch (err) {
            handoffFailed = true;
            if (isSessionActive()) {
              const warning = err instanceof Error && err.message.trim()
                ? err.message.trim()
                : true;
              onChangeRows((prev) =>
                prev.map((row) =>
                  row.id === currentRow.id ? { ...row, handoffError: warning } : row,
                ),
              );
            }
            useAppStore.getState().pushToast({
              title: t('toast.task.handoffFailed'),
              description: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          }
        }
      }
    } finally {
      runningRef.current = false;
      if (isSessionActive()) {
        onSubmittingChange(false);
        const remainingIncomplete = rowsRef.current.some((row) => {
          const tracked = statusTracker.get(row.id) ?? row.status;
          return tracked !== 'created' && row.title.trim().length > 0;
        });
        if (!remainingIncomplete && !handoffFailed && rowsRef.current.length > 0) {
          onAllCreated();
        }
      }
    }
  };

  const handleChecklistKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposingEvent(e.nativeEvent)) return;
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      if (submitting || uploadingAttachments || uploadingAttachmentsRef.current || !selectedWorkspace) {
        return;
      }
      if (isRetryPhase) {
        if (retryableFailedCount > 0) void runRows(new Set(['failed']));
      } else if (pendingValidCount > 0) {
        void runRows(new Set(['pending']));
      }
    }
  };

  return (
    <div
      data-testid="batch-task-checklist"
      onKeyDown={handleChecklistKeyDown}
      className="task-composer-form flex min-h-0 flex-1 flex-col"
    >
      <div className="task-composer-fields min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 py-3.5 @[24rem]:px-5">
        {/* Verification bar: task count, target workspace, dispatch mode */}
        <div
          data-testid="batch-task-summary"
          className="grid grid-cols-1 gap-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/45 p-3 @[26rem]:grid-cols-3"
        >
          <div className="min-w-0">
            <div className="text-[0.65625rem] font-medium text-[var(--text-muted)]">
              {t('board.batchCreate.modalTitle')}
            </div>
            <div
              data-testid="batch-task-count"
              className="mt-1 flex items-center gap-1.5 text-xs font-semibold tabular-nums text-[var(--text-primary)]"
            >
              <ListChecks className="h-3.5 w-3.5 shrink-0 text-[var(--accent-fg)]" aria-hidden="true" />
              <span>{t('board.batchCreate.countLabel', { count: totalCount })}</span>
            </div>
          </div>

          <div className="min-w-0">
            <label
              htmlFor="batch-task-workspace-select"
              className="block text-[0.65625rem] font-medium text-[var(--text-muted)]"
            >
              {t('board.batchCreate.workspaceLabel')}
            </label>
            <select
              id="batch-task-workspace-select"
              data-testid="batch-task-workspace-select"
              value={targetWorkspaceId}
              disabled={submitting || hasCreatedAny}
              onChange={(e) => {
                committedDispatchTargetRef.current = null;
                setCommittedDispatchTarget(null);
                onSelectWorkspaceId(e.target.value);
              }}
              className="focus-ring mt-1 h-7 w-full truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs font-medium text-[var(--text-primary)] disabled:opacity-65"
            >
              {!selectedWorkspace && (
                <option value={targetWorkspaceId} disabled>
                  {t('board.newTaskModal.targetUnavailable')}
                </option>
              )}
              {!workspaces.some((ws) => ws.id === activeWorkspace.id) && (
                <option value={activeWorkspace.id}>{activeWorkspace.name}</option>
              )}
              {workspaces.map((ws) => (
                <option key={ws.id} value={ws.id}>
                  {ws.name}
                </option>
              ))}
            </select>
          </div>

          <div className="min-w-0">
            <label
              htmlFor="batch-task-dispatch-select"
              className="block text-[0.65625rem] font-medium text-[var(--text-muted)]"
            >
              {t('board.batchCreate.dispatchLabel')}
            </label>
            <select
              id="batch-task-dispatch-select"
              data-testid="batch-task-dispatch-select"
              value={missing ? '' : effectiveDispatchTarget}
              disabled={submitting || (committedDispatchTarget !== null && !notice?.blocked)}
              onChange={(e) => {
                const next = e.target.value as BatchDispatchTarget;
                if (notice?.blocked) {
                  committedDispatchTargetRef.current = null;
                  setCommittedDispatchTarget(null);
                }
                onSelectDispatchTarget(next, routes[next].pane);
              }}
              className="focus-ring mt-1 h-7 w-full truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs font-medium text-[var(--text-primary)] disabled:opacity-65"
            >
              {missing && <option value="" disabled>{t('board.delivery.choose')}</option>}
              {advisorPane && (
                <option value="advisor">{routes.advisor.label}</option>
              )}
              {devPane && (
                <option value="dev">{routes.dev.label}</option>
              )}
              <option value="none">{routes.none.label}</option>
            </select>
          </div>
        </div>

        {effectiveDispatchTarget !== 'none' && (
          <DispatchRecipient testId="batch-task-recipient" candidates={plan.candidates}
            selected={missing ? undefined : activeRoute.pane} runtimes={runtimes}
            disabled={submitting || (committedDispatchTarget !== null && !notice?.blocked)}
            onSelect={pane => onSelectDispatchTarget(effectiveDispatchTarget, pane)} />
        )}
        <p className="text-[0.6875rem] text-[var(--text-muted)]">
          {notice?.hint ?? activeRoute.hint}
        </p>

        {!submitting && failedCount > 0 && (
          <div
            role="alert"
            data-testid="batch-task-partial-banner"
            className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="[overflow-wrap:anywhere]">
              {t('board.batchCreate.partialSummary', {
                created: createdCount,
                total: totalCount,
                failed: failedCount,
              })}
            </span>
          </div>
        )}

        {/* Per-row checklist preview & results */}
        <ol data-testid="batch-task-list" className="space-y-1.5">
          {rows.map((row, index) => {
            const locked = submitting || row.status === 'created' || row.status === 'creating';
            return (
              <li
                key={row.id}
                data-testid={`batch-task-row-${index}`}
                data-status={row.status}
                className={`rounded-lg border px-2.5 py-2 transition-colors ${
                  row.status === 'created'
                    ? 'border-emerald-500/30 bg-emerald-500/[0.06]'
                    : row.status === 'failed'
                      ? 'border-rose-500/35 bg-rose-500/[0.06]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-app)]/60'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span className="font-mono-code tabular-nums inline-flex h-5 w-5 shrink-0 items-center justify-center rounded bg-[var(--bg-elevated)] text-[0.625rem] font-semibold text-[var(--text-secondary)]">
                    {index + 1}
                  </span>

                  {row.status === 'created' ? (
                    <span className="min-w-0 flex-1 truncate text-xs font-medium text-[var(--text-primary)]">
                      {row.title}
                    </span>
                  ) : (
                    <input
                      type="text"
                      data-testid={`batch-task-row-input-${index}`}
                      aria-label={t('board.batchCreate.rowAria', { index: index + 1 })}
                      value={row.title}
                      disabled={locked}
                      onChange={(e) => {
                        const nextTitle = e.target.value;
                        const clientRequestId = row.status === 'failed' && row.title.trim() !== nextTitle.trim()
                          ? nextClientRequestId() : row.clientRequestId;
                        onChangeRows((prev) =>
                          prev.map((item) =>
                            item.id === row.id ? { ...item, title: nextTitle, clientRequestId } : item,
                          ),
                        );
                      }}
                      className="focus-ring h-7 min-w-0 flex-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent-fg)] disabled:opacity-60"
                    />
                  )}

                  {/* Row status chip */}
                  {row.status === 'creating' && (
                    <span className="inline-flex shrink-0 items-center gap-1 text-[0.6875rem] text-[var(--text-muted)]">
                      <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      <span>{t('board.batchCreate.status.creating')}</span>
                    </span>
                  )}
                  {row.status === 'created' && (
                    <span
                      data-testid={`batch-task-row-status-${index}`}
                      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[0.65625rem] font-medium text-emerald-700 dark:text-emerald-300"
                    >
                      <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span>
                        {typeof row.createdTask?.seq === 'number'
                          ? t('board.batchCreate.status.createdSeq', { seq: row.createdTask.seq })
                          : t('board.batchCreate.status.created')}
                      </span>
                    </span>
                  )}
                  {row.status === 'failed' && (
                    <span
                      data-testid={`batch-task-row-status-${index}`}
                      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[0.65625rem] font-medium text-rose-700 dark:text-rose-300"
                    >
                      <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span>{t('board.batchCreate.status.failed')}</span>
                    </span>
                  )}

                  {!locked && (
                    <button
                      type="button"
                      data-testid={`batch-task-row-remove-${index}`}
                      aria-label={t('board.batchCreate.removeRowAria', { index: index + 1 })}
                      onClick={() => {
                        onChangeRows((prev) => prev.filter((item) => item.id !== row.id));
                      }}
                      className="focus-ring inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-rose-600 dark:hover:text-rose-400"
                    >
                      <Trash2 className="h-3 w-3" aria-hidden="true" />
                    </button>
                  )}
                </div>

                {row.status === 'failed' && row.error && (
                  <p
                    role="alert"
                    data-testid={`batch-task-row-error-${index}`}
                    className="mt-1 pl-7 text-[0.6875rem] [overflow-wrap:anywhere] text-rose-700 dark:text-rose-300"
                  >
                    {row.error}
                  </p>
                )}
                {row.status === 'created' && row.handoffError && (
                  <p className="mt-1 pl-7 text-[0.6875rem] [overflow-wrap:anywhere] text-amber-700 dark:text-amber-300">
                    {t('board.batchCreate.handoffWarning')}
                    {typeof row.handoffError === 'string' && ` (${row.handoffError})`}
                  </p>
                )}
              </li>
            );
          })}
        </ol>
      </div>

      {/* Footer */}
      <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-rail)]/50 px-4 py-3 @[24rem]:px-5">
        {uploadingAttachments ? (
          <span
            role="status"
            data-testid="batch-task-uploading-hint"
            className="flex min-w-0 items-center gap-1.5 text-xs text-[var(--accent-fg)]"
          >
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            <span className="truncate">{t('board.attachments.uploadingWaitHint')}</span>
          </span>
        ) : onSwitchToSingle && !hasCreatedAny && !isRetryPhase ? (
          <button
            type="button"
            data-testid="batch-task-switch-single"
            disabled={submitting}
            onClick={onSwitchToSingle}
            className="focus-ring min-h-8 cursor-pointer rounded-md px-2 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            {t('board.batchCreate.backToSingle')}
          </button>
        ) : null}

        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            data-testid="batch-task-cancel"
            disabled={submitting}
            onClick={onCancel}
            className="focus-ring min-h-9 cursor-pointer rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            {hasCreatedAny ? t('board.batchCreate.doneClose') : t('common.cancel')}
          </button>

          {isRetryPhase ? (
            <button
              type="button"
              data-testid="batch-task-retry-failed"
              disabled={notice?.blocked || submitting || uploadingAttachments || !selectedWorkspace || retryableFailedCount === 0}
              aria-busy={submitting || uploadingAttachments || undefined}
              title={uploadingAttachments ? t('board.attachments.uploadingWaitHint') : undefined}
              onClick={() => void runRows(new Set(['failed']))}
              className="focus-ring inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-md bg-[var(--accent)] px-3.5 py-1 text-xs font-semibold text-white transition enabled:hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting || uploadingAttachments ? (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              ) : (
                <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              )}
              <span>
                {submitting
                  ? t('board.batchCreate.retrying')
                  : uploadingAttachments
                    ? t('board.attachments.uploading')
                    : t('board.batchCreate.retryFailed', { count: retryableFailedCount })}
              </span>
            </button>
          ) : hasCreatedAny && pendingValidCount === 0 ? null : (
            <>
              {(activeRoute.pane || missing) && (
                <button
                  type="button"
                  data-testid="batch-task-queue-only"
                  disabled={submitting || uploadingAttachments || !selectedWorkspace || pendingValidCount === 0}
                  title={uploadingAttachments ? t('board.attachments.uploadingWaitHint') : undefined}
                  onClick={() => void runRows(new Set(['pending']), 'none')}
                  className="focus-ring min-h-9 cursor-pointer rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t('board.batchCreate.queueOnlyCount', { count: pendingValidCount })}
                </button>
              )}
              <button
                type="button"
                data-testid="batch-task-submit"
                disabled={notice?.blocked || submitting || uploadingAttachments || !selectedWorkspace || pendingValidCount === 0}
                aria-busy={submitting || uploadingAttachments || undefined}
                title={uploadingAttachments ? t('board.attachments.uploadingWaitHint') : undefined}
                onClick={() => void runRows(new Set(['pending']))}
                className="focus-ring inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-md bg-[var(--accent)] px-3.5 py-1 text-xs font-semibold text-white transition enabled:hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {submitting || uploadingAttachments ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                ) : activeRoute.pane ? (
                  <Send className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                ) : null}
                <span>
                  {submitting
                    ? t('board.newTaskModal.creating')
                    : uploadingAttachments
                      ? t('board.attachments.uploading')
                      : missing ? t('board.delivery.choose')
                      : activeRoute.pane
                        ? t('board.batchCreate.createAndSendCount', {
                            count: pendingValidCount,
                            name: activeRoute.pane.name,
                          })
                        : t('board.batchCreate.createCount', { count: pendingValidCount })}
                </span>
              </button>
            </>
          )}
        </div>
      </footer>
    </div>
  );
}
