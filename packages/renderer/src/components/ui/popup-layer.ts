import { createElement, useCallback, useLayoutEffect, useRef, type ReactNode, type ReactPortal, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { isWithinOverlayAbove, useOverlayLayer } from '../common/overlayStack';
import { placePopup, type PlacePopupOptions } from '../common/placePopup';
import { FieldBoundary } from './field';

// 贴着触发键的弹层（菜单、气泡弹层、下拉选择）共用：定位、进浮层栈、点外部关闭、触发键看不见时关闭。
// Esc、Tab 和焦点怎么走由各组件在自己的 keydown 里处理。

export type PopupAlign = NonNullable<PlacePopupOptions['align']>;
export type PopupFit = NonNullable<PlacePopupOptions['fit']>;

/**
 * outside：按在弹层、触发键和叠在它上面的浮层以外；
 * escape：浮层栈转来的 Esc（焦点不在弹层里时）；
 * hidden：触发键滚出视口，或被滚动容器裁掉；
 * covered：上面压上了阻塞层（设置浮层、弹窗），焦点已经交给它，关闭时不把焦点还给触发键。
 */
export type PopupDismissReason = 'outside' | 'escape' | 'hidden' | 'covered';

export interface PopupLayerOptions {
  open: boolean;
  /** 弹层贴着它摆放；按在它上面不算点外部。 */
  anchorRef: RefObject<HTMLElement | null>;
  popupRef: RefObject<HTMLElement | null>;
  /** 触发键不是锚点时传入（气泡给了 anchorRef 又给了 trigger）：按在它上面也不算点外部，由它自己的点击来开关。 */
  triggerRef?: RefObject<HTMLElement | null>;
  onDismiss: (reason: PopupDismissReason) => void;
  /** 弹层的起边（左）还是止边（右）与触发键对齐，默认 start。 */
  align?: PopupAlign;
  /** content：宽度随内容，在 minWidth 与 maxWidth 之间（菜单、气泡）；anchor：至少与触发键同宽（下拉）。默认 content。 */
  fit?: PopupFit;
  /** 默认 160。 */
  minWidth?: number;
  /** 只在 fit 为 content 时用，默认 320。 */
  maxWidth?: number;
  /** 超出时弹层内部滚动，默认 320。 */
  maxHeight?: number;
}

export interface PopupLayer {
  /** 节点在弹层、触发键，或叠在这层上面的浮层（比如气泡里打开的下拉）里：焦点或按下落在这些地方不算离开。 */
  contains: (node: Node | null) => boolean;
}

export function usePopupLayer({
  open,
  anchorRef,
  popupRef,
  triggerRef,
  onDismiss,
  align = 'start',
  fit = 'content',
  minWidth = 160,
  maxWidth = 320,
  maxHeight = 320,
}: PopupLayerOptions): PopupLayer {
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  // 非阻塞：不困住焦点，也不替弹层移焦点和还焦点，这些由组件按关闭原因决定
  const { overlayId } = useOverlayLayer({
    open,
    containerRef: popupRef,
    onClose: () => dismissRef.current('escape'),
    blocking: false,
    trapFocus: false,
    autoFocus: false,
    restoreFocus: false,
    onCovered: () => dismissRef.current('covered'),
    getReturnFocus: () => triggerRef?.current ?? anchorRef.current,
  });

  const contains = useCallback(
    (node: Node | null) =>
      Boolean(
        node &&
          (popupRef.current?.contains(node) ||
            anchorRef.current?.contains(node) ||
            triggerRef?.current?.contains(node) ||
            isWithinOverlayAbove(overlayId, node)),
      ),
    [anchorRef, popupRef, triggerRef, overlayId],
  );

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const popup = popupRef.current;
    if (!open || !anchor || !popup) return;
    const update = () => {
      if (!placePopup(anchor, popup, { align, fit, minWidth, maxWidth, maxHeight })) dismissRef.current('hidden');
    };
    // 弹层自己滚动时不用重新定位
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node && popup.contains(event.target))) update();
    };
    const onPointerDown = (event: Event) => {
      if (event.target instanceof Node && !contains(event.target)) dismissRef.current('outside');
    };
    update();
    // 触发键变宽变窄时跟着走；被滚动容器裁掉（视口里还在、但看不见）时也关闭
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update);
    resize?.observe(anchor);
    const visibility =
      typeof IntersectionObserver === 'undefined'
        ? undefined
        : new IntersectionObserver(([entry]) => {
            if (entry && (!entry.isIntersecting || entry.intersectionRatio === 0)) dismissRef.current('hidden');
          });
    visibility?.observe(anchor);
    window.addEventListener('resize', update);
    window.addEventListener('scroll', onScroll, true);
    window.visualViewport?.addEventListener('resize', update);
    window.visualViewport?.addEventListener('scroll', update);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      resize?.disconnect();
      visibility?.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', onScroll, true);
      window.visualViewport?.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('scroll', update);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open, anchorRef, popupRef, contains, align, fit, minWidth, maxWidth, maxHeight]);

  return { contains };
}

/**
 * 弹层挂在哪里：触发键在阻塞弹窗（带 aria-modal 的 dialog、alertdialog，或原生 <dialog>）里时挂进那个弹窗，
 * 读屏才读得到（aria-modal 之外的内容会被忽略），原生 <dialog> 的顶层里也才看得见、点得到。
 * 弹窗自身的层级是 --z-overlay 或 --z-confirm，弹层的 --z-popover 在弹窗内部生效，盖住弹窗里的内容。
 * 其余挂到 body，--z-popover 盖住页面、非模态抽屉（--z-drawer-bottom）和普通弹窗（--z-overlay）。
 */
export function popupPortalTarget(anchor: HTMLElement | null): HTMLElement | null {
  if (!anchor) return null;
  return anchor.closest<HTMLElement>('dialog, [aria-modal="true"]') ?? anchor.ownerDocument.body;
}

/**
 * 把弹层挂到 popupPortalTarget 上。弹层一律经它挂出去：它截断触发键所在 Field 的 context（FieldBoundary），
 * 弹层里的搜索框、输入框不会拿到外面字段的 id、说明和错误状态。
 */
export function popupPortal(children: ReactNode, target: Element): ReactPortal {
  return createPortal(createElement(FieldBoundary, null, children), target);
}
