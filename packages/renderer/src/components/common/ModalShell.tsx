import {
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useAppStore } from '../../store/appStore';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { resolveWindowTitleBarLayout } from '../../utils/windowChrome';
import {
  isTopmostOverlay,
  trapFocusWithin,
  useOverlayLayer,
} from './overlayStack';

export interface ModalShellProps {
  open: boolean;
  onClose: () => void;
  /** Return `false` to intercept and block closing (e.g. unsaved draft confirmation). */
  onBeforeClose?: () => boolean | void;
  /** Disables Escape and backdrop dismissal while busy/submitting. */
  closeDisabled?: boolean;
  /** Render a backdrop-wrapped `<div>` (default) or native top-layer `<dialog>`. */
  as?: 'div' | 'dialog';
  /** Element to focus when the modal opens. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** Focus the dialog container when `initialFocusRef` is absent/disabled. Default: `true`. */
  autoFocus?: boolean;
  /** Trap `Tab` / `Shift+Tab` inside the modal while topmost. Default: `true`. */
  trapFocus?: boolean;
  /** Restore focus to triggering element on close when still mounted and not moved elsewhere. Default: `true`. */
  restoreFocus?: boolean;
  /** Re-run initial focus sync when this key changes while open (e.g. `busy`). */
  focusSyncKey?: unknown;
  /** Stop `keydown` event propagation at the modal boundary. Default: `false`. */
  stopKeyPropagation?: boolean;
  /** Offset non-fullscreen Windows overlays below the 40px titleBarOverlay. Default: `true` for `as="div"`. */
  respectWindowsTitlebarOffset?: boolean;
  /** Dismiss when clicking directly on the backdrop. Default: `true`. */
  closeOnBackdropClick?: boolean;
  onBackdropPointerDown?: (e: ReactPointerEvent<HTMLElement>) => void;
  onBackdropMouseDown?: (e: ReactMouseEvent<HTMLElement>) => void;
  onKeyDown?: (e: ReactKeyboardEvent<HTMLElement>) => void;
  dialogRef?: RefObject<HTMLElement | null>;
  testId?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  ariaBusy?: boolean;
  /** Classes applied to the outer backdrop (or `<dialog>` when `as="dialog"`). */
  backdropClassName?: string;
  /** Classes applied to the inner modal surface (ignored when `as="dialog"` or `bare`). */
  panelClassName?: string;
  /** When `true` with `as="div"`, renders `children` directly inside the backdrop without an extra surface wrapper. */
  bare?: boolean;
  children: ReactNode;
}

export function ModalShell({
  open,
  onClose,
  onBeforeClose,
  closeDisabled = false,
  as = 'div',
  initialFocusRef,
  autoFocus = true,
  trapFocus = true,
  restoreFocus = true,
  focusSyncKey,
  stopKeyPropagation = false,
  respectWindowsTitlebarOffset = true,
  closeOnBackdropClick = true,
  onBackdropPointerDown,
  onBackdropMouseDown,
  onKeyDown,
  dialogRef,
  testId,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  ariaBusy,
  backdropClassName,
  panelClassName,
  bare = false,
  children,
}: ModalShellProps) {
  const windowFullScreen = useAppStore((s) => s.windowFullScreen);
  const internalRef = useRef<HTMLElement | null>(null);
  const containerRef = dialogRef ?? internalRef;
  const imeComposingRef = useRef(false);
  const lastImeEscapeTsRef = useRef(0);

  const { overlayId, requestClose } = useOverlayLayer({
    open,
    containerRef,
    onClose,
    onBeforeClose,
    closeDisabled,
    blocking: true,
    trapFocus,
    initialFocusRef,
    autoFocus,
    restoreFocus,
    focusSyncKey,
  });

  if (!open) return null;

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    onKeyDown?.(e);
    if (isImeComposingEvent(e.nativeEvent) || imeComposingRef.current) {
      if (e.key === 'Escape') {
        lastImeEscapeTsRef.current = Date.now();
      }
      if (stopKeyPropagation) e.stopPropagation();
      return;
    }
    if (e.defaultPrevented) {
      if (stopKeyPropagation) e.stopPropagation();
      return;
    }
    if (!isTopmostOverlay(overlayId)) {
      if (stopKeyPropagation) e.stopPropagation();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (stopKeyPropagation) e.stopPropagation();
      requestClose();
      return;
    }
    if (e.key === 'Tab' && trapFocus && containerRef.current) {
      trapFocusWithin(containerRef.current, e);
    }
    if (stopKeyPropagation) {
      e.stopPropagation();
    }
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.target === e.currentTarget) {
      onBackdropPointerDown?.(e);
    }
  };

  const handleMouseDown = (e: ReactMouseEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget) return;
    onBackdropMouseDown?.(e);
    if (!e.defaultPrevented && closeOnBackdropClick) {
      requestClose();
    }
  };

  if (as === 'dialog') {
    return (
      <dialog
        ref={containerRef as RefObject<HTMLDialogElement | null>}
        data-testid={testId}
        data-overlay-role="modal"
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-busy={ariaBusy ? true : undefined}
        tabIndex={-1}
        onCompositionStart={() => {
          imeComposingRef.current = true;
        }}
        onCompositionEnd={() => {
          imeComposingRef.current = false;
        }}
        onKeyDown={handleKeyDown}
        onCancel={(e) => {
          e.preventDefault();
          if (imeComposingRef.current || Date.now() - lastImeEscapeTsRef.current < 100) {
            return;
          }
          if (isTopmostOverlay(overlayId)) {
            requestClose();
          }
        }}
        onPointerDown={handlePointerDown}
        onMouseDown={handleMouseDown}
        className={
          backdropClassName ??
          'fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xl backdrop:bg-black/55 forced-colors:border-[CanvasText]'
        }
      >
        {children}
      </dialog>
    );
  }

  const titleBarLayout = respectWindowsTitlebarOffset
    ? resolveWindowTitleBarLayout({
        bridge: typeof window !== 'undefined' ? window.twentyFourHours : undefined,
        isFullScreen: windowFullScreen,
        railCollapsed: false,
      })
    : null;
  const offsetTop = Boolean(titleBarLayout?.drawerWindowsOverlayOffset);
  const positioningClass = offsetTop ? 'inset-x-0 bottom-0 win-drawer-overlay-offset' : 'inset-0';

  return (
    <div
      ref={containerRef as RefObject<HTMLDivElement | null>}
      data-testid={testId}
      data-overlay-role="modal"
      data-win-titlebar-overlay-offset={
        respectWindowsTitlebarOffset ? (offsetTop ? 'top' : 'none') : undefined
      }
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-describedby={ariaDescribedBy}
      aria-busy={ariaBusy ? true : undefined}
      tabIndex={-1}
      onCompositionStart={() => {
        imeComposingRef.current = true;
      }}
      onCompositionEnd={() => {
        imeComposingRef.current = false;
      }}
      onKeyDown={handleKeyDown}
      onPointerDown={handlePointerDown}
      onMouseDown={handleMouseDown}
      className={`fixed ${positioningClass} focus:outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent-fg)] ${
        backdropClassName ??
        'z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs'
      }`}
    >
      {bare ? (
        children
      ) : (
        <div
          className={
            panelClassName ??
            'flex max-h-[min(90dvh,calc(100dvh-2rem))] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl'
          }
        >
          {children}
        </div>
      )}
    </div>
  );
}
