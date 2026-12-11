import {
  type CSSProperties,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import { CloseIcon } from '../ui/icons';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { DRAWER_MOTION, MOTION_EASE, canAnimate, copyScroll, makeGhost, play } from '../../utils/motion';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { resolveWindowTitleBarLayout } from '../../utils/windowChrome';
import { Button } from '../ui/button';
import { type ResizableWidth, ResizeHandle } from '../ui/resize-handle';
import {
  hasExternalBlockingModal,
  isTopmostOverlay,
  OverlayShellContext,
  trapFocusWithin,
  useOverlayLayer,
  useOverlayShell,
} from './overlayStack';

export type DrawerSize = 'sm' | 'md' | 'lg';

/** 抽屉最宽占视口 92%；可调宽的抽屉也按这个比例夹住 */
export const DRAWER_MAX_VIEWPORT_RATIO = 0.92;

// 宽 360 / 480 / 680；lg 是任务详情抽屉的默认宽度。窄屏占满，宽屏最多占视口 92%
const DRAWER_WIDTH: Record<DrawerSize, string> = {
  sm: 'sm:w-[22.5rem] sm:max-w-[92vw]',
  md: 'sm:w-[30rem] sm:max-w-[92vw]',
  lg: 'sm:w-[42.5rem] sm:max-w-[92vw]',
};
// 可调宽的抽屉：宽度来自 useResizableWidth，写在 --drawer-width 上，窄屏照样占满
const RESIZABLE_DRAWER_WIDTH = 'sm:w-[var(--drawer-width)] sm:max-w-[92vw]';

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
  /**
   * 工作台的伴随面板（变更、文件）：宽屏停靠在工作台旁边，窄屏才用抽屉盖上去。
   * 它不挡全局入口（快捷键、托盘跳转、新建），两种形态表现一致，所以开着时 Ctrl+Shift+D / E 照常切换、关闭它。
   * 其余非模态抽屉（任务详情这类检视抽屉）开着时挡住全局入口，见 App 的 isGlobalEntryBlocked。
   */
  companion?: boolean;
  side?: 'right' | 'left';
  /** Width of the default panel; ignored when `panelClassName` or `resize` is given. Default: `md`. */
  size?: DrawerSize;
  /**
   * 可拖拽调宽：传 useResizableWidth 的结果（edge 与 side 相对，右侧抽屉传 'left'），
   * 把手贴在面板内侧那条边上，宽度由面板的使用方持有、存在 localStorage。右侧抽屉都要传（见规范「抽屉」）。
   */
  resize?: ResizableWidth;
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
  companion = false,
  side = 'right',
  size = 'md',
  resize,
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

  // 进出场（docs/design-system.md「抽屉」）：打开时遮罩淡入、面板从侧边 16px 处滑入；
  // 关闭时真抽屉立即卸载（焦点回送、全局快捷键、读屏都按已关闭处理），由挂回原处的克隆淡出滑走。
  // 抽屉放在看板这类 @container 里时，fixed 定位相对那个容器，所以克隆挂回原来的父元素。
  useLayoutEffect(() => {
    if (!open) return;
    const node = containerRef.current;
    const parent = node?.parentElement;
    if (!node || !parent) return;
    const offset = side === 'left' ? -DRAWER_MOTION.offsetPx : DRAWER_MOTION.offsetPx;
    if (canAnimate(node)) {
      play(node, [{ opacity: 0 }, { opacity: 1 }], { duration: DRAWER_MOTION.scrimInMs, easing: MOTION_EASE });
      const panel = node.querySelector(':scope > aside');
      if (panel) {
        play(panel, [{ opacity: 0, transform: `translateX(${offset}px)` }, { opacity: 1, transform: 'none' }], {
          duration: DRAWER_MOTION.panelInMs,
          easing: MOTION_EASE,
        });
      }
    }
    return () => {
      if (!parent.isConnected || !canAnimate(parent)) return;
      const ghost = makeGhost(node);
      parent.appendChild(ghost);
      copyScroll(node, ghost);
      const options = { duration: DRAWER_MOTION.outMs, easing: MOTION_EASE, fill: 'forwards' as const };
      const fade = play(ghost, [{ opacity: 1 }, { opacity: 0 }], options);
      const panel = ghost.querySelector(':scope > aside');
      if (panel) play(panel, [{ transform: 'none' }, { transform: `translateX(${offset}px)` }], options);
      const remove = () => ghost.remove();
      fade.onfinish = remove;
      fade.oncancel = remove;
    };
    // containerRef 是稳定的 ref；只在开关时播放
  }, [open, side]);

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
        data-companion={companion || undefined}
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
          data-size={panelClassName || resize ? undefined : size}
          data-resizable={!panelClassName && resize ? 'true' : undefined}
          style={!panelClassName && resize ? ({ '--drawer-width': `${resize.width}px` } as CSSProperties) : undefined}
          className={
            panelClassName ??
            // --shadow-pop 自带 1px 描边；高对比度模式去掉阴影后补系统色边线
            `@container relative flex h-full w-full min-w-0 flex-col bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-pop)] ${
              resize ? RESIZABLE_DRAWER_WIDTH : DRAWER_WIDTH[size]
            } ${
              side === 'left'
                ? 'forced-colors:border-r forced-colors:border-[CanvasText]'
                : 'forced-colors:border-l forced-colors:border-[CanvasText]'
            }`
          }
        >
          {!panelClassName && resize && (
            // 窄于 640 时抽屉占满宽度，没有可调的
            <ResizeHandle
              state={resize.handle}
              className="max-sm:hidden"
              data-testid={testId ? `${testId}-resize-handle` : 'drawer-resize-handle'}
            />
          )}
          <OverlayShellContext.Provider value={shellContext}>{children}</OverlayShellContext.Provider>
        </aside>
      </div>
      {overlayChildren}
    </>
  );
}

export interface DrawerHeaderProps {
  /** 标题，可以换行。 */
  children: ReactNode;
  /** 标题只给读屏（正文里另有可见的标题时用）；这时 meta 行与右侧操作区垂直居中。 */
  hideTitle?: boolean;
  /** 标题下的一行元信息：编号、状态徽标这类，12/16 --text-muted，放不下时换行。 */
  meta?: ReactNode;
  /** 关闭键左边的操作。 */
  actions?: ReactNode;
  /** 关闭键的节点，比如把它当作 initialFocusRef。 */
  closeRef?: Ref<HTMLButtonElement>;
  closeTestId?: string;
  /** 按下关闭键时（早于失焦）调用，比如让输入框的失焦保存先别提交。 */
  onClosePointerDown?: (event: ReactPointerEvent<HTMLButtonElement>) => void;
}

/**
 * 抽屉头部：最矮 48、左右 20、下分隔线，标题 h2 14/20 字重 600、可以换行，meta 在标题下面；
 * 右侧可放操作，最后是关闭键（与弹窗相同），操作和关闭键对齐第一行。
 * 标题 id 由 DrawerShell 提供，抽屉的 aria-labelledby 默认指向它。
 */
export function DrawerHeader({ children, hideTitle = false, meta, actions, closeRef, closeTestId, onClosePointerDown }: DrawerHeaderProps) {
  const { t } = useI18n();
  const { titleId, requestClose, closeDisabled } = useOverlayShell();
  const hasMeta = meta !== undefined && meta !== null && meta !== false && meta !== '';
  return (
    // 单行时上下 10 加 28 的关闭键正好 48；标题换行或有 meta 时随内容长高。
    // 标题区上下再留 4，第一行（20）与关闭键（28）居中对齐；操作区同高 28，里面的按钮居中
    <header
      data-drawer-header=""
      className="flex min-h-12 shrink-0 items-start gap-2 border-b border-[var(--border-subtle)] px-5 py-2.5"
    >
      <div className={`flex min-w-0 flex-1 flex-col gap-0.5 ${hideTitle ? 'min-h-7 justify-center' : 'py-1'}`}>
        <h2
          id={titleId}
          className={`text-14 font-semibold [overflow-wrap:anywhere] text-[var(--text-primary)]${hideTitle ? ' sr-only' : ''}`}
        >
          {children}
        </h2>
        {hasMeta && (
          <div data-drawer-meta="" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-12 text-[var(--text-muted)]">
            {meta}
          </div>
        )}
      </div>
      {actions && <div className="flex h-7 shrink-0 items-center gap-2">{actions}</div>}
      <Button
        ref={closeRef}
        variant="secondary"
        size="md"
        iconOnly
        aria-label={t('common.close')}
        data-testid={closeTestId}
        disabled={closeDisabled}
        onPointerDown={onClosePointerDown}
        onClick={requestClose}
      >
        <CloseIcon aria-hidden="true" />
      </Button>
    </header>
  );
}
