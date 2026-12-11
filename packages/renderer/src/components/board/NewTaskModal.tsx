import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  BranchIcon,
  ChecklistIcon,
  FolderIcon,
  PriorityIcon,
  TagIcon,
} from '../ui/icons';
import {
  type Task,
  type TaskAttachment,
  type TaskPriority,
} from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { getPriorityLabel } from '../../utils/format';
import { formatModShortcut } from '../../utils/shortcuts';
import {
  hasClipboardFileOrImage,
  inspectDroppedNativeAttachments,
  isFileDragEvent,
  mergeAttachments,
  readNativeAttachmentsOnPaste,
} from '../../utils/nativeAttachments';
import { NativeAttachmentStrip } from '../common/NativeAttachmentStrip';
import { Button } from '../ui/button';
import { Radio, RadioGroup } from '../ui/checkbox';
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '../ui/dialog';
import { Disclosure } from '../ui/disclosure';
import { Field } from '../ui/field';
import { Input, Textarea } from '../ui/input';
import { Select } from '../ui/listbox';
import { Banner, Notice } from '../ui/notice';
import {
  BatchTaskChecklistView,
  createBatchTaskRows,
  parseBatchTaskLines,
  type BatchRoute,
  type BatchTaskRow,
} from './BatchTaskChecklist';
import { runTaskHandoff } from './pendingTaskHandoffs';

// 派发路由只选派给谁；不派发（仅入队）只经底栏的「仅入队」，没有可派发的窗格时主按钮就是它
const dispatchTargets = ['advisor', 'dev'] as const;
const TASK_PRIORITIES: readonly TaskPriority[] = ['urgent', 'high', 'medium', 'low'];
type DispatchTarget = (typeof dispatchTargets)[number];

export function deriveTaskTitle(title: string, description: string, maxLength = 60): string {
  const explicitTitle = title.trim();
  if (explicitTitle) return explicitTitle;

  const [line = ''] = description.trimStart().split(/[\r\n\u2028\u2029]/, 1);
  const firstLine = line.trimEnd();
  const characters = Array.from(firstLine);
  return characters.length > maxLength ? `${characters.slice(0, maxLength).join('')}…` : firstLine;
}

interface NewTaskModalProps {
  open: boolean;
  onClose: () => void;
}

export function NewTaskModal({ open, onClose }: NewTaskModalProps) {
  const { locale, t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const workspaces = useAppStore((s) => s.workspaces);
  const createTask = useAppStore((s) => s.createTask);
  const handoffTask = useAppStore((s) => s.handoffTask);

  const openingWorkspaceId = activeWorkspace?.id;
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(null);
  const targetWorkspaceId = selectedWorkspaceId ?? openingWorkspaceId;
  const selectedWorkspace = targetWorkspaceId === openingWorkspaceId
    ? activeWorkspace
    : workspaces.find((workspace) => workspace.id === targetWorkspaceId);
  const advisorPane = selectedWorkspace?.panes.find((pane) => pane.role === 'advisor');
  const devPane = selectedWorkspace?.panes.find((pane) => pane.role === 'dev');
  const defaultDispatchTarget: DispatchTarget | null = advisorPane ? 'advisor' : devPane ? 'dev' : null;

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState<TaskPriority>('medium');
  const [labelsInput, setLabelsInput] = useState('');
  const [branchName, setBranchName] = useState('');
  const [attachments, setAttachments] = useState<TaskAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [dispatchTarget, setDispatchTarget] = useState<DispatchTarget | null>(null);
  const [moreOptionsOpen, setMoreOptionsOpen] = useState(false);
  const [batchRows, setBatchRows] = useState<BatchTaskRow[] | null>(null);
  // 批次定下的路线和批次的行同生命周期：关掉弹窗再打开、删掉已尝试的行都保留，只在换一批或丢弃批次时清掉
  const [batchRoute, setBatchRoute] = useState<BatchRoute | null>(null);
  const startBatch = (rows: BatchTaskRow[] | null) => {
    setBatchRows(rows);
    setBatchRoute(null);
  };
  const [submitting, setSubmitting] = useState(false);
  const [localUploadCount, setLocalUploadCount] = useState(0);
  const [stripUploading, setStripUploading] = useState(false);
  const [error, setError] = useState<'empty' | 'create' | null>(null);
  const descriptionInput = useRef<HTMLTextAreaElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const session = useMemo(
    () => ({ active: false, submitting: false, uploadingCount: 0, stripUploading: false }),
    [open, openingWorkspaceId],
  );

  useLayoutEffect(() => {
    session.active = open;
    setSubmitting(false);
    setLocalUploadCount(0);
    setStripUploading(false);
    setMoreOptionsOpen(false);
    return () => {
      session.active = false;
    };
  }, [open, session]);

  useLayoutEffect(() => {
    setSelectedWorkspaceId(null);
    setDispatchTarget(null);
    startBatch(null);
  }, [openingWorkspaceId]);

  // 从批量清单切回单条时，清单里带焦点的输入框已经卸载：焦点回到描述框
  const showedBatch = useRef(false);
  useEffect(() => {
    if (showedBatch.current && !batchRows) descriptionInput.current?.focus({ preventScroll: true });
    showedBatch.current = Boolean(batchRows);
  }, [batchRows]);

  const targetWorkspaceUnavailable = Boolean(
    open && !batchRows && selectedWorkspaceId && !selectedWorkspace,
  );

  useEffect(() => {
    if (!open || !openingWorkspaceId) return;
    setError(null);
    setDragOver(false);
  }, [open, openingWorkspaceId]);

  useLayoutEffect(() => {
    if (targetWorkspaceUnavailable) {
      setMoreOptionsOpen(true);
    }
  }, [targetWorkspaceUnavailable]);

  if (!open || !activeWorkspace) return null;

  const preferredDispatchTarget = dispatchTarget ?? defaultDispatchTarget;
  // 选中的窗格不在了（换了工作区、窗格被删）时改派另一个；两个都没有时不派发
  const effectiveDispatchTarget: DispatchTarget | null =
    preferredDispatchTarget === 'advisor' && !advisorPane
      ? devPane ? 'dev' : null
      : preferredDispatchTarget === 'dev' && !devPane
        ? advisorPane ? 'advisor' : null
        : preferredDispatchTarget;
  const submitShortcut = formatModShortcut('↵');
  const routes = {
    advisor: {
      pane: advisorPane,
      label: advisorPane && t('board.newTaskModal.dispatchAdvisor', { name: advisorPane.name }),
      status: 'inbox' as const,
      hint: t('board.newTaskModal.advisorStartsInbox'),
    },
    dev: {
      pane: devPane,
      label: devPane && t('board.newTaskModal.dispatchDev', { name: devPane.name }),
      status: 'active' as const,
      hint: t('board.newTaskModal.dispatchedStartsActive'),
    },
  } as const;
  const routeOptions = dispatchTargets.filter((routeTarget) => routes[routeTarget].pane);
  const target = effectiveDispatchTarget ? routes[effectiveDispatchTarget].pane : undefined;
  const routeHint = effectiveDispatchTarget
    ? routes[effectiveDispatchTarget].hint
    : t('board.newTaskModal.queueOnlyHint');
  const parsedMultiLines = !title.trim() ? parseBatchTaskLines(description) : [];
  const hasContent = Boolean(title.trim() || description.trim() || (batchRows && batchRows.length > 0));
  const ownsDraft = () => session.active && useAppStore.getState().activeWorkspaceId === openingWorkspaceId;
  const resetDraft = () => {
    setTitle('');
    setDescription('');
    setPriority('medium');
    setLabelsInput('');
    setBranchName('');
    setAttachments([]);
    setSelectedWorkspaceId(null);
    setDispatchTarget(null);
    startBatch(null);
  };
  const closeModal = () => {
    if (session.submitting || submitting) return;
    if (batchRows && batchRows.some((row) => row.status === 'created')) {
      resetDraft();
    } else if (!hasContent && !labelsInput.trim() && !branchName.trim() && !attachments.length && priority === 'medium') {
      setSelectedWorkspaceId(null);
      setDispatchTarget(null);
    }
    onClose();
  };
  const uploadingAttachments = localUploadCount > 0 || stripUploading;
  const isUploadingSync = () => session.uploadingCount > 0 || session.stripUploading;
  const missingContent = error === 'empty' && !hasContent;
  const submitLabel = submitting
    ? t('board.newTaskModal.creating')
    : uploadingAttachments
      ? t('board.attachments.uploading')
      : target
        ? t('board.newTaskModal.createAndDispatch', { name: target.name })
        : t('board.newTaskModal.queueOnly');

  const overrideParts = [
    title.trim() || undefined,
    priority !== 'medium' ? getPriorityLabel(priority, locale) : undefined,
    labelsInput.trim() || undefined,
    branchName.trim() || undefined,
    selectedWorkspaceId && selectedWorkspaceId !== openingWorkspaceId
      ? (selectedWorkspace?.name ?? t('board.newTaskModal.targetUnavailable'))
      : undefined,
    dispatchTarget !== null && effectiveDispatchTarget && effectiveDispatchTarget !== defaultDispatchTarget
      ? (routes[effectiveDispatchTarget].label || undefined)
      : undefined,
  ].filter((part): part is string => Boolean(part));
  const overrideCount = overrideParts.length;

  /** queueOnly：底栏的「仅入队」，只存进「待分配」，不派发 */
  const submitTask = async ({ queueOnly = false }: { queueOnly?: boolean } = {}) => {
    if (!selectedWorkspace || session.submitting || isUploadingSync() || !ownsDraft()) return;
    const submitWorkspaceId = selectedWorkspace.id;
    if (!hasContent) {
      setError('empty');
      descriptionInput.current?.focus();
      return;
    }
    const resolvedRoute = queueOnly ? null : effectiveDispatchTarget;
    const routeSpec = resolvedRoute ? routes[resolvedRoute] : null;
    const resolvedTargetPane = routeSpec?.pane;
    const resolvedStatus = routeSpec?.status ?? 'inbox';
    session.submitting = true;
    setError(null);
    setSubmitting(true);
    let created: Task | null;
    try {
      const labels = labelsInput
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      created = await createTask({
        source: 'manual',
        title: deriveTaskTitle(title, description),
        description: description.trim(),
        priority,
        status: resolvedStatus,
        labels,
        ...(attachments.length > 0 ? { attachments } : {}),
        branchName: branchName.trim() || undefined,
      }, submitWorkspaceId);
    } catch {
      created = null;
    }

    if (ownsDraft()) {
      session.submitting = false;
      setSubmitting(false);
      if (!created) {
        setError('create');
        return;
      }
      setTitle('');
      setDescription('');
      setPriority('medium');
      setLabelsInput('');
      setBranchName('');
      setAttachments([]);
      setSelectedWorkspaceId(null);
      setDispatchTarget(null);
      onClose();
    }

    // The handoff belongs to the saved task, even after its originating dialog has closed.
    if (!created || created.workspaceId !== submitWorkspaceId || !resolvedTargetPane) return;
    const message = resolvedRoute === 'advisor'
      ? `New incoming task [${created.title}]: ${created.description || 'Please inspect the board and codebase, triage/split if needed, and assign Dev via `24h handoff dev ... --kind assign`.'}`
      : `Task [${created.title}]: ${created.description || 'Please inspect and implement according to repo conventions.'}`;
    try {
      await runTaskHandoff(created, (saved) => handoffTask(saved.id, {
        toPaneId: resolvedTargetPane.id,
        kind: 'assign',
        message,
        ...(attachments.length > 0 ? { attachments } : {}),
        respectDraftShield: true,
      }, saved.workspaceId));
    } catch (err) {
      useAppStore.getState().pushToast({
        title: t('toast.task.handoffFailed'),
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitTask();
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      if (submitting || uploadingAttachments || isUploadingSync()) return;
      e.currentTarget.requestSubmit();
    }
  };

  const runTrackedModalUpload = async (op: () => Promise<TaskAttachment[]>) => {
    const currentSession = session;
    currentSession.uploadingCount += 1;
    setLocalUploadCount(currentSession.uploadingCount);
    try {
      const incoming = await op();
      if (incoming.length > 0 && currentSession.active && !currentSession.submitting && ownsDraft()) {
        setAttachments((prev) => mergeAttachments(prev, incoming));
      }
    } finally {
      currentSession.uploadingCount = Math.max(0, currentSession.uploadingCount - 1);
      if (currentSession.active) {
        setLocalUploadCount(currentSession.uploadingCount);
      }
    }
  };

  const handlePaste = async (e: ClipboardEvent<HTMLFormElement>) => {
    const hasFileOrImage = hasClipboardFileOrImage(e.clipboardData);
    const plainText = e.clipboardData?.getData ? e.clipboardData.getData('text/plain') : '';
    if (!hasFileOrImage && plainText.length > 0) return;
    await runTrackedModalUpload(() => readNativeAttachmentsOnPaste(e));
  };

  const handleModalDrop = async (e: DragEvent<HTMLDivElement>) => {
    if (!isFileDragEvent(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    await runTrackedModalUpload(() => inspectDroppedNativeAttachments(e.dataTransfer));
  };

  const handleTitlePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    if (submitting || description.trim().length > 0) return;
    const hasFiles = Boolean(e.clipboardData?.files?.length);
    const plainText = e.clipboardData?.getData('text/plain') ?? '';
    const pastedLines = !hasFiles ? parseBatchTaskLines(plainText) : [];
    if (pastedLines.length >= 2) {
      e.preventDefault();
      startBatch(createBatchTaskRows(pastedLines));
      setError(null);
    }
  };

  const parsedLabels = labelsInput
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return (
    <Dialog
      open={open}
      onClose={closeModal}
      closeDisabled={submitting}
      initialFocusRef={descriptionInput}
      focusSyncKey={openingWorkspaceId}
      testId="new-task-modal"
      ariaLabelledBy="new-task-modal-title"
    >
      {/* 拖入文件时整块弹窗都是放置区；@container 给页脚的窄屏隐藏快捷键用 */}
      <div
        data-drag-over={dragOver || undefined}
        onDragOver={(e) => {
          if (!isFileDragEvent(e.dataTransfer)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = submitting ? 'none' : 'copy';
          setDragOver(!submitting);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setDragOver(false);
        }}
        onDrop={(e) => {
          void handleModalDrop(e);
        }}
        className={`@container flex min-h-0 flex-1 flex-col ${
          dragOver ? 'rounded-xl ring-2 ring-inset ring-[var(--accent-fg)]' : ''
        }`}
      >
        <DialogHeader>
          {selectedWorkspace ? (
            <span className="font-normal text-[var(--text-secondary)]">{selectedWorkspace.name}</span>
          ) : (
            <span className="font-normal text-[var(--danger-fg)]">{t('board.newTaskModal.targetUnavailable')}</span>
          )}
          <span aria-hidden="true" className="mx-1.5 font-normal text-[var(--text-faint)]">
            /
          </span>
          <span id="new-task-modal-title">{t('board.newTask')}</span>
        </DialogHeader>

        {batchRows ? (
          <BatchTaskChecklistView
            rows={batchRows}
            onChangeRows={(updater) => setBatchRows((prev) => (prev ? updater(prev) : prev))}
            workspaces={workspaces}
            activeWorkspace={activeWorkspace}
            selectedWorkspaceId={selectedWorkspaceId}
            onSelectWorkspaceId={setSelectedWorkspaceId}
            dispatchTarget={dispatchTarget}
            onSelectDispatchTarget={setDispatchTarget}
            priority={priority}
            labels={parsedLabels}
            attachments={attachments}
            uploadingAttachments={uploadingAttachments}
            submitting={submitting}
            onSubmittingChange={(next) => {
              session.submitting = next;
              setSubmitting(next);
            }}
            onCancel={closeModal}
            onAllCreated={() => {
              resetDraft();
              onClose();
            }}
            onSwitchToSingle={() => {
              if (!description.trim() && batchRows.length > 0) {
                setDescription(batchRows.map((row) => row.title).join('\n'));
              }
              startBatch(null);
            }}
            isSessionActive={ownsDraft}
            committedRoute={batchRoute}
            onCommitRoute={setBatchRoute}
          />
        ) : (
        <form
          noValidate
          aria-busy={submitting}
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={handleSubmit}
          onKeyDown={handleComposerKeyDown}
          onPaste={(e) => {
            void handlePaste(e);
          }}
        >
          <DialogBody>
            <div inert={submitting} className="flex flex-col gap-4">
              <div>
                <Field
                  id="new-task-description"
                  label={t('board.newTaskModal.descAria')}
                  error={missingContent ? t('board.newTaskModal.emptyContent') : undefined}
                >
                  <Textarea
                    ref={descriptionInput}
                    size="lg"
                    rows={5}
                    data-testid="task-desc-input"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder={t('board.newTaskModal.descPlaceholder')}
                  />
                </Field>
                {parsedMultiLines.length >= 2 && (
                  <Notice
                    data-testid="new-task-batch-hint"
                    className="mt-2"
                    action={
                      <Button
                        size="sm"
                        data-testid="new-task-batch-preview-toggle"
                        onClick={() => {
                          startBatch(createBatchTaskRows(parsedMultiLines));
                          setError(null);
                        }}
                      >
                        <ChecklistIcon aria-hidden="true" />
                        <span>
                          {t('board.batchCreate.previewAsBatch', { count: parsedMultiLines.length })}
                        </span>
                      </Button>
                    }
                  >
                    {t('board.batchCreate.detectedLines', { count: parsedMultiLines.length })}
                  </Notice>
                )}
              </div>

              <NativeAttachmentStrip
                attachments={attachments}
                onChange={(next) => {
                  if (ownsDraft() && !session.submitting) setAttachments(next);
                }}
                onAdd={(incoming) => {
                  if (ownsDraft() && !session.submitting) {
                    setAttachments((prev) => mergeAttachments(prev, incoming));
                  }
                }}
                onRunUpload={runTrackedModalUpload}
                onUploadingChange={(uploading) => {
                  session.stripUploading = uploading;
                  if (session.active) setStripUploading(uploading);
                }}
                readOnly={submitting}
                defaultPath={selectedWorkspace?.repoPath}
                showEmptyPicker
                testIdPrefix="new-task-attachments"
              />

              {/* 标题、优先级、标签、分支、工作区与派发路由默认收起 */}
              <Disclosure
                divided
                open={moreOptionsOpen}
                onOpenChange={setMoreOptionsOpen}
                label={t('board.newTaskModal.moreOptions')}
                count={overrideCount}
                summary={overrideCount > 0 ? overrideParts.join(' · ') : t('board.newTaskModal.moreOptionsHint')}
                data-testid="new-task-more-options"
              >
                <Field id="new-task-title" label={t('board.newTaskModal.titleAria')}>
                  <Input
                    ref={titleInput}
                    size="lg"
                    type="text"
                    data-testid="task-title-input"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    onPaste={handleTitlePaste}
                    placeholder={t('board.newTaskModal.titlePlaceholder')}
                  />
                </Field>

                {/* 这一排没有可见标签，每个控件都带前置图标 */}
                <div className="flex flex-wrap items-center gap-2">
                  <Select
                    size="lg"
                    leading={<PriorityIcon />}
                    data-testid="task-priority-select"
                    aria-label={t('board.field.priority')}
                    value={priority}
                    onChange={setPriority}
                    options={TASK_PRIORITIES.map((value) => ({ value, label: getPriorityLabel(value, locale) }))}
                  />

                  <Input
                    size="lg"
                    type="text"
                    leading={<TagIcon aria-hidden="true" />}
                    value={labelsInput}
                    onChange={(e) => setLabelsInput(e.target.value)}
                    placeholder={t('board.newTaskModal.labelsPlaceholder')}
                    aria-label={t('board.field.labels')}
                    className="w-32"
                  />

                  <Input
                    size="lg"
                    type="text"
                    leading={<BranchIcon aria-hidden="true" />}
                    value={branchName}
                    onChange={(e) => setBranchName(e.target.value)}
                    placeholder={t('board.newTaskModal.branchPlaceholder')}
                    aria-label={t('board.newTaskModal.branchAria')}
                    className="flex-[1_1_9.25rem] font-mono-code"
                  />

                  {(workspaces.length >= 2 || !selectedWorkspace) && (
                    <Select
                      size="lg"
                      leading={<FolderIcon />}
                      data-testid="new-task-workspace-select"
                      aria-label={t('board.newTaskModal.targetWorkspace')}
                      value={targetWorkspaceId ?? ''}
                      disabled={submitting}
                      onChange={setSelectedWorkspaceId}
                      // 选中的工作区不在了：当前值不在选项里，触发键显示占位文字
                      placeholder={t('board.newTaskModal.targetUnavailable')}
                      options={[
                        ...(!workspaces.some((workspace) => workspace.id === openingWorkspaceId)
                          ? [{ value: activeWorkspace.id, label: activeWorkspace.name }]
                          : []),
                        ...workspaces.map((workspace) => ({ value: workspace.id, label: workspace.name })),
                      ]}
                      className="max-w-64"
                    />
                  )}
                </div>

                {/* 只选派给谁；没有 Advisor、Dev 窗格时不显示单选，只留说明 */}
                <Field label={t('board.newTaskModal.dispatchLabel')} description={routeHint} data-testid="new-task-route">
                  {routeOptions.length > 0 && (
                    <RadioGroup>
                      {routeOptions.map((routeTarget) => (
                        <Radio
                          key={routeTarget}
                          name="new-task-route"
                          data-testid={`new-task-route-${routeTarget}`}
                          value={routeTarget}
                          checked={effectiveDispatchTarget === routeTarget}
                          disabled={submitting}
                          onChange={() => setDispatchTarget(routeTarget)}
                          className="max-w-full"
                        >
                          {routes[routeTarget].label}
                        </Radio>
                      ))}
                    </RadioGroup>
                  )}
                </Field>
              </Disclosure>
            </div>
          </DialogBody>

          {error === 'create' && <Banner tone="danger" title={t('board.newTaskModal.createFailed')} />}
          <DialogFooter
            hint={
              uploadingAttachments && (
                <span role="status" data-testid="new-task-uploading-hint" className="block truncate">
                  {t('board.attachments.uploadingWaitHint')}
                </span>
              )
            }
          >
            <Button
              variant="secondary"
              size="lg"
              data-testid="create-task-cancel"
              disabled={submitting}
              onClick={closeModal}
            >
              {t('common.cancel')}
            </Button>
            {target && (
              <Button
                variant="secondary"
                size="lg"
                data-testid="create-task-queue-only"
                disabled={submitting || uploadingAttachments || !selectedWorkspace}
                title={
                  uploadingAttachments
                    ? t('board.attachments.uploadingWaitHint')
                    : t('board.newTaskModal.queueOnlyTitle')
                }
                onClick={() => {
                  void submitTask({ queueOnly: true });
                }}
              >
                {t('board.newTaskModal.queueOnly')}
              </Button>
            )}
            <Button
              variant="tinted"
              size="lg"
              type="submit"
              data-testid="create-task-submit"
              disabled={submitting || uploadingAttachments || !selectedWorkspace}
              aria-busy={submitting || uploadingAttachments || undefined}
              title={
                uploadingAttachments
                  ? t('board.attachments.uploadingWaitHint')
                  : target ? undefined : t('board.newTaskModal.queueOnlyTitle')
              }
            >
              <span>
                {submitLabel}
              </span>
              {!submitting && !uploadingAttachments && selectedWorkspace && (
                <kbd aria-hidden="true" className="font-mono-code hidden rounded-sm border border-[var(--accent-border)] px-1 text-11 font-normal @[21rem]:inline forced-colors:border-[ButtonText]">
                  {submitShortcut}
                </kbd>
              )}
            </Button>
          </DialogFooter>
        </form>
        )}
      </div>
    </Dialog>
  );
}
