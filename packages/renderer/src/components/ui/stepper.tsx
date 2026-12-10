import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Minus, Plus } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useFieldControl } from './field';
import { Input, type InputProps } from './input';

// 步进器与数值输入，规则见 docs/design-system.md「步进器与数值」。

export interface StepperProps {
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  /** 数值的显示文字，例如加上单位 */
  format?: (value: number) => ReactNode;
  disabled?: boolean;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  /** 减、加键的读屏名称；默认 common.decrease / common.increase，外层 group 的名称会一起读出 */
  decrementLabel?: string;
  incrementLabel?: string;
  'data-testid'?: string;
  /** 只用来摆放 */
  className?: string;
}

// 高 32、圆角 8，内阴影描边不占布局；w-fit 让它放进纵向弹性布局（Field）时不被拉宽
const GROUP =
  'inline-flex h-8 w-fit shrink-0 items-center overflow-hidden rounded-lg bg-[var(--bg-surface)] shadow-[var(--shadow-control)] pointer-coarse:min-h-11 forced-colors:border forced-colors:border-[ButtonText]';
// 两侧按钮 32 见方（触屏 44）；容器裁掉了圆角外的部分，焦点框用内嵌款
const STEP =
  'focus-ring-inset inline-flex h-full w-8 shrink-0 cursor-pointer items-center justify-center text-[var(--text-muted)] transition-colors duration-150 ease-[var(--ease)] enabled:hover:bg-[var(--bg-elevated)] enabled:hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:w-11 [&_svg]:size-3.5';
// 数值 13/20、tabular-nums、最小宽 56
const VALUE = 'flex h-full min-w-14 items-center justify-center px-1 text-13 font-medium tabular-nums text-[var(--text-primary)]';

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
// 0.1 + 0.2 这类浮点误差按步长的小数位截掉
const roundTo = (value: number, step: number) => {
  const decimals = (String(step).split('.')[1] ?? '').length;
  return Number(value.toFixed(decimals));
};

/** 1 到 10 这类小范围数值：减、数值、加；外层 role="group"，数值变化经 output 播报。 */
export function Stepper({
  value,
  onChange,
  min = Number.NEGATIVE_INFINITY,
  max = Number.POSITIVE_INFINITY,
  step = 1,
  format,
  disabled = false,
  decrementLabel,
  incrementLabel,
  className,
  'data-testid': testId,
  ...aria
}: StepperProps) {
  const { t } = useI18n();
  const { labelId, id: _id, 'aria-invalid': _invalid, ...field } = useFieldControl(aria);
  const adjust = (direction: 1 | -1) => {
    const next = clamp(roundTo(value + direction * step, step), min, max);
    if (next !== value) onChange(next);
  };
  return (
    <div
      role="group"
      aria-labelledby={field['aria-label'] ? undefined : (field['aria-labelledby'] ?? labelId)}
      aria-label={field['aria-label']}
      aria-describedby={field['aria-describedby']}
      data-testid={testId}
      className={className ? `${GROUP} ${className}` : GROUP}
    >
      <button
        type="button"
        aria-label={decrementLabel ?? t('common.decrease')}
        data-step="decrement"
        disabled={disabled || value <= min}
        onClick={() => adjust(-1)}
        className={STEP}
      >
        <Minus aria-hidden="true" />
      </button>
      <output aria-live="polite" className={VALUE}>
        {format ? format(value) : value}
      </output>
      <button
        type="button"
        aria-label={incrementLabel ?? t('common.increase')}
        data-step="increment"
        disabled={disabled || value >= max}
        onClick={() => adjust(1)}
        className={STEP}
      >
        <Plus aria-hidden="true" />
      </button>
    </div>
  );
}

export type NumberInputProps = Omit<InputProps, 'type' | 'variant'> & {
  /** 单位后缀，例如 px、ms、分钟；显示在框内右侧，--text-muted */
  unit?: ReactNode;
};

// 隐藏系统的上下箭头（D16）：三端外观一致，需要按键调整的小范围数值用 Stepper
const NO_SPIN =
  'tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none';

/**
 * 数值输入：Input 加 tabular-nums 和单位后缀。单位宽度随文字和字号变化，
 * 渲染后量一次，把输入框的右内边距让出来，数字不会压到单位上；单位经 aria-describedby 读出。
 */
export function NumberInput({ unit, size = 'md', className, style, ...rest }: NumberInputProps) {
  const unitId = useId();
  const unitRef = useRef<HTMLSpanElement>(null);
  const [unitWidth, setUnitWidth] = useState(0);
  const hasUnit = unit !== undefined && unit !== null && unit !== '';
  useLayoutEffect(() => {
    const node = unitRef.current;
    if (!node) return;
    const measure = () => setUnitWidth(node.getBoundingClientRect().width);
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(node);
    return () => observer?.disconnect();
  }, [hasUnit]);

  if (!hasUnit) {
    return <Input type="number" size={size} className={className ? `${NO_SPIN} ${className}` : NO_SPIN} style={style} {...rest} />;
  }
  // 单位离右边与输入框的内边距同距（md 10、lg 12，随界面字号缩放），输入框右内边距 = 单位宽 + 两倍间距
  const inset = size === 'lg' ? '1.5rem' : '1.25rem';
  return (
    <span data-size={size} className={className ? `relative inline-flex items-center ${className}` : 'relative inline-flex items-center'}>
      <Input
        type="number"
        size={size}
        className={`${NO_SPIN} w-full`}
        style={{ ...style, paddingInlineEnd: unitWidth ? `calc(${unitWidth}px + ${inset})` : undefined }}
        {...rest}
        aria-describedby={[rest['aria-describedby'], unitId].filter(Boolean).join(' ')}
      />
      <span
        ref={unitRef}
        id={unitId}
        className={`pointer-events-none absolute text-13 text-[var(--text-muted)] ${size === 'lg' ? 'right-3' : 'right-2.5'}`}
      >
        {unit}
      </span>
    </span>
  );
}
