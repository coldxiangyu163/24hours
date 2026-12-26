/**
 * Deterministic test-host defaults shared by every Vitest project.
 *
 * jsdom, happy-dom and Node 24's global `navigator` all derive `navigator.platform` /
 * `navigator.userAgent` from the machine running the tests (e.g. `MacIntel`, `Darwin`, `Win32`).
 * Renderer code treats those values as the desktop OS, so suites that assume the default non-Mac
 * shortcut scheme would silently flip on macOS or Windows CI runners. Pin a Linux identity as
 * configurable accessors; tests that need another OS keep using `vi.spyOn(navigator, 'platform',
 * 'get')`, `Object.defineProperty`, `vi.stubGlobal('navigator', …)` or the Electron bridge.
 */
export const DETERMINISTIC_TEST_NAVIGATOR = {
  platform: 'Linux x86_64',
  userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) 24hours-vitest',
} as const;

export function applyDeterministicNavigatorDefaults(
  target: object | undefined = typeof navigator !== 'undefined' ? navigator : undefined,
): void {
  if (!target) return;
  for (const [key, value] of Object.entries(DETERMINISTIC_TEST_NAVIGATOR)) {
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: true,
      get: () => value,
    });
  }
}

applyDeterministicNavigatorDefaults();

// UI fixtures must never fall through to the desktop daemon when a component
// starts making a new request. Integration tests use isolated, ephemeral ports.
if (typeof window !== 'undefined' && typeof globalThis.fetch === 'function') {
  const originalFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input, init) => {
    const address = typeof input === 'object' && 'url' in input ? input.url : String(input);
    const url = new URL(address, window.location.href);
    if (url.port === '24042' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      throw new Error('Test request to the host daemon blocked. Mock the API or use a temporary daemon.');
    }
    return originalFetch(input, init);
  };
}
