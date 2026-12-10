// @vitest-environment jsdom
import { act, createElement, type ReactElement } from 'react';
import nightWatchUrl from '../src/assets/brand/night-watch.svg';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BrandIcon } from '../src/components/common/BrandIcon';
import { CliBrandIcon } from '../src/components/common/CliBrandIcon';
import { Badge, CountBadge, StatusDot } from '../src/components/ui/badge';
import { Button } from '../src/components/ui/button';
import { Card } from '../src/components/ui/card';
import { EmptyState } from '../src/components/ui/empty-state';
import { ListRow, TreeItem } from '../src/components/ui/list-row';
import { Banner, Notice } from '../src/components/ui/notice';
import { PageHeader, SectionLabel } from '../src/components/ui/page-header';
import { Spinner } from '../src/components/ui/spinner';
import { STATUS_TONES } from '../src/components/ui/tone';
import { translate } from '../src/i18n';
import { useAppStore } from '../src/store/appStore';

// 展示类组件（docs/design-system.md「组件契约」）：按角色、aria 和 data-* 断言，不绑定 Tailwind 类名。

let host: HTMLDivElement;
let root: Root;

function render(element: ReactElement): HTMLDivElement {
  act(() => root.render(element));
  return host;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  useAppStore.setState({ locale: 'zh-CN' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('Card', () => {
  it('默认输出 density 与 tone，不带 interactive 标记', () => {
    const card = render(createElement(Card, null, '内容')).firstElementChild as HTMLElement;
    expect(card.dataset.density).toBe('default');
    expect(card.hasAttribute('data-interactive')).toBe(false);
    expect(card.hasAttribute('data-tone')).toBe(false);
  });

  it('紧凑、可点与四种状态条都写进 data-*', () => {
    for (const tone of STATUS_TONES) {
      const card = render(createElement(Card, { density: 'compact', interactive: true, tone })).firstElementChild as HTMLElement;
      expect(card.dataset.density).toBe('compact');
      expect(card.dataset.interactive).toBe('true');
      expect(card.dataset.tone).toBe(tone);
    }
  });
});

describe('ListRow', () => {
  it('默认是 type=button 的按钮，选中时用 aria-current', () => {
    const row = render(createElement(ListRow, { selected: true }, '工作区')).querySelector('button')!;
    expect(row.type).toBe('button');
    expect(row.dataset.density).toBe('default');
    expect(row.dataset.selected).toBe('true');
    expect(row.getAttribute('aria-current')).toBe('true');
    expect(row.hasAttribute('aria-selected')).toBe(false);
  });

  it('未选中的按钮行不输出 aria-current 和 data-selected', () => {
    const row = render(createElement(ListRow, { selected: false, density: 'compact' }, '文件')).querySelector('button')!;
    expect(row.dataset.density).toBe('compact');
    expect(row.hasAttribute('aria-current')).toBe(false);
    expect(row.hasAttribute('data-selected')).toBe(false);
  });

  it('as="div" 配 role=option 时用 aria-selected', () => {
    const container = render(
      createElement('div', { role: 'listbox' }, [
        createElement(ListRow, { key: 'a', as: 'div', role: 'option', selected: true }, 'A'),
        createElement(ListRow, { key: 'b', as: 'div', role: 'option', selected: false }, 'B'),
      ]),
    );
    const options = container.querySelectorAll('[role="option"]');
    expect(options).toHaveLength(2);
    expect(options[0].tagName).toBe('DIV');
    expect(options[0].getAttribute('aria-selected')).toBe('true');
    expect(options[1].getAttribute('aria-selected')).toBe('false');
    expect(options[0].hasAttribute('aria-current')).toBe(false);
  });
});

describe('TreeItem', () => {
  it('输出 treeitem、aria-level 与 data-level，按层级缩进', () => {
    const container = render(
      createElement('div', { role: 'tree' }, [
        createElement(TreeItem, { key: 'src', level: 1, expanded: true }, 'src'),
        createElement(TreeItem, { key: 'ui', level: 2, expanded: false }, 'ui'),
        createElement(TreeItem, { key: 'card', level: 3, selected: true }, 'card.tsx'),
      ]),
    );
    const items = [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')];
    expect(items.map((item) => item.getAttribute('aria-level'))).toEqual(['1', '2', '3']);
    expect(items.map((item) => item.dataset.level)).toEqual(['1', '2', '3']);
    // 左内边距 8 加每层 12（jsdom 把 calc 化简了）
    expect(items.map((item) => item.style.paddingInlineStart)).toEqual(['calc(0.5rem)', 'calc(1.25rem)', 'calc(2rem)']);
  });

  it('有子节点时输出 aria-expanded，叶子节点不输出；选中用 aria-selected', () => {
    const container = render(
      createElement('div', { role: 'tree' }, [
        createElement(TreeItem, { key: 'open', level: 1, expanded: true }, 'open'),
        createElement(TreeItem, { key: 'closed', level: 1, expanded: false }, 'closed'),
        createElement(TreeItem, { key: 'leaf', level: 2, selected: true }, 'leaf'),
      ]),
    );
    const [open, closed, leaf] = container.querySelectorAll('[role="treeitem"]');
    expect(open.getAttribute('aria-expanded')).toBe('true');
    expect(closed.getAttribute('aria-expanded')).toBe('false');
    expect(leaf.hasAttribute('aria-expanded')).toBe(false);
    expect(leaf.getAttribute('aria-selected')).toBe('true');
    expect(leaf.hasAttribute('aria-current')).toBe(false);
    // 展开箭头只是示意，不进读屏
    expect(open.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });
});

describe('Badge、CountBadge、StatusDot', () => {
  it('Badge 默认 neutral，tone 写进 data-tone', () => {
    const container = render(
      createElement('div', null, [
        createElement(Badge, { key: 'n' }, '草稿'),
        createElement(Badge, { key: 'a', tone: 'accent' }, '新'),
        createElement(Badge, { key: 'd', tone: 'danger' }, '失败'),
      ]),
    );
    expect([...container.querySelectorAll<HTMLElement>('span')].map((el) => el.dataset.tone)).toEqual([
      'neutral',
      'accent',
      'danger',
    ]);
  });

  it('CountBadge 只放数字，超过 max 显示「max+」', () => {
    const container = render(
      createElement('div', null, [
        createElement(CountBadge, { key: 'a', count: 7 }),
        createElement(CountBadge, { key: 'b', count: 120, max: 99, tone: 'danger' }),
      ]),
    );
    const [small, big] = container.querySelectorAll<HTMLElement>('span');
    expect(small.textContent).toBe('7');
    expect(small.dataset.count).toBe('7');
    expect(big.textContent).toBe('99+');
    expect(big.dataset.count).toBe('120');
    expect(big.dataset.tone).toBe('danger');
  });

  it('StatusDot 默认对读屏隐藏，单独出现时给 label 变成 img', () => {
    const container = render(
      createElement('div', null, [
        createElement(StatusDot, { key: 'a', tone: 'ok' }),
        createElement(StatusDot, { key: 'b', tone: 'warn', label: '等待输入' }),
      ]),
    );
    const [plain, labelled] = container.querySelectorAll<HTMLElement>('span');
    expect(plain.dataset.tone).toBe('ok');
    expect(plain.getAttribute('aria-hidden')).toBe('true');
    expect(plain.hasAttribute('role')).toBe(false);
    expect(labelled.getAttribute('role')).toBe('img');
    expect(labelled.getAttribute('aria-label')).toBe('等待输入');
    expect(labelled.hasAttribute('aria-hidden')).toBe(false);
  });
});

describe('EmptyState', () => {
  it('三类各有默认图标，图标对读屏隐藏，标题、说明和操作都渲染', () => {
    for (const kind of ['empty', 'no-results', 'error'] as const) {
      const el = render(
        createElement(EmptyState, {
          kind,
          title: '还没有任务',
          description: '新建一个任务交给 Advisor。',
          action: createElement(Button, null, '新建任务'),
        }),
      ).firstElementChild as HTMLElement;
      expect(el.dataset.kind).toBe(kind);
      expect(el.querySelector('[aria-hidden="true"] svg')).not.toBeNull();
      expect(el.textContent).toContain('还没有任务');
      expect(el.textContent).toContain('新建一个任务交给 Advisor。');
      expect(el.querySelector('button')?.textContent).toBe('新建任务');
    }
  });
});

describe('Spinner', () => {
  it('role=status，读屏文字走 i18n，默认 14', () => {
    const el = render(createElement(Spinner)).firstElementChild as HTMLElement;
    expect(el.getAttribute('role')).toBe('status');
    expect(el.dataset.size).toBe('14');
    expect(el.textContent).toBe(translate('zh-CN', 'common.loading'));
    expect(el.textContent).toBe('正在加载…');
    expect(el.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('切到英文跟着换，label 可以替换默认文字', () => {
    act(() => useAppStore.setState({ locale: 'en' }));
    const el = render(createElement(Spinner, { size: 12 })).firstElementChild as HTMLElement;
    expect(el.textContent).toBe('Loading…');
    expect(el.dataset.size).toBe('12');
    const custom = render(createElement(Spinner, { label: 'Loading commits…' })).firstElementChild as HTMLElement;
    expect(custom.textContent).toBe('Loading commits…');
  });
});

describe('Notice 与 Banner', () => {
  it('danger 用 alert，其余用 status；tone 写进 data-tone', () => {
    for (const tone of ['neutral', 'info', 'ok', 'warn', 'danger'] as const) {
      const notice = render(createElement(Notice, { tone }, '说明')).firstElementChild as HTMLElement;
      expect(notice.getAttribute('role')).toBe(tone === 'danger' ? 'alert' : 'status');
      expect(notice.dataset.tone).toBe(tone);
      const banner = render(createElement(Banner, { tone }, '说明')).firstElementChild as HTMLElement;
      expect(banner.getAttribute('role')).toBe(tone === 'danger' ? 'alert' : 'status');
      expect(banner.dataset.tone).toBe(tone);
    }
  });

  it('默认图标对读屏隐藏，icon={null} 去掉图标；title 与 action 都渲染', () => {
    const notice = render(
      createElement(Notice, { tone: 'warn', title: '配置已暂停', action: createElement(Button, { size: 'sm' }, '信任') }, '检查后再启用'),
    ).firstElementChild as HTMLElement;
    expect(notice.querySelector('[aria-hidden="true"] svg')).not.toBeNull();
    expect(notice.textContent).toContain('配置已暂停');
    expect(notice.textContent).toContain('检查后再启用');
    expect(notice.querySelector('button')?.dataset.size).toBe('sm');

    const plain = render(createElement(Notice, { icon: null }, '无图标')).firstElementChild as HTMLElement;
    expect(plain.querySelector('svg')).toBeNull();
  });
});

describe('PageHeader 与 SectionLabel', () => {
  it('标题是 h1，副标题与操作都渲染', () => {
    const container = render(
      createElement(PageHeader, {
        title: '任务看板',
        subtitle: '3 个任务待合并',
        actions: createElement(Button, { size: 'lg' }, '新建任务'),
      }),
    );
    expect(container.querySelector('h1')?.textContent).toBe('任务看板');
    expect(container.textContent).toContain('3 个任务待合并');
    expect(container.querySelector('button')?.dataset.size).toBe('lg');
  });

  it('SectionLabel 默认 h2，as 可以换元素', () => {
    const container = render(
      createElement('div', null, [
        createElement(SectionLabel, { key: 'a' }, '工作区'),
        createElement(SectionLabel, { key: 'b', as: 'span' }, '最近'),
      ]),
    );
    expect(container.querySelector('h2')?.textContent).toBe('工作区');
    expect(container.querySelector('span[data-as="span"]')?.textContent).toBe('最近');
  });
});

describe('品牌图标', () => {
  it('BrandIcon 默认 20，size 写进 data-size；遮罩图是模块导入的地址，不是相对路径', () => {
    const container = render(
      createElement('div', null, [
        createElement(BrandIcon, { key: 'default' }),
        ...([18, 28, 32] as const).map((size) => createElement(BrandIcon, { key: size, size })),
      ]),
    );
    const icons = [...container.querySelectorAll<HTMLElement>('[data-brand-icon="night-watch"]')];
    expect(icons.map((icon) => icon.dataset.size)).toEqual(['20', '18', '28', '32']);
    expect(icons.every((icon) => icon.getAttribute('aria-hidden') === 'true')).toBe(true);
    // 小于 4KB 的 svg 会被内联成 data URI，所以和导入值比，不比文件名
    const style = icons[0].getAttribute('style') ?? '';
    expect(style).toContain(`url("${nightWatchUrl}")`);
    expect(style).not.toContain('./brand/');
  });

  it('CliBrandIcon 输出尺寸档位，不再写内联像素', () => {
    const container = render(
      createElement('div', null, [
        ...(['xs', 'sm', 'md', 'lg'] as const).map((size) => createElement(CliBrandIcon, { key: size, id: 'claude', size })),
        createElement(CliBrandIcon, { key: '24h', id: '24hours', size: 'md' }),
      ]),
    );
    const glyphs = [...container.querySelectorAll<HTMLElement>('[data-cli-icon]')];
    expect(glyphs.map((glyph) => glyph.dataset.size)).toEqual(['xs', 'sm', 'md', 'lg', 'md']);
    expect(glyphs.every((glyph) => glyph.style.width === '' && glyph.style.height === '')).toBe(true);
    expect(container.querySelector('[data-cli-icon="24hours"] [data-brand-icon]')?.getAttribute('data-size')).toBe('fill');
  });
});
