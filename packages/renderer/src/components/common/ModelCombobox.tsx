import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  ChevronDownIcon,
  CloseIcon,
  LoadingIcon,
  RefreshIcon,
} from '../ui/icons';
import { isValidModelSelector, type AdapterId, type AdapterModelOption } from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { ListboxOption, listboxPopupClass, useListboxNavigation } from '../ui/listbox';
import { popupPortal, popupPortalTarget, usePopupLayer } from '../ui/popup-layer';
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
  /** 搜索草稿；null 表示刚打开、还没输入 */
  query: string | null;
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
  // 关着时也给出完整列表：键盘打开（↓、Enter）时导航要知道有哪些项、当前值在哪
  const matches = useMemo(() => open ? rankModelOptions(models, query) : models, [models, open, query]);
  const validQuery = isValidModelSelector(query);
  const choices = useMemo<readonly Choice[]>(() => {
    if (validQuery && !matches.some((model) => model.id === query)) {
      return [...matches, { id: query, label: t('modelPicker.custom') }];
    }
    return matches;
  }, [matches, query, t, validQuery]);
  const optionId = useCallback((index: number) => `${listId}-${index}`, [listId]);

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

  /** 打开列表并拉取模型；刷新键已经强制拉取过时传 false */
  function show(fetch = true) {
    if (shell) return;
    setSearch((current) => current?.adapterId === adapterId ? current : { adapterId, query: null });
    if (fetch) void fetchModels(adapterId);
  }

  function choose(next: string) {
    if (shell || (next !== '' && !isValidModelSelector(next))) return;
    inputRef.current?.focus({ preventScroll: true });
    onChange(next);
    setSearch(null);
  }

  // 焦点在输入框里（editable）：字母和空格是搜索词，Home、End 移动光标；Esc、Tab 和关上弹层都丢掉草稿。
  // 弹层里还有加载中、出错的状态行，所以列表为空时 ↓ 也打开（openWhenEmpty）
  const nav = useListboxNavigation({
    items: choices,
    selectedIndex: choices.findIndex((option) => option.id === value),
    open,
    onOpenChange: (next) => (next ? show() : setSearch(null)),
    onSelect: (index) => choose(choices[index].id),
    loop: true,
    editable: true,
    openWhenEmpty: true,
    optionId,
  });
  const activeIndex = nav.active < choices.length ? nav.active : -1;

  /** 聚焦、点击输入框或刷新时打开：高亮当前值，当前值不在列表里就不高亮 */
  function openList(fetch = true) {
    if (open || shell) return;
    nav.setActive(models.findIndex((option) => option.id === value));
    show(fetch);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    // 输入法组字时的按键不传给外层弹窗（Esc 是取消组字）
    if (isImeComposingEvent(event.nativeEvent)) {
      event.stopPropagation();
      return;
    }
    // 没有高亮项时 Enter 由这里处理（导航在 editable 下不管）：
    // 清空了输入框就清掉模型覆盖；无效的 ID 留着弹层，状态行显示原因
    if (event.key === 'Enter' && open && activeIndex < 0) {
      event.preventDefault();
      if (draft === '') choose('');
      return;
    }
    nav.onKeyDown(event);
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
        onClick={() => openList()}
        onChange={(event) => {
          setSearch({ adapterId, query: event.target.value });
          // 有搜索词时高亮第一项，Enter 直接选它；清空时不高亮
          nav.setActive(event.target.value.trim() ? 0 : -1);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => setSearch(null)}
        // 下箭头一直占着位置：插槽出现、消失会换掉输入框外层，正在输入的框会失焦
        trailing={shell ? undefined : <ChevronDownIcon aria-hidden="true" />}
        className="font-mono-code flex-1"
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
            <CloseIcon aria-hidden="true" />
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
              // 输入框聚焦时经 onFocus 打开列表；已经聚焦（按下这个键不抢焦点）时直接打开
              if (document.activeElement === inputRef.current) openList(false);
              else inputRef.current?.focus({ preventScroll: true });
            }}
          >
            {entry?.loading ? <LoadingIcon className="animate-spin" aria-hidden="true" /> : <RefreshIcon aria-hidden="true" />}
          </Button>
        </Tooltip>
      )}
      {portal && popupPortal(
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
                // 第二行是模型 ID 与提供方
                description={
                  option.id !== option.label || option.provider ? (
                    <>
                      {option.id !== option.label && <span className="font-mono-code">{option.id}</span>}
                      {option.provider && <span>{option.id !== option.label && ' · '}{option.provider}</span>}
                    </>
                  ) : undefined
                }
                onPointerMove={(event) => {
                  if (event.pointerType === 'touch') return;
                  // 指针没动（列表随键盘滚动时）不抢键盘的高亮
                  const previous = lastPointer.current;
                  if (previous?.x === event.clientX && previous.y === event.clientY) return;
                  lastPointer.current = { x: event.clientX, y: event.clientY };
                  if (index !== activeIndex) nav.setActive(index, 'pointer');
                }}
                onClick={() => choose(option.id)}
              >
                {option.label}
              </ListboxOption>
            ))}
          </div>
        </div>,
        portal,
      )}
    </div>
  );
}
