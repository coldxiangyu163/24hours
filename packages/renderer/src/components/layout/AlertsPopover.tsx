import { AlertTriangle, Check, CheckCheck, ExternalLink, X } from 'lucide-react';
import { useAppStore } from '../../store/appStore';
import { ALERT_SEVERITY_CLASSES, formatRelativeTime } from '../../utils/format';

export function AlertsPopover() {
  const open = useAppStore((s) => s.alertsPopoverOpen);
  const setOpen = useAppStore((s) => s.setAlertsPopoverOpen);
  const alerts = useAppStore((s) => s.alerts);
  const ackAlert = useAppStore((s) => s.ackAlert);
  const ackAllAlerts = useAppStore((s) => s.ackAllAlerts);
  const focusPane = useAppStore((s) => s.focusPane);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const setSelectedTaskId = useAppStore((s) => s.setSelectedTaskId);

  if (!open) return null;

  const unacked = alerts.filter((a) => !a.acknowledged);

  return (
    <div
      data-testid="alerts-popover"
      className="fixed inset-0 z-40 flex items-end justify-start bg-black/30 p-3 sm:items-end sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div className="ml-12 flex max-h-[75vh] w-full max-w-md flex-col overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-500" />
            <h3 className="text-xs font-semibold text-[var(--text-primary)]">
              Alerts & Escalations
            </h3>
            <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
              {unacked.length} unread
            </span>
          </div>
          <div className="flex items-center gap-1">
            {unacked.length > 0 && (
              <button
                type="button"
                onClick={() => void ackAllAlerts()}
                className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-400"
              >
                <CheckCheck className="h-3 w-3" />
                <span>Ack all</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="flex-1 divide-y divide-[var(--border-subtle)] overflow-y-auto">
          {alerts.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-[var(--text-muted)]">
              All quiet — no alerts or escalations.
            </div>
          ) : (
            alerts.map((alert) => (
              <div
                key={alert.id}
                className={`space-y-1.5 px-4 py-3 ${alert.acknowledged ? 'opacity-60' : ''}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${ALERT_SEVERITY_CLASSES[alert.severity]}`}
                    >
                      {alert.severity}
                    </span>
                    <span className="text-xs font-medium text-[var(--text-primary)]">
                      {alert.title}
                    </span>
                  </div>
                  <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
                    {formatRelativeTime(alert.createdAt)}
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
                  {alert.message}
                </p>
                <div className="flex items-center gap-2 pt-0.5">
                  {alert.paneId && (
                    <button
                      type="button"
                      onClick={() => {
                        focusPane(alert.paneId!, true);
                        setOpen(false);
                      }}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-cyan-600 hover:underline dark:text-cyan-400"
                    >
                      <ExternalLink className="h-3 w-3" />
                      <span>Open Pane</span>
                    </button>
                  )}
                  {alert.taskId && (
                    <button
                      type="button"
                      onClick={() => {
                        setActiveView('board');
                        setSelectedTaskId(alert.taskId!);
                        setOpen(false);
                      }}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-600 hover:underline dark:text-emerald-400"
                    >
                      <ExternalLink className="h-3 w-3" />
                      <span>Open Task</span>
                    </button>
                  )}
                  {!alert.acknowledged && (
                    <button
                      type="button"
                      onClick={() => void ackAlert(alert.id)}
                      className="ml-auto inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                    >
                      <Check className="h-3 w-3" />
                      <span>Ack</span>
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
