# Changelog

All notable changes to **24hours** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Export a plan with its individual receipts and the observed local checkout from Delivery or `24h plans evidence`. Use the standalone checker to verify step order and distinguish recorded integrations from the current branch. Inspect the next step with `24h plans next` before a version-bound confirmation.
- Inspect the next plan step against its integrated input before confirming. Check the developer, reviewers, allowed files, conditions and protected tests. Recover a lost response by reading the original plan, even after a window reload.
- Find actionable orders and plans in **Pending items** and `24h workspaces attention`. Look up older steps by ID, verify the current candidate and return to the same search without relaunching work.
- Add multiple pass conditions and numerical before-and-after measurements in order and plan forms. Check protected test files in Git during preview and inspect the specific cause of a blocked merge.

- Create a multi-step plan from a list in Delivery. Inspect dependencies, resolve overlapping file scope and copy the validated JSON before confirming. Recover interrupted imports with a read-only lookup after reloading.

- Compare a changed target for an untouched waiting order in Delivery or with `24h orders compare`. An explicit operator confirmation preserves the original document and task, rotates the start token and leaves dispatch as a separate decision.

- Open **Delivery** for accepted candidates, local merge receipts, pending decisions, team availability, project memory and a 24-hour or seven-day audit. Choose it as the start view for one workspace.
- Create a scoped development order or import a studio document. Pin the input commit, check IDs, independent reviewers and permitted files. Inspect measured regressions, risks and human decisions across attempts.
- Filter the delivery audit to flagged events, open their original orders and page beyond 80 entries. The read-only CLI supports `24h delivery --issues --cursor <nextCursor> --json`.
- Search older orders and plans by business ID, goal, task number or reserved step ID. Review queued assignments separately from active work and requests for confirmation.
- Validate dependency plans without dispatching. Explicitly opt into advancing one step after a matching local merge, or control each step manually.
- Use the `orders`, `plans`, `resources`, `memory` and `delivery` CLI commands. Try the [disposable local example](examples/studio/README.md) without a model account.

- Keep multiple task drafts in one window. Resume unfinished batches, feedback, evidence and review text from the command palette across workspaces.
- Inspect a local merge receipt with the candidate, previous target, resulting commit, review, verification and requirement count. Copy the delivery summary for handoff.
- Search pending work across workspaces on the connected host. Return from a task or terminal to the previous search, scroll position and keyboard focus.
- Pin a task checkout across files, search, working tree changes and commit history.
- Inspect queues, withdraw one unwritten message, and check or restore an uncertain reminder from task activity. The three read-only CLI commands are `24h workspaces attention`, `24h panes queue <role-or-pane-id>` and `24h receipt <handoff-id>`.
- Review paused repository settings and inspect the current file before applying its exact revision.
- Follow pending user requirements and delivery issues from the board, terminal status bar, keyboard navigation and Morning Digest. Select a specific task when several need attention.
- Send saved feedback explicitly to an agent and review the outcome against a specific commit. Keep separate drafts while editing different requirements.
- Inspect the Advisor’s decision, rationale, evidence and corrective actions in the local Merge Gate.

### Changed

- Count only current approvals across Delivery, task details and plan exports. Include the required Advisor decision, identify pending reviewers and show whether additional requirements cover the current commit. Short summaries omit feedback and review text.
- Reject measurement inputs that would round to a different decimal value. Unrepresentable observations stay unconfirmed and cannot trigger a review or count as a pass.
- Reserve a plan and create its first task atomically. Concurrent imports and confirmations resolve to the same task even when the first request changes queue availability.
- Reject a temporary merge index changed during checkout and require integrated work order files to match the reviewed tree. The studio checkers accept `--repo` for independent checks against local Git objects, including candidate scope, test files, merge parents and current checkout state.
- Pause a plan while a new step is preparing its checkout or baseline. Resume without replaying a previous start. Clients can bind pause, resume and advancement to the observed `controlVersion` with `--plan-version`.
- Hold new tasks and wake-ups after three different consecutive local probe errors. Keep each observation and release the hold on a successful check. An identical open finding does not wake a pane again when the deduplication window expires.
- Restrict digest reads to relevant task snapshots and indexed events. Preserve legacy, out-of-order review evidence.

- Show where repository paths and terminals resolve. Offer a native directory picker only for a local filesystem. Use the connected host’s path format in manual and AI-assisted setup.
- Choose whether to notify a developer about requested changes. Queue an opted-in notification while the terminal is stopped or busy. Require a choice for unassigned tasks with several developers.
- Stream Brotli or gzip for supported static Web UI bundles. Keep more of the task editor visible in short landscape windows.
- Choose a specific developer or advisor during creation and batch retries. Feedback follows the assigned developer. Shell-only teams can save work and copy instructions manually.
- Combine multiple status prompts on narrow screens and keep the terminal readable in landscape. The hosted sign-in page supports both languages and verifies login and logout outcomes.
- Start with a task from the empty board. Show stopped or busy recipients before dispatch and retain saved cards after a failed batch handoff.
- Keep commit messages and PR text when visiting another task detail tab. Refresh the preview and require a new confirmation on return.
- Prioritize changed files on small screens, collapse repeated details and explain changed commits before retrying a merge.
- Preserve repository paths between setup flows and report client limitations before launching a team.
- Load the terminal when a workspace mounts, keeping setup and connection recovery independent of xterm.

### Fixed

- Clear superseded merge prompts and acknowledged alert notices, including across windows. Ready-to-merge notices use the selected language, identify the project and open the matching task.

- Preserve fonts, icons, styles and package resolution when the source checkout path contains a URL fragment delimiter. Web, Electron and Vitest use the same temporary path handling.

- Link workspace commands during a clean dependency install. The source launchers use their own build and report a missing build before the CLI or daemon runs.

- Prevent the offline studio example from reporting verified acceptance when evidence is absent or contradictory. Return evidence gaps for inspection.

- Read real patrol dry-run responses from the preview envelope. A preview still executes the configured probe.
- Preserve versions and decimal numbers while stripping common Chinese list markers and nested Markdown checkboxes in batch task creation.

- Recover lost task, feedback, review and local merge replies without replaying approvals. Preserve a deliberate Save to Inbox choice through retries.
- Detect conflicting edits to feedback evidence and reviewer verdicts while allowing different reviewers to work in parallel. Preserve the focused field when a resolution changes remotely.
- Prevent a late attachment selection from reaching a new draft and a delayed verification from reopening a completed merge preview.
- Update visible delivery notices in place when a newer receipt arrives. Keep saved review decisions visible even if the notification fails.
- Keep unresolved handoffs visible across history pagination. Reconcile delayed responses with newer delivery versions, including the last input chunk and submit key.
- Stop workspace creation after a failed inspection. Recheck a changed configuration before allowing a new trust decision.
- Let the user dismiss pending dialogs and retry a failed view download without reloading the workbench.
- Start the idle timer when a queued handoff reaches a running pane. Reject stale queued messages after the recipient changes role or client.
- Keep navigation focus inside a dialog while a terminal loads. Selecting a terminal tab dismisses an overlapping companion panel and preserves a docked panel.

## [0.1.1] - 2026-12-10

### Added

- **In-App Software Updates & Safe Restart Guard (Desktop Phase 1)**:
  - Added controllable update policy (`notify` / `off`, plus ignored version persistence) and manual update checks in Desktop Settings & About, honoring zero-telemetry defaults and skipping auto-checks in source/dev runs.
  - Integrated `electron-updater` for Linux `AppImage` (preserving launcher symlink & autostart entry across versioned filenames) and Windows `NSIS` builds, with `latest*.yml` and `.blockmap` metadata emitted by the Release workflow.
  - Graceful read-only fallback for unsigned macOS builds, Linux `.deb`, Windows portable `.zip`, and source checkouts (direct release links, platform upgrade commands, and macOS Gatekeeper unlock guidance).
  - Active-pane safety guard prevents silent restarts while any managed pane is `working`.
- **`24h update` CLI Command (CLI Phase 1)**:
  - Added standalone `24h update` (no running daemon required) with `--check`, `--version`, `--format`, `--install-dir`, `--dry-run`, `--no-verify`, and `--json` support, SHA-256 verification against `SHA256SUMS.txt`, atomic Linux AppImage symlink updates, and source-checkout protection; synced with `skills/24hours/SKILL.md`.
- **Safe Markdown & HTML Workspace File Preview**:
  - Added rendered preview mode for Markdown and HTML files in the workspace **Files** viewer with DOMPurify/SVG sanitization, sandboxed HTML preview, and cross-document Markdown section navigation.

### Fixed

- **CLI Model Discovery & Refresh**: Restored comprehensive model discovery across `pi`, `codex`, `claude`, and `gemini` (including cross-platform `PATH` resolution), eliminated forced-refresh races with bounded 20 s fallback caching, and surfaced bilingual refresh error diagnostics in the UI.
- **Prompt Detector (`agy` Command Approval)**: Fixed `promptDetector` missing `agy` command approval prompts (`Run this command?`), preventing false `idle` states and ensuring timely `waiting_input` alerts.
- **`scripts/24hours.sh` systemd & Relative Daemon Compatibility**: Added Linux `systemctl --user` detection with bounded `/api/health` readiness waits before launching Electron, plus exact `cwd`-matched relative daemon process discovery.

## [0.1.0] - 2026-12-08

Initial open-source release of **24hours** — a local-first autonomous multi-agent engineering governance workbench.

### Added

- **Multi-CLI Persistent Squad Workbench**:
  - Daemon-owned `node-pty` sessions with `@xterm/headless` snapshot replay across splits, tabs, and restarts.
  - 8 built-in CLI adapters (`claude`, `codex`, `gemini`, `opencode`, `agy`, `omp`, `pi`, `shell`) and 4 squad templates (`squad-3pane`, `squad-4pane-dual-review`, `squad-2pane`, `squad-solo`), with automatic heterogeneous CLI pairing during workspace creation.
  - 11 built-in coordinated workspace + terminal themes (9 dark, 2 light), independent UI/terminal font sizing, and symmetric `en` / `zh-CN` localization.
  - Side-by-side companion drawer for **Changes**, cross-platform verified **Files**, and **Merge Gate**.
  - Running-pane startup-config drift tracking (`PaneRuntimeState.needsRestart`) with restrained **"Restart to apply"** badges in pane headers and squad settings plus one-click session-preserving hot restart (never auto-killing `working` panes).
- **Autonomous Governance Loop & Local Merge Gate**:
  - 5-state Kanban workflow (`inbox` → `active` → `review` → `ready` → `done`) with isolated Git worktrees, deterministic `verifyCommands`, bounded review rounds, and `single` / `dual_consensus` / `advisor_synthesizes` review modes.
  - Live workflow reconciliation (`reconcileWorkspaceWorkflow`) and idempotent `[Squad Updated]` topology sync when workspace policies (`reviewMode`, `mergeAuthority`, `maxReviewRounds`) or squad panes change, alongside tightened `review_escalated` vs. `AdvisorWatchdog` Guard 6 boundaries.
  - SHA-bound local **Merge Gate** (`merge`, `squash`, `ff-only`) with concise single-line technical merge commit generation, non-blocking title hints, inline editing, and 1-click reset.
  - Hard `git push` isolation inside managed panes plus explicit human-only GitHub PR export (`24h tasks pr --confirm-push` and desktop Merge Gate UI).
  - **Draft Shield** (default 15 s human typing guard) and guarded **Advisor Watchdog** for unattended squads.
- **Declarative Blueprints & Automation**:
  - `<repo>/.24hours/workspace.json` declarative blueprints with fail-closed `repoConfigTrusted` auditing and 3 starter examples in [`examples/`](examples/README.md).
  - 0-token hash-deduplicated background patrols with 6 presets (including GitHub Issue label polling and CI failure watch), outbound webhook alerts (`generic`, `slack`, `discord`, `feishu`, `telegram`), and `24h digest` Morning Digest summaries.
  - Compact CLI listing (`24h tasks list --limit <n> --compact`) and canonical Agent Skill (`skills/24hours/SKILL.md`).
- **Remote & Cross-Platform Distribution**:
  - Built-in SSH remote machine management (`~/.ssh/config` host import & managed port forwarding) and opt-in hardened remote/mobile Web UI (`TWENTYFOUR_ENABLE_WEB_UI=1`).
  - Cross-platform CI and release pipeline for Linux (`AppImage`, `deb`), macOS (`dmg`, `zip`), and Windows (`exe`, `zip`) with `SHA256SUMS.txt` and `scripts/install.sh` / `scripts/install.ps1`.
