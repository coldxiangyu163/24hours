import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { ChevronsUpDown } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  buildMonoCodeFontFamilyCss,
  buildUiFontFamilyCss,
  sanitizeFontFamilyName,
  type FontPreset,
} from '../../utils/fonts';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { SearchInput } from '../ui/input';
import { ListboxOption, listboxPopupClass } from '../ui/listbox';
import { SectionLabel } from '../ui/page-header';
import { popupPortalTarget, usePopupLayer } from '../ui/popup-layer';

export interface FontPickerProps {
  kind: 'ui' | 'terminal';
  label: string;
  value: string;
  presets: readonly FontPreset[];
  recommendedFonts: readonly string[];
  systemFonts: readonly string[];
  loadingSystemFonts: boolean;
  hasSystemFontsBridge: boolean;
  testId: string;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  onChange: (fontName: string) => void;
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

/**
 * 可搜索的字体选择器：触发键打开弹层，焦点进入顶部的搜索框（combobox），
 * 选项经 aria-activedescendant 高亮；定位与浮层栈走 usePopupLayer，选项用 ListboxOption。
 */
export function FontPicker({
  kind,
  label,
  value,
  presets,
  recommendedFonts,
  systemFonts,
  loadingSystemFonts,
  hasSystemFontsBridge,
  testId,
  triggerRef: externalTriggerRef,
  onChange,
}: FontPickerProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [pointerMode, setPointerMode] = useState(false);

  const baseId = useId();
  const listId = `${baseId}-listbox`;
  const internalTriggerRef = useRef<HTMLButtonElement>(null);
  const triggerRef = externalTriggerRef ?? internalTriggerRef;
  const searchInputRef = useRef<HTMLInputElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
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
  const optionId = (index: number) => `${listId}-opt-${index}`;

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
    lastPointerRef.current = null;
    if (restoreFocus) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  };

  const selectFont = (fontName: string) => {
    onChange(fontName);
    closePopover(true);
  };

  // 至少与触发键同宽（最窄 304），右边与触发键对齐；Esc（焦点不在搜索框里时经浮层栈转来）关闭后回到触发键
  usePopupLayer({
    open,
    anchorRef: triggerRef,
    popupRef,
    onDismiss: (reason) => closePopover(reason === 'escape'),
    align: 'end',
    fit: 'anchor',
    minWidth: 304,
    maxHeight: 336,
  });

  useLayoutEffect(() => {
    if (!open) return;
    searchInputRef.current?.focus({ preventScroll: true });
  }, [open]);

  // 键盘移动时让高亮项留在列表可见范围内，只滚列表
  useLayoutEffect(() => {
    if (!open || pointerMode || clampedActiveIndex < 0) return;
    document.getElementById(optionId(clampedActiveIndex))?.scrollIntoView?.({ block: 'nearest' });
  }, [clampedActiveIndex, open, pointerMode, listId]);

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
    if (isImeComposingEvent(event.nativeEvent)) {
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
        // 有搜索词时也直接关闭弹层，不只清空（preventDefault 让搜索框跳过自己的清空）
        event.preventDefault();
        event.stopPropagation();
        closePopover(true);
        break;
      }
      case 'Tab': {
        // 弹层挂在 body 上：先把焦点还给触发键再关闭，不 preventDefault，Tab / Shift+Tab 照常走到相邻控件
        triggerRef.current?.focus({ preventScroll: true });
        closePopover(false);
        break;
      }
    }
  };

  const activeOptionId = clampedActiveIndex >= 0 ? optionId(clampedActiveIndex) : undefined;
  const portalTarget = open ? popupPortalTarget(triggerRef.current) : null;

  return (
    <>
      <Button
        ref={triggerRef}
        size="lg"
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
        className="min-w-[9.5rem] flex-1 sm:w-52 sm:min-w-0 sm:flex-none"
      >
        <span
          data-testid={`${testId}-value`}
          style={{ fontFamily: resolvePreviewFont(value) }}
          className="min-w-0 flex-1 truncate text-left"
        >
          {value}
        </span>
        <ChevronsUpDown aria-hidden="true" />
      </Button>

      {portalTarget &&
        createPortal(
          <div
            ref={popupRef}
            data-testid={`${testId}-popover`}
            // 按下弹层的空白处不让搜索框失焦
            onMouseDown={(event) => {
              if (event.target !== searchInputRef.current) event.preventDefault();
            }}
            className={listboxPopupClass}
          >
            {/* 搜索框通到弹层边缘：抵消弹层的 4 内边距 */}
            <SearchInput
              ref={searchInputRef}
              variant="popover"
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
              className="-mx-1 -mt-1 mb-1 shrink-0"
            />

            {loadingSystemFonts && hasSystemFontsBridge && systemFonts.length === 0 && (
              <p role="status" className="shrink-0 px-2 py-1.5 text-12 text-[var(--text-muted)]">
                {t('settings.general.fontLoadingSystem')}
              </p>
            )}

            <div
              id={listId}
              role="listbox"
              aria-label={label}
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
            >
              {groups.length === 0 ? (
                <p
                  data-testid={`${testId}-no-matches`}
                  className="px-3 py-4 text-center text-12 text-[var(--text-muted)]"
                >
                  {t('settings.general.fontNoMatches')}
                </p>
              ) : (
                groups.map((group) => {
                  const headingId = `${listId}-${group.id}`;
                  return (
                    <div key={group.id} role="group" aria-labelledby={headingId} className="mb-1 last:mb-0">
                      <div
                        role="presentation"
                        className="flex items-center justify-between px-2 pt-1.5 pb-1"
                      >
                        <SectionLabel as="span" id={headingId}>
                          {group.label}
                        </SectionLabel>
                        {typeof group.count === 'number' && (
                          <span className="text-11 tabular-nums text-[var(--text-muted)]">
                            {group.count}
                          </span>
                        )}
                      </div>
                      {group.options.map((option) => {
                        const flatIndex = optionIndexById.get(option.id) ?? -1;
                        const isSelected =
                          !option.isCustomAction &&
                          option.value.toLowerCase() === value.toLowerCase();
                        return (
                          <ListboxOption
                            key={option.id}
                            id={optionId(flatIndex)}
                            selected={isSelected}
                            highlighted={flatIndex === clampedActiveIndex}
                            data-option-index={flatIndex}
                            data-font-value={option.value}
                            data-testid={option.isCustomAction ? `${testId}-use-custom` : undefined}
                            onPointerMove={(event) => {
                              if (event.pointerType === 'touch') return;
                              // 指针没动（列表随键盘滚动时）不抢键盘的高亮
                              const prev = lastPointerRef.current;
                              if (prev?.x === event.clientX && prev.y === event.clientY) return;
                              lastPointerRef.current = { x: event.clientX, y: event.clientY };
                              if (flatIndex >= 0 && flatIndex !== clampedActiveIndex) {
                                setPointerMode(true);
                                setActiveIndex(flatIndex);
                              }
                            }}
                            onClick={() => selectFont(option.value)}
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <span
                                data-font-preview=""
                                style={
                                  option.isCustomAction
                                    ? undefined
                                    : { fontFamily: resolvePreviewFont(option.value) }
                                }
                                className="min-w-0 flex-1 truncate"
                              >
                                {option.isCustomAction
                                  ? t('settings.general.fontUseCustom', { name: option.value })
                                  : option.value}
                              </span>
                              {option.isDefault && <Badge>{t('settings.general.fontDefaultTag')}</Badge>}
                              {!option.isDefault && option.bundled && (
                                <Badge>{t('settings.general.fontBundledTag')}</Badge>
                              )}
                            </span>
                          </ListboxOption>
                        );
                      })}
                    </div>
                  );
                })
              )}
            </div>
          </div>,
          portalTarget,
        )}
    </>
  );
}
