import type { ComponentPropsWithRef, ReactElement } from 'react';
import type { StatusTone } from './tone';

// 状态图形的唯一来源，规则见 docs/design-system.md「状态表达」。
// 形状区分状态，颜色取状态令牌的圆点色；只有 running 加 spin 会转，其余都静止（动就表示在跑）。
// 形状不带业务含义：任务状态、窗格状态到形状的映射在 utils/format.ts（TASK_STATUS_GLYPH、PANE_STATUS_META）。

export type StatusGlyphShape =
  | 'queued' // 虚线圆环：待分配
  | 'running' // 淡底环加一段弧：进行中、工作中
  | 'review' // 圆环加右半实心：评审中
  | 'ready' // 圆环加对勾：待合并、就绪
  | 'done' // 圆环加实心圆点：已完成
  | 'waiting' // 实心三角：等待输入
  | 'blocked' // 实心圆加感叹号：已阻塞
  | 'idle' // 空心圆环：空闲
  | 'stopped'; // 圆环加横线：已退出

export type StatusGlyphTone = 'neutral' | StatusTone;

export interface StatusGlyphStyle {
  shape: StatusGlyphShape;
  tone?: StatusGlyphTone;
  /** 只给 running：转圈表示还在跑。减弱动态效果由 index.css 的全局规则处理 */
  spin?: boolean;
}

const TONE: Record<StatusGlyphTone, string> = {
  neutral: 'text-[var(--text-muted)]',
  ok: 'text-[var(--ok-dot)]',
  warn: 'text-[var(--warn-dot)]',
  danger: 'text-[var(--danger-dot)]',
  info: 'text-[var(--info-dot)]',
};

// 14 的画布，描边 1.6。圆环直径约是边长的 0.83，按旁边文字的大写字母高度选尺寸：
// md 13：看板列头、卡片眉行（affectUI 的约束）；sm 11：列表行、页签、菜单、徽标，圆环与 13 号字的大写字母等高；
// xs 9：头像角标，约为 18 头像的一半。尺寸写在行内样式上，页签、徽标这类统一改 svg 尺寸的容器盖不掉。
const SIZE: Record<StatusGlyphSize, string> = {
  md: '0.8125rem',
  sm: '0.6875rem',
  xs: '0.5625rem',
};

const SHAPES: Record<StatusGlyphShape, ReactElement> = {
  queued: (
    <circle cx="7" cy="7" r="5.2" fill="none" stroke="currentColor" strokeWidth="1.6" strokeDasharray="2.15 1.93" strokeLinecap="round" transform="rotate(-78 7 7)" />
  ),
  running: (
    <>
      <circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="1.6" />
      <path d="M7 2a5 5 0 0 1 5 5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </>
  ),
  review: (
    <>
      <circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M7 3.7a3.3 3.3 0 0 1 0 6.6Z" fill="currentColor" />
    </>
  ),
  ready: (
    <>
      <circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="m4.9 7.2 1.5 1.5 2.8-3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  done: (
    <>
      <circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="7" cy="7" r="2.6" fill="currentColor" />
    </>
  ),
  waiting: <path d="M7 2.2 12.4 11.4H1.6Z" fill="currentColor" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />,
  blocked: (
    <>
      <circle cx="7" cy="7" r="5.4" fill="currentColor" />
      <path d="M7 4.3v3.1M7 9.6v.1" stroke="var(--bg-surface)" strokeWidth="1.5" strokeLinecap="round" />
    </>
  ),
  idle: <circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" strokeWidth="1.6" />,
  stopped: (
    <>
      <circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M4.8 7h4.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </>
  ),
};

export type StatusGlyphSize = 'md' | 'sm' | 'xs';

export type StatusGlyphProps = Omit<ComponentPropsWithRef<'svg'>, 'children'> &
  StatusGlyphStyle & {
    size?: StatusGlyphSize;
    /** 旁边没有文字时必须给，读屏读这段文字；有文字时不给，图形对读屏隐藏 */
    label?: string;
  };

/** 状态图形（md 13 / sm 11 / xs 9 见方）。颜色不单独表达信息：旁边要有文字，或者给 label。 */
export function StatusGlyph({ shape, tone = 'neutral', spin = false, size = 'md', label, className, style, ...rest }: StatusGlyphProps) {
  return (
    <svg
      viewBox="0 0 14 14"
      data-shape={shape}
      data-tone={tone}
      data-spin={spin || undefined}
      data-size={size}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
      // 尺寸与显示方式在 index.css 的 .ui-status-glyph（组件层），页面的 hidden 这类能覆盖
      className={[
        'ui-status-glyph shrink-0 forced-colors:text-[CanvasText]',
        TONE[tone],
        spin && 'animate-spin',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      style={{ width: SIZE[size], height: SIZE[size], ...style }}
      {...rest}
    >
      {SHAPES[shape]}
    </svg>
  );
}
