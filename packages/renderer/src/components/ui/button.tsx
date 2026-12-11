import type { ComponentPropsWithRef } from 'react';

// 全应用按钮的唯一来源，规则见 docs/design-system.md「按钮」。
// 页面只选 variant 和 size；className 只用来摆放（外边距、弹性布局、宽度、显隐），
// 不覆盖高度、内边距、圆角、字号、颜色，守护测试 test/design-system.test.ts 会检查。

export type ButtonVariant = 'tinted' | 'secondary' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

export interface ButtonStyle {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** 只放图标：方形，宽等于高；必须另给 aria-label。 */
  iconOnly?: boolean;
}

// 显示方式与过渡在 index.css 的 .ui-button（组件层），页面的 hidden、transition-[…] 能覆盖；
// 触屏放大到 44 见方的点击区；高对比度模式下补一圈系统色边框
const BASE =
  'ui-button focus-ring shrink-0 cursor-pointer items-center justify-center whitespace-nowrap font-medium disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11 forced-colors:border forced-colors:border-[ButtonText] [&_svg]:shrink-0';

// 高 24 / 28 / 32；字号 12 / 13 / 13（13 号汉字笔画在偶数高的框里能上下居中）；图标 12 / 14 / 14
const SIZE: Record<ButtonSize, string> = {
  sm: 'h-6 gap-1 rounded-md px-2 text-12 [&_svg]:size-3',
  md: 'h-7 gap-1.5 rounded-md px-2.5 text-13 [&_svg]:size-3.5',
  lg: 'h-8 gap-1.5 rounded-lg px-3 text-13 [&_svg]:size-3.5',
};

const ICON_ONLY: Record<ButtonSize, string> = {
  sm: 'size-6 rounded-md [&_svg]:size-3.5 pointer-coarse:min-w-11',
  md: 'size-7 rounded-md [&_svg]:size-3.5 pointer-coarse:min-w-11',
  lg: 'size-8 rounded-lg [&_svg]:size-4 pointer-coarse:min-w-11',
};

const VARIANT: Record<ButtonVariant, string> = {
  // 中性操作：取消、工具栏和图标按钮、关闭键；卡片底，内阴影描边不占布局
  secondary:
    'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-control)] enabled:hover:bg-[var(--bg-elevated)]',
  // 强调操作：提交、创建这类主操作和顶栏「+ 任务」这类入口；每个页面或弹窗最多一个，不用来表示选中
  tinted:
    'bg-[var(--accent-soft)] text-[var(--accent-fg)] ring-1 ring-inset ring-[var(--accent-border)] enabled:hover:bg-[var(--accent-fg)]/20',
  // 删除、停止这类不可逆或破坏性操作
  danger:
    'bg-[var(--danger-bg)] text-[var(--danger-fg)] ring-1 ring-inset ring-[var(--danger-border)] enabled:hover:bg-[color-mix(in_oklab,var(--danger-dot)_15%,transparent)]',
};

/** 按钮的外形（尺寸、字号、圆角、焦点、禁用），不含配色；ToggleButton 这类同外形、另配色的控件用它。 */
export function buttonShapeClass({ size = 'md', iconOnly = false }: Omit<ButtonStyle, 'variant'> = {}): string {
  return `${BASE} ${iconOnly ? ICON_ONLY[size] : SIZE[size]}`;
}

export function buttonClass(
  { variant = 'secondary', size = 'md', iconOnly = false }: ButtonStyle = {},
  className?: string,
): string {
  const parts = [buttonShapeClass({ size, iconOnly }), VARIANT[variant]];
  if (className) parts.push(className);
  return parts.join(' ');
}

export type ButtonProps = ComponentPropsWithRef<'button'> & ButtonStyle;

export function Button({
  variant = 'secondary',
  size = 'md',
  iconOnly = false,
  type = 'button',
  className,
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      data-variant={variant}
      data-size={size}
      className={buttonClass({ variant, size, iconOnly }, className)}
      {...rest}
    />
  );
}
