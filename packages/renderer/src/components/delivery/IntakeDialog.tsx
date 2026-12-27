import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CircleCheck, FileJson, GitBranch, X } from 'lucide-react';
import {
  ORDER_SCHEMA, PLAN_SCHEMA, canReceiveTaskPrompt, parseWorkOrder, parseWorkPlan,
  type IntakeResult, type WorkspaceConfig,
} from '@24hours/shared';
import { apiClient, ApiClientError } from '../../api/client';
import { useI18n, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { CopyButton } from '../common/CopyButton';
import { ModalShell } from '../common/ModalShell';
import { amber, field, green, outline, primary, small } from './styles';

const MAX_SIZE = 1024 * 1024;
type Document = IntakeResult['document'];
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
      <p className="font-medium text-[var(--accent-fg)]">
        {doc.schema === PLAN_SCHEMA ? t('order.intake.plan', { n: steps.length }) : t('order.intake.order')} · <code>{doc.externalId}</code>
      </p>
      <h3 className="whitespace-pre-wrap text-base font-semibold text-[var(--text-primary)]">{doc.goal}</h3>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1"><GitBranch aria-hidden className="size-3.5" />
        <span>{result.targetBranch}</span><code className={small}>{doc.baseSha}</code>
      </div>
    </div>
    {result.waiting && <p className={amber}>{t('order.intake.waiting')}</p>}
    {doc.schema === PLAN_SCHEMA && doc.autoAdvanceOnMerge && <p className={amber}>{t('order.intake.auto')}</p>}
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
          {c.metric && <p className={small}>{c.metric.key} {c.metric.comparison === 'at_most' ? '≤' : '≥'} {c.metric.target} {c.metric.unit}
            {' · '}{t('order.metric.controls')} · {c.metric.testFiles.join(', ')}</p>}
        </div>)}
      </div>
    </section>)}
    <div>
      <h4 className={small}>{t('order.intake.checks')}</h4>
      {result.checks?.map(c => <p key={c.id}>{c.name} · <code>{c.id}</code> · {t(c.optional ? 'order.intake.optional' : 'order.intake.required')}</p>)}
    </div>
    {!!result.rules?.length && <div><h4 className={small}>{t('order.intake.rules')}</h4>
      {result.rules.map(rule => <p key={rule.id}>{rule.text}</p>)}</div>}
    <p>{t('order.intake.action')}</p>
  </div>;
}

interface Props {
  workspace: WorkspaceConfig;
  headSha?: string;
  onClose: () => void;
  onTask: (id: string) => void;
  refresh: () => void;
}

export function IntakeDialog({ workspace, headSha, onClose, onTask, refresh }: Props) {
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
  const [uncertain, setUncertain] = useState(false);
  const done = result && result.stage !== 'preview';
  const id = workspace.id;
  const active = (ticket: number) => token.current === ticket && useAppStore.getState().activeWorkspaceId === id;
  useEffect(() => () => { token.current++; }, []);
  useEffect(() => {
    if (body.current) body.current.scrollTop = 0;
    if (result) body.current?.focus({ preventScroll: true });
  }, [result]);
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
    if (new TextEncoder().encode(text).length > MAX_SIZE) { setProblem('order.intake.fileError'); return; }
    let doc: Document;
    let plan = false;
    try {
      const raw = JSON.parse(text);
      plan = raw?.schema === PLAN_SCHEMA;
      doc = plan ? parseWorkPlan(raw) : parseWorkOrder(raw);
    } catch { setProblem(plan ? 'order.intake.badPlan' : 'order.intake.malformed'); return; }
    const ticket = ++token.current;
    if (!active(ticket)) return;
    const stamp = !uncertain ? result?.stamp : undefined;
    const check = (next: IntakeResult) => {
      if (next?.workspaceId !== id || next.document?.externalId !== doc.externalId ||
          JSON.stringify(next.document) !== JSON.stringify(doc) ||
          !['preview', 'existing', 'imported'].includes(next.stage) ||
          next.stage === 'preview' && (!next.stamp || !next.participants?.length || !next.checks?.length)) {
        throw new Error('INTAKE_CHANGED');
      }
      setUncertain(false);
      setResult(next);
      if (next.stage !== 'preview') refresh();
    };
    setBusy(true);
    setProblem(undefined);
    try {
      const next = await apiClient.reviewIntake(id, doc, stamp);
      if (active(ticket)) check(next);
    } catch (e) {
      if (!active(ticket)) return;
      if (e instanceof ApiClientError && errors[e.code]) {
        setProblem(errors[e.code]);
        setResult(undefined);
        setUncertain(false);
      } else if (stamp) {
        setUncertain(true);
        // Reconcile once using a read-only preview, never a second confirmation.
        try {
          const original = await apiClient.reviewIntake(id, doc);
          if (active(ticket) && original.stage === 'existing') check(original);
        } catch { /* Keep the original ID and explicit lookup action. */ }
      } else if (!uncertain) setProblem('order.intake.unavailable');
    } finally { if (active(ticket)) setBusy(false); }
  };
  return createPortal(
    <ModalShell open testId="intake-dialog" ariaLabelledBy={title} ariaBusy={busy} onClose={onClose}
      closeOnBackdropClick={false} initialFocusRef={input} stopKeyPropagation
      panelClassName="@container flex max-h-[calc(100dvh-3rem)] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xl">
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3">
        <h2 id={title} className="min-w-0 text-sm font-semibold leading-snug">{t('order.intake.title')}</h2>
        <button type="button" className={outline} aria-label={t('common.close')} onClick={onClose}><X className="size-4" aria-hidden /></button>
      </div>
      <div className="focus-ring-inset min-h-0 space-y-3 overflow-y-auto overscroll-contain p-4 [overflow-wrap:anywhere]" ref={body} tabIndex={-1}>
        <p className={small}>{workspace.name} · {workspace.repoPath}</p>
        {!result ? <>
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
        {problem && <p role="alert" className={'text-xs ' + amber}>{t(problem)}</p>}
      </div>
      <div className="flex max-h-[42%] shrink-0 flex-wrap items-center justify-end gap-2 overflow-y-auto border-t border-[var(--border-subtle)] px-4 py-3">
        {uncertain && <p role="status" className={'basis-full text-xs ' + amber}>{t(busy ? 'order.intake.connection' : 'order.intake.unconfirmed')}</p>}
        {busy && !uncertain && <span role="status" className={small + ' mr-auto'}>{t(result ? 'order.intake.importing' : 'common.loading')}</span>}
        {!done && result && !uncertain && <button type="button" disabled={busy} className={outline}
          onClick={() => { setResult(undefined); setProblem(undefined); }}>{t('order.intake.back')}</button>}
        {done ? <>
          <button type="button" className={outline} data-testid="intake-close" onClick={onClose}>{t('common.close')}</button>
          {result.taskId && <button type="button" className={primary} data-testid="intake-open-task"
            onClick={() => { onClose(); onTask(result.taskId!); }}>{t('order.intake.view')}</button>}
        </> : <button type="button" className={primary} disabled={busy || !text.trim()} data-testid="intake-submit" onClick={() => void submit()}>
          {t(uncertain ? 'order.intake.reconcile' : result?.document.schema === PLAN_SCHEMA && result.document.autoAdvanceOnMerge
            ? 'order.intake.confirmAuto' : result ? 'order.intake.confirm' : 'order.intake.preview')}
        </button>}
      </div>
    </ModalShell>, document.body,
  );
}
