// @vitest-environment jsdom
import type { PaneConfig, WorkspaceConfig } from '@24hours/shared';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { apiClient } from '../src/api/client';
import { wsClient } from '../src/api/ws';
import { CommandPalette } from '../src/components/layout/CommandPalette';
import { ShortcutsAboutModal } from '../src/components/layout/ShortcutsAboutModal';
import { decideTerminalKeyEvent } from '../src/components/panes/TerminalView';
import { SettingsView } from '../src/components/settings/SettingsView';
import { resetWorkspaceSync, useAppStore } from '../src/store/appStore';
import {
  SHORTCUT_OVERRIDES_STORAGE_KEY,
  isShortcutRecordingActive,
  loadShortcutOverrides,
  parseRecordedShortcutEvent,
  resolveGlobalAppShortcut,
  type ShortcutKeyEventLike,
} from '../src/utils/shortcuts';
import { DEFAULT_UI_FONT_SIZE } from '../src/utils/uiFontSize';

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

const baseEvt: Omit<ShortcutKeyEventLike, 'key'> = {
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  isComposing: false,
};

function keyEvt(
  key: string,
  overrides: Partial<ShortcutKeyEventLike> = {},
): ShortcutKeyEventLike {
  return { ...baseEvt, key, ...overrides };
}

const timestamp = '2026-01-01T00:00:00.000Z';
const samplePane: PaneConfig = {
  id: 'pane-dev',
  workspaceId: 'ws-1',
  name: 'Dev',
  role: 'dev',
  adapterId: 'shell',
  permissionScope: 'workspace-write',
  autoRestart: false,
  persistent: true,
  order: 0,
};
const sampleWorkspace: WorkspaceConfig = {
  id: 'ws-1',
  name: 'Shortcuts Studio',
  repoPath: '/tmp/shortcuts-studio',
  defaultBranch: 'main',
  worktreeEnabled: false,
  mergeAuthority: 'human',
  maxReviewRounds: 2,
  draftWaitMs: 3000,
  stallTimeoutMs: 60_000,
  autoStartPanes: false,
  verifyCommands: [],
  panes: [samplePane],
  patrols: [],
  createdAt: timestamp,
  updatedAt: timestamp,
};

describe('Task #99: new global shortcuts, three-platform parity & terminal passthrough', () => {
  it('resolves all newly added global commands across linux, win32, and darwin while protecting PTY keys', () => {
    const cases: Array<[string, string, ReturnType<typeof resolveGlobalAppShortcut>, boolean]> = [
      ['L', 'KeyL', 'panes', false],
      ['K', 'KeyK', 'toggle-board', false],
      ['P', 'KeyP', 'patrols', false],
      ['n', 'KeyN', 'new-task', true],
      ['M', 'KeyM', 'new-patrol', false],
      ['O', 'KeyO', 'new-workspace', false],
      ['G', 'KeyG', 'open-commits', false],
      ['=', 'Equal', 'ui-font-increase', true],
      ['-', 'Minus', 'ui-font-decrease', true],
      ['0', 'Digit0', 'ui-font-reset', true],
    ];

    for (const [key, code, expected, usesAlt] of cases) {
      const linuxWinEvt = keyEvt(key, {
        code,
        ctrlKey: true,
        shiftKey: !usesAlt,
        altKey: usesAlt,
      });
      const macKey = usesAlt
        ? code === 'Equal'
          ? '≠'
          : code === 'Minus'
            ? '–'
            : code === 'Digit0'
              ? 'º'
              : 'Dead'
        : key.toLowerCase();
      const macEvt = keyEvt(macKey, {
        code,
        metaKey: true,
        shiftKey: !usesAlt,
        altKey: usesAlt,
      });

      // Linux / Windows: Ctrl works & terminal delegates cleanly without PTY leakage
      expect(resolveGlobalAppShortcut(linuxWinEvt, false)).toBe(expected);
      expect(decideTerminalKeyEvent(linuxWinEvt, false)).toBe('delegate-global');

      // macOS: strictly Cmd (physical code matches Option symbols like ≠/–/º); Ctrl+* passes through to PTY
      expect(resolveGlobalAppShortcut(macEvt, true)).toBe(expected);
      expect(decideTerminalKeyEvent(macEvt, true)).toBe('delegate-global');
      expect(resolveGlobalAppShortcut(linuxWinEvt, true)).toBeNull();
      expect(decideTerminalKeyEvent(linuxWinEvt, true)).toBe('passthrough');
    }

    // Native single-Ctrl terminal PTY chords and terminal font zoom remain untouched
    for (const ptyEvt of [
      keyEvt('l', { code: 'KeyL', ctrlKey: true }),
      keyEvt('p', { code: 'KeyP', ctrlKey: true }),
      keyEvt('n', { code: 'KeyN', ctrlKey: true }),
      keyEvt('m', { code: 'KeyM', ctrlKey: true }),
      keyEvt('o', { code: 'KeyO', ctrlKey: true }),
      keyEvt('g', { code: 'KeyG', ctrlKey: true }),
      keyEvt('c', { code: 'KeyC', ctrlKey: true }),
      keyEvt('d', { code: 'KeyD', ctrlKey: true }),
      keyEvt('r', { code: 'KeyR', ctrlKey: true }),
    ]) {
      expect(resolveGlobalAppShortcut(ptyEvt, false)).toBeNull();
      expect(decideTerminalKeyEvent(ptyEvt, false)).toBe('passthrough');
      expect(decideTerminalKeyEvent(ptyEvt, true)).toBe('passthrough');
    }

    // Terminal font zoom (Mod+=/-/0 and Ctrl++) does NOT collide with UI font zoom (Alt+Mod+=/-/0)
    expect(decideTerminalKeyEvent(keyEvt('=', { code: 'Equal', ctrlKey: true }), false)).toBe('zoom-in');
    expect(decideTerminalKeyEvent(keyEvt('+', { code: 'Equal', ctrlKey: true, shiftKey: true }), false)).toBe('zoom-in');
    expect(decideTerminalKeyEvent(keyEvt('-', { code: 'Minus', ctrlKey: true }), false)).toBe('zoom-out');
    expect(decideTerminalKeyEvent(keyEvt('0', { code: 'Digit0', ctrlKey: true }), false)).toBe('zoom-reset');

    // AltGr on European keyboards is never hijacked
    expect(
      resolveGlobalAppShortcut(
        keyEvt('}', {
          code: 'Digit0',
          ctrlKey: true,
          altKey: true,
          getModifierState: (mod) => mod === 'AltGraph',
        }),
        false,
      ),
    ).toBeNull();

    // Editable inputs are protected from new view/create/commits chords, while xterm helper textarea delegates
    const input = document.createElement('input');
    const xtermTextarea = document.createElement('textarea');
    xtermTextarea.classList.add('xterm-helper-textarea');
    for (const [key, code, expected, usesAlt] of [
      ['L', 'KeyL', 'panes', false],
      ['P', 'KeyP', 'patrols', false],
      ['n', 'KeyN', 'new-task', true],
      ['M', 'KeyM', 'new-patrol', false],
      ['O', 'KeyO', 'new-workspace', false],
      ['G', 'KeyG', 'open-commits', false],
    ] as const) {
      expect(
        resolveGlobalAppShortcut(
          keyEvt(key, { code, ctrlKey: true, shiftKey: !usesAlt, altKey: usesAlt, target: input }),
          false,
        ),
      ).toBeNull();
      expect(
        resolveGlobalAppShortcut(
          keyEvt(key, { code, ctrlKey: true, shiftKey: !usesAlt, altKey: usesAlt, target: xtermTextarea }),
          false,
        ),
      ).toBe(expected);
    }

    // Custom overrides apply to both resolveGlobalAppShortcut and decideTerminalKeyEvent
    const customOverrides = {
      new_task: { code: 'KeyJ', mod: true, shift: true },
      live_panes: null,
    } as const;
    expect(resolveGlobalAppShortcut(keyEvt('n', { code: 'KeyN', ctrlKey: true, altKey: true }), false, customOverrides)).toBeNull();
    expect(resolveGlobalAppShortcut(keyEvt('J', { code: 'KeyJ', ctrlKey: true, shiftKey: true }), false, customOverrides)).toBe('new-task');
    expect(decideTerminalKeyEvent(keyEvt('J', { code: 'KeyJ', ctrlKey: true, shiftKey: true }), false, customOverrides)).toBe('delegate-global');
    expect(resolveGlobalAppShortcut(keyEvt('L', { code: 'KeyL', ctrlKey: true, shiftKey: true }), false, customOverrides)).toBeNull();
  });

  it('parses recording events cleanly on macOS vs Linux/Windows including Esc, Backspace, IME, AltGraph, and Ctrl-on-Mac guard', () => {
    expect(parseRecordedShortcutEvent(keyEvt('Shift', { shiftKey: true }), false)).toEqual({ kind: 'ignore' });
    expect(parseRecordedShortcutEvent(keyEvt('a', { isComposing: true }), false)).toEqual({ kind: 'ignore' });
    expect(
      parseRecordedShortcutEvent(
        keyEvt('€', {
          code: 'KeyE',
          ctrlKey: true,
          altKey: true,
          getModifierState: (mod) => mod === 'AltGraph',
        }),
        false,
      ),
    ).toEqual({ kind: 'ignore' });
    expect(parseRecordedShortcutEvent(keyEvt('Escape'), false)).toEqual({ kind: 'cancel' });
    expect(parseRecordedShortcutEvent(keyEvt('Backspace'), false)).toEqual({ kind: 'clear' });
    expect(parseRecordedShortcutEvent(keyEvt('Delete'), false)).toEqual({ kind: 'clear' });
    expect(parseRecordedShortcutEvent(keyEvt('j', { code: 'KeyJ', ctrlKey: true, shiftKey: true }), true)).toEqual({
      kind: 'ctrl-on-mac',
    });
    expect(parseRecordedShortcutEvent(keyEvt('≠', { code: 'Equal', metaKey: true, altKey: true }), true)).toEqual({
      kind: 'binding',
      binding: { code: 'Equal', mod: true, alt: true },
    });
  });
});

describe('Task #99: Settings → Shortcuts UI, recording, validation, conflict resolution & live sync', () => {
  let host: HTMLDivElement;
  let root: Root;

  const byId = <T extends HTMLElement = HTMLElement>(id: string): T => {
    const el = host.querySelector<T>(`[data-testid="${id}"]`);
    if (!el) throw new Error(`Missing testid: ${id}`);
    return el;
  };
  const q = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
    host.querySelector<T>(`[data-testid="${id}"]`);

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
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
    if (!Element.prototype.scrollIntoView) {
      Object.defineProperty(Element.prototype, 'scrollIntoView', {
        configurable: true,
        value: vi.fn(),
      });
    }
    window.localStorage.clear();
    resetWorkspaceSync();
    vi.spyOn(wsClient, 'connect').mockImplementation(() => {});
    vi.spyOn(wsClient, 'disconnect').mockImplementation(() => {});
    vi.spyOn(wsClient, 'subscribeWorkspace').mockImplementation(() => {});
    vi.spyOn(wsClient, 'onStatus').mockReturnValue(() => {});
    vi.spyOn(wsClient, 'onEvent').mockReturnValue(() => {});
    vi.spyOn(apiClient, 'getHealth').mockResolvedValue({ ok: true, version: '0.1.0', uptimeSec: 1, workspaces: 1, runningPanes: 0 });
    vi.spyOn(apiClient, 'getAdapters').mockResolvedValue({ adapters: [] });
    vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValue({ workspaces: [sampleWorkspace], summaries: [] });
    vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockResolvedValue({
      workspace: sampleWorkspace,
      panes: [],
      tasks: [],
      handoffs: [],
      patrols: [],
      recentPatrolRuns: [],
      alerts: [],
    });
    vi.spyOn(apiClient, 'getWorkspaceGitChanges').mockResolvedValue({
      workspaceId: sampleWorkspace.id,
      cwd: sampleWorkspace.repoPath,
      branch: 'main',
      headSha: 'abc1234',
      clean: true,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
      generatedAt: timestamp,
    });
    vi.spyOn(apiClient, 'listWorkspaceFiles').mockResolvedValue({
      workspaceId: sampleWorkspace.id,
      rootPath: sampleWorkspace.repoPath,
      path: '',
      entries: [],
      truncated: false,
      generatedAt: timestamp,
    });
    vi.spyOn(apiClient, 'getWorkspaceGitCommits').mockResolvedValue({
      workspaceId: sampleWorkspace.id,
      cwd: sampleWorkspace.repoPath,
      scope: 'head',
      branch: 'main',
      headSha: 'abc1234000000000000000000000000000000000',
      commits: [],
      hasMore: false,
      generatedAt: timestamp,
    });
    useAppStore.setState({
      locale: 'zh-CN',
      theme: 'dark',
      activeView: 'settings',
      settingsTab: 'shortcuts',
      activeWorkspaceId: sampleWorkspace.id,
      activeWorkspace: sampleWorkspace,
      workspaces: [sampleWorkspace],
      panes: [],
      tasks: [],
      patrols: [],
      alerts: [],
      shortcutOverrides: {},
      shortcutsModalOpen: false,
      newWorkspaceModalOpen: false,
      changesDrawerOpen: false,
      companionDrawerTab: 'changes',
      uiFontSize: DEFAULT_UI_FONT_SIZE,
      terminalFontSize: 14,
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    host?.remove();
    window.localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('places Shortcuts tab directly after General, renders 4 groups, and filters accurately', async () => {
    await act(async () => {
      root.render(createElement(SettingsView));
    });

    // Desktop rail places Shortcuts right after General inside App group
    const desktopTabs = Array.from(host.querySelectorAll<HTMLElement>('aside [data-testid^="settings-tab-"]')).map(
      (el) => el.dataset.testid,
    );
    expect(desktopTabs.slice(0, 3)).toEqual([
      'settings-tab-general',
      'settings-tab-shortcuts',
      'settings-tab-workspaces',
    ]);

    expect(byId('shortcuts-section')).toBeTruthy();
    expect(byId('shortcuts-group-views')).toBeTruthy();
    expect(byId('shortcuts-group-create')).toBeTruthy();
    expect(byId('shortcuts-group-workspace')).toBeTruthy();
    expect(byId('shortcuts-group-fixed')).toBeTruthy();
    expect(q('shortcuts-reset-all')).toBeNull();

    // Check key default labels in Chinese
    expect(byId('shortcut-bind-live_panes').textContent).toBe('Ctrl+Shift+L');
    expect(byId('shortcut-bind-kanban_board').textContent).toBe('Ctrl+Shift+K');
    expect(byId('shortcut-bind-patrols_view').textContent).toBe('Ctrl+Shift+P');
    expect(byId('shortcut-bind-new_task').textContent).toBe('Ctrl+Alt+N');
    // 录制键是共用的开关按钮（焦点样式由组件统一），搜索框是共用的 SearchInput
    expect(byId('shortcut-bind-new_task').getAttribute('aria-pressed')).toBe('false');
    expect(byId('shortcut-bind-new_task').dataset.state).toBe('unchecked');
    expect(byId<HTMLInputElement>('shortcuts-search').type).toBe('search');
    expect(byId('shortcuts-search').closest('[data-state]')?.getAttribute('data-state')).toBe('empty');
    expect(byId('shortcut-bind-new_patrol').textContent).toBe('Ctrl+Shift+M');
    expect(byId('shortcut-bind-new_workspace').textContent).toBe('Ctrl+Shift+O');
    expect(byId('shortcut-bind-open_commits_drawer').textContent).toBe('Ctrl+Shift+G');
    expect(byId('shortcut-bind-ui_font_increase').textContent).toBe('Ctrl+Alt+=');
    expect(byId('shortcut-bind-ui_font_decrease').textContent).toBe('Ctrl+Alt+-');
    expect(byId('shortcut-bind-ui_font_reset').textContent).toBe('Ctrl+Alt+0');

    // Search filters by command name or key chord; non-matching query shows empty state + reset
    const search = byId<HTMLInputElement>('shortcuts-search');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(search, 'Ctrl+Alt+=');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(q('shortcut-row-ui_font_increase')).not.toBeNull();
    expect(q('shortcut-row-new_task')).toBeNull();
    expect(q('shortcuts-group-create')).toBeNull();

    await act(async () => {
      setValue.call(search, 'no-such-command-xyz');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(byId('shortcuts-empty')).toBeTruthy();
    await act(async () => {
      byId('shortcuts-empty-reset').click();
    });
    expect(q('shortcuts-empty')).toBeNull();
    expect(byId('shortcuts-group-create')).toBeTruthy();
  });

  it('supports inline recording, safety validation, conflict replace/cancel, unbind, reset, localStorage persistence, and live sync across CommandPalette & ShortcutsAboutModal', async () => {
    await act(async () => {
      root.render(
        createElement(
          'div',
          null,
          createElement(SettingsView),
          createElement(CommandPalette, {
            open: true,
            onClose: vi.fn(),
            onNewTask: vi.fn(),
            onNewPatrol: vi.fn(),
          }),
          createElement(ShortcutsAboutModal, { open: true, onClose: vi.fn() }),
        ),
      );
    });

    // Verify all newly added badges render in CommandPalette from single source
    expect(byId('command-item-view-panes').querySelector('kbd')?.textContent).toBe('Ctrl+Shift+L');
    expect(byId('command-item-view-board').querySelector('kbd')?.textContent).toBe('Ctrl+Shift+K');
    expect(byId('command-item-view-patrols').querySelector('kbd')?.textContent).toBe('Ctrl+Shift+P');
    expect(byId('command-item-action-new-task').querySelector('kbd')?.textContent).toBe('Ctrl+Alt+N');
    expect(byId('command-item-action-new-patrol').querySelector('kbd')?.textContent).toBe('Ctrl+Shift+M');
    expect(byId('command-item-action-new-workspace').querySelector('kbd')?.textContent).toBe('Ctrl+Shift+O');
    expect(byId('command-item-layout-open-commits').querySelector('kbd')?.textContent).toBe('Ctrl+Shift+G');
    expect(byId('command-item-layout-ui-font-increase').querySelector('kbd')?.textContent).toBe('Ctrl+Alt+=');

    // Start recording for new_task
    await act(async () => {
      byId('shortcut-bind-new_task').click();
    });
    expect(byId('shortcut-bind-new_task').dataset.recording).toBe('true');

    // 1. IME composing event is ignored safely
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Process', keyCode: 229, isComposing: true, bubbles: true }));
    });
    expect(byId('shortcut-bind-new_task').dataset.recording).toBe('true');

    // 2. Reject bare key -> inline error, stays in recording mode
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', bubbles: true }));
    });
    expect(byId('shortcut-error-new_task').textContent).toContain('Ctrl');
    expect(byId('shortcut-bind-new_task').dataset.recording).toBe('true');

    // 3. Reject single Ctrl+letter terminal control shortcut -> inline error
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', ctrlKey: true, bubbles: true }));
    });
    expect(byId('shortcut-error-new_task').textContent).toContain('终端控制快捷键');

    // 4. Reject browser-reserved Ctrl+Shift+T -> inline error
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true, bubbles: true }));
    });
    expect(byId('shortcut-error-new_task').textContent).toContain('保留');

    // 5. Reject fixed terminal search Ctrl+F -> names fixed command
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true }));
    });
    expect(byId('shortcut-error-new_task').textContent).toContain('搜索终端历史');

    // 6. Press Escape -> cancels recording and clears error
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    });
    expect(byId('shortcut-bind-new_task').dataset.recording).toBe('false');
    expect(q('shortcut-error-new_task')).toBeNull();

    // 7. Record conflicting chord Ctrl+Shift+D (owned by toggle_changes_drawer) -> conflict prompt
    await act(async () => {
      byId('shortcut-bind-new_task').click();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true, bubbles: true }));
    });
    const conflictBanner = byId('shortcut-conflict-new_task');
    expect(conflictBanner.textContent).toContain('Ctrl+Shift+D');
    expect(conflictBanner.textContent).toContain('变更伴读栏');

    // Cancel keeps both untouched
    await act(async () => {
      byId('shortcut-conflict-cancel-new_task').click();
    });
    expect(q('shortcut-conflict-new_task')).toBeNull();
    expect(byId('shortcut-bind-new_task').textContent).toBe('Ctrl+Alt+N');

    // Trigger conflict again and click Replace -> atomic swap + clears conflicting action + persists + syncs UI
    await act(async () => {
      byId('shortcut-bind-new_task').click();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true, bubbles: true }));
    });
    await act(async () => {
      byId('shortcut-conflict-replace-new_task').click();
    });

    expect(byId('shortcut-bind-new_task').textContent).toBe('Ctrl+Shift+D');
    expect(byId('shortcut-bind-toggle_changes_drawer').textContent).toBe('未绑定');
    expect(byId('shortcut-reset-new_task')).toBeTruthy();
    expect(byId('shortcut-reset-toggle_changes_drawer')).toBeTruthy();
    expect(byId('shortcuts-reset-all')).toBeTruthy();

    // Persisted in localStorage and survives reload helper
    expect(window.localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY)).toBeTruthy();
    expect(loadShortcutOverrides()).toEqual({
      new_task: { code: 'KeyD', mod: true, shift: true },
      toggle_changes_drawer: null,
    });

    // Live sync in CommandPalette & ShortcutsAboutModal
    expect(byId('command-item-action-new-task').querySelector('kbd')?.textContent).toBe('Ctrl+Shift+D');
    expect(byId('command-item-layout-toggle-changes').querySelector('kbd')).toBeNull();
    expect(byId('shortcuts-about-modal').textContent).toContain('未绑定');

    // Resetting toggle_changes_drawer back to default Ctrl+Shift+D automatically unbinds conflicting new_task (no duplicates!)
    await act(async () => {
      byId('shortcut-reset-toggle_changes_drawer').click();
    });
    expect(byId('shortcut-bind-toggle_changes_drawer').textContent).toBe('Ctrl+Shift+D');
    expect(byId('shortcut-bind-new_task').textContent).toBe('未绑定');

    // Rebind new_task to a fresh chord Ctrl+Shift+J, then clear via Backspace, then Reset All
    await act(async () => {
      byId('shortcut-bind-new_task').click();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'J', code: 'KeyJ', ctrlKey: true, shiftKey: true, bubbles: true }));
    });
    expect(byId('shortcut-bind-new_task').textContent).toBe('Ctrl+Shift+J');

    await act(async () => {
      byId('shortcut-bind-new_task').click();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', bubbles: true }));
    });
    expect(byId('shortcut-bind-new_task').textContent).toBe('未绑定');

    await act(async () => {
      byId('shortcuts-reset-all').click();
    });
    expect(byId('shortcut-bind-new_task').textContent).toBe('Ctrl+Alt+N');
    expect(q('shortcuts-reset-all')).toBeNull();
    expect(window.localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY)).toBeNull();
  });

  it('cleans up recorder on window blur / hidden visibility, isolates conflict Escape from foreground modals, and keeps store/storage normalized', async () => {
    await act(async () => {
      root.render(createElement(SettingsView));
    });

    // 1. Window blur exits recording cleanly and releases global recording lock
    await act(async () => {
      byId('shortcut-bind-new_task').click();
    });
    expect(byId('shortcut-bind-new_task').dataset.recording).toBe('true');
    expect(isShortcutRecordingActive()).toBe(true);
    await act(async () => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(byId('shortcut-bind-new_task').dataset.recording).toBe('false');
    expect(isShortcutRecordingActive()).toBe(false);

    // 2. Document hidden via visibilitychange also cleans up recording state
    await act(async () => {
      byId('shortcut-bind-new_task').click();
    });
    expect(isShortcutRecordingActive()).toBe(true);
    const hiddenDesc = Object.getOwnPropertyDescriptor(document, 'hidden');
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    try {
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(byId('shortcut-bind-new_task').dataset.recording).toBe('false');
      expect(isShortcutRecordingActive()).toBe(false);
    } finally {
      if (hiddenDesc) {
        Object.defineProperty(document, 'hidden', hiddenDesc);
      } else {
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      }
    }

    // 3. Conflict banner Escape does NOT steal Escape when a foreground blocking modal is visible
    await act(async () => {
      byId('shortcut-bind-new_task').click();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true, bubbles: true }));
    });
    expect(byId('shortcut-conflict-new_task')).toBeTruthy();

    const foregroundDialog = document.createElement('div');
    foregroundDialog.setAttribute('role', 'dialog');
    foregroundDialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(foregroundDialog);
    try {
      const escWhileModalOpen = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      await act(async () => {
        window.dispatchEvent(escWhileModalOpen);
      });
      // Foreground modal stays responsible for Escape; conflict banner must NOT consume it
      expect(escWhileModalOpen.defaultPrevented).toBe(false);
      expect(byId('shortcut-conflict-new_task')).toBeTruthy();
    } finally {
      foregroundDialog.remove();
    }

    // Once foreground modal is closed, Escape dismisses the conflict banner cleanly
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(q('shortcut-conflict-new_task')).toBeNull();

    // 4. Direct setShortcutBinding with a colliding chord normalizes both store memory and localStorage identically
    await act(async () => {
      useAppStore.getState().setShortcutBinding('new_task', { code: 'KeyD', mod: true, shift: true });
    });
    expect(useAppStore.getState().shortcutOverrides).toEqual(loadShortcutOverrides());
    expect(useAppStore.getState().shortcutOverrides).toEqual({});
  });

  it('ShortcutsAboutModal customize button jumps directly into Settings → Shortcuts', async () => {
    useAppStore.setState({ activeView: 'panes', settingsTab: 'general', shortcutsModalOpen: true });
    await act(async () => {
      root.render(createElement(ShortcutsAboutModal));
    });
    await act(async () => {
      byId('shortcuts-customize-button').click();
    });
    expect(useAppStore.getState().shortcutsModalOpen).toBe(false);
    expect(useAppStore.getState().activeView).toBe('settings');
    expect(useAppStore.getState().settingsTab).toBe('shortcuts');
  });

  it('App executes new global shortcuts end-to-end (NewTaskModal, PatrolModal, NewWorkspaceModal, views, commits, UI font zoom, and custom bindings)', async () => {
    useAppStore.setState({ activeView: 'board' });
    await act(async () => {
      root.render(createElement(App));
    });

    // Shift+Mod+L -> Live Panes
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'L', code: 'KeyL', ctrlKey: true, shiftKey: true, bubbles: true }));
    });
    expect(useAppStore.getState().activeView).toBe('panes');

    // Shift+Mod+P -> 24h Patrols
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', code: 'KeyP', ctrlKey: true, shiftKey: true, bubbles: true }));
    });
    expect(useAppStore.getState()).toMatchObject({ activeView: 'settings', settingsTab: 'patrols' });

    // Shift+Mod+G -> Opens Git Commits companion drawer
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'G', code: 'KeyG', ctrlKey: true, shiftKey: true, bubbles: true }));
    });
    expect(useAppStore.getState().changesDrawerOpen).toBe(true);
    expect(useAppStore.getState().companionDrawerTab).toBe('commits');
    expect(useAppStore.getState().activeView).toBe('panes');

    // Alt+Mod+= / Alt+Mod+- / Alt+Mod+0 -> UI font size zoom & reset without touching terminalFontSize
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '=', code: 'Equal', ctrlKey: true, altKey: true, bubbles: true }));
    });
    expect(useAppStore.getState().uiFontSize).toBe(DEFAULT_UI_FONT_SIZE + 1);
    expect(useAppStore.getState().terminalFontSize).toBe(14);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '-', code: 'Minus', ctrlKey: true, altKey: true, bubbles: true }));
    });
    expect(useAppStore.getState().uiFontSize).toBe(DEFAULT_UI_FONT_SIZE);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '=', code: 'Equal', ctrlKey: true, altKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, altKey: true, bubbles: true }));
    });
    expect(useAppStore.getState().uiFontSize).toBe(DEFAULT_UI_FONT_SIZE);

    // Alt+Mod+N -> Directly opens NewTaskModal (conflict-free with browser Incognito Ctrl+Shift+N)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', ctrlKey: true, altKey: true, bubbles: true }));
    });
    expect(byId('new-task-modal')).toBeTruthy();
    await act(async () => {
      byId('create-task-cancel').click();
    });
    expect(q('new-task-modal')).toBeNull();

    // Shift+Mod+M -> Directly opens PatrolModal
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'M', code: 'KeyM', ctrlKey: true, shiftKey: true, bubbles: true }));
    });
    expect(host.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    // Shift+Mod+O -> Directly opens NewWorkspaceModal
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'O', code: 'KeyO', ctrlKey: true, shiftKey: true, bubbles: true }));
    });
    expect(useAppStore.getState().newWorkspaceModalOpen).toBe(true);
    await act(async () => {
      useAppStore.getState().setNewWorkspaceModalOpen(false);
    });

    // Rebinding new_task to Shift+Mod+J takes effect immediately; old Alt+Mod+N stops firing
    await act(async () => {
      useAppStore.getState().setShortcutBinding('new_task', { code: 'KeyJ', mod: true, shift: true });
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', ctrlKey: true, altKey: true, bubbles: true }));
    });
    expect(q('new-task-modal')).toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'J', code: 'KeyJ', ctrlKey: true, shiftKey: true, bubbles: true }));
    });
    expect(byId('new-task-modal')).toBeTruthy();
    // Recording inside mounted App suppresses App's own window keydown shortcuts (e.g. Ctrl+Shift+D / Ctrl+K)
    await act(async () => {
      byId('create-task-cancel').click();
      useAppStore.getState().resetAllShortcuts();
      useAppStore.setState({ activeView: 'settings', settingsTab: 'shortcuts', changesDrawerOpen: false });
    });
    await act(async () => {
      byId('shortcut-bind-new_task').click();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true, bubbles: true }));
    });
    expect(useAppStore.getState().activeView).toBe('settings');
    expect(useAppStore.getState().changesDrawerOpen).toBe(false);
    expect(byId('shortcut-conflict-new_task')).toBeTruthy();
  });
});
