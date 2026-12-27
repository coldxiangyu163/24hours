# 24hours

English | [简体中文](README.zh-CN.md)

**Give a task to a persistent development team and come back to the decisions that need you.** 24hours runs on your computer or a host you control. Follow each task from its recipient and Git worktree to the feedback and reviews for a specific commit.

[MIT License](LICENSE) · [CI](.github/workflows/ci.yml) · [Release](.github/workflows/release.yml) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

Desktop targets include Linux x64, macOS arm64 and Windows x64. A self-hosted web interface is optional.

---

<p align="center">
  <img src="docs/assets/demo-overnight-governance.gif" alt="24hours end-to-end walkthrough: split persistent PTY panes, hard git push guard, heterogeneous dual review, SHA-bound local Merge Gate, 0-token patrols, and Morning Digest" width="100%" />
</p>

<details>
<summary><strong>Screenshots: Workbench & Merge Gate · Governance Kanban · Morning Digest · Mobile Web UI</strong></summary>

<br />

| Split Persistent PTY Panes & SHA-Bound Merge Gate | 5-State Governance Kanban Board |
| :---: | :---: |
| ![Split persistent PTY panes with hard git push guard and SHA-bound Merge Gate](docs/assets/workbench-panes-merge-gate.png) | ![Governance Kanban board with patrol findings, review verdicts, and ready-to-merge card](docs/assets/kanban-governance-board.png) |

| Morning Digest & 0-Token Patrols | Opt-In Remote Mobile Web UI (Merge Gate) |
| :---: | :---: |
| ![Morning Digest autonomous delivery summary and 0-token patrol quiet rate](docs/assets/patrols-morning-digest.png) | <img src="docs/assets/mobile-web-merge-gate.png" alt="Mobile responsive Web UI showing SHA-bound Merge Gate approval" width="240" /> |

</details>

---

## Why 24hours?

Suppose you assign a developer to restore unsent drafts after a disconnect. Later you add one requirement. Restoring the draft should also restore the cursor position. When you come back, open that requirement in **Pending items**, check the evidence against the reviewed commit, and decide whether to merge locally.

| What do you need to know? | Where to look |
| --- | --- |
| What did the team deliver? | Open **Delivery** for recent merges, accepted candidates, outstanding decisions and team availability. The house icon makes it this workspace's startup view on the current device. |
| What is holding up a plan? | Open **Delivery evidence** to find pending reviewers, outstanding requirements and approvals for the current commit. Compare the recorded result with the checkout at capture. |
| Which project needs me? | Open **Pending items** in the sidebar when you have multiple workspaces, or use the command palette. Search by order or step ID. Open a plan, task or terminal, then return to your filters and reading position. |
| Where did I leave off? | Search for **draft** in the command palette to find drafts in this window by workspace or saved task title. Use **Start another task** to capture something urgent while keeping a longer draft. |
| Who got the message? | Choose a recipient when creating a task. Open the terminal’s queue count to inspect and withdraw a message before writing starts. Other messages and the worktree stay in place. |
| Which checkout am I reading? | Choose a task worktree in the companion panel. Files, search, changes and commit history share that directory. Select **Follow** to use the current terminal’s directory again. |
| Did this commit address my request? | In **Overview**, compare the original requirement with its resolution and evidence. Suggestions are separate. A different candidate commit requires a fresh check. |
| What actually landed? | Open **Changes & Merge** on a completed task. Compare the candidate, previous target and resulting commit. **Copy summary** includes the branches, commit IDs and checks recorded at merge time. |
| What happened while I was away? | Open **Morning Digest** from the board, patrols or command palette for merges, reviews and patrol activity during a chosen time window. |

## Core Capabilities

- **Persistent teams.** Combine Dev, Review and Advisor roles with `claude`, `codex`, `gemini`, `opencode`, `agy`, `omp`, `pi` or an interactive `shell`. Choose from four templates and assign different clients and models by role.
- **Local review and merge.** Choose single review, dual consensus, Advisor synthesis or adaptive review. Check the commit SHA, verification and feedback evidence before a local `merge`, `squash` or `ff-only` merge. Managed terminals block `git push` by default. Exporting a GitHub PR is a separate action requiring human confirmation.
- **Session continuity.** The daemon keeps terminals alive across renderer reloads. Draft Shield defers automated input while you type. Choose from 11 themes, English or Simplified Chinese, with independent interface and terminal font sizes.
- **Repository settings.** [Workspace blueprints](examples/README.md) define teams, checks and patrols. For unfamiliar code, create the workspace with executable settings paused and use **Review** to check the file before applying them.
- **Background checks.** Nine built-in patrol presets cover GitHub issues and PRs, CI, Git working trees, scripts, HTTP and TODOs. Unchanged checks require no model calls. Advisor Watchdog and outbound webhooks are optional.
- **Remote access.** Connect through SSH or directly to a daemon on your host. The web UI is off by default. The workbench requires no cloud account. Your chosen agent clients and integrations may need their own accounts and network access.

---

## Installation & Quickstart

### Option 1: Prebuilt Desktop Releases & One-Line Installers

Tagged releases (built by [`.github/workflows/release.yml`](.github/workflows/release.yml)) publish verified artifacts for all three platforms alongside `SHA256SUMS.txt`:

- **Linux (`x64`)**: `.AppImage`, `.deb`
- **macOS (`arm64`)**: `.dmg`, `.zip`
- **Windows (`x64`)**: `.exe` (NSIS installer), `.zip`

Install and verify checksums automatically with a single command (or run the bundled scripts locally from a cloned checkout):

```bash
# Linux / macOS — remote one-line installer
curl -fsSL https://raw.githubusercontent.com/coldxiangyu163/24hours/main/scripts/install.sh | bash

# Or from a local checkout (add --dry-run to preview resolved asset URL without downloading)
bash scripts/install.sh --version latest
# Examples: --format deb | AppImage | dmg | zip, --repo <owner/repo>
```

```powershell
# Windows PowerShell — remote one-line installer
irm https://raw.githubusercontent.com/coldxiangyu163/24hours/main/scripts/install.ps1 | iex

# Or from a local checkout (add -DryRun to preview resolved asset URL without downloading)
.\scripts\install.ps1 -Version latest
# Examples: -Format exe | zip, -Repo <owner/repo>
```

> **macOS unsigned build first-launch unlock:** Prebuilt macOS packages are currently unsigned. If macOS Gatekeeper blocks opening `24hours.app`, remove the quarantine attribute once and reopen (or Right-click → **Open**):
>
> ```bash
> xattr -cr "/Applications/24hours.app"
> ```

### Option 2: Build & Run from Source

Prerequisites: Git, Node.js `>= 24` ([`.nvmrc`](.nvmrc) pins `24.21.0`), and pnpm `>= 10.26.0` (CI uses `12.11.2`). On macOS, `pnpm install` also compiles the patched `node-pty` from source, so it needs a C++ toolchain (Xcode Command Line Tools: `xcode-select --install`) and Python 3; see [Architecture Notes](docs/architecture-notes.md). Configure at least one coding CLI or start with the `shell` adapter.

```bash
pnpm install
pnpm build
pnpm start
```

Source builds and tests support checkout paths containing spaces, Chinese characters or `#`. When the checkout contains a URL delimiter, Vite uses a temporary directory link and removes it on exit. Use a temporary directory without `#` or `?` in its path. After building, run `node packages/cli/bin/24h.mjs --help` to check this checkout without a global install.

1. Check where the repository and terminals run. In a browser or SSH session, enter the Git repository path on that host. Check the detected branch. If inspection fails, choose **Check again** to retry with your entries intact.
2. Review the team and its clients. If no coding CLI is available, choose **Use one terminal** for manual work. Rescan after installing a CLI. The board keeps generated instructions out of interactive shells.
3. Create the workspace and select **+ Task**. Describe the goal and acceptance criteria. Pick a recipient or **Save to Inbox**. If a role has multiple members, choose one under **More options**.
4. Return through **Pending items**. For an uncertain handoff, inspect the terminal before choosing **Mark as checked**. That clears the reminder across this host. To undo, open the receipt in task activity.

**When interrupted**, choose **Keep draft** in the composer or **Keep draft and leave** while editing feedback, evidence or review text. Drafts belong to this window or tab session. If the storage warning appears, copy your text before reloading. Signing out of the web UI clears the app’s drafts in that tab.

**When reviewing**, check the commit and choose a decision explicitly. You can request changes with or without notifying a developer. If several developers are available and none is assigned, the default is to save only the review. After a disconnection, use **Check receipt** before resubmitting.

For hot-reload development, run `pnpm dev`. To run the built app detached in the background on Linux/macOS, run `pnpm app:start` (`bash scripts/24hours.sh start`).

---

## The `24h` CLI & Agent Skill

Install `24h` into `~/.local/bin/24h` and link the canonical [24hours Agent Skill](skills/24hours/SKILL.md) into detected local agent skill directories:

```bash
pnpm install:cli
pnpm install:skill
```

Managed panes automatically receive a `24h` shim on `PATH` plus scoped variables (`TWENTYFOUR_API_URL`, `TWENTYFOUR_WORKSPACE_ID`, `TWENTYFOUR_PANE_ID`, `TWENTYFOUR_HOOK_TOKEN`). Common commands:

```bash
# Inspect squad & adapters
24h status
24h adapters
24h read dev --lines 80

# Inspect pending work, a specific queue and one receipt. Replace hof_... with an actual handoff ID.
24h workspaces attention
24h workspaces attention --json  # Includes order and plan IDs across projects
24h panes queue dev
24h receipt hof_... --json

# Compact task inspection (token-friendly on busy boards)
24h tasks list --limit 20 --compact
24h tasks show '#1'

# SHA-bound local Merge Gate (recommended technical commit subject + optional override)
24h tasks merge-preview '#1'
24h tasks merge '#1' --sha <headSha> --cleanup
24h tasks merge '#1' --sha <headSha> --strategy squash --message "feat(auth): preserve OAuth redirect query"

# Explicit human-only GitHub PR export (external terminal ONLY; forbidden inside managed panes)
24h tasks pr-preview '#1'
24h tasks pr '#1' --remote origin --base main --confirm-push

# Overnight Morning Digest & outbound webhooks
24h digest --since 12
24h digest --since 12 --send
24h webhooks list
```

Use the pane ID when several terminals share a role. A receipt shows `writing` while text or Enter is still pending and `delivered` once the terminal write completes. Task completion and review have separate records. Check terminal history before retrying an `unconfirmed` message. The optional `deliveryCheckedAt` field records a manual check.

See [skills/24hours/SKILL.md](skills/24hours/SKILL.md) for the complete command reference.

---

## Development orders and acceptance

Open **Delivery → New order** to choose an outcome, exact files, required check, developer and independent reviewers. Choose **Import work** for an existing studio order or a dependency plan. The workbench shows the input revision, measured results, remaining risks and whether anything has actually merged.

Choose **New plan** to split a pasted list into steps and set the files, checks, owner and dependencies for each. Confirmation creates only the first task. Automatic starts are off by default. A step can have several pass conditions. For a measurable regression, pin the test files, metric and threshold to reproduce the failure before checking the fix.

Open **Delivery evidence** on a plan to compare approved candidates with the actual local merges. A squash typically changes the commit ID. The next step starts from the integrated result. The workbench flags later commits, uncommitted files and a different checked-out branch.

[See a plan receipt](docs/assets/delivery/plan-evidence-en.png) · [Mobile view](docs/assets/delivery/plan-evidence-phone.png)

[Read the integration guide](examples/studio/README.md) · [Open the order template](examples/studio/order.json) · [Plan template](examples/studio/plan.json) · [See the delivery overview](docs/assets/delivery/home-en.png)

After building from source, run `node examples/studio/demo.mjs` for a disposable local exercise. Two scripted Node clients use real PTYs and Git. No model account or live project is required.

Set `ORDER_ID` to the external business ID and `WORKSPACE_ID` to its workspace, then read the receipt and the last seven days of recorded activity.

```sh
24h orders show "$ORDER_ID" --json -w "$WORKSPACE_ID"
# For a multi-step plan, set PLAN_ID to its business ID to read all issued receipts
24h plans evidence "$PLAN_ID" --json -w "$WORKSPACE_ID"
24h delivery --since 168 --json -w "$WORKSPACE_ID"
24h delivery --since 168 --issues --json -w "$WORKSPACE_ID"
```

A seven-day query reports observed events. It cannot establish continuous uptime or hands-off operation. Read `partialWindow`, outstanding risks and any unknown outcomes before drawing conclusions.

## Declarative Blueprints (`.24hours/workspace.json`)

Copy a blueprint from [`examples/`](examples/README.md) into any repository to version-control your squad roles, verification commands, and quiet patrols:

```bash
mkdir -p /path/to/your-repo/.24hours
cp examples/dual-review-engineering/workspace.json /path/to/your-repo/.24hours/workspace.json
```

Included blueprints:
- [`examples/dual-review-engineering/workspace.json`](examples/dual-review-engineering/workspace.json) — 4-pane heterogeneous engineering squad (`Dev`, `Advisor`, `Review A`, `Review B`) + `verifyCommands` + `git_status` patrol
- [`examples/lightweight-solo-verify/workspace.json`](examples/lightweight-solo-verify/workspace.json) — 2-pane `Dev` + independent `Review` squad
- [`examples/editorial-content-review/workspace.json`](examples/editorial-content-review/workspace.json) — 4-pane docs/editorial review squad (`Writer`, `Managing Editor`, `Fact Checker`, `Style Editor`)

See [`examples/README.md`](examples/README.md) for the full `RepoWorkspaceFile` schema and the fail-closed `repoConfigTrusted` security model.

---

## Remote Machines, SSH Tunnels & Opt-In Web UI

Electron and `24h` can connect to a local daemon or a 24/7 remote daemon host where the repository and coding CLIs live.

### Built-In SSH Machine Management (Electron)

Open **Runtimes & Config → Daemon & Remote** (or the machine switcher) to add remote machines either via direct HTTPS/HTTP URL + bearer token or via **built-in SSH port forwarding** (with automatic `~/.ssh/config` host import and managed tunnel reconnection).

### Standalone Remote Daemon & Opt-In Web UI

By default, the daemon binds to `127.0.0.1:24042` and serves only `/api/*` and `/ws` (`/` returns `404 WEB_UI_DISABLED`). Always set `TWENTYFOUR_AUTH_TOKEN` when binding to a network interface:

```bash
# Headless remote daemon API
TWENTYFOUR_HOST=0.0.0.0 TWENTYFOUR_AUTH_TOKEN="replace-with-strong-token" pnpm start:daemon

# Opt-in hardened remote / mobile Web UI (auth token is mandatory on non-loopback binds)
TWENTYFOUR_HOST=0.0.0.0 TWENTYFOUR_ENABLE_WEB_UI=1 TWENTYFOUR_AUTH_TOKEN="replace-with-strong-token" pnpm start:daemon
```

Verify health and token enforcement:

```bash
daemon_url="http://<host>:24042"
daemon_token="replace-with-strong-token"
curl -fsS "$daemon_url/api/health"
curl -sS -o /dev/null -w '%{http_code}\n' "$daemon_url/api/workspaces"                                        # expects 401
curl -sS -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $daemon_token" "$daemon_url/api/workspaces" # expects 200
```

For manual SSH port forwarding without opening a host firewall port, forward a loopback port (`ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:24043:127.0.0.1:24042 user@host`) and connect Electron (`TWENTYFOUR_REMOTE_URL="http://127.0.0.1:24043"`) or `24h --url "http://127.0.0.1:24043"`. When deploying behind Nginx, Caddy, Tailscale Serve, or Cloudflare Tunnel, set `TWENTYFOUR_TRUST_PROXY=1` and forward WebSocket upgrades on `/ws`. See [docs/architecture-notes.md](docs/architecture-notes.md#remote-hosted-web-ui-opt-in) for full cookie/CSRF/CSP hardening details.

---

## Packages & Scripts

| Package | Responsibility |
| --- | --- |
| [`@24hours/shared`](packages/shared) | Domain types, API & WebSocket contracts, CLI/patrol/squad presets, merge commit helpers, and validation |
| [`@24hours/daemon`](packages/daemon) | Local-first HTTP/WebSocket daemon, `node:sqlite`, `node-pty`, Git worktrees, Merge Gate, PR exporter, webhooks, patrols, and orchestrator |
| [`@24hours/cli`](packages/cli) | `24h` CLI for managed agent panes and external human automation |
| [`@24hours/renderer`](packages/renderer) | React, Tailwind CSS v4, Zustand, xterm.js UI with 11 themes and `en` / `zh-CN` i18n |
| [`@24hours/electron`](packages/electron) | Native desktop shell, SSH remote machine manager, tray, menus, and crash recovery |

| Command | Purpose |
| --- | --- |
| `pnpm dev`, `pnpm dev:daemon`, `pnpm dev:electron` | Run both components, daemon only, or Electron only in development mode |
| `pnpm start`, `pnpm start:detach` | Launch compiled daemon + Electron in foreground or detached |
| `pnpm app:start`, `pnpm app:stop`, `pnpm app:restart`, `pnpm app:restart:ui` | Manage detached desktop lifecycle via `scripts/24hours.sh` |
| `pnpm typecheck`, `pnpm test`, `pnpm test:win`, `pnpm build` | Standard 5-package verification gate (`test:win` for Windows suite) |
| `pnpm smoke:toolchain` | Verify real PTY and `node:sqlite` operations across Node, Electron Node mode, and Electron main |
| `pnpm install:cli`, `pnpm install:skill` | Install `24h` CLI into `~/.local/bin/24h` and link Agent Skill locally |
| `pnpm package:linux`, `pnpm package:mac`, `pnpm package:win` | Package desktop installers via `electron-builder` |

---

## Acknowledgments & Inspiration

24hours builds on a rich open-source ecosystem and draws craft inspiration from projects pushing terminal ergonomics and multi-agent developer workflows forward:

- **[Ghostty](https://github.com/ghostty-org/ghostty)** — terminal typography, color harmony, and low-latency native feel.
- **Herdr**, **Orca**, **T3 Code**, and **Orchestrator.inc** — pioneering multi-agent session cockpits, worktree UX, and fleet orchestration that sharpened our focus on zero-cloud, local-first governance loops.
- **[xterm.js](https://github.com/xtermjs/xterm.js)** and **[node-pty](https://github.com/microsoft/node-pty)** — reliable terminal emulation, headless screen snapshots, and cross-platform PTY sessions.
- The broader Electron, SQLite, Vite, and coding CLI communities (`claude`, `codex`, `gemini`, `opencode`, `agy`, `omp`, `pi`).

---

## Documentation & Community

- [Architecture Notes & Verified Toolchain](docs/architecture-notes.md)
- [Product decisions and acceptance scenarios (Chinese)](docs/product-evolution.zh-CN.md)
- [Workbench UX Walkthrough & Polish Log](docs/ux-walkthrough.md)
- [Declarative Workspace Blueprints (`examples/`)](examples/README.md)
- [24hours Agent Skill & `24h` CLI Reference](skills/24hours/SKILL.md)
- [Engineering Handbook (`AGENTS.md`)](AGENTS.md)
- [Contributing Guide](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)
- [Changelog](CHANGELOG.md)
- [MIT License](LICENSE)
