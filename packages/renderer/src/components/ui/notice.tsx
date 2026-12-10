import type { ComponentPropsWithRef, ReactNode } from 'react';
import { CircleAlert, CircleCheck, Info, TriangleAlert } from 'lucide-react';
import type { StatusTone } from './tone';

// 行内提示与通栏横幅的唯一来源，规则见 docs/design-system.md「行内提示与横幅」。
// 页面只选 tone，文字放 title 与 children，操作放 action（Button）；className 只用来摆放。

export type NoticeTone = 'neutral' | StatusTone;

const ICON: Record<NoticeTone, ReactNode> = {
  neutral: <Info />,
  info: <Info />,
  ok: <CircleCheck />,
  warn: <TriangleAlert />,
  danger: <CircleAlert />,
};

/** 错误要读屏立即播报，其余礼貌播报 */
const roleOf = (tone: NoticeTone) => (tone === 'danger' ? 'alert' : 'status');

interface MessageProps {
  tone?: NoticeTone;
  /** 换掉默认图标；传 null 不显示图标 */
  icon?: ReactNode;
  /** 加粗的一句话；说明写在 children */
  title?: ReactNode;
  action?: ReactNode;
}

// 淡底框（D23）：底色、描边、文字都取状态令牌；neutral 用卡内静态底
const NOTICE_TONE: Record<NoticeTone, string> = {
  neutral: 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]',
  info: 'border-[var(--info-border)] bg-[var(--info-bg)] text-[var(--info-fg)]',
  ok: 'border-[var(--ok-border)] bg-[var(--ok-bg)] text-[var(--ok-fg)]',
  warn: 'border-[var(--warn-border)] bg-[var(--warn-bg)] text-[var(--warn-fg)]',
  danger: 'border-[var(--danger-border)] bg-[var(--danger-bg)] text-[var(--danger-fg)]',
};

export type NoticeProps = Omit<ComponentPropsWithRef<'div'>, 'title'> & MessageProps;

/** 行内提示：圆角 8、左右 12、上下 8，图标 14，文字 12/16。 */
export function Notice({ tone = 'neutral', icon, title, action, className, children, ...rest }: NoticeProps) {
  const glyph = icon === undefined ? ICON[tone] : icon;
  return (
    <div
      role={roleOf(tone)}
      data-tone={tone}
      className={['flex items-start gap-2 rounded-lg border px-3 py-2 text-12', NOTICE_TONE[tone], className]
        .filter(Boolean)
        .join(' ')}
      {...rest}
    >
      {glyph && (
        // 14 的图标对齐 16 行高的第一行
        <span aria-hidden="true" className="mt-px flex shrink-0 [&_svg]:size-3.5">
          {glyph}
        </span>
      )}
      <div className="min-w-0 flex-1">
        {title && <p className="font-medium">{title}</p>}
        {children}
      </div>
      {/* 24 高的 Button sm 向上下各借 4，放进按钮后单行提示框不变高 */}
      {action && <div className="-my-1 flex shrink-0 items-center gap-2 self-center">{action}</div>}
    </div>
  );
}

// 通栏横幅：左侧 3px 色条取 -dot 令牌，底色 --bg-surface，下边一条分隔线（照 layout/SecurityBanners.tsx）
const BANNER_BAR: Record<NoticeTone, string> = {
  neutral: 'border-l-[var(--border-strong)]',
  info: 'border-l-[var(--info-dot)]',
  ok: 'border-l-[var(--ok-dot)]',
  warn: 'border-l-[var(--warn-dot)]',
  danger: 'border-l-[var(--danger-dot)]',
};

const BANNER_ICON: Record<NoticeTone, string> = {
  neutral: 'text-[var(--text-muted)]',
  info: 'text-[var(--info-fg)]',
  ok: 'text-[var(--ok-fg)]',
  warn: 'text-[var(--warn-fg)]',
  danger: 'text-[var(--danger-fg)]',
};

export type BannerProps = Omit<ComponentPropsWithRef<'div'>, 'title'> & MessageProps;

/** 通栏横幅：放在页面或工作区顶部，图标 16，标题 12/16 字重 600，说明用次要文字色。 */
export function Banner({ tone = 'neutral', icon, title, action, className, children, ...rest }: BannerProps) {
  const glyph = icon === undefined ? ICON[tone] : icon;
  return (
    <div
      role={roleOf(tone)}
      data-tone={tone}
      className={[
        'flex items-start gap-2.5 border-b border-l-3 border-b-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-12 text-[var(--text-primary)]',
        BANNER_BAR[tone],
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      {...rest}
    >
      {glyph && (
        <span aria-hidden="true" className={`flex shrink-0 [&_svg]:size-4 ${BANNER_ICON[tone]}`}>
          {glyph}
        </span>
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        {title && <p className="font-semibold">{title}</p>}
        {children && <div className="text-[var(--text-secondary)]">{children}</div>}
      </div>
      {action && <div className="flex shrink-0 items-center gap-2 self-center">{action}</div>}
    </div>
  );
}
