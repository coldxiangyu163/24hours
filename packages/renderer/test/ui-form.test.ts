// @vitest-environment jsdom
import { act, createElement, createRef, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasOverlayAbove } from '../src/components/common/overlayStack';
import { ToggleButton } from '../src/components/ui/toggle-button';
import { Checkbox, Radio, RadioGroup } from '../src/components/ui/checkbox';
import { Disclosure } from '../src/components/ui/disclosure';
import { Field } from '../src/components/ui/field';
import { Input, SearchInput, Textarea } from '../src/components/ui/input';
import { Kbd } from '../src/components/ui/kbd';
import { ListboxOption, Select, useListboxNavigation, type SelectOption } from '../src/components/ui/listbox';
import { SegmentedControl, type SegmentedOption } from '../src/components/ui/segmented-control';
import { Popover } from '../src/components/ui/popover';
import { NumberInput, Stepper } from '../src/components/ui/stepper';
import { Switch } from '../src/components/ui/switch';
import { useAppStore } from '../src/store/appStore';

// 表单组件的契约（docs/design-system.md「组件契约」）：键盘、aria、data-* 与受控值，断言不绑定 Tailwind 类名。

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.setState({ locale: 'en' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function render(node: ReactNode) {
  await act(async () => root.render(node));
}

async function key(target: Element, name: string) {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

async function click(target: Element) {
  await act(async () => {
    (target as HTMLElement).click();
  });
}

const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const $$ = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector));

/** 受控外壳：组件只报告新值，状态由测试持有，和页面的用法一致。 */
function Controlled<T>({ initial, children }: { initial: T; children: (value: T, set: (next: T) => void) => ReactNode }) {
  const [value, setValue] = useState(initial);
  return children(value, setValue);
}

describe('SegmentedControl', () => {
  type Filter = 'all' | 'open' | 'blocked' | 'done';
  const options: SegmentedOption<Filter>[] = [
    { value: 'all', label: 'All', count: 4 },
    { value: 'open', label: 'Open' },
    { value: 'blocked', label: 'Blocked', disabled: true },
    { value: 'done', label: 'Done' },
  ];

  it('默认是 radiogroup：只有当前项可 Tab 进入，方向键移动焦点并选中，跳过禁用项', async () => {
    const onChange = vi.fn();
    await render(
      createElement(Controlled<Filter>, {
        initial: 'all',
        children: (value, set) =>
          createElement(SegmentedControl<Filter>, {
            value,
            onChange: (next: Filter) => {
              onChange(next);
              set(next);
            },
            options,
            size: 'lg',
            'aria-label': 'Filter',
          }),
      }),
    );
    const group = $('[role="radiogroup"]');
    expect(group.getAttribute('aria-label')).toBe('Filter');
    expect(group.dataset.size).toBe('lg');
    expect(group.dataset.variant).toBe('tray');
    const radios = $$('[role="radio"]');
    expect(radios.map((radio) => radio.tabIndex)).toEqual([0, -1, -1, -1]);
    expect(radios[0]!.getAttribute('aria-checked')).toBe('true');
    expect(radios[0]!.dataset.state).toBe('checked');

    radios[0]!.focus();
    await key(radios[0]!, 'ArrowRight');
    expect(onChange).toHaveBeenLastCalledWith('open');
    expect(document.activeElement).toBe(radios[1]);
    expect(radios[1]!.getAttribute('aria-checked')).toBe('true');

    await key(radios[1]!, 'ArrowRight');
    expect(onChange).toHaveBeenLastCalledWith('done');
    expect(document.activeElement).toBe(radios[3]);

    // 循环到开头；Home、End 跳到两端的可用项
    await key(radios[3]!, 'ArrowRight');
    expect(onChange).toHaveBeenLastCalledWith('all');
    await key(radios[0]!, 'End');
    expect(onChange).toHaveBeenLastCalledWith('done');
    await key(radios[3]!, 'Home');
    expect(onChange).toHaveBeenLastCalledWith('all');
    expect($$('[role="radio"]').map((radio) => radio.tabIndex)).toEqual([0, -1, -1, -1]);
  });

  it('kind="tabs" 输出 tablist / tab，选中写 aria-selected，带 aria-controls', async () => {
    await render(
      createElement(SegmentedControl<'a' | 'b'>, {
        kind: 'tabs',
        variant: 'underline',
        value: 'b',
        onChange: () => undefined,
        options: [
          { value: 'a', label: 'A', id: 'tab-a', controls: 'panel-a' },
          { value: 'b', label: 'B', id: 'tab-b', controls: 'panel-b' },
        ],
        'aria-label': 'Panels',
      }),
    );
    expect($('[role="tablist"]').dataset.variant).toBe('underline');
    const tabs = $$('[role="tab"]');
    expect(tabs.map((tab) => tab.getAttribute('aria-selected'))).toEqual(['false', 'true']);
    expect(tabs.map((tab) => tab.getAttribute('aria-controls'))).toEqual(['panel-a', 'panel-b']);
    expect(tabs[1]!.id).toBe('tab-b');
    expect(tabs.every((tab) => !tab.hasAttribute('aria-checked'))).toBe(true);
  });
});

describe('SegmentedControl 透传与 ref', () => {
  it('选项透传 data-*、title、双击与拖放事件和各自的 ref；控件的 ref 指向能 Tab 进入的那一项', async () => {
    const onDoubleClick = vi.fn();
    const onDrop = vi.fn();
    const optionRef = createRef<HTMLButtonElement>();
    const controlRef = createRef<HTMLButtonElement>();
    const options: SegmentedOption[] = [
      { value: 'a', label: 'A', 'data-testid': 'tab-a', title: 'Tab A', onDoubleClick, ref: optionRef },
      { value: 'b', label: 'B', 'data-testid': 'tab-b', onDrop, onDragOver: (event) => event.preventDefault() },
    ];
    await render(
      createElement(Controlled<string>, {
        initial: 'b',
        children: (value, set) =>
          createElement(SegmentedControl, { value, onChange: set, options, kind: 'tabs', 'aria-label': 'Tabs', ref: controlRef }),
      }),
    );
    const a = $('[data-testid="tab-a"]');
    const b = $('[data-testid="tab-b"]');
    expect(a.title).toBe('Tab A');
    expect(a.dataset.value).toBe('a');
    expect(optionRef.current).toBe(a);
    expect(controlRef.current).toBe(b);
    await act(async () => {
      a.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      b.dispatchEvent(new Event('drop', { bubbles: true }));
    });
    expect(onDoubleClick).toHaveBeenCalledTimes(1);
    expect(onDrop).toHaveBeenCalledTimes(1);
    await click(a);
    expect(controlRef.current).toBe(a);
  });

  it('选项可以作拖动源：draggable、dragstart、dragend 写到选项按钮上', async () => {
    const onDragStart = vi.fn();
    const onDragEnd = vi.fn();
    const options: SegmentedOption[] = [
      { value: 'a', label: 'A', 'data-testid': 'tab-a', draggable: true, onDragStart, onDragEnd },
      { value: 'b', label: 'B', 'data-testid': 'tab-b' },
    ];
    await render(createElement(SegmentedControl, { value: 'a', onChange: () => undefined, options, kind: 'tabs', 'aria-label': 'Tabs' }));
    const a = $('[data-testid="tab-a"]');
    expect(a.getAttribute('draggable')).toBe('true');
    expect($('[data-testid="tab-b"]').hasAttribute('draggable')).toBe(false);
    await act(async () => {
      a.dispatchEvent(new Event('dragstart', { bubbles: true }));
      a.dispatchEvent(new Event('dragend', { bubbles: true }));
    });
    expect(onDragStart).toHaveBeenCalledTimes(1);
    expect(onDragEnd).toHaveBeenCalledTimes(1);
  });

  it('托盘溢出时竖向滚轮转成横向滚动；没溢出、横向手势和 Ctrl / ⌘ 加滚轮不拦截', async () => {
    const options: SegmentedOption[] = ['a', 'b', 'c'].map((value) => ({ value, label: value.toUpperCase() }));
    await render(
      createElement(SegmentedControl, { value: 'a', onChange: () => undefined, options, 'data-testid': 'tray', 'aria-label': 'Tray' }),
    );
    const tray = $('[data-testid="tray"]');
    let scrollWidth = 200;
    Object.defineProperty(tray, 'scrollWidth', { configurable: true, get: () => scrollWidth });
    Object.defineProperty(tray, 'clientWidth', { configurable: true, get: () => 200 });
    const wheel = (init: WheelEventInit) => {
      const event = new WheelEvent('wheel', { cancelable: true, ...init });
      tray.dispatchEvent(event);
      return event;
    };

    expect(wheel({ deltaY: 120 }).defaultPrevented).toBe(false);
    expect(tray.scrollLeft).toBe(0);

    scrollWidth = 600;
    expect(wheel({ deltaY: 120 }).defaultPrevented).toBe(true);
    expect(tray.scrollLeft).toBe(120);
    // 按行滚动：一行折成 16px
    expect(wheel({ deltaY: 3, deltaMode: 1 }).defaultPrevented).toBe(true);
    expect(tray.scrollLeft).toBe(168);
    expect(wheel({ deltaY: 120, ctrlKey: true }).defaultPrevented).toBe(false);
    expect(wheel({ deltaY: 120, metaKey: true }).defaultPrevented).toBe(false);
    expect(wheel({ deltaX: 60 }).defaultPrevented).toBe(false);
    expect(tray.scrollLeft).toBe(168);
  });
});

describe('ToggleButton', () => {
  it('输出 aria-pressed 与 data-state、data-size，切换由调用方的 onClick 完成', async () => {
    await render(
      createElement(Controlled<boolean>, {
        initial: false,
        children: (pressed, set) =>
          createElement(ToggleButton, { pressed, size: 'sm', onClick: () => set(!pressed) }, 'Wrap'),
      }),
    );
    const button = $('button');
    expect(button.getAttribute('type')).toBe('button');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(button.dataset.size).toBe('sm');
    await click(button);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.dataset.state).toBe('checked');
  });
});

describe('Field', () => {
  it('关联不穿过弹层：字段里的触发键打开的弹层，里面的输入框不拿字段的 id 和说明', async () => {
    await render(
      createElement(
        Field,
        { label: 'Font', description: 'Used across the app' },
        createElement(Popover, {
          'aria-label': 'Fonts',
          trigger: (props) => createElement('button', { ...props, type: 'button' }, 'Choose'),
          children: createElement(SearchInput, { 'aria-label': 'Search fonts' }),
        }),
      ),
    );
    await click($('button'));
    const search = $<HTMLInputElement>('input[aria-label="Search fonts"]');
    const label = $<HTMLLabelElement>('label');
    expect(search.id).not.toBe(label.htmlFor);
    expect(search.getAttribute('aria-describedby')).toBeNull();
  });

  it('给控件写好 id、aria-describedby；有错误时写 aria-invalid，错误顶替说明', async () => {
    await render(
      createElement(Controlled<string>, {
        initial: '',
        children: (value, set) =>
          createElement(
            Field,
            { label: 'Task name', description: 'Shown on cards', error: value ? undefined : 'Required' },
            createElement(Input, { size: 'lg', value, onChange: (event) => set(event.target.value) }),
          ),
      }),
    );
    const input = $<HTMLInputElement>('input');
    const label = $<HTMLLabelElement>('label');
    expect(label.htmlFor).toBe(input.id);
    expect(input.dataset.size).toBe('lg');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const message = document.getElementById(input.getAttribute('aria-describedby')!)!;
    expect(message.textContent).toBe('Required');
    expect(host.textContent).not.toContain('Shown on cards');

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Fix');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.hasAttribute('aria-invalid')).toBe(false);
    expect(document.getElementById(input.getAttribute('aria-describedby')!)!.textContent).toBe('Shown on cards');
  });

  it('错误用 role=alert 播报；replaceHint=false 时说明留着，两者都写进 aria-describedby；标签行右侧放 labelAction', async () => {
    await render(
      createElement(
        Field,
        {
          label: 'Port',
          description: '1024–65535',
          error: 'Needs admin rights',
          replaceHint: false,
          labelAction: createElement('button', { type: 'button' }, 'Reset'),
        },
        createElement(Input, null),
      ),
    );
    const input = $<HTMLInputElement>('input');
    const described = input.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)!);
    expect(described.map((node) => node.textContent)).toEqual(['1024–65535', 'Needs admin rights']);
    expect(described[1]!.getAttribute('role')).toBe('alert');
    expect(described[0]!.hasAttribute('role')).toBe(false);
    const label = $<HTMLLabelElement>('label');
    expect(label.parentElement!.querySelector('button')!.textContent).toBe('Reset');
  });

  it('row 布局给不能被 label 关联的 group 写 aria-labelledby，给开关写 id', async () => {
    await render(
      createElement('div', null,
        createElement(Field, { layout: 'row', label: 'Parallel tasks' },
          createElement(Stepper, { value: 3, onChange: () => undefined, min: 1, max: 10 })),
        createElement(Field, { layout: 'row', label: 'Launch at login', description: 'Runs in the background' },
          createElement(Switch, { checked: true, onChange: () => undefined })),
      ),
    );
    const [stepperLabel, switchLabel] = $$('label');
    expect($('[role="group"]').getAttribute('aria-labelledby')).toBe(stepperLabel!.id);
    const toggle = $('[role="switch"]');
    expect((switchLabel as HTMLLabelElement).htmlFor).toBe(toggle.id);
    expect(document.getElementById(toggle.getAttribute('aria-describedby')!)!.textContent).toBe('Runs in the background');
  });

  it('row 布局的上下排断点默认 26rem，可以用 stackBelow 选宽一档', async () => {
    await render(
      createElement('div', null,
        createElement(Field, { layout: 'row', label: 'Language' }, createElement(Input, null)),
        createElement(Field, { layout: 'row', label: 'Font', stackBelow: '40rem' }, createElement(Input, null), createElement(Input, null)),
      ),
    );
    const rows = $$('[data-layout="row"]');
    expect(rows.map((row) => row.dataset.stackBelow)).toEqual(['26rem', '40rem']);
    // 几个控件放在同一列里，都拿得到 Field 的关联
    expect(rows[1]!.querySelectorAll('input')).toHaveLength(2);
  });
});

describe('SearchInput', () => {
  it('有内容时出现清除键；点清除键或按 Esc 清空并留在输入框，Esc 不传给外层', async () => {
    const outer = vi.fn();
    window.addEventListener('keydown', outer);
    await render(
      createElement(Controlled<string>, {
        initial: 'merge',
        children: (value, set) =>
          createElement(SearchInput, { value, onChange: (event) => set(event.target.value), 'aria-label': 'Search' }),
      }),
    );
    const input = $<HTMLInputElement>('input[type="search"]');
    const clear = $<HTMLButtonElement>('button[aria-label="Clear search"]');
    expect(clear.dataset.size).toBe('sm');
    await click(clear);
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
    expect(document.querySelector('button[aria-label="Clear search"]')).toBeNull();

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'gate');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const escape = await key(input, 'Escape');
    expect(escape.defaultPrevented).toBe(true);
    expect(input.value).toBe('');
    expect(outer).not.toHaveBeenCalled();

    // 已空：Esc 不拦截，交给外层浮层
    const again = await key(input, 'Escape');
    expect(again.defaultPrevented).toBe(false);
    expect(outer).toHaveBeenCalledTimes(1);
    window.removeEventListener('keydown', outer);
  });
});

describe('Input 插槽、Textarea 与 Kbd', () => {
  it('leading、trailing 包在外层里，className 加在外层；插槽文字经 aria-describedby 读出', async () => {
    await render(
      createElement(Input, { leading: 'https://', trailing: '.local', className: 'w-64', 'aria-label': 'Host', 'aria-describedby': 'hint' }),
    );
    const input = $<HTMLInputElement>('input');
    expect(input.parentElement!.className).toContain('w-64');
    expect(input.className).not.toContain('w-64');
    const ids = input.getAttribute('aria-describedby')!.split(' ');
    expect(ids[0]).toBe('hint');
    expect(ids.slice(1).map((id) => document.getElementById(id)!.textContent)).toEqual(['https://', '.local']);
  });

  it('没有插槽时还是单个 input；Textarea 的 resize 写到 data-resize；Kbd 透传 aria-hidden', async () => {
    await render(
      createElement('div', null,
        createElement(Input, { className: 'w-40', 'aria-label': 'Plain' }),
        createElement(Textarea, { resize: 'none', 'aria-label': 'Notes' }),
        createElement(Kbd, { 'aria-hidden': true }, '⌘K'),
      ),
    );
    const input = $<HTMLInputElement>('input');
    expect(input.className).toContain('w-40');
    expect(input.parentElement!.tagName).toBe('DIV');
    expect($('textarea').dataset.resize).toBe('none');
    expect($('kbd').getAttribute('aria-hidden')).toBe('true');
    expect($('kbd').textContent).toBe('⌘K');
  });
});

describe('SearchInput 选项', () => {
  it('size=lg 写 data-size；trailing 在内容为空时显示，有内容时让位给清除键', async () => {
    await render(
      createElement(Controlled<string>, {
        initial: '',
        children: (value, set) =>
          createElement(SearchInput, {
            size: 'lg',
            value,
            onChange: (event) => set(event.target.value),
            trailing: createElement(Kbd, { 'aria-hidden': true }, '⌘K'),
            'aria-label': 'Search',
          }),
      }),
    );
    const input = $<HTMLInputElement>('input[type="search"]');
    expect(input.parentElement!.dataset.size).toBe('lg');
    expect($('kbd')).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'gate');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.querySelector('kbd')).toBeNull();
    expect($('button[aria-label="Clear search"]')).not.toBeNull();
  });

  it('escapeBehavior="propagate"：Esc 不拦截、不清空，直接交给外层', async () => {
    const outer = vi.fn();
    window.addEventListener('keydown', outer);
    await render(createElement(SearchInput, { defaultValue: 'merge', escapeBehavior: 'propagate', 'aria-label': 'Search' }));
    const input = $<HTMLInputElement>('input[type="search"]');
    const escape = await key(input, 'Escape');
    expect(escape.defaultPrevented).toBe(false);
    expect(input.value).toBe('merge');
    expect(outer).toHaveBeenCalledTimes(1);
    window.removeEventListener('keydown', outer);
  });
});

describe('Select', () => {
  const options: SelectOption[] = [
    { value: 'bash', label: 'Bash' },
    { value: 'go', label: 'Go' },
    { value: 'java', label: 'Java', disabled: true },
    { value: 'javascript', label: 'JavaScript' },
    { value: 'rust', label: 'Rust' },
  ];

  async function mountSelect(onChange = vi.fn()) {
    await render(
      createElement(Controlled<string>, {
        initial: 'go',
        children: (value, set) =>
          createElement(Select, {
            value,
            onChange: (next: string) => {
              onChange(next);
              set(next);
            },
            options,
            size: 'lg',
            'aria-label': 'Language',
          }),
      }),
    );
    const trigger = $<HTMLButtonElement>('[role="combobox"]');
    trigger.focus();
    return trigger;
  }

  const active = (trigger: HTMLElement) =>
    document.getElementById(trigger.getAttribute('aria-activedescendant') ?? '')?.textContent;

  it('↑↓ 打开并移动高亮（跳过禁用项），aria-selected 只标当前值，Enter 选中后关闭并留在触发键', async () => {
    const onChange = vi.fn();
    const trigger = await mountSelect(onChange);
    expect(trigger.dataset.size).toBe('lg');
    expect(trigger.getAttribute('aria-haspopup')).toBe('listbox');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    await key(trigger, 'ArrowDown');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(trigger.dataset.state).toBe('open');
    const listbox = document.getElementById(trigger.getAttribute('aria-controls')!)!;
    expect(listbox.getAttribute('role')).toBe('listbox');
    expect(active(trigger)).toBe('Go');

    await key(trigger, 'ArrowDown');
    expect(active(trigger)).toBe('JavaScript');
    const selected = $$('[role="option"][aria-selected="true"]');
    expect(selected.map((option) => option.textContent)).toEqual(['Go']);
    expect($$('[role="option"][data-highlighted="true"]').map((option) => option.textContent)).toEqual(['JavaScript']);

    await key(trigger, 'End');
    expect(active(trigger)).toBe('Rust');
    await key(trigger, 'Home');
    expect(active(trigger)).toBe('Bash');

    await key(trigger, 'Enter');
    expect(onChange).toHaveBeenCalledWith('bash');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.textContent).toBe('Bash');
    expect(document.activeElement).toBe(trigger);
  });

  it('首字母跳转：关着时打开并跳到匹配项，跳过禁用项；连续输入拼成前缀，停顿后重新开始', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const trigger = await mountSelect();
    await key(trigger, 'j');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(active(trigger)).toBe('JavaScript');
    await key(trigger, 'r');
    expect(active(trigger)).toBe('JavaScript');
    now += 600;
    await key(trigger, 'r');
    expect(active(trigger)).toBe('Rust');
    vi.restoreAllMocks();
  });

  it('打开时 Esc 只关弹层、不改值、不传给外层；弹层在浮层栈里；关着时 Esc 不拦截', async () => {
    const outer = vi.fn();
    const onWindowKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') outer();
    };
    window.addEventListener('keydown', onWindowKey);
    const onChange = vi.fn();
    const trigger = await mountSelect(onChange);

    const closed = await key(trigger, 'Escape');
    expect(closed.defaultPrevented).toBe(false);
    expect(outer).toHaveBeenCalledTimes(1);

    await key(trigger, 'ArrowDown');
    expect(hasOverlayAbove(host)).toBe(true);
    await key(trigger, 'ArrowDown');
    const escape = await key(trigger, 'Escape');
    expect(escape.defaultPrevented).toBe(true);
    expect(outer).toHaveBeenCalledTimes(1);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
    expect(hasOverlayAbove(host)).toBe(false);
    window.removeEventListener('keydown', onWindowKey);
  });

  it('带修饰键的 Enter 不处理：⌘↵ / Ctrl+↵ 留给外层的提交快捷键，下拉不打开、事件不被拦下', async () => {
    const onChange = vi.fn();
    await render(createElement(Select, { value: 'go', onChange, options, 'aria-label': 'Language' }));
    const trigger = $('[role="combobox"]');
    for (const init of [{ metaKey: true }, { ctrlKey: true }]) {
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
      await act(async () => {
        trigger.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(false);
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
    }
    expect(onChange).not.toHaveBeenCalled();
  });

  it('点选项选中并关闭；点禁用项不选中；禁用时不打开', async () => {
    const onChange = vi.fn();
    const trigger = await mountSelect(onChange);
    await click(trigger);
    const java = $$('[role="option"]').find((option) => option.textContent === 'Java')!;
    expect(java.getAttribute('aria-disabled')).toBe('true');
    await click(java);
    expect(onChange).not.toHaveBeenCalled();
    await click($$('[role="option"]').find((option) => option.textContent === 'Rust')!);
    expect(onChange).toHaveBeenCalledWith('rust');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    await render(createElement(Select, { value: 'go', onChange, options, disabled: true, 'aria-label': 'Language' }));
    const disabled = $<HTMLButtonElement>('[role="combobox"]');
    expect(disabled.disabled).toBe(true);
    await key(disabled, 'ArrowDown');
    expect(disabled.getAttribute('aria-expanded')).toBe('false');
  });
});

describe('Select ref、选项说明与 useListboxNavigation', () => {
  it('Select 的 ref 指向触发键；选项的 description 是第二行', async () => {
    const ref = createRef<HTMLButtonElement>();
    const options: SelectOption[] = [
      { value: 'squash', label: 'Squash', description: 'One commit' },
      { value: 'merge', label: 'Merge' },
    ];
    await render(createElement(Select, { value: 'squash', onChange: () => undefined, options, 'aria-label': 'Mode', ref }));
    const trigger = $<HTMLButtonElement>('[role="combobox"]');
    expect(ref.current).toBe(trigger);
    await click(trigger);
    const [first, second] = $$('[role="option"]');
    expect(first!.querySelector('[data-slot="description"]')!.textContent).toBe('One commit');
    expect(second!.querySelector('[data-slot="description"]')).toBeNull();
  });

  it('钩子：可输入的组合框关掉首字母和空格选中，Home、End 留给光标，loop 时 ↓ 到底绕回第一项', async () => {
    const onSelect = vi.fn();
    const items = [{ label: 'Alpha' }, { label: 'Beta', disabled: true }, { label: 'Gamma' }];
    function Combo() {
      const [open, setOpen] = useState(false);
      const nav = useListboxNavigation({ items, selectedIndex: -1, open, onOpenChange: setOpen, onSelect, loop: true, editable: true });
      return createElement(
        'div',
        null,
        createElement('input', { 'data-testid': 'combo', 'data-active': nav.active, 'data-open': open, onKeyDown: nav.onKeyDown }),
        open && items.map((item, index) => createElement(ListboxOption, { key: item.label, selected: false, highlighted: index === nav.active, disabled: item.disabled }, item.label)),
      );
    }
    await render(createElement(Combo));
    const input = $<HTMLInputElement>('[data-testid="combo"]');
    expect((await key(input, 'g')).defaultPrevented).toBe(false);
    expect((await key(input, ' ')).defaultPrevented).toBe(false);
    expect(input.dataset.open).toBe('false');
    await key(input, 'ArrowDown');
    expect(input.dataset.open).toBe('true');
    expect(input.dataset.active).toBe('0');
    await key(input, 'ArrowDown');
    expect(input.dataset.active).toBe('2');
    await key(input, 'ArrowDown');
    expect(input.dataset.active).toBe('0');
    expect((await key(input, 'End')).defaultPrevented).toBe(false);
    expect((await key(input, 'Home')).defaultPrevented).toBe(false);
    expect(input.dataset.active).toBe('0');
    await key(input, 'Enter');
    expect(onSelect).toHaveBeenCalledWith(0);
    const escape = await key(input, 'Escape');
    expect(escape.defaultPrevented).toBe(true);
    expect(input.dataset.open).toBe('false');
  });

  it('钩子：openWhenEmpty 时空列表也能用 ↓ 打开；可输入的框没有高亮项时 Enter 交给调用方，不关弹层', async () => {
    const onSelect = vi.fn();
    function Combo({ openWhenEmpty }: { openWhenEmpty: boolean }) {
      const [open, setOpen] = useState(false);
      const nav = useListboxNavigation({ items: [], selectedIndex: -1, open, onOpenChange: setOpen, onSelect, editable: true, openWhenEmpty });
      return createElement('input', { 'data-testid': `combo-${openWhenEmpty}`, 'data-open': open, onKeyDown: nav.onKeyDown });
    }
    await render(createElement('div', null, createElement(Combo, { openWhenEmpty: false }), createElement(Combo, { openWhenEmpty: true })));
    const closedOnly = $<HTMLInputElement>('[data-testid="combo-false"]');
    await key(closedOnly, 'ArrowDown');
    expect(closedOnly.dataset.open).toBe('false');
    const input = $<HTMLInputElement>('[data-testid="combo-true"]');
    await key(input, 'ArrowDown');
    expect(input.dataset.open).toBe('true');
    expect((await key(input, 'Enter')).defaultPrevented).toBe(false);
    expect(input.dataset.open).toBe('true');
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe('Stepper 与 NumberInput', () => {
  it('外层 role=group，减、加键的名称来自 i18n，到上下限时禁用', async () => {
    await render(
      createElement(Controlled<number>, {
        initial: 9,
        children: (value, set) =>
          createElement(Stepper, { value, onChange: set, min: 1, max: 10, 'aria-label': 'Parallel tasks' }),
      }),
    );
    expect($('[role="group"]').getAttribute('aria-label')).toBe('Parallel tasks');
    const decrease = $<HTMLButtonElement>('button[aria-label="Decrease"]');
    const increase = $<HTMLButtonElement>('button[aria-label="Increase"]');
    expect(decrease.dataset.step).toBe('decrement');
    await click(increase);
    expect($('output').textContent).toBe('10');
    expect(increase.disabled).toBe(true);
    await click(decrease);
    expect($('output').textContent).toBe('9');
  });

  it('ref 指向第一个能聚焦的键：减键，到下限时是加键', async () => {
    const ref = createRef<HTMLButtonElement>();
    await render(
      createElement(Controlled<number>, {
        initial: 2,
        children: (value, set) => createElement(Stepper, { value, onChange: set, min: 1, max: 10, 'aria-label': 'Count', ref }),
      }),
    );
    expect(ref.current?.dataset.step).toBe('decrement');
    await click(ref.current!);
    expect($('output').textContent).toBe('1');
    expect(ref.current?.dataset.step).toBe('increment');
  });

  it('数值输入是 type=number，单位经 aria-describedby 读出', async () => {
    await render(createElement(NumberInput, { defaultValue: '300', unit: 'ms', 'aria-label': 'Delay', size: 'lg' }));
    const input = $<HTMLInputElement>('input');
    expect(input.type).toBe('number');
    expect(input.dataset.size).toBe('lg');
    expect(document.getElementById(input.getAttribute('aria-describedby')!)!.textContent).toBe('ms');
  });
});

describe('Switch、Checkbox、Radio', () => {
  it('Switch 是 role=switch，点击切换，输出 data-size 与 data-state', async () => {
    await render(
      createElement(Controlled<boolean>, {
        initial: false,
        children: (checked, set) => createElement(Switch, { checked, onChange: set, size: 'sm', 'aria-label': 'Wrap' }),
      }),
    );
    const toggle = $('[role="switch"]');
    expect(toggle.dataset.size).toBe('sm');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    await click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(toggle.dataset.state).toBe('checked');
  });

  it('Checkbox 的 indeterminate 写到 DOM 属性上，文字包在 label 里；Radio 是原生单选', async () => {
    await render(
      createElement('div', null,
        createElement(Checkbox, { checked: false, indeterminate: true, onChange: () => undefined }, 'Select all'),
        createElement(Radio, { name: 'freq', checked: true, onChange: () => undefined }, 'Daily'),
      ),
    );
    const checkbox = $<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox.indeterminate).toBe(true);
    expect(checkbox.dataset.state).toBe('indeterminate');
    expect(checkbox.closest('label')!.textContent).toBe('Select all');
    const radio = $<HTMLInputElement>('input[type="radio"]');
    expect(radio.checked).toBe(true);
    expect(radio.dataset.state).toBe('checked');
  });

  it('不带文字的复选框外面包一层 label（触屏放大点击区），点它照样切换', async () => {
    const onChange = vi.fn();
    await render(createElement(Checkbox, { 'aria-label': 'Select row', onChange }));
    const checkbox = $<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox.parentElement!.tagName).toBe('LABEL');
    await click(checkbox.parentElement!);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(checkbox.checked).toBe(true);
  });
});

describe('RadioGroup、Checkbox 的说明与 Select 的前置图标', () => {
  it('RadioGroup 在 Field 里由标签命名、说明经 aria-describedby 读出；里面的 Radio 不拿字段的 id', async () => {
    await render(
      createElement(
        Field,
        { label: 'Dispatch routing', description: 'Routing to Advisor queues triage in Inbox.' },
        createElement(
          RadioGroup,
          null,
          createElement(Radio, { name: 'route', value: 'advisor', defaultChecked: true }, 'Advisor'),
          createElement(Radio, { name: 'route', value: 'dev' }, 'Dev'),
        ),
      ),
    );
    const group = $('[role="radiogroup"]');
    expect(document.getElementById(group.getAttribute('aria-labelledby')!)?.textContent).toBe('Dispatch routing');
    expect(document.getElementById(group.getAttribute('aria-describedby')!)?.textContent).toBe(
      'Routing to Advisor queues triage in Inbox.',
    );
    const radios = $$('input[type="radio"]');
    expect(radios).toHaveLength(2);
    expect(radios.every((radio) => !radio.id && !radio.hasAttribute('aria-describedby'))).toBe(true);
  });

  it('Field 不给控件时只有标签和说明', async () => {
    await render(createElement(Field, { label: 'Dispatch routing', description: 'Queue in Inbox without dispatching.' }));
    expect($('label').textContent).toBe('Dispatch routing');
    expect($('p').textContent).toBe('Queue in Inbox without dispatching.');
    expect($$('[data-layout="column"] > div')).toHaveLength(0);
  });

  it('Checkbox 的 description 排在文字下面，经 aria-describedby 读出，和自己写的说明拼在一起', async () => {
    await render(
      createElement(
        Checkbox,
        { 'aria-describedby': 'outer-hint', description: 'No Advisor pane in this workspace.' },
        'Dispatch to Advisor',
      ),
    );
    const checkbox = $<HTMLInputElement>('input[type="checkbox"]');
    const [outer, own] = checkbox.getAttribute('aria-describedby')!.split(' ');
    expect(outer).toBe('outer-hint');
    expect(document.getElementById(own!)?.textContent).toBe('No Advisor pane in this workspace.');
    expect(checkbox.closest('label')?.textContent).toBe('Dispatch to Advisor');
  });

  it('Select 的 leading 只在触发键里，对读屏隐藏，弹层里的选项不带', async () => {
    const options: SelectOption[] = [
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
    ];
    await render(
      createElement(Select, {
        value: 'medium',
        onChange: vi.fn(),
        options,
        'aria-label': 'Priority',
        leading: createElement('svg', { 'data-icon': 'flag' }),
      }),
    );
    const trigger = $('[role="combobox"]');
    const leading = trigger.querySelector('[data-slot="leading"]')!;
    expect(leading.getAttribute('aria-hidden')).toBe('true');
    expect(leading.querySelector('[data-icon="flag"]')).not.toBeNull();
    await click(trigger);
    expect($$('[role="option"] [data-icon="flag"]')).toHaveLength(0);
  });
});

describe('Disclosure', () => {
  function Sample({ summary = 'Title, priority', count = 0 }: { summary?: string; count?: number }) {
    const [open, setOpen] = useState(false);
    return createElement(
      Disclosure,
      { open, onOpenChange: setOpen, label: 'More options', summary, count, divided: true, 'data-testid': 'more' },
      createElement(Input, { 'aria-label': 'Title' }),
    );
  }

  it('收起时面板不在 DOM 里、摘要在；展开后 aria-controls 指向面板、摘要不再显示', async () => {
    await render(createElement(Sample));
    const toggle = $('[data-testid="more-toggle"]');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.hasAttribute('aria-controls')).toBe(false);
    expect($('[data-testid="more-summary"]').textContent).toBe('Title, priority');
    expect(document.querySelector('[data-testid="more-panel"]')).toBeNull();
    expect($('[data-testid="more"]').getAttribute('data-state')).toBe('closed');

    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)).toBe($('[data-testid="more-panel"]'));
    expect($('[data-testid="more-panel"]').querySelector('input[aria-label="Title"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="more-summary"]')).toBeNull();
    expect($('[data-testid="more"]').getAttribute('data-state')).toBe('open');
  });

  it('文字在前、箭头在后；计数大于 0 时跟在文字后面，0 时不显示', async () => {
    await render(createElement(Sample, { count: 2 }));
    const toggle = $('[data-testid="more-toggle"]');
    const label = toggle.firstElementChild!;
    expect(label.firstElementChild?.textContent).toBe('More options');
    expect(label.lastElementChild?.tagName.toLowerCase()).toBe('svg');
    expect($('[data-testid="more-badge"]').textContent).toBe('2');
    await render(createElement(Sample, { count: 0 }));
    expect(document.querySelector('[data-testid="more-badge"]')).toBeNull();
  });
});
