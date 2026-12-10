import { useRef, useState, type ChangeEvent, type ComponentPropsWithRef, type KeyboardEvent } from 'react';
import { Search, X } from 'lucide-react';
import { useI18n } from '../../i18n';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { Button } from './button';
import { useFieldControl } from './field';
import { mergeRefs } from './refs';

// 文字输入、多行输入与搜索框，规则见 docs/design-system.md「文本输入」「搜索框」。
// 都是原生元素加类，原生属性原样透传；className 只用来摆放（宽度、外边距、弹性子项）。
// 宽度不设默认值：放在 Field 里随列宽拉满，其余由页面给 w-*、flex-1。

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

// 最矮 3 行：行高 20 × 3 加上下内边距；只能纵向拉伸
const TEXTAREA_SIZE: Record<InputSize, string> = {
  md: 'min-h-[4.25rem] resize-y rounded-md px-2.5 py-1',
  lg: 'min-h-[4.5rem] resize-y rounded-lg px-3 py-1.5',
};

// 无框款不定字号和颜色（preflight 让表单元素继承 font 与 color），悬停给 --bg-hover
const INLINE = 'rounded-md bg-transparent px-1.5 py-0.5 hover:bg-[var(--bg-hover)]';

export function inputClass({ size = 'md', variant = 'default' }: InputStyle = {}, className?: string): string {
  const parts = [BASE, variant === 'inline' ? INLINE : `${BOXED} ${INPUT_SIZE[size]}`];
  if (className) parts.push(className);
  return parts.join(' ');
}

export function textareaClass({ size = 'md', variant = 'default' }: InputStyle = {}, className?: string): string {
  const parts = [BASE, variant === 'inline' ? `${INLINE} resize-y` : `${BOXED} ${TEXTAREA_SIZE[size]}`];
  if (className) parts.push(className);
  return parts.join(' ');
}

// 原生 input 有数字型的 size 属性，这里换成尺寸档
export type InputProps = Omit<ComponentPropsWithRef<'input'>, 'size'> & InputStyle;

export function Input({ size = 'md', variant = 'default', className, ...rest }: InputProps) {
  const { labelId: _labelId, ...props } = useFieldControl(rest);
  return (
    <input
      data-size={size}
      data-variant={variant}
      className={inputClass({ size, variant }, className)}
      {...props}
    />
  );
}

export type TextareaProps = ComponentPropsWithRef<'textarea'> & InputStyle;

export function Textarea({ size = 'md', variant = 'default', rows = 3, className, ...rest }: TextareaProps) {
  const { labelId: _labelId, ...props } = useFieldControl(rest);
  return (
    <textarea
      rows={rows}
      data-size={size}
      data-variant={variant}
      className={textareaClass({ size, variant }, className)}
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

/** default：基于 Input md 的带框款；popover：弹层顶部的无框款，下边一条分隔线 */
export type SearchInputVariant = 'default' | 'popover';

export type SearchInputProps = Omit<InputProps, 'size' | 'variant' | 'type'> & {
  variant?: SearchInputVariant;
};

// 左侧 14 的放大镜：输入框左内边距 = 10 + 14 + 6。
// 清除键（24）离右边 2（带框款）或 6（弹层款），有内容时右内边距再加 4 留给它
const SEARCH: Record<SearchInputVariant, { input: string; clear: string; filled: string }> = {
  default: { input: `${BOXED} ${INPUT_SIZE.md} w-full pl-[1.875rem]`, clear: 'right-0.5', filled: 'pr-[1.875rem]' },
  popover: {
    input: 'h-9 w-full bg-transparent px-2.5 pl-[1.875rem] text-13 text-[var(--text-primary)]',
    clear: 'right-1.5',
    filled: 'pr-[2.125rem]',
  },
};

/**
 * 搜索框：有内容时出现清除键；点清除键或按 Esc 都清空并把焦点留在输入框。
 * 内容已空时 Esc 不拦截，交给外层浮层（浮层栈在 window 上监听 Esc）。
 */
export function SearchInput({
  variant = 'default',
  className,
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
    if (event.defaultPrevented || event.key !== 'Escape' || !hasValue) return;
    if (isImeComposingEvent(event.nativeEvent)) return;
    // 有内容时 Esc 只清空，不让外层弹窗或抽屉跟着关
    event.preventDefault();
    event.stopPropagation();
    clear();
  };

  const wrapper =
    variant === 'popover' ? 'relative flex items-center border-b border-[var(--border-subtle)]' : 'relative inline-flex items-center';

  return (
    <span data-variant={variant} data-state={hasValue ? 'filled' : 'empty'} className={className ? `${wrapper} ${className}` : wrapper}>
      <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 size-3.5 text-[var(--text-faint)]" />
      <input
        ref={mergeRefs(inputRef, ref)}
        type="search"
        value={value}
        defaultValue={defaultValue}
        disabled={disabled}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        className={`${BASE} ${SEARCH[variant].input} ${hasValue ? SEARCH[variant].filled : ''} [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none`}
        {...props}
      />
      {hasValue && !disabled && (
        <Button
          size="sm"
          iconOnly
          aria-label={t('common.clearSearch')}
          className={`absolute ${SEARCH[variant].clear}`}
          onClick={clear}
        >
          <X aria-hidden="true" />
        </Button>
      )}
    </span>
  );
}
