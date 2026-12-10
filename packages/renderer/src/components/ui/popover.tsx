import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { getFocusableElements } from '../common/overlayStack';
import { popupPortalTarget, usePopupLayer, type PopupAlign } from './popup-layer';

// 气泡弹层的唯一来源，规则见 docs/design-system.md「气泡弹层」：
// 非模态 role="dialog"，名称必填；Esc 和点外部关闭，Esc 后焦点回到触发键。
// 选项列表不用气泡拼，用菜单或下拉。

export interface PopoverTriggerProps {
  ref: (node: HTMLElement | null) => void;
  'aria-haspopup': 'dialog';
  'aria-expanded': boolean;
  'aria-controls': string | undefined;
  onClick: (event: ReactMouseEvent<HTMLElement>) => void;
}

export interface PopoverProps {
  /** 弹层的读屏名称，必填。 */
  'aria-label': string;
  /** 渲染触发键，把参数原样展开到按钮上：<Button {...props}>筛选</Button>。 */
  trigger: (props: PopoverTriggerProps) => ReactNode;
  /** 内容；写成函数时拿到 close，用来在内容里的按钮上关闭弹层并把焦点还给触发键。 */
  children: ReactNode | ((close: () => void) => ReactNode);
  align?: PopupAlign;
  /** 宽度随内容，默认在 240 到 360 之间。 */
  minWidth?: number;
  maxWidth?: number;
  testId?: string;
}

export function Popover({
  'aria-label': ariaLabel,
  trigger,
  children,
  align = 'start',
  minWidth = 240,
  maxWidth = 360,
  testId,
}: PopoverProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const popupId = useId();

  const close = useCallback((returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus({ preventScroll: true });
  }, []);
  const closeAndReturn = useCallback(() => close(true), [close]);

  const layer = usePopupLayer({
    open,
    anchorRef: triggerRef,
    popupRef,
    onDismiss: (reason) => close(reason !== 'outside'),
    align,
    minWidth,
    maxWidth,
    maxHeight: 480,
  });

  // 打开后焦点进入弹层：第一个可聚焦的控件，没有就落在弹层本身
  useLayoutEffect(() => {
    const popup = popupRef.current;
    if (!open || !popup) return;
    (getFocusableElements(popup)[0] ?? popup).focus({ preventScroll: true });
  }, [open]);

  const setTriggerRef = useCallback((node: HTMLElement | null) => {
    triggerRef.current = node;
  }, []);

  // 弹层挂在 body 上，Tab 出了弹层会落到页面末尾：在首尾再按 Tab 时关上弹层，焦点回到触发键
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const popup = popupRef.current;
    // 弹层里的菜单、下拉已经处理过的按键（React 事件会穿过 portal 冒泡上来）不再处理
    if (!popup || event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
      return;
    }
    if (event.key !== 'Tab') return;
    const focusables = getFocusableElements(popup);
    const active = document.activeElement;
    const atEdge = event.shiftKey
      ? active === popup || active === focusables[0]
      : active === popup || active === focusables[focusables.length - 1];
    if (focusables.length === 0 || atEdge) {
      event.preventDefault();
      close(true);
    }
  };

  const portalTarget = open ? popupPortalTarget(triggerRef.current) : null;

  return (
    <>
      {trigger({
        ref: setTriggerRef,
        'aria-haspopup': 'dialog',
        'aria-expanded': open,
        'aria-controls': open ? popupId : undefined,
        onClick: () => (open ? close(true) : setOpen(true)),
      })}
      {portalTarget &&
        createPortal(
          <div
            ref={popupRef}
            id={popupId}
            role="dialog"
            aria-label={ariaLabel}
            tabIndex={-1}
            data-testid={testId}
            data-popover=""
            data-align={align}
            onKeyDown={handleKeyDown}
            // 焦点移到弹层、触发键和上层浮层以外的元素时关闭；relatedTarget 为空（点了不可聚焦处）交给点外部关闭
            onBlur={(event) => {
              if (event.relatedTarget instanceof Node && !layer.contains(event.relatedTarget)) close(false);
            }}
            className="fixed z-[var(--z-popover)] overflow-y-auto rounded-lg bg-[var(--bg-surface)] p-3 text-13 text-[var(--text-primary)] shadow-[var(--shadow-pop)] forced-colors:border forced-colors:border-[CanvasText]"
          >
            {typeof children === 'function' ? children(closeAndReturn) : children}
          </div>,
          portalTarget,
        )}
    </>
  );
}
