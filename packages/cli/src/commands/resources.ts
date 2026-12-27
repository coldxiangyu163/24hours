import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { API_ROUTES, parseResourceUpdate, validOrderId, type ResourceProfile, type ResourceReport } from '@24hours/shared';
import { CliUsageError, getStringListOption, getStringOption } from '../args.js';
import type { CliCommandContext } from './context.js';

export async function handleResourcesCommand({ client, globals, env, cwd, rest, options, printOutput }: CliCommandContext) {
  if (rest[0] === 'profile') {
    const id = rest[1], path = getStringOption(options, 'file');
    if (rest.length !== 2 || !validOrderId(id) || !path || Object.keys(options).some(k => k !== 'file')) {
      throw new CliUsageError('Use 24h resources profile <pane-id> --file <profile.json>.');
    }
    let data;
    try { data = parseResourceUpdate(JSON.parse(await readFile(resolve(cwd, path), 'utf8'))); }
    catch (e) { throw new CliUsageError(e instanceof Error ? e.message : 'Invalid profile.'); }
    const ws = await client.resolveWorkspaceId(globals, env, cwd);
    const result = await client.request<{ workspaceId: string; paneId: string; profile: ResourceProfile }>(
      'PATCH', API_ROUTES.resource(ws, id), data,
    );
    if (result?.workspaceId !== ws || result.paneId !== id || result.profile?.revision !== data.expectedRevision + 1) {
      throw new Error('Unconfirmed profile update. Check the resource report.');
    }
    printOutput(globals.json, result, id + ' · profile revision ' + result.profile.revision);
    return 0;
  }
  if (rest.length || Object.keys(options).some(k => k !== 'skill-tag' && k !== 'channel')) {
    throw new CliUsageError('Use 24h resources [--skill-tag <skill>]... [--channel <billing-channel>].');
  }
  const params = new URLSearchParams();
  for (const skill of getStringListOption(options, 'skill-tag') ?? []) params.append('skill', skill);
  const channel = getStringOption(options, 'channel');
  if (channel !== undefined) params.set('channel', channel);
  const ws = await client.resolveWorkspaceId(globals, env, cwd);
  const report = await client.request<ResourceReport>('GET', API_ROUTES.resources(ws) + (params.size ? '?' + params : ''));
  if (report?.workspaceId !== ws || !Array.isArray(report.members)) throw new Error('Resource report unavailable.');
  const lines = ['Resource advice · ' + report.observedAt + ' · no assignments made'];
  for (const m of report.members) {
    const quota = m.profile.quota;
    const capacity = m.capacity + (quota ? ' (' + quota.remaining + ' reported, window ends ' + quota.resetsAt + ')' : '');
    lines.push((report.recommended[m.role] === m.paneId ? '* ' : '  ') + m.name + ' (' + m.paneId + ') ' + m.role +
      ' · ' + m.adapterId + ' · ' + m.status + ' · assigned ' + m.assigned + ' · queue ' + m.queued +
      ' · capacity ' + capacity + ' · channel ' + (m.profile.channel ?? 'unknown') + ' · profile ' + m.profile.revision +
      ' · ' + (m.role === 'dev' ? 'returns ' + m.rework + '/' + m.completed : 'reviews ' + m.completed) +
      (m.profile.skills.length ? ' · ' + m.profile.skills.join(', ') : '') +
      (m.blockers.length ? ' · excluded: ' + m.blockers.join(', ') : ''));
  }
  printOutput(globals.json, report, lines.join('\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' '));
  return 0;
}
