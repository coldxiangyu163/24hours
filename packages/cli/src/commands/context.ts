import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import type { TaskAttachment } from '@24hours/shared';
import { CliUsageError, type ParsedArgs } from '../args.js';
import type { DaemonClient } from '../client.js';

export interface OfflineCommandContext {
  env: NodeJS.ProcessEnv;
  cwd: string;
  baseUrl: string;
  globals: ParsedArgs['globals'];
  options: ParsedArgs['options'];
  rest: string[];
  writeOut: (chunk: string) => void;
  writeErr: (chunk: string) => void;
  printOutput: (jsonMode: boolean, data: unknown, formatted: string) => void;
}

export interface CliCommandContext extends OfflineCommandContext {
  client: DaemonClient;
}

const CLI_IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.svg',
  '.avif',
  '.ico',
  '.tif',
  '.tiff',
]);

export function resolveCliAttachments(
  rawPaths: readonly string[] | undefined,
  cwd: string,
): TaskAttachment[] | undefined {
  if (!rawPaths || rawPaths.length === 0) return undefined;
  const seen = new Set<string>();
  const resolved: TaskAttachment[] = [];

  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const absPath = resolve(cwd, trimmed);
    if (!existsSync(absPath)) {
      throw new CliUsageError(`Attachment file not found: ${absPath}`);
    }
    const stats = statSync(absPath);
    if (!stats.isFile()) {
      throw new CliUsageError(`Attachment path is not a regular file: ${absPath}`);
    }
    if (seen.has(absPath)) continue;
    seen.add(absPath);

    const ext = extname(absPath).toLowerCase();
    resolved.push({
      id: `att_${randomBytes(6).toString('hex')}`,
      path: absPath,
      name: basename(absPath) || absPath,
      kind: CLI_IMAGE_EXTENSIONS.has(ext) ? 'image' : 'file',
      sizeBytes: stats.size,
      source: 'local',
    });
  }

  return resolved.length > 0 ? resolved : undefined;
}
