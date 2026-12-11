import {
  MAX_PR_TITLE_LENGTH,
  parseExternalPrUrl,
  type ExternalPrRef,
} from '@24hours/shared';

const RADAR_ROW = /(?:^|\s)#([1-9]\d*) @([a-f0-9]{7,40}) (\[draft\] )?(.*?) \((https:\/\/github\.com\/[^()\s]+)\)\s*$/i;
const PR_LINK = /(?<![\w/:@?&=])https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*(?=$|[\s<>)\]}"',;!]|\.(?=\s|$))/g;

export function parseExternalPrEntries(text?: string): ExternalPrRef[] {
  const entries = new Map<string, ExternalPrRef>();
  for (const line of text?.split(/\r?\n/) ?? []) {
    const row = RADAR_ROW.exec(line);
    for (const match of line.matchAll(PR_LINK)) {
      const pr = parseExternalPrUrl(match[0]);
      if (!pr) continue;
      const key = `${pr.repo.toLowerCase()}#${pr.number}`;
      const existing = entries.get(key);
      if (existing?.headSha) continue;
      if (row && row[5] === pr.url && Number(row[1]) === pr.number) {
        entries.set(key, {
          ...pr,
          headSha: row[2]!.toLowerCase(),
          draft: Boolean(row[3]),
          title: row[4]!.trim().slice(0, MAX_PR_TITLE_LENGTH),
        });
      } else if (!existing) {
        entries.set(key, pr);
      }
    }
  }
  return [...entries.values()];
}
