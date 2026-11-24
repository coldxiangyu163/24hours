import { useMemo } from 'react';
import { Check, Copy, RefreshCw } from 'lucide-react';
import { useAppStore } from '../../store/appStore';
import { getAdapterBadges, type DetectedAdapter } from '../../utils/format';
import { useCopyFeedback } from '../common/CopyButton';
import { formatCompactAdapterVersion } from '../common/formatVersion';

interface AdapterRowProps {
  adapter: DetectedAdapter;
}

function AdapterRow({ adapter }: AdapterRowProps) {
  const { copied, copy } = useCopyFeedback(2000);
  const compactVersion = formatCompactAdapterVersion(adapter.name, adapter.version);
  const badges = getAdapterBadges(adapter);

  return (
    <div
      data-testid={`adapter-card-${adapter.id}`}
      data-detected={adapter.detected ? 'true' : 'false'}
      className={`grid grid-cols-1 gap-2 px-3.5 py-2.5 transition hover:bg-[var(--bg-elevated)]/40 md:grid-cols-[minmax(0,2fr)_minmax(84px,0.8fr)_minmax(0,1.1fr)_minmax(248px,1.45fr)] md:items-center md:gap-3 ${
        adapter.detected ? '' : 'opacity-65'
      }`}
    >
      {/* Col 1: Status dot + CLI Name + 1-line description */}
      <div className="flex min-w-0 items-start gap-2.5 md:items-center">
        <span
          aria-hidden="true"
          className={`mt-1.5 h-2 w-2 shrink-0 rounded-full md:mt-0 ${
            adapter.detected ? 'bg-emerald-500' : 'bg-zinc-500/40'
          }`}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-1.5">
            <span
              className={`truncate text-xs font-medium ${
                adapter.detected ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'
              }`}
            >
              {adapter.name}
            </span>
            <span className="font-mono-code shrink-0 text-[10px] text-[var(--text-faint)]">
              {adapter.command}
            </span>
          </div>
          <p
            className="truncate text-[11px] text-[var(--text-muted)]"
            title={adapter.description}
          >
            {adapter.description}
          </p>
        </div>
      </div>

      {/* Col 2: Normalized compact mono version */}
      <div className="min-w-0 pl-4 md:pl-0">
        {adapter.detected ? (
          <span
            title={adapter.version ?? 'Detected'}
            className="font-mono-code tabular-nums block truncate text-[11px] text-[var(--text-secondary)]"
          >
            {compactVersion ?? 'detected'}
          </span>
        ) : (
          <span className="text-[11px] text-[var(--text-faint)]">Not found</span>
        )}
      </div>

      {/* Col 3: Binary path with inline click-to-copy */}
      <div className="min-w-0 pl-4 md:pl-0">
        {adapter.binaryPath ? (
          <button
            type="button"
            onClick={() => void copy(adapter.binaryPath!)}
            title={copied ? 'Copied!' : `Click to copy: ${adapter.binaryPath}`}
            className="group/path inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
          >
            <span className="font-mono-code truncate text-[11px] text-[var(--text-muted)] transition group-hover/path:text-[var(--text-primary)]">
              {adapter.binaryPath}
            </span>
            {copied ? (
              <span className="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                <Check className="h-3 w-3" aria-hidden="true" />
                <span>Copied</span>
              </span>
            ) : (
              <Copy
                aria-hidden="true"
                className="h-3 w-3 shrink-0 text-[var(--text-faint)] opacity-0 transition group-hover/path:opacity-100 group-focus-visible/path:opacity-100"
              />
            )}
          </button>
        ) : (
          <span className="font-mono-code text-[11px] text-[var(--text-faint)]">—</span>
        )}
      </div>

      {/* Col 4: Calm monochrome hairline capability pills */}
      <div className="flex flex-wrap items-center gap-1 pl-4 md:justify-end md:pl-0">
        {badges.length > 0 ? (
          badges.map((badge) => (
            <span
              key={badge.id}
              className="whitespace-nowrap rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]"
            >
              {badge.label}
            </span>
          ))
        ) : (
          <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
            pty
          </span>
        )}
      </div>
    </div>
  );
}

export function AdaptersSection() {
  const adapters = useAppStore((s) => s.adapters);
  const adaptersLoading = useAppStore((s) => s.adaptersLoading);
  const fetchAdapters = useAppStore((s) => s.fetchAdapters);

  const detectedCount = adapters.filter((a) => a.detected).length;

  const sortedAdapters = useMemo(() => {
    return adapters
      .map((adapter, index) => ({ adapter, index }))
      .sort((a, b) => {
        if (a.adapter.detected !== b.adapter.detected) {
          return a.adapter.detected ? -1 : 1;
        }
        return a.index - b.index;
      })
      .map((entry) => entry.adapter);
  }, [adapters]);

  return (
    <section
      id="settings-adapters"
      data-testid="adapters-section"
      className="scroll-mt-14 space-y-4 lg:scroll-mt-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 sm:flex-nowrap">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
              Local Agent CLIs
            </h3>
            <span className="font-mono-code tabular-nums rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
              {detectedCount}/{adapters.length} detected
            </span>
          </div>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            Auto-discovered local agent binaries across PATH and user shims. Interactive PTY works
            universally without mutating global CLI configs.
          </p>
        </div>

        <button
          type="button"
          data-testid="rescan-adapters-button"
          disabled={adaptersLoading}
          onClick={() => void fetchAdapters(true)}
          className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 text-[var(--text-muted)] ${adaptersLoading ? 'animate-spin' : ''}`}
          />
          <span>{adaptersLoading ? 'Scanning...' : 'Rescan'}</span>
        </button>
      </div>

      <div className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-subtle)]">
        <div className="hidden bg-[var(--bg-elevated)]/50 px-3.5 py-2 text-[10px] font-medium uppercase tracking-wider text-[var(--text-muted)] md:grid md:grid-cols-[minmax(0,2fr)_minmax(84px,0.8fr)_minmax(0,1.1fr)_minmax(248px,1.45fr)] md:gap-3">
          <span>Runtime</span>
          <span>Version</span>
          <span>Binary Path</span>
          <span className="text-right">Capabilities</span>
        </div>

        {sortedAdapters.map((adapter) => (
          <AdapterRow key={adapter.id} adapter={adapter} />
        ))}

        {sortedAdapters.length === 0 && (
          <div className="px-4 py-6 text-center text-xs text-[var(--text-muted)]">
            No CLI adapters registered. Click Rescan to check your local environment.
          </div>
        )}
      </div>
    </section>
  );
}
