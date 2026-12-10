export interface PlacePopupOptions {
  /** Minimum popup width in CSS pixels (still clamped to the visual viewport). */
  minWidth?: number;
  /** Maximum popup width in CSS pixels; only used with `fit: 'content'`. */
  maxWidth?: number;
  /** Maximum popup height in CSS pixels before the list scrolls. */
  maxHeight?: number;
  /** Align the popup's start (left) or end (right) edge with the anchor. Default: `start`. */
  align?: 'start' | 'end';
  /**
   * `anchor`: at least as wide as the anchor (listbox triggers). `content`: as wide as the content
   * needs (menus, popovers), between `minWidth` and `maxWidth`. Default: `anchor`.
   */
  fit?: 'anchor' | 'content';
}

const hasValue = (value: string | undefined) => Boolean(value) && value !== 'none' && value !== 'normal';

/**
 * fixed 元素的包含块通常是视口；弹层挂在弹窗、抽屉这类带 backdrop-filter（或 transform、filter、布局包含）
 * 的祖先里时，包含块变成那个祖先。返回包含块内边距盒在视口里的左、上、下边，视口时是 0、0、innerHeight。
 */
function fixedContainingBlock(popup: HTMLElement): { left: number; top: number; bottom: number } {
  for (let el = popup.parentElement; el && el !== document.documentElement; el = el.parentElement) {
    const style = getComputedStyle(el);
    if (
      hasValue(style.transform) ||
      hasValue(style.perspective) ||
      hasValue(style.filter) ||
      hasValue(style.backdropFilter) ||
      hasValue(style.containerType) ||
      /paint|layout|strict|content/.test(style.contain) ||
      /transform|perspective|filter/.test(style.willChange)
    ) {
      const rect = el.getBoundingClientRect();
      const top = rect.top + el.clientTop;
      return { left: rect.left + el.clientLeft, top, bottom: top + el.clientHeight };
    }
  }
  return { left: 0, top: 0, bottom: window.innerHeight };
}

/**
 * Positions a `position: fixed` popup next to its anchor inside the visual viewport:
 * flips above when there is more room, clamps horizontally, and caps its height.
 * Returns `false` when the anchor is fully outside the viewport so callers can close.
 */
export function placePopup(
  anchor: HTMLElement,
  popup: HTMLElement,
  { minWidth = 320, maxWidth = Infinity, maxHeight = 320, align = 'start', fit = 'anchor' }: PlacePopupOptions = {},
): boolean {
  const rect = anchor.getBoundingClientRect();
  const viewport = window.visualViewport;
  const viewLeft = viewport?.offsetLeft ?? 0;
  const viewTop = viewport?.offsetTop ?? 0;
  const viewWidth = viewport?.width ?? window.innerWidth;
  const viewBottom = viewTop + (viewport?.height ?? window.innerHeight);
  const viewRight = viewLeft + viewWidth;
  if (rect.bottom < viewTop || rect.top > viewBottom || rect.right < viewLeft || rect.left > viewRight) {
    return false;
  }

  const margin = 8;
  const gap = 4;
  let wanted: number;
  if (fit === 'content') {
    // max-content 量出内容不换行时的宽度，与弹层上次摆在哪里无关
    popup.style.width = 'max-content';
    wanted = Math.min(Math.max(popup.offsetWidth, minWidth), maxWidth);
  } else {
    wanted = Math.max(rect.width, minWidth);
  }
  const width = Math.max(0, Math.min(wanted, viewWidth - margin * 2));
  const below = viewBottom - rect.bottom - gap - margin;
  const above = rect.top - viewTop - gap - margin;
  const openAbove = below < maxHeight && above > below;
  const left = align === 'end' ? rect.right - width : rect.left;
  // 上面按视口坐标算，写进样式前换算到包含块里（比如 Windows 标题栏下移 40px 的弹窗遮罩）
  const block = fixedContainingBlock(popup);
  popup.style.width = `${width}px`;
  popup.style.left = `${Math.max(viewLeft + margin, Math.min(left, viewRight - margin - width)) - block.left}px`;
  popup.style.maxHeight = `${Math.max(0, Math.min(maxHeight, openAbove ? above : below))}px`;
  popup.style.top = openAbove ? 'auto' : `${rect.bottom + gap - block.top}px`;
  popup.style.bottom = openAbove ? `${block.bottom - rect.top + gap}px` : 'auto';
  return true;
}
