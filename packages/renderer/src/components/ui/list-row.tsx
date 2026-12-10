import type { AriaAttributes, AriaRole, ComponentPropsWithRef } from 'react';
import { ChevronRight } from 'lucide-react';

// 列表行与树节点的唯一来源，规则见 docs/design-system.md「列表行与树」「状态表达」。
// 页面只选 density、selected；className 只用来摆放（外边距、宽度、显隐），行内的图标、文字、计数由 children 组合。

export type ListRowDensity = 'default' | 'compact';

export interface ListRowStyle {
  /** 高 36；compact 时 28（文件树这类密集列表） */
  density?: ListRowDensity;
  /** 选中：中性的 --bg-selected 底（比悬停深一档）、主文字色、字重 500（D7），不用强调淡底和 outline */
  selected?: boolean;
}

type ListRowOwnProps = ListRowStyle;

/** 默认渲染 button；在 listbox、tree 这类由外层管焦点的容器里用 as="div" 并给 role。 */
export type ListRowProps =
  | (ComponentPropsWithRef<'button'> & ListRowOwnProps & { as?: 'button' })
  | (ComponentPropsWithRef<'div'> & ListRowOwnProps & { as: 'div' });

// 触屏放大到 44 高的点击区；禁用时不响应悬停
const BASE =
  'focus-ring-inset flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-13 transition-colors duration-150 ease-[var(--ease)] pointer-coarse:min-h-11 disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 [&_svg]:shrink-0';

const DENSITY: Record<ListRowDensity, string> = {
  default: 'h-9',
  compact: 'h-7',
};

const UNSELECTED = 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]';
const SELECTED = 'bg-[var(--bg-selected)] font-medium text-[var(--text-primary)]';

export function listRowClass({ density = 'default', selected = false }: ListRowStyle = {}, className?: string): string {
  const parts = [BASE, DENSITY[density], selected ? SELECTED : UNSELECTED];
  if (className) parts.push(className);
  return parts.join(' ');
}

// 选项、树节点、表格行、页签用 aria-selected；普通按钮行用 aria-current 表示当前项
const SELECTABLE_ROLES: ReadonlySet<string> = new Set(['option', 'treeitem', 'row', 'gridcell', 'tab']);

function selectionAria(role: AriaRole | undefined, selected: boolean | undefined): AriaAttributes {
  if (selected === undefined) return {};
  if (role && SELECTABLE_ROLES.has(role)) return { 'aria-selected': selected };
  return selected ? { 'aria-current': true } : {};
}

export function ListRow(props: ListRowProps) {
  if (props.as === 'div') {
    const { as: _as, density = 'default', selected, className, ...rest } = props;
    return (
      <div
        data-density={density}
        data-selected={selected || undefined}
        {...selectionAria(rest.role, selected)}
        className={listRowClass({ density, selected }, className)}
        {...rest}
      />
    );
  }
  const { as: _as, density = 'default', selected, className, type = 'button', ...rest } = props;
  return (
    <button
      type={type}
      data-density={density}
      data-selected={selected || undefined}
      {...selectionAria(rest.role, selected)}
      className={listRowClass({ density, selected }, className)}
      {...rest}
    />
  );
}

export type TreeItemProps = ListRowProps & {
  /** 层级，从 1 开始；每深一层缩进 12 */
  level: number;
  /** 有子节点时传：箭头随之转向并输出 aria-expanded；叶子节点不传，箭头位置留空以对齐 */
  expanded?: boolean;
};

/**
 * 树节点：ListRow 加层级缩进和展开箭头，role 默认 treeitem。
 * 放在 role="tree" 的容器里；方向键移动与展开由容器负责。
 */
export function TreeItem({ level, expanded, children, style, ...rest }: TreeItemProps) {
  const depth = Math.max(0, level - 1);
  return (
    <ListRow
      role="treeitem"
      aria-level={level}
      aria-expanded={expanded}
      data-level={level}
      {...rest}
      // 缩进叠在 ListRow 的左内边距 8 上；用 rem 随界面字号缩放
      style={{ paddingInlineStart: `calc(0.5rem + ${depth} * 0.75rem)`, ...style }}
    >
      <ChevronRight
        aria-hidden="true"
        className={`size-3.5 text-[var(--text-muted)] transition-transform duration-150 ease-[var(--ease)] ${
          expanded ? 'rotate-90' : ''
        } ${expanded === undefined ? 'invisible' : ''}`}
      />
      {children}
    </ListRow>
  );
}
