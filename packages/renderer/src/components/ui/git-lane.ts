// 提交图泳道色的唯一入口，规则见 docs/design-system.md「颜色」与 D38。
// 泳道色标识「同一条历史线」，不表达状态；只用在提交图的泳道、节点、引用徽标（Badge 的 lane）和提交说明前的竖条。
// 令牌是 index.css 的 --git-lane-0 … --git-lane-5，页面不直接写，从这里取。

/** 泳道色的数量；泳道更多时按序号循环取色。 */
export const GIT_LANE_COUNT = 6;

/** 泳道序号对应的色位（0 … 5）：超出的取余，负数和非整数按 0。 */
export function gitLaneIndex(lane: number): number {
  if (!Number.isInteger(lane) || lane < 0) return 0;
  return lane % GIT_LANE_COUNT;
}

/** 泳道色，给 SVG 的 stroke / fill 和竖条的背景色用，如 `stroke={gitLaneColor(lane)}`。 */
export function gitLaneColor(lane: number): string {
  return `var(--git-lane-${gitLaneIndex(lane)})`;
}
