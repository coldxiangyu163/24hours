import { useRef, type ReactNode } from 'react';
import { AlertTriangle, FilePenLine, X } from 'lucide-react';
import { useI18n } from '../../i18n';
import { ModalShell } from '../common/ModalShell';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  details?: ReactNode;
  error?: string | null;
  confirmLabel?: string;
  cancelLabel?: string;
  alternativeAction?: { label: string; onClick: () => void };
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
  alternativeAction,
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
      panelClassName="@container max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-y-auto rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 shadow-2xl inset-shadow-[0_1px_0_rgba(255,255,255,0.08)]"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2.5">
          {alternativeAction ? (
            <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-[var(--accent-soft)] text-[var(--accent-fg)]">
              <FilePenLine aria-hidden="true" className="size-4" />
            </span>
          ) : destructive && (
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
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          aria-label={t('confirm.closeAria')}
          className="focus-ring rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-50"
        >
          <X className="h-4 w-4" />
        </button>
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

      <div className={`mt-5 items-stretch justify-end gap-2 ${alternativeAction
        ? 'grid grid-cols-2 @[23rem]:flex @[23rem]:flex-wrap [&>button]:justify-center [&>button]:px-2 [&>button]:py-1.5 pointer-coarse:[&>button]:min-h-11'
        : 'flex flex-wrap'}`}>
        <button
          type="button"
          ref={cancelRef}
          data-testid="confirm-dialog-cancel"
          disabled={busy}
          onClick={onCancel}
          className="focus-ring inline-flex min-h-8 cursor-pointer items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
        >
          {resolvedCancelLabel}
        </button>
        <button
          type="button"
          data-testid="confirm-dialog-confirm"
          disabled={busy}
          onClick={() => void onConfirm()}
          className={`focus-ring inline-flex min-h-8 cursor-pointer items-center rounded-md px-3.5 text-xs font-semibold transition disabled:opacity-50 ${
            alternativeAction && destructive
              ? 'text-rose-700 hover:bg-rose-500/10 dark:text-rose-300'
              : destructive ? 'bg-rose-700 text-white hover:brightness-110'
              : 'bg-[var(--accent)] text-white hover:brightness-110'
          }`}
        >
          {busy ? t('confirm.working') : resolvedConfirmLabel}
        </button>
        {alternativeAction && (
          <button type="button" data-testid="confirm-dialog-alternative" disabled={busy}
            onClick={alternativeAction.onClick}
            className="focus-ring col-span-full inline-flex min-h-8 cursor-pointer items-center justify-center rounded-md bg-[var(--accent)] px-3.5 py-1 text-xs font-semibold text-white hover:brightness-110 disabled:opacity-50 pointer-coarse:min-h-10">
            {alternativeAction.label}
          </button>
        )}
      </div>
    </ModalShell>
  );
}
