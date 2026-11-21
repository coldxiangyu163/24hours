import { CheckCircle2, Cpu, RefreshCw, Terminal, XCircle } from 'lucide-react';
import { useAppStore } from '../../store/appStore';

export function AdaptersSection() {
  const adapters = useAppStore((s) => s.adapters);
  const adaptersLoading = useAppStore((s) => s.adaptersLoading);
  const fetchAdapters = useAppStore((s) => s.fetchAdapters);

  const detectedCount = adapters.filter((a) => a.detected).length;

  return (
    <section
      id="settings-adapters"
      data-testid="adapters-section"
      className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
            <Cpu className="h-4 w-4 text-emerald-500" />
            <span>Local Agent CLIs</span>
            <span className="font-mono-code rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]">
              {detectedCount}/{adapters.length} detected
            </span>
          </h3>
          <p className="mt-0.5 text-xs text-[var(--text-muted)]">
            Auto-discovered local agent binaries across PATH and user shims. Interactive PTY works
            universally; hooks and OSC signals enrich pane status without mutating global CLI
            configs.
          </p>
        </div>

        <button
          type="button"
          data-testid="rescan-adapters-button"
          disabled={adaptersLoading}
          onClick={() => void fetchAdapters(true)}
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-app)] disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${adaptersLoading ? 'animate-spin' : ''}`} />
          <span>{adaptersLoading ? 'Scanning...' : 'Rescan'}</span>
        </button>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {adapters.map((adapter) => (
          <div
            key={adapter.id}
            data-testid={`adapter-card-${adapter.id}`}
            data-detected={adapter.detected ? 'true' : 'false'}
            className={`flex flex-col justify-between gap-2.5 rounded-lg border p-3.5 transition ${
              adapter.detected
                ? 'border-emerald-500/30 bg-emerald-500/[0.03]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-app)]/60 opacity-75'
            }`}
          >
            <div className="space-y-1.5">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${
                      adapter.detected ? 'bg-emerald-500' : 'bg-zinc-400 dark:bg-zinc-600'
                    }`}
                  />
                  <div>
                    <div className="text-xs font-semibold text-[var(--text-primary)]">
                      {adapter.name}
                    </div>
                    <div className="font-mono-code text-[10px] text-[var(--text-muted)]">
                      {adapter.id} · cmd: {adapter.command}
                    </div>
                  </div>
                </div>

                {adapter.detected ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 className="h-2.5 w-2.5" />
                    {adapter.version || 'Detected'}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full bg-zinc-500/12 px-2 py-0.5 text-[10px] font-medium text-zinc-500">
                    <XCircle className="h-2.5 w-2.5" />
                    Not found
                  </span>
                )}
              </div>

              <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                {adapter.description}
              </p>

              {adapter.binaryPath && (
                <div
                  className="font-mono-code flex items-center gap-1 truncate rounded bg-[var(--bg-surface)] px-2 py-1 text-[10px] text-[var(--text-muted)] ring-1 ring-[var(--border-subtle)]"
                  title={adapter.binaryPath}
                >
                  <Terminal className="h-2.5 w-2.5 shrink-0" />
                  <span className="truncate">{adapter.binaryPath}</span>
                </div>
              )}
            </div>

            {/* Capabilities */}
            <div className="flex flex-wrap items-center gap-1 border-t border-[var(--border-subtle)]/70 pt-2">
              {adapter.capabilities.hooks && (
                <span className="rounded bg-cyan-500/12 px-1.5 py-0.5 text-[10px] font-medium text-cyan-700 dark:text-cyan-300">
                  hooks
                </span>
              )}
              {adapter.capabilities.worktree && (
                <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                  worktree
                </span>
              )}
              {adapter.capabilities.resume && (
                <span className="rounded bg-indigo-500/12 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-300">
                  resume
                </span>
              )}
              {adapter.capabilities.osc && (
                <span className="rounded bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                  osc-7501
                </span>
              )}
              {adapter.capabilities.readOnly && (
                <span className="rounded bg-zinc-500/12 px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                  read-only
                </span>
              )}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
