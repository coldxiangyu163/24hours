import { useEffect, useId, useRef, useState } from 'react';
import { Activity, Plus, Trash2 } from 'lucide-react';
import { MAX_ORDER_CRITERIA, validOrderId, type WorkspaceConfig } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { criterionIssue, emptyCriterion, pathsFromLines, type CriterionField, type CriterionFields, type MetricFields } from './criteria';
import { FileScope } from './FileScope';
import { amber, field, outline, small, soft } from './styles';
import type { OrderFormState } from './useOrderForm';

export type MissingControl = { orderId: string; criterionId: string; path: string };

export function CriteriaEditor({ state, workspace, prefix, invalid, missing }: {
  state: OrderFormState; workspace: WorkspaceConfig; prefix?: string; invalid: boolean; missing?: MissingControl;
}) {
  const { t } = useI18n();
  const { form, checks, update } = state;
  const rows = form.criteria;
  const errorId = useId();
  const list = useRef<HTMLDivElement>(null);
  const added = useRef(false);
  const [removing, setRemoving] = useState<string>();
  const problem = invalid && (missing?.orderId === form.externalId.trim()
    ? { index: rows.findIndex(c => c.id === missing.criterionId), field: 'paths', message: 'order.criterion.missing' as const }
    : criterionIssue(rows, checks, pathsFromLines(form.paths)));
  useEffect(() => {
    if (!added.current) return;
    added.current = false;
    list.current?.querySelectorAll<HTMLTextAreaElement>('textarea[data-condition]')[rows.length - 1]?.focus();
  }, [rows.length]);
  const add = () => {
    if (rows.length >= MAX_ORDER_CRITERIA) return;
    let num = rows.length + 1;
    while (rows.some(row => row.id === 'result-' + num)) num++;
    added.current = true;
    setRemoving(undefined);
    update({ criteria: [...rows, emptyCriterion(checks.length === 1 ? checks[0]!.id : '', 'result-' + num)] });
  };
  return <div ref={list} className="space-y-2" data-testid="criteria-editor">
    {rows.map((row, i) => {
      const suffix = i ? '-' + i : '';
      const metric = row.metric;
      const edit = (patch: Partial<CriterionFields>) => {
        setRemoving(undefined);
        update({ criteria: rows.map(c => c.id === row.id ? { ...c, ...patch } : c) });
      };
      const measure = (changes: Partial<MetricFields>) => edit({ metric: {
        enabled: true, key: '', comparison: 'at_most', target: '', unit: '', paths: '', ...metric, ...changes,
      } });
      const attrs = (key: CriterionField) => problem && problem.index === i && problem.field === key
        ? { 'aria-invalid': true, 'aria-describedby': errorId } : {};
      const message = (key: CriterionField) => problem && problem.index === i && problem.field === key &&
        <p role="alert" id={errorId} className={amber + ' text-xs leading-snug'}>
          {t(problem.message)} {missing && key === 'paths' && <code>{missing.path}</code>}
        </p>;
      return <fieldset key={row.id} className="min-w-0 space-y-2.5 rounded-lg border border-[var(--border-default)] p-3 @max-[22rem]:p-2">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <label htmlFor={errorId + '-' + i}>{t('order.compose.acceptance')}{rows.length > 1 && ' ' + (i + 1)}</label>
          {rows.length > 1 && <button type="button" className={soft + ' -my-1'} data-testid={'criterion-remove-' + i}
            aria-label={t('order.criterion.remove', { n: i + 1 })} title={t('order.criterion.remove', { n: i + 1 })}
            onClick={() => setRemoving(row.id)}><Trash2 aria-hidden className="size-3.5" /></button>}
        </div>
        {removing === row.id && <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <p role="alert" className={amber}>{t('order.criterion.ask', { n: i + 1 })}</p>
          <button type="button" className={soft} onClick={() => setRemoving(undefined)}>{t('common.cancel')}</button>
          <button type="button" className={outline} data-testid="criterion-remove-confirm" onClick={() => {
            setRemoving(undefined);
            update({ criteria: rows.filter(c => c.id !== row.id) });
          }}>{t('order.criterion.remove', { n: i + 1 })}</button>
        </div>}
        <textarea id={errorId + '-' + i} data-condition {...attrs('description')} data-testid={'compose-standard' + suffix}
          className={field + ' block'} rows={2} placeholder={t('order.compose.acceptanceHint')}
          value={row.description} onChange={e => edit({ description: e.target.value })} />
        {message('description')}
        <label className="flex flex-col gap-1.5">
          <span>{t('order.compose.check')}</span>
          <select {...attrs('checkId')} data-testid={'compose-check' + suffix} className={field}
            value={checks.some(c => c.id === row.checkId) ? row.checkId : ''} onChange={e => edit({ checkId: e.target.value })}>
            <option value="" disabled>{t('order.compose.chooseCheck')}</option>
            {checks.map(c => <option value={c.id} key={c.id}>{c.name} · {c.id}</option>)}
          </select>
        </label>
        {message('checkId')}
        <label className="flex min-h-7 cursor-pointer items-center gap-2 leading-snug">
          <input type="checkbox" className="size-3.5 shrink-0 accent-[var(--accent)]" checked={!!metric?.enabled}
            data-testid={'criterion-metric-' + i} onChange={e => measure({ enabled: e.target.checked })} />
          <span>{t('order.criterion.measure')}</span>
          <Activity className="size-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden />
        </label>
        {metric?.enabled && <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
          <p className={small}>{t('order.criterion.how')}</p>
          <label className="block space-y-1">
            <span>{t('order.criterion.key')}</span>
            <input {...attrs('key')} className={field + ' font-mono-code'} data-testid={'metric-key-' + i}
              spellCheck={false} placeholder="incorrect_titles" value={metric.key} onChange={e => measure({ key: e.target.value })} />
          </label>
          {message('key')}
          <div className="grid gap-2 @[21rem]:grid-cols-[1.25fr_1fr_1fr]">
            <label className="block min-w-0 space-y-1">
              <span>{t('order.criterion.compare')}</span>
              <select className={field} data-testid={'metric-operator-' + i} value={metric.comparison}
                onChange={e => measure({ comparison: e.target.value === 'at_most' ? 'at_most' : 'at_least' })}>
                <option value="at_most">{t('order.criterion.atMost')}</option>
                <option value="at_least">{t('order.criterion.atLeast')}</option>
              </select>
            </label>
            <label className="block min-w-0 space-y-1">
              <span>{t('order.criterion.target')}</span>
              <input {...attrs('target')} className={field} data-testid={'metric-target-' + i} inputMode="decimal"
                placeholder="0" value={metric.target} onChange={e => measure({ target: e.target.value })} />
            </label>
            <label className="block min-w-0 space-y-1">
              <span>{t('order.criterion.unit')}</span>
              <input {...attrs('unit')} className={field} data-testid={'metric-unit-' + i}
                placeholder={t('order.criterion.unitsHint')} value={metric.unit} onChange={e => measure({ unit: e.target.value })} />
            </label>
          </div>
          {message('target')}{message('unit')}
          <div className="space-y-1 rounded-md bg-[var(--bg-app)] px-2.5 py-2 text-xs">
            <p className={small}>{t('order.criterion.example')}</p>
            <code className="block [overflow-wrap:anywhere]">24H_METRIC {validOrderId(metric.key.trim()) ? metric.key.trim() : 'incorrect_titles'} 3</code>
          </div>
          <FileScope ws={workspace} prefix={prefix} value={metric.paths} protectedFiles testId={'metric-files-' + i}
            invalid={attrs('paths')['aria-describedby']} update={paths => measure({ paths })} />
          {message('paths')}
          <p className={small}>{t('order.criterion.lock')}</p>
        </div>}
      </fieldset>;
    })}
    {rows.length < MAX_ORDER_CRITERIA && <button type="button" className={soft} onClick={add} data-testid="criterion-add">
      <Plus className="size-3.5" aria-hidden />{t('order.criterion.add')}
    </button>}
  </div>;
}
