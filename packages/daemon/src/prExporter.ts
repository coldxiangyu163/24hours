import {
  GH_AUTH_REQUIRED_ERROR_CODE,
  GH_CLI_NOT_FOUND_ERROR_CODE,
  HOOK_ENV_VARS,
  MAX_PR_TITLE_LENGTH,
  isSafeHttpUrl,
  isValidGitBranchRefName,
  isValidGitRemoteName,
  type BoardUpdateReason,
  type ExportPrRequest,
  type ExportPrResult,
  type MergePreview,
  type PrCliReadinessCode,
  type PrPreview,
  type PrRemoteInfo,
  type Task,
  type WorkspaceConfig,
} from '@24hours/shared';
import { DaemonHttpError } from './errors.js';
import { execFileCapture, type ExecFileCaptureResult } from './execUtil.js';
import type { GitManager } from './gitManager.js';
import { resolveRealGitPath, stripManaged24hoursGitConfigEnv } from './gitShim.js';
import type { DaemonStore } from './store.js';

export type PrCommandRunner = (
  binary: string,
  args: string[],
  options: {
    cwd: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    input?: string;
  },
) => Promise<ExecFileCaptureResult>;

export interface PrExporterOptions {
  store: DaemonStore;
  gitManager: GitManager;
  commandRunner?: PrCommandRunner;
  gitExecutable?: string;
  ghExecutable?: string;
  onBoardUpdated?: (workspaceId: string, reason: BoardUpdateReason, task?: Task) => void;
}

const GH_INSTALL_GUIDANCE =
  'Install GitHub CLI (https://cli.github.com/) and run "gh auth login" in an external terminal.';
const GH_AUTH_GUIDANCE =
  'GitHub CLI is not authenticated. Run "gh auth login" in an external terminal, then retry.';

const EMBEDDED_URL_CREDS_RE = /(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi;
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;

function sanitizeRemoteUrl(rawUrl: string): string {
  return rawUrl.trim().replace(EMBEDDED_URL_CREDS_RE, '$1<redacted>@');
}

export function sanitizePrCliOutput(text: string): string {
  return text
    .replace(EMBEDDED_URL_CREDS_RE, '$1<redacted>@')
    .replace(GITHUB_TOKEN_RE, '<redacted>')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, ' ')
    .trim();
}

function buildPrCommandEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const stringEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === 'string') {
      stringEnv[key] = value;
    }
  }
  const cleaned = stripManaged24hoursGitConfigEnv(stringEnv);
  delete cleaned[HOOK_ENV_VARS.PANE_ID];
  delete cleaned[HOOK_ENV_VARS.PANE_ROLE];
  delete cleaned[HOOK_ENV_VARS.HOOK_TOKEN];
  delete cleaned[HOOK_ENV_VARS.BLOCK_PUSH];
  delete cleaned[HOOK_ENV_VARS.BLOCK_GIT_PUSH];
  delete cleaned.GH_REPO;
  return {
    ...cleaned,
    GIT_TERMINAL_PROMPT: '0',
    GH_PROMPT_DISABLED: '1',
    NO_COLOR: '1',
    LC_ALL: 'C',
    LANG: 'C',
  };
}

export function parseGitRemotesOutput(stdout: string): PrRemoteInfo[] {
  const byName = new Map<string, PrRemoteInfo>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\S+)\s+(\S+)(?:\s+\((fetch|push)\))?$/.exec(line);
    if (!match) continue;
    const name = match[1]!;
    const rawUrl = match[2]!;
    const kind = match[3];
    if (!isValidGitRemoteName(name)) continue;

    const cleanUrl = sanitizeRemoteUrl(rawUrl);
    const existing = byName.get(name) ?? { name };
    if (kind === 'push') {
      existing.pushUrl = cleanUrl;
    } else if (kind === 'fetch') {
      existing.fetchUrl = cleanUrl;
    } else {
      existing.fetchUrl = existing.fetchUrl ?? cleanUrl;
      existing.pushUrl = existing.pushUrl ?? cleanUrl;
    }
    byName.set(name, existing);
  }
  return [...byName.values()];
}

function extractPrNumberFromUrl(url: string): number | undefined {
  const match = /\/pull\/(\d+)(?:[/?#]|$)/i.exec(url);
  if (!match) return undefined;
  const num = Number.parseInt(match[1]!, 10);
  return Number.isInteger(num) && num > 0 ? num : undefined;
}

function extractPrUrlFromOutput(stdout: string): string | undefined {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    const urlMatches = line.match(/https?:\/\/[^\s"'<>]+/gi);
    if (urlMatches && urlMatches.length > 0) {
      const candidate = urlMatches[urlMatches.length - 1]!.replace(/[.,;:!?)]+$/, '');
      if (isSafeHttpUrl(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

const REPO_HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const REPO_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Parses a Git remote URL (HTTPS, HTTP, ssh://, or SCP `git@host:owner/repo(.git)`)
 * into a validated full-host `gh --repo` slug (`HOST/OWNER/REPO`, including `github.com/OWNER/REPO`
 * so `GH_HOST` in the environment can never hijack target host resolution). Rejects `-`-prefixed
 * segments, traversal, query strings, and local paths to prevent option injection or
 * wrong-repository targeting.
 */
export function parseGitHubRepoSlug(remoteUrl?: string): string | undefined {
  if (!remoteUrl) return undefined;
  const trimmed = remoteUrl.trim();
  // eslint-disable-next-line no-control-regex
  if (!trimmed || /[\x00-\x1f\x7f\s?#]/.test(trimmed)) return undefined;

  let host = '';
  let rawPath = '';

  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme !== 'https' && scheme !== 'http' && scheme !== 'ssh') {
      return undefined;
    }
    // Strip userinfo (including already-redacted `<redacted>@`) before URL parsing.
    const withoutUserInfo = trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, '$1');
    try {
      const parsed = new URL(withoutUserInfo);
      if (parsed.search || parsed.hash) return undefined;
      host = parsed.hostname;
      rawPath = parsed.pathname;
    } catch {
      return undefined;
    }
  } else {
    // SCP syntax: [user@]host:owner/repo(.git)
    const scpMatch = /^(?:[^@/\s:]+@)?([^@/\s:]+):([^?\s#]+)$/.exec(trimmed);
    if (!scpMatch) return undefined;
    host = scpMatch[1]!;
    rawPath = scpMatch[2]!;
  }

  host = host.trim().toLowerCase();
  if (!host || !host.includes('.') || host.includes('..') || !REPO_HOST_RE.test(host)) {
    return undefined;
  }

  const normalizedPath = rawPath.replace(/^\/+/, '').replace(/\/+$/, '');
  const parts = normalizedPath.split('/');
  if (parts.length !== 2) return undefined;

  const owner = parts[0]!;
  const repo = parts[1]!.replace(/\.git$/i, '');

  if (
    !owner ||
    !repo ||
    owner === '.' ||
    owner === '..' ||
    repo === '.' ||
    repo === '..' ||
    owner.includes('..') ||
    repo.includes('..') ||
    !REPO_SEGMENT_RE.test(owner) ||
    !REPO_SEGMENT_RE.test(repo)
  ) {
    return undefined;
  }

  return `${host}/${owner}/${repo}`;
}

interface ParsedGhPrRecord {
  url: string;
  number?: number;
  isDraft: boolean;
  baseRefName?: string;
}

function parseSingleGhPrObject(item: unknown): ParsedGhPrRecord | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const rec = item as Record<string, unknown>;
  if (!isSafeHttpUrl(rec.url)) return undefined;
  const url = rec.url.trim();
  const num =
    typeof rec.number === 'number' && Number.isInteger(rec.number) && rec.number > 0
      ? rec.number
      : extractPrNumberFromUrl(url);
  const baseRefName =
    typeof rec.baseRefName === 'string' && rec.baseRefName.trim().length > 0
      ? rec.baseRefName.trim()
      : undefined;
  return {
    url,
    ...(num !== undefined ? { number: num } : {}),
    isDraft: rec.isDraft === true,
    ...(baseRefName ? { baseRefName } : {}),
  };
}

function parseGhPrJson(stdout: string): ParsedGhPrRecord | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const item = Array.isArray(parsed) ? parsed[0] : parsed;
  return parseSingleGhPrObject(item);
}

function parseGhPrListJson(stdout: string): ParsedGhPrRecord[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const out: ParsedGhPrRecord[] = [];
  for (const item of items) {
    const rec = parseSingleGhPrObject(item);
    if (rec) out.push(rec);
  }
  return out;
}

function assertExpectedHeadSha(expectedHeadSha: string, actualHeadSha: string): void {
  const expected = expectedHeadSha.trim().toLowerCase();
  const actual = actualHeadSha.toLowerCase();
  if (expected.length === 40 ? actual === expected : actual.startsWith(expected)) return;
  throw new DaemonHttpError(
    409,
    'SHA_MISMATCH',
    `HEAD SHA mismatch: expected ${expectedHeadSha}, actual ${actualHeadSha}. Re-inspect PR preview before exporting.`,
    { expectedHeadSha, actualHeadSha },
  );
}

/**
 * Generates a concise, structured PR title & Markdown body summarizing task conclusion,
 * verification results, and SHA-bound review verdicts.
 */
export function buildSuggestedPrContent(
  workspace: WorkspaceConfig,
  task: Task,
  meta: {
    sourceBranch: string;
    baseBranch: string;
    headSha: string;
    verificationOptional: boolean;
    shaMatchesVerification: boolean;
    shaMatchesReview: boolean;
  },
): { title: string; body: string } {
  const rawTitle = task.title.trim().replace(/[\r\n]+/g, ' ');
  const title =
    rawTitle.length > MAX_PR_TITLE_LENGTH
      ? `${rawTitle.slice(0, MAX_PR_TITLE_LENGTH - 3)}...`
      : rawTitle || `Task ${task.id}`;

  const sections: string[] = [];

  // Summary
  const summaryLines: string[] = [];
  if (task.conclusion && task.conclusion.trim()) {
    summaryLines.push(task.conclusion.trim());
  }
  if (task.description && task.description.trim()) {
    const desc = task.description.trim();
    summaryLines.push(desc.length > 2000 ? `${desc.slice(0, 1997)}...` : desc);
  }
  if (summaryLines.length > 0) {
    sections.push(`## Summary\n\n${summaryLines.join('\n\n')}`);
  }

  // Task Reference
  const taskRef = typeof task.seq === 'number' ? `#${task.seq} (\`${task.id}\`)` : `\`${task.id}\``;
  sections.push(
    [
      '## Task Details',
      '',
      `- **Workspace**: ${workspace.name}`,
      `- **Task**: ${taskRef}`,
      `- **Branch**: \`${meta.sourceBranch}\` → \`${meta.baseBranch}\``,
      `- **HEAD SHA**: \`${meta.headSha}\``,
    ].join('\n'),
  );

  // Verification
  const verifyLines: string[] = ['## Verification', ''];
  if (task.lastVerifyResult) {
    const v = task.lastVerifyResult;
    const shaNote =
      v.headSha === meta.headSha
        ? `matches HEAD \`${meta.headSha.slice(0, 7)}\``
        : `bound to \`${v.headSha.slice(0, 7)}\` (HEAD is \`${meta.headSha.slice(0, 7)}\`)`;
    verifyLines.push(`- **Status**: ${v.passed ? 'PASSED' : 'FAILED'} (${shaNote})`);
    for (const step of v.steps.slice(0, 12)) {
      const mark = step.passed ? '[x]' : '[ ]';
      const code = step.exitCode !== null ? `exit ${step.exitCode}` : 'no exit code';
      verifyLines.push(`- ${mark} **${step.name}** (\`${step.command}\`) — ${code}, ${step.durationMs}ms`);
    }
  } else if (meta.verificationOptional) {
    verifyLines.push('- Optional (no workspace verification commands configured).');
  } else {
    verifyLines.push('- Not yet verified for current HEAD SHA.');
  }
  sections.push(verifyLines.join('\n'));

  // Review verdicts
  const allVerdicts =
    task.reviewVerdicts && task.reviewVerdicts.length > 0
      ? task.reviewVerdicts
      : task.lastReviewVerdict
        ? [task.lastReviewVerdict]
        : [];
  if (allVerdicts.length > 0) {
    const reviewLines: string[] = ['## Review Verdicts', ''];
    for (const verdict of allVerdicts.slice(-10)) {
      const verdictSha = verdict.headSha ? ` @ \`${verdict.headSha.slice(0, 7)}\`` : '';
      const shaMatchTag =
        verdict.headSha && verdict.headSha === meta.headSha ? ' (HEAD match)' : '';
      reviewLines.push(
        `- **Round ${verdict.round}** — \`${verdict.decision}\`${verdictSha}${shaMatchTag}: ${verdict.summary}`,
      );
    }
    sections.push(reviewLines.join('\n'));
  }

  sections.push('---\n_Exported explicitly by a human via 24hours Merge Gate PR Export._');

  return {
    title,
    body: sections.join('\n\n'),
  };
}

export class PrExporter {
  private readonly store: DaemonStore;
  private readonly gitManager: GitManager;
  private readonly gitExecutable: string;
  private readonly ghExecutable: string;
  private commandRunner: PrCommandRunner;
  private readonly onBoardUpdated?: (
    workspaceId: string,
    reason: BoardUpdateReason,
    task?: Task,
  ) => void;
  private readonly inFlightTasks = new Set<string>();

  constructor(options: PrExporterOptions) {
    this.store = options.store;
    this.gitManager = options.gitManager;
    this.gitExecutable =
      options.gitExecutable ?? resolveRealGitPath(undefined, undefined, process.env) ?? 'git';
    this.ghExecutable = options.ghExecutable ?? 'gh';
    this.onBoardUpdated = options.onBoardUpdated;
    this.commandRunner =
      options.commandRunner ??
      ((binary, args, opts) =>
        execFileCapture(binary, args, {
          cwd: opts.cwd,
          timeoutMs: opts.timeoutMs ?? 30_000,
          env: opts.env,
          input: opts.input,
        }));
  }

  /**
   * Overrides the underlying command runner (used in offline tests to avoid real `git push` / `gh`).
   */
  setCommandRunner(runner?: PrCommandRunner): void {
    this.commandRunner =
      runner ??
      ((binary, args, opts) =>
        execFileCapture(binary, args, {
          cwd: opts.cwd,
          timeoutMs: opts.timeoutMs ?? 30_000,
          env: opts.env,
          input: opts.input,
        }));
  }

  private runLocalGit(
    cwd: string,
    args: string[],
    timeoutMs = 15_000,
  ): Promise<ExecFileCaptureResult> {
    return execFileCapture(this.gitExecutable, args, {
      cwd,
      timeoutMs,
      env: buildPrCommandEnv(),
    });
  }

  private runGit(cwd: string, args: string[], timeoutMs = 30_000): Promise<ExecFileCaptureResult> {
    return this.commandRunner(this.gitExecutable, args, {
      cwd,
      timeoutMs,
      env: buildPrCommandEnv(),
    });
  }

  private runGh(
    cwd: string,
    args: string[],
    timeoutMs = 20_000,
    input?: string,
  ): Promise<ExecFileCaptureResult> {
    return this.commandRunner(this.ghExecutable, args, {
      cwd,
      timeoutMs,
      env: buildPrCommandEnv(),
      ...(input !== undefined ? { input } : {}),
    });
  }

  private async computeAheadBehindForBase(
    repoPath: string,
    headSha: string,
    baseBranch: string,
    remote?: string,
    remoteOnly = false,
  ): Promise<{ aheadCount: number; behindCount: number; resolvedRef: string } | undefined> {
    const candidates = [
      ...(remote ? [`refs/remotes/${remote}/${baseBranch}`] : []),
      ...(!remoteOnly ? [`refs/heads/${baseBranch}`] : []),
    ];
    let resolvedRef: string | undefined;
    for (const candidate of candidates) {
      const check = await this.runLocalGit(repoPath, ['rev-parse', '--verify', candidate], 10_000);
      if (check.exitCode === 0) {
        resolvedRef = candidate;
        break;
      }
    }
    if (!resolvedRef) return undefined;

    const countsRes = await this.runLocalGit(
      repoPath,
      ['rev-list', '--left-right', '--count', `${resolvedRef}...${headSha}`],
      10_000,
    );
    if (countsRes.exitCode !== 0) return undefined;
    const match = /^(\d+)\s+(\d+)$/.exec(countsRes.stdout.trim());
    if (!match) return undefined;
    return {
      behindCount: Number.parseInt(match[1]!, 10),
      aheadCount: Number.parseInt(match[2]!, 10),
      resolvedRef,
    };
  }

  private async probeGhCli(cwd: string): Promise<{
    ghAvailable: boolean;
    ghVersion?: string;
    ghAuthenticated: boolean;
    ghStatusCode: PrCliReadinessCode;
    ghGuidance?: string;
  }> {
    const versionRes = await this.runGh(cwd, ['--version'], 10_000);
    if (versionRes.exitCode !== 0) {
      return {
        ghAvailable: false,
        ghAuthenticated: false,
        ghStatusCode: GH_CLI_NOT_FOUND_ERROR_CODE,
        ghGuidance: GH_INSTALL_GUIDANCE,
      };
    }

    const firstLine = versionRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    const ghVersion = firstLine ? sanitizePrCliOutput(firstLine).slice(0, 80) : undefined;

    const authRes = await this.runGh(cwd, ['auth', 'status'], 10_000);
    if (authRes.exitCode !== 0) {
      return {
        ghAvailable: true,
        ...(ghVersion ? { ghVersion } : {}),
        ghAuthenticated: false,
        ghStatusCode: GH_AUTH_REQUIRED_ERROR_CODE,
        ghGuidance: GH_AUTH_GUIDANCE,
      };
    }

    return {
      ghAvailable: true,
      ...(ghVersion ? { ghVersion } : {}),
      ghAuthenticated: true,
      ghStatusCode: 'ready',
    };
  }

  async getPrPreview(
    workspace: WorkspaceConfig,
    task: Task,
    opts: { remote?: string; baseBranch?: string } = {},
  ): Promise<PrPreview> {
    const mergePreview: MergePreview = await this.gitManager.getMergePreview(workspace, task);
    const sourceBranch = mergePreview.sourceBranch;
    const requestedBase = opts.baseBranch?.trim();
    const baseBranch = requestedBase || mergePreview.targetBranch;

    if (!isValidGitBranchRefName(sourceBranch)) {
      throw new DaemonHttpError(
        400,
        'INVALID_BRANCH_NAME',
        `Task branch name "${sourceBranch}" is not a valid Git branch ref.`,
      );
    }
    if (!isValidGitBranchRefName(baseBranch)) {
      throw new DaemonHttpError(
        400,
        'INVALID_BRANCH_NAME',
        `Base branch name "${baseBranch}" is not a valid Git branch ref.`,
      );
    }

    const [remotesRes, ghProbe] = await Promise.all([
      this.runGit(workspace.repoPath, ['remote', '-v'], 10_000),
      this.probeGhCli(workspace.repoPath),
    ]);

    const remotes = remotesRes.exitCode === 0 ? parseGitRemotesOutput(remotesRes.stdout) : [];
    const requestedRemote = opts.remote?.trim();
    if (requestedRemote && !isValidGitRemoteName(requestedRemote)) {
      throw new DaemonHttpError(
        400,
        'INVALID_GIT_REMOTE',
        `Git remote "${requestedRemote}" is not a valid remote name.`,
      );
    }
    const defaultRemote =
      (requestedRemote && remotes.some((r) => r.name === requestedRemote)
        ? requestedRemote
        : undefined) ??
      (remotes.some((r) => r.name === 'origin') ? 'origin' : remotes[0]?.name);

    const reviewRequiredForReadyPr = workspace.panes.some((p) => p.role === 'review');

    let aheadCount = mergePreview.aheadCount;
    let behindCount = mergePreview.behindCount;
    let customBaseMissingBlocker: string | undefined;

    if (baseBranch !== mergePreview.targetBranch) {
      const customCounts = await this.computeAheadBehindForBase(
        workspace.repoPath,
        mergePreview.headSha,
        baseBranch,
        defaultRemote,
      );
      if (customCounts) {
        aheadCount = customCounts.aheadCount;
        behindCount = customCounts.behindCount;
      } else {
        aheadCount = 0;
        behindCount = 0;
        customBaseMissingBlocker = `BASE_BRANCH_NOT_FOUND: Base branch "${baseBranch}" was not found under ${defaultRemote ?? 'origin'}/${baseBranch} or locally. Fetch the remote branch or choose an existing base branch.`;
      }
    } else if (defaultRemote) {
      const remoteDefaultCounts = await this.computeAheadBehindForBase(
        workspace.repoPath,
        mergePreview.headSha,
        baseBranch,
        defaultRemote,
        true,
      );
      if (remoteDefaultCounts) {
        aheadCount = remoteDefaultCounts.aheadCount;
        behindCount = remoteDefaultCounts.behindCount;
      }
    }

    const selectedRemoteInfo = defaultRemote
      ? remotes.find((r) => r.name === defaultRemote)
      : undefined;
    const selectedRemoteSlug = selectedRemoteInfo
      ? parseGitHubRepoSlug(selectedRemoteInfo.pushUrl ?? selectedRemoteInfo.fetchUrl)
      : undefined;

    const blockers: string[] = [];
    const warnings: string[] = [];

    if (!ghProbe.ghAvailable) {
      blockers.push(`${GH_CLI_NOT_FOUND_ERROR_CODE}: ${ghProbe.ghGuidance ?? GH_INSTALL_GUIDANCE}`);
    } else if (!ghProbe.ghAuthenticated) {
      blockers.push(`${GH_AUTH_REQUIRED_ERROR_CODE}: ${ghProbe.ghGuidance ?? GH_AUTH_GUIDANCE}`);
    }
    if (remotes.length === 0) {
      blockers.push('No Git remote is configured for this repository.');
    } else if (selectedRemoteInfo && !selectedRemoteSlug) {
      blockers.push(
        `PR_REMOTE_UNSUPPORTED_URL: Selected Git remote "${selectedRemoteInfo.name}" (${selectedRemoteInfo.pushUrl ?? selectedRemoteInfo.fetchUrl ?? 'unknown'}) cannot be resolved to a GitHub/GHE owner/repo slug.`,
      );
    }
    if (sourceBranch === baseBranch) {
      blockers.push(`Source branch (${sourceBranch}) is identical to base branch (${baseBranch}).`);
    }
    if (customBaseMissingBlocker) {
      blockers.push(customBaseMissingBlocker);
    }
    if (mergePreview.hasWorktreeChanges) {
      blockers.push('Task worktree has uncommitted changes. Commit or stash before pushing.');
    }
    if (!customBaseMissingBlocker && aheadCount <= 0) {
      blockers.push('Branch has no commits ahead of base branch.');
    }
    if (!mergePreview.verificationOptional && !mergePreview.shaMatchesVerification) {
      blockers.push('Current HEAD SHA has not passed required workspace verification.');
    }

    const reviewGateMissing = reviewRequiredForReadyPr && !mergePreview.shaMatchesReview;
    if (reviewGateMissing) {
      warnings.push(
        'Current HEAD SHA does not have a matching review approval (Draft PR export is still allowed).',
      );
    } else if (!mergePreview.shaMatchesReview) {
      warnings.push('Current HEAD SHA does not have a matching review approval.');
    }
    if (behindCount > 0) {
      warnings.push(`Branch is ${behindCount} commit(s) behind ${baseBranch}.`);
    }

    const canExportDraft = blockers.length === 0;
    const canExport = canExportDraft && !reviewGateMissing;

    const suggested = buildSuggestedPrContent(workspace, task, {
      sourceBranch,
      baseBranch,
      headSha: mergePreview.headSha,
      verificationOptional: mergePreview.verificationOptional,
      shaMatchesVerification: mergePreview.shaMatchesVerification,
      shaMatchesReview: mergePreview.shaMatchesReview,
    });

    return {
      taskId: task.id,
      workspaceId: workspace.id,
      sourceBranch,
      baseBranch,
      worktreePath: mergePreview.worktreePath,
      headSha: mergePreview.headSha,
      aheadCount,
      behindCount,
      hasWorktreeChanges: mergePreview.hasWorktreeChanges,
      verifiedSha: mergePreview.verifiedSha,
      reviewedSha: mergePreview.reviewedSha,
      shaMatchesVerification: mergePreview.shaMatchesVerification,
      shaMatchesReview: mergePreview.shaMatchesReview,
      verificationOptional: mergePreview.verificationOptional,
      reviewRequiredForReadyPr,
      ghAvailable: ghProbe.ghAvailable,
      ...(ghProbe.ghVersion ? { ghVersion: ghProbe.ghVersion } : {}),
      ghAuthenticated: ghProbe.ghAuthenticated,
      ghStatusCode: ghProbe.ghStatusCode,
      ...(ghProbe.ghGuidance ? { ghGuidance: ghProbe.ghGuidance } : {}),
      remotes,
      ...(defaultRemote ? { defaultRemote } : {}),
      suggestedTitle: suggested.title,
      suggestedBody: suggested.body,
      ...(task.prUrl ? { existingPrUrl: task.prUrl } : {}),
      ...(task.prNumber !== undefined ? { existingPrNumber: task.prNumber } : {}),
      ...(task.prDraft !== undefined ? { existingPrDraft: task.prDraft } : {}),
      canExport,
      canExportDraft,
      blockers,
      warnings,
    };
  }

  async exportPr(
    workspace: WorkspaceConfig,
    task: Task,
    req: ExportPrRequest,
  ): Promise<{ result: ExportPrResult; task: Task }> {
    if (req.confirmHumanApproval !== true) {
      throw new DaemonHttpError(
        400,
        'HUMAN_CONFIRMATION_REQUIRED',
        'Exporting a GitHub PR requires explicit confirmHumanApproval: true.',
      );
    }

    if (this.inFlightTasks.has(task.id)) {
      throw new DaemonHttpError(
        409,
        'PR_EXPORT_IN_PROGRESS',
        `A GitHub PR export is already in progress for task ${task.id}.`,
      );
    }
    this.inFlightTasks.add(task.id);

    try {
      const currentTask = this.store.getTaskInWorkspace(workspace.id, task.id);
      if (!currentTask) {
        throw new DaemonHttpError(404, 'TASK_NOT_FOUND', `Task ${task.id} not found.`);
      }

      const preview = await this.getPrPreview(workspace, currentTask, {
        remote: req.remote,
        baseBranch: req.baseBranch,
      });

      if (!preview.ghAvailable) {
        throw new DaemonHttpError(
          400,
          GH_CLI_NOT_FOUND_ERROR_CODE,
          preview.ghGuidance ?? GH_INSTALL_GUIDANCE,
        );
      }
      if (!preview.ghAuthenticated) {
        throw new DaemonHttpError(
          400,
          GH_AUTH_REQUIRED_ERROR_CODE,
          preview.ghGuidance ?? GH_AUTH_GUIDANCE,
        );
      }

      const remote = req.remote?.trim() || preview.defaultRemote;
      if (!remote || !isValidGitRemoteName(remote)) {
        throw new DaemonHttpError(
          400,
          'NO_GIT_REMOTE',
          'No valid Git remote is configured for this repository.',
        );
      }
      const selectedRemoteInfo = preview.remotes.find((r) => r.name === remote);
      if (!selectedRemoteInfo) {
        throw new DaemonHttpError(
          400,
          'INVALID_GIT_REMOTE',
          `Git remote "${remote}" is not configured in this repository.`,
        );
      }
      const repoSlug = parseGitHubRepoSlug(
        selectedRemoteInfo.pushUrl ?? selectedRemoteInfo.fetchUrl,
      );
      if (!repoSlug) {
        throw new DaemonHttpError(
          400,
          'PR_REMOTE_UNSUPPORTED_URL',
          `Selected Git remote "${remote}" (${selectedRemoteInfo.pushUrl ?? selectedRemoteInfo.fetchUrl ?? 'unknown'}) cannot be resolved to a GitHub/GHE owner/repo slug. Configure a standard HTTPS or SSH GitHub remote URL before exporting a PR.`,
        );
      }
      const repoArgs = ['--repo', repoSlug];

      const baseBranch = req.baseBranch?.trim() || preview.baseBranch;
      if (!isValidGitBranchRefName(baseBranch)) {
        throw new DaemonHttpError(
          400,
          'INVALID_BRANCH_NAME',
          `Invalid base branch "${baseBranch}".`,
        );
      }
      if (preview.sourceBranch === baseBranch) {
        throw new DaemonHttpError(
          409,
          'SAME_BRANCH',
          `Source branch (${preview.sourceBranch}) cannot match base branch (${baseBranch}).`,
        );
      }
      if (preview.blockers.some((b) => b.startsWith('BASE_BRANCH_NOT_FOUND:'))) {
        throw new DaemonHttpError(
          400,
          'BASE_BRANCH_NOT_FOUND',
          `Base branch "${baseBranch}" was not found under ${remote}/${baseBranch} or locally. Fetch the remote branch or choose an existing base branch.`,
        );
      }

      if (preview.hasWorktreeChanges) {
        throw new DaemonHttpError(
          409,
          'WORKTREE_DIRTY',
          'Task worktree has uncommitted changes. Commit or stash before exporting a PR.',
        );
      }
      if (preview.aheadCount <= 0) {
        throw new DaemonHttpError(
          409,
          'NO_COMMITS_AHEAD',
          'Task branch has no commits ahead of base branch.',
        );
      }

      assertExpectedHeadSha(req.expectedHeadSha, preview.headSha);

      if (!preview.verificationOptional && !preview.shaMatchesVerification) {
        throw new DaemonHttpError(
          409,
          'VERIFICATION_REQUIRED',
          'Current HEAD SHA must pass required workspace verification before exporting a PR.',
        );
      }

      const isDraft = req.draft === true;
      if (!isDraft && preview.reviewRequiredForReadyPr && !preview.shaMatchesReview) {
        throw new DaemonHttpError(
          409,
          'REVIEW_REQUIRED',
          'Current HEAD SHA does not have a matching review approval. Complete review or export as a Draft PR.',
        );
      }

      const title = req.title?.trim() || preview.suggestedTitle;
      const body = req.body !== undefined ? req.body : preview.suggestedBody;

      // 1. Query open PRs for this branch BEFORE pushing so we never push unreviewed
      //    commits into an already-open non-draft PR (even when draft: true is requested).
      const listRes = await this.runGh(
        workspace.repoPath,
        [
          'pr',
          'list',
          ...repoArgs,
          '--head',
          preview.sourceBranch,
          '--state',
          'open',
          '--json',
          'number,url,isDraft,baseRefName',
          '--limit',
          '20',
        ],
        20_000,
      );
      if (listRes.exitCode !== 0 && preview.reviewRequiredForReadyPr && !preview.shaMatchesReview) {
        const detail = sanitizePrCliOutput(
          listRes.stderr || listRes.stdout || 'gh pr list failed',
        );
        throw new DaemonHttpError(
          502,
          'GH_PR_LIST_FAILED',
          `Could not verify existing open PR state before pushing unreviewed commits: ${detail}`,
        );
      }

      const openPrs = listRes.exitCode === 0 ? parseGhPrListJson(listRes.stdout) : [];
      const hasOpenReadyPr = openPrs.some((pr) => !pr.isDraft);
      if (hasOpenReadyPr && preview.reviewRequiredForReadyPr && !preview.shaMatchesReview) {
        throw new DaemonHttpError(
          409,
          'PR_REVIEW_REQUIRED',
          'An open non-draft PR already exists for this branch. Pushing unreviewed commits to a ready PR is blocked even when draft=true; complete review for the current HEAD SHA first.',
        );
      }

      let existingPr =
        openPrs.find((pr) => pr.baseRefName === baseBranch) ??
        openPrs.find((pr) => pr.baseRefName === undefined);
      let alreadyExisted = Boolean(existingPr);

      // 2. Re-verify clean worktree & immutable branch tip right before pushing so concurrent
      //    edits or commits cannot slip past verification/review or mismatch prHeadSha.
      if (preview.worktreePath) {
        const freshStatusRes = await this.runLocalGit(
          preview.worktreePath,
          ['status', '--porcelain'],
          10_000,
        );
        if (freshStatusRes.exitCode !== 0 || freshStatusRes.stdout.trim().length > 0) {
          throw new DaemonHttpError(
            409,
            'WORKTREE_DIRTY',
            'Task worktree became dirty before push. Commit or stash changes and retry.',
          );
        }
      }
      const freshHeadRes = await this.runLocalGit(
        workspace.repoPath,
        ['rev-parse', '--verify', `refs/heads/${preview.sourceBranch}`],
        10_000,
      );
      const freshHeadSha =
        freshHeadRes.exitCode === 0 ? freshHeadRes.stdout.trim().toLowerCase() : '';
      if (!freshHeadSha || freshHeadSha !== preview.headSha.toLowerCase()) {
        throw new DaemonHttpError(
          409,
          'SHA_MISMATCH',
          `Branch ${preview.sourceBranch} moved before push (expected ${preview.headSha}, actual ${freshHeadSha || 'unknown'}). Re-inspect PR preview before exporting.`,
          { expectedHeadSha: preview.headSha, actualHeadSha: freshHeadSha || undefined },
        );
      }

      // 3. Explicit human-confirmed push pinned to the immutable commit SHA object (never a
      //    floating branch refspec, never pane shim, never --force).
      const refspec = `${preview.headSha}:refs/heads/${preview.sourceBranch}`;
      const pushRes = await this.runGit(
        workspace.repoPath,
        ['push', '--', remote, refspec],
        60_000,
      );
      if (pushRes.exitCode !== 0) {
        const detail = sanitizePrCliOutput(pushRes.stderr || pushRes.stdout || 'git push failed');
        throw new DaemonHttpError(502, 'GIT_PUSH_FAILED', `git push failed: ${detail}`);
      }

      // Best-effort upstream tracking only if the local branch tip did not move during push.
      const postPushHeadRes = await this.runLocalGit(
        workspace.repoPath,
        ['rev-parse', '--verify', `refs/heads/${preview.sourceBranch}`],
        10_000,
      );
      if (
        postPushHeadRes.exitCode === 0 &&
        postPushHeadRes.stdout.trim().toLowerCase() === preview.headSha.toLowerCase()
      ) {
        await this.runLocalGit(
          workspace.repoPath,
          ['config', '--local', `branch.${preview.sourceBranch}.remote`, remote],
          5_000,
        );
        await this.runLocalGit(
          workspace.repoPath,
          [
            'config',
            '--local',
            `branch.${preview.sourceBranch}.merge`,
            `refs/heads/${preview.sourceBranch}`,
          ],
          5_000,
        );
      }

      let prUrl: string | undefined = existingPr?.url;
      let prNumber: number | undefined = existingPr?.number;
      let effectiveDraft: boolean = existingPr ? existingPr.isDraft : isDraft;

      if (!existingPr) {
        // 4. Create new PR via gh pr create, passing body over stdin (--body-file -)
        //    to avoid Windows 32KB command-line length limits.
        const createArgs = [
          'pr',
          'create',
          ...repoArgs,
          '--base',
          baseBranch,
          '--head',
          preview.sourceBranch,
          '--title',
          title,
          '--body-file',
          '-',
          ...(isDraft ? ['--draft'] : []),
        ];
        const createRes = await this.runGh(workspace.repoPath, createArgs, 30_000, body);
        if (createRes.exitCode === 0) {
          prUrl = extractPrUrlFromOutput(createRes.stdout);
          prNumber = prUrl ? extractPrNumberFromUrl(prUrl) : undefined;
          // If gh output did not include a parseable URL, query view once
          if (!prUrl) {
            const viewRes = await this.runGh(
              workspace.repoPath,
              ['pr', 'view', preview.sourceBranch, ...repoArgs, '--json', 'number,url,isDraft'],
              20_000,
            );
            const viewed = viewRes.exitCode === 0 ? parseGhPrJson(viewRes.stdout) : undefined;
            if (viewed) {
              prUrl = viewed.url;
              prNumber = viewed.number;
              effectiveDraft = viewed.isDraft;
            }
          }
        } else {
          const combinedErr = `${createRes.stderr}\n${createRes.stdout}`;
          if (/already exists/i.test(combinedErr)) {
            const viewRes = await this.runGh(
              workspace.repoPath,
              ['pr', 'view', preview.sourceBranch, ...repoArgs, '--json', 'number,url,isDraft'],
              20_000,
            );
            existingPr = viewRes.exitCode === 0 ? parseGhPrJson(viewRes.stdout) : undefined;
            if (existingPr) {
              alreadyExisted = true;
              prUrl = existingPr.url;
              prNumber = existingPr.number;
              effectiveDraft = existingPr.isDraft;
            } else {
              const fallbackUrl = extractPrUrlFromOutput(combinedErr);
              if (fallbackUrl) {
                alreadyExisted = true;
                prUrl = fallbackUrl;
                prNumber = extractPrNumberFromUrl(fallbackUrl);
              }
            }
          }
          if (!prUrl) {
            const detail = sanitizePrCliOutput(createRes.stderr || createRes.stdout || 'gh pr create failed');
            throw new DaemonHttpError(502, 'GH_PR_CREATE_FAILED', `gh pr create failed: ${detail}`);
          }
        }
      }

      if (!prUrl || !isSafeHttpUrl(prUrl)) {
        throw new DaemonHttpError(
          502,
          'INVALID_PR_URL',
          'GitHub CLI did not return a valid http:// or https:// PR URL.',
        );
      }

      const updatedTask = this.store.recordTaskPrExport(workspace.id, currentTask.id, {
        prUrl,
        prNumber,
        prDraft: effectiveDraft,
        prHeadSha: preview.headSha,
        prRemote: remote,
        prBaseBranch: baseBranch,
        alreadyExisted,
        actor: 'human',
      });
      this.onBoardUpdated?.(workspace.id, 'task_updated', updatedTask);

      const result: ExportPrResult = {
        ok: true,
        prUrl,
        ...(prNumber !== undefined ? { prNumber } : {}),
        draft: effectiveDraft,
        alreadyExisted,
        remote,
        sourceBranch: preview.sourceBranch,
        baseBranch,
        headSha: preview.headSha,
        pushed: true,
      };

      return { result, task: updatedTask };
    } finally {
      this.inFlightTasks.delete(task.id);
    }
  }
}
