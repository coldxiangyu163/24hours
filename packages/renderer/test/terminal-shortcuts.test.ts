// @vitest-environment jsdom
import type {
  PaneConfig,
  PaneRuntimeState,
  WorkspaceConfig,
  WorkspaceSnapshotResponse,
} from '@24hours/shared';
import { Terminal } from '@xterm/xterm';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App, resolveGlobalAppShortcut as resolveFromApp } from '../src/App';
import { apiClient } from '../src/api/client';
import { wsClient } from '../src/api/ws';
import { decideTerminalKeyEvent } from '../src/components/panes/TerminalView';
import { resetWorkspaceSync, useAppStore } from '../src/store/appStore';
import {
  isImeComposingEvent,
  resolveGlobalAppShortcut,
  type ShortcutKeyEventLike,
} from '../src/utils/shortcuts';

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

const defaults: Omit<ShortcutKeyEventLike, 'key'> = {
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  isComposing: false,
};

function keyEvent(
  key: string,
  overrides: Partial<ShortcutKeyEventLike> = {},
): ShortcutKeyEventLike {
  return { ...defaults, key, ...overrides };
}

describe('Task #30: global shortcut single source of truth & TerminalView key decision', () => {
  it('re-exports resolveGlobalAppShortcut from App.tsx and handles IME composition safely', () => {
    expect(resolveFromApp).toBe(resolveGlobalAppShortcut);
    expect(isImeComposingEvent({ isComposing: true })).toBe(true);
    expect(isImeComposingEvent({ keyCode: 229 })).toBe(true);
    expect(isImeComposingEvent({ key: 'Process' })).toBe(true);
    expect(isImeComposingEvent({ isComposing: false, keyCode: 75, key: 'k' })).toBe(false);

    // IME composing events must never trigger global shortcuts or be blocked from xterm
    for (const imeEvt of [
      keyEvent('k', { ctrlKey: true, isComposing: true }),
      keyEvent('1', { ctrlKey: true, keyCode: 229 }),
      keyEvent('Process', { ctrlKey: true, keyCode: 229 }),
      keyEvent('f', { ctrlKey: true, isComposing: true }),
    ]) {
      expect(resolveGlobalAppShortcut(imeEvt)).toBeNull();
      expect(decideTerminalKeyEvent(imeEvt, false)).toBe('passthrough');
      expect(decideTerminalKeyEvent(imeEvt, true)).toBe('passthrough');
    }
  });

  it('delegates global shortcuts on Linux/Windows and keeps macOS strictly Cmd-only so Ctrl+* stays in PTY', () => {
    const ctrlChords: ShortcutKeyEventLike[] = [
      ...Array.from({ length: 9 }, (_, i) => keyEvent(String(i + 1), { ctrlKey: true })),
      keyEvent('k', { ctrlKey: true }),
      keyEvent(',', { ctrlKey: true }),
      keyEvent('B', { ctrlKey: true, shiftKey: true }),
      keyEvent('K', { ctrlKey: true, shiftKey: true }),
      keyEvent('Z', { ctrlKey: true, shiftKey: true }),
      keyEvent('D', { ctrlKey: true, shiftKey: true }),
      keyEvent('E', { ctrlKey: true, shiftKey: true }),
      keyEvent('A', { ctrlKey: true, shiftKey: true }),
    ];
    const cmdChords: ShortcutKeyEventLike[] = [
      ...Array.from({ length: 9 }, (_, i) => keyEvent(String(i + 1), { metaKey: true })),
      keyEvent('K', { metaKey: true }),
      keyEvent(',', { metaKey: true }),
      keyEvent('b', { metaKey: true, shiftKey: true }),
      keyEvent('k', { metaKey: true, shiftKey: true }),
      keyEvent('z', { metaKey: true, shiftKey: true }),
      keyEvent('d', { metaKey: true, shiftKey: true }),
      keyEvent('e', { metaKey: true, shiftKey: true }),
      keyEvent('a', { metaKey: true, shiftKey: true }),
    ];
    const altChords: ShortcutKeyEventLike[] = [
      ...Array.from({ length: 9 }, (_, i) => keyEvent(String(i + 1), { altKey: true })),
      keyEvent('[', { altKey: true }),
      keyEvent(']', { altKey: true }),
    ];

    // Linux/Windows: Ctrl+* and Meta+* both resolve & delegate cleanly
    for (const evt of [...ctrlChords, ...cmdChords, ...altChords]) {
      expect(resolveGlobalAppShortcut(evt, false)).not.toBeNull();
      expect(decideTerminalKeyEvent(evt, false)).toBe('delegate-global');
    }

    // macOS: strictly Cmd-only (metaKey && !ctrlKey); ALL Ctrl+* chords pass through to PTY
    for (const evt of ctrlChords) {
      expect(resolveGlobalAppShortcut(evt, true)).toBeNull();
      expect(decideTerminalKeyEvent(evt, true)).toBe('passthrough');
    }
    expect(resolveGlobalAppShortcut(keyEvent('k', { metaKey: true, ctrlKey: true }), true)).toBeNull();
    expect(decideTerminalKeyEvent(keyEvent('k', { metaKey: true, ctrlKey: true }), true)).toBe('passthrough');

    for (const evt of [...cmdChords, ...altChords]) {
      expect(resolveGlobalAppShortcut(evt, true)).not.toBeNull();
      expect(decideTerminalKeyEvent(evt, true)).toBe('delegate-global');
    }

    // Editable inputs/textarea/contenteditable must NOT hijack Alt+Digit or Cmd/Ctrl+Shift+Z Redo
    const inputEl = document.createElement('input');
    const textareaEl = document.createElement('textarea');
    const editableDiv = document.createElement('div');
    editableDiv.setAttribute('contenteditable', 'true');
    const xtermTextarea = document.createElement('textarea');
    xtermTextarea.classList.add('xterm-helper-textarea');

    for (const target of [inputEl, textareaEl, editableDiv]) {
      expect(resolveGlobalAppShortcut(keyEvent('2', { altKey: true, code: 'Digit2', target }), false)).toBeNull();
      expect(resolveGlobalAppShortcut(keyEvent('™', { altKey: true, code: 'Digit2', target }), true)).toBeNull();
      expect(resolveGlobalAppShortcut(keyEvent('z', { metaKey: true, shiftKey: true, target }), true)).toBeNull();
      expect(resolveGlobalAppShortcut(keyEvent('Z', { ctrlKey: true, shiftKey: true, target }), false)).toBeNull();
      expect(resolveGlobalAppShortcut(keyEvent('k', { metaKey: true, shiftKey: true, target }), true)).toBeNull();
      expect(resolveGlobalAppShortcut(keyEvent('K', { ctrlKey: true, shiftKey: true, target }), false)).toBeNull();
      expect(resolveGlobalAppShortcut(keyEvent('a', { metaKey: true, shiftKey: true, target }), true)).toBeNull();
      expect(resolveGlobalAppShortcut(keyEvent('A', { ctrlKey: true, shiftKey: true, target }), false)).toBeNull();
    }
    // xterm helper textarea stays excluded from editable-input guard so terminal shortcuts still delegate
    expect(resolveGlobalAppShortcut(keyEvent('k', { metaKey: true, shiftKey: true, target: xtermTextarea }), true)).toBe(
      'toggle-board',
    );
    expect(resolveGlobalAppShortcut(keyEvent('K', { ctrlKey: true, shiftKey: true, target: xtermTextarea }), false)).toBe(
      'toggle-board',
    );
    expect(resolveGlobalAppShortcut(keyEvent('K', { ctrlKey: true, shiftKey: true, target: xtermTextarea }), true)).toBeNull();
    expect(resolveGlobalAppShortcut(keyEvent('2', { altKey: true, code: 'Digit2', target: xtermTextarea }), false)).toEqual({
      type: 'select-workspace',
      index: 1,
    });
    expect(resolveGlobalAppShortcut(keyEvent('z', { metaKey: true, shiftKey: true, target: xtermTextarea }), true)).toBe(
      'toggle-zoom',
    );

    // macOS US layout Option+1..9 and Option+[/] produce non-ASCII `key` values with physical `code`
    const macOptionChords: Array<[string, string, ReturnType<typeof resolveGlobalAppShortcut>]> = [
      ['¡', 'Digit1', { type: 'select-workspace', index: 0 }],
      ['™', 'Digit2', { type: 'select-workspace', index: 1 }],
      ['£', 'Digit3', { type: 'select-workspace', index: 2 }],
      ['¢', 'Digit4', { type: 'select-workspace', index: 3 }],
      ['∞', 'Digit5', { type: 'select-workspace', index: 4 }],
      ['§', 'Digit6', { type: 'select-workspace', index: 5 }],
      ['¶', 'Digit7', { type: 'select-workspace', index: 6 }],
      ['•', 'Digit8', { type: 'select-workspace', index: 7 }],
      ['ª', 'Digit9', { type: 'select-workspace', index: 8 }],
      ['“', 'BracketLeft', 'prev-tab'],
      ['‘', 'BracketRight', 'next-tab'],
    ];

    for (const [key, code, expected] of macOptionChords) {
      const evt = keyEvent(key, { altKey: true, code });
      expect(resolveGlobalAppShortcut(evt)).toEqual(expected);
      expect(decideTerminalKeyEvent(evt, true)).toBe('delegate-global');
      expect(decideTerminalKeyEvent(evt, false)).toBe('delegate-global');
    }

    // AltGr (ctrlKey + altKey), Option+0, and IME composition with physical codes must remain passthrough
    for (const passthroughEvt of [
      keyEvent('²', { ctrlKey: true, altKey: true, code: 'Digit2' }),
      keyEvent('º', { altKey: true, code: 'Digit0' }),
      keyEvent('™', { altKey: true, code: 'Digit2', isComposing: true }),
      keyEvent('Process', { altKey: true, code: 'Digit2', keyCode: 229 }),
    ]) {
      expect(resolveGlobalAppShortcut(passthroughEvt)).toBeNull();
      expect(decideTerminalKeyEvent(passthroughEvt, true)).toBe('passthrough');
      expect(decideTerminalKeyEvent(passthroughEvt, false)).toBe('passthrough');
    }
  });

  it('strictly passes through native terminal control keys and preserves search, zoom, and clipboard bindings', () => {
    const terminalControlKeys: ShortcutKeyEventLike[] = [
      keyEvent('c', { ctrlKey: true }),
      keyEvent('d', { ctrlKey: true }),
      keyEvent('z', { ctrlKey: true }),
      keyEvent('l', { ctrlKey: true }),
      keyEvent('r', { ctrlKey: true }),
      keyEvent('a', { ctrlKey: true }),
      keyEvent('e', { ctrlKey: true }),
      keyEvent('u', { ctrlKey: true }),
      keyEvent('w', { ctrlKey: true }),
      keyEvent('Escape'),
      keyEvent('ArrowUp'),
      keyEvent('ArrowDown'),
      keyEvent('ArrowLeft'),
      keyEvent('ArrowRight'),
      keyEvent('Tab'),
      keyEvent('Enter'),
      keyEvent('a'),
      keyEvent('3'),
      keyEvent('['),
      keyEvent('中'),
    ];

    for (const evt of terminalControlKeys) {
      expect(resolveGlobalAppShortcut(evt)).toBeNull();
      expect(decideTerminalKeyEvent(evt, false)).toBe('passthrough');
      expect(decideTerminalKeyEvent(evt, true)).toBe('passthrough');
    }

    // Terminal search: Ctrl+F on non-Mac, Cmd+F on Mac; Ctrl+F on Mac stays passthrough (forward-char)
    expect(decideTerminalKeyEvent(keyEvent('f', { ctrlKey: true }), false)).toBe('open-search');
    expect(decideTerminalKeyEvent(keyEvent('f', { metaKey: true }), false)).toBe('open-search');
    expect(decideTerminalKeyEvent(keyEvent('f', { metaKey: true }), true)).toBe('open-search');
    expect(decideTerminalKeyEvent(keyEvent('f', { ctrlKey: true }), true)).toBe('passthrough');

    // Font zoom / reset
    expect(decideTerminalKeyEvent(keyEvent('=', { ctrlKey: true }), false)).toBe('zoom-in');
    expect(decideTerminalKeyEvent(keyEvent('+', { ctrlKey: true, shiftKey: true }), false)).toBe('zoom-in');
    expect(decideTerminalKeyEvent(keyEvent('-', { ctrlKey: true }), false)).toBe('zoom-out');
    expect(decideTerminalKeyEvent(keyEvent('_', { ctrlKey: true, shiftKey: true }), false)).toBe('zoom-out');
    expect(decideTerminalKeyEvent(keyEvent('0', { ctrlKey: true }), false)).toBe('zoom-reset');
    expect(decideTerminalKeyEvent(keyEvent('=', { metaKey: true }), true)).toBe('zoom-in');
    expect(decideTerminalKeyEvent(keyEvent('-', { metaKey: true }), true)).toBe('zoom-out');
    expect(decideTerminalKeyEvent(keyEvent('0', { metaKey: true }), true)).toBe('zoom-reset');

    // Non-Mac Ctrl+Shift+C/V copy/paste; Mac Cmd+C/V stays native passthrough
    expect(decideTerminalKeyEvent(keyEvent('C', { ctrlKey: true, shiftKey: true }), false)).toBe('copy');
    expect(decideTerminalKeyEvent(keyEvent('V', { ctrlKey: true, shiftKey: true }), false)).toBe('paste');
    expect(decideTerminalKeyEvent(keyEvent('c', { metaKey: true }), true)).toBe('passthrough');
    expect(decideTerminalKeyEvent(keyEvent('v', { metaKey: true }), true)).toBe('passthrough');
  });
});

describe('Task #30: focused xterm terminal shortcut routing end-to-end in App', () => {
  const timestamp = '2026-01-01T00:00:00.000Z';
  const paneDev: PaneConfig = {
    id: 'pane-dev',
    workspaceId: 'ws-a',
    name: 'Dev',
    role: 'dev',
    adapterId: 'shell',
    permissionScope: 'workspace-write',
    autoRestart: true,
    persistent: true,
    order: 0,
  };
  const paneReview: PaneConfig = {
    id: 'pane-rev',
    workspaceId: 'ws-a',
    name: 'Review',
    role: 'review',
    adapterId: 'shell',
    permissionScope: 'read-only',
    autoRestart: true,
    persistent: true,
    order: 1,
  };
  const paneAdvisor: PaneConfig = {
    id: 'pane-adv',
    workspaceId: 'ws-a',
    name: 'Advisor',
    role: 'advisor',
    adapterId: 'shell',
    permissionScope: 'read-only',
    autoRestart: true,
    persistent: true,
    order: 2,
  };

  function makeRuntime(pane: PaneConfig): PaneRuntimeState {
    return {
      paneId: pane.id,
      workspaceId: pane.workspaceId,
      name: pane.name,
      role: pane.role,
      adapterId: pane.adapterId,
      cwd: '/repo/a',
      status: 'idle',
      statusSource: 'manual',
      pid: 100 + pane.order,
      cols: 80,
      rows: 24,
      restartCount: 0,
      stalled: false,
    };
  }

  const workspaceA: WorkspaceConfig = {
    id: 'ws-a',
    name: 'Workspace A',
    repoPath: '/repo/a',
    defaultBranch: 'main',
    worktreeEnabled: true,
    maxReviewRounds: 2,
    draftWaitMs: 15_000,
    stallTimeoutMs: 60_000,
    verifyCommands: [],
    panes: [paneDev, paneReview, paneAdvisor],
    patrols: [],
    autoStartPanes: true,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const workspaceB: WorkspaceConfig = {
    ...workspaceA,
    id: 'ws-b',
    name: 'Workspace B',
    repoPath: '/repo/b',
    panes: [],
  };

  const snapshots: WorkspaceSnapshotResponse[] = [
    {
      workspace: workspaceA,
      panes: [paneDev, paneReview, paneAdvisor].map(makeRuntime),
      tasks: [],
      handoffs: [],
      patrols: [],
      recentPatrolRuns: [],
      alerts: [],
    },
    {
      workspace: workspaceB,
      panes: [],
      tasks: [],
      handoffs: [],
      patrols: [],
      recentPatrolRuns: [],
      alerts: [],
    },
  ];

  const originalScrollIntoView = Object.getOwnPropertyDescriptor(
    Element.prototype,
    'scrollIntoView',
  );

  let host: HTMLDivElement;
  let root: Root;

  function item<T extends HTMLElement = HTMLElement>(testId: string): T {
    const element = host.querySelector<T>(`[data-testid="${testId}"]`);
    if (!element) throw new Error(`Missing ${testId}`);
    return element;
  }

  async function dispatchKey(
    target: EventTarget,
    type: 'keydown' | 'keypress' | 'keyup',
    key: string,
    init: KeyboardEventInit = {},
  ): Promise<KeyboardEvent> {
    const event = new KeyboardEvent(type, {
      key,
      bubbles: true,
      cancelable: true,
      ...init,
    });
    await act(async () => {
      target.dispatchEvent(event);
    });
    return event;
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('matchMedia', (media: string) =>
      Object.assign(new EventTarget(), {
        media,
        matches: false,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    );
    if (!originalScrollIntoView) {
      Object.defineProperty(Element.prototype, 'scrollIntoView', {
        configurable: true,
        value: vi.fn(),
      });
    }
    vi.spyOn(wsClient, 'connect').mockImplementation(() => {});
    vi.spyOn(wsClient, 'subscribeWorkspace').mockImplementation(() => {});
    vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockImplementation(async (id) => {
      const snap = snapshots.find((s) => s.workspace.id === id);
      if (!snap) throw new Error(`Missing snapshot ${id}`);
      return snap;
    });
    vi.spyOn(apiClient, 'listWorkspaceFiles').mockResolvedValue({
      workspaceId: workspaceA.id,
      rootPath: workspaceA.repoPath,
      path: '',
      entries: [],
      truncated: false,
      generatedAt: timestamp,
    });
    vi.spyOn(apiClient, 'getWorkspaceGitChanges').mockResolvedValue({
      workspaceId: workspaceA.id,
      cwd: workspaceA.repoPath,
      branch: 'main',
      headSha: 'abc1234',
      clean: true,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
      generatedAt: timestamp,
    });
    vi.spyOn(apiClient, 'getWorkspaceGitCommits').mockResolvedValue({
      workspaceId: workspaceA.id,
      cwd: workspaceA.repoPath,
      scope: 'head',
      branch: 'main',
      headSha: 'abc1234000000000000000000000000000000000',
      commits: [],
      hasMore: false,
      generatedAt: timestamp,
    });

    resetWorkspaceSync();
    useAppStore.setState({
      ...useAppStore.getInitialState(),
      locale: 'en',
      workspaces: [workspaceA, workspaceB],
      activeWorkspaceId: workspaceA.id,
      activeWorkspace: workspaceA,
      panes: snapshots[0]!.panes,
      activeView: 'panes',
      activeWorkspaceTabId: `pane:${paneDev.id}`,
      focusedPaneId: paneDev.id,
      loadingWorkspaces: false,
      fetchHealth: vi.fn().mockResolvedValue(undefined),
      fetchAdapters: vi.fn().mockResolvedValue(undefined),
      fetchWorkspaces: vi.fn().mockResolvedValue(undefined),
    });

    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    resetWorkspaceSync();
    useAppStore.setState(useAppStore.getInitialState(), true);
    if (!originalScrollIntoView) {
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderTerminalApp() {
    await act(() => root.render(createElement(App)));
    await act(async () => { await vi.dynamicImportSettled(); });
  }

  it('routes global shortcuts from a focused xterm textarea with 0 bytes written to PTY and passes native control keys through', async () => {
    const sendInput = vi.spyOn(wsClient, 'sendInput').mockImplementation(() => {});
    const capturedHandlers: Array<(e: KeyboardEvent) => boolean> = [];
    const origAttach = Terminal.prototype.attachCustomKeyEventHandler;
    vi.spyOn(Terminal.prototype, 'attachCustomKeyEventHandler').mockImplementation(function (
      this: Terminal,
      handler: (event: KeyboardEvent) => boolean,
    ) {
      capturedHandlers.push(handler);
      return origAttach.call(this, handler);
    });

    await renderTerminalApp();

    const terminalInput = item(`terminal-pane-${paneDev.id}`).querySelector<HTMLTextAreaElement>(
      'textarea',
    );
    expect(terminalInput).not.toBeNull();
    expect(capturedHandlers.length).toBeGreaterThan(0);
    const devHandler = capturedHandlers[0]!;

    terminalInput!.focus();
    expect(document.activeElement).toBe(terminalInput);

    // 1. Ctrl+3 (historically leaked 0x1B ESC into PTY!) -> switches to tab 3 (Advisor), 0 bytes to PTY
    const ctrl3Down = await dispatchKey(terminalInput!, 'keydown', '3', {
      ctrlKey: true,
      keyCode: 51,
      which: 51,
    });
    const ctrl3Press = await dispatchKey(terminalInput!, 'keypress', '3', {
      ctrlKey: true,
      keyCode: 51,
      charCode: 51,
    });
    expect(ctrl3Down.defaultPrevented).toBe(true);
    expect(devHandler(ctrl3Down)).toBe(false);
    expect(devHandler(ctrl3Press)).toBe(false);
    expect(useAppStore.getState().activeWorkspaceTabId).toBe(`pane:${paneAdvisor.id}`);
    expect(sendInput).not.toHaveBeenCalled();

    // 2. Ctrl+1..9 (including Ctrl+5..9 which map to 0x1D..0x7F in xterm), Cmd+2, Alt+[/] -> 0 PTY bytes
    for (const digit of [5, 6, 7, 8, 9]) {
      const evt = await dispatchKey(terminalInput!, 'keydown', String(digit), {
        ctrlKey: true,
        keyCode: 48 + digit,
        which: 48 + digit,
      });
      expect(devHandler(evt)).toBe(false);
    }
    await dispatchKey(terminalInput!, 'keydown', '2', { metaKey: true, keyCode: 50 });
    expect(useAppStore.getState().activeWorkspaceTabId).toBe(`pane:${paneReview.id}`);
    await dispatchKey(terminalInput!, 'keydown', '4', { ctrlKey: true, keyCode: 52 });
    expect(useAppStore.getState().activeView).toBe('board');
    await dispatchKey(terminalInput!, 'keydown', '1', { ctrlKey: true, keyCode: 49 });
    expect(useAppStore.getState().activeView).toBe('panes');
    expect(useAppStore.getState().activeWorkspaceTabId).toBe(`pane:${paneDev.id}`);
    await dispatchKey(terminalInput!, 'keydown', ']', { altKey: true });
    expect(useAppStore.getState().activeWorkspaceTabId).toBe(`pane:${paneReview.id}`);
    await dispatchKey(terminalInput!, 'keydown', '[', { altKey: true });
    expect(useAppStore.getState().activeWorkspaceTabId).toBe(`pane:${paneDev.id}`);
    expect(sendInput).not.toHaveBeenCalled();

    // 3. Ctrl+K opens & closes Command Palette without writing to PTY or losing focus on keyup
    terminalInput!.focus();
    await dispatchKey(terminalInput!, 'keydown', 'k', { ctrlKey: true, keyCode: 75 });
    const paletteInput = item('command-palette-input');
    await vi.waitFor(() => expect(document.activeElement).toBe(paletteInput));
    await dispatchKey(terminalInput!, 'keyup', 'k', { ctrlKey: true, keyCode: 75 });
    expect(document.activeElement).toBe(paletteInput);
    await dispatchKey(paletteInput, 'keydown', 'k', { ctrlKey: true, keyCode: 75 });
    expect(host.querySelector('[data-testid="command-palette"]')).toBeNull();
    expect(sendInput).not.toHaveBeenCalled();

    // 4. Ctrl+Shift+B (sidebar), Ctrl+Shift+Z (zoom), Ctrl+Shift+D/E (companion drawer), Ctrl+, (settings)
    terminalInput!.focus();
    const initialRail = useAppStore.getState().railCollapsed;
    await dispatchKey(terminalInput!, 'keydown', 'B', { ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState().railCollapsed).toBe(!initialRail);
    await dispatchKey(terminalInput!, 'keydown', 'Z', { ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState().maximizedPaneId).toBe(paneDev.id);
    await dispatchKey(terminalInput!, 'keydown', 'Z', { ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState().maximizedPaneId).toBeNull();
    await dispatchKey(terminalInput!, 'keydown', 'D', { ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState().changesDrawerOpen).toBe(true);
    expect(useAppStore.getState().companionDrawerTab).toBe('changes');
    await dispatchKey(terminalInput!, 'keydown', 'E', { ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState().changesDrawerOpen).toBe(true);
    expect(useAppStore.getState().companionDrawerTab).toBe('files');
    await dispatchKey(terminalInput!, 'keydown', 'E', { ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState().changesDrawerOpen).toBe(false);
    await dispatchKey(terminalInput!, 'keydown', ',', { ctrlKey: true });
    expect(useAppStore.getState().activeView).toBe('settings');
    await dispatchKey(terminalInput!, 'keydown', 'K', { ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState().activeView).toBe('board');
    await dispatchKey(window, 'keydown', 'K', { ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState().activeView).toBe('panes');
    await dispatchKey(terminalInput!, 'keydown', '1', { ctrlKey: true });
    expect(useAppStore.getState().activeView).toBe('panes');
    expect(sendInput).not.toHaveBeenCalled();

    // 5. Alt+2 switches workspace and navigates to panes with 0 PTY bytes
    const selectWorkspaceSpy = vi
      .spyOn(useAppStore.getState(), 'selectWorkspace')
      .mockResolvedValue(undefined);
    useAppStore.setState({ activeView: 'board' });
    terminalInput!.focus();
    await dispatchKey(terminalInput!, 'keydown', '2', { altKey: true, keyCode: 50 });
    expect(selectWorkspaceSpy).toHaveBeenCalledWith('ws-b', { skipDraftGuard: true });
    expect(sendInput).not.toHaveBeenCalled();
    useAppStore.setState({ activeView: 'panes' });

    // 6. Terminal-local Ctrl+F search & font zoom (Ctrl+= / Ctrl+- / Ctrl+0) keep working with 0 PTY bytes
    const initialFontSize = useAppStore.getState().terminalFontSize;
    await dispatchKey(terminalInput!, 'keydown', '=', { ctrlKey: true });
    expect(useAppStore.getState().terminalFontSize).toBe(initialFontSize + 1);
    await dispatchKey(terminalInput!, 'keydown', '-', { ctrlKey: true });
    expect(useAppStore.getState().terminalFontSize).toBe(initialFontSize);
    await dispatchKey(terminalInput!, 'keydown', '+', { ctrlKey: true, shiftKey: true });
    await dispatchKey(terminalInput!, 'keydown', '0', { ctrlKey: true });
    expect(useAppStore.getState().terminalFontSize).toBe(initialFontSize);
    await dispatchKey(terminalInput!, 'keydown', 'f', { ctrlKey: true, keyCode: 70 });
    expect(host.querySelector('[data-testid="terminal-search-input"]')).not.toBeNull();
    expect(sendInput).not.toHaveBeenCalled();

    // 7. Native terminal control keys DO pass through xterm into wsClient.sendInput
    terminalInput!.focus();
    for (const [key, init, expectedByte] of [
      ['c', { ctrlKey: true, keyCode: 67 }, '\x03'],
      ['d', { ctrlKey: true, keyCode: 68 }, '\x04'],
      ['z', { ctrlKey: true, keyCode: 90 }, '\x1a'],
      ['l', { ctrlKey: true, keyCode: 76 }, '\x0c'],
      ['r', { ctrlKey: true, keyCode: 82 }, '\x12'],
      ['a', { ctrlKey: true, keyCode: 65 }, '\x01'],
      ['e', { ctrlKey: true, keyCode: 69 }, '\x05'],
      ['u', { ctrlKey: true, keyCode: 85 }, '\x15'],
      ['w', { ctrlKey: true, keyCode: 87 }, '\x17'],
      ['Escape', { keyCode: 27 }, '\x1b'],
      ['ArrowUp', { keyCode: 38 }, '\x1b[A'],
      ['Tab', { keyCode: 9 }, '\t'],
      ['Enter', { keyCode: 13 }, '\r'],
    ] as const) {
      sendInput.mockClear();
      const evt = await dispatchKey(terminalInput!, 'keydown', key, init);
      expect(devHandler(evt)).toBe(true);
      expect(sendInput).toHaveBeenCalledWith(paneDev.id, expectedByte, true);
    }

    // 8. Non-Mac Ctrl+Shift+C copies selection and Ctrl+Shift+V pastes via term.paste (0 raw control bytes)
    sendInput.mockClear();
    const readText = vi.fn().mockResolvedValue('pasted text');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText, writeText },
    });
    vi.spyOn(Terminal.prototype, 'getSelection').mockReturnValue('selected output');
    await dispatchKey(terminalInput!, 'keydown', 'C', { ctrlKey: true, shiftKey: true, keyCode: 67 });
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('selected output'));
    expect(sendInput).not.toHaveBeenCalled();

    const pasteSpy = vi.spyOn(Terminal.prototype, 'paste');
    await dispatchKey(terminalInput!, 'keydown', 'V', { ctrlKey: true, shiftKey: true, keyCode: 86 });
    await vi.waitFor(() => expect(pasteSpy).toHaveBeenCalledWith('pasted text'));
  });

  it('follows keyboard focus into the comparison terminal and keeps IME candidate keys in search', async () => {
    const sendInput = vi.spyOn(wsClient, 'sendInput').mockImplementation(() => {});
    await renderTerminalApp();
    await act(() => useAppStore.getState().setSplitComparePaneId(paneReview.id));
    const input = item(`terminal-pane-${paneReview.id}`).querySelector('textarea')!;
    await act(() => input.focus());
    expect(useAppStore.getState().focusedPaneId).toBe(paneReview.id);

    await dispatchKey(input, 'keydown', 'f', { ctrlKey: true });
    const search = item('terminal-search-input');
    expect((await dispatchKey(search, 'keydown', 'Enter', { isComposing: true })).defaultPrevented).toBe(false);
    expect((await dispatchKey(search, 'keydown', 'Escape', { keyCode: 229 })).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(search);

    const caseToggle = item('terminal-search-case');
    caseToggle.focus();
    await dispatchKey(caseToggle, 'keydown', 'Escape');
    expect(host.contains(search)).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(sendInput).not.toHaveBeenCalled();
  });

  it('does not trigger global navigation shortcuts while a blocking modal is open or during IME composition', async () => {
    await renderTerminalApp();

    const terminalInput = item(`terminal-pane-${paneDev.id}`).querySelector<HTMLTextAreaElement>(
      'textarea',
    )!;
    terminalInput.focus();

    // IME composing keydown (isComposing or keyCode 229) must not switch tabs or open palette
    await dispatchKey(terminalInput, 'keydown', '2', { ctrlKey: true, isComposing: true });
    await dispatchKey(terminalInput, 'keydown', 'k', { ctrlKey: true, keyCode: 229 });
    expect(useAppStore.getState().activeWorkspaceTabId).toBe(`pane:${paneDev.id}`);
    expect(host.querySelector('[data-testid="command-palette"]')).toBeNull();

    // Open blocking NewWorkspaceModal -> global tab/workspace/settings/palette shortcuts must not hijack behind it
    await act(async () => {
      item('new-workspace-button').click();
    });
    const modal = item('new-workspace-modal');
    const nameInput = item('workspace-repo-input');
    nameInput.focus();
    const selectWorkspaceSpy = vi
      .spyOn(useAppStore.getState(), 'selectWorkspace')
      .mockResolvedValue(undefined);

    const ctrl2 = await dispatchKey(nameInput, 'keydown', '2', { ctrlKey: true, keyCode: 50 });
    const ctrlComma = await dispatchKey(nameInput, 'keydown', ',', { ctrlKey: true });
    const alt2 = await dispatchKey(nameInput, 'keydown', '2', { altKey: true, code: 'Digit2', keyCode: 50 });
    const ctrlK = await dispatchKey(nameInput, 'keydown', 'k', { ctrlKey: true, keyCode: 75 });
    const redo = await dispatchKey(nameInput, 'keydown', 'z', { metaKey: true, shiftKey: true, keyCode: 90 });

    // App.tsx must NOT call preventDefault when blocked by modal or editable input focus
    expect(ctrl2.defaultPrevented).toBe(false);
    expect(ctrlComma.defaultPrevented).toBe(false);
    expect(alt2.defaultPrevented).toBe(false);
    expect(ctrlK.defaultPrevented).toBe(false);
    expect(redo.defaultPrevented).toBe(false);

    expect(host.contains(modal)).toBe(true);
    expect(useAppStore.getState().activeWorkspaceTabId).toBe(`pane:${paneDev.id}`);
    expect(useAppStore.getState().activeView).toBe('panes');
    expect(selectWorkspaceSpy).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="command-palette"]')).toBeNull();
  });

  it('delegates macOS US-layout Option+1..9 and Option+[/] via physical code with 0 bytes written to PTY', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    const sendInput = vi.spyOn(wsClient, 'sendInput').mockImplementation(() => {});
    const capturedHandlers: Array<(e: KeyboardEvent) => boolean> = [];
    const origAttach = Terminal.prototype.attachCustomKeyEventHandler;
    vi.spyOn(Terminal.prototype, 'attachCustomKeyEventHandler').mockImplementation(function (
      this: Terminal,
      handler: (event: KeyboardEvent) => boolean,
    ) {
      capturedHandlers.push(handler);
      return origAttach.call(this, handler);
    });

    await renderTerminalApp();

    const terminalInput = item(`terminal-pane-${paneDev.id}`).querySelector<HTMLTextAreaElement>(
      'textarea',
    )!;
    const devHandler = capturedHandlers[0]!;
    terminalInput.focus();

    const selectWorkspaceSpy = vi
      .spyOn(useAppStore.getState(), 'selectWorkspace')
      .mockResolvedValue(undefined);

    const macOptionChords: Array<[string, string]> = [
      ['¡', 'Digit1'],
      ['™', 'Digit2'],
      ['£', 'Digit3'],
      ['¢', 'Digit4'],
      ['∞', 'Digit5'],
      ['§', 'Digit6'],
      ['¶', 'Digit7'],
      ['•', 'Digit8'],
      ['ª', 'Digit9'],
      ['‘', 'BracketRight'],
      ['“', 'BracketLeft'],
    ];

    for (const [key, code] of macOptionChords) {
      const down = await dispatchKey(terminalInput, 'keydown', key, { altKey: true, code });
      const press = await dispatchKey(terminalInput, 'keypress', key, { altKey: true, code });
      expect(down.defaultPrevented).toBe(true);
      expect(devHandler(down)).toBe(false);
      expect(devHandler(press)).toBe(false);
    }

    expect(selectWorkspaceSpy).toHaveBeenCalledWith('ws-b', { skipDraftGuard: true });
    expect(useAppStore.getState().activeWorkspaceTabId).toBe(`pane:${paneDev.id}`);
    expect(sendInput).not.toHaveBeenCalled();

    // Verify Option+] advances tab and Option+[ moves back with real macOS key/code pairs
    await dispatchKey(terminalInput, 'keydown', '‘', { altKey: true, code: 'BracketRight' });
    expect(useAppStore.getState().activeWorkspaceTabId).toBe(`pane:${paneReview.id}`);
    await dispatchKey(terminalInput, 'keydown', '“', { altKey: true, code: 'BracketLeft' });
    expect(useAppStore.getState().activeWorkspaceTabId).toBe(`pane:${paneDev.id}`);
    expect(sendInput).not.toHaveBeenCalled();
  });

  it('keeps focus and input inside the mobile navigation drawer on Ctrl+3 while still allowing Ctrl+K to open the command palette', async () => {
    const sendInput = vi.spyOn(wsClient, 'sendInput').mockImplementation(() => {});

    await act(async () => {
      root.render(createElement(App));
    });

    await act(async () => {
      item('mobile-nav-toggle').click();
    });
    await act(async () => { await vi.dynamicImportSettled(); });
    const drawer = item('sidebar-rail');
    const closeBtn = item('mobile-nav-close');
    expect(drawer.getAttribute('role')).toBe('dialog');
    expect(drawer.getAttribute('aria-modal')).toBe('true');
    expect(item(`terminal-pane-${paneDev.id}`).closest('[inert]')).toBeTruthy();
    expect(document.activeElement).toBe(closeBtn);

    // Ctrl+3 MUST NOT switch background tabs or move focus into the background terminal
    await dispatchKey(closeBtn, 'keydown', '3', { ctrlKey: true, keyCode: 51 });
    expect(useAppStore.getState().activeWorkspaceTabId).toBe(`pane:${paneDev.id}`);
    expect(drawer.getAttribute('aria-modal')).toBe('true');
    expect(drawer.contains(document.activeElement)).toBe(true);

    // Subsequent typing remains in the drawer and never leaks to the background PTY
    await dispatchKey(document.activeElement!, 'keydown', 'q', { keyCode: 81 });
    expect(sendInput).not.toHaveBeenCalled();

    // Ctrl+K retains the explicit exception to replace the mobile nav drawer with the command palette
    await dispatchKey(document.activeElement!, 'keydown', 'k', { ctrlKey: true, keyCode: 75 });
    expect(item('command-palette')).toBeTruthy();
    expect(drawer.getAttribute('aria-modal')).toBeNull();
    expect(sendInput).not.toHaveBeenCalled();
  });

  it('blocks Electron bridge.onNavigate("settings") while a modal dialog is visible and navigates once closed', async () => {
    let onNavigateCallback: ((view: string) => void) | undefined;
    const originalBridge = window.twentyFourHours;
    Object.defineProperty(window, 'twentyFourHours', {
      configurable: true,
      value: {
        onNavigate: (cb: (view: string) => void) => {
          onNavigateCallback = cb;
          return vi.fn();
        },
      },
    });

    try {
      await act(async () => {
        root.render(createElement(App));
      });
      expect(onNavigateCallback).toBeTypeOf('function');

      // Open blocking NewWorkspaceModal -> IPC navigate('settings') must be suppressed
      await act(async () => {
        item('new-workspace-button').click();
      });
      expect(item('new-workspace-modal').getAttribute('aria-modal')).toBe('true');

      await act(async () => {
        onNavigateCallback?.('settings');
      });
      expect(useAppStore.getState().activeView).toBe('panes');

      // Close modal -> IPC navigate('settings') succeeds normally
      await dispatchKey(window, 'keydown', 'Escape', { keyCode: 27 });
      expect(host.querySelector('[data-testid="new-workspace-modal"]')).toBeNull();

      await act(async () => {
        onNavigateCallback?.('settings');
      });
      expect(useAppStore.getState().activeView).toBe('settings');
    } finally {
      Object.defineProperty(window, 'twentyFourHours', {
        configurable: true,
        value: originalBridge,
      });
    }
  });

  it('injects shell-escaped local paths on terminal image paste & file drop without auto-Enter and preserves plain-text paste', async () => {
    const readClipboardAttachments = vi.fn().mockResolvedValue([
      {
        id: 'att_clip',
        path: "/tmp/my shots/bob's $(id).png",
        name: "bob's $(id).png",
        kind: 'image' as const,
        mimeType: 'image/png',
        sizeBytes: 128,
        source: 'clipboard' as const,
      },
    ]);
    const droppedPaths = ['/tmp/plain.log', '/tmp/space dir/a;b.txt'];
    const getPathForFile = vi.fn((file: File) => (file as unknown as { __localPath?: string }).__localPath ?? '');
    const inspectAttachmentPaths = vi.fn().mockResolvedValue(
      droppedPaths.map((p, i) => ({
        id: `att_drop_${i}`,
        path: p,
        name: p.split('/').at(-1)!,
        kind: 'file' as const,
        sizeBytes: 64,
        source: 'local' as const,
      })),
    );
    const sendInput = vi.spyOn(wsClient, 'sendInput').mockImplementation(() => {});

    const originalBridge = window.twentyFourHours;
    Object.defineProperty(window, 'twentyFourHours', {
      configurable: true,
      value: {
        isElectron: true,
        platform: 'linux',
        readClipboardAttachments,
        getPathForFile,
        inspectAttachmentPaths,
      },
    });
    useAppStore.setState({
      daemonInfo: { embedded: true, mode: 'embedded' },
    });

    try {
      await act(async () => {
        root.render(createElement(App));
      });

      const terminalPane = item(`terminal-pane-${paneDev.id}`);
      const wrapper = terminalPane.parentElement!;
      const textarea = terminalPane.querySelector<HTMLTextAreaElement>('textarea')!;
      expect(textarea).not.toBeNull();

      // 1. Plain-text paste passes untouched straight through to xterm (never calls Electron clipboard IPC)
      const textPaste = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(textPaste, 'clipboardData', {
        value: {
          items: [{ kind: 'string', type: 'text/plain' }],
          files: [],
          getData: (type: string) => (type === 'text/plain' ? 'echo hello' : ''),
        },
      });
      await act(async () => {
        textarea.dispatchEvent(textPaste);
      });
      expect(readClipboardAttachments).not.toHaveBeenCalled();
      expect(sendInput).toHaveBeenLastCalledWith(paneDev.id, 'echo hello', true);

      // 2. Image paste intercepts before xterm and injects POSIX-escaped local path without \r
      const imgPaste = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(imgPaste, 'clipboardData', {
        value: {
          items: [{ kind: 'file', type: 'image/png' }],
          files: [],
          getData: () => '',
        },
      });
      await act(async () => {
        textarea.dispatchEvent(imgPaste);
        await Promise.resolve();
      });
      expect(imgPaste.defaultPrevented).toBe(true);
      expect(readClipboardAttachments).toHaveBeenCalledTimes(1);
      expect(sendInput).toHaveBeenLastCalledWith(
        paneDev.id,
        "'/tmp/my shots/bob'\\''s $(id).png'",
        true,
      );
      expect(sendInput.mock.lastCall?.[1]).not.toMatch(/[\r\n]/);

      // 3. Non-file drag does not trigger overlay or intercept
      const textDrag = new Event('dragenter', { bubbles: true, cancelable: true });
      Object.defineProperty(textDrag, 'dataTransfer', {
        value: { types: ['text/plain'], files: [] },
      });
      await act(async () => {
        wrapper.dispatchEvent(textDrag);
      });
      expect(host.querySelector('[data-testid="terminal-drop-overlay"]')).toBeNull();

      // 4. File drag shows overlay and drop injects space-separated escaped local paths (no \r)
      const fileA = Object.assign(new File(['a'], 'plain.log'), { __localPath: droppedPaths[0] });
      const fileB = Object.assign(new File(['b'], 'a;b.txt'), { __localPath: droppedPaths[1] });
      const dragEnter = new Event('dragenter', { bubbles: true, cancelable: true });
      Object.defineProperty(dragEnter, 'dataTransfer', {
        value: { types: ['Files'], files: [fileA, fileB] },
      });
      await act(async () => {
        wrapper.dispatchEvent(dragEnter);
      });
      expect(host.querySelector('[data-testid="terminal-drop-overlay"]')).not.toBeNull();

      const dropEvent = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(dropEvent, 'dataTransfer', {
        value: { types: ['Files'], files: [fileA, fileB] },
      });
      await act(async () => {
        wrapper.dispatchEvent(dropEvent);
        await Promise.resolve();
      });
      expect(dropEvent.defaultPrevented).toBe(true);
      expect(host.querySelector('[data-testid="terminal-drop-overlay"]')).toBeNull();
      expect(inspectAttachmentPaths).toHaveBeenCalledWith(droppedPaths);
      expect(sendInput).toHaveBeenLastCalledWith(
        paneDev.id,
        "/tmp/plain.log '/tmp/space dir/a;b.txt'",
        true,
      );
      expect(sendInput.mock.lastCall?.[1]).not.toMatch(/[\r\n]/);
    } finally {
      Object.defineProperty(window, 'twentyFourHours', {
        configurable: true,
        value: originalBridge,
      });
    }
  });
});
