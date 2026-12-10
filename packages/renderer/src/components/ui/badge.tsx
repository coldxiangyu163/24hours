import type { ComponentPropsWithRef } from 'react';
import type { StatusTone } from './tone';

// 徽标、计数徽标与状态圆点的唯一来源，规则见 docs/design-system.md「徽标与胶囊」。
// 页面只选 tone；className 只用来摆放。状态色只表达真实状态，优先级这类类别用 neutral。

export type BadgeTone = 'neutral' | 'accent' | StatusTone;

// 淡底、同色描边（内嵌 ring，不占布局）、同色文字
const TONE: Record<BadgeTone, string> = {
  neutral: 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] ring-[var(--border-default)]',
  accent: 'bg-[var(--accent-soft)] text-[var(--accent-fg)] ring-[var(--accent-border)]',
  ok: 'bg-[var(--ok-bg)] text-[var(--ok-fg)] ring-[var(--ok-border)]',
  warn: 'bg-[var(--warn-bg)] text-[var(--warn-fg)] ring-[var(--warn-border)]',
  danger: 'bg-[var(--danger-bg)] text-[var(--danger-fg)] ring-[var(--danger-border)]',
  info: 'bg-[var(--info-bg)] text-[var(--info-fg)] ring-[var(--info-border)]',
};

// 高 20、12/16、左右 6、圆角 4；图标 12
const BADGE =
  'inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm px-1.5 text-12 font-medium ring-1 ring-inset [&_svg]:size-3 [&_svg]:shrink-0';

export type BadgeProps = ComponentPropsWithRef<'span'> & { tone?: BadgeTone };

export function Badge({ tone = 'neutral', className, ...rest }: BadgeProps) {
  return (
    <span
      data-tone={tone}
      className={[BADGE, TONE[tone], className].filter(Boolean).join(' ')}
      {...rest}
    />
  );
}

// 高 16、11 号字、最小宽等于高、全圆角；只放数字
const COUNT =
  'inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-11 font-medium tabular-nums ring-1 ring-inset';

export type CountBadgeProps = Omit<ComponentPropsWithRef<'span'>, 'children'> & {
  count: number;
  /** 超过时显示「max+」 */
  max?: number;
  tone?: BadgeTone;
};

export function CountBadge({ count, max, tone = 'neutral', className, ...rest }: CountBadgeProps) {
  const text = max !== undefined && count > max ? `${max}+` : String(count);
  return (
    <span
      data-tone={tone}
      data-count={count}
      className={[COUNT, TONE[tone], className].filter(Boolean).join(' ')}
      {...rest}
    >
      {text}
    </span>
  );
}

export type StatusDotTone = 'neutral' | StatusTone;

// 圆点取 -dot 令牌；neutral（空闲、未安装这类）没有状态色，用最弱的文字色
const DOT: Record<StatusDotTone, string> = {
  neutral: 'bg-[var(--text-faint)]',
  ok: 'bg-[var(--ok-dot)]',
  warn: 'bg-[var(--warn-dot)]',
  danger: 'bg-[var(--danger-dot)]',
  info: 'bg-[var(--info-dot)]',
};

export type StatusDotProps = Omit<ComponentPropsWithRef<'span'>, 'children'> & {
  tone?: StatusDotTone;
  /** 圆点旁边没有文字时必须给，读屏读这段文字；有文字时不给，圆点对读屏隐藏 */
  label?: string;
};

/** 6 见方的状态圆点。颜色不单独表达信息：旁边要有文字，或者给 label。 */
export function StatusDot({ tone = 'neutral', label, className, ...rest }: StatusDotProps) {
  return (
    <span
      data-tone={tone}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
      className={['inline-block size-1.5 shrink-0 rounded-full forced-colors:bg-[CanvasText]', DOT[tone], className]
        .filter(Boolean)
        .join(' ')}
      {...rest}
    />
  );
}
