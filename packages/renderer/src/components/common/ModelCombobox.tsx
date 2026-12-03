import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, RefreshCw, X } from 'lucide-react';
import { isValidModelSelector, type AdapterId, type AdapterModelOption } from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { rankModelOptions } from './rankModelOptions';

interface ModelComboboxProps {
  adapterId: AdapterId;
  value: string;
  onChange: (value: string) => void;
  id?: string;
  name?: string;
  label: string;
  contextLabel?: string;
  testId?: string;
  placeholder?: string;
}

interface Search {
  adapterId: AdapterId;
  query: string | null;
  activeId?: string;
  pointer?: boolean;
}

type Choice = Pick<AdapterModelOption, 'id' | 'label' | 'provider'>;
const EMPTY_MODELS: readonly AdapterModelOption[] = [];
const ACTION_CLASS = 'model-picker-action flex size-7 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] disabled:cursor-default disabled:opacity-60';

function placePopup(anchor: HTMLElement, popup: HTMLElement): boolean {
  const rect = anchor.getBoundingClientRect();
  const viewport = window.visualViewport;
  const viewLeft = viewport?.offsetLeft ?? 0;
  const viewTop = viewport?.offsetTop ?? 0;
  const viewWidth = viewport?.width ?? window.innerWidth;
  const viewBottom = viewTop + (viewport?.height ?? window.innerHeight);
  const viewRight = viewLeft + viewWidth;
  if (rect.bottom < viewTop || rect.top > viewBottom || rect.right < viewLeft || rect.left > viewRight) {
    return false;
  }

  const margin = 8;
  const gap = 4;
  const width = Math.max(0, Math.min(Math.max(rect.width, 320), viewWidth - margin * 2));
  const below = viewBottom - rect.bottom - gap - margin;
  const above = rect.top - viewTop - gap - margin;
  const maxHeight = 320;
  const openAbove = below < maxHeight && above > below;
  popup.style.width = `${width}px`;
  popup.style.left = `${Math.max(viewLeft + margin, Math.min(rect.left, viewRight - margin - width))}px`;
  popup.style.maxHeight = `${Math.max(0, Math.min(maxHeight, openAbove ? above : below))}px`;
  popup.style.top = openAbove ? 'auto' : `${rect.bottom + gap}px`;
  popup.style.bottom = openAbove ? `${window.innerHeight - rect.top + gap}px` : 'auto';
  return true;
}

export function ModelCombobox({
  adapterId, value, onChange, id, name, label, contextLabel, testId, placeholder,
}: ModelComboboxProps) {
  const { t } = useI18n();
  const entry = useAppStore((s) => s.adapterModels.get(adapterId));
  const fetchModels = useAppStore((s) => s.fetchAdapterModels);
  const daemonUrl = useAppStore((s) => s.daemonUrl);
  const authToken = useAppStore((s) => s.authToken);
  const shell = adapterId === 'shell';
  const models = entry?.result?.models ?? EMPTY_MODELS;
  const [search, setSearch] = useState<Search | null>(null);
  const open = !shell && search?.adapterId === adapterId;
  const draft = open ? search.query : null;
  const query = draft ?? '';
  const listId = `${useId()}-models`;
  const anchorRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pressingPopup = useRef(false);
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  const matches = useMemo(() => open ? rankModelOptions(models, query) : EMPTY_MODELS, [models, open, query]);
  const validQuery = isValidModelSelector(query);
  const choices = useMemo<readonly Choice[]>(() => {
    if (validQuery && !matches.some((model) => model.id === query)) {
      return [...matches, { id: query, label: t('modelPicker.custom') }];
    }
    return matches;
  }, [matches, query, t, validQuery]);
  const markedId = search?.activeId ?? (draft === null ? value : undefined);
  let activeIndex = choices.findIndex((option) => option.id === markedId);
  if (activeIndex < 0 && query.trim() && choices.length) activeIndex = 0;

  useEffect(() => {
    setSearch((current) => current?.adapterId === adapterId ? current : null);
    if (!shell) void fetchModels(adapterId);
  }, [adapterId, authToken, daemonUrl, fetchModels, shell]);

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const popup = popupRef.current;
    if (!open || !anchor || !popup) return;
    const updatePosition = () => {
      if (!placePopup(anchor, popup)) setSearch(null);
    };
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node && popup.contains(event.target))) updatePosition();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      pressingPopup.current = popup.contains(target);
      if (!pressingPopup.current && !anchor.contains(target)) setSearch(null);
    };
    const finishPress = () => {
      const focused = document.activeElement;
      if (pressingPopup.current && (focused === document.body || popup.contains(focused))) {
        inputRef.current?.focus({ preventScroll: true });
      }
      pressingPopup.current = false;
    };
    updatePosition();
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updatePosition) : undefined;
    resize?.observe(anchor);
    // IntersectionObserver also sees clipping by the form's own scrolling ancestors.
    const visibility = typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver(([entry]) => {
      if (entry && (!entry.isIntersecting || entry.intersectionRatio === 0)) setSearch(null);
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

  // Scroll only the option list. Scrolling a role row's enclosing form can move the anchor.
  useLayoutEffect(() => {
    const list = listRef.current;
    const option = list?.children[activeIndex];
    if (!list || !option || search?.pointer) return;
    const bounds = list.getBoundingClientRect();
    const item = option.getBoundingClientRect();
    if (item.top < bounds.top) list.scrollTop += item.top - bounds.top;
    else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom;
  }, [activeIndex, choices, search?.pointer]);

  function openList() {
    if (open || shell) return;
    setSearch({ adapterId, query: null });
    void fetchModels(adapterId);
  }

  function choose(next: string) {
    if (shell || (next !== '' && !isValidModelSelector(next))) return;
    inputRef.current?.focus({ preventScroll: true });
    onChange(next);
    setSearch(null);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    switch (event.key) {
      case 'Escape':
        if (open) {
          event.stopPropagation();
          event.preventDefault();
          setSearch(null);
        }
        break;
      case 'Tab':
        setSearch(null);
        break;
      case 'Enter':
        event.stopPropagation();
        event.preventDefault();
        if (!open) openList();
        else if (activeIndex >= 0) choose(choices[activeIndex].id);
        else if (draft === '') choose('');
        break;
      case 'ArrowDown':
      case 'ArrowUp': {
        event.stopPropagation();
        event.preventDefault();
        if (!open) openList();
        const options = open ? choices : models;
        if (!options.length) break;
        const next = event.key === 'ArrowDown'
          ? (activeIndex + 1) % options.length
          : activeIndex <= 0 ? options.length - 1 : activeIndex - 1;
        setSearch({ adapterId, query: draft, activeId: options[next].id });
        break;
      }
    }
  }

  let status: TranslationKey = 'modelPicker.loading';
  if (!entry?.loading && entry?.error) status = 'modelPicker.error';
  else if (!entry?.loading && entry?.result) {
    if (!models.length || entry.result.source === 'none') status = 'modelPicker.empty';
    else status = entry.result.source === 'cli' ? 'modelPicker.cli' : 'modelPicker.fallback';
  }
  const noMatches = Boolean(query.trim() && !matches.length && models.length);
  const invalidCustom = Boolean(query && !validQuery && !matches.length);
  const portal = open && (anchorRef.current?.closest('dialog, [role="dialog"]') ?? anchorRef.current?.ownerDocument.body);
  const editingFormValue = draft !== null && draft !== value;
  const shellLabel = t('modelPicker.shell');
  const paneName = contextLabel?.trim();
  const clearLabel = paneName ? t('modelPicker.clearFor', { name: paneName }) : t('modelPicker.clear');
  const refreshLabel = paneName ? t('modelPicker.refreshFor', { name: paneName }) : t('modelPicker.refresh');

  return (
    <div
      ref={anchorRef}
      className={`flex min-w-0 items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] focus-within:border-[var(--accent)] focus-within:ring-2 focus-within:ring-[var(--accent-soft)] ${shell ? 'opacity-60' : ''}`}
    >
      <div className="relative flex min-w-0 flex-1 items-center self-stretch">
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          id={id}
          name={editingFormValue ? undefined : name}
          data-testid={testId}
          disabled={shell}
          aria-label={label}
          aria-description={shell ? shellLabel : undefined}
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open && activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder={shell ? shellLabel : open ? t('modelPicker.search') : placeholder ?? t('modelPicker.default')}
          value={shell ? '' : draft ?? value}
          title={shell ? shellLabel : value || undefined}
          onFocus={(event) => {
            if (!open && value) event.currentTarget.select();
            openList();
          }}
          onClick={openList}
          onChange={(event) => setSearch({ adapterId, query: event.target.value })}
          onKeyDown={onKeyDown}
          onBlur={() => { if (!pressingPopup.current) setSearch(null); }}
          className={`font-mono-code min-w-0 flex-1 self-stretch bg-transparent py-1.5 pl-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus-visible:outline-none ${shell || value || query ? 'pr-2' : 'pr-7'}`}
        />
        {/* A search draft is never submitted as the committed model override. */}
        {name && editingFormValue && <input type="hidden" name={name} value={value} />}
        {!shell && (value || query ? (
          <button
            type="button"
            aria-label={clearLabel}
            title={clearLabel}
            className={ACTION_CLASS}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => choose('')}
          >
            <X aria-hidden="true" className="size-3.5" />
          </button>
        ) : (
          <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2 top-1/2 size-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
        ))}
      </div>
      {!shell && (
        <button
          type="button"
          aria-label={refreshLabel}
          title={refreshLabel}
          disabled={entry?.loading}
          className={ACTION_CLASS}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            void fetchModels(adapterId, true);
            inputRef.current?.focus({ preventScroll: true });
            setSearch((current) => current?.adapterId === adapterId ? current : { adapterId, query: null });
          }}
        >
          <RefreshCw aria-hidden="true" className={`size-3.5 ${entry?.loading ? 'motion-safe:animate-spin' : ''}`} />
        </button>
      )}
      {portal && createPortal(
        <div ref={popupRef} className="fixed z-[var(--z-overlay)] flex flex-col overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] text-xs shadow-lg">
          <div
            role="status"
            id={`${listId}-status`}
            title={entry?.error ?? entry?.result?.warning}
            className="shrink-0 border-b border-[var(--border-subtle)] px-3 py-2 leading-snug text-[var(--text-secondary)]"
          >
            {t(status)}
            {noMatches && <div>{t('modelPicker.noMatches')}</div>}
            {invalidCustom && <div>{t('modelPicker.invalid')}</div>}
          </div>
          <div
            ref={listRef}
            id={listId}
            role="listbox"
            tabIndex={-1}
            aria-label={label}
            aria-describedby={`${listId}-status`}
            aria-busy={entry?.loading}
            className="min-h-0 overflow-y-auto overscroll-contain p-1 empty:p-0"
          >
            {choices.map((option, index) => (
              <div
                key={option.id}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={activeIndex === index}
                onPointerMove={(event) => {
                  if (event.pointerType === 'touch') return;
                  const previous = lastPointer.current;
                  if (previous?.x === event.clientX && previous.y === event.clientY) return;
                  lastPointer.current = { x: event.clientX, y: event.clientY };
                  if (index !== activeIndex) setSearch({ adapterId, query: draft, activeId: option.id, pointer: true });
                }}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(option.id)}
                className="model-picker-option flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-[var(--text-primary)]"
              >
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <div className="font-medium">{option.label}</div>
                  {(option.id !== option.label || option.provider) && (
                    <div className="mt-0.5 text-[0.6875rem] leading-snug text-[var(--text-muted)]">
                      {option.id !== option.label && <span className="font-mono-code">{option.id}</span>}
                      {option.provider && <span>{option.id !== option.label && ' · '}{option.provider}</span>}
                    </div>
                  )}
                </div>
                {option.id === value && <Check aria-hidden="true" className="size-3.5 shrink-0 text-[var(--accent-fg)]" />}
              </div>
            ))}
          </div>
        </div>,
        portal,
      )}
    </div>
  );
}
