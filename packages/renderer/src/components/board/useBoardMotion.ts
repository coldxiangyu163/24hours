import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { Task, TaskStatus } from '@24hours/shared';
import { BOARD_MOTION, MOTION_EASE, canAnimate, makeGhost, play, prefersReducedMotion } from '../../utils/motion';

// 看板换列的编排，规则见 docs/board-interaction.md：
// 1. 停留：任务状态变了，卡片先在原列原地显示新状态，停留 900ms 后才换到新列。每张卡片各自计时，
//    停留期间它自己又变了才重新计时。
//    拖放是用户亲手放下的，不停留；减弱动态效果时也不停留。
// 2. 滑行：换列、新增、删除让卡片位置变了时，从旧位置滑到新位置（FLIP）。跨列的卡片用看板根部的克隆飞过去，
//    因为桌面四列时列体各自滚动，卡片本身会被列体裁掉。
// 3. 离场：进入已完成或归档的卡片在停留结束时先克隆下来，缩小飞向「归档」页签，到达后计数 +1。

/** 看板上的列；已完成与已归档的任务归到 history，不在看板上显示。 */
export type BoardLane = Exclude<TaskStatus, 'done'> | 'history';

export const laneOfTask = (task: Pick<Task, 'status' | 'archived'>): BoardLane =>
  task.status === 'done' || task.archived ? 'history' : task.status;

export interface LaneEntry {
  id: string;
  lane: BoardLane;
  updatedMs: number;
}

/** 卡片正在显示的列，以及列内排序用的时间（停留期间沿用旧值，免得卡片在旧列里先跳到顶上）。 */
export interface HeldLane {
  lane: BoardLane;
  sortMs: number;
}

/**
 * 由上一次显示的列和这一次的真实列，算出这一次显示的列。
 * 新出现的卡片、列没变的卡片、从历史回来的卡片、拖放的卡片（immediate）、减弱动态效果时，都直接用真实列；
 * 其余换了列的卡片留在原列，pending 为 true，等停留结束统一换过去。
 */
export function reconcileHeldLanes(
  previous: ReadonlyMap<string, HeldLane>,
  entries: readonly LaneEntry[],
  immediate: ReadonlySet<string>,
  reduced: boolean,
): { held: Map<string, HeldLane>; pending: boolean } {
  const held = new Map<string, HeldLane>();
  let pending = false;
  for (const entry of entries) {
    const before = previous.get(entry.id);
    // 从历史（已完成、已归档）回到看板的卡片原本不在看板上，原地没有可看的，直接生效
    if (!before || before.lane === entry.lane || before.lane === 'history' || reduced || immediate.has(entry.id)) {
      held.set(entry.id, { lane: entry.lane, sortMs: entry.updatedMs });
    } else {
      held.set(entry.id, before);
      pending = true;
    }
  }
  return { held, pending };
}

export interface HeldLanes {
  held: ReadonlyMap<string, HeldLane>;
  /** 让这张卡片的下一次换列直接生效（拖放时调用） */
  settleImmediately: (id: string) => void;
}

/**
 * 停留：返回每张卡片正在显示的列。onBeforeSync 在停留结束、换列生效之前调用，
 * 给看板机会先量好旧位置、克隆要离场的卡片。
 */
export function useHeldLanes(
  entries: readonly LaneEntry[],
  onBeforeSync: (moving: readonly LaneEntry[]) => void,
): HeldLanes {
  const committed = useRef<Map<string, HeldLane>>(new Map());
  const immediate = useRef<Set<string>>(new Set());
  const onBeforeSyncRef = useRef(onBeforeSync);
  onBeforeSyncRef.current = onBeforeSync;
  const [version, setVersion] = useState(0);

  const { held, pending } = useMemo(
    () => reconcileHeldLanes(committed.current, entries, immediate.current, prefersReducedMotion()),
    // version：停留结束时强制重算
    [entries, version],
  );

  useLayoutEffect(() => {
    committed.current = held;
    // 已经按真实列显示的拖放卡片，不再需要跳过停留
    for (const id of immediate.current) {
      const entry = entries.find((item) => item.id === id);
      if (!entry || held.get(id)?.lane === entry.lane) immediate.current.delete(id);
    }
  }, [held, entries]);

  // 每张停留中的卡片各自计时：只有它自己的目标列又变了才重新计时，别的卡片变化不影响它
  const deadlines = useRef(new Map<string, { lane: BoardLane; at: number }>());
  const pendingKey = pending
    ? entries
        .filter((entry) => held.get(entry.id)?.lane !== entry.lane)
        .map((entry) => `${entry.id}:${entry.lane}`)
        .join('|')
    : '';
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  useEffect(() => {
    const now = Date.now();
    const waiting = new Map(
      entriesRef.current
        .filter((entry) => committed.current.get(entry.id)?.lane !== entry.lane)
        .map((entry) => [entry.id, entry.lane] as const),
    );
    for (const [id, deadline] of deadlines.current) {
      if (waiting.get(id) !== deadline.lane) deadlines.current.delete(id);
    }
    for (const [id, lane] of waiting) {
      if (!deadlines.current.has(id)) deadlines.current.set(id, { lane, at: now + BOARD_MOTION.holdMs });
    }
    if (deadlines.current.size === 0) return;
    const nextAt = Math.min(...[...deadlines.current.values()].map((deadline) => deadline.at));
    const timer = window.setTimeout(() => {
      const due = new Set(
        [...deadlines.current].filter(([, deadline]) => deadline.at <= Date.now()).map(([id]) => id),
      );
      for (const id of due) deadlines.current.delete(id);
      const moving = entriesRef.current.filter(
        (entry) => due.has(entry.id) && committed.current.get(entry.id)?.lane !== entry.lane,
      );
      if (moving.length > 0) onBeforeSyncRef.current(moving);
      const nextCommitted = new Map(committed.current);
      for (const entry of moving) nextCommitted.set(entry.id, { lane: entry.lane, sortMs: entry.updatedMs });
      committed.current = nextCommitted;
      setVersion((v) => v + 1);
    }, Math.max(0, nextAt - now));
    return () => window.clearTimeout(timer);
  }, [pendingKey, version]);

  return useMemo(
    () => ({
      held,
      settleImmediately: (id: string) => {
        immediate.current.add(id);
      },
    }),
    [held],
  );
}

interface CardPosition {
  el: HTMLElement;
  lane: string;
  top: number;
  left: number;
  width: number;
  height: number;
}

interface LeavingCard {
  clone: HTMLElement;
  rect: DOMRect;
}

export interface BoardFlipOptions {
  /** 看板根元素：克隆挂在这里（它是 @container，会成为克隆的定位包含块） */
  rootRef: RefObject<HTMLElement | null>;
  /** 各列卡片顺序的签名；不变时（只是卡片长高变矮）不做滑行 */
  layoutKey: string;
  /** 这次提交来自搜索框逐字输入：卡片直接出现，不滑行 */
  quiet: boolean;
  /** 拖放落下的卡片：原地上浮，不从旧位置滑过来 */
  droppedRef: RefObject<Set<string>>;
  /** 归档页签（离场卡片飞去的地方） */
  archiveTarget: () => HTMLElement | null;
  /** 离场卡片到达归档页签（或不做动画时立即） */
  onArrive: (ids: readonly string[]) => void;
}

const placeClone = (root: HTMLElement, clone: HTMLElement, rect: DOMRect) => {
  const base = root.getBoundingClientRect();
  Object.assign(clone.style, {
    position: 'absolute',
    left: `${rect.left - base.left + root.scrollLeft}px`,
    top: `${rect.top - base.top + root.scrollTop}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    margin: '0',
    zIndex: '10',
    pointerEvents: 'none',
    boxSizing: 'border-box',
  });
  root.appendChild(clone);
};

/**
 * 滑行与离场：每次提交后记下卡片在各列里的位置，顺序变了就从旧位置滑过去。
 * 返回 captureBeforeSync：停留结束、换列生效之前调用，量下换列卡片的位置并克隆要离场的卡片。
 */
export function useBoardFlip({ rootRef, layoutKey, quiet, droppedRef, archiveTarget, onArrive }: BoardFlipOptions) {
  const previous = useRef<Map<string, CardPosition> | null>(null);
  const previousKey = useRef(layoutKey);
  const leaving = useRef<Map<string, LeavingCard>>(new Map());
  // 停留结束、换列生效前量下的位置：旧列可能随即折叠（窄屏单列时空列收起），事后量不到
  const origins = useRef<Map<string, DOMRect>>(new Map());
  const flights = useRef<Set<Animation>>(new Set());
  const onArriveRef = useRef(onArrive);
  onArriveRef.current = onArrive;

  useEffect(
    () => () => {
      for (const flight of flights.current) flight.cancel();
      for (const { clone } of leaving.current.values()) clone.remove();
    },
    [],
  );

  useLayoutEffect(() => {
    const root = rootRef.current;
    const next = new Map<string, CardPosition>();
    root?.querySelectorAll<HTMLElement>('[data-motion-card]').forEach((el) => {
      const lane = el.closest<HTMLElement>('[data-motion-lane]')?.dataset.motionLane ?? '';
      next.set(el.dataset.motionCard!, {
        el,
        lane,
        top: el.offsetTop,
        left: el.offsetLeft,
        width: el.offsetWidth,
        height: el.offsetHeight,
      });
    });
    const before = previous.current;
    const keyChanged = previousKey.current !== layoutKey;
    previous.current = next;
    previousKey.current = layoutKey;

    const departed = [...leaving.current.entries()];
    leaving.current.clear();
    const startRects = new Map(origins.current);
    origins.current.clear();
    const animateOk = root !== null && canAnimate(root);

    // 第一次出现（进入看板、从归档切回、加载完成）：卡片依次上浮
    if (!before || before.size === 0) {
      // 搜索时（quiet）从无结果恢复也直接出现，不依次上浮
      if (animateOk && !quiet && next.size > 0) {
        const indexInLane = new Map<string, number>();
        for (const { el, lane } of next.values()) {
          const index = indexInLane.get(lane) ?? 0;
          indexInLane.set(lane, index + 1);
          play(
            el,
            [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }],
            {
              duration: BOARD_MOTION.riseMs,
              easing: MOTION_EASE,
              delay: Math.min(index, BOARD_MOTION.maxStaggered) * BOARD_MOTION.staggerMs,
              fill: 'backwards',
            },
          );
        }
      }
    } else if (keyChanged && !quiet && animateOk) {
      for (const [id, pos] of next) {
        const old = before.get(id);
        const dropped = droppedRef.current?.has(id) ?? false;
        if (!old || dropped) {
          droppedRef.current?.delete(id);
          play(
            pos.el,
            [{ opacity: 0, transform: `translateY(${dropped ? 6 : 8}px)` }, { opacity: 1, transform: 'none' }],
            { duration: dropped ? BOARD_MOTION.dropMs : BOARD_MOTION.riseMs, easing: MOTION_EASE },
          );
          continue;
        }
        if (old.lane === pos.lane) {
          const dy = old.top - pos.top;
          if (Math.abs(dy) >= 1) {
            play(pos.el, [{ transform: `translateY(${dy}px)` }, { transform: 'none' }], {
              duration: BOARD_MOTION.glideMs,
              easing: MOTION_EASE,
            });
          }
          continue;
        }
        // 跨列：从换列前量下的位置用克隆滑过去，落位后再显示真卡。没量到时按旧列现在的位置和滚动换算，
        // 旧列已经折叠（量不到）就不滑
        let from = startRects.get(id);
        if (!from) {
          const oldBody = [...root.querySelectorAll<HTMLElement>('[data-motion-lane]')].find((el) => el.dataset.motionLane === old.lane);
          if (!oldBody || oldBody.getClientRects().length === 0) continue;
          const bodyRect = oldBody.getBoundingClientRect();
          from = new DOMRect(
            bodyRect.left + oldBody.clientLeft + old.left - oldBody.scrollLeft,
            bodyRect.top + oldBody.clientTop + old.top - oldBody.scrollTop,
            old.width,
            old.height,
          );
        }
        const to = pos.el.getBoundingClientRect();
        const clone = makeGhost(pos.el);
        placeClone(root, clone, to);
        pos.el.style.visibility = 'hidden';
        const flight = play(
          clone,
          [{ transform: `translate(${from.left - to.left}px, ${from.top - to.top}px)` }, { transform: 'none' }],
          { duration: BOARD_MOTION.glideMs, easing: MOTION_EASE },
        );
        flights.current.add(flight);
        const land = () => {
          flights.current.delete(flight);
          clone.remove();
          pos.el.style.visibility = '';
        };
        flight.onfinish = land;
        flight.oncancel = land;
      }
    }

    // 拖放的卡片落到新列后不再算「刚拖放」，不论这次有没有动画；中间那次清拖放高亮的重渲染列没变，不清
    if (keyChanged && before && droppedRef.current) {
      for (const id of [...droppedRef.current]) {
        const landed = next.get(id)?.lane;
        if (landed !== undefined && landed !== before.get(id)?.lane) droppedRef.current.delete(id);
      }
    }

    // 离场：飞向归档页签，到达后计数 +1；不能做动画时立即算到达
    if (departed.length > 0) {
      const target = archiveTarget()?.getBoundingClientRect();
      if (!animateOk || !root || !target) {
        for (const [, { clone }] of departed) clone.remove();
        onArriveRef.current(departed.map(([id]) => id));
      } else {
        for (const [id, { clone, rect }] of departed) {
          placeClone(root, clone, rect);
          const dx = target.left + target.width / 2 - (rect.left + rect.width / 2);
          const dy = target.top + target.height / 2 - (rect.top + rect.height / 2);
          clone.style.transformOrigin = 'center';
          const flight = play(
            clone,
            [
              { transform: 'none', opacity: 1 },
              { transform: `translate(${dx * 0.55}px, ${dy * 0.55}px) scale(0.5)`, opacity: 1, offset: 0.55 },
              { transform: `translate(${dx}px, ${dy}px) scale(0.16)`, opacity: 0 },
            ],
            { duration: BOARD_MOTION.glideMs, easing: MOTION_EASE },
          );
          flights.current.add(flight);
          const arrive = () => {
            flights.current.delete(flight);
            clone.remove();
            onArriveRef.current([id]);
          };
          flight.onfinish = arrive;
          flight.oncancel = arrive;
        }
      }
    }
  });

  /**
   * 停留结束、换列生效之前调用：量下要换列的卡片现在的位置，把要离场的克隆下来。
   * 返回真正克隆到的离场卡片：看板没显示它（在归档页、被筛选掉）时没有可飞的，调用方直接计入归档数。
   */
  return (movingIds: readonly string[], leavingIds: readonly string[]): string[] => {
    const root = rootRef.current;
    if (!root) return [];
    const moving = new Set(movingIds);
    const leavingSet = new Set(leavingIds);
    const captured: string[] = [];
    root.querySelectorAll<HTMLElement>('[data-motion-card]').forEach((el) => {
      const id = el.dataset.motionCard!;
      if (leavingSet.has(id)) {
        leaving.current.set(id, { clone: makeGhost(el), rect: el.getBoundingClientRect() });
        captured.push(id);
      } else if (moving.has(id)) {
        origins.current.set(id, el.getBoundingClientRect());
      }
    });
    return captured;
  };
}
