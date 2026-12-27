import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Archive, ArchiveRestore, ArrowRightLeft, Check, Copy, MoreHorizontal, Trash2 } from 'lucide-react';
import { isExternalPrTask, orderId, type Task } from '@24hours/shared';
import { useI18n } from '../../i18n';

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

const ITEM_CLASS = 'flex min-h-7 w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent-fg)] forced-colors:focus-visible:outline-[Highlight] [@media(pointer:coarse)]:min-h-11';

function positionMenu(anchor: HTMLButtonElement, menu: HTMLDivElement): boolean {
  const rect = anchor.getBoundingClientRect();
  const viewport = window.visualViewport;
  const viewLeft = viewport?.offsetLeft ?? 0;
  const viewTop = viewport?.offsetTop ?? 0;
  const viewWidth = viewport?.width || window.innerWidth;
  const viewRight = viewLeft + viewWidth;
  const viewBottom = viewTop + (viewport?.height || window.innerHeight);
  if (rect.bottom < viewTop || rect.top > viewBottom || rect.right < viewLeft || rect.left > viewRight) {
    return false;
  }

  const gap = 4;
  const margin = 8;
  const below = viewBottom - rect.bottom - gap - margin;
  const above = rect.top - viewTop - gap - margin;
  menu.style.maxWidth = `${Math.max(0, viewWidth - margin * 2)}px`;
  const width = menu.offsetWidth;
  const openAbove = menu.scrollHeight + 2 > below && above > below;
  menu.style.left = `${Math.max(viewLeft + margin, Math.min(rect.right - width, viewRight - width - margin))}px`;
  menu.style.maxHeight = `${Math.max(0, openAbove ? above : below)}px`;
  menu.style.top = openAbove ? 'auto' : `${rect.bottom + gap}px`;
  menu.style.bottom = openAbove ? `${window.innerHeight - rect.top + gap}px` : 'auto';
  return true;
}

export function TaskActionsMenu({
  task, canTransfer, onAction, location = 'card', copiedId, onCopyId,
}: TaskActionsMenuProps) {
  const { t } = useI18n();
  const [openAt, setOpenAt] = useState<'first' | 'last' | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const drawer = location === 'drawer';
  const label = drawer
    ? t('board.drawer.moreActionsAria')
    : t('board.card.actionsAria', { title: task.title });

  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!openAt || !trigger || !menu) return;
    if (!positionMenu(trigger, menu)) {
      setOpenAt(null);
      return;
    }

    const items = menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    items[openAt === 'first' ? 0 : items.length - 1]?.focus({ preventScroll: true });

    const reposition = (event: Event) => {
      if (event.target instanceof Node && menu.contains(event.target)) return;
      if (!positionMenu(trigger, menu)) setOpenAt(null);
    };
    const dismissOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && !trigger.contains(target) && !menu.contains(target)) {
        setOpenAt(null);
      }
    };
    const visibility = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver(
      ([entry]) => { if (entry && !entry.isIntersecting) setOpenAt(null); },
    );
    visibility?.observe(trigger);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    window.visualViewport?.addEventListener('resize', reposition);
    window.visualViewport?.addEventListener('scroll', reposition);
    document.addEventListener('pointerdown', dismissOutside, true);
    document.addEventListener('focusin', dismissOutside);
    return () => {
      visibility?.disconnect();
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
      window.visualViewport?.removeEventListener('resize', reposition);
      window.visualViewport?.removeEventListener('scroll', reposition);
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside);
    };
  }, [openAt, canTransfer]);

  const closeMenu = () => {
    setOpenAt(null);
    triggerRef.current?.focus({ preventScroll: true });
  };
  const choose = (action: Parameters<TaskActions['onAction']>[0]) => {
    closeMenu();
    if (triggerRef.current) onAction(action, task, triggerRef.current);
  };

  const handleMenuKey = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') event.preventDefault();
      closeMenu();
      return;
    }

    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    switch (event.key) {
      case 'ArrowDown': next = (index + 1) % items.length; break;
      case 'ArrowUp': next = (index - 1 + items.length) % items.length; break;
      case 'Home': next = 0; break;
      case 'End': next = items.length - 1; break;
      default: return;
    }
    event.preventDefault();
    items[next]?.focus();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid={drawer ? 'drawer-overflow-menu' : `task-card-menu-${task.id}`}
        aria-haspopup="menu"
        aria-controls={openAt ? menuId : undefined}
        aria-expanded={openAt !== null}
        aria-label={label}
        title={t('board.drawer.moreActions')}
        onClick={(event) => {
          event.stopPropagation();
          if (openAt) closeMenu();
          else setOpenAt('first');
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !openAt) return;
          event.stopPropagation();
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setOpenAt(event.key === 'ArrowDown' ? 'first' : 'last');
          } else if (event.key === 'Escape') {
            event.preventDefault();
            closeMenu();
          }
        }}
        onKeyUp={(event) => event.stopPropagation()}
        className={`inline-flex ${
          drawer
            ? 'size-7 transition-colors pointer-coarse:size-11'
            : 'absolute right-0 top-1/2 size-6 -translate-y-1/2 opacity-0 transition-[opacity,background-color,color] duration-150 motion-reduce:transition-none group-hover:opacity-100 group-focus-within:opacity-100 aria-expanded:opacity-100 pointer-coarse:static pointer-coarse:size-11 pointer-coarse:translate-y-0 pointer-coarse:opacity-100'
        } shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] aria-expanded:bg-[var(--bg-hover)] aria-expanded:text-[var(--text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent-fg)] forced-colors:focus-visible:outline-[Highlight]`}
      >
        <MoreHorizontal aria-hidden="true" className="size-4" />
      </button>
      {openAt && createPortal(
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={label}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={handleMenuKey}
          onKeyUp={(event) => event.stopPropagation()}
          className="fixed z-[var(--z-overlay)] w-48 overflow-y-auto overscroll-contain rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-1 text-[var(--text-secondary)] shadow-xl forced-colors:border-[CanvasText]"
        >
          {canTransfer && !orderId(task) && !isExternalPrTask(task) && (
            <button type="button" role="menuitem" tabIndex={-1} data-testid="task-transfer-button" className={ITEM_CLASS} onClick={() => choose('transfer')}>
              <ArrowRightLeft aria-hidden="true" className="size-3.5 shrink-0" />
              {t('board.transferTask.action')}
            </button>
          )}
          <button type="button" role="menuitem" tabIndex={-1} data-testid="task-archive-button" className={ITEM_CLASS} onClick={() => choose('archive')}>
            {task.archived ? (
              <ArchiveRestore aria-hidden="true" className="size-3.5 shrink-0" />
            ) : (
              <Archive aria-hidden="true" className="size-3.5 shrink-0" />
            )}
            {t(task.archived ? 'board.drawer.restoreTask' : 'board.drawer.archiveTask')}
          </button>
          {onCopyId && (
            <button type="button" role="menuitem" tabIndex={-1} className={ITEM_CLASS} onClick={() => { closeMenu(); onCopyId(); }}>
              {copiedId ? (
                <Check aria-hidden="true" className="size-3.5 shrink-0 text-emerald-500" />
              ) : (
                <Copy aria-hidden="true" className="size-3.5 shrink-0" />
              )}
              {t(copiedId ? 'board.drawer.copiedId' : 'board.drawer.copyTaskId')}
            </button>
          )}
          <div role="separator" className="my-1 border-t border-[var(--border-subtle)]" />
          <button type="button" role="menuitem" tabIndex={-1} data-testid="task-delete-button" className={`${ITEM_CLASS} font-medium text-rose-700 dark:text-rose-300`} onClick={() => choose('delete')}>
            <Trash2 aria-hidden="true" className="size-3.5 shrink-0" />
            {t('board.drawer.deleteTask')}
          </button>
        </div>,
        document.body,
      )}
    </>
  );
}
