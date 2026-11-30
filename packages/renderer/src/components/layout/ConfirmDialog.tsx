import { useEffect, useLayoutEffect, useRef } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { useI18n } from '../../i18n';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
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

  useLayoutEffect(() => {
    if (open && manageFocus) {
      const target = busy ? dialogRef.current : cancelRef.current;
      target?.focus({ preventScroll: true });
    }
  }, [open, manageFocus, busy]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, busy, onCancel]);

  if (!open) return null;

  const resolvedConfirmLabel = confirmLabel ?? t('common.confirm');
  const resolvedCancelLabel = cancelLabel ?? t('common.cancel');

  return (
    <div
      ref={dialogRef}
      data-testid="confirm-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-dialog-title"
      aria-describedby={manageFocus ? 'confirm-dialog-description' : undefined}
      aria-busy={manageFocus && busy ? true : undefined}
      tabIndex={manageFocus ? -1 : undefined}
      onKeyDown={manageFocus ? (event) => {
        event.stopPropagation();
        if (event.key !== 'Tab') return;
        const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
        const first = buttons[0];
        const last = buttons[buttons.length - 1];
        if (!first || document.activeElement === (event.shiftKey ? first : last)) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      } : undefined}
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div className="w-full max-w-md rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 shadow-2xl inset-shadow-[0_1px_0_rgba(255,255,255,0.08)]">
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
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            aria-label={t('confirm.closeAria')}
            className="rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p id={manageFocus ? 'confirm-dialog-description' : undefined} className="mt-3 text-xs leading-relaxed [overflow-wrap:anywhere] text-[var(--text-secondary)]">
          {description}
        </p>

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            ref={cancelRef}
            data-testid="confirm-dialog-cancel"
            disabled={busy}
            onClick={onCancel}
            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:opacity-50"
          >
            {resolvedCancelLabel}
          </button>
          <button
            type="button"
            data-testid="confirm-dialog-confirm"
            disabled={busy}
            onClick={() => void onConfirm()}
            className={`rounded-md px-3.5 py-1.5 text-xs font-semibold text-white transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-surface)] disabled:opacity-50 ${
              destructive
                ? 'bg-rose-700 hover:brightness-110 focus-visible:ring-rose-500'
                : 'bg-[var(--accent)] hover:brightness-110 focus-visible:ring-[var(--accent-fg)]'
            }`}
          >
            {busy ? t('confirm.working') : resolvedConfirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
