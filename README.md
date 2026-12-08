# 24hours

English | [简体中文](README.zh-CN.md)

**Local-first autonomous multi-agent engineering governance workbench** — heterogeneous single/dual review, Advisor synthesis, SHA-bound local Merge Gate, hard `git push` isolation, 0-token patrols, Advisor Watchdog, and Draft Shield.

[MIT License](LICENSE) · [CI](.github/workflows/ci.yml) · [Release](.github/workflows/release.yml) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

**Linux (x64): Verified** · **macOS (arm64) & Windows (x64): CI-verified with prebuilt releases**

---

<!-- Visual Showcase & 60–90s Overnight Self-Hosting Demo Slots
Replace the callouts below with final captured assets once published:
  - Desktop workspace screenshot (split persistent PTY panes + Kanban + Merge Gate companion drawer)
  - 60–90s real overnight self-hosting demo video / GIF (inbox -> Dev -> heterogeneous Review -> Advisor -> SHA-bound local Merge Gate -> Morning Digest)
-->

> **Visual Showcase & 60–90s Overnight Self-Hosting Demo (Slots Reserved)**
> - **Desktop Workbench Preview**: Split persistent terminal panes (`Dev` / `Review A` / `Review B` / `Advisor`), 5-column Kanban board, side-by-side **Changes / Files / Merge Gate** companion drawer, and 11 coordinated workspace + terminal themes.
> - **60–90s Overnight Self-Hosting Walkthrough**:
>   1. Queue tasks into `inbox` (manually, via `24h`, or via a 0-token GitHub Issue / CI patrol).
>   2. `Dev` implements in an isolated Git worktree and runs deterministic `verifyCommands`.
>   3. Heterogeneous `Review A` / `Review B` inspect the exact HEAD SHA; `Advisor` synthesizes verdicts or resolves escalations.
>   4. Local **Merge Gate** merges onto `main` with a clean technical commit message (`git push` stays hard-blocked for all agent panes) and summarizes results in the **Morning Digest** (`24h digest`).

---

## Why 24hours?

Many developer tools excel as **parallel session cockpits** (such as Orca, Herdr, and T3 Code) — letting you run multiple interactive coding agents side by side in separate tabs or worktrees.

**24hours** targets a different primary problem: **governed autonomous delivery end to end**, so a multi-agent squad can safely ship verified, reviewed work overnight without human babysitting or unguarded remote pushes.

| Dimension | Parallel Session Cockpits (e.g. Orca / Herdr / T3 Code) | 24hours Governance Workbench |
| --- | --- | --- |
| Primary focus | Fast multi-session parallelism & manual switching | End-to-end governance loop (`inbox` → `active` → `review` → `ready` → `done`) |
| Quality control | Operator inspects individual sessions | Heterogeneous single/dual review (`single`, `dual_consensus`, `advisor_synthesizes`) + deterministic `verifyCommands` + bounded review rounds |
| Merge & push boundary | User or agent runs Git commands directly | SHA-bound local **Merge Gate** + clean merge commit generation/editing; `git push` and `24h tasks pr` hard-blocked in every managed pane |
| Unattended supervision | Manual polling or per-session prompting | **0-Token Patrols** (hash-deduplicated) + guarded **Advisor Watchdog** + **Draft Shield** (default 15 s human typing guard) + **Morning Digest** |
| Repo portability & safety | Local session setup | Declarative [`.24hours/workspace.json`](examples/README.md) blueprints with fail-closed `repoConfigTrusted` auditing |

---

## Core Capabilities

- **Heterogeneous Multi-CLI Squads with Auto-Recommendation.** Combine different coding CLIs and models by role in the same workspace: `claude`, `codex`, `gemini`, `opencode`, `agy`, `omp`, `pi`, and configurable `shell` (8 built-in adapters). Pick from 4 squad templates (`squad-3pane`, `squad-4pane-dual-review`, `squad-2pane`, `squad-solo`), with automatic heterogeneous CLI pairing when creating a new workspace based on detected local tools.
- **Persistent PTY Panes & Companion Workbench.** Daemon-owned `node-pty` sessions survive renderer reloads and preserve stable dimensions across restarts, backed by `@xterm/headless` snapshot replay. Inspect work beside the terminal in **Changes**, **Files** (cross-platform verified browsing), and **Merge Gate**. Choose from **11 built-in themes** (9 dark: `everforest-dark`, `tokyo-night`, `catppuccin-mocha`, `nord`, `gruvbox-dark`, `graphite`, `moss`, `dark`, `obsidian`; 2 light: `light`, `everforest-light`) with independent UI/terminal font sizing and symmetric English / Simplified Chinese (`en` / `zh-CN`) localization.
- **SHA-Bound Local Merge Gate & Clean Commit Messages.** Isolated Git worktrees keep your main checkout clean. Verification, review verdicts, and merge approvals bind to the exact branch HEAD SHA. Merge Gate automatically generates a concise single-line technical merge commit subject (with a non-blocking hint if a task title is overlong, multi-line, or colloquial) and lets you edit inline or reset before executing a local-only `merge`, `squash`, or `ff-only` merge.
- **Hard `git push` Isolation & Human-Only GitHub PR Export.** Managed panes — including Dev, Review, and Advisor — are permanently blocked from `git push` (`blockGitPush` defaults to `true`) and from `24h tasks pr` at both CLI and daemon API layers. When you are ready to publish, trigger explicit human-only GitHub PR export from the desktop Merge Gate or an external terminal via `24h tasks pr --confirm-push`.
- **Declarative `.24hours/workspace.json` Blueprints (`repoConfigTrusted`).** Store repeatable squad topology, `verifyCommands`, and `patrols` in `<repo>/.24hours/workspace.json` (see [`examples/`](examples/README.md)). Cloning an untrusted repository fails closed (`repoConfigTrusted: false`): safe layout metadata loads immediately, while executable or privileged overrides remain paused until you explicitly approve and trust the config.
- **0-Token Patrols, Advisor Watchdog, Webhooks & Morning Digest.** Run 6 built-in background patrol presets — including **GitHub Issue Label Poll** (`issue_poll`), **CI / Regression Failure Watch**, **Git Working Tree Watch**, script probes, HTTP endpoint checks, and TODO checks — using output hashing so unchanged polls consume zero model tokens. Configure outbound webhook alerts (`generic`, `slack`, `discord`, `feishu`, `telegram`), let the guarded **Advisor Watchdog** nudge stalled squads without interrupting live typing (**Draft Shield**), and review overnight output with `24h digest`.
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

Prerequisites: Git, Node.js `>= 24` ([`.nvmrc`](.nvmrc) pins `24.21.0`), and pnpm `>= 10.26.0` (CI uses `12.11.2`). Configure at least one coding CLI or start with the `shell` adapter.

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
- **Herdr**, **Orca**, and **T3 Code** — pioneering multi-agent session cockpits and worktree-centric developer UX that sharpened our focus on governance loops.
- **[xterm.js](https://github.com/xtermjs/xterm.js)** and **[node-pty](https://github.com/microsoft/node-pty)** — reliable terminal emulation, headless screen snapshots, and cross-platform PTY sessions.
- The broader Electron, SQLite, Vite, and coding CLI communities (`claude`, `codex`, `gemini`, `opencode`, `agy`, `omp`, `pi`).

---

## Documentation & Community

- [Architecture Notes & Verified Toolchain](docs/architecture-notes.md)
- [Workbench UX Walkthrough & Polish Log](docs/ux-walkthrough.md)
- [Declarative Workspace Blueprints (`examples/`)](examples/README.md)
- [24hours Agent Skill & `24h` CLI Reference](skills/24hours/SKILL.md)
- [Engineering Handbook (`AGENTS.md`)](AGENTS.md)
- [Contributing Guide](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)
- [Changelog](CHANGELOG.md)
- [MIT License](LICENSE)
