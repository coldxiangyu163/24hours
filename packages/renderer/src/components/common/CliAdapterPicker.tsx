import {
  Fragment,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import { getAdapterPreset } from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import type { DetectedAdapter } from '../../utils/format';
import { CliBrandIcon, type CliBrandIconStatus } from './CliBrandIcon';
import { formatCompactAdapterVersion } from './formatVersion';
import { placePopup } from './placePopup';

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

const TYPEAHEAD_RESET_MS = 500;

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
 * Theme-native local CLI adapter picker: a single combobox trigger with the brand icon,
 * name and compact version, plus a portal listbox whose rows show framed brand icons,
 * readiness dots, mono metadata and the current selection.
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
  const [activeIndex, setActiveIndex] = useState(-1);
  const [pointerActive, setPointerActive] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pressingPopup = useRef(false);
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  const typeahead = useRef<{ text: string; at: number }>({ text: '', at: 0 });
  const open = openState && !disabled;

  const sections = useMemo(() => buildCliAdapterPickerSections(adapters, value), [adapters, value]);
  const entries = useMemo(() => sections.flatMap((section) => section.entries), [sections]);
  const pinned = useMemo(() => new Set(pinnedIds ?? []), [pinnedIds]);
  const selected = entries.find((entry) => entry.id === value);
  const optionId = (index: number) => `${listId}-option-${index}`;

  useLayoutEffect(() => {
    const anchor = buttonRef.current;
    const popup = popupRef.current;
    if (!open || !anchor || !popup) return;
    const updatePosition = () => {
      if (!placePopup(anchor, popup, { minWidth: 280, maxHeight: 360 })) setOpenState(false);
    };
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node && popup.contains(event.target))) updatePosition();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      pressingPopup.current = popup.contains(target);
      if (!pressingPopup.current && !anchor.contains(target)) setOpenState(false);
    };
    const finishPress = () => {
      const focused = document.activeElement;
      if (pressingPopup.current && (focused === document.body || popup.contains(focused))) {
        anchor.focus({ preventScroll: true });
      }
      pressingPopup.current = false;
    };
    updatePosition();
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updatePosition) : undefined;
    resize?.observe(anchor);
    // Closes when a scrolling settings panel or modal body clips the trigger out of view.
    const visibility = typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver(([entry]) => {
      if (entry && (!entry.isIntersecting || entry.intersectionRatio === 0)) setOpenState(false);
    }) : undefined;
    visibility?.observe(anchor);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', onScroll, true);
    window.visualViewport?.addEventListener('resize', updatePosition);
    window.visualViewport?.addEventListener('scroll', updatePosition);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('pointerup', finishPress, true);
    document.addEventListener('pointercancel', finishPress, true);
    return () => {
      resize?.disconnect();
      visibility?.disconnect();
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', onScroll, true);
      window.visualViewport?.removeEventListener('resize', updatePosition);
      window.visualViewport?.removeEventListener('scroll', updatePosition);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointerup', finishPress, true);
      document.removeEventListener('pointercancel', finishPress, true);
      pressingPopup.current = false;
      lastPointer.current = null;
    };
  }, [open]);

  // Keep the keyboard-active row visible by scrolling only the option list.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!open || !list || pointerActive || activeIndex < 0) return;
    const option = list.ownerDocument.getElementById(`${listId}-option-${activeIndex}`);
    if (!option) return;
    const bounds = list.getBoundingClientRect();
    const item = option.getBoundingClientRect();
    if (item.top < bounds.top) list.scrollTop += item.top - bounds.top;
    else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom;
  }, [activeIndex, listId, open, pointerActive]);

  function isUnavailable(): boolean {
    return disabled || Boolean(buttonRef.current?.matches(':disabled'));
  }

  function openList(index?: number, keepTypeahead = false) {
    if (isUnavailable() || entries.length === 0) return;
    const current = entries.findIndex((entry) => entry.id === value);
    // A typeahead key that opens the list must keep its buffer for the next keystroke.
    if (!keepTypeahead) typeahead.current = { text: '', at: 0 };
    setActiveIndex(index ?? Math.max(0, current));
    setPointerActive(false);
    setOpenState(true);
  }

  function moveTo(index: number, keepTypeahead = false) {
    if (!entries.length) return;
    if (!open) {
      openList(index, keepTypeahead);
      return;
    }
    setPointerActive(false);
    setActiveIndex(index);
  }

  function choose(index: number) {
    const entry = entries[index];
    if (!entry) return;
    typeahead.current = { text: '', at: 0 };
    setOpenState(false);
    buttonRef.current?.focus({ preventScroll: true });
    if (entry.id !== value) onChange(entry.id);
  }

  function findTypeaheadMatch(key: string): number {
    const now = Date.now();
    const previous = typeahead.current;
    const char = key.toLowerCase();
    const text = (now - previous.at < TYPEAHEAD_RESET_MS ? previous.text : '') + char;
    typeahead.current = { text, at: now };
    // WAI-ARIA listbox typeahead: repeating one character (`c`, `c`, `c`) keeps a single-character
    // query and cycles through rows sharing it; distinct characters build a prefix (`co`).
    const query = [...text].every((typed) => typed === char) ? char : text;
    const origin = open ? activeIndex : entries.findIndex((entry) => entry.id === value);
    const start = query.length === 1 ? origin + 1 : Math.max(origin, 0);
    for (let step = 0; step < entries.length; step += 1) {
      const index = (start + step + entries.length) % entries.length;
      const entry = entries[index];
      if (entry.name.toLowerCase().startsWith(query) || entry.id.toLowerCase().startsWith(query)) {
        return index;
      }
    }
    return -1;
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const last = entries.length - 1;
    switch (event.key) {
      case 'Escape':
        if (open) {
          // Consume Escape so an enclosing modal or drawer stays open.
          event.stopPropagation();
          event.preventDefault();
          setOpenState(false);
        }
        return;
      case 'Tab':
        if (open) setOpenState(false);
        return;
      case 'Enter':
      case ' ':
        event.stopPropagation();
        event.preventDefault();
        if (open) choose(activeIndex);
        else openList();
        return;
      case 'ArrowDown':
      case 'ArrowUp': {
        event.stopPropagation();
        event.preventDefault();
        if (!open) {
          openList();
          return;
        }
        const next = event.key === 'ArrowDown'
          ? (activeIndex + 1) % entries.length
          : activeIndex <= 0 ? last : activeIndex - 1;
        moveTo(next);
        return;
      }
      case 'Home':
      case 'End':
        event.stopPropagation();
        event.preventDefault();
        moveTo(event.key === 'Home' ? 0 : last);
        return;
      default:
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          const match = findTypeaheadMatch(event.key);
          if (match >= 0) {
            event.preventDefault();
            moveTo(match, true);
          }
        }
    }
  }

  const selectedName = selected?.name ?? value;
  const selectedState = selected ? describeAdapterState(selected, t) : null;
  const portal = open && (buttonRef.current?.closest('dialog, [role="dialog"]') ?? buttonRef.current?.ownerDocument.body);

  function renderEntry(entry: CliAdapterPickerEntry, index: number): ReactNode {
    const state = describeAdapterState(entry, t);
    const meta = entry.unlisted ? state : [entry.id, state].filter(Boolean).join(' · ');
    // De-emphasize only the icon and name so metadata keeps full-strength muted contrast.
    const missing = entry.detected === false;
    return (
      <div
        key={entry.id}
        id={optionId(index)}
        role="option"
        aria-selected={activeIndex === index}
        data-value={entry.id}
        data-testid={testId ? `${testId}-option-${entry.id}` : undefined}
        onPointerMove={(event) => {
          if (event.pointerType === 'touch') return;
          const previous = lastPointer.current;
          if (previous?.x === event.clientX && previous.y === event.clientY) return;
          lastPointer.current = { x: event.clientX, y: event.clientY };
          if (index !== activeIndex) {
            setPointerActive(true);
            setActiveIndex(index);
          }
        }}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => choose(index)}
        className="model-picker-option cli-adapter-picker-option flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-[var(--text-primary)]"
      >
        <CliBrandIcon
          id={entry.id}
          size="sm"
          framed
          status={getCliAdapterStatus(entry)}
          className={missing ? 'opacity-75 forced-colors:opacity-100' : undefined}
        />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className={`truncate font-medium ${missing ? 'text-[var(--text-secondary)]' : ''}`}>{entry.name}</span>
            {pinned.has(entry.id) && (
              <span
                data-cli-picker-pinned={entry.id}
                className="shrink-0 rounded border border-[var(--border-subtle)] px-1 text-[0.5625rem] leading-4 text-[var(--text-muted)]"
              >
                {t('cliPicker.pinned')}
              </span>
            )}
          </div>
          {meta && (
            <div className="font-mono-code mt-0.5 truncate text-[0.6875rem] leading-snug tabular-nums text-[var(--text-muted)]">
              {meta}
            </div>
          )}
        </div>
        {entry.id === value
          ? <Check aria-hidden="true" data-cli-picker-check="" className="size-3.5 shrink-0 text-[var(--accent-fg)]" />
          : <span aria-hidden="true" className="size-3.5 shrink-0" />}
      </div>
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
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && activeIndex >= 0 ? optionId(activeIndex) : undefined}
        title={selectedState ? `${selectedName} · ${selectedState}` : selectedName}
        onClick={() => (open ? setOpenState(false) : openList())}
        onKeyDown={onKeyDown}
        onKeyUp={(event) => {
          // Space activates buttons on keyup; keydown already handled it.
          if (event.key === ' ') event.preventDefault();
        }}
        onBlur={() => { if (!pressingPopup.current) setOpenState(false); }}
        className={`flex h-[1.875rem] w-full min-w-0 cursor-pointer items-center gap-2 rounded-md border bg-[var(--bg-surface)] px-2.5 text-left text-xs leading-4 text-[var(--text-primary)] transition focus:border-[var(--accent-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-fg)]/20 disabled:cursor-default disabled:opacity-60 ${
          open ? 'border-[var(--accent-fg)] ring-2 ring-[var(--accent-fg)]/20' : 'border-[var(--border-default)]'
        } ${className ?? ''}`}
      >
        <CliBrandIcon id={value} size="xs" framed status={selected ? getCliAdapterStatus(selected) : 'none'} />
        <span className="min-w-0 flex-1 truncate font-medium">{selectedName}</span>
        {selectedState && (
          <span
            data-testid={testId ? `${testId}-state` : undefined}
            className="font-mono-code max-w-[45%] shrink-0 truncate text-[0.6875rem] tabular-nums text-[var(--text-muted)]"
          >
            {selectedState}
          </span>
        )}
        <ChevronDown
          aria-hidden="true"
          className={`size-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 motion-reduce:transition-none ${open ? 'rotate-180' : ''}`}
        />
      </button>
      {name && <input type="hidden" name={name} value={value} />}
      {portal && createPortal(
        <div
          ref={popupRef}
          data-testid={testId ? `${testId}-popup` : undefined}
          className="fixed z-[var(--z-overlay)] flex flex-col overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] text-xs shadow-lg"
        >
          <div
            ref={listRef}
            id={listId}
            role="listbox"
            tabIndex={-1}
            aria-label={label}
            className="min-h-0 overflow-y-auto overscroll-contain p-1"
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
                  <div
                    id={headingId}
                    role="presentation"
                    className="flex items-center gap-1.5 px-2 pb-1 pt-1.5 text-[0.625rem] font-medium text-[var(--text-muted)]"
                  >
                    <span>{t(section.labelKey)}</span>
                    <span className="tabular-nums">{section.entries.length}</span>
                  </div>
                  {rows}
                </div>
              );
            })}
          </div>
        </div>,
        portal,
      )}
    </>
  );
}
