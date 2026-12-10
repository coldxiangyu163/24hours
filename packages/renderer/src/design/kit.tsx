// 规范页的版式部件，照 ULegal 规范页（web/workbench/src/design）的分区、样本行和色块；
// 以及按计算样式读数的钩子。这里的类只管摆放和令牌展示，不给组件写样式。
import { createContext, useContext, useLayoutEffect, useState, type ComponentType, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import tokensCss from '../index.css?raw';

export interface SectionEntry {
  id: string;
  title: string;
  /** docs/design-system.md 对应章节的锚点，按 GitHub 的规则从标题生成 */
  doc: string | readonly string[];
  /** 分区内容；没有就是待建组件，只占一个写着「待建」的分区 */
  Demo?: ComponentType;
}

const DOC_PATH = 'docs/design-system.md';
const docPaths = (doc: SectionEntry['doc']) =>
  (typeof doc === 'string' ? [doc] : doc).map((anchor) => `${DOC_PATH}#${anchor}`).join('、');

/** 主题、界面字号、语言和字体加载拼成的修订号：变了就重读计算样式。 */
export const RevisionContext = createContext('');

/**
 * 按计算样式读一个元素。read 要用模块级函数（引用稳定），否则每次渲染都会重读。
 * 返回的回调直接给 ref。
 */
export function useComputed<T extends Element>(read: (node: T) => string) {
  const revision = useContext(RevisionContext);
  const [node, setNode] = useState<T | null>(null);
  const [value, setValue] = useState('');
  useLayoutEffect(() => {
    if (node) setValue(read(node));
  }, [node, read, revision]);
  return [setNode, value] as const;
}

/** 读根元素上的令牌值。names 要用模块级常量。 */
export function useRootTokens(names: readonly string[]): Record<string, string> {
  const revision = useContext(RevisionContext);
  const [values, setValues] = useState<Record<string, string>>({});
  useLayoutEffect(() => {
    const style = getComputedStyle(document.documentElement);
    setValues(Object.fromEntries(names.map((name) => [name, style.getPropertyValue(name).trim()])));
  }, [names, revision]);
  return values;
}

// index.css 里声明过的自定义属性，按首次出现的顺序；新加的令牌会自动出现在规范页上
const DECLARED = [
  ...new Set(
    Array.from(tokensCss.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[\w-]+)\s*:/g), (match) => match[1]),
  ),
];
export const declaredTokens = (pattern: RegExp) => DECLARED.filter((name) => pattern.test(name));

/** 像素值保留两位小数，去掉单位。 */
export const px = (value: string) => String(Math.round(parseFloat(value) * 100) / 100);

/**
 * 浏览器把 color-mix() 解析成 color(srgb …)，换成好读的 rgba()。
 * Tailwind 色板有超出 sRGB 的颜色，分量会小于 0 或大于 1，截到 0–255，与 sRGB 屏上的显示一致。
 */
export function formatColor(value: string): string {
  const match = /^color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)(?: \/ ([\d.e-]+))?\)$/.exec(value);
  if (!match) return value;
  const [r, g, b] = match.slice(1, 4).map((channel) => Math.min(255, Math.max(0, Math.round(Number(channel) * 255))));
  const alpha = match[4] === undefined ? 1 : Math.round(Number(match[4]) * 1000) / 1000;
  return alpha === 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function Section({
  entry,
  source,
  note,
  docLine = true,
  children,
}: {
  entry: SectionEntry;
  /** 组件或令牌的源码位置 */
  source?: string;
  note?: ReactNode;
  /** 标题下写源码和文档路径；待建分区在「状态」行里写，这里不重复 */
  docLine?: boolean;
  children: ReactNode;
}) {
  const headingId = `${entry.id}-heading`;
  return (
    <section
      id={entry.id}
      aria-labelledby={headingId}
      className="flex scroll-mt-4 flex-col gap-4 border-t border-[var(--border-subtle)] py-8"
    >
      <h2 id={headingId} className="text-20 font-semibold text-[var(--text-primary)]">
        {entry.title}
      </h2>
      {(note || docLine) && (
        <div className="flex flex-col gap-1">
          {note && <Note>{note}</Note>}
          {docLine && (
            <Note>
              {source && `${source} · `}
              {docPaths(entry.doc)}
            </Note>
          )}
        </div>
      )}
      {children}
    </section>
  );
}

/** 待建组件也占一个分区，目录能跳到；契约只写在文档里。 */
export function PendingSection({ entry }: { entry: SectionEntry }) {
  return (
    <Section entry={entry} docLine={false}>
      <Row label="状态">
        <Faint>待建 · 契约见 {docPaths(entry.doc)}</Faint>
      </Row>
    </Section>
  );
}

export function GroupTitle({ children }: { children: ReactNode }) {
  return <h3 className="mt-2 text-13 font-semibold text-[var(--text-primary)]">{children}</h3>;
}

/**
 * Row 里的说明和读数一律排在样本下面那一行，从样本列起头：样本一行、文字一行，上下对齐不受文字长短影响。
 * Faint、Readout 不管写在样本的哪一层，都经 portal 放进所在 Row 的文字行。
 * undefined：不在 Row 里，原地渲染；null：在 Row 里，文字行还没挂上，先不渲染。
 */
const RowTextLine = createContext<HTMLElement | null | undefined>(undefined);

function placeText(node: ReactNode, target: HTMLElement | null | undefined) {
  if (target === undefined) return node;
  return target ? createPortal(node, target) : null;
}

export function Row({ label, children }: { label: string; children: ReactNode }) {
  const [textLine, setTextLine] = useState<HTMLDivElement | null>(null);
  return (
    <div className="grid grid-cols-[7rem_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 max-sm:grid-cols-1">
      <span className="text-12 text-[var(--text-muted)]">{label}</span>
      {/* 只有文字的行（如待建分区）样本行是空的，隐藏后文字行补到标签右边 */}
      <div className="flex min-w-0 flex-wrap items-center gap-3 empty:hidden">
        <RowTextLine.Provider value={textLine}>{children}</RowTextLine.Provider>
      </div>
      <div
        ref={setTextLine}
        className="col-start-2 flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 empty:hidden max-sm:col-start-1"
      />
    </div>
  );
}

/** 段落说明 */
export function Note({ children }: { children: ReactNode }) {
  return <p className="text-12 text-[var(--text-muted)]">{children}</p>;
}

/** 灰字说明；在 Row 里排到样本下面的文字行。 */
export function Faint({ children }: { children: ReactNode }) {
  const target = useContext(RowTextLine);
  return placeText(<span className="text-12 text-[var(--text-muted)]">{children}</span>, target);
}

/** 测量值：等宽 12/16。在 Row 里排到样本下面的文字行；不在 Row 里时，end 让它在行尾右对齐（如字号阶梯）。 */
export function Readout({ end, children }: { end?: boolean; children: ReactNode }) {
  const target = useContext(RowTextLine);
  const align = end && target === undefined ? 'ml-auto' : '';
  return placeText(
    <span className={`font-mono-code text-12 break-all text-[var(--text-muted)] ${align}`}>{children}</span>,
    target,
  );
}

/** 色块、圆角这类小样本的网格：每格最小 132。 */
export function TokenGrid({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-[repeat(auto-fill,minmax(8.25rem,1fr))] gap-x-3 gap-y-4">{children}</div>;
}

/** 网格里的一格：样本在上，名字（12 主文字色）和数值（11 等宽）在下。 */
export function Tile({ name, value, children }: { name: string; value?: string; children?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {children}
      <span className="text-12 [overflow-wrap:anywhere] text-[var(--text-primary)]">{name}</span>
      {value !== undefined && (
        <span className="font-mono-code text-11 [overflow-wrap:anywhere] text-[var(--text-muted)]">
          {value}
        </span>
      )}
    </div>
  );
}
