import { useCallback, useEffect, useRef } from 'react';
import { LayoutDashboard, RefreshCw } from 'lucide-react';
import { fullOrderSha, summarizePlan, type WorkspaceConfig } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n } from '../../i18n';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { BackToInbox } from '../common/BackToInbox';
import { Plan } from './PlanPanel';
import { useLiveDelivery } from './useDelivery';
import { amber, outline, panel, small, soft } from './styles';

/** Read by ID. A plan can be well beyond the overview and search result limits. */
export function InboxPlan({ workspace, planId, itemId, inactive, opening, missing, openTask, cancelOpening, onBack }: {
  workspace: WorkspaceConfig;
  planId: string;
  itemId: string;
  inactive: boolean;
  opening: boolean;
  missing: boolean;
  openTask: (id: string) => void;
  cancelOpening: () => void;
  onBack: () => void;
}) {
  const { t } = useI18n();
  const title = useRef<HTMLHeadingElement>(null);
  const workspaceId = workspace.id;
  const read = useCallback(async (signal: AbortSignal) => {
    const value = await apiClient.getPlan(workspaceId, planId, signal);
    if (value?.workspaceId !== workspaceId || value.externalId !== planId || !Array.isArray(value.steps) ||
        !Array.isArray(value.blockers) || !fullOrderSha(value.expectedBaseSha)) throw new Error('PLAN_CHANGED');
    return value;
  }, [workspaceId, planId]);
  const { data, refresh, busy, error } = useLiveDelivery(workspaceId, read);
  useEffect(() => { title.current?.focus(); }, [planId]);
  return <section className="@container flex-1 overflow-y-auto overscroll-contain bg-[var(--bg-app)] [overflow-wrap:anywhere]"
    aria-labelledby="inbox-plan-title" data-testid="inbox-plan" inert={inactive} onKeyDown={e => {
      if (e.key !== 'Escape' || inactive || e.defaultPrevented || isImeComposingEvent(e.nativeEvent)) return;
      e.preventDefault();
      onBack();
    }}>
    <div className="mx-auto max-w-[46rem] space-y-3 px-3 py-3 @[36rem]:p-6 @[62rem]:p-9">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <BackToInbox workspaceId={workspaceId} itemId={itemId} onLeave={open => { cancelOpening(); open(); }} />
        <button className={soft} type="button" onClick={onBack} data-testid="inbox-plan-home">
          <LayoutDashboard aria-hidden className="size-3.5" />{t('order.home.title')}
        </button>
      </div>
      <header className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <p className={small}>{workspace.name}</p>
          <h2 ref={title} id="inbox-plan-title" tabIndex={-1} className="text-base font-semibold text-[var(--text-primary)] outline-none">
            {t('order.home.plans')}
          </h2>
        </div>
        <button className={outline} type="button" aria-disabled={busy} onClick={refresh} aria-label={t('common.refresh')}>
          <RefreshCw aria-hidden className={'size-3.5 ' + (busy ? 'motion-safe:animate-spin' : '')} />
        </button>
      </header>
      {(busy && !data || opening) && <p role="status" className={small}>{t('common.loading')}</p>}
      {(error || missing) && <p role="alert" className={'text-sm ' + amber}>{t(error ? 'order.records.error' : 'order.home.taskFailed')}</p>}
      {data && <div className={panel}>
        <Plan plan={summarizePlan(data)} receipt={data} workspaceId={workspaceId} openTask={openTask} refresh={refresh} />
      </div>}
    </div>
  </section>;
}
