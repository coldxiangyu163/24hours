import type { ReactNode } from 'react';

// 查找命中的标记，规则见 docs/design-system.md「查找命中」（D40）。
// 外观是中性的：命中处加粗（600）并用主文字色，不加底色、不加内边距。
// 选中、悬停是整行底色，焦点是强调色外框，链接是强调色文字；命中只改字形，叠在哪种行底上都看得见，也不和它们混淆。
// 所在文字要固定常规字重（列表行选中默认加粗到 500，查找结果里要写 font-normal 盖掉），否则选中行里的命中分不出来。

// <mark> 的浏览器默认样式是黄底黑字，这里清掉底色、沿用所在文字的字号
const MATCH = 'bg-transparent font-semibold text-[var(--text-primary)]';

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 在 text 里找 query 的命中区间：query 按空白拆成词，不分大小写，每个词的每一处都算；
 * 长词优先，相邻或重叠的区间合并。返回按起点排好的 [start, end)。
 */
export function matchRanges(text: string, query: string): Array<[number, number]> {
  const words = [...new Set(query.trim().split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!text || words.length === 0) return [];
  // 用不分大小写的正则找，不先转小写：有些字符转小写后长度会变，下标就对不上原文了
  const pattern = new RegExp(words.map(escapeRegExp).join('|'), 'giu');
  const ranges: Array<[number, number]> = [];
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    const end = start + match[0].length;
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }
  return ranges;
}

export interface HighlightMatchProps {
  text: string;
  /** 用户输入的查找词，原样传入；空白分隔的多个词分别标出 */
  query: string;
}

/** 把 text 里命中 query 的部分包进 <mark>。没有命中时原样返回文字。 */
export function HighlightMatch({ text, query }: HighlightMatchProps): ReactNode {
  const ranges = matchRanges(text, query);
  if (ranges.length === 0) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push(
      <mark key={start} className={MATCH}>
        {text.slice(start, end)}
      </mark>,
    );
    cursor = end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts}</>;
}
