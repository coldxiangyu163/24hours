import {
  useRef,
  useState,
  type AriaAttributes,
  type AriaRole,
  type ComponentPropsWithRef,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import { ChevronRightIcon } from './icons';

// 列表行与树节点的唯一来源，规则见 docs/design-system.md「列表行与树」「状态表达」。
// 页面只选 density、selected、multiline；className 只用来摆放（外边距、宽度、显隐），行内的图标、文字、计数由 children 组合。

export type ListRowDensity = 'default' | 'compact';

export interface ListRowStyle {
  /** 高 36；compact 时 28（文件树、侧栏这类密集列表） */
  density?: ListRowDensity;
  /** 选中：中性的 --bg-selected 底（比悬停深一档）、主文字色、字重 500（D7），不用强调淡底和 outline */
  selected?: boolean;
  /** 两行内容（名称加说明这类）：高度随内容，最小仍是当前档位的高度；上下留 6，compact 时 4 */
  multiline?: boolean;
}

type ListRowOwnProps = ListRowStyle;

/** 默认渲染 button；在 listbox、tree 这类由外层管焦点的容器里用 as="div" 并给 role。 */
export type ListRowProps =
  | (ComponentPropsWithRef<'button'> & ListRowOwnProps & { as?: 'button' })
  | (ComponentPropsWithRef<'div'> & ListRowOwnProps & { as: 'div' });

// 触屏放大到 44 高的点击区；禁用时不响应悬停。显示方式、占满一行的宽度、手形指针与过渡在 index.css 的
// .ui-list-row（组件层），页面写的 hidden md:flex、w-auto、cursor-grab 这类能覆盖
const BASE =
  'ui-list-row focus-ring-inset items-center gap-2 rounded-md px-2 text-left text-13 pointer-coarse:min-h-11 disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 [&_svg]:shrink-0';

const DENSITY: Record<ListRowDensity, string> = {
  default: 'h-9',
  compact: 'h-7',
};

const MULTILINE: Record<ListRowDensity, string> = {
  default: 'min-h-9 py-1.5',
  compact: 'min-h-7 py-1',
};

const UNSELECTED = 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]';
const SELECTED = 'bg-[var(--bg-selected)] font-medium text-[var(--text-primary)]';

export function listRowClass(
  { density = 'default', selected = false, multiline = false }: ListRowStyle = {},
  className?: string,
): string {
  const parts = [BASE, multiline ? MULTILINE[density] : DENSITY[density], selected ? SELECTED : UNSELECTED];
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
    const { as: _as, density = 'default', selected, multiline = false, className, ...rest } = props;
    return (
      <div
        data-density={density}
        data-selected={selected || undefined}
        data-multiline={multiline || undefined}
        {...selectionAria(rest.role, selected)}
        className={listRowClass({ density, selected, multiline }, className)}
        {...rest}
      />
    );
  }
  const { as: _as, density = 'default', selected, multiline = false, className, type = 'button', ...rest } = props;
  return (
    <button
      type={type}
      data-density={density}
      data-selected={selected || undefined}
      data-multiline={multiline || undefined}
      {...selectionAria(rest.role, selected)}
      className={listRowClass({ density, selected, multiline }, className)}
      {...rest}
    />
  );
}

/**
 * 树节点的缩进，level 从 1 开始：叠在行的左内边距 8 上，每深一层加 12；用 rem 随界面字号缩放。
 * TreeItem 自带；不用 TreeItem 的树行（自己组合内容的侧栏这类）把它放进 style。
 */
export function treeIndent(level: number): CSSProperties {
  const depth = Math.max(0, level - 1);
  return { paddingInlineStart: `calc(0.5rem + ${depth} * 0.75rem)` };
}

export type TreeItemProps = ListRowProps & {
  /** 层级，从 1 开始；每深一层缩进 12 */
  level: number;
  /** 有子节点时传：箭头随之转向并输出 aria-expanded；叶子节点不传，箭头位置留空以对齐 */
  expanded?: boolean;
};

/**
 * 树节点：ListRow 加层级缩进和展开箭头，role 默认 treeitem。
 * 放在 role="tree" 的容器里；方向键移动与展开用 useTreeNavigation。
 */
export function TreeItem({ level, expanded, children, style, ...rest }: TreeItemProps) {
  return (
    <ListRow
      role="treeitem"
      aria-level={level}
      aria-expanded={expanded}
      data-level={level}
      {...rest}
      style={{ ...treeIndent(level), ...style }}
    >
      <ChevronRightIcon
        aria-hidden="true"
        className={`size-3.5 text-[var(--text-muted)] transition-transform duration-150 ease-[var(--ease)] ${
          expanded ? 'rotate-90' : ''
        } ${expanded === undefined ? 'invisible' : ''}`}
      />
      {children}
    </ListRow>
  );
}

export interface TreeNavigationItem {
  id: string;
  /** 层级，从 1 开始，与 TreeItem 的 level 一致 */
  level: number;
  /** 有子节点时给：true 已展开、false 已收起；叶子节点不给 */
  expanded?: boolean;
}

export interface TreeNavigationOptions {
  /** 看得见的节点，按显示顺序；收起的节点下面的子节点不放进来 */
  items: readonly TreeNavigationItem[];
  /** → 展开、← 收起有子节点的节点 */
  onExpandedChange: (id: string, expanded: boolean) => void;
  /** 选中的节点：还没在树里移动过焦点时，Tab 进来落到它；不给或看不见时落到第一个节点 */
  selectedId?: string;
}

/** 往前找第一个层级更浅的节点，就是父节点；顶层节点没有父节点。 */
function parentOf(items: readonly TreeNavigationItem[], index: number): TreeNavigationItem | undefined {
  for (let i = index - 1; i >= 0; i -= 1) {
    if (items[i].level < items[index].level) return items[i];
  }
  return undefined;
}

/**
 * role="tree" 容器的键盘导航（WAI-ARIA 树视图模式），用 roving tabindex：整棵树只有一个节点在 Tab 顺序里。
 * ↑↓ 移到上一个、下一个看得见的节点；→ 展开收起的节点，已展开时移到第一个子节点；
 * ← 收起展开的节点，否则移到父节点；Home、End 移到第一个、最后一个节点。
 * Enter、空格由节点自己的点击处理（TreeItem 默认是 button）。
 *
 * 容器展开 treeProps，每个节点展开 getItemProps(id)；节点上另有 onFocus 时要自己合并。
 * 焦点在节点里的输入框、按钮上时不接管方向键。
 */
export function useTreeNavigation({ items, onExpandedChange, selectedId }: TreeNavigationOptions) {
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const nodes = useRef(new Map<string, HTMLElement>());

  const visible = (id: string | null | undefined): id is string => !!id && items.some((item) => item.id === id);
  // 焦点停过的节点被收起看不见了，就回到选中项
  const activeId = visible(focusedId) ? focusedId : visible(selectedId) ? selectedId : (items[0]?.id ?? null);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const index = items.findIndex((item) => nodes.current.get(item.id) === event.target);
    if (index === -1) return;
    const item = items[index];
    let next: TreeNavigationItem | undefined;
    switch (event.key) {
      case 'ArrowDown':
        next = items[index + 1];
        break;
      case 'ArrowUp':
        next = items[index - 1];
        break;
      case 'Home':
        next = items[0];
        break;
      case 'End':
        next = items[items.length - 1];
        break;
      case 'ArrowRight':
        if (item.expanded === false) onExpandedChange(item.id, true);
        else if (item.expanded && items[index + 1]?.level > item.level) next = items[index + 1];
        break;
      case 'ArrowLeft':
        if (item.expanded) onExpandedChange(item.id, false);
        else next = parentOf(items, index);
        break;
      default:
        return;
    }
    event.preventDefault();
    if (next) {
      setFocusedId(next.id);
      nodes.current.get(next.id)?.focus();
    }
  };

  const getItemProps = (id: string) => ({
    ref: (node: HTMLElement | null) => {
      if (node) nodes.current.set(id, node);
      else nodes.current.delete(id);
    },
    tabIndex: id === activeId ? 0 : -1,
    onFocus: () => setFocusedId(id),
  });

  return { activeId, treeProps: { role: 'tree' as const, onKeyDown }, getItemProps };
}
