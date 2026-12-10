import { describe, expect, it, vi } from 'vitest';
import { isHeadlessSession, shouldSkipQuitConfirmation } from '../src/main/headless.js';
import { createQuitController } from '../src/main/quit.js';

const desktop = {
  platform: 'linux',
  argv: [],
  env: { DISPLAY: ':99', WAYLAND_DISPLAY: 'wayland-1' },
} as const;

describe('isHeadlessSession', () => {
  it.each([
    [['--ozone-platform=headless'], true],
    [['--ozone-platform=  Headless  '], true],
    [['--OZONE-PLATFORM=headless'], false],
    [['--ozone-platform=headless', '--OZONE-PLATFORM=x11'], true],
    [['--ozone-platform=x11', '--OZONE-PLATFORM=headless'], false],
    [['--ozone-platform', '  HEADLESS  '], true],
    [['--ozone-platform=x11', '--ozone-platform', 'headless'], true],
    [['--ozone-platform=headless', '--ozone-platform=wayland'], false],
    [['--ozone-platform=headless', '--ozone-platform', 'x11'], false],
    [['--ozone-platform=headless', '--ozone-platform='], false],
    [['--ozone-platform-hint=headless'], false],
    [['--headless'], true],
    [['--headless=new'], true],
    [['--HEADLESS', '--HEADLESS=new'], false],
    [['--', '--headless=new'], false],
    [['--ozone-platform=wayland', '--', '--headless', '--ozone-platform=headless'], false],
    [['--ozone-platform=headless', '--', '--ozone-platform=x11'], true],
  ] as const)('interprets argv %j as headless=%s', (argv, expected) => {
    expect(isHeadlessSession({ ...desktop, argv })).toBe(expected);
  });

  it('uses Electron switches for values absent from argv', () => {
    expect(isHeadlessSession({
      ...desktop,
      commandLine: { getSwitchValue: (name) => name === 'ozone-platform' ? ' Headless ' : '' },
    })).toBe(true);
    expect(isHeadlessSession({
      ...desktop,
      commandLine: { hasSwitch: (name) => name === 'headless' },
    })).toBe(true);
    expect(isHeadlessSession({ ...desktop, commandLine: {} })).toBe(false);
  });

  it.each([
    ['headless', ['--ozone-platform=headless', '--OZONE-PLATFORM=x11'], true],
    ['x11', ['--ozone-platform=x11', '--OZONE-PLATFORM=headless'], false],
    [' Headless ', ['--ozone-platform=x11'], true],
    ['x11', ['--ozone-platform=headless'], false],
  ] as const)('uses native ozone platform %s with argv %j', (nativeOzone, argv, expected) => {
    expect(isHeadlessSession({
      ...desktop,
      argv,
      commandLine: { getSwitchValue: () => nativeOzone },
    })).toBe(expected);
  });

  it.each(['', ' \t '])('falls back to argv when the native ozone value is %j', (nativeOzone) => {
    expect(isHeadlessSession({
      ...desktop,
      argv: ['--ozone-platform', ' HEADLESS '],
      commandLine: { getSwitchValue: () => nativeOzone },
    })).toBe(true);
  });

  it.each([
    ['linux', {}, true],
    ['linux', { DISPLAY: ' ', WAYLAND_DISPLAY: '\t' }, true],
    ['linux', { DISPLAY: ':0' }, false],
    ['linux', { WAYLAND_DISPLAY: 'wayland-0' }, false],
    ['darwin', {}, false],
    ['win32', {}, false],
  ] as const)('checks display availability for %s with %j', (platform, env, expected) => {
    expect(isHeadlessSession({ platform, env, argv: [] })).toBe(expected);
  });
});

describe('shouldSkipQuitConfirmation', () => {
  it('skips in a headless session with the environment override disabled', () => {
    expect(shouldSkipQuitConfirmation({
      ...desktop,
      argv: ['--headless'],
      env: { ...desktop.env, TWENTYFOUR_SKIP_QUIT_CONFIRM: 'false' },
    })).toBe(true);
  });

  it.each([
    ['1', true],
    [' True ', true],
    ['\tYES ', true],
    ['0', false],
    ['false', false],
    [' ', false],
    [undefined, false],
  ] as const)('interprets TWENTYFOUR_SKIP_QUIT_CONFIRM=%j as skip=%s', (value, expected) => {
    expect(shouldSkipQuitConfirmation({
      ...desktop,
      env: { ...desktop.env, TWENTYFOUR_SKIP_QUIT_CONFIRM: value },
    })).toBe(expected);
  });
});

function quitFixture(input: Parameters<typeof shouldSkipQuitConfirmation>[0] = desktop) {
  const callbacks = {
    shouldSkipConfirmation: () => shouldSkipQuitConfirmation(input),
    getActivePaneCount: vi.fn(async () => 3),
    confirmQuit: vi.fn(async (_activePaneCount: number) => true),
    shutdown: vi.fn(async () => {}),
    quit: vi.fn(),
    exit: vi.fn(),
  };
  return { ...callbacks, controller: createQuitController(callbacks) };
}

describe('createQuitController', () => {
  it.each([
    { reason: 'a headless launch', input: { ...desktop, argv: ['--ozone-platform=headless'] }, force: false },
    { reason: 'an explicit skip', input: { ...desktop, env: { ...desktop.env, TWENTYFOUR_SKIP_QUIT_CONFIRM: '1' } }, force: false },
    { reason: 'a forced quit', input: desktop, force: true },
  ])('shuts down with active panes immediately for $reason', async ({ input, force }) => {
    const { controller, getActivePaneCount, confirmQuit, shutdown, quit } = quitFixture(input);
    await controller.requestQuit({ force });
    expect(getActivePaneCount).not.toHaveBeenCalled();
    expect(confirmQuit).not.toHaveBeenCalled();
    expect(shutdown).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();
  });

  it('keeps a desktop running after cancel and quits after a later confirmation', async () => {
    const { controller, confirmQuit, shutdown, quit } = quitFixture();
    confirmQuit.mockResolvedValueOnce(false);
    await controller.requestQuit();
    expect(confirmQuit).toHaveBeenCalledWith(3);
    expect(controller.isQuitting).toBe(false);
    expect(shutdown).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();

    await controller.requestQuit();
    expect(confirmQuit).toHaveBeenCalledTimes(2);
    expect(shutdown).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();
  });

  it('skips the desktop dialog when no panes are active', async () => {
    const { controller, getActivePaneCount, confirmQuit, shutdown, quit } = quitFixture();
    getActivePaneCount.mockResolvedValueOnce(0);
    await controller.requestQuit();
    expect(getActivePaneCount).toHaveBeenCalledOnce();
    expect(confirmQuit).not.toHaveBeenCalled();
    expect(shutdown).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();
  });

  it('runs the explicitly confirmed installer after normal shutdown with tray interception disabled', async () => {
    const { controller, shutdown, quit, getActivePaneCount, confirmQuit } = quitFixture();
    const install = vi.fn(() => {
      expect(controller.isQuitting).toBe(true);
      expect(controller.shutdownComplete).toBe(true);
      expect(shutdown).toHaveBeenCalledOnce();
    });
    await controller.requestQuit({ force: true, onQuit: install });
    expect(getActivePaneCount).not.toHaveBeenCalled();
    expect(confirmQuit).not.toHaveBeenCalled();
    expect(install).toHaveBeenCalledOnce();
    expect(quit).not.toHaveBeenCalled();
  });

  it('confirms once and waits for a single shutdown across overlapping quit requests', async () => {
    const { controller, getActivePaneCount, confirmQuit, shutdown, quit } = quitFixture();
    const confirmation = Promise.withResolvers<boolean>();
    const shuttingDown = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<void>();
    confirmQuit.mockReturnValueOnce(confirmation.promise);
    shutdown.mockImplementationOnce(async () => {
      shuttingDown.resolve();
      await cleanup.promise;
    });

    const firstQuit = controller.requestQuit();
    await controller.requestQuit();
    expect(getActivePaneCount).toHaveBeenCalledOnce();
    expect(confirmQuit).toHaveBeenCalledOnce();

    confirmation.resolve(true);
    await shuttingDown.promise;
    await controller.requestQuit();
    expect(shutdown).toHaveBeenCalledOnce();
    expect(controller.shutdownComplete).toBe(false);
    expect(quit).not.toHaveBeenCalled();

    cleanup.resolve();
    await firstQuit;
    await controller.requestQuit();
    expect(controller.shutdownComplete).toBe(true);
    expect(shutdown).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();
  });

  it('forces a pending confirmation to yield to signal-driven shutdown', async () => {
    const { controller, getActivePaneCount, confirmQuit, shutdown, quit, exit } = quitFixture();
    const count = Promise.withResolvers<number>();
    const cleanup = Promise.withResolvers<void>();
    getActivePaneCount.mockReturnValueOnce(count.promise);
    shutdown.mockReturnValueOnce(cleanup.promise);
    const firstQuit = controller.requestQuit();

    controller.requestExit();
    count.resolve(3);
    await firstQuit;
    expect(confirmQuit).not.toHaveBeenCalled();
    expect(shutdown).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();

    cleanup.resolve();
    await cleanup.promise;
    expect(exit).toHaveBeenCalledOnce();
    expect(quit).not.toHaveBeenCalled();
  });
});
