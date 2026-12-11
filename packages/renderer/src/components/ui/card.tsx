import type { ComponentPropsWithRef } from 'react';
import { Check } from 'lucide-react';
import type { StatusTone } from './tone';

// 卡片的唯一来源，规则见 docs/design-system.md「卡片」。
// 页面只选 density、padding、divided、interactive、selected、tone；className 只用来摆放（外边距、弹性与网格子项、宽度、显隐）。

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

export function cardClass(
  { density = 'default', padding, interactive = false, selected = false, tone, divided = false }: CardStyle = {},
  className?: string,
): string {
  const parts = [BASE, padding === 'none' ? PADDING_NONE : DENSITY[density], selected ? SELECTED : RING];
  if (interactive) parts.push(INTERACTIVE);
  if (interactive && !selected) parts.push(INTERACTIVE_RING);
  if (divided) parts.push(dividedClass);
  if (tone) parts.push(TONE[tone]);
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
      <Check />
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
      data-divided={divided || undefined}
      className={cardClass({ density, padding, interactive, selected, tone, divided }, className)}
      {...rest}
    >
      {children}
      {selected && selectedIndicator && <CardSelectedIndicator />}
    </div>
  );
}
