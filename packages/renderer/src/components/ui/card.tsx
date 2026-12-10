import type { ComponentPropsWithRef } from 'react';
import type { StatusTone } from './tone';

// 卡片的唯一来源，规则见 docs/design-system.md「卡片」。
// 页面只选 density、interactive、tone；className 只用来摆放（外边距、弹性与网格子项、宽度、显隐）。

export type CardDensity = 'default' | 'compact';

export interface CardStyle {
  /** 内边距 16；compact 时 12 */
  density?: CardDensity;
  /**
   * 可点：悬停换描边与阴影，不上移（D24）。这里只给外观，点击语义由承载元素给：
   * 整张卡可点时用 button 或 a 加 cardClass()，否则在卡内放链接或按钮。
   */
  interactive?: boolean;
  /** 顶部 2px 状态条，颜色取 -dot 令牌 */
  tone?: StatusTone;
}

// 圆角 12（D6）；描边与阴影只用令牌
const BASE =
  'rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-left shadow-[var(--shadow-card)]';

const DENSITY: Record<CardDensity, string> = {
  default: 'p-4',
  compact: 'p-3',
};

const INTERACTIVE =
  'focus-ring cursor-pointer transition-[border-color,box-shadow] duration-150 ease-[var(--ease)] hover:border-[var(--border-default)] hover:shadow-[var(--shadow-card-hover)]';

// 状态条画成顶部的内阴影：不占布局，和 --shadow-card 分属两个变量，悬停换阴影时状态条不变
const TONE: Record<StatusTone, string> = {
  ok: 'inset-shadow-[0_2px_0_0_var(--ok-dot)]',
  warn: 'inset-shadow-[0_2px_0_0_var(--warn-dot)]',
  danger: 'inset-shadow-[0_2px_0_0_var(--danger-dot)]',
  info: 'inset-shadow-[0_2px_0_0_var(--info-dot)]',
};

export function cardClass(
  { density = 'default', interactive = false, tone }: CardStyle = {},
  className?: string,
): string {
  const parts = [BASE, DENSITY[density]];
  if (interactive) parts.push(INTERACTIVE);
  if (tone) parts.push(TONE[tone]);
  if (className) parts.push(className);
  return parts.join(' ');
}

export type CardProps = ComponentPropsWithRef<'div'> & CardStyle;

export function Card({ density = 'default', interactive = false, tone, className, ...rest }: CardProps) {
  return (
    <div
      data-density={density}
      data-interactive={interactive || undefined}
      data-tone={tone}
      className={cardClass({ density, interactive, tone }, className)}
      {...rest}
    />
  );
}
