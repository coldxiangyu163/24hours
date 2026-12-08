export interface PlacePopupOptions {
  /** Minimum popup width in CSS pixels (still clamped to the visual viewport). */
  minWidth?: number;
  /** Maximum popup height in CSS pixels before the list scrolls. */
  maxHeight?: number;
}

/**
 * Positions a `position: fixed` popup next to its anchor inside the visual viewport:
 * flips above when there is more room, clamps horizontally, and caps its height.
 * Returns `false` when the anchor is fully outside the viewport so callers can close.
 */
export function placePopup(
  anchor: HTMLElement,
  popup: HTMLElement,
  { minWidth = 320, maxHeight = 320 }: PlacePopupOptions = {},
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
  const width = Math.max(0, Math.min(Math.max(rect.width, minWidth), viewWidth - margin * 2));
  const below = viewBottom - rect.bottom - gap - margin;
  const above = rect.top - viewTop - gap - margin;
  const openAbove = below < maxHeight && above > below;
  popup.style.width = `${width}px`;
  popup.style.left = `${Math.max(viewLeft + margin, Math.min(rect.left, viewRight - margin - width))}px`;
  popup.style.maxHeight = `${Math.max(0, Math.min(maxHeight, openAbove ? above : below))}px`;
  popup.style.top = openAbove ? 'auto' : `${rect.bottom + gap}px`;
  popup.style.bottom = openAbove ? `${window.innerHeight - rect.top + gap}px` : 'auto';
  return true;
}
