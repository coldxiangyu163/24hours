import { useFieldControl } from './field';

// 开关，规则见 docs/design-system.md「开关、复选与单选」。
// md 20×36 用于设置页，sm 16×28 用于工具栏（D10）。打开时轨道用主文字色，不用强调色：强调色只留给强调操作、链接和焦点
// （原则 3，照 AffectUI Switch）；关闭时 --border-strong。滑块随状态取色，和轨道拉开：打开时 --bg-surface，
// 关闭时亮色主题 --bg-surface、暗色主题 --text-primary。
// 焦点 .focus-ring；触屏时用一个 44 见方的伪元素放大点击区，外观尺寸不变。

export type SwitchSize = 'sm' | 'md';

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  'data-testid'?: string;
  size?: SwitchSize;
  title?: string;
  /** 只用来摆放 */
  className?: string;
}

const SIZE: Record<SwitchSize, { track: string; thumb: string; on: string }> = {
  sm: { track: 'h-4 w-7', thumb: 'size-3', on: 'translate-x-3' },
  md: { track: 'h-5 w-9', thumb: 'size-4', on: 'translate-x-4' },
};

const TRACK =
  "focus-ring relative inline-flex shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors duration-150 ease-[var(--ease)] disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:before:absolute pointer-coarse:before:top-1/2 pointer-coarse:before:left-1/2 pointer-coarse:before:size-11 pointer-coarse:before:-translate-1/2 forced-colors:border forced-colors:border-[ButtonText]";

const THUMB =
  'pointer-events-none block rounded-full shadow-[var(--shadow-card)] transition-transform duration-150 ease-[var(--ease)] forced-colors:bg-[ButtonText]';

export function Switch({
  checked,
  onChange,
  disabled = false,
  size = 'md',
  title,
  className,
  'data-testid': testId,
  ...aria
}: SwitchProps) {
  const { labelId: _labelId, ...field } = useFieldControl(aria);
  const sizing = SIZE[size];
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-testid={testId}
      data-size={size}
      data-state={checked ? 'checked' : 'unchecked'}
      disabled={disabled}
      title={title}
      onClick={() => {
        if (!disabled) onChange(!checked);
      }}
      className={`${TRACK} ${sizing.track} ${checked ? 'bg-[var(--text-primary)]' : 'bg-[var(--border-strong)]'}${className ? ` ${className}` : ''}`}
      {...field}
    >
      <span
        aria-hidden="true"
        className={`${THUMB} ${sizing.thumb} ${
          checked ? `bg-[var(--bg-surface)] ${sizing.on}` : 'translate-x-0 bg-[var(--bg-surface)] dark:bg-[var(--text-primary)]'
        }`}
      />
    </button>
  );
}
