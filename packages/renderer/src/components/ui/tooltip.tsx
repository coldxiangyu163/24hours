import {
  Children,
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { popupPortalTarget } from './popup-layer';

// 提示的唯一来源（D21 自建），规则见 docs/design-system.md「提示（Tooltip）」。
// 悬停 500ms 出现，键盘聚焦立即出现，Esc 关闭；同一时间只显示一个；触屏不弹出。
// 提示只做补充说明，用 aria-describedby 关联；关键信息和图标按钮的名称不能只放在提示里。

export const TOOLTIP_DELAY_MS = 500;
// 指针从触发元素移到提示上要经过一道缝，留一点时间，提示才能被悬停（WCAG 1.4.13）
const HIDE_GRACE_MS = 100;

type TooltipSide = 'top' | 'bottom';

interface TooltipTriggerProps {
  'aria-describedby'?: string;
  onPointerEnter?: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerLeave?: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerDown?: (event: ReactPointerEvent<HTMLElement>) => void;
  onFocus?: (event: ReactFocusEvent<HTMLElement>) => void;
  onBlur?: (event: ReactFocusEvent<HTMLElement>) => void;
}

export interface TooltipProps {
  content: ReactNode;
  /** 只接受一个元素，它要能接住指针与焦点事件（按钮、链接这类）。 */
  children: ReactElement<TooltipTriggerProps>;
  /** 默认在上方，放不下时翻到下方。 */
  side?: TooltipSide;
}

/** 当前显示着的那个提示的隐藏函数：新的提示出现前先把它收起。 */
let hideActiveTooltip: (() => void) | null = null;

/** 键盘带来的焦点才弹提示；点击带来的焦点不弹。 */
function isKeyboardFocus(el: HTMLElement): boolean {
  try {
    return el.matches(':focus-visible');
  } catch {
    return true;
  }
}

export function Tooltip({ content, children, side = 'top' }: TooltipProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const [placedSide, setPlacedSide] = useState<TooltipSide>(side);
  const anchorRef = useRef<HTMLElement | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const showTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const clearTimers = () => {
    clearTimeout(showTimer.current);
    clearTimeout(hideTimer.current);
  };

  const hide = useCallback(() => {
    clearTimers();
    setOpen(false);
    if (hideActiveTooltip === hide) hideActiveTooltip = null;
  }, []);

  const show = useCallback(
    (anchor: HTMLElement) => {
      clearTimers();
      if (hideActiveTooltip && hideActiveTooltip !== hide) hideActiveTooltip();
      hideActiveTooltip = hide;
      anchorRef.current = anchor;
      // 和菜单一样挂进触发键所在的阻塞弹窗，原生 <dialog> 的顶层里才看得见
      setContainer(popupPortalTarget(anchor));
      setOpen(true);
    },
    [hide],
  );

  const scheduleHide = () => {
    clearTimeout(showTimer.current);
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(hide, HIDE_GRACE_MS);
  };

  useEffect(() => hide, [hide]);

  // Esc 只收起提示：在捕获阶段拦下，弹窗和菜单这一下不关
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isImeComposingEvent(event)) return;
      event.preventDefault();
      hide();
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
    };
  }, [open, hide]);

  // 默认放在触发元素上方居中，上方放不下翻到下方；左右不出视口
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const tip = tipRef.current;
    if (!open || !anchor || !tip) return;
    const margin = 8;
    const gap = 6;
    const rect = anchor.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    const fitsAbove = rect.top - gap - tipRect.height >= margin;
    const fitsBelow = rect.bottom + gap + tipRect.height <= window.innerHeight - margin;
    const resolved: TooltipSide = side === 'top' ? (fitsAbove || !fitsBelow ? 'top' : 'bottom') : fitsBelow || !fitsAbove ? 'bottom' : 'top';
    const top = resolved === 'top' ? rect.top - gap - tipRect.height : rect.bottom + gap;
    const left = Math.max(
      margin,
      Math.min(rect.left + rect.width / 2 - tipRect.width / 2, window.innerWidth - margin - tipRect.width),
    );
    tip.style.top = `${top}px`;
    tip.style.left = `${left}px`;
    setPlacedSide(resolved);
  }, [open, side]);

  const child = Children.only(children);
  const props = child.props;
  const trigger = cloneElement(child, {
    'aria-describedby': [props['aria-describedby'], id].filter(Boolean).join(' '),
    onPointerEnter: (event: ReactPointerEvent<HTMLElement>) => {
      props.onPointerEnter?.(event);
      if (event.pointerType === 'touch') return;
      clearTimeout(hideTimer.current);
      if (open) return;
      const anchor = event.currentTarget;
      clearTimeout(showTimer.current);
      showTimer.current = setTimeout(() => show(anchor), TOOLTIP_DELAY_MS);
    },
    onPointerLeave: (event: ReactPointerEvent<HTMLElement>) => {
      props.onPointerLeave?.(event);
      // 键盘焦点还在触发元素上时，提示跟着焦点留下
      const anchor = event.currentTarget;
      if (document.activeElement === anchor && isKeyboardFocus(anchor)) {
        clearTimeout(showTimer.current);
        return;
      }
      scheduleHide();
    },
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
      props.onPointerDown?.(event);
      hide();
    },
    onFocus: (event: ReactFocusEvent<HTMLElement>) => {
      props.onFocus?.(event);
      if (isKeyboardFocus(event.currentTarget)) show(event.currentTarget);
    },
    onBlur: (event: ReactFocusEvent<HTMLElement>) => {
      props.onBlur?.(event);
      hide();
    },
  });

  // 提示节点常驻（关上时 hidden），aria-describedby 随时都指得到它
  const portalTarget = container ?? (typeof document === 'undefined' ? null : document.body);
  return (
    <>
      {trigger}
      {portalTarget &&
        createPortal(
          <div
            ref={tipRef}
            id={id}
            role="tooltip"
            hidden={!open}
            data-tooltip=""
            data-state={open ? 'open' : 'closed'}
            data-side={placedSide}
            onPointerEnter={() => clearTimeout(hideTimer.current)}
            onPointerLeave={scheduleHide}
            className="fixed z-[var(--z-tooltip)] max-w-60 rounded-md bg-[var(--text-primary)] px-2 py-1 text-12 [overflow-wrap:anywhere] text-[var(--bg-app)] forced-colors:border forced-colors:border-[CanvasText]"
          >
            {content}
          </div>,
          portalTarget,
        )}
    </>
  );
}
