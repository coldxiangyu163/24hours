import { useEffect, useState, type ReactNode } from 'react';
import {
  AlertIcon,
  CloseIcon,
  InfoIcon,
  SuccessIcon,
  WarningIcon,
} from '../ui/icons';
import { useI18n } from '../../i18n';
import { useAppStore, type ToastItem } from '../../store/appStore';
import { Button } from '../ui/button';

// 规则见 docs/design-system.md「Toast」：右上（D22），宽 320、圆角 8、--shadow-pop，层级 --z-toast。
// 两个读屏播报区常驻（没有提示时也渲染），后插入的内容才会被播报：错误进 alert 区、常驻到手动关闭，
// 其余进 status 区、4 秒后消失。计时在 store 里，指针或焦点停在任意一条上时全部暂停，
// 免得别的提示消失、列表上移，把指针下的那条挪走。

type ToastTone = ToastItem['tone'];

const ICON: Record<ToastTone, ReactNode> = {
  info: <InfoIcon />,
  success: <SuccessIcon />,
  warning: <WarningIcon />,
  error: <AlertIcon />,
};

const ICON_TONE: Record<ToastTone, string> = {
  info: 'text-[var(--text-muted)]',
  success: 'text-[var(--ok-fg)]',
  warning: 'text-[var(--warn-fg)]',
  error: 'text-[var(--danger-fg)]',
};

export function ToastContainer() {
  const { t } = useI18n();
  const toasts = useAppStore((s) => s.toasts);
  const dismissToast = useAppStore((s) => s.dismissToast);
  const pauseToasts = useAppStore((s) => s.pauseToasts);
  const resumeToasts = useAppStore((s) => s.resumeToasts);
  const selectedTaskId = useAppStore((s) => s.selectedTaskId);
  // 记的是哪一条被悬停或聚焦：那条被关掉后自然不再暂停，不会因为收不到 pointerleave 而一直停着
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const paused = toasts.some((toast) => toast.id === hoveredId || toast.id === focusedId);

  useEffect(() => {
    if (!paused) return;
    pauseToasts();
    return resumeToasts;
  }, [paused, pauseToasts, resumeToasts]);

  // Keep the toast fully on-screen when the scaled drawer consumes most of the viewport.
  const positionClass = selectedTaskId
    ? 'top-13 left-4 lg:left-auto lg:right-[min(37rem,calc(100vw-21rem))]'
    : 'top-13 right-4';

  const renderToast = (toast: ToastItem) => (
    <div
      key={toast.id}
      data-toast=""
      data-tone={toast.tone}
      onPointerEnter={() => setHoveredId(toast.id)}
      onPointerLeave={() => setHoveredId((current) => (current === toast.id ? null : current))}
      onFocus={() => setFocusedId(toast.id)}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setFocusedId((current) => (current === toast.id ? null : current));
      }}
      className="pointer-events-auto flex items-start gap-2 rounded-lg bg-[var(--bg-surface)] px-3 py-3 shadow-[var(--shadow-pop)] forced-colors:border forced-colors:border-[CanvasText]"
    >
      {/* 16 的图标对齐 20 行高的标题 */}
      <span aria-hidden="true" className={`mt-0.5 flex shrink-0 [&_svg]:size-4 ${ICON_TONE[toast.tone]}`}>
        {ICON[toast.tone]}
      </span>
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <p className="text-13 font-medium text-[var(--text-primary)]">{toast.title}</p>
        {toast.description && (
          <p className="mt-0.5 line-clamp-2 text-12 text-[var(--text-secondary)]">{toast.description}</p>
        )}
        {toast.action && (
          <Button
            variant="secondary"
            size="sm"
            className="mt-2"
            onClick={() => {
              dismissToast(toast.id);
              toast.action?.onClick();
            }}
          >
            {toast.action.label}
          </Button>
        )}
      </div>
      <Button variant="secondary" size="sm" iconOnly onClick={() => dismissToast(toast.id)} aria-label={t('toast.dismissAria')}>
        <CloseIcon />
      </Button>
    </div>
  );

  // aria-atomic=false：新来一条只播报这一条，不把区里已有的重读一遍
  return (
    <div
      data-testid="toast-container"
      className={`pointer-events-none fixed z-[var(--z-toast)] flex w-80 max-w-[calc(100vw-2rem)] flex-col transition-[right,left] duration-150 ease-[var(--ease)] ${positionClass}`}
    >
      <div role="alert" aria-atomic="false" data-toast-region="alert" className="flex flex-col gap-2 not-empty:mb-2">
        {toasts.filter((toast) => toast.tone === 'error').map(renderToast)}
      </div>
      <div role="status" aria-atomic="false" data-toast-region="status" className="flex flex-col gap-2">
        {toasts.filter((toast) => toast.tone !== 'error').map(renderToast)}
      </div>
    </div>
  );
}
