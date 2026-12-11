import type { ReactNode, Ref } from 'react';
import { AddIcon, MinusIcon } from './icons';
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
  /** 指向能聚焦的第一个键：减键，到下限时是加键；用来聚焦这组控件 */
  ref?: Ref<HTMLButtonElement>;
  /** 只用来摆放 */
  className?: string;
}

// 高 32、圆角 8，内阴影描边不占布局；按内容宽，放进纵向弹性布局（Field）时不被拉宽。
// 显示方式与宽度在 index.css 的 .ui-stepper（组件层），页面的 hidden、w-* 这类能覆盖
const GROUP =
  'ui-stepper h-8 shrink-0 items-center overflow-hidden rounded-lg bg-[var(--bg-surface)] shadow-[var(--shadow-control)] pointer-coarse:min-h-11 forced-colors:border forced-colors:border-[ButtonText]';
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
  ref,
  ...aria
}: StepperProps) {
  const { t } = useI18n();
  const { labelId, id: _id, 'aria-invalid': _invalid, ...field } = useFieldControl(aria);
  const adjust = (direction: 1 | -1) => {
    const next = clamp(roundTo(value + direction * step, step), min, max);
    if (next !== value) onChange(next);
  };
  const atMin = disabled || value <= min;
  const atMax = disabled || value >= max;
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
        ref={atMin ? undefined : ref}
        data-step="decrement"
        disabled={atMin}
        onClick={() => adjust(-1)}
        className={STEP}
      >
        <MinusIcon aria-hidden="true" />
      </button>
      <output aria-live="polite" className={VALUE}>
        {format ? format(value) : value}
      </output>
      <button
        type="button"
        aria-label={incrementLabel ?? t('common.increase')}
        ref={atMin ? ref : undefined}
        data-step="increment"
        disabled={atMax}
        onClick={() => adjust(1)}
        className={STEP}
      >
        <AddIcon aria-hidden="true" />
      </button>
    </div>
  );
}

export type NumberInputProps = Omit<InputProps, 'type' | 'variant' | 'leading' | 'trailing'> & {
  /** 单位后缀，例如 px、ms、分钟；放在 Input 的 trailing 插槽里，--text-muted，经 aria-describedby 读出 */
  unit?: ReactNode;
};

/** 数值输入：type="number" 的 Input（等宽数字、隐藏系统的上下箭头），单位放在框内右侧。 */
export function NumberInput({ unit, ...rest }: NumberInputProps) {
  return <Input type="number" trailing={unit} {...rest} />;
}
