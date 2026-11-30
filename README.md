# 24hours

Cross-platform, light-code, pane-native autonomous multi-agent desktop workbench.

## Philosophy

- **5-State Kanban Only**: `inbox` -> `active` -> `review` -> `ready` -> `done` (plus `archived` boolean filter). No rigid 13-state FSM or mandatory plan ceremony.
- **Persistent Interactive PTY Panes**: Real long-lived terminals (`dev`, `review`, `advisor`, or custom roles) powered by `node-pty` and `@xterm/xterm`. Never silently wipes agent context between tasks.
- **Native Pane-to-Pane Handoffs**: Bounded review loop (`maxReviewRounds = 2` by default) with automatic escalation to the `advisor` pane, protected by a human-typing shield (`draftWaitMs = 15000`). In `advisor_synthesizes` mode, the Advisor receives a summary when every Review pane approves the same SHA in the same round. Change requests and escalations can reach the Advisor immediately. A reviewer’s existing vote stays with its round when another pane receives a new dispatch. A first vote on the SHA can complete the active round after a failed dispatch. The Advisor can rule before the reviewers report. Approval retries use delivery receipts for the exact set of decisions and summaries.
- **Quiet-by-Default Patrols**: Background triggers record `quiet` vs `triggered` runs with output-hash deduplication so zero LLM tokens are spent when nothing changed.
- **Worktree Isolation & SHA-Bound Merge Gate**: Automated coding stays isolated in Git worktrees with optional verify commands and explicit human SHA-bound merge approval. `24hours` never auto-pushes.

The sidebar lists agents under their workspaces and remembers each workspace’s expansion state. A diamond marks a blocked agent, a ring marks one waiting for input, and a filled circle marks one working. The sidebar shows the most urgent status for each workspace, using the same shapes on avatars in the 48px rail.

The terminal status bar shows the workspace branch, running pane count, and items that need attention. Open **Activity** to read recent handoffs.

Split terminals fit their available space as the window, layout, or font metrics change. Panes remember their last stable size across restarts. Returning to a hidden terminal restores a screen snapshot at the fitted size, and pane status stays visible while terminal output is paused.

Use **+ Task** in the top bar to open the new task dialog and choose a target workspace. To correct a task’s destination later, open the card or task details menu and select **Transfer to another workspace**. The task and its attachments move to the destination inbox. Worktree changes, nonempty submodule directories, unmerged commits, terminal occupancy, and in-flight task operations can block a transfer. Cleanup preserves checkouts and Git metadata still referenced by task or handoff attachments. Deleting or transferring a task retires its number in the source workspace.

## Appearance

Choose a preset in **Settings → General** to see its workspace and terminal colors together. The sidebar theme menu and the command palette apply the same preset to open terminals. Search for `ghostty` to select Everforest Dark. The light/dark toggle recalls the last preset used for each appearance.

## Monorepo Layout

```
packages/
├── shared/    # @24hours/shared   — Domain types, constants, CLI presets, Squad templates, API & WS contracts, runtime validators
├── daemon/    # @24hours/daemon   — Local HTTP/WS + node-pty + node:sqlite daemon (survives renderer reloads)
├── cli/       # @24hours/cli      — `24h` CLI bridge for agents and humans
├── renderer/  # @24hours/renderer — React 19 + Vite 8 + Tailwind CSS 4 + Zustand + xterm.js UI (works standalone or inside Electron)
└── electron/  # @24hours/electron — Cross-platform Electron desktop shell (electron-vite + electron-builder)
scripts/
└── verify-toolchain.mjs           — Verifies node-pty + node:sqlite in BOTH plain Node and Electron
```

## Pane models

When creating a workspace or editing a pane in squad settings, search the model field by name, model ID, or provider. The daemon queries installed `omp`, `agy`, and `opencode` clients on its own host and caches each list for five minutes. Refresh the field to check again after changing your CLI configuration. You can also select a suggested preset, enter a custom model ID, or clear the field to use the CLI default.

## Verified Toolchain & ABI Matrix

Verified on Linux x64 (Arch/Omarchy, Wayland/XWayland):

| Component | Verified Version | Notes |
|---|---|---|
| Node.js | `24.21.0` (ABI `137`, pinned in `.nvmrc`) | LTS runtime for daemon, CLI, and tooling |
| pnpm | `12.11.2` | Workspace manager (`allowBuilds` configured in `pnpm-workspace.yaml`) |
| Electron | `45.4.1` (Node `24.22.3`, ABI `150`) | Bundled Chromium desktop shell |
| `node-pty` | `1.1.0` (`node-addon-api@7.1.1`) | **N-API native module** — single compiled `pty.node` runs in BOTH plain Node (ABI 137) and Electron (ABI 150) with zero ABI mismatch |
| SQLite | Built-in `node:sqlite` (`DatabaseSync`) | Works natively in BOTH plain Node `24.21.0` and Electron `45.4.1` with WAL mode and zero C++ SQLite rebuilds |
| `electron-vite` | `6.0.0` (Vite `8.3.8`) | Builds `main`, `preload`, and `packages/renderer` |
| `electron-builder` | `26.18.0` | Configured in `electron-builder.yml` for Linux (`AppImage`, `deb`), macOS (`dmg`, `zip`), Windows (`nsis`, `zip`) |
| UI Stack | React `19.3.1`, Tailwind `4.3.5`, Zustand `5.1.0`, `@xterm/xterm` `6.0.0` | Shared across Electron and standalone web viewer |
| Testing | Vitest `5.1.1` | Fast unit & contract test runner |

## Scripts

```bash
pnpm install             # Install workspace deps (use ELECTRON_MIRROR if behind slow GitHub link)
pnpm smoke:toolchain     # Verify node-pty + node:sqlite in BOTH plain Node and Electron
pnpm dev                 # Start daemon + Electron desktop app in dev mode
pnpm dev:daemon          # Start local daemon only
pnpm dev:renderer        # Start standalone web renderer (Vite)
pnpm build               # Build all 5 workspace packages
pnpm typecheck           # Type-check all packages
pnpm test                # Run Vitest test suite
pnpm package:linux       # Package Linux AppImage & deb
pnpm package:win         # Package Windows NSIS installer & zip
pnpm package:mac         # Package macOS dmg & zip
```

Headless Electron sessions skip native dialogs, desktop notifications, and the system tray. Closing the window exits the app. Set `TWENTYFOUR_SKIP_QUIT_CONFIRM=1` to skip the quit confirmation in a desktop session.

## Built-In `24h` Pane CLI

Every 24hours-managed PTY pane automatically gets a cross-platform `24h` shim prepended to `PATH` along with scoped pane env vars (`TWENTYFOUR_API_URL`, `TWENTYFOUR_WORKSPACE_ID`, `TWENTYFOUR_PANE_ID`, `TWENTYFOUR_HOOK_TOKEN`). Humans can also run `24h` from any terminal with `--url`, `--workspace` (`-w`), `--token`, and `--json`.

```bash
24h status                                              # Live status of all panes in the workspace
24h read dev --lines 80                                 # Read recent scrollback of another pane (by role, name, or ID)
24h send review "Please check auth.ts" --if-idle        # Send text respecting the human-typing shield (--force overrides)
24h handoff review "Ready for review" --task <id>       # Tracked handoff (auto-escalates to Advisor past maxReviewRounds)
24h escalate "Deadlock on schema choice" --task <id>    # Escalate directly to the workspace Advisor pane
24h tasks list                                          # 5-state Kanban CLI: list | show | create | move | verify | review
24h tasks delete '#42' --yes                            # Permanently delete a task record by number or ID
24h tasks review <id> approved "All tests pass"         # Record review verdict (approved | changes_requested | escalated)
24h hook Stop --detail "Finished build"                 # Scoped lifecycle hook (exits 0 silently outside 24hours panes)
```

In a multi-review workspace, the Advisor decides when a task is ready in `advisor_synthesizes` mode. An Advisor’s `review_approved` handoff records the completed round and, for a Git task, the current commit. A reviewer can use the same handoff kind to report a vote to the Advisor. In `dual_consensus` mode, every Review pane must approve the current round. For Git tasks, the votes must also match the task branch HEAD. A Review pane can return feedback to Dev for its dispatched round even after another pane has completed that round.

A late approval report preserves a valid Advisor decision for the current round and task HEAD. An approval for an older commit on a bound task, or for a completed task, is kept in the review history and preserves the task’s status and last effective verdict. Approval notices for completed tasks preserve the recipient's active task and working directory.

Entering Ready or receiving rework from the Advisor clears prior review escalation alerts. Leaving Ready clears merge readiness alerts. Completing a task or explicitly archiving it clears both in the same transaction as the task update. The task history retains late reviews and handoffs, and only existing, unfinished, unarchived tasks raise new review alerts. Deleting or transferring a task acknowledges all its alerts in the source workspace. Worktree cleanup warnings remain actionable after a merge.

When Git succeeds and saving the merge fails, reopen or refresh Merge Gate while the daemon is still running. The preview retains the original SHA and strategy so approval can finish saving the task status and alert acknowledgements.

On startup, each pane delivers messages queued while it was stopped in their original order, ahead of later submissions. Automated sends wait for the preceding paste's Enter before writing the next payload. Stopping the pane cancels messages waiting behind that submission.

## Remote Access & Cross-Device Usage

Run the daemon 24/7 on a Linux/macOS/Windows host and control it from a MacBook, tablet, or remote browser:

```bash
# On the 24/7 host machine (after `pnpm build`):
TWENTYFOUR_HOST=0.0.0.0 TWENTYFOUR_AUTH_TOKEN="your-secret-token" node packages/daemon/dist/index.js
```

- **Browser access**: Open `http://<host>:24042` directly in any browser (the daemon serves the built SPA + WebSocket endpoint automatically) and enter your auth token in **Settings -> Daemon Connection**.
- **Remote Electron desktop app**: Open **Settings -> Daemon Connection** in the 24hours desktop app (or launch with `TWENTYFOUR_REMOTE_URL=http://<host>:24042 TWENTYFOUR_AUTH_TOKEN="your-secret-token"`) to connect the desktop app to your remote 24/7 host; the target is persisted in `<userData>/desktop-config.json`.
