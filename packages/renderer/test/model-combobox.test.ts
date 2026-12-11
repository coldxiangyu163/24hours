// @vitest-environment jsdom
import { act, createElement, useState, type FormEvent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdapterId, AdapterModelOption, GetAdapterModelsResponse } from '@24hours/shared';
import { ModelCombobox } from '../src/components/common/ModelCombobox';
import { rankModelOptions } from '../src/components/common/rankModelOptions';
import { translate, type Locale } from '../src/i18n';
import { useAppStore, type AdapterModelsState, type AppState } from '../src/store/appStore';

function model(id: string, label: string, provider?: string): AdapterModelOption {
  return { id, label, provider, source: 'cli' };
}

const codex = [model('gpt-5', 'GPT 5', 'OpenAI'), model('o3', 'Reasoning', 'OpenAI')];
const claude = [model('sonnet', 'Claude Sonnet', 'Anthropic')];

function catalog(adapterId: AdapterId, models: AdapterModelOption[], source: GetAdapterModelsResponse['source'] = 'cli'): AdapterModelsState {
  return { loading: false, result: { adapterId, models, source, checkedAt: '2026-01-01T00:00:00Z' } };
}

describe('model search', () => {
  it('ranks exact, prefix, substring, and subsequence matches in order', () => {
    const models = [model('sonnet', 'One'), model('vendor/snt', 'Two'), model('snt-beta', 'Three'), model('snt', 'Four')];
    expect(rankModelOptions(models, 'SNT').map((item) => item.id)).toEqual(['snt', 'snt-beta', 'vendor/snt', 'sonnet']);
    expect(rankModelOptions(models, '  ')).toEqual(models);
  });

  it('requires every token, across fields in any order, and breaks ties by selector', () => {
    const alpha = model('vendor/a', 'Claude Sonnet 4', 'Anthropic');
    const beta = model('vendor/b', 'Claude Sonnet 4', 'Anthropic');
    const other = model('vendor/c', 'Claude Haiku', 'Anthropic');
    expect(rankModelOptions([beta, other, alpha], '  SNNT\t anth   vndr ')).toEqual([alpha, beta]);
    expect(rankModelOptions([alpha, beta], 'anth missing')).toEqual([]);
    expect(rankModelOptions([beta, model('sonnet', 'Claude Sonnet 4.5')], 'claude sonnet 4')).toEqual([beta, model('sonnet', 'Claude Sonnet 4.5')]);
  });
});

const fetchModels = vi.fn<AppState['fetchAdapterModels']>().mockResolvedValue(undefined);
const changed = vi.fn<(value: string) => void>();
const submitted = vi.fn((event: FormEvent) => event.preventDefault());
const windowKey = vi.fn<(event: KeyboardEvent) => void>();
let root: Root;
let host: HTMLDivElement;

function Fixture({ adapterId, initialValue, dialog }: { adapterId: AdapterId; initialValue: string; dialog: boolean }) {
  const [value, setValue] = useState(initialValue);
  return createElement('div', dialog ? { role: 'dialog', 'aria-modal': true } : {},
    createElement('div', { style: { overflowY: 'auto' }, 'data-scroll': true },
      createElement('form', { onSubmit: submitted },
        createElement(ModelCombobox, {
          adapterId, value, label: 'Review model', id: 'review-model', name: 'model', testId: 'picker',
          onChange: (next) => { changed(next); setValue(next); },
        }),
        createElement('button', { type: 'submit' }, 'Save'),
      ),
    ),
  );
}

async function mount(adapterId: AdapterId = 'codex', initialValue = '', dialog = true) {
  await act(async () => root.render(createElement(Fixture, { adapterId, initialValue, dialog })));
}

function input() {
  return host.querySelector<HTMLInputElement>('[role="combobox"]')!;
}

function options() {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
}

function activeOption() {
  return document.getElementById(input().getAttribute('aria-activedescendant') ?? '');
}

function button(label: string) {
  return host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
}

async function open() {
  await act(async () => { input().focus(); input().click(); });
}

async function type(text: string) {
  await act(async () => {
    const field = input();
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function key(name: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init });
  await act(async () => { input().dispatchEvent(event); });
  return event;
}

async function pointerMove(element: HTMLElement, x: number, y: number) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: x, clientY: y }));
  });
}

async function updateEntry(entry: AdapterModelsState) {
  await act(async () => useAppStore.setState({ adapterModels: new Map([['codex', entry]]) }));
}

describe('ModelCombobox', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({
      locale: 'en', fetchAdapterModels: fetchModels,
      adapterModels: new Map([['codex', catalog('codex', codex)], ['claude', catalog('claude', claude)]]),
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    window.addEventListener('keydown', windowKey);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    window.removeEventListener('keydown', windowKey);
    useAppStore.setState(useAppStore.getInitialState(), true);
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps the list in the dialog outside the scrolling form and commits only the active selector', async () => {
    await mount();
    const field = input();
    expect(field.getAttribute('data-testid')).toBe('picker');
    expect(field.getAttribute('aria-label')).toBe('Review model');
    expect(field.getAttribute('aria-expanded')).toBe('false');
    expect(field.id).toBe('review-model');
    expect(field.name).toBe('model');
    await open();
    const list = document.getElementById(field.getAttribute('aria-controls')!)!;
    expect(list.getAttribute('role')).toBe('listbox');
    expect(list.closest('[role="dialog"]')).toBe(host.firstElementChild);
    expect(host.querySelector('[data-scroll]')?.contains(list)).toBe(false);
    expect(options()[0].textContent).toContain('GPT 5');
    expect(options()[0].textContent).toContain('gpt-5');
    expect(options()[0].textContent).toContain('OpenAI');
    await key('ArrowDown');
    expect(activeOption()).toBe(options()[0]);
    await key('ArrowUp');
    expect(activeOption()).toBe(options()[1]);
    // 高亮写在 data-highlighted；aria-selected 只表示当前值（这里还没有值）
    expect(activeOption()?.getAttribute('data-highlighted')).toBe('true');
    expect(options().some((option) => option.getAttribute('aria-selected') === 'true')).toBe(false);
    expect(changed).not.toHaveBeenCalled();
    expect((await key('Enter')).defaultPrevented).toBe(true);
    expect(changed).toHaveBeenCalledWith('o3');
    expect(field.value).toBe('o3');
    expect(field.getAttribute('aria-expanded')).toBe('false');
    expect(field.hasAttribute('aria-activedescendant')).toBe(false);
    expect(document.activeElement).toBe(field);
    expect(submitted).not.toHaveBeenCalled();
  });

  it('leaves Home and End to the caret and opens on ArrowDown with only the status line while loading', async () => {
    await mount();
    await open();
    await key('ArrowDown');
    const highlighted = activeOption()?.id;
    expect(highlighted).toBeTruthy();
    expect((await key('End')).defaultPrevented).toBe(false);
    expect((await key('Home')).defaultPrevented).toBe(false);
    expect(activeOption()?.id).toBe(highlighted);

    await updateEntry({ loading: true });
    await key('Escape');
    expect(input().getAttribute('aria-expanded')).toBe('false');
    await key('ArrowDown');
    expect(input().getAttribute('aria-expanded')).toBe('true');
    expect(options()).toHaveLength(0);
  });

  it('moves the highlight with keyboard focus while the current value keeps its check', async () => {
    await mount('codex', 'gpt-5');
    await open();
    const [first, second] = options();
    for (const current of [first, second]) {
      expect(activeOption()).toBe(current);
      // 高亮的外观（含高对比度模式的外框）由 ListboxOption 统一，这里只认 data-highlighted
      expect(options().filter((option) => option.getAttribute('data-highlighted') === 'true')).toEqual([current]);
      if (current === first) await key('ArrowDown');
    }
    expect(options().filter((option) => option.getAttribute('aria-selected') === 'true')).toEqual([first]);
    expect(first.querySelector('[data-check]')).not.toBeNull();
    expect(input().value).toBe('gpt-5');
  });

  it.each<Locale>(['en', 'zh-CN'])('provides two touch targets with generic names for an unnamed picker in %s', async (locale) => {
    useAppStore.setState({ locale });
    await mount('codex', 'gpt-5');
    for (const name of [translate(locale, 'modelPicker.clear'), translate(locale, 'modelPicker.refresh')]) {
      const action = button(name);
      // 说明放在 Tooltip 里（不用原生 title），经 aria-describedby 关联
      expect(action.hasAttribute('title')).toBe(false);
      expect(document.getElementById(action.getAttribute('aria-describedby')!)?.textContent).toBe(name);
      // 触屏下的 44 见方点击区由共享 Button 统一提供
      expect(action.getAttribute('data-size')).toBe('md');
    }
  });

  it('lets the IME handle composition keys and consumes the popup Escape before the modal sees it', async () => {
    await mount();
    await type('private/模型');
    for (const signal of [{ isComposing: true }, { keyCode: 229 }]) {
      for (const name of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape']) {
        expect((await key(name, signal)).defaultPrevented).toBe(false);
      }
    }
    expect(input().getAttribute('aria-expanded')).toBe('true');
    expect(changed).not.toHaveBeenCalled();
    expect(windowKey).not.toHaveBeenCalled();
    expect((await key('Escape')).defaultPrevented).toBe(true);
    expect(windowKey).not.toHaveBeenCalled();
    expect(input().value).toBe('');
    expect((await key('Escape')).defaultPrevented).toBe(false);
    expect(windowKey.mock.calls.map(([event]) => event.key)).toEqual(['Escape']);
  });

  it('keeps drafts out of form data, supports arbitrary IDs, and clears the override in one click', async () => {
    await mount('codex', 'private/retired');
    await type('vendor/模型:preview');
    expect(changed).not.toHaveBeenCalled();
    expect(new FormData(host.querySelector('form')!).get('model')).toBe('private/retired');
    expect(options().map((item) => item.textContent)).toEqual([expect.stringContaining('Use custom model ID')]);
    await key('Enter');
    expect(input().value).toBe('vendor/模型:preview');
    expect(new FormData(host.querySelector('form')!).get('model')).toBe('vendor/模型:preview');
    await act(async () => button('Refresh models').click());
    expect(fetchModels).toHaveBeenCalledWith('codex', true);
    expect(input().value).toBe('vendor/模型:preview');
    await act(async () => button('Clear model override').click());
    expect(input().value).toBe('');
    expect(changed.mock.calls).toEqual([['vendor/模型:preview'], ['']]);
    expect(submitted).not.toHaveBeenCalled();
  });

  it('preserves an unlisted saved value after invalid input, Tab, blur, and an outside press', async () => {
    await mount('codex', 'old/private');
    for (const invalid of ['-unknown-flag', 'unknown model', 'hidden\u200bmodel']) {
      await type(invalid);
      expect(options()).toHaveLength(0);
      expect(document.querySelector('[role="status"]')?.textContent).toContain(translate('en', 'modelPicker.invalid'));
      expect((await key('Enter')).defaultPrevented).toBe(true);
      expect((await key('Tab')).defaultPrevented).toBe(false);
      expect(input().value).toBe('old/private');
    }
    await type('discard/on-blur');
    await act(async () => host.querySelector<HTMLButtonElement>('[type="submit"]')!.focus());
    expect(input().value).toBe('old/private');
    await type('discard/on-pointer');
    await act(async () => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(input().value).toBe('old/private');
    expect(changed).not.toHaveBeenCalled();
  });

  it('moves the active option on pointer movement and keeps keyboard navigation when the pointer is stationary', async () => {
    await mount('codex', '', false);
    await open();
    const [first, second] = options();
    expect(host.contains(first)).toBe(false);
    const list = first.parentElement!;
    await act(async () => {
      list.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      list.focus();
      list.dispatchEvent(new Event('scroll'));
      list.dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    expect(document.activeElement).toBe(input());
    await pointerMove(second, 32, 42);
    expect(activeOption()).toBe(second);
    await key('ArrowUp');
    expect(activeOption()).toBe(first);
    await pointerMove(second, 32, 42);
    expect(activeOption()).toBe(first);
    await pointerMove(second, 35, 42);
    expect(activeOption()).toBe(second);
    await act(async () => {
      second.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      second.click();
    });
    expect(changed.mock.calls).toEqual([['o3']]);
    expect(document.activeElement).toBe(input());
    expect(submitted).not.toHaveBeenCalled();
  });

  it('fits a narrow role cell, flips above it, follows scrolling, and closes when it leaves view', async () => {
    await mount();
    const field = input();
    const viewport = window.innerWidth;
    let rect = new DOMRect(viewport - 100, window.innerHeight - 60, 82, 28);
    const original = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.contains(field) ? rect : original.call(this);
    });
    await open();
    const popup = document.querySelector<HTMLElement>('[role="listbox"]')!.parentElement!;
    expect(parseFloat(popup.style.width)).toBeGreaterThan(rect.width);
    expect(parseFloat(popup.style.left) + parseFloat(popup.style.width)).toBeLessThanOrEqual(viewport - 8);
    expect(popup.style.bottom).toBe('64px');
    rect = new DOMRect(20, 80, 82, 28);
    await act(async () => { host.querySelector('[data-scroll]')!.dispatchEvent(new Event('scroll')); });
    expect(popup.style.left).toBe('20px');
    expect(popup.style.top).toBe('112px');
    rect = new DOMRect(20, -100, 82, 28);
    await act(async () => { window.dispatchEvent(new Event('resize')); });
    expect(field.getAttribute('aria-expanded')).toBe('false');
    expect(popup.isConnected).toBe(false);
  });

  it.each<Locale>(['en', 'zh-CN'])('reports loading, CLI, fallback reasons, empty, and transport failures in %s', async (locale) => {
    useAppStore.setState({ locale });
    await mount();
    await open();
    const status = () => document.querySelector('[role="status"]')!.textContent;
    expect(status()).toBe(translate(locale, 'modelPicker.cli'));
    await updateEntry({ loading: true });
    expect(status()).toBe(translate(locale, 'modelPicker.loading'));
    const refresh = button(translate(locale, 'modelPicker.refresh'));
    expect(refresh.disabled).toBe(false);
    fetchModels.mockClear();
    await act(async () => refresh.click());
    expect(fetchModels).toHaveBeenCalledWith('codex', true);
    await updateEntry({ loading: true, refreshing: true });
    expect(refresh.disabled).toBe(true);
    const fallback = catalog('codex', [ { ...codex[0], source: 'fallback' } ], 'fallback');
    await updateEntry(fallback);
    expect(status()).toBe(translate(locale, 'modelPicker.fallback'));
    for (const [fallbackReason, key] of [
      ['unsupported', 'modelPicker.fallbackUnsupported'],
      ['not_found', 'modelPicker.fallbackNotFound'],
      ['failed', 'modelPicker.fallbackFailed'],
    ] as const) {
      await updateEntry({ ...fallback, result: { ...fallback.result!, fallbackReason } });
      expect(status()).toBe(translate(locale, key));
      expect(refresh.disabled).toBe(false);
      expect(options()).toHaveLength(1);
    }
    await updateEntry({ ...fallback, error: 'connection lost' });
    expect(status()).toBe(translate(locale, 'modelPicker.error'));
    expect(options()).toHaveLength(1);
    await updateEntry(catalog('codex', [], 'none'));
    expect(status()).toBe(translate(locale, 'modelPicker.empty'));
    await type('own/model');
    expect(options()[0].textContent).toContain(translate(locale, 'modelPicker.custom'));
  });

  it('switches options with the adapter, clears its draft, and reloads on daemon or credential changes', async () => {
    await mount('codex', 'saved/private');
    await type('discard/draft');
    await mount('claude');
    expect(fetchModels).toHaveBeenCalledWith('claude');
    expect(input().value).toBe('saved/private');
    await open();
    expect(options()).toHaveLength(1);
    expect(options()[0].textContent).toContain('Claude Sonnet');
    fetchModels.mockClear();
    await act(async () => useAppStore.setState({ daemonUrl: 'http://new-target.test' }));
    await act(async () => useAppStore.setState({ authToken: 'new-token' }));
    expect(fetchModels.mock.calls).toEqual([['claude'], ['claude']]);
    await mount('shell');
    expect(input().disabled).toBe(true);
    expect(input().value).toBe('');
    expect(options()).toHaveLength(0);
    expect(changed).not.toHaveBeenCalled();
    expect(fetchModels).not.toHaveBeenCalledWith('shell');
  });

  it('renders the disabled shell explanation without fetching models', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await mount('shell', 'retired');
    await open();
    expect(input().placeholder).toBe(translate('zh-CN', 'modelPicker.shell'));
    expect(input().disabled).toBe(true);
    expect(input().getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(fetchModels).not.toHaveBeenCalled();
  });
});
