// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, createElement, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task, WorkspaceConfig } from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { TaskDetailDrawer } from '../src/components/board/TaskDetailDrawer';
import { TransferTaskModal } from '../src/components/board/TransferTaskModal';
import { deferredView } from '../src/components/common/deferredView';
import { DrawerShell } from '../src/components/common/DrawerShell';
import { ModalShell } from '../src/components/common/ModalShell';
import { getOverlayStackDepth } from '../src/components/common/overlayStack';
import { CommandPalette } from '../src/components/layout/CommandPalette';
import { ConfirmDialog } from '../src/components/layout/ConfirmDialog';
import { ShortcutsAboutModal } from '../src/components/layout/ShortcutsAboutModal';
import { PatrolModal } from '../src/components/patrols/PatrolModal';
import { useAppStore } from '../src/store/appStore';

const timestamp = '2026-01-01T00:00:00.000Z';

function makeWorkspace(id: string, name: string): WorkspaceConfig {
  return {
    id,
    name,
    repoPath: `/tmp/${id}`,
    defaultBranch: 'main',
    worktreeEnabled: true,
    maxReviewRounds: 3,
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    verifyCommands: [],
    panes: [
      {
        id: `${id}-dev`,
        workspaceId: id,
        name: 'Dev',
        role: 'dev',
        adapterId: 'shell',
        permissionScope: 'workspace-write',
        autoRestart: false,
        persistent: true,
        order: 0,
      },
    ],
    patrols: [],
    autoStartPanes: false,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function makeTask(id: string, workspaceId: string): Task {
  return {
    id,
    workspaceId,
    title: 'Sample overlay task',
    description: '',
    status: 'inbox',
    priority: 'medium',
    source: 'manual',
    labels: [],
    archived: false,
    reviewRound: 0,
    maxReviewRounds: 3,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function fireKey(target: EventTarget, key: string, init: KeyboardEventInit = {}) {
  return act(() => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        ...init,
      }),
    );
  });
}

describe('ModalShell, DrawerShell, overlayStack & unified focus-ring contract', () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalShowModal = HTMLDialogElement.prototype.showModal;
  const originalClose = HTMLDialogElement.prototype.close;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    HTMLDialogElement.prototype.showModal = function showModalPolyfill(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function closePolyfill(this: HTMLDialogElement) {
      this.removeAttribute('open');
    };
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useAppStore.setState(useAppStore.getInitialState(), true);
    HTMLDialogElement.prototype.showModal = originalShowModal;
    HTMLDialogElement.prototype.close = originalClose;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    expect(getOverlayStackDepth()).toBe(0);
  });

  it.each(['escape', 'button'])('cancels a loading dialog via %s without opening it later or stealing focus', async method => {
    const render = vi.fn(() => createElement('div', null, 'Loaded'));
    const first = Promise.withResolvers<typeof render>();
    const loader = vi.fn(() => first.promise);
    const Panel = deferredView(loader);
    const dismissed = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(false);
      return createElement('div', null,
        createElement('button', { onClick: () => setOpen(true) }, 'Open'),
        open && createElement(Panel, { dismissLoading: (...args) => { dismissed(...args); setOpen(false); } }));
    }
    await act(async () => root.render(createElement(Harness)));
    const trigger = host.querySelector('button')!;
    trigger.focus();
    await act(async () => trigger.click());
    expect(host.querySelector('[data-testid="load-pending"]')).toBeTruthy();
    expect(getOverlayStackDepth()).toBe(1);
    if (method === 'escape') await fireKey(document.activeElement!, 'Escape');
    else await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="load-close"]')!.click());
    expect(dismissed).toHaveBeenCalledExactlyOnceWith();
    expect(getOverlayStackDepth()).toBe(0);
    await act(async () => first.resolve(render));
    expect(render).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
    await act(async () => trigger.click());
    expect(host.textContent).toContain('Loaded');
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('shares an in-flight import and retries only that feature after a network failure', async () => {
    const View = ({ label }: { label: string }) => createElement('span', null, label);
    const pending = Promise.withResolvers<typeof View>();
    const load = vi.fn<() => Promise<typeof View>>().mockReturnValueOnce(pending.promise).mockResolvedValue(View);
    const Panel = deferredView(load);
    await act(async () => {
      root.render(createElement('div', null,
        createElement('input', { defaultValue: 'unsaved draft' }),
        createElement(Panel, { label: 'Loaded' })));
    });
    const input = host.querySelector('input');
    const shared = Panel.preload();
    await act(async () => { pending.reject(new Error('Offline')); await shared; });
    expect(load).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="load-error"]')).toBeTruthy();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="retry-module"]')!.click());
    expect(load).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('Loaded');
    expect(host.querySelector('input')).toBe(input);
    expect(input?.value).toBe('unsaved draft');
  });

  it('closes only the topmost overlay on Escape, prevents penetration even when topmost is busy, and restores focus safely', async () => {
    function NestedOverlayHarness() {
      const [drawerOpen, setDrawerOpen] = useState(false);
      const [dirty, setDirty] = useState(false);
      const [confirmOpen, setConfirmOpen] = useState(false);
      const [confirmBusy, setConfirmBusy] = useState(false);
      const [explicitTargetOnClose, setExplicitTargetOnClose] = useState(false);
      const explicitBtnRef = useRef<HTMLButtonElement>(null);

      return createElement(
        'div',
        null,
        createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'open-drawer-btn',
            onClick: () => setDrawerOpen(true),
          },
          'Open Drawer',
        ),
        createElement(
          'button',
          {
            type: 'button',
            ref: explicitBtnRef,
            'data-testid': 'explicit-focus-btn',
          },
          'Explicit Target',
        ),
        createElement(
          DrawerShell,
          {
            open: drawerOpen,
            dirty,
            testId: 'test-drawer',
            onBeforeClose: () => {
              if (dirty) {
                setConfirmOpen(true);
                return false;
              }
              return true;
            },
            onClose: () => {
              setDrawerOpen(false);
              if (explicitTargetOnClose) {
                explicitBtnRef.current?.focus();
              }
            },
            overlayChildren: createElement(ConfirmDialog, {
              open: confirmOpen,
              manageFocus: true,
              busy: confirmBusy,
              title: 'Discard draft?',
              description: 'You have unsaved changes.',
              onConfirm: () => {
                setConfirmOpen(false);
                setDirty(false);
                setDrawerOpen(false);
              },
              onCancel: () => setConfirmOpen(false),
            }),
          },
          createElement(
            'div',
            null,
            createElement(
              'button',
              {
                type: 'button',
                'data-testid': 'toggle-dirty-btn',
                onClick: () => setDirty((d) => !d),
              },
              'Toggle Dirty',
            ),
            createElement(
              'button',
              {
                type: 'button',
                'data-testid': 'toggle-busy-btn',
                onClick: () => setConfirmBusy((b) => !b),
              },
              'Toggle Busy',
            ),
            createElement(
              'button',
              {
                type: 'button',
                'data-testid': 'toggle-explicit-btn',
                onClick: () => setExplicitTargetOnClose((v) => !v),
              },
              'Toggle Explicit',
            ),
          ),
        ),
      );
    }

    act(() => root.render(createElement(NestedOverlayHarness)));

    const openBtn = host.querySelector<HTMLButtonElement>('[data-testid="open-drawer-btn"]')!;
    act(() => {
      openBtn.focus();
      openBtn.click();
    });
    expect(host.querySelector('[data-testid="test-drawer"]')).not.toBeNull();
    expect(getOverlayStackDepth()).toBe(1);

    // Mark dirty and trigger Escape -> onBeforeClose intercepts and opens ConfirmDialog on top
    const dirtyBtn = host.querySelector<HTMLButtonElement>('[data-testid="toggle-dirty-btn"]')!;
    act(() => {
      dirtyBtn.focus();
      dirtyBtn.click();
    });
    expect(host.querySelector('[data-testid="test-drawer"]')?.getAttribute('data-dirty')).toBe('true');

    // Backdrop click is also intercepted by onBeforeClose when dirty
    const drawerEl = host.querySelector<HTMLDivElement>('[data-testid="test-drawer"]')!;
    act(() => {
      drawerEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="test-drawer"]')).not.toBeNull();
    expect(getOverlayStackDepth()).toBe(2);

    // While ConfirmDialog is busy (closeDisabled), Escape MUST be absorbed and NOT close DrawerShell underneath
    const busyBtn = host.querySelector<HTMLButtonElement>('[data-testid="toggle-busy-btn"]')!;
    act(() => busyBtn.click());
    fireKey(window, 'Escape');
    expect(host.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="test-drawer"]')).not.toBeNull();

    // Unset busy -> Escape closes ONLY topmost ConfirmDialog, leaves DrawerShell open, and restores focus to dirtyBtn
    act(() => busyBtn.click());
    fireKey(window, 'Escape');
    expect(host.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    expect(host.querySelector('[data-testid="test-drawer"]')).not.toBeNull();
    expect(getOverlayStackDepth()).toBe(1);
    expect(document.activeElement).toBe(dirtyBtn);

    // Clean drawer -> Escape closes DrawerShell and restores focus back to openBtn
    act(() => dirtyBtn.click());
    fireKey(window, 'Escape');
    expect(host.querySelector('[data-testid="test-drawer"]')).toBeNull();
    expect(getOverlayStackDepth()).toBe(0);
    expect(document.activeElement).toBe(openBtn);

    // When caller explicitly moves focus to another element on close, shell MUST NOT steal focus back to opener
    act(() => {
      openBtn.focus();
      openBtn.click();
    });
    const explicitToggle = host.querySelector<HTMLButtonElement>('[data-testid="toggle-explicit-btn"]')!;
    const explicitTarget = host.querySelector<HTMLButtonElement>('[data-testid="explicit-focus-btn"]')!;
    act(() => explicitToggle.click());
    fireKey(window, 'Escape');
    expect(host.querySelector('[data-testid="test-drawer"]')).toBeNull();
    expect(document.activeElement).toBe(explicitTarget);
  });

  it('traps Tab and Shift+Tab inside topmost ModalShell and respects initialFocusRef', () => {
    function TrapHarness() {
      const [open, setOpen] = useState(false);
      const secondRef = useRef<HTMLButtonElement>(null);
      return createElement(
        'div',
        null,
        createElement(
          'button',
          { type: 'button', 'data-testid': 'trigger', onClick: () => setOpen(true) },
          'Open',
        ),
        createElement(
          ModalShell,
          {
            open,
            onClose: () => setOpen(false),
            initialFocusRef: secondRef,
            testId: 'trap-modal',
            ariaLabel: 'Trap test',
          },
          createElement('button', { type: 'button', 'data-testid': 'btn-1' }, 'First'),
          createElement('button', { type: 'button', ref: secondRef, 'data-testid': 'btn-2' }, 'Second'),
          createElement('button', { type: 'button', 'data-testid': 'btn-3' }, 'Third'),
        ),
      );
    }

    act(() => root.render(createElement(TrapHarness)));
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!;
    act(() => {
      trigger.focus();
      trigger.click();
    });

    const btn1 = host.querySelector<HTMLButtonElement>('[data-testid="btn-1"]')!;
    const btn2 = host.querySelector<HTMLButtonElement>('[data-testid="btn-2"]')!;
    const btn3 = host.querySelector<HTMLButtonElement>('[data-testid="btn-3"]')!;
    expect(document.activeElement).toBe(btn2);

    // Shift+Tab from first wraps to last without preventScroll so scrolled lists reveal focused items
    const lastFocusSpy = vi.spyOn(btn3, 'focus');
    const firstFocusSpy = vi.spyOn(btn1, 'focus');
    act(() => btn1.focus());
    firstFocusSpy.mockClear();
    fireKey(btn1, 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(btn3);
    expect(lastFocusSpy).toHaveBeenCalledWith();

    // Tab from last wraps to first without preventScroll
    fireKey(btn3, 'Tab');
    expect(document.activeElement).toBe(btn1);
    expect(firstFocusSpy).toHaveBeenCalledWith();

    // Escape closes and restores focus to trigger
    fireKey(btn1, 'Escape');
    expect(host.querySelector('[data-testid="trap-modal"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('prevents closing CommandPalette from leaking focus back behind a newly-opened DrawerShell', () => {
    const ws = makeWorkspace('ws-leak', 'Leak Guard');
    const task: Task = { ...makeTask('t-leak', ws.id), seq: 49, title: 'Overlay focus task' };
    useAppStore.setState({
      locale: 'en',
      activeView: 'board',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      workspaces: [ws],
      tasks: [task],
      selectedTaskId: null,
    });
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }

    function PaletteToDrawerHarness({ drawerAutoFocus }: { drawerAutoFocus: boolean }) {
      const [paletteOpen, setPaletteOpen] = useState(false);
      const selectedTaskId = useAppStore((s) => s.selectedTaskId);
      const setSelectedTaskId = useAppStore((s) => s.setSelectedTaskId);
      return createElement(
        'div',
        null,
        createElement('input', {
          type: 'text',
          'data-testid': 'bg-quick-input',
        }),
        createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'open-palette',
            onClick: () => setPaletteOpen(true),
          },
          'Palette',
        ),
        createElement(CommandPalette, {
          open: paletteOpen,
          onClose: () => setPaletteOpen(false),
          onNewTask: vi.fn(),
          onNewPatrol: vi.fn(),
        }),
        createElement(
          DrawerShell,
          {
            open: Boolean(selectedTaskId),
            onClose: () => setSelectedTaskId(null),
            autoFocus: drawerAutoFocus,
            testId: 'opened-drawer',
          },
          createElement('button', { type: 'button', 'data-testid': 'drawer-btn' }, 'Inside Drawer'),
        ),
      );
    }

    // Even when the newly opened drawer does NOT autoFocus (so activeElement is document.body),
    // closing CommandPalette MUST NOT restore focus to bg-quick-input behind the drawer.
    act(() => root.render(createElement(PaletteToDrawerHarness, { drawerAutoFocus: false })));
    const bgInput = host.querySelector<HTMLInputElement>('[data-testid="bg-quick-input"]')!;
    const openPaletteBtn = host.querySelector<HTMLButtonElement>('[data-testid="open-palette"]')!;
    act(() => {
      bgInput.focus();
      openPaletteBtn.click();
    });
    expect(document.activeElement).toBe(host.querySelector('[data-testid="command-palette-input"]'));

    const taskItem = host.querySelector<HTMLButtonElement>('[data-testid="command-item-task-t-leak"]')!;
    act(() => taskItem.click());
    expect(host.querySelector('[data-testid="command-palette"]')).toBeNull();
    expect(host.querySelector('[data-testid="opened-drawer"]')).not.toBeNull();
    expect(document.activeElement).not.toBe(bgInput);
  });

  it('renders DrawerShell overlayChildren outside backdrop-blur/offset wrapper on Windows to avoid double top offset', () => {
    const prevBridge = window.twentyFourHours;
    window.twentyFourHours = { isElectron: true, platform: 'win32' } as typeof window.twentyFourHours;
    try {
      act(() => {
        useAppStore.setState({ windowFullScreen: false });
        root.render(
          createElement(
            DrawerShell,
            {
              open: true,
              onClose: vi.fn(),
              testId: 'win-drawer',
              overlayChildren: createElement(ConfirmDialog, {
                open: true,
                manageFocus: true,
                title: 'Discard draft?',
                description: 'Confirm discard',
                onConfirm: vi.fn(),
                onCancel: vi.fn(),
              }),
            },
            createElement('div', null, 'Drawer Header & Body'),
          ),
        );
      });

      const drawer = host.querySelector<HTMLElement>('[data-testid="win-drawer"]')!;
      const confirm = host.querySelector<HTMLElement>('[data-testid="confirm-dialog"]')!;
      expect(drawer).not.toBeNull();
      expect(confirm).not.toBeNull();
      // ConfirmDialog MUST NOT be nested inside the backdrop-blur/win-drawer-overlay-offset drawer wrapper
      expect(drawer.contains(confirm)).toBe(false);
      expect(drawer.dataset.winTitlebarOverlayOffset).toBe('top');
      expect(confirm.dataset.winTitlebarOverlayOffset).toBe('top');
      expect(drawer.classList.contains('win-drawer-overlay-offset')).toBe(true);
      expect(confirm.classList.contains('win-drawer-overlay-offset')).toBe(true);
    } finally {
      window.twentyFourHours = prevBridge;
    }
  });

  it('focuses TaskDetailDrawer container on open, traps Tab inside drawer without leaking to board, and sets tabIndex=-1 on native dialog', async () => {
    const ws = makeWorkspace('ws-drawer-trap', 'Drawer Trap');
    const wsB = makeWorkspace('ws-drawer-other', 'Other');
    const task = makeTask('t-trap', ws.id);
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({
      task,
      events: [],
      handoffs: [],
    });
    useAppStore.setState({
      locale: 'en',
      activeView: 'board',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      workspaces: [ws, wsB],
      tasks: [task],
    });

    await act(async () => {
      root.render(
        createElement(
          'div',
          null,
          createElement('button', { type: 'button', 'data-testid': 'bg-board-card' }, 'Board Card'),
          createElement(TaskDetailDrawer, {
            task,
            onClose: vi.fn(),
          }),
        ),
      );
      await Promise.resolve();
    });

    const drawer = host.querySelector<HTMLElement>('[data-testid="task-detail-drawer"]')!;
    const bgCard = host.querySelector<HTMLButtonElement>('[data-testid="bg-board-card"]')!;
    // Opens focused on the non-editable drawer container (not an input), preserving clean Mod+Shift+A
    expect(document.activeElement).toBe(drawer);
    expect(drawer.tabIndex).toBe(-1);
    expect(drawer.getAttribute('data-dirty')).toBe('false');

    // Shift+Tab from drawer container wraps to last focusable control INSIDE drawer (never to bgCard)
    fireKey(drawer, 'Tab', { shiftKey: true });
    expect(drawer.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(drawer);
    expect(document.activeElement).not.toBe(bgCard);

    // Tab from last focusable control wraps to first focusable control INSIDE drawer
    const lastFocusable = document.activeElement as HTMLElement;
    fireKey(lastFocusable, 'Tab');
    expect(drawer.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(bgCard);

    // Native <dialog> ModalShell (TransferTaskModal) exposes tabIndex=-1 for safe busy fallback focus
    act(() =>
      root.render(
        createElement(TransferTaskModal, {
          task,
          targets: [wsB],
          onTransfer: vi.fn().mockResolvedValue(undefined),
          onClose: vi.fn(),
        }),
      ),
    );
    const dialog = host.querySelector<HTMLDialogElement>('[data-testid="transfer-task-modal"]')!;
    expect(dialog.tabIndex).toBe(-1);
  });

  it('protects PatrolModal, TransferTaskModal, and ShortcutsAboutModal against IME-composing Escape events', () => {
    const wsA = makeWorkspace('ws-ime-a', 'Alpha');
    const wsB = makeWorkspace('ws-ime-b', 'Beta');
    const task = makeTask('t-ime', wsA.id);
    useAppStore.setState({
      locale: 'zh-CN',
      activeWorkspaceId: wsA.id,
      activeWorkspace: wsA,
      workspaces: [wsA, wsB],
    });

    // 1. PatrolModal ignores Escape during IME composition (isComposing & keyCode 229) and closes on normal Escape
    const closePatrol = vi.fn();
    act(() => root.render(createElement(PatrolModal, { open: true, onClose: closePatrol })));
    const patrolInput = host.querySelector<HTMLInputElement>('[data-testid="patrol-name-input"]')!;
    expect(document.activeElement).toBe(patrolInput);

    fireKey(patrolInput, 'Escape', { isComposing: true });
    fireKey(patrolInput, 'Escape', { keyCode: 229 });
    fireKey(window, 'Escape', { isComposing: true });
    expect(closePatrol).not.toHaveBeenCalled();

    fireKey(patrolInput, 'Escape');
    expect(closePatrol).toHaveBeenCalledTimes(1);

    // 2. TransferTaskModal (<dialog>) ignores IME-composing Escape AND subsequent native cancel event
    const closeTransfer = vi.fn();
    act(() =>
      root.render(
        createElement(TransferTaskModal, {
          task,
          targets: [wsB],
          onTransfer: vi.fn().mockResolvedValue(undefined),
          onClose: closeTransfer,
        }),
      ),
    );
    const transferDialog = host.querySelector<HTMLDialogElement>('[data-testid="transfer-task-modal"]')!;
    const selectEl = host.querySelector<HTMLSelectElement>('[data-testid="transfer-task-workspace-select"]')!;
    expect(transferDialog.open).toBe(true);
    expect(document.activeElement).toBe(selectEl);

    fireKey(selectEl, 'Escape', { isComposing: true });
    act(() => {
      transferDialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    fireKey(selectEl, 'Escape', { keyCode: 229 });
    expect(closeTransfer).not.toHaveBeenCalled();

    fireKey(selectEl, 'Escape');
    expect(closeTransfer).toHaveBeenCalledTimes(1);

    // 3. ShortcutsAboutModal ignores IME-composing Escape and closes on normal Escape
    const closeAbout = vi.fn();
    act(() => root.render(createElement(ShortcutsAboutModal, { open: true, onClose: closeAbout })));
    expect(host.querySelector('[data-testid="shortcuts-about-modal"]')).not.toBeNull();

    fireKey(window, 'Escape', { isComposing: true });
    fireKey(window, 'Escape', { keyCode: 229 });
    expect(closeAbout).not.toHaveBeenCalled();

    fireKey(window, 'Escape');
    expect(closeAbout).toHaveBeenCalledTimes(1);
  });

  it('collapses dedupWindowSeconds behind PatrolModal Advanced options disclosure by default and expands cleanly', () => {
    const wsA = makeWorkspace('ws-patrol-l3-a', 'Alpha');
    useAppStore.setState({
      locale: 'en',
      activeWorkspaceId: wsA.id,
      activeWorkspace: wsA,
      workspaces: [wsA],
    });
    act(() => root.render(createElement(PatrolModal, { open: true, onClose: vi.fn() })));

    const advToggle = host.querySelector<HTMLButtonElement>('[data-testid="patrol-modal-advanced-toggle"]')!;
    expect(advToggle.getAttribute('aria-expanded')).toBe('false');
    expect(host.querySelector('[data-testid="patrol-modal-advanced-summary"]')?.textContent).toContain(
      'Dedup window:',
    );
    expect(host.querySelector('#patrol-dedup-input')).toBeNull();
    // Wake prompt remains top-level L1/L2
    expect(host.querySelector('#patrol-prompt-textarea')).not.toBeNull();

    act(() => advToggle.click());
    expect(advToggle.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('#patrol-dedup-input')).not.toBeNull();
  });

  it('applies Windows titleBarOverlay clearance on ModalShell when non-fullscreen and clears it in fullscreen', () => {
    const prevBridge = window.twentyFourHours;
    window.twentyFourHours = { isElectron: true, platform: 'win32' } as typeof window.twentyFourHours;
    try {
      act(() => {
        useAppStore.setState({ windowFullScreen: false });
        root.render(
          createElement(
            ModalShell,
            { open: true, onClose: vi.fn(), testId: 'win-modal', ariaLabel: 'Win modal' },
            createElement('div', null, 'Body'),
          ),
        );
      });
      const modal = host.querySelector<HTMLElement>('[data-testid="win-modal"]')!;
      expect(modal.dataset.winTitlebarOverlayOffset).toBe('top');
      expect(modal.classList.contains('win-drawer-overlay-offset')).toBe(true);
      expect(modal.classList.contains('inset-0')).toBe(false);

      act(() => useAppStore.setState({ windowFullScreen: true }));
      expect(modal.dataset.winTitlebarOverlayOffset).toBe('none');
      expect(modal.classList.contains('win-drawer-overlay-offset')).toBe(false);
      expect(modal.classList.contains('inset-0')).toBe(true);
    } finally {
      window.twentyFourHours = prevBridge;
    }
  });

  it('defines unified focus-ring tokens and utilities in index.css with forced-colors support', () => {
    const rendererRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const css = readFileSync(join(rendererRoot, 'src/index.css'), 'utf8');
    expect(css).toContain('--focus-ring-color:');
    expect(css).toContain('--focus-ring-width:');
    expect(css).toContain('--focus-ring-offset:');
    expect(css).toContain('.focus-ring:focus-visible');
    expect(css).toContain('.focus-ring-inset:focus-visible');
    expect(css).toContain('outline-color: Highlight');
  });
});
