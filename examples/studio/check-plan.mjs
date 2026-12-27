// Offline consistency check. Supply the plan, workspace and target independently.
import { readFileSync } from 'node:fs';
import { stdin } from 'node:process';
import { text } from 'node:stream/consumers';
import { isDeepStrictEqual } from 'node:util';
import { checkReceipt, parseProofJson } from './check-receipt.mjs';

const [file, workspaceId, branch, ...args] = process.argv.slice(2);
const previousFile = args[0] && !args[0].startsWith('--') ? args.shift() : undefined;
const directory = args[0] === '--repo' ? args[1] : undefined;
if (!file || !workspaceId || !branch || args.length && (!directory || args.length !== 2)) {
  throw new Error('Use: node check-plan.mjs <plan.json> <workspace-id> <target-branch> [prior.json] [--repo <local-checkout>] < evidence.json');
}
const fail = message => { throw new Error(message); };
const commit = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/.test(value);
const stamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
function sorted(ids) {
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length) fail('Repeated or missing references.');
  return [...ids].sort();
}

// Rebuild the stable dependency order from the studio document. The server
// may have received prerequisites after the steps which depend on them.
function sequence(input) {
  if (input.schema !== '24hours.plan.v1' || input.executor !== '24hours' || !validId(input.externalId) ||
      !commit(input.baseSha) || !Array.isArray(input.steps) || !input.steps.length || input.steps.length > 30 ||
      input.autoAdvanceOnMerge !== undefined && typeof input.autoAdvanceOnMerge !== 'boolean') fail('Invalid original plan.');
  const seen = new Set();
  const ordered = [];
  while (ordered.length < input.steps.length) {
    const next = input.steps.find(s => !seen.has(s.externalId) && s.dependsOn.every(id => seen.has(id)));
    if (!next || !validId(next.externalId) || next.externalId === input.externalId) fail('Invalid original dependencies.');
    seen.add(next.externalId);
    ordered.push(next);
  }
  return ordered;
}

function contract(step) {
  return {
    externalId: step.externalId, goal: step.goal.trim(), dependsOn: sorted(step.dependsOn),
    allowedPaths: sorted(step.allowedPaths), developerPaneId: step.developerPaneId,
    reviewerPaneIds: sorted(step.reviewerPaneIds), advisorPaneId: step.advisorPaneId,
    acceptance: step.acceptance.map(c => ({ ...c, description: c.description.trim(), metric: c.metric &&
      { ...c.metric, unit: c.metric.unit.trim(), testFiles: sorted(c.metric.testFiles) } })),
  };
}

function verify(input, bundle, prior) {
  const original = sequence(input);
  const { plan, orders, observedAt, target } = bundle;
  if (bundle.schema !== '24hours.plan-evidence.v1' || plan?.schema !== '24hours.plan-receipt.v1' ||
      !stamp(observedAt) || plan.workspaceId !== workspaceId || plan.targetBranch !== branch ||
      plan.externalId !== input.externalId || plan.goal !== input.goal.trim() || plan.baseSha !== input.baseSha ||
      plan.autoAdvanceOnMerge !== (input.autoAdvanceOnMerge ?? false) || typeof plan.paused !== 'boolean' ||
      !Number.isSafeInteger(plan.controlVersion) || plan.controlVersion < 0 || !Array.isArray(plan.blockers) ||
      !Array.isArray(plan.steps) || plan.steps.length !== original.length || !Array.isArray(orders)) {
    fail('Unknown or mismatched plan. Check the original document, workspace and target.');
  }
  if (prior && (prior.observedAt > observedAt || prior.orders.length > orders.length ||
      prior.plan.controlVersion > plan.controlVersion || prior.plan.controlVersion === plan.controlVersion &&
      prior.plan.paused !== plan.paused)) fail('Stale plan evidence.');

  let base = input.baseSha;
  let lastMerge;
  let merged = 0;
  let started = 0;
  const steps = [];
  const integrated = new Set([base]);
  const tasks = new Set(), attempts = new Set(), deliveries = new Set();
  const gaps = [];
  for (const [index, item] of original.entries()) {
    const step = plan.steps[index];
    if (!isDeepStrictEqual(contract(step), contract(item))) fail('A step differs from the original plan.');
    const r = orders[index];
    if (!r) {
      if (step.taskId || !['pending', 'eligible', 'unknown'].includes(step.status)) fail('A step receipt is missing.');
      continue;
    }
    if (started !== merged || r.baseSha !== base || r.baseChanges?.length || r.targetBranch !== branch ||
        r.plan?.externalId !== plan.externalId || r.plan.goal !== plan.goal ||
        !isDeepStrictEqual(sorted(r.plan.dependsOn), sorted(item.dependsOn)) ||
        step.taskId !== r.taskId || step.baseSha !== r.baseSha || step.ownerPaneId !== r.owner?.paneId ||
        step.status !== r.status || step.candidateSha !== r.candidateSha || step.mergedSha !== r.mergeReceipt?.mergedSha ||
        r.observedAt > observedAt || lastMerge && (r.observedAt < lastMerge || r.receivedAt && r.receivedAt < lastMerge ||
          r.delivery?.at && r.delivery.at < lastMerge) ||
        tasks.has(r.taskId) || attempts.has(r.attemptId)) fail('Broken step, task or input chain.');
    tasks.add(r.taskId);
    attempts.add(r.attemptId);
    for (const delivery of [r.delivery, ...r.reviewers.map(v => v.delivery), r.synthesis?.delivery]) {
      if (!delivery?.id) continue;
      if (deliveries.has(delivery.id)) fail('One handoff was attributed to more than one participant.');
      deliveries.add(delivery.id);
    }
    const { dependsOn, ...fields } = item;
    const order = { ...fields, schema: '24hours.order.v1', executor: '24hours', baseSha: base };
    const known = prior?.orders[index];
    // Only a pause can replace a never-issued token without a new attempt.
    const held = known && known.status === 'waiting' && known.delivery?.status === 'not_sent' &&
      !known.delivery.id && !known.receivedAt && !known.candidateSha && !known.requirements?.length &&
      known.attempt === 1 && known.taskId === r.taskId && known.revision < r.revision &&
      prior.plan.controlVersion < plan.controlVersion && known.attemptId !== r.attemptId;
    const proof = checkReceipt(order, workspaceId, r, held ? undefined : known);
    if (proof.evidenceGaps.length) gaps.push({ step: item.externalId, missing: proof.evidenceGaps });
    started++;
    steps.push({ ...proof, mergedSha: proof.merged ? step.mergedSha : undefined });
    if (!proof.merged) continue;
    if (!commit(step.mergedSha) || integrated.has(step.mergedSha)) fail('Invalid integration commit.');
    base = step.mergedSha;
    integrated.add(base);
    lastMerge = r.mergeReceipt.mergedAt;
    merged++;
  }
  const complete = merged === original.length;
  if (orders.length !== started || !gaps.length && base !== plan.expectedBaseSha ||
      complete && (plan.blockers.length || plan.nextStepId || plan.activeStepId) ||
      complete !== (plan.status === 'completed') && !gaps.length) fail('The plan summary contradicts its step evidence.');
  const verified = complete && !gaps.length && steps.every(s => s.accepted && s.merged);
  const targetState = !commit(target?.sha) ? 'unknown' : target.sha !== base ? 'moved' :
    !target.checkedOutBranch ? 'unknown' : target.checkedOutBranch !== branch ? 'other_branch' :
    target.dirty === true ? 'dirty' : target.dirty === false ? 'aligned' : 'unknown';
  return { externalId: input.externalId, workspaceId, targetBranch: branch, observedAt,
    status: gaps.length ? 'unknown' : plan.status, verified, currentAtCapture: verified && targetState === 'aligned',
    resultSha: verified ? base : undefined, targetState, observedTargetSha: target?.sha, steps, evidenceGaps: gaps };
}

try {
  const input = parseProofJson(readFileSync(file, 'utf8'));
  const prior = previousFile ? parseProofJson(readFileSync(previousFile, 'utf8')) : undefined;
  if (prior) verify(input, prior);
  const evidence = parseProofJson(await text(stdin));
  const result = verify(input, evidence, prior);
  if (directory && result.verified) {
    const { checkRepository } = await import('./check-git.mjs');
    result.repository = checkRepository(directory, branch, evidence.orders);
    if (!result.repository.verified) {
      result.status = 'unknown';
      result.verified = false;
      result.currentAtCapture = false;
      delete result.resultSha;
    }
  }
  console.log(JSON.stringify(result, null, 2));
  if (!result.currentAtCapture || directory && !result.repository?.current) process.exitCode = 2;
} catch (error) {
  console.error(JSON.stringify({ status: 'unknown', verified: false, error: error.message }));
  process.exitCode = 1;
}
