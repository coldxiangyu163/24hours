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
  hasExternalBlockingModal,
  isTopmostOverlay,
  trapFocusWithin,
  useOverlayLayer,
} from './overlayStack';

export interface DrawerShellProps {
  open: boolean;
  onClose: () => void;
  /** Return `false` to intercept and block closing (e.g. unsaved draft confirmation). */
  onBeforeClose?: () => boolean | void;
  closeDisabled?: boolean;
  /**
   * Whether the drawer acts as a blocking modal (`role="dialog" aria-modal="true"`).
   * Defaults to `false` so inspection drawers like `TaskDetailDrawer` preserve App's
   * clean-drawer `Mod+Shift+A` pass-through contract while still using the topmost stack.
   */
  blocking?: boolean;
  /** Exposes `data-dirty="true" | "false"` so App shortcut guards protect unsaved edits. */
  dirty?: boolean;
  side?: 'right' | 'left';
  initialFocusRef?: RefObject<HTMLElement | null>;
  autoFocus?: boolean;
  trapFocus?: boolean;
  restoreFocus?: boolean;
  focusSyncKey?: unknown;
  respectWindowsTitlebarOffset?: boolean;
  closeOnBackdropClick?: boolean;
  onBackdropPointerDown?: (e: ReactPointerEvent<HTMLElement>) => void;
  onBackdropMouseDown?: (e: ReactMouseEvent<HTMLElement>) => void;
  onKeyDown?: (e: ReactKeyboardEvent<HTMLElement>) => void;
  drawerRef?: RefObject<HTMLDivElement | null>;
  testId?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  backdropClassName?: string;
  panelClassName?: string;
  /** Sibling overlays rendered inside the drawer root alongside the `<aside>` panel (e.g. ConfirmDialog). */
  overlayChildren?: ReactNode;
  children: ReactNode;
}

export function DrawerShell({
  open,
  onClose,
  onBeforeClose,
  closeDisabled = false,
  blocking = false,
  dirty,
  side = 'right',
  initialFocusRef,
  autoFocus = true,
  trapFocus = true,
  restoreFocus = true,
  focusSyncKey,
  respectWindowsTitlebarOffset = true,
  closeOnBackdropClick = true,
  onBackdropPointerDown,
  onBackdropMouseDown,
  onKeyDown,
  drawerRef,
  testId,
  ariaLabel,
  ariaLabelledBy,
  backdropClassName,
  panelClassName,
  overlayChildren,
  children,
}: DrawerShellProps) {
  const windowFullScreen = useAppStore((s) => s.windowFullScreen);
  const internalRef = useRef<HTMLDivElement | null>(null);
  const containerRef = drawerRef ?? internalRef;

  const { overlayId, requestClose } = useOverlayLayer({
    open,
    containerRef,
    onClose,
    onBeforeClose,
    closeDisabled,
    blocking,
    trapFocus,
    initialFocusRef,
    autoFocus,
    restoreFocus,
    focusSyncKey,
  });

  if (!open) return null;

  const titleBarLayout = respectWindowsTitlebarOffset
    ? resolveWindowTitleBarLayout({
        bridge: typeof window !== 'undefined' ? window.twentyFourHours : undefined,
        isFullScreen: windowFullScreen,
        railCollapsed: false,
      })
    : null;
  const offsetTop = Boolean(titleBarLayout?.drawerWindowsOverlayOffset);
  const positioningClass = offsetTop ? 'inset-x-0 bottom-0 win-drawer-overlay-offset' : 'inset-0';

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(e);
    if (e.defaultPrevented || isImeComposingEvent(e.nativeEvent)) return;
    if (!isTopmostOverlay(overlayId)) return;

    if (e.key === 'Escape') {
      if (!blocking && hasExternalBlockingModal(containerRef.current)) return;
      e.preventDefault();
      requestClose();
      return;
    }

    if (e.key === 'Tab' && trapFocus && containerRef.current) {
      trapFocusWithin(containerRef.current, e);
    }
  };

  return (
    <>
      <div
        ref={containerRef}
        data-testid={testId}
        data-overlay-role="drawer"
        data-dirty={dirty !== undefined ? (dirty ? 'true' : 'false') : undefined}
        data-win-titlebar-overlay-offset={
          respectWindowsTitlebarOffset ? (offsetTop ? 'top' : 'none') : undefined
        }
        role={blocking ? 'dialog' : undefined}
        aria-modal={blocking ? 'true' : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        tabIndex={autoFocus || trapFocus ? -1 : undefined}
        onKeyDown={handleKeyDown}
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) {
            onBackdropPointerDown?.(e);
          }
        }}
        onMouseDown={(e) => {
          if (e.target !== e.currentTarget) return;
          onBackdropMouseDown?.(e);
          if (!e.defaultPrevented && closeOnBackdropClick) {
            requestClose();
          }
        }}
        className={`fixed z-40 flex ${side === 'left' ? 'justify-start' : 'justify-end'} bg-black/45 backdrop-blur-[1px] focus:outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent-fg)] ${positioningClass} ${
          backdropClassName ?? ''
        }`}
      >
        <aside
          className={
            panelClassName ??
            `@container flex h-full min-w-0 flex-col bg-[var(--bg-surface)] shadow-2xl ${
              side === 'left'
                ? 'border-r border-[var(--border-default)]'
                : 'border-l border-[var(--border-default)]'
            }`
          }
        >
          {children}
        </aside>
      </div>
      {overlayChildren}
    </>
  );
}
