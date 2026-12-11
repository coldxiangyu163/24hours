import {
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type ReactNode,
} from 'react';
import { useI18n } from '../../i18n';
import { Button } from './button';
import { SectionLabel } from './page-header';

// 详情面板（任务详情抽屉的三个页签这类）的版式唯一来源，规则见 docs/design-system.md「详情面板」。
// 一种节（小标题加内容，节间 24，不画分隔线、不套框）、一种属性表、一种列表行、一种步骤列表。
// className 只用来摆放。

const cx = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(' ');

export type DetailSectionProps = Omit<ComponentPropsWithRef<'section'>, 'title'> & {
  /** 小标题，12/16 字重 500 次要色 */
  title: ReactNode;
  /** 计数：纯数字跟在标题后面（同页签上的计数），最淡的文字色 */
  count?: ReactNode;
  /** 标题行右侧的操作或附加信息（时间、SHA、sm 按钮） */
  actions?: ReactNode;
};

/** 节：小标题行（右侧放操作）加内容，标题到内容 8。节与节之间由外层的 gap-6 拉开。 */
export function DetailSection({ title, count, actions, className, children, ...rest }: DetailSectionProps) {
  return (
    <section className={cx('grid min-w-0 gap-2', className)} {...rest}>
      <div className="flex min-h-6 items-center justify-between gap-2">
        <SectionLabel as="h3" className="flex min-w-0 items-baseline gap-1.5">
          {title}
          {count !== undefined && count !== null && (
            <span className="font-normal tabular-nums text-[var(--text-faint)]">{count}</span>
          )}
        </SectionLabel>
        {actions && (
          <div className="flex shrink-0 items-center gap-2 text-12 tabular-nums text-[var(--text-faint)]">{actions}</div>
        )}
      </div>
      {children}
    </section>
  );
}

/** 属性表：左 76 的标签（次要色）、右边值，13/20，行距 10。里面只放 Property。 */
export function PropertyList({ className, ...rest }: ComponentPropsWithRef<'dl'>) {
  return (
    <dl
      className={cx('grid min-w-0 grid-cols-[4.75rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2.5 text-13', className)}
      {...rest}
    />
  );
}

export type PropertyProps = Omit<ComponentPropsWithRef<'dd'>, 'children'> & {
  label: ReactNode;
  /** 值前面 14 的图标，次要色 */
  icon?: ReactNode;
  children: ReactNode;
};

/**
 * 属性表的一行。复制这类附属操作写 `detailRevealClass`：悬停或键盘聚焦这一行时出现，触屏常显。
 * 其余属性（data-testid 这类）落在值（dd）上。
 */
export function Property({ label, icon, className, children, ...rest }: PropertyProps) {
  return (
    <>
      <dt className="self-start pt-0.5 text-[var(--text-muted)]">{label}</dt>
      <dd className={cx('group/detail flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[var(--text-primary)]', className)} {...rest}>
        {icon && (
          <span aria-hidden="true" className="flex shrink-0 text-[var(--text-muted)] [&_svg]:size-3.5">
            {icon}
          </span>
        )}
        {children}
      </dd>
    </>
  );
}

/** 属性和列表行里的附属操作（复制这类）：悬停、键盘聚焦所在行时出现，触屏常显。 */
export const detailRevealClass =
  'opacity-0 group-hover/detail:opacity-100 group-focus-within/detail:opacity-100 pointer-coarse:opacity-100';

/** 列表行的容器 */
export function DetailRows({ className, ...rest }: ComponentPropsWithRef<'ul'>) {
  return <ul className={cx('grid min-w-0 gap-1', className)} {...rest} />;
}

export type DetailRowProps = Omit<ComponentPropsWithRef<'li'>, 'title'> & {
  /** 16 的图标列，图标 14；状态只给图标着色 */
  icon?: ReactNode;
  /** 一行文字，13/20 主文字色 */
  title: ReactNode;
  /** 标题下一行的说明，12/16 弱化色 */
  description?: ReactNode;
  /** 右侧附加信息：时间、SHA、计数或一个 sm 按钮 */
  meta?: ReactNode;
};

/** 列表行：图标、文字（下面可以跟说明和正文），右侧放附加信息。评审记录、校验步骤、合并检查都是它。 */
export function DetailRow({ icon, title, description, meta, className, children, ...rest }: DetailRowProps) {
  return (
    <li
      className={cx('group/detail grid min-w-0 grid-cols-[1rem_minmax(0,1fr)_auto] items-start gap-x-2 py-1', className)}
      {...rest}
    >
      <span aria-hidden={icon ? undefined : true} className="flex h-5 items-center [&_svg]:size-3.5">
        {icon}
      </span>
      <div className="min-w-0 text-13 text-[var(--text-primary)] [overflow-wrap:anywhere]">
        <div>{title}</div>
        {description && <div className="mt-0.5 text-12 text-[var(--text-muted)]">{description}</div>}
        {children && <div className="mt-1 text-12 text-[var(--text-secondary)]">{children}</div>}
      </div>
      <div className="flex min-h-5 items-center justify-end gap-2 text-12 tabular-nums whitespace-nowrap text-[var(--text-faint)]">
        {meta}
      </div>
    </li>
  );
}

/** 步骤列表（动态记录）：5px 圆点加 1px 细线，照 affectUI 的步骤列表。 */
export function StepList({ className, ...rest }: ComponentPropsWithRef<'ol'>) {
  return <ol className={cx('grid min-w-0 gap-4 pl-4', className)} {...rest} />;
}

export type StepProps = Omit<ComponentPropsWithRef<'li'>, 'title'> & {
  /** 最新的一条：圆点用主文字色 */
  latest?: boolean;
  /** 一句话，13/20 主文字色 */
  title: ReactNode;
  /** 右侧时间，12/16 最淡 */
  time?: ReactNode;
  /** 标题下一行：谁做的、对应哪个提交、投递状态，12/16 弱化色 */
  meta?: ReactNode;
};

export function Step({ latest = false, title, time, meta, className, children, ...rest }: StepProps) {
  return (
    <li
      data-latest={latest || undefined}
      className={cx(
        'relative min-w-0',
        // 圆点对齐第一行的中线；细线从圆点下方连到下一条
        'before:absolute before:top-[0.46875rem] before:-left-3.5 before:size-[0.3125rem] before:rounded-full',
        latest
          ? 'before:bg-[var(--text-primary)]'
          : 'before:bg-[color-mix(in_srgb,var(--text-primary)_30%,var(--bg-surface))]',
        'not-last:after:absolute not-last:after:top-4 not-last:after:-bottom-3.5 not-last:after:-left-3 not-last:after:w-px not-last:after:bg-[var(--border-subtle)]',
        'forced-colors:before:bg-[CanvasText]',
        className,
      )}
      {...rest}
    >
      <div className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 text-13 text-[var(--text-primary)] [overflow-wrap:anywhere]">{title}</span>
        {time && <span className="shrink-0 text-12 tabular-nums text-[var(--text-faint)]">{time}</span>}
      </div>
      {meta && (
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-12 text-[var(--text-muted)] [&_svg]:size-3">
          {meta}
        </div>
      )}
      {children && <div className="mt-1">{children}</div>}
    </li>
  );
}

export type ExpandableTextProps = Omit<ComponentPropsWithRef<'div'>, 'children'> & {
  text: string;
  /** 收起时最多几行，默认 3 */
  lines?: 2 | 3 | 4;
};

const CLAMP: Record<NonNullable<ExpandableTextProps['lines']>, string> = {
  2: 'line-clamp-2',
  3: 'line-clamp-3',
  4: 'line-clamp-4',
};

/** 长文本：默认收起到几行，放不下时给「展开全文」；展开后能收起。12/18 次要色，保留换行。 */
export function ExpandableText({ text, lines = 3, className, ...rest }: ExpandableTextProps) {
  const { t } = useI18n();
  const ref = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || expanded) return;
    const measure = () => setOverflowing(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, expanded]);
  return (
    <div className={cx('min-w-0', className)} {...rest}>
      <p
        ref={ref}
        className={cx(
          'whitespace-pre-wrap text-12 leading-[1.125rem] text-[var(--text-secondary)] [overflow-wrap:anywhere]',
          !expanded && CLAMP[lines],
        )}
      >
        {text}
      </p>
      {(overflowing || expanded) && (
        <Button size="sm" className="mt-1" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
          {expanded ? t('common.collapseText') : t('common.expandText')}
        </Button>
      )}
    </div>
  );
}
