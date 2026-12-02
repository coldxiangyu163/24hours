// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, createElement, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task, WorkspaceConfig } from '@24hours/shared';
import { TransferTaskModal } from '../src/components/board/TransferTaskModal';
import { DrawerShell } from '../src/components/common/DrawerShell';
import { ModalShell } from '../src/components/common/ModalShell';
import { getOverlayStackDepth } from '../src/components/common/overlayStack';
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

    // Shift+Tab from first wraps to last
    act(() => btn1.focus());
    fireKey(btn1, 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(btn3);

    // Tab from last wraps to first
    fireKey(btn3, 'Tab');
    expect(document.activeElement).toBe(btn1);

    // Escape closes and restores focus to trigger
    fireKey(btn1, 'Escape');
    expect(host.querySelector('[data-testid="trap-modal"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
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
