import { createHash } from 'node:crypto';
import type { PaneConfig, ReviewVerdict, TaskAttachment } from '@24hours/shared';

export function computeSynthesisKey(
  round: number,
  headSha: string | undefined,
  reviewPanes: readonly Pick<PaneConfig, 'id'>[],
  votes: ReadonlyMap<string, ReviewVerdict>,
): string {
  const entries = reviewPanes.map(({ id }) => {
    const vote = votes.get(id);
    return [id, vote?.decision ?? null, vote?.summary ?? null] as const;
  });
  entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return createHash('sha256').update(JSON.stringify([round, headSha ?? '', entries])).digest('hex');
}

export function formatCollectedReviews(
  reviewPanes: readonly Pick<PaneConfig, 'id' | 'name'>[],
  votes: ReadonlyMap<string, ReviewVerdict>,
): string {
  const reported: string[] = [];
  const pending: string[] = [];
  for (const pane of reviewPanes) {
    const vote = votes.get(pane.id);
    if (vote) {
      reported.push(`${pane.name}=${vote.decision} (${vote.summary})`);
    } else {
      pending.push(pane.name);
    }
  }
  const progress = pending.length > 0
    ? `Pending reviewers: ${pending.join(', ')}.`
    : 'All reviewers reported — please synthesize findings and decide.';
  return `Collected verdicts (${reported.length}/${reviewPanes.length}): ${reported.join('; ')}. ${progress}`;
}

export function formatAttachmentsBlock(attachments: readonly TaskAttachment[]): string {
  if (!attachments || attachments.length === 0) return '';
  const lines = attachments.map((att) => `- [${att.kind}] ${att.name} -> ${att.path}`);
  return `[Attachments (${attachments.length})]\n${lines.join('\n')}`;
}

export function appendMissingAttachments(text: string, attachments: readonly TaskAttachment[]): string {
  if (!attachments || attachments.length === 0) return text;
  const missing = attachments.filter((att) => !text.includes(att.path));
  if (missing.length === 0) return text;
  const block = formatAttachmentsBlock(missing);
  return text.trim().length > 0 ? `${text.trimEnd()}\n\n${block}` : block;
}
