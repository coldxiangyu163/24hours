import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { RefreshCw, X } from 'lucide-react';
import { isValidModelSelector, type AdapterId, type AdapterModelOption } from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { ListboxOption, listboxPopupClass } from '../ui/listbox';
import { popupPortalTarget, usePopupLayer } from '../ui/popup-layer';
import { Tooltip } from '../ui/tooltip';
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
  const optionId = (index: number) => `${listId}-${index}`;

  useEffect(() => {
    setSearch((current) => current?.adapterId === adapterId ? current : null);
    if (!shell) void fetchModels(adapterId);
  }, [adapterId, authToken, daemonUrl, fetchModels, shell]);

  // 至少与输入框加按钮这一行同宽（最窄 320）；点外部、Esc（焦点不在输入框里时经浮层栈转来）和这一行看不见时都丢掉草稿
  usePopupLayer({
    open,
    anchorRef,
    popupRef,
    onDismiss: () => {
      lastPointer.current = null;
      setSearch(null);
    },
    fit: 'anchor',
    minWidth: 320,
  });

  // 只滚选项列表：滚动角色行所在的表单会把输入框带走
  useLayoutEffect(() => {
    if (!open || activeIndex < 0 || search?.pointer) return;
    document.getElementById(optionId(activeIndex))?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, choices, open, search?.pointer]);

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
    if (isImeComposingEvent(event.nativeEvent)) {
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
    else if (entry.result.source === 'cli') status = 'modelPicker.cli';
    else {
      switch (entry.result.fallbackReason) {
        case 'unsupported': status = 'modelPicker.fallbackUnsupported'; break;
        case 'not_found': status = 'modelPicker.fallbackNotFound'; break;
        case 'failed': status = 'modelPicker.fallbackFailed'; break;
        default: status = 'modelPicker.fallback';
      }
    }
  }
  const noMatches = Boolean(query.trim() && !matches.length && models.length);
  const invalidCustom = Boolean(query && !validQuery && !matches.length);
  const portal = open ? popupPortalTarget(anchorRef.current) : null;
  const editingFormValue = draft !== null && draft !== value;
  const shellLabel = t('modelPicker.shell');
  const paneName = contextLabel?.trim();
  const clearLabel = paneName ? t('modelPicker.clearFor', { name: paneName }) : t('modelPicker.clear');
  const refreshLabel = paneName ? t('modelPicker.refreshFor', { name: paneName }) : t('modelPicker.refresh');

  return (
    <div ref={anchorRef} className="flex min-w-0 items-center gap-1">
      <Input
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
        aria-activedescendant={open && activeIndex >= 0 ? optionId(activeIndex) : undefined}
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
        onBlur={() => setSearch(null)}
        className="font-mono-code min-w-0 flex-1"
      />
      {/* 搜索草稿不会作为模型覆盖提交 */}
      {name && editingFormValue && <input type="hidden" name={name} value={value} />}
      {!shell && (value || query) && (
        <Tooltip content={clearLabel}>
          <Button
            variant="secondary"
            size="md"
            iconOnly
            aria-label={clearLabel}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => choose('')}
          >
            <X aria-hidden="true" />
          </Button>
        </Tooltip>
      )}
      {!shell && (
        <Tooltip content={refreshLabel}>
          <Button
            variant="secondary"
            size="md"
            iconOnly
            aria-label={refreshLabel}
            disabled={entry?.refreshing}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              void fetchModels(adapterId, true);
              inputRef.current?.focus({ preventScroll: true });
              setSearch((current) => current?.adapterId === adapterId ? current : { adapterId, query: null });
            }}
          >
            <RefreshCw aria-hidden="true" className={entry?.loading ? 'animate-spin' : undefined} />
          </Button>
        </Tooltip>
      )}
      {portal && createPortal(
        <div
          ref={popupRef}
          // 按下弹层时不让输入框失焦：焦点留在输入框里，弹层不会因为 blur 关掉
          onMouseDown={(event) => event.preventDefault()}
          className={listboxPopupClass}
        >
          {/* 状态行通到弹层边缘：抵消弹层的 4 内边距 */}
          <div
            role="status"
            id={`${listId}-status`}
            title={entry?.error ?? entry?.result?.warning}
            className="-mx-1 -mt-1 mb-1 shrink-0 border-b border-[var(--border-subtle)] px-3 py-2 text-12 text-[var(--text-secondary)]"
          >
            {t(status)}
            {noMatches && <div>{t('modelPicker.noMatches')}</div>}
            {invalidCustom && <div>{t('modelPicker.invalid')}</div>}
          </div>
          <div
            id={listId}
            role="listbox"
            aria-label={label}
            aria-describedby={`${listId}-status`}
            aria-busy={entry?.loading}
            className="min-h-0 overflow-y-auto overscroll-contain"
          >
            {choices.map((option, index) => (
              <ListboxOption
                key={option.id}
                id={optionId(index)}
                selected={option.id === value}
                highlighted={activeIndex === index}
                onPointerMove={(event) => {
                  if (event.pointerType === 'touch') return;
                  // 指针没动（列表随键盘滚动时）不抢键盘的高亮
                  const previous = lastPointer.current;
                  if (previous?.x === event.clientX && previous.y === event.clientY) return;
                  lastPointer.current = { x: event.clientX, y: event.clientY };
                  if (index !== activeIndex) setSearch({ adapterId, query: draft, activeId: option.id, pointer: true });
                }}
                onClick={() => choose(option.id)}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 truncate">{option.label}</span>
                  {(option.id !== option.label || option.provider) && (
                    <span className="ml-auto min-w-0 max-w-[60%] truncate text-12 text-[var(--text-muted)]">
                      {option.id !== option.label && <span className="font-mono-code">{option.id}</span>}
                      {option.provider && <span>{option.id !== option.label && ' · '}{option.provider}</span>}
                    </span>
                  )}
                </span>
              </ListboxOption>
            ))}
          </div>
        </div>,
        portal,
      )}
    </div>
  );
}
