import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { ArrowDown, ArrowUp, CheckCircle2, ListPlus, Plus, Trash2 } from 'lucide-react';
import { MAX_PLAN_STEPS, type ResourceReport, type WorkspaceConfig } from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import { parseBatchTaskLines } from '../board/BatchTaskChecklist';
import type { MissingControl } from './CriteriaEditor';
import { OrderForm } from './OrderForm';
import { amber, field, green, outline, small, soft } from './styles';
import type { PlanFormState } from './usePlanForm';

type Props = {
  missing?: MissingControl; editor: PlanFormState; workspace: WorkspaceConfig; headSha?: string; repositoryPrefix?: string;
  resources?: ResourceReport; goalRef: RefObject<HTMLTextAreaElement | null>; disabled: boolean;
  onClose: () => void; error?: TranslationKey;
};

export function PlanEditor({ editor, workspace, headSha, repositoryPrefix, resources, goalRef, disabled, onClose, error, missing }: Props) {
  const { t } = useI18n();
  const { plan, index, selected, step, conflict } = editor;
  const { steps, active } = plan;
  const [removing, setRemoving] = useState(false);
  const title = useRef<HTMLTextAreaElement>(null);
  const name = useRef<HTMLInputElement>(null);
  const dependencies = useRef<HTMLDivElement>(null);
  const stepsList = useRef<HTMLOListElement>(null);
  const issueId = useId();
  const prior = useRef(active);
  const overlap = conflict?.step === String(active) ? steps.findIndex(s => String(s.key) === conflict.prior) : -1;
  const lines = steps.length === 1 ? parseBatchTaskLines(step.form.goal) : [];
  const completed = steps.filter((_, i) => !editor.issue(i)).length;
  const dependent = steps.findIndex(s => s === editor.dependent);
  const fieldError = error?.startsWith('order.compose.') || error?.startsWith('order.criterion.') || error === 'plan.edit.duplicate' ? error : undefined;
  const goalMissing = error === 'plan.edit.missingGoal';
  const badId = error === 'plan.edit.invalidId';
  const nameOf = (i: number) => steps[i]!.fields.goal.trim() || t('plan.edit.untitled');
  useEffect(() => {
    const changed = prior.current !== active;
    prior.current = active;
    if (changed) setRemoving(false);
    const target = goalMissing ? goalRef.current : badId ? name.current :
      error === 'plan.edit.overlap' ? dependencies.current : changed && !fieldError ? title.current : null;
    if (target) {
      target.focus({ preventScroll: true });
      target.scrollIntoView?.({ block: 'center' });
    }
  }, [active, badId, error, fieldError, goalMissing, goalRef]);
  useEffect(() => {
    const list = stepsList.current;
    const current = list?.children[index] as HTMLElement | undefined;
    if (!list || !current) return;
    const area = list.getBoundingClientRect(), bounds = current.getBoundingClientRect();
    if (bounds.top < area.top || bounds.bottom > area.bottom) list.scrollTop += bounds.top - area.top;
  }, [index, active]);

  return <div className="grid items-start gap-4 text-xs text-[var(--text-secondary)] @[47rem]:grid-cols-[minmax(14rem,32%)_minmax(0,1fr)]"
    data-testid="plan-editor">
    <fieldset disabled={disabled} className="min-w-0 space-y-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-app)]/50 p-3 @max-[23rem]:p-2 @[47rem]:sticky @[47rem]:top-0">
      {editor.saved && editor.dirty && <p role="status" className={small}>{t('plan.edit.restored')}</p>}
      <label className="block space-y-1.5 font-medium">
        <span>{t('plan.edit.goal')}</span>
        <textarea ref={goalRef} className={field + ' resize-y text-[0.8125rem] leading-relaxed'} rows={2}
          placeholder={t('plan.edit.hint')} value={plan.goal} data-testid="plan-goal"
          aria-invalid={goalMissing} aria-describedby={goalMissing ? issueId : undefined}
          onChange={e => editor.change({ goal: e.target.value })} />
      </label>
      {goalMissing && <p role="alert" id={issueId} className={amber}>{t('plan.edit.missingGoal')}</p>}
      <div className="space-y-1">
        <div className="flex flex-wrap items-baseline justify-between gap-1 font-medium">
          <span>{t('plan.edit.steps')}</span>
          <span className={small + ' tabular-nums'}>{t('plan.edit.filled', { n: completed, total: steps.length })}</span>
        </div>
        <ol ref={stepsList} aria-label={t('plan.edit.steps')} className="max-h-[min(15rem,30dvh)] space-y-0.5 overflow-y-auto">
          {steps.map((s, i) => <li key={s.key}>
            <button type="button" className="focus-ring-inset flex min-h-9 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-[var(--bg-hover)] aria-[current=step]:bg-[var(--accent-soft)] aria-[current=step]:font-medium aria-[current=step]:text-[var(--accent-fg)] pointer-coarse:min-h-10"
              data-testid={'plan-step-' + i} aria-current={active === s.key ? 'step' : undefined} onClick={() => editor.focus(s.key)}>
              <span className="font-mono tabular-nums">{i + 1}</span>
              <span className="line-clamp-2 min-w-0 flex-1">{nameOf(i)}</span>
              {!editor.issue(i) && <CheckCircle2 aria-label={t('plan.edit.complete')} className={'size-3.5 shrink-0 ' + green} />}
            </button>
          </li>)}
        </ol>
        <button type="button" className={soft + ' w-full'} data-testid="plan-add" onClick={() => editor.append()}
          disabled={steps.length >= MAX_PLAN_STEPS}><Plus className="size-3.5" aria-hidden />{t('plan.edit.add')}</button>
        <p className={small}>{t(steps.length >= MAX_PLAN_STEPS ? 'plan.edit.limit' : 'plan.edit.inherit')}</p>
      </div>
      {steps.length > 1 && <label className="flex items-start gap-2 border-t border-[var(--border-subtle)] pt-3">
        <input type="checkbox" data-testid="plan-auto" className="mt-1 size-3.5 shrink-0 accent-[var(--accent)]"
          checked={editor.auto} onChange={e => editor.setAuto(e.target.checked)} />
        <span><span className="block font-medium">{t('plan.edit.auto')}</span>
          <span className={small}>{t('plan.edit.autoHint')}</span></span>
      </label>}
      <label className="block space-y-1.5"><span>{t('plan.edit.id')}</span>
        <input ref={name} spellCheck={false} className={field + ' font-mono-code'} value={plan.externalId} data-testid="plan-id"
          aria-invalid={badId} aria-describedby={badId ? issueId : undefined} onChange={e => editor.rename(e.target.value)} />
      </label>
      {badId && <p className={amber} id={issueId} role="alert">{t('plan.edit.invalidId')}</p>}
      <p className={small}>{workspace.defaultBranch} · <code title={plan.baseSha ?? headSha}>{(plan.baseSha ?? headSha)?.slice(0, 10)}</code></p>
      {editor.stale && <div className={amber} role="alert">{t('order.compose.stale')}
        {headSha && <button type="button" className={soft} onClick={() => step.update({ baseSha: headSha })}>
          {t('order.memory.newTarget', { sha: headSha.slice(0, 8) })}
        </button>}
      </div>}
    </fieldset>
    <div className="min-w-0 space-y-3">
      <fieldset disabled={disabled} className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <h3 className="text-sm font-semibold text-[var(--text-primary)]">{t('plan.edit.position', { n: index + 1, total: steps.length })}</h3>
          {steps.length > 1 && <div className="flex flex-wrap gap-1">
            {([-1, 1] as const).map(by => {
              const Icon = by === -1 ? ArrowUp : ArrowDown;
              const label = t(by === -1 ? 'plan.edit.up' : 'plan.edit.down');
              return <button type="button" key={by} className={soft + ' disabled:cursor-default'} title={label} aria-label={label}
                data-testid={by === -1 ? 'plan-up' : 'plan-down'} disabled={!editor.canMove(by)} onClick={() => editor.move(by)}>
                <Icon className="size-3.5" aria-hidden />
              </button>;
            })}
            <button type="button" className={soft} title={t('plan.edit.remove')} aria-label={t('plan.edit.remove')}
              data-testid="plan-remove" onClick={() => setRemoving(true)}><Trash2 className="size-3.5" aria-hidden /></button>
          </div>}
        </div>
        {removing && <div className="flex flex-wrap items-center justify-end gap-1 rounded-md bg-[var(--bg-elevated)] p-2">
          <p role="alert" className={'basis-full ' + amber}>{dependent >= 0 ? t('plan.edit.requiredBy', { n: dependent + 1 }) : t('plan.edit.confirmRemove')}</p>
          <button type="button" className={soft} onClick={() => setRemoving(false)}>{t('common.cancel')}</button>
          <button type="button" className={outline} data-testid="plan-remove-confirm" onClick={() => {
            setRemoving(false);
            if (dependent >= 0) editor.focus(steps[dependent]!.key);
            else editor.remove();
          }}>{t(dependent >= 0 ? 'plan.edit.inspectDependency' : 'plan.edit.remove')}</button>
        </div>}
        {index > 0 && <div className="focus-ring space-y-1.5 rounded-md" tabIndex={-1} ref={dependencies}>
          <h4 className="font-medium">{t('order.predecessors')}</h4>
          <div className="max-h-32 overflow-y-auto">
            {steps.slice(0, index).map((s, i) => <label key={s.key} className="flex min-h-7 cursor-pointer items-start gap-2 py-1">
              <input type="checkbox" checked={selected.after.includes(s.key)} data-testid={'plan-after-' + i}
                className="mt-0.5 size-3.5 shrink-0 accent-[var(--accent)]" onChange={() => editor.toggleDependency(s.key)} />
              <span className="line-clamp-2">{i + 1}. {nameOf(i)}</span>
            </label>)}
          </div>
          {overlap >= 0 && conflict && <p role="alert" data-testid="plan-overlap" className={amber}>
            {t('plan.edit.overlap', { n: overlap + 1, path: conflict.path })}
          </p>}
        </div>}
      </fieldset>
      <OrderForm key={active} step={steps.length === 1 ? 'initial' : 'next'} state={step} workspace={workspace} headSha={headSha} repositoryPrefix={repositoryPrefix}
        resources={resources} goalRef={title} disabled={disabled} error={fieldError} missing={missing} onClose={onClose}
        afterGoal={lines.length > 1 && (lines.length <= MAX_PLAN_STEPS && lines.every(line => line.length <= 1500) ?
          <button type="button" className={soft} data-testid="plan-split" onClick={() => editor.split(lines)}>
            <ListPlus className="size-3.5" aria-hidden />{t('plan.edit.split', { n: lines.length })}
          </button> : <p role="alert" data-testid="plan-paste-limit" className={amber}>{t('plan.edit.limit')}</p>)} />
      <div className="flex flex-wrap items-center justify-end gap-2">
        {index > 0 && <button type="button" disabled={disabled} className={soft} data-testid="plan-prev"
          onClick={() => editor.focus(steps[index - 1]!.key)}>{t('plan.edit.previous')}</button>}
        {index + 1 < steps.length ? <button type="button" disabled={disabled} className={outline} data-testid="plan-next"
          onClick={() => editor.focus(steps[index + 1]!.key)}>{t('plan.edit.next')}</button> :
          steps.length < MAX_PLAN_STEPS && <button type="button" disabled={disabled} className={outline}
            data-testid="plan-append" onClick={() => editor.append()}><Plus aria-hidden className="size-3.5" />{t('plan.edit.add')}</button>}
      </div>
    </div>
  </div>;
}
