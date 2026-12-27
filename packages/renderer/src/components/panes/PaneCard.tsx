import { useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Folder,
  GitBranch,
  ListOrdered,
  Lock,
  Maximize2,
  Minimize2,
  Play,
  RotateCw,
  Search,
  Shield,
  Square,
  X,
  Zap,
} from 'lucide-react';
import { adapterSupportsReadOnlyMode, isPendingDelivery, type PaneConfig, type PaneRuntimeState, type PaneStatus } from '@24hours/shared';
import { wsClient, type PtySize } from '../../api/ws';
import { useI18n } from '../../i18n';
import {
  selectWorkspaceHandoffs,
  selectWorkspacePendingPaneAction,
  selectWorkspaceTasks,
  selectWorkspaceUnseenCompletedPaneIds,
  useAppStore,
} from '../../store/appStore';
import { getPaneStatusLabel, getRoleLabel, PANE_STATUS_META } from '../../utils/format';
import { BackToInbox } from '../common/BackToInbox';
import { CliBrandIcon } from '../common/CliBrandIcon';
import { PANE_HEADER_HEIGHT_REM, PANE_STATUS_DETAIL_HEIGHT_REM } from './splitLayout';
import { TerminalView } from './TerminalView';

function computeShieldUntilMs(
  draftProtectedUntil: string | undefined,
  lastHumanInputAt: string | undefined,
  draftWaitMs: number,
): number | null {
  if (draftProtectedUntil) {
    const parsed = Date.parse(draftProtectedUntil);
    if (!Number.isNaN(parsed)) return parsed;
  }
  if (lastHumanInputAt && draftWaitMs > 0) {
    const parsed = Date.parse(lastHumanInputAt);
    if (!Number.isNaN(parsed)) return parsed + draftWaitMs;
  }
  return null;
}

function DraftShieldBadge({
  paneId,
  deferred,
  draftProtectedUntil,
  lastHumanInputAt,
  draftWaitMs,
}: {
  paneId: string;
  deferred: boolean;
  draftProtectedUntil?: string;
  lastHumanInputAt?: string;
  draftWaitMs: number;
}) {
  const { t } = useI18n();
  const untilMs = deferred ? computeShieldUntilMs(draftProtectedUntil, lastHumanInputAt, draftWaitMs) : null;
  const [remainingSec, setRemainingSec] = useState<number>(() =>
    untilMs ? Math.max(0, Math.ceil((untilMs - Date.now()) / 1000)) : 0,
  );

  useEffect(() => {
    if (!deferred || !untilMs) {
      setRemainingSec(0);
      return;
    }

    const sync = () => {
      const rem = Math.max(0, Math.ceil((untilMs - Date.now()) / 1000));
      setRemainingSec(rem);
      return rem;
    };

    if (sync() <= 0) return;

    const timer = window.setInterval(() => {
      if (sync() <= 0) {
        window.clearInterval(timer);
      }
    }, 1000);

    return () => window.clearInterval(timer);
  }, [deferred, untilMs]);

  if (!deferred) return null;

  return (
    <span
      data-testid={`pane-shield-${paneId}`}
      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-amber-500/30 bg-amber-500/12 px-1.5 py-0.5 text-[0.625rem] font-medium text-amber-700 dark:text-amber-300"
      title={t('panes.card.draftShieldTitle')}
      aria-label={
        remainingSec > 0
          ? t('panes.card.draftShieldAria', { seconds: remainingSec })
          : t('panes.card.draftShieldDeferredAria')
      }
    >
      <Shield className="h-2.5 w-2.5 shrink-0" />
      <span className="font-mono-code tabular-nums">
        {remainingSec > 0 ? `${remainingSec}s` : t('panes.card.draftShieldDeferredBadge')}
      </span>
    </span>
  );
}

function getPathBasename(rawPath?: string | null): string {
  if (!rawPath) return '';
  const cleaned = rawPath.replace(/[\\/]+$/, '');
  if (!cleaned) return rawPath;
  const segments = cleaned.split(/[\\/]/);
  return segments[segments.length - 1] || cleaned;
}

const PANE_ACTION_CLASS =
  'focus-ring inline-flex shrink-0 cursor-pointer items-center justify-center rounded p-0.5 text-[var(--text-muted)] transition disabled:cursor-wait disabled:opacity-50 @[9rem]:p-1';

const DETAIL_QUICK_KEYS = [
  { id: 'enter', label: 'Enter', sequence: '\r', titleKey: 'panes.card.sendEnterTitle' },
  { id: 'esc', label: 'Esc', sequence: '\x1b', titleKey: 'panes.card.sendEscTitle' },
  { id: 'ctrlc', label: 'Ctrl+C', sequence: '\x03', titleKey: 'panes.card.sendCtrlCTitle' },
] as const;

export function hasPaneStatusDetail(runtime?: PaneRuntimeState): boolean {
  return runtime?.status === 'waiting_input' || runtime?.status === 'blocked';
}

export interface PaneCardProps {
  config: PaneConfig;
  workspaceId?: string;
  runtime?: PaneRuntimeState;
  workspaceRepoPath?: string;
  draftWaitMs: number;
  isFocused: boolean;
  isMaximized: boolean;
  showFocusAccent?: boolean;
  flush?: boolean;
  canZoom?: boolean;
  isCompareCompanion?: boolean;
  onCloseCompare?: () => void;
  isPaneVisible?: boolean;
  layoutKey?: string;
  committedResizeSeq?: number;
  isLayoutDragging?: boolean;
  onFocus: () => void;
}

export function PaneCard({
  config,
  workspaceId: propWorkspaceId,
  runtime,
  workspaceRepoPath,
  draftWaitMs,
  isFocused,
  isMaximized,
  showFocusAccent = false,
  flush = false,
  canZoom = true,
  isCompareCompanion = false,
  onCloseCompare,
  isPaneVisible = true,
  layoutKey,
  committedResizeSeq = 0,
  isLayoutDragging = false,
  onFocus,
}: PaneCardProps) {
  const { locale, t } = useI18n();
  const resolvedWorkspaceId = propWorkspaceId || config.workspaceId;
  const paneAction = useAppStore((s) => s.paneAction);
  const pendingAction = useAppStore((s) =>
    selectWorkspacePendingPaneAction(s, config.id, resolvedWorkspaceId),
  );
  const toggleMaximizePane = useAppStore((s) => s.toggleMaximizePane);
  const setSelectedTaskId = useAppStore((s) => s.setSelectedTaskId);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const activeTaskId = runtime?.activeTaskId;
  const activeTask = useAppStore((s) =>
    activeTaskId
      ? selectWorkspaceTasks(s, resolvedWorkspaceId).find((t) => t.id === activeTaskId)
      : undefined,
  );
  const hasUnseenDone = useAppStore((s) =>
    selectWorkspaceUnseenCompletedPaneIds(s, resolvedWorkspaceId).includes(config.id),
  );
  const queuedCount = useAppStore(s => runtime?.pendingHandoffCount ??
    selectWorkspaceHandoffs(s, resolvedWorkspaceId).reduce((count, handoff) =>
      count + Number(handoff.toPaneId === config.id && !handoff.writePending && isPendingDelivery(handoff)), 0));
  const openQueue = () => useAppStore.getState().setPaneQueueTarget({ workspaceId: resolvedWorkspaceId, paneId: config.id });
  const deferredByDraftShield = useAppStore((s) =>
    selectWorkspaceHandoffs(s, resolvedWorkspaceId).some(
      (h) => h.toPaneId === config.id && h.deliveryStatus === 'waiting_draft_shield',
    ),
  );

  const [searchRequestSeq, setSearchRequestSeq] = useState(0);
  const [fitClaimRequestSeq, setFitClaimRequestSeq] = useState(0);
  const [fitMismatchSize, setFitMismatchSize] = useState<PtySize | null>(null);
  const [detailExpanded, setDetailExpanded] = useState(false);
  const cardRef = useRef<HTMLElement>(null);
  const [hasTerminalOutput, setHasTerminalOutput] = useState<boolean>(
    () => wsClient.getCachedPaneChars(config.id) > 0,
  );

  useEffect(() => {
    setHasTerminalOutput(wsClient.getCachedPaneChars(config.id) > 0);
    setFitMismatchSize(null);
  }, [config.id]);

  const status: PaneStatus = runtime?.status ?? 'exited';
  const statusMeta = PANE_STATUS_META[status] ?? PANE_STATUS_META.exited;
  const statusLabel = getPaneStatusLabel(status, locale);
  const pendingLabel = pendingAction ? t(`panes.card.pending.${pendingAction}`) : undefined;
  const roleLabel = getRoleLabel(config.role, locale);
  const isRunning = status !== 'exited';
  const isReadOnly = config.permissionScope === 'read-only';
  const readOnlySupported = adapterSupportsReadOnlyMode(config.adapterId);
  const canShowLock = readOnlySupported && !(isRunning && runtime?.needsRestart);
  const isAutoApprove = !isReadOnly && config.autoApprove === true;
  const showDistinctRoleLabel =
    config.name.trim().toLowerCase() !== roleLabel.trim().toLowerCase();

  const effectiveDir = runtime?.worktreePath || config.cwd || workspaceRepoPath || '';
  const dirBasename = getPathBasename(effectiveDir);
  const isWorktree = Boolean(runtime?.worktreePath);
  const statusDetail = runtime?.statusDetail?.trim() || '';

  // Exception-only sub-strip: surface inline ONLY for waiting_input or blocked
  const showStatusDetailStrip = hasPaneStatusDetail(runtime);
  const displayStatusDetail =
    statusDetail ||
    (status === 'blocked' ? t('panes.card.blockedFallback') : t('panes.card.waitingInputFallback'));

  useEffect(() => {
    if (!showStatusDetailStrip) {
      setDetailExpanded(false);
    }
  }, [showStatusDetailStrip, config.id]);

  const focusTerminalInput = () => {
    onFocus();
    const root = cardRef.current;
    if (!root) return;
    const xtermInput = root.querySelector<HTMLTextAreaElement>('textarea.xterm-helper-textarea');
    if (xtermInput) {
      if (document.activeElement !== xtermInput) {
        xtermInput.focus({ preventScroll: true });
      }
      return;
    }
    const hostEl = root.querySelector<HTMLElement>(`[data-testid="terminal-pane-${config.id}"]`);
    hostEl?.focus({ preventScroll: true });
  };

  const headerTooltip = runtime
    ? statusDetail
      ? t('panes.card.headerTooltipWithDetail', {
          status: statusLabel,
          source: runtime.statusSource,
          detail: statusDetail,
        })
      : t('panes.card.headerTooltip', {
          status: statusLabel,
          source: runtime.statusSource,
        })
    : t('panes.card.stopped');

  const activeTaskLabel = activeTask
    ? `${activeTask.seq !== undefined ? `#${activeTask.seq} ` : ''}${activeTask.title}`
    : '';
  const activeTaskChipLabel = activeTask
    ? activeTaskLabel
    : activeTaskId
      ? `#${activeTaskId.slice(0, 6)}`
      : '';
  const activeTaskBranch = activeTask?.branchName?.trim() || (isWorktree ? dirBasename : '');
  const activeTaskTooltip = activeTask
    ? activeTaskBranch
      ? t('panes.card.activeTaskWithBranchTitle', {
          task: activeTaskLabel,
          branch: activeTaskBranch,
        })
      : t('panes.card.activeTaskTitle', { task: activeTaskLabel })
    : activeTaskId
      ? t('panes.card.activeTaskFallbackTitle', { id: activeTaskId })
      : '';

  const headerActionsReveal =
    'flex shrink-0 items-center transition-opacity duration-150 motion-reduce:transition-none @[9rem]:gap-0.5 opacity-0 @max-[16rem]:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100';
  const headerMutedDeemphasis = !isFocused && showFocusAccent;
  const showUnfocusedVeil = !flush && showFocusAccent && !isFocused && !isMaximized;

  const stripTintClass =
    status === 'blocked'
      ? 'border-l-rose-500 bg-rose-500/10 text-rose-700 dark:text-rose-300'
      : 'border-l-amber-500 bg-amber-500/10 text-amber-700 dark:text-amber-300';

  return (
    <section
      ref={cardRef}
      data-testid={`pane-card-${config.id}`}
      data-pane-role={config.role}
      data-pane-status={status}
      data-pane-focused={isFocused && showFocusAccent ? 'true' : 'false'}
      onMouseDown={() => {
        if (!isFocused) onFocus();
      }}
      className={`@container group flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-terminal)] transition-colors ${
        flush
          ? 'rounded-none border-0'
          : isFocused && showFocusAccent
            ? 'rounded-lg border border-[var(--accent-fg)]/60 forced-colors:border-[Highlight] forced-colors:outline forced-colors:outline-2 forced-colors:-outline-offset-2 forced-colors:outline-[Highlight]'
            : 'rounded-lg border border-[var(--border-subtle)]/65 forced-colors:border-[CanvasText]'
      }`}
    >
      {/* Pane header */}
      <div
        data-testid={`pane-header-${config.id}`}
        title={headerTooltip}
        className={`flex shrink-0 items-center border-b bg-[var(--bg-terminal)] px-0.5 @[9rem]:gap-x-2 @[9rem]:py-0.5 forced-colors:border-b-[CanvasText] ${
          flush
            ? 'border-[var(--border-subtle)]/65 @[9rem]:px-3'
            : isFocused && showFocusAccent
              ? 'border-[var(--border-subtle)]/55 shadow-[inset_0_2px_0_0_var(--accent-fg)] @[9rem]:px-2'
              : 'border-[var(--border-subtle)]/55 @[9rem]:px-2'
        }`}
        style={{ height: `${PANE_HEADER_HEIGHT_REM}rem` }}
      >
        {isFocused && <BackToInbox workspaceId={resolvedWorkspaceId} itemId={config.id} />}
        {/* Left: Status dot + Name + Quiet adapter/model + Optional Lock + Wide-only dir */}
        <div className="flex min-w-[min(4.5rem,42%)] flex-1 items-center gap-1 overflow-hidden @[9rem]:gap-1.5">
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusMeta.dotClass}`}
            aria-hidden="true"
          />

          <span
            data-testid={`pane-name-${config.id}`}
            title={t('panes.card.nameWithRoleTitle', { name: config.name, role: roleLabel })}
            className={`min-w-0 max-w-35 truncate text-xs ${
              headerMutedDeemphasis
                ? 'font-medium text-[var(--text-secondary)]'
                : isFocused && showFocusAccent
                  ? 'font-semibold text-[var(--text-primary)]'
                  : 'font-medium text-[var(--text-primary)]'
            }`}
          >
            {config.name}
          </span>

          {hasUnseenDone && (
            <span
              data-testid={`pane-unseen-done-${config.id}`}
              title={t('panes.card.unseenDoneTitle')}
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-1.5 py-px text-[0.625rem] font-medium text-emerald-700 dark:text-emerald-300"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
              <span>{t('panes.card.unseenDoneBadge')}</span>
            </span>
          )}

          <span
            title={config.model ? `${config.adapterId}/${config.model}` : config.adapterId}
            className="font-mono-code hidden min-w-0 items-center gap-1 truncate text-[0.6875rem] text-[var(--text-muted)] @[23.75rem]:inline-flex"
          >
            <CliBrandIcon id={config.adapterId} size="xs" />
            <span className="truncate">
              {config.adapterId}
              {config.model ? `/${config.model}` : ''}
            </span>
          </span>

          {isReadOnly && !readOnlySupported && (
            <span data-testid="pane-ro-unsupported" className="inline-flex shrink-0 items-center gap-1 text-[0.65625rem] text-amber-800 dark:text-amber-300"
              title={t('panes.card.readOnlyUnavailable')} aria-label={t('panes.card.readOnlyUnavailable')}>
              <AlertTriangle className="size-3" aria-hidden="true" />
              <span className="hidden @[28rem]:inline">{t('panes.card.readOnlyUnconfirmed')}</span>
            </span>
          )}
          {isReadOnly && canShowLock && (
            <span
              data-testid="pane-ro-badge"
              className="inline-flex shrink-0 items-center text-[var(--text-muted)]"
              title={t('panes.card.readOnlyTitle')}
              aria-label={t('panes.card.readOnlyAria')}
            >
              <Lock className="h-3 w-3" />
            </span>
          )}

          {isAutoApprove && (
            <span
              data-testid={`pane-auto-approve-badge-${config.id}`}
              className="inline-flex shrink-0 items-center gap-0.5 rounded border border-amber-500/35 bg-amber-500/12 px-1 py-px text-[0.625rem] font-medium text-amber-700 dark:text-amber-300"
              title={t('panes.card.autoApproveTitle')}
              aria-label={t('panes.card.autoApproveAria')}
            >
              <Zap className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              <span className="hidden @[18rem]:inline">{t('panes.card.autoApproveBadge')}</span>
            </span>
          )}

          {!activeTaskId && dirBasename && (
            <span
              data-testid={`pane-dir-${config.id}`}
              data-worktree={isWorktree ? 'true' : 'false'}
              title={
                isWorktree
                  ? t('panes.card.worktreeTitle', { path: effectiveDir })
                  : t('panes.card.directoryTitle', { path: effectiveDir })
              }
              className="font-mono-code hidden min-w-0 max-w-[150px] shrink items-center gap-1 overflow-hidden text-[0.6875rem] text-[var(--text-muted)] @[31.25rem]:inline-flex"
            >
              {isWorktree ? (
                <GitBranch className="h-3 w-3 shrink-0 text-[var(--accent-fg)]" />
              ) : (
                <Folder className="h-3 w-3 shrink-0" />
              )}
              <span className="truncate">{dirBasename}</span>
            </span>
          )}
        </div>

        {queuedCount > 0 && (
          <button type="button" id={`pane-queue-open-${config.id}`} data-testid={`pane-queue-open-${config.id}`}
            className="focus-ring inline-flex min-h-6 shrink-0 items-center gap-1 rounded px-1 text-[0.6875rem] font-medium tabular-nums text-[var(--accent-fg)] hover:bg-[var(--accent-soft)]"
            aria-haspopup="dialog" aria-label={t('queue.open', { name: config.name, count: queuedCount })}
            title={t('queue.open', { name: config.name, count: queuedCount })}
            onClick={event => { event.stopPropagation(); openQueue(); }}>
            <ListOrdered className="size-3.5" aria-hidden />{queuedCount}
          </button>
        )}
        <span
          role="status"
          className={`shrink-0 whitespace-nowrap text-right text-[0.6875rem] font-medium @max-[14rem]:sr-only ${
            status === 'exited' ? 'text-[var(--text-faint)]' : statusMeta.textClass
          }`}
          title={pendingLabel ?? headerTooltip}
        >
          {pendingLabel ?? statusLabel}
        </span>

        <div
          data-testid={`pane-actions-scroll-${config.id}`}
          className="min-w-0 max-w-[min(58%,max(3rem,45%))] overflow-x-auto [direction:rtl] @[12rem]:max-w-[calc(100%_-_5.5rem)]"
        >
          {/* Start at Search and pane view controls when the action row can scroll. */}
          <div className="flex w-max items-center [direction:ltr] @[9rem]:gap-x-0.5">
            <div className="flex shrink-0 items-center gap-x-1.5">
              <div className="flex shrink-0 items-center gap-x-1.5 empty:hidden">
                {activeTaskId && (
                  <button
                    type="button"
                    data-testid={`pane-active-task-${config.id}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedTaskId(activeTaskId);
                      setActiveView('board');
                    }}
                    title={activeTaskTooltip}
                    className="inline-flex max-w-[14rem] shrink-0 items-center whitespace-nowrap rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.6875rem] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <span className="truncate font-mono-code tabular-nums">
                      {activeTaskChipLabel}
                    </span>
                  </button>
                )}

                <DraftShieldBadge
                  paneId={config.id}
                  deferred={deferredByDraftShield}
                  draftProtectedUntil={runtime?.draftProtectedUntil}
                  lastHumanInputAt={runtime?.lastHumanInputAt}
                  draftWaitMs={draftWaitMs}
                />

                {runtime?.stalled && (
                  <span
                    className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-rose-500/30 bg-rose-500/12 px-1.5 py-0.5 text-[0.625rem] font-medium text-rose-600 dark:text-rose-300"
                    title={t('panes.card.stalledTitle')}
                  >
                    <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
                    <span>{t('panes.card.stalled')}</span>
                  </span>
                )}

                {isRunning && runtime?.needsRestart && (
                  <button
                    type="button"
                    data-testid={`pane-needs-restart-${config.id}`}
                    disabled={Boolean(pendingAction)}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      void paneAction(config.id, 'restart');
                    }}
                    title={
                      status === 'working'
                        ? t('panes.card.needsRestartWorkingTitle')
                        : t('panes.card.needsRestartTitle')
                    }
                    aria-label={
                      status === 'working'
                        ? t('panes.card.needsRestartWorkingTitle')
                        : t('panes.card.needsRestartTitle')
                    }
                    className="focus-ring inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded border border-amber-500/35 bg-amber-500/12 px-1.5 py-0.5 text-[0.625rem] font-medium leading-tight text-amber-700 transition hover:bg-amber-500/20 disabled:cursor-wait disabled:opacity-50 dark:text-amber-300"
                  >
                    <RotateCw
                      className={`h-2.5 w-2.5 shrink-0 ${pendingAction === 'restart' ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                    <span className="hidden @[22rem]:inline">
                      {pendingAction === 'restart'
                        ? t('panes.card.pending.restart')
                        : t('panes.card.needsRestartBadge')}
                    </span>
                    <span className="@[22rem]:hidden">
                      {pendingAction === 'restart'
                        ? t('panes.card.pending.restart')
                        : t('panes.card.needsRestartBadgeShort')}
                    </span>
                  </button>
                )}

                {isRunning && fitMismatchSize && (
                  <button
                    type="button"
                    data-testid={`pane-fit-${config.id}`}
                    title={t('panes.card.fitSizeTitle', {
                      cols: fitMismatchSize.cols,
                      rows: fitMismatchSize.rows,
                    })}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      focusTerminalInput();
                      setFitClaimRequestSeq((n) => n + 1);
                    }}
                    className="focus-ring font-mono-code tabular-nums inline-flex shrink-0 cursor-pointer items-center whitespace-nowrap rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 text-[0.625rem] font-medium leading-tight text-[var(--accent-fg)] transition hover:brightness-110"
                  >
                    {t('panes.card.fitSize', {
                      cols: fitMismatchSize.cols,
                      rows: fitMismatchSize.rows,
                    })}
                  </button>
                )}
              </div>

              <div data-testid={`pane-header-actions-${config.id}`} className={headerActionsReveal}>
                {!isRunning ? (
                  <button
                    type="button"
                    data-testid={`pane-start-${config.id}`}
                    disabled={Boolean(pendingAction)}
                    onClick={(e) => {
                      e.stopPropagation();
                      void paneAction(config.id, 'start');
                    }}
                    className={`${PANE_ACTION_CLASS} hover:bg-[var(--accent-soft)] hover:text-[var(--accent-fg)]`}
                    title={t('panes.card.startTitle')}
                  >
                    <Play className="h-3 w-3" />
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      data-testid={`pane-interrupt-${config.id}`}
                      disabled={Boolean(pendingAction)}
                      onClick={(e) => {
                        e.stopPropagation();
                        void paneAction(config.id, 'interrupt');
                      }}
                      className={`${PANE_ACTION_CLASS} hover:bg-amber-500/15 hover:text-amber-600 dark:hover:text-amber-400`}
                      title={t('panes.card.interruptTitle')}
                    >
                      <Zap className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      data-testid={`pane-stop-${config.id}`}
                      disabled={Boolean(pendingAction)}
                      onClick={(e) => {
                        e.stopPropagation();
                        void paneAction(config.id, 'stop');
                      }}
                      className={`${PANE_ACTION_CLASS} hover:bg-rose-500/15 hover:text-rose-500`}
                      title={t('panes.card.stopTitle')}
                    >
                      <Square className="h-3 w-3" />
                    </button>
                  </>
                )}

                <button
                  type="button"
                  data-testid={`pane-restart-${config.id}`}
                  disabled={Boolean(pendingAction)}
                  onClick={(e) => {
                    e.stopPropagation();
                    void paneAction(config.id, 'restart');
                  }}
                  className={`${PANE_ACTION_CLASS} hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]`}
                  title={t('panes.card.restartTitle')}
                >
                  <RotateCw className="h-3 w-3" />
                </button>

                <button
                  type="button"
                  data-testid={`pane-search-${config.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!isFocused) onFocus();
                    setSearchRequestSeq((n) => n + 1);
                  }}
                  className={`${PANE_ACTION_CLASS} hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]`}
                  title={t('panes.card.searchTitle')}
                >
                  <Search className="h-3 w-3" />
                </button>

                {isCompareCompanion && onCloseCompare ? (
                  <button
                    type="button"
                    data-testid={`pane-close-compare-${config.id}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseCompare();
                    }}
                    className={`${PANE_ACTION_CLASS} hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]`}
                    title={t('topbar.compareExitTitle')}
                  >
                    <X className="h-3 w-3" />
                  </button>
                ) : (
                  canZoom && (
                    <button
                      type="button"
                      data-testid={`pane-maximize-${config.id}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleMaximizePane(config.id);
                      }}
                      className={`${PANE_ACTION_CLASS} hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]`}
                      title={
                        isMaximized ? t('panes.card.restoreTitle') : t('panes.card.maximizeTitle')
                      }
                    >
                      {isMaximized ? (
                        <Minimize2 className="h-3 w-3" />
                      ) : (
                        <Maximize2 className="h-3 w-3" />
                      )}
                    </button>
                  )
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Exception-only status detail + Terminal Body */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {showStatusDetailStrip && detailExpanded && (
          <div
            data-testid={`pane-status-detail-spacer-${config.id}`}
            aria-hidden="true"
            style={{ height: `${PANE_STATUS_DETAIL_HEIGHT_REM}rem` }}
            className="shrink-0"
          />
        )}
        {showStatusDetailStrip && (
          <div
            data-testid={`pane-status-detail-${config.id}`}
            data-expanded={detailExpanded ? 'true' : 'false'}
            style={
              detailExpanded
                ? undefined
                : ({
                    '--pane-status-detail-h': `${PANE_STATUS_DETAIL_HEIGHT_REM}rem`,
                  } as CSSProperties)
            }
            onClick={() => setDetailExpanded((prev) => !prev)}
            className={
              detailExpanded
                ? 'absolute inset-x-0 top-0 z-20 max-h-full cursor-pointer overflow-y-auto overscroll-contain border-b border-b-[var(--border-subtle)] bg-[var(--bg-surface)] text-[0.6875rem] shadow-md'
                : `flex h-[var(--pane-status-detail-h)] shrink-0 cursor-pointer flex-row items-center justify-between gap-2 border-b border-b-[var(--border-subtle)] border-l-2 px-1.5 text-[0.6875rem] @[22rem]:px-2.5 ${stripTintClass}`
            }
          >
            <div
              className={
                detailExpanded
                  ? `flex flex-col items-stretch gap-1.5 border-l-2 px-1.5 py-1.5 @[22rem]:px-2.5 ${stripTintClass}`
                  : 'flex min-w-0 flex-1 items-center justify-between gap-2'
              }
            >
              <button
                type="button"
                data-testid={`pane-status-detail-toggle-${config.id}`}
                aria-expanded={detailExpanded}
                aria-label={
                  detailExpanded
                    ? t('panes.card.collapseStatusDetail')
                    : t('panes.card.expandStatusDetail')
                }
                title={displayStatusDetail}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  setDetailExpanded((prev) => !prev);
                }}
                className={`focus-ring flex w-full min-w-0 max-w-full gap-1.5 rounded text-left ${
                  detailExpanded ? 'items-start' : 'flex-1 items-center'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    detailExpanded ? 'mt-1' : ''
                  } ${statusMeta.dotClass}`}
                />
                <span
                  data-testid={`pane-status-detail-text-${config.id}`}
                  className={
                    detailExpanded
                      ? 'min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] leading-relaxed'
                      : 'min-w-0 flex-1 truncate'
                  }
                >
                  {displayStatusDetail}
                </span>
                {detailExpanded ? (
                  <ChevronUp className="mt-0.5 h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
                )}
              </button>

              <div
                data-testid={`pane-detail-actions-${config.id}`}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                className={
                  detailExpanded
                    ? 'flex w-full max-w-full min-w-0 flex-wrap items-center justify-end gap-1'
                    : 'hidden shrink-0 flex-nowrap items-center justify-end gap-1 @[22rem]:flex'
                }
              >
                <button
                  type="button"
                  data-testid={`pane-detail-focus-${config.id}`}
                  title={t('panes.card.focusInputTitle')}
                  onClick={(e) => {
                    e.stopPropagation();
                    focusTerminalInput();
                  }}
                  className="focus-ring inline-flex max-w-full shrink-0 cursor-pointer items-center rounded border border-current/25 bg-[var(--bg-surface)]/80 px-1.5 py-px text-[0.625rem] font-medium leading-tight transition hover:bg-[var(--bg-surface)]"
                >
                  {t('panes.card.focusInput')}
                </button>
                {DETAIL_QUICK_KEYS.map((keySpec) => (
                  <button
                    key={keySpec.id}
                    type="button"
                    data-testid={`pane-detail-key-${keySpec.id}-${config.id}`}
                    title={t(keySpec.titleKey)}
                    onClick={(e) => {
                      e.stopPropagation();
                      wsClient.sendInput(config.id, keySpec.sequence, true);
                    }}
                    className="font-mono-code focus-ring inline-flex max-w-full shrink-0 cursor-pointer items-center rounded border border-current/25 bg-[var(--bg-surface)]/80 px-1.5 py-px text-[0.625rem] font-medium leading-tight transition hover:bg-[var(--bg-surface)]"
                  >
                    {keySpec.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Terminal Body */}
        <div className="relative min-h-0 flex-1 bg-[var(--bg-terminal)]">
        <TerminalView
          paneId={config.id}
          workspaceId={resolvedWorkspaceId}
          isFocused={isFocused}
          isPaneVisible={isPaneVisible}
          layoutKey={layoutKey}
          committedResizeSeq={committedResizeSeq}
          fitClaimRequestSeq={fitClaimRequestSeq}
          isLayoutDragging={isLayoutDragging}
          searchRequestSeq={searchRequestSeq}
          onFocus={onFocus}
          onOutputPresenceChange={setHasTerminalOutput}
          onFitMismatchChange={setFitMismatchSize}
        />

        {showUnfocusedVeil && (
          <div
            data-testid={`pane-unfocused-veil-${config.id}`}
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-[5] bg-[var(--bg-app)]/14 transition-opacity duration-150 motion-reduce:transition-none forced-colors:hidden"
          />
        )}

        {/* Centered guide card when exited cleanly with empty canvas; compact bar on short splits; bottom-left pill once output exists */}
        {!isRunning && !hasTerminalOutput && (
          <div
            data-testid={`pane-empty-exited-${config.id}`}
            className="pane-empty-stage pointer-events-none absolute inset-0 z-10 flex items-center justify-center overflow-y-auto"
          >
            <div
              data-testid={`pane-empty-card-${config.id}`}
              className="pane-empty-card pointer-events-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 shadow-[var(--shadow-card)] backdrop-blur-xs"
            >
              <div className="pane-empty-meta">
                <span className="pane-empty-stopped-pill inline-flex items-center gap-1.5 rounded-full bg-[var(--bg-elevated)]/80 px-2.5 py-0.5 text-[0.65625rem] font-medium text-[var(--text-muted)]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--text-faint)]" aria-hidden="true" />
                  <span>
                    {t('panes.card.paneStopped')}
                    {runtime?.exitCode !== undefined && runtime.exitCode !== null ? (
                      <span className="font-mono-code tabular-nums">
                        {' '}
                        {t('panes.card.exitCode', { code: runtime.exitCode })}
                      </span>
                    ) : null}
                  </span>
                </span>
                <div className="pane-empty-name text-[0.875rem] font-semibold text-[var(--text-primary)]">
                  {config.name}
                </div>
                <div className="pane-empty-role font-mono-code flex flex-wrap items-center justify-center gap-1.5 text-[0.6875rem] text-[var(--text-muted)]">
                  {showDistinctRoleLabel && (
                    <>
                      <span>{roleLabel}</span>
                      <span aria-hidden="true" className="opacity-50">·</span>
                    </>
                  )}
                  <span className="inline-flex items-center gap-1">
                    <CliBrandIcon id={config.adapterId} size="xs" />
                    <span>
                      {config.adapterId}
                      {config.model ? ` / ${config.model}` : ''}
                    </span>
                  </span>
                  {dirBasename && (
                    <>
                      <span aria-hidden="true" className="opacity-50">·</span>
                      <span className="inline-flex items-center gap-1 text-[var(--text-faint)]">
                        {isWorktree ? (
                          <GitBranch className="h-3 w-3 shrink-0 text-[var(--accent-fg)]" aria-hidden="true" />
                        ) : (
                          <Folder className="h-3 w-3 shrink-0" aria-hidden="true" />
                        )}
                        <span className="max-w-[9rem] truncate">{dirBasename}</span>
                      </span>
                    </>
                  )}
                </div>
              </div>
              {queuedCount > 0 && (
                <p data-testid={`pane-queued-${config.id}`} className="pane-empty-queued text-xs leading-relaxed text-[var(--text-secondary)]">
                  {t('panes.card.queueNotice', { count: queuedCount })}{' '}
                  <button type="button" className="focus-ring rounded-sm font-medium text-[var(--accent-fg)] hover:underline"
                    aria-haspopup="dialog" onClick={event => { event.stopPropagation(); openQueue(); }}>
                    {t('queue.inspect')}
                  </button>
                </p>
              )}
              <button
                type="button"
                data-testid={`pane-empty-start-${config.id}`}
                disabled={Boolean(pendingAction)}
                title={`${config.name} (${roleLabel}) — ${t('panes.card.startSession')}`}
                onClick={(e) => {
                  e.stopPropagation();
                  void paneAction(config.id, 'start');
                }}
                className="pane-empty-cta focus-ring inline-flex max-w-full shrink-0 cursor-pointer items-center gap-1.5 rounded-md bg-[var(--accent)] pl-3 pr-3.5 py-1.5 text-xs font-medium text-white shadow-[var(--shadow-accent-btn)] transition hover:brightness-110 disabled:cursor-wait disabled:opacity-60"
              >
                <Play className="h-3 w-3 shrink-0 translate-x-[0.5px]" aria-hidden="true" />
                <span className="truncate">{pendingLabel ?? (queuedCount
                  ? t('panes.card.startWithQueue', { count: queuedCount }) : t('panes.card.startSession'))}</span>
              </button>
            </div>
          </div>
        )}

        {!isRunning && hasTerminalOutput && (
          <div
            data-testid={`pane-stopped-banner-${config.id}`}
            className="pointer-events-auto absolute bottom-3 left-3 z-10 flex max-w-[calc(100%-1.5rem)] flex-wrap items-center gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)]/95 px-2.5 py-1.5 text-xs shadow-lg backdrop-blur-xs"
          >
            <span className="whitespace-nowrap text-[var(--text-secondary)]">
              {t('panes.card.paneStopped')}
              {runtime?.exitCode !== undefined && runtime.exitCode !== null ? (
                <span className="font-mono-code tabular-nums">
                  {' '}
                  {t('panes.card.exitCode', { code: runtime.exitCode })}
                </span>
              ) : (
                ''
              )}
            </span>
            <button
              type="button"
              data-testid={`pane-stopped-start-${config.id}`}
              disabled={Boolean(pendingAction)}
              onClick={(e) => {
                e.stopPropagation();
                void paneAction(config.id, 'start');
              }}
              className="focus-ring inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded bg-[var(--accent)] px-2 py-0.5 text-[0.6875rem] font-medium text-white transition hover:brightness-110 disabled:cursor-wait disabled:opacity-60"
            >
              <Play className="h-2.5 w-2.5" aria-hidden="true" />
              <span>{pendingLabel ?? (queuedCount
                ? t('panes.card.startWithQueue', { count: queuedCount }) : t('panes.card.start'))}</span>
            </button>
          </div>
        )}
      </div>
      </div>
    </section>
  );
}
