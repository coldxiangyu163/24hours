// 规范页的浮层分区：弹窗、确认弹窗、抽屉、Toast 都是真实组件和真实交互；菜单、气泡弹层、提示待建。
import { useId, useState } from 'react';
import { Trash2, X } from 'lucide-react';
import { DrawerShell } from '../components/common/DrawerShell';
import { ModalShell } from '../components/common/ModalShell';
import { ConfirmDialog } from '../components/layout/ConfirmDialog';
import { ToastContainer } from '../components/layout/ToastContainer';
import { Button } from '../components/ui/button';
import { useI18n } from '../i18n';
import { useAppStore, type ToastItem } from '../store/appStore';
import { Faint, Note, Row, Section, type SectionEntry } from './kit';

const DIALOG: SectionEntry = { id: 'dialog', title: '弹窗', doc: '弹窗modalshell-已实现待建-uidialog-统一结构', Demo: DialogDemo };
// 不用 confirm-dialog：ConfirmDialog 内部的标题 id 是 confirm-dialog-title，会和分区标题撞上
const CONFIRM: SectionEntry = { id: 'confirm', title: '确认弹窗', doc: '确认弹窗confirmdialog-已实现', Demo: ConfirmDemo };
const DRAWER: SectionEntry = { id: 'drawer', title: '抽屉', doc: '抽屉drawershell-已实现', Demo: DrawerDemo };
const TOAST: SectionEntry = { id: 'toast', title: 'Toast', doc: 'toasttoastcontainer-已实现', Demo: ToastDemo };

export const overlaySections: readonly SectionEntry[] = [
  DIALOG,
  CONFIRM,
  DRAWER,
  { id: 'menu', title: '菜单', doc: '菜单待建-uimenu' },
  { id: 'popover', title: '气泡弹层', doc: '气泡弹层待建-uipopover' },
  { id: 'tooltip', title: '提示（Tooltip）', doc: '提示tooltip' },
  TOAST,
];

function DialogDemo() {
  const { t } = useI18n();
  const [open, setOpen] = useState<'short' | 'long' | null>(null);
  const titleId = useId();
  const descriptionId = useId();
  const close = () => setOpen(null);
  return (
    <Section
      entry={DIALOG}
      source="src/components/common/ModalShell.tsx"
      note="ModalShell 管焦点、Esc 和遮罩；头部、主体、底部照文档的结构由调用方写（ui/dialog 待建）。面板宽度和遮罩用 ModalShell 的默认值。"
    >
      <Row label="打开">
        <Button onClick={() => setOpen('short')}>短内容</Button>
        <Button onClick={() => setOpen('long')}>长内容</Button>
        <Faint>Esc 或点遮罩关闭，焦点回到触发按钮；Tab 在框内循环</Faint>
      </Row>
      <ModalShell open={open !== null} onClose={close} ariaLabelledBy={titleId} ariaDescribedBy={descriptionId}>
        <div className="flex shrink-0 items-center justify-between gap-3 px-5 py-3.5">
          <h2 id={titleId} className="text-sm font-semibold">
            新建巡检
          </h2>
          <Button variant="secondary" size="md" iconOnly aria-label={t('common.close')} onClick={close}>
            <X aria-hidden="true" />
          </Button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4 text-[0.8125rem] leading-5 text-[var(--text-secondary)]">
          <p id={descriptionId}>巡检按计划检查工作区，发现问题时提醒你。</p>
          {open === 'long' &&
            Array.from({ length: 24 }, (_, index) => (
              <p key={index}>第 {index + 1} 段：内容超出最高高度时在框内滚动，头部和底部不动。</p>
            ))}
        </div>
        <div className="flex shrink-0 items-center gap-2 border-t border-[var(--border-subtle)] px-5 py-3">
          <span className="mr-auto text-xs text-[var(--text-muted)]">Esc 关闭</span>
          <Button variant="secondary" size="lg" onClick={close}>
            {t('common.cancel')}
          </Button>
          <Button variant="tinted" size="lg" onClick={close}>
            创建
          </Button>
        </div>
      </ModalShell>
    </Section>
  );
}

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
      note="确认和取消的默认文案来自 i18n，切换语言可以看到变化。普通款要显式写 destructive={false}：组件默认还是危险款。"
    >
      <Row label="打开">
        <Button onClick={() => setOpen('normal')}>普通款</Button>
        <Button variant="danger" onClick={() => setOpen('danger')}>
          <Trash2 aria-hidden="true" />
          危险款
        </Button>
        <span role="status" className="text-xs text-[var(--text-secondary)]">
          结果：{result}
        </span>
      </Row>
      <Row label="键盘">
        <Faint>打开后焦点落在取消键；Esc 和点遮罩都会关闭。危险款确认后忙碌 1 秒，期间按钮禁用、不能关闭</Faint>
      </Row>
      <ConfirmDialog
        open={open === 'normal'}
        destructive={false}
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

function DrawerDemo() {
  const { t } = useI18n();
  const [side, setSide] = useState<'right' | 'left' | null>(null);
  const close = () => setSide(null);
  return (
    <Section
      entry={DRAWER}
      source="src/components/common/DrawerShell.tsx"
      note="DrawerShell 默认非模态，管 Esc、遮罩和焦点；头部和内容由调用方写。"
    >
      <Row label="打开">
        <Button onClick={() => setSide('right')}>右侧</Button>
        <Button onClick={() => setSide('left')}>左侧</Button>
        <Faint>Esc 或点遮罩关闭，焦点回到触发按钮</Faint>
      </Row>
      <Note>
        现在打开后只看得到遮罩：默认面板没有宽度，又带 @container（行内尺寸包含），内容撑不开，只剩 1px
        边线。应用里的调用方整串重写了 panelClassName，规范页不替组件补样式。
      </Note>
      <DrawerShell open={side !== null} side={side ?? 'right'} onClose={close} ariaLabel="任务详情（演示）">
        <div className="flex h-full min-w-0 flex-col">
          <div className="flex h-12 shrink-0 items-center justify-between gap-3 px-5">
            <h2 className="text-sm font-semibold">任务详情</h2>
            <Button variant="secondary" size="md" iconOnly aria-label={t('common.close')} onClick={close}>
              <X aria-hidden="true" />
            </Button>
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4 text-[0.8125rem] leading-5 text-[var(--text-secondary)]">
            <p>抽屉覆盖在页面上，用来看详情，不打断当前页面。</p>
          </div>
        </div>
      </DrawerShell>
    </Section>
  );
}

const TOASTS: Omit<ToastItem, 'id'>[] = [
  { tone: 'info', title: '已切换到 main 分支' },
  { tone: 'success', title: '任务已创建', description: '已交给 Advisor 分配' },
  { tone: 'warning', title: '巡检超时', description: '下一轮会自动重试' },
  { tone: 'error', title: '合并失败', description: '工作树有未提交的改动，先提交或清理后再合并' },
];

function ToastDemo() {
  return (
    <Section entry={TOAST} source="src/components/layout/ToastContainer.tsx" note="用 store 的 pushToast 推送；提示出现在右上角。">
      <Row label="推一条">
        {TOASTS.map((toast) => (
          <Button key={toast.tone} onClick={() => useAppStore.getState().pushToast(toast)}>
            {toast.tone}
          </Button>
        ))}
        <Faint>最多 3 条，4 秒后消失（错误提示也一样）；4 秒内同样的提示只出一次</Faint>
      </Row>
      <ToastContainer />
    </Section>
  );
}
