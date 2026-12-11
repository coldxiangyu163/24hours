import { useRef, type KeyboardEvent, type SyntheticEvent } from 'react';
import {
  ArchiveIcon,
  CheckIcon,
  CopyIcon,
  DeleteIcon,
  MoreIcon,
  TransferIcon,
  UnarchiveIcon,
} from '../ui/icons';
import { isExternalPrTask, type Task } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Menu, MenuItem, MenuSeparator } from '../ui/menu';
import { mergeRefs } from '../ui/refs';
import { Tooltip } from '../ui/tooltip';

export interface TaskActions {
  canTransfer: boolean;
  onAction: (action: 'transfer' | 'archive' | 'delete', task: Task, trigger: HTMLButtonElement) => void;
}

interface TaskActionsMenuProps extends TaskActions {
  task: Task;
  location?: 'card' | 'drawer';
  copiedId?: boolean;
  onCopyId?: () => void;
}

const stop = (event: SyntheticEvent) => event.stopPropagation();

// 菜单挂在 body 上，但 React 事件仍沿组件树冒泡：在这里截住点击和按键，免得点菜单项时卡片跟着打开抽屉，
// 或按键落到页面的全局快捷键上。菜单关着时触发键上的 Esc 放行，交给外层抽屉关闭。
const stopKey = (event: KeyboardEvent<HTMLElement>) => {
  if (event.key === 'Escape' && !event.defaultPrevented) return;
  event.stopPropagation();
};

export function TaskActionsMenu({
  task, canTransfer, onAction, location = 'card', copiedId, onCopyId,
}: TaskActionsMenuProps) {
  const { t } = useI18n();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const drawer = location === 'drawer';
  const label = drawer
    ? t('board.drawer.moreActionsAria')
    : t('board.card.actionsAria', { title: task.title });

  // 菜单选中一项时已经关上并把焦点还给触发键；回焦处交给后续弹窗
  const choose = (action: Parameters<TaskActions['onAction']>[0]) => () => {
    if (triggerRef.current) onAction(action, task, triggerRef.current);
  };

  return (
    <span className="contents" onClick={stop} onKeyDown={stopKey} onKeyUp={stop}>
      <Menu
        align="end"
        aria-label={label}
        trigger={({ ref, ...props }) => (
          <Tooltip content={label}>
            <Button
              {...props}
              ref={mergeRefs(ref, triggerRef)}
              variant="secondary"
              size={drawer ? 'md' : 'sm'}
              iconOnly
              data-testid={drawer ? 'drawer-overflow-menu' : `task-card-menu-${task.id}`}
              aria-label={label}
              // 卡片上平时隐藏，悬停、聚焦或菜单展开时显示；触屏常显并回到文档流
              className={
                drawer
                  ? undefined
                  : 'absolute right-0 top-1/2 -translate-y-1/2 opacity-0 transition-[opacity,background-color,color] group-hover:opacity-100 group-focus-within:opacity-100 aria-expanded:opacity-100 pointer-coarse:static pointer-coarse:translate-y-0 pointer-coarse:opacity-100'
              }
            >
              <MoreIcon aria-hidden="true" />
            </Button>
          </Tooltip>
        )}
      >
        {canTransfer && !isExternalPrTask(task) && (
          <MenuItem icon={<TransferIcon />} onSelect={choose('transfer')}>
            {t('board.transferTask.action')}
          </MenuItem>
        )}
        <MenuItem icon={task.archived ? <UnarchiveIcon /> : <ArchiveIcon />} onSelect={choose('archive')}>
          {t(task.archived ? 'board.drawer.restoreTask' : 'board.drawer.archiveTask')}
        </MenuItem>
        {onCopyId && (
          <MenuItem
            icon={copiedId ? <CheckIcon className="text-[var(--ok-fg)]" /> : <CopyIcon />}
            onSelect={onCopyId}
          >
            {t(copiedId ? 'board.drawer.copiedId' : 'board.drawer.copyTaskId')}
          </MenuItem>
        )}
        <MenuSeparator />
        <MenuItem tone="danger" icon={<DeleteIcon />} onSelect={choose('delete')}>
          {t('board.drawer.deleteTask')}
        </MenuItem>
      </Menu>
    </span>
  );
}
