# 24hours

English | [简体中文](README.zh-CN.md)

**Local-first autonomous multi-agent engineering governance workbench** — heterogeneous single/dual review, Advisor synthesis, SHA-bound local Merge Gate, hard `git push` isolation, 0-token patrols, Advisor Watchdog, and Draft Shield.

[MIT License](LICENSE) · [CI](.github/workflows/ci.yml) · [Release](.github/workflows/release.yml) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

**Linux (x64): Verified** · **macOS (arm64) & Windows (x64): CI-verified with prebuilt releases**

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

Most multi-agent coding tools fall into two camps:
- **Parallel session cockpits** (e.g. Orca, Herdr, T3 Code) — great for running and switching across many concurrent sessions manually.
- **Push-first PR fleets** (e.g. Orchestrator.inc and cloud PR runners) — great for spawning ephemeral per-task workers that push feature branches straight to GitHub and iterate via remote PR/CI loops.

**24hours** takes a deliberately different, **zero-cloud, zero-account, local-first governance** approach: keep a **persistent role-isolated squad** running on your own machine or private SSH host, block remote `git push` unconditionally for every agent, verify and dual-review changes locally against the exact HEAD SHA, and let a human stay in sole control of pushing upstream.

| Dimension | Parallel Session Cockpits (e.g. Orca / Herdr / T3 Code) | Push-First PR Fleets (e.g. Orchestrator.inc) | 24hours Governance Workbench |
| --- | --- | --- | --- |
| Primary model | Concurrent sessions & fast manual switching | Ephemeral per-task workers driving remote GitHub PR / CI loops | **Persistent role squad** (`Dev` / `Review A` / `Review B` / `Advisor`) in a local governance loop (`inbox` → `active` → `review` → `ready` → `done`) |
| Accounts, cloud & remote dependency | Local-first or optional sync | Account/relay for mobile, remote hosts & cloud agents; GitHub PR-centric | **100% zero-account, zero-cloud, zero-telemetry**; works fully offline or on air-gapped/private repos (optional self-hosted SSH & Cookie Web UI) |
| Merge & push safety | Operator or agent runs Git commands directly | Workers push branches and open/update remote PRs | **Hard `git push` isolation** (PATH shim) + SHA-bound **local Merge Gate**; `git push` & `24h tasks pr` permanently blocked in managed panes |
| Review & arbitration | Operator inspects sessions manually | Automated PR reviewer comments & CI fix loops | Deterministic **heterogeneous single/dual review** (`single`, `dual_consensus`, `advisor_synthesizes`), bounded rounds, Advisor escalation & **Draft Shield** (15 s typing guard) |
| Scope & background supervision | Coding sessions & manual prompts | Software PR pipelines & webhook reactions | **Code + non-coding workflows** (docs, editorial, research via [`.24hours/workspace.json`](examples/README.md)) + **0-Token Patrols** + **Morning Digest** |

---

## Core Capabilities

- **Pick up work after a break.** Open Morning Digest from the board or command palette. Jump from a pending requirement, delivery issue or input request to the relevant task or terminal. The report also covers merges, review activity and patrols for the selected time window.
- **Follow up on the original task.** Add a requirement or a suggestion in Overview. You can send saved feedback to Advisor or Dev. A requirement needs a conclusion and evidence for the current commit before local merge. Adaptive review shows the Advisor’s rationale and the commit it covers.
- **Heterogeneous Multi-CLI Squads with Auto-Recommendation.** Combine different coding CLIs and models by role in the same workspace: `claude`, `codex`, `gemini`, `opencode`, `agy`, `omp`, `pi`, and configurable `shell` (8 built-in adapters). Pick from 4 squad templates (`squad-3pane`, `squad-4pane-dual-review`, `squad-2pane`, `squad-solo`), with automatic heterogeneous CLI pairing when creating a new workspace based on detected local tools.
- **Persistent PTY Panes & Companion Workbench.** Daemon-owned `node-pty` sessions survive renderer reloads and preserve stable dimensions across restarts, backed by `@xterm/headless` snapshot replay. Inspect work beside the terminal in **Changes**, **Files** (cross-platform verified browsing), and **Merge Gate**. Choose from **11 built-in themes** (9 dark: `everforest-dark`, `tokyo-night`, `catppuccin-mocha`, `nord`, `gruvbox-dark`, `graphite`, `moss`, `dark`, `obsidian`; 2 light: `light`, `everforest-light`) with independent UI/terminal font sizing and symmetric English / Simplified Chinese (`en` / `zh-CN`) localization.
- **SHA-Bound Local Merge Gate & Clean Commit Messages.** Isolated Git worktrees keep your main checkout clean. Verification, review verdicts, and merge approvals bind to the exact branch HEAD SHA. Merge Gate automatically generates a concise single-line technical merge commit subject (with a non-blocking hint if a task title is overlong, multi-line, or colloquial) and lets you edit inline or reset before executing a local-only `merge`, `squash`, or `ff-only` merge.
- **Hard `git push` Isolation & Human-Only GitHub PR Export.** Managed panes — including Dev, Review, and Advisor — are permanently blocked from `git push` (`blockGitPush` defaults to `true`) and from `24h tasks pr` at both CLI and daemon API layers. When you are ready to publish, trigger explicit human-only GitHub PR export from the desktop Merge Gate or an external terminal via `24h tasks pr --confirm-push`.
- **Declarative `.24hours/workspace.json` Blueprints (`repoConfigTrusted`).** Store repeatable squad topology, `verifyCommands`, and `patrols` in `<repo>/.24hours/workspace.json` (see [`examples/`](examples/README.md)). Cloning an untrusted repository fails closed (`repoConfigTrusted: false`): safe layout metadata loads immediately, while executable or privileged overrides remain paused until you explicitly approve and trust the config.
- **0-Token Patrols, Advisor Watchdog, Webhooks & Morning Digest.** Run 9 built-in background patrol presets, including GitHub Issue Label Poll, alert-only GitHub Issue and PR Radars, read-only PR triage with `agent-review`, CI failure and Git working tree watches, script probes, HTTP checks, and TODO checks. Unchanged polls consume zero model tokens. Configure outbound webhook alerts (`generic`, `slack`, `discord`, `feishu`, `telegram`), let the guarded **Advisor Watchdog** nudge stalled squads without interrupting live typing (**Draft Shield**), and review overnight output with `24h digest`.
- **Built-In SSH Remote Machines & Opt-In Hosted Web UI.** Connect the desktop app to local or 24/7 remote daemons via built-in machine management (importing `~/.ssh/config` hosts and managing SSH port-forwarding tunnels automatically), or opt in to a hardened browser/mobile Web UI (`TWENTYFOUR_ENABLE_WEB_UI=1` with mandatory `TWENTYFOUR_AUTH_TOKEN`).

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

1. Click **New Workspace**, enter a **Workspace Name**, and select your **Git Repository Path**.
2. Review the **Squad Template** and auto-recommended heterogeneous CLI assignments (or pick **Solo Dev Pane** + **Interactive Shell** to start minimal). If the repo contains `.24hours/workspace.json`, inspect and optionally trust it before launching.
3. Enable **Launch Panes Immediately**, click **Create & Launch Squad**, and add your first task via **+ Task**.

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

See [skills/24hours/SKILL.md](skills/24hours/SKILL.md) for the complete command reference.

---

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
