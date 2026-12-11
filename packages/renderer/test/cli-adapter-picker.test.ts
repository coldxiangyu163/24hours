// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  CliAdapterPicker,
  buildCliAdapterPickerSections,
  type CliAdapterPickerOption,
} from '../src/components/common/CliAdapterPicker';
import { useAppStore } from '../src/store/appStore';

const ADAPTERS: CliAdapterPickerOption[] = [
  { id: 'codex', name: 'Codex CLI', detected: true, version: 'codex-cli 0.169.0' },
  { id: 'opencode', name: 'OpenCode', detected: false },
  { id: 'claude', name: 'Claude Code', detected: true, version: '2.1.318 (Claude Code)' },
  { id: 'gemini', name: 'Gemini CLI', detected: false },
  { id: 'shell', name: 'Interactive Shell', detected: true },
];

let host: HTMLDivElement;
let root: Root;
const onChange = vi.fn<(id: string) => void>();

function Harness({
  initial,
  adapters = ADAPTERS,
  disabled,
  inDialog,
}: {
  initial: string;
  adapters?: CliAdapterPickerOption[];
  disabled?: boolean;
  inDialog?: boolean;
}) {
  const [value, setValue] = useState(initial);
  const picker = createElement(
    'fieldset',
    { disabled },
    createElement('label', { htmlFor: 'adapter-field' }, 'CLI Adapter'),
    createElement(CliAdapterPicker, {
      id: 'adapter-field',
      name: 'adapterId',
      testId: 'picker',
      label: 'CLI Adapter',
      value,
      adapters,
      pinnedIds: ['claude'],
      onChange: (next: string) => {
        onChange(next);
        setValue(next);
      },
    }),
  );
  return inDialog
    ? createElement('div', { role: 'dialog', 'aria-modal': 'true', 'data-testid': 'dialog' }, picker)
    : picker;
}

function trigger(): HTMLButtonElement {
  return host.querySelector<HTMLButtonElement>('[data-testid="picker"]')!;
}

function options(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[role="option"]')];
}

function activeValue(): string | undefined {
  const activeId = trigger().getAttribute('aria-activedescendant');
  return activeId ? document.getElementById(activeId)?.dataset.value : undefined;
}

async function render(element: ReturnType<typeof createElement>) {
  await act(async () => root.render(element));
}

async function press(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  await act(async () => {
    trigger().dispatchEvent(event);
  });
  return event;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.setState({ locale: 'en' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useAppStore.setState(useAppStore.getInitialState(), true);
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('buildCliAdapterPickerSections', () => {
  it('groups detected and missing adapters while preserving pickerOrder inside each group', () => {
    const sections = buildCliAdapterPickerSections(ADAPTERS, 'codex');
    expect(sections.map((s) => s.key)).toEqual(['detected', 'missing']);
    expect(sections[0].entries.map((a) => a.id)).toEqual(['codex', 'claude', 'shell']);
    expect(sections[1].entries.map((a) => a.id)).toEqual(['opencode', 'gemini']);
  });

  it('renders a single untitled section when all adapters share one status and keeps unknown values', () => {
    const detectedOnly = ADAPTERS.filter((a) => a.detected);
    expect(buildCliAdapterPickerSections(detectedOnly, 'codex')).toEqual([
      { key: 'all', entries: detectedOnly },
    ]);
    const withUnknown = buildCliAdapterPickerSections(detectedOnly, 'my-custom-cli');
    expect(withUnknown[0]).toEqual({
      key: 'unlisted',
      entries: [{ id: 'my-custom-cli', name: 'my-custom-cli', unlisted: true }],
    });
    expect(withUnknown[1].key).toBe('all');
  });
});

describe('CliAdapterPicker', () => {
  it('renders an integrated combobox trigger with brand icon, status dot, version, and hidden form value', async () => {
    await render(createElement(Harness, { initial: 'claude' }));
    const button = trigger();
    expect(button.tagName).toBe('BUTTON');
    expect(button.type).toBe('button');
    expect(button.getAttribute('role')).toBe('combobox');
    expect(button.getAttribute('aria-haspopup')).toBe('listbox');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.id).toBe('adapter-field');
    expect(button.dataset.value).toBe('claude');
    expect(button.labels?.[0]?.textContent).toBe('CLI Adapter');
    expect(button.querySelector('[data-cli-icon="claude"]')).not.toBeNull();
    expect(button.querySelector('[data-cli-status-dot="detected"]')).not.toBeNull();
    expect(button.textContent).toContain('Claude Code');
    expect(host.querySelector('[data-testid="picker-state"]')?.textContent).toBe('2.1.318');
    expect(host.querySelector('select')).toBeNull();
    expect(host.querySelector<HTMLInputElement>('input[type="hidden"][name="adapterId"]')?.value).toBe('claude');
  });

  it('opens a portal listbox with framed brand icons, readiness dots, groups, metadata, pinned tag, and check mark', async () => {
    await render(createElement(Harness, { initial: 'claude' }));
    await act(async () => trigger().click());

    const listbox = document.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(listbox).not.toBeNull();
    expect(host.contains(listbox)).toBe(false);
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(trigger().getAttribute('aria-controls')).toBe(listbox.id);
    expect(listbox.getAttribute('aria-label')).toBe('CLI Adapter');

    expect(options().map((o) => o.dataset.value)).toEqual(['codex', 'claude', 'shell', 'opencode', 'gemini']);
    for (const option of options()) {
      const id = option.dataset.value!;
      expect(option.querySelector(`[data-cli-icon-frame="${id}"] [data-cli-icon="${id}"]`)).not.toBeNull();
    }
    const dotOf = (id: string) =>
      document.querySelector(`[data-value="${id}"] [data-cli-status-dot]`)?.getAttribute('data-cli-status-dot');
    expect(dotOf('codex')).toBe('detected');
    expect(dotOf('gemini')).toBe('missing');

    const groups = [...document.querySelectorAll<HTMLElement>('[role="group"]')];
    expect(groups.map((g) => g.dataset.cliPickerGroup)).toEqual(['detected', 'missing']);
    expect(groups[0].textContent).toContain('Detected');
    // No group-wide opacity: muted metadata keeps WCAG AA contrast in light themes.
    expect(groups[1].className).not.toContain('opacity');
    const geminiRow = document.querySelector<HTMLElement>('[data-value="gemini"]')!;
    expect(geminiRow.querySelector('[data-cli-icon-frame="gemini"]')?.className).toContain('opacity-75');
    expect(geminiRow.querySelector('[data-cli-icon-frame="gemini"]')?.className).toContain('forced-colors:opacity-100');
    expect(geminiRow.querySelector('[data-cli-picker-name]')?.getAttribute('data-cli-picker-name')).toBe('missing');
    expect(document.querySelector('[data-value="codex"] [data-cli-icon-frame]')?.className).not.toContain('opacity-75');
    expect(document.getElementById(groups[1].getAttribute('aria-labelledby')!)?.textContent).toContain('Not installed');

    const codex = document.querySelector<HTMLElement>('[data-value="codex"]')!;
    expect(codex.textContent).toContain('codex · 0.169.0');
    expect(document.querySelector('[data-value="gemini"]')?.textContent).toContain('gemini · Not installed');
    expect(document.querySelector('[data-value="shell"]')?.textContent).toContain('shell · Ready');
    expect(document.querySelector('[data-cli-picker-pinned="claude"]')?.textContent).toBe('Pinned');
    // 当前值只有一项：aria-selected 与行尾对勾都跟着它，不跟着高亮走
    expect(document.querySelectorAll('[role="option"] [data-check]')).toHaveLength(1);
    expect(document.querySelector('[data-value="claude"] [data-check]')).not.toBeNull();
    expect(options().filter((o) => o.getAttribute('aria-selected') === 'true').map((o) => o.dataset.value)).toEqual(['claude']);
    expect(activeValue()).toBe('claude');
  });

  it('omits group titles when every adapter shares one status', async () => {
    await render(createElement(Harness, { initial: 'codex', adapters: ADAPTERS.filter((a) => a.detected) }));
    await act(async () => trigger().click());
    expect(document.querySelectorAll('[role="group"]')).toHaveLength(0);
    expect(options().map((o) => o.dataset.value)).toEqual(['codex', 'claude', 'shell']);
  });

  it('supports arrow, Home/End, typeahead, Enter, and Space keyboard selection', async () => {
    await render(createElement(Harness, { initial: 'codex' }));
    await act(async () => trigger().focus());

    await press('ArrowDown');
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(activeValue()).toBe('codex');
    await press('ArrowDown');
    expect(activeValue()).toBe('claude');
    await press('End');
    expect(activeValue()).toBe('gemini');
    await press('ArrowDown');
    expect(activeValue()).toBe('codex');
    await press('ArrowUp');
    expect(activeValue()).toBe('gemini');
    await press('Home');
    expect(activeValue()).toBe('codex');
    await press('o');
    expect(activeValue()).toBe('opencode');

    await press('Enter');
    expect(onChange).toHaveBeenLastCalledWith('opencode');
    expect(trigger().dataset.value).toBe('opencode');
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger());
    expect(host.querySelector('[data-testid="picker-state"]')?.textContent).toBe('Not installed');

    await press(' ');
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    await press('s');
    expect(activeValue()).toBe('shell');
    await press(' ');
    expect(onChange).toHaveBeenLastCalledWith('shell');
    expect(trigger().dataset.value).toBe('shell');
  });

  it('matches typeahead against the visible name as well as the id on the second line', async () => {
    await render(createElement(Harness, { initial: 'codex' }));
    await act(async () => trigger().focus());
    // 名称 Interactive Shell 以 i 开头，id 是 shell
    await press('i');
    expect(activeValue()).toBe('shell');
    await press('Escape');
    await press('s');
    expect(activeValue()).toBe('shell');
  });

  it('cycles same-letter typeahead within the window and still builds multi-character prefixes', async () => {
    let now = 10_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    onTestFinished(() => clock.mockRestore());
    await render(createElement(Harness, { initial: 'shell' }));
    await act(async () => trigger().focus());

    // The first key opens the list without discarding its typeahead buffer.
    await press('c');
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(activeValue()).toBe('codex');
    now += 100;
    await press('c');
    expect(activeValue()).toBe('claude');
    now += 100;
    await press('c');
    expect(activeValue()).toBe('codex');
    now += 100;
    await press('c');
    expect(activeValue()).toBe('claude');

    now += 1_000;
    await press('c');
    expect(activeValue()).toBe('codex');
    now += 100;
    await press('l');
    expect(activeValue()).toBe('claude');
    now += 1_000;
    await press('c');
    expect(activeValue()).toBe('codex');
    now += 100;
    await press('o');
    expect(activeValue()).toBe('codex');
    now += 100;
    await press('d');
    expect(activeValue()).toBe('codex');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('consumes Escape inside a dialog without letting the outer modal close, and closes on Tab', async () => {
    await render(createElement(Harness, { initial: 'codex', inDialog: true }));
    const dialog = host.querySelector<HTMLElement>('[data-testid="dialog"]')!;
    // Modal shells dismiss on Escape that bubbles past the React root.
    const outerEscape = vi.fn();
    const onDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') outerEscape();
    };
    document.addEventListener('keydown', onDocumentKeyDown);

    await act(async () => trigger().click());
    expect(dialog.querySelector('[role="listbox"]')).not.toBeNull();
    const escape = await press('Escape');
    expect(escape.defaultPrevented).toBe(true);
    expect(outerEscape).not.toHaveBeenCalled();
    expect(trigger().getAttribute('aria-expanded')).toBe('false');

    // A closed picker leaves Escape to the surrounding modal.
    await press('Escape');
    expect(outerEscape).toHaveBeenCalledTimes(1);

    await act(async () => trigger().click());
    await press('Tab');
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(onChange).not.toHaveBeenCalled();
    document.removeEventListener('keydown', onDocumentKeyDown);
  });

  it('chooses with the pointer, ignores re-selecting the current value, and closes on outside press', async () => {
    await render(createElement(Harness, { initial: 'codex' }));
    await act(async () => trigger().click());
    await act(async () => document.querySelector<HTMLElement>('[data-testid="picker-option-codex"]')!.click());
    expect(onChange).not.toHaveBeenCalled();

    await act(async () => trigger().click());
    await act(async () => document.querySelector<HTMLElement>('[data-testid="picker-option-gemini"]')!.click());
    expect(onChange).toHaveBeenCalledWith('gemini');
    expect(trigger().querySelector('[data-cli-status-dot="missing"]')).not.toBeNull();

    await act(async () => trigger().click());
    expect(document.querySelector('[role="listbox"]')).not.toBeNull();
    await act(async () => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });

  it('keeps an unknown saved adapter as a leading fallback option', async () => {
    await render(createElement(Harness, { initial: 'my-custom-cli' }));
    expect(trigger().textContent).toContain('my-custom-cli');
    expect(host.querySelector('[data-testid="picker-state"]')?.textContent).toBe('Custom CLI');
    await act(async () => trigger().click());
    expect(options()[0].dataset.value).toBe('my-custom-cli');
    expect(document.querySelector('[data-value="my-custom-cli"] [data-check]')).not.toBeNull();
    await press('ArrowDown');
    await press('Enter');
    expect(onChange).toHaveBeenLastCalledWith('codex');
  });

  it('stays closed inside a disabled fieldset', async () => {
    await render(createElement(Harness, { initial: 'codex', disabled: true }));
    expect(trigger().matches(':disabled')).toBe(true);
    await act(async () => trigger().click());
    await press('ArrowDown');
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });
});
