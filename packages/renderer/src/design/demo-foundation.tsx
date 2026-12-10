// 规范页的基础分区：品牌、令牌的可视化、焦点与状态表达。数值都由浏览器按计算样式读出，切主题、字号后重读，不手抄。
import { useEffect, useId, useState, type ComponentPropsWithoutRef } from 'react';
import { AlertTriangle, Check, ChevronDown, Copy, Plus, Search, Trash2, X } from 'lucide-react';
import { BrandIcon } from '../components/common/BrandIcon';
import { CliBrandIcon, type CliBrandIconSize } from '../components/common/CliBrandIcon';
import { CopyButton } from '../components/common/CopyButton';
import { Switch } from '../components/common/Switch';
import { Button, type ButtonSize } from '../components/ui/button';
import {
  Faint,
  GroupTitle,
  Note,
  Readout,
  Row,
  Section,
  Tile,
  TokenGrid,
  declaredTokens,
  formatColor,
  px,
  useComputed,
  useRootTokens,
  type SectionEntry,
} from './kit';

const BRAND: SectionEntry = { id: 'brand', title: '品牌', doc: '图标', Demo: BrandDemo };
const TYPE: SectionEntry = { id: 'type', title: '字体与字号', doc: ['字体', '字号与行高'], Demo: TypeDemo };
const COLOR: SectionEntry = { id: 'color', title: '颜色', doc: '颜色', Demo: ColorDemo };
const RADIUS: SectionEntry = { id: 'radius', title: '圆角', doc: '圆角', Demo: RadiusDemo };
const SHADOW: SectionEntry = { id: 'shadow', title: '阴影', doc: '阴影与描边', Demo: ShadowDemo };
const HEIGHT: SectionEntry = { id: 'height', title: '高度', doc: ['间距', '按钮已实现'], Demo: HeightDemo };
const SPACING: SectionEntry = { id: 'spacing', title: '间距', doc: '间距', Demo: SpacingDemo };
const MOTION: SectionEntry = { id: 'motion', title: '动效', doc: '动效', Demo: MotionDemo };
const LAYER: SectionEntry = { id: 'layer', title: '层级', doc: '层级', Demo: LayerDemo };
const ICON: SectionEntry = { id: 'icon', title: '图标', doc: '图标', Demo: IconDemo };
const FOCUS: SectionEntry = { id: 'focus', title: '焦点', doc: '焦点', Demo: FocusDemo };
const STATE: SectionEntry = { id: 'state', title: '状态表达', doc: '状态表达', Demo: StateDemo };

export const foundationSections: readonly SectionEntry[] = [
  BRAND,
  TYPE,
  COLOR,
  RADIUS,
  SHADOW,
  HEIGHT,
  SPACING,
  MOTION,
  LAYER,
  ICON,
  FOCUS,
  STATE,
];

// ── 读数 ──
const readColor = (node: HTMLElement) => formatColor(getComputedStyle(node).color);
const readBorderColor = (node: HTMLElement) => formatColor(getComputedStyle(node).borderTopColor);
const readFontFamily = (node: HTMLElement) => getComputedStyle(node).fontFamily;
const readType = (node: HTMLElement) => {
  const style = getComputedStyle(node);
  return `${px(style.fontSize)}px / ${px(style.lineHeight)}px`;
};
const readRadius = (node: HTMLElement) => {
  const radius = parseFloat(getComputedStyle(node).borderTopLeftRadius);
  return radius > 1000 ? '全圆' : `${px(String(radius))}px`;
};
const readHeight = (node: HTMLElement) => `${px(getComputedStyle(node).height)}px`;
const readWidth = (node: HTMLElement) => `${px(getComputedStyle(node).width)}px`;
const readButton = (node: HTMLElement) => {
  const style = getComputedStyle(node);
  return `高 ${px(style.height)} · 字 ${px(style.fontSize)} · 圆角 ${px(style.borderTopLeftRadius)}`;
};
/** 组件不转发 ref 时，量外层 span 里的第一个元素。 */
const readFirstChildHeight = (node: HTMLElement) => {
  const rect = node.firstElementChild?.getBoundingClientRect();
  return rect ? `高 ${px(String(rect.height))}` : '';
};
/** 同上，读宽×高。 */
const readFirstChildSize = (node: HTMLElement) => {
  const rect = node.firstElementChild?.getBoundingClientRect();
  return rect ? `${px(String(rect.width))}×${px(String(rect.height))}` : '';
};
/** 开关和复选框按文档的写法读高×宽。 */
const readFirstChildBox = (node: HTMLElement) => {
  const rect = node.firstElementChild?.getBoundingClientRect();
  return rect ? `高 ${px(String(rect.height))} × 宽 ${px(String(rect.width))}` : '';
};
const readTransition = (node: HTMLElement) => {
  const style = getComputedStyle(node);
  const ms = style.transitionDuration
    .split(',')
    .map((value) => `${Math.round(parseFloat(value) * 1000 * 100) / 100}ms`)
    .join(', ');
  return `${ms} · ${style.transitionTimingFunction}`;
};

// ── 品牌 ──
// BrandIcon 没有 size 属性，这里列应用里现有的写法和位置
const BRAND_SIZES = [
  { name: 'size-[18px]', use: '侧栏展开时左上角的品牌键' },
  { name: 'size-5', use: '侧栏收起时的品牌键' },
  { name: 'size-7', use: '快捷键与关于弹窗' },
  { name: 'size-8', use: '首次使用的引导页' },
];
const CLI_IDS = ['claude', 'codex', 'gemini', 'agy', 'opencode', 'shell', '24hours'];
const CLI_SIZES: { size: CliBrandIconSize; use: string }[] = [
  { size: 'xs', use: '窗格卡片、顶栏、新建工作区与小队列表' },
  { size: 'sm', use: '命令面板、CLI 选择列表' },
  { size: 'md', use: '设置页的 CLI 列表，带框和状态点' },
  { size: 'lg', use: '应用里还没有用到' },
];
const CLI_STATUSES = ['none', 'detected', 'missing', 'warning'] as const;

function BrandRow({ name, use }: { name: string; use: string }) {
  const [ref, value] = useComputed(readFirstChildSize);
  return (
    <Row label={name}>
      <span ref={ref} className="flex">
        <BrandIcon className={name} />
      </span>
      <Faint>{use}</Faint>
      <Readout end>{value}</Readout>
    </Row>
  );
}

function CliRow({ size, use }: { size: CliBrandIconSize; use: string }) {
  const [ref, value] = useComputed(readFirstChildSize);
  return (
    <Row label={size}>
      <span ref={ref} className="flex items-center gap-3">
        {CLI_IDS.map((id) => (
          <CliBrandIcon key={id} id={id} size={size} title={id} />
        ))}
      </span>
      <Faint>{use}</Faint>
      <Readout end>{value}</Readout>
    </Row>
  );
}

function BrandDemo() {
  return (
    <Section
      entry={BRAND}
      source="src/components/common/BrandIcon.tsx、CliBrandIcon.tsx"
      note="品牌图标原样使用，不着色。BrandIcon 的遮罩图用相对路径 ./brand/…，在 /design/ 下解析到 /design/brand/… 读不到，图形显示为空（CLI 图标里的 24hours 同理）。"
    >
      <GroupTitle>BrandIcon</GroupTitle>
      {BRAND_SIZES.map((size) => (
        <BrandRow key={size.name} {...size} />
      ))}
      <GroupTitle>CliBrandIcon</GroupTitle>
      {CLI_SIZES.map((size) => (
        <CliRow key={size.size} {...size} />
      ))}
      <Row label="md · framed">
        {CLI_STATUSES.map((status) => (
          <span key={status} className="flex items-center gap-2">
            <CliBrandIcon id="claude" size="md" framed status={status} />
            <Readout>{status}</Readout>
          </span>
        ))}
        <Faint>状态点：已检测、未安装、有警告</Faint>
      </Row>
      <Note>CLI 图标的尺寸写成内联像素，不随界面字号缩放。</Note>
    </Section>
  );
}

// ── 字体与字号 ──
function FontRow({ label, mono, text }: { label: string; mono?: boolean; text: string }) {
  const [ref, family] = useComputed(readFontFamily);
  return (
    <Row label={label}>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p ref={ref} className={`text-sm text-[var(--text-primary)] ${mono ? 'font-mono-code' : ''}`}>
          {text}
        </p>
        <Readout>{family}</Readout>
      </div>
    </Row>
  );
}

// 字号阶梯令牌待建：样本按 rem 写，随界面字号缩放
const TYPE_STEPS = [
  { size: 11, leading: 16, text: '3.4 MB · 12/48 · v0.1.1 · Count & file size' },
  { size: 12, leading: 16, text: '说明文字 Caption · 巡检每 30 分钟运行一次' },
  { size: 13, leading: 20, text: '控件与正文 Controls & body · 创建任务并交给 Advisor' },
  { size: 14, leading: 20, text: '弹窗标题 Dialog title · 新建巡检' },
  { size: 16, leading: 24, text: '页面标题 Page title · 任务看板' },
  { size: 20, leading: 28, text: '大标题 Display · 欢迎使用 24hours' },
];

function TypeLine({ size, leading, text }: (typeof TYPE_STEPS)[number]) {
  const [ref, value] = useComputed(readType);
  return (
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
      <span className="w-24 flex-none text-xs text-[var(--text-muted)]">
        {size}/{leading}
      </span>
      <span
        ref={ref}
        className="min-w-0 flex-1 basis-80 text-[var(--text-primary)]"
        style={{ fontSize: `${size / 16}rem`, lineHeight: `${leading / 16}rem` }}
      >
        {text}
      </span>
      <Readout end>{value}</Readout>
    </div>
  );
}

function TypeDemo() {
  return (
    <Section
      entry={TYPE}
      source="src/utils/fonts.ts"
      note="字体按本机的偏好设置解析，回退栈只在 fonts.ts 写一份。字号阶梯令牌待建：样本按 rem 写，随界面字号缩放，右侧是实际读数；11 号只放数字和短标记，不放中文。"
    >
      <FontRow label="界面" text="冷静的工作台 Autonomous Engineering Workspace 0123456789" />
      <FontRow mono label="等宽" text="packages/renderer/src/index.css · 416aa81 · 任务 #42 已合并" />
      <div className="flex flex-col gap-2">
        {TYPE_STEPS.map((step) => (
          <TypeLine key={step.size} {...step} />
        ))}
      </div>
      <Row label="字重">
        <span className="text-[0.8125rem] font-normal text-[var(--text-primary)]">24hours 工作台 400</span>
        <span className="text-[0.8125rem] font-medium text-[var(--text-primary)]">24hours 工作台 500</span>
        <span className="text-[0.8125rem] font-semibold text-[var(--text-primary)]">24hours 工作台 600</span>
      </Row>
    </Section>
  );
}

// ── 颜色 ──
const COLOR_GROUPS = [
  { title: '表面', names: declaredTokens(/^--bg-/) },
  { title: '文字', names: declaredTokens(/^--text-/) },
  { title: '描边', names: declaredTokens(/^--border-/) },
  { title: '强调', names: declaredTokens(/^--accent/) },
];
const COLOR_NAMES = COLOR_GROUPS.flatMap((group) => group.names);

function Swatch({ name, declared }: { name: string; declared: string }) {
  // 用 color 读出解析后的颜色；令牌本身写的是十六进制时直接显示原值
  const [ref, resolved] = useComputed(readColor);
  return (
    <Tile name={name} value={declared.startsWith('#') ? declared : resolved}>
      <span
        ref={ref}
        className="block h-12 rounded-lg bg-[var(--bg-surface)] shadow-[inset_0_0_0_1px_var(--border-subtle)]"
        style={{ backgroundImage: `linear-gradient(var(${name}), var(${name}))`, color: `var(${name})` }}
      />
    </Tile>
  );
}

// 状态色令牌待建，样本取现在最常见的写法
const STATUS_SAMPLES = [
  {
    role: 'danger · rose',
    text: '合并失败，工作树有未提交的改动',
    className: 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300',
    dot: 'bg-rose-500',
  },
  {
    role: 'warn · amber',
    text: '巡检超时，下一轮会自动重试',
    className: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
    dot: 'bg-amber-500',
  },
  {
    role: 'ok · emerald',
    text: '任务已合并到 main',
    className: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
    dot: 'bg-emerald-500',
  },
  {
    role: 'info · sky',
    text: '有新版本可以安装',
    className: 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300',
    dot: 'bg-sky-500',
  },
];

function ColorDemo() {
  const values = useRootTokens(COLOR_NAMES);
  return (
    <Section entry={COLOR} source="src/index.css" note="令牌名从 index.css 读出，11 套主题同名；半透明的令牌叠在卡片底色上显示，切换主题后数值重读。">
      {COLOR_GROUPS.map((group) => (
        <div key={group.title} className="flex flex-col gap-4">
          <GroupTitle>{group.title}</GroupTitle>
          <TokenGrid>
            {group.names.map((name) => (
              <Swatch key={name} name={name} declared={values[name] ?? ''} />
            ))}
          </TokenGrid>
        </div>
      ))}
      <GroupTitle>状态（现状写法）</GroupTitle>
      <Note>状态色令牌待建，样本是现状写法：淡底、描边、文字，加一个圆点。</Note>
      {STATUS_SAMPLES.map((sample) => (
        <Row key={sample.role} label={sample.role}>
          <span className={`flex items-center gap-2 rounded-md border px-3 py-2 text-xs ${sample.className}`}>
            <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${sample.dot}`} />
            {sample.text}
          </span>
          <Readout>
            {sample.className} · {sample.dot}
          </Readout>
        </Row>
      ))}
    </Section>
  );
}

// ── 圆角 ──
const RADII = ['rounded-sm', 'rounded-md', 'rounded-lg', 'rounded-xl', 'rounded-full'];

function RadiusTile({ name }: { name: string }) {
  const [ref, value] = useComputed(readRadius);
  return (
    <Tile name={name} value={value}>
      <div ref={ref} className={`h-14 bg-[var(--bg-elevated)] shadow-[inset_0_0_0_1px_var(--border-strong)] ${name}`} />
    </Tile>
  );
}

function RadiusDemo() {
  return (
    <Section entry={RADIUS}>
      <TokenGrid>
        {RADII.map((name) => (
          <RadiusTile key={name} name={name} />
        ))}
      </TokenGrid>
    </Section>
  );
}

// ── 阴影与描边 ──
const SHADOWS = [
  { name: '--shadow-control', use: '控件的内阴影描边' },
  { name: '--shadow-card', use: '卡片与弹窗' },
  { name: '--shadow-card-hover', use: '可点卡片悬停' },
];
const SHADOW_NAMES = SHADOWS.map((shadow) => shadow.name);
const BORDERS = declaredTokens(/^--border-/);

function BorderTile({ name }: { name: string }) {
  const [ref, value] = useComputed(readBorderColor);
  return (
    <Tile name={name} value={value}>
      <div ref={ref} className="h-12 rounded-lg" style={{ border: `1px solid var(${name})` }} />
    </Tile>
  );
}

function ShadowDemo() {
  const values = useRootTokens(SHADOW_NAMES);
  return (
    <Section entry={SHADOW} note="--shadow-pop 待建；--shadow-accent-btn 随实心按钮废弃，不再使用。">
      <TokenGrid>
        {SHADOWS.map((shadow) => (
          <Tile key={shadow.name} name={shadow.name} value={values[shadow.name]}>
            <div
              className="flex h-20 flex-col justify-end rounded-xl bg-[var(--bg-surface)] p-2.5 text-xs text-[var(--text-muted)]"
              style={{ boxShadow: `var(${shadow.name})` }}
            >
              {shadow.use}
            </div>
          </Tile>
        ))}
      </TokenGrid>
      <GroupTitle>描边</GroupTitle>
      <TokenGrid>
        {BORDERS.map((name) => (
          <BorderTile key={name} name={name} />
        ))}
      </TokenGrid>
    </Section>
  );
}

// ── 高度：控件尺寸的读数都放这里 ──
const HEIGHT_CLASSES = ['h-6', 'h-7', 'h-8'];
const BUTTON_SIZES: ButtonSize[] = ['sm', 'md', 'lg'];
const COPY_SIZES = ['xs', 'sm'] as const;
const SWITCH_SIZES = ['md', 'sm'] as const;

function HeightBar({ name }: { name: string }) {
  const [ref, value] = useComputed(readHeight);
  return (
    <Tile name={name} value={value}>
      <div ref={ref} className={`w-18 rounded-md bg-[var(--bg-elevated)] shadow-[inset_0_0_0_1px_var(--border-strong)] ${name}`} />
    </Tile>
  );
}

function ButtonHeight({ size }: { size: ButtonSize }) {
  const [ref, value] = useComputed(readButton);
  return (
    <div className="flex flex-col items-start gap-1">
      <Button ref={ref} size={size}>
        按钮 {size}
      </Button>
      <Readout>
        {size} · {value}
      </Readout>
    </div>
  );
}

function CopyHeight({ size }: { size: (typeof COPY_SIZES)[number] }) {
  const [ref, value] = useComputed(readFirstChildHeight);
  return (
    <div className="flex flex-col items-start gap-1">
      <span ref={ref} className="flex">
        <CopyButton text="git switch ui/design-system" size={size} />
      </span>
      <Readout>
        {size} · {value}
      </Readout>
    </div>
  );
}

function SwitchHeight({ size }: { size: (typeof SWITCH_SIZES)[number] }) {
  const [checked, setChecked] = useState(true);
  const [ref, value] = useComputed(readFirstChildBox);
  return (
    <div className="flex flex-col items-start gap-1">
      <span ref={ref} className="flex">
        <Switch size={size} checked={checked} onChange={setChecked} aria-label={`开关 ${size}`} />
      </span>
      <Readout>
        {size} · {value}
      </Readout>
    </div>
  );
}

function CheckboxHeight() {
  const [ref, value] = useComputed(readFirstChildBox);
  return (
    <div className="flex flex-col items-start gap-1">
      <span ref={ref} className="flex">
        <input type="checkbox" aria-label="复选框尺寸" className="focus-ring size-3.5 accent-[var(--accent)]" defaultChecked />
      </span>
      <Readout>{value}</Readout>
    </div>
  );
}

function HeightDemo() {
  return (
    <Section entry={HEIGHT} note="控件的高度由 h-6/7/8 定，不靠上下内边距撑出来；各控件的读数都在这里。">
      <Row label="高度类">
        {HEIGHT_CLASSES.map((name) => (
          <HeightBar key={name} name={name} />
        ))}
      </Row>
      <Row label="按钮">
        {BUTTON_SIZES.map((size) => (
          <ButtonHeight key={size} size={size} />
        ))}
      </Row>
      <Row label="复制按钮">
        {COPY_SIZES.map((size) => (
          <CopyHeight key={size} size={size} />
        ))}
        <Faint>size 沿用旧名：xs、sm 对应按钮的 sm、md</Faint>
      </Row>
      <Row label="开关">
        {SWITCH_SIZES.map((size) => (
          <SwitchHeight key={size} size={size} />
        ))}
      </Row>
      <Row label="复选框">
        <CheckboxHeight />
      </Row>
    </Section>
  );
}

// ── 间距 ──
const SPACES = ['w-1', 'w-2', 'w-3', 'w-4', 'w-6'];

function SpaceRow({ name }: { name: string }) {
  const [ref, value] = useComputed(readWidth);
  return (
    <Row label={name}>
      <div ref={ref} className={`h-4 bg-[var(--accent-soft)] shadow-[inset_0_0_0_1px_var(--accent-border)] ${name}`} />
      <Readout>{value}</Readout>
    </Row>
  );
}

function SpacingDemo() {
  return (
    <Section entry={SPACING} note="以 4 为基准；2 和 6 只用在控件内部，例如图标与文字之间。">
      {SPACES.map((name) => (
        <SpaceRow key={name} name={name} />
      ))}
    </Section>
  );
}

// ── 动效 ──
function useReducedMotion() {
  const [reduced, setReduced] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => {
    const query = matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduced(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return reduced;
}

function MotionSample({ variant }: { variant: 'secondary' | 'tinted' }) {
  const [ref, value] = useComputed(readTransition);
  return (
    <div className="flex flex-col items-start gap-1">
      <Button ref={ref} variant={variant} size="lg">
        悬停看颜色变化
      </Button>
      <Readout>{value}</Readout>
    </div>
  );
}

function MotionDemo() {
  const reduced = useReducedMotion();
  return (
    <Section entry={MOTION} note="颜色和底色变化 150ms；缓动令牌 --ease 待建。减弱动态效果由 index.css 的全局规则处理，过渡压到 0.01ms，页面不写 motion-reduce:。">
      <Row label="悬停">
        <MotionSample variant="secondary" />
        <MotionSample variant="tinted" />
      </Row>
      <Row label="减弱动态">
        <Faint>{reduced ? '系统已打开，上面的时长应读到 0.01ms' : '系统没有打开'}</Faint>
      </Row>
    </Section>
  );
}

// ── 层级 ──
const LAYER_NAMES = declaredTokens(/^--z-/);

function LayerDemo() {
  const values = useRootTokens(LAYER_NAMES);
  const sorted = [...LAYER_NAMES].sort((a, b) => Number(values[a] ?? 0) - Number(values[b] ?? 0));
  return (
    <Section entry={LAYER} note="跨区域的层级只用 z-[var(--z-*)]，从下到上排列。">
      <TokenGrid>
        {sorted.map((name) => (
          <Tile key={name} name={name} value={values[name]} />
        ))}
      </TokenGrid>
    </Section>
  );
}

// ── 图标 ──
const LUCIDE_SIZES = ['size-3', 'size-3.5', 'size-4'];
const LUCIDE_ICONS = [Plus, Search, X, Copy, Check, ChevronDown, Trash2, AlertTriangle];

function LucideRow({ name }: { name: string }) {
  const [ref, value] = useComputed(readFirstChildSize);
  return (
    <Row label={name}>
      <span ref={ref} className="flex items-center gap-3 text-[var(--text-primary)]">
        {LUCIDE_ICONS.map((Icon, index) => (
          <Icon key={index} aria-hidden="true" className={name} />
        ))}
      </span>
      <Readout end>{value}</Readout>
    </Row>
  );
}

function IconDemo() {
  return (
    <Section entry={ICON} note="通用图标用 lucide 三档，描边用默认值；按钮里的图标尺寸由按钮统一。品牌图标见「品牌」。">
      {LUCIDE_SIZES.map((name) => (
        <LucideRow key={name} name={name} />
      ))}
    </Section>
  );
}

// ── 焦点与状态表达 ──
/** ui/input 待建：焦点和错误样本用的临时输入框，只写到能看出外框和错误描边。组件落地后换成正式组件。 */
function SampleInput(props: ComponentPropsWithoutRef<'input'>) {
  return (
    <input
      {...props}
      className="focus-ring-inset h-8 w-56 rounded-lg bg-[var(--bg-surface)] px-3 text-[0.8125rem] shadow-[var(--shadow-control)] placeholder:text-[var(--text-faint)] aria-[invalid=true]:ring-1 aria-[invalid=true]:ring-rose-500/60 aria-[invalid=true]:ring-inset"
    />
  );
}

const FOCUS_TOKENS = declaredTokens(/^--focus-ring/);

function FocusDemo() {
  const values = useRootTokens(FOCUS_TOKENS);
  return (
    <Section entry={FOCUS} note="用 Tab 键查看：外框只在键盘操作时出现，鼠标点击不出现。">
      <Row label=".focus-ring">
        <Button>按钮</Button>
        <Button variant="tinted">强调按钮</Button>
        <Faint>按钮和其他点击控件：外扩 2px，间隔 2px</Faint>
      </Row>
      <Row label=".focus-ring-inset">
        <SampleInput aria-label="焦点样本" placeholder="输入框" />
        <Faint>文字输入框和列表行：外框压在边框上，只有一层。输入框是临时样本，正式组件待建</Faint>
      </Row>
      <TokenGrid>
        {FOCUS_TOKENS.map((name) => (
          <Tile key={name} name={name} value={values[name]} />
        ))}
      </TokenGrid>
    </Section>
  );
}

function StateDemo() {
  const errorId = useId();
  return (
    <Section entry={STATE} note="强调、选中、焦点长得不一样：强调是动作，选中是中性底色，焦点是只在键盘操作时出现的外框。">
      <Row label="强调">
        <Button variant="tinted">
          <Plus aria-hidden="true" />
          新建任务
        </Button>
        <Faint>Button tinted，每处最多一个</Faint>
      </Row>
      <Row label="悬停">
        <Button>悬停这里</Button>
        <Faint>指针移上去，底色换成 --bg-elevated</Faint>
      </Row>
      <Row label="焦点">
        <Button>Tab 到这里</Button>
        <Faint>用 Tab 键移到按钮上</Faint>
      </Row>
      <Row label="禁用">
        <Button disabled>不可用</Button>
        <Button variant="tinted" disabled>
          不可用
        </Button>
        <Faint>原生 disabled，透明度 50%</Faint>
      </Row>
      <Row label="错误">
        <SampleInput aria-label="任务名称" aria-invalid="true" aria-describedby={errorId} placeholder="任务名称" />
        <span id={errorId} className="text-xs text-rose-700 dark:text-rose-300">
          任务名称不能为空
        </span>
        <Faint>aria-invalid 驱动描边，并给出文字说明</Faint>
      </Row>
      <Row label="选中">
        <Faint>待建 · 契约见 docs/design-system.md#状态表达（分段切换、开关按钮落地时一起建）</Faint>
      </Row>
    </Section>
  );
}
