import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  API_ROUTES, PLAN_RECEIPT_SCHEMA, fullOrderSha, matchesStepPreview, orderProgress, parseOrderJson, parseWorkPlan, stripAnsi, summarizePlanEvidence, validOrderId,
  type OrderReceipt, type PlanEvidence, type PlanReceipt, type PlanStepPreview,
} from '@24hours/shared';
import { CliUsageError, getStringOption } from '../args.js';
import type { CliCommandContext } from './context.js';

const clean = (text: string) => stripAnsi(text).replace(/\s+/g, ' ').trim();

function formatNext(preview: PlanStepPreview) {
  const order = preview.document;
  const member = (id: string) => (preview.participants?.find(p => p.id === id)?.name ?? id) + ' (' + id + ')';
  return [
    preview.planId + ' → ' + order.externalId + '  ' + order.goal,
    preview.targetBranch + ' @ ' + order.baseSha,
    preview.waiting ? 'Waiting task only. Confirm dispatch separately.' : 'Available for dispatch after confirmation.',
    'Owner: ' + member(order.developerPaneId),
    'Review: ' + order.reviewerPaneIds.map(member).join(', '),
    ...(order.advisorPaneId ? ['Advisor: ' + member(order.advisorPaneId)] : []),
    'Files: ' + order.allowedPaths.join(', '),
    ...order.acceptance.map(c => 'Check ' + c.checkId + ': ' + c.description + (c.metric
      ? ' · ' + c.metric.key + (c.metric.comparison === 'at_most' ? ' <= ' : ' >= ') + c.metric.target + ' ' + c.metric.unit : '')),
    ...(preview.controls ?? []).map(c => 'Protected: ' + c.path + ' @ ' + c.blob),
    ...(preview.rules ?? []).map(r => 'Rule: ' + r.text),
    'Plan controls: ' + preview.controlVersion,
    'Preview stamp: ' + preview.stamp,
  ].map(clean).join('\n');
}

function reviewStatus(order: OrderReceipt) {
  const progress = orderProgress(order);
  const waiting = order.waitingFor ? [order.waitingFor.name] :
    order.next === 'await_advisor' && order.synthesis ? [order.synthesis.member.name] :
      order.next === 'await_independent_review' ? order.reviewers.filter(v => !v.decision).map(v => v.member.name) : [];
  return [
    'Current approvals: ' + progress.approved + '/' + progress.reviews +
      (progress.requirements ? ' · requirements covered: ' + progress.covered + '/' + progress.requirements : ''),
    ...(order.candidateSha && order.currentHeadSha && order.currentHeadSha !== order.candidateSha
      ? ['Working commit changed: ' + order.currentHeadSha] : []),
    ...(waiting.length ? ['Waiting for: ' + waiting.join(', ')] : []),
    ...(!order.merged ? ['Next: ' + order.next] : []),
  ];
}

function formatEvidence(data: PlanEvidence, summary: NonNullable<ReturnType<typeof summarizePlanEvidence>>) {
  const { plan, orders, target } = data;
  return [
    plan.externalId + '  ' + plan.status + '  ' + plan.goal,
    summary.merged + '/' + summary.total + ' verified local merges · ' + summary.risks + ' reported risks',
    'Integrated result: ' + (summary.resultSha ?? 'incomplete'),
    'Observed target: ' + plan.targetBranch + ' @ ' + (target.sha ?? 'unknown') + ' · ' + summary.target + ' · ' + data.observedAt,
    ...orders.flatMap(o => [
      o.externalId + ' · ' + o.status + ' · ' + o.owner.name + ' · attempt ' + o.attempt,
      'Input ' + o.baseSha + ' → candidate ' + (o.candidateSha ?? 'none') + ' → merge ' + (o.mergeReceipt?.mergedSha ?? 'none'),
      ...reviewStatus(o),
      ...(o.execution?.summary ? ['Result: ' + o.execution.summary] : []),
      ...o.acceptance.map(c => c.outcome + ' · ' + c.checkId + ' · ' + c.description),
      ...o.risks.map(r => 'Risk: ' + r), ...o.blockers.map(b => 'Blocked: ' + b),
    ]),
    ...plan.blockers.map(b => 'Plan blocked: ' + b),
    ...(plan.nextStepId ? ['Next: ' + plan.nextStepId] : []),
  ].map(clean).join('\n');
}

export async function handlePlansCommand({ client, globals, env, cwd, rest, options, printOutput }: CliCommandContext) {
  const [action, id, step] = rest;
  const intake = action === 'import' || action === 'check';
  const allowed = intake ? ['file'] : action === 'advance' ? ['sha', 'plan-version', 'preview-stamp']
    : action === 'pause' || action === 'resume' ? ['plan-version'] : [];
  if (!action || !['check', 'import', 'show', 'next', 'evidence', 'advance', 'pause', 'resume'].includes(action) ||
      rest.length !== (intake ? 1 : action === 'advance' ? 3 : 2) ||
      Object.keys(options).some(k => !allowed.includes(k))) {
    throw new CliUsageError('Use 24h plans check|import|show|next|evidence|advance|pause|resume. See 24h help.');
  }
  let expectedId: string;
  let body: unknown;
  if (intake) {
    const path = getStringOption(options, 'file');
    if (!path) throw new CliUsageError('Provide --file <plan.json>.');
    try {
      const plan = parseWorkPlan(parseOrderJson(await readFile(resolve(cwd, path), 'utf8')));
      expectedId = plan.externalId;
      body = plan;
    } catch (error) {
      throw new CliUsageError(error instanceof Error ? error.message : 'Invalid work plan.');
    }
  } else {
    if (!validOrderId(id)) throw new CliUsageError('Provide a plan ID.');
    expectedId = id;
    const version = getStringOption(options, 'plan-version');
    if (version !== undefined && (!/^(0|[1-9][0-9]*)$/.test(version) || !Number.isSafeInteger(Number(version)))) {
      throw new CliUsageError('Use --plan-version <controlVersion> from plans show.');
    }
    const condition = version === undefined ? {} : { expectedControlVersion: Number(version) };
    if (action === 'advance') {
      const baseSha = getStringOption(options, 'sha');
      if (!fullOrderSha(baseSha) || !validOrderId(step)) throw new CliUsageError('Use nextStepId and --sha <expectedBaseSha> from plans show.');
      const stamp = getStringOption(options, 'preview-stamp');
      if (stamp !== undefined && (version === undefined || !/^[a-f0-9]{64}$/.test(stamp))) {
        throw new CliUsageError('Use --preview-stamp with --plan-version from the same plans next read.');
      }
      body = { stepId: step, baseSha, ...condition, ...(stamp ? { previewStamp: stamp } : {}) };
    } else if (action !== 'show') body = condition;
  }
  const ws = await client.resolveWorkspaceId(globals, env, cwd);
  const path = intake ? API_ROUTES.plans(ws) + (action === 'check' ? '/check' : '') :
    API_ROUTES.plan(ws, expectedId) + (action === 'show' ? '' : '/' + action);
  if (action === 'next') {
    const preview = await client.request<PlanStepPreview>('GET', path);
    if (!matchesStepPreview(preview, ws, expectedId)) throw new Error('Incomplete or mismatched step preview.');
    printOutput(globals.json, preview, formatNext(preview));
    return 0;
  }
  if (action === 'evidence') {
    const data = await client.request<PlanEvidence>('GET', path);
    const summary = summarizePlanEvidence(data, ws, expectedId);
    if (!summary) throw new Error('Incomplete or mismatched plan evidence.');
    printOutput(globals.json, data, formatEvidence(data, summary));
    return 0;
  }
  const result = await client.request<PlanReceipt>(action === 'show' ? 'GET' : 'POST', path, body);
  if (result?.schema !== PLAN_RECEIPT_SCHEMA || result.externalId !== expectedId || result.workspaceId !== ws) {
    throw new Error('The daemon did not confirm this plan. Inspect the original ID before continuing.');
  }
  const summary = [
    result.externalId + '  ' + result.status + '  ' + result.goal,
    result.targetBranch + ' @ ' + result.expectedBaseSha + (result.paused ? '  paused' :
      result.autoAdvanceOnMerge ? '  advance on local merge' : '  manual advancement'),
    ...(result.controlVersion !== undefined ? ['Plan controls: ' + result.controlVersion] : []),
    ...result.steps.map((s, i) => (i + 1) + '. ' + s.externalId + '  [' + s.status + '] ' + s.goal +
      '  → ' + (s.ownerPaneId ?? s.developerPaneId) + (s.dependsOn.length ? '  after ' + s.dependsOn.join(', ') : '') +
      (s.mergedSha ? '  merged ' + s.mergedSha : '')),
    ...result.blockers.map(b => 'Blocked: ' + b),
    ...(result.nextStepId ? ['Next: ' + result.nextStepId] : []),
  ].join('\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' ');
  printOutput(globals.json, result, summary);
  return 0;
}
