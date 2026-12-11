import {
  GH_AUTH_REQUIRED_ERROR_CODE,
  GH_CLI_NOT_FOUND_ERROR_CODE,
  normalizeExternalPrHeadSha,
  type ExternalPrRef,
  type ExternalPrRemoteCompletion,
} from '@24hours/shared';
import { DaemonHttpError } from './errors.js';
import { execFileCapture } from './execUtil.js';
import { parseGitHubRepoSlug, sanitizePrCliOutput } from './prExporter.js';

type OpenPrStatus = { state: 'OPEN'; headSha: string; checkedAt: string };

export async function runExternalPrGh(pr: ExternalPrRef, command: 'view' | 'review' | 'merge', args: string[]): Promise<string> {
  const result = await execFileCapture('gh', ['pr', command, String(pr.number), '--repo', pr.repo, ...args], {
    env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_DEBUG: '', NO_COLOR: '1' },
    ...(command === 'view' ? { timeoutMs: 10_000 } : {}),
  });
  if (result.exitCode === 0) return result.stdout.trim();

  const message = sanitizePrCliOutput(result.stderr || result.stdout) || 'GitHub CLI failed.';
  const code = message.startsWith('spawn gh ENOENT') ? GH_CLI_NOT_FOUND_ERROR_CODE
    : result.exitCode === 4 ? GH_AUTH_REQUIRED_ERROR_CODE
      : 'EXTERNAL_PR_GITHUB_FAILED';
  throw new DaemonHttpError(502, code, message);
}

function fullSha(value: unknown): string | undefined {
  const sha = normalizeExternalPrHeadSha(value);
  return sha?.length === 40 ? sha : undefined;
}

function timestamp(value: unknown): string | undefined {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined;
}

export async function readExternalPrStatus(pr: ExternalPrRef): Promise<OpenPrStatus | ExternalPrRemoteCompletion> {
  const output = await runExternalPrGh(pr, 'view', ['--json', 'state,headRefOid,mergeCommit,closedAt,mergedAt']);
  let data: { state?: unknown; headRefOid?: unknown; mergeCommit?: { oid?: unknown }; closedAt?: unknown; mergedAt?: unknown } | null;
  try {
    data = JSON.parse(output);
  } catch {
    data = null;
  }
  const checkedAt = new Date().toISOString();
  const headSha = fullSha(data?.headRefOid);
  if (data?.state === 'OPEN' && headSha) return { state: 'OPEN', headSha, checkedAt };
  if (data?.state === 'CLOSED') return { state: 'CLOSED', headSha, checkedAt, closedAt: timestamp(data.closedAt) };
  if (data?.state === 'MERGED') {
    return { state: 'MERGED', headSha, checkedAt, mergedAt: timestamp(data.mergedAt), mergedSha: fullSha(data.mergeCommit?.oid) };
  }
  throw new DaemonHttpError(502, 'EXTERNAL_PR_GITHUB_FAILED', 'GitHub CLI returned an invalid PR status.');
}

export async function resolveGitHubPatrolRepo(cwd: string, repo: string | undefined, timeoutMs: number): Promise<string | undefined> {
  // Let gh apply its usual repository selection, including `gh repo set-default` and GH_REPO.
  const result = await execFileCapture('gh', ['repo', 'view', '--json', 'url', '--jq', '.url', ...(repo ? ['--', repo] : [])], {
    cwd, timeoutMs, env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_DEBUG: '', NO_COLOR: '1' },
  });
  if (result.exitCode !== 0) return undefined;
  const slug = parseGitHubRepoSlug(result.stdout)?.toLowerCase();
  return slug?.startsWith('github.com/') ? slug.slice('github.com/'.length) : undefined;
}
