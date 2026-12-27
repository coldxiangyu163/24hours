import { useState } from 'react';
import {
  MAX_PLAN_STEPS, PLAN_SCHEMA, fullOrderSha, isRecord, missingPlanDependency, parseWorkPlan,
  validOrderId, validOrderText, type PlanStep, type WorkPlan, type WorkspaceConfig,
} from '@24hours/shared';
import type { TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { draftKey, readWindowDraft, useWindowDraft } from '../../store/windowDrafts';
import { nextClientRequestId } from '../../utils/clientRequestId';
import { emptyCriterion, pathsFromLines } from './criteria';
import { orderFieldModel, restoreOrderFields, type OrderFields } from './useOrderForm';

// Keep links independent of editable business IDs and the displayed step numbers.
type Step = { key: number; after: number[]; fields: OrderFields };
interface PlanDraft {
  externalId: string;
  goal: string;
  baseSha?: string;
  steps: Step[];
  active: number;
  sequence: number;
}

function stepId(externalId: string, sequence: number) {
  const suffix = '.' + sequence;
  return externalId.trim().slice(0, 120 - suffix.length) + suffix;
}

function restorePlan(raw: unknown): PlanDraft | undefined {
  if (!isRecord(raw) || typeof raw.externalId !== 'string' || typeof raw.goal !== 'string' ||
      raw.baseSha !== undefined && !fullOrderSha(raw.baseSha) || !Array.isArray(raw.steps) ||
      !raw.steps.length || raw.steps.length > MAX_PLAN_STEPS || typeof raw.active !== 'number' ||
      typeof raw.sequence !== 'number' || !Number.isSafeInteger(raw.sequence)) return;
  const known = new Set<number>();
  const steps: Step[] = [];
  for (const item of raw.steps) {
    if (!isRecord(item) || typeof item.key !== 'number' || !Number.isSafeInteger(item.key) ||
        item.key <= 0 || item.key > raw.sequence || known.has(item.key) || !Array.isArray(item.after) ||
        item.after.some(id => !known.has(id)) || item.after.length !== new Set(item.after).size) return;
    const fields = restoreOrderFields(item.fields);
    if (!fields) return;
    known.add(item.key);
    steps.push({ key: item.key, after: [...item.after], fields });
  }
  if (!known.has(raw.active)) return;
  return { externalId: raw.externalId, goal: raw.goal, baseSha: raw.baseSha, steps, active: raw.active, sequence: raw.sequence };
}

export function usePlanForm(ws: WorkspaceConfig, head: string | undefined, onChange: () => void) {
  const key = useAppStore(s => draftKey(s, 'plan-form', ws.id));
  const model = orderFieldModel(ws, head);
  const blank = (): PlanDraft => {
    const externalId = nextClientRequestId('plan');
    return { externalId, goal: '', baseSha: head, sequence: 1, active: 1,
      steps: [{ key: 1, after: [], fields: { ...model.blank(), externalId: stepId(externalId, 1) } }] };
  };
  const [saved, setSaved] = useState(() => restorePlan(readWindowDraft(key)));
  const [plan, setPlan] = useState<PlanDraft>(() => saved ?? blank());
  const [dirty, setDirty] = useState(!!saved);
  // Automatic starts are an authorization and are never recovered from session storage.
  const [auto, setAuto] = useState(false);
  const draft = useWindowDraft(key, dirty ? plan : null);
  const { steps, active } = plan;
  const index = steps.findIndex(step => step.key === active);
  const selected = steps[index]!;
  const stale = !!plan.baseSha && plan.baseSha !== head;
  const change = (values: Partial<PlanDraft>) => {
    onChange();
    setPlan(previous => ({ ...previous, baseSha: previous.baseSha ?? head, ...values }));
    setDirty(true);
  };
  const focus = (key: number) => {
    if (steps.some(s => s.key === key)) { onChange(); setPlan(p => ({ ...p, active: key })); }
  };
  const update = (patch: Partial<OrderFields>) => {
    if (patch.baseSha) setAuto(false);
    change({ steps: steps.map(s => s.key === active ? { ...s, fields: { ...s.fields, ...patch } } : s),
      baseSha: patch.baseSha ?? plan.baseSha ?? head });
  };
  const rename = (externalId: string) => change({ externalId, steps: steps.map(step =>
    step.fields.externalId === stepId(plan.externalId, step.key)
      ? { ...step, fields: { ...step.fields, externalId: stepId(externalId, step.key) } } : step) });
  const nextStep = (key: number, goal: string): Step => {
    const last = steps.at(-1)!.fields;
    return { key, after: [], fields: { ...last, externalId: stepId(plan.externalId, key), goal, paths: '', criteria: last.criteria.map(c => emptyCriterion(c.checkId, c.id)) } };
  };
  const append = () => {
    if (steps.length >= MAX_PLAN_STEPS) return;
    const next = nextStep(plan.sequence + 1, '');
    change({ sequence: next.key, active: next.key, steps: [...steps, next] });
  };
  const split = (lines: string[]) => {
    if (steps.length !== 1 || lines.length < 2 || lines.length > MAX_PLAN_STEPS) return;
    const first = { ...selected, fields: { ...selected.fields, goal: lines[0]! } };
    const added = lines.slice(1).map((goal, i) => nextStep(plan.sequence + i + 1, goal));
    change({ sequence: added.at(-1)!.key, steps: [first, ...added] });
  };
  const toggleDependency = (key: number) => {
    if (!steps.slice(0, index).some(s => s.key === key)) return;
    change({ steps: steps.map(s => s.key === active ? { ...s, after: s.after.includes(key)
      ? s.after.filter(id => id !== key) : [...s.after, key] } : s) });
  };
  const canMove = (by: -1 | 1) => {
    const neighbor = steps[index + by];
    return !!neighbor && !(by === -1 ? selected.after.includes(neighbor.key) : neighbor.after.includes(active));
  };
  const move = (by: -1 | 1) => {
    if (!canMove(by)) return;
    const reordered = [...steps];
    reordered.splice(index, 1);
    reordered.splice(index + by, 0, selected);
    change({ steps: reordered });
  };
  const dependent = steps.find(s => s.after.includes(active));
  const remove = () => {
    if (dependent || steps.length === 1) return;
    const others = steps.filter(s => s.key !== active);
    if (others.length < 2) setAuto(false);
    change({ steps: others, active: (others[index] ?? others.at(-1))!.key });
  };
  const ids = new Map(steps.map(s => [s.key, s.fields.externalId.trim()]));
  const forms = steps.map(s => ({ ...s.fields, baseSha: plan.baseSha ?? head }));
  const validated = forms.map(form => {
    try { return model.validateFields(form); }
    catch { return 'order.compose.missingInput' as const; }
  });
  const duplicates = (i: number) => {
    const id = forms[i]!.externalId.trim();
    return id === plan.externalId.trim() || forms.some((f, j) => j < i && f.externalId.trim() === id);
  };
  const conflict = missingPlanDependency(steps.map(s => ({
    externalId: String(s.key), dependsOn: s.after.map(String),
    allowedPaths: [...new Set(pathsFromLines(s.fields.paths))],
  })));
  const issue = (i: number): TranslationKey | undefined => {
    const entry = validated[i]!;
    if (typeof entry === 'string') return entry;
    if (duplicates(i)) return 'plan.edit.duplicate';
    if (String(steps[i]!.key) === conflict?.step) return 'plan.edit.overlap';
  };
  const validate = (): WorkPlan | TranslationKey => {
    if (!validOrderText(plan.goal, 1500)) return 'plan.edit.missingGoal';
    if (!validOrderId(plan.externalId.trim())) return 'plan.edit.invalidId';
    const entries: PlanStep[] = [];
    for (const [i, item] of validated.entries()) {
      const error = issue(i);
      if (error) { focus(steps[i]!.key); return error; }
      if (typeof item === 'string') return item;
      const { schema: _, executor: _executor, baseSha: _sha, ...fields } = item;
      entries.push({ ...fields, dependsOn: steps[i]!.after.map(k => ids.get(k)!) });
    }
    return parseWorkPlan({ schema: PLAN_SCHEMA, executor: '24hours', externalId: plan.externalId.trim(), goal: plan.goal,
      baseSha: head, steps: entries, autoAdvanceOnMerge: auto && entries.length > 1 });
  };
  const step = { ...model, saved: undefined, form: forms[index]!, dirty, draft, update, stale };
  const reset = () => { draft.clear(); setSaved(undefined); setDirty(false); setAuto(false); setPlan(blank()); };
  return { plan, index, selected, change, focus, append, split, rename, toggleDependency, move, canMove, dependent, remove,
    ready: model.ready, step, saved, dirty, auto, setAuto, validate, reset, stale, issue, conflict };
}

export type PlanFormState = ReturnType<typeof usePlanForm>;
