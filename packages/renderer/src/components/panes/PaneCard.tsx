import {
  AlertTriangle,
  Maximize2,
  Minimize2,
  Play,
  RotateCw,
  Send,
  Shield,
  Square,
  Zap,
} from 'lucide-react';
import {
  getDraftShieldRemainingMs,
  type PaneConfig,
  type PaneRuntimeState,
} from '@24hours/shared';
import { useAppStore } from '../../store/appStore';
import { PANE_STATUS_META, ROLE_META } from '../../utils/format';
import { TerminalView } from './TerminalView';

interface PaneCardProps {
  config: PaneConfig;
  runtime?: PaneRuntimeState;
  draftWaitMs: number;
  nowMs: number;
  isFocused: boolean;
  isMaximized: boolean;
  onFocus: () => void;
  onQuickSend: () => void;
}

export function PaneCard({
  config,
  runtime,
  draftWaitMs,
  nowMs,
  isFocused,
  isMaximized,
  onFocus,
  onQuickSend,
}: PaneCardProps) {
  const paneAction = useAppStore((s) => s.paneAction);
  const toggleMaximizePane = useAppStore((s) => s.toggleMaximizePane);

  const status = runtime?.status ?? 'exited';
  const roleMeta = ROLE_META[config.role] ?? ROLE_META.custom;
  const statusMeta = PANE_STATUS_META[status] ?? PANE_STATUS_META.exited;

  const shieldRemainingMs = getDraftShieldRemainingMs(
    runtime?.lastHumanInputAt,
    draftWaitMs,
    nowMs,
  );
  const shieldActive = shieldRemainingMs > 0;
  const shieldSec = Math.ceil(shieldRemainingMs / 1000);
  const isRunning = status !== 'exited';

  return (
    <section
      data-testid={`pane-card-${config.id}`}
      data-pane-role={config.role}
      data-pane-status={status}
      onMouseDown={onFocus}
      className={`flex min-h-0 flex-col overflow-hidden rounded-lg border border-t-2 bg-[var(--bg-surface)] transition ${
        roleMeta.borderAccent
      } ${
        isFocused
          ? 'border-[var(--border-strong)] ring-1 ring-emerald-500/35'
          : 'border-[var(--border-subtle)]'
      }`}
    >
      {/* Slim Pane Header */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={`inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${roleMeta.badgeClass}`}
          >
            {roleMeta.label}
          </span>
          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
            {config.name}
          </span>
          <span className="font-mono-code hidden shrink-0 rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] ring-1 ring-[var(--border-subtle)] sm:inline-block">
            {config.adapterId}
            {config.model ? ` · ${config.model}` : ''}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {/* Human-Typing Shield Badge */}
          {shieldActive && (
            <span
              data-testid={`pane-shield-${config.id}`}
              className="inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
              title="Human-Typing Shield active: automated sends are deferred while you type"
            >
              <Shield className="h-2.5 w-2.5" />
              <span className="font-mono-code">{shieldSec}s</span>
            </span>
          )}

          {/* Stall badge */}
          {runtime?.stalled && (
            <span
              className="inline-flex items-center gap-1 rounded-full border border-rose-500/35 bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-600 dark:text-rose-300"
              title="Pane exceeded stall timeout"
            >
              <AlertTriangle className="h-2.5 w-2.5" />
              <span>Stalled</span>
            </span>
          )}

          {/* Status indicator */}
          <span
            className="inline-flex items-center gap-1.5 rounded-full bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-medium ring-1 ring-[var(--border-subtle)]"
            title={
              runtime
                ? `Status: ${statusMeta.label} (${runtime.statusSource})${runtime.statusDetail ? ` — ${runtime.statusDetail}` : ''}`
                : 'Stopped'
            }
          >
            <span className={`h-1.5 w-1.5 rounded-full ${statusMeta.dotClass}`} />
            <span className={statusMeta.textClass}>{statusMeta.label}</span>
          </span>

          {/* Actions */}
          <div className="ml-0.5 flex items-center gap-0.5 border-l border-[var(--border-subtle)] pl-1.5">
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

      {/* Terminal Body */}
      <div className="relative min-h-0 flex-1">
        <TerminalView paneId={config.id} isFocused={isFocused} onFocus={onFocus} />

        {/* Subtle non-blocking banner if pane exited */}
        {!isRunning && (
          <div className="pointer-events-auto absolute bottom-3 right-3 flex items-center gap-2 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)]/95 px-3 py-1.5 text-xs shadow-lg backdrop-blur-xs">
            <span className="text-[var(--text-secondary)]">
              Pane exited{runtime?.exitCode !== undefined && runtime.exitCode !== null ? ` (code ${runtime.exitCode})` : ''}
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
