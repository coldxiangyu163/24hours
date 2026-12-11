import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  BellIcon,
  CheckAllIcon,
  CheckIcon,
  ExternalLinkIcon,
  PatrolIcon,
} from '../ui/icons';
import type { AlertSeverity, Task } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n, type TranslationKey } from '../../i18n';
import {
  getGlobalAlerts,
  getGlobalUnackedAlertCount,
  useAppStore,
} from '../../store/appStore';
import { parseExternalPrEntries } from '../../utils/externalPr';
import { ALERT_SEVERITY_TONE, formatRelativeTime } from '../../utils/format';
import { ExternalPrReviewActions } from '../common/ExternalPrReviewActions';
import { BLOCKING_MODAL_SELECTOR } from '../common/overlayStack';
import { Badge, StatusDot } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { Popover } from '../ui/popover';
import { SegmentedControl } from '../ui/segmented-control';

type AlertFilterMode = 'all' | 'unread';

function isElementFocusableVisible(el: HTMLElement | null): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if ('disabled' in el && Boolean((el as HTMLButtonElement).disabled)) return false;
  if (el.closest('[inert], [hidden], [aria-hidden="true"]')) return false;
  if (el.checkVisibility?.({ visibilityProperty: true }) === false) return false;
  return true;
}

/**
 * 告警弹层贴着哪个键、关上后焦点回到哪里：打开它的那个键还看得见就用它；
 * 宽屏是侧栏的铃铛；窄屏从手机侧栏里打开时侧栏已经收起，改用顶栏的菜单键。
 */
function resolveAlertsAnchor(opener: Element | null): HTMLElement | null {
  const isDesktop =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 48rem)').matches
      : true;
  if (
    !isDesktop &&
    opener instanceof HTMLElement &&
    opener.matches('[data-testid="topbar-mobile-alerts"]') &&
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

// 告警里的跳转是链接样式的操作：强调色文字，悬停加下划线
const ALERT_LINK_CLASS =
  'focus-ring inline-flex cursor-pointer items-center gap-1 rounded-sm text-12 font-medium text-[var(--accent-fg)] hover:underline';

const SEVERITY_LABEL_KEYS: Record<AlertSeverity, TranslationKey> = {
  info: 'alerts.severity.info',
  warning: 'alerts.severity.warning',
  error: 'alerts.severity.error',
  critical: 'alerts.severity.critical',
};

/**
 * 告警弹层：由 store 打开，触发键有两个（侧栏铃铛、手机顶栏的铃铛），所以弹层不自带触发键，
 * 打开时按当时看得见的键定锚点（见 resolveAlertsAnchor），受控开关。
 * 点「跳转」时直接经 store 关上，弹层不挪焦点，焦点留给跳转的目标。
 */
export function AlertsPopover() {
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
  const anchorRef = useRef<HTMLElement | null>(null);
  const filterRef = useRef<HTMLButtonElement>(null);
  // 锚点在打开后的布局阶段才定：从手机侧栏打开时，侧栏要先收起，才知道该贴着哪个键
  const [anchored, setAnchored] = useState(false);

  useLayoutEffect(() => {
    if (!open) {
      anchorRef.current = null;
      setAnchored(false);
      return;
    }
    anchorRef.current = resolveAlertsAnchor(document.activeElement);
    setAnchored(anchorRef.current !== null);
    setFilterMode('all');
  }, [open]);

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

  const jumpTo = (target: Parameters<typeof handleNotificationTarget>[0]) => {
    void handleNotificationTarget(target);
    setOpen(false);
  };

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
    <Popover
      anchorRef={anchorRef}
      open={open && anchored}
      onOpenChange={setOpen}
      testId="alerts-popover"
      aria-label={t('alerts.ariaLabel')}
      header={
        <span className="flex min-w-0 items-center gap-2">
          <BellIcon aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-muted)]" />
          <span className="truncate">{t('alerts.title')}</span>
          <Badge className="tabular-nums">{t('alerts.unreadCount', { count: unackedCount })}</Badge>
        </span>
      }
      padding="none"
      minWidth={320}
      maxWidth={384}
      maxHeight={560}
    >
      {globalAlerts.length > 0 && (
        // 筛选行吸顶，列表在它下面滚动
        <div className="sticky top-0 z-[1] flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
          <SegmentedControl
            ref={filterRef}
            aria-label={t('alerts.filterAria')}
            value={filterMode}
            onChange={setFilterMode}
            options={[
              { value: 'all', label: t('alerts.filterAll'), count: globalAlerts.length },
              { value: 'unread', label: t('alerts.filterUnread'), count: unackedCount },
            ]}
          />
          {unackedCount > 0 && (
            <Button
              variant="secondary"
              size="sm"
              data-testid="alerts-ack-all"
              onClick={() => {
                // 全部已读后这个键会消失：焦点先挪到筛选上
                filterRef.current?.focus({ preventScroll: true });
                void ackAllAlerts();
              }}
            >
              <CheckAllIcon />
              <span>{t('alerts.ackAll')}</span>
            </Button>
          )}
        </div>
      )}

      <div className="divide-y divide-[var(--border-subtle)]">
        {visibleAlerts.length === 0 ? (
          <EmptyState
            kind={filterMode === 'unread' && globalAlerts.length > 0 ? 'no-results' : 'empty'}
            icon={<BellIcon />}
            className="px-4"
            title={
              filterMode === 'unread' && globalAlerts.length > 0
                ? t('alerts.filterEmptyUnread')
                : t('alerts.empty')
            }
          />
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
                // 状态点一列，标题、正文、操作一列：正文和操作与标题左对齐，不靠缩进凑
                className={`grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1.5 px-3 py-3 ${alert.acknowledged ? 'opacity-55' : ''}`}
              >
                <StatusDot
                  tone={ALERT_SEVERITY_TONE[alert.severity] ?? 'info'}
                  label={severityLabel}
                  className="mt-[0.4375rem]"
                />
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    {workspaceName && <Badge>{workspaceName}</Badge>}
                    <span className="min-w-0 wrap-anywhere text-13 font-medium text-[var(--text-primary)]">
                      {alert.title}
                    </span>
                  </div>
                  <span className="tabular-nums mt-0.5 shrink-0 text-12 text-[var(--text-muted)]">
                    {formatRelativeTime(alert.createdAt, locale)}
                  </span>
                </div>
                <p className="col-start-2 text-12 wrap-anywhere text-[var(--text-secondary)]">
                  {alert.message}
                </p>
                <div className="col-start-2 flex flex-wrap items-center gap-x-2 gap-y-1 pt-0.5">
                  {prEntries.length > 0 && (
                    <ExternalPrReviewActions
                      entries={prEntries}
                      workspaceId={alert.workspaceId}
                      observedAt={alert.createdAt}
                      tasks={alert.workspaceId === currentWorkspaceId ? tasks : foreignTasks[alert.workspaceId]}
                      onOpen={() => setOpen(false)}
                    />
                  )}
                  {alert.paneId && (
                    <button
                      type="button"
                      data-testid={`alert-open-pane-${alert.id}`}
                      onClick={() =>
                        jumpTo({
                          workspaceId: alert.workspaceId,
                          paneId: alert.paneId,
                          view: 'panes',
                        })
                      }
                      className={ALERT_LINK_CLASS}
                    >
                      <ExternalLinkIcon aria-hidden="true" className="size-3" />
                      <span>{t('alerts.openPane')}</span>
                    </button>
                  )}
                  {alert.taskId && (
                    <button
                      type="button"
                      data-testid={`alert-open-task-${alert.id}`}
                      onClick={() =>
                        jumpTo({
                          workspaceId: alert.workspaceId,
                          taskId: alert.taskId,
                          view: 'board',
                        })
                      }
                      className={ALERT_LINK_CLASS}
                    >
                      <ExternalLinkIcon aria-hidden="true" className="size-3" />
                      <span>{t('alerts.openTask')}</span>
                    </button>
                  )}
                  {showOpenPatrols && (
                    <button
                      type="button"
                      data-testid={`alert-open-patrols-${alert.id}`}
                      onClick={() =>
                        jumpTo({
                          workspaceId: alert.workspaceId,
                          view: 'patrols',
                        })
                      }
                      className={ALERT_LINK_CLASS}
                    >
                      <PatrolIcon aria-hidden="true" className="size-3" />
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
                      <CheckIcon />
                      <span>{t('alerts.ack')}</span>
                    </Button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </Popover>
  );
}
