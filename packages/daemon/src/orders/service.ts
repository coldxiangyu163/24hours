import {
  canReceiveTaskPrompt, fullOrderSha, isRecord, onlyKeys, parseWorkOrder, validOrderId, validOrderText,
  type OrderBaseConfirmation, type OrderBasePreview, type OrderCompletion, type OrderDecision, type OrderMember, type OrderReceipt, type OrderReview, type Task, type WorkspaceConfig, type WorkOrder,
} from '@24hours/shared';
import { DaemonHttpError } from '../errors.js';
import { TASK_COMPLETION_ALERT_KINDS } from '../taskAlerts.js';
import { newId } from '../execUtil.js';
import { verificationPolicy } from '../gitManager.js';
import type { DaemonRouteContext } from '../server/context.js';
import type { Fact } from '../store/domains/deliveryFacts.js';
import { executionContract, matchOrder, type OrderAttempt, type OrderRecord, type OrderSeed } from '../store/domains/orders.js';
import { computePaneStartupConfigSignature } from '../pty/platformHelpers.js';
import { orderMemberMatches, orderPolicyCurrent, orderTransport, orderVotes, reviewKey } from './evidence.js';
import { rulesForOrder } from './memory.js';
import { candidateMeasurements, measurementsPassed } from './measurements.js';
import { readOrderReceipt, unstartedOrder, type WaitingInputSnapshot } from './receipt.js';

export type Services = Pick<DaemonRouteContext, 'store' | 'orchestrator' | 'gitManager' | 'wsHub' | 'ptyManager'>;
type Actor = { paneId: string; hookToken: string };

function invalid(message: string): never { throw new DaemonHttpError(400, 'INVALID_ORDER', message); }
function conflict(code: string, message: string): never { throw new DaemonHttpError(409, code, message); }

function member(ws: WorkspaceConfig, id: string, role: 'dev' | 'review' | 'advisor'): OrderMember {
  const pane = ws.panes.find(p => p.id === id && p.role === role && canReceiveTaskPrompt(p));
  if (pane && role === 'dev' && pane.permissionScope === 'read-only') return invalid('The developer needs a writable agent pane.');
  if (!pane) return invalid('The selected ' + role + ' must be an agent pane in this workspace.');
  return { paneId: pane.id, adapterId: pane.adapterId, name: pane.name };
}

function newAttempt(owner: OrderMember): OrderAttempt {
  return { id: newId('attempt'), createdAt: new Date().toISOString(), owner, phase: 'waiting', requests: {} };
}

function receiptAction(input: Record<string, unknown>): OrderCompletion | OrderReview {
  if (!validOrderId(input.attemptId) || !fullOrderSha(input.headSha) || !validOrderText(input.summary)) {
    return invalid('Specify the current attemptId, full headSha and summary.');
  }
  const fields = { attemptId: input.attemptId, headSha: input.headSha, summary: input.summary.trim() };
  if (onlyKeys(input, ['attemptId', 'headSha', 'summary', 'decision']) &&
      (input.decision === 'approved' || input.decision === 'changes_requested')) {
    return { ...fields, decision: input.decision };
  }
  if (!onlyKeys(input, ['attemptId', 'headSha', 'summary', 'risks']) || !Array.isArray(input.risks) ||
      input.risks.length > 20 || !input.risks.every(v => validOrderText(v, 500))) {
    return invalid('Completion requires an explicit risks array. Review requires a decision.');
  }
  return { ...fields, risks: input.risks };
}

function confirmInput(raw: Record<string, unknown>): OrderBaseConfirmation {
  const { requestId, attemptId, fromSha, toSha, reason } = raw;
  if (!onlyKeys(raw, ['requestId', 'attemptId', 'fromSha', 'toSha', 'reason', 'confirmHumanApproval']) ||
      raw.confirmHumanApproval !== true || !validOrderId(requestId) || !validOrderId(attemptId) ||
      !fullOrderSha(fromSha) || !fullOrderSha(toSha) || fromSha === toSha || !validOrderText(reason, 1000)) {
    return invalid('Confirm both input revisions, the waiting assignment and a reason.');
  }
  return { requestId, attemptId, fromSha, toSha, reason: reason.trim() };
}

function humanDecision(raw: Record<string, unknown>): OrderDecision {
  if (!onlyKeys(raw, ['requestId', 'attemptId', 'expectedHeadSha', 'decision', 'reason', 'confirmHumanApproval', 'developerPaneId']) ||
      raw.confirmHumanApproval !== true || !validOrderId(raw.requestId) || !validOrderId(raw.attemptId) ||
      !fullOrderSha(raw.expectedHeadSha) || !validOrderText(raw.reason, 1000) ||
      (raw.decision !== 'authorize_once' && raw.decision !== 'archive') ||
      (raw.developerPaneId !== undefined && (raw.decision === 'archive' || !validOrderId(raw.developerPaneId)))) {
    return invalid('Confirm a specific one-time decision, reason, attempt and checkout revision.');
  }
  return { requestId: raw.requestId, attemptId: raw.attemptId, expectedHeadSha: raw.expectedHeadSha,
    decision: raw.decision, reason: raw.reason.trim(), developerPaneId: raw.developerPaneId };
}

export class WorkOrderService {
  constructor(private readonly ctx: Services) {}

  find(workspaceId: string, id: string) {
    const order = this.ctx.store.getOrder(id);
    if (!order || order.workspaceId !== workspaceId) throw new DaemonHttpError(404, 'ORDER_NOT_FOUND', 'Unknown work order in this workspace.');
    return order;
  }

  async receipt(ws: WorkspaceConfig, id: string, waiting?: WaitingInputSnapshot) {
    const receipt = await readOrderReceipt(this.ctx.store, this.ctx.gitManager, ws, this.find(ws.id, id), waiting);
    if (!['dispatched', 'received', 'review'].includes(receipt.status)) return receipt;
    const needs: { member: OrderMember; delivery: OrderReceipt['delivery']; role: 'dev' | 'review' | 'advisor' }[] =
      receipt.execution ? receipt.reviewers.filter(r => !r.decision).map(r => ({ ...r, role: 'review' })) :
        [{ member: receipt.owner, delivery: receipt.delivery, role: 'dev' }];
    if (receipt.synthesis && !receipt.synthesis.decision) needs.push({ ...receipt.synthesis, role: 'advisor' });
    const panes = this.ctx.ptyManager.listWorkspacePaneStates(ws.id, ws.panes, ws.repoPath);
    for (const { member, delivery, role } of needs) {
      if (!delivery.id || delivery.status === 'writing') continue;
      const runtime = panes.find(p => p.paneId === member.paneId);
      if (!runtime) continue;
      const reason = runtime.status === 'exited' ? (delivery.status === 'delivered' ? 'interrupted' : 'stopped') :
        runtime.needsRestart ? 'restart' : runtime.stalled ? 'stalled' :
          runtime.status === 'waiting_input' || runtime.status === 'blocked' ? 'input' : undefined;
      if (!reason) continue;
      receipt.waitingFor = { paneId: member.paneId, name: member.name, role, reason, handoffId: delivery.id };
      if (reason === 'stopped') receipt.next = 'start_recipient';
      break;
    }
    return receipt;
  }

  private save(order: OrderRecord, fact?: Fact) {
    this.ctx.store.saveOrder(order, fact);
    const task = this.ctx.store.getTask(order.taskId);
    if (task) this.ctx.wsHub.broadcastBoardUpdated(order.workspaceId, 'task_updated', task);
  }

  private assertActor(ws: WorkspaceConfig, who: Actor, assigned: OrderMember, role: 'dev' | 'review' | 'advisor') {
    if (who.paneId !== assigned.paneId ||
        !this.ctx.ptyManager.verifyHookToken(ws.id, who.paneId, who.hookToken) ||
        !ws.panes.some(p => p.id === who.paneId && p.role === role && p.adapterId === assigned.adapterId)) {
      throw new DaemonHttpError(403, 'ORDER_ACTOR_MISMATCH', 'The assigned pane and current hook credentials are required.');
    }
  }

  private available(ws: WorkspaceConfig, order: OrderRecord): boolean {
    return !this.ctx.store.orderLaneOccupied(ws.id, order.taskId);
  }

  async assertBase(ws: WorkspaceConfig, baseSha: string) {
    if (!ws.worktreeEnabled || !ws.repoPath || ws.repoConfigTrusted === false) {
      conflict('ORDER_WORKTREE_REQUIRED', 'Choose a workspace with enabled worktrees and reviewed repository settings.');
    }
    const head = await this.ctx.gitManager.getHeadSha(ws.repoPath, 'refs/heads/' + ws.defaultBranch);
    if (head !== baseSha) conflict('ORDER_BASE_CHANGED', 'The target branch no longer matches the supplied base commit.');
  }

  assignment(ws: WorkspaceConfig, contract: WorkOrder) {
    const owner = member(ws, contract.developerPaneId, 'dev');
    const reviewers = contract.reviewerPaneIds.map(id => member(ws, id, 'review'));
    const seats = ws.panes.filter(p => p.role === 'review');
    if (ws.reviewMode === 'dual_consensus' && (reviewers.length < 2 || seats.length !== reviewers.length)) {
      return invalid('Dual consensus requires all configured review panes.');
    }
    const needsSynthesis = ws.reviewMode === 'advisor_synthesizes' && seats.length > 1;
    if (needsSynthesis && (reviewers.length !== seats.length || !contract.advisorPaneId)) {
      return invalid('Advisor synthesis requires every independent review pane and an explicit advisorPaneId.');
    }
    if (!needsSynthesis && contract.advisorPaneId) return invalid('The workspace does not require a synthesis Advisor.');
    const advisor = contract.advisorPaneId ? member(ws, contract.advisorPaneId, 'advisor') : undefined;
    const ids = new Set(ws.verifyCommands.map(c => c.id));
    if (ids.size !== ws.verifyCommands.length || contract.acceptance.some(c =>
      !ws.verifyCommands.some(check => check.id === c.checkId && !check.optional))) {
      return invalid('Each checkId must identify a unique mandatory workspace check.');
    }
    return { owner, reviewers, advisor };
  }

  prepareOrder(ws: WorkspaceConfig, contract: WorkOrder, plan?: OrderRecord['plan']): OrderSeed {
    const { owner, reviewers, advisor } = this.assignment(ws, contract);
    const members = new Set([owner.paneId, ...reviewers.map(p => p.paneId)]);
    if (advisor) members.add(advisor.paneId);
    const memberSignatures = Object.fromEntries(ws.panes.filter(p => members.has(p.id))
      .map(p => [p.id, computePaneStartupConfigSignature(p)]));
    return {
      memberSignatures, advisor,
      workspaceId: ws.id, contract, plan, reviewers, targetBranch: ws.defaultBranch, policy: verificationPolicy(ws),
      repoPath: ws.repoPath, reviewMode: ws.reviewMode ?? 'single', maxAttempts: ws.maxReviewRounds, current: newAttempt(owner),
    };
  }

  async afterIntake(ws: WorkspaceConfig, first: ReturnType<Services['store']['createOrder']>, deferStart = false) {
    if (!first.created) return;
    this.ctx.wsHub.broadcastBoardUpdated(ws.id, 'task_created', first.task);
    // The transaction is committed before checkout preparation or terminal delivery.
    // Confirming a waiting task does not authorize immediate execution.
    if (!deferStart) await this.mutate(ws, first.record.contract.externalId, 'start', { attemptId: first.record.current.id });
  }

  async import(ws: WorkspaceConfig, raw: unknown, options: {
    plan?: OrderRecord['plan']; planVersion?: number; deferStart?: boolean;
  } = {}) {
    const { plan, planVersion } = options;
    let contract;
    try { contract = parseWorkOrder(raw); }
    catch (error) { return invalid(error instanceof Error ? error.message : 'Invalid work order.'); }
    const previous = this.ctx.store.getOrder(contract.externalId);
    if (previous) {
      matchOrder(previous, ws.id, contract);
      return { created: false, receipt: await this.receipt(ws, contract.externalId) };
    }
    const seed = this.prepareOrder(ws, contract, plan);
    await this.assertBase(ws, contract.baseSha);
    if (this.ctx.store.getWorkspace(ws.id)?.updatedAt !== ws.updatedAt) {
      conflict('ORDER_WORKSPACE_CHANGED', 'Read the current workspace before importing.');
    }
    if (plan) {
      const latest = this.ctx.store.getPlan(plan.externalId);
      if (!latest || latest.paused || (latest.controlVersion ?? 0) !== planVersion) {
        conflict('PLAN_CHANGED', 'Review the latest plan before creating another step.');
      }
    }
    const created = this.ctx.store.createOrder(seed);
    await this.afterIntake(ws, created, options.deferStart);
    return { created: created.created, receipt: await this.receipt(ws, contract.externalId) };
  }

  async compareInput(ws: WorkspaceConfig, id: string): Promise<OrderBasePreview> {
    const receipt = await this.receipt(ws, id);
    const order = this.find(ws.id, id);
    const { attemptId, taskId, targetBranch, baseSha, pendingBaseSha } = receipt;
    if (!pendingBaseSha || receipt.revision !== order.revision) {
      return conflict('ORDER_INPUT_STALE', 'Only an untouched, waiting order with a changed target can be compared.');
    }
    const result = await this.ctx.gitManager.compareOrderInput(ws.repoPath, executionContract(order), pendingBaseSha);
    await this.assertBase(ws, pendingBaseSha);
    const latest = this.ctx.store.getWorkspace(ws.id);
    if (!latest || latest.updatedAt !== ws.updatedAt || !this.available(latest, order) ||
        !unstartedOrder(this.ctx.store, order, this.ctx.store.getTask(taskId)) ||
        this.find(ws.id, id).revision !== order.revision) {
      return conflict('ORDER_INPUT_STALE', 'Check the latest workspace and original assignment.');
    }
    return { workspaceId: ws.id, taskId, externalId: id, attemptId, targetBranch, fromSha: baseSha, toSha: pendingBaseSha, ...result };
  }

  async mutate(ws: WorkspaceConfig, id: string, action: string, raw: unknown, actor?: Actor) {
    if (!isRecord(raw) || !validOrderId(raw.attemptId)) return invalid('A current attemptId is required.');
    const initial = this.find(ws.id, id);
    await this.ctx.orchestrator.runTaskExclusive(ws.id, initial.taskId, async task => {
      const order = this.find(ws.id, id);
      const current = order.current;
      if (action === 'confirm-base') {
        const change = confirmInput(raw);
        const previous = order.baseChanges?.find(item => item.requestId === change.requestId);
        if (previous) {
          if (previous.attemptId === change.attemptId && previous.fromSha === change.fromSha &&
              previous.toSha === change.toSha && previous.reason === change.reason) return;
          conflict('ORDER_DECISION_CONFLICT', 'This request already records a different confirmation.');
        }
        const preview = await this.compareInput(ws, id);
        if (preview.attemptId !== change.attemptId || preview.fromSha !== change.fromSha || preview.toSha !== change.toSha ||
            preview.result !== 'compatible') conflict('ORDER_INPUT_STALE', 'Inspect the new input before confirming.');
        // Invalidate late starts from the previous input. No developer attempt has actually run.
        order.current = newAttempt(current.owner);
        order.baseChanges = [...order.baseChanges ?? [], { ...change, at: order.current.createdAt,
          nextAttemptId: order.current.id, changedFiles: preview.changedFiles }];
        this.save(order, { event: 'base_confirmed', headSha: change.toSha });
        return;
      }
      const decision = action === 'resolve' ? humanDecision(raw) : undefined;
      const saved = decision && order.decisions?.find(item => item.requestId === decision.requestId);
      if (decision && saved) {
        if (saved.attemptId === decision.attemptId && saved.expectedHeadSha === decision.expectedHeadSha &&
            saved.reason === decision.reason && saved.decision === decision.decision && saved.developerPaneId === decision.developerPaneId) return;
        conflict('ORDER_DECISION_CONFLICT', 'This request ID already records another decision.');
      }
      if (current.id !== raw.attemptId) {
        if (action === 'retry' && order.history.at(-1)?.attemptId === raw.attemptId &&
            order.history.at(-1)?.reason === raw.reason && (!raw.developerPaneId || current.owner.paneId === raw.developerPaneId)) return;
        conflict('ORDER_ATTEMPT_CHANGED', 'This receipt belongs to an earlier attempt.');
      }
      if (task.archived || task.mergedSha || task.status === 'done') conflict('ORDER_CLOSED', 'The work order is closed.');
      const live = this.ctx.store.getWorkspace(ws.id)!;
      if (!orderPolicyCurrent(order, live, verificationPolicy(live)) || live.defaultBranch !== order.targetBranch) {
        conflict('ORDER_POLICY_CHANGED', 'The pinned verification policy or target branch changed.');
      }
      if (order.plan && action === 'start' && this.ctx.store.getPlan(order.plan.externalId)?.paused) {
        conflict('PLAN_PAUSED', 'Resume this plan before starting a new step.');
      }
      if (action !== 'retry' && !orderMemberMatches(order, live, current.owner, 'dev')) {
        conflict('ORDER_OWNER_CHANGED', 'The developer configuration changed.');
      }
      if (order.advisor && !orderMemberMatches(order, live, order.advisor, 'advisor') ||
          order.reviewers.some(p => !orderMemberMatches(order, live, p, 'review'))) {
        conflict('ORDER_REVIEWER_CHANGED', 'A reviewer configuration changed.');
      }
      if (action === 'start' && onlyKeys(raw, ['attemptId'])) {
        if (current.phase === 'waiting' && (task.worktreePath || task.branchName || order.baseline)) {
          const prepared = await this.receipt(live, id);
          if (prepared.attemptId !== current.id || !prepared.actions.includes('start')) {
            conflict('ORDER_INPUT_STALE', 'Inspect the prepared checkout and the current order before starting.');
          }
        }
        if (current.phase === 'waiting' && this.available(live, order)) await this.dispatch(live, order);
        return;
      }
      if (action === 'retry-review') {
        if (!onlyKeys(raw, ['attemptId', 'handoffId']) || !validOrderId(raw.handoffId)) return invalid('Specify the withdrawn review handoff.');
        const previousId = raw.handoffId;
        if (Object.values(current.previousDeliveries ?? {}).some(entries => entries.some(entry => entry.id === previousId))) return;
        const receipt = await this.receipt(live, id);
        const failed = (receipt.synthesis ? [...receipt.reviewers, receipt.synthesis] : receipt.reviewers).find(r => r.delivery.id === previousId && r.canRedeliver);
        if (!failed || !current.submission) conflict('ORDER_REPLAY_UNSAFE', 'Only a known undelivered review request can be replaced.');
        await this.ctx.gitManager.orderFiles(live, task, executionContract(order).baseSha, current.submission.headSha);
        await this.requestReview(live, order, failed.member);
        return;
      }
      if (decision) return this.retry(live, order, task, {
        attemptId: decision.attemptId, expectedHeadSha: decision.expectedHeadSha,
        reason: decision.reason, developerPaneId: decision.developerPaneId,
      }, decision);
      if (action === 'retry') return this.retry(live, order, task, raw);
      if (!actor) throw new DaemonHttpError(403, 'ORDER_ACTOR_REQUIRED', 'A managed pane must report its own work.');
      if (action === 'review') {
        const data = receiptAction(raw);
        if (!('decision' in data)) return invalid('A review decision is required.');
        return this.review(live, order, task, data, actor);
      }
      this.assertActor(live, actor, current.owner, 'dev');
      this.assertDelivered(order, current.owner, current.assignment);
      if (task.assignedPaneId !== actor.paneId) conflict('ORDER_OWNER_CHANGED', 'The developer no longer owns this task.');
      if (action === 'ack' && onlyKeys(raw, ['attemptId'])) {
        if (!current.receivedAt) {
          current.receivedAt = new Date().toISOString();
          this.save(order, { event: 'received', handoffId: current.assignment });
        }
        return;
      }
      if (action !== 'submit') return invalid('Unknown order action.');
      const data = receiptAction(raw);
      if (!('risks' in data)) return invalid('Submit a completion with risks.');
      return this.submit(live, order, task, data);
    });
    return this.receipt(ws, id);
  }

  private assertDelivered(order: OrderRecord, pane: OrderMember, id?: string) {
    if (orderTransport(this.ctx.store, order, pane, id).status !== 'delivered') {
      conflict('ORDER_DELIVERY_UNKNOWN', 'Wait for final terminal delivery before acknowledging or reviewing.');
    }
  }

  private async dispatch(ws: WorkspaceConfig, order: OrderRecord, expectedHead?: string) {
    const { current } = order;
    const contract = executionContract(order);
    const { owner } = current;
    if (member(ws, owner.paneId, 'dev').adapterId !== owner.adapterId) conflict('ORDER_OWNER_CHANGED', 'The developer changed clients.');
    const planId = !order.history.length && order.plan?.externalId;
    const version = planId ? this.ctx.store.getPlan(planId)?.controlVersion ?? 0 : undefined;
    const held = new Error('Plan paused before assignment');
    const checkPause = () => {
      if (!planId) return;
      const plan = this.ctx.store.getPlan(planId);
      if (!plan || plan.paused || (plan.controlVersion ?? 0) !== version) throw held;
    };
    let sending = false;
    // Reserve before the first await. No recovery path automatically repeats this write.
    current.phase = 'dispatching';
    this.save(order);
    this.ctx.store.preparingOrders.add(current.id);
    try {
      await this.assertBase(ws, contract.baseSha);
      checkPause();
      const measured = contract.acceptance.filter(c => c.metric);
      if (measured.length && !order.baseline) {
        current.phase = 'baseline';
        this.ctx.store.runningOrderChecks.add(current.id);
        try {
          this.save(order);
          const task = this.ctx.store.getTask(order.taskId)!;
          const prepared = await this.ctx.gitManager.ensureTaskWorktree(ws, task);
          checkPause();
          order.baseline = await this.ctx.gitManager.measureOrderBaseline(ws, prepared.task, contract);
          const fresh = this.ctx.store.getWorkspace(ws.id);
          if (!fresh || !orderPolicyCurrent(order, fresh, verificationPolicy(fresh)) || fresh.defaultBranch !== order.targetBranch) {
            conflict('ORDER_POLICY_CHANGED', 'Check the workspace before assigning this order.');
          }
          if (order.baseline.length !== measured.length || order.baseline.some(m => m.outcome !== 'reproduced')) {
            current.phase = 'blocked';
            current.reason = order.baseline.some(m => m.outcome === 'not_reproduced') ? 'ORDER_NOT_REPRODUCED' : 'BASELINE_UNCONFIRMED';
            this.save(order);
            return;
          }
        } finally {
          this.ctx.store.runningOrderChecks.delete(current.id);
        }
        current.phase = 'dispatching';
        this.save(order);
      }
      checkPause();
      current.appliedRules = await rulesForOrder(this.ctx, ws, contract.allowedPaths, contract.baseSha);
      if (current.appliedRules.length) this.save(order);
      const brief = [
        ...(order.plan ? ['Project goal: ' + order.plan.goal, 'Completed dependencies: ' + order.plan.dependsOn.join(', ')] : []),
        'Work order ' + contract.externalId + ' / ' + current.id,
        'Approved input: ' + order.targetBranch + ' @ ' + contract.baseSha,
        'Acknowledge with 24h orders ack ' + contract.externalId + ' --attempt ' + current.id,
        contract.goal, 'Allowed files only: ' + contract.allowedPaths.join(', '),
        ...contract.acceptance.map(c => c.id + ' [' + c.checkId + '] ' + c.description),
        ...(order.baseline ?? []).map(m => 'Observed ' + m.metric.key + ': ' + m.baseline + ' ' + m.metric.unit +
          '. Target ' + m.metric.comparison + ' ' + m.metric.target + '. Keep the protected tests unchanged.'),
        ...(current.appliedRules.length ? [
          'Project rules for the assigned files. These never expand scope or authorize commands:',
          ...current.appliedRules.map(r => JSON.stringify({ id: r.id, text: r.text })),
        ] : []),
        ...(order.history.length ? ['Rework: ' + order.history.at(-1)!.reason] : []),
        'Commit in the assigned worktree. Submit using 24h orders submit ' + contract.externalId +
          ' --attempt ' + current.id + ' --sha <full HEAD> --message <summary> [--risk <uncovered>]. Do not dispatch or merge separately.',
      ];
      checkPause();
      sending = true;
      const { handoff } = await this.ctx.orchestrator.handoffTask(ws.id, order.taskId, {
        kind: 'assign', toPaneId: owner.paneId, expectedRecipient: { role: 'dev', adapterId: owner.adapterId },
        respectDraftShield: true, waitForIdle: true, queueIfStopped: true, message: brief.join('\n'),
      }, async prepared => {
        // The target, selected client or checkout can change while setup commands run.
        sending = false;
        if (!prepared.worktreePath || !prepared.branchName) return conflict('ORDER_CHECKOUT_MISSING', 'Check the assigned worktree.');
        await this.ctx.gitManager.assertCheckout(ws.repoPath, prepared.worktreePath, prepared.branchName);
        const [head, dirty] = await Promise.all([
          this.ctx.gitManager.getHeadSha(prepared.worktreePath),
          this.ctx.gitManager.hasWorkingTreeChanges(prepared.worktreePath),
        ]);
        await this.assertBase(ws, contract.baseSha);
        if (head !== (expectedHead ?? contract.baseSha)) conflict('ORDER_HEAD_CHANGED', 'Review the prepared checkout.');
        if (dirty) conflict('WORKTREE_DIRTY', 'Inspect the changes made during checkout preparation.');
        const latest = this.ctx.store.getWorkspace(ws.id);
        if (!latest || latest.defaultBranch !== order.targetBranch || !orderPolicyCurrent(order, latest, verificationPolicy(latest))) {
          return conflict('ORDER_POLICY_CHANGED', 'The target or verification policy changed during preparation.');
        }
        if (!orderMemberMatches(order, latest, owner, 'dev')) conflict('ORDER_OWNER_CHANGED', 'The selected developer changed.');
        if (order.advisor && !orderMemberMatches(order, latest, order.advisor, 'advisor') ||
            order.reviewers.some(p => !orderMemberMatches(order, latest, p, 'review'))) {
          conflict('ORDER_REVIEWER_CHANGED', 'An assigned reviewer changed during preparation.');
        }
        checkPause();
        this.ctx.store.preparingOrders.delete(current.id);
        sending = true;
      });
      current.assignment = handoff.id;
      current.phase = 'assigned';
      this.save(order);
    } catch (error) {
      // Only the explicit pre-write fence can return the order to waiting.
      // Keep any completed baseline and prepared checkout. Unknown writes stay unknown.
      if (!sending && error === held) {
        order.current = newAttempt(owner);
        this.save(order);
        return;
      }
      if (!sending) current.phase = 'blocked';
      current.reason = error instanceof DaemonHttpError ? error.code :
        current.phase === 'blocked' ? 'BASELINE_UNCONFIRMED' : 'DISPATCH_UNCONFIRMED';
      this.save(order);
    } finally {
      this.ctx.store.preparingOrders.delete(current.id);
    }
  }


  private async submit(ws: WorkspaceConfig, order: OrderRecord, task: Task, data: OrderCompletion) {
    const { current } = order;
    const contract = executionContract(order);
    if (!current.receivedAt) conflict('ORDER_NOT_RECEIVED', 'Acknowledge this attempt before submitting.');
    const previous = current.submission;
    if (previous) {
      if (previous.headSha === data.headSha && previous.summary === data.summary &&
          JSON.stringify(previous.risks) === JSON.stringify(data.risks)) return;
      conflict('ORDER_ALREADY_SUBMITTED', 'This attempt has a recorded submission. Check the receipt first.');
    }
    if (current.phase !== 'assigned' && !current.repeatedCandidate) conflict('ORDER_NOT_ASSIGNED', 'No active assignment.');
    const files = await this.ctx.gitManager.orderFiles(ws, task, contract.baseSha, data.headSha);
    const treeSha = await this.ctx.gitManager.getHeadSha(task.worktreePath!, data.headSha + '^{tree}');
    if (!fullOrderSha(treeSha)) conflict('ORDER_GIT_UNKNOWN', 'Cannot resolve the candidate tree.');
    // Removing a forbidden intermediate commit can legitimately preserve the final tree.
    const duplicate = order.history.find(item => item.headSha === data.headSha || item.outcome !== 'ORDER_SCOPE' && item.treeSha === treeSha);
    if (duplicate) {
      if (current.repeatedCandidate?.headSha !== data.headSha) {
        current.repeatedCandidate = { headSha: data.headSha, previousAttemptId: duplicate.attemptId, detectedAt: new Date().toISOString() };
        current.phase = 'blocked';
        current.reason = 'ORDER_NO_PROGRESS';
        this.save(order, { event: 'no_progress', headSha: data.headSha });
      }
      conflict('ORDER_REPEATED_CANDIDATE', 'The same content was already submitted. Supply changed files within this attempt.');
    }
    delete current.repeatedCandidate;
    delete current.reason;
    current.treeSha = treeSha;
    current.submission = { ...data, completedAt: new Date().toISOString() };
    current.files = files;
    const violations = await this.ctx.gitManager.orderScopeViolations(task.worktreePath!, contract.baseSha, data.headSha, contract.allowedPaths);
    if (violations.length || files.some(file => !contract.allowedPaths.includes(file.path))) {
      current.scopeViolations = violations;
      current.phase = 'rework';
      current.reason = 'ORDER_SCOPE';
      this.save(order, { event: 'submission', headSha: data.headSha });
      return;
    }
    current.phase = 'checking';
    this.ctx.store.runningOrderChecks.add(current.id);
    try {
      this.save(order, { event: 'submission', headSha: data.headSha });
      const output = new Map<string, string>();
      const checkIds = new Set(contract.acceptance.filter(c => c.metric).map(c => c.checkId));
      const { result, task: checked } = await this.ctx.gitManager.verifyTask(ws, task, { headSha: data.headSha, output, checkIds });
      this.ctx.wsHub.broadcastBoardUpdated(ws.id, 'task_updated', checked);
      if (result.headSha !== data.headSha || result.policyHash !== order.policy) {
        conflict('ORDER_CHECK_CHANGED', 'The checks ran on a different revision or policy.');
      }
      current.verification = {
        id: result.id, headSha: result.headSha, passed: result.passed, finishedAt: result.finishedAt,
        steps: result.steps.map(step => ({
          id: step.commandId, name: step.name, passed: step.passed, exitCode: step.exitCode,
          timedOut: !!step.timedOut, durationMs: step.durationMs,
        })),
      };
      current.measurements = candidateMeasurements(order, result, output);
      if (!measurementsPassed(contract, current.measurements, data.headSha)) {
        const unknown = current.measurements.some(m => m.outcome === 'unknown');
        current.phase = unknown ? 'blocked' : 'rework';
        current.reason = unknown ? 'MEASUREMENT_UNCONFIRMED' : 'ORDER_METRIC_FAILED';
        this.save(order);
        return;
      }
      if (!result.passed || contract.acceptance.some(c => !result.steps.some(s => s.commandId === c.checkId && s.passed))) {
        current.phase = 'rework';
        current.reason = 'ORDER_CHECK_FAILED';
        this.save(order);
        return;
      }
      await this.ctx.gitManager.orderFiles(ws, checked, contract.baseSha, data.headSha);
      current.phase = 'review';
      this.save(order);
      for (const reviewer of order.reviewers) await this.requestReview(ws, order, reviewer);
    } catch (error) {
      current.reason = error instanceof DaemonHttpError ? error.code :
        current.phase === 'checking' ? 'CHECK_UNCONFIRMED' : 'REVIEW_DISPATCH_UNCONFIRMED';
      current.phase = 'blocked';
      this.save(order);
    } finally {
      this.ctx.store.runningOrderChecks.delete(current.id);
    }
  }

  private async requestReview(ws: WorkspaceConfig, order: OrderRecord, reviewer: OrderMember) {
    const { current } = order;
    const contract = executionContract(order);
    const headSha = current.submission!.headSha;
    const synthesis = reviewer.paneId === order.advisor?.paneId;
    const live = this.ctx.store.getWorkspace(ws.id);
    if (!live || !orderPolicyCurrent(order, live, verificationPolicy(live)) || live.defaultBranch !== order.targetBranch ||
        !orderMemberMatches(order, live, reviewer, synthesis ? 'advisor' : 'review')) {
      conflict('ORDER_REVIEWER_CHANGED', 'The workspace or assigned reviewer changed.');
    }
    const previous = current.requests[reviewer.paneId];
    current.sendingReviewTo = reviewer.paneId;
    this.save(order);
    const handoff = synthesis ? await this.ctx.orchestrator.sendToPane(ws.id, reviewer.paneId, {
      kind: 'advisor_report', taskId: order.taskId,
      expectedRecipient: { role: 'advisor', adapterId: reviewer.adapterId },
      respectDraftShield: true, waitForIdle: true, queueIfStopped: true,
      text: [
        'Synthesize independent reviews for ' + contract.externalId + ' / ' + current.id + ' at ' + headSha,
        contract.goal,
        ...orderVotes(this.ctx.store, order, this.ctx.store.getTask(order.taskId)).filter(v => v.decision)
          .map(v => JSON.stringify({ reviewer: v.member.name, decision: v.decision, summary: v.summary, headSha: v.headSha })),
        'Inspect remaining risks and requirements. Do not edit, dispatch or merge. Report only this decision:',
        '24h orders review ' + contract.externalId + ' <approved|changes_requested> --attempt ' +
          current.id + ' --sha ' + headSha + ' --message <synthesis and evidence>',
      ].join('\n'),
    }) : (await this.ctx.orchestrator.handoffTask(ws.id, order.taskId, {
      kind: 'review_request', toPaneId: reviewer.paneId, fromPaneId: current.owner.paneId,
      expectedRecipient: { role: 'review', adapterId: reviewer.adapterId },
      respectDraftShield: true, waitForIdle: true, queueIfStopped: true,
      message: [
        'Independent acceptance for ' + contract.externalId + ' / ' + current.id,
        'Inspect ' + contract.baseSha + '..' + headSha + ' in the assigned worktree.',
        contract.goal, ...contract.acceptance.map(c => c.id + ' [' + c.checkId + '] ' + c.description),
        ...(current.appliedRules ?? []).map(rule => 'Project rule: ' + JSON.stringify(rule.text)),
        'Check the actual result, regression coverage and that tests were not weakened. Do not edit or merge.',
        '24h orders review ' + contract.externalId + ' <approved|changes_requested> --attempt ' +
          current.id + ' --sha ' + headSha + ' --message <evidence or specific reason>',
      ].join('\n'),
    })).handoff;
    if (previous) {
      const history = current.previousDeliveries ??= {};
      (history[reviewer.paneId] ??= []).push(orderTransport(this.ctx.store, order, reviewer, previous));
    }
    current.requests[reviewer.paneId] = handoff.id;
    delete current.sendingReviewTo;
    this.save(order, previous ? { event: 'review_replacement', headSha, handoffId: handoff.id } : undefined);
  }

  private async review(ws: WorkspaceConfig, order: OrderRecord, task: Task, data: OrderReview, actor: Actor) {
    const { current } = order;
    const synthesis = order.advisor?.paneId === actor.paneId;
    const reviewer = synthesis ? order.advisor : order.reviewers.find(r => r.paneId === actor.paneId);
    const role = synthesis ? 'advisor' : 'review';
    if (!reviewer) throw new DaemonHttpError(403, 'ORDER_ACTOR_MISMATCH', 'The assigned reviewer must report their own decision.');
    this.assertActor(ws, actor, reviewer, role);
    const approved = (t: Task) => order.reviewers.every(m => {
      const vote = this.ctx.store.getReviewReceipt(t, reviewKey(current.id, m.paneId))?.verdict;
      return vote?.decision === 'approved' && vote.headSha === data.headSha && vote.reviewerPaneId === m.paneId;
    });
    if (synthesis && !approved(task)) conflict('ORDER_REVIEWS_PENDING', 'Every independent reviewer must approve this candidate first.');
    this.assertDelivered(order, reviewer, current.requests[reviewer.paneId]);
    if (!current.submission || current.submission.headSha !== data.headSha) conflict('ORDER_HEAD_CHANGED', 'Check the submitted commit.');
    const clientRequestId = reviewKey(current.id, reviewer.paneId);
    const saved = this.ctx.store.getReviewReceipt(task, clientRequestId)?.verdict;
    if (saved) {
      if ((saved.submittedDecision ?? saved.decision) === data.decision && saved.summary === data.summary && saved.headSha === data.headSha) return;
      conflict('ORDER_ALREADY_REVIEWED', 'This reviewer has already reported for the attempt.');
    }
    // A verdict transaction can commit before a process exits and records the order phase.
    const rejected = orderVotes(this.ctx.store, order, task).some(v => v.decision && v.decision !== 'approved');
    if (rejected || current.phase !== 'review' || !current.verification?.passed || task.verifiedSha !== data.headSha ||
        current.verification.id !== task.lastVerifyResult?.id || task.assignedPaneId !== current.owner.paneId) {
      conflict('ORDER_REVIEW_CLOSED', 'This candidate is not awaiting review.');
    }
    await this.ctx.gitManager.orderFiles(ws, task, executionContract(order).baseSha, data.headSha);
    const { verdict, task: reviewed } = await this.ctx.orchestrator.recordLockedReview(ws, task, {
      clientRequestId, reviewerPaneId: reviewer.paneId, expectedReviewer: { role, adapterId: reviewer.adapterId },
      decision: data.decision, summary: data.summary, headSha: data.headSha, requireCurrentHead: true,
    });
    if (verdict.decision === 'approved' && !synthesis && order.advisor && approved(reviewed) && !current.requests[order.advisor.paneId]) {
      await this.requestReview(ws, order, order.advisor);
      return;
    }
    if (verdict.decision !== 'approved') {
      current.phase = 'rework';
      current.reason = 'ORDER_CHANGES_REQUESTED';
      for (const r of order.reviewers) {
        const id = current.requests[r.paneId];
        if (id && r.paneId !== actor.paneId) this.ctx.ptyManager.withdrawQueuedHandoff(ws.id, r.paneId, id);
      }
    }
    this.save(order);
  }

  private async retry(ws: WorkspaceConfig, order: OrderRecord, task: Task, data: Record<string, unknown>, decision?: OrderDecision) {
    if (!onlyKeys(data, ['attemptId', 'reason', 'developerPaneId', 'expectedHeadSha']) ||
        (data.expectedHeadSha !== undefined && !fullOrderSha(data.expectedHeadSha)) || !validOrderText(data.reason, 1000) ||
        (data.developerPaneId !== undefined && !validOrderId(data.developerPaneId))) {
      return invalid('Give a reason and optionally select a developer pane.');
    }
    const { current, history } = order;
    if (!decision && history.length + 1 >= order.maxAttempts) conflict('ORDER_LIMIT', 'The attempt limit requires a human decision.');
    const owner = member(ws, data.developerPaneId ?? current.owner.paneId, 'dev');
    const receipt = await this.receipt(ws, order.contract.externalId);
    if (decision ? !receipt.humanActions?.includes(decision.decision) : !receipt.actions.includes('retry')) {
      conflict('ORDER_REPLAY_UNSAFE', 'Do not repeat an active, accepted or unconfirmed operation.');
    }
    const moved = receipt.candidateSha && receipt.candidateSha !== receipt.currentHeadSha;
    if ((moved || data.expectedHeadSha) && data.expectedHeadSha !== receipt.currentHeadSha) {
      conflict('ORDER_HEAD_CHANGED', 'Supply the exact currentHeadSha to authorize a new attempt on a changed candidate.');
    }
    await this.assertBase(ws, executionContract(order).baseSha);
    if (task.worktreePath && task.branchName) {
      await this.ctx.gitManager.assertCheckout(ws.repoPath, task.worktreePath, task.branchName);
      if (receipt.currentHeadSha && await this.ctx.gitManager.getHeadSha(task.worktreePath) !== receipt.currentHeadSha) {
        conflict('ORDER_HEAD_CHANGED', 'The checkout changed during reassignment.');
      }
      if (await this.ctx.gitManager.hasWorkingTreeChanges(task.worktreePath)) {
        conflict('WORKTREE_DIRTY', 'Inspect the uncommitted edits before reassigning.');
      }
    }
    const latest = this.ctx.store.getTask(task.id);
    if (latest?.updatedAt !== task.updatedAt || this.ctx.store.pendingOrderNote(task.id) ||
        (decision?.decision !== 'archive' && !this.available(ws, order))) conflict('ORDER_BUSY', 'Check the existing work first.');
    if (decision) {
      (order.decisions ??= []).push({ ...decision, at: new Date().toISOString() });
      if (decision.decision === 'archive') {
        const saved = this.ctx.store.updateTaskWith(ws.id, task.id, { archived: true }, 'human', (_, archived) => {
          this.ctx.store.saveOrder(order, { event: 'manual_archive', headSha: decision.expectedHeadSha });
          return { archived, alerts: this.ctx.store.acknowledgeAlertsByTask(ws.id, task.id, TASK_COMPLETION_ALERT_KINDS) };
        });
        if (!saved) conflict('ORDER_CHANGED', 'The work order was removed.');
        this.ctx.ptyManager.clearActiveTaskForTaskId(ws.id, task.id);
        for (const alert of saved.alerts) this.ctx.wsHub.broadcastAlertUpdated(ws.id, alert);
        this.ctx.wsHub.broadcastBoardUpdated(ws.id, 'task_updated', saved.archived);
        return;
      }
      order.maxAttempts++;
    }
    history.push({
      attemptId: current.id, attempt: history.length + 1, owner: current.owner.paneId,
      headSha: current.submission?.headSha, reason: data.reason.trim(),
      outcome: current.reason ?? (receipt.status === 'rework' ? 'ORDER_CHANGES_REQUESTED' :
        moved ? 'ORDER_HEAD_CHANGED' : receipt.delivery.status), treeSha: current.treeSha,
      ...(current.verification ? { verification: current.verification } : {}),
      reviewers: receipt.reviewers, synthesis: receipt.synthesis, measurements: current.measurements, appliedRules: current.appliedRules,
      completedAt: current.submission?.completedAt, summary: current.submission?.summary, risks: current.submission?.risks,
    });
    if (owner.paneId === current.owner.paneId && !orderMemberMatches(order, ws, owner, 'dev')) {
      conflict('ORDER_OWNER_CHANGED', 'Confirm a different developer or restore the original client.');
    }
    order.memberSignatures[owner.paneId] = computePaneStartupConfigSignature(ws.panes.find(p => p.id === owner.paneId)!);
    order.current = newAttempt(owner);
    const updated = this.ctx.store.updateTaskWith(ws.id, task.id, {
      status: 'inbox', assignedPaneId: null, verifiedSha: null, reviewedSha: null,
      lastVerifyResult: null, lastReviewVerdict: null, reviewVerdicts: [],
      ...(decision ? { maxReviewRounds: order.maxAttempts, metadata: {
        ...task.metadata, escalatedToAdvisor: false, needsHumanReview: false, reviewCapExceeded: false,
      } } : {}),
    }, decision ? 'human' : 'orders', (_, next) => {
      this.ctx.store.saveOrder(order, { event: decision ? 'manual_repair' : 'repair', headSha: current.submission?.headSha });
      return { next, alerts: this.ctx.store.acknowledgeAlertsByTask(ws.id, task.id, TASK_COMPLETION_ALERT_KINDS) };
    });
    if (!updated) conflict('ORDER_CHANGED', 'Check the existing work first.');
    for (const alert of updated.alerts) this.ctx.wsHub.broadcastAlertUpdated(ws.id, alert);
    this.ctx.wsHub.broadcastBoardUpdated(ws.id, 'task_updated', updated.next);
    await this.dispatch(ws, order, receipt.currentHeadSha);
  }
}
