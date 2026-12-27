import {
  PLAN_RECEIPT_SCHEMA, parseWorkPlan, stepOrder, type OrderReceipt, type PlanReceipt, type PlanStepPreview, type WorkPlan, type WorkspaceConfig,
} from '@24hours/shared';
import { DaemonHttpError } from '../errors.js';
import { inspectInput, planPolicy } from './preview.js';
import { matchOrder, matchPlan, type PlanRecord } from '../store/domains/orders.js';
import { WorkOrderService, type Services } from './service.js';

export class WorkPlanService {
  private readonly orders: WorkOrderService;
  constructor(private readonly ctx: Services) { this.orders = new WorkOrderService(ctx); }

  private find(ws: WorkspaceConfig, id: string) {
    const plan = this.ctx.store.getPlan(id);
    if (plan?.workspaceId !== ws.id) throw new DaemonHttpError(404, 'PLAN_NOT_FOUND', 'Plan not found in this workspace.');
    return plan;
  }

  async intake(ws: WorkspaceConfig, raw: unknown, preview = false, deferStart = false) {
    let contract: WorkPlan;
    try { contract = parseWorkPlan(raw); }
    catch (error) { throw new DaemonHttpError(400, 'INVALID_PLAN', error instanceof Error ? error.message : 'Invalid plan.'); }
    const prior = this.ctx.store.getPlan(contract.externalId);
    if (prior) {
      matchPlan(prior, ws.id, contract);
      return { created: false, receipt: await this.show(ws, contract.externalId) };
    }
    const first = contract.steps[0]!;
    const seed = this.orders.prepareOrder(ws, stepOrder(first, contract.baseSha), {
      externalId: contract.externalId, goal: contract.goal, dependsOn: first.dependsOn,
    });
    for (const step of contract.steps.slice(1)) this.orders.assignment(ws, stepOrder(step, contract.baseSha));
    for (const id of [contract.externalId, ...contract.steps.map(s => s.externalId)]) {
      if (this.ctx.store.getOrder(id) || this.ctx.store.planReservation(id)) {
        throw new DaemonHttpError(409, 'PLAN_ID_RESERVED', 'An existing order or plan already owns ' + id + '.');
      }
    }
    await this.orders.assertBase(ws, contract.baseSha);
    const record: PlanRecord = {
      workspaceId: ws.id, targetBranch: ws.defaultBranch, contract, policy: planPolicy(ws, contract), paused: false,
    };
    if (preview) {
      const receipt: PlanReceipt = {
        schema: PLAN_RECEIPT_SCHEMA, workspaceId: ws.id, externalId: contract.externalId, goal: contract.goal,
        targetBranch: ws.defaultBranch, baseSha: contract.baseSha, expectedBaseSha: contract.baseSha,
        paused: false, autoAdvanceOnMerge: contract.autoAdvanceOnMerge, status: 'preview', blockers: [],
        steps: contract.steps.map((s, i) => ({ ...s, status: i ? 'pending' : 'eligible' })),
      };
      return { created: false, receipt };
    }
    this.assertPolicy(ws, record);
    const issued = this.ctx.store.createPlan(record, seed);
    if (issued) await this.orders.afterIntake(ws, issued, deferStart);
    return { created: !!issued, receipt: await this.show(ws, contract.externalId) };
  }

  private assertPolicy(ws: WorkspaceConfig, record: PlanRecord) {
    const latest = this.ctx.store.getWorkspace(ws.id);
    if (!latest || planPolicy(latest, record.contract) !== record.policy) {
      throw new DaemonHttpError(409, 'PLAN_POLICY_CHANGED', 'The plan target, team or verification settings changed.');
    }
  }

  async show(ws: WorkspaceConfig, id: string, read?: {
    order: (externalId: string, revision: number) => Promise<OrderReceipt>;
    head: (branch: string) => Promise<string>;
  }): Promise<PlanReceipt> {
    const record = this.find(ws, id);
    const { contract, targetBranch } = record;
    const steps: PlanReceipt['steps'] = [];
    const blockers = new Set<string>();
    let expectedBaseSha = contract.baseSha;
    let activeStepId: string | undefined;
    let pending: PlanReceipt['steps'][number] | undefined;
    for (const item of contract.steps) {
      const order = this.ctx.store.getOrder(item.externalId);
      if (!order) {
        const future = { ...item, status: 'pending' as const };
        pending ??= future;
        steps.push(future);
        continue;
      }
      if (order.plan?.externalId !== id || order.workspaceId !== ws.id || order.contract.baseSha !== expectedBaseSha ||
          pending || activeStepId) {
        blockers.add('PLAN_HISTORY_CONFLICT');
        steps.push({ ...item, status: 'unknown' });
        continue;
      }
      const receipt = await (read?.order(item.externalId, order.revision) ?? this.orders.receipt(ws, item.externalId));
      steps.push({ ...item, taskId: receipt.taskId, status: receipt.status, baseSha: receipt.baseSha,
        candidateSha: receipt.candidateSha, ownerPaneId: receipt.owner.paneId, mergedSha: receipt.mergeReceipt?.mergedSha });
      if (receipt.merged && receipt.accepted && receipt.mergeReceipt?.targetBranch === targetBranch &&
          receipt.mergeReceipt.targetBefore === expectedBaseSha) {
        expectedBaseSha = receipt.mergeReceipt.mergedSha;
      } else {
        activeStepId = item.externalId;
        if (['blocked', 'unknown', 'rework', 'retired', 'merged'].includes(receipt.status)) {
          blockers.add('PLAN_STEP_NEEDS_ATTENTION');
          for (const code of receipt.blockers) blockers.add(code);
        }
      }
    }
    const complete = !activeStepId && !pending && !blockers.size;
    if (!complete) {
      try { this.assertPolicy(ws, record); } catch { blockers.add('PLAN_POLICY_CHANGED'); }
      try {
        const target = await (read?.head(targetBranch) ?? this.ctx.gitManager.getHeadSha(ws.repoPath, 'refs/heads/' + targetBranch));
        if (target !== expectedBaseSha) {
          blockers.add('PLAN_TARGET_CHANGED');
        }
      } catch { blockers.add('PLAN_TARGET_UNKNOWN'); }
    }
    const latest = this.find(ws, id);
    if (!complete && latest.paused) blockers.add('PLAN_PAUSED');
    if (!activeStepId && pending && !blockers.size) pending.status = 'eligible';
    return {
      schema: PLAN_RECEIPT_SCHEMA, workspaceId: ws.id, externalId: id, goal: contract.goal, targetBranch,
      baseSha: contract.baseSha, expectedBaseSha, autoAdvanceOnMerge: contract.autoAdvanceOnMerge, paused: latest.paused,
      controlVersion: latest.controlVersion ?? 0,
      status: complete ? 'completed' : blockers.size ? 'blocked' : activeStepId ? 'working' : 'ready',
      blockers: [...blockers], nextStepId: pending?.status === 'eligible' ? pending.externalId : undefined, activeStepId, steps,
    };
  }

  async pause(ws: WorkspaceConfig, id: string, paused: boolean, expectedVersion?: number) {
    const record = this.find(ws, id);
    if (record.paused !== paused && expectedVersion !== undefined && expectedVersion !== (record.controlVersion ?? 0)) {
      throw new DaemonHttpError(409, 'PLAN_CHANGED', 'Read the current pause state before changing it.');
    }
    this.ctx.store.setPlanPaused(record, paused);
    return this.show(ws, id);
  }

  async previewNext(ws: WorkspaceConfig, id: string): Promise<PlanStepPreview> {
    const before = await this.show(ws, id);
    const record = this.find(ws, id);
    const step = record.contract.steps.find(s => s.externalId === before.nextStepId);
    if (!step || before.status !== 'ready' || record.paused || (record.controlVersion ?? 0) !== before.controlVersion) {
      throw new DaemonHttpError(409, 'PLAN_NOT_ELIGIBLE', 'Read the latest plan before inspecting the next step.');
    }
    const control = { planId: id, controlVersion: record.controlVersion ?? 0 };
    const document = stepOrder(step, before.expectedBaseSha);
    const preview = await inspectInput(this.ctx, ws, document, control);
    const latest = this.find(ws, id);
    this.assertPolicy(ws, latest);
    if (latest.paused || (latest.controlVersion ?? 0) !== control.controlVersion || this.ctx.store.getOrder(step.externalId)) {
      throw new DaemonHttpError(409, 'PLAN_CHANGED', 'Review the current plan before starting a step.');
    }
    return { ...preview, document, ...control };
  }

  async advance(ws: WorkspaceConfig, id: string, stepId: string, baseSha: string, options: {
    expectedVersion?: number; stamp?: string;
  } = {}) {
    const { stamp } = options;
    let deferStart = false;
    const version = options.expectedVersion ?? this.find(ws, id).controlVersion ?? 0;
    const before = await this.show(ws, id);
    const step = before.steps.find(s => s.externalId === stepId);
    if (step?.taskId && step.baseSha === baseSha) return before;
    if (version !== before.controlVersion) throw new DaemonHttpError(409, 'PLAN_CHANGED', 'Review this step after the pause.');
    if (!step || before.nextStepId !== stepId || before.expectedBaseSha !== baseSha) {
      throw new DaemonHttpError(409, 'PLAN_NOT_ELIGIBLE', 'Check the active step, confirmed merges and current input revision.');
    }
    const record = this.find(ws, id);
    this.assertPolicy(ws, record);
    const item = record.contract.steps.find(s => s.externalId === stepId)!;
    const document = stepOrder(item, baseSha);
    if (stamp !== undefined) {
      const preview = await inspectInput(this.ctx, ws, document, { planId: id, controlVersion: version });
      deferStart = preview.waiting;
      if (preview.stamp !== stamp) {
        // The same step can claim the lane while a parallel preview reads Git.
        // Only resolve an exact match. A different occupant changes the decision.
        const existing = this.ctx.store.getOrder(stepId);
        if (existing?.plan?.externalId === id) {
          matchOrder(existing, ws.id, document);
          return this.show(ws, id);
        }
        throw new DaemonHttpError(409, 'INTAKE_CHANGED', 'Inspect this step again before starting.');
      }
    }
    await this.orders.import(ws, document, {
      plan: { externalId: id, goal: record.contract.goal, dependsOn: item.dependsOn }, planVersion: version, deferStart,
    });
    return this.show(ws, id);
  }

  /** Triggered only by a durable local merge of the immediate predecessor. No timer or startup replay. */
  async afterMerge(ws: WorkspaceConfig, orderId: string) {
    const id = this.ctx.store.getOrder(orderId)?.plan?.externalId;
    if (!id) return;
    const plan = this.find(ws, id);
    if (!plan.contract.autoAdvanceOnMerge || plan.paused) return;
    const index = plan.contract.steps.findIndex(s => s.externalId === orderId);
    const following = index >= 0 ? plan.contract.steps[index + 1] : undefined;
    if (!following || this.ctx.store.getOrder(following.externalId)) return;
    const receipt = await this.show(ws, id);
    if (receipt.nextStepId === following.externalId) {
      await this.advance(ws, id, following.externalId, receipt.expectedBaseSha, { expectedVersion: plan.controlVersion ?? 0 });
    }
  }
}
