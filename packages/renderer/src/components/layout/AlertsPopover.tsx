import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { Bell, Check, CheckCheck, ExternalLink, Radar, X } from 'lucide-react';
import type { AlertSeverity } from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import {
  getGlobalAlerts,
  getGlobalUnackedAlertCount,
  useAppStore,
} from '../../store/appStore';
import { formatRelativeTime } from '../../utils/format';
import { BLOCKING_MODAL_SELECTOR, getFocusableElements, useOverlayLayer } from '../common/overlayStack';
import { Badge, StatusDot, type StatusDotTone } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { SegmentedControl } from '../ui/segmented-control';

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
      Boolean(alertsButton.closest(BLOCKING_MODAL_SELECTOR)) ||
      !alertsButton.closest('aside')?.classList.contains('hidden'));
  if (alertsButtonVisible) {
    return alertsButton;
  }
  if (isElementFocusableVisible(mobileNavToggle)) {
    return mobileNavToggle;
  }
  return isElementFocusableVisible(alertsButton) ? alertsButton : null;
}

// 告警级别对应的状态色；info 没有状态色，用中性圆点
const SEVERITY_TONE: Record<AlertSeverity, StatusDotTone> = {
  info: 'neutral',
  warning: 'warn',
  error: 'danger',
  critical: 'danger',
};

// 告警里的跳转是链接样式的操作：强调色文字，悬停加下划线
const ALERT_LINK_CLASS =
  'focus-ring inline-flex cursor-pointer items-center gap-1 rounded-sm text-12 font-medium text-[var(--accent-fg)] hover:underline';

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
  const globalAlerts = useMemo(() => {
    const raw = getGlobalAlerts(alerts, currentWorkspaceId, workspaceSummaries);
    // Surface unread alerts ahead of acknowledged ones while preserving newest-first order within each group.
    const unread = raw.filter((a) => !a.acknowledged);
    const acked = raw.filter((a) => a.acknowledged);
    return [...unread, ...acked];
  }, [alerts, currentWorkspaceId, workspaceSummaries]);

  const unackedCount = getGlobalUnackedAlertCount(alerts, currentWorkspaceId, workspaceSummaries);
  const visibleAlerts =
    filterMode === 'unread' ? globalAlerts.filter((a) => !a.acknowledged) : globalAlerts;

  return (
    <div
      id="alerts-popover-dialog"
      ref={popoverRef}
      data-testid="alerts-popover"
      role="dialog"
      aria-label={t('alerts.ariaLabel')}
      tabIndex={-1}
      className="fixed bottom-3 left-3 right-3 z-[var(--z-popover)] flex max-h-[75dvh] flex-col overflow-hidden rounded-lg bg-[var(--bg-surface)] shadow-[var(--shadow-pop)] forced-colors:border forced-colors:border-[CanvasText] md:left-[calc(var(--rail-width)+0.75rem)] md:right-auto md:w-96 md:max-w-[calc(100vw-var(--rail-width)-1.5rem)]"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-[var(--border-subtle)] px-3 py-2.5">
        <div className="flex max-w-full flex-wrap items-center gap-x-2 gap-y-1">
          <Bell aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-muted)]" />
          <h3 className="text-13 font-semibold text-[var(--text-primary)]">
            {t('alerts.title')}
          </h3>
          <Badge className="tabular-nums">{t('alerts.unreadCount', { count: unackedCount })}</Badge>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {unackedCount > 0 && (
            <Button
              variant="secondary"
              size="sm"
              data-testid="alerts-ack-all"
              onClick={() => {
                popoverRef.current
                  ?.querySelector<HTMLElement>('[data-testid="alerts-close-button"]')
                  ?.focus({ preventScroll: true });
                void ackAllAlerts();
              }}
            >
              <CheckCheck />
              <span>{t('alerts.ackAll')}</span>
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            iconOnly
            data-testid="alerts-close-button"
            onClick={() => closePopover('dismiss')}
            aria-label={t('alerts.closeAria')}
          >
            <X />
          </Button>
        </div>
      </div>

      {globalAlerts.length > 0 && (
        <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
          <SegmentedControl
            aria-label={t('alerts.filterAria')}
            value={filterMode}
            onChange={setFilterMode}
            options={[
              { value: 'all', label: t('alerts.filterAll'), count: globalAlerts.length },
              { value: 'unread', label: t('alerts.filterUnread'), count: unackedCount },
            ]}
          />
        </div>
      )}

      <div className="min-h-0 flex-1 divide-y divide-[var(--border-subtle)] overflow-y-auto overscroll-contain">
        {visibleAlerts.length === 0 ? (
          <EmptyState
            kind={filterMode === 'unread' && globalAlerts.length > 0 ? 'no-results' : 'empty'}
            icon={<Bell />}
            className="px-4"
            title={
              filterMode === 'unread' && globalAlerts.length > 0
                ? t('alerts.filterEmptyUnread')
                : t('alerts.empty')
            }
          />
        ) : (
          visibleAlerts.map((alert) => {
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
                className={`space-y-1.5 px-3 py-3 ${alert.acknowledged ? 'opacity-55' : ''}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2">
                    <StatusDot
                      tone={SEVERITY_TONE[alert.severity] ?? 'neutral'}
                      label={severityLabel}
                      className="mt-[0.4375rem]"
                    />
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      {workspaceName && <Badge>{workspaceName}</Badge>}
                      <span className="min-w-0 wrap-anywhere text-13 font-medium text-[var(--text-primary)]">
                        {alert.title}
                      </span>
                    </div>
                  </div>
                  <span className="tabular-nums mt-0.5 shrink-0 text-12 text-[var(--text-muted)]">
                    {formatRelativeTime(alert.createdAt, locale)}
                  </span>
                </div>
                <p className="pl-3.5 text-12 wrap-anywhere text-[var(--text-secondary)]">
                  {alert.message}
                </p>
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 pl-3.5 pt-0.5">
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
                      className={ALERT_LINK_CLASS}
                    >
                      <ExternalLink aria-hidden="true" className="size-3" />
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
                      className={ALERT_LINK_CLASS}
                    >
                      <ExternalLink aria-hidden="true" className="size-3" />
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
                      className={ALERT_LINK_CLASS}
                    >
                      <Radar aria-hidden="true" className="size-3" />
                      <span>{t('alerts.openPatrols')}</span>
                    </button>
                  )}
                  {!alert.acknowledged && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => void ackAlert(alert.id, alert.workspaceId)}
                      className="ml-auto"
                    >
                      <Check />
                      <span>{t('alerts.ack')}</span>
                    </Button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
