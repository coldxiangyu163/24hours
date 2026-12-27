import { patrolAlertText } from '../../utils/patrolAlerts';
import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { Bell, Check, CheckCheck, ExternalLink, Radar, X } from 'lucide-react';
import type { Alert, AlertSeverity, Task } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { hydrateBackgroundWorkspaceAlerts, syncState } from '../../store/syncRuntime';
import { useI18n, type TranslationKey } from '../../i18n';
import { WorkspaceRecovery } from '../common/WorkspaceRecovery';
import {
  getGlobalAlerts,
  getGlobalUnackedAlertCount,
  useAppStore,
} from '../../store/appStore';
import { parseExternalPrEntries } from '../../utils/externalPr';
import { formatRelativeTime } from '../../utils/format';
import { ExternalPrReviewActions } from '../common/ExternalPrReviewActions';
import { getFocusableElements, useOverlayLayer } from '../common/overlayStack';

type AlertFilterMode = 'all' | 'unread';
type AlertsCloseReason = 'dismiss' | 'navigate' | 'outside';

function isElementFocusableVisible(el: HTMLElement | null): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if ('disabled' in el && Boolean((el as HTMLButtonElement).disabled)) return false;
  if (el.closest('[inert], [hidden], [aria-hidden="true"]')) return false;
  if (el.checkVisibility?.({ visibilityProperty: true }) === false) return false;
  return true;
}

function resolveAlertsFocusTarget(opener: HTMLElement | null): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const isDesktop =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 48rem)').matches
      : true;
  if (
    !isDesktop &&
    opener?.matches?.('[data-testid="topbar-mobile-alerts"]') &&
    isElementFocusableVisible(opener)
  ) {
    return opener;
  }
  const alertsButton = document.querySelector<HTMLElement>('[data-testid="alerts-button"]');
  const mobileNavToggle = document.querySelector<HTMLElement>('[data-testid="mobile-nav-toggle"]');
  const alertsButtonVisible =
    isElementFocusableVisible(alertsButton) &&
    (isDesktop ||
      Boolean(alertsButton.closest('[role="dialog"][aria-modal="true"]')) ||
      !alertsButton.closest('[data-testid="sidebar-rail"]')?.classList.contains('hidden'));
  if (alertsButtonVisible) {
    return alertsButton;
  }
  if (isElementFocusableVisible(mobileNavToggle)) {
    return mobileNavToggle;
  }
  return isElementFocusableVisible(alertsButton) ? alertsButton : null;
}

const SEVERITY_DOT_CLASSES: Record<AlertSeverity, string> = {
  info: 'bg-zinc-400 dark:bg-zinc-500',
  warning: 'bg-amber-500',
  error: 'bg-rose-500',
  critical: 'bg-rose-500 ring-2 ring-rose-500/30',
};

const SEVERITY_LABEL_KEYS: Record<AlertSeverity, TranslationKey> = {
  info: 'alerts.severity.info',
  warning: 'alerts.severity.warning',
  error: 'alerts.severity.error',
  critical: 'alerts.severity.critical',
};

export function AlertsPopover() {
  const open = useAppStore((s) => s.alertsPopoverOpen);
  const closeReasonRef = useRef<AlertsCloseReason>('dismiss');
  const wasOpenRef = useRef(false);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (open) {
      if (!wasOpenRef.current && typeof document !== 'undefined') {
        openerRef.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }
      wasOpenRef.current = true;
      closeReasonRef.current = 'dismiss';
      return;
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      const reason = closeReasonRef.current;
      const opener = openerRef.current;
      closeReasonRef.current = 'dismiss';
      openerRef.current = null;
      if (reason === 'dismiss') {
        resolveAlertsFocusTarget(opener)?.focus({ preventScroll: true });
      }
    }
  }, [open]);

  if (!open) return null;
  return <AlertsPopoverContent closeReasonRef={closeReasonRef} />;
}

function AlertsPopoverContent({
  closeReasonRef,
}: {
  closeReasonRef: MutableRefObject<AlertsCloseReason>;
}) {
  const { locale, t } = useI18n();
  const open = useAppStore((s) => s.alertsPopoverOpen);
  const setOpen = useAppStore((s) => s.setAlertsPopoverOpen);
  const alerts = useAppStore((s) => s.alerts);
  const tasks = useAppStore((s) => s.tasks);
  const workspaces = useAppStore((s) => s.workspaces);
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId);
  const workspaceSummaries = useAppStore((s) => s.workspaceSummaries);
  const ackAlert = useAppStore((s) => s.ackAlert);
  const ackAllAlerts = useAppStore((s) => s.ackAllAlerts);
  const handleNotificationTarget = useAppStore((s) => s.handleNotificationTarget);

  const [filterMode, setFilterMode] = useState<AlertFilterMode>('all');
  const popoverRef = useRef<HTMLDivElement>(null);

  const closePopover = (reason: AlertsCloseReason) => {
    closeReasonRef.current = reason;
    setOpen(false);
  };

  useOverlayLayer({
    open,
    containerRef: popoverRef,
    onClose: () => closePopover('dismiss'),
    blocking: false,
    trapFocus: false,
    autoFocus: false,
    restoreFocus: false,
  });

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (popoverRef.current?.contains(target)) return;
      // Let the sidebar / mobile topbar alerts button handle its own toggle click cleanly
      if (
        target?.closest?.('[data-testid="alerts-button"]') ||
        target?.closest?.('[data-testid="topbar-mobile-alerts"]')
      ) {
        return;
      }
      closeReasonRef.current = 'outside';
      setOpen(false);
    };

    document.addEventListener('mousedown', onMouseDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [setOpen, closeReasonRef]);

  useEffect(() => {
    const popover = popoverRef.current;
    if (popover) {
      const focusables = getFocusableElements(popover);
      (focusables[0] ?? popover).focus({ preventScroll: true });
    }
  }, []);

  const currentWorkspaceId = activeWorkspace?.id ?? activeWorkspaceId;
  const [history, setHistory] = useState<Record<string, Alert[]>>({});
  const [exhausted, setExhausted] = useState<Set<string>>(new Set());
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  useEffect(() => { void hydrateBackgroundWorkspaceAlerts(true); }, [currentWorkspaceId]);
  const earlier = workspaces.find(w => !exhausted.has(w.id) &&
    (w.id === currentWorkspaceId ? alerts : workspaceSummaries[w.id]?.alerts ?? []).length >= 100);
  const loadEarlier = async () => {
    if (!earlier || loadingEarlier) return;
    const wid = earlier.id;
    const list = wid === currentWorkspaceId ? alerts : workspaceSummaries[wid]?.alerts;
    setLoadingEarlier(true);
    try {
      const response = await apiClient.listAlerts(wid, history[wid]?.at(-1)?.id ?? list?.at(-1)?.id);
      // Keep the first page too. Live arrivals can push rows past the window after paging begins.
      setHistory(prev => ({ ...prev, [wid]: [...(prev[wid] ?? list ?? []), ...response.alerts] }));
      if (!response.nextBeforeId) setExhausted(prev => new Set(prev).add(wid));
    } catch {
      useAppStore.getState().pushToast({ title: t('alerts.loadFailed'), tone: 'error' });
    } finally { setLoadingEarlier(false); }
  };
  const globalAlerts = useMemo(() => {
    const raw = getGlobalAlerts(alerts, currentWorkspaceId, workspaceSummaries);
    const seen = new Set(raw.map(a => a.id));
    for (const w of workspaces) for (const alert of history[w.id] ?? []) {
      if (!seen.has(alert.id)) {
        seen.add(alert.id);
          const acknowledged = syncState.recentAlertAcks.has(alert.id) || workspaceSummaries[w.id]?.unackedAlertCount === 0;
          raw.push(!alert.acknowledged && acknowledged ? { ...alert, acknowledged: true } : alert);
      }
    }
    // Surface unread alerts ahead of acknowledged ones while preserving newest-first order within each group.
    const unread = raw.filter((a) => !a.acknowledged);
    const acked = raw.filter((a) => a.acknowledged);
    return [...unread, ...acked];
  }, [alerts, currentWorkspaceId, workspaceSummaries, history, workspaces]);

  const unackedCount = getGlobalUnackedAlertCount(alerts, currentWorkspaceId, workspaceSummaries);
  const visibleAlerts =
    filterMode === 'unread' ? globalAlerts.filter((a) => !a.acknowledged) : globalAlerts;

  const prEntriesByAlert = visibleAlerts.map((alert) => parseExternalPrEntries(`${alert.title}\n${alert.message}`));
  const foreignWorkspaceIds = [...new Set(visibleAlerts.flatMap((alert, index) =>
    alert.workspaceId !== currentWorkspaceId && prEntriesByAlert[index]!.length > 0 ? [alert.workspaceId] : [],
  ))].sort().join('\n');
  const [foreignTasks, setForeignTasks] = useState<Record<string, Task[]>>({});
  useEffect(() => {
    if (!foreignWorkspaceIds) return;
    let current = true;
    void Promise.allSettled(foreignWorkspaceIds.split('\n').map(async (id) => {
      const { tasks: otherTasks } = await apiClient.listTasks(id, false);
      return [id, otherTasks] as const;
    })).then((results) => {
      if (!current) return;
      setForeignTasks(Object.fromEntries(results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : [])));
    });
    return () => { current = false; };
  }, [foreignWorkspaceIds]);

  return (
    <div
      id="alerts-popover-dialog"
      ref={popoverRef}
      data-testid="alerts-popover"
      role="dialog"
      aria-label={t('alerts.ariaLabel')}
      tabIndex={-1}
      className="fixed bottom-3 left-3 right-3 z-50 flex max-h-[75dvh] flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl focus:outline-none md:left-[calc(var(--rail-width)+0.75rem)] md:right-auto md:w-96 md:max-w-[calc(100vw-var(--rail-width)-1.5rem)]"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
        <div className="flex max-w-full flex-wrap items-center gap-x-2 gap-y-1">
          <Bell className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          <h3 className="text-xs font-semibold text-[var(--text-primary)]">
            {t('alerts.title')}
          </h3>
          <span className="tabular-nums rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-muted)]">
            {t('alerts.unreadCount', { count: unackedCount })}
          </span>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {unackedCount > 0 && (
            <button
              type="button"
              data-testid="alerts-ack-all"
              onClick={() => {
                popoverRef.current
                  ?.querySelector<HTMLElement>('[data-testid="alerts-close-button"]')
                  ?.focus({ preventScroll: true });
                void ackAllAlerts((wid, changed) => {
                  setHistory(prev => prev[wid] ? {
                    ...prev, [wid]: prev[wid].map(alert => changed.get(alert.id) ?? alert),
                  } : prev);
                });
              }}
              className="focus-ring inline-flex items-center gap-1 rounded px-2 py-1 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            >
              <CheckCheck className="h-3 w-3" />
              <span>{t('alerts.ackAll')}</span>
            </button>
          )}
          <button
            type="button"
            data-testid="alerts-close-button"
            onClick={() => closePopover('dismiss')}
            aria-label={t('alerts.closeAria')}
            className="focus-ring rounded p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {globalAlerts.length > 0 && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-app)]/40 px-3.5 py-1.5">
          <div
            role="group"
            aria-label={t('alerts.ariaLabel')}
            className="inline-flex items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5"
          >
            <button
              type="button"
              data-testid="alerts-filter-all"
              aria-pressed={filterMode === 'all'}
              onClick={() => setFilterMode('all')}
              className={`focus-ring cursor-pointer rounded-sm px-2 py-0.5 text-[0.65625rem] font-medium transition ${
                filterMode === 'all'
                  ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-subtle)] dark:bg-[var(--bg-elevated)] dark:ring-[var(--border-default)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t('alerts.filterAll')}
              <span className="font-mono-code tabular-nums ml-1 text-[var(--text-secondary)]">
                {globalAlerts.length}
              </span>
            </button>
            <button
              type="button"
              data-testid="alerts-filter-unread"
              aria-pressed={filterMode === 'unread'}
              onClick={() => setFilterMode('unread')}
              className={`focus-ring cursor-pointer rounded-sm px-2 py-0.5 text-[0.65625rem] font-medium transition ${
                filterMode === 'unread'
                  ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-subtle)] dark:bg-[var(--bg-elevated)] dark:ring-[var(--border-default)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t('alerts.filterUnread')}
              <span className="font-mono-code tabular-nums ml-1 text-[var(--text-secondary)]">
                {unackedCount}
              </span>
            </button>
          </div>
        </div>
      )}

      <div className="min-h-0 flex-1 divide-y divide-[var(--border-subtle)] overflow-y-auto overscroll-contain">
          {currentWorkspaceId && <WorkspaceRecovery key={currentWorkspaceId} workspaceId={currentWorkspaceId}
            onNavigate={() => closePopover('dismiss')} />}
        {visibleAlerts.length === 0 ? (
          <div className="px-4 py-8 text-center text-xs text-[var(--text-muted)]">
            {filterMode === 'unread' && globalAlerts.length > 0
              ? t('alerts.filterEmptyUnread')
              : t('alerts.empty')}
          </div>
        ) : (
          visibleAlerts.map((alert, index) => {
            const prEntries = prEntriesByAlert[index]!;
            const severityLabel = t(SEVERITY_LABEL_KEYS[alert.severity] ?? 'alerts.severity.info');
            const workspaceName =
              currentWorkspaceId && alert.workspaceId !== currentWorkspaceId
                ? workspaces.find((w) => w.id === alert.workspaceId)?.name
                : undefined;
            const showOpenPatrols =
              !alert.paneId && !alert.taskId && alert.kind.startsWith('patrol_');
            return (
              <div
                key={alert.id}
                data-testid={`alert-item-${alert.id}`}
                data-acknowledged={alert.acknowledged ? 'true' : 'false'}
                className={`space-y-1.5 px-3.5 py-3 ${alert.acknowledged ? 'bg-[var(--bg-app)]/50' : ''}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2">
                    <span
                      className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${SEVERITY_DOT_CLASSES[alert.severity]}`}
                      role="img"
                      title={severityLabel}
                      aria-label={severityLabel}
                    />
                    <div className="flex min-w-0 flex-wrap items-baseline gap-1.5">
                      {workspaceName && (
                        <span className="shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-muted)]">
                          {workspaceName}
                        </span>
                      )}
                      <span className="min-w-0 wrap-anywhere text-xs font-medium leading-snug text-[var(--text-primary)]">
                        {patrolAlertText(alert, t).title}
                      </span>
                    </div>
                  </div>
                  <span className="font-mono-code tabular-nums mt-0.5 shrink-0 text-[0.625rem] text-[var(--text-muted)]">
                    {formatRelativeTime(alert.createdAt, locale)}
                  </span>
                </div>
                <p className="pl-3.5 text-xs leading-relaxed wrap-anywhere text-[var(--text-secondary)]">
                  {patrolAlertText(alert, t).message}
                </p>
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 pl-3.5 pt-0.5">
                  {prEntries.length > 0 && (
                    <ExternalPrReviewActions
                      entries={prEntries}
                      workspaceId={alert.workspaceId}
                      observedAt={alert.createdAt}
                      tasks={alert.workspaceId === currentWorkspaceId ? tasks : foreignTasks[alert.workspaceId]}
                      onOpen={() => closePopover('navigate')}
                    />
                  )}
                  {alert.paneId && (
                    <button
                      type="button"
                      data-testid={`alert-open-pane-${alert.id}`}
                      onClick={() => {
                        closeReasonRef.current = 'navigate';
                        void handleNotificationTarget({
                          workspaceId: alert.workspaceId,
                          paneId: alert.paneId,
                          view: 'panes',
                        });
                        setOpen(false);
                      }}
                      className="focus-ring inline-flex items-center gap-1 rounded-xs text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] hover:underline"
                    >
                      <ExternalLink className="h-3 w-3" />
                      <span>{t('alerts.openPane')}</span>
                    </button>
                  )}
                  {alert.taskId && (
                    <button
                      type="button"
                      data-testid={`alert-open-task-${alert.id}`}
                      onClick={() => {
                        closeReasonRef.current = 'navigate';
                        void handleNotificationTarget({
                          workspaceId: alert.workspaceId,
                          taskId: alert.taskId,
                          view: 'board',
                        });
                        setOpen(false);
                      }}
                      className="focus-ring inline-flex items-center gap-1 rounded-xs text-[0.6875rem] font-medium text-[var(--accent-fg)] transition hover:underline"
                    >
                      <ExternalLink className="h-3 w-3" />
                      <span>{t('alerts.openTask')}</span>
                    </button>
                  )}
                  {showOpenPatrols && (
                    <button
                      type="button"
                      data-testid={`alert-open-patrols-${alert.id}`}
                      onClick={() => {
                        closeReasonRef.current = 'navigate';
                        void handleNotificationTarget({
                          workspaceId: alert.workspaceId,
                          view: 'patrols',
                        });
                        setOpen(false);
                      }}
                      className="focus-ring inline-flex items-center gap-1 rounded-xs text-[0.6875rem] font-medium text-[var(--accent-fg)] transition hover:underline"
                    >
                      <Radar className="h-3 w-3" />
                      <span>{t('alerts.openPatrols')}</span>
                    </button>
                  )}
                  {alert.acknowledged ? (
                    <span className="ml-auto inline-flex items-center gap-1 text-[0.6875rem] text-[var(--text-secondary)]">
                      <Check className="size-3" aria-hidden />{t('alerts.acknowledged')}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void ackAlert(alert.id, alert.workspaceId)}
                      className="focus-ring ml-auto inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] px-2 py-0.5 text-[0.6875rem] text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                    >
                      <Check className="h-3 w-3" />
                      <span>{t('alerts.ack')}</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
        {earlier && <button type="button" className="focus-ring w-full py-2 text-xs text-[var(--accent-fg)]" disabled={loadingEarlier}
          onClick={() => void loadEarlier()}>{t('alerts.loadEarlier', { name: earlier.name })}</button>}
      </div>
    </div>
  );
}
