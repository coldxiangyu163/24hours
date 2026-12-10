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
import { createPortal } from 'react-dom';
import { Check } from 'lucide-react';
import { popupPortalTarget, usePopupLayer, type PopupAlign } from './popup-layer';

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

type OpenFocus = 'first' | 'last' | 'menu';

export function Menu({ trigger, children, align = 'start', 'aria-label': ariaLabel, minWidth = 160, testId }: MenuProps) {
  const [open, setOpen] = useState(false);
  const openFocusRef = useRef<OpenFocus>('first');
  const triggerRef = useRef<HTMLElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const triggerId = useId();
  const menuId = useId();

  const close = useCallback((returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus({ preventScroll: true });
  }, []);

  const layer = usePopupLayer({
    open,
    anchorRef: triggerRef,
    popupRef: menuRef,
    // 点外部关闭时焦点留在用户点的地方；其余情况回到触发键
    onDismiss: (reason) => close(reason !== 'outside'),
    align,
    minWidth,
  });

  // 键盘打开时焦点落在第一项（↑ 打开时落在最后一项）；指针打开时落在菜单本身，不预先高亮
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!open || !menu) return;
    const items = menuItems(menu);
    const target =
      openFocusRef.current === 'first' ? items[0] : openFocusRef.current === 'last' ? items[items.length - 1] : undefined;
    (target ?? menu).focus({ preventScroll: true });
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
          if (open || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
          event.preventDefault();
          openWith(event.key === 'ArrowDown' ? 'first' : 'last');
        },
      })}
      {portalTarget &&
        createPortal(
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
              className="fixed z-[var(--z-popover)] flex flex-col overflow-y-auto rounded-lg bg-[var(--bg-surface)] p-1 text-[var(--text-primary)] shadow-[var(--shadow-pop)] forced-colors:border forced-colors:border-[CanvasText]"
            >
              {children}
            </div>
          </MenuContext.Provider>,
          portalTarget,
        )}
    </>
  );
}

// 项高 28（触屏 44）、圆角 6、左右 8、13/20，图标 14；高亮用 --bg-hover，键盘焦点另有内嵌焦点框
const ITEM_CLASS =
  'focus-ring-inset flex h-7 w-full shrink-0 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-13 whitespace-nowrap text-[var(--text-primary)] transition-colors duration-150 ease-[var(--ease)] focus:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50 data-[tone=danger]:text-[var(--danger-fg)] pointer-coarse:h-11 [&_svg]:size-3.5 [&_svg]:shrink-0';

interface ItemBaseProps {
  /** 选中这一项时执行；菜单会先关上并把焦点还给触发键。 */
  onSelect?: () => void;
  disabled?: boolean;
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

export interface MenuItemProps extends ItemBaseProps {
  /** 14 的 lucide 图标，放在文字前。 */
  icon?: ReactNode;
  /** 删除这类破坏性操作：文字用 --danger-fg。 */
  tone?: 'danger';
}

export function MenuItem({ onSelect, disabled, icon, tone, children }: MenuItemProps) {
  const { select } = useMenu();
  const pointer = useItemPointer();
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      disabled={disabled}
      data-tone={tone}
      onClick={() => select(onSelect)}
      {...pointer}
      className={ITEM_CLASS}
    >
      {icon && (
        <span aria-hidden="true" className="flex shrink-0">
          {icon}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate">{children}</span>
    </button>
  );
}

export interface MenuRadioItemProps extends ItemBaseProps {
  /** 是不是当前值；当前值在行尾打对勾。 */
  checked: boolean;
}

export function MenuRadioItem({ onSelect, disabled, checked, children }: MenuRadioItemProps) {
  const { select } = useMenu();
  const pointer = useItemPointer();
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      tabIndex={-1}
      disabled={disabled}
      onClick={() => select(onSelect)}
      {...pointer}
      className={ITEM_CLASS}
    >
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {checked && <Check aria-hidden="true" />}
    </button>
  );
}

/** 分隔线：1px --border-subtle，上下 4，左右通到菜单边缘。 */
export function MenuSeparator() {
  return <div role="separator" className="-mx-1 my-1 h-px shrink-0 bg-[var(--border-subtle)]" />;
}

/** 一组选项上方的小标题，12/16 --text-muted；只作视觉分组，读屏按各项自己的名称读。 */
export function MenuLabel({ children }: { children: ReactNode }) {
  return (
    <div role="presentation" className="px-2 pt-1.5 pb-1 text-12 font-medium text-[var(--text-muted)]">
      {children}
    </div>
  );
}
