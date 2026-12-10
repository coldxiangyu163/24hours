import type { ReactNode } from 'react';
import { X } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  ModalShell,
  modalBackdropClass,
  modalPanelClass,
  type ModalShellProps,
  type ModalSize,
} from '../common/ModalShell';
import { useOverlayShell } from '../common/overlayStack';
import { Button } from './button';

// 弹窗的统一结构，规则见 docs/design-system.md「弹窗」。
// 焦点进入与回送、Esc、遮罩、叠放都由 ModalShell 管；这里只定宽度档位和头部、主体、底部三段的版式。
// 页面不再传遮罩类和面板类。

export type DialogSize = ModalSize;

export type DialogProps = Omit<ModalShellProps, 'as' | 'bare' | 'backdropClassName' | 'panelClassName'> & {
  /** 宽 448 / 576 / 672，默认 md。 */
  size?: DialogSize;
};

export function Dialog({ size = 'md', role = 'dialog', children, ...rest }: DialogProps) {
  return (
    <ModalShell
      {...rest}
      role={role}
      bare
      // 确认弹窗（alertdialog）在 --z-confirm，能盖住普通弹窗和菜单
      backdropClassName={modalBackdropClass(role === 'alertdialog' ? 'confirm' : 'overlay')}
    >
      <div data-dialog-panel="" data-size={size} className={modalPanelClass(size)}>
        {children}
      </div>
    </ModalShell>
  );
}

/**
 * 头部：标题 h2 14/20 字重 600，左右 20、上下 14；右上角关闭键 Button secondary md，读屏名称 common.close。
 * 关闭键和 Esc 走同一条路，受 closeDisabled、onBeforeClose 约束；确认弹窗不放关闭键（showClose={false}）。
 */
export function DialogHeader({
  children,
  icon,
  showClose = true,
}: {
  children: ReactNode;
  /** 标题前的图标，比如危险操作的警示图标。 */
  icon?: ReactNode;
  showClose?: boolean;
}) {
  const { t } = useI18n();
  const { titleId, requestClose, closeDisabled } = useOverlayShell();
  return (
    <div data-dialog-header="" className="flex shrink-0 items-center gap-2.5 px-5 py-3.5">
      {icon}
      <h2 id={titleId} className="min-w-0 flex-1 text-14 font-semibold [overflow-wrap:anywhere] text-[var(--text-primary)]">
        {children}
      </h2>
      {showClose && (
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
      )}
    </div>
  );
}

/** 主体：左右 20、上下 16；内容超出最高高度时在框内滚动，头部和底部不动。 */
export function DialogBody({ children }: { children: ReactNode }) {
  return (
    <div
      data-dialog-body=""
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4 text-13 text-[var(--text-secondary)]"
    >
      {children}
    </div>
  );
}

/**
 * 底部：上分隔线，左右 20、上下 12；按钮用 lg，取消在前、强调操作在后。
 * hint 放在左侧，比如「Esc 关闭」。
 */
export function DialogFooter({ children, hint }: { children: ReactNode; hint?: ReactNode }) {
  return (
    <div
      data-dialog-footer=""
      className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-[var(--border-subtle)] px-5 py-3"
    >
      {hint && <span className="mr-auto text-12 text-[var(--text-muted)]">{hint}</span>}
      {children}
    </div>
  );
}
