import type { ComponentPropsWithRef } from 'react';
import { gitLaneIndex } from './git-lane';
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

// 可点的徽标悬停时底色加深一档：neutral 换悬停底，强调与状态色从 10–12% 加到 15–20%（同 Button 的 tinted、danger）
const TONE_HOVER: Record<BadgeTone, string> = {
  neutral: 'hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
  accent: 'hover:bg-[var(--accent-fg)]/20',
  ok: 'hover:bg-[color-mix(in_oklab,var(--ok-dot)_15%,transparent)]',
  warn: 'hover:bg-[color-mix(in_oklab,var(--warn-dot)_15%,transparent)]',
  danger: 'hover:bg-[color-mix(in_oklab,var(--danger-dot)_15%,transparent)]',
  info: 'hover:bg-[color-mix(in_oklab,var(--info-dot)_15%,transparent)]',
};

// 提交图的引用徽标（分支、标签）跟随所在泳道的颜色（D38）：淡底 10%、描边 30%，同状态色徽标；
// 文字朝主文字色混一半，11 套主题上都够 4.5:1（test/theme-presets.test.ts 守护）。类名要写全 Tailwind 才扫得到
const LANE_VAR = [
  '[--badge-lane:var(--git-lane-0)]',
  '[--badge-lane:var(--git-lane-1)]',
  '[--badge-lane:var(--git-lane-2)]',
  '[--badge-lane:var(--git-lane-3)]',
  '[--badge-lane:var(--git-lane-4)]',
  '[--badge-lane:var(--git-lane-5)]',
] as const;
const LANE =
  'bg-[color-mix(in_oklab,var(--badge-lane)_10%,transparent)] text-[color-mix(in_oklab,var(--badge-lane)_50%,var(--text-primary))] ring-[color-mix(in_oklab,var(--badge-lane)_30%,transparent)]';
const LANE_HOVER = 'hover:bg-[color-mix(in_oklab,var(--badge-lane)_15%,transparent)]';

// 高 20、12/16、左右 6、圆角 4；图标 12。
// 显示方式与过渡在 index.css 的 .ui-badge（组件层），页面的 hidden、@[34rem]:inline-flex 能覆盖
const BADGE =
  'ui-badge h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm px-1.5 text-12 font-medium ring-1 ring-inset [&_svg]:size-3 [&_svg]:shrink-0';

// 可点：焦点外框；禁用时不响应悬停。触屏时用伪元素把点击区上下各扩 12，凑够 44 高，不改版面
const INTERACTIVE =
  'focus-ring relative cursor-pointer disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-3';

/** 颜色二选一：状态（tone）或提交图的泳道（lane，泳道序号，超过 6 条循环取色）。 */
export type BadgeColor = { tone?: BadgeTone; lane?: undefined } | { lane: number; tone?: undefined };

export type BadgeStyle = BadgeColor & {
  /** 可点：加焦点外框、悬停和触屏点击区。只给外观，点击语义由承载元素（button、a）给 */
  interactive?: boolean;
};

/** 徽标的类名；Badge 之外承载徽标外观的元素（链接这类）用它。 */
export function badgeClass({ tone = 'neutral', lane, interactive = false }: BadgeStyle = {}, className?: string): string {
  const parts = [BADGE];
  if (lane !== undefined) parts.push(LANE_VAR[gitLaneIndex(lane)], LANE);
  else parts.push(TONE[tone]);
  if (interactive) parts.push(INTERACTIVE, lane !== undefined ? LANE_HOVER : TONE_HOVER[tone]);
  if (className) parts.push(className);
  return parts.join(' ');
}

/** data-tone / data-lane：测试按它们断言，不绑定类名 */
function colorData(color: BadgeColor) {
  return color.lane !== undefined
    ? { 'data-lane': gitLaneIndex(color.lane) }
    : { 'data-tone': color.tone ?? 'neutral' };
}

type BadgeOwnProps = BadgeColor;

/** 默认渲染 span；可点的徽标（筛选条件、跳转）用 as="button"，默认 type=button。 */
export type BadgeProps =
  | (ComponentPropsWithRef<'span'> & BadgeOwnProps & { as?: 'span' })
  | (ComponentPropsWithRef<'button'> & BadgeOwnProps & { as: 'button' });

export function Badge(props: BadgeProps) {
  if (props.as === 'button') {
    const { as: _as, tone, lane, className, type = 'button', ...rest } = props;
    const color = (lane !== undefined ? { lane } : { tone }) as BadgeColor;
    return (
      <button
        type={type}
        {...colorData(color)}
        data-interactive
        className={badgeClass({ ...color, interactive: true }, className)}
        {...rest}
      />
    );
  }
  const { as: _as, tone, lane, className, ...rest } = props;
  const color = (lane !== undefined ? { lane } : { tone }) as BadgeColor;
  return <span {...colorData(color)} className={badgeClass(color, className)} {...rest} />;
}

// 高 16、11 号字、最小宽等于高、全圆角；只放数字。显示方式同 Badge，取 .ui-badge
const COUNT =
  'ui-badge h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-11 font-medium tabular-nums ring-1 ring-inset';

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

// 颜色写进 --status-dot，圆点底色和 pulse 的外圈都取它（外圈的动画在 index.css 的 pulse-ring）。
// 取 -dot 令牌；neutral（空闲、未安装这类）没有状态色，用最弱的文字色
const DOT: Record<StatusDotTone, string> = {
  neutral: '[--status-dot:var(--text-faint)]',
  ok: '[--status-dot:var(--ok-dot)]',
  warn: '[--status-dot:var(--warn-dot)]',
  danger: '[--status-dot:var(--danger-dot)]',
  info: '[--status-dot:var(--info-dot)]',
};

export type StatusDotProps = Omit<ComponentPropsWithRef<'span'>, 'children'> & {
  tone?: StatusDotTone;
  /** 呼吸动画：向外扩一圈同色淡光，只给连接中这类还在进行、又不是任务或窗格的状态（任务、窗格用 StatusGlyph）。减弱动态效果由 index.css 的全局规则处理 */
  pulse?: boolean;
  /** 圆点旁边没有文字时必须给，读屏读这段文字；有文字时不给，圆点对读屏隐藏 */
  label?: string;
};

/** 6 见方的状态圆点。颜色不单独表达信息：旁边要有文字，或者给 label。 */
export function StatusDot({ tone = 'neutral', pulse = false, label, className, ...rest }: StatusDotProps) {
  return (
    <span
      data-tone={tone}
      data-pulse={pulse || undefined}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
      className={[
        // 显示方式在 index.css 的 .ui-status-dot（组件层），页面的 hidden 这类能覆盖
        'ui-status-dot size-1.5 shrink-0 rounded-full bg-[var(--status-dot)] forced-colors:bg-[CanvasText]',
        DOT[tone],
        pulse && 'ui-status-dot-pulse',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      {...rest}
    />
  );
}
