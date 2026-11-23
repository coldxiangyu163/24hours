import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { useAppStore } from '../../store/appStore';

export function ToastContainer() {
  const toasts = useAppStore((s) => s.toasts);
  const dismissToast = useAppStore((s) => s.dismissToast);
  const selectedTaskId = useAppStore((s) => s.selectedTaskId);

  if (toasts.length === 0) return null;

  // Position top-right below TopBar so toasts never cover QuickHandoffBar's bottom-right Send button.
  // When the right-side TaskDetailDrawer (max-w-xl = 36rem) is open, shift left out of its path.
  const positionClass = selectedTaskId
    ? 'top-14 left-4 lg:left-auto lg:right-[37rem]'
    : 'top-14 right-4';

  return (
    <div
      data-testid="toast-container"
      className={`pointer-events-none fixed z-50 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2 transition-all ${positionClass}`}
    >
      {toasts.map((toast) => {
        const Icon =
          toast.tone === 'success'
            ? CheckCircle2
            : toast.tone === 'warning'
              ? AlertTriangle
              : toast.tone === 'error'
                ? XCircle
                : Info;
        const accent =
          toast.tone === 'success'
            ? 'border-emerald-500/40 text-emerald-500'
            : toast.tone === 'warning'
              ? 'border-amber-500/40 text-amber-500'
              : toast.tone === 'error'
                ? 'border-rose-500/40 text-rose-500'
                : 'border-sky-500/40 text-sky-500';

        return (
          <div
            key={toast.id}
            role="status"
            className={`pointer-events-auto flex items-start gap-2.5 rounded-lg border bg-[var(--bg-surface)] px-3 py-2.5 shadow-xl ${accent}`}
          >
            <Icon className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold text-[var(--text-primary)]">{toast.title}</div>
              {toast.description && (
                <div className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text-secondary)]">
                  {toast.description}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => dismissToast(toast.id)}
              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
