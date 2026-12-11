import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { Task, TransferTaskRequest, WorkspaceConfig } from '@24hours/shared';
import { ApiClientError } from '../../api/client';
import { useI18n, type TranslationKey } from '../../i18n';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '../ui/dialog';
import { Field } from '../ui/field';
import { Select } from '../ui/listbox';
import { Notice } from '../ui/notice';

interface TransferTaskModalProps {
  task: Task;
  targets: readonly WorkspaceConfig[];
  onTransfer: (payload: TransferTaskRequest) => Promise<void>;
  onClose: () => void;
}

function transferErrorKey(error: unknown): TranslationKey {
  if (!(error instanceof ApiClientError) || error.status !== 409 || error.code !== 'TASK_TRANSFER_HAS_CODE_CHANGES') {
    return 'board.transferTask.error.generic';
  }
  const details = error.details;
  const reason = details && typeof details === 'object' && 'reason' in details ? details.reason : undefined;
  switch (reason) {
    case 'dirty': return 'board.transferTask.error.dirty';
    case 'ahead': return 'board.transferTask.error.ahead';
    case 'in_use': return 'board.transferTask.error.in_use';
    default: return 'board.transferTask.error.unverifiable';
  }
}

export function TransferTaskModal({ task, targets, onTransfer, onClose }: TransferTaskModalProps) {
  const { t } = useI18n();
  const [targetWorkspaceId, setTargetWorkspaceId] = useState(() => targets[0]?.id ?? '');
  const [dispatchToAdvisor, setDispatchToAdvisor] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<TranslationKey | null>(null);
  const pending = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  const selectRef = useRef<HTMLButtonElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const id = useId();
  const taskTitleId = `${id}-task`;
  const advisorHintId = `${id}-advisor-hint`;
  const target = targets.find((workspace) => workspace.id === targetWorkspaceId);
  const hasAdvisor = target?.panes.some((pane) => pane.role === 'advisor') ?? false;

  useLayoutEffect(() => {
    if (submitting) formRef.current?.focus({ preventScroll: true });
    else if (error) {
      const nextFocus = submitRef.current?.disabled ? selectRef.current : submitRef.current;
      nextFocus?.focus({ preventScroll: true });
    }
  }, [submitting, error]);

  const dismiss = () => {
    if (!pending.current) onClose();
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!target || pending.current) return;
    pending.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await onTransfer({ targetWorkspaceId, dispatchToAdvisor: hasAdvisor && dispatchToAdvisor });
      onClose();
    } catch (err) {
      setError(transferErrorKey(err));
    } finally {
      pending.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      size="sm"
      onClose={dismiss}
      closeDisabled={submitting}
      initialFocusRef={selectRef}
      trapFocus
      restoreFocus
      stopKeyPropagation
      testId="transfer-task-modal"
      ariaDescribedBy={taskTitleId}
      ariaBusy={submitting}
    >
      <form
        ref={formRef}
        tabIndex={-1}
        onSubmit={(event) => void submit(event)}
        className="focus-ring-inset flex min-h-0 flex-1 flex-col"
      >
        <DialogHeader>{t('board.transferTask.title')}</DialogHeader>
        <DialogBody>
          <p id={taskTitleId} className="[overflow-wrap:anywhere]">{task.title}</p>

          <Field label={t('board.transferTask.targetWorkspace')}>
            <Select
              ref={selectRef}
              data-testid="transfer-task-workspace-select"
              size="lg"
              value={targetWorkspaceId}
              disabled={submitting}
              placeholder={t('board.newTaskModal.targetUnavailable')}
              options={targets.map((workspace) => ({ value: workspace.id, label: workspace.name }))}
              onChange={(value) => {
                setTargetWorkspaceId(value);
                setError(null);
              }}
            />
          </Field>

          <div>
            <Checkbox
              data-testid="transfer-task-dispatch-advisor"
              checked={hasAdvisor && dispatchToAdvisor}
              disabled={!hasAdvisor || submitting}
              aria-describedby={target && !hasAdvisor ? advisorHintId : undefined}
              onChange={(event) => setDispatchToAdvisor(event.target.checked)}
            >
              {t('board.transferTask.dispatchAdvisor')}
            </Checkbox>
            {target && !hasAdvisor && (
              // 与复选框文字对齐：14 的控件加 8 的间距
              <p id={advisorHintId} className="mt-1 pl-5.5 text-12 text-[var(--text-muted)]">
                {t('board.transferTask.noAdvisor')}
              </p>
            )}
          </div>

          {error && <Notice tone="danger">{t(error)}</Notice>}
        </DialogBody>
        <DialogFooter>
          <Button
            variant="secondary"
            size="lg"
            data-testid="transfer-task-cancel"
            disabled={submitting}
            onClick={dismiss}
          >
            {t('common.cancel')}
          </Button>
          <Button
            ref={submitRef}
            variant="tinted"
            size="lg"
            type="submit"
            data-testid="transfer-task-submit"
            disabled={submitting || !target}
          >
            {t(submitting ? 'board.transferTask.submitting' : 'board.transferTask.title')}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
