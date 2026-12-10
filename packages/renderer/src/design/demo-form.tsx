// 规范页的表单分区：按钮、复制按钮、开关是真实组件，复选与单选是原生元素；其余表单组件待建。尺寸读数在「高度」。
import { useState } from 'react';
import { Plus, Search, Trash2, X, type LucideIcon } from 'lucide-react';
import { CopyButton } from '../components/common/CopyButton';
import { Switch } from '../components/common/Switch';
import { Button, type ButtonSize, type ButtonVariant } from '../components/ui/button';
import { Faint, Note, Readout, Row, Section, useComputed, type SectionEntry } from './kit';

const BUTTON: SectionEntry = { id: 'button', title: '按钮', doc: '按钮已实现', Demo: ButtonDemo };
const COPY_BUTTON: SectionEntry = { id: 'copy-button', title: '复制按钮', doc: '按钮已实现', Demo: CopyButtonDemo };
const SWITCH: SectionEntry = { id: 'switch', title: '开关', doc: '开关复选与单选', Demo: SwitchDemo };
const CHOICE: SectionEntry = { id: 'choice', title: '复选框与单选', doc: '开关复选与单选', Demo: ChoiceDemo };

export const formSections: readonly SectionEntry[] = [
  BUTTON,
  COPY_BUTTON,
  { id: 'segmented', title: '分段切换与页签', doc: '分段切换与页签待建-uisegmented-control' },
  { id: 'toggle-button', title: '开关按钮', doc: '开关按钮待建-uitoggle-button' },
  { id: 'input', title: '输入与搜索', doc: ['文本输入待建-uiinputuitextarea', '搜索框待建-uisearch-input'] },
  { id: 'listbox', title: '下拉选择', doc: '下拉选择待建-uilistbox' },
  { id: 'field', title: '字段', doc: '字段待建-uifield' },
  { id: 'stepper', title: '步进器', doc: '步进器与数值待建-uistepperuinumber-input' },
  SWITCH,
  CHOICE,
];

// ── 按钮 ──
const VARIANTS: { id: ButtonVariant; use: string; label: string; Icon: LucideIcon; iconLabel: string; IconOnly: LucideIcon }[] = [
  { id: 'secondary', use: '中性操作：取消、工具栏和图标按钮、关闭键', label: '新建任务', Icon: Plus, iconLabel: '关闭', IconOnly: X },
  { id: 'tinted', use: '强调操作：页面或弹窗唯一的主操作', label: '新建任务', Icon: Plus, iconLabel: '搜索', IconOnly: Search },
  { id: 'danger', use: '删除、停止', label: '删除', Icon: Trash2, iconLabel: '删除', IconOnly: Trash2 },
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
        <Button size="lg">仅入队待分配</Button>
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
      note="内部就是 Button，只接受摆放类；每行依次是 xs、sm、仅图标和禁用。点击会真的写入剪贴板，成功打对勾，失败换成 danger；文案来自 i18n。"
    >
      {COPY_VARIANTS.map((variant) => (
        <Row key={variant} label={variant}>
          <CopyButton text="git switch ui/design-system" variant={variant} size="xs" />
          <CopyButton text="git switch ui/design-system" variant={variant} size="sm" />
          <CopyButton text="416aa81" variant={variant} iconOnly />
          <CopyButton text="" variant={variant} disabled />
        </Row>
      ))}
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
    <Section entry={SWITCH} source="src/components/common/Switch.tsx" note="md 用于设置页，sm 用于工具栏；点击或空格切换。">
      {(['md', 'sm'] as const).map((size) => (
        <Row key={size} label={size}>
          <SwitchSample size={size} label="开" initial />
          <SwitchSample size={size} label="关" initial={false} />
          <SwitchSample size={size} label="禁用" initial disabled />
        </Row>
      ))}
    </Section>
  );
}

// ── 复选框与单选：文档规定用原生元素加这几个类，没有另建组件 ──
const CHOICE_CLASS = 'focus-ring size-3.5 shrink-0 accent-[var(--accent)]';
const LABEL_CLASS = 'flex items-center gap-2 text-[0.8125rem] text-[var(--text-primary)]';
const readAccent = (node: HTMLElement) => `accent-color ${getComputedStyle(node).accentColor}`;

function ChoiceDemo() {
  const [ref, accent] = useComputed(readAccent);
  const setIndeterminate = (node: HTMLInputElement | null) => {
    if (node) node.indeterminate = true;
  };
  return (
    <Section entry={CHOICE} note="原生元素，与文字间距 8；Tab 聚焦，空格切换，单选组内用方向键移动。">
      <Row label="复选">
        <label className={LABEL_CLASS}>
          <input ref={ref} type="checkbox" className={CHOICE_CLASS} />
          未选
        </label>
        <label className={LABEL_CLASS}>
          <input type="checkbox" className={CHOICE_CLASS} defaultChecked />
          已选
        </label>
        <label className={LABEL_CLASS}>
          <input ref={setIndeterminate} type="checkbox" className={CHOICE_CLASS} />
          半选
        </label>
        <label className={LABEL_CLASS}>
          <input type="checkbox" className={CHOICE_CLASS} disabled />
          禁用
        </label>
        <label className={LABEL_CLASS}>
          <input type="checkbox" className={CHOICE_CLASS} disabled defaultChecked />
          禁用已选
        </label>
        <Readout end>{accent}</Readout>
      </Row>
      <div role="radiogroup" aria-label="巡检频率" className="flex flex-wrap items-center gap-3">
        <span className="w-28 flex-none text-xs text-[var(--text-muted)] max-sm:w-full">单选</span>
        <label className={LABEL_CLASS}>
          <input type="radio" name="design-frequency" className={CHOICE_CLASS} defaultChecked />
          每天
        </label>
        <label className={LABEL_CLASS}>
          <input type="radio" name="design-frequency" className={CHOICE_CLASS} />
          每周
        </label>
        <label className={LABEL_CLASS}>
          <input type="radio" name="design-frequency" className={CHOICE_CLASS} disabled />
          每月
        </label>
      </div>
      <Note>尺寸读数见「高度」。</Note>
    </Section>
  );
}
