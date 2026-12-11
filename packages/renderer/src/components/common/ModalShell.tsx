import {
  useId,
  useMemo,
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
  OverlayShellContext,
  trapFocusWithin,
  useOverlayLayer,
} from './overlayStack';

export type ModalSize = 'sm' | 'md' | 'lg';
export type ModalLayer = 'overlay' | 'confirm';

// 宽 448 / 576 / 672（docs/design-system.md「弹窗」）
const MODAL_WIDTH: Record<ModalSize, string> = {
  sm: 'max-w-md',
  md: 'max-w-xl',
  lg: 'max-w-2xl',
};

// 普通弹窗在 --z-overlay，确认弹窗在 --z-confirm，盖住菜单与气泡（--z-popover）
const MODAL_LAYER: Record<ModalLayer, string> = {
  overlay: 'z-[var(--z-overlay)]',
  confirm: 'z-[var(--z-confirm)]',
};

/** 遮罩：层级、--scrim、面板居中。 */
export function modalBackdropClass(layer: ModalLayer = 'overlay'): string {
  return `${MODAL_LAYER[layer]} flex items-center justify-center bg-[var(--scrim)] p-4 backdrop-blur-xs`;
}

/**
 * 面板：最高 min(90dvh, 100dvh - 2rem)，圆角 12，--shadow-pop 自带 1px 描边；
 * 高对比度模式会去掉阴影，补一圈系统色边框。
 */
export function modalPanelClass(size: ModalSize = 'md'): string {
  return `flex max-h-[min(90dvh,calc(100dvh-2rem))] w-full ${MODAL_WIDTH[size]} flex-col overflow-hidden rounded-xl bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-pop)] forced-colors:border forced-colors:border-[CanvasText]`;
}

export interface ModalShellProps {
  open: boolean;
  onClose: () => void;
  /** Return `false` to intercept and block closing (e.g. unsaved draft confirmation). */
  onBeforeClose?: () => boolean | void;
  /** Disables Escape and backdrop dismissal while busy/submitting. */
  closeDisabled?: boolean;
  /** Render a backdrop-wrapped `<div>` (default) or native top-layer `<dialog>`. */
  as?: 'div' | 'dialog';
  /** `alertdialog` for confirmations that interrupt the user (ConfirmDialog). Default: `dialog`. */
  role?: 'dialog' | 'alertdialog';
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
  /** Defaults to the title rendered by `DialogHeader` when neither `ariaLabel` nor `ariaLabelledBy` is given. */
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
  role = 'dialog',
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
  const titleId = useId();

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
  const shellContext = useMemo(
    () => ({ titleId, requestClose, closeDisabled }),
    [titleId, requestClose, closeDisabled],
  );
  const labelledBy = ariaLabelledBy ?? (ariaLabel ? undefined : titleId);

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
        role={role}
        aria-modal="true"
        aria-label={ariaLabel}
        aria-labelledby={labelledBy}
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
          'fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-xl bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-pop)] backdrop:bg-[var(--scrim)] forced-colors:border forced-colors:border-[CanvasText]'
        }
      >
        <OverlayShellContext.Provider value={shellContext}>{children}</OverlayShellContext.Provider>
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
      role={role}
      aria-modal="true"
      aria-label={ariaLabel}
      aria-labelledby={labelledBy}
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
      className={`fixed ${positioningClass} focus-ring-inset ${backdropClassName ?? modalBackdropClass()}`}
    >
      <OverlayShellContext.Provider value={shellContext}>
        {bare ? children : <div className={panelClassName ?? modalPanelClass()}>{children}</div>}
      </OverlayShellContext.Provider>
    </div>
  );
}
