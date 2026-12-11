// @vitest-environment jsdom
// 浮层组件契约（docs/design-system.md「弹窗」「抽屉」「确认弹窗」「菜单」「气泡弹层」「提示」「Toast」）：
// 断言按角色、名称和 data-* 写，不绑定 Tailwind 类名。
import { act, createElement, createRef, Fragment, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DRAWER_MAX_VIEWPORT_RATIO, DrawerHeader, DrawerShell } from '../src/components/common/DrawerShell';
import { getOverlayStackDepth, hasExternalBlockingModal } from '../src/components/common/overlayStack';
import { placePopup } from '../src/components/common/placePopup';
import { ConfirmDialog } from '../src/components/layout/ConfirmDialog';
import { ToastContainer } from '../src/components/layout/ToastContainer';
import { Button } from '../src/components/ui/button';
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '../src/components/ui/dialog';
import { Menu, MenuGroup, MenuItem, MenuLabel, MenuRadioItem, MenuSeparator } from '../src/components/ui/menu';
import { Popover } from '../src/components/ui/popover';
import { useResizableWidth } from '../src/components/ui/resize-handle';
import { Tooltip, TOOLTIP_DELAY_MS } from '../src/components/ui/tooltip';
import { resetWorkspaceSync, useAppStore } from '../src/store/appStore';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.setState({ locale: 'en' });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  resetWorkspaceSync();
  useAppStore.setState(useAppStore.getInitialState(), true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(getOverlayStackDepth()).toBe(0);
});

const render = (element: ReturnType<typeof createElement>) => act(() => root.render(element));
const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const $$ = <T extends Element = HTMLElement>(selector: string) => Array.from(document.querySelectorAll<T>(selector));
const byText = (selector: string, text: string) => $$(selector).find((el) => el.textContent?.trim() === text) as HTMLElement;

function key(target: EventTarget, keyName: string, init: KeyboardEventInit = {}) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: keyName, bubbles: true, cancelable: true, ...init }));
  });
}

/** React 的 onPointerEnter/Leave 由 pointerover/pointerout 合成。 */
function pointer(target: EventTarget, type: string, pointerType = 'mouse', relatedTarget: EventTarget | null = null) {
  act(() => {
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType, relatedTarget }));
  });
}

function click(el: HTMLElement) {
  act(() => el.click());
}

describe('Dialog', () => {
  function Harness({ onBeforeClose }: { onBeforeClose?: () => boolean }) {
    const [open, setOpen] = useState(false);
    return createElement(
      Fragment,
      null,
      createElement(Button, { 'data-testid': 'trigger', onClick: () => setOpen(true) }, 'Open'),
      createElement(
        Dialog,
        { open, size: 'lg', onClose: () => setOpen(false), onBeforeClose, testId: 'dialog' },
        createElement(DialogHeader, null, 'New patrol'),
        createElement(DialogBody, null, createElement('input', { 'data-testid': 'field' })),
        createElement(DialogFooter, { hint: 'Esc to close' }, createElement(Button, { size: 'lg' }, 'Cancel')),
      ),
    );
  }

  it('names itself after the header, takes focus on open and hands it back on Escape', () => {
    render(createElement(Harness));
    const trigger = $<HTMLButtonElement>('[data-testid="trigger"]')!;
    act(() => trigger.focus());
    click(trigger);

    const dialog = $('[data-testid="dialog"]')!;
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)?.textContent).toBe('New patrol');
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)?.tagName).toBe('H2');
    expect($('[data-dialog-panel]')?.getAttribute('data-size')).toBe('lg');
    expect(dialog.contains(document.activeElement)).toBe(true);

    key(document.activeElement!, 'Escape');
    expect($('[data-testid="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('routes the header close button through onBeforeClose like Escape', () => {
    const onBeforeClose = vi.fn(() => false);
    render(createElement(Harness, { onBeforeClose }));
    click($<HTMLButtonElement>('[data-testid="trigger"]')!);
    const close = $<HTMLButtonElement>('[data-dialog-header] button[aria-label="Close"]')!;
    expect(close.dataset.variant).toBe('secondary');
    expect(close.dataset.size).toBe('md');
    click(close);
    expect(onBeforeClose).toHaveBeenCalledTimes(1);
    expect($('[data-testid="dialog"]')).not.toBeNull();
  });
});

describe('DialogHeader 与 DrawerHeader 的扩展', () => {
  it('DialogHeader 的副标题经 aria-describedby 关联到弹窗，关闭键接受 closeRef 和 closeTestId', () => {
    const closeRef = createRef<HTMLButtonElement>();
    render(
      createElement(
        Dialog,
        { open: true, onClose: () => undefined, testId: 'dialog', ariaDescribedBy: 'extra' },
        createElement(DialogHeader, { description: 'Runs every hour', closeRef, closeTestId: 'dialog-close' }, 'New patrol'),
        createElement(DialogBody, null, createElement('p', { id: 'extra' }, 'Body')),
      ),
    );
    const dialog = $('[data-testid="dialog"]')!;
    const described = dialog.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)?.textContent);
    expect(described).toEqual(['Body', 'Runs every hour']);
    expect(closeRef.current).toBe($('[data-testid="dialog-close"]'));
    expect(closeRef.current?.getAttribute('aria-label')).toBe('Close');
  });

  it('DrawerHeader 有 meta 一行，关闭键接受 closeTestId 和 onClosePointerDown；尺寸档写 data-size', () => {
    const onClosePointerDown = vi.fn();
    const onClose = vi.fn();
    render(
      createElement(
        DrawerShell,
        { open: true, onClose, size: 'sm', testId: 'drawer' },
        createElement(
          DrawerHeader,
          { meta: createElement('span', null, '#128'), closeTestId: 'drawer-close', onClosePointerDown },
          'Task title',
        ),
      ),
    );
    expect($('[data-drawer-meta]')?.textContent).toBe('#128');
    expect($('[data-testid="drawer"] aside')?.dataset.size).toBe('sm');
    const close = $<HTMLButtonElement>('[data-testid="drawer-close"]')!;
    pointer(close, 'pointerdown');
    expect(onClosePointerDown).toHaveBeenCalledTimes(1);
    click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('ConfirmDialog', () => {
  function Harness({ destructive }: { destructive?: boolean }) {
    const [open, setOpen] = useState(false);
    return createElement(
      Fragment,
      null,
      createElement(Button, { 'data-testid': 'trigger', onClick: () => setOpen(true) }, 'Delete'),
      createElement(ConfirmDialog, {
        open,
        destructive,
        title: 'Delete task?',
        description: 'This cannot be undone.',
        onConfirm: () => setOpen(false),
        onCancel: () => setOpen(false),
      }),
    );
  }

  it('is an alertdialog focused on Cancel, ignores backdrop clicks and closes on Escape', () => {
    render(createElement(Harness));
    const trigger = $<HTMLButtonElement>('[data-testid="trigger"]')!;
    act(() => trigger.focus());
    click(trigger);

    const dialog = $('[data-testid="confirm-dialog"]')!;
    expect(dialog.getAttribute('role')).toBe('alertdialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)?.tagName).toBe('H2');
    expect(document.getElementById(dialog.getAttribute('aria-describedby')!)?.textContent).toBe('This cannot be undone.');
    expect(document.activeElement).toBe($('[data-testid="confirm-dialog-cancel"]'));
    // 去掉了右上角关闭键（D20）：只剩取消和确认
    expect(dialog.querySelectorAll('button')).toHaveLength(2);
    // 确认弹窗也算阻塞弹窗，页面的快捷键守卫要能看到它
    expect(hasExternalBlockingModal(null)).toBe(true);

    act(() => {
      dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    expect($('[data-testid="confirm-dialog"]')).not.toBeNull();

    key(document.activeElement!, 'Escape');
    expect($('[data-testid="confirm-dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('defaults to the non-destructive tinted confirm and uses danger only when destructive', () => {
    render(createElement(Harness));
    click($<HTMLButtonElement>('[data-testid="trigger"]')!);
    expect($('[data-testid="confirm-dialog-confirm"]')?.dataset.variant).toBe('tinted');
    click($<HTMLButtonElement>('[data-testid="confirm-dialog-cancel"]')!);

    render(createElement(Harness, { destructive: true }));
    click($<HTMLButtonElement>('[data-testid="trigger"]')!);
    expect($('[data-testid="confirm-dialog-confirm"]')?.dataset.variant).toBe('danger');
  });
});

describe('DrawerShell', () => {
  it('puts the name on a region when non-modal and gives the default panel a width', () => {
    render(
      createElement(
        DrawerShell,
        { open: true, onClose: vi.fn(), testId: 'drawer' },
        createElement(DrawerHeader, null, 'Task details'),
      ),
    );
    const drawer = $('[data-testid="drawer"]')!;
    expect(drawer.getAttribute('role')).toBe('region');
    expect(drawer.hasAttribute('aria-modal')).toBe(false);
    expect(document.getElementById(drawer.getAttribute('aria-labelledby')!)?.textContent).toBe('Task details');
    expect(drawer.querySelector('aside')?.dataset.size).toBe('md');
    expect($('[data-drawer-header] button[aria-label="Close"]')).not.toBeNull();
  });

  it('keeps an explicit aria-label on the dialog when blocking', () => {
    render(createElement(DrawerShell, { open: true, blocking: true, size: 'lg', onClose: vi.fn(), testId: 'drawer', ariaLabel: 'Changes' }, 'Body'));
    const drawer = $('[data-testid="drawer"]')!;
    expect(drawer.getAttribute('role')).toBe('dialog');
    expect(drawer.getAttribute('aria-label')).toBe('Changes');
    expect(drawer.hasAttribute('aria-labelledby')).toBe(false);
    expect(drawer.querySelector('aside')?.dataset.size).toBe('lg');
  });

  it('传 resize 时左边缘可拖拽调宽：拖动、方向键、Home / End、双击回默认，松手存下', () => {
    const KEY = 'test:drawerWidth';
    localStorage.removeItem(KEY);
    vi.stubGlobal('innerWidth', 1000);
    function ResizableDrawer() {
      const resize = useResizableWidth({ storageKey: KEY, edge: 'left', defaultWidth: 680, maxViewportRatio: DRAWER_MAX_VIEWPORT_RATIO });
      return createElement(DrawerShell, { open: true, onClose: vi.fn(), testId: 'drawer', resize }, 'Body');
    }
    render(createElement(ResizableDrawer));
    const panel = $('[data-testid="drawer"] aside')!;
    const handle = $('[data-testid="drawer-resize-handle"]')!;
    const width = () => panel.style.getPropertyValue('--drawer-width');
    expect(panel.dataset.size).toBeUndefined();
    expect(panel.dataset.resizable).toBe('true');
    expect(width()).toBe('680px');
    expect(handle.getAttribute('role')).toBe('separator');
    expect(handle.getAttribute('aria-valuemax')).toBe('920');

    // 往左拖 100：变宽到 780，松手才存
    act(() => {
      handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 500 }));
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 400 }));
    });
    expect(width()).toBe('780px');
    expect(handle.dataset.resizing).toBe('true');
    expect(localStorage.getItem(KEY)).toBeNull();
    act(() => window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 400 })));
    expect(handle.dataset.resizing).toBe('false');
    expect(localStorage.getItem(KEY)).toBe('780');

    // 拖过头按视口 92% 夹住
    act(() => {
      handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 500 }));
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 0 }));
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 0 }));
    });
    expect(width()).toBe('920px');

    key(handle, 'ArrowRight');
    expect(width()).toBe('896px');
    key(handle, 'Home');
    expect(width()).toBe('360px');
    key(handle, 'ArrowLeft');
    expect(width()).toBe('384px');
    key(handle, 'End');
    expect(width()).toBe('920px');
    act(() => handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(width()).toBe('680px');
    expect(localStorage.getItem(KEY)).toBe('680');

    // 重新打开读回存下的宽度
    key(handle, 'ArrowLeft');
    act(() => root.render(null));
    render(createElement(ResizableDrawer));
    expect($('[data-testid="drawer"] aside')!.style.getPropertyValue('--drawer-width')).toBe('704px');
  });

  it('调宽记住的是偏好：窄窗口里打开时按视口夹住，拉宽窗口后回到存下的宽度', () => {
    const KEY = 'test:drawerWidthPreference';
    localStorage.setItem(KEY, '850');
    vi.stubGlobal('innerWidth', 800);
    function ResizableDrawer() {
      const resize = useResizableWidth({ storageKey: KEY, edge: 'left', defaultWidth: 680, maxViewportRatio: DRAWER_MAX_VIEWPORT_RATIO });
      return createElement(DrawerShell, { open: true, onClose: vi.fn(), testId: 'drawer', resize }, 'Body');
    }
    render(createElement(ResizableDrawer));
    const width = () => $('[data-testid="drawer"] aside')!.style.getPropertyValue('--drawer-width');
    expect(width()).toBe('736px');
    vi.stubGlobal('innerWidth', 1200);
    act(() => window.dispatchEvent(new Event('resize')));
    expect(width()).toBe('850px');
    expect(localStorage.getItem(KEY)).toBe('850');
  });
});

describe('Toast', () => {
  const toastEl = (title: string) => byText('[data-toast] p', title)?.closest<HTMLElement>('[data-toast]') ?? null;

  it('keeps both live regions mounted, holds errors until dismissed and lets the rest expire after 4 s', () => {
    vi.useFakeTimers();
    render(createElement(ToastContainer));
    expect($('[role="status"][data-toast-region="status"]')).not.toBeNull();
    expect($('[role="alert"][data-toast-region="alert"]')).not.toBeNull();

    act(() => {
      useAppStore.getState().pushToast({ tone: 'error', title: 'Merge failed' });
      useAppStore.getState().pushToast({ tone: 'success', title: 'Task created' });
    });
    expect(toastEl('Merge failed')?.closest('[role="alert"]')).not.toBeNull();
    expect(toastEl('Task created')?.closest('[role="status"]')).not.toBeNull();

    act(() => vi.advanceTimersByTime(4000));
    expect(toastEl('Task created')).toBeNull();
    act(() => vi.advanceTimersByTime(60_000));
    expect(toastEl('Merge failed')).not.toBeNull();

    click(toastEl('Merge failed')!.querySelector<HTMLButtonElement>('button[aria-label="Dismiss notification"]')!);
    expect(useAppStore.getState().toasts).toEqual([]);
    expect($('[data-toast-region="alert"]')).not.toBeNull();
  });

  it('pauses every timer while a toast is hovered or focused and resumes with the time left', () => {
    vi.useFakeTimers();
    render(createElement(ToastContainer));
    act(() => {
      useAppStore.getState().pushToast({ tone: 'info', title: 'Switched branch' });
      useAppStore.getState().pushToast({ tone: 'warning', title: 'Patrol timed out' });
    });
    act(() => vi.advanceTimersByTime(3000));

    pointer(toastEl('Switched branch')!, 'pointerover');
    act(() => vi.advanceTimersByTime(10_000));
    expect(toastEl('Switched branch')).not.toBeNull();
    expect(toastEl('Patrol timed out')).not.toBeNull();

    pointer(toastEl('Switched branch')!, 'pointerout', 'mouse', document.body);
    act(() => vi.advanceTimersByTime(999));
    expect(toastEl('Switched branch')).not.toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(toastEl('Switched branch')).toBeNull();
    expect(toastEl('Patrol timed out')).toBeNull();

    // 聚焦同样暂停；那条被关掉后不再暂停，其余照常计时
    act(() => {
      useAppStore.getState().pushToast({ tone: 'info', title: 'First' });
      useAppStore.getState().pushToast({ tone: 'info', title: 'Second' });
    });
    const dismissFirst = toastEl('First')!.querySelector<HTMLButtonElement>('button[aria-label="Dismiss notification"]')!;
    act(() => dismissFirst.focus());
    act(() => vi.advanceTimersByTime(10_000));
    expect(toastEl('Second')).not.toBeNull();
    click(dismissFirst);
    act(() => vi.advanceTimersByTime(4000));
    expect(toastEl('Second')).toBeNull();
  });

  it('runs the optional action with a small secondary button and dismisses the toast', () => {
    const onClick = vi.fn();
    render(createElement(ToastContainer));
    act(() => {
      useAppStore.getState().pushToast({ tone: 'success', title: 'Archived', action: { label: 'Undo', onClick } });
    });
    const action = byText('[data-toast] button', 'Undo');
    expect(action.dataset.variant).toBe('secondary');
    expect(action.dataset.size).toBe('sm');
    click(action);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().toasts).toEqual([]);
  });
});

describe('Menu', () => {
  function Harness({ onDelete = vi.fn() }: { onDelete?: () => void }) {
    const [sort, setSort] = useState('updated');
    return createElement(
      Menu,
      {
        trigger: (props) => createElement(Button, { ...props, 'data-testid': 'menu-trigger' }, 'Actions'),
      },
      createElement(MenuItem, null, 'Rename'),
      createElement(MenuItem, { disabled: true }, 'Export'),
      createElement(MenuItem, null, 'Copy link'),
      createElement(MenuSeparator),
      createElement(MenuLabel, null, 'Sort'),
      createElement(MenuRadioItem, { checked: sort === 'updated', onSelect: () => setSort('updated') }, 'Updated'),
      createElement(MenuRadioItem, { checked: sort === 'title', onSelect: () => setSort('title') }, 'Title'),
      createElement(MenuSeparator),
      createElement(MenuItem, { tone: 'danger', onSelect: onDelete }, 'Delete'),
    );
  }

  const items = () => $$('[role="menu"] [role^="menuitem"]:not([disabled])');
  const trigger = () => $<HTMLButtonElement>('[data-testid="menu-trigger"]')!;

  it('opens from the keyboard, cycles with arrows, Home, End and first letters, and closes on Escape and Tab', () => {
    render(createElement(Harness));
    expect(trigger().getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    act(() => trigger().focus());

    key(trigger(), 'ArrowDown');
    const menu = $('[role="menu"]')!;
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(trigger().getAttribute('aria-controls')).toBe(menu.id);
    expect(getOverlayStackDepth()).toBe(1);
    expect(document.activeElement?.textContent).toBe('Rename');

    // 禁用项跳过
    key(document.activeElement!, 'ArrowDown');
    expect(document.activeElement?.textContent).toBe('Copy link');
    key(document.activeElement!, 'End');
    expect(document.activeElement?.textContent).toBe('Delete');
    key(document.activeElement!, 'ArrowDown');
    expect(document.activeElement?.textContent).toBe('Rename');
    key(document.activeElement!, 'ArrowUp');
    expect(document.activeElement?.textContent).toBe('Delete');
    key(document.activeElement!, 'Home');
    expect(document.activeElement?.textContent).toBe('Rename');
    key(document.activeElement!, 't');
    expect(document.activeElement?.textContent).toBe('Title');
    key(document.activeElement!, 'd');
    expect(document.activeElement?.textContent).toBe('Delete');

    key(document.activeElement!, 'Escape');
    expect($('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger());
    expect(trigger().getAttribute('aria-expanded')).toBe('false');

    key(trigger(), 'ArrowUp');
    expect(document.activeElement?.textContent).toBe('Delete');
    key(document.activeElement!, 'Tab');
    expect($('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it('marks the current radio value and danger items, selects, then returns focus to the trigger', () => {
    const onDelete = vi.fn();
    render(createElement(Harness, { onDelete }));
    click(trigger());
    const radios = $$('[role="menuitemradio"]');
    expect(radios.map((radio) => radio.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    expect(byText('[role="menuitem"]', 'Delete').dataset.tone).toBe('danger');
    expect($('[role="separator"]')).not.toBeNull();

    click(radios[1]!);
    expect($('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger());
    click(trigger());
    expect($$('[role="menuitemradio"]').map((radio) => radio.getAttribute('aria-checked'))).toEqual(['false', 'true']);

    // 悬停把焦点移到那一项：高亮只跟着焦点走
    pointer(byText('[role="menuitem"]', 'Delete'), 'pointermove');
    expect(document.activeElement?.textContent).toBe('Delete');
    click(document.activeElement as HTMLElement);
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trigger());
    expect(items()).toHaveLength(0);
  });

  it('closes on an outside press without stealing focus back', () => {
    render(createElement(Fragment, null, createElement(Harness), createElement('input', { 'data-testid': 'outside' })));
    click(trigger());
    expect($('[role="menu"]')).not.toBeNull();
    const outside = $<HTMLInputElement>('[data-testid="outside"]')!;
    pointer(outside, 'pointerdown');
    act(() => outside.focus());
    expect($('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(outside);
  });
});

describe('Menu 的扩展', () => {
  it('受控打开：open 与 onOpenChange；外部打开后焦点进菜单，触发键上按 ↓ 也把焦点移进去', () => {
    const onOpenChange = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(false);
      return createElement(
        Fragment,
        null,
        createElement(Button, { 'data-testid': 'external', onClick: () => setOpen(true) }, 'Open'),
        createElement(
          Menu,
          {
            open,
            onOpenChange: (next: boolean) => {
              onOpenChange(next);
              setOpen(next);
            },
            trigger: (props) => createElement(Button, { ...props, 'data-testid': 'menu-trigger' }, 'Actions'),
          },
          createElement(MenuItem, { 'data-testid': 'rename', title: 'Rename task' }, 'Rename'),
          createElement(MenuItem, null, 'Copy'),
        ),
      );
    }
    render(createElement(Harness));
    click($<HTMLButtonElement>('[data-testid="external"]')!);
    expect($('[role="menu"]')).not.toBeNull();
    expect(document.activeElement).toBe($('[data-testid="rename"]'));
    expect($('[data-testid="rename"]')!.title).toBe('Rename task');

    key(document.activeElement!, 'Escape');
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect($('[role="menu"]')).toBeNull();

    // 点击打开时焦点在菜单本身；回到触发键后按 ↓ 移进菜单
    const trigger = $<HTMLButtonElement>('[data-testid="menu-trigger"]')!;
    act(() => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    });
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    expect(document.activeElement?.getAttribute('role')).toBe('menu');
    act(() => trigger.focus());
    key(trigger, 'ArrowDown');
    expect($('[role="menu"]')).not.toBeNull();
    expect(document.activeElement).toBe($('[data-testid="rename"]'));
  });

  it('菜单项有说明、快捷键键帽和图标；MenuGroup 带组名；选择型菜单打开时落在选中项上', () => {
    function Harness() {
      const [theme, setTheme] = useState('nord');
      return createElement(
        Fragment,
        null,
        createElement(
          Menu,
          { trigger: (props) => createElement(Button, { ...props, 'data-testid': 'actions' }, 'Actions') },
          createElement(MenuItem, { shortcut: '⌘K', 'aria-keyshortcuts': 'Meta+K', description: 'Opens the palette' }, 'Commands'),
        ),
        createElement(
          Menu,
          { maxHeight: 200, trigger: (props) => createElement(Button, { ...props, 'data-testid': 'themes' }, 'Theme') },
          createElement(
            MenuGroup,
            { label: 'Themes' },
            ['light', 'dark', 'nord'].map((id) =>
              createElement(MenuRadioItem, { key: id, checked: theme === id, icon: createElement('svg'), onSelect: () => setTheme(id) }, id),
            ),
          ),
        ),
      );
    }
    render(createElement(Harness));
    const actions = $<HTMLButtonElement>('[data-testid="actions"]')!;
    act(() => actions.focus());
    key(actions, 'ArrowDown');
    const item = byText('[role="menuitem"] [data-slot="description"]', 'Opens the palette').closest<HTMLElement>('[role="menuitem"]')!;
    expect(document.activeElement).toBe(item);
    expect(item.getAttribute('aria-keyshortcuts')).toBe('Meta+K');
    expect(item.querySelector('kbd')?.getAttribute('aria-hidden')).toBe('true');
    expect(item.querySelector('kbd')?.textContent).toBe('⌘K');
    key(item, 'Escape');

    const themes = $<HTMLButtonElement>('[data-testid="themes"]')!;
    act(() => themes.focus());
    key(themes, 'ArrowDown');
    const group = $('[role="menu"] [role="group"]')!;
    expect(document.getElementById(group.getAttribute('aria-labelledby')!)?.textContent).toBe('Themes');
    expect(document.activeElement?.textContent).toBe('nord');
    expect(document.activeElement?.querySelector('[aria-hidden="true"] svg')).not.toBeNull();
  });

  it('单选项也能带第二行说明，名称和说明都算进它的文字', () => {
    render(
      createElement(
        Menu,
        { trigger: (props) => createElement(Button, { ...props, 'data-testid': 'machines' }, 'Machine') },
        createElement(MenuRadioItem, { checked: true, description: 'user@build-box', 'data-testid': 'remote' }, 'Build box'),
        createElement(MenuRadioItem, { checked: false, 'data-testid': 'local' }, 'This Mac'),
      ),
    );
    const trigger = $<HTMLButtonElement>('[data-testid="machines"]')!;
    act(() => trigger.focus());
    key(trigger, 'ArrowDown');
    const remote = $('[data-testid="remote"]')!;
    expect(document.activeElement).toBe(remote);
    expect(remote.getAttribute('aria-checked')).toBe('true');
    expect(remote.querySelector('[data-slot="description"]')?.textContent).toBe('user@build-box');
    expect(remote.textContent).toBe('Build boxuser@build-box');
    expect($('[data-testid="local"]')!.querySelector('[data-slot="description"]')).toBeNull();
  });
});

describe('popup layer', () => {
  const rect = (left: number, top: number, width: number, height: number) =>
    ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

  it('mounts menus inside the aria-modal dialog of their trigger and lets Escape close only the menu', () => {
    const onClose = vi.fn();
    render(
      createElement(
        Dialog,
        { open: true, onClose, ariaLabel: 'Host', testId: 'host-dialog' },
        createElement(
          DialogBody,
          null,
          createElement(
            Menu,
            { trigger: (props) => createElement(Button, { ...props, 'data-testid': 'menu-trigger' }, 'Actions') },
            createElement(MenuItem, null, 'Rename'),
          ),
        ),
      ),
    );
    const trigger = $<HTMLButtonElement>('[data-testid="menu-trigger"]')!;
    act(() => trigger.focus());
    key(trigger, 'ArrowDown');
    expect($('[data-testid="host-dialog"]')!.contains($('[role="menu"]'))).toBe(true);

    key(document.activeElement!, 'Escape');
    expect($('[role="menu"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  });

  it('keeps a popover open while focus and presses go to a menu opened inside it', () => {
    render(
      createElement(
        Popover,
        {
          'aria-label': 'Filters',
          trigger: (props) => createElement(Button, { ...props, 'data-testid': 'popover-trigger' }, 'Filters'),
        },
        createElement(
          Menu,
          { trigger: (props) => createElement(Button, { ...props, 'data-testid': 'menu-trigger' }, 'Sort') },
          createElement(MenuItem, null, 'Title'),
        ),
      ),
    );
    click($<HTMLButtonElement>('[data-testid="popover-trigger"]')!);
    const menuTrigger = $<HTMLButtonElement>('[data-testid="menu-trigger"]')!;
    act(() => menuTrigger.focus());
    key(menuTrigger, 'ArrowDown');
    const item = byText('[role="menuitem"]', 'Title');
    expect(document.activeElement).toBe(item);
    pointer(item, 'pointerdown');
    expect($('[data-popover]')).not.toBeNull();

    key(item, 'Escape');
    expect($('[role="menu"]')).toBeNull();
    expect($('[data-popover]')).not.toBeNull();
    expect(document.activeElement).toBe(menuTrigger);
  });

  it('closes a popover when a blocking dialog opens above it and takes focus (settings opened by shortcut)', () => {
    let openDialog: () => void = () => undefined;
    function Screen() {
      const [dialogOpen, setDialogOpen] = useState(false);
      openDialog = () => setDialogOpen(true);
      return createElement(
        Fragment,
        null,
        createElement(
          Popover,
          {
            'aria-label': 'Filters',
            trigger: (props) => createElement(Button, { ...props, 'data-testid': 'popover-trigger' }, 'Filters'),
          },
          createElement('input', { 'aria-label': 'Search', 'data-testid': 'popover-search' }),
        ),
        createElement(
          Dialog,
          { open: dialogOpen, onClose: () => setDialogOpen(false), ariaLabel: 'Settings', testId: 'blocking-dialog' },
          createElement(DialogBody, null, createElement(Button, { 'data-testid': 'dialog-button' }, 'OK')),
        ),
      );
    }
    render(createElement(Screen));
    click($<HTMLButtonElement>('[data-testid="popover-trigger"]')!);
    act(() => $<HTMLInputElement>('[data-testid="popover-search"]')!.focus());
    expect($('[data-popover]')).not.toBeNull();

    act(() => openDialog());
    act(() => $<HTMLButtonElement>('[data-testid="dialog-button"]')!.focus());
    // 阻塞弹窗盖住整个界面：焦点进了它，下面的气泡弹层关掉，不再压在它上面
    expect($('[data-popover]')).toBeNull();
    expect($('[data-testid="blocking-dialog"]')).not.toBeNull();

    // 打开弹窗时焦点在气泡的搜索框里，气泡已经关了：关掉弹窗后焦点回到气泡的触发键
    key(document.activeElement!, 'Escape');
    expect($('[data-testid="blocking-dialog"]')).toBeNull();
    expect(document.activeElement).toBe($('[data-testid="popover-trigger"]'));
  });

  it('closes a popover covered by a blocking dialog even when no focus moves out of it, without stealing focus back', () => {
    let openDialog: () => void = () => undefined;
    function Screen() {
      const [dialogOpen, setDialogOpen] = useState(false);
      openDialog = () => setDialogOpen(true);
      return createElement(
        Fragment,
        null,
        createElement(
          Popover,
          {
            'aria-label': 'Filters',
            trigger: (props) => createElement(Button, { ...props, 'data-testid': 'popover-trigger' }, 'Filters'),
          },
          createElement('input', { 'aria-label': 'Search', 'data-testid': 'popover-search' }),
        ),
        createElement(
          Dialog,
          { open: dialogOpen, onClose: () => setDialogOpen(false), ariaLabel: 'Settings', testId: 'blocking-dialog' },
          createElement(DialogBody, null, createElement(Button, { 'data-testid': 'dialog-button' }, 'OK')),
        ),
      );
    }
    render(createElement(Screen));
    click($<HTMLButtonElement>('[data-testid="popover-trigger"]')!);
    // 焦点先离开到「无处」（比如带焦点的按钮已经卸载），弹层里没有 blur 可等
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    expect($('[data-popover]')).not.toBeNull();

    act(() => openDialog());
    expect($('[data-popover]')).toBeNull();
    expect($('[data-testid="blocking-dialog"]')!.contains(document.activeElement)).toBe(true);
  });

  it('sizes to the anchor or the content and offsets into a transformed containing block', () => {
    const container = document.body.appendChild(document.createElement('div'));
    container.style.transform = 'translateY(40px)';
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(rect(0, 40, 1024, 728));
    const anchor = document.body.appendChild(document.createElement('button'));
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(rect(100, 200, 200, 28));
    const popup = container.appendChild(document.createElement('div'));

    expect(placePopup(anchor, popup, { fit: 'anchor', minWidth: 160 })).toBe(true);
    expect(popup.style.width).toBe('200px');
    expect(popup.style.left).toBe('100px');
    // 视口里应在触发键下方 4px（232），包含块从 40 开始
    expect(popup.style.top).toBe('192px');

    placePopup(anchor, popup, { fit: 'content', minWidth: 160, align: 'end' });
    expect(popup.style.width).toBe('160px');
    expect(popup.style.left).toBe('140px');
  });
});

describe('Popover', () => {
  it('is a named non-modal dialog that closes on Escape back to the trigger and on outside presses', () => {
    render(
      createElement(
        Popover,
        {
          'aria-label': 'Display settings',
          trigger: (props) => createElement(Button, { ...props, 'data-testid': 'popover-trigger' }, 'Display'),
        },
        createElement('input', { 'data-testid': 'popover-field' }),
      ),
    );
    const trigger = $<HTMLButtonElement>('[data-testid="popover-trigger"]')!;
    act(() => trigger.focus());
    click(trigger);

    const popover = $('[data-popover]')!;
    expect(popover.getAttribute('role')).toBe('dialog');
    expect(popover.getAttribute('aria-label')).toBe('Display settings');
    expect(popover.hasAttribute('aria-modal')).toBe(false);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe($('[data-testid="popover-field"]'));

    key(document.activeElement!, 'Escape');
    expect($('[data-popover]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    click(trigger);
    pointer(document.body, 'pointerdown');
    expect($('[data-popover]')).toBeNull();
  });
});

describe('Popover 的扩展', () => {
  it('header 给弹层起名、焦点先进内容区；关闭键关上并还焦点；padding 写到 data-padding', () => {
    render(
      createElement(
        Popover,
        {
          header: 'Changed files',
          padding: 'none',
          trigger: (props) => createElement(Button, { ...props, 'data-testid': 'popover-trigger' }, 'Files'),
        },
        createElement('input', { 'data-testid': 'popover-field' }),
      ),
    );
    const trigger = $<HTMLButtonElement>('[data-testid="popover-trigger"]')!;
    act(() => trigger.focus());
    click(trigger);
    const popover = $('[data-popover]')!;
    expect(popover.hasAttribute('aria-label')).toBe(false);
    expect(document.getElementById(popover.getAttribute('aria-labelledby')!)?.textContent).toBe('Changed files');
    expect(popover.dataset.padding).toBe('none');
    expect(document.activeElement).toBe($('[data-testid="popover-field"]'));
    click($<HTMLButtonElement>('[data-popover-header] button[aria-label="Close"]')!);
    expect($('[data-popover]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('anchorRef 加受控开关：不传 trigger 也能打开；returnFocus=false 时 Esc 关上不挪焦点', () => {
    function Harness() {
      const anchorRef = useRef<HTMLDivElement>(null);
      const [open, setOpen] = useState(false);
      return createElement(
        Fragment,
        null,
        createElement(
          'div',
          { ref: anchorRef },
          createElement(Button, { 'data-testid': 'left', onClick: () => setOpen(true) }, 'Left'),
          createElement(Button, { 'data-testid': 'right', onClick: () => setOpen(true) }, 'Right'),
        ),
        createElement(
          Popover,
          { 'aria-label': 'Shared', anchorRef, open, onOpenChange: setOpen, returnFocus: false },
          createElement('input', { 'data-testid': 'shared-field' }),
        ),
      );
    }
    render(createElement(Harness));
    const left = $<HTMLButtonElement>('[data-testid="left"]')!;
    click(left);
    expect($('[data-popover]')).not.toBeNull();
    // 按在锚点里的另一个键不算点外部
    pointer($('[data-testid="right"]')!, 'pointerdown');
    expect($('[data-popover]')).not.toBeNull();
    const field = $<HTMLInputElement>('[data-testid="shared-field"]')!;
    expect(document.activeElement).toBe(field);
    key(field, 'Escape');
    expect($('[data-popover]')).toBeNull();
    expect(document.activeElement).not.toBe(left);
  });
});

describe('Tooltip', () => {
  function Harness() {
    return createElement(
      Fragment,
      null,
      createElement(Tooltip, { content: 'Copy branch name' }, createElement(Button, { iconOnly: true, 'aria-label': 'Copy', 'data-testid': 'copy' }, 'C')),
      createElement(Tooltip, { content: 'Download log' }, createElement(Button, { iconOnly: true, 'aria-label': 'Download', 'data-testid': 'download' }, 'D')),
    );
  }
  const tip = (text: string) => byText('[role="tooltip"]', text);

  it('describes its trigger, appears after 500 ms of hover, only one at a time, and never for touch', () => {
    vi.useFakeTimers();
    render(createElement(Harness));
    const copy = $<HTMLButtonElement>('[data-testid="copy"]')!;
    const download = $<HTMLButtonElement>('[data-testid="download"]')!;
    expect(document.getElementById(copy.getAttribute('aria-describedby')!)).toBe(tip('Copy branch name'));
    expect(tip('Copy branch name').hidden).toBe(true);

    pointer(copy, 'pointerover');
    act(() => vi.advanceTimersByTime(TOOLTIP_DELAY_MS - 1));
    expect(tip('Copy branch name').hidden).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(tip('Copy branch name').hidden).toBe(false);
    expect(tip('Copy branch name').dataset.state).toBe('open');

    pointer(download, 'pointerover');
    act(() => vi.advanceTimersByTime(TOOLTIP_DELAY_MS));
    expect(tip('Download log').hidden).toBe(false);
    expect(tip('Copy branch name').hidden).toBe(true);

    pointer(download, 'pointerout', 'mouse', document.body);
    act(() => vi.advanceTimersByTime(200));
    expect(tip('Download log').hidden).toBe(true);

    pointer(copy, 'pointerover', 'touch');
    act(() => vi.advanceTimersByTime(TOOLTIP_DELAY_MS * 2));
    expect(tip('Copy branch name').hidden).toBe(true);
  });

  it('shows immediately on keyboard focus and Escape hides it without closing the dialog around it', () => {
    const onClose = vi.fn();
    render(
      createElement(
        Dialog,
        { open: true, onClose, ariaLabel: 'Host' },
        createElement(DialogBody, null, createElement(Harness)),
      ),
    );
    const copy = $<HTMLButtonElement>('[data-testid="copy"]')!;
    act(() => copy.focus());
    expect(tip('Copy branch name').hidden).toBe(false);

    key(copy, 'Escape');
    expect(tip('Copy branch name').hidden).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    key(copy, 'Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
