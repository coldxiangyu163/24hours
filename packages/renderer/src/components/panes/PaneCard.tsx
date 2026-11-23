import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Folder,
  GitBranch,
  Link2,
  Lock,
  Maximize2,
  Minimize2,
  Play,
  RotateCw,
  Search,
  Send,
  Shield,
  Square,
  Zap,
} from 'lucide-react';
import type { PaneConfig, PaneRuntimeState } from '@24hours/shared';
import { useAppStore } from '../../store/appStore';
import { PANE_STATUS_META, ROLE_META } from '../../utils/format';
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
      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
      title="Human-Typing Shield active: automated sends are deferred while you type"
    >
      <Shield className="h-2.5 w-2.5" />
      <span className="font-mono-code">{remainingSec}s</span>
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
  isPaneVisible = true,
  layoutKey,
  onFocus,
  onQuickSend,
}: PaneCardProps) {
  const paneAction = useAppStore((s) => s.paneAction);
  const toggleMaximizePane = useAppStore((s) => s.toggleMaximizePane);
  const setSelectedTaskId = useAppStore((s) => s.setSelectedTaskId);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const activeTaskId = runtime?.activeTaskId;
  const activeTask = useAppStore((s) =>
    activeTaskId ? s.tasks.find((t) => t.id === activeTaskId) : undefined,
  );

  const [searchRequestSeq, setSearchRequestSeq] = useState(0);

  const status = runtime?.status ?? 'exited';
  const roleMeta = ROLE_META[config.role] ?? ROLE_META.custom;
  const statusMeta = PANE_STATUS_META[status] ?? PANE_STATUS_META.exited;
  const isRunning = status !== 'exited';
  const isReadOnly = config.permissionScope === 'read-only';

  const effectiveDir = runtime?.worktreePath || config.cwd || workspaceRepoPath || '';
  const dirBasename = getPathBasename(effectiveDir);
  const isWorktree = Boolean(runtime?.worktreePath);
  const statusDetail = runtime?.statusDetail?.trim() || '';

  const statusDetailTone =
    status === 'blocked'
      ? 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300'
      : status === 'waiting_input'
        ? 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
        : status === 'exited'
          ? 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]/80 text-[var(--text-muted)]'
          : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 text-[var(--text-secondary)]';

  return (
    <section
      data-testid={`pane-card-${config.id}`}
      data-pane-role={config.role}
      data-pane-status={status}
      onMouseDown={onFocus}
      className={`flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-t-2 bg-[var(--bg-surface)] transition ${
        roleMeta.borderAccent
      } ${
        isFocused
          ? 'border-[var(--border-strong)] ring-1 ring-emerald-500/35'
          : 'border-[var(--border-subtle)]'
      }`}
    >
      {/* Slim Pane Header */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 sm:px-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          <span
            className={`inline-flex shrink-0 items-center rounded border px-1 py-0.5 text-[10px] font-semibold uppercase tracking-wide sm:px-1.5 ${roleMeta.badgeClass}`}
          >
            {roleMeta.label}
          </span>

          <span
            title={config.name}
            className="min-w-0 shrink truncate text-xs font-semibold text-[var(--text-primary)] sm:max-w-[130px] sm:shrink-0"
          >
            {config.name}
          </span>

          {isReadOnly && (
            <span
              data-testid="pane-ro-badge"
              className="inline-flex shrink-0 items-center gap-0.5 rounded border border-amber-500/35 bg-amber-500/12 px-1 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300"
              title="Read-only permission scope"
            >
              <Lock className="h-2.5 w-2.5" />
              <span>RO</span>
            </span>
          )}

          <span className="font-mono-code hidden min-w-0 max-w-[110px] shrink truncate rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] ring-1 ring-[var(--border-subtle)] sm:inline-block">
            {config.adapterId}
            {config.model ? ` · ${config.model}` : ''}
          </span>

          {dirBasename && (
            <span
              data-testid={`pane-dir-${config.id}`}
              data-worktree={isWorktree ? 'true' : 'false'}
              title={isWorktree ? `Isolated worktree: ${effectiveDir}` : `Directory: ${effectiveDir}`}
              className={`font-mono-code hidden min-w-0 max-w-[130px] shrink items-center gap-1 overflow-hidden rounded border px-1.5 py-0.5 text-[10px] sm:inline-flex ${
                isWorktree
                  ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)]'
              }`}
            >
              {isWorktree ? (
                <GitBranch className="h-2.5 w-2.5 shrink-0" />
              ) : (
                <Folder className="h-2.5 w-2.5 shrink-0" />
              )}
              <span className="truncate">{dirBasename}</span>
            </span>
          )}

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
                  ? `Active task: ${activeTask.title} (${activeTaskId}) — click to inspect`
                  : `Active task: ${activeTaskId} — click to inspect`
              }
              className="hidden min-w-0 max-w-[130px] shrink items-center gap-1 overflow-hidden rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 transition hover:bg-sky-500/20 sm:inline-flex dark:text-sky-300"
            >
              <Link2 className="h-2.5 w-2.5 shrink-0" />
              <span className="truncate">
                {activeTask ? activeTask.title : activeTaskId.slice(0, 8)}
              </span>
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {/* Self-contained leaf Draft Shield countdown (zero parent 1Hz re-renders) */}
          <DraftShieldBadge
            paneId={config.id}
            draftProtectedUntil={runtime?.draftProtectedUntil}
            lastHumanInputAt={runtime?.lastHumanInputAt}
            draftWaitMs={draftWaitMs}
          />

          {/* Stall badge */}
          {runtime?.stalled && (
            <span
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-rose-500/35 bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-600 dark:text-rose-300"
              title="Pane exceeded stall timeout"
            >
              <AlertTriangle className="h-2.5 w-2.5" />
              <span>Stalled</span>
            </span>
          )}

          {/* Status indicator */}
          <span
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-medium ring-1 ring-[var(--border-subtle)]"
            title={
              runtime
                ? `Status: ${statusMeta.label} (${runtime.statusSource})${statusDetail ? ` — ${statusDetail}` : ''}`
                : 'Stopped'
            }
          >
            <span className={`h-1.5 w-1.5 rounded-full ${statusMeta.dotClass}`} />
            <span className={statusMeta.textClass}>{statusMeta.label}</span>
          </span>

          {/* Actions */}
          <div className="ml-0.5 flex items-center gap-0.5 border-l border-[var(--border-subtle)] pl-1">
            {!isRunning ? (
              <button
                type="button"
                data-testid={`pane-start-${config.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  void paneAction(config.id, 'start');
                }}
                className="rounded p-1 text-emerald-600 hover:bg-emerald-500/15 dark:text-emerald-400"
                title="Start pane"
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
                  className="rounded p-1 text-amber-600 hover:bg-amber-500/15 dark:text-amber-400"
                  title="Interrupt (Ctrl+C)"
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
                  className="rounded p-1 text-rose-500 hover:bg-rose-500/15"
                  title="Stop pane"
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
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
              title="Restart pane"
            >
              <RotateCw className="h-3 w-3" />
            </button>

            <button
              type="button"
              data-testid={`pane-search-${config.id}`}
              onClick={(e) => {
                e.stopPropagation();
                onFocus();
                setSearchRequestSeq((n) => n + 1);
              }}
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
              title="Search terminal (Cmd/Ctrl+F)"
            >
              <Search className="h-3 w-3" />
            </button>

            <button
              type="button"
              data-testid={`pane-quicksend-${config.id}`}
              onClick={(e) => {
                e.stopPropagation();
                onQuickSend();
              }}
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-cyan-500"
              title="Send message / handoff to this pane"
            >
              <Send className="h-3 w-3" />
            </button>

            <button
              type="button"
              data-testid={`pane-maximize-${config.id}`}
              onClick={(e) => {
                e.stopPropagation();
                toggleMaximizePane(config.id);
              }}
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
              title={isMaximized ? 'Restore layout' : 'Maximize pane'}
            >
              {isMaximized ? (
                <Minimize2 className="h-3 w-3" />
              ) : (
                <Maximize2 className="h-3 w-3" />
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Inline statusDetail sub-strip whenever present */}
      {statusDetail && (
        <div
          data-testid={`pane-status-detail-${config.id}`}
          title={statusDetail}
          className={`flex shrink-0 items-center gap-1.5 border-b px-2.5 py-1 text-[11px] ${statusDetailTone}`}
        >
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusMeta.dotClass}`} />
          <span className="truncate">{statusDetail}</span>
        </div>
      )}

      {/* Terminal Body */}
      <div className="relative min-h-0 flex-1">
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
          <div className="pointer-events-auto absolute bottom-3 left-3 z-10 flex items-center gap-2 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)]/95 px-3 py-1.5 text-xs shadow-lg backdrop-blur-xs">
            <span className="text-[var(--text-secondary)]">
              Pane exited
              {runtime?.exitCode !== undefined && runtime.exitCode !== null
                ? ` (code ${runtime.exitCode})`
                : ''}
            </span>
            <button
              type="button"
              onClick={() => void paneAction(config.id, 'start')}
              className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-emerald-500"
            >
              <Play className="h-2.5 w-2.5" />
              <span>Start</span>
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
