import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { CloseIcon } from './icons';
import { useI18n } from '../../i18n';
import { getFocusableElements } from '../common/overlayStack';
import { Button } from './button';
import { type PopupAlign, popupPortal, popupPortalTarget, usePopupLayer } from './popup-layer';

// 气泡弹层的唯一来源，规则见 docs/design-system.md「气泡弹层」：
// 非模态 role="dialog"，名称必填（aria-label，或 header 的标题）；Esc 和点外部关闭，Esc 后焦点回到触发键。
// 选项列表不用气泡拼，用菜单或下拉。

export interface PopoverTriggerProps {
  ref: (node: HTMLElement | null) => void;
  'aria-haspopup': 'dialog';
  'aria-expanded': boolean;
  'aria-controls': string | undefined;
  onClick: (event: ReactMouseEvent<HTMLElement>) => void;
}

/** none：内容贴边，自己排内边距（列表、搜索框在顶部）；md：四周 12。 */
export type PopoverPadding = 'none' | 'md';

interface PopoverBaseProps {
  /** 内容；写成函数时拿到 close，用来在内容里的按钮上关闭弹层并把焦点还给触发键。 */
  children: ReactNode | ((close: () => void) => ReactNode);
  /** 受控打开：和 onOpenChange 一起传；不传时弹层自己管开关。 */
  open?: boolean;
  /** 弹层要打开或关上时调用，受控与非受控都会调。 */
  onOpenChange?: (open: boolean) => void;
  /** 由弹层自己关上时（Esc、Tab 出界、关闭键、close()）是否把焦点还给触发键，默认 true；点外部关闭时一律不挪焦点。 */
  returnFocus?: boolean;
  /** 内容区的内边距，默认 md。 */
  padding?: PopoverPadding;
  /** 固定在顶部的标题栏：标题加关闭键，内容在它下面滚动。没有 aria-label 时标题就是弹层的名称。 */
  header?: ReactNode;
  align?: PopupAlign;
  /** 宽度随内容，默认在 240 到 360 之间。 */
  minWidth?: number;
  maxWidth?: number;
  /** 超出时内容区滚动，默认 480。 */
  maxHeight?: number;
  testId?: string;
}

/** 名称：aria-label，或 header 的标题。 */
type PopoverName = { 'aria-label': string; header?: ReactNode } | { 'aria-label'?: string; header: ReactNode };

/**
 * 弹层贴着谁：trigger 渲染的触发键，或外部给的 anchorRef。
 * anchorRef 给多个触发键共用一个弹层、或由 store 打开的场景，这时开关由调用方受控，可以不传 trigger；
 * 两个都给时贴着 anchorRef 摆，焦点还给 trigger。
 */
type PopoverAnchor =
  | {
      /** 渲染触发键，把参数原样展开到按钮上：<Button {...props}>筛选</Button>。 */
      trigger: (props: PopoverTriggerProps) => ReactNode;
      anchorRef?: RefObject<HTMLElement | null>;
    }
  | { trigger?: (props: PopoverTriggerProps) => ReactNode; anchorRef: RefObject<HTMLElement | null> };

export type PopoverProps = PopoverBaseProps & PopoverName & PopoverAnchor;

// 外框不滚动；内容区在 maxHeight 以内滚动，标题栏固定在上面
const PANEL =
  'fixed z-[var(--z-popover)] flex flex-col overflow-hidden rounded-lg bg-[var(--bg-surface)] text-13 text-[var(--text-primary)] shadow-[var(--shadow-pop)] forced-colors:border forced-colors:border-[CanvasText]';
const BODY: Record<PopoverPadding, string> = {
  none: 'min-h-0 overflow-y-auto overscroll-contain',
  md: 'min-h-0 overflow-y-auto overscroll-contain p-3',
};

export function Popover({
  'aria-label': ariaLabel,
  trigger,
  anchorRef,
  children,
  open: openProp,
  onOpenChange,
  returnFocus = true,
  padding = 'md',
  header,
  align = 'start',
  minWidth = 240,
  maxWidth = 360,
  maxHeight = 480,
  testId,
}: PopoverProps) {
  const { t } = useI18n();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const controlled = openProp !== undefined;
  const open = controlled ? openProp : uncontrolledOpen;
  const triggerRef = useRef<HTMLElement | null>(null);
  const anchor = anchorRef ?? triggerRef;
  // 回调里读最新的开关、回调和锚点，close 的引用保持稳定
  const latest = useRef({ open, controlled, onOpenChange, returnFocus, anchor });
  latest.current = { open, controlled, onOpenChange, returnFocus, anchor };
  const popupRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const popupId = useId();
  const titleId = useId();

  const setOpen = useCallback((next: boolean) => {
    if (latest.current.open === next) return;
    if (!latest.current.controlled) setUncontrolledOpen(next);
    latest.current.onOpenChange?.(next);
  }, []);

  const close = useCallback(
    (focusBack: boolean) => {
      setOpen(false);
      if (!focusBack || !latest.current.returnFocus) return;
      (triggerRef.current ?? latest.current.anchor.current)?.focus({ preventScroll: true });
    },
    [setOpen],
  );
  const closeAndReturn = useCallback(() => close(true), [close]);

  const layer = usePopupLayer({
    open,
    anchorRef: anchor,
    popupRef,
    // 触发键和锚点分开时，按触发键由它自己的点击来关，不算点外部
    triggerRef,
    // 点外部、被阻塞层盖住时只关不还焦点：焦点已经在别处
    onDismiss: (reason) => close(reason !== 'outside' && reason !== 'covered'),
    align,
    minWidth,
    maxWidth,
    maxHeight,
  });

  // 打开后焦点进入内容区：第一个可聚焦的控件（不算标题栏的关闭键），没有就落在弹层本身
  useLayoutEffect(() => {
    const popup = popupRef.current;
    if (!open || !popup) return;
    (getFocusableElements(bodyRef.current ?? popup)[0] ?? popup).focus({ preventScroll: true });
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

  const portalTarget = open ? popupPortalTarget(anchor.current) : null;
  const hasHeader = header !== undefined && header !== null && header !== false && header !== '';

  return (
    <>
      {trigger?.({
        ref: setTriggerRef,
        'aria-haspopup': 'dialog',
        'aria-expanded': open,
        'aria-controls': open ? popupId : undefined,
        onClick: () => (open ? close(true) : setOpen(true)),
      })}
      {portalTarget &&
        popupPortal(
          <div
            ref={popupRef}
            id={popupId}
            role="dialog"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabel || !hasHeader ? undefined : titleId}
            tabIndex={-1}
            data-testid={testId}
            data-popover=""
            data-align={align}
            data-padding={padding}
            onKeyDown={handleKeyDown}
            // 焦点移到弹层、触发键和上层浮层以外的元素时关闭；relatedTarget 为空（点了不可聚焦处）交给点外部关闭
            onBlur={(event) => {
              if (event.relatedTarget instanceof Node && !layer.contains(event.relatedTarget)) close(false);
            }}
            className={PANEL}
          >
            {hasHeader && (
              // 标题栏：左右 12、上下 8，标题 13/20 字重 600，关闭键 Button sm；下分隔线
              <div
                data-popover-header=""
                className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] py-2 pr-2 pl-3"
              >
                <h2 id={titleId} className="min-w-0 flex-1 truncate text-13 font-semibold">
                  {header}
                </h2>
                <Button size="sm" iconOnly aria-label={t('common.close')} onClick={closeAndReturn}>
                  <CloseIcon aria-hidden="true" />
                </Button>
              </div>
            )}
            <div ref={bodyRef} data-popover-body="" className={BODY[padding]}>
              {typeof children === 'function' ? children(closeAndReturn) : children}
            </div>
          </div>,
          portalTarget,
        )}
    </>
  );
}
