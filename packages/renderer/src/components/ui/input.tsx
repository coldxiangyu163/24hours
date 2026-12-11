import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ComponentPropsWithRef,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { CloseIcon, SearchIcon } from './icons';
import { useI18n } from '../../i18n';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { Button } from './button';
import { useFieldControl } from './field';
import { mergeRefs } from './refs';

// 文字输入、多行输入与搜索框，规则见 docs/design-system.md「文本输入」「搜索框」。
// 都是原生元素加类，原生属性原样透传；className 只用来摆放（宽度、外边距、弹性子项）。
// 宽度不设默认值：放在 Field 里随列宽拉满，其余由页面给 w-*、flex-1。
// 带框内插槽（leading、trailing）时外面包一层 span，className 加在这层上，输入框随它拉满。

export type InputSize = 'md' | 'lg';
/** default：带框；inline：无框的就地编辑（任务抽屉），字号、字重、颜色随外层 */
export type InputVariant = 'default' | 'inline';

export interface InputStyle {
  size?: InputSize;
  variant?: InputVariant;
}

// 焦点只用内嵌外框（压在描边上，只有一层）；aria-invalid 时叠一圈 danger 描边；禁用 50%
const BASE =
  'focus-ring-inset min-w-0 placeholder:text-[var(--text-faint)] transition-[background-color,box-shadow] duration-150 ease-[var(--ease)] disabled:cursor-not-allowed disabled:opacity-50 aria-[invalid=true]:ring-1 aria-[invalid=true]:ring-inset aria-[invalid=true]:ring-[var(--danger-border)]';

// 13/20，底色 --bg-surface（D8），--shadow-control 描边；高对比度模式下补一圈系统色边框
const BOXED =
  'bg-[var(--bg-surface)] text-13 text-[var(--text-primary)] shadow-[var(--shadow-control)] forced-colors:border forced-colors:border-[CanvasText]';

const INPUT_SIZE: Record<InputSize, string> = {
  md: 'h-7 rounded-md px-2.5',
  lg: 'h-8 rounded-lg px-3',
};

// 最矮 3 行：行高 20 × 3 加上下内边距
const TEXTAREA_SIZE: Record<InputSize, string> = {
  md: 'min-h-[4.25rem] rounded-md px-2.5 py-1',
  lg: 'min-h-[4.5rem] rounded-lg px-3 py-1.5',
};

/** vertical：只能纵向拉伸（默认）；none：不能拉伸，比如高度随内容或由布局决定 */
export type TextareaResize = 'vertical' | 'none';
const RESIZE: Record<TextareaResize, string> = { vertical: 'resize-y', none: 'resize-none' };

export interface TextareaStyle extends InputStyle {
  resize?: TextareaResize;
}

// 无框款不定字号和颜色（preflight 让表单元素继承 font 与 color），悬停给 --bg-hover
const INLINE = 'rounded-md bg-transparent px-1.5 py-0.5 hover:bg-[var(--bg-hover)]';

// type="number"：等宽数字，隐藏系统的上下箭头（D16），三端外观一致；需要按键调整的小范围数值用 Stepper
const NUMBER =
  'tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none';

export function inputClass({ size = 'md', variant = 'default' }: InputStyle = {}, className?: string): string {
  const parts = [BASE, variant === 'inline' ? INLINE : `${BOXED} ${INPUT_SIZE[size]}`];
  if (className) parts.push(className);
  return parts.join(' ');
}

export function textareaClass(
  { size = 'md', variant = 'default', resize = 'vertical' }: TextareaStyle = {},
  className?: string,
): string {
  const parts = [BASE, variant === 'inline' ? INLINE : `${BOXED} ${TEXTAREA_SIZE[size]}`, RESIZE[resize]];
  if (className) parts.push(className);
  return parts.join(' ');
}

// ── 框内插槽 ──
// 插槽离框边的距离同输入框的左右内边距（md 10、lg 12、无框款 6），与文字之间留 6；
// 插槽宽度随内容和界面字号变化，渲染后量一次，把输入框那一侧的内边距让出来，文字不会压到插槽上。
const SLOT_INSET: Record<'md' | 'lg' | 'inline', { start: string; end: string; rem: string }> = {
  md: { start: 'left-2.5', end: 'right-2.5', rem: '0.625rem' },
  lg: { start: 'left-3', end: 'right-3', rem: '0.75rem' },
  inline: { start: 'left-1.5', end: 'right-1.5', rem: '0.375rem' },
};
const SLOT_GAP = '0.375rem';
// 插槽不接指针，点上去落到输入框；图标 14、--text-faint，文字 --text-muted
const SLOT = 'pointer-events-none absolute flex items-center text-[var(--text-muted)] [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-[var(--text-faint)]';

/** 量插槽的宽度；present 变了（插槽出现、消失）时重新挂观察。 */
function useSlotWidth(present: boolean) {
  const ref = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!present || !node) return;
    const measure = () => setWidth(node.getBoundingClientRect().width);
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(node);
    return () => observer?.disconnect();
  }, [present]);
  return [ref, width] as const;
}

const slotPadding = (width: number, inset: string) => `calc(${width}px + ${inset} + ${SLOT_GAP})`;
const hasSlot = (slot: ReactNode) => slot !== undefined && slot !== null && slot !== false && slot !== '';

// 原生 input 有数字型的 size 属性，这里换成尺寸档
export type InputProps = Omit<ComponentPropsWithRef<'input'>, 'size'> &
  InputStyle & {
    /** 框内左侧的图标或短文本（前缀）；不接指针，文字经 aria-describedby 读出，只放图标时图标加 aria-hidden */
    leading?: ReactNode;
    /** 框内右侧的图标或短文本（后缀、单位）；同 leading */
    trailing?: ReactNode;
  };

export function Input({ size = 'md', variant = 'default', leading, trailing, className, style, ...rest }: InputProps) {
  const { labelId: _labelId, ...props } = useFieldControl(rest);
  const slotId = useId();
  const hasLeading = hasSlot(leading);
  const hasTrailing = hasSlot(trailing);
  const [leadingRef, leadingWidth] = useSlotWidth(hasLeading);
  const [trailingRef, trailingWidth] = useSlotWidth(hasTrailing);
  const number = props.type === 'number' ? NUMBER : '';

  if (!hasLeading && !hasTrailing) {
    return (
      <input
        data-size={size}
        data-variant={variant}
        className={inputClass({ size, variant }, [number, className].filter(Boolean).join(' '))}
        style={style}
        {...props}
      />
    );
  }

  const inset = SLOT_INSET[variant === 'inline' ? 'inline' : size];
  const leadingId = `${slotId}-leading`;
  const trailingId = `${slotId}-trailing`;
  // 插槽里的文字（前缀、单位）作为说明读出；只有 aria-hidden 图标的插槽读出来是空的
  const describedBy = [props['aria-describedby'], hasLeading && leadingId, hasTrailing && trailingId]
    .filter(Boolean)
    .join(' ');
  const padding: CSSProperties = {
    paddingInlineStart: hasLeading ? slotPadding(leadingWidth, inset.rem) : undefined,
    paddingInlineEnd: hasTrailing ? slotPadding(trailingWidth, inset.rem) : undefined,
  };
  // 外层的显示方式在 index.css 的 .ui-input-group（组件层），页面的 hidden 这类能覆盖
  const wrapper = 'ui-input-group relative items-center';
  const slotText = variant === 'inline' ? '' : 'text-13';
  return (
    <span data-size={size} className={className ? `${wrapper} ${className}` : wrapper}>
      {hasLeading && (
        <span ref={leadingRef} id={leadingId} className={`${SLOT} ${slotText} ${inset.start}`}>
          {leading}
        </span>
      )}
      <input
        data-size={size}
        data-variant={variant}
        className={inputClass({ size, variant }, `w-full ${number}`)}
        style={{ ...style, ...padding }}
        {...props}
        aria-describedby={describedBy || undefined}
      />
      {hasTrailing && (
        <span ref={trailingRef} id={trailingId} className={`${SLOT} ${slotText} ${inset.end}`}>
          {trailing}
        </span>
      )}
    </span>
  );
}

export type TextareaProps = ComponentPropsWithRef<'textarea'> & TextareaStyle;

export function Textarea({ size = 'md', variant = 'default', resize = 'vertical', rows = 3, className, ...rest }: TextareaProps) {
  const { labelId: _labelId, ...props } = useFieldControl(rest);
  return (
    <textarea
      rows={rows}
      data-size={size}
      data-variant={variant}
      data-resize={resize}
      className={textareaClass({ size, variant, resize }, className)}
      {...props}
    />
  );
}

/**
 * 不经 React 改受控输入框的值：用原型上的 setter 写值，再派发 input 事件，
 * React 的 onChange 照常触发，受控与非受控两种用法都能清空。
 */
function setNativeValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/** default：基于 Input 的带框款；popover：弹层顶部的无框款，下边一条分隔线 */
export type SearchInputVariant = 'default' | 'popover';
/**
 * clear-first：有内容时 Esc 先清空，已空再交给外层浮层（默认）；
 * propagate：Esc 不拦截也不清空，直接交给外层，给弹层里的搜索框用，关上弹层时保留搜索词。
 */
export type SearchInputEscapeBehavior = 'clear-first' | 'propagate';

export type SearchInputProps = Omit<InputProps, 'variant' | 'type' | 'leading' | 'trailing'> & {
  variant?: SearchInputVariant;
  /** 带框款的尺寸，同 Input；popover 款固定 36 高，不看它 */
  size?: InputSize;
  /** 右侧的按键提示，放 <Kbd aria-hidden>；内容为空时显示，有内容时让位给清除键 */
  trailing?: ReactNode;
  escapeBehavior?: SearchInputEscapeBehavior;
};

// 左侧 14 的放大镜，离左边与输入框内边距同距：输入框左内边距 = 内边距 + 14 + 6。
// 清除键（24）上下居中，离右边 2（md）、4（lg）或 6（弹层款），有内容时右内边距让出它的位置再加 4
interface SearchLook {
  input: string;
  icon: string;
  clear: string;
  filled: string;
  /** trailing 插槽的位置与离右边的距离 */
  trailing: string;
  inset: string;
}
const SEARCH: Record<'md' | 'lg' | 'popover', SearchLook> = {
  md: {
    input: `${BOXED} ${INPUT_SIZE.md} w-full pl-[1.875rem]`,
    icon: 'left-2.5',
    clear: 'right-0.5',
    filled: 'pr-[1.875rem]',
    trailing: 'right-2.5',
    inset: '0.625rem',
  },
  lg: {
    input: `${BOXED} ${INPUT_SIZE.lg} w-full pl-8`,
    icon: 'left-3',
    clear: 'right-1',
    filled: 'pr-8',
    trailing: 'right-3',
    inset: '0.75rem',
  },
  popover: {
    input: 'h-9 w-full bg-transparent px-2.5 pl-[1.875rem] text-13 text-[var(--text-primary)]',
    icon: 'left-2.5',
    clear: 'right-1.5',
    filled: 'pr-[2.125rem]',
    trailing: 'right-2.5',
    inset: '0.625rem',
  },
};

/**
 * 搜索框：有内容时出现清除键；点清除键或按 Esc 都清空并把焦点留在输入框。
 * 内容已空时 Esc 不拦截，交给外层浮层（浮层栈在 window 上监听 Esc）；escapeBehavior="propagate" 时一律不拦截。
 */
export function SearchInput({
  variant = 'default',
  size = 'md',
  trailing,
  escapeBehavior = 'clear-first',
  className,
  style,
  ref,
  value,
  defaultValue,
  onChange,
  onKeyDown,
  disabled,
  ...rest
}: SearchInputProps) {
  const { t } = useI18n();
  const { labelId: _labelId, ...props } = useFieldControl(rest);
  const inputRef = useRef<HTMLInputElement>(null);
  const [uncontrolled, setUncontrolled] = useState(String(defaultValue ?? ''));
  const hasValue = (value !== undefined ? String(value) : uncontrolled) !== '';
  const showTrailing = !hasValue && hasSlot(trailing);
  const [trailingRef, trailingWidth] = useSlotWidth(showTrailing);
  const look = SEARCH[variant === 'popover' ? 'popover' : size];

  const clear = () => {
    const input = inputRef.current;
    if (!input) return;
    setNativeValue(input, '');
    input.focus({ preventScroll: true });
  };

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (value === undefined) setUncontrolled(event.target.value);
    onChange?.(event);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented || event.key !== 'Escape' || escapeBehavior === 'propagate' || !hasValue) return;
    if (isImeComposingEvent(event.nativeEvent)) return;
    // 有内容时 Esc 只清空，不让外层弹窗或抽屉跟着关
    event.preventDefault();
    event.stopPropagation();
    clear();
  };

  // 外层的显示方式在 index.css 的 .ui-input-group（组件层）：弹层顶部款占满一行，其余行内
  const wrapper =
    variant === 'popover' ? 'ui-input-group relative items-center border-b border-[var(--border-subtle)]' : 'ui-input-group relative items-center';

  return (
    <span
      data-variant={variant}
      data-size={variant === 'popover' ? undefined : size}
      data-state={hasValue ? 'filled' : 'empty'}
      className={className ? `${wrapper} ${className}` : wrapper}
    >
      <SearchIcon aria-hidden="true" className={`pointer-events-none absolute ${look.icon} size-3.5 text-[var(--text-faint)]`} />
      <input
        ref={mergeRefs(inputRef, ref)}
        type="search"
        value={value}
        defaultValue={defaultValue}
        disabled={disabled}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        style={showTrailing ? { ...style, paddingInlineEnd: slotPadding(trailingWidth, look.inset) } : style}
        className={`${BASE} ${look.input} ${hasValue ? look.filled : ''} [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none`}
        {...props}
      />
      {showTrailing && (
        <span ref={trailingRef} className={`${SLOT} ${look.trailing}`}>
          {trailing}
        </span>
      )}
      {hasValue && !disabled && (
        <Button
          size="sm"
          iconOnly
          aria-label={t('common.clearSearch')}
          className={`absolute ${look.clear}`}
          onClick={clear}
        >
          <CloseIcon aria-hidden="true" />
        </Button>
      )}
    </span>
  );
}
