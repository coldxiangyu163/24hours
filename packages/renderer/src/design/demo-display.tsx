// 规范页的展示分区：提示与横幅、卡片、列表行与树、徽标、空状态、加载、页头、代码与差异，都是真实组件。
// 悬停、焦点是真实交互；高度、字号、圆角由浏览器按计算样式读出。
import { useState } from 'react';
import {
  AddIcon,
  BranchIcon,
  CloseIcon,
  CopyIcon,
  FileIcon,
  FolderIcon,
  RetryIcon,
  SuccessIcon,
  TagIcon,
  VerifiedIcon,
  WarningIcon,
} from '../components/ui/icons';
import { UnifiedDiffViewer, type UnifiedDiffHunk } from '../components/common/UnifiedDiffViewer';
import { Badge, CountBadge, StatusDot, type BadgeTone, type StatusDotTone } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardSelectedIndicator, cardClass } from '../components/ui/card';
import { EmptyState, type EmptyStateKind } from '../components/ui/empty-state';
import {
  ListRow,
  TreeItem,
  useTreeNavigation,
  type ListRowDensity,
  type TreeNavigationItem,
} from '../components/ui/list-row';
import { Banner, Notice, type NoticeTone } from '../components/ui/notice';
import { DetailRow, DetailRows, DetailSection, ExpandableText, Property, PropertyList, Step, StepList, detailRevealClass } from '../components/ui/detail';
import { PageHeader, SectionLabel } from '../components/ui/page-header';
import { Skeleton, SkeletonGroup } from '../components/ui/skeleton';
import { Spinner, type SpinnerSize } from '../components/ui/spinner';
import { StatusGlyph } from '../components/ui/status-glyph';
import { STATUS_TONES } from '../components/ui/tone';
import { paneStatusGlyph, taskStatusGlyph } from '../utils/format';
import { Faint, GroupTitle, Note, Readout, Row, Section, px, useComputed, type SectionEntry } from './kit';

const NOTICE: SectionEntry = { id: 'notice', title: '行内提示与横幅', doc: '行内提示与横幅', Demo: NoticeDemo };
const CARD: SectionEntry = { id: 'card', title: '卡片', doc: '卡片', Demo: CardDemo };
const LIST_ROW: SectionEntry = { id: 'list-row', title: '列表行与树', doc: '列表行与树', Demo: ListRowDemo };
const BADGE: SectionEntry = { id: 'badge', title: '徽标', doc: '徽标与胶囊', Demo: BadgeDemo };
const EMPTY: SectionEntry = { id: 'empty-state', title: '空状态', doc: '空状态', Demo: EmptyStateDemo };
const SPINNER: SectionEntry = { id: 'spinner', title: '加载', doc: '加载', Demo: SpinnerDemo };
const PAGE_HEADER: SectionEntry = {
  id: 'page-header',
  title: '页头与分组标题',
  doc: '页头与分组标题',
  Demo: PageHeaderDemo,
};
const DIFF: SectionEntry = { id: 'diff', title: '代码与差异', doc: '代码差异与终端', Demo: DiffDemo };
const DETAIL: SectionEntry = { id: 'detail', title: '详情面板', doc: '详情面板', Demo: DetailDemo };

export const displaySections: readonly SectionEntry[] = [NOTICE, CARD, LIST_ROW, BADGE, EMPTY, SPINNER, PAGE_HEADER, DETAIL, DIFF];

// ── 读数 ──
const readRadius = (style: CSSStyleDeclaration) => {
  const radius = parseFloat(style.borderTopLeftRadius);
  return radius > 1000 ? '全圆' : px(String(radius));
};
const readBox = (node: HTMLElement) => {
  const style = getComputedStyle(node);
  return `高 ${px(style.height)} · 字 ${px(style.fontSize)}/${px(style.lineHeight)} · 圆角 ${readRadius(style)}`;
};
const readCard = (node: HTMLElement) => {
  const style = getComputedStyle(node);
  return `圆角 ${px(style.borderTopLeftRadius)} · 内边距 ${px(style.paddingLeft)}`;
};
const readSize = (node: HTMLElement) => {
  const rect = node.getBoundingClientRect();
  return `${px(String(rect.width))}×${px(String(rect.height))}`;
};
const readType = (node: HTMLElement) => {
  const style = getComputedStyle(node);
  return `${px(style.fontSize)}/${px(style.lineHeight)} · ${style.fontWeight}`;
};
/** Spinner 读里面的图标；图标在转，包围盒会跟着变，读计算样式 */
const readIconSize = (node: HTMLElement) => {
  const icon = node.firstElementChild;
  if (!icon) return '';
  const style = getComputedStyle(icon);
  return `${px(style.width)}×${px(style.height)}`;
};

// ── 行内提示与横幅 ──
const NOTICE_TONES: { tone: NoticeTone; text: string }[] = [
  { tone: 'neutral', text: '巡检只读工作区文件，不会改动代码。' },
  { tone: 'info', text: '新版本已下载，重启后生效。' },
  { tone: 'ok', text: '护栏检查全部通过。' },
  { tone: 'warn', text: '这个工作区的仓库配置还没有信任，自定义命令已暂停。' },
  { tone: 'danger', text: '合并失败：工作区有未提交的改动。' },
];

function NoticeRow({ tone, text }: (typeof NOTICE_TONES)[number]) {
  const [ref, value] = useComputed(readBox);
  return (
    <Row label={tone}>
      <Notice ref={ref} tone={tone} className="min-w-0 flex-1">
        {text}
      </Notice>
      <Readout>{value}</Readout>
    </Row>
  );
}

function NoticeDemo() {
  return (
    <Section
      entry={NOTICE}
      source="src/components/ui/notice.tsx"
      note="中性卡片、只给图标着色（D23）；读屏播报按 live：默认 danger 用 role=alert 立即播报，其余用 status，常驻的提示用 off。播报区只有图标和文字，action 在它外面。横幅照 SecurityBanners 的外观，左侧 3px 色条取 -dot 令牌。"
    >
      <GroupTitle>Notice</GroupTitle>
      {NOTICE_TONES.map((item) => (
        <NoticeRow key={item.tone} {...item} />
      ))}
      <Row label="标题与操作">
        <Notice
          tone="warn"
          title="仓库配置未信任"
          action={<Button size="sm">检查配置</Button>}
          className="min-w-0 flex-1"
        >
          校验命令和自定义窗格已暂停，检查 .24hours/workspace.json 后再信任。
        </Notice>
        <Faint>读屏只播报标题和说明，不读「检查配置」</Faint>
      </Row>
      <Row label='live="off"'>
        <Notice tone="danger" live="off" title="最近一次运行失败" className="min-w-0 flex-1">
          git fetch 退出码 128，下一轮巡检会重试。
        </Notice>
        <Faint>页面一打开就在的提示，不播报</Faint>
      </Row>
      <GroupTitle>Banner</GroupTitle>
      <div className="flex min-w-0 flex-col">
        <Banner tone="danger" title="daemon 正在监听非本机地址 0.0.0.0">
          局域网内的设备都能访问这个工作台。设置 TWENTYFOUR_AUTH_TOKEN，或改回 127.0.0.1。
        </Banner>
        <Banner
          tone="warn"
          title="仓库配置未信任"
          action={
            <Button variant="tinted" size="sm">
              <VerifiedIcon aria-hidden="true" />
              信任并应用
            </Button>
          }
        >
          校验命令、自定义窗格和巡检已暂停，确认来源可信后再应用。
        </Banner>
        <Banner tone="info" title="新版本 0.1.2 已下载" action={<Button size="sm">重启</Button>} />
        <Banner tone="neutral">这个工作区没有配置巡检。</Banner>
      </div>
    </Section>
  );
}

// ── 卡片 ──
function CardSample({ label, ...props }: { label: string } & Parameters<typeof Card>[0]) {
  const [ref, value] = useComputed(readCard);
  return (
    <Row label={label}>
      <Card ref={ref} className="w-64" {...props}>
        <p className="text-13 font-medium text-[var(--text-primary)]">修复终端缩放</p>
        <p className="mt-1 text-12 text-[var(--text-secondary)]">Dev · 3 分钟前更新</p>
      </Card>
      <Readout>{value}</Readout>
    </Row>
  );
}

const ISOLATION = [
  { id: 'worktree', title: '独立工作树', text: '每个任务一个 Git worktree' },
  { id: 'branch', title: '当前分支', text: '直接在工作区里修改' },
];

/** 选中的卡：整张卡是 button，选中语义用 aria-pressed，对勾用 CardSelectedIndicator。 */
function CardSelectSample() {
  const [picked, setPicked] = useState('worktree');
  return (
    <Row label="选中">
      {ISOLATION.map(({ id, title, text }) => {
        const selected = picked === id;
        return (
          <button
            key={id}
            type="button"
            aria-pressed={selected}
            onClick={() => setPicked(id)}
            className={cardClass({ density: 'compact', interactive: true, selected }, 'w-48')}
          >
            <p className="pr-6 text-13 font-medium text-[var(--text-primary)]">{title}</p>
            <p className="mt-1 text-12 text-[var(--text-secondary)]">{text}</p>
            {selected && <CardSelectedIndicator />}
          </button>
        );
      })}
      <Card selected selectedIndicator density="compact" className="w-48">
        <p className="pr-6 text-13 font-medium text-[var(--text-primary)]">Card selected</p>
        <p className="mt-1 text-12 text-[var(--text-secondary)]">不可点，只展示外观</p>
      </Card>
      <Faint>1px --border-strong 环加 --bg-selected 底，对勾可选；选中语义由 button 的 aria-pressed 给</Faint>
    </Row>
  );
}

const WORKTREES = [
  { name: 'ui/design-system', state: '2 个改动' },
  { name: 'ui/settings-foundation', state: '已合并' },
  { name: 'fix/pane-resize', state: '等待评审' },
];

function CardListSample() {
  const [ref, value] = useComputed(readCard);
  return (
    <Row label='padding="none" divided'>
      <Card ref={ref} padding="none" divided className="w-72">
        {WORKTREES.map(({ name, state }) => (
          <div key={name} className="flex items-center gap-2 px-4 py-2.5 text-13 text-[var(--text-primary)]">
            <BranchIcon className="size-3.5 text-[var(--text-muted)]" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{name}</span>
            <Badge>{state}</Badge>
          </div>
        ))}
      </Card>
      <Faint>行列表卡片：行自己负责内边距，divided 在行与行之间画 0.5px 内阴影线，内容按卡片圆角裁切</Faint>
      <Readout>{value}</Readout>
    </Row>
  );
}

function CardDemo() {
  return (
    <Section
      entry={CARD}
      source="src/components/ui/card.tsx"
      note="圆角 12（D6）；外框是 0.5px 发丝环加 --shadow-card（D5）。可点的卡悬停环加深、换阴影，不上移（D24）。整张卡可点时用 button 加 cardClass()。选中是中性的 1px 环加底色（D7），不用强调色。"
    >
      <CardSample label="默认" />
      <CardSample label="compact" density="compact" />
      <CardListSample />
      <Row label="可点">
        <button type="button" className={cardClass({ interactive: true }, 'w-64')}>
          <p className="text-13 font-medium text-[var(--text-primary)]">修复终端缩放</p>
          <p className="mt-1 text-12 text-[var(--text-secondary)]">悬停看描边与阴影，Tab 看焦点</p>
        </button>
      </Row>
      <Row label="状态条">
        {STATUS_TONES.map((tone) => (
          <Card key={tone} tone={tone} density="compact" className="w-36">
            <p className="text-13 font-medium text-[var(--text-primary)]">{tone}</p>
            <p className="mt-1 text-12 text-[var(--text-secondary)]">顶部 2px 取 -dot</p>
          </Card>
        ))}
      </Row>
      <Row label="在等你">
        <Card attention density="compact" className="w-56">
          <p className="text-13 font-medium text-[var(--text-primary)]">巡检规则支持按月执行</p>
          <p className="mt-1 text-12 text-[var(--text-secondary)]">顶部 1.5px 强调色光带，两端淡出：这张卡在等你（D41）</p>
        </Card>
        <Faint>只给看板任务卡：巡检发现待分拣、窗格在等输入或被阻塞；轻重看卡上的状态图形</Faint>
      </Row>
      <CardSelectSample />
    </Section>
  );
}

// ── 列表行与树 ──
function ListRowSample({ density, label }: { density: ListRowDensity; label: string }) {
  const [selected, setSelected] = useState(1);
  const [ref, value] = useComputed(readBox);
  return (
    <Row label={label}>
      <div className="flex w-64 flex-col gap-px">
        {['24hours', 'ulegal-workbench', 'dotfiles'].map((name, index) => (
          <ListRow
            key={name}
            ref={index === 0 ? ref : undefined}
            density={density}
            selected={selected === index}
            onClick={() => setSelected(index)}
          >
            <FolderIcon className="size-3.5 text-[var(--text-muted)]" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{name}</span>
            {index === 0 && <CountBadge count={3} />}
          </ListRow>
        ))}
        <ListRow density={density} disabled>
          <FolderIcon className="size-3.5 text-[var(--text-muted)]" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">已归档（禁用）</span>
        </ListRow>
      </div>
      <Readout>{value}</Readout>
    </Row>
  );
}

interface TreeNode {
  name: string;
  children?: TreeNode[];
}

const TREE: TreeNode[] = [
  {
    name: 'src',
    children: [
      { name: 'components', children: [{ name: 'card.tsx' }, { name: 'list-row.tsx' }] },
      { name: 'index.css' },
    ],
  },
  { name: 'package.json' },
];

function TreeDemo() {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set(['src', 'src/components']));
  const [selected, setSelected] = useState('src/components/list-row.tsx');
  const rows: { node: TreeNode; item: TreeNavigationItem }[] = [];
  const walk = (nodes: TreeNode[], level: number, parent: string) => {
    for (const node of nodes) {
      const id = parent ? `${parent}/${node.name}` : node.name;
      rows.push({ node, item: { id, level, expanded: node.children ? open.has(id) : undefined } });
      if (node.children && open.has(id)) walk(node.children, level + 1, id);
    }
  };
  walk(TREE, 1, '');
  const setExpanded = (id: string, expanded: boolean) =>
    setOpen((current) => {
      const next = new Set(current);
      if (expanded) next.add(id);
      else next.delete(id);
      return next;
    });
  const { treeProps, getItemProps } = useTreeNavigation({
    items: rows.map(({ item }) => item),
    onExpandedChange: setExpanded,
    selectedId: selected,
  });
  return (
    <div {...treeProps} aria-label="文件" className="flex w-64 flex-col gap-px">
      {rows.map(({ node, item: { id, level, expanded } }) => (
        <TreeItem
          key={id}
          {...getItemProps(id)}
          level={level}
          density="compact"
          expanded={expanded}
          selected={selected === id}
          onClick={() => (expanded === undefined ? setSelected(id) : setExpanded(id, !expanded))}
        >
          {node.children ? (
            <FolderIcon className="size-3.5 text-[var(--text-muted)]" aria-hidden="true" />
          ) : (
            <FileIcon className="size-3.5 text-[var(--text-muted)]" aria-hidden="true" />
          )}
          <span className="min-w-0 truncate">{node.name}</span>
        </TreeItem>
      ))}
    </div>
  );
}

const WORKSPACES = [
  { name: '24hours', path: '~/Work/ai/github/24hours' },
  { name: 'ulegal-workbench', path: '~/Work/ulegal/workbench' },
];

function MultilineSample() {
  const [selected, setSelected] = useState(0);
  const [ref, value] = useComputed(readBox);
  return (
    <Row label="multiline">
      <div className="flex w-64 flex-col gap-px">
        {WORKSPACES.map(({ name, path }, index) => (
          <ListRow
            key={name}
            ref={index === 0 ? ref : undefined}
            multiline
            selected={selected === index}
            onClick={() => setSelected(index)}
          >
            <FolderIcon className="size-3.5 text-[var(--text-muted)]" aria-hidden="true" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{name}</span>
              <span className="truncate text-12 font-normal text-[var(--text-muted)]">{path}</span>
            </span>
          </ListRow>
        ))}
      </div>
      <Faint>两行内容时高度随内容，最小仍是档位高度</Faint>
      <Readout>{value}</Readout>
    </Row>
  );
}

function ListRowDemo() {
  return (
    <Section
      entry={LIST_ROW}
      source="src/components/ui/list-row.tsx"
      note="悬停 --bg-hover；选中是中性的 --bg-selected 底、主文字色、字重 500（D7）；焦点 .focus-ring-inset。点击切换选中，Tab 看焦点。"
    >
      <ListRowSample density="default" label="default · 36" />
      <ListRowSample density="compact" label="compact · 28" />
      <MultilineSample />
      <Row label="TreeItem">
        <TreeDemo />
        <Faint>
          每层缩进 12（treeIndent）。键盘用 useTreeNavigation：Tab 进来落到选中项，↑↓ 移动，→ 展开或进入子节点，←
          收起或回到父节点，Home、End 到两端
        </Faint>
      </Row>
    </Section>
  );
}

// ── 徽标 ──
const BADGE_TONES: { tone: BadgeTone; text: string }[] = [
  { tone: 'neutral', text: '草稿' },
  { tone: 'accent', text: '新' },
  { tone: 'ok', text: '已合并' },
  { tone: 'warn', text: '等待输入' },
  { tone: 'danger', text: '失败' },
  { tone: 'info', text: '评审中' },
];
const DOT_TONES: { tone: StatusDotTone; text: string }[] = [
  { tone: 'ok', text: '工作中' },
  { tone: 'neutral', text: '空闲' },
  { tone: 'warn', text: '等待输入' },
  { tone: 'danger', text: '已阻塞' },
  { tone: 'info', text: '评审中' },
];

// 任务状态、窗格状态的状态图形：形状和色调取 utils/format.ts 的映射
const TASK_GLYPHS = [
  { status: 'inbox', text: '待分配' },
  { status: 'active', text: '进行中' },
  { status: 'review', text: '评审中' },
  { status: 'ready', text: '待合并' },
  { status: 'done', text: '已完成' },
] as const;
const PANE_GLYPHS = [
  { status: 'working', text: '工作中' },
  { status: 'waiting_input', text: '等待输入' },
  { status: 'blocked', text: '已阻塞' },
  { status: 'idle', text: '空闲' },
  { status: 'done', text: '已完成' },
  { status: 'exited', text: '已退出' },
] as const;
const FILTERS = ['优先级：紧急', '状态：进行中', 'Dev'];

/** 可点的徽标：筛选条件点一下移除。 */
function BadgeButtonSample() {
  const [filters, setFilters] = useState(FILTERS);
  return (
    <Row label='as="button"'>
      {filters.map((filter) => (
        <Badge
          key={filter}
          as="button"
          aria-label={`移除筛选「${filter}」`}
          onClick={() => setFilters((current) => current.filter((item) => item !== filter))}
        >
          {filter}
          <CloseIcon aria-hidden="true" />
        </Badge>
      ))}
      <Badge as="button" tone="danger">
        3 个巡检失败
      </Badge>
      {filters.length < FILTERS.length && (
        <Button size="sm" onClick={() => setFilters(FILTERS)}>
          恢复
        </Button>
      )}
      <Faint>悬停加深一档底色，Tab 看焦点；点筛选条件移除</Faint>
    </Row>
  );
}

// 提交图引用徽标的样本：依次落在 0 … 5 号泳道
const GIT_LANE_REFS = ['main', 'feat/git-workbench', 'ui/board-motion', 'v0.1.1', 'fix/pty-leak', 'origin/main'];

function BadgeDemo() {
  const [badgeRef, badgeValue] = useComputed(readBox);
  const [countRef, countValue] = useComputed(readBox);
  const [dotRef, dotValue] = useComputed(readSize);
  return (
    <Section
      entry={BADGE}
      source="src/components/ui/badge.tsx"
      note="状态色只表达真实状态；优先级、角色这类类别用 neutral（D19）。任务、窗格状态用 StatusGlyph，形状和色调从 utils/format.ts 的 taskStatusGlyph、paneStatusGlyph 取，只有工作中会转。StatusDot 留给连接中这类别的状态。旁边要有文字，单独出现时给 label。"
    >
      <Row label="Badge">
        {BADGE_TONES.map(({ tone, text }, index) => (
          <Badge key={tone} ref={index === 0 ? badgeRef : undefined} tone={tone}>
            {text}
          </Badge>
        ))}
        <Readout>{badgeValue}</Readout>
      </Row>
      <BadgeButtonSample />
      <Row label="Badge lane">
        {GIT_LANE_REFS.map((ref, lane) => (
          <Badge key={ref} lane={lane} className="font-mono-code">
            {ref}
          </Badge>
        ))}
        <Faint>只给提交图的引用徽标（分支、标签）：跟随所在泳道的颜色，不表达状态（D38）；泳道多于 6 条时循环取色</Faint>
      </Row>
      <Row label="CountBadge">
        <CountBadge ref={countRef} count={3} />
        <CountBadge count={42} tone="accent" />
        <CountBadge count={120} max={99} tone="danger" />
        <Faint>超过 max 显示「99+」</Faint>
        <Readout>{countValue}</Readout>
      </Row>
      <Row label="StatusDot">
        {DOT_TONES.map(({ tone, text }, index) => (
          <span key={tone} className="flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
            <StatusDot ref={index === 0 ? dotRef : undefined} tone={tone} />
            {text}
          </span>
        ))}
        <Readout>{dotValue}</Readout>
      </Row>
      <Row label="pulse">
        <span className="flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
          <StatusDot tone="warn" pulse />
          连接中
        </span>
        <Faint>只给连接中这类还在进行、又不是任务或窗格的状态；减弱动态效果时由全局规则停下</Faint>
      </Row>
      <Row label="StatusGlyph 任务">
        {TASK_GLYPHS.map(({ status, text }) => (
          <span key={status} className="flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
            <StatusGlyph {...taskStatusGlyph(status)} size="sm" />
            {text}
          </span>
        ))}
        <Faint>看板列头用同一形状、中性色</Faint>
      </Row>
      <Row label="StatusGlyph 窗格">
        {PANE_GLYPHS.map(({ status, text }) => (
          <span key={status} className="flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
            <StatusGlyph {...paneStatusGlyph(status)} size="sm" />
            {text}
          </span>
        ))}
        <Faint>动就表示在跑：只有工作中会转</Faint>
      </Row>
      <Row label="StatusGlyph 尺寸">
        {(['md', 'sm', 'xs'] as const).map((size) => (
          <span key={size} className="flex items-center gap-1.5 text-13 text-[var(--text-secondary)]">
            <StatusGlyph {...paneStatusGlyph('working')} size={size} />
            {size}
          </span>
        ))}
        <Faint>md 13 看板列头、卡片眉行；sm 11 列表行、页签、菜单、徽标，圆环与 13 号字的大写字母等高；xs 9 头像角标</Faint>
      </Row>
    </Section>
  );
}

// ── 空状态 ──
const EMPTY_KINDS: { kind: EmptyStateKind; title: string; description: string; action: string }[] = [
  { kind: 'empty', title: '还没有任务', description: '新建一个任务，交给 Advisor 拆分和指派。', action: '新建任务' },
  { kind: 'no-results', title: '没有匹配的文件', description: '换个关键词，或清除筛选再看全部文件。', action: '清除筛选' },
  { kind: 'error', title: '加载提交记录失败', description: 'git log 退出码 128：不是 Git 仓库。', action: '重试' },
];

function EmptyStateDemo() {
  return (
    <Section
      entry={EMPTY}
      source="src/components/ui/empty-state.tsx"
      note="无框，上下 32；按原因分三类：空集合给创建入口，无结果给清除筛选，失败给重试和原因。卡片只是展示用的容器。"
    >
      <div className="grid grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-3">
        {EMPTY_KINDS.map(({ kind, title, description, action }) => (
          <Card key={kind} density="compact">
            <EmptyState
              kind={kind}
              title={title}
              description={description}
              action={
                <Button>
                  {kind === 'empty' ? <AddIcon aria-hidden="true" /> : kind === 'error' ? <RetryIcon aria-hidden="true" /> : null}
                  {action}
                </Button>
              }
            />
          </Card>
        ))}
      </div>
    </Section>
  );
}

// ── 加载 ──
const SPINNER_SIZES: SpinnerSize[] = [12, 14, 16];

function SpinnerSample({ size }: { size: SpinnerSize }) {
  const [ref, value] = useComputed(readIconSize);
  return (
    <span className="flex items-center gap-2">
      <Spinner ref={ref} size={size} />
      <Readout>
        {size} · {value}
      </Readout>
    </span>
  );
}

function SpinnerDemo() {
  return (
    <Section
      entry={SPINNER}
      source="src/components/ui/spinner.tsx"
      note="role=status，读屏文字默认「正在加载…」（common.loading），可按对象换成「正在加载提交记录…」。旁边已有可见文字时用 decorative，只留图标。减弱动态效果时由全局规则停下。"
    >
      <Row label="尺寸">
        {SPINNER_SIZES.map((size) => (
          <SpinnerSample key={size} size={size} />
        ))}
      </Row>
      <Row label="decorative">
        <span role="status" className="flex items-center gap-2 text-12 text-[var(--text-muted)]">
          <Spinner size={12} decorative />
          正在加载提交记录…
        </span>
        <Faint>图标对读屏隐藏，读屏读旁边的文字，不读两遍</Faint>
      </Row>
      <Row label="Skeleton">
        <SkeletonGroup className="flex w-64 flex-col gap-2">
          <span className="flex h-5 items-center gap-1.5">
            <Skeleton width="0.8125rem" height="0.8125rem" radius={9999} />
            <Skeleton width={24} height={8} />
            <Skeleton width={40} height={8} className="ml-auto" />
          </span>
          <span className="flex h-5 items-center">
            <Skeleton width="80%" height={10} />
          </span>
          <Skeleton width={96} height={24} radius={6} />
        </SkeletonGroup>
        <Faint>演示延迟和扫光：整组 150ms 后才淡入，同步扫光 1.6s。页面里的骨架照真实内容的版式画（看板的 TaskCardSkeleton）</Faint>
      </Row>
    </Section>
  );
}

// ── 页头与分组标题 ──
function PageHeaderDemo() {
  const [titleRef, titleValue] = useComputed(readType);
  const [labelRef, labelValue] = useComputed(readType);
  return (
    <Section
      entry={PAGE_HEADER}
      source="src/components/ui/page-header.tsx"
      note="标题 h1 16/24 字重 600；副标题 12/16 次要色，间距 4；操作在右侧，用 lg 按钮。分组标题 12/16 字重 500，不用全大写。"
    >
      <Row label="PageHeader">
        <Card className="min-w-0 flex-1">
          <PageHeader
            title={<span ref={titleRef}>任务看板</span>}
            subtitle="3 个任务待合并 · 1 个等待评审"
            actions={
              <>
                <Button size="lg">归档</Button>
                <Button variant="tinted" size="lg">
                  <AddIcon aria-hidden="true" />
                  新建任务
                </Button>
              </>
            }
          />
        </Card>
        <Readout>标题 {titleValue}</Readout>
      </Row>
      <Row label="SectionLabel">
        <div className="flex w-64 flex-col gap-1">
          <SectionLabel as="p" ref={labelRef} className="px-2">
            工作区
          </SectionLabel>
          <ListRow density="compact">24hours</ListRow>
          <ListRow density="compact">ulegal-workbench</ListRow>
        </div>
        <Readout>{labelValue}</Readout>
      </Row>
      <Note>规范页本身已有 h1、h2，这里的样本只看外观；页面里 PageHeader 是唯一的 h1，SectionLabel 默认 h2。</Note>
    </Section>
  );
}

// ── 代码与差异 ──
const HUNKS: UnifiedDiffHunk[] = [
  {
    header: '@@ -12,6 +12,7 @@ export function formatDuration(ms: number) {',
    lines: [
      { kind: 'context', content: '  const seconds = Math.round(ms / 1000);', oldLineNumber: 12, newLineNumber: 12 },
      { kind: 'del', content: "  if (seconds < 60) return seconds + 's';", oldLineNumber: 13 },
      { kind: 'add', content: '  if (seconds < 60) return `${seconds} 秒`;', newLineNumber: 13 },
      { kind: 'add', content: '  // 一分钟以上按分钟显示', newLineNumber: 14 },
      { kind: 'context', content: '  const minutes = Math.floor(seconds / 60);', oldLineNumber: 14, newLineNumber: 15 },
      { kind: 'context', content: '  return `${minutes} 分钟`;', oldLineNumber: 15, newLineNumber: 16 },
      { kind: 'context', content: '}', oldLineNumber: 16, newLineNumber: 17 },
      { kind: 'meta', content: 'No newline at end of file' },
    ],
  },
];

function DiffDemo() {
  return (
    <Section
      entry={DIFF}
      source="src/components/common/UnifiedDiffViewer.tsx"
      note="增删行取 --diff-* 令牌（色块见「颜色」）；代码区背景是 --bg-surface（D26 想改成 --bg-app，未实现）。自动换行和展开折叠是真实交互，文案来自 i18n。"
    >
      <Row label="工具栏">
        <div className="min-w-0 flex-1">
          <UnifiedDiffViewer
            hunks={HUNKS}
            fileKey="design-wide"
            testId="design-diff-wide"
            showToolbar
            collapsible
            truncated
            truncatedMessage="差异太长，只显示前 200 行"
          />
        </div>
      </Row>
      <Row label="窄容器">
        <div className="w-72 min-w-0">
          <UnifiedDiffViewer hunks={HUNKS} fileKey="design-narrow" testId="design-diff-narrow" />
        </div>
        <Faint>不到 22rem 时只留一列行号</Faint>
      </Row>
    </Section>
  );
}

// ── 详情面板 ──
const LONG_MESSAGE =
  '--json 下错误也要输出 JSON，不能混进人读的文字；另外 SKILL.md 里缺字段说明。list 和 show 的字段名要一致，时间统一用 ISO 8601，空值输出 null 而不是省略字段，退出码也要在文档里写清楚。';

function DetailDemo() {
  return (
    <Section
      entry={DETAIL}
      source="src/components/ui/detail.tsx"
      note="任务详情抽屉三个页签共用：节（小标题加内容，节间 24，不画分隔线、不套框）、属性表（76 / 1fr）、列表行（图标、文字、右侧附加信息）、步骤列表（动态记录）。复制这类附属操作悬停或键盘聚焦这一行时出现，触屏常显。"
    >
      <Row label="属性表">
        <div className="w-96 max-w-full">
          <PropertyList>
            <Property label="分支" icon={<BranchIcon />}>
              <code className="font-mono-code min-w-0 truncate text-12">24h/cli-json-a1b2</code>
              <Button size="sm" iconOnly aria-label="复制分支名" className={detailRevealClass}>
                <CopyIcon />
              </Button>
            </Property>
            <Property label="标签" icon={<TagIcon />}>
              <Badge>#cli</Badge>
              <Badge>#skill</Badge>
            </Property>
          </PropertyList>
        </div>
      </Row>
      <Row label="节与列表行">
        <div className="w-96 max-w-full">
          <DetailSection title="评审记录" count={2} actions={<span>2 分钟前</span>}>
            <DetailRows>
              <DetailRow
                icon={<SuccessIcon aria-hidden="true" className="text-[var(--ok-fg)]" />}
                title="R1 · Review 通过"
                meta={<code className="font-mono-code text-11">@7ca81a7</code>}
              >
                接口与文档一致，测试覆盖了两种输出。
              </DetailRow>
              <DetailRow
                icon={<WarningIcon aria-hidden="true" className="text-[var(--warn-fg)]" />}
                title="当前提交尚未获得对应的评审通过记录。"
                description="只提醒，不挡合并"
              />
            </DetailRows>
          </DetailSection>
        </div>
      </Row>
      <Row label="步骤列表">
        <div className="w-96 max-w-full">
          <StepList>
            <Step latest title="评审需修改 R0" time="2 分钟前" meta={<span>Review → Dev</span>}>
              <ExpandableText text={LONG_MESSAGE} />
            </Step>
            <Step title="交给 Dev" time="42 分钟前" meta={<span>Advisor → Dev</span>} />
            <Step title="创建任务" time="1 小时前" meta={<span>你</span>} />
          </StepList>
        </div>
        <Faint>最新一条的圆点用主文字色；消息默认 3 行，放不下时给「展开全文」</Faint>
      </Row>
    </Section>
  );
}
