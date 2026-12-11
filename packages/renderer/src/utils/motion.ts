// 动效参数的唯一来源（JS 侧），规则见 docs/design-system.md「动效」。
// 缓动与 CSS 的 --ease 同值；时长分两档：常规过渡 100–320ms，看板编排（停留、滑行、上浮）用 BOARD_MOTION。

/** 与 index.css 的 --ease 同值 */
export const MOTION_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

/** 抽屉进出场：遮罩淡入、面板从侧边 16px 处滑入；关闭比打开快 */
export const DRAWER_MOTION = {
  scrimInMs: 180,
  panelInMs: 240,
  outMs: 200,
  offsetPx: 16,
} as const;

/** 看板编排：只用于看板换列、新卡入场、离场飞向归档 */
export const BOARD_MOTION = {
  /** 状态原地变化后，换到新列之前的停留 */
  holdMs: 900,
  /** 换列、让位、离场飞行 */
  glideMs: 560,
  /** 新卡片上浮 */
  riseMs: 420,
  /** 拖放落下的卡片原地上浮 */
  dropMs: 380,
  /** 状态图形原地换形、计数轻跳 */
  popMs: 240,
  /** 首次出现时每张卡片错开 */
  staggerMs: 35,
  /** 最多错开几张，之后的卡片和最后一张同时出现 */
  maxStaggered: 7,
} as const;

/** 系统开启了减弱动态效果。CSS 动画由 index.css 的全局规则处理；JS 动画（WAAPI）要自己查。 */
export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false;
}

/** 能用 Web Animations API 做动画：元素支持 animate，且没有开启减弱动态效果。 */
export function canAnimate(el: Element | null | undefined): el is Element & { animate: Element['animate'] } {
  return Boolean(el) && typeof (el as Element).animate === 'function' && !prefersReducedMotion();
}

/**
 * el.animate 的包装：动画被取消时 finished 会以 AbortError 拒绝。浏览器按规范把这个拒绝标记为已处理，
 * 部分测试环境（happy-dom）不会，这里统一接住，免得冒出未处理的拒绝。
 */
export function play(el: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions): Animation {
  const animation = el.animate(keyframes, options);
  animation.finished.catch(() => {});
  return animation;
}

/**
 * 离场动画用的克隆：真元素照常卸载（焦点、读屏、测试都按已经离开处理），克隆只负责画出离开的过程。
 * 去掉 id、role、data-testid 和浮层标记，对读屏隐藏、不可交互。
 */
export function makeGhost(node: HTMLElement): HTMLElement {
  const ghost = node.cloneNode(true) as HTMLElement;
  // 浮层栈和全局入口的守卫按 role、aria-modal 和这些 data 属性认出打开的抽屉、弹窗，克隆一律去掉
  const marks = ['id', 'role', 'aria-modal', 'data-testid', 'data-motion-card', 'data-overlay-role', 'data-dirty', 'data-companion'];
  const selector = marks.map((name) => `[${name}]`).join(',');
  for (const el of [ghost, ...ghost.querySelectorAll<HTMLElement>(selector)]) {
    for (const name of marks) el.removeAttribute(name);
  }
  ghost.setAttribute('aria-hidden', 'true');
  ghost.inert = true;
  ghost.style.pointerEvents = 'none';
  return ghost;
}

/** 把原元素里各处的滚动位置抄到克隆上（克隆已经挂进文档之后调用）。 */
export function copyScroll(source: HTMLElement, ghost: HTMLElement): void {
  const from = [source, ...source.querySelectorAll<HTMLElement>('*')];
  const to = [ghost, ...ghost.querySelectorAll<HTMLElement>('*')];
  from.forEach((el, index) => {
    if (el.scrollTop > 0 && to[index]) to[index].scrollTop = el.scrollTop;
  });
}
