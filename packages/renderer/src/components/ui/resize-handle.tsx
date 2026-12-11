import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useI18n } from '../../i18n';

// 侧边面板拖拽调宽的唯一来源，规则见 docs/design-system.md「抽屉」。
// 面板自己持有 useResizableWidth 的结果：宽度写在面板上，把手用 ResizeHandle 放在面板内侧那条边上。

/** 面板最窄 360：抽屉 sm 档 */
export const MIN_PANEL_WIDTH = 360;
const KEYBOARD_STEP_PX = 24;
const FALLBACK_VIEWPORT = 1440;

export interface PanelWidthLimits {
  defaultWidth: number;
  /** 最宽占视口的比例：盖在页面上的抽屉 0.92，停靠在工作台旁的面板更小 */
  maxViewportRatio: number;
  minWidth?: number;
}

function readViewportWidth(): number {
  if (typeof window === 'undefined') return FALLBACK_VIEWPORT;
  return Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : FALLBACK_VIEWPORT;
}

export function maxPanelWidth(viewportWidth: number, { maxViewportRatio, minWidth = MIN_PANEL_WIDTH }: PanelWidthLimits): number {
  const viewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : FALLBACK_VIEWPORT;
  return Math.max(minWidth, Math.floor(viewport * maxViewportRatio));
}

export function clampPanelWidth(width: number, viewportWidth: number, limits: PanelWidthLimits): number {
  const max = maxPanelWidth(viewportWidth, limits);
  if (!Number.isFinite(width)) return Math.min(limits.defaultWidth, max);
  return Math.min(max, Math.max(limits.minWidth ?? MIN_PANEL_WIDTH, Math.round(width)));
}

/** 存下的宽度偏好（用户拖出来的值），没有或读不到时返回 null */
function readPanelWidth(storageKey: string): number | null {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(storageKey) : null;
    const parsed = raw === null ? Number.NaN : Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/** 读存下的宽度，按当前视口夹住；没有就用默认宽度 */
export function loadPanelWidth(storageKey: string, viewportWidth: number, limits: PanelWidthLimits): number {
  return clampPanelWidth(readPanelWidth(storageKey) ?? limits.defaultWidth, viewportWidth, limits);
}

export function savePanelWidth(storageKey: string, width: number, viewportWidth: number, limits: PanelWidthLimits): number {
  const clamped = clampPanelWidth(width, viewportWidth, limits);
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(storageKey, String(clamped));
  } catch {
    // 存储不可用时只在本次会话生效
  }
  return clamped;
}

export type ResizeEdge = 'left' | 'right';

export interface ResizableWidthOptions extends PanelWidthLimits {
  /** localStorage 键。同一个面板在不同形态下（停靠、抽屉）共用一个键，宽度跟着走 */
  storageKey: string;
  /** 把手在面板的哪条边：右侧面板在左边，往左拖变宽 */
  edge: ResizeEdge;
  onResizingChange?: (resizing: boolean) => void;
}

export interface ResizeHandleState {
  edge: ResizeEdge;
  min: number;
  max: number;
  value: number;
  resizing: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onDoubleClick: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}

export interface ResizableWidth {
  width: number;
  resizing: boolean;
  handle: ResizeHandleState;
}

/** 可拖拽调宽：拖动、方向键（每次 24）、Home / End 到最窄 / 最宽、双击回默认宽度；松手时存下 */
export function useResizableWidth({
  storageKey,
  edge,
  defaultWidth,
  maxViewportRatio,
  minWidth = MIN_PANEL_WIDTH,
  onResizingChange,
}: ResizableWidthOptions): ResizableWidth {
  const limits: PanelWidthLimits = { defaultWidth, maxViewportRatio, minWidth };
  const [viewportWidth, setViewportWidth] = useState(readViewportWidth);
  // 记的是偏好本身，不按打开时的视口夹：窄窗口里打开、再拉宽时能回到原来的宽度
  const [storedWidth, setStoredWidth] = useState(() => readPanelWidth(storageKey) ?? defaultWidth);
  const [resizing, setResizing] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const onResizingChangeRef = useRef(onResizingChange);
  onResizingChangeRef.current = onResizingChange;

  useEffect(() => {
    const onWindowResize = () => setViewportWidth(readViewportWidth());
    window.addEventListener('resize', onWindowResize);
    return () => {
      window.removeEventListener('resize', onWindowResize);
      cleanupRef.current?.();
    };
  }, []);

  const width = clampPanelWidth(storedWidth, viewportWidth, limits);
  const max = maxPanelWidth(viewportWidth, limits);
  // 往外拖变宽：把手在左边时指针左移变宽
  const direction = edge === 'left' ? -1 : 1;

  const commit = (target: number) =>
    setStoredWidth(savePanelWidth(storageKey, target, readViewportWidth(), limits));

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    cleanupRef.current?.();
    const startX = event.clientX;
    const startWidth = width;
    let latest = startWidth;
    setResizing(true);
    onResizingChangeRef.current?.(true);

    const onPointerMove = (move: PointerEvent) => {
      latest = clampPanelWidth(startWidth + (move.clientX - startX) * direction, readViewportWidth(), limits);
      setStoredWidth(latest);
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      cleanupRef.current = null;
      setResizing(false);
      onResizingChangeRef.current?.(false);
    };
    const finish = () => {
      cleanup();
      commit(latest);
    };
    cleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    let target: number;
    switch (event.key) {
      case 'ArrowLeft':
        target = width - KEYBOARD_STEP_PX * direction;
        break;
      case 'ArrowRight':
        target = width + KEYBOARD_STEP_PX * direction;
        break;
      case 'Home':
        target = minWidth;
        break;
      case 'End':
        target = max;
        break;
      default:
        return;
    }
    event.preventDefault();
    commit(target);
  };

  return {
    width,
    resizing,
    handle: {
      edge,
      min: minWidth,
      max,
      value: width,
      resizing,
      onPointerDown,
      onDoubleClick: () => commit(defaultWidth),
      onKeyDown,
    },
  };
}

export interface ResizeHandleProps {
  state: ResizeHandleState;
  /** 读屏名称，默认「调整面板宽度」 */
  label?: string;
  className?: string;
  'data-testid'?: string;
}

/**
 * 调宽把手：贴在面板内侧那条边上，7 宽的热区里一条 2 宽的线；平时透明，悬停 --accent-fg 45%，
 * 拖动中和键盘聚焦时 --accent。父元素要是定位容器。
 */
export function ResizeHandle({ state, label, className, 'data-testid': testId }: ResizeHandleProps) {
  const { t } = useI18n();
  return (
    <div
      role="separator"
      tabIndex={0}
      data-testid={testId}
      data-resizing={state.resizing ? 'true' : 'false'}
      aria-orientation="vertical"
      aria-label={label ?? t('common.resizePanel.aria')}
      aria-valuemin={state.min}
      aria-valuemax={state.max}
      aria-valuenow={state.value}
      aria-valuetext={t('common.resizePanel.valueText', { width: state.value })}
      title={t('common.resizePanel.title')}
      onPointerDown={state.onPointerDown}
      onDoubleClick={state.onDoubleClick}
      onKeyDown={state.onKeyDown}
      className={[
        'group/resize focus-ring-inset absolute inset-y-0 z-20 flex w-[7px] cursor-col-resize select-none touch-none',
        state.edge === 'left' ? 'left-0 justify-start' : 'right-0 justify-end',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <span
        aria-hidden="true"
        className={`h-full w-0.5 transition-colors duration-150 ease-[var(--ease)] ${
          state.resizing
            ? 'bg-[var(--accent)]'
            : 'bg-transparent group-hover/resize:bg-[var(--accent-fg)]/45 group-focus-visible/resize:bg-[var(--accent)]'
        }`}
      />
    </div>
  );
}
