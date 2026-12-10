import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { isImeComposingEvent } from '../../utils/shortcuts';

/** 阻塞弹窗：普通弹窗是 dialog，确认弹窗是 alertdialog，两者都带 aria-modal。 */
export const BLOCKING_MODAL_SELECTOR =
  '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]';

/**
 * ModalShell、DrawerShell 提供给头部部件（DialogHeader、DrawerHeader）的上下文：
 * 标题 id 用来关联 aria-labelledby，关闭键走和 Esc 一样的 requestClose（受 closeDisabled、onBeforeClose 约束）。
 */
export interface OverlayShellContextValue {
  titleId: string;
  requestClose: () => void;
  closeDisabled: boolean;
}

export const OverlayShellContext = createContext<OverlayShellContextValue | null>(null);

export function useOverlayShell(): OverlayShellContextValue {
  const value = useContext(OverlayShellContext);
  if (!value) throw new Error('弹窗和抽屉的头部部件只能放在 ModalShell 或 DrawerShell 里');
  return value;
}

export interface OverlayStackEntry {
  id: symbol;
  blocking: boolean;
  getContainer: () => HTMLElement | null;
  onEscape: () => void;
  isCloseDisabled: () => boolean;
  isTrapFocus: () => boolean;
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
  '[contenteditable=""]',
].join(', ');

const overlayStack: OverlayStackEntry[] = [];
let windowListenerAttached = false;
let windowImeComposing = false;

function onWindowCompositionStart(): void {
  windowImeComposing = true;
}

function onWindowCompositionEnd(): void {
  windowImeComposing = false;
}

function isElementVisible(el: HTMLElement): boolean {
  return el.checkVisibility?.({ visibilityProperty: true }) !== false;
}

export function hasExternalBlockingModal(container: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false;
  for (const dialog of document.querySelectorAll<HTMLElement>(BLOCKING_MODAL_SELECTOR)) {
    if (container && (dialog === container || container.contains(dialog))) {
      continue;
    }
    if (isElementVisible(dialog)) {
      return true;
    }
  }
  return false;
}

/**
 * 有没有挡在 el 前面的阻塞弹窗：el 所在的弹窗（它的祖先，比如设置浮层）不算，
 * 其余可见的阻塞弹窗都算，包括在 el 所在弹窗里再打开的。
 */
export function hasBlockingModalOver(el: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false;
  for (const dialog of document.querySelectorAll<HTMLElement>(BLOCKING_MODAL_SELECTOR)) {
    if (el && dialog.contains(el)) continue;
    if (isElementVisible(dialog)) return true;
  }
  return false;
}

/** 浮层栈最上面一层是否盖在 el 前面；el 就在最上面那层里时不算。 */
export function hasOverlayAbove(el: HTMLElement | null): boolean {
  const top = overlayStack[overlayStack.length - 1];
  if (!top) return false;
  return !(el && top.getContainer()?.contains(el));
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  const result: HTMLElement[] = [];
  for (const el of candidates) {
    if (el.tabIndex < 0) continue;
    const inertAncestor = el.closest('[inert], [hidden], [aria-hidden="true"]');
    if (inertAncestor && (inertAncestor === container || container.contains(inertAncestor))) {
      continue;
    }
    if (!isElementVisible(el)) continue;
    result.push(el);
  }
  return result;
}

export function trapFocusWithin(
  container: HTMLElement,
  event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'preventDefault'>,
): boolean {
  if (event.key !== 'Tab') return false;
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault();
    container.focus({ preventScroll: true });
    return true;
  }

  const first = focusables[0]!;
  const last = focusables[focusables.length - 1]!;
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  if (!active || !container.contains(active)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return true;
  }

  if (event.shiftKey && (active === first || active === container)) {
    event.preventDefault();
    last.focus();
    return true;
  }

  if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
    return true;
  }

  return false;
}

function onWindowKeyDown(event: KeyboardEvent): void {
  if (overlayStack.length === 0) return;
  if (isImeComposingEvent(event) || windowImeComposing) return;

  const top = overlayStack[overlayStack.length - 1]!;

  if (event.key === 'Escape') {
    if (event.defaultPrevented) return;
    if (!top.blocking && hasExternalBlockingModal(top.getContainer())) return;
    event.preventDefault();
    if (!top.isCloseDisabled()) {
      top.onEscape();
    }
    return;
  }

  if (event.key === 'Tab' && top.isTrapFocus()) {
    if (event.defaultPrevented) return;
    const container = top.getContainer();
    if (container) {
      trapFocusWithin(container, event);
    }
  }
}

function syncWindowListener(): void {
  if (typeof window === 'undefined') return;
  if (overlayStack.length > 0 && !windowListenerAttached) {
    window.addEventListener('keydown', onWindowKeyDown);
    window.addEventListener('compositionstart', onWindowCompositionStart, true);
    window.addEventListener('compositionend', onWindowCompositionEnd, true);
    windowListenerAttached = true;
  } else if (overlayStack.length === 0 && windowListenerAttached) {
    window.removeEventListener('keydown', onWindowKeyDown);
    window.removeEventListener('compositionstart', onWindowCompositionStart, true);
    window.removeEventListener('compositionend', onWindowCompositionEnd, true);
    windowImeComposing = false;
    windowListenerAttached = false;
  }
}

export function pushOverlay(entry: OverlayStackEntry): void {
  const existingIdx = overlayStack.findIndex((item) => item.id === entry.id);
  if (existingIdx !== -1) {
    overlayStack.splice(existingIdx, 1);
  }
  overlayStack.push(entry);
  syncWindowListener();
}

export function popOverlay(id: symbol): void {
  const idx = overlayStack.findIndex((item) => item.id === id);
  if (idx !== -1) {
    overlayStack.splice(idx, 1);
  }
  syncWindowListener();
}

export function isTopmostOverlay(id: symbol): boolean {
  return overlayStack.length > 0 && overlayStack[overlayStack.length - 1]!.id === id;
}

/** node 是否落在浮层栈里 id 之上的某一层里，比如气泡弹层里再打开的菜单或下拉。 */
export function isWithinOverlayAbove(id: symbol, node: Node): boolean {
  const index = overlayStack.findIndex((entry) => entry.id === id);
  if (index === -1) return false;
  return overlayStack.slice(index + 1).some((entry) => entry.getContainer()?.contains(node));
}

export function hasOpenOverlay(): boolean {
  return overlayStack.length > 0;
}

export function getOverlayStackDepth(): number {
  return overlayStack.length;
}

export interface UseOverlayLayerOptions {
  open: boolean;
  containerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onBeforeClose?: () => boolean | void;
  closeDisabled?: boolean;
  blocking: boolean;
  trapFocus: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  autoFocus: boolean;
  restoreFocus: boolean;
  focusSyncKey?: unknown;
}

export interface UseOverlayLayerResult {
  overlayId: symbol;
  requestClose: () => void;
}

export function useOverlayLayer({
  open,
  containerRef,
  onClose,
  onBeforeClose,
  closeDisabled = false,
  blocking,
  trapFocus,
  initialFocusRef,
  autoFocus,
  restoreFocus,
  focusSyncKey,
}: UseOverlayLayerOptions): UseOverlayLayerResult {
  const overlayIdRef = useRef<symbol | null>(null);
  if (overlayIdRef.current === null) {
    overlayIdRef.current = Symbol('overlay');
  }
  const overlayId = overlayIdRef.current;

  const openerRef = useRef<HTMLElement | null>(null);
  const latestRef = useRef({
    onClose,
    onBeforeClose,
    closeDisabled,
    blocking,
    trapFocus,
    restoreFocus,
    autoFocus,
    initialFocusRef,
  });
  latestRef.current = {
    onClose,
    onBeforeClose,
    closeDisabled,
    blocking,
    trapFocus,
    restoreFocus,
    autoFocus,
    initialFocusRef,
  };

  const requestClose = useCallback(() => {
    if (latestRef.current.closeDisabled) return;
    const allow = latestRef.current.onBeforeClose?.();
    if (allow === false) return;
    latestRef.current.onClose();
  }, []);

  // Register on topmost stack synchronously on mount/open so nested overlays order deterministically.
  // Capture `opener` before native `<dialog>.showModal()` shifts focus.
  useLayoutEffect(() => {
    if (!open) return;
    openerRef.current =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const container = containerRef.current;
    if (
      typeof HTMLDialogElement !== 'undefined' &&
      container instanceof HTMLDialogElement &&
      !container.open
    ) {
      container.showModal();
    }

    pushOverlay({
      id: overlayId,
      blocking: latestRef.current.blocking,
      getContainer: () => containerRef.current,
      onEscape: requestClose,
      isCloseDisabled: () => latestRef.current.closeDisabled,
      isTrapFocus: () => latestRef.current.trapFocus,
    });

    return () => {
      popOverlay(overlayId);
      if (
        typeof HTMLDialogElement !== 'undefined' &&
        container instanceof HTMLDialogElement &&
        container.open
      ) {
        container.close();
      }
    };
  }, [open, overlayId, containerRef, requestClose]);

  // Move focus into the overlay when opened or when focusSyncKey changes (e.g. busy toggle).
  useLayoutEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    if (!container) return;

    const initialTarget = latestRef.current.initialFocusRef?.current;
    if (
      initialTarget &&
      initialTarget.isConnected &&
      !('disabled' in initialTarget && Boolean((initialTarget as HTMLButtonElement).disabled))
    ) {
      initialTarget.focus({ preventScroll: true });
      return;
    }

    if (latestRef.current.autoFocus) {
      const active = document.activeElement;
      const activeIsEnabledInside =
        active instanceof HTMLElement &&
        container.contains(active) &&
        active !== container &&
        !('disabled' in active && Boolean((active as HTMLButtonElement).disabled));
      if (!activeIsEnabledInside) {
        container.focus({ preventScroll: true });
      }
    }
  }, [open, focusSyncKey, containerRef]);

  // Restore focus to the opener on close only if it is still connected, visible, enabled,
  // and focus was not explicitly moved elsewhere.
  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    return () => {
      const opener = openerRef.current;
      openerRef.current = null;
      if (
        !latestRef.current.restoreFocus ||
        !opener ||
        !opener.isConnected ||
        !isElementVisible(opener) ||
        opener.closest('[inert], [hidden], [aria-hidden="true"], .hidden') ||
        ('disabled' in opener && Boolean((opener as HTMLButtonElement).disabled))
      ) {
        return;
      }
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      const movedElsewhere =
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== document.documentElement &&
        !(container && container.contains(active));
      if (movedElsewhere) return;
      // If another overlay remains open (e.g. CommandPalette opened TaskDetailDrawer),
      // only restore focus if the opener belongs to the currently topmost overlay.
      if (overlayStack.length > 0) {
        const topContainer = overlayStack[overlayStack.length - 1]!.getContainer();
        if (!topContainer || !topContainer.contains(opener)) {
          return;
        }
      }
      opener.focus({ preventScroll: true });
    };
  }, [open, containerRef]);

  return { overlayId, requestClose };
}
