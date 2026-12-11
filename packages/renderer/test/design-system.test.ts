import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Badge, badgeClass, StatusDot } from '../src/components/ui/badge';
import { Button, buttonClass, type ButtonSize, type ButtonVariant } from '../src/components/ui/button';
import { Card, cardClass } from '../src/components/ui/card';
import { Checkbox, Radio, RadioGroup } from '../src/components/ui/checkbox';
import { Input, SearchInput, Textarea } from '../src/components/ui/input';
import { HighlightMatch, matchRanges } from '../src/components/ui/highlight-match';
import { Kbd } from '../src/components/ui/kbd';
import { ListRow, listRowClass } from '../src/components/ui/list-row';
import { Select, selectTriggerClass } from '../src/components/ui/listbox';
import { SegmentedControl } from '../src/components/ui/segmented-control';
import { Spinner } from '../src/components/ui/spinner';
import { Stepper } from '../src/components/ui/stepper';
import { Switch } from '../src/components/ui/switch';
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
  /** 开标签在源码里的起止：start 是 `<`，end 是结束的 `>` 之后 */
  start: number;
  end: number;
  /** 标签名之后、结束的 `>` 之前的全部属性原文，包括属性值里的 JSX（leading={<Icon />}） */
  attrs: string;
  selfClosing: boolean;
}

/**
 * 从 from 扫到开标签结束的 `>`：跳过 {…} 表达式（里面可以有 JSX、箭头函数的 =>）和字符串、模板字符串，
 * 只认花括号外面的 `>`。返回 `>` 的位置，找不到返回 -1。
 */
function openingTagEnd(source: string, from: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = from; i < source.length; i += 1) {
    const char = source[i]!;
    if (quote) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') quote = char;
    else if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    else if (char === '>' && depth === 0) return i;
  }
  return -1;
}

/** 标签名之后的类型参数（<Select<Extract<Mode, string>> …>）按尖括号配对跳过，返回跳过之后的位置。 */
function skipTypeArguments(source: string, from: number): number {
  if (source[from] !== '<') return from;
  let depth = 0;
  for (let i = from; i < source.length; i += 1) {
    if (source[i] === '<') depth += 1;
    else if (source[i] === '>' && source[i - 1] !== '=') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return from;
}

/** 页面里某个标签的全部开标签。带类型参数的写法先跳过类型参数。 */
function openingTags(source: string, tag: string): OpeningTag[] {
  const tags: OpeningTag[] = [];
  const re = new RegExp(`<${tag}(?=[\\s>/<])`, 'g');
  for (let match = re.exec(source); match; match = re.exec(source)) {
    const nameEnd = skipTypeArguments(source, match.index + match[0].length);
    if (!/[\s>/]/.test(source[nameEnd] ?? '')) continue;
    const close = openingTagEnd(source, nameEnd);
    if (close === -1) continue;
    const attrs = source.slice(nameEnd, close);
    tags.push({
      line: source.slice(0, match.index).split('\n').length,
      start: match.index,
      end: close + 1,
      attrs,
      selfClosing: attrs.trimEnd().endsWith('/'),
    });
  }
  return tags;
}

/** 开标签对应的闭合标签位置（`</tag>` 的起点），按同名标签的嵌套层数配对；自闭合的返回 -1。 */
function closingTagIndex(source: string, tag: string, opening: OpeningTag): number {
  if (opening.selfClosing) return -1;
  const re = new RegExp(`<${tag}(?=[\\s>/<])|</${tag}>`, 'g');
  re.lastIndex = opening.end;
  let depth = 1;
  for (let match = re.exec(source); match; match = re.exec(source)) {
    if (match[0].startsWith('</')) {
      depth -= 1;
      if (depth === 0) return match.index;
    } else {
      const end = openingTagEnd(source, skipTypeArguments(source, match.index + match[0].length));
      if (end !== -1 && !source.slice(match.index, end).trimEnd().endsWith('/')) depth += 1;
      if (end !== -1) re.lastIndex = end + 1;
    }
  }
  return -1;
}

/**
 * 属性原文里顶层（不在 {…} 表达式里）的 className 的值从哪里开始（= 之后，允许两边有空格）；
 * 属性值里的 JSX 自己的 className 不算。没有时返回 -1。
 */
function topLevelClassName(attrs: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < attrs.length; i += 1) {
    const char = attrs[i]!;
    if (quote) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') quote = char;
    else if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    else if (depth === 0 && attrs.startsWith('className', i) && !/[\w-]/.test(attrs[i - 1] ?? '')) {
      const assign = attrs.slice(i + 'className'.length).match(/^\s*=\s*/);
      if (assign) return i + 'className'.length + assign[0].length;
    }
  }
  return -1;
}

/**
 * 取 className 表达式里的全部类名：直接按原文切分，不解析字符串字面量，
 * 这样三元表达式和嵌套模板字符串里的类名也能扫到。
 */
function classTokens(attrs: string): string[] {
  const start = topLevelClassName(attrs);
  if (start === -1) return [];
  let value = attrs.slice(start);
  if (value.startsWith('"') || value.startsWith("'")) {
    value = value.slice(1, value.indexOf(value[0]!, 1));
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

  it('提交图泳道色只经 ui/git-lane.ts 的 gitLaneColor 和 Badge 的 lane 取，页面不直接写 --git-lane-*（D38）', () => {
    // 泳道色是分类色的唯一例外，只给提交图用；收在一个入口里，别处想拿它当分类色时绕不过去
    const direct = /--git-lane-/;
    expect(lineHits(direct, (path) => startsWithAny(path, OWNERS)), '改用 gitLaneColor(lane) 或 <Badge lane={lane}>').toEqual([]);
  });

  it('字号只用 text-11 … text-20 这一档字阶，不写任意值', () => {
    // 主题缩略图是按比例缩小的示意画，文字不属于界面字阶
    const illustrations = ['components/common/ThemePreview.tsx'];
    const arbitrary = /(?<![\w-])(?:[\w-]+:)*text-\[(?:length:)?[\d.]+(?:rem|px|em)\](?![\w-])/;
    expect(lineHits(arbitrary, (path) => illustrations.includes(path)), '改用 @theme 里的 text-11 … text-20').toEqual([]);
  });

  it('页面不手写 <mark>：查找命中用 components/ui/highlight-match.tsx 的 HighlightMatch（D40）', () => {
    const violations = files
      .filter(({ path }) => !startsWithAny(path, OWNERS))
      .flatMap(({ path, source }) => openingTags(source, 'mark').map(({ line }) => `${path}:${line}`));
    expect(violations, '命中标记是中性的字重加主文字色，不用强调淡底').toEqual([]);
  });

  it('页面不用原生 select：下拉用 components/ui/listbox.tsx 的 Select', () => {
    const violations = files
      .filter(({ path }) => !startsWithAny(path, OWNERS))
      .flatMap(({ path, source }) => openingTags(source, 'select').map(({ line }) => `${path}:${line}`));
    expect(violations).toEqual([]);
  });

  it('图标只从 components/ui/icons.tsx 取：不引用 lucide-react，@hugeicons 只在注册表里引用', () => {
    const violations = files
      .filter(
        ({ path, source }) =>
          /from ['"]lucide-react['"]/.test(source) ||
          (path !== 'components/ui/icons.tsx' && /from ['"]@hugeicons\//.test(source)),
      )
      .map(({ path }) => path);
    expect(violations, '改用 components/ui/icons.tsx 里按用途命名的图标组件').toEqual([]);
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
    // 手写的折叠行都是按钮里一个跟着状态旋转（rotate-90 / rotate-180）的箭头。按按钮逐个识别，按钮外的旋转不算。
    // 下面这些不是表单里的折叠行（树、导航分组、设置页卡片标题行、按钮），写法待定，见 docs/design-system.md「待定」D33；
    // 按「文件#按钮的 data-testid」列出，改掉一处就从这里删掉，新加的手写折叠行会直接失败。
    const pending = new Set([
      'components/settings/GeneralSection.tsx#general-advanced-toggle',
      'components/settings/GuardrailsSection.tsx#guardrails-advanced-toggle',
      'components/settings/DaemonConnectionSection.tsx#daemon-loopback-toggle',
      'components/settings/DaemonConnectionSection.tsx#daemon-diagnostics-toggle',
      'components/settings/SettingsView.tsx#settings-mobile-tools-toggle',
      'components/settings/SettingsView.tsx#settings-tools-toggle',
      'components/settings/AdaptersSection.tsx#adapter-expand-chevron-${adapter.id}',
      'components/settings/AdaptersSection.tsx#adapters-hidden-toggle',
      'components/layout/NewWorkspaceModal.tsx#workspace-change-team-toggle',
    ]);
    const found: string[] = [];
    for (const { path, source } of files) {
      if (startsWithAny(path, OWNERS)) continue;
      for (const tag of ['button', 'Button']) {
        for (const opening of openingTags(source, tag)) {
          const close = closingTagIndex(source, tag, opening);
          if (close === -1) continue;
          const body = source.slice(opening.start, close);
          if (!/(?<![\w-])rotate-(?:90|180)(?![\w-])/.test(body)) continue;
          const testId = opening.attrs.match(/data-testid=(?:"([^"]+)"|\{`([^`]+)`\})/);
          found.push(`${path}#${testId ? (testId[1] ?? testId[2]) : `line ${opening.line}`}`);
        }
      }
    }
    expect(found.filter((key) => !pending.has(key)), '改用 Disclosure；确实不是折叠行的，先在 docs/design-system.md「待定」里写明').toEqual([]);
    expect([...pending].filter((key) => !found.includes(key)), '已经改掉的，从待定清单里删掉').toEqual([]);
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
  ['min-height', /^min-h-/],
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
  // 带插槽（leading、trailing）时 className 加在外层，按外层比对
  'Input:slot': rootClass(renderToStaticMarkup(createElement(Input, { 'aria-label': 'Name', leading: 'Tag' }))),
  Textarea: [
    ...rootClass(renderToStaticMarkup(createElement(Textarea, { 'aria-label': 'Notes' }))),
    ...rootClass(renderToStaticMarkup(createElement(Textarea, { 'aria-label': 'Notes', size: 'lg' }))),
  ],
  'Textarea:inline': rootClass(renderToStaticMarkup(createElement(Textarea, { 'aria-label': 'Notes', variant: 'inline' }))),
  Switch: rootClass(renderToStaticMarkup(createElement(Switch, { checked: true, onChange: noop, 'aria-label': 'Toggle' }))),
  SearchInput: rootClass(renderToStaticMarkup(createElement(SearchInput, { 'aria-label': 'Search' }))),
  Stepper: rootClass(renderToStaticMarkup(createElement(Stepper, { value: 1, onChange: noop, min: 0, max: 3, 'aria-label': 'Count' }))),
  Checkbox: rootClass(renderToStaticMarkup(createElement(Checkbox, null, 'Agree'))),
  Radio: rootClass(renderToStaticMarkup(createElement(Radio, null, 'One'))),
  RadioGroup: rootClass(renderToStaticMarkup(createElement(RadioGroup, { 'aria-label': 'Route' }, 'One'))),
  SegmentedControl: rootClass(
    renderToStaticMarkup(createElement(SegmentedControl<'a'>, { value: 'a', onChange: noop, options: [{ value: 'a', label: 'A' }], 'aria-label': 'Mode' })),
  ),
  'SegmentedControl:underline': rootClass(
    renderToStaticMarkup(
      createElement(SegmentedControl<'a'>, { value: 'a', onChange: noop, options: [{ value: 'a', label: 'A' }], variant: 'underline', 'aria-label': 'Mode' }),
    ),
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

/**
 * 同一组件不同形态的根元素不同：带插槽的 Input 的 className 在外层，行内款 Textarea、下划线页签的根元素类名也不同。
 * 有对应形态的样本时按形态比对，免得拿别的形态的类误报或漏报。
 */
function rootSampleKeys(name: string, attrs: string): string[] {
  const variant = attrs.match(/(?<![\w-])variant=(?:\{\s*)?["'`]([\w-]+)["'`]/)?.[1];
  if (variant && COMPONENT_ROOTS[`${name}:${variant}`]) return [`${name}:${variant}`];
  if (!COMPONENT_ROOTS[`${name}:slot`]) return [name];
  // 插槽的值：直接给 JSX 是带插槽的根；{undefined}、{null} 是不带；条件表达式两种都可能，两种根都比对
  const kinds = slotValues(attrs).map((value) =>
    value.startsWith('<') ? 'slot' : /^(?:undefined|null)$/.test(value) ? 'none' : 'maybe',
  );
  if (kinds.includes('slot')) return [`${name}:slot`];
  if (kinds.includes('maybe')) return [name, `${name}:slot`];
  return [name];
}

/** 顶层 leading=、trailing= 的值（花括号里的原文，去掉首尾空白）。 */
function slotValues(attrs: string): string[] {
  const values: string[] = [];
  const re = /(?<![\w-])(?:leading|trailing)\s*=\s*\{/g;
  for (let match = re.exec(attrs); match; match = re.exec(attrs)) {
    let depth = 1;
    let i = match.index + match[0].length;
    for (; i < attrs.length && depth > 0; i += 1) {
      if (attrs[i] === '{') depth += 1;
      else if (attrs[i] === '}') depth -= 1;
    }
    values.push(attrs.slice(match.index + match[0].length, i - 1).trim());
  }
  return values;
}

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
        ...Object.keys(COMPONENT_ROOTS)
          .filter((key) => !key.includes(':'))
          .concat('CopyButton')
          .flatMap((tag) =>
            openingTags(source, tag).map(({ line, attrs }) => ({ names: rootSampleKeys(ALIASES[tag] ?? tag, attrs), line, tokens: classTokens(attrs) })),
          ),
        ...Object.keys(ALIASES)
          .filter((helper) => /^[a-z]/.test(helper))
          .flatMap((helper) => helperCalls(source, helper).map((call) => ({ names: [ALIASES[helper]!], ...call }))),
      ];
      for (const { names, line, tokens } of uses) {
        const groups = new Set(names.flatMap((name) => [...rootGroups[name]!]));
        const hits = unprefixed(tokens).filter((token) => placementGroups(token).some((group) => groups.has(group)));
        if (hits.length > 0) violations.push(`${path}:${line} <${names.join('|')}> ${hits.join(' ')}`);
      }
    }
    expect(violations, '把组件根元素上的这一属性挪进 index.css 的组件层，或改用组件的 size 这类属性').toEqual([]);
  });
});

describe('守护测试自己的解析', () => {
  it('属性值里的 JSX 不截断开标签，只取顶层的 className，允许 = 两边有空格', () => {
    const [input] = openingTags('<Input leading={<Tag className="size-3" />} className="w-32" />', 'Input');
    expect(classTokens(input!.attrs)).toEqual(['w-32']);
    const [button] = openingTags('<Button className = "h-9" />', 'Button');
    expect(classTokens(button!.attrs)).toEqual(['h-9']);
  });

  it('认得多层嵌套的类型参数；自闭合标签不和后面的闭合标签配对', () => {
    expect(openingTags('<Select<Extract<Mode, string>> className="w-full" value={mode} />', 'Select')).toHaveLength(1);
    const source = '<Button iconOnly /><Button><ChevronDown className="rotate-180" /></Button>';
    const [selfClosing, wrapping] = openingTags(source, 'Button');
    expect(closingTagIndex(source, 'Button', selfClosing!)).toBe(-1);
    expect(source.slice(wrapping!.start, closingTagIndex(source, 'Button', wrapping!))).toContain('rotate-180');
  });

  it('按形态取样本：单引号的 variant、空插槽、条件插槽', () => {
    expect(rootSampleKeys('Textarea', " variant='inline' rows={1}")).toEqual(['Textarea:inline']);
    expect(rootSampleKeys('Input', ' leading={<Tag />}')).toEqual(['Input:slot']);
    expect(rootSampleKeys('Input', ' leading={undefined}')).toEqual(['Input']);
    expect(rootSampleKeys('Input', ' trailing={shell ? undefined : <ChevronDown />}')).toEqual(['Input', 'Input:slot']);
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

describe('HighlightMatch', () => {
  it('不分大小写，多个词分别标出，每一处都标', () => {
    expect(matchRanges('Open Task Board', 'task  OPEN')).toEqual([
      [0, 4],
      [5, 9],
    ]);
    expect(matchRanges('合并 main，再合并', '合并')).toEqual([
      [0, 2],
      [9, 11],
    ]);
  });

  it('长词优先，重叠和相邻的区间合并；正则字符按原文匹配', () => {
    expect(matchRanges('abcd', 'bc abc')).toEqual([[0, 3]]);
    expect(matchRanges('abcd', 'ab cd')).toEqual([[0, 4]]);
    expect(matchRanges('a.b (c)', '.b (c)')).toEqual([
      [1, 3],
      [4, 7],
    ]);
  });

  it('没有命中或查找词为空时原样返回文字', () => {
    expect(matchRanges('Board', '')).toEqual([]);
    expect(matchRanges('Board', '   ')).toEqual([]);
    expect(renderToStaticMarkup(createElement(HighlightMatch, { text: 'Board', query: 'x' }))).toBe('Board');
  });

  it('命中处是中性的：加粗、主文字色、透明底，不用强调色', () => {
    const html = renderToStaticMarkup(createElement(HighlightMatch, { text: '切换到看板', query: '看板' }));
    expect(html).toMatch(/^切换到<mark class="[^"]*">看板<\/mark>$/);
    expect(html).toContain('font-semibold');
    expect(html).toContain('bg-transparent');
    expect(html).toContain('text-[var(--text-primary)]');
    expect(html).not.toContain('accent');
  });
});
