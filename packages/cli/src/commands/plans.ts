import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  API_ROUTES, PLAN_RECEIPT_SCHEMA, fullOrderSha, parseWorkPlan, validOrderId, type PlanReceipt,
} from '@24hours/shared';
import { CliUsageError, getStringOption } from '../args.js';
import type { CliCommandContext } from './context.js';

export async function handlePlansCommand({ client, globals, env, cwd, rest, options, printOutput }: CliCommandContext) {
  const [action, id, step] = rest;
  const intake = action === 'import' || action === 'check';
  const allowed = intake ? ['file'] : action === 'advance' ? ['sha', 'plan-version']
    : action === 'pause' || action === 'resume' ? ['plan-version'] : [];
  if (!action || !['check', 'import', 'show', 'advance', 'pause', 'resume'].includes(action) ||
      rest.length !== (intake ? 1 : action === 'advance' ? 3 : 2) ||
      Object.keys(options).some(k => !allowed.includes(k))) {
    throw new CliUsageError('Use 24h plans check|import|show|advance|pause|resume. See 24h help.');
  }
  let expectedId: string;
  let body: unknown;
  if (intake) {
    const path = getStringOption(options, 'file');
    if (!path) throw new CliUsageError('Provide --file <plan.json>.');
    try {
      const plan = parseWorkPlan(JSON.parse(await readFile(resolve(cwd, path), 'utf8')));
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
      body = { stepId: step, baseSha, ...condition };
    } else if (action !== 'show') body = condition;
  }
  const ws = await client.resolveWorkspaceId(globals, env, cwd);
  const path = intake ? API_ROUTES.plans(ws) + (action === 'check' ? '/check' : '') :
    API_ROUTES.plan(ws, expectedId) + (action === 'show' ? '' : '/' + action);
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
