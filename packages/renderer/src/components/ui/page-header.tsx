import { createElement, type ComponentPropsWithRef, type HTMLAttributes, type ReactNode, type Ref } from 'react';

// 页头与分组标题的唯一来源，规则见 docs/design-system.md「页头与分组标题」。
// className 只用来摆放（外边距、宽度、显隐）。

export type PageHeaderProps = Omit<ComponentPropsWithRef<'div'>, 'title'> & {
  /** 页面标题，渲染为 h1 */
  title: ReactNode;
  subtitle?: ReactNode;
  /** 右侧操作，用 lg 按钮 */
  actions?: ReactNode;
};

/** 页头：标题 h1 16/24 字重 600；副标题 12/16 次要色，与标题间距 4；操作在右侧。 */
export function PageHeader({ title, subtitle, actions, className, ...rest }: PageHeaderProps) {
  return (
    <div
      className={['flex flex-wrap items-center justify-between gap-x-4 gap-y-2', className].filter(Boolean).join(' ')}
      {...rest}
    >
      <div className="min-w-0">
        <h1 className="text-16 font-semibold text-[var(--text-primary)]">{title}</h1>
        {subtitle && <p className="mt-1 text-12 text-[var(--text-secondary)]">{subtitle}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

export type SectionLabelElement = 'h2' | 'h3' | 'h4' | 'p' | 'span' | 'div';

export type SectionLabelProps = HTMLAttributes<HTMLElement> & {
  /** 默认 h2；不在标题层级里的分组（侧栏、菜单里的小标题）用 p 或 span */
  as?: SectionLabelElement;
  ref?: Ref<HTMLElement>;
};

/** 分组标题：12/16、字重 500、次要色，不用全大写。 */
export function SectionLabel({ as = 'h2', className, ...rest }: SectionLabelProps) {
  // 标签名是变量，JSX 会要求 ref 同时适配每一种元素，这里用 createElement
  return createElement(as, {
    'data-as': as,
    className: ['text-12 font-medium text-[var(--text-secondary)]', className].filter(Boolean).join(' '),
    ...rest,
  });
}
