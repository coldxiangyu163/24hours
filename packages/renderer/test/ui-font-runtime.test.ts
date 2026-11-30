// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import indexHtml from '../index.html?raw';

const uiFontKey = '24hours:uiFontSize';
const terminalFontKey = '24hours:terminalFontSize';

async function reloadStore() {
  vi.resetModules();
  return (await import('../src/store/appStore')).useAppStore;
}

function expectRootFont(root: HTMLElement, size: number): void {
  expect(root.dataset.uiFontSize).toBe(String(size));
  expect(root.style.getPropertyValue('--ui-font-scale')).toBe(String(size / 12));
}

describe('interface font preferences', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.removeAttribute('data-ui-font-size');
    document.documentElement.style.removeProperty('--ui-font-scale');
  });

  it.each([
    { saved: null, size: 12 },
    { saved: '   ', size: 12 },
    { saved: 'NaN', size: 12 },
    { saved: 'Infinity', size: 12 },
    { saved: '14px', size: 12 },
    { saved: '0x12', size: 12 },
    { saved: ' 13.5 ', size: 14 },
    { saved: '-2', size: 11 },
    { saved: '25', size: 18 },
    { saved: '16', size: 16 },
  ])('uses $size px consistently before the entry point and in the store for $saved', async ({ saved, size }) => {
    // JSDOM runs the inline head script before any renderer module is loaded.
    const page = new JSDOM(indexHtml, {
      url: 'https://renderer.test/',
      runScripts: 'dangerously',
      beforeParse(window) {
        if (saved !== null) window.localStorage.setItem(uiFontKey, saved);
      },
    });
    try {
      expectRootFont(page.window.document.documentElement, size);
    } finally {
      page.window.close();
    }

    if (saved !== null) localStorage.setItem(uiFontKey, saved);
    expect((await reloadStore()).getState().uiFontSize).toBe(size);
    expectRootFont(document.documentElement, size);
  });

  it('persists rounded UI sizes and clamps both boundaries independently of the terminal', async () => {
    localStorage.setItem(terminalFontKey, '17');
    const store = await reloadStore();
    store.getState().setUiFontSize(14.6);
    expect(localStorage.getItem(uiFontKey)).toBe('15');
    expectRootFont(document.documentElement, 15);

    const reloaded = await reloadStore();
    const { adjustUiFontSize, resetUiFontSize, setUiFontSize, setTerminalFontSize } = reloaded.getState();
    expect(reloaded.getState()).toMatchObject({ uiFontSize: 15, terminalFontSize: 17 });
    adjustUiFontSize(20);
    expect(reloaded.getState().uiFontSize).toBe(18);
    expectRootFont(document.documentElement, 18);
    adjustUiFontSize(-20);
    expect(reloaded.getState().uiFontSize).toBe(11);
    expectRootFont(document.documentElement, 11);
    expect(localStorage.getItem(terminalFontKey)).toBe('17');

    setTerminalFontSize(20);
    expect(reloaded.getState()).toMatchObject({ uiFontSize: 11, terminalFontSize: 20 });
    expectRootFont(document.documentElement, 11);
    setUiFontSize(Number.NaN);
    expect(reloaded.getState().uiFontSize).toBe(12);
    adjustUiFontSize(1);
    resetUiFontSize();
    expect(reloaded.getState()).toMatchObject({ uiFontSize: 12, terminalFontSize: 20 });
    expect(localStorage.getItem(uiFontKey)).toBe('12');
    expectRootFont(document.documentElement, 12);
  });

  it('starts at the default and applies live changes if storage access throws', async () => {
    const denied = () => { throw new DOMException('Storage unavailable', 'SecurityError'); };
    const page = new JSDOM(indexHtml, {
      url: 'https://renderer.test/',
      runScripts: 'dangerously',
      beforeParse(window) {
        Object.defineProperty(window, 'localStorage', { get: denied });
      },
    });
    try {
      expectRootFont(page.window.document.documentElement, 12);
    } finally {
      page.window.close();
    }

    vi.spyOn(window, 'localStorage', 'get').mockImplementation(denied);
    const store = await reloadStore();
    expect(store.getState().uiFontSize).toBe(12);
    store.getState().setUiFontSize(18);
    expect(store.getState().uiFontSize).toBe(18);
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