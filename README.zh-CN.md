# 24hours

[English](README.md) | 简体中文

以常驻终端窗格为核心、兼容多种 CLI、本地优先的自治多 Agent 桌面工作台。

[MIT 许可证](LICENSE) · [CI](.github/workflows/ci.yml) · [参与贡献](CONTRIBUTING.md)

**Linux：已验证** · **macOS / Windows：实验性支持，欢迎提交 PR**

<!-- Screenshot / demo placeholder -->

## 功能

- **按角色搭配编码 CLI。** 在同一工作区使用 Claude Code（`claude`）、Codex（`codex`）、Gemini CLI（`gemini`）或 OpenCode（`opencode`），为 Dev、Review A、Review B 和 Advisor 分别选择 CLI。内置适配器还包括 `pi`、`omp`、`agy` 和可配置的 `shell`。
- **跨任务保留终端上下文。** 常驻 `node-pty` 窗格运行真实的交互会话。Daemon 用 `@xterm/headless` 镜像各窗格的屏幕，切换标签页或分屏时按可用尺寸回放快照。窗格重启后沿用上一次稳定的尺寸。
- **从收件箱走到本地合并。** 看板依次经过 `inbox` → `active` → `review` → `ready` → `done`，并提供 `archived` 筛选。Git Worktree 隔离改动。Draft Shield 默认提供 15 秒的人工输入保护窗口。双审模板默认由 Advisor 裁决，评审轮数上限默认为两轮。本地合并门禁将批准绑定到所检查的 Git SHA。`git push` 由人工执行。
- **在终端旁检查工作。** 在伴读栏打开**变更**查看工作树 diff，打开**文件**只读浏览和预览，或打开**合并门禁**检查任务提交。可在八套主题中选择，并分别调整界面和终端字号。
- **用静默巡检关注变化。** 后台检查使用输出哈希去重，无变化时消耗零模型 token。

在 `AGENTS.md` 中提供项目指令，并配置可确定复现的校验命令。同一套串行流程也可用于整理文档或做编辑审校，每个任务完成校验、评审和合并后再分派下一个任务。

## 快速开始

准备 Git、Node.js 24 或更新版本（[`.nvmrc`](.nvmrc) 固定为 `24.21.0`）和 pnpm `10.26.0` 或更新版本，以支持工作区的 `allowBuilds` 设置及 `node-pty` 安装。CI 使用 pnpm `12.11.2`。先为窗格配置至少一个编码 CLI，也可以用 `shell` 适配器起步。

在本仓库根目录安装依赖、构建并启动桌面应用。

```bash
pnpm install
pnpm build
pnpm start
```

1. 点击**新建工作区**，填写**工作区名称**和要处理的项目的 **Git 仓库路径**。
2. 选择**团队模板**，为各角色分配可用的 CLI。只需一个终端时，选择**单 Dev 终端**，将适配器设为**交互式 Shell**。
3. 勾选**立即启动终端**，点击**创建并启动团队**。然后用顶栏的 **+ 任务**添加第一个任务。

开发时使用 `pnpm dev`。要在后台启动已构建的应用，运行 `pnpm app:start`（`bash scripts/24hours.sh start`）。

**文件**的目录浏览依赖经验证的 Linux `/proc/self/fd` 目录句柄。在原生目录句柄支持到位之前，macOS 和 Windows 上的目录列表请求会被拒绝，返回 `403 PATH_UNVERIFIED`。

## `24h` 命令行

运行 `pnpm install:cli` 将 `24h` 链接到 `~/.local/bin/24h`。运行 `pnpm install:skill` 将 [24hours Agent Skill](skills/24hours/SKILL.md) 安装到检测到的本地 Agent 技能目录。

受管理的窗格已在 `PATH` 中提供 `24h` 启动器，并注入有作用域的变量 `TWENTYFOUR_API_URL`、`TWENTYFOUR_WORKSPACE_ID`、`TWENTYFOUR_PANE_ID` 和 `TWENTYFOUR_HOOK_TOKEN`。在窗格或工作区内的终端里，可以查看窗格状态和可用适配器、读取 Dev 的终端历史，以及检查任务看板。

```bash
24h status
24h adapters
24h read dev --lines 80
24h tasks list --json
24h tasks show '#1'
```

## 远程 Daemon

Electron 和 `24h` 可以连接本地 Daemon，也可以连接 24/7 运行的远程主机。远程工作区的 `repoPath` 指向 Daemon 主机上的 Git 仓库，窗格中的 CLI 也在该主机上运行。

Daemon 默认监听 `127.0.0.1:24042`，通过 `/api/*` 提供 HTTP API，通过 `/ws` 提供 WebSocket 连接。访问 `/` 会返回 `404 WEB_UI_DISABLED`。先在主机上构建项目，绑定到网络接口时设置 Bearer 令牌。绑定到非回环地址且未设置令牌时，Daemon 会记录告警。

`TWENTYFOUR_HOST` 和 `TWENTYFOUR_AUTH_TOKEN` 仅在启动新实例时生效。`pnpm start:daemon` 会复用目标端口上健康的 Daemon。如果该端口已有 Daemon 在运行，先停止旧实例，或用 `TWENTYFOUR_PORT` 指定空闲端口。下文的 URL 使用你选定的端口。

```bash
TWENTYFOUR_HOST=0.0.0.0 TWENTYFOUR_AUTH_TOKEN="replace-with-your-token" pnpm start:daemon
```

确认 `/api/health` 返回 `"authEnabled": true`。下面两次对 `/api/workspaces` 的请求应分别返回 `401`（无令牌）和 `200`（携带配置的 Bearer 令牌）。

```bash
daemon_url="http://<host>:24042"
daemon_token="replace-with-your-token"
curl -fsS "$daemon_url/api/health"
curl -sS -o /dev/null -w '%{http_code}\n' "$daemon_url/api/workspaces"
curl -sS -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $daemon_token" "$daemon_url/api/workspaces"
```

### 从 Electron 或 `24h` 连接

进入**设置与环境 → 服务与远程 → 目标服务地址**，填写主机 URL 和令牌，再点击**连接**切换当前会话。要在重启后继续使用远端目标，每次启动已构建的桌面客户端时设置 `TWENTYFOUR_REMOTE_URL` 和 `TWENTYFOUR_AUTH_TOKEN`。

```bash
TWENTYFOUR_REMOTE_URL="http://<host>:24042" TWENTYFOUR_AUTH_TOKEN="replace-with-your-token" pnpm start:electron
```

可以通过命令行参数向 `24h` 传入 URL 和令牌，也可以设置 `TWENTYFOUR_API_URL` 和 `TWENTYFOUR_AUTH_TOKEN` 环境变量。先运行 `workspaces list` 验证连接并查找工作区，再用列表中的 ID 或名称替换 `<id-or-name>`，查看该工作区的窗格状态。

```bash
24h --url "http://<host>:24042" --token "replace-with-your-token" workspaces list
24h --url "http://<host>:24042" --token "replace-with-your-token" --workspace "<id-or-name>" status
```

### 网络接入方式

在私有网络中可使用 Tailscale 或 WireGuard 地址。要让主机上的 Daemon 保持绑定在回环地址，将其端口转发到客户端的空闲回环端口。此示例使用本机端口 `24043` 和 Daemon 端口 `24042`。

```bash
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:24043:127.0.0.1:24042 user@host
```

隧道建立后，设置 `TWENTYFOUR_REMOTE_URL="http://127.0.0.1:24043"` 并启动 Electron。`24h` 使用 `--url "http://127.0.0.1:24043"` 连接。如果 Daemon 要求认证，为 Electron 设置 `TWENTYFOUR_AUTH_TOKEN`，并通过 `--token` 或 `TWENTYFOUR_AUTH_TOKEN` 将同一令牌传给 `24h`。

使用 Caddy 或 Nginx 时，通过 HTTPS 提供端点，并转发 `/ws` 的 WebSocket 升级请求。

## 软件包

| 软件包 | 职责 |
| --- | --- |
| [`@24hours/shared`](packages/shared) | 领域类型、API 与 WebSocket 契约、CLI 预设、团队模板和校验 |
| [`@24hours/daemon`](packages/daemon) | HTTP 和 WebSocket 服务、SQLite、PTY、Git Worktree 及编排 |
| [`@24hours/cli`](packages/cli) | 供 Agent 窗格和外部终端使用的 `24h` 控制客户端 |
| [`@24hours/renderer`](packages/renderer) | 基于 React、Tailwind CSS、Zustand 和 xterm.js 的桌面界面 |
| [`@24hours/electron`](packages/electron) | 原生桌面外壳及 Daemon 连接 |

## 脚本

| 命令 | 用途 |
| --- | --- |
| `pnpm dev`、`pnpm dev:daemon`、`pnpm dev:electron` | 分别以开发模式启动两个组件、仅启动 Daemon 或仅启动 Electron |
| `pnpm start`、`pnpm start:detach` | 在前台或后台启动已构建的应用 |
| `pnpm start:daemon`、`pnpm start:electron` | 仅启动已构建的 Daemon 或 Electron 应用 |
| `pnpm app:start`、`pnpm app:stop`、`pnpm app:restart` | 用 Bash 生命周期脚本在后台启动、停止或重启应用 |
| `pnpm app:restart:ui` | 重启 Electron，保持 Daemon 和 PTY 窗格运行 |
| `pnpm app:status`、`pnpm app:logs` | 查看进程状态或应用日志 |
| `pnpm build` | 构建全部五个软件包 |
| `pnpm typecheck` | 构建 shared 和 daemon，再对五个软件包执行类型检查 |
| `pnpm test` | 构建 shared 后运行 Vitest 测试套件 |
| `pnpm smoke:toolchain` | 在普通 Node、Electron Node 模式和 Electron 主进程中执行实际的 PTY 和 SQLite 操作 |
| `pnpm install:cli`、`pnpm install:skill` | 在本地安装 `24h` 命令或 Agent Skill |
| `pnpm rebuild:electron` | 为 Electron 重新构建 `node-pty` |
| `pnpm package:linux`、`pnpm package:win`、`pnpm package:mac` | 构建并分别打包 AppImage 和 deb、NSIS 和 zip、dmg 和 zip |
| `pnpm clean` | 运行各软件包的清理脚本 |

## 文档

- [架构说明与已验证的工具链](docs/architecture-notes.md)
- [贡献指南](CONTRIBUTING.md)
- [工程手册](AGENTS.md)
- [24hours Agent Skill 与 CLI 参考](skills/24hours/SKILL.md)
- [MIT 许可证](LICENSE)
