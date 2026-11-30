# 24hours

English | [简体中文](README.zh-CN.md)

Pane-native, CLI-agnostic, local-first autonomous multi-agent desktop workbench.

[MIT](LICENSE) · [CI](.github/workflows/ci.yml) · [Contributing](CONTRIBUTING.md)

**Linux: Verified** · **macOS / Windows: Experimental, PRs welcome**

<!-- Screenshot / demo placeholder -->

## Features

- **Mix coding CLIs by role.** Use Claude Code (`claude`), Codex (`codex`), Gemini CLI (`gemini`), or OpenCode (`opencode`) in the same workspace. Assign different CLIs to Dev, Review A, Review B, and Advisor. The built-in adapters also include `pi`, `omp`, `agy`, and a configurable `shell`.
- **Keep terminal context across tasks.** Persistent `node-pty` panes run real interactive sessions. The daemon mirrors each screen with `@xterm/headless` for fitted snapshot replay when you switch tabs or splits. Panes retain their last stable dimensions across restarts.
- **Take a task from inbox to local merge.** Tasks move through `inbox` → `active` → `review` → `ready` → `done`, with an `archived` filter. Git worktrees isolate changes. The Draft Shield protects human typing with a default 15-second window. The dual-review template defaults to Advisor adjudication. The review cap defaults to two rounds. The local Merge Gate binds approval to the inspected Git SHA. Running `git push` stays a manual step.
- **Inspect work beside the terminal.** Open **Changes** for the working-tree diff, **Files** for read-only browsing and previews, or **Merge Gate** for task commits in the companion drawer. Choose from eight themes and set interface and terminal font sizes independently.
- **Watch for changes with quiet patrols.** Background checks use output hashes to deduplicate results and spend zero model tokens when nothing changes.

Give agents project instructions in `AGENTS.md` and configure deterministic verification commands. The same serial workflow can organize documentation or run editorial reviews, with each task verified, reviewed, and merged before the next assignment.

## Quickstart

You need Git, Node.js 24 or later ([`.nvmrc`](.nvmrc) pins `24.21.0`), and pnpm `10.26.0` or later for the workspace’s `allowBuilds` setting and `node-pty` installation. CI uses pnpm `12.11.2`. Configure at least one coding CLI for your panes or start with the `shell` adapter.

From the repository root, install, build, and launch the desktop app.

```bash
pnpm install
pnpm build
pnpm start
```

1. Click **New workspace**. Enter a **Workspace Name** and the **Git Repository Path** for the project you want to work on.
2. Choose a **Squad Template** and map its roles to available CLIs. To start with one terminal, choose **Solo Dev Pane** and set its adapter to **Interactive Shell**.
3. Enable **Launch Panes Immediately** and click **Create & Launch Squad**. Add your first task with **+ Task** in the top bar.

For development, use `pnpm dev`. To launch the compiled app in the background, use `pnpm app:start` (`bash scripts/24hours.sh start`).

Directory browsing in **Files** requires a verified Linux `/proc/self/fd` directory handle. On macOS and Windows, directory listings fail closed with `403 PATH_UNVERIFIED` while native directory-handle support is pending.

## The `24h` CLI

Run `pnpm install:cli` to link `24h` into `~/.local/bin/24h`. Run `pnpm install:skill` to install the [24hours Agent Skill](skills/24hours/SKILL.md) into detected local agent skill directories.

Managed panes already have a `24h` shim on `PATH` and the scoped variables `TWENTYFOUR_API_URL`, `TWENTYFOUR_WORKSPACE_ID`, `TWENTYFOUR_PANE_ID`, and `TWENTYFOUR_HOOK_TOKEN`. From a pane or a terminal in your workspace, you can check pane status and available adapters, read Dev scrollback, and inspect the task board.

```bash
24h status
24h adapters
24h read dev --lines 80
24h tasks list --json
24h tasks show '#1'
```

## Remote daemon

Electron and `24h` can connect to a local daemon or a 24/7 remote host. A remote workspace’s `repoPath` points to a Git repository on the daemon host, where the pane CLIs also run.

The daemon defaults to `127.0.0.1:24042` and serves the HTTP API at `/api/*` and WebSocket connections at `/ws`. Opening `/` returns `404 WEB_UI_DISABLED`. On the host, build the project and set a bearer token when binding to a network interface. The daemon logs a warning if a non-loopback bind has no token.

`TWENTYFOUR_HOST` and `TWENTYFOUR_AUTH_TOKEN` take effect only when a new instance starts. `pnpm start:daemon` reuses a healthy daemon on the target port. If a daemon is already running on that port, stop it first or set `TWENTYFOUR_PORT` to a free port. Use the selected port in the URLs below.

```bash
TWENTYFOUR_HOST=0.0.0.0 TWENTYFOUR_AUTH_TOKEN="replace-with-your-token" pnpm start:daemon
```

Verify that `/api/health` reports `"authEnabled": true`. The two `/api/workspaces` requests should return `401` without a token and `200` with the configured bearer token.

```bash
daemon_url="http://<host>:24042"
daemon_token="replace-with-your-token"
curl -fsS "$daemon_url/api/health"
curl -sS -o /dev/null -w '%{http_code}\n' "$daemon_url/api/workspaces"
curl -sS -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $daemon_token" "$daemon_url/api/workspaces"
```

### Connect from Electron or `24h`

In **Runtimes & Config → Daemon & Remote → Target Daemon**, enter the host URL and token, then click **Connect** to switch the current session. To keep using the remote target after a restart, set `TWENTYFOUR_REMOTE_URL` and `TWENTYFOUR_AUTH_TOKEN` each time you launch the built desktop client.

```bash
TWENTYFOUR_REMOTE_URL="http://<host>:24042" TWENTYFOUR_AUTH_TOKEN="replace-with-your-token" pnpm start:electron
```

Pass the URL and token to `24h` as flags or set `TWENTYFOUR_API_URL` and `TWENTYFOUR_AUTH_TOKEN` in its environment. Run `workspaces list` first to verify the connection and find a workspace. Replace `<id-or-name>` with an ID or name from the list to check that workspace’s pane status.

```bash
24h --url "http://<host>:24042" --token "replace-with-your-token" workspaces list
24h --url "http://<host>:24042" --token "replace-with-your-token" --workspace "<id-or-name>" status
```

### Network options

For a private network, use a Tailscale or WireGuard address. To keep the daemon bound to loopback on the host, forward it to a free loopback port on the client. This example uses local port `24043` and daemon port `24042`.

```bash
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:24043:127.0.0.1:24042 user@host
```

With the tunnel open, launch Electron with `TWENTYFOUR_REMOTE_URL="http://127.0.0.1:24043"`. For `24h`, use `--url "http://127.0.0.1:24043"`. If the daemon requires authentication, set `TWENTYFOUR_AUTH_TOKEN` for Electron and pass the same token to `24h` via `--token` or `TWENTYFOUR_AUTH_TOKEN`.

With Caddy or Nginx, serve the endpoint over HTTPS and forward WebSocket upgrades for `/ws`.

## Packages

| Package | Responsibility |
| --- | --- |
| [`@24hours/shared`](packages/shared) | Domain types, API and WebSocket contracts, CLI presets, squad templates, and validation |
| [`@24hours/daemon`](packages/daemon) | HTTP and WebSocket server, SQLite, PTYs, Git worktrees, and orchestration |
| [`@24hours/cli`](packages/cli) | `24h` control client for agent panes and external terminals |
| [`@24hours/renderer`](packages/renderer) | React, Tailwind CSS, Zustand, and xterm.js desktop UI |
| [`@24hours/electron`](packages/electron) | Native desktop shell and daemon connection |

## Scripts

| Command | Purpose |
| --- | --- |
| `pnpm dev`, `pnpm dev:daemon`, `pnpm dev:electron` | Run both components, the daemon alone, or Electron alone in development mode |
| `pnpm start`, `pnpm start:detach` | Launch the compiled app in the foreground or detach it |
| `pnpm start:daemon`, `pnpm start:electron` | Launch only the compiled daemon or only the compiled Electron app |
| `pnpm app:start`, `pnpm app:stop`, `pnpm app:restart` | Start detached, stop, or restart the app with the Bash lifecycle script |
| `pnpm app:restart:ui` | Restart Electron while keeping the daemon and PTY panes running |
| `pnpm app:status`, `pnpm app:logs` | Show process status or inspect app logs |
| `pnpm build` | Build all five packages |
| `pnpm typecheck` | Build shared and daemon, then type-check all five packages |
| `pnpm test` | Build shared and run the Vitest suite |
| `pnpm smoke:toolchain` | Exercise real PTY and SQLite operations in plain Node, Electron Node mode, and Electron main mode |
| `pnpm install:cli`, `pnpm install:skill` | Install the `24h` command or Agent Skill locally |
| `pnpm rebuild:electron` | Rebuild `node-pty` for Electron |
| `pnpm package:linux`, `pnpm package:win`, `pnpm package:mac` | Build and package AppImage and deb, NSIS and zip, or dmg and zip, respectively |
| `pnpm clean` | Run the package cleanup scripts |

## Documentation

- [Architecture notes and verified toolchain](docs/architecture-notes.md)
- [Contributing guide](CONTRIBUTING.md)
- [Engineering handbook](AGENTS.md)
- [24hours Agent Skill and CLI reference](skills/24hours/SKILL.md)
- [MIT license](LICENSE)
