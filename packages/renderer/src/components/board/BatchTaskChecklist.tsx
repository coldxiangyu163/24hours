import { useEffect, useMemo, useRef, type KeyboardEvent } from 'react';
import {
  ChecklistIcon,
  DeleteIcon,
  LoadingIcon,
  RetryIcon,
  SendIcon,
  SuccessIcon,
  WarningIcon,
} from '../ui/icons';
import type { PaneConfig, Task, TaskAttachment, TaskPriority, WorkspaceConfig } from '@24hours/shared';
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

/** 派发给谁；不派发（仅入队）只经底栏的「仅入队」，不是一个选项 */
export type BatchDispatchTarget = 'advisor' | 'dev';

/**
 * 批次第一次提交时定下的路线，之后补上的行、重试的失败项都沿用；target 为 null 是仅入队。
 * 记下具体窗格的 id：重试按 id 在原工作区里找，派给同一个窗格，不跟着「第一个 Dev」走；
 * 那个窗格不在了就只入队，不改派给别的窗格，也不把任务写成「进行中」却没有窗格接收。
 * 它和批次的行同生命周期，由打开清单的一方保存：关掉弹窗再打开、删掉已尝试的行都不会丢。
 */
export interface BatchRoute {
  target: BatchDispatchTarget | null;
  paneId?: string;
  paneName?: string;
}

export interface BatchTaskRow {
  id: string;
  clientRequestId: string;
  title: string;
  status: 'pending' | 'creating' | 'created' | 'failed';
  createdTask?: Task;
  error?: string;
  handoffError?: string;
  /** 建好了但需要人处理的情况（比如滞留在「进行中」却没有窗格接收），原文显示 */
  warning?: string;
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
  /** 批次定下的路线；还没提交过是 null */
  committedRoute: BatchRoute | null;
  onCommitRoute: (route: BatchRoute) => void;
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
  committedRoute,
  onCommitRoute,
}: BatchTaskChecklistViewProps) {
  const { t } = useI18n();
  const createTask = useAppStore((s) => s.createTask);
  const handoffTask = useAppStore((s) => s.handoffTask);

  // 从单条切过来时，原来带焦点的描述框或按钮已经卸载：焦点落到第一条任务上，接着按 ⌘↵ / Ctrl+↵ 才有效
  const listRef = useRef<HTMLOListElement>(null);
  useEffect(() => {
    listRef.current?.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true });
  }, []);

  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const uploadingAttachmentsRef = useRef(uploadingAttachments);
  uploadingAttachmentsRef.current = uploadingAttachments;
  const runningRef = useRef(false);
  // 运行开始时读一次；定下路线时先写进 ref 再交给上层，同一次运行里不用等上层重新渲染
  const committedRouteRef = useRef<BatchRoute | null>(committedRoute);
  committedRouteRef.current = committedRoute;

  const targetWorkspaceId = selectedWorkspaceId ?? activeWorkspace.id;
  const selectedWorkspace =
    targetWorkspaceId === activeWorkspace.id
      ? activeWorkspace
      : workspaces.find((ws) => ws.id === targetWorkspaceId);
  const advisorPane = selectedWorkspace?.panes.find((pane) => pane.role === 'advisor');
  const devPane = selectedWorkspace?.panes.find((pane) => pane.role === 'dev');
  const defaultDispatchTarget: BatchDispatchTarget | null = advisorPane ? 'advisor' : devPane ? 'dev' : null;

  const preferredDispatchTarget = dispatchTarget ?? defaultDispatchTarget;
  // 选中的窗格不在了时改派另一个；两个都没有时不派发
  const effectiveDispatchTarget: BatchDispatchTarget | null =
    preferredDispatchTarget === 'advisor' && !advisorPane
      ? devPane ? 'dev' : null
      : preferredDispatchTarget === 'dev' && !devPane
        ? advisorPane ? 'advisor' : null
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
      }) as const,
    [advisorPane, devPane, t],
  );

  /** 定下的派发窗格：按 id 在原工作区的全部窗格里找，不在了返回 undefined */
  const findCommittedPane = (commit: BatchRoute | null) =>
    commit?.paneId ? selectedWorkspace?.panes.find((pane) => pane.id === commit.paneId) : undefined;
  // 创建过（包括失败）就沿用当时的路线和窗格，下拉锁住；原定的窗格不在了，重试只入队
  const committedPane = findCommittedPane(committedRoute);
  const committedPaneGone = Boolean(committedRoute?.target && !committedPane);
  const routeTarget = committedRoute ? (committedPane ? committedRoute.target : null) : effectiveDispatchTarget;
  const routePane = committedRoute ? committedPane : routeTarget ? routes[routeTarget].pane : undefined;
  const routeHint = routeTarget ? routes[routeTarget].hint : t('board.newTaskModal.queueOnlyHint');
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

  // 提交后出现失败项时，原来带焦点的提交按钮换成了「重试失败项」：焦点已不在清单里就落到重试按钮上，
  // 接着按 ⌘↵ / Ctrl+↵ 才能被清单接到
  const checklistRef = useRef<HTMLDivElement>(null);
  const retryButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!isRetryPhase || submitting) return;
    const active = document.activeElement;
    if (active && active !== document.body && checklistRef.current?.contains(active)) return;
    retryButtonRef.current?.focus({ preventScroll: true });
  }, [isRetryPhase, submitting]);

  /** queueOnly：底栏的「仅入队」，只存进「待分配」，不派发 */
  const runRows = async (
    targetStatuses: ReadonlySet<'pending' | 'failed'>,
    { queueOnly = false }: { queueOnly?: boolean } = {},
  ) => {
    if (!selectedWorkspace || runningRef.current || uploadingAttachmentsRef.current || !isSessionActive()) {
      return;
    }
    const submitWorkspaceId = selectedWorkspace.id;
    const commit = committedRouteRef.current;
    let resolvedRoute: BatchDispatchTarget | null;
    let resolvedTargetPane: PaneConfig | undefined;
    if (queueOnly) {
      resolvedRoute = null;
    } else if (commit) {
      resolvedTargetPane = findCommittedPane(commit);
      resolvedRoute = resolvedTargetPane ? commit.target : null;
    } else {
      resolvedRoute = effectiveDispatchTarget;
      resolvedTargetPane = resolvedRoute ? routes[resolvedRoute].pane : undefined;
    }
    if (commit === null) {
      committedRouteRef.current = {
        target: resolvedRoute,
        paneId: resolvedTargetPane?.id,
        paneName: resolvedTargetPane?.name,
      };
      onCommitRoute(committedRouteRef.current);
      if (resolvedRoute) onSelectDispatchTarget(resolvedRoute);
    }
    const resolvedStatus = resolvedRoute ? routes[resolvedRoute].status : 'inbox';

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

    /** 这次运行里拿回来、滞留在「进行中」却没有窗格可派的卡（标题） */
    const stranded: string[] = [];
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
        // 同一个 clientRequestId 重试时，服务端返回的是先前那次已经建好的卡（请求成功、响应丢了）：
        // 它可能已是「进行中」，而这次没有窗格可派（原定窗格不在了），不能当成正常入队，提示去看板改派
        const strandedActive = created.status === 'active' && !resolvedTargetPane;
        const strandedWarning = strandedActive ? t('board.batchCreate.existingActiveNoPane') : undefined;
        if (isSessionActive()) {
          onChangeRows((prev) =>
            prev.map((row) =>
              row.id === currentRow.id
                ? { ...row, status: 'created', createdTask: created, error: undefined, warning: strandedWarning }
                : row,
            ),
          );
        }
        if (strandedActive) stranded.push(created.title);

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
      // 要人工改派的卡汇总成一条提示：逐条发的话标题相同会被去重，只剩一条
      if (stranded.length > 0) {
        useAppStore.getState().pushToast({
          title: t('board.batchCreate.strandedSummary', { count: stranded.length }),
          description: stranded.join('、'),
          tone: 'warning',
        });
      }
      if (isSessionActive()) {
        onSubmittingChange(false);
        const remainingIncomplete = rowsRef.current.some((row) => {
          const tracked = statusTracker.get(row.id) ?? row.status;
          return tracked !== 'created' && row.title.trim().length > 0;
        });
        // 有要人工改派的卡时不自动关：清单留着逐行的提示，由你看过后点「完成关闭」
        const needsAttention = stranded.length > 0 || rowsRef.current.some((row) => row.warning);
        if (!remainingIncomplete && !needsAttention && rowsRef.current.length > 0) {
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
  // 锁定后显示定下的那个窗格（同一角色有几个窗格时，不一定是第一个）
  const dispatchOptions: SelectOption<BatchDispatchTarget>[] =
    committedRoute?.target && committedPane
      ? [
          {
            value: committedRoute.target,
            label: t(committedRoute.target === 'advisor' ? 'board.newTaskModal.dispatchAdvisor' : 'board.newTaskModal.dispatchDev', {
              name: committedPane.name,
            }),
          },
        ]
      : [
          ...(advisorPane ? [{ value: 'advisor' as const, label: routes.advisor.label }] : []),
          ...(devPane ? [{ value: 'dev' as const, label: routes.dev.label }] : []),
        ];

  return (
    <div
      ref={checklistRef}
      data-testid="batch-task-checklist"
      onKeyDown={handleChecklistKeyDown}
      className="flex min-h-0 flex-1 flex-col"
    >
      <DialogBody>
        <div className="flex flex-col gap-4">
          <p
            data-testid="batch-task-count"
            className="flex items-center gap-1.5 text-13 font-medium tabular-nums text-[var(--text-primary)]"
          >
            <ChecklistIcon className="size-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            <span>{t('board.batchCreate.countLabel', { count: totalCount })}</span>
          </p>

          {/* 目标工作区与派发路由；派发路由只选派给谁，仅入队走底栏 */}
          <div data-testid="batch-task-summary" className="grid grid-cols-1 gap-4 @[26rem]:grid-cols-2">
            <Field label={t('board.newTaskModal.targetWorkspace')} className="min-w-0">
              <Select
                size="lg"
                data-testid="batch-task-workspace-select"
                value={targetWorkspaceId}
                options={workspaceOptions}
                placeholder={t('board.newTaskModal.targetUnavailable')}
                // 创建过（包括失败）就锁住：重试只在原工作区进行，不改投别的工作区、绕开按工作区的幂等校验
                disabled={submitting || committedRoute !== null}
                onChange={onSelectWorkspaceId}
                className="w-full"
              />
            </Field>

            <Field label={t('board.newTaskModal.dispatchLabel')} description={routeHint} className="min-w-0">
              {routeTarget && (
                <Select
                  size="lg"
                  data-testid="batch-task-dispatch-select"
                  value={routeTarget}
                  options={dispatchOptions}
                  disabled={submitting || committedRoute !== null}
                  onChange={onSelectDispatchTarget}
                  className="w-full"
                />
              )}
            </Field>
          </div>

          {committedPaneGone && committedRoute?.paneName && (
            <Notice tone="warn" data-testid="batch-task-route-pane-gone">
              {t('board.batchCreate.routePaneGone', { name: committedRoute.paneName })}
            </Notice>
          )}

          {!submitting && failedCount > 0 && (
            <Notice tone="warn" data-testid="batch-task-partial-banner">
              {t('board.batchCreate.partialSummary', {
                created: createdCount,
                total: totalCount,
                failed: failedCount,
              })}
            </Notice>
          )}

          {/* 逐条预览与结果：序号一列，标题、状态、移除一行，错误和派发失败的说明排在标题下面、与标题对齐 */}
          <ol ref={listRef} data-testid="batch-task-list" className="space-y-2">
            {rows.map((row, index) => {
              const locked = submitting || row.status === 'created' || row.status === 'creating';
              return (
                <li
                  key={row.id}
                  data-testid={`batch-task-row-${index}`}
                  data-status={row.status}
                  className={`flex items-start gap-2 rounded-lg border px-3 py-2 transition-colors ${
                    row.status === 'created'
                      ? 'border-[var(--ok-border)] bg-[var(--ok-bg)]'
                      : row.status === 'failed'
                        ? 'border-[var(--danger-border)] bg-[var(--danger-bg)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-app)]'
                  }`}
                >
                  <span className="flex h-7 shrink-0 items-center">
                    <span className="font-mono-code tabular-nums inline-flex size-5 items-center justify-center rounded-sm bg-[var(--bg-elevated)] text-11 font-semibold text-[var(--text-secondary)]">
                      {index + 1}
                    </span>
                  </span>

                  <div className="min-w-0 flex-1">
                    <div className="flex min-h-7 items-center gap-2">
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

                      {row.status === 'creating' && (
                        <span role="status" className="inline-flex shrink-0 items-center gap-1 text-12 text-[var(--text-muted)]">
                          <Spinner size={12} decorative />
                          <span>{t('board.batchCreate.status.creating')}</span>
                        </span>
                      )}
                      {row.status === 'created' && (
                        <Badge tone="ok" data-testid={`batch-task-row-status-${index}`}>
                          <SuccessIcon aria-hidden="true" />
                          <span>
                            {typeof row.createdTask?.seq === 'number'
                              ? t('board.batchCreate.status.createdSeq', { seq: row.createdTask.seq })
                              : t('board.batchCreate.status.created')}
                          </span>
                        </Badge>
                      )}
                      {row.status === 'failed' && (
                        <Badge tone="danger" data-testid={`batch-task-row-status-${index}`}>
                          <WarningIcon aria-hidden="true" />
                          <span>{t('board.batchCreate.status.failed')}</span>
                        </Badge>
                      )}

                      {/* 与同一行的输入框同高 */}
                      {!locked && (
                        <Button
                          variant="secondary"
                          size="md"
                          iconOnly
                          data-testid={`batch-task-row-remove-${index}`}
                          aria-label={t('board.batchCreate.removeRowAria', { index: index + 1 })}
                          onClick={() => {
                            onChangeRows((prev) => prev.filter((item) => item.id !== row.id));
                          }}
                        >
                          <DeleteIcon aria-hidden="true" />
                        </Button>
                      )}
                    </div>

                    {row.status === 'failed' && row.error && (
                      <p
                        role="alert"
                        data-testid={`batch-task-row-error-${index}`}
                        className="mt-1 text-12 [overflow-wrap:anywhere] text-[var(--danger-fg)]"
                      >
                        {row.error}
                      </p>
                    )}
                    {row.status === 'created' && row.handoffError && (
                      <p className="mt-1 flex items-start gap-1 text-12 [overflow-wrap:anywhere] text-[var(--text-secondary)]">
                        <WarningIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0 text-[var(--warn-fg)]" />
                        <span>
                          {t('board.batchCreate.handoffWarning')} ({row.handoffError})
                        </span>
                      </p>
                    )}
                    {row.status === 'created' && row.warning && (
                      <p data-testid={`batch-task-row-warning-${index}`} className="mt-1 flex items-start gap-1 text-12 [overflow-wrap:anywhere] text-[var(--text-secondary)]">
                        <WarningIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0 text-[var(--warn-fg)]" />
                        <span>{row.warning}</span>
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      </DialogBody>

      <DialogFooter>
        {uploadingAttachments ? (
          <span
            role="status"
            data-testid="batch-task-uploading-hint"
            className="mr-auto flex min-w-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]"
          >
            <Spinner decorative />
            <span className="truncate">{t('board.attachments.uploadingWaitHint')}</span>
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
            ref={retryButtonRef}
            data-testid="batch-task-retry-failed"
            disabled={submitting || uploadingAttachments || !selectedWorkspace || retryableFailedCount === 0}
            aria-busy={submitting || uploadingAttachments || undefined}
            title={uploadingAttachments ? t('board.attachments.uploadingWaitHint') : undefined}
            onClick={() => void runRows(new Set(['failed']))}
          >
            {submitting || uploadingAttachments ? (
              <LoadingIcon className="animate-spin" aria-hidden="true" />
            ) : (
              <RetryIcon aria-hidden="true" />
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
            {/* 仅入队只有这一个入口；没有可派发的窗格时主按钮就是它 */}
            {/* 批次的路线在第一次提交时定下；之后剩下的行也按它提交，不再提供另一种动作 */}
            {routePane && committedRoute === null && (
              <Button
                variant="secondary"
                size="lg"
                data-testid="batch-task-queue-only"
                disabled={submitting || uploadingAttachments || !selectedWorkspace || pendingValidCount === 0}
                title={
                  uploadingAttachments
                    ? t('board.attachments.uploadingWaitHint')
                    : t('board.newTaskModal.queueOnlyTitle')
                }
                onClick={() => void runRows(new Set(['pending']), { queueOnly: true })}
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
              title={
                uploadingAttachments
                  ? t('board.attachments.uploadingWaitHint')
                  : routePane ? undefined : t('board.newTaskModal.queueOnlyTitle')
              }
              onClick={() => void runRows(new Set(['pending']))}
            >
              {submitting || uploadingAttachments ? (
                <LoadingIcon className="animate-spin" aria-hidden="true" />
              ) : routePane ? (
                <SendIcon aria-hidden="true" />
              ) : null}
              <span>
                {submitting
                  ? t('board.newTaskModal.creating')
                  : uploadingAttachments
                    ? t('board.attachments.uploading')
                    : routePane
                      ? t('board.batchCreate.createAndSendCount', {
                          count: pendingValidCount,
                          name: routePane.name,
                        })
                      : t('board.batchCreate.queueOnlyCount', { count: pendingValidCount })}
              </span>
            </Button>
          </>
        )}
      </DialogFooter>
    </div>
  );
}
