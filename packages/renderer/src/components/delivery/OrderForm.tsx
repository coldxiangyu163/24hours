import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ArrowUpRight, Search } from 'lucide-react';
import { validOrderPath, type PaneConfig, type ResourceReport, type WorkspaceConfig } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { memberRef, same, type OrderFormState } from './useOrderForm';
import { amber, field, outline, small, soft } from './styles';

function FileScope({ ws, prefix, value, update, invalid }: {
  ws: WorkspaceConfig; prefix?: string; value: string; update: (value: string) => void; invalid?: string;
}) {
  const { t } = useI18n();
  const input = useRef<HTMLTextAreaElement>(null);
  const [matches, setMatches] = useState<string[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const term = value.split('\n').at(-1)?.trim() ?? '';
  const query = prefix && term.startsWith(prefix) ? term.slice(prefix.length) : term;
  useEffect(() => {
    setMatches([]);
    setUnavailable(false);
    if (prefix === undefined || query.length < 2) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void apiClient.searchWorkspaceFiles(ws.id, { q: query, limit: 6, signal: controller.signal }).then(response => {
        if (controller.signal.aborted || response.workspaceId !== ws.id || response.query !== query) return;
        const used = new Set(value.split('\n').map(line => line.trim()));
        setMatches(response.matches.map(m => prefix + m.path).filter(file => !used.has(file) && validOrderPath(file)));
      }).catch(() => { if (!controller.signal.aborted) setUnavailable(true); });
    }, 180);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [ws.id, prefix, query, value]);
  return <div className="space-y-1.5">
    <label className="flex flex-col gap-1.5">
      <span>{t('order.compose.files')}</span>
      <textarea rows={2} ref={input} className={field + ' font-mono-code'} value={value}
        aria-invalid={!!invalid} aria-describedby={invalid} data-testid="compose-files" spellCheck={false} maxLength={51300} placeholder={t('order.compose.filesHint')}
        onChange={e => update(e.target.value)} />
    </label>
    {unavailable && <p role="status" className={small}>{t('order.compose.fileError')}</p>}
    {!!matches.length && <div role="group" aria-label={t('order.compose.pick')}
      className="divide-y divide-[var(--border-subtle)] rounded-md border border-[var(--border-default)] bg-[var(--bg-app)]">
      {matches.map(file => <button key={file} type="button" data-testid="compose-file"
        onClick={() => { update(value.slice(0, value.lastIndexOf('\n') + 1) + file + '\n'); input.current?.focus(); }}
        className="focus-ring-inset flex min-h-8 w-full items-center gap-2 px-2.5 py-1 text-left hover:bg-[var(--bg-hover)] pointer-coarse:min-h-10">
        <Search aria-hidden className="size-3 shrink-0 text-[var(--text-muted)]" /><code className="min-w-0">{file}</code>
      </button>)}
    </div>}
  </div>;
}

export function OrderForm({ state, workspace, headSha, repositoryPrefix, resources, goalRef, disabled, onClose, error, step, afterGoal }: {
  step?: 'initial' | 'next'; afterGoal?: ReactNode; state: OrderFormState; workspace: WorkspaceConfig; headSha?: string; error?: TranslationKey; repositoryPrefix?: string;
  resources?: ResourceReport; goalRef: RefObject<HTMLTextAreaElement | null>; disabled: boolean; onClose: () => void;
}) {
  const { t } = useI18n();
  const { form, setup, developers, reviewers, advisors, checks, update } = state;
  const ref = useRef<HTMLFieldSetElement>(null);
  const issueId = useId();
  const target = !error ? '' : error === 'order.compose.invalidId' || error === 'plan.edit.duplicate' ? 'id' : error === 'order.compose.invalidFiles' ? 'paths' :
    error === 'order.compose.selection' ? 'team' : !form.goal.trim() || error === 'order.compose.goalLength' ? 'goal' : !form.paths.trim() ? 'paths' :
      !form.description.trim() ? 'condition' : 'check';
  const attrs = (field: string) => target === field ? { 'aria-invalid': true, 'aria-describedby': issueId } : {};
  const message = (field: string) => error && target === field &&
    <p className={amber + ' text-xs leading-snug'} role="alert" id={issueId}>{t(error)}</p>;
  useEffect(() => {
    if (!error) return;
    const control = ref.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    control?.focus({ preventScroll: true });
    control?.scrollIntoView?.({ block: 'center' });
  }, [error]);
  const settings = useAppStore(s => s.openSettingsTab);
  const name = (p: PaneConfig) => {
    const m = resources?.members.find(r => r.paneId === p.id && r.adapterId === p.adapterId);
    const block = m?.blockers[0];
    const suggested = m && resources?.recommended[m.role] === p.id;
    return [p.name, p.adapterId, p.model, workspace.panes.filter(o => o.name === p.name).length > 1 ? p.id : undefined,
      block ? t(`order.home.block.${block}`) : suggested ? t('order.home.suggested') : undefined].filter(Boolean).join(' · ');
  };
  const list = (role: 'developer' | 'advisor', choices: PaneConfig[]) => (
    <label className="flex min-w-0 flex-col gap-1.5">
      <span>{t(role === 'advisor' ? 'order.synthesis' : 'order.owner')}</span>
      <select {...(role === 'developer' ? attrs('team') : {})} className={field} value={choices.find(p => same(p, form[role]))?.id ?? ''} data-testid={'compose-' + role}
        onChange={e => {
          const selected = choices.find(p => p.id === e.target.value);
          update({ [role]: selected ? memberRef(selected) : undefined });
        }}>
        <option value="" disabled>{t('order.compose.eligible')}</option>
        {choices.map(p => <option key={p.id} value={p.id}>{name(p)}</option>)}
      </select>
    </label>
  );
  const changedSeats = form.reviewers.some(r => !reviewers.some(p => same(p, r))) ||
    state.requireAll && reviewers.length !== form.reviewers.length;
  return <fieldset ref={ref} disabled={disabled} className="min-w-0 space-y-3.5 text-xs font-medium text-[var(--text-secondary)]" data-testid="order-form">
    {!state.ready && <div className="space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 leading-relaxed" data-testid="compose-setup">
      <p className={amber}>{t('order.compose.ready')}</p>
      {setup.repo && <p>{t('order.intake.invalidRepo')}</p>}
      {setup.checks && <p>{t('order.compose.noChecks')}</p>}
      {setup.team && <p>{t('order.compose.missingTeam')}</p>}
      {setup.advisor && <p>{t('order.compose.noAdvisor')}</p>}
      <div className="flex flex-wrap gap-1.5">
        {(setup.repo || setup.checks) && <button type="button" className={outline} data-testid="compose-policy"
          onClick={() => { onClose(); settings('policy'); }}>{t('order.compose.policy')} <ArrowUpRight className="size-3" aria-hidden /></button>}
        {(setup.team || setup.advisor) && <button type="button" className={outline} data-testid="compose-team"
          onClick={() => { onClose(); settings('squad'); }}>{t('order.compose.team')} <ArrowUpRight className="size-3" aria-hidden /></button>}
      </div>
    </div>}
    {!step && state.saved && state.dirty && <p role="status" className={small}>{t('order.compose.recover')}</p>}
    <label className="flex flex-col gap-1.5">
      <span>{t(step ? 'plan.edit.stepGoal' : 'order.compose.goal')}</span>
      <textarea className={field + ' text-[0.8125rem] leading-relaxed'} rows={step ? 2 : 3} ref={goalRef} {...attrs('goal')} data-testid="compose-goal"
        maxLength={step === 'initial' ? undefined : 1500} placeholder={t(step === 'initial' ? 'plan.edit.stepHint' : 'order.compose.goalHint')} value={form.goal} onChange={e => update({ goal: e.target.value })} />
    </label>
    {message('goal')}
    {afterGoal}
    <FileScope invalid={target === 'paths' ? issueId : undefined} ws={workspace} prefix={repositoryPrefix} value={form.paths} update={paths => update({ paths })} />
    {message('paths')}
    <div className="space-y-2.5 rounded-lg border border-[var(--border-default)] p-3">
      <label className="flex flex-col gap-1.5">
        <span>{t('order.compose.acceptance')}</span>
        <textarea className={field} rows={2} {...attrs('condition')} data-testid="compose-standard" maxLength={500}
          placeholder={t('order.compose.acceptanceHint')} value={form.description} onChange={e => update({ description: e.target.value })} />
      </label>
      {message('condition')}
      <label className="flex flex-col gap-1.5">
        <span>{t('order.compose.check')}</span>
        <select {...attrs('check')} data-testid="compose-check" className={field} value={checks.some(c => c.id === form.checkId) ? form.checkId : ''}
          onChange={e => update({ checkId: e.target.value })}>
          <option value="" disabled>{t('order.compose.chooseCheck')}</option>
          {checks.map(c => <option value={c.id} key={c.id}>{c.name} · {c.id}</option>)}
        </select>
      </label>
      {message('check')}
    </div>
    <div className="grid gap-3 @[26rem]:grid-cols-2">
      {list('developer', developers)}
      {state.synthesis && list('advisor', advisors)}
      <fieldset className="min-w-0 space-y-1">
        <legend>{t('order.review')}</legend>
        {reviewers.map(p => <label key={p.id} className="flex min-h-7 items-center gap-2 py-1 font-normal pointer-coarse:min-h-10">
          <input type="checkbox" className="size-3.5 shrink-0 accent-[var(--accent)]" checked={form.reviewers.some(r => same(p, r))}
            data-testid={'compose-review-' + p.id} disabled={state.requireAll}
            onChange={e => {
              const active = form.reviewers.filter(r => reviewers.some(m => same(m, r)) && !same(p, r));
              update({ reviewers: e.target.checked ? [...active, memberRef(p)] : active });
            }} />
          <span className="min-w-0">{name(p)}</span>
        </label>)}
        {changedSeats && <button type="button" className={soft} onClick={() => update({ reviewers: reviewers.map(memberRef) })}>
          {t('order.compose.reselect')}
        </button>}
      </fieldset>
    </div>
    {message('team')}
    <p className={small}>{t('order.compose.chosen')}</p>
    <label className="flex flex-col gap-1.5">
      <span>{t(step ? 'plan.edit.stepId' : 'order.compose.id')}</span>
      <input {...attrs('id')} data-testid="compose-external-id" className={field + ' font-mono-code'} maxLength={120} value={form.externalId}
        spellCheck={false} onChange={e => update({ externalId: e.target.value })} />
    </label>
    {message('id')}
    {!step && <p className={small}>{workspace.defaultBranch} · <code>{form.baseSha ?? headSha}</code></p>}
    {!step && state.stale && <div className={amber} role="alert">{t('order.compose.stale')}
      {headSha && <button type="button" className={soft} onClick={() => update({ baseSha: headSha })}>
        {t('order.memory.newTarget', { sha: headSha.slice(0, 8) })}
      </button>}
    </div>}
    {state.draft.volatileOnly && <p className={amber} role="status">{t('board.draft.volatile')}</p>}
  </fieldset>;
}
