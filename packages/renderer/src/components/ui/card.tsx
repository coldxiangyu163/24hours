import type { ComponentPropsWithRef } from 'react';
import { CheckIcon } from './icons';
import type { StatusTone } from './tone';

// 卡片的唯一来源，规则见 docs/design-system.md「卡片」。
// 页面只选 density、padding、divided、interactive、selected、tone、attention；className 只用来摆放（外边距、弹性与网格子项、宽度、显隐）。

export type CardDensity = 'default' | 'compact';

export interface CardStyle {
  /** 内边距 16；compact 时 12 */
  density?: CardDensity;
  /**
   * none：不留内边距，给行列表卡片用，行自己负责内边距；内容按卡片圆角裁切。
   * 不传时内边距由 density 决定。
   */
  padding?: 'none';
  /**
   * 可点：悬停换描边与阴影，不上移（D24）。这里只给外观，点击语义由承载元素给：
   * 整张卡可点时用 button 或 a 加 cardClass()，否则在卡内放链接或按钮。
   */
  interactive?: boolean;
  /**
   * 选中：中性的 --border-strong 描边加 --bg-selected 底（D7），不用强调色。只给外观，
   * 选中语义由承载元素给（aria-pressed、aria-checked 这类）。
   */
  selected?: boolean;
  /** 顶部 2px 状态条，颜色取 -dot 令牌 */
  tone?: StatusTone;
  /**
   * 顶部 1.5px 强调色光带、两端淡出：这张卡在等你处理（看板任务卡：巡检发现待分拣、窗格在等输入或被阻塞，D41）。
   * 只表示「轮到你」，轻重交给卡上的状态图形；和 tone 不同时用。
   */
  attention?: boolean;
  /** 行列表：直接子元素之间画 0.5px 分隔线（内阴影，不占布局）。和 padding="none" 一起用，行自己给内边距 */
  divided?: boolean;
}

// 圆角 12（D6）；外框是 0.5px 发丝环加 --shadow-card（D5），环画在阴影里，不占布局，描边色按选中与否另给。
// 高对比度模式会去掉阴影，所以那时补一条 1px 系统色实线框
const BASE =
  'rounded-xl bg-[var(--bg-surface)] text-left shadow-[var(--shadow-card)] forced-colors:border forced-colors:border-[CanvasText]';

const DENSITY: Record<CardDensity, string> = {
  default: 'p-4',
  compact: 'p-3',
};

// 行贴着卡片边时，悬停底和分隔线随圆角裁掉；菜单、气泡、提示都挂在 body 上，不受影响
const PADDING_NONE = 'overflow-hidden';

const RING = 'ring-[0.5px] ring-[var(--border-default)]';

// 选中：1px --border-strong 环，选中底叠在卡片底上（--bg-selected 是半透明的），和卡内选中的列表行同色；
// 高对比度模式下实线框换成系统高亮色
const SELECTED =
  'relative ring-1 ring-[var(--border-strong)] bg-[image:linear-gradient(var(--bg-selected),var(--bg-selected))] forced-colors:border-[Highlight]';

/**
 * 行列表的分隔线：直接子元素之间画 0.5px 线，画在后一行的顶部内阴影，不占布局；高对比度模式下换成实线。
 * Card 的 divided 用它；卡里不带外框的分组（子列表、展开的高级面板）也用它，和卡片的行线一致。
 */
export const dividedClass =
  '[&>*+*]:shadow-[inset_0_0.5px_0_var(--border-default)] forced-colors:[&>*+*]:border-t forced-colors:[&>*+*]:border-[CanvasText]';

// 手形指针与过渡在 index.css 的 .ui-card-interactive（组件层），页面写的 cursor-grab 这类能覆盖
const INTERACTIVE = 'ui-card-interactive focus-ring hover:shadow-[var(--shadow-card-hover)]';
// 悬停时发丝环加深；选中的卡保持选中的环
const INTERACTIVE_RING = 'hover:ring-[var(--border-strong)]';

// 状态条画成顶部的内阴影：不占布局，和 --shadow-card 分属两个变量，悬停换阴影时状态条不变
const TONE: Record<StatusTone, string> = {
  ok: 'inset-shadow-[0_2px_0_0_var(--ok-dot)]',
  warn: 'inset-shadow-[0_2px_0_0_var(--warn-dot)]',
  danger: 'inset-shadow-[0_2px_0_0_var(--danger-dot)]',
  info: 'inset-shadow-[0_2px_0_0_var(--info-dot)]',
};
// 光带画在 ::before：选中态已经占用卡片的 background-image。左右各让出 12（圆角），两端本来就淡出；
// 高对比度模式下渐变会被去掉，换成系统高亮色的实线
const ATTENTION =
  'relative before:pointer-events-none before:absolute before:inset-x-3 before:top-0 before:h-[1.5px] before:bg-[linear-gradient(90deg,transparent,var(--accent)_28%,var(--accent)_72%,transparent)] before:opacity-85 before:content-[""] forced-colors:before:bg-[Highlight]';

export function cardClass(
  { density = 'default', padding, interactive = false, selected = false, tone, attention = false, divided = false }: CardStyle = {},
  className?: string,
): string {
  const parts = [BASE, padding === 'none' ? PADDING_NONE : DENSITY[density], selected ? SELECTED : RING];
  if (interactive) parts.push(INTERACTIVE);
  if (interactive && !selected) parts.push(INTERACTIVE_RING);
  if (divided) parts.push(dividedClass);
  if (tone) parts.push(TONE[tone]);
  else if (attention) parts.push(ATTENTION);
  if (className) parts.push(className);
  return parts.join(' ');
}

/**
 * 选中卡片右上角的对勾：16 的主文字色圆底，对读屏隐藏（选中由承载元素的 aria 表达）。
 * Card 传 selectedIndicator 时自带；用 cardClass() 的 button、a 在里面放它，选中时才渲染。
 */
export function CardSelectedIndicator() {
  return (
    <span
      aria-hidden="true"
      data-card-indicator
      className="absolute top-2 right-2 flex size-4 items-center justify-center rounded-full bg-[var(--text-primary)] text-[var(--bg-surface)] [&_svg]:size-3"
    >
      <CheckIcon />
    </span>
  );
}

export type CardProps = ComponentPropsWithRef<'div'> &
  CardStyle & {
    /** 选中时在右上角显示对勾；卡片内容要给右上角留出 24 的位置 */
    selectedIndicator?: boolean;
  };

export function Card({
  density = 'default',
  padding,
  interactive = false,
  selected = false,
  selectedIndicator = false,
  tone,
  attention = false,
  divided = false,
  className,
  children,
  ...rest
}: CardProps) {
  return (
    <div
      data-density={density}
      data-padding={padding}
      data-interactive={interactive || undefined}
      data-selected={selected || undefined}
      data-tone={tone}
      data-attention={(!tone && attention) || undefined}
      data-divided={divided || undefined}
      className={cardClass({ density, padding, interactive, selected, tone, attention, divided }, className)}
      {...rest}
    >
      {children}
      {selected && selectedIndicator && <CardSelectedIndicator />}
    </div>
  );
}
