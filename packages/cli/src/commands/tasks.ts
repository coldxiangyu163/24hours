import {
  API_ROUTES,
  HOOK_ENV_VARS,
  KANBAN_COLUMNS,
  MERGE_STRATEGIES,
  PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE,
  TASK_PRIORITIES,
  isGitSha,
  isMergeStrategy,
  isTaskPriority,
  isTaskStatus,
  isValidGitBranchRefName,
  isValidGitRemoteName,
  normalizeCustomMergeCommitMessage,
  type AddUserFeedbackResponse,
  type CreateTaskRequest,
  type ExportPrResponse,
  type ExportTaskPrRequest,
  type ListTasksResponse,
  type MergeTaskRequest,
  type PaneRuntimeState,
  type PrPreviewResponse,
  type RecordDecisionRequest,
  type RecordDecisionResponse,
  type RecordReviewRequest,
  type RecordReviewResponse,
  type ResolveUserFeedbackResponse,
  type TaskDetailResponse,
  type TaskDiffResponse,
  type TaskResponse,
  type UpdateTaskRequest,
  type VerifyTaskResponse,
} from '@24hours/shared';
import {
  CliUsageError,
  getBoolOption,
  getPositiveIntOption,
  getStringListOption,
  getStringOption,
} from '../args.js';
import {
  resolveHookToken,
  resolvePaneId,
  resolvePaneTarget,
  type DaemonClient,
} from '../client.js';
import {
  formatDecisionResult,
  formatFeedbackResolveResult,
  formatFeedbackResult,
  formatMergePreview,
  formatMergeResult,
  formatPrExportResult,
  formatPrPreview,
  formatReviewResult,
  formatTaskDetail,
  formatTaskDiff,
  formatTaskRef,
  formatTasksList,
  formatVerifyResult,
  toCompactTask,
} from '../format.js';
import { resolveCliAttachments, type CliCommandContext } from './context.js';

async function resolveAssignedPaneId(
  client: DaemonClient,
  workspaceId: string,
  selector: string | undefined,
): Promise<string | undefined> {
  if (selector === undefined) return undefined;
  if (!selector.trim()) {
    throw new CliUsageError('Option --assign requires a non-empty pane selector.');
  }
  const panes = await client.listPanes(workspaceId);
  return resolvePaneTarget(panes, selector).paneId;
}

// --- 24h tasks [...] (alias: task) ---
export async function handleTasksCommand(ctx: CliCommandContext): Promise<number> {
  const { client, globals, options, rest, env, cwd, printOutput } = ctx;
  const sub = rest[0] ?? 'list';

  if (sub === 'delete') {
    const taskRef = rest[1];
    if (!taskRef || rest.length !== 2) {
      throw new CliUsageError(
        'Usage: 24h tasks delete <id|#N> --yes [--workspace <id|name>] [--json]',
      );
    }
    if (!getBoolOption(options, 'yes')) {
      throw new CliUsageError('Pass --yes to confirm permanent deletion of the task record.');
    }

    const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
    const data = await client.deleteTask(workspaceId, taskRef);
    printOutput(
      globals.json,
      data,
      data.deleted ? `Deleted task ${taskRef}.` : `Task deletion failed for ${taskRef}.`,
    );
    return data.deleted ? 0 : 1;
  }

  if (sub === 'pr' || sub === 'export-pr') {
    // HARD GUARDRAIL: Never permit PR export (`git push`) from ANY 24hours-managed pane
    // (including Dev, Review, and Advisor). Must fail locally BEFORE resolveWorkspaceId
    // or any HTTP call (even when TWENTYFOUR_WORKSPACE_ID is unset or -w uses a name).
    const inManagedPane =
      Boolean(env[HOOK_ENV_VARS.PANE_ID]?.trim()) ||
      Boolean(env[HOOK_ENV_VARS.HOOK_TOKEN]?.trim()) ||
      env[HOOK_ENV_VARS.BLOCK_PUSH]?.trim() === '1' ||
      env[HOOK_ENV_VARS.BLOCK_GIT_PUSH]?.trim() === '1';
    if (inManagedPane) {
      throw new CliUsageError(
        `[${PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE}] "24h tasks pr" is strictly forbidden inside 24hours-managed panes (including Dev, Review, and Advisor). Run it manually from an external human terminal or use the desktop UI.`,
      );
    }

    const taskRef = rest[1];
    if (!taskRef) {
      throw new CliUsageError(
        'Usage: 24h tasks pr <id|#N> [--remote origin] [--base main] [--draft] [--title <t>] [--body <b>] [--sha <sha>] --confirm-push',
      );
    }

    const confirmed = getBoolOption(options, 'confirm-push') || getBoolOption(options, 'yes');
    if (!confirmed) {
      throw new CliUsageError(
        'Refusing to push branch and export GitHub PR without explicit --confirm-push (or --yes).',
      );
    }

    const remote = getStringOption(options, 'remote')?.trim();
    const baseBranch = getStringOption(options, 'base')?.trim();
    const title = getStringOption(options, 'title')?.trim();
    const bodyText = getStringOption(options, 'body');
    const draft = getBoolOption(options, 'draft');
    let expectedHeadSha = getStringOption(options, 'sha')?.trim();

    if (remote !== undefined && !isValidGitRemoteName(remote)) {
      throw new CliUsageError(`Invalid --remote "${remote}".`);
    }
    if (baseBranch !== undefined && !isValidGitBranchRefName(baseBranch)) {
      throw new CliUsageError(`Invalid --base "${baseBranch}".`);
    }
    if (expectedHeadSha !== undefined && !isGitSha(expectedHeadSha)) {
      throw new CliUsageError(
        `Invalid --sha "${expectedHeadSha}". Expected a 7-40 character hex Git SHA.`,
      );
    }

    const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);

    if (expectedHeadSha === undefined) {
      const qs = new URLSearchParams();
      if (remote) qs.set('remote', remote);
      if (baseBranch) qs.set('base', baseBranch);
      const query = qs.size > 0 ? `?${qs.toString()}` : '';
      const previewRes = await client.request<PrPreviewResponse>(
        'GET',
        `${API_ROUTES.taskPrPreview(workspaceId, taskRef)}${query}`,
      );
      expectedHeadSha = previewRes.preview.headSha;
    }

    const payload: ExportTaskPrRequest = {
      expectedHeadSha,
      ...(remote ? { remote } : {}),
      ...(baseBranch ? { baseBranch } : {}),
      ...(title ? { title } : {}),
      ...(bodyText !== undefined ? { body: bodyText } : {}),
      ...(draft ? { draft: true } : {}),
      confirmHumanApproval: true,
    };

    const data = await client.request<ExportPrResponse>(
      'POST',
      API_ROUTES.taskExportPr(workspaceId, taskRef),
      payload,
    );
    printOutput(globals.json, data, formatPrExportResult(data.result));
    return data.result.ok ? 0 : 1;
  }

  if (sub === 'list') {
    const includeArchived = getBoolOption(options, 'all') || getBoolOption(options, 'archived');
    const compact = getBoolOption(options, 'compact');
    const limit = getPositiveIntOption(options, 'limit');
    const statusFilter = getStringOption(options, 'status');
    if (statusFilter !== undefined && !isTaskStatus(statusFilter)) {
      throw new CliUsageError(
        `Invalid --status "${statusFilter}". Valid Kanban columns: ${KANBAN_COLUMNS.join(', ')}`,
      );
    }
    const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
    const query = new URLSearchParams();
    if (includeArchived) query.set('includeArchived', 'true');
    if (statusFilter) query.set('status', statusFilter);
    if (limit !== undefined) query.set('limit', String(limit));
    if (compact) query.set('compact', 'true');
    const qs = query.toString();
    const data = await client.request<ListTasksResponse>(
      'GET',
      `${API_ROUTES.tasks(workspaceId)}${qs ? `?${qs}` : ''}`,
    );
    const filtered = data.tasks.filter((t) => {
      if (!includeArchived && t.archived) return false;
      if (statusFilter && t.status !== statusFilter) return false;
      return true;
    });
    const total = data.total ?? filtered.length;
    const selected = limit !== undefined ? filtered.slice(0, limit) : filtered;
    const truncated = limit !== undefined ? selected.length < total : false;
    const jsonTasks = compact ? selected.map(toCompactTask) : selected;
    const jsonPayload =
      limit !== undefined
        ? { tasks: jsonTasks, total, truncated }
        : { tasks: jsonTasks };
    printOutput(
      globals.json,
      jsonPayload,
      globals.json ? '' : formatTasksList(selected, limit !== undefined ? { total, truncated } : undefined),
    );
    return 0;
  }

  const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);

  if (sub === 'show') {
    const taskId = rest[1];
    if (!taskId) {
      throw new CliUsageError('Usage: 24h tasks show <id|#N>');
    }
    const data = await client.request<TaskDetailResponse | TaskResponse>(
      'GET',
      API_ROUTES.task(workspaceId, taskId),
    );
    const events = 'events' in data ? data.events : [];
    const handoffs = 'handoffs' in data ? data.handoffs : [];
    printOutput(globals.json, data, formatTaskDetail(data.task, events, handoffs));
    return 0;
  }

  if (sub === 'create') {
    const title = rest.slice(1).join(' ').trim();
    if (!title) {
      throw new CliUsageError(
        'Usage: 24h tasks create <title> [--desc <text>] [--priority <low|medium|high|urgent>] [--status <col>] [--conclusion <text>] [--assign <pane>]',
      );
    }
    const statusRaw = getStringOption(options, 'status');
    if (statusRaw !== undefined && !isTaskStatus(statusRaw)) {
      throw new CliUsageError(
        `Invalid --status "${statusRaw}". Valid Kanban columns: ${KANBAN_COLUMNS.join(', ')}`,
      );
    }
    const priorityRaw = getStringOption(options, 'priority');
    if (priorityRaw !== undefined && !isTaskPriority(priorityRaw)) {
      throw new CliUsageError(
        `Invalid --priority "${priorityRaw}". Valid priorities: ${TASK_PRIORITIES.join(', ')}`,
      );
    }
    const conclusionRaw = getStringOption(options, 'conclusion')?.trim();
    const attachments = resolveCliAttachments(getStringListOption(options, 'attach'), cwd);
    const assignedPaneId = await resolveAssignedPaneId(
      client,
      workspaceId,
      getStringOption(options, 'assign'),
    );
    const body: CreateTaskRequest = {
      title,
      description:
        getStringOption(options, 'desc') ?? getStringOption(options, 'description') ?? '',
      ...(conclusionRaw ? { conclusion: conclusionRaw } : {}),
      status: statusRaw,
      priority: priorityRaw,
      source: 'cli',
      labels: getStringListOption(options, 'label'),
      ...(attachments ? { attachments } : {}),
      ...(assignedPaneId ? { assignedPaneId } : {}),
      branchName: getStringOption(options, 'branch'),
      maxReviewRounds: getPositiveIntOption(options, 'max-review-rounds'),
      ...(getBoolOption(options, 'require-review') ? { requireReview: true } : {}),
      ...(getBoolOption(options, 'require-verification') ? { requireVerification: true } : {}),
    };
    const data = await client.request<TaskResponse>('POST', API_ROUTES.tasks(workspaceId), body);
    printOutput(
      globals.json,
      data,
      `Created task ${formatTaskRef(data.task)} [${data.task.status}] ${data.task.title}`,
    );
    return 0;
  }

  if (sub === 'update') {
    const taskRef = rest[1];
    if (!taskRef) {
      throw new CliUsageError(
        'Usage: 24h tasks update <id|#N> [--title <text>] [--desc <text>] [--priority <low|medium|high|urgent>] [--status <col>] [--conclusion <text>] [--assign <pane>]',
      );
    }

    const titleRaw = getStringOption(options, 'title');
    if (titleRaw !== undefined && titleRaw.trim().length === 0) {
      throw new CliUsageError('Option --title must be a non-empty string.');
    }

    const descRaw = getStringOption(options, 'desc') ?? getStringOption(options, 'description');

    const statusRaw = getStringOption(options, 'status');
    if (statusRaw !== undefined && !isTaskStatus(statusRaw)) {
      throw new CliUsageError(
        `Invalid --status "${statusRaw}". Valid Kanban columns: ${KANBAN_COLUMNS.join(', ')}`,
      );
    }

    const priorityRaw = getStringOption(options, 'priority');
    if (priorityRaw !== undefined && !isTaskPriority(priorityRaw)) {
      throw new CliUsageError(
        `Invalid --priority "${priorityRaw}". Valid priorities: ${TASK_PRIORITIES.join(', ')}`,
      );
    }

    const conclusionRaw = getStringOption(options, 'conclusion');
    const labels = getStringListOption(options, 'label');
    const attachments = resolveCliAttachments(getStringListOption(options, 'attach'), cwd);
    const assignedPaneId = await resolveAssignedPaneId(
      client,
      workspaceId,
      getStringOption(options, 'assign'),
    );

    const body: UpdateTaskRequest = {};
    if (titleRaw !== undefined) body.title = titleRaw.trim();
    if (descRaw !== undefined) body.description = descRaw;
    if (priorityRaw !== undefined) body.priority = priorityRaw;
    if (statusRaw !== undefined) body.status = statusRaw;
    if (conclusionRaw !== undefined) {
      body.conclusion = conclusionRaw.trim().length > 0 ? conclusionRaw.trim() : null;
    }
    if (labels !== undefined) body.labels = labels;
    if (attachments !== undefined) body.attachments = attachments;
    if (assignedPaneId !== undefined) body.assignedPaneId = assignedPaneId;
    if (getBoolOption(options, 'require-review')) body.requireReview = true;
    if (getBoolOption(options, 'require-verification')) body.requireVerification = true;

    if (Object.keys(body).length === 0) {
      throw new CliUsageError(
        'Specify at least one field to update: --title, --desc, --priority, --status, --conclusion, --label, --attach, or --assign.',
      );
    }

    const data = await client.request<TaskResponse>(
      'PATCH',
      API_ROUTES.task(workspaceId, taskRef),
      body,
    );
    printOutput(
      globals.json,
      data,
      `Updated task ${formatTaskRef(data.task)} [${data.task.status}] ${data.task.title}${data.task.conclusion ? ` — ${data.task.conclusion}` : ''}`,
    );
    return 0;
  }

  if (sub === 'archive') {
    const taskRef = rest[1];
    if (!taskRef) {
      throw new CliUsageError('Usage: 24h tasks archive <id|#N> [--unarchive]');
    }
    const archived = !getBoolOption(options, 'unarchive');
    const body: UpdateTaskRequest = { archived };
    const data = await client.request<TaskResponse>(
      'PATCH',
      API_ROUTES.task(workspaceId, taskRef),
      body,
    );
    printOutput(
      globals.json,
      data,
      `${archived ? 'Archived' : 'Unarchived'} task ${formatTaskRef(data.task)} (${data.task.title})`,
    );
    return 0;
  }

  if (sub === 'conclude') {
    const taskRef = rest[1];
    const summary = rest.slice(2).join(' ').trim();
    if (!taskRef || !summary) {
      throw new CliUsageError('Usage: 24h tasks conclude <id|#N> <summary...>');
    }
    const body: UpdateTaskRequest = { conclusion: summary };
    const data = await client.request<TaskResponse>(
      'PATCH',
      API_ROUTES.task(workspaceId, taskRef),
      body,
    );
    printOutput(
      globals.json,
      data,
      `Concluded task ${formatTaskRef(data.task)}: ${data.task.conclusion ?? summary}`,
    );
    return 0;
  }

  if (sub === 'move') {
    const taskId = rest[1];
    const nextStatus = rest[2];
    if (!taskId || !nextStatus) {
      throw new CliUsageError(
        `Usage: 24h tasks move <id|#N> <${KANBAN_COLUMNS.join('|')}>`,
      );
    }
    if (!isTaskStatus(nextStatus)) {
      throw new CliUsageError(
        `Invalid status "${nextStatus}". Valid Kanban columns: ${KANBAN_COLUMNS.join(', ')}`,
      );
    }
    const body: UpdateTaskRequest = { status: nextStatus };
    const data = await client.request<TaskResponse>(
      'PATCH',
      API_ROUTES.task(workspaceId, taskId),
      body,
    );
    printOutput(
      globals.json,
      data,
      `Moved task ${formatTaskRef(data.task)} -> ${data.task.status} (${data.task.title})`,
    );
    return 0;
  }

  if (sub === 'diff') {
    const taskRef = rest[1];
    if (!taskRef) {
      throw new CliUsageError(
        'Usage: 24h tasks diff <id|#N> [--file <path>] [--max-lines <n>]',
      );
    }
    const fileFilter = getStringOption(options, 'file')?.trim();
    const maxLines = getPositiveIntOption(options, 'max-lines');
    const query = new URLSearchParams();
    if (fileFilter) query.set('file', fileFilter);
    if (maxLines !== undefined) query.set('maxLines', String(maxLines));
    const qs = query.toString();
    const data = await client.request<TaskDiffResponse>(
      'GET',
      `${API_ROUTES.taskDiff(workspaceId, taskRef)}${qs ? `?${qs}` : ''}`,
    );
    printOutput(globals.json, data, formatTaskDiff(data));
    return 0;
  }

  if (sub === 'verify') {
    const taskId = rest[1];
    if (!taskId) {
      throw new CliUsageError('Usage: 24h tasks verify <id|#N>');
    }
    const data = await client.request<VerifyTaskResponse>(
      'POST',
      API_ROUTES.taskVerify(workspaceId, taskId),
      {},
    );
    printOutput(globals.json, data, formatVerifyResult(data.result, data.task));
    return data.result.passed ? 0 : 1;
  }

  if (sub === 'decide' || sub === 'decision') {
    const taskRef = rest[1];
    if (!taskRef) {
      throw new CliUsageError(
        'Usage: 24h tasks decide <id|#N> --scope direct|single|dual --verification required|not_required --rationale <text> [--sha <sha>] [--adjudication <text>] [--reuse <evidence>]...',
      );
    }
    const scope = getStringOption(options, 'scope')?.trim();
    if (scope !== 'direct' && scope !== 'single' && scope !== 'dual') {
      throw new CliUsageError('Option --scope must be one of: direct, single, dual.');
    }
    const verification = getStringOption(options, 'verification')?.trim();
    if (verification !== 'required' && verification !== 'not_required') {
      throw new CliUsageError('Option --verification must be one of: required, not_required.');
    }
    const rationale = getStringOption(options, 'rationale')?.trim();
    if (!rationale) {
      throw new CliUsageError('Option --rationale is required and must be non-empty.');
    }
    const headSha = getStringOption(options, 'sha')?.trim() || undefined;
    if (headSha !== undefined && !isGitSha(headSha)) {
      throw new CliUsageError(`Invalid --sha "${headSha}". Expected a 7-40 character hex Git SHA.`);
    }
    const adjudication = getStringOption(options, 'adjudication');
    const reusedEvidence = getStringListOption(options, 'reuse');
    const callerPaneId = getStringOption(options, 'caller')?.trim() || resolvePaneId(env);
    const body: RecordDecisionRequest = {
      scope,
      verification,
      rationale,
      ...(headSha ? { headSha } : {}),
      ...(adjudication !== undefined ? { adjudication } : {}),
      ...(reusedEvidence && reusedEvidence.length > 0 ? { reusedEvidence } : {}),
      ...(callerPaneId ? { callerPaneId } : {}),
    };
    const data = await client.request<RecordDecisionResponse>(
      'POST',
      API_ROUTES.taskDecision(workspaceId, taskRef),
      body,
    );
    printOutput(globals.json, data, formatDecisionResult(data));
    return 0;
  }

  if (sub === 'feedback' || sub === 'feedback-resolve') {
    const isResolveSubcommand = sub === 'feedback-resolve' || rest[1] === 'resolve';
    const taskRef = isResolveSubcommand
      ? sub === 'feedback-resolve' ? rest[1] : rest[2]
      : rest[1];
    if (!taskRef) {
      throw new CliUsageError(
        'Usage: 24h tasks feedback <id|#N> <requirement|suggestion> <text...> [--kind requirement|suggestion] [--text <text>] | 24h tasks feedback resolve <id|#N> <feedbackId> --conclusion <text> --evidence <text> [--sha <sha>]',
      );
    }
    if (isResolveSubcommand) {
      const feedbackId = sub === 'feedback-resolve' ? rest[2] : rest[3];
      if (!feedbackId) {
        throw new CliUsageError(
          'Usage: 24h tasks feedback resolve <id|#N> <feedbackId> --conclusion <text> --evidence <text> [--sha <sha>]',
        );
      }
      const conclusion = getStringOption(options, 'conclusion')?.trim();
      const evidence = getStringOption(options, 'evidence')?.trim();
      if (!conclusion || !evidence) {
        throw new CliUsageError('Options --conclusion and --evidence are required.');
      }
      const headSha = getStringOption(options, 'sha')?.trim() || undefined;
      if (headSha !== undefined && !isGitSha(headSha)) {
        throw new CliUsageError(`Invalid --sha "${headSha}". Expected a 7-40 character hex Git SHA.`);
      }
      const callerPaneId = resolvePaneId(env)?.trim() || undefined;
      const data = await client.request<ResolveUserFeedbackResponse>(
        'POST',
        API_ROUTES.taskFeedbackResolve(workspaceId, taskRef, feedbackId),
        {
          conclusion,
          evidence,
          ...(headSha ? { headSha } : {}),
          ...(callerPaneId ? { callerPaneId } : {}),
        },
      );
      printOutput(globals.json, data, formatFeedbackResolveResult(data));
      return 0;
    }

    const kindOption = getStringOption(options, 'kind')?.trim();
    const positionalKind = rest[2] === 'requirement' || rest[2] === 'suggestion' ? rest[2] : undefined;
    if (kindOption && positionalKind && kindOption !== positionalKind) {
      throw new CliUsageError('Conflicting feedback kind arguments.');
    }
    const kind = positionalKind ?? kindOption;
    if (kind !== 'requirement' && kind !== 'suggestion') {
      throw new CliUsageError('Feedback kind must be "requirement" or "suggestion".');
    }
    const positionalText = (positionalKind ? rest.slice(3) : rest.slice(2)).join(' ').trim();
    const text = (getStringOption(options, 'text') ?? positionalText).trim();
    if (!text) {
      throw new CliUsageError('Feedback text is required (preserve the user wording).');
    }
    const data = await client.request<AddUserFeedbackResponse>(
      'POST',
      API_ROUTES.taskFeedback(workspaceId, taskRef),
      { text, kind },
    );
    printOutput(globals.json, data, formatFeedbackResult(data));
    return 0;
  }

  if (sub === 'review') {
    const taskId = rest[1];
    const decision = rest[2];
    const summary = rest.slice(3).join(' ').trim();
    if (!taskId || !decision || !summary) {
      throw new CliUsageError(
        'Usage: 24h tasks review <id|#N> <approved|changes_requested|escalated> <summary...>',
      );
    }
    if (
      decision !== 'approved' &&
      decision !== 'changes_requested' &&
      decision !== 'escalated'
    ) {
      throw new CliUsageError(
        `Invalid review decision "${decision}". Must be one of: approved, changes_requested, escalated.`,
      );
    }

    const reviewerArg = getStringOption(options, 'reviewer');
    const notifyArg = getStringOption(options, 'notify');
    let reviewerPaneId = env[HOOK_ENV_VARS.PANE_ID]?.trim();
    let notifyPaneId: string | undefined;

    if (reviewerArg || notifyArg || !reviewerPaneId) {
      const panes = await client.listPanes(workspaceId).catch(() => [] as PaneRuntimeState[]);
      if (reviewerArg) {
        reviewerPaneId =
          panes.length > 0 ? resolvePaneTarget(panes, reviewerArg).paneId : reviewerArg;
      } else if (!reviewerPaneId) {
        reviewerPaneId = panes.find((p) => p.role === 'review')?.paneId ?? 'cli';
      }
      if (notifyArg) {
        notifyPaneId =
          panes.length > 0 ? resolvePaneTarget(panes, notifyArg).paneId : notifyArg;
      }
    }

    const body: RecordReviewRequest = {
      reviewerPaneId: reviewerPaneId || 'cli',
      decision,
      summary,
      headSha: getStringOption(options, 'sha'),
      notifyPaneId,
    };
    const data = await client.request<RecordReviewResponse>(
      'POST',
      API_ROUTES.taskReview(workspaceId, taskId),
      body,
    );
    printOutput(
      globals.json,
      data,
      formatReviewResult(data.verdict, data.task, data.escalated, data.handoff),
    );
    return 0;
  }

  if (sub === 'merge-preview') {
    const taskRef = rest[1];
    if (!taskRef) {
      throw new CliUsageError('Usage: 24h tasks merge-preview <id|#N>');
    }
    const data = await client.mergePreviewTask(workspaceId, taskRef);
    printOutput(globals.json, data, formatMergePreview(data.preview));
    return 0;
  }

  if (sub === 'merge') {
    const taskRef = rest[1];
    const sha = getStringOption(options, 'sha')?.trim();
    if (!taskRef || !sha) {
      throw new CliUsageError(
        'Usage: 24h tasks merge <id|#N> --sha <sha> [--strategy merge|squash|ff-only] [--cleanup] [--message <msg>]',
      );
    }
    if (!isGitSha(sha)) {
      throw new CliUsageError(
        `Invalid --sha "${sha}". Expected a 7-40 character hex Git SHA.`,
      );
    }

    const strategyRaw = getStringOption(options, 'strategy');
    if (strategyRaw !== undefined && !isMergeStrategy(strategyRaw)) {
      throw new CliUsageError(
        `Invalid --strategy "${strategyRaw}". Valid strategies: ${MERGE_STRATEGIES.join(', ')}`,
      );
    }

    const cleanupWorktree = getBoolOption(options, 'cleanup');
    const allowUnverified = getBoolOption(options, 'allow-unverified') ? true : undefined;
    const rawCommitMessage = getStringOption(options, 'message');
    let commitMessage: string | undefined;
    if (rawCommitMessage !== undefined) {
      const checked = normalizeCustomMergeCommitMessage(rawCommitMessage);
      if (!checked.ok) {
        throw new CliUsageError(`Invalid --message: ${checked.error}.`);
      }
      commitMessage = checked.message;
    }
    const callerPaneId = resolvePaneId(env);
    const hasPaneEnv = Boolean(callerPaneId || resolveHookToken(env));

    const { preview } = await client.mergePreviewTask(workspaceId, taskRef);
    const body: MergeTaskRequest = {
      expectedHeadSha: sha,
      expectedTargetBranch: preview.targetBranch,
      expectedTargetSha: preview.targetSha,
      ...(strategyRaw !== undefined ? { strategy: strategyRaw } : {}),
      cleanupWorktree,
      ...(commitMessage !== undefined ? { commitMessage } : {}),
      ...(allowUnverified !== undefined ? { allowUnverified } : {}),
      ...(!hasPaneEnv
        ? { confirmHumanApproval: true }
        : callerPaneId
          ? { callerPaneId }
          : {}),
    };

    const data = await client.mergeTask(workspaceId, taskRef, body);
    printOutput(globals.json, data, formatMergeResult(data.result, data.task));
    return data.result.ok ? 0 : 1;
  }

  if (sub === 'pr-preview') {
    const taskRef = rest[1];
    if (!taskRef) {
      throw new CliUsageError(
        'Usage: 24h tasks pr-preview <id|#N> [--remote <name>] [--base <branch>]',
      );
    }
    const remote = getStringOption(options, 'remote')?.trim();
    const base = getStringOption(options, 'base')?.trim();
    if (remote !== undefined && !isValidGitRemoteName(remote)) {
      throw new CliUsageError(`Invalid --remote "${remote}".`);
    }
    if (base !== undefined && !isValidGitBranchRefName(base)) {
      throw new CliUsageError(`Invalid --base "${base}".`);
    }
    const qs = new URLSearchParams();
    if (remote) qs.set('remote', remote);
    if (base) qs.set('base', base);
    const query = qs.size > 0 ? `?${qs.toString()}` : '';
    const data = await client.request<PrPreviewResponse>(
      'GET',
      `${API_ROUTES.taskPrPreview(workspaceId, taskRef)}${query}`,
    );
    printOutput(globals.json, data, formatPrPreview(data.preview));
    return 0;
  }

  throw new CliUsageError(
    `Unknown tasks subcommand "${sub}". Use: list | show | create | update | move | archive | delete | conclude | diff | verify | review | decide | merge-preview | merge | pr-preview | pr`,
  );
}
