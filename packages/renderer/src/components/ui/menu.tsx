import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { CheckIcon } from './icons';
import { Kbd } from './kbd';
import { type PopupAlign, popupPortal, popupPortalTarget, usePopupLayer } from './popup-layer';
import type { DataAttributes } from './refs';

// 菜单的唯一来源，规则见 docs/design-system.md「菜单」。
// 焦点在菜单项之间移动（roving focus），高亮跟着焦点走：键盘和悬停都移焦点，同一时刻只有一项高亮。

export interface MenuTriggerProps {
  ref: (node: HTMLElement | null) => void;
  id: string;
  'aria-haspopup': 'menu';
  'aria-expanded': boolean;
  'aria-controls': string | undefined;
  onClick: (event: ReactMouseEvent<HTMLElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
}

export interface MenuProps {
  /** 渲染触发键，把参数原样展开到按钮上：<Button {...props}>更多</Button>。 */
  trigger: (props: MenuTriggerProps) => ReactNode;
  children: ReactNode;
  /** 菜单的起边（左）还是止边（右）与触发键对齐，默认 start。 */
  align?: PopupAlign;
  /** 默认用触发键的文字作菜单名称；触发键只有图标时它的 aria-label 也会被读到。 */
  'aria-label'?: string;
  /** 最小宽度，默认 160；内容更宽时随内容，最宽 320。 */
  minWidth?: number;
  /** 超出时菜单内部滚动，默认 320。 */
  maxHeight?: number;
  /** 受控打开：和 onOpenChange 一起传，比如由快捷键或 store 打开；不传时菜单自己管开关。 */
  open?: boolean;
  /** 菜单要打开或关上时调用，受控与非受控都会调。 */
  onOpenChange?: (open: boolean) => void;
  testId?: string;
}

interface MenuContextValue {
  /** 选中一项：先关菜单、把焦点还给触发键，再执行操作（操作里打开的弹窗会把触发键当作回焦处）。 */
  select: (action: (() => void) | undefined) => void;
  /** 指针离开菜单项时把焦点收回菜单本身，高亮随之消失。 */
  focusMenu: () => void;
}

const MenuContext = createContext<MenuContextValue | null>(null);

function useMenu(): MenuContextValue {
  const value = useContext(MenuContext);
  if (!value) throw new Error('菜单项只能放在 Menu 里');
  return value;
}

const ITEM_SELECTOR = '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]';

function menuItems(menu: HTMLElement): HTMLElement[] {
  return Array.from(menu.querySelectorAll<HTMLElement>(ITEM_SELECTOR)).filter(
    (item) => !(item as HTMLButtonElement).disabled,
  );
}

/** first、last：键盘打开（↓ 或 Enter、↑）；menu：指针打开，焦点落在菜单本身，不预先高亮。 */
type OpenFocus = 'first' | 'last' | 'menu';

/**
 * 键盘把焦点移进菜单时的落点：第一项或最后一项。
 * 选择型菜单（第一个可用项是单选项，比如主题、排序）落在选中的那一项上；
 * 操作菜单里夹着一组单选项时仍从第一项开始，不跳到中间。
 */
function entryItem(menu: HTMLElement, edge: 'first' | 'last'): HTMLElement | undefined {
  const items = menuItems(menu);
  const selection = items[0]?.getAttribute('role') === 'menuitemradio';
  const checked = selection
    ? items.find((item) => item.getAttribute('role') === 'menuitemradio' && item.getAttribute('aria-checked') === 'true')
    : undefined;
  return checked ?? (edge === 'first' ? items[0] : items[items.length - 1]);
}

export function Menu({
  trigger,
  children,
  align = 'start',
  'aria-label': ariaLabel,
  minWidth = 160,
  maxHeight = 320,
  open: openProp,
  onOpenChange,
  testId,
}: MenuProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const controlled = openProp !== undefined;
  const open = controlled ? openProp : uncontrolledOpen;
  // 受控时开关以调用方为准；回调里读最新值，close 的引用保持稳定
  const latest = useRef({ open, controlled, onOpenChange });
  latest.current = { open, controlled, onOpenChange };
  // 不是经触发键打开的（受控时由外部打开）按键盘打开处理
  const openFocusRef = useRef<OpenFocus>('first');
  const triggerRef = useRef<HTMLElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const triggerId = useId();
  const menuId = useId();

  const setOpen = useCallback((next: boolean) => {
    if (latest.current.open === next) return;
    if (!latest.current.controlled) setUncontrolledOpen(next);
    latest.current.onOpenChange?.(next);
  }, []);

  const close = useCallback(
    (returnFocus: boolean) => {
      setOpen(false);
      if (returnFocus) triggerRef.current?.focus({ preventScroll: true });
    },
    [setOpen],
  );

  const layer = usePopupLayer({
    open,
    anchorRef: triggerRef,
    popupRef: menuRef,
    // 点外部关闭时焦点留在用户点的地方；其余情况回到触发键
    // 点外部、被阻塞层盖住时只关不还焦点：焦点已经在别处
    onDismiss: (reason) => close(reason !== 'outside' && reason !== 'covered'),
    align,
    minWidth,
    maxHeight,
  });

  // 键盘打开时焦点落在第一项（↑ 打开时最后一项），选择型菜单落在选中的单选项上；指针打开时落在菜单本身，不预先高亮。
  // 落点在菜单滚动区以外时滚进来（定位在上面的 usePopupLayer 里已经做完）
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!open || !menu) return;
    const mode = openFocusRef.current;
    openFocusRef.current = 'first';
    const target = mode === 'menu' ? undefined : entryItem(menu, mode);
    (target ?? menu).focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: 'nearest' });
  }, [open]);

  const openWith = (focus: OpenFocus) => {
    openFocusRef.current = focus;
    setOpen(true);
  };

  const setTriggerRef = useCallback((node: HTMLElement | null) => {
    triggerRef.current = node;
  }, []);

  const context = useMemo<MenuContextValue>(
    () => ({
      select: (action) => {
        close(true);
        action?.();
      },
      focusMenu: () => menuRef.current?.focus({ preventScroll: true }),
    }),
    [close],
  );

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const menu = menuRef.current;
    if (!menu || event.defaultPrevented || event.nativeEvent.isComposing) return;
    const items = menuItems(menu);
    const index = items.indexOf(document.activeElement as HTMLElement);
    const focusAt = (next: number) => {
      event.preventDefault();
      items[(next + items.length) % items.length]?.focus();
    };
    switch (event.key) {
      case 'ArrowDown':
        focusAt(index + 1);
        return;
      case 'ArrowUp':
        focusAt(index <= 0 ? items.length - 1 : index - 1);
        return;
      case 'Home':
        focusAt(0);
        return;
      case 'End':
        focusAt(items.length - 1);
        return;
      case 'Escape':
      case 'Tab':
        event.preventDefault();
        close(true);
        return;
    }
    // 首字母跳转：从当前项的下一项起，找第一项文字以这个字符开头的
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && event.key.trim()) {
      const key = event.key.toLocaleLowerCase();
      for (let step = 1; step <= items.length; step += 1) {
        const item = items[(index + step + items.length) % items.length]!;
        if ((item.textContent ?? '').trim().toLocaleLowerCase().startsWith(key)) {
          focusAt(items.indexOf(item));
          return;
        }
      }
    }
  };

  const portalTarget = open ? popupPortalTarget(triggerRef.current) : null;

  return (
    <>
      {trigger({
        ref: setTriggerRef,
        id: triggerId,
        'aria-haspopup': 'menu',
        'aria-expanded': open,
        'aria-controls': open ? menuId : undefined,
        // detail 为 0 是键盘（Enter、空格）触发的点击
        onClick: (event) => (open ? close(true) : openWith(event.detail === 0 ? 'first' : 'menu')),
        onKeyDown: (event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          const edge = event.key === 'ArrowDown' ? 'first' : 'last';
          // 已经打开、焦点还在触发键上（指针打开后又回到触发键，或由外部打开）：把焦点移进菜单
          const menu = menuRef.current;
          if (open && menu) entryItem(menu, edge)?.focus();
          else openWith(edge);
        },
      })}
      {portalTarget &&
        popupPortal(
          <MenuContext.Provider value={context}>
            <div
              ref={menuRef}
              id={menuId}
              role="menu"
              aria-orientation="vertical"
              aria-label={ariaLabel}
              aria-labelledby={ariaLabel ? undefined : triggerId}
              tabIndex={-1}
              data-testid={testId}
              data-menu=""
              data-align={align}
              onKeyDown={handleMenuKeyDown}
              // 焦点移到菜单、触发键和上层浮层以外的元素时关闭；relatedTarget 为空（点了不可聚焦处）交给点外部关闭
              onBlur={(event) => {
                if (event.relatedTarget instanceof Node && !layer.contains(event.relatedTarget)) close(false);
              }}
              // 按下菜单不挪焦点：焦点一直在被悬停或键盘选到的那一项上
              onMouseDown={(event) => event.preventDefault()}
              className="fixed z-[var(--z-popover)] flex flex-col overflow-y-auto overscroll-contain rounded-lg bg-[var(--bg-surface)] p-1 text-[var(--text-primary)] shadow-[var(--shadow-pop)] forced-colors:border forced-colors:border-[CanvasText]"
            >
              {children}
            </div>
          </MenuContext.Provider>,
          portalTarget,
        )}
    </>
  );
}

// 项最矮 28（触屏 44）、圆角 6、左右 8、13/20，图标 14；高亮用 --bg-hover，键盘焦点另有内嵌焦点框。
// 带第二行说明时高度随内容、上下 4，图标、对勾和快捷键对齐第一行
const ITEM_CLASS =
  'focus-ring-inset flex min-h-7 w-full shrink-0 cursor-pointer gap-2 rounded-md px-2 text-left text-13 text-[var(--text-primary)] transition-colors duration-150 ease-[var(--ease)] focus:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50 data-[tone=danger]:text-[var(--danger-fg)] pointer-coarse:min-h-11 [&_svg]:size-3.5 [&_svg]:shrink-0';
const ITEM_ONE_LINE = 'items-center whitespace-nowrap';
const ITEM_TWO_LINE = 'items-start py-1';
// 图标、对勾、快捷键放进与第一行同高（20）的格子里垂直居中
const LEAD = 'flex h-5 shrink-0 items-center';

interface ItemBaseProps extends DataAttributes {
  /** 选中这一项时执行；菜单会先关上并把焦点还给触发键。 */
  onSelect?: () => void;
  disabled?: boolean;
  /** 14 的图标（components/ui/icons.tsx），放在文字前。 */
  icon?: ReactNode;
  title?: string;
  children: ReactNode;
}

function useItemPointer() {
  const { focusMenu } = useMenu();
  return {
    onPointerMove: (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.pointerType === 'touch' || document.activeElement === event.currentTarget) return;
      event.currentTarget.focus({ preventScroll: true });
    },
    onPointerLeave: (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.pointerType !== 'touch' && document.activeElement === event.currentTarget) focusMenu();
    },
  };
}

const present = (node: ReactNode) => node !== undefined && node !== null && node !== false && node !== '';

/** 项的文字：一行时截断；有说明时名称一行截断，说明在第二行、可以换行。 */
function ItemText({ description, children }: { description?: ReactNode; children: ReactNode }) {
  if (!present(description)) return <span className="min-w-0 flex-1 truncate">{children}</span>;
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="truncate">{children}</span>
      <span data-slot="description" className="text-12 text-[var(--text-muted)]">
        {description}
      </span>
    </span>
  );
}

export interface MenuItemProps extends ItemBaseProps {
  /** 删除这类破坏性操作：文字用 --danger-fg。 */
  tone?: 'danger';
  /** 第二行说明，12/16 --text-muted，可以换行；项高随内容，最矮 28。 */
  description?: ReactNode;
  /** 行尾的快捷键，传已经格式化好的文字（shortcuts.ts 输出的 ⌘K、Ctrl+K），显示成键帽、读屏不念。 */
  shortcut?: ReactNode;
  /** 快捷键给读屏的写法（Meta+K、Control+K），写到 aria-keyshortcuts。 */
  'aria-keyshortcuts'?: string;
}

export function MenuItem({
  onSelect,
  disabled,
  icon,
  tone,
  description,
  shortcut,
  title,
  children,
  ...rest
}: MenuItemProps) {
  const { select } = useMenu();
  const pointer = useItemPointer();
  const twoLine = present(description);
  return (
    <button
      {...rest}
      type="button"
      role="menuitem"
      tabIndex={-1}
      disabled={disabled}
      title={title}
      data-tone={tone}
      onClick={() => select(onSelect)}
      {...pointer}
      className={`${ITEM_CLASS} ${twoLine ? ITEM_TWO_LINE : ITEM_ONE_LINE}`}
    >
      {icon && (
        <span aria-hidden="true" className={LEAD}>
          {icon}
        </span>
      )}
      <ItemText description={description}>{children}</ItemText>
      {present(shortcut) && (
        <span className={`${LEAD} ml-2`}>
          <Kbd aria-hidden="true">{shortcut}</Kbd>
        </span>
      )}
    </button>
  );
}

export interface MenuRadioItemProps extends ItemBaseProps {
  /** 是不是当前值；当前值在行尾打对勾。 */
  checked: boolean;
  /** 第二行说明，同 MenuItem：12/16 --text-muted，可以换行；项高随内容，最矮 28。 */
  description?: ReactNode;
}

export function MenuRadioItem({
  onSelect,
  disabled,
  checked,
  icon,
  description,
  title,
  children,
  ...rest
}: MenuRadioItemProps) {
  const { select } = useMenu();
  const pointer = useItemPointer();
  const twoLine = present(description);
  return (
    <button
      {...rest}
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      tabIndex={-1}
      disabled={disabled}
      title={title}
      onClick={() => select(onSelect)}
      {...pointer}
      className={`${ITEM_CLASS} ${twoLine ? ITEM_TWO_LINE : ITEM_ONE_LINE}`}
    >
      {icon && (
        <span aria-hidden="true" className={LEAD}>
          {icon}
        </span>
      )}
      <ItemText description={description}>{children}</ItemText>
      {checked && (
        <span className={LEAD}>
          <CheckIcon aria-hidden="true" />
        </span>
      )}
    </button>
  );
}

/** 分隔线：1px --border-subtle，上下 4，左右通到菜单边缘。 */
export function MenuSeparator() {
  return <div role="separator" className="-mx-1 my-1 h-px shrink-0 bg-[var(--border-subtle)]" />;
}

const GROUP_LABEL = 'px-2 pt-1.5 pb-1 text-12 font-medium text-[var(--text-muted)]';

/** 一组选项上方的小标题，12/16 --text-muted；只作视觉分组，读屏按各项自己的名称读。要读出组名用 MenuGroup。 */
export function MenuLabel({ children }: { children: ReactNode }) {
  return (
    <div role="presentation" className={GROUP_LABEL}>
      {children}
    </div>
  );
}

/** 带名称的一组选项：role="group"，组名（样式同 MenuLabel）经 aria-labelledby 读出，比如「排序」下的几个单选项。 */
export function MenuGroup({ label, children }: { label: ReactNode; children: ReactNode }) {
  const labelId = useId();
  return (
    <div role="group" aria-labelledby={labelId} className="flex flex-col">
      <div id={labelId} className={GROUP_LABEL}>
        {label}
      </div>
      {children}
    </div>
  );
}
