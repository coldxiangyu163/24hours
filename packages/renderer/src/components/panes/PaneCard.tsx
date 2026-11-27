import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Folder,
  GitBranch,
  Lock,
  Maximize2,
  Minimize2,
  Play,
  RotateCw,
  Search,
  Send,
  Shield,
  Square,
  X,
  Zap,
} from 'lucide-react';
import type { PaneConfig, PaneRuntimeState, PaneStatus } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { getPaneStatusLabel, getRoleLabel, PANE_STATUS_META } from '../../utils/format';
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
  draftProtectedUntil,
  lastHumanInputAt,
  draftWaitMs,
}: {
  paneId: string;
  draftProtectedUntil?: string;
  lastHumanInputAt?: string;
  draftWaitMs: number;
}) {
  const { t } = useI18n();
  const untilMs = computeShieldUntilMs(draftProtectedUntil, lastHumanInputAt, draftWaitMs);
  const [remainingSec, setRemainingSec] = useState<number>(() =>
    untilMs ? Math.max(0, Math.ceil((untilMs - Date.now()) / 1000)) : 0,
  );

  useEffect(() => {
    if (!untilMs) {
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
  }, [untilMs]);

  if (remainingSec <= 0) return null;

  return (
    <span
      data-testid={`pane-shield-${paneId}`}
      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-amber-500/30 bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
      title={t('panes.card.draftShieldTitle')}
      aria-label={t('panes.card.draftShieldAria', { seconds: remainingSec })}
    >
      <Shield className="h-2.5 w-2.5 shrink-0" />
      <span className="font-mono-code tabular-nums">{remainingSec}s</span>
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

export interface PaneCardProps {
  config: PaneConfig;
  runtime?: PaneRuntimeState;
  workspaceRepoPath?: string;
  draftWaitMs: number;
  isFocused: boolean;
  isMaximized: boolean;
  showFocusAccent?: boolean;
  canZoom?: boolean;
  isCompareCompanion?: boolean;
  onCloseCompare?: () => void;
  isPaneVisible?: boolean;
  layoutKey?: string;
  onFocus: () => void;
  onQuickSend: () => void;
}

export function PaneCard({
  config,
  runtime,
  workspaceRepoPath,
  draftWaitMs,
  isFocused,
  isMaximized,
  showFocusAccent = false,
  canZoom = true,
  isCompareCompanion = false,
  onCloseCompare,
  isPaneVisible = true,
  layoutKey,
  onFocus,
  onQuickSend,
}: PaneCardProps) {
  const { locale, t } = useI18n();
  const paneAction = useAppStore((s) => s.paneAction);
  const toggleMaximizePane = useAppStore((s) => s.toggleMaximizePane);
  const setSelectedTaskId = useAppStore((s) => s.setSelectedTaskId);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const activeTaskId = runtime?.activeTaskId;
  const activeTask = useAppStore((s) =>
    activeTaskId ? s.tasks.find((t) => t.id === activeTaskId) : undefined,
  );

  const [searchRequestSeq, setSearchRequestSeq] = useState(0);

  const status: PaneStatus = runtime?.status ?? 'exited';
  const statusMeta = PANE_STATUS_META[status] ?? PANE_STATUS_META.exited;
  const statusLabel = getPaneStatusLabel(status, locale);
  const roleLabel = getRoleLabel(config.role, locale);
  const isRunning = status !== 'exited';
  const isReadOnly = config.permissionScope === 'read-only';

  const effectiveDir = runtime?.worktreePath || config.cwd || workspaceRepoPath || '';
  const dirBasename = getPathBasename(effectiveDir);
  const isWorktree = Boolean(runtime?.worktreePath);
  const statusDetail = runtime?.statusDetail?.trim() || '';

  // Exception-only sub-strip: surface inline ONLY for waiting_input or blocked
  const showStatusDetailStrip =
    Boolean(statusDetail) && (status === 'waiting_input' || status === 'blocked');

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

  const activeTaskChipLabel =
    activeTask?.seq !== undefined
      ? `#${activeTask.seq}`
      : activeTaskId
        ? `#${activeTaskId.slice(0, 6)}`
        : '';

  const secondaryActionsVisibility = isFocused
    ? 'mr-0.5 max-w-[140px] opacity-75 group-hover:opacity-100'
    : 'max-w-0 opacity-0 overflow-hidden group-hover:mr-0.5 group-hover:max-w-[140px] group-hover:opacity-100 group-focus-within:mr-0.5 group-focus-within:max-w-[140px] group-focus-within:opacity-100';

  return (
    <section
      data-testid={`pane-card-${config.id}`}
      data-pane-role={config.role}
      data-pane-status={status}
      onMouseDown={onFocus}
      className={`@container group flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg bg-[var(--bg-surface)] transition-colors ${
        isFocused && showFocusAccent
          ? 'border border-[var(--accent)]'
          : 'border border-[var(--border-default)]'
      }`}
    >
      {/* Slim 30px Pane Header */}
      <div
        title={headerTooltip}
        className="flex h-[30px] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5"
      >
        {/* Left: Status dot + Name + Quiet adapter/model + Optional Lock + Wide-only dir */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusMeta.dotClass}`}
            aria-hidden="true"
          />

          <span
            title={t('panes.card.nameWithRoleTitle', { name: config.name, role: roleLabel })}
            className="shrink-0 max-w-[140px] truncate text-xs font-medium text-[var(--text-primary)]"
          >
            {config.name}
          </span>

          <span
            title={config.model ? `${config.adapterId}/${config.model}` : config.adapterId}
            className="font-mono-code hidden @[380px]:inline min-w-0 truncate text-[11px] text-[var(--text-muted)]"
          >
            {config.adapterId}
            {config.model ? `/${config.model}` : ''}
          </span>

          {isReadOnly && (
            <span
              data-testid="pane-ro-badge"
              className="inline-flex shrink-0 items-center text-[var(--text-muted)]"
              title={t('panes.card.readOnlyTitle')}
              aria-label={t('panes.card.readOnlyAria')}
            >
              <Lock className="h-3 w-3" />
            </span>
          )}

          {dirBasename && (
            <span
              data-testid={`pane-dir-${config.id}`}
              data-worktree={isWorktree ? 'true' : 'false'}
              title={
                isWorktree
                  ? t('panes.card.worktreeTitle', { path: effectiveDir })
                  : t('panes.card.directoryTitle', { path: effectiveDir })
              }
              className="font-mono-code hidden @[500px]:inline-flex min-w-0 max-w-[150px] shrink items-center gap-1 overflow-hidden text-[11px] text-[var(--text-muted)]"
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

        {/* Right: Active task chip + Shield/Stalled + Plain semantic status + Quiet actions */}
        <div className="flex shrink-0 items-center gap-1.5">
          {activeTaskId && (
            <button
              type="button"
              data-testid={`pane-active-task-${config.id}`}
              onClick={(e) => {
                e.stopPropagation();
                setSelectedTaskId(activeTaskId);
                setActiveView('board');
              }}
              title={
                activeTask
                  ? t('panes.card.activeTaskTitle', {
                      task: `${activeTask.seq !== undefined ? `#${activeTask.seq} ` : ''}${activeTask.title}`,
                    })
                  : t('panes.card.activeTaskFallbackTitle', { id: activeTaskId })
              }
              className="font-mono-code tabular-nums inline-flex shrink-0 items-center rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {activeTaskChipLabel}
            </button>
          )}

          {/* Self-contained leaf Draft Shield countdown (zero parent 1Hz re-renders) */}
          <DraftShieldBadge
            paneId={config.id}
            draftProtectedUntil={runtime?.draftProtectedUntil}
            lastHumanInputAt={runtime?.lastHumanInputAt}
            draftWaitMs={draftWaitMs}
          />

          {/* Stall badge (exception only) */}
          {runtime?.stalled && (
            <span
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-rose-500/30 bg-rose-500/12 px-1.5 py-0.5 text-[10px] font-medium text-rose-600 dark:text-rose-300"
              title={t('panes.card.stalledTitle')}
            >
              <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
              <span>{t('panes.card.stalled')}</span>
            </span>
          )}

          {/* Plain semantic status text (no bordered pill) */}
          <span
            className={`shrink-0 whitespace-nowrap text-[11px] font-medium ${statusMeta.textClass}`}
            title={headerTooltip}
          >
            {statusLabel}
          </span>

          {/* Quiet monochrome action icons */}
          <div className="flex items-center pl-0.5">
            <div
              className={`flex items-center gap-0.5 transition-[max-width,opacity] duration-150 ${secondaryActionsVisibility}`}
            >
              {!isRunning ? (
                <button
                  type="button"
                  data-testid={`pane-start-${config.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void paneAction(config.id, 'start');
                  }}
                  className="rounded p-1 text-[var(--text-muted)] transition hover:bg-[var(--accent-soft)] hover:text-[var(--accent-fg)]"
                  title={t('panes.card.startTitle')}
                >
                  <Play className="h-3 w-3" />
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    data-testid={`pane-interrupt-${config.id}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void paneAction(config.id, 'interrupt');
                    }}
                    className="rounded p-1 text-[var(--text-muted)] transition hover:bg-amber-500/15 hover:text-amber-600 dark:hover:text-amber-400"
                    title={t('panes.card.interruptTitle')}
                  >
                    <Zap className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    data-testid={`pane-stop-${config.id}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void paneAction(config.id, 'stop');
                    }}
                    className="rounded p-1 text-[var(--text-muted)] transition hover:bg-rose-500/15 hover:text-rose-500"
                    title={t('panes.card.stopTitle')}
                  >
                    <Square className="h-3 w-3" />
                  </button>
                </>
              )}

              <button
                type="button"
                data-testid={`pane-restart-${config.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  void paneAction(config.id, 'restart');
                }}
                className="rounded p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                title={t('panes.card.restartTitle')}
              >
                <RotateCw className="h-3 w-3" />
              </button>

              <button
                type="button"
                data-testid={`pane-quicksend-${config.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onQuickSend();
                }}
                className="rounded p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                title={t('panes.card.quickSendTitle')}
              >
                <Send className="h-3 w-3" />
              </button>
            </div>

            <div className="flex items-center gap-0.5">
              <button
                type="button"
                data-testid={`pane-search-${config.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onFocus();
                  setSearchRequestSeq((n) => n + 1);
                }}
                className="rounded p-1 text-[var(--text-muted)] opacity-55 transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] hover:opacity-100"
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
                  className="rounded p-1 text-[var(--text-muted)] opacity-70 transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] hover:opacity-100"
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
                    className="rounded p-1 text-[var(--text-muted)] opacity-55 transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] hover:opacity-100"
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

      {/* Exception-Only 24px (h-6) statusDetail sub-strip for waiting_input or blocked */}
      {showStatusDetailStrip && (
        <div
          data-testid={`pane-status-detail-${config.id}`}
          title={statusDetail}
          className={`flex h-6 shrink-0 items-center gap-1.5 border-b border-b-[var(--border-subtle)] border-l-2 px-2.5 text-[11px] ${
            status === 'blocked'
              ? 'border-l-rose-500 bg-rose-500/10 text-rose-700 dark:text-rose-300'
              : 'border-l-amber-500 bg-amber-500/10 text-amber-700 dark:text-amber-300'
          }`}
        >
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusMeta.dotClass}`} />
          <span className="truncate">{statusDetail}</span>
        </div>
      )}

      {/* Terminal Body */}
      <div className="relative min-h-0 flex-1 bg-[var(--bg-terminal)]">
        <TerminalView
          paneId={config.id}
          isFocused={isFocused}
          isPaneVisible={isPaneVisible}
          layoutKey={layoutKey}
          searchRequestSeq={searchRequestSeq}
          onFocus={onFocus}
        />

        {/* Subtle non-blocking banner if pane exited (bottom-left so Jump to Bottom keeps bottom-right) */}
        {!isRunning && (
          <div className="pointer-events-auto absolute bottom-3 left-3 z-10 flex items-center gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)]/95 px-2.5 py-1.5 text-xs shadow-lg backdrop-blur-xs">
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
              onClick={() => void paneAction(config.id, 'start')}
              className="inline-flex items-center gap-1 whitespace-nowrap rounded bg-[var(--accent)] px-2 py-0.5 text-[11px] font-medium text-white transition hover:brightness-110"
            >
              <Play className="h-2.5 w-2.5" />
              <span>{t('panes.card.start')}</span>
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
