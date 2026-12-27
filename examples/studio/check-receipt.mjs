// A read-only consumer for a freshly fetched 24hours.receipt.v1.
// Stdin is a receipt. Optionally compare it to the latest previously observed raw receipt.
import { fileURLToPath } from 'node:url';
import { realpathSync, readFileSync } from 'node:fs';
import { stdin } from 'node:process';
import { isDeepStrictEqual } from 'node:util';
import { text } from 'node:stream/consumers';

// Node 24 exposes the original numeric spelling. A lossy conversion can
// turn a failing measurement into a pass before a comparison even runs.
export function parseProofJson(text) {
  const decimal = source => {
    const [value, exponent = '0'] = source.split(/e/i);
    const [integer, fraction = ''] = value.split('.');
    const digits = (integer.replace('-', '') + fraction).replace(/^0+/, '');
    if (!digits) return '0';
    let end = digits.length;
    while (digits[end - 1] === '0') end--;
    return (source.startsWith('-') ? '-' : '') + digits.slice(0, end) + 'e' +
      (Number(exponent) + digits.length - end - fraction.length);
  };
  return JSON.parse(text, (_key, value, context) => {
    if (typeof value === 'number' && (!Number.isFinite(value) || !context?.source ||
        decimal(context.source) !== decimal(String(value)))) {
      throw new Error('Number changed during parsing. Check the original units and use Node 24.');
    }
    return value;
  });
}

// Also used by check-plan.mjs. Importing performs no reads or writes.
export function checkReceipt(order, workspaceId, r, prior, confirmedBase) {
  const sha = r.candidateSha;
  const nonempty = value => typeof value === 'string' && value.trim().length > 0;
  const id = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/.test(value);
  const commit = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
  const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
  const sequence = (...times) => times.every((v, i) => timestamp(v) && (!i || times[i - 1] <= v));
  const distinct = (items, get) => Array.isArray(items) && items.every(v => nonempty(get(v))) &&
    new Set(items.map(get)).size === items.length;
  const sameSet = (a, b) => distinct(a, x => x) && distinct(b, x => x) &&
    a.length === b.length && a.every(v => b.includes(v));

  // Never take a replacement input on faith from the receipt being checked.
  const changes = r.baseChanges ?? [];
  const baseSha = confirmedBase ?? order.baseSha;
  const firstAttempt = r.history?.[0]?.attemptId ?? r.attemptId;
  function confirmedInput() {
    if (!commit(baseSha) || !distinct(changes, c => c.requestId)) return false;
    if (!changes.length) return baseSha === order.baseSha;
    if (r.plan || !confirmedBase || changes.at(-1).toSha !== baseSha) return false;
    if (!distinct([...changes.map(c => c.attemptId), firstAttempt], value => value)) return false;
    return changes.every((c, i) =>
      id(c.requestId) && id(c.attemptId) && id(c.nextAttemptId) && nonempty(c.reason) &&
      sequence(i ? changes[i - 1].at : c.at, c.at, r.observedAt) &&
      Number.isSafeInteger(c.changedFiles) && c.changedFiles >= 0 &&
      commit(c.toSha) && c.fromSha === (i ? changes[i - 1].toSha : order.baseSha) && c.fromSha !== c.toSha &&
      c.nextAttemptId === (changes[i + 1]?.attemptId ?? firstAttempt));
  }
  if (!confirmedInput()) {
    throw new Error('The original input changed. Check the recorded decisions and supply only an independently confirmed base.');
  }

  const matches = order.schema === '24hours.order.v1' && order.executor === '24hours' &&
    r.schema === '24hours.receipt.v1' && r.executor === order.executor &&
    workspaceId === r.workspaceId && id(r.externalId) && r.externalId === order.externalId && r.baseSha === baseSha &&
    id(r.taskId) && id(r.attemptId) && id(r.owner?.paneId) && nonempty(r.targetBranch) && commit(order.baseSha) &&
    r.goal === order.goal.trim() && Number.isSafeInteger(r.revision) && r.revision > 0 &&
    timestamp(r.observedAt) && Number.isSafeInteger(r.attempt) && Array.isArray(r.history) && r.attempt === r.history.length + 1 &&
    distinct([...r.history, r], a => a.attemptId) && r.history.every((h, i) => h.attempt === i + 1 && id(h.owner)) &&
    (r.attempt === 1 ? r.owner?.paneId : r.history[0].owner) === order.developerPaneId &&
    sameSet(order.allowedPaths, r.allowedPaths);
  if (!matches) throw new Error('Unknown or mismatched receipt. Read the original order again.');

  if (prior !== undefined) {
    const same = prior.attempt === r.attempt;
    const lineage = same ? r : r.history[prior.attempt - 1];
    const observed = Date.parse(prior.observedAt);
    const known = prior.baseChanges ?? [];
    const replacement = changes[known.length];
    const sameInput = !replacement && prior.baseSha === r.baseSha && prior.attemptId === lineage?.attemptId;
    const waitingAtChange = replacement && prior.attempt === 1 && prior.attemptId === replacement.attemptId &&
      prior.baseSha === replacement.fromSha && !prior.candidateSha && !prior.receivedAt && !prior.execution &&
      !prior.accepted && !prior.merged && prior.delivery?.status === 'not_sent' && sequence(prior.observedAt, replacement.at);
    if (prior.schema !== r.schema || prior.externalId !== r.externalId || prior.workspaceId !== r.workspaceId ||
        prior.taskId !== r.taskId || prior.targetBranch !== r.targetBranch ||
        !Array.isArray(known) || !isDeepStrictEqual(known, changes.slice(0, known.length)) || (!sameInput && !waitingAtChange) ||
        !Number.isSafeInteger(prior.revision) || prior.revision > r.revision ||
        !Number.isSafeInteger(prior.attempt) || prior.attempt < 1 || prior.attempt > r.attempt ||
        !timestamp(prior.observedAt) || observed > Date.parse(r.observedAt) ||
        prior.owner?.paneId !== (same ? r.owner?.paneId : lineage.owner) ||
        (prior.candidateSha && prior.candidateSha !== (same ? sha : lineage.headSha)) ||
        (prior.merged && (!r.merged || prior.mergeReceipt?.mergedSha !== r.mergeReceipt?.mergedSha)) ||
        (observed === Date.parse(r.observedAt) && prior.revision === r.revision && prior.accepted !== r.accepted)) {
      throw new Error('Stale or conflicting receipt. Query the authoritative order again.');
    }
  }

  // These checks establish consistency within the supplied snapshots. Only the daemon can check live Git state.
  function sameMetric(a, b) {
    if (a === undefined || b === undefined) return a === b;
    return a && b && a.key === b.key && a.unit.trim() === b.unit && a.comparison === b.comparison &&
      Number.isFinite(a.target) && a.target === b.target && sameSet(a.testFiles, b.testFiles);
  }

  function measured(criterion) {
    const expected = criterion.metric;
    const m = r.measurements.find(item => item.criterionId === criterion.id);
    if (!m || m.outcome !== 'passed' || m.baseSha !== baseSha || m.candidateSha !== sha ||
        !sameMetric(expected, m.metric) || ![0, 1].includes(m.baselineExitCode) ||
        !Number.isFinite(m.baseline) || !Number.isFinite(m.candidate) ||
        !Array.isArray(m.tests) || !expected.testFiles.length ||
        !sameSet(expected.testFiles, m.tests.map(t => t.path)) ||
        m.tests.some(t => !commit(t.blob) || order.allowedPaths.includes(t.path))) return false;
    // The original test files and measured baseline stay fixed across attempts and observations.
    for (const source of [...r.history, prior]) {
      const original = source?.measurements?.find(item => item.criterionId === criterion.id);
      if (original && (original.baseSha !== m.baseSha || original.baseline !== m.baseline ||
          !sameMetric(expected, original.metric) || original.tests?.length !== m.tests.length ||
          !m.tests.every(t => original.tests.some(o => o.path === t.path && o.blob === t.blob)))) return false;
    }
    return expected.comparison === 'at_most' ? m.baseline > expected.target && m.candidate <= expected.target :
      expected.comparison === 'at_least' && m.baseline < expected.target && m.candidate >= expected.target;
  }

  const merge = r.mergeReceipt;
  const local = r.merged === true && r.status === 'merged' && merge?.ok === true && merge.pushed === false &&
    merge.taskId === r.taskId && merge.targetBefore === baseSha && merge.headSha === sha && commit(sha) &&
    merge.targetBranch === r.targetBranch && nonempty(merge.sourceBranch) && ['human', 'advisor'].includes(merge.mergedBy) &&
    ['merge', 'squash', 'ff-only'].includes(merge.strategy) && (merge.strategy !== 'ff-only' || merge.mergedSha === sha) &&
    commit(merge.mergedSha) && merge.mergedSha !== baseSha && sequence(merge.mergedAt, r.observedAt);
  const current = r.status === 'accepted' && r.merged === false && !merge && commit(sha) && r.currentHeadSha === sha;
  const delivered = transport => id(transport?.id) && transport.status === 'delivered';
  const approved = vote => vote?.decision === 'approved' && vote.headSha === sha && nonempty(vote.summary) &&
    delivered(vote.delivery) && sequence(r.verification?.finishedAt, vote.delivery.at, vote.recordedAt, r.acceptedAt);
  const checks = r.verification?.steps;
  const reviewers = Array.isArray(r.reviewers) ? r.reviewers : [];
  const gaps = [];
  const requireProof = (key, ok) => { if (!ok) gaps.push(key); };
  const claimed = r.accepted === true || r.merged === true || !!merge || ['accepted', 'merged'].includes(r.status);

  if (claimed) {
    requireProof('revision', (current || local) && r.accepted === true && Array.isArray(r.blockers) && !r.blockers.length &&
      Number.isSafeInteger(r.maxAttempts) && r.attempt <= r.maxAttempts &&
      !r.history.some(h => h.headSha === sha) && !r.repeatedCandidate && sha !== baseSha);
    if (r.candidateTreeSha !== undefined || merge?.checks?.treeSha !== undefined) {
      requireProof('tree', commit(r.candidateTreeSha) && (!merge || merge.checks?.treeSha === r.candidateTreeSha));
    }
    requireProof('assignment', delivered(r.delivery) && sequence(r.delivery.at, r.receivedAt, r.execution?.completedAt));
    requireProof('submission', r.execution?.headSha === sha && nonempty(r.execution?.summary) &&
      Array.isArray(r.risks) && r.risks.every(nonempty));
    requireProof('checks', r.verification?.headSha === sha && id(r.verification?.id) && r.verification.passed === true &&
      sequence(r.execution?.completedAt, r.verification.finishedAt, r.acceptedAt, r.observedAt) &&
      distinct(checks, step => step.id) && distinct(order.acceptance, c => c.id) && order.acceptance.length &&
      distinct(r.acceptance, a => a.id) && r.acceptance.length === order.acceptance.length &&
      order.acceptance.every(c => r.acceptance.some(a => a.id === c.id && a.checkId === c.checkId &&
        a.description === c.description.trim() && sameMetric(c.metric, a.metric) && a.outcome === 'passed') &&
        checks.some(s => s.id === c.checkId && s.passed === true && s.exitCode === 0 && s.timedOut === false)));
    const metrics = order.acceptance.filter(c => c.metric);
    requireProof('measurements', distinct(r.measurements, m => m.criterionId) &&
      r.measurements.length === metrics.length && metrics.every(measured));
    const votes = [...reviewers, ...(r.synthesis ? [r.synthesis] : [])];
    requireProof('review', order.reviewerPaneIds.length && sameSet(order.reviewerPaneIds, reviewers.map(v => v.member.paneId)) &&
      (order.advisorPaneId ? r.synthesis?.member?.paneId === order.advisorPaneId &&
        reviewers.every(v => sequence(v.recordedAt, r.synthesis.delivery?.at)) : !r.synthesis) &&
      distinct([r.delivery, ...votes.map(v => v.delivery)], d => d?.id) &&
      distinct([r.owner, ...votes.map(v => v.member)], member => member.paneId) &&
      votes.every(v => v.member.paneId !== order.developerPaneId && approved(v)));
    requireProof('artifacts', distinct(r.artifacts, f => f.path) && r.artifacts.length &&
      r.artifacts.every(f => order.allowedPaths.includes(f.path) && (f.change === 'delete' ? f.blob === undefined :
        ['add', 'modify'].includes(f.change) && commit(f.blob))) &&
      (r.scopeViolations === undefined || Array.isArray(r.scopeViolations) && !r.scopeViolations.length));
    requireProof('requirements', distinct(r.requirements, q => q.id) && r.requirements.every(q => nonempty(q.text) &&
      (q.kind === 'suggestion' || q.kind === 'requirement' && q.covered === true && q.headSha === sha && nonempty(q.evidence))) &&
      (prior?.requirements ?? []).every(old => old.kind !== 'requirement' ||
        r.requirements.some(q => q.kind === 'requirement' && q.id === old.id && q.text === old.text)));
    if (r.merged || r.status === 'merged' || merge) {
      requireProof('merge', local && sequence(r.acceptedAt, merge.mergedAt) &&
        merge.checks?.verification === 'passed' && merge.checks?.review === 'approved' &&
        Array.isArray(r.requirements) && merge.checks.requirements === r.requirements.filter(q => q.kind === 'requirement').length);
    }
  }
  const accepted = claimed && !gaps.length;
  const uncertain = claimed && !accepted;
  return {
    externalId: r.externalId, workspaceId, taskId: r.taskId, attemptId: r.attemptId, owner: r.owner.paneId,
    baseSha, revision: r.revision, attempt: r.attempt, observedAt: r.observedAt, candidateSha: sha, accepted, merged: local,
    status: uncertain ? 'unknown' : r.status,
    next: uncertain ? 'inspect_without_resending' : r.next, risks: r.risks, blockers: r.blockers, evidenceGaps: gaps,
  };
}

if (import.meta.main ?? (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  const [file, workspaceId, ...args] = process.argv.slice(2);
  const previousFile = args[0] && !args[0].startsWith('--') ? args.shift() : undefined;
  const confirmedBase = args[0] === '--confirmed-base' ? args.splice(0, 2)[1] ?? '' : undefined;
  const directory = args[0] === '--repo' ? args[1] : undefined;
  if (!file || !workspaceId || confirmedBase === '' || args.length && (!directory || args.length !== 2)) {
    throw new Error('Use: node check-receipt.mjs <order.json> <workspace-id> [known-receipt.json] [--confirmed-base <SHA>] [--repo <local-checkout>] < receipt.json');
  }
  const order = parseProofJson(readFileSync(file, 'utf8'));
  const r = parseProofJson(await text(stdin));
  const prior = previousFile ? parseProofJson(readFileSync(previousFile, 'utf8')) : undefined;
  const summary = checkReceipt(order, workspaceId, r, prior, confirmedBase);
  if (directory && summary.accepted) {
    const { checkRepository } = await import('./check-git.mjs');
    summary.repository = checkRepository(directory, r.targetBranch, [r]);
    if (!summary.repository.verified) {
      summary.accepted = false;
      summary.status = 'unknown';
      summary.next = 'inspect_without_resending';
      summary.evidenceGaps.push('repository');
    }
  }
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.accepted || directory && !summary.repository?.current) process.exitCode = 2;
}
