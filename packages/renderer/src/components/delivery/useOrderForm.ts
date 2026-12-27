import { useState } from 'react';
import {
  ORDER_SCHEMA, canReceiveTaskPrompt, fullOrderSha, isRecord, parseWorkOrder, validOrderId, validOrderPath, validOrderText,
  type PaneConfig, type WorkOrder, type WorkspaceConfig,
} from '@24hours/shared';
import type { TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { draftKey, readWindowDraft, useWindowDraft } from '../../store/windowDrafts';
import { nextClientRequestId } from '../../utils/clientRequestId';
import { criterionIssue, emptyCriterion, pathsFromLines, restoreCriteria, toCriterion, type CriterionFields } from './criteria';

type Member = Pick<PaneConfig, 'id' | 'adapterId'>;
export type OrderFields = {
  externalId: string;
  goal: string;
  paths: string;
  criteria: CriterionFields[];
  baseSha?: string;
  developer?: Member;
  reviewers: Member[];
  advisor?: Member;
};

export const memberRef = ({ id, adapterId }: Member): Member => ({ id, adapterId });
export const same = (a: Member, b?: Member) => a.id === b?.id && a.adapterId === b.adapterId;
const member = (v: unknown) => isRecord(v) && validOrderId(v.id) && validOrderId(v.adapterId)
  ? { id: v.id, adapterId: v.adapterId } : undefined;

export function restoreOrderFields(raw: unknown): OrderFields | undefined {
  if (!isRecord(raw) || typeof raw.externalId !== 'string' || typeof raw.goal !== 'string' ||
      typeof raw.paths !== 'string' ||
      !Array.isArray(raw.reviewers) || raw.baseSha !== undefined && !fullOrderSha(raw.baseSha)) return;
  const criteria = restoreCriteria(raw);
  if (!criteria) return;
  return {
    externalId: raw.externalId, baseSha: raw.baseSha, goal: raw.goal, paths: raw.paths,
    criteria, developer: member(raw.developer),
    reviewers: raw.reviewers.flatMap(v => member(v) ?? []), advisor: member(raw.advisor),
  };
}

export function orderFieldModel(ws: WorkspaceConfig, head: string | undefined) {
  const team = ws.panes.filter(canReceiveTaskPrompt);
  const developers = team.filter(p => p.role === 'dev' && p.permissionScope !== 'read-only');
  const reviewers = team.filter(p => p.role === 'review');
  const advisors = team.filter(p => p.role === 'advisor');
  const checks = ws.verifyCommands.filter(c => !c.optional && validOrderId(c.id));
  const seats = ws.panes.filter(p => p.role === 'review').length;
  const synthesis = ws.reviewMode === 'advisor_synthesizes' && seats > 1;
  const requireAll = ws.reviewMode === 'dual_consensus' || synthesis;
  const validTeam = developers.length > 0 && reviewers.length > 0 &&
    (!requireAll || reviewers.length === seats && seats >= 2);
  const setup = {
    repo: !ws.worktreeEnabled || ws.repoConfigTrusted === false || !head,
    checks: !checks.length || new Set(ws.verifyCommands.map(c => c.id)).size !== ws.verifyCommands.length,
    team: !validTeam, advisor: synthesis && !advisors.length,
  };
  const blank = (): OrderFields => ({
    externalId: nextClientRequestId('order'), goal: '', paths: '', baseSha: head,
    developer: developers.length === 1 ? memberRef(developers[0]!) : undefined,
    reviewers: requireAll || reviewers.length === 1 ? reviewers.map(memberRef) : [],
    advisor: synthesis && advisors.length === 1 ? memberRef(advisors[0]!) : undefined,
    criteria: [emptyCriterion(checks.length === 1 ? checks[0]!.id : '')],
  });
  const validateFields = (form: OrderFields): WorkOrder | TranslationKey => {
    if (Object.values(setup).some(Boolean)) return 'order.intake.config';
    if (form.baseSha && form.baseSha !== head) return 'order.compose.stale';
    if (form.goal.trim() && !validOrderText(form.goal, 1500)) return 'order.compose.goalLength';
    if (!form.goal.trim() || !form.paths.trim()) {
      return 'order.compose.missingInput';
    }
    if (!validOrderId(form.externalId.trim())) return 'order.compose.invalidId';
    const files = pathsFromLines(form.paths);
    if (!files.every(validOrderPath) || files.length > 100 || files.length !== new Set(files).size) return 'order.compose.invalidFiles';
    const issue = criterionIssue(form.criteria, checks, files);
    if (issue) return issue.message;
    const dev = developers.find(p => same(p, form.developer));
    const advisor = advisors.find(p => same(p, form.advisor));
    if (!dev || !form.reviewers.length || form.reviewers.some(r => !reviewers.some(p => same(p, r))) ||
        (requireAll && form.reviewers.length !== reviewers.length) || synthesis && !advisor) return 'order.compose.selection';
    return parseWorkOrder({ schema: ORDER_SCHEMA, externalId: form.externalId.trim(), executor: '24hours',
      goal: form.goal, allowedPaths: files, baseSha: head, developerPaneId: dev.id,
      reviewerPaneIds: form.reviewers.map(p => p.id), ...(synthesis && advisor ? { advisorPaneId: advisor.id } : {}),
      acceptance: form.criteria.map(toCriterion),
    });
  };
  return { blank, validateFields, setup, developers, reviewers, advisors, checks,
    synthesis, requireAll, ready: !Object.values(setup).some(Boolean) };
}

export function useOrderForm(ws: WorkspaceConfig, head: string | undefined, onChange: () => void) {
  const key = useAppStore(s => draftKey(s, 'order-form', ws.id));
  const model = orderFieldModel(ws, head);
  const { blank, validateFields } = model;
  const [saved, setSaved] = useState(() => restoreOrderFields(readWindowDraft(key)));
  const [form, setForm] = useState<OrderFields>(() => saved ?? blank());
  const [dirty, setDirty] = useState(!!saved);
  const draft = useWindowDraft(key, dirty ? form : null);
  const update = (value: Partial<OrderFields>) => {
    onChange();
    setForm(previous => ({ ...previous, baseSha: previous.baseSha ?? head, ...value }));
    setDirty(true);
  };
  const reset = () => { draft.clear(); setSaved(undefined); setDirty(false); setForm(blank()); };
  const stale = !!form.baseSha && form.baseSha !== head;
  return { ...model, key, saved, form, dirty, draft, update, reset, stale, validate: () => validateFields(form) };
}

export type OrderFormState = Omit<ReturnType<typeof useOrderForm>, 'key' | 'validate' | 'reset'>;
