import { useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

/** 猫头鹰的表情：空闲、工作中、等你处理（等待输入或已阻塞） */
export type PaneOwlMood = 'idle' | 'working' | 'attention';

interface PaneFocusOwlProps {
  /** 面板卡片的 CSS anchor-name，鹰按它定位到卡片上沿正中 */
  anchorName: string;
  /** 是否探出头：焦点窗格为 true */
  active: boolean;
  mood: PaneOwlMood;
  testId?: string;
}

interface Vec {
  x: number;
  y: number;
}

// 头部轮廓由 build/icon.svg 改出：耳尖从 y=11 压到 y=16。y=43 对齐面板边框线，下半截藏在边框后。
const HEAD_VIEW_BOX = { x: 5, y: 9, width: 54, height: 48 };
const HEAD_PATH =
  'M8.5 16 Q15 20.2 25 21.8 Q32 19.2 39 21.8 Q49 20.2 55.5 16 Q56.6 23.5 51 28 Q53.4 27.8 55.6 26.5 Q55.1 29.6 53.4 32.2 C58.1 45.1 45.8 55.5 32 55.5 C18.2 55.5 5.9 45.1 10.6 32.2 Q8.9 29.6 8.4 26.5 Q10.6 27.8 13 28 Q7.4 23.5 8.5 16 Z';
const BEAK_PATH = 'M29.4 42.6h5.8L32.3 48Z';
// cx/cy 是眼眶中心，px/py 是瞳孔静止位置（两只瞳孔略向内收，像在看你）
const EYES = [
  { cx: 22.5, cy: 35.5, px: 24.3, py: 35.1 },
  { cx: 41.5, cy: 35.5, px: 39.7, py: 35.1 },
] as const;
const EYE_RX = 7.7;
const EYE_RY = 8;
const PUPIL_R = 3.2;
/** 瞳孔偏离眼眶中心的最大距离（SVG 单位） */
const LOOK_REACH = 3.4;
/** 指针离眼睛多远（px）时瞳孔转到头 */
const LOOK_FULL_DISTANCE = 140;
/** 指针停下多久后交回表情动画 */
const LOOK_IDLE_MS = 1500;
const LOOK_VARS = ['--owl-lx1', '--owl-ly1', '--owl-lx2', '--owl-ly2'] as const;

// 两只爪子扒在脸两侧，每只一块掌加三根短圆指头搭过边框
const CLAW_CENTERS = [13.5, 50.5];
const CLAW_TOE_OFFSETS = [-2.6, 0, 2.6];

function Claws() {
  return (
    <>
      {CLAW_CENTERS.map((cx) => (
        <g key={cx}>
          <ellipse cx={cx} cy={41.8} rx={4.6} ry={2.6} />
          {CLAW_TOE_OFFSETS.map((dx) => (
            <rect key={dx} x={cx + dx - 1.15} y={41.5} width={2.3} height={6} rx={1.15} />
          ))}
        </g>
      ))}
    </>
  );
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** dir 为单位向量乘强度（0–1）；null 表示交回表情动画 */
function look(head: SVGSVGElement, dir: Vec | null) {
  if (!dir) {
    head.classList.remove('is-following');
    LOOK_VARS.forEach((name) => head.style.removeProperty(name));
    return;
  }
  head.classList.add('is-following');
  EYES.forEach((eye, i) => {
    head.style.setProperty(LOOK_VARS[i * 2], `${eye.cx + dir.x * LOOK_REACH - eye.px}px`);
    head.style.setProperty(LOOK_VARS[i * 2 + 1], `${eye.cy + dir.y * LOOK_REACH - eye.py}px`);
  });
}

// 最近一次探出头的那只，换焦点时两只互相看一眼
let lastActiveOwl: { root: HTMLElement; head: SVGSVGElement } | null = null;

export function PaneFocusOwl({ anchorName, active, mood, testId }: PaneFocusOwlProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<SVGSVGElement>(null);

  // 换焦点：旧的那只先瞟向新面板再缩回去，新的那只探头时还望着来的方向，片刻后回正
  useLayoutEffect(() => {
    const root = rootRef.current;
    const head = headRef.current;
    if (!active || !root || !head) return;
    const prev = lastActiveOwl;
    lastActiveOwl = { root, head };
    if (!prev || prev.root === root || !prev.root.isConnected || prefersReducedMotion()) return;
    const from = prev.root.getBoundingClientRect();
    const to = root.getBoundingClientRect();
    const dx = to.left - from.left;
    const dy = to.top - from.top;
    const len = Math.hypot(dx, dy);
    if (len < 1) return;
    look(prev.head, { x: dx / len, y: dy / len });
    look(head, { x: -dx / len, y: -dy / len });
    const resetPrev = window.setTimeout(() => look(prev.head, null), 700);
    const resetSelf = window.setTimeout(() => look(head, null), 1300);
    return () => {
      window.clearTimeout(resetPrev);
      window.clearTimeout(resetSelf);
    };
  }, [active]);

  useEffect(
    () => () => {
      if (lastActiveOwl?.root === rootRef.current) lastActiveOwl = null;
    },
    [],
  );

  // 探出头时眼睛跟着指针转，停下后交回表情动画
  useEffect(() => {
    const head = headRef.current;
    if (!active || !head || prefersReducedMotion()) return;
    let frame = 0;
    let idleTimer = 0;
    let pointer: Vec | null = null;
    const track = () => {
      frame = 0;
      if (!pointer) return;
      const rect = head.getBoundingClientRect();
      const eyeX = rect.left + rect.width / 2;
      const eyeY = rect.top + (rect.height * (EYES[0].cy - HEAD_VIEW_BOX.y)) / HEAD_VIEW_BOX.height;
      const dx = pointer.x - eyeX;
      const dy = pointer.y - eyeY;
      const len = Math.hypot(dx, dy) || 1;
      const strength = Math.min(len / LOOK_FULL_DISTANCE, 1);
      look(head, { x: (dx / len) * strength, y: (dy / len) * strength });
    };
    const onPointerMove = (event: PointerEvent) => {
      pointer = { x: event.clientX, y: event.clientY };
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => look(head, null), LOOK_IDLE_MS);
      if (!frame) frame = window.requestAnimationFrame(track);
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.cancelAnimationFrame(frame);
      window.clearTimeout(idleTimer);
    };
  }, [active]);

  // 没有 DOM（服务端渲染）时不画
  if (typeof document === 'undefined') return null;
  // 挂到 body 上：面板外层有多级 overflow 裁切，顶栏也压在面板区之上
  return createPortal(
    <div
      ref={rootRef}
      data-testid={testId}
      aria-hidden="true"
      className={`pane-owl${active ? ' is-active' : ''}`}
      style={{ positionAnchor: anchorName }}
    >
      <div className="pane-owl-clip">
        <svg
          ref={headRef}
          className="pane-owl-head"
          data-mood={mood}
          viewBox={`${HEAD_VIEW_BOX.x} ${HEAD_VIEW_BOX.y} ${HEAD_VIEW_BOX.width} ${HEAD_VIEW_BOX.height}`}
        >
          <g className="pane-owl-tilt">
            <path className="pane-owl-body" d={HEAD_PATH} />
            {EYES.map((eye, i) => (
              <g key={eye.cx} className="pane-owl-eye">
                <ellipse className="pane-owl-hole" cx={eye.cx} cy={eye.cy} rx={EYE_RX} ry={EYE_RY} />
                <g className={i === 0 ? 'pane-owl-look-l' : 'pane-owl-look-r'}>
                  <circle className="pane-owl-pupil" cx={eye.px} cy={eye.py} r={PUPIL_R} />
                </g>
              </g>
            ))}
            <path className="pane-owl-hole" d={BEAK_PATH} />
          </g>
        </svg>
      </div>
      <svg className="pane-owl-claws" viewBox="5 37 54 14">
        <g className="pane-owl-claws-outline">
          <Claws />
        </g>
        <g className="pane-owl-claws-fill">
          <Claws />
        </g>
      </svg>
    </div>,
    document.body,
  );
}
