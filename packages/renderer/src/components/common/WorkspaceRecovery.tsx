import { useEffect, useMemo, useState } from 'react';
import { isPendingDelivery, isWithdrawn, type WorkspaceRecoveryResponse } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n } from '../../i18n';
import { applyReceiptUpdate } from '../../store/syncRuntime';
import { useAppStore } from '../../store/appStore';
import { formatDurationMs, formatRelativeTime, getHandoffKindLabel, getPaneStatusLabel } from '../../utils/format';
import { deliveryLabel, unresolvedDeliveries } from '../../utils/deliveries';

export function RecoveryActions({ workspaceId, merges, deliveries, onPane, onTask, onRetryReview, onCheck }: WorkspaceRecoveryResponse & {
  workspaceId: string;
  onPane?: (id: string) => void;
  onTask: (id: string) => void;
  onRetryReview?: (paneId: string) => void;
  onCheck?: (id: string) => void;
}) {
  const { t, locale } = useI18n();
  const panes = useAppStore(s => s.activeWorkspace?.id === workspaceId ? s.activeWorkspace.panes : undefined);
  const runtime = useAppStore(s => s.panes);
  if (!merges.length && !deliveries.length) return null;
  const action = 'focus-ring min-h-6 shrink-0 rounded-sm font-medium text-[var(--accent-fg)] hover:underline pointer-coarse:min-h-9';
  return (
    <ul data-testid="workspace-recovery" className="max-h-[min(22dvh,10rem)] shrink-0 space-y-2 overflow-y-auto border-b border-amber-500/30 bg-amber-500/5 px-4 py-1.5 text-xs leading-relaxed [overflow-wrap:anywhere]">
      {merges.map(m => (
        <li key={m.taskId}>
          <div>{t(m.applied ? 'recovery.merge' : 'recovery.inspect')}</div>
          {t('recovery.target', { name: m.target })} · {formatRelativeTime(m.updatedAt, locale)}{' '}
          <button type="button" className={action} onClick={() => onTask(m.taskId)}>{t('recovery.openMerge')}</button>
        </li>
      ))}
      {deliveries.map(h => {
        const pane = panes?.find(p => p.id === h.toPaneId);
        const idleTimeout = h.deliveryError === `Timed out waiting for pane ${h.toPaneId} to become idle`;
        return (
          <li key={h.id} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <div className="min-w-0 flex-1 basis-36">
              <span className="font-medium text-amber-800 dark:text-amber-300">
                {deliveryLabel(h, runtime.find(rt => rt.paneId === h.toPaneId)?.status, locale)}
              </span>
              {' · '}{pane?.name ?? h.toPaneId}{' · '}{getHandoffKindLabel(h.kind, locale)}
              <span className="ml-2 text-[0.6875rem] text-[var(--text-muted)]">{formatRelativeTime(h.createdAt, locale)}</span>
            </div>
            {onCheck && h.deliveryStatus === 'unconfirmed' && h.deliveryVersion !== undefined && (
              <button type="button" className={action} data-testid={`recovery-check-${h.id}`}
                onClick={() => onCheck(h.id)}>{t('recovery.inspectReceipt')}</button>
            )}
            {!h.writePending && isPendingDelivery(h) && pane && (
              <button type="button" className={action} id={`recovery-queue-${h.id}`} data-testid={`recovery-queue-${h.id}`}
                onClick={() => useAppStore.getState().setPaneQueueTarget({ workspaceId, paneId: pane.id, handoffId: h.id })}>
                {t('queue.inspect')}
              </button>
            )}
            {onRetryReview && pane?.role === 'review' && h.kind === 'review_request' && isWithdrawn(h) &&
              !deliveries.some(other => other.toPaneId === pane.id && isPendingDelivery(other)) && (
              <button type="button" className={action} data-testid={`retry-review-${h.id}`}
                onClick={() => onRetryReview(pane.id)}>{t('queue.retryReview', { name: pane.name })}</button>
            )}
            {onPane ? pane && <button type="button" className={action} onClick={() => onPane(pane.id)}>{t('recovery.openPane')}</button>
              : h.taskId && <button type="button" className={action} onClick={() => onTask(h.taskId!)}>{t('recovery.openTask')}</button>}
            {h.deliveryError && !isWithdrawn(h) && !(onCheck && h.deliveryStatus === 'unconfirmed') && (
              <p className="w-full text-[0.6875rem] text-[var(--text-secondary)]" title={h.deliveryError}>
                {idleTimeout ? t('board.delivery.timedOut') : h.deliveryError}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function WorkspaceRecovery({ workspaceId, quality = false, onNavigate }: {
  workspaceId: string; quality?: boolean; onNavigate?: () => void;
}) {
  const { t, locale } = useI18n();
  const [report, setReport] = useState<WorkspaceRecoveryResponse>();
  const [failed, setFailed] = useState(false);
  const [request, refresh] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const tasks = useAppStore(s => s.tasks);
  const handoffs = useAppStore(s => s.handoffs);
  const updates = useAppStore(s => s.receiptUpdates);
  const panes = useAppStore(s => s.panes);
  const since = useAppStore(s => s.paneStatusSince);
  const navigate = useAppStore(s => s.handleNotificationTarget);
  useEffect(() => {
    if (quality && !expanded) return;
    const controller = new AbortController();
    setFailed(false);
    apiClient.workspaceRecovery(workspaceId, quality, controller.signal).then(data => {
      if (!controller.signal.aborted) setReport(data);
    }, () => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [workspaceId, quality, expanded, request]);
  const pending = useMemo(() => {
    if (!report) return;
    const current = new Map(tasks.map(task => [task.id, task]));
    const deliveries = unresolvedDeliveries(handoffs, report.deliveries.map(item => applyReceiptUpdate(item, updates))).filter(h => {
      const task = current.get(h.taskId!);
      return task && !task.archived && task.status !== 'done';
    });
    const merges = report.merges.filter(m => !current.get(m.taskId)?.mergedSha);
    return { deliveries, merges };
  }, [report, tasks, handoffs, updates]);
  const counts = report?.quality;
  const actions = pending && <RecoveryActions {...pending} workspaceId={workspaceId} onTask={taskId => {
    onNavigate?.();
    void navigate({ workspaceId, taskId });
  }} />;
  if (!quality) return actions;
  return (
    <details className="text-xs text-[var(--text-muted)]" onToggle={e => setExpanded(e.currentTarget.open)}>
      <summary className="focus-ring cursor-pointer py-1 font-medium text-[var(--text-primary)]">{t('recovery.quality')}</summary>
      {actions}
      {counts && <div className="space-y-1 py-2">
        <p>{t('recovery.counts', { events: counts.events, handoffs: counts.handoffs, failed: counts.failed, uncertain: counts.unconfirmed })}</p>
        <p>{t('recovery.repeats', { count: counts.repeatedWakes })}</p>
        <p>{t('recovery.memory', { bytes: counts.scrollbackBytes.toLocaleString(locale) })}</p>
        {panes.map(p => <p key={p.paneId}>{p.name} · {getPaneStatusLabel(p.status, locale)} · {since[p.paneId]
          ? t('recovery.since', { duration: formatDurationMs(Math.max(0, Date.now() - since[p.paneId])) }) : t('recovery.unavailable')}</p>)}
      </div>}
      <button type="button" className="focus-ring text-[var(--accent-fg)]" onClick={() => refresh(n => n + 1)}>
        {t(failed ? 'recovery.loadingFailed' : 'recovery.refresh')}
      </button>
    </details>
  );
}
