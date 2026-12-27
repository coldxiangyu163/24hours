import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CircleCheck, FileJson, GitBranch, Save, Trash2, X } from 'lucide-react';
import {
  ORDER_SCHEMA, PLAN_SCHEMA, canReceiveTaskPrompt, isRecord, validOrderId, validOrderPath, parseWorkOrder, parseWorkPlan,
  type IntakeResult, type WorkspaceConfig, type ResourceReport,
} from '@24hours/shared';
import { apiClient, ApiClientError } from '../../api/client';
import { useI18n, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { draftGeneration, draftKey, readWindowDraft, writeWindowDraft } from '../../store/windowDrafts';
import { CopyButton } from '../common/CopyButton';
import { ModalShell } from '../common/ModalShell';
import { useOrderForm } from './useOrderForm';
import { OrderForm } from './OrderForm';
import { usePlanForm } from './usePlanForm';
import type { MissingControl } from './CriteriaEditor';
import { PlanEditor } from './PlanEditor';
import { amber, button, field, green, outline, primary, small } from './styles';

const MAX_SIZE = 1024 * 1024;
type Document = IntakeResult['document'];
type Mode = 'form' | 'plan' | 'json';

// Only a normalized document is kept for read-only reconciliation. Never persist
// the preview stamp or use this snapshot to restore an authorization control.
function savedIntake(key: string | null): Document | undefined {
  const raw = readWindowDraft(key);
  if (raw) {
    try { return parseWorkOrder(raw); }
    catch {
      try { return parseWorkPlan(raw); } catch { /* Ignore an invalid local snapshot. */ }
    }
  }
}

const errors: Record<string, TranslationKey> = {
  INVALID_INTAKE: 'order.intake.malformed', INVALID_ORDER: 'order.intake.config', INVALID_PLAN: 'order.intake.badPlan',
  ORDER_WORKTREE_REQUIRED: 'order.intake.invalidRepo', ORDER_BASE_CHANGED: 'order.intake.stale',
  ORDER_WORKSPACE_CHANGED: 'order.intake.stale', INTAKE_CHANGED: 'order.intake.stale', PLAN_POLICY_CHANGED: 'order.intake.stale',
  ORDER_CONFLICT: 'order.intake.conflict', PLAN_CONFLICT: 'order.intake.conflict',
  ORDER_RESERVED: 'order.intake.conflict', PLAN_ID_RESERVED: 'order.intake.conflict',
};

function template(ws: WorkspaceConfig, baseSha?: string) {
  const team = ws.panes.filter(canReceiveTaskPrompt);
  const only = (role: string) => {
    const members = team.filter(p => p.role === role);
    return members.length === 1 ? members[0]!.id : '';
  };
  const reviews = team.filter(p => p.role === 'review');
  const all = ws.reviewMode === 'dual_consensus' || ws.reviewMode === 'advisor_synthesizes';
  return JSON.stringify({
    schema: ORDER_SCHEMA, executor: '24hours', goal: '', externalId: '', baseSha: baseSha ?? '', allowedPaths: [],
    acceptance: ws.verifyCommands.filter(c => !c.optional).map((c, i) => ({ id: 'check-' + (i + 1), checkId: c.id, description: c.name })),
    developerPaneId: only('dev'), reviewerPaneIds: all ? reviews.map(p => p.id) : [only('review')],
    ...(ws.reviewMode === 'advisor_synthesizes' && reviews.length > 1 ? { advisorPaneId: only('advisor') } : {}),
  }, null, 2);
}

function Preview({ result }: { result: IntakeResult }) {
  const { t } = useI18n();
  const doc = result.document;
  const steps = doc.schema === PLAN_SCHEMA ? doc.steps : [{ ...doc, dependsOn: [] }];
  const member = (id: string) => {
    const pane = result.participants?.find(p => p.id === id);
    return pane ? [pane.name, pane.adapterId, pane.model, id].filter(Boolean).join(' · ') : id;
  };
  return <div className="space-y-4 text-xs leading-relaxed text-[var(--text-secondary)]" data-testid="intake-review">
    <div className="space-y-1.5">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
        <p className="min-w-0 font-medium text-[var(--accent-fg)]">
          {doc.schema === PLAN_SCHEMA ? t('order.intake.plan', { n: steps.length }) : t('order.intake.order')} · <code>{doc.externalId}</code>
        </p>
        <CopyButton size="xs" text={JSON.stringify(doc, null, 2)} label={t('order.intake.export')} />
      </div>
      <h3 className="whitespace-pre-wrap text-base font-semibold text-[var(--text-primary)]">{doc.goal}</h3>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1"><GitBranch aria-hidden className="size-3.5" />
        <span>{result.targetBranch}</span><code className={small}>{doc.baseSha}</code>
      </div>
    </div>
    {result.waiting && <p className={amber}>{t('order.intake.waiting')}</p>}
    {doc.schema === PLAN_SCHEMA && steps.length > 1 && <p className={doc.autoAdvanceOnMerge ? amber : undefined}>
      {t(doc.autoAdvanceOnMerge ? 'order.intake.auto' : 'order.intake.manual')}
    </p>}
    {steps.map((step, index) => <section className="space-y-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-app)]/50 p-3" key={step.externalId}>
      {doc.schema === PLAN_SCHEMA && <div>
        <p className="font-medium text-[var(--text-primary)]">{index + 1}. {step.goal}</p>
        <p className={small}>{step.externalId} {step.dependsOn.length > 0 && ' · ' + t('order.predecessors') + ' ' + step.dependsOn.join(', ')}</p>
      </div>}
      <dl className="grid grid-cols-[min(5.5rem,28%)_minmax(0,1fr)] items-baseline gap-x-3 gap-y-2">
        <dt className={small}>{t('order.owner')}</dt><dd>{member(step.developerPaneId)}</dd>
        <dt className={small}>{t('order.review')}</dt><dd>{step.reviewerPaneIds.map(id => <p key={id}>{member(id)}</p>)}</dd>
        {step.advisorPaneId && <><dt className={small}>{t('order.synthesis')}</dt><dd>{member(step.advisorPaneId)}</dd></>}
        <dt className={small}>{t('order.files')}</dt><dd>{step.allowedPaths.map(path => <code className="block" key={path}>{path}</code>)}</dd>
      </dl>
      <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
        <h4 className={small}>{t('order.criteria')}</h4>
        {step.acceptance.map(c => <div key={c.id}>
          <p>{c.description} <code className={small}>{c.checkId}</code></p>
          {c.metric && <div className="mt-1.5 space-y-1 rounded-md bg-[var(--bg-surface)] p-2">
            <p className="font-medium text-[var(--text-primary)]"><code>{c.metric.key}</code> {c.metric.comparison === 'at_most' ? '≤' : '≥'} {c.metric.target} {c.metric.unit}</p>
            <p className={small}>{t('order.metric.controls')}</p>
            {c.metric.testFiles.map(file => {
              const item = result.controls?.find(entry => entry.orderId === step.externalId && entry.criterionId === c.id && entry.path === file);
              return <div key={file} className="flex flex-wrap items-baseline justify-between gap-x-2">
                <code>{file}</code>
                {item?.blob ? <code className={small} title={item.blob}>{item.blob.slice(0, 8)}</code>
                  : <span className={amber}>{t(item ? 'order.criterion.atStart' : 'order.criterion.notChecked')}</span>}
              </div>;
            })}
          </div>}
        </div>)}
      </div>
    </section>)}
    <div>
      <h4 className={small}>{t('order.intake.checks')}</h4>
      {result.checks?.map(c => <p key={c.id}>{c.name} · <code>{c.id}</code> · {t(c.optional ? 'order.intake.optional' : 'order.intake.required')}</p>)}
    </div>
    {!!result.rules?.length && <div><h4 className={small}>{t('order.intake.rules')}</h4>
      {result.rules.map(rule => <p key={rule.id}>{rule.text}</p>)}</div>}
    <p>{t(doc.schema === PLAN_SCHEMA ? 'order.intake.first' : 'order.intake.action')}</p>
  </div>;
}

interface Props {
  workspace: WorkspaceConfig;
  headSha?: string;
  initialMode?: Mode;
  repositoryPrefix?: string;
  resources?: ResourceReport;
  onClose: () => void;
  onTask: (id: string) => void;
  refresh: () => void;
}

export function IntakeDialog({ workspace, headSha, initialMode = 'json', repositoryPrefix, resources, onClose, onTask, refresh }: Props) {
  const [mode, setMode] = useState(initialMode);
  const [discard, setDiscard] = useState(false);
  const goalRef = useRef<HTMLTextAreaElement>(null);
  const [missing, setMissing] = useState<MissingControl>();
  const edited = () => { setProblem(undefined); setDiscard(false); setMissing(undefined); };
  const single = useOrderForm(workspace, headSha, edited);
  const planner = usePlanForm(workspace, headSha, edited);
  const editor = mode === 'plan' ? planner : single;
  const compose = mode !== 'json';
  const flushEditor = () => {
    if (mode === 'form') single.draft.flush();
    if (mode === 'plan') planner.step.draft.flush();
  };
  const { t } = useI18n();
  const title = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const token = useRef(0);
  const [text, setText] = useState('');
  const [problem, setProblem] = useState<TranslationKey>();
  const [result, setResult] = useState<IntakeResult>();
  const [busy, setBusy] = useState(false);
  const [generation] = useState(draftGeneration);
  const pendingScope = useAppStore(s => draftKey(s, 'intake-pending', workspace.id));
  const keyFor = (value: Mode) => pendingScope ? pendingScope + '/' + value : null;
  const [pending, setPending] = useState(() => savedIntake(keyFor(initialMode)));
  const [memoryOnly, setMemoryOnly] = useState(false);
  const uncertain = !!pending && !result;
  const forget = () => {
    writeWindowDraft(keyFor(mode), null, generation);
    setPending(undefined);
    setMemoryOnly(false);
  };
  const returnToDraft = (doc: Document) => {
    forget();
    setResult(undefined);
    if (mode === 'plan') planner.setAuto(false);
    if (!compose) setText(JSON.stringify(doc.schema === PLAN_SCHEMA ? { ...doc, autoAdvanceOnMerge: false } : doc, null, 2));
  };
  const done = result && result.stage !== 'preview';
  const fieldError = compose && (problem?.startsWith('order.compose.') || problem?.startsWith('order.criterion.') || problem?.startsWith('plan.edit.')) ? problem : undefined;
  const id = workspace.id;
  const active = (ticket: number) => token.current === ticket && generation === draftGeneration() &&
    useAppStore.getState().activeWorkspaceId === id && draftKey(useAppStore.getState(), 'intake-pending', id) === pendingScope;
  useEffect(() => () => { token.current++; }, []);
  useEffect(() => {
    if (body.current) body.current.scrollTop = 0;
    if (result || uncertain) body.current?.focus({ preventScroll: true });
    else (compose ? goalRef : input).current?.focus({ preventScroll: true });
  }, [result, compose, mode, uncertain]);
  useEffect(() => {
    const viewport = body.current;
    if (!viewport || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const field = document.activeElement;
      if (!(field instanceof HTMLElement) || !viewport.contains(field) ||
          !field.matches('textarea, input, select')) return;
      const rect = field.getBoundingClientRect();
      const bounds = viewport.getBoundingClientRect();
      if (rect.top < bounds.top || rect.bottom > bounds.bottom) {
        viewport.scrollTop += rect.top - bounds.top - 8;
      }
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);
  const load = async (source?: File) => {
    if (!source) return;
    const ticket = ++token.current;
    setProblem(undefined);
    try {
      if (source.size > MAX_SIZE) throw new Error('SIZE');
      const raw = await source.text();
      if (active(ticket)) { setText(raw.replace(/^\uFEFF/, '')); input.current?.focus(); }
    } catch { if (active(ticket)) setProblem('order.intake.fileError'); }
  };
  const submit = async () => {
    if (busy || done) return;
    if (!compose && !uncertain && new TextEncoder().encode(text).length > MAX_SIZE) { setProblem('order.intake.fileError'); return; }
    let doc: Document;
    let plan = false;
    try {
      if (pending) doc = pending;
      else if (result) doc = result.document;
      else if (compose) {
        const validated = editor.validate();
        if (typeof validated === 'string') { setProblem(validated); return; }
        doc = validated;
        if (new TextEncoder().encode(JSON.stringify(doc)).length > MAX_SIZE) { setProblem('order.intake.fileError'); return; }
      } else {
        const raw = JSON.parse(text);
        plan = raw?.schema === PLAN_SCHEMA;
        doc = plan ? parseWorkPlan(raw) : parseWorkOrder(raw);
      }
    } catch { setProblem(plan ? 'order.intake.badPlan' : 'order.intake.malformed'); return; }
    const ticket = ++token.current;
    if (!active(ticket)) return;
    const stamp = pending ? undefined : result?.stamp;
    if (stamp) {
      flushEditor();
      setMemoryOnly(!writeWindowDraft(keyFor(mode), doc, generation));
      setPending(doc);
    }
    const check = (next: IntakeResult) => {
      if (next?.workspaceId !== id || next.document?.externalId !== doc.externalId ||
          JSON.stringify(next.document) !== JSON.stringify(doc) ||
          !['preview', 'existing', 'imported'].includes(next.stage) ||
          next.stage === 'preview' && (!next.stamp || !next.participants?.length || !next.checks?.length)) {
        throw new Error('INTAKE_CHANGED');
      }
      if (pending && next.stage === 'preview') {
        returnToDraft(doc);
        setProblem('order.intake.absent');
        return;
      }
      if ((next.stage === 'imported' && !stamp) || (next.stage === 'preview' && stamp)) throw new Error('INTAKE_CHANGED');
      setResult(next);
      if (next.stage !== 'preview') {
        forget();
        if (compose) editor.reset();
        refresh();
      }
    };
    setBusy(true);
    setProblem(undefined);
    try {
      const next = await apiClient.reviewIntake(id, doc, stamp);
      if (active(ticket)) check(next);
    } catch (e) {
      if (!active(ticket)) return;
      if (e instanceof ApiClientError && e.code === 'ORDER_TEST_MISSING' && isRecord(e.details) &&
          validOrderId(e.details.orderId) && validOrderId(e.details.criterionId) && validOrderPath(e.details.path)) {
        const { orderId, criterionId, path } = e.details;
        if (mode === 'plan') {
          const step = planner.plan.steps.find(s => s.fields.externalId.trim() === orderId);
          if (step) planner.focus(step.key);
        }
        if (stamp || pending) returnToDraft(doc);
        setResult(undefined);
        setMissing({ orderId, criterionId, path });
        setProblem('order.criterion.missing');
      } else if (e instanceof ApiClientError && errors[e.code]) {
        setProblem(errors[e.code]);
        refresh();
        if (stamp || pending) returnToDraft(doc);
        else setResult(undefined);
      } else if (stamp) {
        setResult(undefined);
        // Reconcile once using a read-only preview, never a second confirmation.
        try {
          const original = await apiClient.reviewIntake(id, doc);
          if (active(ticket) && original.stage === 'existing') check(original);
        } catch { /* Keep the original ID and explicit lookup action. */ }
      } else setProblem('order.intake.unavailable');
    } finally { if (active(ticket)) setBusy(false); }
  };
  return createPortal(
    <ModalShell open testId="intake-dialog" ariaLabelledBy={title} ariaBusy={busy} onClose={onClose}
      closeOnBackdropClick={false} initialFocusRef={uncertain ? body : compose ? goalRef : input} stopKeyPropagation
      backdropClassName="z-50 flex items-center justify-center bg-black/55 p-2 backdrop-blur-xs md:p-4"
      panelClassName={'delivery-intake @container flex max-h-full w-full flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xl ' +
        (mode === 'plan' && !result && !uncertain ? 'max-w-[60rem]' : 'max-w-xl')}>
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3 @max-[25rem]:px-2.5 @max-[25rem]:py-1.5">
        <h2 id={title} className="min-w-0 text-sm font-semibold leading-snug">{t(uncertain ? 'order.intake.reconcile' : done ? 'order.intake.outcome' : result ? 'order.intake.preview' :
            mode === 'plan' ? 'plan.edit.title' : compose ? 'order.compose.title' : 'order.intake.title')}</h2>
        <button type="button" className={outline} aria-label={t('common.close')} onClick={onClose}><X className="size-4" aria-hidden /></button>
      </header>
      <div className="delivery-intake-body focus-ring-inset min-h-0 space-y-3 overflow-y-auto overscroll-contain p-4 @max-[25rem]:p-2.5 [overflow-wrap:anywhere]" ref={body}
        role={result && !done ? 'region' : undefined} aria-label={result && !done ? t('order.intake.preview') : undefined}
        tabIndex={result && !done ? 0 : -1}>
        {!result && !uncertain ? <details className={small + ' @[26rem]:hidden'}>
          <summary className="cursor-pointer truncate" title={workspace.repoPath}>{workspace.name} · {workspace.repoPath}</summary>
          <p className="pt-1 font-mono">{workspace.repoPath}</p>
        </details> : null}
        <p className={small + (!result && !uncertain ? ' hidden @[26rem]:block' : '')}>{workspace.name} · {workspace.repoPath}</p>
        {!result && <div role="group" aria-label={t('order.compose.title')} className="flex flex-wrap gap-1">
          {(['form', 'plan', 'json'] as const).map(value => {
            const label = t(value === 'json' ? 'order.compose.json' : value === 'plan'
              ? planner.dirty && mode !== 'plan' ? 'plan.edit.resume' : 'plan.edit.mode'
              : single.dirty && mode !== 'form' ? 'order.compose.draft' : 'order.compose.form');
            const short = t(`order.intake.tab.${value}`);
            const hasDraft = value === 'form' ? single.dirty : value === 'plan' && planner.dirty;
            return <button key={value} type="button" aria-pressed={mode === value}
              aria-label={label.toLocaleLowerCase().includes(short.toLocaleLowerCase()) ? label : short + ' · ' + label} title={label}
              className={button + ' @max-[26rem]:px-2 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:text-[var(--accent-fg)]'}
              data-testid={'intake-mode-' + value} disabled={busy} onClick={() => {
                if (mode === value) return;
                flushEditor();
                token.current++; setMode(value); edited();
                setPending(savedIntake(keyFor(value))); setMemoryOnly(false);
              }}>
              <span className="hidden @[26rem]:inline">{label}</span>
              <span className="relative @[26rem]:hidden">{short}
                {hasDraft && mode !== value && <span aria-hidden className="absolute -right-1.5 top-0 size-1 rounded-full bg-[var(--accent-fg)]" />}
              </span>
            </button>;
          })}
        </div>}
        {uncertain ? <div className="space-y-2 text-sm" data-testid="intake-pending">
          <h3 className="font-medium">{pending.goal}</h3>
          <p className={small}><code>{pending.externalId}</code> · <code>{pending.baseSha.slice(0, 10)}</code></p>
          <p className="text-xs leading-relaxed text-[var(--text-secondary)]">{t('order.intake.readOnly')}</p>
          {memoryOnly && <p className={amber} role="status">{t('board.draft.volatile')}</p>}
        </div> : !result && mode === 'plan' ? <PlanEditor editor={planner} workspace={workspace} headSha={headSha}
          repositoryPrefix={repositoryPrefix} resources={resources} goalRef={goalRef} disabled={busy} onClose={onClose} error={fieldError} missing={missing} />
          : !result && compose ? <OrderForm state={single} workspace={workspace} headSha={headSha} repositoryPrefix={repositoryPrefix}
          resources={resources} goalRef={goalRef} disabled={busy} onClose={onClose} error={fieldError} missing={missing} /> : !result ? <>
          <p className="text-xs leading-relaxed text-[var(--text-secondary)]">{t('order.intake.help')}</p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" disabled={busy} className={outline} onClick={() => file.current?.click()}>
              <FileJson className="size-3.5" aria-hidden />{t('order.intake.choose')}
            </button>
            <input type="file" accept=".json,application/json" data-testid="intake-file" hidden ref={file}
              onChange={e => { void load(e.currentTarget.files?.[0]); e.currentTarget.value = ''; }} />
            <CopyButton variant="ghost" size="xs" label={t('order.intake.copy')} text={template(workspace, headSha)} />
          </div>
          <textarea data-testid="intake-input" aria-label={t('order.intake.input')} ref={input}
            className={field + ' min-h-28 resize-y font-mono-code leading-relaxed'} spellCheck={false} readOnly={busy}
            placeholder={t('order.intake.placeholder')} rows={10} value={text}
            onChange={e => { token.current++; setText(e.target.value); setProblem(undefined); }} />
        </> : done ? <div className="space-y-2 text-sm" data-testid="intake-result">
          <h3 className={'flex items-center gap-2 font-medium ' + green}>
            <CircleCheck className="size-4" aria-hidden />{t(result.stage === 'existing' ? 'order.intake.existing' : 'order.intake.success')}
          </h3>
          <p className="font-semibold">{result.document.goal}</p><code className={small}>{result.document.externalId}</code>
          <p className="text-xs text-[var(--text-secondary)]">
            {t(result.stage === 'existing' ? 'order.intake.kept' : result.waiting ? 'order.intake.waiting' : 'order.intake.follow')}
          </p>
        </div> : <Preview result={result} />}

      </div>
      <footer className="flex max-h-[42%] shrink-0 flex-wrap items-center justify-end gap-2 overflow-y-auto border-t border-[var(--border-subtle)] px-4 py-3 @max-[25rem]:px-2.5 @max-[25rem]:py-1.5">
        {problem && !fieldError && <p role="alert" className={'basis-full text-xs ' + amber}>{t(problem)} {problem === 'order.criterion.missing' && missing?.path}</p>}
        {compose && editor.dirty && !uncertain && !result && !busy && <>
          {discard && <span role="alert" className={'basis-full text-xs ' + amber}>{t(mode === 'plan' ? 'plan.edit.clear' : 'order.compose.clear')}</span>}
          <button type="button" className={outline + ' mr-auto @max-[20rem]:px-1.5'} data-testid="compose-discard"
            aria-label={t(discard ? 'order.memory.confirm' : 'order.compose.discard')}
            title={t(discard ? 'order.memory.confirm' : 'order.compose.discard')} onClick={() => {
            if (!discard) { setDiscard(true); return; }
            editor.reset(); setDiscard(false); setProblem(undefined); goalRef.current?.focus();
          }}>{discard ? t('order.memory.confirm') : <>
            <Trash2 aria-hidden className="size-3.5" /><span className="hidden @[24rem]:inline">{t('order.compose.discard')}</span>
          </>}</button>
          <button type="button" className={outline + ' @max-[20rem]:px-1.5'} data-testid="compose-keep" aria-label={t(discard ? 'common.cancel' : 'order.compose.keep')}
            title={t(discard ? 'common.cancel' : 'order.compose.keep')} onClick={() => discard ? setDiscard(false) : onClose()}>
            {discard ? t('common.cancel') : <>
              <Save className="size-3.5 @[17rem]:hidden" aria-hidden />
              <span className="hidden @[17rem]:inline">{t('order.compose.keep')}</span>
            </>}
          </button>
        </>}
        {uncertain && <p role="status" className={'basis-full text-xs ' + amber}>{t(busy ? 'order.intake.connection' : 'order.intake.unconfirmed')}</p>}
        {busy && !uncertain && <span role="status" className={small + ' mr-auto'}>{t(result ? 'order.intake.importing' : 'common.loading')}</span>}
        {!done && result && !uncertain && <button type="button" disabled={busy} className={outline}
          onClick={() => { setResult(undefined); setProblem(undefined); }}>{t('order.intake.back')}</button>}
        {done ? <>
          <button type="button" className={outline} data-testid="intake-close" onClick={onClose}>{t('common.close')}</button>
          {result.taskId && <button type="button" className={primary} data-testid="intake-open-task"
            onClick={() => { onClose(); onTask(result.taskId!); }}>{t('order.intake.view')}</button>}
        </> : !discard && <button type="button" className={primary}
          disabled={busy || (!uncertain && !result && (compose ? !editor.ready || editor.stale : !text.trim()))} data-testid="intake-submit" onClick={() => void submit()}>
          {t(uncertain ? 'order.intake.reconcile' : result?.document.schema === PLAN_SCHEMA && result.document.autoAdvanceOnMerge
            ? 'order.intake.confirmAuto' : result ? 'order.intake.confirm' : mode === 'plan' ? 'plan.edit.preview' : 'order.intake.preview')}
        </button>}
      </footer>
    </ModalShell>, document.body,
  );
}
