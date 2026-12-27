import { createHash } from 'node:crypto';
import { PLAN_SCHEMA, type IntakeResult, type WorkspaceConfig, type WorkPlan } from '@24hours/shared';
import { DaemonHttpError } from '../errors.js';
import { verificationPolicy } from '../gitManager.js';
import { computePaneStartupConfigSignature } from '../pty/platformHelpers.js';
import { rulesForOrder } from './memory.js';
import type { Services } from './service.js';

export function planPolicy(ws: WorkspaceConfig, plan: Pick<WorkPlan, 'steps'>) {
  const participants = new Set(plan.steps.flatMap(s => [s.developerPaneId, ...s.reviewerPaneIds, s.advisorPaneId]));
  const team = ws.panes.filter(p => participants.has(p.id) || p.role === 'review').map(p =>
    [p.id, computePaneStartupConfigSignature(p)])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return createHash('sha256').update(JSON.stringify([
    ws.repoPath, ws.defaultBranch, ws.worktreeEnabled, ws.repoConfigTrusted, ws.worktreeSetupCommand, ws.worktreeLinkPaths,
    ws.reviewMode, ws.maxReviewRounds, ws.mergeAuthority, verificationPolicy(ws), team,
  ])).digest('hex');
}

/** Read-only preview for new intake and for an existing plan's next step. */
export async function inspectInput(
  ctx: Services, ws: WorkspaceConfig, document: IntakeResult['document'], plan?: { planId: string; controlVersion: number },
) {
  const latest = ctx.store.getWorkspace(ws.id);
  if (!latest || latest.updatedAt !== ws.updatedAt) throw new DaemonHttpError(409, 'INTAKE_CHANGED', 'Refresh the workspace.');
  const steps = document.schema === PLAN_SCHEMA ? document.steps : [{ ...document, dependsOn: [] }];
  // An authorized earlier step may introduce a later step's tests. Their
  // identities are only known at the recorded merge that starts that step.
  const earlier = new Set<string>();
  const controls: NonNullable<IntakeResult['controls']> = [];
  const pinned: typeof controls = [];
  for (const step of steps) {
    for (const criterion of step.acceptance) {
      for (const path of criterion.metric?.testFiles ?? []) {
        const entry = { orderId: step.externalId, criterionId: criterion.id, path };
        controls.push(entry);
        if (!earlier.has(path)) pinned.push(entry);
      }
    }
    for (const path of step.allowedPaths) earlier.add(path);
  }
  if (pinned.length) {
    const blobs = await ctx.gitManager.orderTestBlobs(latest.repoPath, document.baseSha, pinned.map(item => item.path));
    for (const item of pinned) {
      const blob = blobs.get(item.path);
      if (!blob) throw new DaemonHttpError(409, 'ORDER_TEST_MISSING', 'Check the protected test file in the input commit.', item);
      item.blob = blob;
    }
  }
  const paths = new Set(steps.flatMap(s => s.allowedPaths));
  const people = new Set(steps.flatMap(s => [s.developerPaneId, ...s.reviewerPaneIds, s.advisorPaneId]));
  const participants = latest.panes.filter(p => people.has(p.id)).map(({ id, name, role, adapterId, model }) =>
    ({ id, name, role, adapterId, model }));
  const checks = latest.verifyCommands.map(c => ({ id: c.id, name: c.name, optional: !!c.optional }));
  const rules = await rulesForOrder(ctx, latest, [...paths], document.baseSha);
  const waiting = ctx.store.orderLaneOccupied(ws.id);
  const stamp = createHash('sha256').update(JSON.stringify([
    ws.id, document, planPolicy(latest, { steps }), rules, participants, checks, controls, waiting, plan,
  ])).digest('hex');
  return {
    workspaceId: ws.id, targetBranch: ws.defaultBranch, document, stage: 'preview' as const,
    stamp, participants, checks, rules, controls, waiting,
  };
}
