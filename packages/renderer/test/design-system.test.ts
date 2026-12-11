import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Button, buttonClass } from '../src/components/ui/button';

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
