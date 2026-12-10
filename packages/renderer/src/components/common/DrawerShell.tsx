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
import { X } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { resolveWindowTitleBarLayout } from '../../utils/windowChrome';
import { Button } from '../ui/button';
import {
  hasExternalBlockingModal,
  isTopmostOverlay,
  OverlayShellContext,
  trapFocusWithin,
  useOverlayLayer,
  useOverlayShell,
} from './overlayStack';

export type DrawerSize = 'sm' | 'md' | 'lg' | 'xl';

// 宽 360 / 480 / 680 / 920；lg、xl 照任务详情抽屉的常规与加宽两档。窄屏占满，宽屏最多占视口 92%
const DRAWER_WIDTH: Record<DrawerSize, string> = {
  sm: 'sm:w-[22.5rem]',
  md: 'sm:w-[30rem]',
  lg: 'sm:w-[42.5rem]',
  xl: 'sm:w-[57.5rem]',
};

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
  /** Width of the default panel; ignored when `panelClassName` is given. Default: `md`. */
  size?: DrawerSize;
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
  /**
   * Accessible name. Lands on the `dialog` (blocking) or `region` (non-blocking) element;
   * defaults to the `DrawerHeader` title when neither `ariaLabel` nor `ariaLabelledBy` is given.
   */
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
  size = 'md',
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
  const titleId = useId();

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
  const shellContext = useMemo(
    () => ({ titleId, requestClose, closeDisabled }),
    [titleId, requestClose, closeDisabled],
  );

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
        // 非模态抽屉不是 dialog，但名称也要落在有角色的元素上
        role={blocking ? 'dialog' : 'region'}
        aria-modal={blocking ? 'true' : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy ?? (ariaLabel ? undefined : titleId)}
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
        className={`fixed z-[var(--z-drawer-bottom)] flex ${side === 'left' ? 'justify-start' : 'justify-end'} bg-[var(--scrim)] backdrop-blur-[1px] focus-ring-inset ${positioningClass} ${
          backdropClassName ?? ''
        }`}
      >
        <aside
          data-size={panelClassName ? undefined : size}
          className={
            panelClassName ??
            // --shadow-pop 自带 1px 描边；高对比度模式去掉阴影后补系统色边线
            `@container flex h-full w-full min-w-0 flex-col bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-pop)] sm:max-w-[92vw] ${DRAWER_WIDTH[size]} ${
              side === 'left'
                ? 'forced-colors:border-r forced-colors:border-[CanvasText]'
                : 'forced-colors:border-l forced-colors:border-[CanvasText]'
            }`
          }
        >
          <OverlayShellContext.Provider value={shellContext}>{children}</OverlayShellContext.Provider>
        </aside>
      </div>
      {overlayChildren}
    </>
  );
}

/**
 * 抽屉头部：高 48、左右 20，标题 h2 14/20 字重 600，右侧可放操作，最后是关闭键（与弹窗相同）。
 * 标题 id 由 DrawerShell 提供，抽屉的 aria-labelledby 默认指向它。
 */
export function DrawerHeader({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  const { t } = useI18n();
  const { titleId, requestClose, closeDisabled } = useOverlayShell();
  return (
    <header
      data-drawer-header=""
      className="flex h-12 shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-5"
    >
      <h2 id={titleId} className="min-w-0 flex-1 truncate text-14 font-semibold text-[var(--text-primary)]">
        {children}
      </h2>
      {actions}
      <Button
        variant="secondary"
        size="md"
        iconOnly
        aria-label={t('common.close')}
        disabled={closeDisabled}
        onClick={requestClose}
      >
        <X aria-hidden="true" />
      </Button>
    </header>
  );
}
