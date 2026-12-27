import { useState } from 'react';
import { AlertTriangle, ArrowUpRight, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { useI18n } from '../../i18n';
import { alertText } from '../../utils/alertText';
import { useAppStore } from '../../store/appStore';

export function ToastContainer({ inDrawer = false, displayedReceipts }: {
  inDrawer?: boolean;
  displayedReceipts?: readonly { id: string }[];
} = {}) {
  const { t } = useI18n();
  const toasts = useAppStore((s) => s.toasts).map(toast => {
    if (!toast.alert) return toast;
    const label = alertText(toast.alert, t);
    return { ...toast, title: label.title, description: label.message };
  });
  const dismissToast = useAppStore((s) => s.dismissToast);
  const navigate = useAppStore(s => s.handleNotificationTarget);
  const workspaces = useAppStore(s => s.workspaces);
  const bottom = useAppStore(s => s.activeView === 'board' || s.activeView === 'delivery');

  const [previous] = useState(() => new Set(inDrawer ? toasts.map(toast => toast.id) : []));
  const drawerOpen = useAppStore(s => !!s.visibleTaskDrawer || s.activeView === 'board' && Boolean(s.selectedTaskId) &&
    s.tasks.some(task => task.id === s.selectedTaskId));
  if (toasts.length === 0 || (!inDrawer && drawerOpen)) return null;

  // Opening a card already shows its receipt. Keep earlier notices from
  // obscuring the new controls, and announce subsequent actions in flow.
  if (inDrawer) {
    const latest = [...toasts].reverse().find(toast => !previous.has(toast.id) || toast.tone === 'error');
    if (!latest) return null;
    const repeated = latest.receipt?.review && displayedReceipts?.some(item => item.id === latest.receipt?.id);
    return (
      <div data-testid="drawer-notice" role="status"
        className="task-inline-notice flex max-h-[min(18dvh,5rem)] shrink-0 items-start gap-2 overflow-y-auto border-b border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-1 text-xs">
        <div className="min-w-0 flex-1 py-1 [overflow-wrap:anywhere]">
          <span className={latest.tone === 'error' ? 'font-medium text-rose-800 dark:text-rose-300' : 'font-medium'}>{latest.title}</span>
          {latest.description && latest.tone !== 'success' && <span data-pending-review={repeated || undefined} className="text-[var(--text-secondary)]"> · {latest.description}</span>}
        </div>
        <button type="button" className="focus-ring rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
          aria-label={t('toast.dismissAria')} onClick={() => dismissToast(latest.id)}>
          <X className="size-3.5" />
        </button>
      </div>
    );
  }

  const positionClass = bottom ? 'bottom-4 right-4' : 'top-13 right-4 max-md:top-[calc(anchor(--top-bar_bottom,3.25rem)+0.5rem)]';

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

        const alert = toast.alert;
        const taskId = alert?.kind === 'merge_ready' ? alert.taskId : undefined;
        const project = alert && workspaces.length > 1 ? workspaces.find(w => w.id === alert.workspaceId) : undefined;
        const label = project && workspaces.some(w => w.id !== project.id && w.name === project.name)
          ? project.name + ' · ' + project.id : project?.name;
        return (
          <div
            key={toast.id}
            id={toast.id}
            role="status"
            className="flex items-start gap-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2.5 shadow-xl"
          >
            <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${iconTone}`} />
            <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              {label && <p title={label} className="mb-0.5 truncate text-[0.6875rem] text-[var(--text-muted)]">{label}</p>}
              {taskId && alert ? <button type="button" data-testid={'toast-open-' + alert.id}
                aria-label={[t('alerts.openTask'), label, toast.title].filter(Boolean).join(' · ')}
                className="focus-ring pointer-events-auto inline-flex max-w-full items-center gap-1 rounded text-left text-xs font-medium text-[var(--accent-fg)] hover:underline"
                onClick={() => {
                  dismissToast(toast.id);
                  void navigate({ workspaceId: alert.workspaceId, taskId, view: 'board', attentionKind: 'merge_ready' });
                }}>
                <span className="line-clamp-2 min-w-0">{toast.title}</span>
                <ArrowUpRight className="size-3.5 shrink-0" aria-hidden />
              </button> : <div className="text-xs font-medium text-[var(--text-primary)]">{toast.title}</div>}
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
