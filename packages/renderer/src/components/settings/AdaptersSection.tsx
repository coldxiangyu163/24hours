import { useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Pin,
  PinOff,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import { DEFAULT_CLI_ADAPTERS } from '@24hours/shared';
import { translate, useI18n, type Locale, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import {
  DEFAULT_ADAPTER_PREFERENCES,
  arrangeAdapters,
  hasCustomAdapterPreferences,
} from '../../utils/adapterPreferences';
import { getAdapterBadges, type AdapterBadge, type DetectedAdapter } from '../../utils/format';
import { CliBrandIcon } from '../common/CliBrandIcon';
import { CopyButton, CopyablePath } from '../common/CopyButton';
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
} as const satisfies Record<string, TranslationKey>;

const ADAPTER_INSTALL_HINT_KEYS = {
  claude: 'settings.adapters.install.claude',
  codex: 'settings.adapters.install.codex',
  opencode: 'settings.adapters.install.opencode',
  agy: 'settings.adapters.install.agy',
  omp: 'settings.adapters.install.omp',
  pi: 'settings.adapters.install.pi',
  gemini: 'settings.adapters.install.gemini',
  shell: 'settings.adapters.install.shell',
} as const satisfies Record<string, TranslationKey>;

const ADAPTER_INSTALL_COMMANDS: Readonly<Partial<Record<string, string>>> = {
  claude: 'npm install -g @anthropic-ai/claude-code',
  codex: 'npm install -g @openai/codex',
  opencode: 'curl -fsSL https://opencode.ai/install | bash',
  omp: 'npm install -g @oh-my-pi/pi-coding-agent',
  pi: 'npm install -g @earendil-works/pi-coding-agent',
  gemini: 'npm install -g @google/gemini-cli',
};

const CAPABILITY_DESC_KEYS: Readonly<Record<AdapterBadge['id'] | 'pty', TranslationKey>> = {
  hooks: 'settings.adapters.cap.hooks',
  resume: 'settings.adapters.cap.resume',
  osc: 'settings.adapters.cap.osc',
  readOnly: 'settings.adapters.cap.readOnly',
  pty: 'settings.adapters.cap.pty',
};

const CAPABILITY_SEARCH_ALIASES: Readonly<Record<AdapterBadge['id'], string>> = {
  hooks: 'hooks',
  resume: 'resume',
  osc: 'osc-7501',
  readOnly: 'read-only',
};

export function getLocalizedAdapterDescription(
  adapter: Pick<DetectedAdapter, 'id' | 'description'>,
  locale: Locale,
): string {
  if (!Object.hasOwn(DEFAULT_CLI_ADAPTERS, adapter.id)) return adapter.description;
  const preset = DEFAULT_CLI_ADAPTERS[adapter.id as keyof typeof ADAPTER_DESCRIPTION_KEYS];
  const current = adapter.description.trim();
  if (!current || current === preset.description) {
    return translate(
      locale,
      ADAPTER_DESCRIPTION_KEYS[adapter.id as keyof typeof ADAPTER_DESCRIPTION_KEYS],
    );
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
  isPinned: boolean;
  isExpanded: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onToggleExpand: () => void;
  onTogglePin: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onHide: () => void;
}

const ROW_ICON_BTN_CLASS =
  'focus-ring inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-30';

function AdapterRow({
  adapter,
  isPinned,
  isExpanded,
  canMoveUp,
  canMoveDown,
  onToggleExpand,
  onTogglePin,
  onMoveUp,
  onMoveDown,
  onHide,
}: AdapterRowProps) {
  const { locale, t } = useI18n();
  const compactVersion = formatCompactAdapterVersion(adapter.name, adapter.version);
  const badges = getAdapterBadges(adapter, locale);
  const displayPath = adapter.binaryPath ? formatDisplayBinaryPath(adapter.binaryPath) : null;
  const description = getLocalizedAdapterDescription(adapter, locale);
  const installHintKey = Object.hasOwn(ADAPTER_INSTALL_HINT_KEYS, adapter.id)
    ? ADAPTER_INSTALL_HINT_KEYS[adapter.id as keyof typeof ADAPTER_INSTALL_HINT_KEYS]
    : undefined;
  const installCommand = ADAPTER_INSTALL_COMMANDS[adapter.id];
  const detailsId = `adapter-details-${adapter.id}`;

  const capabilityEntries: readonly { id: AdapterBadge['id'] | 'pty'; label: string; tip: string }[] =
    badges.length > 0
      ? badges.map((badge) => ({
          id: badge.id,
          label: badge.label,
          tip: t(CAPABILITY_DESC_KEYS[badge.id]),
        }))
      : [{ id: 'pty', label: translate(locale, 'fmt.adapterBadge.pty'), tip: t(CAPABILITY_DESC_KEYS.pty) }];

  const pinLabel = isPinned ? t('settings.adapters.unpin') : t('settings.adapters.pin');

  return (
    <div
      data-testid={`adapter-card-${adapter.id}`}
      data-detected={adapter.detected ? 'true' : 'false'}
      data-pinned={isPinned ? 'true' : 'false'}
      data-expanded={isExpanded ? 'true' : 'false'}
      className={`transition-colors ${
        isExpanded ? 'bg-[var(--bg-elevated)]/25' : ''
      } ${adapter.detected ? '' : 'opacity-80 forced-colors:opacity-100'}`}
    >
      {/* Clean compact primary row */}
      <div className="group/adapter flex items-center gap-1.5 px-3 py-2 transition-colors hover:bg-[var(--bg-elevated)]/45 sm:px-4">
        <button
          type="button"
          data-testid={`adapter-toggle-${adapter.id}`}
          aria-expanded={isExpanded}
          aria-controls={isExpanded ? detailsId : undefined}
          aria-label={t('settings.adapters.expandDetails', { name: adapter.name })}
          onClick={onToggleExpand}
          className="focus-ring flex min-h-11 min-w-0 flex-1 cursor-pointer items-center justify-between gap-3 rounded-lg py-0.5 text-left sm:min-h-9"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <CliBrandIcon
              id={adapter.id}
              size="md"
              framed
              status={adapter.detected ? 'detected' : 'missing'}
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                <span
                  className={`truncate text-[0.8125rem] font-medium leading-5 ${
                    adapter.detected ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'
                  }`}
                >
                  {adapter.name}
                </span>
                <span className="font-mono-code shrink-0 text-[0.6875rem] text-[var(--text-faint)]">
                  {adapter.command}
                </span>
                {isPinned && (
                  <span
                    data-testid={`adapter-pinned-badge-${adapter.id}`}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-px text-[0.625rem] font-medium leading-4 text-[var(--accent-fg)] forced-colors:border-[Highlight]"
                  >
                    <Pin className="h-2.5 w-2.5" aria-hidden="true" />
                    <span>{t('settings.adapters.pinnedBadge')}</span>
                  </span>
                )}
              </div>
              {!isExpanded && (
                <p className="mt-0.5 hidden truncate text-[0.6875rem] text-[var(--text-muted)] @[34rem]:block">
                  {description}
                </p>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {adapter.detected ? (
              <span
                title={adapter.version ?? t('settings.adapters.detected')}
                className="font-mono-code tabular-nums max-w-[7.5rem] truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/75 px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--text-secondary)]"
              >
                {compactVersion ?? t('settings.adapters.detected')}
              </span>
            ) : (
              <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 px-2 py-0.5 text-[0.6875rem] text-[var(--text-faint)]">
                {t('settings.adapters.notFound')}
              </span>
            )}
          </div>
        </button>

        {/* Desktop row-end personalization actions + expand chevron */}
        <div className="flex shrink-0 items-center gap-0.5">
          <div className="hidden w-[7.25rem] items-center justify-end gap-0.5 @[34rem]:inline-flex">
            <button
              type="button"
              data-testid={`adapter-pin-${adapter.id}`}
              aria-pressed={isPinned}
              aria-label={`${pinLabel} · ${adapter.name}`}
              title={pinLabel}
              onClick={onTogglePin}
              className={`${ROW_ICON_BTN_CLASS} ${
                isPinned
                  ? 'text-[var(--accent-fg)]'
                  : 'opacity-55 group-hover/adapter:opacity-100 focus-visible:opacity-100'
              }`}
            >
              {isPinned ? (
                <PinOff className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Pin className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </button>

            {(canMoveUp || canMoveDown) && (
              <>
                <button
                  type="button"
                  data-testid={`adapter-move-up-${adapter.id}`}
                  disabled={!canMoveUp}
                  aria-label={`${t('settings.adapters.moveUp')} · ${adapter.name}`}
                  title={t('settings.adapters.moveUp')}
                  onClick={onMoveUp}
                  className={`${ROW_ICON_BTN_CLASS} opacity-55 group-hover/adapter:opacity-100 focus-visible:opacity-100`}
                >
                  <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  data-testid={`adapter-move-down-${adapter.id}`}
                  disabled={!canMoveDown}
                  aria-label={`${t('settings.adapters.moveDown')} · ${adapter.name}`}
                  title={t('settings.adapters.moveDown')}
                  onClick={onMoveDown}
                  className={`${ROW_ICON_BTN_CLASS} opacity-55 group-hover/adapter:opacity-100 focus-visible:opacity-100`}
                >
                  <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </>
            )}

            <button
              type="button"
              data-testid={`adapter-hide-${adapter.id}`}
              aria-label={`${t('settings.adapters.hide')} · ${adapter.name}`}
              title={t('settings.adapters.hide')}
              onClick={onHide}
              className={`${ROW_ICON_BTN_CLASS} opacity-55 group-hover/adapter:opacity-100 focus-visible:opacity-100`}
            >
              <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          <button
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            onClick={onToggleExpand}
            className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <ChevronDown
              className={`h-4 w-4 transition-transform duration-150 ${
                isExpanded ? 'rotate-180' : ''
              }`}
            />
          </button>
        </div>
      </div>

      {/* Progressive-disclosure details drawer (mounted only when expanded for clean Tab order) */}
      {isExpanded && (
        <div
          id={detailsId}
          data-testid={`adapter-details-${adapter.id}`}
          className="space-y-3 border-t border-[var(--border-subtle)]/70 bg-[var(--bg-elevated)]/25 px-3.5 py-3.5 sm:px-4 @[34rem]:pl-[3.75rem]"
        >
          <p className="text-xs leading-relaxed text-[var(--text-secondary)] [overflow-wrap:anywhere]">
            {description}
          </p>

          {/* Executable path or friendly install guide */}
          {adapter.detected && adapter.binaryPath && displayPath ? (
            <div className="space-y-1">
              <div className="text-[0.625rem] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {t('settings.adapters.binaryPathLabel')}
              </div>
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
                <CopyablePath
                  fullPath={adapter.binaryPath}
                  displayPath={displayPath}
                  copyTitle={t('settings.adapters.clickToCopy', { path: adapter.binaryPath })}
                  copiedLabel={t('settings.adapters.copied')}
                  testIdPrefix={`adapter-path-${adapter.id}`}
                  textClassName="text-[var(--text-primary)]"
                />
              </div>
            </div>
          ) : (
            <div
              data-testid={`adapter-install-guide-${adapter.id}`}
              className="space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5"
            >
              <div className="text-[0.625rem] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {t('settings.adapters.installGuideLabel')}
              </div>
              {installHintKey && (
                <p className="text-[0.6875rem] leading-snug text-[var(--text-secondary)]">
                  {t(installHintKey)}
                </p>
              )}
              {installCommand && (
                <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2.5 py-1">
                  <code className="font-mono-code min-w-0 truncate select-text text-[0.6875rem] text-[var(--text-primary)]">
                    {installCommand}
                  </code>
                  <CopyButton
                    text={installCommand}
                    size="xs"
                    variant="ghost"
                    data-testid={`adapter-install-copy-${adapter.id}`}
                    className="h-auto min-h-11 min-w-11 justify-center px-3 sm:min-h-7 sm:min-w-7 sm:px-2 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
                  />
                </div>
              )}
            </div>
          )}

          {/* Capability badges with human-readable tooltip + concise explanation */}
          <div className="space-y-1.5">
            <div className="text-[0.625rem] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              {t('settings.adapters.capabilitiesLabel')}
            </div>
            <div className="grid grid-cols-1 gap-1.5 @[36rem]:grid-cols-2">
              {capabilityEntries.map((cap) => (
                <div
                  key={cap.id}
                  title={cap.tip}
                  data-testid={`adapter-cap-${adapter.id}-${cap.id}`}
                  className="flex items-start gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/85 px-2.5 py-1.5"
                >
                  <span className="font-mono-code mt-0.5 shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium leading-none text-[var(--text-primary)]">
                    {cap.label}
                  </span>
                  <span className="min-w-0 text-[0.6875rem] leading-snug text-[var(--text-muted)]">
                    {cap.tip}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* Narrow / touch personalization bar (44px touch targets) */}
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5 @[34rem]:hidden">
            <button
              type="button"
              data-testid={`adapter-mobile-pin-${adapter.id}`}
              aria-pressed={isPinned}
              onClick={onTogglePin}
              className={`focus-ring inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition ${
                isPinned
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-fg)]'
                  : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
              }`}
            >
              {isPinned ? (
                <PinOff className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Pin className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{pinLabel}</span>
            </button>

            {(canMoveUp || canMoveDown) && (
              <>
                <button
                  type="button"
                  data-testid={`adapter-mobile-move-up-${adapter.id}`}
                  disabled={!canMoveUp}
                  onClick={onMoveUp}
                  className="focus-ring inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('settings.adapters.moveUp')}</span>
                </button>
                <button
                  type="button"
                  data-testid={`adapter-mobile-move-down-${adapter.id}`}
                  disabled={!canMoveDown}
                  onClick={onMoveDown}
                  className="focus-ring inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('settings.adapters.moveDown')}</span>
                </button>
              </>
            )}

            <button
              type="button"
              data-testid={`adapter-mobile-hide-${adapter.id}`}
              onClick={onHide}
              className="focus-ring inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            >
              <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('settings.adapters.hide')}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

interface HiddenAdapterRowProps {
  adapter: DetectedAdapter;
  onRestore: () => void;
}

function HiddenAdapterRow({ adapter, onRestore }: HiddenAdapterRowProps) {
  const { t } = useI18n();
  const compactVersion = formatCompactAdapterVersion(adapter.name, adapter.version);

  return (
    <div
      data-testid={`adapter-card-${adapter.id}`}
      data-detected={adapter.detected ? 'true' : 'false'}
      data-hidden="true"
      className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 opacity-80 transition hover:bg-[var(--bg-elevated)]/40 forced-colors:opacity-100 sm:px-4"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <CliBrandIcon
          id={adapter.id}
          size="md"
          framed
          status={adapter.detected ? 'detected' : 'missing'}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <span className="truncate text-xs font-medium text-[var(--text-secondary)]">
              {adapter.name}
            </span>
            <span className="font-mono-code shrink-0 text-[0.6875rem] text-[var(--text-faint)]">
              {adapter.command}
            </span>
            <span className="font-mono-code shrink-0 text-[0.625rem] text-[var(--text-faint)]">
              {adapter.detected
                ? (compactVersion ?? t('settings.adapters.detected'))
                : t('settings.adapters.notFound')}
            </span>
          </div>
        </div>
      </div>

      <button
        type="button"
        data-testid={`adapter-restore-${adapter.id}`}
        onClick={onRestore}
        className="focus-ring inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] sm:min-h-7 sm:px-2.5"
      >
        <Eye className="h-3.5 w-3.5 text-[var(--text-muted)]" aria-hidden="true" />
        <span>{t('settings.adapters.restore')}</span>
      </button>
    </div>
  );
}

export interface AdaptersSectionProps {
  initialExpandedIds?: readonly string[];
}

export function AdaptersSection({ initialExpandedIds }: AdaptersSectionProps = {}) {
  const { locale, t } = useI18n();
  const adapters = useAppStore((s) => s.adapters);
  const adaptersLoading = useAppStore((s) => s.adaptersLoading);
  const adaptersError = useAppStore((s) => s.adaptersError);
  const adapterPreferences = useAppStore(
    (s) => s.adapterPreferences ?? DEFAULT_ADAPTER_PREFERENCES,
  );
  const togglePinAdapter = useAppStore((s) => s.togglePinAdapter);
  const moveAdapterOrder = useAppStore((s) => s.moveAdapterOrder);
  const setAdapterHidden = useAppStore((s) => s.setAdapterHidden);
  const resetAdapterPreferences = useAppStore((s) => s.resetAdapterPreferences);
  const daemonUrl = useAppStore((s) => s.daemonUrl);
  const fetchAdapters = useAppStore((s) => s.fetchAdapters);

  const [searchQuery, setSearchQuery] = useState('');
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(
    () => new Set(initialExpandedIds ?? []),
  );
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const [searchHiddenOverride, setSearchHiddenOverride] = useState<{
    query: string;
    open: boolean;
  } | null>(null);

  const detectedCount = adapters.filter((a) => a.detected).length;
  const hasCustomPrefs = hasCustomAdapterPreferences(adapterPreferences);

  const arranged = useMemo(
    () => arrangeAdapters(adapters, adapterPreferences),
    [adapters, adapterPreferences],
  );

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const hasSearch = trimmedQuery.length > 0;

  const matchesSearch = (adapter: DetectedAdapter): boolean => {
    if (!hasSearch) return true;
    const desc = getLocalizedAdapterDescription(adapter, locale);
    const badges = getAdapterBadges(adapter, locale);
    const capText =
      badges.length > 0
        ? badges
            .map((b) => `${b.id} ${CAPABILITY_SEARCH_ALIASES[b.id]} ${b.label}`)
            .join(' ')
        : `pty ${translate(locale, 'fmt.adapterBadge.pty')}`;
    const haystack = `${adapter.name} ${adapter.id} ${adapter.command} ${desc} ${capText}`.toLowerCase();
    return haystack.includes(trimmedQuery);
  };

  const visibleActive = useMemo(
    () => arranged.active.filter(matchesSearch),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [arranged.active, trimmedQuery, locale],
  );
  const visibleUndetected = useMemo(
    () => arranged.undetected.filter(matchesSearch),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [arranged.undetected, trimmedQuery, locale],
  );
  const visibleHidden = useMemo(
    () => arranged.hidden.filter(matchesSearch),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [arranged.hidden, trimmedQuery, locale],
  );

  const totalMatches = visibleActive.length + visibleUndetected.length + visibleHidden.length;
  const effectiveHiddenOpen = hasSearch
    ? searchHiddenOverride?.query === trimmedQuery
      ? searchHiddenOverride.open
      : hiddenOpen || visibleHidden.length > 0
    : hiddenOpen;

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderGroupRows = (group: readonly DetectedAdapter[]) => {
    const groupIds = group.map((a) => a.id);
    const pinnedInGroup = groupIds.filter((id) => arranged.pinnedSet.has(id));
    const unpinnedInGroup = groupIds.filter((id) => !arranged.pinnedSet.has(id));

    return group.map((adapter) => {
      const isPinned = arranged.pinnedSet.has(adapter.id);
      const partition = isPinned ? pinnedInGroup : unpinnedInGroup;
      const partIdx = partition.indexOf(adapter.id);
      const canMoveUp = !hasSearch && partIdx > 0;
      const canMoveDown = !hasSearch && partIdx >= 0 && partIdx < partition.length - 1;

      return (
        <AdapterRow
          key={adapter.id}
          adapter={adapter}
          isPinned={isPinned}
          isExpanded={expandedIds.has(adapter.id)}
          canMoveUp={canMoveUp}
          canMoveDown={canMoveDown}
          onToggleExpand={() => toggleExpanded(adapter.id)}
          onTogglePin={() => togglePinAdapter(adapter.id)}
          onMoveUp={() => moveAdapterOrder(adapter.id, 'up', groupIds)}
          onMoveDown={() => moveAdapterOrder(adapter.id, 'down', groupIds)}
          onHide={() => {
            setExpandedIds((prev) => {
              if (!prev.has(adapter.id)) return prev;
              const next = new Set(prev);
              next.delete(adapter.id);
              return next;
            });
            setAdapterHidden(adapter.id, true);
          }}
        />
      );
    });
  };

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

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {hasCustomPrefs && (
            <button
              type="button"
              data-testid="adapters-reset-prefs-btn"
              onClick={() => {
                resetAdapterPreferences();
                setHiddenOpen(false);
                setSearchHiddenOverride(null);
              }}
              className="focus-ring inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] sm:min-h-8"
            >
              <RotateCcw className="h-3.5 w-3.5 text-[var(--text-muted)]" aria-hidden="true" />
              <span>{t('settings.adapters.resetOrder')}</span>
            </button>
          )}

          <button
            type="button"
            data-testid="rescan-adapters-button"
            disabled={adaptersLoading}
            onClick={() => void fetchAdapters(true)}
            className="focus-ring inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
          >
            <RefreshCw
              aria-hidden="true"
              className={`h-3.5 w-3.5 text-[var(--text-muted)] ${adaptersLoading ? 'animate-spin' : ''}`}
            />
            <span>
              {adaptersLoading ? t('settings.adapters.scanning') : t('settings.adapters.rescan')}
            </span>
          </button>
        </div>
      </div>

      {adaptersError && (
        <div
          role="alert"
          className="space-y-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-[var(--text-primary)]"
        >
          <p className="font-medium">{t('settings.adapters.loadError')}</p>
          <p className="[overflow-wrap:anywhere]">
            {adaptersError} {adapters.length > 0 && t('settings.cachedList')}
          </p>
        </div>
      )}

      {/* Compact search / quick filter bar */}
      {adapters.length > 0 && (
        <div className="flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 focus-within:border-[var(--accent-fg)] focus-within:ring-2 focus-within:ring-[var(--accent-soft)]">
          <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
          <input
            type="text"
            data-testid="adapters-search-input"
            aria-label={t('settings.adapters.searchPlaceholder')}
            placeholder={t('settings.adapters.searchPlaceholder')}
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            className="min-h-8 min-w-0 flex-1 bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus-visible:outline-none sm:min-h-6"
          />
          {searchQuery && (
            <button
              type="button"
              data-testid="adapters-search-clear"
              aria-label={t('settings.adapters.clearSearch')}
              onClick={() => setSearchQuery('')}
              className="focus-ring inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] sm:min-h-7 sm:min-w-7 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {/* Main CLI workbench card */}
      <div className="@container divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        {/* Primary detected CLIs */}
        {visibleActive.length > 0 && renderGroupRows(visibleActive)}

        {/* Gentle undetected group */}
        {visibleUndetected.length > 0 && (
          <div data-testid="adapters-undetected-group" className="divide-y divide-[var(--border-subtle)]">
            <div className="flex items-center justify-between bg-[var(--bg-elevated)]/45 px-4 py-1.5 text-[0.6875rem] font-medium text-[var(--text-muted)]">
              <span>
                {t('settings.adapters.groupUndetected', { count: visibleUndetected.length })}
              </span>
            </div>
            {renderGroupRows(visibleUndetected)}
          </div>
        )}

        {/* Default-collapsed Hidden CLIs disclosure */}
        {visibleHidden.length > 0 && (
          <div data-testid="adapters-hidden-group">
            <button
              type="button"
              data-testid="adapters-hidden-toggle"
              aria-expanded={effectiveHiddenOpen}
              aria-controls={effectiveHiddenOpen ? 'adapters-hidden-list' : undefined}
              onClick={() => {
                const nextOpen = !effectiveHiddenOpen;
                if (hasSearch) {
                  setSearchHiddenOverride({ query: trimmedQuery, open: nextOpen });
                } else {
                  setHiddenOpen(nextOpen);
                }
              }}
              className="focus-ring-inset flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 bg-[var(--bg-elevated)]/45 px-4 py-2 text-left text-[0.6875rem] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--text-secondary)] sm:min-h-8"
            >
              <span className="inline-flex items-center gap-1.5">
                <EyeOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {t('settings.adapters.groupHidden', { count: visibleHidden.length })}
                </span>
              </span>
              <ChevronRight
                aria-hidden="true"
                className={`h-3.5 w-3.5 shrink-0 transition-transform duration-150 ${
                  effectiveHiddenOpen ? 'rotate-90' : ''
                }`}
              />
            </button>

            {effectiveHiddenOpen && (
              <div
                id="adapters-hidden-list"
                data-testid="adapters-hidden-list"
                className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)]/15"
              >
                <p className="px-4 py-2 text-[0.6875rem] text-[var(--text-faint)]">
                  {t('settings.adapters.groupHiddenHint')}
                </p>
                {visibleHidden.map((adapter) => (
                  <HiddenAdapterRow
                    key={adapter.id}
                    adapter={adapter}
                    onRestore={() => setAdapterHidden(adapter.id, false)}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {/* No search matches */}
        {adapters.length > 0 && hasSearch && totalMatches === 0 && (
          <div
            data-testid="adapters-no-matches"
            className="flex flex-col items-center justify-center gap-2 px-4 py-7 text-center"
          >
            <p className="text-xs text-[var(--text-muted)]">
              {t('settings.adapters.noMatches', { query: searchQuery.trim() })}
            </p>
            <button
              type="button"
              data-testid="adapters-reset-filter-btn"
              onClick={() => setSearchQuery('')}
              className="focus-ring inline-flex min-h-9 cursor-pointer items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)] sm:min-h-7"
            >
              {t('settings.adapters.resetFilter')}
            </button>
          </div>
        )}

        {/* Empty / initial scan */}
        {adapters.length === 0 && (adaptersLoading || !adaptersError) && (
          <div role="status" className="px-4 py-6 text-center text-xs text-[var(--text-muted)]">
            {adaptersLoading ? t('settings.adapters.scanning') : t('settings.adapters.empty')}
          </div>
        )}
      </div>

      <CliInstallCard key={daemonUrl} />
    </section>
  );
}
