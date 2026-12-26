import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';

export function ToastContainer() {
  const { t } = useI18n();
  const toasts = useAppStore((s) => s.toasts);
  const dismissToast = useAppStore((s) => s.dismissToast);
  const selectedTaskId = useAppStore((s) => s.selectedTaskId);
  const onBoard = useAppStore(s => s.activeView === 'board');

  if (toasts.length === 0) return null;

  // Leave board actions clear and use the space beside the drawer on desktop.
  const positionClass = selectedTaskId
    ? 'top-3 left-4 xl:top-13'
    : onBoard ? 'bottom-4 right-4' : 'top-13 right-4 max-md:top-[calc(anchor(--top-bar_bottom,3.25rem)+0.5rem)]';

  return (
    <div
      data-testid="toast-container"
      className={`pointer-events-none fixed z-[var(--z-toast)] flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2 transition-opacity duration-150 ease-out ${positionClass}`}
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
        const iconTone =
          toast.tone === 'success'
            ? 'text-emerald-500'
            : toast.tone === 'warning'
              ? 'text-amber-500'
              : toast.tone === 'error'
                ? 'text-rose-500'
                : 'text-[var(--text-muted)]';

        return (
          <div
            key={toast.id}
            role="status"
            className="flex items-start gap-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2.5 shadow-xl"
          >
            <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${iconTone}`} />
            <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <div className="text-xs font-medium text-[var(--text-primary)]">{toast.title}</div>
              {toast.description && (
                <div className="mt-0.5 line-clamp-2 text-[0.6875rem] text-[var(--text-secondary)]">
                  {toast.description}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => dismissToast(toast.id)}
              aria-label={t('toast.dismissAria')}
              className="focus-ring pointer-events-auto shrink-0 rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
