import { createContext, useContext, useId, useLayoutEffect, useState, type ReactNode, type Ref } from 'react';
import { CloseIcon } from './icons';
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

/** DialogHeader 把副标题的 id 报给 Dialog，Dialog 写到弹窗的 aria-describedby 上。 */
const DialogDescriptionContext = createContext<((id: string | undefined) => void) | null>(null);

export function Dialog({ size = 'md', role = 'dialog', ariaDescribedBy, children, ...rest }: DialogProps) {
  const [descriptionId, setDescriptionId] = useState<string | undefined>();
  const describedBy = [ariaDescribedBy, descriptionId].filter(Boolean).join(' ');
  return (
    <ModalShell
      {...rest}
      role={role}
      bare
      ariaDescribedBy={describedBy || undefined}
      // 确认弹窗（alertdialog）在 --z-confirm，能盖住普通弹窗和菜单
      backdropClassName={modalBackdropClass(role === 'alertdialog' ? 'confirm' : 'overlay')}
    >
      <DialogDescriptionContext.Provider value={setDescriptionId}>
        <div data-dialog-panel="" data-size={size} className={modalPanelClass(size)}>
          {children}
        </div>
      </DialogDescriptionContext.Provider>
    </ModalShell>
  );
}

export interface DialogHeaderProps {
  children: ReactNode;
  /** 标题前的图标，比如危险操作的警示图标。 */
  icon?: ReactNode;
  /** 标题下的副标题，12/16 --text-muted；经 aria-describedby 关联到弹窗，打开时和标题一起读出。 */
  description?: ReactNode;
  showClose?: boolean;
  /** 关闭键的节点，比如把它当作 initialFocusRef。 */
  closeRef?: Ref<HTMLButtonElement>;
  closeTestId?: string;
}

/**
 * 头部：标题 h2 14/20 字重 600，左右 20、上下 14；右上角关闭键 Button secondary md，读屏名称 common.close。
 * 关闭键和 Esc 走同一条路，受 closeDisabled、onBeforeClose 约束；确认弹窗不放关闭键（showClose={false}）。
 * 有副标题时图标和关闭键对齐标题行。
 */
export function DialogHeader({ children, icon, description, showClose = true, closeRef, closeTestId }: DialogHeaderProps) {
  const { t } = useI18n();
  const { titleId, requestClose, closeDisabled } = useOverlayShell();
  const registerDescription = useContext(DialogDescriptionContext);
  const descriptionId = useId();
  const hasDescription = description !== undefined && description !== null && description !== false && description !== '';
  useLayoutEffect(() => {
    if (!registerDescription || !hasDescription) return;
    registerDescription(descriptionId);
    return () => registerDescription(undefined);
  }, [registerDescription, hasDescription, descriptionId]);

  const titleClass = 'min-w-0 text-14 font-semibold [overflow-wrap:anywhere] text-[var(--text-primary)]';
  return (
    <div data-dialog-header="" className={`flex shrink-0 gap-2.5 px-5 py-3.5 ${hasDescription ? 'items-start' : 'items-center'}`}>
      {hasDescription ? (
        <>
          {/* 图标和关闭键放进与标题行同高（20）的格子里居中，对齐标题行 */}
          {icon && <span className="flex h-5 shrink-0 items-center">{icon}</span>}
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <h2 id={titleId} className={titleClass}>
              {children}
            </h2>
            <p id={descriptionId} className="text-12 [overflow-wrap:anywhere] text-[var(--text-muted)]">
              {description}
            </p>
          </div>
        </>
      ) : (
        <>
          {icon}
          <h2 id={titleId} className={`${titleClass} flex-1`}>
            {children}
          </h2>
        </>
      )}
      {showClose && (
        <Button
          ref={closeRef}
          variant="secondary"
          size="md"
          iconOnly
          aria-label={t('common.close')}
          data-testid={closeTestId}
          disabled={closeDisabled}
          onClick={requestClose}
          // 有副标题时关闭键（28）上下各收 4，对齐标题行（20）
          className={hasDescription ? '-my-1' : undefined}
        >
          <CloseIcon aria-hidden="true" />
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
 * hint 放在左侧，放和这次提交有关的选项或状态（「连接后立即使用」、上传中）；
 * 不放「Esc 关闭」，右上角关闭键和「取消」已经能关。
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
