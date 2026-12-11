// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RuntimeDuration } from '../src/components/common/RuntimeDuration';
import { reconcileHeldLanes, type HeldLane, type LaneEntry } from '../src/components/board/useBoardMotion';
import { formatRuntimeDuration } from '../src/utils/format';

// 看板动效的规则（docs/board-interaction.md）：停留、运行时长每秒走字。

const held = (entries: Array<[string, HeldLane]>) => new Map(entries);

describe('停留：状态刚变的卡片先留在原列', () => {
  const entry = (id: string, lane: LaneEntry['lane'], updatedMs: number): LaneEntry => ({ id, lane, updatedMs });

  it('换了列的卡片留在原列、沿用旧的排序时间，标记有待换列', () => {
    const before = held([['a', { lane: 'inbox', sortMs: 1 }]]);
    const { held: next, pending } = reconcileHeldLanes(before, [entry('a', 'active', 9)], new Set(), false);
    expect(next.get('a')).toEqual({ lane: 'inbox', sortMs: 1 });
    expect(pending).toBe(true);
  });

  it('新出现的卡片、列没变的卡片直接用真实列，列没变时排序时间跟着更新', () => {
    const before = held([['a', { lane: 'review', sortMs: 1 }]]);
    const { held: next, pending } = reconcileHeldLanes(before, [entry('a', 'review', 5), entry('b', 'inbox', 7)], new Set(), false);
    expect(next.get('a')).toEqual({ lane: 'review', sortMs: 5 });
    expect(next.get('b')).toEqual({ lane: 'inbox', sortMs: 7 });
    expect(pending).toBe(false);
  });

  it('拖放的卡片、从历史回来的卡片、减弱动态效果时都不停留', () => {
    const before = held([
      ['dropped', { lane: 'inbox', sortMs: 1 }],
      ['restored', { lane: 'history', sortMs: 1 }],
    ]);
    const entries = [entry('dropped', 'active', 2), entry('restored', 'inbox', 3)];
    const { held: next, pending } = reconcileHeldLanes(before, entries, new Set(['dropped']), false);
    expect(next.get('dropped')?.lane).toBe('active');
    expect(next.get('restored')?.lane).toBe('inbox');
    expect(pending).toBe(false);
    const reduced = reconcileHeldLanes(held([['a', { lane: 'inbox', sortMs: 1 }]]), [entry('a', 'ready', 2)], new Set(), true);
    expect(reduced.held.get('a')?.lane).toBe('ready');
    expect(reduced.pending).toBe(false);
  });

  it('被删掉的卡片不再保留', () => {
    const { held: next } = reconcileHeldLanes(held([['gone', { lane: 'inbox', sortMs: 1 }]]), [], new Set(), false);
    expect(next.size).toBe(0);
  });
});

describe('运行时长：从 0s 起每秒走字', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('按秒、分秒、时分、天时显示，没有起始时间时不显示', () => {
    const now = 10_000_000;
    expect(formatRuntimeDuration(undefined, now)).toBeNull();
    expect(formatRuntimeDuration(now, now)).toBe('0s');
    expect(formatRuntimeDuration(now - 42_000, now)).toBe('42s');
    expect(formatRuntimeDuration(now - 187_000, now)).toBe('3m 07s');
    expect(formatRuntimeDuration(now - 3_900_000, now)).toBe('1h 05m');
    expect(formatRuntimeDuration(now - (2 * 24 + 3) * 3_600_000, now)).toBe('2d 3h');
  });

  it('共用一个 1s 计时器，最后一个订阅卸载后停掉', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const setSpy = vi.spyOn(window, 'setInterval');
    const clearSpy = vi.spyOn(window, 'clearInterval');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(() =>
      root.render(
        createElement('div', null, [
          createElement(RuntimeDuration, { key: 'a', since: 1_000_000, 'data-testid': 'a' }),
          createElement(RuntimeDuration, { key: 'b', since: 940_000, 'data-testid': 'b' }),
        ]),
      ),
    );
    const text = (id: string) => host.querySelector(`[data-testid="${id}"]`)?.textContent;
    expect(text('a')).toBe('0s');
    expect(text('b')).toBe('1m 00s');
    expect(setSpy).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTime(2_000));
    expect(text('a')).toBe('2s');
    expect(text('b')).toBe('1m 02s');
    await act(() => root.unmount());
    expect(clearSpy).toHaveBeenCalledTimes(1);
    host.remove();
    vi.unstubAllGlobals();
  });
  it('没有起始时间的实例不订阅计时器', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    const setSpy = vi.spyOn(window, 'setInterval');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(() => root.render(createElement(RuntimeDuration, { since: undefined })));
    expect(host.textContent).toBe('');
    expect(setSpy).not.toHaveBeenCalled();
    await act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
});
