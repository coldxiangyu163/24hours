import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, ChevronRight, Pause, Play, Plus } from 'lucide-react';
import type { DeliveryPlan, PlanReceipt } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n } from '../../i18n';
import { planBlocker } from '../../utils/delivery';
import { amber, heading, outline, panel, primary, small, soft } from './styles';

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
  const [expanded, setExpanded] = useState(!!receipt);
  const [fetched, setDetail] = useState<PlanReceipt>();
  const detail = receipt ?? fetched;
  const [error, setError] = useState(false);
  const [confirm, setConfirm] = useState<string>();
  const [busy, setBusy] = useState(false);
  const id = plan.externalId;
  const step = plan.nextStepId;
  const key = [step, plan.expectedBaseSha, plan.controlVersion].join('/');
  const toggle = useRef<HTMLButtonElement>(null);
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
    let active = true;
    setDetail(undefined);
    void apiClient.getPlan(workspaceId, id).then(res => {
      if (!active) return;
      if (res.externalId !== id || res.workspaceId !== workspaceId || !Array.isArray(res.steps)) setError(true);
      else setDetail(res);
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [expanded, receipt, workspaceId, id, key, plan.status, plan.completed, plan.activeStepId]);
  const manage = async (action: 'pause' | 'resume' | 'advance') => {
    if (busy || action === 'advance' && (!step || confirm !== key)) return;
    setBusy(true);
    setError(false);
    setConfirm(undefined);
    try {
      const expectedControlVersion = plan.controlVersion;
      const next = await apiClient.managePlan(workspaceId, id, action === 'advance'
        ? { action, stepId: step!, baseSha: plan.expectedBaseSha, expectedControlVersion } : { action, expectedControlVersion });
      if (next.externalId !== id || next.workspaceId !== workspaceId) throw new Error('PLAN_CHANGED');
      setDetail(next);
    } catch { setError(true); }
    finally { setBusy(false); refresh(); }
  };
  const blocker = planBlocker(plan.blockers);
  return <div className="space-y-2 px-4 py-3 text-xs text-[var(--text-secondary)]">
    <button type="button" ref={toggle} className="focus-ring block w-full rounded-sm text-left" aria-expanded={expanded}
      onClick={() => { setExpanded(!expanded); setError(false); setConfirm(undefined); }} data-testid={(records ? 'record-plan-' : 'delivery-plan-') + id}>
      <span className="flex items-start gap-1.5 text-[0.8125rem] font-medium leading-snug text-[var(--text-primary)]">
        <ChevronRight className={'mt-0.5 size-3.5 shrink-0 ' + (expanded ? 'rotate-90' : '')} aria-hidden />{plan.goal}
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
    {error && <p role="alert" className={amber}>{t('order.home.planFailed')}</p>}
    {step && confirm === key ? <div className="space-y-1.5">
      <p>{t('order.home.confirmNext', { step, sha: plan.expectedBaseSha.slice(0, 8) })}</p>
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className={primary} disabled={busy} onClick={() => void manage('advance')} data-testid="plan-advance-confirm">{t('order.send')}</button>
        <button type="button" className={outline} onClick={() => setConfirm(undefined)}>{t('common.cancel')}</button>
      </div>
    </div> : <div className="flex flex-wrap gap-1">
      {step && <button type="button" className={soft} disabled={busy} onClick={() => setConfirm(key)} data-testid="plan-advance">
        <Play className="size-3" aria-hidden />{t('order.home.next')}
      </button>}
      {(expanded || plan.paused) && plan.status !== 'completed' &&
        <button type="button" className={outline} disabled={busy} onClick={() => void manage(plan.paused ? 'resume' : 'pause')} data-testid="plan-pause">
          {plan.paused ? <Play className="size-3" aria-hidden /> : <Pause className="size-3" aria-hidden />}
          {t(plan.paused ? 'order.home.resume' : 'order.home.pause')}
        </button>}
    </div>}
    {expanded && <>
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
