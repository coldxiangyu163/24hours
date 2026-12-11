// 规范页的基础分区：品牌、令牌的可视化、焦点与状态表达。数值都由浏览器按计算样式读出，切主题、字号后重读，不手抄。
import { useEffect, useState } from 'react';
import {
  AddIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  CopyIcon,
  DeleteIcon,
  SearchIcon,
  WarningIcon,
} from '../components/ui/icons';
import { BrandIcon, type BrandIconSize } from '../components/common/BrandIcon';
import { CliBrandIcon, type CliBrandIconSize } from '../components/common/CliBrandIcon';
import { CopyButton } from '../components/common/CopyButton';
import { Switch } from '../components/ui/switch';
import { Badge } from '../components/ui/badge';
import { Checkbox } from '../components/ui/checkbox';
import { Field } from '../components/ui/field';
import { Input } from '../components/ui/input';
import { Button, type ButtonSize } from '../components/ui/button';
import { Notice } from '../components/ui/notice';
import { ToggleButton } from '../components/ui/toggle-button';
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
const HEIGHT: SectionEntry = { id: 'height', title: '高度', doc: ['间距', '按钮'], Demo: HeightDemo };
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
const BRAND_SIZES: { size: BrandIconSize; use: string }[] = [
  { size: 18, use: '侧栏展开时左上角的品牌键' },
  { size: 20, use: '侧栏收起时的品牌键' },
  { size: 28, use: '快捷键与关于弹窗' },
  { size: 32, use: '首次使用的引导页' },
];
const CLI_IDS = ['claude', 'codex', 'gemini', 'agy', 'opencode', 'shell', '24hours'];
const CLI_SIZES: { size: CliBrandIconSize; use: string }[] = [
  { size: 'xs', use: '窗格卡片、顶栏、新建工作区与小队列表' },
  { size: 'sm', use: '命令面板、CLI 选择列表' },
  { size: 'md', use: '设置页的 CLI 列表，带框和状态点' },
  { size: 'lg', use: '应用里还没有用到' },
];
const CLI_STATUSES = ['none', 'detected', 'missing', 'warning'] as const;

function BrandRow({ size, use }: { size: BrandIconSize; use: string }) {
  const [ref, value] = useComputed(readFirstChildSize);
  return (
    <Row label={`size={${size}}`}>
      <span ref={ref} className="flex">
        <BrandIcon size={size} />
      </span>
      <Faint>{use}</Faint>
      <Readout>{value}</Readout>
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
      <Readout>{value}</Readout>
    </Row>
  );
}

function BrandDemo() {
  return (
    <Section
      entry={BRAND}
      source="src/components/common/BrandIcon.tsx、CliBrandIcon.tsx"
      note="品牌图标原样使用，不着色；尺寸只用 size 属性的几档，随界面字号缩放。"
    >
      <GroupTitle>BrandIcon</GroupTitle>
      {BRAND_SIZES.map((size) => (
        <BrandRow key={size.size} {...size} />
      ))}
      <GroupTitle>CliBrandIcon</GroupTitle>
      {CLI_SIZES.map((size) => (
        <CliRow key={size.size} {...size} />
      ))}
      <Row label="md · framed">
        {CLI_STATUSES.map((status) => (
          <span key={status} className="flex items-center gap-2">
            <CliBrandIcon id="claude" size="md" framed status={status} />
            <span className="font-mono-code text-12 text-[var(--text-muted)]">{status}</span>
          </span>
        ))}
        <Faint>状态点：已检测、未安装、有警告</Faint>
      </Row>
    </Section>
  );
}

// ── 字体与字号 ──
function FontRow({ label, mono, text }: { label: string; mono?: boolean; text: string }) {
  const [ref, family] = useComputed(readFontFamily);
  return (
    <Row label={label}>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p ref={ref} className={`text-14 text-[var(--text-primary)] ${mono ? 'font-mono-code' : ''}`}>
          {text}
        </p>
        <Readout>{family}</Readout>
      </div>
    </Row>
  );
}

// 字号阶梯：index.css 的 @theme 定义，类名写全 Tailwind 才扫得到；size/leading 是界面字号 13 档（根字号 16）时的设计值
const TYPE_STEPS = [
  { name: 'text-11', size: 11, leading: 16, text: '3.4 MB · 12/48 · v0.1.1 · Count & file size' },
  { name: 'text-12', size: 12, leading: 16, text: '说明文字 Caption · 巡检每 30 分钟运行一次' },
  { name: 'text-13', size: 13, leading: 20, text: '控件与正文 Controls & body · 创建任务并交给 Advisor' },
  { name: 'text-14', size: 14, leading: 20, text: '弹窗标题 Dialog title · 新建巡检' },
  { name: 'text-16', size: 16, leading: 24, text: '页面标题 Page title · 任务看板' },
  { name: 'text-20', size: 20, leading: 28, text: '大标题 Display · 欢迎使用 24hours' },
];

function TypeLine({ name, size, leading, text }: (typeof TYPE_STEPS)[number]) {
  const [ref, value] = useComputed(readType);
  return (
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
      <span className="w-28 flex-none text-12 text-[var(--text-muted)]">
        {name} · {size}/{leading}
      </span>
      <span ref={ref} className={`min-w-0 flex-1 basis-80 text-[var(--text-primary)] ${name}`}>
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
      source="src/utils/fonts.ts、src/index.css"
      note="字体按本机的偏好设置解析，回退栈只在 fonts.ts 写一份。字号阶梯是 index.css @theme 里的 text-11 到 text-20，字号和行高成对，用 rem 写，随界面字号缩放；右侧是实际读数。11 号只放数字和短标记，不放中文。"
    >
      <FontRow label="界面" text="冷静的工作台 Autonomous Engineering Workspace 0123456789" />
      <FontRow mono label="等宽" text="packages/renderer/src/index.css · 416aa81 · 任务 #42 已合并" />
      <div className="flex flex-col gap-2">
        {TYPE_STEPS.map((step) => (
          <TypeLine key={step.size} {...step} />
        ))}
      </div>
      <Row label="字重">
        <span className="text-13 font-normal text-[var(--text-primary)]">24hours 工作台 400</span>
        <span className="text-13 font-medium text-[var(--text-primary)]">24hours 工作台 500</span>
        <span className="text-13 font-semibold text-[var(--text-primary)]">24hours 工作台 600</span>
      </Row>
    </Section>
  );
}

// ── 颜色 ──
// 字号阶梯（--text-13 这类）也以 --text- 开头，文字色只取字母开头的
const COLOR_GROUPS = [
  { title: '表面', names: declaredTokens(/^--bg-/) },
  { title: '文字', names: declaredTokens(/^--text-[a-z]/) },
  { title: '描边', names: declaredTokens(/^--border-/) },
  { title: '强调', names: declaredTokens(/^--accent/) },
];
const SCRIM_GROUP = { title: '遮罩', names: declaredTokens(/^--scrim$/) };
// 状态色只给图形（D23）：样本用 Notice 演示成句的提示，用 Badge 演示短标签；圆点类名写全，Tailwind 才扫得到
const STATUS_TONES = [
  {
    tone: 'ok' as const,
    hue: 'emerald',
    text: '任务已合并到 main',
    badge: '已合并',
    dot: 'bg-[var(--ok-dot)]',
  },
  {
    tone: 'warn' as const,
    hue: 'amber',
    text: '巡检超时，下一轮会自动重试',
    badge: '超时',
    dot: 'bg-[var(--warn-dot)]',
  },
  {
    tone: 'danger' as const,
    hue: 'rose',
    text: '合并失败，工作树有未提交的改动',
    badge: '失败',
    dot: 'bg-[var(--danger-dot)]',
  },
  {
    tone: 'info' as const,
    hue: 'sky',
    text: '有新版本可以安装',
    badge: '新版本',
    dot: 'bg-[var(--info-dot)]',
  },
].map((status) => ({ ...status, names: declaredTokens(new RegExp(`^--${status.tone}-`)) }));
const DIFF_NAMES = declaredTokens(/^--diff-/);
const GIT_LANE_NAMES = declaredTokens(/^--git-lane-/);
const COLOR_NAMES = [...COLOR_GROUPS, SCRIM_GROUP, ...STATUS_TONES]
  .flatMap((group) => group.names)
  .concat(DIFF_NAMES, GIT_LANE_NAMES);

function Swatch({ name, declared }: { name: string; declared: string }) {
  // 用 color 读出解析后的颜色，先在 srgb 里混一次，oklch、oklab 写的令牌也读成 rgb；
  // 令牌本身写的是十六进制时直接显示原值
  const [ref, resolved] = useComputed(readColor);
  return (
    <Tile name={name} value={declared.startsWith('#') ? declared : resolved}>
      <span
        ref={ref}
        className="block h-12 rounded-lg bg-[var(--bg-surface)] shadow-[inset_0_0_0_1px_var(--border-subtle)]"
        style={{
          backgroundImage: `linear-gradient(var(${name}), var(${name}))`,
          color: `color-mix(in srgb, var(${name}) 100%, transparent)`,
        }}
      />
    </Tile>
  );
}

function SwatchGroup({ title, names, values }: { title: string; names: string[]; values: Record<string, string> }) {
  return (
    <div className="flex flex-col gap-4">
      <GroupTitle>{title}</GroupTitle>
      <TokenGrid>
        {names.map((name) => (
          <Swatch key={name} name={name} declared={values[name] ?? ''} />
        ))}
      </TokenGrid>
    </div>
  );
}

function ColorDemo() {
  const values = useRootTokens(COLOR_NAMES);
  return (
    <Section entry={COLOR} source="src/index.css" note="令牌名从 index.css 读出，11 套主题同名；半透明的令牌叠在卡片底色上显示，切换主题后数值重读。">
      {COLOR_GROUPS.map((group) => (
        <SwatchGroup key={group.title} {...group} values={values} />
      ))}
      <GroupTitle>状态</GroupTitle>
      <Note>只表达真实状态，不用来分类或装饰；只给图形上色，成句的文字保持中性（D23）。先不随主题取值（D18）：底、描边、圆点亮暗同值，-fg 亮色取 700、暗色取 300。</Note>
      {STATUS_TONES.map((status) => (
        <div key={status.tone} className="flex flex-col gap-3">
          <Row label={`${status.tone} · ${status.hue}`}>
            <Notice tone={status.tone} live="off">
              {status.text}
            </Notice>
            <Badge tone={status.tone}>{status.badge}</Badge>
            <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${status.dot}`} />
          </Row>
          <TokenGrid>
            {status.names.map((name) => (
              <Swatch key={name} name={name} declared={values[name] ?? ''} />
            ))}
          </TokenGrid>
        </div>
      ))}
      <GroupTitle>差异</GroupTitle>
      <Note>
        增删行只给 UnifiedDiffViewer 用：代码区和 +/- 列取 -bg、-fg，行号区取 -gutter-*，行号区左侧 2px 色条取
        -bar；暗色只换文字色。样本见「代码与差异」。
      </Note>
      <TokenGrid>
        {DIFF_NAMES.map((name) => (
          <Swatch key={name} name={name} declared={values[name] ?? ''} />
        ))}
      </TokenGrid>
      <GroupTitle>提交图泳道</GroupTitle>
      <Note>
        分类色的唯一例外（D38）：标识「同一条历史线」，不表达状态；只用在提交图的泳道、节点、引用徽标和提交说明前的竖条，
        经 ui/git-lane.ts 的 gitLaneColor 和 Badge 的 lane 取。同亮度同彩度只换色相，两套 Everforest 单独取值。
      </Note>
      <TokenGrid>
        {GIT_LANE_NAMES.map((name) => (
          <Swatch key={name} name={name} declared={values[name] ?? ''} />
        ))}
      </TokenGrid>
      <SwatchGroup {...SCRIM_GROUP} values={values} />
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
  { name: '--shadow-card', use: '卡片' },
  { name: '--shadow-card-hover', use: '可点卡片悬停' },
  { name: '--shadow-pop', use: '弹窗、抽屉、菜单、气泡、Toast' },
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
    <Section entry={SHADOW} note="--shadow-pop 自带 1px 描边，弹层不再另写 border。">
      <TokenGrid>
        {SHADOWS.map((shadow) => (
          <Tile key={shadow.name} name={shadow.name} value={values[shadow.name]}>
            <div
              className="flex h-20 flex-col justify-end rounded-xl bg-[var(--bg-surface)] p-2.5 text-12 text-[var(--text-muted)]"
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
const COPY_SIZES = ['sm', 'md'] as const;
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
        <Checkbox aria-label="复选框尺寸" defaultChecked />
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

const MOTION_TOKENS = declaredTokens(/^--ease$/);

/** 方块在轨道两端来回，看 --ease 的起步和收尾；240ms 是抽屉、弹窗那一档。 */
function EaseSample() {
  const [atEnd, setAtEnd] = useState(false);
  return (
    <div className="flex items-center gap-3">
      <Button size="sm" onClick={() => setAtEnd((value) => !value)}>
        播放
      </Button>
      <span className="relative h-6 w-48 rounded-md bg-[var(--bg-elevated)]">
        <span
          aria-hidden="true"
          className={`absolute top-1 left-1 size-4 rounded-sm bg-[var(--accent-fg)] transition-transform duration-[240ms] ease-[var(--ease)] ${atEnd ? 'translate-x-[10.5rem]' : ''}`}
        />
      </span>
    </div>
  );
}

function MotionDemo() {
  const reduced = useReducedMotion();
  const values = useRootTokens(MOTION_TOKENS);
  return (
    <Section entry={MOTION} note="常规交互：颜色和底色变化 150ms，展开、抽屉、弹窗 180–240ms，缓动用 --ease，写 ease-[var(--ease)]。看板编排另有一档（停留 900、滑行 560），取 utils/motion.ts 的 BOARD_MOTION。减弱动态效果由 index.css 的全局规则处理，过渡压到 0.01ms，页面不写 motion-reduce:。">
      <Row label="缓动">
        <EaseSample />
        <Readout>--ease · {values['--ease']}</Readout>
      </Row>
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
const ICON_SIZES = ['size-3', 'size-3.5', 'size-4'];
const ICON_SAMPLES = [AddIcon, SearchIcon, CloseIcon, CopyIcon, CheckIcon, ChevronDownIcon, DeleteIcon, WarningIcon];

function IconRow({ name }: { name: string }) {
  const [ref, value] = useComputed(readFirstChildSize);
  return (
    <Row label={name}>
      <span ref={ref} className="flex items-center gap-3 text-[var(--text-primary)]">
        {ICON_SAMPLES.map((Icon, index) => (
          <Icon key={index} aria-hidden="true" className={name} />
        ))}
      </span>
      <Readout>{value}</Readout>
    </Row>
  );
}

function IconDemo() {
  return (
    <Section
      entry={ICON}
      source="src/components/ui/icons.tsx"
      note="通用图标只从 ui/icons.tsx 取（Hugeicons 免费款，按用途命名），三档尺寸，描边用图标自带的 1.5；按钮里的图标尺寸由按钮统一。状态用 StatusGlyph（见「徽标」），品牌图标见「品牌」。"
    >
      {ICON_SIZES.map((name) => (
        <IconRow key={name} name={name} />
      ))}
    </Section>
  );
}

// ── 焦点与状态表达 ──
const FOCUS_TOKENS = declaredTokens(/^--focus-ring/);

function FocusDemo() {
  const values = useRootTokens(FOCUS_TOKENS);
  return (
    <Section entry={FOCUS} note="用 Tab 键查看：按钮的外框只在键盘操作时出现；文字输入框一获得焦点就显示内嵌外框，鼠标点进去也会。">
      <Row label=".focus-ring">
        <Button>按钮</Button>
        <Button variant="tinted">强调按钮</Button>
        <Faint>按钮和其他点击控件：外扩 2px，间隔 2px</Faint>
      </Row>
      <Row label=".focus-ring-inset">
        <Input size="lg" aria-label="焦点样本" placeholder="输入框" className="w-56" />
        <Faint>文字输入框和列表行：外框压在边框上，只有一层</Faint>
      </Row>
      <Row label="兜底">
        <a href="#focus" className="text-13 text-[var(--accent-fg)] underline underline-offset-2">
          没写焦点样式的链接
        </a>
        <Faint>:where(:focus-visible) 零优先级、放在 base 层，组件自带的焦点样式都能盖过它</Faint>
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
  const [pressed, setPressed] = useState(true);
  return (
    <Section entry={STATE} note="强调、选中、焦点长得不一样：强调是动作，选中是中性底色，焦点是只在键盘操作时出现的外框。">
      <Row label="强调">
        <Button variant="tinted">
          <AddIcon aria-hidden="true" />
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
        <div className="w-56">
          <Field label="任务名称" error="任务名称不能为空">
            <Input size="lg" placeholder="任务名称" />
          </Field>
        </div>
        <Faint>Field 的 error 给控件写 aria-invalid（描边变 danger），并在下面给出一行文字说明</Faint>
      </Row>
      <Row label="选中">
        <ToggleButton pressed={pressed} onClick={() => setPressed((value) => !value)}>
          自动换行
        </ToggleButton>
        <Faint>中性的 --bg-selected 底、主文字色，和上面的强调按钮、焦点外框都不一样；分段与列表行见各自分区</Faint>
      </Row>
    </Section>
  );
}
