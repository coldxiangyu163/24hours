// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import indexHtml from '../index.html?raw';

const uiFontKey = '24hours:uiFontSize:v2';
const legacyUiFontKey = '24hours:uiFontSize';
const terminalFontKey = '24hours:terminalFontSize:v2';
const legacyTerminalFontKey = '24hours:terminalFontSize';

async function reloadStore() {
  vi.resetModules();
  return (await import('../src/store/appStore')).useAppStore;
}

// 界面按 13px 设计，档位 N 时整体缩放 N ÷ 13
function expectRootFont(root: HTMLElement, size: number): void {
  expect(root.dataset.uiFontSize).toBe(String(size));
  expect(root.style.getPropertyValue('--ui-font-scale')).toBe(String(size / 13));
}

function prePaintRoot(storage: Record<string, string>): { root: HTMLElement; close: () => void } {
  // JSDOM runs the inline head script before any renderer module is loaded.
  const page = new JSDOM(indexHtml, {
    url: 'https://renderer.test/',
    runScripts: 'dangerously',
    beforeParse(window) {
      for (const [key, value] of Object.entries(storage)) window.localStorage.setItem(key, value);
    },
  });
  return { root: page.window.document.documentElement, close: () => page.window.close() };
}

describe('interface font preferences', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.removeAttribute('data-ui-font-size');
    document.documentElement.style.removeProperty('--ui-font-scale');
  });

  it.each([
    { saved: null, size: 13 },
    { saved: '   ', size: 13 },
    { saved: 'NaN', size: 13 },
    { saved: 'Infinity', size: 13 },
    { saved: '14px', size: 13 },
    { saved: '0x12', size: 13 },
    { saved: ' 13.5 ', size: 13 },
    { saved: '15', size: 14 },
    { saved: '-2', size: 12 },
    { saved: '25', size: 18 },
    { saved: '16', size: 16 },
  ])('snaps $saved to the $size px level before the entry point and in the store', async ({ saved, size }) => {
    const page = prePaintRoot(saved === null ? {} : { [uiFontKey]: saved });
    try {
      expectRootFont(page.root, size);
    } finally {
      page.close();
    }

    if (saved !== null) localStorage.setItem(uiFontKey, saved);
    expect((await reloadStore()).getState().uiFontSize).toBe(size);
    expectRootFont(document.documentElement, size);
  });

  it.each([
    { legacy: '11', size: 12 },
    { legacy: '12', size: 13 },
    { legacy: '13', size: 14 },
    { legacy: '14', size: 16 },
    { legacy: '16', size: 18 },
    { legacy: '18', size: 18 },
  ])('migrates the legacy $legacy px preference (scaled by 1/12) to the $size px level', async ({ legacy, size }) => {
    const page = prePaintRoot({ [legacyUiFontKey]: legacy });
    try {
      expectRootFont(page.root, size);
    } finally {
      page.close();
    }

    localStorage.setItem(legacyUiFontKey, legacy);
    expect((await reloadStore()).getState().uiFontSize).toBe(size);
    expect(localStorage.getItem(uiFontKey)).toBe(String(size));
    expect(localStorage.getItem(legacyUiFontKey)).toBeNull();
    expectRootFont(document.documentElement, size);
  });

  it('steps through the levels, persists them, and moves a following terminal along', async () => {
    const store = await reloadStore();
    expect(store.getState()).toMatchObject({ uiFontSize: 13, terminalFontSize: 13, terminalFontSizeFollowsUi: true });

    store.getState().setUiFontSize(14.6);
    expect(localStorage.getItem(uiFontKey)).toBe('14');
    expect(store.getState()).toMatchObject({ uiFontSize: 14, terminalFontSize: 14 });
    expectRootFont(document.documentElement, 14);

    const reloaded = await reloadStore();
    const { adjustUiFontSize, resetUiFontSize, setUiFontSize } = reloaded.getState();
    expect(reloaded.getState()).toMatchObject({ uiFontSize: 14, terminalFontSize: 14 });
    adjustUiFontSize(1);
    expect(reloaded.getState()).toMatchObject({ uiFontSize: 16, terminalFontSize: 16 });
    adjustUiFontSize(20);
    adjustUiFontSize(1);
    expect(reloaded.getState().uiFontSize).toBe(18);
    expectRootFont(document.documentElement, 18);
    for (let i = 0; i < 6; i++) adjustUiFontSize(-1);
    expect(reloaded.getState()).toMatchObject({ uiFontSize: 12, terminalFontSize: 12 });
    expectRootFont(document.documentElement, 12);
    setUiFontSize(Number.NaN);
    expect(reloaded.getState().uiFontSize).toBe(13);
    adjustUiFontSize(1);
    resetUiFontSize();
    expect(reloaded.getState()).toMatchObject({ uiFontSize: 13, terminalFontSize: 13 });
    expect(localStorage.getItem(uiFontKey)).toBe('13');
    expect(localStorage.getItem(terminalFontKey)).toBeNull();
  });

  it('keeps a terminal size set apart until it follows the interface again', async () => {
    const store = await reloadStore();
    const { setTerminalFontSize, setUiFontSize } = store.getState();

    setTerminalFontSize(20);
    expect(store.getState()).toMatchObject({ terminalFontSize: 20, terminalFontSizeFollowsUi: false });
    expect(localStorage.getItem(terminalFontKey)).toBe('20');
    setUiFontSize(16);
    expect(store.getState()).toMatchObject({ uiFontSize: 16, terminalFontSize: 20 });

    const reloaded = await reloadStore();
    expect(reloaded.getState()).toMatchObject({ uiFontSize: 16, terminalFontSize: 20, terminalFontSizeFollowsUi: false });
    reloaded.getState().resetTerminalFontSize();
    expect(reloaded.getState()).toMatchObject({ terminalFontSize: 16, terminalFontSizeFollowsUi: true });
    expect(localStorage.getItem(terminalFontKey)).toBeNull();
    reloaded.getState().setUiFontSize(12);
    expect(reloaded.getState().terminalFontSize).toBe(12);
  });

  it.each([
    { legacy: '14', follows: true, size: 13 },
    { legacy: '17', follows: false, size: 17 },
    { legacy: 'junk', follows: true, size: 13 },
  ])('migrates the legacy terminal size $legacy (14 was the old default and reset value)', async ({ legacy, follows, size }) => {
    localStorage.setItem(legacyTerminalFontKey, legacy);
    const store = await reloadStore();
    expect(store.getState()).toMatchObject({ terminalFontSize: size, terminalFontSizeFollowsUi: follows });
    expect(localStorage.getItem(legacyTerminalFontKey)).toBeNull();
    expect(localStorage.getItem(terminalFontKey)).toBe(follows ? null : String(size));
  });

  it('starts at the default level and applies live changes if storage access throws', async () => {
    const denied = () => { throw new DOMException('Storage unavailable', 'SecurityError'); };
    const page = new JSDOM(indexHtml, {
      url: 'https://renderer.test/',
      runScripts: 'dangerously',
      beforeParse(window) {
        Object.defineProperty(window, 'localStorage', { get: denied });
      },
    });
    try {
      expectRootFont(page.window.document.documentElement, 13);
    } finally {
      page.window.close();
    }

    vi.spyOn(window, 'localStorage', 'get').mockImplementation(denied);
    const store = await reloadStore();
    expect(store.getState()).toMatchObject({ uiFontSize: 13, terminalFontSize: 13 });
    store.getState().setUiFontSize(18);
    expect(store.getState()).toMatchObject({ uiFontSize: 18, terminalFontSize: 18 });
    expectRootFont(document.documentElement, 18);
  });
});

it('keeps pixel font-size and line-height utilities out of renderer source', () => {
  const src = join(import.meta.dirname, '../src');
  const pixelUtility = /\b(?:text|leading)-\[[^\s\]]*\dpx\b[^\s\]]*\]/;
  const violations: string[] = [];
  for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(?:[cm]?[jt]sx?|css|html)$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const lines = readFileSync(path, 'utf8').split('\n');
    for (let index = 0; index < lines.length; index++) {
      const match = lines[index]!.match(pixelUtility);
      if (match) violations.push(`${relative(src, path)}:${index + 1} ${match[0]}`);
    }
  }
  expect(violations).toEqual([]);
});
