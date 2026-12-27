import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  auditPageQuery, matchesAuditPage, validAuditCursor,
  API_ROUTES, fullOrderSha, isOrderBasePreview, parseOrderJson, parseWorkOrder, RECEIPT_SCHEMA, validOrderId, validOrderText, type DeliveryAudit, type OrderReceipt,
} from '@24hours/shared';
import { CliUsageError, getBoolOption, getStringListOption, getStringOption } from '../args.js';
import type { CliCommandContext } from './context.js';

function summary(order: OrderReceipt) {
  return [
    order.externalId + '  #' + order.taskNumber + '  ' + order.status + '  ' + order.attempt + '/' + order.maxAttempts,
    order.goal,
    ...(order.plan ? ['Plan: ' + order.plan.externalId + '  ' + order.plan.goal +
      (order.plan.dependsOn.length ? '  after ' + order.plan.dependsOn.join(', ') : '')] : []),
    'Owner: ' + order.owner.name + ' (' + order.owner.paneId + ')  Attempt: ' + order.attemptId,
    'Delivery: ' + order.delivery.status + '  Received: ' + (order.receivedAt ?? 'unconfirmed'),
    'Base: ' + order.targetBranch + ' @ ' + order.baseSha,
    ...(order.baseChanges ?? []).map(change => 'Confirmed input: ' + change.fromSha + ' → ' + change.toSha + ' — ' + change.reason),
    ...(order.pendingBaseSha ? ['New target: ' + order.pendingBaseSha + ' · inspect with 24h orders compare ' + order.externalId] : []),
    'Candidate: ' + (order.candidateSha ?? 'none') + (order.merged ? '' : '  HEAD: ' + (order.currentHeadSha ?? 'unconfirmed')),
    ...(order.waitingFor ? ['Check terminal: ' + order.waitingFor.name + ' (' + order.waitingFor.paneId + ') · ' + order.waitingFor.reason] : []),
    'Execution: ' + (order.execution?.summary ?? 'unconfirmed'),
    ...order.acceptance.map(a => '[' + a.outcome + '] ' + a.description + ' (' + a.checkId + ')'),
    ...(order.measurements ?? []).map(m => 'Metric: ' + m.metric.key + ' ' + (m.baseline ?? '?') + ' → ' +
      (m.candidate ?? '?') + ' ' + m.metric.unit + ' (' + (m.metric.comparison === 'at_most' ? '≤' : '≥') +
      ' ' + m.metric.target + ', ' + m.outcome + ')'),
    ...(order.verification?.steps ?? []).map(s => 'Check: ' + s.name + ' ' +
      (s.timedOut ? 'timeout' : s.passed ? 'passed' : 'failed') + ' ' + s.durationMs + 'ms'),
    ...(order.synthesis ? [...order.reviewers, order.synthesis] : order.reviewers).map(v =>
      (order.synthesis === v ? 'Advisor synthesis: ' : 'Review: ') + v.member.name + ' ' + (v.decision ?? v.delivery.status) +
      (v.headSha ? ' @ ' + v.headSha : '') + (v.summary ? ' — ' + v.summary : '')),
    ...(order.synthesis ? [...order.reviewers, order.synthesis] : order.reviewers).filter(v => v.canRedeliver).map(v => 'Undelivered request: ' + v.delivery.id + ' (' + v.member.name + ')'),
    ...(order.appliedRules ?? []).map(rule => 'Rule: ' + rule.id + ' v' + rule.revision + ' @ ' + rule.confirmedSha + ' — ' + rule.text),
    ...order.requirements.map(r => r.kind + ' [' + (r.covered ? 'covered' : 'open') + '] ' +
      r.text + (r.evidence ? ' — ' + r.evidence : '')),
    ...order.artifacts.map(f => f.change + ' ' + f.path + (f.blob ? ' ' + f.blob : '')),
    ...(order.scopeViolations ?? []).map(path => 'Outside scope: ' + path),
    ...order.risks.map(r => 'Risk: ' + r),
    ...order.blockers.map(b => 'Blocked: ' + b),
    ...(order.decisions ?? []).map(d => 'Owner decision: ' + d.decision + ' @ ' + d.expectedHeadSha + ' — ' + d.reason),
    ...(order.humanActions?.length ? ['Human decision required in Delivery: ' + order.humanActions.join(', ')] : []),
    'Acceptance: ' + (order.accepted ? 'passed' : 'unconfirmed') +
      '  Local merge: ' + (order.merged ? order.mergeReceipt?.mergedSha ?? 'recorded' : 'unconfirmed'),
    'Next: ' + order.next,
  ].join('\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' ');
}

export async function handleOrdersCommand(ctx: CliCommandContext) {
  const { client, globals, env, cwd, rest, options, printOutput } = ctx;
  const [action, id, decision] = rest;
  const value = (key: string) => getStringOption(options, key)?.trim();
  const flags: Record<string, string[]> = {
    import: ['file'], show: [], compare: [], start: ['attempt'], ack: ['attempt'],
    submit: ['attempt', 'sha', 'message', 'risk'], review: ['attempt', 'sha', 'message'],
    retry: ['attempt', 'message', 'assign', 'sha'], 'retry-review': ['attempt'],
  };
  if (!action || !Object.hasOwn(flags, action) || Object.keys(options).some(k => !flags[action]!.includes(k)) ||
      rest.length !== (action === 'import' ? 1 : action === 'review' || action === 'retry-review' ? 3 : 2)) {
    throw new CliUsageError('Use 24h orders import|show|compare|start|ack|submit|review|retry|retry-review. See 24h help.');
  }
  let body: unknown;
  let expectedId: string;
  if (action === 'import') {
    const file = value('file');
    if (!file) throw new CliUsageError('Provide --file <order.json>.');
    try {
      const contract = parseWorkOrder(parseOrderJson(await readFile(resolve(cwd, file), 'utf8')));
      expectedId = contract.externalId;
      body = contract;
    } catch (error) {
      throw new CliUsageError(error instanceof Error ? error.message : 'Invalid work order.');
    }
  } else {
    if (!validOrderId(id)) throw new CliUsageError('Provide the external business ID.');
    expectedId = id;
    if (action === 'compare') {
      const ws = await client.resolveWorkspaceId(globals, env, cwd);
      const result = await client.request<unknown>('GET', API_ROUTES.order(ws, id) + '/input');
      if (!isOrderBasePreview(result) || result.workspaceId !== ws || result.externalId !== id) {
        throw new Error('The daemon did not confirm this input comparison.');
      }
      printOutput(globals.json, result, [
        'Input comparison: ' + id + ' · ' + result.result,
        result.targetBranch + '  ' + result.fromSha + ' → ' + result.toSha,
        'Changed files: ' + result.changedFiles, ...result.paths.map(path => '  ' + path),
        'Read only. No input changed and no assignment was sent.',
      ].join('\n'));
      return 0;
    }
    if (action !== 'show') {
      const attemptId = value('attempt');
      if (!validOrderId(attemptId)) throw new CliUsageError('Use the current --attempt from orders show.');
      body = { attemptId };
      const message = value('message');
      if (action === 'retry-review') {
        if (!validOrderId(decision)) throw new CliUsageError('Provide the specific undelivered handoff ID.');
        body = { attemptId, handoffId: decision };
      } else if (action === 'retry') {
        const developerPaneId = value('assign');
        if (!validOrderText(message, 1000) || (developerPaneId !== undefined && !validOrderId(developerPaneId))) {
          throw new CliUsageError('Provide --message <reason> and optionally --assign <developer-pane-id>.');
        }
        const expectedHeadSha = value('sha');
        if (expectedHeadSha !== undefined && !fullOrderSha(expectedHeadSha)) throw new CliUsageError('Supply --sha <currentHeadSha>.');
        body = { attemptId, reason: message, developerPaneId, expectedHeadSha };
      } else if (action === 'review' || action === 'submit') {
        const headSha = value('sha');
        if (!validOrderText(message) || !fullOrderSha(headSha)) {
          throw new CliUsageError('Provide --sha <full commit> and --message <summary>.');
        }
        if (action === 'review' && decision !== 'approved' && decision !== 'changes_requested') {
          throw new CliUsageError('Choose approved or changes_requested.');
        }
        body = { attemptId, headSha, summary: message,
          ...(action === 'review' ? { decision } : { risks: getStringListOption(options, 'risk') ?? [] }) };
      }
    }
  }
  const workspace = await client.resolveWorkspaceId(globals, env, cwd);
  const path = action === 'import' ? API_ROUTES.orders(workspace) :
    API_ROUTES.order(workspace, expectedId) + (action === 'show' ? '' : '/' + action);
  const receipt = await client.request<OrderReceipt>(action === 'show' ? 'GET' : 'POST', path, body);
  if (receipt?.schema !== RECEIPT_SCHEMA || receipt.workspaceId !== workspace || receipt.externalId !== expectedId) {
    throw new Error('The daemon did not confirm this work order. Inspect the current receipt before retrying.');
  }
  printOutput(globals.json, receipt, globals.json ? '' : summary(receipt));
  return 0;
}

export async function handleDeliveryCommand({ rest, options, globals, client, env, cwd, printOutput }: CliCommandContext) {
  const value = getStringOption(options, 'since') ?? '24';
  const issuesOnly = getBoolOption(options, 'issues');
  const cursor = getStringOption(options, 'cursor');
  if (rest.length || Object.keys(options).some(k => !['since', 'issues', 'cursor'].includes(k)) ||
      !['24', '168'].includes(value) || cursor !== undefined &&
      (!validAuditCursor(cursor) || !cursor.startsWith(`v1.${value}.${issuesOnly ? 'issues' : 'all'}.`))) {
    throw new CliUsageError('Use 24h delivery [--since 24|168] [--issues] [--cursor <nextCursor>] [--json].');
  }
  const ws = await client.resolveWorkspaceId(globals, env, cwd);
  const page = { issuesOnly, cursor };
  const audit = await client.request<DeliveryAudit>('GET', API_ROUTES.deliveryAudit(ws) + auditPageQuery(Number(value), page));
  if (!matchesAuditPage(audit, ws, Number(value), page)) {
    throw new Error('The daemon did not return the requested audit.');
  }
  const c = audit.counts;
  printOutput(globals.json, audit, [
    'Recorded work orders · ' + audit.windowStart + ' → ' + audit.windowEnd,
    'Tracking since ' + audit.trackingSince + (audit.partialWindow ? ' · partial window' : ''),
    'Intake ' + c.intake + ' · writes started ' + c.assignment_write + ' · acknowledged ' + c.received + ' · submitted ' + c.submission,
    'Coordinator actions: ' + c.repair + ' repairs · ' + c.review_replacement + ' review replacements',
    'Owner decisions: ' + (c.manual_repair ?? 0) + ' extra attempts · ' + (c.manual_archive ?? 0) + ' archives · ' + (c.base_confirmed ?? 0) + ' confirmed inputs',
    'Local merges: ' + audit.humanMerges + ' human · ' + audit.advisorMerges + ' Advisor',
    'Candidate evidence: ' + audit.matched + ' matched · ' + audit.mismatched + ' mismatched · ' + audit.unknownProof + ' unknown',
    'Repeated assignment writes: ' + audit.repeatedWrites + ' · uncertain writes: ' + audit.uncertainWrites +
      ' · unchanged submissions held: ' + c.no_progress,
    ...(issuesOnly || cursor ? audit.entries.map(entry => {
      const flags = [entry.repeatedWrite && 'repeated', entry.uncertainWrite && 'unconfirmed',
        entry.event === 'merged' && (entry.proof?.result ?? 'unknown')].filter(Boolean);
      return [entry.recordedAt, entry.externalId, entry.event, ...flags, entry.attemptId, entry.headSha, entry.handoffId].filter(Boolean).join(' · ');
    }) : []),
    ...(issuesOnly && !audit.entries.length ? ['No flagged events on this page.'] : []),
    ...(audit.nextCursor ? ['More events: 24h delivery --since ' + value + (issuesOnly ? ' --issues' : '') +
      ' --cursor ' + audit.nextCursor + (validOrderId(ws) ? ' -w ' + ws : '') + ' --json'] : []),
    'These counts do not establish continuous uptime or unattended operation.',
  ].join('\n'));
  return 0;
}
