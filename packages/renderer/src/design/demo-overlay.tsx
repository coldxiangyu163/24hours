// 规范页的浮层分区：弹窗、确认弹窗、抽屉、菜单、气泡弹层、提示、Toast，都是真实组件和真实交互。
// 弹窗和抽屉打开后，里面的读数由浏览器按计算样式读出。
import { useState } from 'react';
import { Copy, Download, Ellipsis, Pencil, RotateCcw, Settings2, SlidersHorizontal, Trash2 } from 'lucide-react';
import { DrawerHeader, DrawerShell, type DrawerSize } from '../components/common/DrawerShell';
import { ConfirmDialog } from '../components/layout/ConfirmDialog';
import { ToastContainer } from '../components/layout/ToastContainer';
import { Button } from '../components/ui/button';
import { Dialog, DialogBody, DialogFooter, DialogHeader, type DialogSize } from '../components/ui/dialog';
import { Menu, MenuItem, MenuLabel, MenuRadioItem, MenuSeparator } from '../components/ui/menu';
import { Popover } from '../components/ui/popover';
import { Tooltip } from '../components/ui/tooltip';
import { useI18n } from '../i18n';
import { useAppStore, type ToastItem } from '../store/appStore';
import { Faint, Readout, Row, Section, px, useComputed, type SectionEntry } from './kit';

const DIALOG: SectionEntry = { id: 'dialog', title: '弹窗', doc: '弹窗', Demo: DialogDemo };
const CONFIRM: SectionEntry = { id: 'confirm', title: '确认弹窗', doc: '确认弹窗', Demo: ConfirmDemo };
const DRAWER: SectionEntry = { id: 'drawer', title: '抽屉', doc: '抽屉', Demo: DrawerDemo };
const MENU: SectionEntry = { id: 'menu', title: '菜单', doc: '菜单', Demo: MenuDemo };
const POPOVER: SectionEntry = { id: 'popover', title: '气泡弹层', doc: '气泡弹层', Demo: PopoverDemo };
const TOOLTIP: SectionEntry = { id: 'tooltip', title: '提示（Tooltip）', doc: '提示', Demo: TooltipDemo };
const TOAST: SectionEntry = { id: 'toast', title: 'Toast', doc: 'toast', Demo: ToastDemo };

export const overlaySections: readonly SectionEntry[] = [DIALOG, CONFIRM, DRAWER, MENU, POPOVER, TOOLTIP, TOAST];

// ── 读数：从面板里的一个元素往上找到面板 ──
const readPanel = (selector: string) => (node: HTMLElement) => {
  const panel = node.closest<HTMLElement>(selector);
  if (!panel) return '';
  const style = getComputedStyle(panel);
  return `宽 ${px(String(panel.getBoundingClientRect().width))} · 圆角 ${px(style.borderTopLeftRadius)}`;
};
const readDialogPanel = readPanel('[data-dialog-panel]');
const readDrawerPanel = readPanel('aside');

function PanelReadout({ read }: { read: (node: HTMLElement) => string }) {
  const [ref, value] = useComputed(read);
  return (
    <span ref={ref}>
      <Readout>{value}</Readout>
    </span>
  );
}

// ── 弹窗 ──
const DIALOG_SIZES: { size: DialogSize; width: number }[] = [
  { size: 'sm', width: 448 },
  { size: 'md', width: 576 },
  { size: 'lg', width: 672 },
];

function DialogDemo() {
  const { t } = useI18n();
  const [open, setOpen] = useState<{ size: DialogSize; long: boolean } | null>(null);
  const close = () => setOpen(null);
  return (
    <Section
      entry={DIALOG}
      source="src/components/ui/dialog.tsx"
      note="Dialog 套在 ModalShell 上：ModalShell 管焦点、Esc、遮罩和叠放，Dialog 定宽度档位和头部、主体、底部三段。页面不再传遮罩类和面板类。"
    >
      <Row label="宽度">
        {DIALOG_SIZES.map(({ size, width }) => (
          <Button key={size} onClick={() => setOpen({ size, long: false })}>
            {size} · {width}
          </Button>
        ))}
        <Button onClick={() => setOpen({ size: 'md', long: true })}>长内容</Button>
      </Row>
      <Row label="键盘">
        <Faint>Esc 或点遮罩关闭，焦点回到触发按钮；Tab 在框内循环</Faint>
      </Row>
      <Dialog open={open !== null} size={open?.size} onClose={close}>
        <DialogHeader>新建巡检</DialogHeader>
        <DialogBody>
          <p>巡检按计划检查工作区，发现问题时提醒你。</p>
          <PanelReadout read={readDialogPanel} />
          {open?.long &&
            Array.from({ length: 24 }, (_, index) => (
              <p key={index}>第 {index + 1} 段：内容超出最高高度时在框内滚动，头部和底部不动。</p>
            ))}
        </DialogBody>
        <DialogFooter hint="Esc 关闭">
          <Button variant="secondary" size="lg" onClick={close}>
            {t('common.cancel')}
          </Button>
          <Button variant="tinted" size="lg" onClick={close}>
            创建
          </Button>
        </DialogFooter>
      </Dialog>
    </Section>
  );
}

// ── 确认弹窗 ──
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function ConfirmDemo() {
  const [open, setOpen] = useState<'normal' | 'danger' | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('尚未操作');
  const cancel = () => {
    setOpen(null);
    setResult('已取消');
  };
  return (
    <Section
      entry={CONFIRM}
      source="src/components/layout/ConfirmDialog.tsx"
      note="alertdialog，宽 448，没有右上角关闭键（D20）。默认是普通款，确认键 tinted；危险款显式写 destructive，确认键 danger。确认和取消的默认文案来自 i18n。"
    >
      <Row label="打开">
        <Button onClick={() => setOpen('normal')}>普通款</Button>
        <Button variant="danger" onClick={() => setOpen('danger')}>
          <Trash2 aria-hidden="true" />
          危险款
        </Button>
        <span role="status" className="text-12 text-[var(--text-secondary)]">
          结果：{result}
        </span>
      </Row>
      <Row label="键盘">
        <Faint>打开后焦点落在取消键；Esc 关闭，点遮罩不关闭。危险款确认后忙碌 1 秒，期间按钮禁用、不能关闭</Faint>
      </Row>
      <ConfirmDialog
        open={open === 'normal'}
        title="合并到 main？"
        description="合并后任务进入已完成，工作树保留到你手动清理。"
        onConfirm={() => {
          setOpen(null);
          setResult('已确认合并');
        }}
        onCancel={cancel}
      />
      <ConfirmDialog
        open={open === 'danger'}
        destructive
        busy={busy}
        title="删除这个任务？"
        description="删除后无法恢复，任务的工作树和日志一并清理。"
        onConfirm={async () => {
          setBusy(true);
          await wait(1000);
          setBusy(false);
          setOpen(null);
          setResult('已确认删除');
        }}
        onCancel={cancel}
      />
    </Section>
  );
}

// ── 抽屉 ──
const DRAWER_SIZES: { size: DrawerSize; width: number }[] = [
  { size: 'sm', width: 360 },
  { size: 'md', width: 480 },
  { size: 'lg', width: 680 },
  { size: 'xl', width: 920 },
];

function DrawerDemo() {
  const [open, setOpen] = useState<{ side: 'right' | 'left'; size: DrawerSize } | null>(null);
  const close = () => setOpen(null);
  return (
    <Section
      entry={DRAWER}
      source="src/components/common/DrawerShell.tsx"
      note="DrawerShell 默认非模态（region），管 Esc、遮罩和焦点；DrawerHeader 高 48、左右 20，关闭键同弹窗。lg、xl 是任务详情抽屉的常规与加宽两档；窄于 640 时占满宽度。"
    >
      <Row label="右侧">
        {DRAWER_SIZES.map(({ size, width }) => (
          <Button key={size} onClick={() => setOpen({ side: 'right', size })}>
            {size} · {width}
          </Button>
        ))}
      </Row>
      <Row label="左侧">
        <Button onClick={() => setOpen({ side: 'left', size: 'md' })}>md · 480</Button>
        <Faint>Esc 或点遮罩关闭，焦点回到触发按钮</Faint>
      </Row>
      <DrawerShell open={open !== null} side={open?.side} size={open?.size} onClose={close}>
        <DrawerHeader>任务详情</DrawerHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4 text-13 text-[var(--text-secondary)]">
          <p>抽屉覆盖在页面上，用来看详情，不打断当前页面。</p>
          <PanelReadout read={readDrawerPanel} />
        </div>
      </DrawerShell>
    </Section>
  );
}

// ── 菜单 ──
const SORTS = [
  { id: 'updated', label: '最近更新' },
  { id: 'created', label: '创建时间' },
  { id: 'title', label: '标题' },
] as const;

function MenuDemo() {
  const [sort, setSort] = useState<(typeof SORTS)[number]['id']>('updated');
  const [result, setResult] = useState('尚未选择');
  return (
    <Section
      entry={MENU}
      source="src/components/ui/menu.tsx"
      note="项高 28、圆角 6、13/20，图标 14；菜单圆角 8、内边距 4、--shadow-pop，层级 --z-popover。高亮跟着焦点走，悬停也移焦点；单选项的当前值在行尾打对勾，危险项用 danger 色。"
    >
      <Row label="操作与单选">
        <Menu trigger={(props) => <Button {...props}>任务操作</Button>}>
          <MenuItem icon={<Pencil />} onSelect={() => setResult('重命名')}>
            重命名
          </MenuItem>
          <MenuItem icon={<Copy />} onSelect={() => setResult('复制链接')}>
            复制链接
          </MenuItem>
          <MenuItem icon={<Download />} disabled>
            导出（不可用）
          </MenuItem>
          <MenuSeparator />
          <MenuLabel>排序</MenuLabel>
          {SORTS.map((item) => (
            <MenuRadioItem key={item.id} checked={sort === item.id} onSelect={() => setSort(item.id)}>
              {item.label}
            </MenuRadioItem>
          ))}
          <MenuSeparator />
          <MenuItem icon={<Trash2 />} tone="danger" onSelect={() => setResult('删除')}>
            删除任务
          </MenuItem>
        </Menu>
        <Menu
          align="end"
          aria-label="更多操作"
          trigger={(props) => (
            <Button {...props} iconOnly aria-label="更多操作">
              <Ellipsis />
            </Button>
          )}
        >
          <MenuItem icon={<RotateCcw />} onSelect={() => setResult('重新开始')}>
            重新开始
          </MenuItem>
          <MenuItem icon={<Settings2 />} onSelect={() => setResult('窗格设置')}>
            窗格设置
          </MenuItem>
        </Menu>
        <span role="status" className="text-12 text-[var(--text-secondary)]">
          结果：{result} · 排序：{SORTS.find((item) => item.id === sort)?.label}
        </span>
      </Row>
      <Row label="键盘">
        <Faint>
          ↓ 或 Enter 打开并落在第一项，↑ 落在最后一项；方向键循环，Home、End，按首字母跳转；Esc、Tab 关闭，焦点回到触发键
        </Faint>
      </Row>
    </Section>
  );
}

// ── 气泡弹层 ──
function PopoverDemo() {
  const { t } = useI18n();
  return (
    <Section
      entry={POPOVER}
      source="src/components/ui/popover.tsx"
      note="非模态 role=dialog，名称必填；圆角 8、内边距 12、--shadow-pop，层级 --z-popover。选项列表不用气泡拼，用菜单或下拉。"
    >
      <Row label="打开">
        <Popover
          aria-label="显示设置"
          trigger={(props) => (
            <Button {...props}>
              <SlidersHorizontal aria-hidden="true" />
              显示设置
            </Button>
          )}
        >
          {(close) => (
            <div className="flex w-64 flex-col gap-3">
              <p className="text-13 font-medium">显示设置</p>
              <p className="text-12 text-[var(--text-secondary)]">只影响当前看板，不改变其他工作区。</p>
              <div className="flex justify-end gap-2">
                <Button size="md" onClick={close}>
                  {t('common.cancel')}
                </Button>
                <Button variant="tinted" size="md" onClick={close}>
                  应用
                </Button>
              </div>
            </div>
          )}
        </Popover>
        <Faint>打开后焦点进入弹层；Esc 关闭并回到触发键，点外部关闭；在首尾按 Tab 也会关闭</Faint>
      </Row>
    </Section>
  );
}

// ── 提示 ──
function TooltipDemo() {
  return (
    <Section
      entry={TOOLTIP}
      source="src/components/ui/tooltip.tsx"
      note="自建（D21）：12/16、圆角 6、最宽 240，主文字色底、--bg-app 字。悬停 500ms 出现，键盘聚焦立即出现，Esc 关闭；同一时间只显示一个，触屏不弹出。提示用 aria-describedby 关联，图标按钮的名称仍写在 aria-label。"
    >
      <Row label="图标按钮">
        <Tooltip content="复制分支名">
          <Button iconOnly aria-label="复制">
            <Copy />
          </Button>
        </Tooltip>
        <Tooltip content="下载这次运行的完整日志，包括被截断的输出">
          <Button iconOnly aria-label="下载日志">
            <Download />
          </Button>
        </Tooltip>
        <Tooltip content="提示放不下时会翻到另一侧，左右不出视口" side="bottom">
          <Button>在下方</Button>
        </Tooltip>
        <Faint>用 Tab 移到按钮上可以看到键盘聚焦时立即出现</Faint>
      </Row>
    </Section>
  );
}

// ── Toast ──
const TOASTS: { label: string; toast: Omit<ToastItem, 'id'> }[] = [
  { label: 'info', toast: { tone: 'info', title: '已切换到 main 分支' } },
  { label: 'success', toast: { tone: 'success', title: '任务已创建', description: '已交给 Advisor 分配' } },
  { label: 'warning', toast: { tone: 'warning', title: '巡检超时', description: '下一轮会自动重试' } },
  {
    label: 'error（常驻）',
    toast: { tone: 'error', title: '合并失败', description: '工作树有未提交的改动，先提交或清理后再合并' },
  },
];

function ToastDemo() {
  const pushToast = useAppStore((state) => state.pushToast);
  return (
    <Section
      entry={TOAST}
      source="src/components/layout/ToastContainer.tsx"
      note="用 store 的 pushToast 推送，出现在右上角（D22）。两个读屏播报区常驻：错误进 alert 区、排在上面、常驻到手动关闭；其余进 status 区、4 秒后消失，指针或焦点停在任意一条上时全部暂停计时。"
    >
      <Row label="推一条">
        {TOASTS.map(({ label, toast }) => (
          <Button key={label} onClick={() => pushToast(toast)}>
            {label}
          </Button>
        ))}
        <Button
          onClick={() =>
            pushToast({
              tone: 'success',
              title: '任务已归档',
              action: { label: '撤销', onClick: () => pushToast({ tone: 'info', title: '已撤销归档' }) },
            })
          }
        >
          带操作
        </Button>
      </Row>
      <Row label="规则">
        <Faint>最多 3 条；4 秒内同样的提示只出一次</Faint>
      </Row>
      <ToastContainer />
    </Section>
  );
}
