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
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { SearchInput } from '../ui/input';
import { Notice } from '../ui/notice';
import { PageHeader, SectionLabel } from '../ui/page-header';
import { Spinner } from '../ui/spinner';
import { ToggleButton } from '../ui/toggle-button';
import { Tooltip } from '../ui/tooltip';
import { CliInstallCard } from './CliInstallCard';
import { settingsToolbarClass, settingsToolbarEndClass } from './settingsStyles';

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

// 行尾的个性化操作平时淡一些，悬停整行或键盘聚焦时完全显示
const ROW_ACTION_REVEAL = 'opacity-55 group-hover/adapter:opacity-100 focus-visible:opacity-100';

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
          aria-controls={detailsId}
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
                  className={`truncate text-13 font-medium ${
                    adapter.detected ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'
                  }`}
                >
                  {adapter.name}
                </span>
                <span className="font-mono-code shrink-0 text-11 text-[var(--text-faint)]">
                  {adapter.command}
                </span>
                {isPinned && (
                  <Badge data-testid={`adapter-pinned-badge-${adapter.id}`}>
                    <Pin aria-hidden="true" />
                    <span>{t('settings.adapters.pinnedBadge')}</span>
                  </Badge>
                )}
              </div>
              {!isExpanded && (
                <p className="mt-0.5 hidden truncate text-12 text-[var(--text-muted)] @[34rem]:block">
                  {description}
                </p>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {adapter.detected ? (
              <Badge className="max-w-[7.5rem]">
                <span title={adapter.version ?? t('settings.adapters.detected')} className="truncate tabular-nums">
                  {compactVersion ?? t('settings.adapters.detected')}
                </span>
              </Badge>
            ) : (
              <Badge>{t('settings.adapters.notFound')}</Badge>
            )}
          </div>
        </button>

        {/* Desktop row-end personalization actions + expand chevron */}
        <div className="flex shrink-0 items-center gap-0.5">
          <div className="hidden w-[7.25rem] items-center justify-end gap-0.5 @[34rem]:inline-flex">
            <Tooltip content={pinLabel}>
              <ToggleButton
                iconOnly
                pressed={isPinned}
                data-testid={`adapter-pin-${adapter.id}`}
                aria-label={`${pinLabel} · ${adapter.name}`}
                onClick={onTogglePin}
                className={isPinned ? undefined : ROW_ACTION_REVEAL}
              >
                {isPinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
              </ToggleButton>
            </Tooltip>

            {(canMoveUp || canMoveDown) && (
              <>
                <Tooltip content={t('settings.adapters.moveUp')}>
                  <Button
                    iconOnly
                    data-testid={`adapter-move-up-${adapter.id}`}
                    disabled={!canMoveUp}
                    aria-label={`${t('settings.adapters.moveUp')} · ${adapter.name}`}
                    onClick={onMoveUp}
                    className={ROW_ACTION_REVEAL}
                  >
                    <ArrowUp aria-hidden="true" />
                  </Button>
                </Tooltip>
                <Tooltip content={t('settings.adapters.moveDown')}>
                  <Button
                    iconOnly
                    data-testid={`adapter-move-down-${adapter.id}`}
                    disabled={!canMoveDown}
                    aria-label={`${t('settings.adapters.moveDown')} · ${adapter.name}`}
                    onClick={onMoveDown}
                    className={ROW_ACTION_REVEAL}
                  >
                    <ArrowDown aria-hidden="true" />
                  </Button>
                </Tooltip>
              </>
            )}

            <Tooltip content={t('settings.adapters.hide')}>
              <Button
                iconOnly
                data-testid={`adapter-hide-${adapter.id}`}
                aria-label={`${t('settings.adapters.hide')} · ${adapter.name}`}
                onClick={onHide}
                className={ROW_ACTION_REVEAL}
              >
                <EyeOff aria-hidden="true" />
              </Button>
            </Tooltip>
          </div>

          {/* 鼠标用的展开箭头：键盘和读屏走左侧的展开按钮，这里不进 Tab 顺序 */}
          <Button iconOnly tabIndex={-1} aria-hidden="true" onClick={onToggleExpand}>
            <ChevronDown
              className={`transition-transform duration-150 ease-[var(--ease)] ${isExpanded ? 'rotate-180' : ''}`}
            />
          </Button>
        </div>
      </div>

      {/* Progressive-disclosure details drawer (mounted only when expanded for clean Tab order) */}
      {isExpanded && (
        <div
          id={detailsId}
          data-testid={`adapter-details-${adapter.id}`}
          className="space-y-3 border-t border-[var(--border-subtle)]/70 bg-[var(--bg-elevated)]/25 px-3.5 py-3.5 sm:px-4 @[34rem]:pl-[3.75rem]"
        >
          <p className="text-12 text-[var(--text-secondary)] [overflow-wrap:anywhere]">
            {description}
          </p>

          {/* Executable path or friendly install guide */}
          {adapter.detected && adapter.binaryPath && displayPath ? (
            <div className="space-y-1">
              <SectionLabel as="p">{t('settings.adapters.binaryPathLabel')}</SectionLabel>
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
              <SectionLabel as="p">{t('settings.adapters.installGuideLabel')}</SectionLabel>
              {installHintKey && (
                <p className="text-12 text-[var(--text-secondary)]">
                  {t(installHintKey)}
                </p>
              )}
              {installCommand && (
                <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2.5 py-1">
                  <code className="font-mono-code min-w-0 truncate select-text text-12 text-[var(--text-primary)]">
                    {installCommand}
                  </code>
                  <CopyButton
                    text={installCommand}
                    size="sm"
                    variant="secondary"
                    data-testid={`adapter-install-copy-${adapter.id}`}
                  />
                </div>
              )}
            </div>
          )}

          {/* Capability badges with human-readable tooltip + concise explanation */}
          <div className="space-y-1.5">
            <SectionLabel as="p">{t('settings.adapters.capabilitiesLabel')}</SectionLabel>
            <div className="grid grid-cols-1 gap-1.5 @[36rem]:grid-cols-2">
              {capabilityEntries.map((cap) => (
                <div
                  key={cap.id}
                  title={cap.tip}
                  data-testid={`adapter-cap-${adapter.id}-${cap.id}`}
                  className="flex items-start gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/85 px-2.5 py-1.5"
                >
                  <Badge>{cap.label}</Badge>
                  <span className="min-w-0 text-12 text-[var(--text-muted)]">
                    {cap.tip}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* 窄栏里行尾的操作收起，放到详情底部；触屏点击区由 Button 统一放大到 44 */}
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5 @[34rem]:hidden">
            <ToggleButton
              size="lg"
              pressed={isPinned}
              data-testid={`adapter-mobile-pin-${adapter.id}`}
              onClick={onTogglePin}
            >
              {isPinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
              <span>{pinLabel}</span>
            </ToggleButton>

            {(canMoveUp || canMoveDown) && (
              <>
                <Button
                  size="lg"
                  data-testid={`adapter-mobile-move-up-${adapter.id}`}
                  disabled={!canMoveUp}
                  onClick={onMoveUp}
                >
                  <ArrowUp aria-hidden="true" />
                  <span>{t('settings.adapters.moveUp')}</span>
                </Button>
                <Button
                  size="lg"
                  data-testid={`adapter-mobile-move-down-${adapter.id}`}
                  disabled={!canMoveDown}
                  onClick={onMoveDown}
                >
                  <ArrowDown aria-hidden="true" />
                  <span>{t('settings.adapters.moveDown')}</span>
                </Button>
              </>
            )}

            <Button size="lg" data-testid={`adapter-mobile-hide-${adapter.id}`} onClick={onHide}>
              <EyeOff aria-hidden="true" />
              <span>{t('settings.adapters.hide')}</span>
            </Button>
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
      className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 opacity-80 transition-colors hover:bg-[var(--bg-elevated)]/40 forced-colors:opacity-100 sm:px-4"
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
            <span className="truncate text-12 font-medium text-[var(--text-secondary)]">
              {adapter.name}
            </span>
            <span className="font-mono-code shrink-0 text-11 text-[var(--text-faint)]">
              {adapter.command}
            </span>
            {adapter.detected && compactVersion ? (
              <span className="font-mono-code shrink-0 text-11 text-[var(--text-faint)]">{compactVersion}</span>
            ) : (
              <span className="shrink-0 text-12 text-[var(--text-faint)]">
                {adapter.detected ? t('settings.adapters.detected') : t('settings.adapters.notFound')}
              </span>
            )}
          </div>
        </div>
      </div>

      <Button data-testid={`adapter-restore-${adapter.id}`} onClick={onRestore}>
        <Eye aria-hidden="true" />
        <span>{t('settings.adapters.restore')}</span>
      </Button>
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
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            {t('settings.tab.adapters')}
            {(adapters.length > 0 || (!adaptersLoading && !adaptersError)) && (
              <Badge>
                {t('settings.adapters.detectedCount', {
                  detected: detectedCount,
                  total: adapters.length,
                })}
              </Badge>
            )}
          </span>
        }
        subtitle={t('settings.adapters.subtitle')}
      />

      {adaptersError && (
        // 读不到时还显示缓存的列表，所以用 warn；它是这次操作的错误，仍立即播报
        <Notice tone="warn" role="alert" title={t('settings.adapters.loadError')}>
          <p className="[overflow-wrap:anywhere]">
            {adaptersError} {adapters.length > 0 && t('settings.cachedList')}
          </p>
        </Notice>
      )}

      {/* 列表工具栏：左边搜索（有 CLI 时才显示），右边重置与重新扫描 */}
      <div className={settingsToolbarClass}>
        {adapters.length > 0 && (
          <SearchInput
            data-testid="adapters-search-input"
            aria-label={t('settings.adapters.searchPlaceholder')}
            placeholder={t('settings.adapters.searchPlaceholder')}
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            className="w-full @[26rem]:w-80"
          />
        )}
        <div className={settingsToolbarEndClass}>
          {hasCustomPrefs && (
            <Button
              size="lg"
              data-testid="adapters-reset-prefs-btn"
              onClick={() => {
                resetAdapterPreferences();
                setHiddenOpen(false);
                setSearchHiddenOverride(null);
              }}
            >
              <RotateCcw aria-hidden="true" />
              <span>{t('settings.adapters.resetOrder')}</span>
            </Button>
          )}

          <Button
            size="lg"
            data-testid="rescan-adapters-button"
            disabled={adaptersLoading}
            onClick={() => void fetchAdapters(true)}
          >
            <RefreshCw aria-hidden="true" className={adaptersLoading ? 'animate-spin' : undefined} />
            <span>
              {adaptersLoading ? t('settings.adapters.scanning') : t('settings.adapters.rescan')}
            </span>
          </Button>
        </div>
      </div>

      {/* Main CLI workbench card */}
      <div className="@container divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        {/* Primary detected CLIs */}
        {visibleActive.length > 0 && renderGroupRows(visibleActive)}

        {/* Gentle undetected group */}
        {visibleUndetected.length > 0 && (
          <div data-testid="adapters-undetected-group" className="divide-y divide-[var(--border-subtle)]">
            <div className="flex items-center justify-between bg-[var(--bg-elevated)]/45 px-4 py-1.5">
              <SectionLabel as="p">
                {t('settings.adapters.groupUndetected', { count: visibleUndetected.length })}
              </SectionLabel>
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
              aria-controls="adapters-hidden-list"
              onClick={() => {
                const nextOpen = !effectiveHiddenOpen;
                if (hasSearch) {
                  setSearchHiddenOverride({ query: trimmedQuery, open: nextOpen });
                } else {
                  setHiddenOpen(nextOpen);
                }
              }}
              className="focus-ring-inset flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 bg-[var(--bg-elevated)]/45 px-4 py-2 text-left text-12 font-medium text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--text-secondary)] sm:min-h-8"
            >
              <span className="inline-flex items-center gap-1.5">
                <EyeOff className="size-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {t('settings.adapters.groupHidden', { count: visibleHidden.length })}
                </span>
              </span>
              <ChevronRight
                aria-hidden="true"
                className={`size-3.5 shrink-0 transition-transform duration-150 ease-[var(--ease)] ${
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
                <p className="px-4 py-2 text-12 text-[var(--text-faint)]">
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
          <EmptyState
            kind="no-results"
            data-testid="adapters-no-matches"
            title={t('settings.adapters.noMatches', { query: searchQuery.trim() })}
            action={
              <Button data-testid="adapters-reset-filter-btn" onClick={() => setSearchQuery('')}>
                {t('settings.adapters.resetFilter')}
              </Button>
            }
          />
        )}

        {/* Empty / initial scan */}
        {adapters.length === 0 && adaptersLoading && (
          <div className="flex items-center justify-center gap-2 px-4 py-6 text-12 text-[var(--text-muted)]">
            <Spinner label={t('settings.adapters.scanning')} />
            <span aria-hidden="true">{t('settings.adapters.scanning')}</span>
          </div>
        )}
        {adapters.length === 0 && !adaptersLoading && !adaptersError && (
          <EmptyState role="status" title={t('settings.adapters.empty')} />
        )}
      </div>

      <CliInstallCard key={daemonUrl} />
    </section>
  );
}
