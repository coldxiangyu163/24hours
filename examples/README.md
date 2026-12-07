# Declarative Workspace Blueprints (`.24hours/workspace.json`)

24hours supports repository-level declarative workspace configuration stored at `<repo>/.24hours/workspace.json` (inspected automatically by `inspectRepoWorkspaceConfig` when adding a repository).

Copy any blueprint in this directory into your repository to bootstrap a repeatable multi-agent squad:

```bash
mkdir -p /path/to/your-repo/.24hours
cp examples/dual-review-engineering/workspace.json /path/to/your-repo/.24hours/workspace.json
```

> **Note:** Replace `adapterId` values (`claude`, `codex`, `gemini`, `opencode`, `agy`, `omp`, `pi`, `shell`) and `verifyCommands` to match the CLIs and build scripts available on your machine.

## Included Blueprints

| Blueprint | File | Topology | Best For |
| --- | --- | --- | --- |
| Dual-Review Engineering Squad | [`dual-review-engineering/workspace.json`](dual-review-engineering/workspace.json) | 4 panes: `Dev` (`claude`), `Advisor` (`claude`), `Review A` (`codex`), `Review B` (`gemini`) + `verifyCommands` + disabled `git_status` patrol | Core engineering repos wanting heterogeneous dual review, Advisor synthesis, and deterministic verification |
| Lightweight Dev + Review Squad | [`lightweight-solo-verify/workspace.json`](lightweight-solo-verify/workspace.json) | 2 panes: `Dev` (`claude`), `Review` (`codex`) + `verifyCommands` | Fast solo/small-project iteration with independent review and minimal pane overhead |
| Editorial & Docs Review Squad | [`editorial-content-review/workspace.json`](editorial-content-review/workspace.json) | 4 panes: `Writer` (`dev`), `Managing Editor` (`advisor`), `Fact Checker` (`review`), `Style Editor` (`review`) with role-specific `systemPrompt`s | Non-coding documentation, RFCs, release notes, and technical content review using multi-role checks and balances |

## Schema Reference (`RepoWorkspaceFile`)

Every blueprint conforms to `RepoWorkspaceFile` in [`packages/daemon/src/store.ts`](../packages/daemon/src/store.ts):

### Top-Level Fields

| Field | Type | Default | Trust-Gated? | Description |
| --- | --- | --- | --- | --- |
| `name` | `string` | inferred from folder | No | Display name for the workspace |
| `defaultBranch` | `string` | detected Git default branch / `"main"` | No | Target branch for worktrees and local Merge Gate |
| `worktreeEnabled` | `boolean` | `true` | No | Isolate each task in a dedicated Git worktree |
| `worktreeBaseDir` | `string` | `.24hours/worktrees` | No | Optional custom base directory for task worktrees |
| `worktreeLinkPaths` | `string[]` | `[]` | No | Relative paths to symlink/pre-warm into new worktrees |
| `worktreeSetupCommand` | `string` | none | **Yes** | Shell command executed after creating a task worktree |
| `shortTmpDirEnabled` | `boolean` | `true` | No | Use short scoped `TMPDIR` paths for managed panes |
| `blockGitPush` | `boolean` | `true` | **Yes** (when `false`) | Keep `git push` blocked inside managed panes; disabling requires explicit trust |
| `maxReviewRounds` | `number` | `2` | No | Review loop limit before Advisor escalation (`1`–`10`) |
| `reviewMode` | `"single" \| "dual_consensus" \| "advisor_synthesizes"` | `"single"` | No | Single-reviewer, dual-consensus, or Advisor-synthesized review flow |
| `mergeAuthority` | `"human" \| "advisor" \| "either"` | `"human"` | **Yes** | Who may invoke local Merge Gate (`advisor`/`either` require explicit trust) |
| `agentLanguage` | `"auto" \| "zh-CN" \| "en"` | `"auto"` | No | Language policy injected into managed agent prompts |
| `draftWaitMs` | `number` | `15000` | No | Draft Shield window (ms) protecting live human typing |
| `stallTimeoutMs` | `number` | `600000` | No | Inactivity watchdog threshold (ms) |
| `advisorWatchdogEnabled` | `boolean` | `true` (opt-out `false` always honored) | **Yes** (when `true`) | Guarded idle Advisor auto-wake patrol |
| `advisorWatchdogIntervalSeconds` | `number` | `120` | No | Watchdog polling interval (`30`–`86400` seconds) |
| `advisorWatchdogCooldownSeconds` | `number` | `600` | No | Watchdog wake cooldown (`60`–`86400` seconds) |
| `autoStartPanes` | `boolean` | `false` | **Yes** | Automatically launch panes on workspace creation |
| `verifyCommands` | `VerifyCommandConfig[]` | `[]` | **Yes** | Deterministic verification steps (`id`, `name`, `command`, optional `timeoutMs`, `optional`, `cwdScope`) |
| `panes` | `PaneConfig[]` (without `id`/`workspaceId`) | template panes | Partial (see below) | Role definitions (`name`, `role`, `adapterId`, `tab`, `permissionScope`, `autoRestart`, `persistent`, `order`, optional `model`, and trust-gated execution overrides) |
| `patrols` | `CreatePatrolRequest[]` | `[]` | **Yes** | Quiet background checks (`name`, `kind`: `"command" \| "git_status" \| "http_poll" \| "issue_poll"`, `intervalSeconds`, `enabled`, `command`/`url`, `createTaskOnTrigger`, `wakePaneOnTrigger`, `dedupWindowSeconds`, `timeoutMs`) |

### Pane Execution & Override Fields (Trust-Gated)

Inside `panes[]`, safe layout metadata (`name`, `role`, `adapterId`, `model`, `tab`, `permissionScope`, `autoRestart`, `persistent`, `order`) can be read immediately, whereas any of the following fields trip the trust gate:

- `command` — custom executable override
- `args` — custom CLI arguments
- `env` — custom pane environment variables
- `systemPrompt` — custom natural-language role instructions
- `cwd` — custom working directory override
- `autoApprove` — opt-in autonomous tool approval (always ignored for `read-only` panes)

## Security Model: `repoConfigTrusted`

Cloning an untrusted third-party repository should **never** silently execute shell commands, alter agent prompts, disable `blockGitPush`, or start background patrols.

1. **Inspection before creation:** When you select a repository in **Create Workspace**, `inspectRepoWorkspaceConfig` scans `<repo>/.24hours/workspace.json` and classifies whether any executable or privileged fields are present (`hasExecFields`).
2. **Fail-closed default (`repoConfigTrusted: false`):** Unless you explicitly check **Trust & apply repo-defined ...** during creation (or click **Trust & Apply Repo Config** later in the workspace banner), all trust-gated fields (`verifyCommands`, `patrols`, pane `command`/`args`/`env`/`systemPrompt`/`cwd`/`autoApprove`, `worktreeSetupCommand`, `blockGitPush: false`, `advisorWatchdogEnabled: true`, `mergeAuthority` escalation, and `autoStartPanes`) stay paused while safe metadata remains usable.
3. **Revocable trust & clean Git history:** Trust can be granted or revoked at any time via `POST /api/workspaces/:id/trust-config` (`{ "trust": true | false }`). In addition, `syncRepoWorkspaceConfig` never overwrites an untrusted config and never silently dirties a Git-tracked `.24hours/workspace.json`.
