import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronsUpDown, Search, X } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  buildMonoCodeFontFamilyCss,
  buildUiFontFamilyCss,
  sanitizeFontFamilyName,
  type FontPreset,
} from '../../utils/fonts';

export interface FontPickerProps {
  kind: 'ui' | 'terminal';
  label: string;
  hint: string;
  value: string;
  defaultValue: string;
  presets: readonly FontPreset[];
  recommendedFonts: readonly string[];
  systemFonts: readonly string[];
  loadingSystemFonts: boolean;
  hasSystemFontsBridge: boolean;
  testId: string;
  resetLabel: string;
  onChange: (fontName: string) => void;
  onReset: () => void;
}

type FontGroupId = 'builtIn' | 'system' | 'recommended' | 'custom';

interface FontOptionItem {
  readonly id: string;
  readonly value: string;
  readonly group: FontGroupId;
  readonly isDefault?: boolean;
  readonly bundled?: boolean;
  readonly isCustomAction?: boolean;
}

interface FontOptionGroup {
  readonly id: FontGroupId;
  readonly label: string;
  readonly count?: number;
  readonly options: readonly FontOptionItem[];
}

function placeFontPopup(anchor: HTMLElement, popup: HTMLElement): boolean {
  const rect = anchor.getBoundingClientRect();
  const viewport = window.visualViewport;
  const viewLeft = viewport?.offsetLeft ?? 0;
  const viewTop = viewport?.offsetTop ?? 0;
  const viewWidth = viewport?.width ?? window.innerWidth;
  const viewHeight = viewport?.height ?? window.innerHeight;
  const viewRight = viewLeft + viewWidth;
  const viewBottom = viewTop + viewHeight;

  if (
    rect.bottom < viewTop ||
    rect.top > viewBottom ||
    rect.right < viewLeft ||
    rect.left > viewRight
  ) {
    return false;
  }

  const margin = 8;
  const gap = 4;
  const maxWidth = Math.max(0, viewWidth - margin * 2);
  const width = Math.min(Math.max(rect.width, 304), maxWidth);
  const maxLeft = Math.max(viewLeft + margin, viewRight - margin - width);
  const preferredLeft = rect.right > 0 ? rect.right - width : rect.left;
  const left = Math.max(viewLeft + margin, Math.min(preferredLeft, maxLeft));

  const below = viewBottom - rect.bottom - gap - margin;
  const above = rect.top - viewTop - gap - margin;
  const maxHeight = 336;
  const openAbove = below < 220 && above > below;
  const available = Math.max(0, openAbove ? above : below);
  const resolvedHeight = available > 0 ? Math.min(maxHeight, available) : maxHeight;

  popup.style.width = `${width}px`;
  popup.style.left = `${left}px`;
  popup.style.maxHeight = `${resolvedHeight}px`;
  popup.style.top = openAbove ? 'auto' : `${rect.bottom + gap}px`;
  popup.style.bottom = openAbove ? `${window.innerHeight - rect.top + gap}px` : 'auto';
  return true;
}

export function FontPicker({
  kind,
  label,
  hint,
  value,
  defaultValue,
  presets,
  recommendedFonts,
  systemFonts,
  loadingSystemFonts,
  hasSystemFontsBridge,
  testId,
  resetLabel,
  onChange,
  onReset,
}: FontPickerProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [pointerMode, setPointerMode] = useState(false);

  const baseId = useId();
  const listId = `${baseId}-listbox`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);

  const resolvePreviewFont = (fontName: string) =>
    kind === 'ui' ? buildUiFontFamilyCss(fontName) : buildMonoCodeFontFamilyCss(fontName);

  const usingSystemFonts = hasSystemFontsBridge && systemFonts.length > 0;
  const sanitizedQuery = useMemo(() => sanitizeFontFamilyName(query), [query]);

  const { groups, flatOptions } = useMemo(() => {
    const filter = query.trim().toLowerCase();
    const seen = new Set<string>();
    const nextGroups: FontOptionGroup[] = [];
    const nextFlat: FontOptionItem[] = [];

    const matchesFilter = (name: string) => !filter || name.toLowerCase().includes(filter);

    const builtInOptions: FontOptionItem[] = [];
    for (const preset of presets) {
      const key = preset.value.toLowerCase();
      seen.add(key);
      if (matchesFilter(preset.value)) {
        const item: FontOptionItem = {
          id: `preset:${key}`,
          value: preset.value,
          group: 'builtIn',
          isDefault: preset.isDefault,
          bundled: preset.bundled,
        };
        builtInOptions.push(item);
        nextFlat.push(item);
      }
    }
    if (builtInOptions.length > 0) {
      nextGroups.push({
        id: 'builtIn',
        label: t('settings.general.fontGroupBuiltIn'),
        options: builtInOptions,
      });
    }

    const secondarySource = usingSystemFonts ? systemFonts : recommendedFonts;
    const secondaryGroupId: FontGroupId = usingSystemFonts ? 'system' : 'recommended';
    const secondaryOptions: FontOptionItem[] = [];
    for (const rawFont of secondarySource) {
      const cleaned = sanitizeFontFamilyName(rawFont);
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (matchesFilter(cleaned)) {
        const item: FontOptionItem = {
          id: `${secondaryGroupId}:${key}`,
          value: cleaned,
          group: secondaryGroupId,
        };
        secondaryOptions.push(item);
        nextFlat.push(item);
      }
    }
    if (secondaryOptions.length > 0) {
      nextGroups.push({
        id: secondaryGroupId,
        label: usingSystemFonts
          ? t('settings.general.fontGroupSystem')
          : t('settings.general.fontGroupRecommended'),
        count: usingSystemFonts ? secondaryOptions.length : undefined,
        options: secondaryOptions,
      });
    }

    const customOptions: FontOptionItem[] = [];
    const currentKey = value.toLowerCase();
    if (value && !seen.has(currentKey) && matchesFilter(value)) {
      seen.add(currentKey);
      const currentItem: FontOptionItem = {
        id: `custom-active:${currentKey}`,
        value,
        group: 'custom',
      };
      customOptions.push(currentItem);
      nextFlat.push(currentItem);
    }

    if (sanitizedQuery && !seen.has(sanitizedQuery.toLowerCase())) {
      const customItem: FontOptionItem = {
        id: `custom-query:${sanitizedQuery.toLowerCase()}`,
        value: sanitizedQuery,
        group: 'custom',
        isCustomAction: true,
      };
      customOptions.push(customItem);
      nextFlat.push(customItem);
    }

    if (customOptions.length > 0) {
      nextGroups.push({
        id: 'custom',
        label: t('settings.general.fontGroupCustom'),
        options: customOptions,
      });
    }

    return { groups: nextGroups, flatOptions: nextFlat };
  }, [presets, query, recommendedFonts, sanitizedQuery, systemFonts, t, usingSystemFonts, value]);

  const optionIndexById = useMemo(() => {
    const map = new Map<string, number>();
    flatOptions.forEach((item, index) => {
      map.set(item.id, index);
    });
    return map;
  }, [flatOptions]);

  const clampedActiveIndex =
    flatOptions.length === 0 ? -1 : Math.min(Math.max(activeIndex, 0), flatOptions.length - 1);

  const openPopover = () => {
    setQuery('');
    setPointerMode(false);
    const currentIdx = flatOptions.findIndex(
      (option) => option.value.toLowerCase() === value.toLowerCase(),
    );
    setActiveIndex(currentIdx >= 0 ? currentIdx : 0);
    setOpen(true);
  };

  const closePopover = (restoreFocus: boolean) => {
    setOpen(false);
    setQuery('');
    setPointerMode(false);
    if (restoreFocus) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  };

  const selectFont = (fontName: string) => {
    onChange(fontName);
    closePopover(true);
  };

  useLayoutEffect(() => {
    if (!open) return;
    searchInputRef.current?.focus({ preventScroll: true });
  }, [open]);

  useLayoutEffect(() => {
    const anchor = triggerRef.current;
    const popup = popupRef.current;
    if (!open || !anchor || !popup) return;

    const updatePosition = () => {
      if (!placeFontPopup(anchor, popup)) {
        setOpen(false);
      }
    };
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node && popup.contains(event.target))) {
        updatePosition();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (!popup.contains(target) && !anchor.contains(target)) {
        closePopover(false);
      }
    };

    updatePosition();
    const resize =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updatePosition) : undefined;
    resize?.observe(anchor);
    const visibility =
      typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver(([entry]) => {
            if (entry && (!entry.isIntersecting || entry.intersectionRatio === 0)) {
              setOpen(false);
            }
          })
        : undefined;
    visibility?.observe(anchor);

    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', onScroll, true);
    window.visualViewport?.addEventListener('resize', updatePosition);
    window.visualViewport?.addEventListener('scroll', updatePosition);
    document.addEventListener('pointerdown', onPointerDown, true);

    return () => {
      resize?.disconnect();
      visibility?.disconnect();
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', onScroll, true);
      window.visualViewport?.removeEventListener('resize', updatePosition);
      window.visualViewport?.removeEventListener('scroll', updatePosition);
      document.removeEventListener('pointerdown', onPointerDown, true);
      lastPointerRef.current = null;
    };
  }, [open]);

  useEffect(() => {
    if (!open || pointerMode || clampedActiveIndex < 0) return;
    const list = listRef.current;
    if (!list) return;
    const activeEl = list.querySelector<HTMLElement>(
      `[data-option-index="${clampedActiveIndex}"]`,
    );
    if (!activeEl) return;
    const bounds = list.getBoundingClientRect();
    const item = activeEl.getBoundingClientRect();
    if (item.top < bounds.top) {
      list.scrollTop += item.top - bounds.top;
    } else if (item.bottom > bounds.bottom) {
      list.scrollTop += item.bottom - bounds.bottom;
    }
  }, [clampedActiveIndex, open, pointerMode]);

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) openPopover();
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      closePopover(true);
    }
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault();
        event.stopPropagation();
        if (flatOptions.length === 0) return;
        setPointerMode(false);
        setActiveIndex((prev) => (prev + 1) % flatOptions.length);
        break;
      }
      case 'ArrowUp': {
        event.preventDefault();
        event.stopPropagation();
        if (flatOptions.length === 0) return;
        setPointerMode(false);
        setActiveIndex((prev) => (prev <= 0 ? flatOptions.length - 1 : prev - 1));
        break;
      }
      case 'Enter': {
        event.preventDefault();
        event.stopPropagation();
        const chosen = clampedActiveIndex >= 0 ? flatOptions[clampedActiveIndex] : undefined;
        if (chosen) {
          selectFont(chosen.value);
        }
        break;
      }
      case 'Escape': {
        event.preventDefault();
        event.stopPropagation();
        closePopover(true);
        break;
      }
      case 'Tab': {
        // Restore focus to the in-flow trigger before closing the body portal without
        // preventDefault(), so native Tab / Shift+Tab continues to the adjacent control.
        triggerRef.current?.focus({ preventScroll: true });
        closePopover(false);
        break;
      }
    }
  };

  const isDefault = value.toLowerCase() === defaultValue.toLowerCase();
  const previewSample =
    kind === 'ui'
      ? t('settings.general.fontPreviewSampleUi')
      : t('settings.general.fontPreviewSampleTerminal');
  const activeOptionId = clampedActiveIndex >= 0 ? `${listId}-opt-${clampedActiveIndex}` : undefined;
  const portalTarget =
    open &&
    (triggerRef.current?.closest('dialog, [role="dialog"]') ??
      triggerRef.current?.ownerDocument.body);

  return (
    <div
      data-testid={`${testId}-row`}
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 px-4 py-3.5"
    >
      <div className="min-w-0 flex-1 basis-56">
        <div className="text-xs font-medium text-[var(--text-primary)]">{label}</div>
        <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">{hint}</p>
        <div
          data-testid={`${testId}-preview`}
          style={{ fontFamily: resolvePreviewFont(value) }}
          className={`mt-1.5 truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 px-2.5 py-1 text-xs leading-5 text-[var(--text-secondary)] ${
            kind === 'terminal' ? 'font-mono-code' : ''
          }`}
        >
          {previewSample}
        </div>
      </div>

      <div className="flex w-full max-w-full shrink-0 items-center justify-end gap-2 sm:w-auto">
        {!isDefault && (
          <button
            type="button"
            data-testid={`${testId}-reset`}
            onClick={() => {
              onReset();
              triggerRef.current?.focus({ preventScroll: true });
            }}
            aria-label={resetLabel}
            className="inline-flex min-h-11 shrink-0 cursor-pointer items-center rounded-md px-2.5 py-1 text-[0.6875rem] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 sm:min-h-8"
          >
            {t('settings.general.resetFont')}
          </button>
        )}

        <button
          ref={triggerRef}
          type="button"
          data-testid={`${testId}-trigger`}
          aria-label={label}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          onClick={() => {
            if (open) closePopover(false);
            else openPopover();
          }}
          onKeyDown={handleTriggerKeyDown}
          className="inline-flex min-h-11 min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-left text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 sm:min-h-8 sm:w-56 sm:flex-none"
        >
          <span
            data-testid={`${testId}-value`}
            className="min-w-0 truncate"
          >
            {value}
          </span>
          <ChevronsUpDown
            className="size-3.5 shrink-0 text-[var(--text-muted)]"
            aria-hidden="true"
          />
        </button>
      </div>

      {portalTarget &&
        createPortal(
          <div
            ref={popupRef}
            data-testid={`${testId}-popover`}
            className="fixed z-[var(--z-overlay)] flex flex-col overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] text-xs shadow-lg forced-colors:border-[CanvasText]"
          >
            <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-2.5 py-2">
              <Search
                className="size-3.5 shrink-0 text-[var(--text-muted)]"
                aria-hidden="true"
              />
              <input
                ref={searchInputRef}
                type="text"
                role="combobox"
                data-testid={`${testId}-search`}
                aria-label={t('settings.general.fontSearchPlaceholder')}
                aria-autocomplete="list"
                aria-expanded={open}
                aria-controls={listId}
                aria-activedescendant={activeOptionId}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={t('settings.general.fontSearchPlaceholder')}
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setPointerMode(false);
                  setActiveIndex(0);
                }}
                onKeyDown={handleSearchKeyDown}
                className="min-w-0 flex-1 bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus-visible:outline-none"
              />
              {query && (
                <button
                  type="button"
                  data-testid={`${testId}-clear-search`}
                  aria-label={t('settings.general.fontClearSearch')}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setQuery('');
                    setActiveIndex(0);
                    searchInputRef.current?.focus({ preventScroll: true });
                  }}
                  className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              )}
            </div>

            {loadingSystemFonts && hasSystemFontsBridge && systemFonts.length === 0 && (
              <div
                role="status"
                className="shrink-0 border-b border-[var(--border-subtle)] px-3 py-1.5 text-[0.6875rem] text-[var(--text-muted)]"
              >
                {t('settings.general.fontLoadingSystem')}
              </div>
            )}

            <div
              ref={listRef}
              id={listId}
              role="listbox"
              aria-label={label}
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1"
            >
              {groups.length === 0 ? (
                <div
                  data-testid={`${testId}-no-matches`}
                  className="px-3 py-4 text-center text-[0.6875rem] text-[var(--text-muted)]"
                >
                  {t('settings.general.fontNoMatches')}
                </div>
              ) : (
                groups.map((group) => (
                  <div key={group.id} className="mb-1 last:mb-0">
                    <div className="flex items-center justify-between px-2.5 pt-1.5 pb-1 text-[0.625rem] font-semibold tracking-wider uppercase text-[var(--text-muted)]">
                      <span>{group.label}</span>
                      {typeof group.count === 'number' && (
                        <span className="font-mono-code tabular-nums">{group.count}</span>
                      )}
                    </div>
                    {group.options.map((option) => {
                      const flatIndex = optionIndexById.get(option.id) ?? -1;
                      const isActive = flatIndex === clampedActiveIndex;
                      const isSelected =
                        !option.isCustomAction &&
                        option.value.toLowerCase() === value.toLowerCase();
                      return (
                        <div
                          key={option.id}
                          id={`${listId}-opt-${flatIndex}`}
                          role="option"
                          aria-selected={isSelected}
                          data-option-index={flatIndex}
                          data-font-value={option.value}
                          data-active={isActive ? 'true' : undefined}
                          data-testid={
                            option.isCustomAction ? `${testId}-use-custom` : undefined
                          }
                          onPointerMove={(event) => {
                            if (event.pointerType === 'touch') return;
                            const prev = lastPointerRef.current;
                            if (prev?.x === event.clientX && prev.y === event.clientY) return;
                            lastPointerRef.current = { x: event.clientX, y: event.clientY };
                            if (flatIndex >= 0 && flatIndex !== clampedActiveIndex) {
                              setPointerMode(true);
                              setActiveIndex(flatIndex);
                            }
                          }}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => selectFont(option.value)}
                          className={`flex min-h-11 sm:min-h-8 cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 transition-colors ${
                            isActive
                              ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] forced-colors:outline forced-colors:outline-2 forced-colors:-outline-offset-2 forced-colors:outline-[Highlight]'
                              : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]/65'
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate text-xs font-medium">
                              {option.isCustomAction
                                ? t('settings.general.fontUseCustom', { name: option.value })
                                : option.value}
                            </span>
                            {option.isDefault && (
                              <span className="shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] px-1.5 py-0.5 text-[0.625rem] leading-none font-medium text-[var(--text-muted)]">
                                {t('settings.general.fontDefaultTag')}
                              </span>
                            )}
                            {!option.isDefault && option.bundled && (
                              <span className="shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] px-1.5 py-0.5 text-[0.625rem] leading-none font-medium text-[var(--text-muted)]">
                                {t('settings.general.fontBundledTag')}
                              </span>
                            )}
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            <span
                              aria-hidden="true"
                              style={{ fontFamily: resolvePreviewFont(option.value) }}
                              className={`text-[0.6875rem] text-[var(--text-muted)] ${
                                kind === 'terminal' ? 'font-mono-code' : ''
                              }`}
                            >
                              {kind === 'ui' ? 'AaBb' : '01=>'}
                            </span>
                            <span className="inline-flex w-3.5 items-center justify-center">
                              {isSelected && (
                                <Check
                                  aria-hidden="true"
                                  className="size-3.5 text-[var(--accent-fg)]"
                                  strokeWidth={2.5}
                                />
                              )}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ))
              )}
            </div>
          </div>,
          portalTarget,
        )}
    </div>
  );
}
