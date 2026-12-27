import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { ChevronRight, FilePlus2, GitBranch, ListChecks, Send, Tag, Trash2, X } from 'lucide-react';
import {
  type Task,
  type TaskAttachment,
  type TaskPriority,
} from '@24hours/shared';
import { useI18n } from '../../i18n';
import { selectWorkspacePanes, useAppStore } from '../../store/appStore';
import { dispatchNotice, dispatchPolicy } from '../../utils/deliveries';
import { nextClientRequestId } from '../../utils/clientRequestId';
import { getPriorityLabel } from '../../utils/format';
import {
  hasClipboardFileOrImage,
  inspectDroppedNativeAttachments,
  isFileDragEvent,
  mergeAttachments,
  readNativeAttachmentsOnPaste,
} from '../../utils/nativeAttachments';
import { ModalShell } from '../common/ModalShell';
import { NativeAttachmentStrip } from '../common/NativeAttachmentStrip';
import {
  BatchTaskChecklistView,
  createBatchTaskRows,
  parseBatchTaskLines,
  type BatchTaskRow,
} from './BatchTaskChecklist';
import { DispatchRecipient, taskDispatchPlan, type DispatchRole as DispatchTarget, type Recipient } from './DispatchRecipient';
import { draftKey, isVolatileDraft, useTaskDraftKeys, useWindowDraft } from '../../store/windowDrafts';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { readTaskDraft, recipientRef, remainingRows, restoreRows, submittingDrafts, taskDraftList, type TaskDraft } from './taskDraft';
import { runTaskHandoff } from './pendingTaskHandoffs';

const dispatchTargets = ['advisor', 'dev', 'none'] as const;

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
  const scope = useAppStore(state => draftKey(state));
  if (!open) return null;
  return <WorkspaceComposer key={scope} scope={scope} onClose={onClose} />;
}

function WorkspaceComposer({ scope, onClose }: { scope: string | null; onClose: () => void }) {
  const keys = useTaskDraftKeys(scope);
  const [slot, setSlot] = useState(() => taskDraftList(keys)[0]?.key ?? scope);
  const [revision, setRevision] = useState(0);
  const others = useMemo(() => taskDraftList(keys.filter(key => key !== slot)), [keys, slot]);
  return <TaskComposer key={slot + '/' + revision} scope={slot} others={others} onClose={onClose}
    onReset={() => setRevision(n => n + 1)}
    onSwitch={key => { if (scope) setSlot(key ?? scope + '/' + nextClientRequestId('draft')); }} />;
}

function TaskComposer({ scope, others, onSwitch, onReset, onClose }: {
  scope: string | null;
  others: ReturnType<typeof taskDraftList>;
  onSwitch: (key?: string) => void;
  onReset: () => void;
  onClose: () => void;
}) {
  const [saved] = useState(() => readTaskDraft(scope));
  const [lastOpened] = useState(() => Date.now());
  const recovered = Boolean(saved);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [cursor, setCursor] = useState(saved?.cursor);
  const { locale, t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const workspaces = useAppStore((s) => s.workspaces);
  const createTask = useAppStore((s) => s.createTask);
  const handoffTask = useAppStore((s) => s.handoffTask);

  const openingWorkspaceId = activeWorkspace?.id;
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(saved?.destination ?? null);
  const targetWorkspaceId = selectedWorkspaceId ?? openingWorkspaceId;
  const runtimes = useAppStore(s => selectWorkspacePanes(s, targetWorkspaceId));
  const selectedWorkspace = targetWorkspaceId === openingWorkspaceId
    ? activeWorkspace
    : workspaces.find((workspace) => workspace.id === targetWorkspaceId);
  const [title, setTitle] = useState(saved?.title ?? '');
  const [description, setDescription] = useState(saved?.description ?? '');
  const [priority, setPriority] = useState<TaskPriority>(saved?.priority ?? 'medium');
  const [labelsInput, setLabelsInput] = useState(saved?.labelsInput ?? '');
  const [branchName, setBranchName] = useState(saved?.branchName ?? '');
  const [attachments, setAttachments] = useState<TaskAttachment[]>(saved?.attachments ?? []);
  const [dragOver, setDragOver] = useState(false);
  const [dispatchTarget, setDispatchTarget] = useState<DispatchTarget | null>(saved?.route ?? null);
  const [recipient, setRecipient] = useState<Recipient | null>(saved?.recipient ?? null);
  const plan = taskDispatchPlan(selectedWorkspace, dispatchTarget, recipient, runtimes, locale);
  const { advisorPane, devPane, routes, effectiveDispatchTarget, defaultDispatchTarget, missing, notice } = plan;
  const selectRoute = (role: DispatchTarget | null, pane = role ? routes[role].pane : undefined) => {
    setDispatchTarget(role);
    setRecipient(pane ?? null);
  };
  const selectWorkspace = (workspaceId: string) => {
    setSelectedWorkspaceId(workspaceId);
    setRecipient(null);
  };
  const [moreOptionsOpen, setMoreOptionsOpen] = useState(false);
  const [batchRows, setBatchRows] = useState<BatchTaskRow[] | null>(() => restoreRows(saved));
  const [submitting, setSubmitting] = useState(false);
  const [localUploadCount, setLocalUploadCount] = useState(0);
  const [stripUploading, setStripUploading] = useState(false);
  const [error, setError] = useState<'empty' | 'create' | null>(null);
  const contentKey = () => JSON.stringify([targetWorkspaceId, title.trim(), description.trim(), priority,
    labelsInput.trim(), branchName.trim(), attachments]);
  const [creation, setCreation] = useState(() => saved?.requestId
    ? { signature: contentKey(), id: saved.requestId } : null);
  const snapshot = useMemo<TaskDraft | null>(() => {
    if (!targetWorkspaceId) return null;
    const rows = remainingRows(batchRows);
    if (rows ? !rows.length : !title.trim() && !description.trim() && !labelsInput.trim() &&
        !branchName.trim() && !attachments.length && priority === 'medium') return null;
    // Freeze the visible destination. A different first pane after a restart
    // must not silently receive a restored task.
    const chosen = missing || !selectedWorkspace ? recipient : plan.activeRoute.pane;
    return {
      title, description: rows ? rows.map(r => r.title).join('\n') : description,
      labelsInput, priority, branchName, attachments, destination: targetWorkspaceId, rows, lastOpened,
      route: chosen ? chosen.role === 'advisor' ? 'advisor' : 'dev' : 'none', recipient: recipientRef(chosen),
      ...(!rows && creation && creation.signature === contentKey() ? { requestId: creation.id } : {}),
      cursor,
    };
  }, [targetWorkspaceId, selectedWorkspace, title, description, labelsInput, priority, branchName,
    attachments, batchRows, recipient, plan.activeRoute.pane, missing, cursor, creation, lastOpened]);
  const draft = useWindowDraft(scope, snapshot, submitting);
  const hasDraft = Boolean(snapshot);
  const descriptionInput = useRef<HTMLTextAreaElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const session = useMemo(
    () => ({ active: false, submitting: false, uploadingCount: 0, stripUploading: false }),
    [openingWorkspaceId],
  );

  useLayoutEffect(() => {
    session.active = true;
    if (saved?.cursor && descriptionInput.current) descriptionInput.current.setSelectionRange(...saved.cursor);
    return () => { session.active = false; };
  }, [session, saved]);

  // Native selection changes include mouse, keyboard and touch handles, even
  // when the browser does not dispatch React's synthetic selection event.
  const isBatch = batchRows !== null;
  useLayoutEffect(() => {
    const field = descriptionInput.current;
    if (!field) return;
    const remember = () => {
      const { selectionStart, selectionEnd } = field;
      setCursor(old => old?.[0] === selectionStart && old[1] === selectionEnd ? old : [selectionStart, selectionEnd]);
    };
    field.addEventListener('select', remember);
    field.addEventListener('selectionchange', remember);
    return () => {
      field.removeEventListener('select', remember);
      field.removeEventListener('selectionchange', remember);
    };
  }, [isBatch]);

  const targetWorkspaceUnavailable = Boolean(
    !batchRows && selectedWorkspaceId && !selectedWorkspace,
  );

  useLayoutEffect(() => {
    if (targetWorkspaceUnavailable || missing) {
      setMoreOptionsOpen(true);
    }
  }, [targetWorkspaceUnavailable, missing]);

  if (!activeWorkspace) return null;

  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);
  const submitShortcut = isMac ? '⌘↵' : 'Ctrl↵';
  const { pane: target, hint: routeHint } = plan.activeRoute;
  const parsedMultiLines = !title.trim() ? parseBatchTaskLines(description) : [];
  const hasContent = Boolean(title.trim() || description.trim() || (batchRows && batchRows.length > 0));
  const ownsDraft = () => session.active && useAppStore.getState().activeWorkspaceId === openingWorkspaceId;
  const resetDraft = () => {
    draft.clear();
    // End the old editor session, including any pending native file
    // picker. Its result must not attach to the next task.
    onReset();
  };
  const closeModal = () => {
    if (session.submitting || submitting) return;
    onClose();
  };
  const uploadingAttachments = localUploadCount > 0 || stripUploading;
  const isUploadingSync = () => session.uploadingCount > 0 || session.stripUploading;
  const switchDraft = (key?: string) => {
    if (!ownsDraft() || session.submitting || isUploadingSync() || submitting) return;
    draft.flush();
    onSwitch(key);
  };
  const optionTitle = (item: TaskDraft) => {
    const title = deriveTaskTitle(item.title, item.description, 48) || item.attachments[0]?.name || t('board.draft.untitled');
    return item.rows ? t('board.draft.checklist', { count: item.rows.length, title }) : title;
  };
  const volatileDraft = draft.volatileOnly || others.some(entry => isVolatileDraft(entry.key));
  const missingContent = error === 'empty' && !hasContent;
  const submitLabel = submitting
    ? t('board.newTaskModal.creating')
    : uploadingAttachments
      ? t('board.attachments.uploading')
      : missing ? t('board.delivery.choose')
      : target
        ? t('board.newTaskModal.createAndDispatch', { name: target.name })
        : t('board.newTaskModal.saveToInbox');

  const overrideParts = [
    title.trim() || undefined,
    priority !== 'medium' ? getPriorityLabel(priority, locale) : undefined,
    labelsInput.trim() || undefined,
    branchName.trim() || undefined,
    selectedWorkspaceId && selectedWorkspaceId !== openingWorkspaceId
      ? (selectedWorkspace?.name ?? t('board.newTaskModal.targetUnavailable'))
      : undefined,
    dispatchTarget !== null && (effectiveDispatchTarget !== defaultDispatchTarget || recipient?.id !== selectedWorkspace?.panes.find(p => p.role === effectiveDispatchTarget)?.id)
      ? (routes[effectiveDispatchTarget].label || undefined)
      : undefined,
  ].filter((part): part is string => Boolean(part));
  const overrideCount = overrideParts.length;

  const submitTask = async (overrideRoute?: DispatchTarget) => {
    if (!selectedWorkspace || session.submitting || isUploadingSync() || !ownsDraft()) return;
    const submitWorkspaceId = selectedWorkspace.id;
    if (!hasContent) {
      setError('empty');
      descriptionInput.current?.focus();
      return;
    }
    const resolvedRoute = overrideRoute ?? effectiveDispatchTarget;
    const routeSpec = routes[resolvedRoute];
    const resolvedTargetPane = routeSpec.pane;
    if ((missing && resolvedRoute !== 'none') || dispatchNotice(resolvedTargetPane, runtimes, locale)?.blocked) return;
    // A retry, including one after a reload, must carry the action the
    // user actually chose. The secondary Save to Inbox button overrides
    // the currently selected recipient.
    selectRoute(resolvedRoute, resolvedTargetPane);
    session.submitting = true;
    setError(null);
    setSubmitting(true);
    let created: Task | null;
    let requestId: string | undefined;
    try {
      const labels = labelsInput
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const payload = {
        source: 'manual' as const,
        title: deriveTaskTitle(title, description),
        description: description.trim(),
        priority,
        // Only a successful assignment can advance the new card to active.
        status: 'inbox' as const,
        labels,
        ...(attachments.length > 0 ? { attachments } : {}),
        branchName: branchName.trim() || undefined,
      };
      const signature = contentKey();
      requestId = creation?.signature === signature ? creation.id : nextClientRequestId('task');
      setCreation({ signature, id: requestId });
      submittingDrafts.add(requestId);
      created = await createTask({ ...payload, clientRequestId: requestId }, submitWorkspaceId);
    } catch {
      created = null;
    } finally {
      if (requestId) submittingDrafts.delete(requestId);
    }

    if (ownsDraft()) {
      session.submitting = false;
      setSubmitting(false);
      if (!created) {
        setError('create');
        return;
      }
      resetDraft();
      onClose();
    } else if (created && requestId && readTaskDraft(scope)?.requestId === requestId) {
      // The user left this workspace while the request was in flight.
      // A newer composer at the same key owns its own request.
      draft.clear();
    }

    // The handoff belongs to the saved task, even after its originating dialog has closed.
    if (!created || created.workspaceId !== submitWorkspaceId || !resolvedTargetPane || !requestId) return;
    const message = resolvedRoute === 'advisor'
      ? `New incoming task [${created.title}]: ${created.description || 'Please inspect the board and codebase, triage/split if needed, and assign Dev via `24h handoff dev ... --kind assign`.'}`
      : `Task [${created.title}]: ${created.description || 'Please inspect and implement according to repo conventions.'}`;
    try {
      await runTaskHandoff(created, (saved) => handoffTask(saved.id, {
        toPaneId: resolvedTargetPane.id,
        creationRequestId: requestId,
        kind: 'assign',
        message,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...dispatchPolicy(resolvedTargetPane),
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
      setBatchRows(createBatchTaskRows(pastedLines));
      setError(null);
    }
  };

  const parsedLabels = labelsInput
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return (
    <>
    <ModalShell
      open
      onClose={closeModal}
      closeDisabled={submitting}
      initialFocusRef={descriptionInput}
      focusSyncKey={openingWorkspaceId}
      testId="new-task-modal"
      ariaLabelledBy="new-task-modal-title"
      backdropClassName="z-50 flex items-center justify-center overflow-y-auto bg-black/55 p-2 backdrop-blur-xs sm:p-4"
      bare
    >
      <div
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
        className={`task-composer @container flex max-h-[min(90dvh,100%)] w-full max-w-xl flex-col overflow-hidden rounded-xl border bg-[var(--bg-surface)] shadow-2xl ${
          dragOver
            ? 'border-[var(--accent-fg)] ring-2 ring-[var(--accent-fg)]/30'
            : 'border-[var(--border-default)]'
        }`}
      >
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-2.5 @[24rem]:px-5">
          <div className="task-composer-identity flex min-w-0 items-center gap-2 text-sm text-[var(--text-muted)]">
            {selectedWorkspace ? (
              <span className="truncate text-[var(--text-secondary)]" title={selectedWorkspace.name}>
                {selectedWorkspace.name}
              </span>
            ) : (
              <span className="truncate text-rose-600 dark:text-rose-400">
                {t('board.newTaskModal.targetUnavailable')}
              </span>
            )}
            <span aria-hidden="true" className="text-[var(--text-faint)]">
              /
            </span>
            <h3 id="new-task-modal-title" className="max-w-full shrink-0 truncate font-semibold text-[var(--text-primary)]">
              {t(batchRows ? 'board.draft.batchTitle' : 'board.newTask')}
            </h3>
          </div>
          {hasDraft && scope && (
            <button type="button" disabled={submitting || uploadingAttachments} onClick={() => switchDraft()}
              data-testid="task-draft-new" aria-label={t('board.draft.new')} title={t('board.draft.new')}
              className="focus-ring ml-auto inline-flex size-8 shrink-0 items-center justify-center gap-1.5 rounded-md text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 pointer-coarse:size-[44px] @[31rem]:w-auto @[31rem]:px-2">
              <FilePlus2 className="size-4" aria-hidden />
              <span className="hidden @[31rem]:inline">{t('board.draft.another')}</span>
            </button>
          )}
          {hasDraft && (
            <button type="button" disabled={submitting} onClick={() => setConfirmDiscard(true)}
              data-testid="discard-task-draft" aria-label={t('board.draft.discard')} title={t('board.draft.discard')}
              className="focus-ring inline-flex size-8 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-rose-700 dark:hover:text-rose-300 disabled:opacity-50 pointer-coarse:size-[44px]">
              <Trash2 className="size-3.5" aria-hidden />
            </button>
          )}
          <button
            type="button"
            disabled={submitting}
            onClick={closeModal}
            aria-label={t('board.newTaskModal.closeAria')}
            className="focus-ring inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        {others.length > 0 && (
          <label className="flex min-w-0 shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-1.5 text-xs text-[var(--text-secondary)]">
            <span className="shrink-0">{t('board.draft.count', { count: others.length + Number(hasDraft) })}</span>
            <select data-testid="task-draft-switch" aria-label={t('board.draft.choose')} value="current"
              disabled={submitting || uploadingAttachments}
              onChange={event => {
                const item = others[Number(event.target.value)];
                if (item) switchDraft(item.key);
              }}
              className="focus-ring h-7 min-w-0 flex-1 truncate rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] pointer-coarse:min-h-10">
              <option value="current">{snapshot ? optionTitle(snapshot) : t('board.draft.blank')}</option>
              {others.map(({ key, draft }, index) => (
                <option key={key} value={index}>{optionTitle(draft)}</option>
              ))}
            </select>
          </label>
        )}
        {(volatileDraft || (hasDraft && recovered && !others.length)) && (
          <p data-testid="draft-status" role="status" className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-app)] px-4 py-1.5 text-[0.6875rem] leading-snug text-[var(--text-secondary)]">
            {volatileDraft ? t('board.draft.volatile')
              : batchRows ? t('board.draft.batch', { count: batchRows.length })
              : t('board.draft.restored')}
          </p>
        )}
        {batchRows ? (
          <BatchTaskChecklistView
            rows={batchRows}
            onChangeRows={(updater) => setBatchRows((prev) => (prev ? updater(prev) : prev))}
            workspaces={workspaces}
            activeWorkspace={activeWorkspace}
            selectedWorkspaceId={selectedWorkspaceId}
            onSelectWorkspaceId={selectWorkspace}
            plan={plan}
            onSelectDispatchTarget={selectRoute}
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
              if (batchRows.length > 0 && JSON.stringify(parseBatchTaskLines(description)) !== JSON.stringify(batchRows.map(r => r.title))) {
                setDescription(batchRows.map((row) => row.title).join('\n'));
              }
              setBatchRows(null);
            }}
            isSessionActive={ownsDraft}
          />
        ) : (
        <form
          noValidate
          aria-busy={submitting}
          className="task-composer-form flex min-h-0 flex-1 flex-col"
          onSubmit={handleSubmit}
          onKeyDown={handleComposerKeyDown}
          onPaste={(e) => {
            void handlePaste(e);
          }}
        >
          <div inert={submitting} className="task-composer-fields min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-4 @[24rem]:px-5">
            <div>
              <label htmlFor="new-task-description" className="text-xs font-medium text-[var(--text-secondary)]">
                {t('board.newTaskModal.descAria')}
              </label>
              <textarea
                ref={descriptionInput}
                id="new-task-description"
                rows={5}
                data-testid="task-desc-input"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                aria-invalid={missingContent || undefined}
                aria-describedby={missingContent ? 'new-task-content-error' : 'new-task-desc-hint'}
                placeholder={t('board.newTaskModal.descPlaceholder')}
                className="focus-ring mt-1.5 block w-full resize-y rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-3 py-2 text-[0.8125rem] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-fg)]"
              />
              {missingContent ? (
                <p id="new-task-content-error" role="alert" className="mt-1 text-xs text-rose-700 dark:text-rose-300">
                  {t('board.newTaskModal.emptyContent')}
                </p>
              ) : (
                <p id="new-task-desc-hint" className="mt-1 text-xs text-[var(--text-muted)]">
                  {t('board.newTaskModal.descHint')}
                </p>
              )}
              {parsedMultiLines.length >= 2 && (
                <div
                  data-testid="new-task-batch-hint"
                  className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--accent-border)]/60 bg-[var(--accent-soft)]/50 px-2.5 py-1.5 text-xs"
                >
                  <span className="text-[var(--text-secondary)]">
                    {t('board.batchCreate.detectedLines', { count: parsedMultiLines.length })}
                  </span>
                  <button
                    type="button"
                    data-testid="new-task-batch-preview-toggle"
                    onClick={() => {
                      setBatchRows(createBatchTaskRows(parsedMultiLines));
                      setError(null);
                    }}
                    className="focus-ring inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--bg-surface)] px-2 py-1 text-[0.6875rem] font-medium text-[var(--accent-fg)] transition hover:bg-[var(--accent-soft)]"
                  >
                    <ListChecks className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>
                      {t('board.batchCreate.previewAsBatch', { count: parsedMultiLines.length })}
                    </span>
                  </button>
                </div>
              )}
            </div>

            {/* Native Local File / Clipboard Image Attachments */}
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

            {/* Secondary overrides & routing (default-collapsed L1 disclosure) */}
            <div className="border-t border-[var(--border-subtle)] pt-3">
              <button
                type="button"
                data-testid="new-task-more-options-toggle"
                aria-expanded={moreOptionsOpen}
                aria-controls={moreOptionsOpen ? 'new-task-more-options-panel' : undefined}
                onClick={() => setMoreOptionsOpen((prev) => !prev)}
                className="focus-ring flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left transition hover:bg-[var(--bg-elevated)]/60"
              >
                <span className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                  <ChevronRight
                    aria-hidden="true"
                    className={`h-3.5 w-3.5 text-[var(--text-muted)] transition-transform ${
                      moreOptionsOpen ? 'rotate-90' : ''
                    }`}
                  />
                  <span>{t('board.newTaskModal.moreOptions')}</span>
                  {overrideCount > 0 && (
                    <span
                      data-testid="new-task-more-options-badge"
                      className="font-mono-code tabular-nums inline-flex items-center rounded-full bg-[var(--accent-soft)] px-1.5 py-px text-[0.625rem] font-semibold text-[var(--accent-fg)]"
                    >
                      {overrideCount}
                    </span>
                  )}
                </span>
                <span
                  data-testid="new-task-more-options-summary"
                  className="min-w-0 truncate text-[0.6875rem] text-[var(--text-muted)]"
                >
                  {overrideCount > 0
                    ? overrideParts.join(' · ')
                    : t('board.newTaskModal.moreOptionsHint')}
                </span>
              </button>

              {moreOptionsOpen && (
                <div id="new-task-more-options-panel" className="mt-3 space-y-3">
                  <div>
                    <label htmlFor="new-task-title" className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                      <span>{t('board.newTaskModal.titleAria')}</span>
                      <span className="font-normal text-[var(--text-muted)]">({t('board.newTaskModal.titleOptionalTag')})</span>
                    </label>
                    <input
                      ref={titleInput}
                      id="new-task-title"
                      type="text"
                      data-testid="task-title-input"
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      onPaste={handleTitlePaste}
                      placeholder={t('board.newTaskModal.titlePlaceholder')}
                      aria-describedby="new-task-title-hint"
                      className="focus-ring mt-1 block h-8 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition placeholder:font-normal placeholder:text-[var(--text-muted)] hover:border-[var(--border-default)] focus:border-[var(--accent-fg)]"
                    />
                    <p id="new-task-title-hint" className="mt-1 text-xs text-[var(--text-muted)]">
                      {t('board.newTaskModal.titleHint')}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      data-testid="task-priority-select"
                      aria-label={t('board.field.priority')}
                      value={priority}
                      onChange={(e) => setPriority(e.target.value as TaskPriority)}
                      className="focus-ring h-7 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--border-default)]"
                    >
                      <option value="urgent">{getPriorityLabel('urgent', locale)}</option>
                      <option value="high">{getPriorityLabel('high', locale)}</option>
                      <option value="medium">{getPriorityLabel('medium', locale)}</option>
                      <option value="low">{getPriorityLabel('low', locale)}</option>
                    </select>

                    <div className="relative flex items-center">
                      <Tag
                        aria-hidden="true"
                        className="pointer-events-none absolute left-2 h-3 w-3 text-[var(--text-faint)]"
                      />
                      <input
                        type="text"
                        value={labelsInput}
                        onChange={(e) => setLabelsInput(e.target.value)}
                        placeholder={t('board.newTaskModal.labelsPlaceholder')}
                        aria-label={t('board.field.labels')}
                        className="focus-ring h-7 w-32 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 pl-6 pr-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] hover:border-[var(--border-default)] focus:border-[var(--accent-fg)]"
                      />
                    </div>

                    <div className="relative flex min-w-0 flex-[1_1_9.25rem] items-center">
                      <GitBranch
                        aria-hidden="true"
                        className="pointer-events-none absolute left-2 h-3 w-3 text-[var(--text-faint)]"
                      />
                      <input
                        type="text"
                        value={branchName}
                        onChange={(e) => setBranchName(e.target.value)}
                        placeholder={t('board.newTaskModal.branchPlaceholder')}
                        aria-label={t('board.newTaskModal.branchAria')}
                        className="focus-ring font-mono-code h-7 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 pl-6 pr-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] hover:border-[var(--border-default)] focus:border-[var(--accent-fg)]"
                      />
                    </div>

                    {(workspaces.length >= 2 || !selectedWorkspace) && (
                      <select
                        data-testid="new-task-workspace-select"
                        aria-label={t('board.newTaskModal.targetWorkspace')}
                        title={selectedWorkspace?.name}
                        value={targetWorkspaceId}
                        disabled={submitting}
                        onChange={(event) => selectWorkspace(event.target.value)}
                        className="focus-ring h-7 min-w-0 max-w-64 truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--border-default)]"
                      >
                        {!selectedWorkspace && (
                          <option value={targetWorkspaceId} disabled>{t('board.newTaskModal.targetUnavailable')}</option>
                        )}
                        {!workspaces.some((workspace) => workspace.id === openingWorkspaceId) && (
                          <option value={openingWorkspaceId}>{activeWorkspace.name}</option>
                        )}
                        {workspaces.map((workspace) => (
                          <option key={workspace.id} value={workspace.id}>{workspace.name}</option>
                        ))}
                      </select>
                    )}
                  </div>

                  {/* Dispatch routing override */}
                  <fieldset className="min-w-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-rail)]/40 p-3" aria-labelledby="new-task-route-label">
                    <div id="new-task-route-label" className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                      <Send aria-hidden="true" className="size-3.5" />
                      {t('board.newTaskModal.dispatchLabel')}
                    </div>
                    {(advisorPane || devPane) && (
                      <div role="radiogroup" aria-labelledby="new-task-route-label" aria-describedby="new-task-route-hint" className="mt-2.5 flex flex-wrap gap-2">
                        {dispatchTargets.map((routeTarget) => {
                          const { label } = routes[routeTarget];
                          if (!label) return null;
                          return (
                            <label key={routeTarget} title={label} className="inline-flex max-w-full cursor-pointer items-center gap-2 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] has-checked:border-[var(--accent-border)] has-checked:bg-[var(--accent-soft)] has-checked:text-[var(--accent-fg)] has-focus-visible:outline-2 has-focus-visible:outline-[var(--accent-fg)]">
                              <input
                                type="radio"
                                name="new-task-route"
                                data-testid={`new-task-route-${routeTarget}`}
                                value={routeTarget}
                                checked={effectiveDispatchTarget === routeTarget}
                                disabled={submitting}
                                onChange={() => selectRoute(routeTarget)}
                                className="size-3.5 shrink-0 cursor-pointer accent-[var(--accent-fg)]"
                              />
                              <span className="[overflow-wrap:anywhere]">{label}</span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                    {effectiveDispatchTarget !== 'none' && (
                      <div className="mt-2 empty:hidden">
                        <DispatchRecipient testId="new-task-recipient" candidates={plan.candidates}
                          selected={missing ? undefined : target} runtimes={runtimes} disabled={submitting}
                          onSelect={pane => selectRoute(effectiveDispatchTarget, pane)} />
                      </div>
                    )}
                    <p id="new-task-route-hint" className="mt-2 text-xs leading-relaxed [overflow-wrap:anywhere] text-[var(--text-secondary)]">{routeHint}</p>
                  </fieldset>
                </div>
              )}
            </div>
          </div>

          {notice && (
            <p role="status" data-testid="new-task-delivery-notice"
              className={`shrink-0 border-t border-[var(--border-subtle)] px-4 py-2 text-xs leading-relaxed [overflow-wrap:anywhere] @[24rem]:px-5 ${notice.blocked ? 'text-amber-800 dark:text-amber-300' : 'text-[var(--text-secondary)]'}`}>
              {notice.hint}
            </p>
          )}
          {error === 'create' && (
            <p role="alert" className="shrink-0 border-t border-rose-500/30 bg-rose-500/10 px-5 py-2 text-xs text-rose-700 dark:text-rose-300">
              {t('board.newTaskModal.createFailed')}
            </p>
          )}
          <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-rail)]/50 px-4 py-3 @[24rem]:px-5">
            {uploadingAttachments ? (
              <span
                role="status"
                data-testid="new-task-uploading-hint"
                className="flex min-w-0 items-center gap-1.5 text-xs text-[var(--accent-fg)]"
              >
                <span className="truncate">{t('board.attachments.uploadingWaitHint')}</span>
              </span>
            ) : (
              <span className="hidden min-w-0 items-center gap-1.5 text-xs text-[var(--text-muted)] @[26rem]:flex pointer-coarse:hidden">
                <kbd className="font-mono-code rounded border border-[var(--border-default)] px-1.5 py-0.5 text-[0.625rem]">Esc</kbd>
                <span className="hidden @[26rem]:inline">{t('board.newTaskModal.closeHint')}</span>
              </span>
            )}
            <div className="task-composer-actions ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                data-testid="create-task-cancel"
                disabled={submitting}
                onClick={closeModal}
                className="focus-ring min-h-9 cursor-pointer rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                {t(hasDraft ? 'board.draft.later' : 'common.cancel')}
              </button>
              {(target || missing) && (
                <button
                  type="button"
                  data-testid="create-task-queue-only"
                  disabled={submitting || uploadingAttachments || !selectedWorkspace}
                  title={
                    uploadingAttachments
                      ? t('board.attachments.uploadingWaitHint')
                      : t('board.newTaskModal.queueOnlyTitle')
                  }
                  onClick={() => {
                    void submitTask('none');
                  }}
                  className="focus-ring min-h-9 cursor-pointer rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t('board.newTaskModal.queueOnly')}
                </button>
              )}
              <button
                type="submit"
                data-testid="create-task-submit"
                disabled={submitting || uploadingAttachments || !selectedWorkspace || notice?.blocked}
                aria-busy={submitting || uploadingAttachments || undefined}
                title={uploadingAttachments ? t('board.attachments.uploadingWaitHint') : undefined}
                className={`focus-ring group/task-submit inline-flex min-h-9 min-w-0 max-w-full items-center gap-2 rounded-md border px-3.5 py-1 text-xs font-semibold enabled:hover:brightness-110 disabled:opacity-60 ${
                  !submitting && (!selectedWorkspace || uploadingAttachments)
                    ? 'cursor-not-allowed border-[var(--border-default)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] forced-colors:border-[GrayText] forced-colors:text-[GrayText]'
                    : `border-transparent bg-[var(--accent)] text-white forced-colors:border-[ButtonText] forced-colors:text-[ButtonText] ${submitting ? 'cursor-wait' : 'cursor-pointer'}`
                }`}
              >
                <span className="min-w-0 truncate" title={submitLabel}>
                  {submitLabel}
                </span>
                {!submitting && !uploadingAttachments && selectedWorkspace && (
                  <kbd aria-hidden="true" className="font-mono-code hidden rounded border border-white/40 bg-white/8 px-1 py-0.5 text-[0.625rem] font-normal leading-none text-white group-hover/task-submit:bg-transparent @[21rem]:inline forced-colors:border-[ButtonText] forced-colors:text-[ButtonText]">
                    {submitShortcut}
                  </kbd>
                )}
              </button>
            </div>
          </footer>
        </form>
        )}
      </div>
    </ModalShell>
    <ConfirmDialog open={confirmDiscard} manageFocus title={t('board.draft.confirmTitle')}
      description={t('board.draft.confirmDetail')} confirmLabel={t('board.draft.discard')}
      cancelLabel={t('board.drawer.discardDialog.cancel')}
      onCancel={() => setConfirmDiscard(false)} onConfirm={() => {
        setConfirmDiscard(false);
        resetDraft();
      }} />
    </>
  );
}
