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

interface ParsedGhPrRecord {
  url: string;
  number?: number;
  isDraft: boolean;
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
  if (!item || typeof item !== 'object') return undefined;
  const rec = item as Record<string, unknown>;
  if (!isSafeHttpUrl(rec.url)) return undefined;
  const url = rec.url.trim();
  const num =
    typeof rec.number === 'number' && Number.isInteger(rec.number) && rec.number > 0
      ? rec.number
      : extractPrNumberFromUrl(url);
  return {
    url,
    ...(num !== undefined ? { number: num } : {}),
    isDraft: rec.isDraft === true,
  };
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
        }));
  }

  private runGit(cwd: string, args: string[], timeoutMs = 30_000): Promise<ExecFileCaptureResult> {
    return this.commandRunner(this.gitExecutable, args, {
      cwd,
      timeoutMs,
      env: buildPrCommandEnv(),
    });
  }

  private runGh(cwd: string, args: string[], timeoutMs = 20_000): Promise<ExecFileCaptureResult> {
    return this.commandRunner(this.ghExecutable, args, {
      cwd,
      timeoutMs,
      env: buildPrCommandEnv(),
    });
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

    const blockers: string[] = [];
    const warnings: string[] = [];

    if (!ghProbe.ghAvailable) {
      blockers.push(`${GH_CLI_NOT_FOUND_ERROR_CODE}: ${ghProbe.ghGuidance ?? GH_INSTALL_GUIDANCE}`);
    } else if (!ghProbe.ghAuthenticated) {
      blockers.push(`${GH_AUTH_REQUIRED_ERROR_CODE}: ${ghProbe.ghGuidance ?? GH_AUTH_GUIDANCE}`);
    }
    if (remotes.length === 0) {
      blockers.push('No Git remote is configured for this repository.');
    }
    if (sourceBranch === baseBranch) {
      blockers.push(`Source branch (${sourceBranch}) is identical to base branch (${baseBranch}).`);
    }
    if (mergePreview.hasWorktreeChanges) {
      blockers.push('Task worktree has uncommitted changes. Commit or stash before pushing.');
    }
    if (mergePreview.aheadCount <= 0) {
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
    if (mergePreview.behindCount > 0) {
      warnings.push(`Branch is ${mergePreview.behindCount} commit(s) behind ${baseBranch}.`);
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
      aheadCount: mergePreview.aheadCount,
      behindCount: mergePreview.behindCount,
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
      if (!preview.remotes.some((r) => r.name === remote)) {
        throw new DaemonHttpError(
          400,
          'INVALID_GIT_REMOTE',
          `Git remote "${remote}" is not configured in this repository.`,
        );
      }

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

      // 1. Explicit human-confirmed branch push using real git (never pane shim, never --force)
      const refspec = `refs/heads/${preview.sourceBranch}:refs/heads/${preview.sourceBranch}`;
      const pushRes = await this.runGit(
        workspace.repoPath,
        ['push', '-u', '--', remote, refspec],
        60_000,
      );
      if (pushRes.exitCode !== 0) {
        const detail = sanitizePrCliOutput(pushRes.stderr || pushRes.stdout || 'git push failed');
        throw new DaemonHttpError(502, 'GIT_PUSH_FAILED', `git push failed: ${detail}`);
      }

      // 2. Check if an open PR already exists for this branch (idempotent backfill/update)
      const listRes = await this.runGh(
        workspace.repoPath,
        [
          'pr',
          'list',
          '--head',
          preview.sourceBranch,
          '--base',
          baseBranch,
          '--state',
          'open',
          '--json',
          'number,url,isDraft',
          '--limit',
          '1',
        ],
        20_000,
      );
      let existingPr = listRes.exitCode === 0 ? parseGhPrJson(listRes.stdout) : undefined;
      let alreadyExisted = Boolean(existingPr);

      let prUrl: string | undefined = existingPr?.url;
      let prNumber: number | undefined = existingPr?.number;
      let effectiveDraft: boolean = existingPr ? existingPr.isDraft : isDraft;

      if (!existingPr) {
        // 3. Create new PR via gh pr create
        const createArgs = [
          'pr',
          'create',
          '--base',
          baseBranch,
          '--head',
          preview.sourceBranch,
          '--title',
          title,
          '--body',
          body,
          ...(isDraft ? ['--draft'] : []),
        ];
        const createRes = await this.runGh(workspace.repoPath, createArgs, 30_000);
        if (createRes.exitCode === 0) {
          prUrl = extractPrUrlFromOutput(createRes.stdout);
          prNumber = prUrl ? extractPrNumberFromUrl(prUrl) : undefined;
          // If gh output did not include a parseable URL, query view once
          if (!prUrl) {
            const viewRes = await this.runGh(
              workspace.repoPath,
              ['pr', 'view', preview.sourceBranch, '--json', 'number,url,isDraft'],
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
              ['pr', 'view', preview.sourceBranch, '--json', 'number,url,isDraft'],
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
