import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpRight, ChevronRight, FileCheck2, Pause, Play, Plus } from 'lucide-react';
import type { DeliveryPlan, PlanReceipt } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n } from '../../i18n';
import { planBlocker } from '../../utils/delivery';
import { PlanEvidenceDialog } from './PlanEvidenceDialog';
import { PlanStepConfirmation } from './PlanStepConfirmation';
import { matchesPlan, usePlanAction } from './usePlanAction';
import { amber, green, heading, outline, panel, small, soft } from './styles';

interface Props {
  workspaceId: string;
  plans: DeliveryPlan[];
  reveal?: { id: string };
  records?: boolean;
  create?: () => void;
  hasDraft?: boolean;
  refresh: () => void;
  openTask: (id: string) => void;
}

export function PlanPanel({ plans, create, hasDraft, ...props }: Props) {
  const { t } = useI18n();
  return <section className={panel} data-testid={props.records ? 'record-plans' : 'delivery-plans'}>
    <h3 className={props.records ? 'sr-only' : heading}>{t('order.home.plans')}
      {create && <button type="button" className={soft + ' ml-auto -my-1'} onClick={create} data-testid="delivery-compose-plan" aria-haspopup="dialog">
        <Plus className="size-3.5" aria-hidden />{t(hasDraft ? 'plan.edit.resume' : 'plan.edit.new')}
      </button>}
    </h3>
    {!plans.length && <p className={small + ' px-4 pb-4'}>{t('plan.edit.empty')}</p>}
    <div className="divide-y divide-[var(--border-subtle)]">
      {plans.map(plan => <Plan key={plan.externalId} plan={plan} {...props} />)}
    </div>
  </section>;
}

export function Plan({ plan, workspaceId, openTask, refresh, reveal, records, receipt }: Omit<Props, 'plans'> & {
  plan: DeliveryPlan;
  receipt?: PlanReceipt;
}) {
  const { t } = useI18n();
  const [evidence, setEvidence] = useState(false);
  const [expanded, setExpanded] = useState(!!receipt);
  const [fetched, setDetail] = useState<PlanReceipt>();
  const detail = receipt ?? fetched;
  const [error, setError] = useState(false);
  const [confirm, setConfirm] = useState<string>();
  const id = plan.externalId;
  const { busy, result, run, clear } = usePlanAction(workspaceId, id, refresh, setDetail, receipt);
  const step = plan.nextStepId;
  const key = [step, plan.expectedBaseSha, plan.controlVersion].join('/');
  const toggle = useRef<HTMLButtonElement>(null);
  const start = useRef<HTMLButtonElement>(null);
  const openApproval = useRef(false);
  useLayoutEffect(() => {
    if (openApproval.current && confirm !== key) {
      const target = start.current ?? toggle.current;
      target?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: 'nearest' });
    }
    openApproval.current = confirm === key;
  }, [key, confirm]);
  const previous = useRef(reveal);
  useEffect(() => {
    if (previous.current === reveal) return;
    previous.current = reveal;
    if (reveal?.id !== id) return;
    setExpanded(true);
    setConfirm(undefined);
    toggle.current?.focus({ preventScroll: true });
    toggle.current?.scrollIntoView({ block: 'center' });
  }, [reveal, id]);
  useEffect(() => { setConfirm(undefined); }, [key]);
  useEffect(() => {
    if (!expanded || receipt) return;
    const controller = new AbortController();
    setError(false);
    setDetail(undefined);
    void apiClient.getPlan(workspaceId, id, controller.signal).then(res => {
      if (controller.signal.aborted) return;
      if (!matchesPlan(res, workspaceId, id)) setError(true);
      else setDetail(res);
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [expanded, receipt, workspaceId, id, key, plan.status, plan.completed, plan.activeStepId]);
  const cancel = () => setConfirm(undefined);
  const blocker = planBlocker(plan.blockers);
  return <div className="space-y-2 px-4 py-3 text-xs text-[var(--text-secondary)]">
    <button type="button" ref={toggle} className="focus-ring block w-full rounded-sm text-left" aria-expanded={expanded}
      onClick={() => { setExpanded(!expanded); setError(false); setConfirm(undefined); }} data-testid={(records ? 'record-plan-' : 'delivery-plan-') + id}>
      <span className="flex items-start gap-1.5 text-[0.8125rem] font-medium leading-snug text-[var(--text-primary)]">
        <ChevronRight className={'mt-0.5 size-3.5 shrink-0 ' + (expanded ? 'rotate-90' : '')} aria-hidden />
        <span className={expanded ? 'whitespace-pre-wrap' : 'line-clamp-2'}>{plan.goal}</span>
      </span>
      <span className={'mt-2 flex flex-wrap items-center justify-between gap-1 ' + small}>
        {records && <code>{id}</code>}
        <span>{t('order.home.progress', { done: plan.completed, total: plan.total })}</span>
        <span>{t(plan.paused ? 'order.home.paused' : plan.status === 'completed' ? 'order.home.planDone' :
          plan.autoAdvanceOnMerge ? 'order.home.auto' : 'order.home.manual')}</span>
      </span>
      <span className="mt-1.5 flex gap-1" aria-hidden>{Array.from({ length: plan.total }, (_, i) =>
        <span key={i} className={'h-1 min-w-0 flex-1 rounded-full ' + (i < plan.completed ? 'bg-emerald-600 dark:bg-emerald-400' :
          i === plan.completed && plan.activeStepId ? 'bg-[var(--accent-fg)]' : 'bg-[var(--border-default)]')} />)}</span>
    </button>
    {plan.status === 'blocked' && !plan.paused && <p className={amber}>{t(blocker)}</p>}
    {error && <p role="alert" className={amber}>{t('order.records.error')}</p>}
    {result?.state === 'recovered' && <p data-testid="plan-recovered" role="status" className={green}>
      {t('stepId' in result.expected ? 'plan.step.recovered' : 'plan.step.stateRecovered')}
    </p>}
    {result?.state === 'absent' && <p role="alert" className={amber}>{t('plan.step.absent')}</p>}
    {result?.state === 'changed' && <p role="alert" className={amber}>{t('plan.step.changed')}</p>}
    {busy ? <p role="status" className={small}>{t('plan.step.checking')}</p>
      : result?.state === 'uncertain' ? <div className="space-y-1.5">
        <p role="alert" className={amber}>{t('order.home.planFailed')}</p>
        <button type="button" className={outline} data-testid="plan-recheck" onClick={() => void run()}>
          {t('plan.step.recheck')}
        </button>
      </div>
      : step && confirm === key ? <PlanStepConfirmation workspaceId={workspaceId} plan={plan} onCancel={cancel}
        onConfirm={preview => {
          cancel();
          void run({ action: 'advance', stepId: step, baseSha: plan.expectedBaseSha,
            expectedControlVersion: preview.controlVersion, previewStamp: preview.stamp });
        }} />
      : <div className="flex flex-wrap gap-1">
        {step && <button type="button" ref={start} className={soft} onClick={() => { clear(); setConfirm(key); }} data-testid="plan-advance">
          <Play className="size-3" aria-hidden />{t('order.home.next')}
        </button>}
        {(expanded || plan.completed > 0) && <button type="button" className={soft} aria-haspopup="dialog"
          data-testid={'plan-evidence-' + id} onClick={() => setEvidence(true)}>
          <FileCheck2 className="size-3.5" aria-hidden />{t('plan.evidence.title')}
        </button>}
        {(expanded || plan.paused) && plan.status !== 'completed' &&
          <button type="button" className={outline} onClick={() => void run({
            action: plan.paused ? 'resume' : 'pause', expectedControlVersion: plan.controlVersion,
          })} data-testid="plan-pause">
            {plan.paused ? <Play className="size-3" aria-hidden /> : <Pause className="size-3" aria-hidden />}
            {t(plan.paused ? 'order.home.resume' : 'order.home.pause')}
          </button>}
      </div>}
    {evidence && <PlanEvidenceDialog workspaceId={workspaceId} id={id} onClose={() => setEvidence(false)}
      openTask={taskId => { setEvidence(false); openTask(taskId); }} />}
    {expanded && confirm !== key && <>
      {plan.status !== 'completed' && <p className={small}>{t(plan.paused ? 'order.home.resumeHint' : 'order.home.pauseHint')}</p>}
      {!records && <code className={small}>{id}</code>}
      {!detail && !error && <p role="status">{t('common.loading')}</p>}
      {detail && <ol className="space-y-1.5">
        {detail.steps.map((s, index) => <li key={s.externalId} className="space-y-1 border-l-2 border-[var(--border-default)] pl-2">
          {s.taskId ? <button type="button" className="focus-ring rounded text-left font-medium text-[var(--accent-fg)] hover:underline"
            onClick={() => openTask(s.taskId!)}>{index + 1}. {s.goal} <ArrowUpRight aria-hidden className="inline size-3" /></button>
            : <span>{index + 1}. {s.goal}</span>}
          <p className={small}><code>{s.externalId}</code> · {t(s.status === 'pending' ? 'order.status.waiting' :
            s.status === 'eligible' ? 'order.home.planReady' : `order.status.${s.status}`)}</p>
          {!!s.dependsOn.length && <p className={small}>{t('order.predecessors')} · {s.dependsOn.join(', ')}</p>}
        </li>)}
      </ol>}
    </>}
  </div>;
}
