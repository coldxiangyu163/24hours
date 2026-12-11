import { Fragment, useCallback, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDownIcon } from '../ui/icons';
import { getAdapterPreset } from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import type { DetectedAdapter } from '../../utils/format';
import { Badge } from '../ui/badge';
import { ListboxOption, listboxPopupClass, selectTriggerClass, useListboxNavigation } from '../ui/listbox';
import { SectionLabel } from '../ui/page-header';
import { popupPortal, popupPortalTarget, usePopupLayer } from '../ui/popup-layer';
import { CliBrandIcon, type CliBrandIconStatus } from './CliBrandIcon';
import { formatCompactAdapterVersion } from './formatVersion';

/** Minimal adapter shape rendered by the picker. `detected: undefined` means "status unknown". */
export type CliAdapterPickerOption = Pick<DetectedAdapter, 'id' | 'name'> &
  Partial<Pick<DetectedAdapter, 'version' | 'detected'>>;

export interface CliAdapterPickerEntry extends CliAdapterPickerOption {
  /** True for the fallback row that keeps a saved value missing from `adapters`. */
  unlisted?: boolean;
}

export type CliAdapterPickerSectionKey = 'unlisted' | 'all' | 'detected' | 'missing';

export interface CliAdapterPickerSection {
  key: CliAdapterPickerSectionKey;
  /** Only mixed detected/missing lists render group titles. */
  labelKey?: TranslationKey;
  entries: CliAdapterPickerEntry[];
}

export interface CliAdapterPickerProps {
  value: string;
  /** Adapters in the caller's preferred `pickerOrder`. */
  adapters: readonly CliAdapterPickerOption[];
  onChange: (adapterId: string) => void;
  /** Accessible name for the option list (the trigger is labelled by its `<label htmlFor>`). */
  label: string;
  id?: string;
  name?: string;
  testId?: string;
  pinnedIds?: readonly string[];
  disabled?: boolean;
  className?: string;
}

export function getCliAdapterStatus(option: CliAdapterPickerOption): CliBrandIconStatus {
  if (option.detected === true) return 'detected';
  if (option.detected === false) return 'missing';
  return 'none';
}

/**
 * Groups adapters into detected / not installed sections while preserving the caller's
 * `pickerOrder` inside each section. Group titles render only when both kinds exist, and a
 * saved value missing from `adapters` is kept as a leading fallback row.
 */
export function buildCliAdapterPickerSections(
  adapters: readonly CliAdapterPickerOption[],
  value: string,
): CliAdapterPickerSection[] {
  const sections: CliAdapterPickerSection[] = [];
  if (value && !adapters.some((adapter) => adapter.id === value)) {
    sections.push({
      key: 'unlisted',
      entries: [{ id: value, name: getAdapterPreset(value)?.name ?? value, unlisted: true }],
    });
  }
  const available = adapters.filter((adapter) => adapter.detected !== false);
  const missing = adapters.filter((adapter) => adapter.detected === false);
  if (available.length > 0 && missing.length > 0) {
    sections.push(
      { key: 'detected', labelKey: 'cliPicker.groupDetected', entries: available },
      { key: 'missing', labelKey: 'cliPicker.groupMissing', entries: missing },
    );
  } else if (adapters.length > 0) {
    sections.push({ key: 'all', entries: [...adapters] });
  }
  return sections;
}

function describeAdapterState(
  option: CliAdapterPickerEntry,
  t: (key: TranslationKey) => string,
): string | null {
  if (option.unlisted) return t('cliPicker.unlisted');
  if (option.detected === false) return t('cliPicker.notInstalled');
  const version = formatCompactAdapterVersion(option.name, option.version);
  if (version) return version;
  return option.detected === true ? t('cliPicker.ready') : null;
}

/**
 * 本机 CLI 选择器：只读的 combobox 触发键显示品牌图标、名称和简短版本；弹层是 listbox，
 * 行内有带框的品牌图标、就绪圆点、等宽元数据，当前值打对勾。
 * 定位与浮层栈走 usePopupLayer，选项用 ListboxOption；分组和元数据是 Select 没有的，所以自己组合。
 */
export function CliAdapterPicker({
  value,
  adapters,
  onChange,
  label,
  id,
  name,
  testId,
  pinnedIds,
  disabled = false,
  className,
}: CliAdapterPickerProps) {
  const { t } = useI18n();
  const listId = `${useId()}-cli-adapters`;
  const [openState, setOpenState] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  const open = openState && !disabled;

  const sections = useMemo(() => buildCliAdapterPickerSections(adapters, value), [adapters, value]);
  const entries = useMemo(() => sections.flatMap((section) => section.entries), [sections]);
  // 首字母跳转按名称比对，也比对第二行显示的 id：Interactive Shell 这类名称和 id 开头不同的，两种都能跳到
  const navItems = useMemo(() => entries.map((entry) => ({ label: entry.name, keywords: [entry.id] })), [entries]);
  const pinned = useMemo(() => new Set(pinnedIds ?? []), [pinnedIds]);
  const selectedIndex = entries.findIndex((entry) => entry.id === value);
  const selected = entries[selectedIndex];
  const optionId = useCallback((index: number) => `${listId}-option-${index}`, [listId]);

  function close(focusTrigger = false) {
    setOpenState(false);
    lastPointer.current = null;
    if (focusTrigger) buttonRef.current?.focus({ preventScroll: true });
  }

  function choose(index: number) {
    const entry = entries[index];
    if (!entry) return;
    close(true);
    if (entry.id !== value) onChange(entry.id);
  }

  const nav = useListboxNavigation({
    items: navItems,
    selectedIndex,
    open,
    onOpenChange: (next) => {
      if (!next) close();
      // 外层 fieldset 禁用时按钮自己的 disabled 是 false，要看 :disabled
      else if (!disabled && !buttonRef.current?.matches(':disabled')) setOpenState(true);
    },
    onSelect: choose,
    loop: true,
    optionId,
  });

  // 至少与触发键同宽（最窄 280）；Esc（焦点不在触发键上时经浮层栈转来）关闭后回到触发键，点外部和触发键看不见时只关闭
  usePopupLayer({
    open,
    anchorRef: buttonRef,
    popupRef,
    onDismiss: (reason) => close(reason === 'escape'),
    fit: 'anchor',
    minWidth: 280,
    maxHeight: 360,
  });

  const selectedName = selected?.name ?? value;
  const selectedState = selected ? describeAdapterState(selected, t) : null;
  const portal = open ? popupPortalTarget(buttonRef.current) : null;

  function renderEntry(entry: CliAdapterPickerEntry, index: number): ReactNode {
    const state = describeAdapterState(entry, t);
    const meta = entry.unlisted ? state : [entry.id, state].filter(Boolean).join(' · ');
    // 只调淡图标和名称，元数据保持 muted 的对比度
    const missing = entry.detected === false;
    return (
      <ListboxOption
        key={entry.id}
        id={optionId(index)}
        selected={entry.id === value}
        highlighted={nav.active === index}
        // 第二行是 id 与就绪状态（版本、未安装这类），等宽
        description={meta ? <span className="font-mono-code tabular-nums">{meta}</span> : undefined}
        data-value={entry.id}
        data-testid={testId ? `${testId}-option-${entry.id}` : undefined}
        icon={
          <CliBrandIcon
            id={entry.id}
            size="xs"
            framed
            status={getCliAdapterStatus(entry)}
            className={missing ? 'opacity-75 forced-colors:opacity-100' : undefined}
          />
        }
        onPointerMove={(event) => {
          if (event.pointerType === 'touch') return;
          // 指针没动（列表随键盘滚动时）不抢键盘的高亮
          const previous = lastPointer.current;
          if (previous?.x === event.clientX && previous.y === event.clientY) return;
          lastPointer.current = { x: event.clientX, y: event.clientY };
          if (index !== nav.active) nav.setActive(index, 'pointer');
        }}
        onClick={() => choose(index)}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            data-cli-picker-name={missing ? 'missing' : 'detected'}
            className={`min-w-0 flex-1 truncate ${missing ? 'text-[var(--text-secondary)]' : ''}`}
          >
            {entry.name}
          </span>
          {pinned.has(entry.id) && <Badge data-cli-picker-pinned={entry.id}>{t('cliPicker.pinned')}</Badge>}
        </span>
      </ListboxOption>
    );
  }

  let flatIndex = 0;
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        role="combobox"
        id={id}
        data-testid={testId}
        data-value={value}
        data-size="md"
        data-state={open ? 'open' : 'closed'}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && nav.active >= 0 ? optionId(nav.active) : undefined}
        title={selectedState ? `${selectedName} · ${selectedState}` : selectedName}
        onClick={() => (open ? close() : nav.openAt())}
        onKeyDown={nav.onKeyDown}
        onKeyUp={(event) => {
          // 空格在 keyup 时触发按钮点击，keydown 已经处理过
          if (event.key === ' ') event.preventDefault();
        }}
        onBlur={() => close()}
        className={selectTriggerClass({}, className ? `w-full ${className}` : 'w-full')}
      >
        <CliBrandIcon id={value} size="xs" framed status={selected ? getCliAdapterStatus(selected) : 'none'} />
        <span className="min-w-0 flex-1 truncate">{selectedName}</span>
        {selectedState && (
          <span
            data-testid={testId ? `${testId}-state` : undefined}
            className="font-mono-code max-w-[45%] shrink-0 truncate text-12 tabular-nums text-[var(--text-muted)]"
          >
            {selectedState}
          </span>
        )}
        <ChevronDownIcon aria-hidden="true" className="text-[var(--text-faint)]" />
      </button>
      {name && <input type="hidden" name={name} value={value} />}
      {portal && popupPortal(
        <div
          ref={popupRef}
          id={listId}
          role="listbox"
          aria-label={label}
          data-testid={testId ? `${testId}-popup` : undefined}
          // 按下弹层时不让触发键失焦：焦点留在触发键上，弹层不会因为 blur 关掉
          onMouseDown={(event) => event.preventDefault()}
          className={listboxPopupClass}
        >
          {sections.map((section) => {
            const rows = section.entries.map((entry) => renderEntry(entry, flatIndex++));
            if (!section.labelKey) return <Fragment key={section.key}>{rows}</Fragment>;
            const headingId = `${listId}-${section.key}`;
            return (
              <div
                key={section.key}
                role="group"
                aria-labelledby={headingId}
                data-cli-picker-group={section.key}
                className={section.key === 'missing' ? 'mt-1 border-t border-[var(--border-subtle)] pt-1' : undefined}
              >
                <div id={headingId} role="presentation" className="flex items-center gap-1.5 px-2 pt-1.5 pb-1">
                  <SectionLabel as="span">{t(section.labelKey)}</SectionLabel>
                  <span className="text-11 tabular-nums text-[var(--text-muted)]">{section.entries.length}</span>
                </div>
                {rows}
              </div>
            );
          })}
        </div>,
        portal,
      )}
    </>
  );
}
