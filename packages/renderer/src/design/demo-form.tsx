// 规范页的表单分区：样本都是 src/components/ui/ 的正式组件，状态是真实交互；读数由浏览器按计算样式读出，切主题、字号后重读。
import { useState, type ReactNode } from 'react';
import {
  AddIcon,
  BoldIcon,
  BranchIcon,
  CloseIcon,
  ColumnsIcon,
  CompareIcon,
  DeleteIcon,
  FolderIcon,
  type IconComponent,
  ItalicIcon,
  LinkIcon,
  ListIcon,
  PriorityIcon,
  RowsIcon,
  SearchIcon,
  TagIcon,
  WrapTextIcon,
} from '../components/ui/icons';
import { CopyButton } from '../components/common/CopyButton';
import { Button, type ButtonSize, type ButtonVariant } from '../components/ui/button';
import { Checkbox, Radio, RadioGroup } from '../components/ui/checkbox';
import { Disclosure } from '../components/ui/disclosure';
import { Field } from '../components/ui/field';
import { Input, SearchInput, Textarea, type InputSize } from '../components/ui/input';
import { HighlightMatch } from '../components/ui/highlight-match';
import { Kbd } from '../components/ui/kbd';
import { ListRow } from '../components/ui/list-row';
import { Select, type SelectOption } from '../components/ui/listbox';
import { SegmentedControl, type SegmentedControlSize, type SegmentedOption } from '../components/ui/segmented-control';
import { NumberInput, Stepper } from '../components/ui/stepper';
import { Switch } from '../components/ui/switch';
import { ToggleButton } from '../components/ui/toggle-button';
import { Faint, Note, Readout, Row, Section, px, useComputed, type SectionEntry } from './kit';

const BUTTON: SectionEntry = { id: 'button', title: '按钮', doc: '按钮', Demo: ButtonDemo };
const COPY_BUTTON: SectionEntry = { id: 'copy-button', title: '复制按钮', doc: '按钮', Demo: CopyButtonDemo };
const KBD: SectionEntry = { id: 'kbd', title: '键帽', doc: '键帽', Demo: KbdDemo };
const SEGMENTED: SectionEntry = {
  id: 'segmented',
  title: '分段切换与页签',
  doc: '分段切换与页签',
  Demo: SegmentedDemo,
};
const TOGGLE_BUTTON: SectionEntry = { id: 'toggle-button', title: '开关按钮', doc: '开关按钮', Demo: ToggleButtonDemo };
const INPUT: SectionEntry = {
  id: 'input',
  title: '输入与搜索',
  doc: ['文本输入', '搜索框'],
  Demo: InputDemo,
};
const MATCH: SectionEntry = { id: 'match', title: '查找命中', doc: '查找命中', Demo: MatchDemo };
const LISTBOX: SectionEntry = { id: 'listbox', title: '下拉选择', doc: '下拉选择', Demo: ListboxDemo };
const FIELD: SectionEntry = { id: 'field', title: '字段', doc: '字段', Demo: FieldDemo };
const DISCLOSURE: SectionEntry = { id: 'disclosure', title: '折叠行', doc: '折叠行', Demo: DisclosureDemo };
const STEPPER: SectionEntry = { id: 'stepper', title: '步进器与数值', doc: '步进器与数值', Demo: StepperDemo };
const SWITCH: SectionEntry = { id: 'switch', title: '开关', doc: '开关复选与单选', Demo: SwitchDemo };
const CHOICE: SectionEntry = { id: 'choice', title: '复选框与单选', doc: '开关复选与单选', Demo: ChoiceDemo };

export const formSections: readonly SectionEntry[] = [
  BUTTON,
  COPY_BUTTON,
  KBD,
  SEGMENTED,
  TOGGLE_BUTTON,
  INPUT,
  MATCH,
  LISTBOX,
  FIELD,
  DISCLOSURE,
  STEPPER,
  SWITCH,
  CHOICE,
];

// ── 读数：读样本里第一个匹配的元素；函数放在模块级，引用稳定，切主题、字号时才重读 ──
const style = (root: HTMLElement, selector: string) => {
  const node = root.matches(selector) ? root : root.querySelector<HTMLElement>(selector);
  return node ? getComputedStyle(node) : null;
};
const font = (s: CSSStyleDeclaration) => `${px(s.fontSize)}/${px(s.lineHeight)}`;

const readTextControl = (root: HTMLElement) => {
  const s = style(root, 'input, textarea, button');
  return s ? `高 ${px(s.height)} · 圆角 ${px(s.borderTopLeftRadius)} · 左内边距 ${px(s.paddingLeft)} · ${font(s)}` : '';
};
const readTray = (root: HTMLElement) => {
  const track = style(root, '[role="radiogroup"], [role="tablist"]');
  const item = style(root, '[role="radio"], [role="tab"]');
  return track && item ? `托盘 ${px(track.height)} · 选项 ${px(item.height)} · ${font(item)}` : '';
};
const readKbd = (root: HTMLElement) => {
  const s = style(root, 'kbd');
  return s
    ? `高 ${px(s.height)} · 左右 ${px(s.paddingLeft)} · 圆角 ${px(s.borderTopLeftRadius)} · ${font(s)} · 底色 ${s.backgroundColor}`
    : '';
};
const readButtonBox = (root: HTMLElement) => {
  const s = style(root, 'button');
  return s ? `${px(s.width)}×${px(s.height)} · ${font(s)}` : '';
};
const readLabel = (root: HTMLElement) => {
  const label = style(root, 'label');
  const message = style(root, 'p');
  if (!label) return '';
  return `标签 ${font(label)} · ${label.fontWeight}${message ? ` · 说明 ${font(message)}` : ''}`;
};
const readStepper = (root: HTMLElement) => {
  const group = style(root, '[role="group"]');
  const step = style(root, 'button');
  const value = style(root, 'output');
  return group && step && value
    ? `高 ${px(group.height)} · 按钮 ${px(step.width)} · 数值最小宽 ${px(value.minWidth)} · ${font(value)}`
    : '';
};
const readSwitch = (root: HTMLElement) => {
  const s = style(root, '[role="switch"]');
  return s ? `${px(s.height)}×${px(s.width)} · 底色 ${s.backgroundColor}` : '';
};
const readDisclosure = (root: HTMLElement) => {
  const toggle = root.querySelector<HTMLElement>('[aria-expanded]');
  const body = root.querySelector<HTMLElement>('[data-sample-body]');
  if (!toggle || !body) return '';
  const label = toggle.querySelector('span > span');
  const content = body.getBoundingClientRect().left + parseFloat(getComputedStyle(body).paddingLeft);
  const text = label ? label.getBoundingClientRect().left - content : 0;
  return `文字距内容边线 ${px(String(text))} · 悬停底色外扩 ${px(String(content - toggle.getBoundingClientRect().left))} · ${font(getComputedStyle(toggle.firstElementChild ?? toggle))}`;
};
const readChoice = (root: HTMLElement) => {
  const s = style(root, 'input');
  const label = style(root, 'label');
  return s ? `${px(s.width)}×${px(s.height)} · 间距 ${label ? px(label.columnGap) : '-'} · accent-color ${s.accentColor}` : '';
};

/** 样本加读数：read 收到的是包住样本的元素。 */
function Measured({ read, children }: { read: (root: HTMLElement) => string; children: ReactNode }) {
  const [ref, value] = useComputed(read);
  return (
    <div className="flex flex-col items-start gap-1">
      <div ref={ref} className="flex flex-wrap items-center gap-3">
        {children}
      </div>
      <Readout>{value}</Readout>
    </div>
  );
}

// ── 按钮 ──
const VARIANTS: { id: ButtonVariant; use: string; label: string; Icon: IconComponent; iconLabel: string; IconOnly: IconComponent }[] = [
  { id: 'secondary', use: '中性操作：取消、工具栏和图标按钮、关闭键', label: '新建任务', Icon: AddIcon, iconLabel: '关闭', IconOnly: CloseIcon },
  { id: 'tinted', use: '强调操作：页面或弹窗唯一的主操作', label: '新建任务', Icon: AddIcon, iconLabel: '搜索', IconOnly: SearchIcon },
  { id: 'danger', use: '删除、停止', label: '删除', Icon: DeleteIcon, iconLabel: '删除', IconOnly: DeleteIcon },
];
const SIZES: ButtonSize[] = ['sm', 'md', 'lg'];

function ButtonDemo() {
  return (
    <Section
      entry={BUTTON}
      source="src/components/ui/button.tsx"
      note="每行依次是 sm、md、lg、仅图标（md）和禁用；className 只用来摆放，不覆盖尺寸和颜色。"
    >
      {VARIANTS.map(({ id, use, label, Icon, iconLabel, IconOnly }) => (
        <Row key={id} label={id}>
          {SIZES.map((size) => (
            <Button key={size} variant={id} size={size}>
              <Icon aria-hidden="true" />
              {label}
            </Button>
          ))}
          <Button variant={id} iconOnly aria-label={iconLabel}>
            <IconOnly aria-hidden="true" />
          </Button>
          <Button variant={id} disabled>
            不可用
          </Button>
          <Faint>{use}</Faint>
        </Row>
      ))}
      <Row label="弹窗底部">
        <Button size="lg">取消</Button>
        <Button size="lg">仅入队</Button>
        <Button variant="tinted" size="lg">
          创建并交给 Advisor
        </Button>
        <Faint>lg，取消在前，只有一个强调操作</Faint>
      </Row>
    </Section>
  );
}

// ── 复制按钮 ──
const COPY_VARIANTS = ['secondary', 'tinted'] as const;

function CopyButtonDemo() {
  return (
    <Section
      entry={COPY_BUTTON}
      source="src/components/common/CopyButton.tsx"
      note="内部就是 Button，只接受摆放类；每行依次是 sm、md、仅图标和禁用。点击会真的写入剪贴板，成功打对勾，失败换成 danger；文案来自 i18n。"
    >
      {COPY_VARIANTS.map((variant) => (
        <Row key={variant} label={variant}>
          <CopyButton text="git switch ui/design-system" variant={variant} size="sm" />
          <CopyButton text="git switch ui/design-system" variant={variant} size="md" />
          <CopyButton text="416aa81" variant={variant} iconOnly />
          <CopyButton text="" variant={variant} disabled />
        </Row>
      ))}
    </Section>
  );
}

// ── 键帽 ──
function KbdDemo() {
  return (
    <Section
      entry={KBD}
      source="src/components/ui/kbd.tsx"
      note="快捷键文字由调用方传入已经格式化好的写法（macOS ⌘K，其他平台 Ctrl+K），组件不拼写按键。只是重复旁边已经读出的信息时加 aria-hidden。"
    >
      <Row label="单键与组合">
        <Measured read={readKbd}>
          <Kbd>K</Kbd>
        </Measured>
        <Kbd>⌘K</Kbd>
        <Kbd>Ctrl+K</Kbd>
        <Kbd>⇧⌘P</Kbd>
        <Kbd>Esc</Kbd>
        <Kbd>Enter</Kbd>
      </Row>
      <Row label="在按钮旁">
        <Button>
          <SearchIcon aria-hidden="true" />
          搜索
        </Button>
        <Kbd aria-hidden="true">⌘K</Kbd>
        <Faint>菜单项的快捷键见浮层分区的菜单，搜索框里的按键提示见输入与搜索</Faint>
      </Row>
    </Section>
  );
}

// ── 分段切换与页签 ──
type Filter = 'all' | 'open' | 'done';
const FILTERS: SegmentedOption<Filter>[] = [
  { value: 'all', label: '全部', count: 24 },
  { value: 'open', label: '进行中', count: 6 },
  { value: 'done', label: '已完成', count: 18 },
];
type DiffView = 'split' | 'unified' | 'list';
const DIFF_VIEWS: SegmentedOption<DiffView>[] = [
  { value: 'split', label: '并排', icon: <ColumnsIcon aria-hidden="true" /> },
  { value: 'unified', label: '合并', icon: <RowsIcon aria-hidden="true" /> },
  { value: 'list', label: '列表', icon: <ListIcon aria-hidden="true" />, disabled: true },
];
type DrawerTab = 'changes' | 'files' | 'commits';
const DRAWER_TABS: { value: DrawerTab; label: string; body: string }[] = [
  { value: 'changes', label: '变更', body: '变更面板：12 个文件，+184 −37。' },
  { value: 'files', label: '文件', body: '文件面板：工作树里的文件列表。' },
  { value: 'commits', label: '提交', body: '提交面板：分支上的 3 个提交。' },
];

function TraySample({ size }: { size: SegmentedControlSize }) {
  const [filter, setFilter] = useState<Filter>('all');
  const [view, setView] = useState<DiffView>('split');
  return (
    <Row label={size}>
      <Measured read={readTray}>
        <SegmentedControl size={size} value={filter} onChange={setFilter} options={FILTERS} aria-label={`任务筛选 ${size}`} />
      </Measured>
      <SegmentedControl size={size} value={view} onChange={setView} options={DIFF_VIEWS} aria-label={`差异视图 ${size}`} />
      <SegmentedControl size={size} value={view} onChange={setView} options={DIFF_VIEWS} aria-label={`差异视图 ${size} 禁用`} disabled />
    </Row>
  );
}

function TabsSample({ variant }: { variant: 'tray' | 'underline' }) {
  const [tab, setTab] = useState<DrawerTab>('changes');
  const idPrefix = `design-tabs-${variant}`;
  const options: SegmentedOption<DrawerTab>[] = DRAWER_TABS.map(({ value, label }) => ({
    value,
    label,
    id: `${idPrefix}-${value}-tab`,
    controls: `${idPrefix}-${value}`,
  }));
  return (
    <div className="flex w-full max-w-md flex-col gap-2">
      <Measured read={readTray}>
        <SegmentedControl kind="tabs" variant={variant} size="lg" value={tab} onChange={setTab} options={options} aria-label={`页签 ${variant}`} />
      </Measured>
      {DRAWER_TABS.map(({ value, body }) => (
        <div
          key={value}
          role="tabpanel"
          id={`${idPrefix}-${value}`}
          aria-labelledby={`${idPrefix}-${value}-tab`}
          tabIndex={0}
          hidden={tab !== value}
          className="text-12 text-[var(--text-muted)]"
        >
          {body}
        </div>
      ))}
    </div>
  );
}

type Branch = 'main' | 'develop' | 'release' | 'hotfix' | 'feature' | 'design' | 'docs';
const BRANCHES: SegmentedOption<Branch>[] = (['main', 'develop', 'release', 'hotfix', 'feature', 'design', 'docs'] as const).map(
  (value) => ({ value, label: value, icon: <BranchIcon aria-hidden="true" />, title: `切到 ${value}`, 'data-branch': value }),
);

function OverflowSample() {
  const [branch, setBranch] = useState<Branch>('main');
  return (
    <div className="flex w-64 flex-col gap-1">
      <SegmentedControl value={branch} onChange={setBranch} options={BRANCHES} aria-label="分支" />
    </div>
  );
}

function CardTraySample() {
  const [filter, setFilter] = useState<Filter>('open');
  return (
    <div className="rounded-xl bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)] ring-[0.5px] ring-[var(--border-default)]">
      <SegmentedControl value={filter} onChange={setFilter} options={FILTERS} aria-label="卡片上的任务筛选" />
    </div>
  );
}

function SegmentedDemo() {
  return (
    <Section
      entry={SEGMENTED}
      source="src/components/ui/segmented-control.tsx"
      note="Tab 只停在当前项；方向键、Home、End 移动并选中，跳过禁用项。选中是中性的浮起底色，和 tinted 按钮、焦点外框都不一样。托盘底是 --bg-tray（主文字色混 6%），放在页面底和卡片上都看得出边界。"
    >
      <TraySample size="md" />
      <TraySample size="lg" />
      <Row label="放不下">
        <OverflowSample />
        <Faint>容器宽 256：托盘不撑破容器，横向滚动；用方向键移到看不见的选项会滚进来。选项可以带 title、data-*、双击和拖放事件</Faint>
      </Row>
      <Row label="放在卡片上">
        <CardTraySample />
        <Faint>同一个托盘放在页面底（左边几行）和卡片底上，边界都看得出</Faint>
      </Row>
      <Row label="页签 tray">
        <TabsSample variant="tray" />
      </Row>
      <Row label="页签 underline">
        <TabsSample variant="underline" />
      </Row>
      <Note>默认 role=radiogroup；kind=&quot;tabs&quot; 输出 tablist / tab，面板由调用方渲染（role=tabpanel、aria-labelledby 指向页签 id）。</Note>
    </Section>
  );
}

// ── 开关按钮 ──
function ToggleSample({ size, label, Icon, initial, iconOnly, disabled }: {
  size: ButtonSize;
  label: string;
  Icon: IconComponent;
  initial: boolean;
  iconOnly?: boolean;
  disabled?: boolean;
}) {
  const [pressed, setPressed] = useState(initial);
  return (
    <ToggleButton
      size={size}
      pressed={pressed}
      onClick={() => setPressed(!pressed)}
      iconOnly={iconOnly}
      aria-label={iconOnly ? label : undefined}
      disabled={disabled}
    >
      <Icon aria-hidden="true" />
      {!iconOnly && label}
    </ToggleButton>
  );
}

function ToggleButtonDemo() {
  return (
    <Section
      entry={TOGGLE_BUTTON}
      source="src/components/ui/toggle-button.tsx"
      note="外形同 Button secondary；按下（aria-pressed）用中性的 --bg-selected 底和主文字色，未按下文字用 --text-secondary。每行依次是未按下、按下、仅图标和禁用。"
    >
      {SIZES.map((size) => (
        <Row key={size} label={size}>
          <Measured read={readButtonBox}>
            <ToggleSample size={size} label="自动换行" Icon={WrapTextIcon} initial={false} />
          </Measured>
          <ToggleSample size={size} label="对比差异" Icon={CompareIcon} initial />
          <ToggleSample size={size} label="粗体" Icon={BoldIcon} initial iconOnly />
          <ToggleSample size={size} label="斜体" Icon={ItalicIcon} initial={false} iconOnly />
          <ToggleSample size={size} label="自动换行" Icon={WrapTextIcon} initial disabled />
        </Row>
      ))}
    </Section>
  );
}

// ── 查找命中 ──
const MATCH_ROWS = [
  { title: '合并到 main', meta: '24h/cli-json' },
  { title: '查看合并检查', meta: '变更与合并' },
  { title: '切换到看板', meta: '视图' },
  { title: 'Merge main into 24h/fix-cursor', meta: 'a3f9c21' },
];

function MatchDemo() {
  const [query, setQuery] = useState('合并 main');
  const [selected, setSelected] = useState(1);
  return (
    <Section
      entry={MATCH}
      source="src/components/ui/highlight-match.tsx"
      note="命中处加粗、主文字色，不加底色：选中和悬停是整行底色，焦点是强调色外框，命中只改字形。查找词按空白拆成词，不分大小写，每一处都标。"
    >
      <Row label="列表">
        <div className="flex w-80 flex-col gap-2">
          <SearchInput value={query} onChange={(event) => setQuery(event.target.value)} placeholder="查找" aria-label="查找命中示例" />
          <div role="listbox" aria-label="查找结果" className="flex flex-col gap-px">
            {MATCH_ROWS.map((row, index) => (
              <ListRow key={row.title} role="option" selected={selected === index} onClick={() => setSelected(index)}>
                <span className="min-w-0 flex-1 truncate font-normal">
                  <HighlightMatch text={row.title} query={query} />
                </span>
                <span className="shrink-0 font-mono-code text-12 text-[var(--text-faint)]">
                  <HighlightMatch text={row.meta} query={query} />
                </span>
              </ListRow>
            ))}
          </div>
        </div>
        <Faint>第二行是选中态，文字不随选中加粗，命中照样分得出来；把鼠标移到其他行看悬停；右侧淡色文字里的命中同样提到主文字色</Faint>
      </Row>
    </Section>
  );
}

// ── 输入与搜索 ──
const INPUT_SIZES: InputSize[] = ['md', 'lg'];

function SearchSample() {
  const [query, setQuery] = useState('merge gate');
  return (
    <Measured read={readTextControl}>
      <SearchInput value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索任务" aria-label="搜索任务" className="w-64" />
    </Measured>
  );
}

function LargeSearchSample() {
  const [query, setQuery] = useState('');
  return (
    <Measured read={readTextControl}>
      <SearchInput
        size="lg"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        trailing={<Kbd aria-hidden="true">⌘K</Kbd>}
        placeholder="搜索命令"
        aria-label="搜索命令"
        aria-keyshortcuts="Meta+K"
        className="w-72"
      />
    </Measured>
  );
}

function PopoverSearchSample() {
  const [query, setQuery] = useState('');
  return (
    // 外框只是示意弹层，正式弹层见「下拉选择」和浮层分区
    <div className="w-72 overflow-hidden rounded-lg bg-[var(--bg-surface)] shadow-[var(--shadow-pop)]">
      <SearchInput variant="popover" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索字体" aria-label="搜索字体" />
      <p className="px-3 py-2 text-12 text-[var(--text-muted)]">{query ? `搜索「${query}」` : '输入后出现清除键'}</p>
    </div>
  );
}

function InputDemo() {
  return (
    <Section
      entry={INPUT}
      source="src/components/ui/input.tsx"
      note="焦点只用内嵌外框；aria-invalid 时叠一圈 danger 描边；禁用 50%。搜索框有内容时出现清除键，点它或按 Esc 清空并留在输入框；已空时 Esc 交给外层浮层。"
    >
      {INPUT_SIZES.map((size) => (
        <Row key={size} label={size}>
          <Measured read={readTextControl}>
            <Input size={size} placeholder="任务名称" aria-label={`任务名称 ${size}`} className="w-56" />
          </Measured>
          <Input size={size} defaultValue="名称已存在" aria-invalid="true" aria-label={`错误 ${size}`} className="w-40" />
          <Input size={size} defaultValue="不可编辑" disabled aria-label={`禁用 ${size}`} className="w-32" />
        </Row>
      ))}
      <Row label="前后插槽">
        <Measured read={readTextControl}>
          <Input size="lg" leading={<LinkIcon aria-hidden="true" />} placeholder="仓库地址" aria-label="仓库地址" className="w-56" />
        </Measured>
        <Input size="lg" leading="https://" defaultValue="github.com/acme/app" aria-label="网址" className="w-64" />
        <Input leading="@" trailing=".local" defaultValue="mac-mini" aria-label="主机名" className="w-48" />
        <Faint>leading、trailing 放图标或短文本，内边距按插槽宽度自动让出；文字经 aria-describedby 读出</Faint>
      </Row>
      <Row label="inline">
        <div className="w-80 text-16 font-semibold text-[var(--text-primary)]">
          <Input variant="inline" defaultValue="修复合并卡片的字号" aria-label="任务标题" className="w-full" />
        </div>
        <Faint>无框的就地编辑，字号、字重、颜色随外层</Faint>
      </Row>
      {INPUT_SIZES.map((size) => (
        <Row key={size} label={`textarea ${size}`}>
          <Measured read={readTextControl}>
            <Textarea size={size} placeholder="描述（可选）" aria-label={`描述 ${size}`} className="w-80" />
          </Measured>
        </Row>
      ))}
      <Row label="textarea 不拉伸">
        <Textarea size="lg" resize="none" placeholder="resize=&quot;none&quot;" aria-label="不能拉伸的描述" className="w-80" />
      </Row>
      <Row label="搜索">
        <SearchSample />
        <SearchInput placeholder="已禁用" aria-label="禁用的搜索框" disabled className="w-48" />
      </Row>
      <Row label="搜索 lg">
        <LargeSearchSample />
        <Faint>trailing 放按键提示，内容为空时显示，输入后让位给清除键</Faint>
      </Row>
      <Row label="弹层顶部">
        <PopoverSearchSample />
      </Row>
    </Section>
  );
}

// ── 下拉选择 ──
type Frequency = 'hourly' | 'daily' | 'weekly' | 'monthly';
const FREQUENCIES: SelectOption<Frequency>[] = [
  { value: 'hourly', label: '每小时' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'monthly', label: '每月（暂不可用）', disabled: true },
];
const LANGUAGES: SelectOption[] = [
  'Bash', 'C', 'C++', 'CSS', 'Go', 'HTML', 'Java', 'JavaScript', 'JSON', 'Kotlin', 'Markdown', 'Python', 'Ruby', 'Rust', 'SQL', 'Swift', 'TypeScript', 'YAML',
].map((name) => ({ value: name.toLowerCase(), label: name }));

function SelectSample({ size }: { size: InputSize }) {
  const [frequency, setFrequency] = useState<Frequency>('daily');
  const [language, setLanguage] = useState('typescript');
  const [empty, setEmpty] = useState('');
  return (
    <Row label={size}>
      <Measured read={readTextControl}>
        <Select size={size} value={frequency} onChange={setFrequency} options={FREQUENCIES} aria-label={`巡检频率 ${size}`} className="w-36" />
      </Measured>
      <Select size={size} value={language} onChange={setLanguage} options={LANGUAGES} aria-label={`语言 ${size}`} className="w-40" />
      <Select size={size} value={empty} onChange={setEmpty} options={LANGUAGES} placeholder="选择语言" aria-label={`未选 ${size}`} aria-invalid className="w-36" />
      <Select size={size} value={frequency} onChange={setFrequency} options={FREQUENCIES} aria-label={`禁用 ${size}`} disabled className="w-28" />
    </Row>
  );
}

type MergeMode = 'squash' | 'merge' | 'rebase';
const MERGE_MODES: SelectOption<MergeMode>[] = [
  { value: 'squash', label: '压缩合并', description: '把分支上的提交压成一个，主干历史最干净' },
  { value: 'merge', label: '合并提交', description: '保留分支上的每个提交，另加一个合并提交' },
  { value: 'rebase', label: '变基', description: '逐个重放到主干上，不产生合并提交' },
];

function DescribedSelectSample() {
  const [mode, setMode] = useState<MergeMode>('squash');
  return <Select size="lg" value={mode} onChange={setMode} options={MERGE_MODES} aria-label="合并方式" className="w-64" />;
}

function ListboxDemo() {
  return (
    <Section
      entry={LISTBOX}
      source="src/components/ui/listbox.tsx"
      note="焦点留在触发键上：↑↓ 打开并移动，Home、End，Enter 或空格选中，Esc 关闭（关着时交给外层浮层），输入首字母跳转；高亮是 --bg-hover，当前值在行尾打对勾。依次是普通、长列表（试试按 j、t）、错误加占位、禁用。键盘导航是 useListboxNavigation，组合式选择器也用它；触发键外观是 selectTriggerClass()。"
    >
      <SelectSample size="md" />
      <SelectSample size="lg" />
      <Row label="带说明">
        <DescribedSelectSample />
        <Faint>选项的第二行说明 12/16 muted，项高随内容，最矮 28</Faint>
      </Row>
      <Row label="前置图标">
        <LeadingSelectSample />
        <Faint>一排没有可见标签的控件，要么都带前置图标，要么都不带；Select 的 leading 只在触发键里，--text-faint，同 Input</Faint>
      </Row>
    </Section>
  );
}

const PRIORITIES: SelectOption[] = [
  { value: 'urgent', label: '紧急' },
  { value: 'high', label: '高' },
  { value: 'medium', label: '中' },
  { value: 'low', label: '低' },
];
const WORKSPACES: SelectOption[] = [
  { value: '24hours', label: '24hours' },
  { value: 'ulegal', label: 'ulegal' },
];

function LeadingSelectSample() {
  const [priority, setPriority] = useState('medium');
  const [workspace, setWorkspace] = useState('24hours');
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select size="lg" leading={<PriorityIcon />} value={priority} onChange={setPriority} options={PRIORITIES} aria-label="优先级" />
      <Input size="lg" leading={<TagIcon aria-hidden="true" />} placeholder="标签 (a, b)" aria-label="标签" className="w-32" />
      <Input size="lg" leading={<BranchIcon aria-hidden="true" />} placeholder="分支名（自动）" aria-label="分支名称" className="w-40 font-mono-code" />
      <Select size="lg" leading={<FolderIcon />} value={workspace} onChange={setWorkspace} options={WORKSPACES} aria-label="目标工作区" />
    </div>
  );
}

// ── 字段 ──
type UiSize = '12' | '13' | '14';
const UI_SIZES: SegmentedOption<UiSize>[] = [
  { value: '12', label: '12' },
  { value: '13', label: '13' },
  { value: '14', label: '14' },
];

function FieldDemo() {
  const [name, setName] = useState('');
  const [cli, setCli] = useState('claude');
  const [launch, setLaunch] = useState(true);
  const [parallel, setParallel] = useState(3);
  const [uiSize, setUiSize] = useState<UiSize>('13');
  return (
    <Section
      entry={FIELD}
      source="src/components/ui/field.tsx"
      note="Field 自动写好 label for、aria-describedby 和 aria-invalid；错误出现时顶替说明的位置。字段之间间距 16。"
    >
      <Row label="column">
        <Measured read={readLabel}>
          <div className="flex w-80 flex-col gap-4">
            <Field label="任务名称" description="显示在看板卡片和终端标题上" error={name.trim() ? undefined : '任务名称不能为空'}>
              <Input size="lg" value={name} onChange={(event) => setName(event.target.value)} placeholder="输入后错误消失" />
            </Field>
            <Field label="执行 CLI" description="新任务默认交给它">
              <Select size="lg" value={cli} onChange={setCli} options={CLI_OPTIONS} />
            </Field>
            <Field label="说明">
              <Textarea size="lg" placeholder="可选" />
            </Field>
          </div>
        </Measured>
      </Row>
      <Row label="row">
        <div className="flex w-full max-w-xl flex-col gap-4">
          <Field layout="row" label="开机时启动" description="登录系统后在后台启动 24hours">
            <Switch checked={launch} onChange={setLaunch} />
          </Field>
          <Field layout="row" label="并行任务数" description="同时运行的任务上限">
            <Stepper value={parallel} onChange={setParallel} min={1} max={10} />
          </Field>
          <Field layout="row" label="界面字号">
            <SegmentedControl size="lg" value={uiSize} onChange={setUiSize} options={UI_SIZES} />
          </Field>
        </div>
      </Row>
      <Row label="row 窄容器">
        <div className="flex w-80 flex-col gap-4 rounded-lg bg-[var(--bg-surface)] p-3 shadow-[var(--shadow-card)]">
          <Field layout="row" label="界面字号" description="容器窄于 26rem 时控件换到说明下面">
            <SegmentedControl size="lg" value={uiSize} onChange={setUiSize} options={UI_SIZES} />
          </Field>
          <Field layout="row" label="并行任务数">
            <Stepper value={parallel} onChange={setParallel} min={1} max={10} />
          </Field>
        </div>
        <Faint>按 Field 自己的宽度排（容器查询），和视口宽度无关</Faint>
      </Row>
      <Row label="标签旁操作">
        <FieldExtrasSample />
      </Row>
    </Section>
  );
}

function FieldExtrasSample() {
  const [branch, setBranch] = useState('main');
  const [port, setPort] = useState('80');
  const portInvalid = Number(port) < 1024;
  return (
    <div className="flex w-80 flex-col gap-4">
      <Field
        label="默认分支"
        description="新任务从这个分支切出"
        labelAction={
          <Button size="sm" onClick={() => setBranch('main')}>
            恢复默认
          </Button>
        }
      >
        <Input size="lg" value={branch} onChange={(event) => setBranch(event.target.value)} />
      </Field>
      <Field
        label="端口"
        description="1024 到 65535，留空时自动分配"
        error={portInvalid ? '小于 1024 的端口需要管理员权限' : undefined}
        replaceHint={false}
      >
        <NumberInput size="lg" value={port} onChange={(event) => setPort(event.target.value)} />
      </Field>
      <Faint>labelAction 放在标签行右侧，不撑高标签行；replaceHint=false 时说明和错误同时显示，错误用 role=alert 播报</Faint>
    </div>
  );
}

const CLI_OPTIONS: SelectOption[] = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'gemini', label: 'Gemini CLI' },
];

// ── 折叠行 ──
function DisclosureDemo() {
  const [open, setOpen] = useState(true);
  const [title, setTitle] = useState('');
  const [priority, setPriority] = useState('medium');
  const changed = [
    title.trim() || undefined,
    priority !== 'medium' ? PRIORITIES.find((option) => option.value === priority)?.label : undefined,
  ].filter((part): part is string => Boolean(part));
  return (
    <Section
      entry={DISCLOSURE}
      source="src/components/ui/disclosure.tsx"
      note="表单、弹窗里收起次要选项的一行。文字和右侧摘要贴内容边线，悬停底色向两侧外扩 6；箭头在文字后面，展开时转 180°；摘要只在收起时显示；divided 时上方一条分隔线，上下各 16，面板里字段之间 16。页面不手写，守护测试拦下。"
    >
      <Row label="弹窗主体">
        <Measured read={readDisclosure}>
          {/* 照弹窗主体：左右 20，虚线是内容边线 */}
          <div
            data-sample-body=""
            className="w-[36rem] max-w-full rounded-xl bg-[var(--bg-surface)] px-5 py-4 shadow-[var(--shadow-card)] [background-image:linear-gradient(var(--border-default),var(--border-default)),linear-gradient(var(--border-default),var(--border-default))] [background-position:1.25rem_0,calc(100%-1.25rem)_0] [background-repeat:no-repeat] [background-size:1px_100%]"
          >
            <div className="flex flex-col gap-4">
              <Field label="任务描述 / Prompt">
                <Textarea size="lg" rows={2} placeholder={'填写任务 Prompt、说明、复现步骤或验收标准…\n可直接粘贴截图或拖入文件'} />
              </Field>
              <Disclosure
                divided
                open={open}
                onOpenChange={setOpen}
                label="更多选项"
                count={changed.length}
                summary={changed.length > 0 ? changed.join(' · ') : '标题、优先级与标签'}
              >
                <Field label="任务标题">
                  <Input size="lg" value={title} onChange={(event) => setTitle(event.target.value)} placeholder="留空时取描述首行" />
                </Field>
                <div className="flex flex-wrap items-center gap-2">
                  <Select size="lg" leading={<PriorityIcon />} value={priority} onChange={setPriority} options={PRIORITIES} aria-label="优先级" />
                  <Input size="lg" leading={<TagIcon aria-hidden="true" />} placeholder="标签 (a, b)" aria-label="标签" className="w-32" />
                </div>
                <Field label="派发路由" description="交给 Advisor 后进入「待分配」等待分拣。">
                  <RadioGroup>
                    <Radio name="design-route" defaultChecked>
                      Advisor（统一入口）
                    </Radio>
                    <Radio name="design-route">Dev（直派开发）</Radio>
                  </RadioGroup>
                </Field>
              </Disclosure>
            </div>
          </div>
        </Measured>
        <Faint>改了标题或优先级后收起，计数跟在文字后面，右侧摘要换成改动；展开后摘要不显示</Faint>
      </Row>
    </Section>
  );
}

// ── 步进器与数值 ──
function StepperDemo() {
  const [count, setCount] = useState(3);
  const [fontSize, setFontSize] = useState(13);
  const [delay, setDelay] = useState('300');
  const [minutes, setMinutes] = useState('30');
  return (
    <Section
      entry={STEPPER}
      source="src/components/ui/stepper.tsx"
      note="步进器到上下限时对应的键禁用，数值经 output 播报；数值输入隐藏系统的上下箭头（D16），单位在框内右侧并经 aria-describedby 读出。"
    >
      <Row label="Stepper">
        <Measured read={readStepper}>
          <Stepper value={count} onChange={setCount} min={1} max={10} aria-label="并行任务数" />
        </Measured>
        <Stepper value={fontSize} onChange={setFontSize} min={10} max={24} format={(value) => `${value}px`} aria-label="终端字号" />
        <Stepper value={4} onChange={() => undefined} aria-label="禁用的步进器" disabled />
      </Row>
      <Row label="NumberInput md">
        <Measured read={readTextControl}>
          <NumberInput value={delay} onChange={(event) => setDelay(event.target.value)} unit="ms" min={0} aria-label="防抖延迟" className="w-28" />
        </Measured>
        <NumberInput defaultValue="8" aria-label="无单位" className="w-20" />
        <NumberInput defaultValue="-1" unit="次" aria-invalid="true" aria-label="重试次数" className="w-24" />
      </Row>
      <Row label="NumberInput lg">
        <Measured read={readTextControl}>
          <NumberInput size="lg" value={minutes} onChange={(event) => setMinutes(event.target.value)} unit="分钟" min={1} aria-label="巡检间隔" className="w-32" />
        </Measured>
        <NumberInput size="lg" defaultValue="60" unit="秒" disabled aria-label="禁用的数值输入" className="w-28" />
      </Row>
    </Section>
  );
}

// ── 开关 ──
function SwitchSample({ size, label, initial, disabled }: { size: 'sm' | 'md'; label: string; initial: boolean; disabled?: boolean }) {
  const [checked, setChecked] = useState(initial);
  return (
    <span className="flex items-center gap-2">
      <Switch size={size} checked={checked} onChange={setChecked} disabled={disabled} aria-label={`${size} ${label}`} />
      <Faint>{label}</Faint>
    </span>
  );
}

function SwitchDemo() {
  return (
    <Section
      entry={SWITCH}
      source="src/components/ui/switch.tsx"
      note="md 用于设置页，sm 用于工具栏；打开时轨道用主文字色，不用强调色；点击或空格切换；触屏时点击区放大到 44。"
    >
      {(['md', 'sm'] as const).map((size) => (
        <Row key={size} label={size}>
          <Measured read={readSwitch}>
            <SwitchSample size={size} label="开" initial />
          </Measured>
          <SwitchSample size={size} label="关" initial={false} />
          <SwitchSample size={size} label="禁用" initial disabled />
          <SwitchSample size={size} label="禁用关" initial={false} disabled />
        </Row>
      ))}
    </Section>
  );
}

// ── 复选框与单选 ──
const FREQUENCY_CHOICES = [
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'monthly', label: '每月', disabled: true },
];

function ChoiceDemo() {
  const [items, setItems] = useState([true, false, true]);
  const [frequency, setFrequency] = useState('daily');
  const all = items.every(Boolean);
  const some = items.some(Boolean);
  return (
    <Section
      entry={CHOICE}
      source="src/components/ui/checkbox.tsx"
      note="原生元素，14 见方，与文字间距 8；Tab 聚焦，空格切换，单选组内用方向键移动。「全选」随下面三项变成半选。"
    >
      <Row label="复选">
        <Measured read={readChoice}>
          <Checkbox
            checked={all}
            indeterminate={some && !all}
            onChange={() => setItems(items.map(() => !all))}
          >
            全选
          </Checkbox>
        </Measured>
        {items.map((checked, index) => (
          <Checkbox
            key={index}
            checked={checked}
            onChange={(event) => setItems(items.map((value, i) => (i === index ? event.target.checked : value)))}
          >
            {`工作区 ${index + 1}`}
          </Checkbox>
        ))}
        <Checkbox disabled>禁用</Checkbox>
        <Checkbox disabled defaultChecked>
          禁用已选
        </Checkbox>
      </Row>
      <Row label="单选组">
        <RadioGroup aria-label="巡检频率">
          {FREQUENCY_CHOICES.map((choice) => (
            <Radio
              key={choice.value}
              name="design-frequency"
              value={choice.value}
              checked={frequency === choice.value}
              onChange={() => setFrequency(choice.value)}
              disabled={choice.disabled}
            >
              {choice.label}
            </Radio>
          ))}
        </RadioGroup>
        <Faint>RadioGroup：横排、放不下换行，间距 16 / 8；放进 Field 时由字段标签命名、说明经 aria-describedby 读出（见「折叠行」里的派发路由）</Faint>
      </Row>
    </Section>
  );
}
