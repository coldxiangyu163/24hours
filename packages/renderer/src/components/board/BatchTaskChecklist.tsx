import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { AlertTriangle, CheckCircle2, ListChecks, LoaderCircle, RotateCcw, Send, Trash2 } from 'lucide-react';
import type { Task, TaskAttachment, TaskPriority, WorkspaceConfig } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { DialogBody, DialogFooter } from '../ui/dialog';
import { Field } from '../ui/field';
import { Input } from '../ui/input';
import { Select, type SelectOption } from '../ui/listbox';
import { Notice } from '../ui/notice';
import { Spinner } from '../ui/spinner';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { runTaskHandoff } from './pendingTaskHandoffs';

export type BatchDispatchTarget = 'advisor' | 'dev' | 'none';

export interface BatchTaskRow {
  id: string;
  clientRequestId: string;
  title: string;
  status: 'pending' | 'creating' | 'created' | 'failed';
  createdTask?: Task;
  error?: string;
  handoffError?: string;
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

function nextClientRequestId(): string {
  batchRowCounter += 1;
  const randomPart =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '')
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `batch_${randomPart}_${batchRowCounter}`;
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
  dispatchTarget: BatchDispatchTarget | null;
  onSelectDispatchTarget: (target: BatchDispatchTarget) => void;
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
  dispatchTarget,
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
  const { t } = useI18n();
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
  const advisorPane = selectedWorkspace?.panes.find((pane) => pane.role === 'advisor');
  const devPane = selectedWorkspace?.panes.find((pane) => pane.role === 'dev');
  const defaultDispatchTarget: BatchDispatchTarget = advisorPane
    ? 'advisor'
    : devPane
      ? 'dev'
      : 'none';

  const preferredDispatchTarget = committedDispatchTarget ?? dispatchTarget ?? defaultDispatchTarget;
  const effectiveDispatchTarget: BatchDispatchTarget =
    preferredDispatchTarget === 'advisor' && !advisorPane
      ? devPane ? 'dev' : 'none'
      : preferredDispatchTarget === 'dev' && !devPane
        ? advisorPane ? 'advisor' : 'none'
        : preferredDispatchTarget;

  const routes = useMemo(
    () =>
      ({
        advisor: {
          pane: advisorPane,
          label: advisorPane ? t('board.newTaskModal.dispatchAdvisor', { name: advisorPane.name }) : '',
          status: 'inbox' as const,
          hint: t('board.newTaskModal.advisorStartsInbox'),
        },
        dev: {
          pane: devPane,
          label: devPane ? t('board.newTaskModal.dispatchDev', { name: devPane.name }) : '',
          status: 'active' as const,
          hint: t('board.newTaskModal.dispatchedStartsActive'),
        },
        none: {
          pane: undefined,
          label: t('board.newTaskModal.dispatchNone'),
          status: 'inbox' as const,
          hint: t('board.newTaskModal.queueOnlyHint'),
        },
      }) as const,
    [advisorPane, devPane, t],
  );

  const activeRoute = routes[effectiveDispatchTarget];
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
    if (committedDispatchTargetRef.current === null) {
      committedDispatchTargetRef.current = resolvedRoute;
      setCommittedDispatchTarget(resolvedRoute);
      onSelectDispatchTarget(resolvedRoute);
    }
    const routeSpec = routes[resolvedRoute];
    const resolvedTargetPane = routeSpec.pane;
    const resolvedStatus = routeSpec.status;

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
              status: resolvedStatus,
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
            await runTaskHandoff(created, (saved) =>
              handoffTask(
                saved.id,
                {
                  toPaneId: resolvedTargetPane.id,
                  kind: 'assign',
                  message,
                  ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
                  respectDraftShield: true,
                },
                saved.workspaceId,
              ),
            );
          } catch (err) {
            if (isSessionActive()) {
              const warning = err instanceof Error && err.message.trim()
                ? err.message.trim()
                : t('board.batchCreate.handoffWarning');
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
        if (!remainingIncomplete && rowsRef.current.length > 0) {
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

  const workspaceOptions: SelectOption[] = [
    ...(workspaces.some((ws) => ws.id === activeWorkspace.id)
      ? []
      : [{ value: activeWorkspace.id, label: activeWorkspace.name }]),
    ...workspaces.map((ws) => ({ value: ws.id, label: ws.name })),
  ];
  const dispatchOptions: SelectOption<BatchDispatchTarget>[] = [
    ...(advisorPane ? [{ value: 'advisor' as const, label: routes.advisor.label }] : []),
    ...(devPane ? [{ value: 'dev' as const, label: routes.dev.label }] : []),
    { value: 'none', label: routes.none.label },
  ];

  return (
    <div
      data-testid="batch-task-checklist"
      onKeyDown={handleChecklistKeyDown}
      className="flex min-h-0 flex-1 flex-col"
    >
      <DialogBody>
        {/* Verification bar: task count, target workspace, dispatch mode */}
        <div
          data-testid="batch-task-summary"
          className="grid grid-cols-1 gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/45 p-3 @[26rem]:grid-cols-3"
        >
          <div className="min-w-0">
            <p className="text-13 font-medium text-[var(--text-primary)]">
              {t('board.batchCreate.modalTitle')}
            </p>
            <p
              data-testid="batch-task-count"
              className="mt-1.5 flex h-7 items-center gap-1.5 text-13 font-semibold tabular-nums text-[var(--text-primary)]"
            >
              <ListChecks className="size-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
              <span>{t('board.batchCreate.countLabel', { count: totalCount })}</span>
            </p>
          </div>

          <Field label={t('board.batchCreate.workspaceLabel')} className="min-w-0">
            <Select
              data-testid="batch-task-workspace-select"
              value={targetWorkspaceId}
              options={workspaceOptions}
              placeholder={t('board.newTaskModal.targetUnavailable')}
              disabled={submitting || hasCreatedAny}
              onChange={onSelectWorkspaceId}
              className="w-full"
            />
          </Field>

          <Field label={t('board.batchCreate.dispatchLabel')} className="min-w-0">
            <Select
              data-testid="batch-task-dispatch-select"
              value={effectiveDispatchTarget}
              options={dispatchOptions}
              disabled={submitting || committedDispatchTarget !== null}
              onChange={onSelectDispatchTarget}
              className="w-full"
            />
          </Field>
        </div>

        <p className="text-12 text-[var(--text-muted)]">{activeRoute.hint}</p>

        {!submitting && failedCount > 0 && (
          <Notice tone="warn" data-testid="batch-task-partial-banner">
            {t('board.batchCreate.partialSummary', {
              created: createdCount,
              total: totalCount,
              failed: failedCount,
            })}
          </Notice>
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
                    ? 'border-[var(--ok-border)] bg-[var(--ok-bg)]'
                    : row.status === 'failed'
                      ? 'border-[var(--danger-border)] bg-[var(--danger-bg)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-app)]'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span className="font-mono-code tabular-nums inline-flex size-5 shrink-0 items-center justify-center rounded-sm bg-[var(--bg-elevated)] text-11 font-semibold text-[var(--text-secondary)]">
                    {index + 1}
                  </span>

                  {row.status === 'created' ? (
                    <span className="min-w-0 flex-1 truncate text-13 font-medium text-[var(--text-primary)]">
                      {row.title}
                    </span>
                  ) : (
                    <Input
                      type="text"
                      data-testid={`batch-task-row-input-${index}`}
                      aria-label={t('board.batchCreate.rowAria', { index: index + 1 })}
                      value={row.title}
                      disabled={locked}
                      onChange={(e) => {
                        const nextTitle = e.target.value;
                        onChangeRows((prev) =>
                          prev.map((item) =>
                            item.id === row.id ? { ...item, title: nextTitle } : item,
                          ),
                        );
                      }}
                      className="flex-1"
                    />
                  )}

                  {/* Row status chip */}
                  {row.status === 'creating' && (
                    <span className="inline-flex shrink-0 items-center gap-1 text-12 text-[var(--text-muted)]">
                      <Spinner size={12} label={t('board.batchCreate.status.creating')} />
                      <span aria-hidden="true">{t('board.batchCreate.status.creating')}</span>
                    </span>
                  )}
                  {row.status === 'created' && (
                    <Badge tone="ok" data-testid={`batch-task-row-status-${index}`}>
                      <CheckCircle2 aria-hidden="true" />
                      <span>
                        {typeof row.createdTask?.seq === 'number'
                          ? t('board.batchCreate.status.createdSeq', { seq: row.createdTask.seq })
                          : t('board.batchCreate.status.created')}
                      </span>
                    </Badge>
                  )}
                  {row.status === 'failed' && (
                    <Badge tone="danger" data-testid={`batch-task-row-status-${index}`}>
                      <AlertTriangle aria-hidden="true" />
                      <span>{t('board.batchCreate.status.failed')}</span>
                    </Badge>
                  )}

                  {!locked && (
                    <Button
                      variant="secondary"
                      size="sm"
                      iconOnly
                      data-testid={`batch-task-row-remove-${index}`}
                      aria-label={t('board.batchCreate.removeRowAria', { index: index + 1 })}
                      onClick={() => {
                        onChangeRows((prev) => prev.filter((item) => item.id !== row.id));
                      }}
                    >
                      <Trash2 aria-hidden="true" />
                    </Button>
                  )}
                </div>

                {row.status === 'failed' && row.error && (
                  <p
                    role="alert"
                    data-testid={`batch-task-row-error-${index}`}
                    className="mt-1 pl-7 text-12 [overflow-wrap:anywhere] text-[var(--danger-fg)]"
                  >
                    {row.error}
                  </p>
                )}
                {row.status === 'created' && row.handoffError && (
                  <p className="mt-1 pl-7 text-12 [overflow-wrap:anywhere] text-[var(--warn-fg)]">
                    {t('board.batchCreate.handoffWarning')} ({row.handoffError})
                  </p>
                )}
              </li>
            );
          })}
        </ol>
      </DialogBody>

      <DialogFooter>
        {uploadingAttachments ? (
          <span
            data-testid="batch-task-uploading-hint"
            className="mr-auto flex min-w-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]"
          >
            <Spinner label={t('board.attachments.uploadingWaitHint')} />
            <span aria-hidden="true" className="truncate">{t('board.attachments.uploadingWaitHint')}</span>
          </span>
        ) : onSwitchToSingle && !hasCreatedAny && !isRetryPhase ? (
          <Button
            variant="secondary"
            size="lg"
            data-testid="batch-task-switch-single"
            disabled={submitting}
            onClick={onSwitchToSingle}
            className="mr-auto"
          >
            {t('board.batchCreate.backToSingle')}
          </Button>
        ) : null}

        <Button
          variant="secondary"
          size="lg"
          data-testid="batch-task-cancel"
          disabled={submitting}
          onClick={onCancel}
        >
          {hasCreatedAny ? t('board.batchCreate.doneClose') : t('common.cancel')}
        </Button>

        {isRetryPhase ? (
          <Button
            variant="tinted"
            size="lg"
            data-testid="batch-task-retry-failed"
            disabled={submitting || uploadingAttachments || !selectedWorkspace || retryableFailedCount === 0}
            aria-busy={submitting || uploadingAttachments || undefined}
            title={uploadingAttachments ? t('board.attachments.uploadingWaitHint') : undefined}
            onClick={() => void runRows(new Set(['failed']))}
          >
            {submitting || uploadingAttachments ? (
              <LoaderCircle className="animate-spin" aria-hidden="true" />
            ) : (
              <RotateCcw aria-hidden="true" />
            )}
            <span>
              {submitting
                ? t('board.batchCreate.retrying')
                : uploadingAttachments
                  ? t('board.attachments.uploading')
                  : t('board.batchCreate.retryFailed', { count: retryableFailedCount })}
            </span>
          </Button>
        ) : hasCreatedAny && pendingValidCount === 0 ? null : (
          <>
            {activeRoute.pane && (
              <Button
                variant="secondary"
                size="lg"
                data-testid="batch-task-queue-only"
                disabled={submitting || uploadingAttachments || !selectedWorkspace || pendingValidCount === 0}
                title={uploadingAttachments ? t('board.attachments.uploadingWaitHint') : undefined}
                onClick={() => void runRows(new Set(['pending']), 'none')}
              >
                {t('board.batchCreate.queueOnlyCount', { count: pendingValidCount })}
              </Button>
            )}
            <Button
              variant="tinted"
              size="lg"
              data-testid="batch-task-submit"
              disabled={submitting || uploadingAttachments || !selectedWorkspace || pendingValidCount === 0}
              aria-busy={submitting || uploadingAttachments || undefined}
              title={uploadingAttachments ? t('board.attachments.uploadingWaitHint') : undefined}
              onClick={() => void runRows(new Set(['pending']))}
            >
              {submitting || uploadingAttachments ? (
                <LoaderCircle className="animate-spin" aria-hidden="true" />
              ) : activeRoute.pane ? (
                <Send aria-hidden="true" />
              ) : null}
              <span>
                {submitting
                  ? t('board.newTaskModal.creating')
                  : uploadingAttachments
                    ? t('board.attachments.uploading')
                    : activeRoute.pane
                      ? t('board.batchCreate.createAndSendCount', {
                          count: pendingValidCount,
                          name: activeRoute.pane.name,
                        })
                      : t('board.batchCreate.createCount', { count: pendingValidCount })}
              </span>
            </Button>
          </>
        )}
      </DialogFooter>
    </div>
  );
}
