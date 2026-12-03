import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { GitBranch, Send, Tag, X } from 'lucide-react';
import {
  KANBAN_COLUMNS,
  type Task,
  type TaskAttachment,
  type TaskPriority,
  type TaskStatus,
} from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { getPriorityLabel, getTaskStatusLabel } from '../../utils/format';
import {
  inspectDroppedNativeAttachments,
  isFileDragEvent,
  mergeAttachments,
  readNativeAttachmentsOnPaste,
} from '../../utils/nativeAttachments';
import { ModalShell } from '../common/ModalShell';
import { NativeAttachmentStrip } from '../common/NativeAttachmentStrip';

const dispatchTargets = ['advisor', 'dev', 'none'] as const;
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
  const defaultDispatchTarget: DispatchTarget = advisorPane
    ? 'advisor'
    : devPane && targetWorkspaceId !== openingWorkspaceId ? 'dev' : 'none';

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState<TaskPriority>('medium');
  const [status, setStatus] = useState<TaskStatus>('inbox');
  const [labelsInput, setLabelsInput] = useState('');
  const [branchName, setBranchName] = useState('');
  const [attachments, setAttachments] = useState<TaskAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [dispatchTarget, setDispatchTarget] = useState<DispatchTarget | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<'empty' | 'create' | null>(null);
  const descriptionInput = useRef<HTMLTextAreaElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const submitInFlight = useRef(false);
  const modalSessionRef = useRef(0);

  useLayoutEffect(() => {
    submitInFlight.current = false;
    setSubmitting(false);
    setSelectedWorkspaceId(null);
    setDispatchTarget(null);
    return () => {
      // Invalidate callbacks even when React unmounts and later recreates this workspace's modal.
      modalSessionRef.current += 1;
    };
  }, [open, openingWorkspaceId]);

  useEffect(() => {
    if (!open || !openingWorkspaceId) return;
    setError(null);
    setDragOver(false);
  }, [open, openingWorkspaceId]);

  if (!open || !activeWorkspace) return null;

  const preferredDispatchTarget = dispatchTarget ?? defaultDispatchTarget;
  const effectiveDispatchTarget: DispatchTarget =
    preferredDispatchTarget === 'advisor' && !advisorPane
      ? devPane ? 'dev' : 'none'
      : preferredDispatchTarget === 'dev' && !devPane
        ? targetWorkspaceId === openingWorkspaceId ? 'none' : defaultDispatchTarget
        : preferredDispatchTarget;
  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);
  const submitShortcut = isMac ? '⌘↵' : 'Ctrl↵';
  const routes = {
    advisor: {
      pane: advisorPane,
      label: advisorPane && t('board.newTaskModal.dispatchAdvisor', { name: advisorPane.name }),
      status: 'inbox',
      hint: t('board.newTaskModal.advisorStartsInbox'),
    },
    dev: {
      pane: devPane,
      label: devPane && t('board.newTaskModal.dispatchDev', { name: devPane.name }),
      status: 'active',
      hint: t('board.newTaskModal.dispatchedStartsActive'),
    },
    none: {
      pane: undefined,
      label: t('board.newTaskModal.dispatchNone'),
      status,
      hint: t('board.newTaskModal.queueHint', { column: getTaskStatusLabel(status, locale) }),
    },
  } as const;
  const { pane: target, status: initialStatus, hint: routeHint } = routes[effectiveDispatchTarget];
  const hasContent = Boolean(title.trim() || description.trim());
  const missingContent = error === 'empty' && !hasContent;
  const submitLabel = submitting
    ? t('board.newTaskModal.creating')
    : target
      ? t('board.newTaskModal.createAndDispatch', { name: target.name })
      : t('board.newTaskModal.saveToColumn', { column: getTaskStatusLabel(initialStatus, locale) });

  const submitTask = async () => {
    const submitSession = modalSessionRef.current;
    if (!selectedWorkspace || submitInFlight.current ||
        useAppStore.getState().activeWorkspaceId !== openingWorkspaceId) return;
    const submitWorkspaceId = selectedWorkspace.id;
    if (!hasContent) {
      setError('empty');
      descriptionInput.current?.focus();
      return;
    }
    submitInFlight.current = true;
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
        status: initialStatus,
        labels,
        ...(attachments.length > 0 ? { attachments } : {}),
        branchName: branchName.trim() || undefined,
      }, submitWorkspaceId);
    } catch {
      created = null;
    }

    if (
      modalSessionRef.current === submitSession &&
      useAppStore.getState().activeWorkspaceId === openingWorkspaceId
    ) {
      submitInFlight.current = false;
      setSubmitting(false);
      if (!created) {
        setError('create');
        return;
      }
      setTitle('');
      setDescription('');
      setPriority('medium');
      setStatus('inbox');
      setLabelsInput('');
      setBranchName('');
      setAttachments([]);
      onClose();
    }

    // The handoff belongs to the saved task, even after its originating dialog has closed.
    if (!created || created.workspaceId !== submitWorkspaceId || !target) return;
    const message = effectiveDispatchTarget === 'advisor'
      ? `New incoming task [${created.title}]: ${created.description || 'Please inspect the board and codebase, triage/split if needed, and assign Dev via `24h handoff dev ... --kind assign`.'}`
      : `Task [${created.title}]: ${created.description || 'Please inspect and implement according to repo conventions.'}`;
    try {
      await handoffTask(created.id, {
        toPaneId: target.id,
        kind: 'assign',
        message,
        ...(attachments.length > 0 ? { attachments } : {}),
        respectDraftShield: true,
      }, created.workspaceId);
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
      e.currentTarget.requestSubmit();
    }
  };

  const handlePaste = async (e: ClipboardEvent<HTMLFormElement>) => {
    const pasted = await readNativeAttachmentsOnPaste(e);
    if (pasted.length > 0) {
      setAttachments((prev) => mergeAttachments(prev, pasted));
    }
  };

  const handleModalDrop = async (e: DragEvent<HTMLDivElement>) => {
    if (!isFileDragEvent(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    const dropped = await inspectDroppedNativeAttachments(e.dataTransfer);
    if (dropped.length > 0) {
      setAttachments((prev) => mergeAttachments(prev, dropped));
    }
  };

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      closeDisabled={submitting}
      initialFocusRef={descriptionInput}
      focusSyncKey={openingWorkspaceId}
      testId="new-task-modal"
      ariaLabelledBy="new-task-modal-title"
      backdropClassName="z-50 flex items-center justify-center overflow-y-auto bg-black/55 p-4 backdrop-blur-xs"
      bare
    >
      <div
        onDragOver={(e) => {
          if (!isFileDragEvent(e.dataTransfer)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
          setDragOver(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setDragOver(false);
        }}
        onDrop={(e) => {
          void handleModalDrop(e);
        }}
        className={`@container flex max-h-[min(86dvh,calc(100dvh-2rem))] w-full max-w-xl flex-col overflow-hidden rounded-xl border bg-[var(--bg-surface)] shadow-2xl ${
          dragOver
            ? 'border-[var(--accent-fg)] ring-2 ring-[var(--accent-fg)]/30'
            : 'border-[var(--border-default)]'
        }`}
      >
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-2.5 @[24rem]:px-5">
          <div className="flex min-w-0 items-center gap-2 text-sm text-[var(--text-muted)]">
            {workspaces.length >= 2 || !selectedWorkspace ? (
              <select
                data-testid="new-task-workspace-select"
                aria-label={t('board.newTaskModal.targetWorkspace')}
                title={selectedWorkspace?.name}
                value={targetWorkspaceId}
                disabled={submitting}
                onChange={(event) => setSelectedWorkspaceId(event.target.value)}
                className="focus-ring h-8 min-w-0 max-w-64 truncate rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2 text-xs font-medium text-[var(--text-primary)] pointer-coarse:h-11"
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
            ) : (
              <span className="truncate text-[var(--text-secondary)]" title={selectedWorkspace.name}>
                {selectedWorkspace.name}
              </span>
            )}
            <span aria-hidden="true" className="text-[var(--text-faint)]">
              /
            </span>
            <h3 id="new-task-modal-title" className="shrink-0 font-semibold text-[var(--text-primary)]">
              {t('board.newTask')}
            </h3>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label={t('board.newTaskModal.closeAria')}
            className="focus-ring inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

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
          <div inert={submitting} className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-4 @[24rem]:px-5">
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
            </div>

            <div className="border-b border-[var(--border-subtle)] pb-3">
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
                placeholder={t('board.newTaskModal.titlePlaceholder')}
                aria-describedby="new-task-title-hint"
                className="focus-ring mt-1 block w-full rounded border border-transparent bg-transparent px-1.5 py-1 text-sm font-semibold text-[var(--text-primary)] placeholder:font-normal placeholder:text-[var(--text-muted)] focus:border-[var(--accent-fg)]"
              />
              <p id="new-task-title-hint" className="mt-1 text-xs text-[var(--text-muted)]">
                {t('board.newTaskModal.titleHint')}
              </p>
            </div>

            {/* Native Local File / Clipboard Image Attachments */}
            <NativeAttachmentStrip
              attachments={attachments}
              onChange={setAttachments}
              defaultPath={selectedWorkspace?.repoPath}
              showEmptyPicker
              testIdPrefix="new-task-attachments"
            />

            {/* Compact Property Row */}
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
            </div>

            {/* Cohesive Queue Column + Immediate Dispatch Route */}
            <fieldset className="min-w-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-rail)]/40 p-3" aria-labelledby="new-task-route-label">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div id="new-task-route-label" className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                  <Send aria-hidden="true" className="size-3.5" />
                  {t('board.newTaskModal.dispatchLabel')}
                </div>
                <div className="flex items-center gap-1.5">
                  <label htmlFor="new-task-status-select" className="text-[0.6875rem] text-[var(--text-muted)]">
                    {t('board.newTaskModal.initialColumnAria')}
                  </label>
                  <select
                    id="new-task-status-select"
                    data-testid="task-status-select"
                    aria-label={t('board.newTaskModal.initialColumnAria')}
                    disabled={effectiveDispatchTarget !== 'none'}
                    title={effectiveDispatchTarget === 'none' ? t('board.newTaskModal.initialColumnTitle') : routeHint}
                    value={initialStatus}
                    onChange={(e) => setStatus(e.target.value as TaskStatus)}
                    className="focus-ring h-7 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--border-default)] disabled:cursor-not-allowed disabled:bg-[var(--bg-elevated)]/70 disabled:text-[var(--text-muted)]"
                  >
                    {KANBAN_COLUMNS.map((col) => (
                      <option key={col} value={col}>
                        {getTaskStatusLabel(col, locale)}
                      </option>
                    ))}
                  </select>
                </div>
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
                          onChange={() => setDispatchTarget(routeTarget)}
                          className="size-3.5 shrink-0 cursor-pointer accent-[var(--accent-fg)]"
                        />
                        <span className="[overflow-wrap:anywhere]">{label}</span>
                      </label>
                    );
                  })}
                </div>
              )}
              <p id="new-task-route-hint" className="mt-2 text-xs leading-relaxed [overflow-wrap:anywhere] text-[var(--text-secondary)]">{routeHint}</p>
            </fieldset>
          </div>

          {error === 'create' && (
            <p role="alert" className="shrink-0 border-t border-rose-500/30 bg-rose-500/10 px-5 py-2 text-xs text-rose-700 dark:text-rose-300">
              {t('board.newTaskModal.createFailed')}
            </p>
          )}
          <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-rail)]/50 px-4 py-3 @[24rem]:px-5">
            <span className="flex min-w-0 items-center gap-1.5 text-xs text-[var(--text-muted)]">
              <kbd className="font-mono-code rounded border border-[var(--border-default)] px-1.5 py-0.5 text-[0.625rem]">Esc</kbd>
              <span className="hidden @[26rem]:inline">{t('board.newTaskModal.closeHint')}</span>
            </span>
            <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                disabled={submitting}
                onClick={onClose}
                className="focus-ring min-h-9 cursor-pointer rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                data-testid="create-task-submit"
                disabled={submitting || !selectedWorkspace}
                className={`focus-ring group/task-submit inline-flex min-h-9 items-center gap-2 rounded-md border px-3.5 py-1 text-xs font-semibold enabled:hover:brightness-110 ${
                  !submitting && !selectedWorkspace
                    ? 'cursor-not-allowed border-[var(--border-default)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] forced-colors:border-[GrayText] forced-colors:text-[GrayText]'
                    : `border-transparent bg-[var(--accent)] text-white forced-colors:border-[ButtonText] forced-colors:text-[ButtonText] ${submitting ? 'cursor-wait' : 'cursor-pointer'}`
                }`}
              >
                <span>
                  {submitLabel}
                </span>
                {!submitting && selectedWorkspace && (
                  <kbd aria-hidden="true" className="font-mono-code hidden rounded border border-white/40 bg-white/8 px-1 py-0.5 text-[0.625rem] font-normal leading-none text-white group-hover/task-submit:bg-transparent @[21rem]:inline forced-colors:border-[ButtonText] forced-colors:text-[ButtonText]">
                    {submitShortcut}
                  </kbd>
                )}
              </button>
            </div>
          </footer>
        </form>
      </div>
    </ModalShell>
  );
}
