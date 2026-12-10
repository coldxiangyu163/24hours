import { useRef, type ReactNode } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { useI18n } from '../../i18n';
import { ModalShell } from '../common/ModalShell';
import { Button } from '../ui/button';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  details?: ReactNode;
  error?: string | null;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  manageFocus?: boolean;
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
  destructive = true,
  manageFocus = false,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  if (!open) return null;

  const resolvedConfirmLabel = confirmLabel ?? t('common.confirm');
  const resolvedCancelLabel = cancelLabel ?? t('common.cancel');

  return (
    <ModalShell
      open={open}
      onClose={onCancel}
      closeDisabled={busy}
      dialogRef={dialogRef}
      initialFocusRef={busy ? undefined : cancelRef}
      autoFocus
      trapFocus
      restoreFocus
      focusSyncKey={busy}
      stopKeyPropagation={manageFocus}
      testId="confirm-dialog"
      ariaLabelledBy="confirm-dialog-title"
      ariaDescribedBy="confirm-dialog-description"
      ariaBusy={busy}
      backdropClassName="z-[60] flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      panelClassName="w-full max-w-md rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 shadow-2xl inset-shadow-[0_1px_0_rgba(255,255,255,0.08)]"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2.5">
          {destructive && (
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-rose-500/12 text-rose-500">
              <AlertTriangle className="h-4 w-4" />
            </span>
          )}
          <h3
            id="confirm-dialog-title"
            className="text-sm font-semibold tracking-[-0.015em] text-[var(--text-primary)]"
          >
            {title}
          </h3>
        </div>
        <Button
          variant="secondary"
          size="sm"
          iconOnly
          disabled={busy}
          onClick={onCancel}
          aria-label={t('confirm.closeAria')}
        >
          <X />
        </Button>
      </div>

      <p
        id="confirm-dialog-description"
        className="mt-3 text-xs leading-relaxed [overflow-wrap:anywhere] text-[var(--text-secondary)]"
      >
        {description}
      </p>

      {details}

      {error && (
        <div
          data-testid="confirm-dialog-error"
          role="alert"
          className="mt-3 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs leading-relaxed [overflow-wrap:anywhere] text-rose-700 dark:text-rose-300"
        >
          {error}
        </div>
      )}

      <div className="mt-5 flex items-center justify-end gap-2">
        <Button
          variant="secondary"
          size="lg"
          ref={cancelRef}
          data-testid="confirm-dialog-cancel"
          disabled={busy}
          onClick={onCancel}
        >
          {resolvedCancelLabel}
        </Button>
        <Button
          variant={destructive ? 'danger' : 'tinted'}
          size="lg"
          data-testid="confirm-dialog-confirm"
          disabled={busy}
          onClick={() => void onConfirm()}
        >
          {busy ? t('confirm.working') : resolvedConfirmLabel}
        </Button>
      </div>
    </ModalShell>
  );
}
