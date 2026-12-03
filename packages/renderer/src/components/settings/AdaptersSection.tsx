import { useMemo } from 'react';
import { Check, Copy, RefreshCw } from 'lucide-react';
import { DEFAULT_CLI_ADAPTERS } from '@24hours/shared';
import { translate, useI18n, type Locale } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { getAdapterBadges, type DetectedAdapter } from '../../utils/format';
import { useCopyFeedback } from '../common/CopyButton';
import { formatCompactAdapterVersion } from '../common/formatVersion';
import { CliInstallCard } from './CliInstallCard';

const ADAPTER_DESCRIPTION_KEYS = {
  claude: 'settings.adapters.desc.claude',
  codex: 'settings.adapters.desc.codex',
  opencode: 'settings.adapters.desc.opencode',
  agy: 'settings.adapters.desc.agy',
  omp: 'settings.adapters.desc.omp',
  pi: 'settings.adapters.desc.pi',
  gemini: 'settings.adapters.desc.gemini',
  shell: 'settings.adapters.desc.shell',
} as const;

export function getLocalizedAdapterDescription(
  adapter: Pick<DetectedAdapter, 'id' | 'description'>,
  locale: Locale,
): string {
  if (locale !== 'zh-CN') return adapter.description;
  if (!Object.hasOwn(DEFAULT_CLI_ADAPTERS, adapter.id)) return adapter.description;
  const preset = DEFAULT_CLI_ADAPTERS[adapter.id as keyof typeof ADAPTER_DESCRIPTION_KEYS];
  const current = adapter.description.trim();
  if (!current || current === preset.description) {
    return translate(locale, ADAPTER_DESCRIPTION_KEYS[adapter.id as keyof typeof ADAPTER_DESCRIPTION_KEYS]);
  }
  return adapter.description;
}

export function formatDisplayBinaryPath(binaryPath: string): string {
  return binaryPath
    .replace(/^\/home\/[^/]+(?=\/)/, '~')
    .replace(/^\/Users\/[^/]+(?=\/)/, '~');
}

interface AdapterRowProps {
  adapter: DetectedAdapter;
}

function AdapterRow({ adapter }: AdapterRowProps) {
  const { locale, t } = useI18n();
  const { copied, copy } = useCopyFeedback(2000);
  const compactVersion = formatCompactAdapterVersion(adapter.name, adapter.version);
  const badges = getAdapterBadges(adapter);
  const displayPath = adapter.binaryPath ? formatDisplayBinaryPath(adapter.binaryPath) : null;
  const description = getLocalizedAdapterDescription(adapter, locale);

  return (
    <div
      data-testid={`adapter-card-${adapter.id}`}
      data-detected={adapter.detected ? 'true' : 'false'}
      className={`grid grid-cols-1 gap-2 px-4 py-2.5 transition hover:bg-[var(--bg-elevated)]/40 @[43rem]:grid-cols-[minmax(0,1.45fr)_4.75rem_minmax(0,1fr)_14.25rem] @[43rem]:items-center @[43rem]:gap-3 ${
        adapter.detected ? '' : 'opacity-65'
      }`}
    >
      {/* Col 1: Status dot, CLI name, and description */}
      <div className="flex min-w-0 items-start gap-2.5 @[43rem]:items-center">
        <span
          aria-hidden="true"
          className={`mt-1.5 h-2 w-2 shrink-0 rounded-full @[43rem]:mt-0 ${
            adapter.detected ? 'bg-emerald-500' : 'bg-zinc-500/40'
          }`}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-1.5">
            <span
              className={`text-xs font-medium wrap-anywhere ${
                adapter.detected ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'
              }`}
            >
              {adapter.name}
            </span>
            <span className="font-mono-code shrink-0 text-[0.625rem] text-[var(--text-faint)]">
              {adapter.command}
            </span>
          </div>
          <p className="text-[0.6875rem] wrap-anywhere text-[var(--text-muted)]">
            {description}
          </p>
        </div>
      </div>

      {/* Col 2: Normalized compact mono version */}
      <div className="min-w-0 pl-4 @[43rem]:pl-0">
        {adapter.detected ? (
          <span
            title={adapter.version ?? t('settings.adapters.detected')}
            className="font-mono-code tabular-nums block truncate text-[0.6875rem] text-[var(--text-secondary)]"
          >
            {compactVersion ?? t('settings.adapters.detected')}
          </span>
        ) : (
          <span className="text-[0.6875rem] text-[var(--text-faint)]">
            {t('settings.adapters.notFound')}
          </span>
        )}
      </div>

      {/* Col 3: Binary path with inline click-to-copy */}
      <div className="min-w-0 pl-4 @[43rem]:pl-0">
        {adapter.binaryPath ? (
          <button
            type="button"
            onClick={() => void copy(adapter.binaryPath!)}
            title={
              copied
                ? t('settings.adapters.copied')
                : t('settings.adapters.clickToCopy', { path: adapter.binaryPath })
            }
            className="group/path inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
          >
            <span className="font-mono-code truncate text-[0.6875rem] text-[var(--text-muted)] transition group-hover/path:text-[var(--text-primary)]">
              {displayPath}
            </span>
            {copied ? (
              <span className="inline-flex shrink-0 items-center gap-0.5 text-[0.625rem] font-medium text-emerald-600 dark:text-emerald-400">
                <Check className="h-3 w-3" aria-hidden="true" />
                <span>{t('settings.adapters.copied')}</span>
              </span>
            ) : (
              <Copy
                aria-hidden="true"
                className="h-3 w-3 shrink-0 text-[var(--text-faint)] opacity-0 transition group-hover/path:opacity-100 group-focus-visible/path:opacity-100"
              />
            )}
          </button>
        ) : (
          <span className="font-mono-code text-[0.6875rem] text-[var(--text-faint)]">—</span>
        )}
      </div>

      {/* Col 4: Capability pills */}
      <div className="flex flex-wrap items-center gap-1 pl-4 @[43rem]:justify-end @[43rem]:pl-0">
        {badges.length > 0 ? (
          badges.map((badge) => (
            <span
              key={badge.id}
              className="whitespace-nowrap rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-secondary)]"
            >
              {badge.label}
            </span>
          ))
        ) : (
          <span className="whitespace-nowrap rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-muted)]">
            pty
          </span>
        )}
      </div>
    </div>
  );
}

export function AdaptersSection() {
  const { t } = useI18n();
  const adapters = useAppStore((s) => s.adapters);
  const adaptersLoading = useAppStore((s) => s.adaptersLoading);
  const adaptersError = useAppStore((s) => s.adaptersError);
  const daemonUrl = useAppStore((s) => s.daemonUrl);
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
    <section id="settings-adapters" data-testid="adapters-section" className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_12rem]">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold leading-6 tracking-[-0.02em] text-[var(--text-primary)]">
              {t('settings.tab.adapters')}
            </h3>
            {(adapters.length > 0 || (!adaptersLoading && !adaptersError)) && (
            <span className="font-mono-code tabular-nums rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.6875rem] font-medium text-[var(--text-secondary)]">
              {t('settings.adapters.detectedCount', {
                detected: detectedCount,
                total: adapters.length,
              })}
            </span>
            )}
          </div>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            {t('settings.adapters.subtitle')}
          </p>
        </div>

        <button
          type="button"
          data-testid="rescan-adapters-button"
          disabled={adaptersLoading}
          onClick={() => void fetchAdapters(true)}
          className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 text-[var(--text-muted)] ${adaptersLoading ? 'animate-spin' : ''}`}
          />
          <span>
            {adaptersLoading ? t('settings.adapters.scanning') : t('settings.adapters.rescan')}
          </span>
        </button>
      </div>

      {adaptersError && (
        <div role="alert" className="space-y-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-[var(--text-primary)]">
          <p className="font-medium">{t('settings.adapters.loadError')}</p>
          <p className="[overflow-wrap:anywhere]">{adaptersError} {adapters.length > 0 && t('settings.cachedList')}</p>
        </div>
      )}

      <div className="@container divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="hidden bg-[var(--bg-elevated)]/50 px-4 py-2 text-[0.625rem] font-medium uppercase tracking-wider text-[var(--text-muted)] @[43rem]:grid @[43rem]:grid-cols-[minmax(0,1.45fr)_4.75rem_minmax(0,1fr)_14.25rem] @[43rem]:gap-3">
          <span className="pl-[1.125rem]">{t('settings.adapters.colRuntime')}</span>
          <span>{t('settings.adapters.colVersion')}</span>
          <span>{t('settings.adapters.colBinaryPath')}</span>
          <span className="text-right">{t('settings.adapters.colCapabilities')}</span>
        </div>

        {sortedAdapters.map((adapter) => (
          <AdapterRow key={adapter.id} adapter={adapter} />
        ))}

        {sortedAdapters.length === 0 && (adaptersLoading || !adaptersError) && (
          <div role="status" className="px-4 py-6 text-center text-xs text-[var(--text-muted)]">
            {adaptersLoading ? t('settings.adapters.scanning') : t('settings.adapters.empty')}
          </div>
        )}
      </div>

      <CliInstallCard key={daemonUrl} />
    </section>
  );
}
