import { useEffect, useState } from 'react';
import { ChevronRight, Pencil, SlidersHorizontal } from 'lucide-react';
import { parseResourceUpdate, type ResourceMember, type ResourceReport } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n } from '../../i18n';
import { amber, button, field, green, heading, outline, panel, primary, small, soft } from './styles';

const tags = (text: string) => text.split(/[,，]/).map(v => v.trim()).filter(Boolean);
function localTime(iso?: string) {
  if (!iso) return '';
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function ResourceForm({ member, workspaceId, onClose, refresh }: {
  member: ResourceMember; workspaceId: string; onClose: () => void; refresh: () => void;
}) {
  const { t } = useI18n();
  const [original] = useState(member);
  const profile = original.profile;
  const [skills, setSkills] = useState(profile.skills.join(', '));
  const [channel, setChannel] = useState(profile.channel ?? '');
  const [remaining, setRemaining] = useState(profile.quota?.remaining.toString() ?? '');
  const [end, setEnd] = useState(localTime(profile.quota?.resetsAt));
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<'invalidProfile' | 'profileChanged' | 'resourceFailed'>();
  const stale = member.profile.revision !== profile.revision || member.adapterId !== original.adapterId ||
    member.profile.outdated !== profile.outdated;
  const save = async () => {
    if (saving || stale) return;
    let request;
    try {
      const quota = end || remaining ? { remaining: Number(remaining), resetsAt: new Date(end).toISOString() } : undefined;
      if (quota && (!remaining || Date.parse(quota.resetsAt) <= Date.now())) throw new Error('WINDOW');
      request = parseResourceUpdate({ expectedRevision: profile.revision, adapterId: original.adapterId,
        channel: channel.trim() || undefined, skills: tags(skills), quota });
    } catch { setProblem('invalidProfile'); return; }
    setSaving(true);
    try {
      const saved = await apiClient.editResource(workspaceId, member.paneId, request);
      if (saved.paneId !== member.paneId || saved.workspaceId !== workspaceId || saved.profile.revision !== profile.revision + 1) {
        throw new Error('PROFILE_CHANGED');
      }
      onClose();
    } catch { setProblem('resourceFailed'); }
    finally { setSaving(false); refresh(); }
  };
  return <form data-testid="resource-form" className="space-y-2.5 rounded-lg border border-[var(--border-default)] p-3"
    onSubmit={e => { e.preventDefault(); void save(); }}>
    <p className={small}>{t('order.home.profileHelp')}</p>
    <label className="flex flex-col gap-1.5"><span>{t('order.home.skill')}</span>
      <input className={field} autoFocus data-testid="profile-skills" placeholder={t('order.home.filterSkills')} value={skills} onChange={e => setSkills(e.target.value)} />
    </label>
    <label className="flex flex-col gap-1.5"><span>{t('order.home.channel')}</span>
      <input className={field} data-testid="profile-channel" value={channel} onChange={e => setChannel(e.target.value)} />
    </label>
    <label className="flex flex-col gap-1.5"><span>{t('order.home.quotaCount')}</span>
      <input className={field} type="number" min="0" step="1" data-testid="profile-remaining" value={remaining} onChange={e => setRemaining(e.target.value)} />
    </label>
    <label className="flex flex-col gap-1.5"><span>{t('order.home.quotaEnd')}</span>
      <input className={field} type="datetime-local" data-testid="profile-end" value={end} onChange={e => setEnd(e.target.value)} />
    </label>
    {(stale || problem) && <p role="alert" className={amber}>{t(stale ? 'order.home.profileChanged' : `order.home.${problem!}`)}</p>}
    <div className="flex flex-wrap justify-end gap-2">
      <button type="button" className={outline} disabled={saving} onClick={onClose}>{t('common.cancel')}</button>
      <button type="submit" className={primary} disabled={saving || stale} data-testid="profile-save">{t(saving ? 'common.loading' : 'common.save')}</button>
    </div>
  </form>;
}

export function TeamPanel({ report, refresh }: { report: ResourceReport; refresh: () => void }) {
  const { t, locale } = useI18n();
  const [filter, setFilter] = useState<{ skills: string; channel: string }>();
  const [search, setSearch] = useState('');
  const [channel, setChannel] = useState('');
  const [expanded, setExpanded] = useState('');
  const [edit, setEdit] = useState('');
  const [filtered, setFiltered] = useState<ResourceReport>();
  const [failed, setFailed] = useState(false);
  const [all, setAll] = useState(false);
  useEffect(() => {
    if (!filter) return;
    const ctrl = new AbortController();
    setFailed(false);
    void apiClient.getResources(report.workspaceId, tags(filter.skills), filter.channel || undefined, ctrl.signal).then(res => {
      if (ctrl.signal.aborted) return;
      if (res.workspaceId !== report.workspaceId || !Array.isArray(res.members)) throw new Error('PROFILE_CHANGED');
      setFiltered(res);
    }).catch(() => { if (!ctrl.signal.aborted) setFailed(true); });
    return () => ctrl.abort();
  }, [filter, report]);
  const current = filter ? filtered : report;
  const list = current?.members ?? [];
  const eligible = list.filter(m => !m.blockers.length);
  const remaining = list.length - 5;
  return (
    <section className={panel} data-testid="delivery-team">
      <h3 className={heading}>{t('order.home.availability')}
        <button type="button" className={button + ' -my-1 ml-auto text-[var(--text-muted)] hover:bg-[var(--bg-hover)]'}
          data-testid="resource-filters" aria-expanded={!!filter} aria-label={t('order.home.resources')} title={t('order.home.resources')}
          onClick={() => {
            setFilter(filter ? undefined : { skills: search, channel });
            setFiltered(undefined); setFailed(false); setAll(false);
          }}>
          <SlidersHorizontal className="size-3.5" aria-hidden />
        </button>
      </h3>
      {filter && <form className="space-y-2 px-4 py-2" onSubmit={e => {
        e.preventDefault(); setFilter({ skills: search, channel: channel.trim() }); setFiltered(undefined);
      }}>
        <input className={field} autoFocus data-testid="resource-skills" aria-label={t('order.home.skill')}
          placeholder={t('order.home.filterSkills')} value={search} onChange={e => setSearch(e.target.value)} />
        <input className={field} data-testid="resource-channel" aria-label={t('order.home.channel')}
          placeholder={t('order.home.filterChannel')} value={channel} onChange={e => setChannel(e.target.value)} />
        <div className="flex flex-wrap gap-1">
          <button type="submit" className={outline}>{t('order.home.filters')}</button>
          <button type="button" className={soft} onClick={() => { setSearch(''); setChannel(''); setFilter(undefined); setFailed(false); }}>
            {t('order.home.reset')}
          </button>
        </div>
      </form>}
      <p className={'px-4 pb-1 ' + small}>{t('order.home.resource.note')}</p>
      {failed ? <p role="alert" className={'p-4 text-xs ' + amber}>{t('order.home.resourceFailed')}</p> :
        !current ? <p role="status" className={'p-4 ' + small}>{t('common.loading')}</p> : <>
          {filter && !eligible.length && <p role="status" className={'px-4 pt-2 text-xs ' + amber}>{t('order.home.noMatch')}</p>}
          {!list.length && <p className={'p-4 ' + small}>{t('order.home.noTeam')}</p>}
          <div className="divide-y divide-[var(--border-subtle)] px-4">
            {(all || filter ? list : list.slice(0, 5)).map(m => {
              const open = expanded === m.paneId;
              const recommended = current.recommended[m.role] === m.paneId;
              const state = m.blockers[0];
              const quota = m.profile.quota;
              const tone = !state ? green : ['exhausted', 'stalled', 'restart', 'blocked', 'outdated'].includes(state) ? amber : '';
              return <div key={m.paneId} className="text-xs text-[var(--text-secondary)]">
                <button type="button" aria-expanded={open} className="focus-ring-inset block w-full space-y-1 rounded-sm py-3 text-left"
                  data-testid={'resource-' + m.paneId} onClick={() => { setExpanded(open ? '' : m.paneId); setEdit(''); }}>
                  <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                    <ChevronRight aria-hidden className={'size-3 shrink-0 ' + (open ? 'rotate-90' : '')} />
                    <span className="min-w-0 font-medium text-[var(--text-primary)]">{m.name}</span>
                    <span className={small}>{t(m.role === 'dev' ? 'order.home.dev' : 'order.home.reviewer')}</span>
                    <span className={'ml-auto text-[0.6875rem] font-medium ' + tone}>
                      {t(state ? `order.home.block.${state}` : recommended ? 'order.home.suggested' : 'order.home.available')}
                    </span>
                  </span>
                  <span className={small + ' flex flex-wrap items-center gap-x-2 pl-4'}>
                    <span>{t('order.home.load', { a: m.assigned, q: m.queued })}</span>
                    {state !== m.capacity && <span>{t(`order.home.capacity.${m.capacity}`, { n: quota?.remaining ?? 0 })}</span>}
                  </span>
                </button>
                {open && <div className="space-y-2 pb-3">
                  <p>{m.adapterId} · {m.profile.channel ?? t('order.home.unknownChannel')}</p>
                  {!!m.profile.skills.length && <p>{m.profile.skills.join(' · ')}</p>}
                  <p>{t(m.role === 'dev' ? 'order.home.returns' : 'order.home.reviews', { r: m.rework, n: m.completed })}</p>
                  {quota && <p className={small}>{t('order.home.quotaEnd')} · {new Date(quota.resetsAt).toLocaleString(locale)}</p>}
                  {m.blockers.length > 1 && <p className={small}>{m.blockers.map(b => t(`order.home.block.${b}`)).join(' · ')}</p>}
                  {edit === m.paneId ?
                    <ResourceForm member={m} workspaceId={report.workspaceId} onClose={() => setEdit('')} refresh={refresh} /> :
                    <button type="button" className={outline} data-testid="resource-edit" onClick={() => setEdit(m.paneId)}>
                      <Pencil className="size-3.5" aria-hidden />{t('order.home.editResource', { name: m.name })}
                    </button>}
                </div>}
              </div>;
            })}
          </div>
          {remaining > 0 && !filter && <button type="button" aria-expanded={all} className={soft + ' mb-2 ml-2'} onClick={() => setAll(!all)}>
            {all ? t('order.home.collapse') : t('order.home.showMore', { n: remaining })}
          </button>}
        </>}
    </section>
  );
}
