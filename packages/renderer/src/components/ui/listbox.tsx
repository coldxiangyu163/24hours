import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { CheckIcon, ChevronDownIcon } from './icons';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { useFieldControl } from './field';
import { popupPortal, popupPortalTarget, usePopupLayer } from './popup-layer';
import { mergeRefs } from './refs';

// 下拉选择，规则见 docs/design-system.md「下拉选择」。
// 触发键是只读的 combobox（焦点一直留在触发键上，选项经 aria-activedescendant 高亮），弹层是 listbox。
// aria-selected 只表示当前值，不跟着键盘高亮走；高亮写在 data-highlighted 上。
// 弹层经 usePopupLayer 定位并进浮层栈：打开时 Esc 先关它，外层弹窗、设置浮层经 hasOverlayAbove 知道上面还有一层。
// 键盘导航（↑↓、Home、End、首字母、Enter、Esc）在 useListboxNavigation 里，字体、CLI、模型这类组合式选择器也用它。

export type SelectSize = 'md' | 'lg';

export interface SelectOption<T extends string = string> {
  value: T;
  /** 选项文字，也用于首字母跳转 */
  label: string;
  icon?: ReactNode;
  /** 第二行说明，见 ListboxOption */
  description?: ReactNode;
  disabled?: boolean;
}

export interface SelectProps<T extends string = string> {
  value: T;
  onChange: (value: T) => void;
  options: readonly SelectOption<T>[];
  /** 与 Input 同档：md 高 28、圆角 6；lg 高 32、圆角 8 */
  size?: SelectSize;
  disabled?: boolean;
  /** 当前值不在选项里时显示 */
  placeholder?: string;
  /**
   * 触发键里值前面的图标，--text-faint，同 Input 的 leading；弹层里的选项不带。
   * 一排没有可见标签的控件靠它说明是什么（优先级的旗子、工作区的文件夹）。
   */
  leading?: ReactNode;
  id?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
  'data-testid'?: string;
  /** 指向触发键 */
  ref?: Ref<HTMLButtonElement>;
  /** 只用来摆放 */
  className?: string;
}

// 与 Input 同高同圆角；它是点击控件，焦点用外扩的 .focus-ring；aria-invalid 时叠一圈 danger 描边。
// 显示方式、最小宽度、手形指针与过渡在 index.css 的 .ui-select-trigger（组件层），页面的 hidden、min-w-* 这类能覆盖
const TRIGGER =
  'ui-select-trigger focus-ring items-center gap-2 bg-[var(--bg-surface)] text-left text-13 text-[var(--text-primary)] shadow-[var(--shadow-control)] enabled:hover:bg-[var(--bg-elevated)] disabled:cursor-not-allowed disabled:opacity-50 aria-[invalid=true]:ring-1 aria-[invalid=true]:ring-inset aria-[invalid=true]:ring-[var(--danger-border)] pointer-coarse:min-h-11 forced-colors:border forced-colors:border-[ButtonText] [&_svg]:size-3.5 [&_svg]:shrink-0';
const TRIGGER_SIZE: Record<SelectSize, string> = {
  md: 'h-7 rounded-md px-2.5',
  lg: 'h-8 rounded-lg px-3',
};

/**
 * 触发键的外观：与 Input 同高同圆角，--bg-surface 底、--shadow-control 描边，悬停 --bg-elevated。
 * 给自己组合弹层的选择器用（字体、CLI、模型）；行尾的下箭头、文字截断由调用方摆。className 只用来摆放。
 */
export function selectTriggerClass({ size = 'md' }: { size?: SelectSize } = {}, className?: string): string {
  const base = `${TRIGGER} ${TRIGGER_SIZE[size]}`;
  return className ? `${base} ${className}` : base;
}

/** 弹层：圆角 8、--shadow-pop（自带 1px 描边）、--z-popover，内边距 4；定位由 usePopupLayer 写行内样式。 */
export const listboxPopupClass =
  'fixed z-[var(--z-popover)] flex flex-col overflow-y-auto overscroll-contain rounded-lg bg-[var(--bg-surface)] p-1 shadow-[var(--shadow-pop)] forced-colors:border forced-colors:border-[CanvasText]';

// 选项：最矮 28（触屏 44）、圆角 6、左右 8、13/20；带第二行说明时高度随内容，上下 4。
// 高亮 --bg-hover，高对比度模式下换成系统色外框
const OPTION =
  'flex min-h-7 shrink-0 cursor-pointer gap-2 rounded-md px-2 text-13 text-[var(--text-primary)] pointer-coarse:min-h-11 data-[highlighted=true]:bg-[var(--bg-hover)] aria-disabled:cursor-not-allowed aria-disabled:opacity-50 forced-colors:data-[highlighted=true]:outline-2 forced-colors:data-[highlighted=true]:-outline-offset-2 forced-colors:data-[highlighted=true]:outline-[Highlight] [&_svg]:size-3.5 [&_svg]:shrink-0';
const OPTION_ONE_LINE = 'items-center';
// 有说明时图标和对勾对齐第一行：图标放进 20 高的格子，14 的对勾往下 3
const OPTION_TWO_LINE = 'items-start py-1 [&>[data-check]]:mt-0.75';

export type ListboxOptionProps = Omit<ComponentPropsWithRef<'div'>, 'role'> & {
  /** 是不是当前值：写 aria-selected，并在行尾打 14 的对勾 */
  selected: boolean;
  /** 键盘或指针高亮的那一项 */
  highlighted: boolean;
  disabled?: boolean;
  icon?: ReactNode;
  /** 第二行说明，12/16 --text-muted，可以换行 */
  description?: ReactNode;
};

/** 弹层里的一行选项。Select 用它，字体、CLI、模型这类自带搜索的选择器也用它组合。 */
export function ListboxOption({
  selected,
  highlighted,
  disabled = false,
  icon,
  description,
  className,
  children,
  ...rest
}: ListboxOptionProps) {
  const twoLine = description !== undefined && description !== null && description !== false && description !== '';
  const look = `${OPTION} ${twoLine ? OPTION_TWO_LINE : OPTION_ONE_LINE}`;
  return (
    <div
      role="option"
      aria-selected={selected}
      aria-disabled={disabled || undefined}
      data-highlighted={highlighted}
      data-state={selected ? 'checked' : 'unchecked'}
      className={className ? `${look} ${className}` : look}
      {...rest}
    >
      {icon && twoLine ? (
        <span data-slot="icon" className="flex h-5 shrink-0 items-center">
          {icon}
        </span>
      ) : (
        icon
      )}
      {twoLine ? (
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate">{children}</span>
          <span data-slot="description" className="text-12 text-[var(--text-muted)]">
            {description}
          </span>
        </span>
      ) : (
        <span className="min-w-0 flex-1 truncate">{children}</span>
      )}
      {selected && <CheckIcon aria-hidden="true" data-check="" />}
    </div>
  );
}

// ── 键盘导航 ──
const TYPEAHEAD_RESET_MS = 500;

export interface ListboxNavigationItem {
  /** 首字母跳转比对的文字：选项上显示的名称 */
  label: string;
  /** 首字母跳转也比对这些文字，比如显示在第二行的 id */
  keywords?: readonly string[];
  disabled?: boolean;
}

export interface ListboxNavigationOptions {
  items: readonly ListboxNavigationItem[];
  /** 当前值的下标，不在列表里时 -1：打开时先高亮它，关着时首字母从它往后找 */
  selectedIndex: number;
  open: boolean;
  /** 键盘或 openAt 要打开、Esc 或 Tab 要关闭时调用；开关状态由调用方持有 */
  onOpenChange: (open: boolean) => void;
  /** Enter（只读触发键还有空格）选中高亮项时调用；关闭弹层、回焦和改值由调用方做 */
  onSelect: (index: number) => void;
  /** ↑↓ 到头后绕回另一端，默认 false */
  loop?: boolean;
  /**
   * 焦点在可输入的框里（组合框、带搜索的弹层），默认 false。这时字母和空格照常输入，不做首字母跳转；
   * Home、End 留给光标；没有高亮项时 Enter 不处理，交给调用方（比如提交输入的内容）
   */
  editable?: boolean;
  /**
   * 列表为空时也能打开，默认 false。弹层里除了选项还有加载中、出错这类状态行时传 true，
   * 否则空列表不打开
   */
  openWhenEmpty?: boolean;
  /** 选项的 id：键盘移动高亮时把它滚进弹层的可见范围，只滚弹层 */
  optionId?: (index: number) => string;
}

export interface ListboxNavigation {
  /** 高亮项的下标，没有时 -1；写 aria-activedescendant 和 ListboxOption 的 highlighted */
  active: number;
  /** 改高亮项；source 为 pointer（指针移到选项上）时不滚动弹层 */
  setActive: (index: number, source?: 'keyboard' | 'pointer') => void;
  /** 打开并高亮 index；不给时高亮当前值，当前值不可用时高亮第一个可用项。点击触发键时用它 */
  openAt: (index?: number) => void;
  /** 放在焦点所在的元素上：只读触发键，或组合框里的输入框 */
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

/**
 * 列表弹层的键盘导航（WAI-ARIA combobox + listbox）：↑↓ 打开并移动、Home、End、首字母、Enter 选中、Esc 关闭、
 * Tab 关闭后放行；跳过禁用项。焦点一直留在触发键或输入框上，高亮经 aria-activedescendant 指出。
 * 打开时的 Esc 会被拦下（不传给外层弹窗），关着时不拦截。
 */
export function useListboxNavigation({
  items,
  selectedIndex,
  open,
  onOpenChange,
  onSelect,
  loop = false,
  editable = false,
  openWhenEmpty = false,
  optionId,
}: ListboxNavigationOptions): ListboxNavigation {
  const [active, setActiveState] = useState(-1);
  const scrollOnChange = useRef(true);
  const typeahead = useRef({ text: '', at: 0 });
  const enabled = (index: number) => index >= 0 && index < items.length && !items[index]?.disabled;

  /** 从 from 往 step 方向找下一个可用项；loop 时绕回，找不到返回 -1 */
  const nextEnabled = (from: number, step: 1 | -1) => {
    for (let offset = 1; offset <= items.length; offset += 1) {
      const raw = from + step * offset;
      if (!loop && (raw < 0 || raw >= items.length)) return -1;
      const index = (raw + items.length * offset) % items.length;
      if (enabled(index)) return index;
    }
    return -1;
  };
  const first = () => nextEnabled(-1, 1);
  const last = () => nextEnabled(items.length, -1);

  const setActive = useCallback((index: number, source: 'keyboard' | 'pointer' = 'keyboard') => {
    scrollOnChange.current = source === 'keyboard';
    setActiveState(index);
  }, []);

  const openAt = (index?: number) => {
    if (items.length === 0 && !openWhenEmpty) return;
    setActive(index ?? (enabled(selectedIndex) ? selectedIndex : first()));
    onOpenChange(true);
  };

  // 键盘移动时让高亮项留在弹层可见范围内，只滚弹层
  useLayoutEffect(() => {
    if (!open || active < 0 || !optionId || !scrollOnChange.current) return;
    document.getElementById(optionId(active))?.scrollIntoView?.({ block: 'nearest' });
  }, [open, active, optionId]);

  // 关上后清掉首字母缓冲，下次打开重新拼
  useLayoutEffect(() => {
    if (!open) typeahead.current = { text: '', at: 0 };
  }, [open]);

  /** WAI-ARIA 首字母跳转：同一个字母连按在以它开头的项之间轮换，不同字母拼成前缀 */
  const findTypeahead = (key: string) => {
    const now = Date.now();
    const char = key.toLowerCase();
    const previous = typeahead.current;
    const text = (now - previous.at < TYPEAHEAD_RESET_MS ? previous.text : '') + char;
    typeahead.current = { text, at: now };
    const query = [...text].every((typed) => typed === char) ? char : text;
    const origin = open ? active : selectedIndex;
    const start = query.length === 1 ? origin + 1 : Math.max(origin, 0);
    const matches = (text: string) => text.toLowerCase().startsWith(query);
    for (let step = 0; step < items.length; step += 1) {
      const index = (start + step + items.length) % items.length;
      const item = items[index]!;
      if (enabled(index) && (matches(item.label) || item.keywords?.some(matches))) return index;
    }
    return -1;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (isImeComposingEvent(event.nativeEvent)) return;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        if (!open) {
          openAt();
          return;
        }
        const next = nextEnabled(active, event.key === 'ArrowDown' ? 1 : -1);
        if (next >= 0) setActive(next);
        return;
      }
      case 'Home':
      case 'End': {
        // 可输入的框里，Home、End 留给光标
        if (editable) return;
        event.preventDefault();
        const edge = event.key === 'Home' ? first() : last();
        if (open) setActive(edge);
        else openAt(edge);
        return;
      }
      case ' ':
      case 'Enter':
        // 带修饰键的 Enter、空格（⌘↵ / Ctrl+↵ 提交这类）交给外层，下拉不打开也不选中
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        if (event.key === ' ' && editable) return;
        if (editable && open && !enabled(active)) return;
        event.preventDefault();
        if (!open) openAt();
        else if (enabled(active)) onSelect(active);
        else onOpenChange(false);
        return;
      case 'Escape':
        // 关着时不拦截，交给外层浮层
        if (!open) return;
        event.preventDefault();
        event.stopPropagation();
        onOpenChange(false);
        return;
      case 'Tab':
        if (open) onOpenChange(false);
        return;
      default: {
        if (editable || event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) return;
        const match = findTypeahead(event.key);
        if (match < 0) return;
        event.preventDefault();
        if (open) setActive(match);
        else openAt(match);
      }
    }
  };

  return { active, setActive, openAt, onKeyDown };
}

export function Select<T extends string>({
  value,
  onChange,
  options,
  size = 'md',
  disabled = false,
  placeholder,
  leading,
  className,
  'data-testid': testId,
  ref,
  ...aria
}: SelectProps<T>) {
  const { labelId, ...field } = useFieldControl(aria);
  const listId = `${useId()}-listbox`;
  const optionId = useCallback((index: number) => `${listId}-${index}`, [listId]);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  const selectedIndex = options.findIndex((option) => option.value === value);
  const selected = options[selectedIndex];

  const close = (focusTrigger = false) => {
    setOpen(false);
    if (focusTrigger) triggerRef.current?.focus({ preventScroll: true });
  };

  const choose = (index: number) => {
    const option = options[index];
    if (!option || option.disabled) return;
    close(true);
    if (option.value !== value) onChange(option.value);
  };

  const nav = useListboxNavigation({
    items: options,
    selectedIndex,
    open,
    onOpenChange: (next) => {
      if (next && disabled) return;
      if (next) setOpen(true);
      else close();
    },
    onSelect: choose,
    optionId,
  });

  // 至少与触发键同宽；Esc（焦点不在触发键上时经浮层栈转来）关闭后回到触发键，点外部和触发键看不见时只关闭
  usePopupLayer({
    open,
    anchorRef: triggerRef,
    popupRef,
    onDismiss: (reason) => close(reason === 'escape'),
    fit: 'anchor',
  });

  const portal = open ? popupPortalTarget(triggerRef.current) : null;

  return (
    <>
      <button
        ref={mergeRefs(triggerRef, ref)}
        type="button"
        role="combobox"
        id={field.id}
        aria-label={field['aria-label']}
        aria-labelledby={field['aria-label'] ? undefined : (field['aria-labelledby'] ?? labelId)}
        aria-describedby={field['aria-describedby']}
        aria-invalid={field['aria-invalid'] || undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && nav.active >= 0 ? optionId(nav.active) : undefined}
        disabled={disabled}
        data-size={size}
        data-state={open ? 'open' : 'closed'}
        data-value={value}
        data-testid={testId}
        onClick={() => (open ? close() : nav.openAt())}
        onKeyDown={nav.onKeyDown}
        // 空格在 keyup 时触发按钮点击，keydown 已经处理过
        onKeyUp={(event) => {
          if (event.key === ' ') event.preventDefault();
        }}
        onBlur={() => close()}
        className={selectTriggerClass({ size }, className)}
      >
        {leading && (
          <span aria-hidden="true" data-slot="leading" className="flex text-[var(--text-faint)]">
            {leading}
          </span>
        )}
        {selected?.icon}
        <span className={`min-w-0 flex-1 truncate ${selected ? '' : 'text-[var(--text-faint)]'}`}>
          {selected?.label ?? placeholder}
        </span>
        <ChevronDownIcon aria-hidden="true" className="text-[var(--text-faint)]" />
      </button>
      {portal &&
        popupPortal(
          <div
            ref={popupRef}
            id={listId}
            role="listbox"
            aria-labelledby={field['aria-label'] ? undefined : (field['aria-labelledby'] ?? labelId)}
            aria-label={field['aria-label']}
            data-testid={testId ? `${testId}-listbox` : undefined}
            // 按下弹层时不让触发键失焦：焦点留在触发键上，弹层不会因为 blur 关掉
            onMouseDown={(event) => event.preventDefault()}
            className={listboxPopupClass}
          >
            {options.map((option, index) => (
              <ListboxOption
                key={option.value}
                id={optionId(index)}
                selected={index === selectedIndex}
                highlighted={index === nav.active}
                disabled={option.disabled}
                icon={option.icon}
                description={option.description}
                data-value={option.value}
                onPointerMove={() => {
                  if (index !== nav.active && !option.disabled) nav.setActive(index, 'pointer');
                }}
                onClick={() => choose(index)}
              >
                {option.label}
              </ListboxOption>
            ))}
          </div>,
          portal,
        )}
    </>
  );
}
