# Changelog

All notable changes to **24hours** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
