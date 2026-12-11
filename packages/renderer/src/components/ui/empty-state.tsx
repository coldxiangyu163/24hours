import type { ComponentPropsWithRef, ReactNode } from 'react';
import { AlertIcon, InboxIcon, SearchEmptyIcon } from './icons';

// 空状态的唯一来源，规则见 docs/design-system.md「空状态」。
// 按原因分三类：空集合给创建入口，无结果给清除筛选，失败给重试和原因；操作放 action，用 Button secondary md。

export type EmptyStateKind = 'empty' | 'no-results' | 'error';

const ICON: Record<EmptyStateKind, ReactNode> = {
  empty: <InboxIcon />,
  'no-results': <SearchEmptyIcon />,
  error: <AlertIcon />,
};

// 失败是真实状态，图标用 danger 文字色；其余用说明色
const ICON_COLOR: Record<EmptyStateKind, string> = {
  empty: 'text-[var(--text-muted)]',
  'no-results': 'text-[var(--text-muted)]',
  error: 'text-[var(--danger-fg)]',
};

export type EmptyStateProps = Omit<ComponentPropsWithRef<'div'>, 'title'> & {
  kind?: EmptyStateKind;
  /** 换掉默认图标；20 见方，由组件统一尺寸 */
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
};

export function EmptyState({
  kind = 'empty',
  icon,
  title,
  description,
  action,
  className,
  ...rest
}: EmptyStateProps) {
  return (
    <div
      data-kind={kind}
      className={['flex flex-col items-center py-8 text-center', className].filter(Boolean).join(' ')}
      {...rest}
    >
      {/* 20 的图标放在 32 的圆底里 */}
      <span
        aria-hidden="true"
        className={`flex size-8 items-center justify-center rounded-full bg-[var(--bg-elevated)] [&_svg]:size-5 ${ICON_COLOR[kind]}`}
      >
        {icon ?? ICON[kind]}
      </span>
      <p className="mt-3 text-14 font-medium text-[var(--text-primary)]">{title}</p>
      {description && <p className="mt-1 max-w-[32em] text-12 text-[var(--text-secondary)]">{description}</p>}
      {action && <div className="mt-4 flex flex-wrap items-center justify-center gap-2">{action}</div>}
    </div>
  );
}
