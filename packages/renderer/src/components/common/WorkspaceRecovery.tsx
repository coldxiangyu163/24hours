import { useEffect, useMemo, useState } from 'react';
import type { WorkspaceRecoveryResponse } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { formatDurationMs, formatRelativeTime, getHandoffDeliveryLabel, getPaneStatusLabel } from '../../utils/format';

type Delivery = WorkspaceRecoveryResponse['deliveries'][number];

// Both inputs are newest first. An updated receipt or a later dispatch to the same target supersedes an older warning.
export function unresolvedDeliveries(live: Delivery[], history: Delivery[]) {
  const latest = new Map<string, Delivery>();
  for (const list of [live, history]) {
    for (const item of list) {
      if (!item.taskId) continue;
      const key = [item.taskId, item.toPaneId, item.kind].join('/');
      const previous = latest.get(key);
      if (!previous || previous.createdAt < item.createdAt ||
        (previous.id === item.id && (previous.deliveryVersion ?? 0) < (item.deliveryVersion ?? 0))) latest.set(key, item);
    }
  }
  return [...latest.values()].filter(h => ['failed', 'cancelled', 'unconfirmed'].includes(h.deliveryStatus));
}

export function RecoveryActions({ workspaceId, merges, deliveries, onPane, onTask }: WorkspaceRecoveryResponse & {
  workspaceId: string; onPane?: (id: string) => void; onTask: (id: string) => void;
}) {
  const { t, locale } = useI18n();
  const panes = useAppStore(s => s.activeWorkspace?.id === workspaceId ? s.activeWorkspace.panes : undefined);
  if (!merges.length && !deliveries.length) return null;
  const action = 'focus-ring rounded-sm font-medium text-[var(--accent-fg)] hover:underline';
  return (
    <ul data-testid="workspace-recovery" className="max-h-40 shrink-0 space-y-2 overflow-y-auto border-b border-amber-500/40 bg-amber-500/5 px-4 py-3 text-xs leading-relaxed">
      {merges.map(m => (
        <li key={m.taskId}>
          <div>{t(m.applied ? 'recovery.merge' : 'recovery.inspect')}</div>
          {t('recovery.target', { name: m.target })} · {formatRelativeTime(m.updatedAt, locale)}{' '}
          <button type="button" className={action} onClick={() => onTask(m.taskId)}>{t('recovery.openMerge')}</button>
        </li>
      ))}
      {deliveries.map(h => {
        const pane = panes?.find(p => p.id === h.toPaneId);
        return (
          <li key={h.id}>
            <div className="font-medium">{getHandoffDeliveryLabel(h.deliveryStatus, locale)} · {pane?.name ?? h.toPaneId} · {formatRelativeTime(h.createdAt, locale)}</div>
            {h.deliveryError && <p className="break-words">{h.deliveryError}</p>}
            {onPane ? pane && <button type="button" className={action} onClick={() => onPane(pane.id)}>{t('recovery.openPane')}</button>
              : h.taskId && <button type="button" className={action} onClick={() => onTask(h.taskId!)}>{t('recovery.openTask')}</button>}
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
    const deliveries = unresolvedDeliveries(handoffs, report.deliveries).filter(h => {
      const task = current.get(h.taskId!);
      return task && !task.archived && task.status !== 'done';
    });
    const merges = report.merges.filter(m => !current.get(m.taskId)?.mergedSha);
    return { deliveries, merges };
  }, [report, tasks, handoffs]);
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
