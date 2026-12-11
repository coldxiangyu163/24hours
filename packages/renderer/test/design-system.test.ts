import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Badge, badgeClass, StatusDot } from '../src/components/ui/badge';
import { Button, buttonClass, type ButtonSize, type ButtonVariant } from '../src/components/ui/button';
import { Card, cardClass } from '../src/components/ui/card';
import { Checkbox, Radio, RadioGroup } from '../src/components/ui/checkbox';
import { Input, SearchInput } from '../src/components/ui/input';
import { Kbd } from '../src/components/ui/kbd';
import { ListRow, listRowClass } from '../src/components/ui/list-row';
import { Select, selectTriggerClass } from '../src/components/ui/listbox';
import { SegmentedControl } from '../src/components/ui/segmented-control';
import { Spinner } from '../src/components/ui/spinner';
import { Stepper } from '../src/components/ui/stepper';
import { ToggleButton } from '../src/components/ui/toggle-button';

// 守护 docs/design-system.md 的契约：页面不手写按钮配方，Button 的 className 只用来摆放；
// 颜色、层级、字号、焦点只用令牌和共用组件。

const SRC = join(__dirname, '..', 'src');

// 组件层与规范页本身可以写按钮配方、原生 select
const OWNERS = ['components/ui/', 'design/'];

function sourceFiles(dir = SRC): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(path) ? [path] : [];
  });
}

const relPath = (path: string) => relative(SRC, path).split(sep).join('/');
const startsWithAny = (path: string, prefixes: string[]) => prefixes.some((prefix) => path.startsWith(prefix));

interface OpeningTag {
  line: number;
  attrs: string;
}

/** 开标签截到下一个 JSX 标签开头为止，避免被 onClick={() => …} 里的 > 截断。 */
function openingTags(source: string, tag: string): OpeningTag[] {
  const tags: OpeningTag[] = [];
  const re = new RegExp(`<${tag}(?=[\\s>])`, 'g');
  for (let match = re.exec(source); match; match = re.exec(source)) {
    const rest = source.slice(match.index + tag.length + 1, match.index + 6000);
    const end = rest.search(/<[A-Za-z/]/);
    tags.push({
      line: source.slice(0, match.index).split('\n').length,
      attrs: end === -1 ? rest : rest.slice(0, end),
    });
  }
  return tags;
}

/**
 * 取 className 表达式里的全部类名：直接按原文切分，不解析字符串字面量，
 * 这样三元表达式和嵌套模板字符串里的类名也能扫到。
 */
function classTokens(attrs: string): string[] {
  const start = attrs.search(/\bclassName=/);
  if (start === -1) return [];
  let value = attrs.slice(start + 'className='.length);
  if (value.startsWith('"')) {
    value = value.slice(1, value.indexOf('"', 1));
  } else if (value.startsWith('{')) {
    let depth = 0;
    let end = 0;
    for (; end < value.length; end += 1) {
      if (value[end] === '{') depth += 1;
      if (value[end] === '}') depth -= 1;
      if (depth === 0) break;
    }
    value = value.slice(1, end);
  }
  return value
    .split(/[\s'"`{},]+|\$(?=\{)/)
    .filter((token) => /^[!\w@-][\w:@!\-[\]()/.%#&>*=~+]*$/.test(token));
}

/** 去掉 hover:、sm:、max-md:、group-hover: 这类前缀，留下基础工具类。 */
const baseUtility = (token: string) => token.slice(token.lastIndexOf(':') + 1).replace(/^!/, '');

// 实心强调底与次按钮的描边配方：只能出现在 Button 里
const BUTTON_RECIPES = ['bg-[var(--accent)]', 'shadow-[var(--shadow-control)]'];
// Button 的 className 不能覆盖的尺寸与外观；等宽字体 font-mono-code 是内容排版（提交哈希这类标签），允许
const OVERRIDES =
  /^(?!font-mono-code$)(?:h|min-h|max-h|size|p|px|py|pl|pr|pt|pb|gap|rounded|text|font|bg|border|ring|shadow)(?:-|$)/;

const allFiles = sourceFiles().map((path) => ({ path: relPath(path), source: readFileSync(path, 'utf8') }));
// JSX 标签只在 .tsx 里；类名常量在 .ts 里也有
const files = allFiles.filter(({ path }) => path.endsWith('.tsx'));

/** 逐行找 pattern，返回「路径:行号 命中的文字」。 */
function lineHits(pattern: RegExp, skip: (path: string) => boolean = () => false): string[] {
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  const hits: string[] = [];
  for (const { path, source } of allFiles) {
    if (skip(path)) continue;
    source.split('\n').forEach((text, index) => {
      const found = text.match(global);
      if (found) hits.push(`${path}:${index + 1} ${found.join(' ')}`);
    });
  }
  return hits;
}

describe('设计规范守护（docs/design-system.md「按钮」）', () => {
  it('页面里的原生 button 不手写主按钮、次按钮的配方', () => {
    const violations: string[] = [];
    let scanned = 0;
    for (const { path, source } of files) {
      if (startsWithAny(path, OWNERS)) continue;
      for (const { line, attrs } of openingTags(source, 'button')) {
        scanned += 1;
        // 菜单项、页签、选中态开关属于后续的菜单与分段组件，不在按钮契约里
        if (/\brole=|aria-(?:pressed|selected|checked)=/.test(attrs)) continue;
        const hits = classTokens(attrs).filter((token) => BUTTON_RECIPES.includes(baseUtility(token)));
        if (hits.length > 0) violations.push(`${path}:${line} ${hits.join(' ')}`);
      }
    }
    expect(scanned).toBeGreaterThan(0);
    expect(violations, '改用 components/ui/button.tsx 的 Button').toEqual([]);
  });

  it('类名常量里也不写主按钮配方（强调色实心底加白字）', () => {
    const solidAccent = /(?<![\w-])bg-\[var\(--accent\)\](?![\w/-])/;
    const violations: string[] = [];
    for (const { path, source } of files) {
      if (startsWithAny(path, OWNERS)) continue;
      source.split('\n').forEach((text, index) => {
        if (solidAccent.test(text) && /(?<![\w-])text-white(?![\w/-])/.test(text)) {
          violations.push(`${path}:${index + 1}`);
        }
      });
    }
    expect(violations, '改用 Button variant="tinted" 或 buttonClass').toEqual([]);
  });

  it('Button 与 CopyButton 的 className 只用来摆放，不覆盖尺寸和外观', () => {
    const violations: string[] = [];
    for (const { path, source } of files) {
      if (startsWithAny(path, OWNERS)) continue;
      const tags = [...openingTags(source, 'Button'), ...openingTags(source, 'CopyButton')];
      for (const { line, attrs } of tags) {
        const hits = classTokens(attrs).filter((token) => OVERRIDES.test(baseUtility(token)));
        if (hits.length > 0) violations.push(`${path}:${line} ${hits.join(' ')}`);
      }
    }
    expect(violations, '需要新外观时改 Button 组件，不在页面覆盖').toEqual([]);
  });

});

describe('设计规范守护（docs/design-system.md「令牌」「焦点」「组件契约」）', () => {
  it('不去掉焦点外框：outline 是高对比度模式下唯一留得住的焦点指示', () => {
    expect(lineHits(/(?<![\w-])(?:[\w-]+:)*outline-(?:none|hidden)(?![\w-])/), '用 .focus-ring 或 .focus-ring-inset').toEqual([]);
  });

  it('数字 z 值只用于组件内部的局部层叠（不超过 20），全局层用 --z-* 令牌', () => {
    const hits = lineHits(/(?<![\w-])(?:[\w-]+:)*-?z-(?:\d+|\[\d+\])(?![\w-])/).filter((hit) =>
      hit
        .slice(hit.indexOf(' ') + 1)
        .split(' ')
        .some((token) => Number(token.replace(/^.*z-\[?(\d+)\]?$/, '$1')) > 20),
    );
    expect(hits, '改用 z-[var(--z-sticky)] … z-[var(--z-tooltip)]').toEqual([]);
  });

  it('状态色只用 --ok/--warn/--danger/--info 令牌，不用 Tailwind 调色板', () => {
    const palette =
      /(?<![\w-])(?:[\w-]+:)*(?:text|bg|border|ring|outline|fill|stroke|from|via|to|divide|decoration|shadow|accent|caret)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}(?:\/\d+)?(?![\w-])/;
    expect(lineHits(palette), '改用 tone 或 -bg/-fg/-border/-dot 令牌').toEqual([]);
  });

  it('字号只用 text-11 … text-20 这一档字阶，不写任意值', () => {
    // 主题缩略图是按比例缩小的示意画，文字不属于界面字阶
    const illustrations = ['components/common/ThemePreview.tsx'];
    const arbitrary = /(?<![\w-])(?:[\w-]+:)*text-\[(?:length:)?[\d.]+(?:rem|px|em)\](?![\w-])/;
    expect(lineHits(arbitrary, (path) => illustrations.includes(path)), '改用 @theme 里的 text-11 … text-20').toEqual([]);
  });

  it('页面不用原生 select：下拉用 components/ui/listbox.tsx 的 Select', () => {
    const violations = files
      .filter(({ path }) => !startsWithAny(path, OWNERS))
      .flatMap(({ path, source }) => openingTags(source, 'select').map(({ line }) => `${path}:${line}`));
    expect(violations).toEqual([]);
  });
});

// 弹窗外壳、抽屉外壳是共用组件，内部尺寸（头部上下 14 这类）由组件定
const SHELLS = ['components/common/ModalShell.tsx', 'components/common/DrawerShell.tsx'];

describe('设计规范守护（docs/design-system.md「间距」「折叠行」「字段」）', () => {
  it('页面的间距只取阶梯上的值：4、8、12、16、24，以及 32、48 这类大留白；20 只做内边距和与它对齐的外边距', () => {
    // 2（0.5）、6（1.5）只给控件内部，静态分不出来，不在这里拦；任意值（对齐图标、窗口按钮的偏移）另列
    const offLadder =
      /(?<![\w-])(?:[\w-]+:)*-?(?:(?:m|mx|my|mt|mb|ml|mr|ms|me|p|px|py|pt|pb|pl|pr|ps|pe|gap|gap-x|gap-y|space-x|space-y)-(?:0\.75|2\.5|3\.5|5\.5|7|9|10|11)|(?:gap|gap-x|gap-y|space-x|space-y)-5)(?![\w.-])/;
    expect(
      lineHits(offLadder, (path) => startsWithAny(path, OWNERS) || SHELLS.includes(path)),
      '取阶梯上相邻的一档：内边距 10、14 用 12，间距 10 用 8、14 用 12、20 用 16',
    ).toEqual([]);
  });

  it('页面不手写折叠行：展开收起用 components/ui/disclosure.tsx 的 Disclosure，箭头在文字后面', () => {
    // 手写的折叠行都靠给箭头加 rotate-90 / rotate-180 表达展开；下面这些不是表单里的折叠行（树、导航分组、
    // 卡片标题行、按钮），箭头写法待定，见 docs/design-system.md「待定」D33。数目要和实际一致，改掉一处就从这里减掉。
    const pending: Record<string, number> = {
      'components/settings/GeneralSection.tsx': 1,
      'components/settings/GuardrailsSection.tsx': 1,
      'components/settings/DaemonConnectionSection.tsx': 2,
      'components/settings/AdaptersSection.tsx': 2,
      'components/settings/SettingsView.tsx': 2,
      'components/layout/SidebarRail.tsx': 1,
      'components/layout/NewWorkspaceModal.tsx': 1,
      'components/board/TaskDetailDrawer.tsx': 1,
    };
    const counts: Record<string, number> = {};
    for (const hit of lineHits(/(?<![\w-])(?:[\w-]+:)*rotate-(?:90|180)(?![\w-])/, (path) => startsWithAny(path, OWNERS))) {
      const path = hit.slice(0, hit.indexOf(':'));
      counts[path] = (counts[path] ?? 0) + 1;
    }
    expect(counts, '改用 Disclosure；确实不是折叠行的，先在 docs/design-system.md「待定」里写明').toEqual(pending);
  });

  it('弹窗和表单里不用描边框套分组：分组用 Field 或分隔线，fieldset 不带描边', () => {
    const violations = files
      .filter(({ path }) => !startsWithAny(path, OWNERS))
      .flatMap(({ path, source }) =>
        openingTags(source, 'fieldset')
          .filter(({ attrs }) => classTokens(attrs).some((token) => /^(?:border|ring|rounded)(?:-|$)/.test(baseUtility(token))))
          .map(({ line }) => `${path}:${line}`),
      );
    expect(violations).toEqual([]);
  });
});

// 页面的 className 和组件根元素的工具类同属一个属性时，谁生效取决于 Tailwind 的排序，不由页面决定
// （w-full 排在 w-auto 之后，inline-flex 排在 hidden 之后）。这类属性要放进 index.css 的组件层，页面才能覆盖。
const PLACEMENT_GROUPS: readonly [string, RegExp][] = [
  ['display', /^(?:hidden|flex|inline-flex|block|inline-block|grid|inline-grid|contents|inline|table)$/],
  ['width', /^(?:w|size)-/],
  ['height', /^(?:h|size)-/],
  ['min-width', /^min-w-/],
  ['max-width', /^max-w-/],
  ['cursor', /^cursor-/],
  ['transition', /^(?:transition|duration-|ease-)/],
  ['flex-shrink', /^shrink(?:-|$)/],
  ['flex-grow', /^grow(?:-|$)/],
];
const placementGroups = (token: string) =>
  PLACEMENT_GROUPS.filter(([, pattern]) => pattern.test(token)).map(([name]) => name);
// 只比较不带变体前缀的类：带 sm:、hover: 这类前缀的排在后面，总能覆盖
const unprefixed = (tokens: string[]) => tokens.filter((token) => !token.includes(':') && !token.startsWith('!'));

const rootClass = (html: string) => (html.match(/class="([^"]*)"/)?.[1] ?? '').split(/\s+/).filter(Boolean);
const BUTTON_VARIANTS: ButtonVariant[] = ['tinted', 'secondary', 'danger'];
const BUTTON_SIZES: ButtonSize[] = ['sm', 'md', 'lg'];
const noop = () => undefined;

/**
 * 各组件根元素自己写的工具类（各档尺寸、状态合在一起）。
 * 只放图标的按钮用 size-* 定成方形，页面本来就不改它的宽高（见上面的按钮守护），所以不算进来。
 */
const COMPONENT_ROOTS: Record<string, string[]> = {
  Button: BUTTON_VARIANTS.flatMap((variant) => BUTTON_SIZES.map((size) => buttonClass({ variant, size })))
    .join(' ')
    .split(' '),
  ListRow: [listRowClass(), listRowClass({ density: 'compact', multiline: true, selected: true })].join(' ').split(' '),
  Badge: [badgeClass(), badgeClass({ interactive: true })].join(' ').split(' '),
  Card: [cardClass(), cardClass({ density: 'compact', padding: 'none', interactive: true, selected: true, divided: true, tone: 'ok' })]
    .join(' ')
    .split(' '),
  Select: [selectTriggerClass(), selectTriggerClass({ size: 'lg' })].join(' ').split(' '),
  ToggleButton: rootClass(renderToStaticMarkup(createElement(ToggleButton, { pressed: true }, 'Wrap'))),
  Input: rootClass(renderToStaticMarkup(createElement(Input, { 'aria-label': 'Name' }))),
  SearchInput: rootClass(renderToStaticMarkup(createElement(SearchInput, { 'aria-label': 'Search' }))),
  Stepper: rootClass(renderToStaticMarkup(createElement(Stepper, { value: 1, onChange: noop, min: 0, max: 3, 'aria-label': 'Count' }))),
  Checkbox: rootClass(renderToStaticMarkup(createElement(Checkbox, null, 'Agree'))),
  Radio: rootClass(renderToStaticMarkup(createElement(Radio, null, 'One'))),
  RadioGroup: rootClass(renderToStaticMarkup(createElement(RadioGroup, { 'aria-label': 'Route' }, 'One'))),
  SegmentedControl: rootClass(
    renderToStaticMarkup(createElement(SegmentedControl<'a'>, { value: 'a', onChange: noop, options: [{ value: 'a', label: 'A' }], 'aria-label': 'Mode' })),
  ),
  StatusDot: rootClass(renderToStaticMarkup(createElement(StatusDot, { tone: 'ok', pulse: true }))),
  Spinner: rootClass(renderToStaticMarkup(createElement(Spinner))),
  Kbd: rootClass(renderToStaticMarkup(createElement(Kbd, null, 'K'))),
};
// 同一套外观的另一个写法：类名函数和 CopyButton
const ALIASES: Record<string, string> = {
  listRowClass: 'ListRow',
  buttonClass: 'Button',
  CopyButton: 'Button',
  badgeClass: 'Badge',
  cardClass: 'Card',
  selectTriggerClass: 'Select',
};

/** 类名函数第二个参数（摆放类）里的类名。 */
function helperCalls(source: string, helper: string): { line: number; tokens: string[] }[] {
  const calls: { line: number; tokens: string[] }[] = [];
  const re = new RegExp(`\\b${helper}\\(`, 'g');
  for (let match = re.exec(source); match; match = re.exec(source)) {
    let depth = 0;
    let comma = -1;
    let end = match.index + match[0].length;
    for (; end < source.length; end += 1) {
      const char = source[end];
      if ('([{'.includes(char!)) depth += 1;
      if (')]}'.includes(char!)) {
        if (depth === 0) break;
        depth -= 1;
      }
      if (char === ',' && depth === 0 && comma === -1) comma = end;
    }
    if (comma === -1) continue;
    const tokens = source
      .slice(comma + 1, end)
      .split(/[\s'"`{},]+|\$(?=\{)/)
      .filter((token) => /^[!\w@-][\w:@!\-[\]()/.%#&>*=~+]*$/.test(token));
    calls.push({ line: source.slice(0, match.index).split('\n').length, tokens });
  }
  return calls;
}

describe('设计规范守护（docs/design-system.md「组件契约」：页面的摆放类能覆盖组件）', () => {
  it('组件根元素的显示方式、宽高、指针、过渡、伸缩不写成工具类，页面传的同属性类才能生效', () => {
    const rootGroups = Object.fromEntries(
      Object.entries(COMPONENT_ROOTS).map(([name, tokens]) => [name, new Set(unprefixed(tokens).flatMap(placementGroups))]),
    );
    for (const [name, tokens] of Object.entries(COMPONENT_ROOTS)) expect(tokens.length, `${name} 的根元素类名`).toBeGreaterThan(0);
    const violations: string[] = [];
    for (const { path, source } of files) {
      if (startsWithAny(path, OWNERS)) continue;
      const uses = [
        ...Object.keys(COMPONENT_ROOTS).concat('CopyButton').flatMap((tag) =>
          openingTags(source, tag).map(({ line, attrs }) => ({ name: ALIASES[tag] ?? tag, line, tokens: classTokens(attrs) })),
        ),
        ...Object.keys(ALIASES)
          .filter((helper) => /^[a-z]/.test(helper))
          .flatMap((helper) => helperCalls(source, helper).map((call) => ({ name: ALIASES[helper]!, ...call }))),
      ];
      for (const { name, line, tokens } of uses) {
        const groups = rootGroups[name]!;
        const hits = unprefixed(tokens).filter((token) => placementGroups(token).some((group) => groups.has(group)));
        if (hits.length > 0) violations.push(`${path}:${line} <${name}> ${hits.join(' ')}`);
      }
    }
    expect(violations, '把组件根元素上的这一属性挪进 index.css 的组件层，或改用组件的 size 这类属性').toEqual([]);
  });
});

describe('Button', () => {
  it('默认是 type=button 的 secondary md，并输出 data-variant 与 data-size', () => {
    const html = renderToStaticMarkup(createElement(Button, null, '保存'));
    expect(html).toContain('type="button"');
    expect(html).toContain('data-variant="secondary"');
    expect(html).toContain('data-size="md"');
  });

  it('提交按钮显式传 type，className 追加在组件样式之后', () => {
    const html = renderToStaticMarkup(
      createElement(Button, { variant: 'tinted', size: 'lg', type: 'submit', className: 'ml-auto' }, '创建'),
    );
    expect(html).toContain('type="submit"');
    expect(html).toContain('data-variant="tinted"');
    expect(html).toMatch(/class="[^"]*\bml-auto"/);
  });

  it('三档尺寸依次是 24、28、32 高，只放图标时宽等于高', () => {
    expect(buttonClass({ size: 'sm' })).toContain('h-6');
    expect(buttonClass({ size: 'md' })).toContain('h-7');
    expect(buttonClass({ size: 'lg' })).toContain('h-8');
    expect(buttonClass({ size: 'lg', iconOnly: true })).toContain('size-8');
    expect(buttonClass({ size: 'lg', iconOnly: true })).not.toContain('px-');
  });
});
