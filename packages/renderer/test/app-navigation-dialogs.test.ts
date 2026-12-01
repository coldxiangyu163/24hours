// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { wsClient } from '../src/api/ws';
import { useAppStore } from '../src/store/appStore';

vi.hoisted(() => {
  // xterm probes for canvas color parsing when App imports its terminal components.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

function press(target: EventTarget, key: string, modifiers: KeyboardEventInit = {}) {
  act(() => target.dispatchEvent(new KeyboardEvent('keydown', {
    key, bubbles: true, cancelable: true, ...modifiers,
  })));
}

describe('app navigation dialogs on mobile', () => {
  let root: Root;
  let host: HTMLDivElement;
  const hadScrollIntoView = Boolean(Element.prototype.scrollIntoView);

  function item(id: string) {
    const node = host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    if (!node) throw new Error(`Missing ${id}`);
    return node;
  }

  function dialogs() {
    return [...host.querySelectorAll('[role="dialog"][aria-modal="true"]')];
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', () => ({
      matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }));
    if (!hadScrollIntoView) Element.prototype.scrollIntoView = vi.fn();
    vi.spyOn(wsClient, 'connect').mockImplementation(() => {});
    useAppStore.setState({
      locale: 'en',
      activeView: 'panes',
      activeWorkspace: null,
      activeWorkspaceId: null,
      workspaces: [],
      loadingWorkspaces: true,
      fetchHealth: vi.fn().mockResolvedValue(undefined),
      fetchAdapters: vi.fn().mockResolvedValue(undefined),
      fetchWorkspaces: vi.fn().mockResolvedValue(undefined),
    });
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    act(() => root.render(createElement(App)));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useAppStore.setState(useAppStore.getInitialState(), true);
    if (!hadScrollIntoView) Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('replaces the drawer with the focused command palette on Ctrl+K and wraps Tab inside it', async () => {
    act(() => item('mobile-nav-toggle').click());
    expect(dialogs()).toEqual([item('sidebar-rail')]);
    expect(document.activeElement).toBe(item('mobile-nav-close'));

    press(document.activeElement!, 'k', { ctrlKey: true });
    const palette = item('command-palette');
    const input = item('command-palette-input');
    expect(dialogs()).toEqual([palette]);
    expect(host.querySelector('[data-testid="mobile-nav-backdrop"]')).toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(input));

    press(input, 'Tab', { shiftKey: true });
    expect(palette.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(input);
    press(document.activeElement!, 'Tab');
    expect(document.activeElement).toBe(input);

    press(input, 'Escape');
    expect(dialogs()).toEqual([]);
    expect(host.querySelector('[data-testid="mobile-nav-backdrop"]')).toBeNull();
  });

  it('keeps the workspace dialog in place when Ctrl+K is pressed inside it', () => {
    act(() => item('mobile-nav-toggle').click());
    act(() => item('new-workspace-button').click());
    const workspaceDialog = item('new-workspace-modal');
    const name = item('workspace-name-input');
    act(() => name.focus());
    expect(dialogs()).toEqual([workspaceDialog]);

    press(name, 'k', { ctrlKey: true });
    expect(dialogs()).toEqual([workspaceDialog]);
    expect(document.activeElement).toBe(name);
  });

  it('keeps PTY streaming active when document stays hidden for >5s and refreshes health on return', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const pauseSpy = vi.spyOn(wsClient, 'setPtyStreamingPaused');
    const fetchHealth = useAppStore.getState().fetchHealth as ReturnType<typeof vi.fn>;
    fetchHealth.mockClear();

    const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    vi.advanceTimersByTime(10_000);

    expect(pauseSpy).not.toHaveBeenCalledWith(true);
    expect(wsClient.isPtyStreamingPaused()).toBe(false);

    hiddenSpy.mockReturnValue(false);
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(fetchHealth).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});
