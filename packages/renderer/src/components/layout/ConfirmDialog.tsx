import { useId, useRef, type ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '../ui/dialog';

// 规则见 docs/design-system.md「确认弹窗」：alertdialog，焦点落在取消键；Esc 关闭，点遮罩不关闭；不放右上角关闭键（D20）。

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  details?: ReactNode;
  error?: string | null;
  confirmLabel?: string;
  cancelLabel?: string;
  /** 危险款：确认键用 danger，标题前加警示图标。默认是非危险款，确认键用 tinted。 */
  destructive?: boolean;
  /** 在弹窗边界阻止键盘事件继续冒泡，开在抽屉、编辑器这类自己处理按键的容器上时用。 */
  stopKeyPropagation?: boolean;
  busy?: boolean;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  details,
  error,
  confirmLabel,
  cancelLabel,
  destructive = false,
  stopKeyPropagation = false,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const { t } = useI18n();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const descriptionId = useId();

  if (!open) return null;

  return (
    <Dialog
      open={open}
      role="alertdialog"
      size="sm"
      onClose={onCancel}
      closeDisabled={busy}
      closeOnBackdropClick={false}
      initialFocusRef={busy ? undefined : cancelRef}
      focusSyncKey={busy}
      stopKeyPropagation={stopKeyPropagation}
      testId="confirm-dialog"
      ariaDescribedBy={descriptionId}
      ariaBusy={busy}
    >
      <DialogHeader
        showClose={false}
        icon={
          destructive && (
            <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-[var(--danger-bg)] text-[var(--danger-fg)]">
              <AlertTriangle aria-hidden="true" className="size-4" />
            </span>
          )
        }
      >
        {title}
      </DialogHeader>
      <DialogBody>
        <p id={descriptionId} className="[overflow-wrap:anywhere]">
          {description}
        </p>
        {details}
        {error && (
          <div
            data-testid="confirm-dialog-error"
            role="alert"
            className="rounded-md border border-[var(--danger-border)] bg-[var(--danger-bg)] px-3 py-2 text-12 [overflow-wrap:anywhere] text-[var(--danger-fg)]"
          >
            {error}
          </div>
        )}
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" size="lg" ref={cancelRef} data-testid="confirm-dialog-cancel" disabled={busy} onClick={onCancel}>
          {cancelLabel ?? t('common.cancel')}
        </Button>
        <Button
          variant={destructive ? 'danger' : 'tinted'}
          size="lg"
          data-testid="confirm-dialog-confirm"
          disabled={busy}
          onClick={() => void onConfirm()}
        >
          {busy ? t('confirm.working') : (confirmLabel ?? t('common.confirm'))}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
