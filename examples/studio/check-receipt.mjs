// A read-only consumer for a freshly fetched 24hours.receipt.v1.
// Stdin is a receipt. The two arguments are the exact order file and the expected workspace ID.
import { readFileSync } from 'node:fs';
import { stdin } from 'node:process';
import { text } from 'node:stream/consumers';

const [file, workspaceId] = process.argv.slice(2);
if (!file || !workspaceId) throw new Error('Use: node check-receipt.mjs <order.json> <workspace-id> < receipt.json');
const order = JSON.parse(readFileSync(file, 'utf8'));
const r = JSON.parse(await text(stdin));
const sha = r.candidateSha;
const matches = order.schema === '24hours.order.v1' && order.executor === '24hours' &&
  r.schema === '24hours.receipt.v1' && r.executor === order.executor &&
  workspaceId === r.workspaceId && r.externalId === order.externalId && r.baseSha === order.baseSha &&
  r.taskId && r.attemptId && r.goal === order.goal.trim();
if (!matches) throw new Error('Unknown or mismatched receipt. Read the original order again.');

const local = r.merged === true && r.status === 'merged' && r.mergeReceipt?.pushed === false &&
  r.mergeReceipt.taskId === r.taskId && r.mergeReceipt.targetBefore === order.baseSha &&
  r.mergeReceipt.headSha === sha && r.mergeReceipt.targetBranch === r.targetBranch &&
  /^[0-9a-f]{40}$/.test(r.mergeReceipt.mergedSha);
const current = r.status === 'accepted' && r.merged === false && r.currentHeadSha === sha;
const accepted = Boolean((current || local) && r.accepted === true && r.acceptedAt && !r.blockers.length &&
  r.receivedAt && r.delivery.status === 'delivered' && /^[0-9a-f]{40}$/.test(sha) &&
  r.execution?.headSha === sha && r.verification?.headSha === sha && r.verification.passed === true &&
  order.acceptance.length && order.acceptance.every(c => r.acceptance.some(a =>
    a.id === c.id && a.checkId === c.checkId && a.outcome === 'passed')) &&
  order.acceptance.every(c => !c.metric || r.measurements?.some(m =>
    m.criterionId === c.id && m.baseSha === order.baseSha && m.candidateSha === sha && m.outcome === 'passed' &&
    Number.isFinite(m.baseline) && Number.isFinite(m.candidate) && m.metric.key === c.metric.key &&
    m.metric.unit === c.metric.unit && m.metric.target === c.metric.target && m.metric.comparison === c.metric.comparison &&
    (c.metric.comparison === 'at_most' ? m.baseline > c.metric.target && m.candidate <= c.metric.target :
      c.metric.comparison === 'at_least' && m.baseline < c.metric.target && m.candidate >= c.metric.target) &&
    c.metric.testFiles.every(path => m.tests.some(t => t.path === path && /^[0-9a-f]{40}$/.test(t.blob))))) &&
  order.reviewerPaneIds.length && order.reviewerPaneIds.every(pane => pane !== r.owner.paneId &&
    r.reviewers.some(v => v.member.paneId === pane && v.headSha === sha && v.decision === 'approved')) &&
  (order.advisorPaneId ? r.synthesis?.member?.paneId === order.advisorPaneId && r.synthesis.decision === 'approved' &&
    r.synthesis.headSha === sha && r.synthesis.delivery?.status === 'delivered' : !r.synthesis) &&
  r.artifacts.length && r.artifacts.every(f => order.allowedPaths.includes(f.path)) && !r.scopeViolations?.length &&
  r.requirements.every(q => q.kind !== 'requirement' || (q.covered && q.headSha === sha && q.evidence)));
console.log(JSON.stringify({
  externalId: r.externalId, workspaceId, taskId: r.taskId, attemptId: r.attemptId, owner: r.owner.paneId,
  observedAt: r.observedAt, candidateSha: sha, accepted, merged: local,
  status: !accepted && r.accepted ? 'unknown' : r.status,
  next: !accepted && r.accepted ? 'inspect_without_resending' : r.next, risks: r.risks, blockers: r.blockers,
}, null, 2));
if (!accepted) process.exitCode = 2;
