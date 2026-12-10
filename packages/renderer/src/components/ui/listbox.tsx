import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { useFieldControl } from './field';
import { popupPortalTarget, usePopupLayer } from './popup-layer';

// 下拉选择，规则见 docs/design-system.md「下拉选择」。
// 触发键是只读的 combobox（焦点一直留在触发键上，选项经 aria-activedescendant 高亮），弹层是 listbox。
// aria-selected 只表示当前值，不跟着键盘高亮走；高亮写在 data-highlighted 上。
// 弹层经 usePopupLayer 定位并进浮层栈：打开时 Esc 先关它，外层弹窗、设置浮层经 hasOverlayAbove 知道上面还有一层。

export type SelectSize = 'md' | 'lg';

export interface SelectOption<T extends string = string> {
  value: T;
  /** 选项文字，也用于首字母跳转 */
  label: string;
  icon?: ReactNode;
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
  id?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
  'data-testid'?: string;
  /** 只用来摆放 */
  className?: string;
}

// 与 Input 同高同圆角；它是点击控件，焦点用外扩的 .focus-ring；aria-invalid 时叠一圈 danger 描边
const TRIGGER =
  'focus-ring inline-flex min-w-0 cursor-pointer items-center gap-2 bg-[var(--bg-surface)] text-left text-13 text-[var(--text-primary)] shadow-[var(--shadow-control)] transition-[background-color,box-shadow] duration-150 ease-[var(--ease)] enabled:hover:bg-[var(--bg-elevated)] disabled:cursor-not-allowed disabled:opacity-50 aria-[invalid=true]:ring-1 aria-[invalid=true]:ring-inset aria-[invalid=true]:ring-[var(--danger-border)] pointer-coarse:min-h-11 forced-colors:border forced-colors:border-[ButtonText] [&_svg]:size-3.5 [&_svg]:shrink-0';
const TRIGGER_SIZE: Record<SelectSize, string> = {
  md: 'h-7 rounded-md px-2.5',
  lg: 'h-8 rounded-lg px-3',
};

/** 弹层：圆角 8、--shadow-pop（自带 1px 描边）、--z-popover，内边距 4；定位由 usePopupLayer 写行内样式。 */
export const listboxPopupClass =
  'fixed z-[var(--z-popover)] flex flex-col overflow-y-auto overscroll-contain rounded-lg bg-[var(--bg-surface)] p-1 shadow-[var(--shadow-pop)] forced-colors:border forced-colors:border-[CanvasText]';

// 选项：高 28（触屏 44）、圆角 6、左右 8、13/20；高亮 --bg-hover，高对比度模式下换成系统色外框
const OPTION =
  'flex h-7 shrink-0 cursor-pointer items-center gap-2 rounded-md px-2 text-13 text-[var(--text-primary)] pointer-coarse:min-h-11 data-[highlighted=true]:bg-[var(--bg-hover)] aria-disabled:cursor-not-allowed aria-disabled:opacity-50 forced-colors:data-[highlighted=true]:outline-2 forced-colors:data-[highlighted=true]:-outline-offset-2 forced-colors:data-[highlighted=true]:outline-[Highlight] [&_svg]:size-3.5 [&_svg]:shrink-0';

export type ListboxOptionProps = Omit<ComponentPropsWithRef<'div'>, 'role'> & {
  /** 是不是当前值：写 aria-selected，并在行尾打 14 的对勾 */
  selected: boolean;
  /** 键盘或指针高亮的那一项 */
  highlighted: boolean;
  disabled?: boolean;
  icon?: ReactNode;
};

/** 弹层里的一行选项。Select 用它，字体、CLI、模型这类自带搜索的选择器也用它组合。 */
export function ListboxOption({ selected, highlighted, disabled = false, icon, className, children, ...rest }: ListboxOptionProps) {
  return (
    <div
      role="option"
      aria-selected={selected}
      aria-disabled={disabled || undefined}
      data-highlighted={highlighted}
      data-state={selected ? 'checked' : 'unchecked'}
      className={className ? `${OPTION} ${className}` : OPTION}
      {...rest}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {selected && <Check aria-hidden="true" data-check="" />}
    </div>
  );
}

const TYPEAHEAD_RESET_MS = 500;

export function Select<T extends string>({
  value,
  onChange,
  options,
  size = 'md',
  disabled = false,
  placeholder,
  className,
  'data-testid': testId,
  ...aria
}: SelectProps<T>) {
  const { labelId, ...field } = useFieldControl(aria);
  const listId = `${useId()}-listbox`;
  const optionId = (index: number) => `${listId}-${index}`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const typeahead = useRef({ text: '', at: 0 });
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);

  const selectedIndex = options.findIndex((option) => option.value === value);
  const selected = options[selectedIndex];
  const enabled = (index: number) => index >= 0 && index < options.length && !options[index]?.disabled;

  /** 从 from 往 step 方向找下一个可用项，不循环；找不到返回 -1 */
  const nextEnabled = (from: number, step: 1 | -1) => {
    for (let index = from + step; index >= 0 && index < options.length; index += step) {
      if (enabled(index)) return index;
    }
    return -1;
  };
  const first = () => nextEnabled(-1, 1);
  const last = () => nextEnabled(options.length, -1);

  const close = (focusTrigger = false) => {
    setOpen(false);
    typeahead.current = { text: '', at: 0 };
    if (focusTrigger) triggerRef.current?.focus({ preventScroll: true });
  };

  const openList = (index?: number) => {
    if (disabled || options.length === 0) return;
    setActive(index ?? (enabled(selectedIndex) ? selectedIndex : first()));
    setOpen(true);
  };

  const choose = (index: number) => {
    const option = options[index];
    if (!option || option.disabled) return;
    close(true);
    if (option.value !== value) onChange(option.value);
  };

  // 至少与触发键同宽；Esc（焦点不在触发键上时经浮层栈转来）关闭后回到触发键，点外部和触发键看不见时只关闭
  usePopupLayer({
    open,
    anchorRef: triggerRef,
    popupRef,
    onDismiss: (reason) => close(reason === 'escape'),
    fit: 'anchor',
  });

  // 键盘移动时让高亮项留在弹层可见范围内，只滚弹层
  useLayoutEffect(() => {
    if (!open || active < 0) return;
    document.getElementById(optionId(active))?.scrollIntoView?.({ block: 'nearest' });
  }, [open, active, listId]);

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
    for (let step = 0; step < options.length; step += 1) {
      const index = (start + step + options.length) % options.length;
      if (enabled(index) && options[index]!.label.toLowerCase().startsWith(query)) return index;
    }
    return -1;
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (isImeComposingEvent(event.nativeEvent)) return;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        if (!open) {
          openList();
          return;
        }
        const next = nextEnabled(active, event.key === 'ArrowDown' ? 1 : -1);
        if (next >= 0) setActive(next);
        return;
      }
      case 'Home':
      case 'End': {
        event.preventDefault();
        const edge = event.key === 'Home' ? first() : last();
        if (open) setActive(edge);
        else openList(edge);
        return;
      }
      case 'Enter':
      case ' ':
        event.preventDefault();
        if (!open) openList();
        else if (enabled(active)) choose(active);
        else close();
        return;
      case 'Escape':
        // 关着时不拦截，交给外层浮层
        if (!open) return;
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      case 'Tab':
        if (open) close();
        return;
      default: {
        if (event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) return;
        const match = findTypeahead(event.key);
        if (match < 0) return;
        event.preventDefault();
        if (open) setActive(match);
        else openList(match);
      }
    }
  };

  const portal = open ? popupPortalTarget(triggerRef.current) : null;
  const trigger = `${TRIGGER} ${TRIGGER_SIZE[size]}`;

  return (
    <>
      <button
        ref={triggerRef}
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
        aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
        disabled={disabled}
        data-size={size}
        data-state={open ? 'open' : 'closed'}
        data-value={value}
        data-testid={testId}
        onClick={() => (open ? close() : openList())}
        onKeyDown={handleKeyDown}
        // 空格在 keyup 时触发按钮点击，keydown 已经处理过
        onKeyUp={(event) => {
          if (event.key === ' ') event.preventDefault();
        }}
        onBlur={() => close()}
        className={className ? `${trigger} ${className}` : trigger}
      >
        {selected?.icon}
        <span className={`min-w-0 flex-1 truncate ${selected ? '' : 'text-[var(--text-faint)]'}`}>
          {selected?.label ?? placeholder}
        </span>
        <ChevronDown aria-hidden="true" className="text-[var(--text-faint)]" />
      </button>
      {portal &&
        createPortal(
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
                highlighted={index === active}
                disabled={option.disabled}
                icon={option.icon}
                data-value={option.value}
                onPointerMove={() => {
                  if (index !== active && enabled(index)) setActive(index);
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
