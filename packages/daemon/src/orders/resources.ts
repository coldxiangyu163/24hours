import {
  canReceiveTaskPrompt, isDraftShieldActive, parseResourceUpdate, resourceSkills, validOrderId,
  type ResourceBlocker, type ResourceMember, type ResourceReport, type WorkspaceConfig,
} from '@24hours/shared';
import { DaemonHttpError } from '../errors.js';
import { computePaneStartupConfigSignature } from '../pty/platformHelpers.js';
import { orderVotes } from './evidence.js';
import type { Services } from './service.js';

type Source = Pick<Services, 'store' | 'ptyManager'>;

export function editResource(ctx: Source, ws: WorkspaceConfig, id: string, raw: unknown) {
  const pane = ctx.store.getPaneInWorkspace(ws.id, id);
  if (!pane || !['dev', 'review'].includes(pane.role)) throw new DaemonHttpError(404, 'RESOURCE_NOT_FOUND', 'Unknown team member.');
  let request;
  try { request = parseResourceUpdate(raw); }
  catch (e) { throw new DaemonHttpError(400, 'INVALID_RESOURCE', e instanceof Error ? e.message : 'Invalid resource profile.'); }
  const signature = computePaneStartupConfigSignature(pane);
  const previous = ctx.store.getResourceProfile(id, signature);
  const { adapterId, expectedRevision, ...data } = request;
  if (adapterId !== pane.adapterId || previous.revision !== expectedRevision) {
    throw new DaemonHttpError(409, 'RESOURCE_CHANGED', 'Reload this member before updating their profile.');
  }
  if (data.quota && Date.parse(data.quota.resetsAt) <= Date.now()) {
    throw new DaemonHttpError(400, 'RESOURCE_WINDOW_EXPIRED', 'Use the end of the current quota window.');
  }
  const profile = { ...data, revision: expectedRevision + 1, reportedAt: new Date().toISOString() };
  ctx.store.saveResourceProfile(id, signature, profile);
  return profile;
}

/** Advice only. No terminal starts, dispatches, provider requests or updates to billing settings. */
export function resourceReport(ctx: Source, ws: WorkspaceConfig, requested: string[] = [], channel?: string, now = Date.now()): ResourceReport {
  let skills;
  try { skills = resourceSkills(requested); }
  catch { throw new DaemonHttpError(400, 'INVALID_SKILLS', 'Use short skill names.'); }
  if (channel !== undefined && !validOrderId(channel)) throw new DaemonHttpError(400, 'INVALID_CHANNEL', 'Use a short channel ID.');
  const runtimes = ctx.ptyManager.listWorkspacePaneStates(ws.id, ws.panes, ws.repoPath);
  const history = new Map<string, { completed: number; rework: number; reviews: number }>();
  const count = (id: string) => {
    if (!history.has(id)) history.set(id, { completed: 0, rework: 0, reviews: 0 });
    return history.get(id)!;
  };
  for (const record of ctx.store.recentOrders(ws.id, 50)) {
    for (const prior of record.history) {
      if (prior.headSha) {
        const stats = count(prior.owner);
        stats.completed++;
        if (['ORDER_CHECK_FAILED', 'ORDER_SCOPE', 'ORDER_CHANGES_REQUESTED', 'ORDER_METRIC_FAILED'].includes(prior.outcome)) stats.rework++;
      }
      for (const vote of prior.reviewers) if (vote.decision) count(vote.member.paneId).completed++;
    }
    if (record.current.submission) {
      const stats = count(record.current.owner.paneId);
      stats.completed++;
      if (record.current.phase === 'rework') stats.rework++;
    }
    const task = ctx.store.getTask(record.taskId);
    for (const vote of orderVotes(ctx.store, record, task)) {
      if (vote.decision) count(vote.member.paneId).completed++;
      else if (record.current.phase === 'review' && task && !task.archived && task.status !== 'done') count(vote.member.paneId).reviews++;
    }
  }
  const workload = ctx.store.assignedWorkload(ws.id);
  const members: ResourceMember[] = [];
  for (const pane of ws.panes) {
    if (pane.role !== 'dev' && pane.role !== 'review') continue;
    const runtime = runtimes.find(p => p.paneId === pane.id)!;
    const profile = ctx.store.getResourceProfile(pane.id, computePaneStartupConfigSignature(pane));
    const capacity = !profile.quota ? 'unknown' : Date.parse(profile.quota.resetsAt) <= now ? 'expired' :
      profile.quota.remaining === 0 ? 'exhausted' : 'available';
    const { completed, rework, reviews } = count(pane.id);
    const assigned = (workload.get(pane.id) ?? 0) + reviews;
    const queued = Math.max(runtime.pendingHandoffCount ?? 0, ctx.store.queuedHandoffs(ws.id, pane.id).length);
    const blockers: ResourceBlocker[] = [];
    if (!canReceiveTaskPrompt(pane)) blockers.push('not_agent');
    if (pane.role === 'dev' && pane.permissionScope === 'read-only') blockers.push('read_only');
    if (runtime.status === 'exited') blockers.push('offline');
    if (runtime.status === 'working') blockers.push('busy');
    if (runtime.status === 'blocked' || runtime.status === 'waiting_input') blockers.push('blocked');
    if (runtime.stalled) blockers.push('stalled');
    if (runtime.needsRestart) blockers.push('restart');
    if (isDraftShieldActive(runtime.lastHumanInputAt, ws.draftWaitMs, now)) blockers.push('draft');
    if (queued) blockers.push('queue');
    if (assigned) blockers.push('assigned');
    if (profile.outdated) blockers.push('outdated');
    if (channel && profile.channel !== channel) blockers.push('channel');
    if (skills.some(skill => !profile.skills.includes(skill))) blockers.push('skills');
    if (capacity === 'exhausted' || capacity === 'expired') blockers.push(capacity);
    members.push({ paneId: pane.id, name: pane.name, role: pane.role, adapterId: pane.adapterId,
      status: runtime.status, profile, assigned, queued, completed, rework, capacity, blockers });
  }
  const recommended: ResourceReport['recommended'] = {};
  const ratio = (p: ResourceMember) => (p.rework + 1) / (p.completed + 2);
  for (const role of ['dev', 'review'] as const) {
    // Prefer fresh positive reports to unknown capacity. Smooth small samples and preserve team order on ties.
    const match = members.filter(m => m.role === role && m.blockers.length === 0)
      .sort((a, b) => Number(b.capacity === 'available') - Number(a.capacity === 'available') ||
        (role === 'dev' ? ratio(a) - ratio(b) : 0))[0];
    if (match) recommended[role] = match.paneId;
  }
  return { workspaceId: ws.id, observedAt: new Date(now).toISOString(), skills, channel, members, recommended };
}
