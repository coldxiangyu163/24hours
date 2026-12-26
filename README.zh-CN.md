# 24hours

[English](README.md) | 简体中文

**本地优先（Local-First）的自治多 Agent 研发小队治理工作台** —— 异构单/双审、Advisor 汇总裁决、SHA 绑定本地 Merge Gate、硬禁 `git push`、0-Token 巡检、Advisor Watchdog 与 Draft Shield。

[MIT 许可证](LICENSE) · [CI](.github/workflows/ci.yml) · [发布流水线](.github/workflows/release.yml) · [变更日志](CHANGELOG.md) · [安全策略](SECURITY.md) · [参与贡献](CONTRIBUTING.md)

**Linux (x64)：已验证** · **macOS (arm64) 与 Windows (x64)：CI 验证通过并提供预编译安装包**

---

<p align="center">
  <img src="docs/assets/demo-overnight-governance.gif" alt="24hours 完整闭环演示：常驻分屏终端、硬禁 git push 护栏、异构双审、SHA 绑定本地 Merge Gate、0-Token 巡检与 Morning Digest 战报" width="100%" />
</p>

<details>
<summary><strong>高清截图预览：工作台与 Merge Gate · 治理看板 · Morning Digest 战报 · 移动端远程 Web UI</strong></summary>

<br />

| 常驻分屏终端与 SHA 绑定 Merge Gate | 5 状态研发治理看板 |
| :---: | :---: |
| ![常驻分屏终端、硬禁 git push 护栏与 SHA 绑定 Merge Gate](docs/assets/workbench-panes-merge-gate.png) | ![研发治理看板：巡检发现、评审进度与待合并卡片](docs/assets/kanban-governance-board.png) |

| Morning Digest 自治战报与 0-Token 巡检 | Opt-in 移动端远程 Web UI（Merge Gate） |
| :---: | :---: |
| ![Morning Digest 过夜交付战报与 0-Token 静默率](docs/assets/patrols-morning-digest.png) | <img src="docs/assets/mobile-web-merge-gate.png" alt="移动端响应式 Web UI 展示 SHA 绑定 Merge Gate 审批" width="240" /> |

</details>

---

## 为什么选择 24hours？

目前主流的多 Agent 编程工具大致分为两类：
- **平行会话驾驶舱**（如 Orca、Herdr、T3 Code）：擅长在同一界面内并发启动、监控并手动切换多个交互会话。
- **Push-first PR 车队平台**（如 Orchestrator.inc 与各类云端 PR 执行器）：擅长按任务拉起一次性 Worker，直接 `git push` 开 PR 并依托远端 GitHub CI / PR 评论完成迭代。

**24hours** 刻意选择了另一条**零账号、零云中继、纯本地优先（Local-First）**的治理路线：在你的本机或私有 SSH 主机上维持一支**常驻分权小队**，环境级硬禁所有 Agent 推送远端，在本地完成确定性校验、异构双审与精确 SHA 合并门禁，把 `git push` 永久留给人类亲自确认。

| 对比维度 | 平行会话驾驶舱（如 Orca / Herdr / T3 Code） | Push-first PR 车队（如 Orchestrator.inc） | 24hours 研发小队治理工作台 |
| --- | --- | --- | --- |
| 核心模型 | 多会话并发与人工快速切换 | 按任务拉起一次性 Worker，围绕远端 GitHub PR / CI 闭环 | **常驻固定角色小队**（`Dev` / `Review A` / `Review B` / `Advisor`）持续保留上下文并走本地状态机（`inbox` → `active` → `review` → `ready` → `done`） |
| 账号、云与远端依赖 | 本地优先或可选云同步 | 移动端、远程主机与云端 Worker 依赖账号/中继；强绑定 GitHub PR 流程 | **100% 零账号、零云中继、零遥测**；无需 GitHub 远端亦可完整离线/内网运转（可选自托管 SSH 与 Cookie Web UI） |
| 合并与推送安全边界 | 由人或 Agent 直接执行 Git 操作 | Worker 直接推送分支并创建/更新远端 PR | **环境级硬禁 `git push`**（PATH shim）+ SHA 绑定**本地 Merge Gate**；所有受管窗格双层永久禁 `git push` 与 `24h tasks pr` |
| 评审与裁决机制 | 主要依赖人工逐个检查会话结果 | 自动化 PR Reviewer 评论与 CI 失败回流 | 确定性**异构单/双审**（`single`、`dual_consensus`、`advisor_synthesizes`）、有界轮次、Advisor 升级仲裁与 **Draft Shield**（15 秒人工输入保护） |
| 适用场景与后台巡检 | 编程会话与人工触发 | 软件 PR 流水线与事件回流 | **编程 + 非编程多角色流水线通吃**（文档、编辑审校、研究等，经由 [`.24hours/workspace.json`](examples/README.md) 声明）+ **0-Token 巡检** + **Morning Digest** |

---

## 核心能力

- **离开后接手工作**。从任务看板或命令面板打开「自治战报」，先查看当前需要输入、核对要求或检查交接的事项，再看指定时段内的合并和巡检记录。点击事项可回到对应任务或终端。
- **在原任务上跟进反馈**。在「概览」中追加必须满足的要求或普通建议。保存后可选择转交给顾问或开发成员。每条要求的结论和证据绑定到具体提交，候选提交更新后须重新核对。自适应评审还会展示顾问的裁决理由和适用提交。
- **异构多 CLI 研发小队与自动搭配推荐**：在同一工作区按角色混搭不同编码 CLI 与模型，内置 **8 种适配器**（`claude`、`codex`、`gemini`、`opencode`、`agy`、`omp`、`pi` 及可配置 `shell`）与 **4 套团队模板**（`squad-3pane`、`squad-4pane-dual-review`、`squad-2pane`、`squad-solo`）；新建工作区时会自动探测本机已安装 CLI，为 Dev / Review / Advisor 推荐异构组合。
- **常驻 PTY 窗格与并排伴读工作台**：由 Daemon 持有长生命周期 `node-pty` 会话，刷新或重启 UI 不丢上下文，并借助 `@xterm/headless` 快照按尺寸精准回放；在终端旁随时打开**变更**、**文件**（三端路径校验浏览）与**合并门禁**。内置 **11 套主题**（9 套深色：`everforest-dark`、`tokyo-night`、`catppuccin-mocha`、`nord`、`gruvbox-dark`、`graphite`、`moss`、`dark`、`obsidian`；2 套浅色：`light`、`everforest-light`），支持界面/终端字号独立调节与中英双语（`en` / `zh-CN`）对称切换。
- **SHA 绑定本地 Merge Gate 与精简合并提交信息**：每个任务在独立 Git Worktree 中隔离开发；校验结果、评审结论与合并批准全部绑定到精确分支 HEAD SHA。Merge Gate 自动生成精简、单行、技术型的推荐合并提交信息（当任务标题过长、包含多行或偏口语化时给出非阻塞提示），并支持合并前直接内联编辑或一键重置，再执行仅本地的 `merge` / `squash` / `ff-only` 合并。
- **硬禁 `git push` 与人工显式 GitHub PR 导出**：所有受管窗格（包括 Dev、Review 与 Advisor）默认硬禁 `git push`（`blockGitPush` 默认 `true`），并在 CLI 与 Daemon API 双层永久禁止调用 `24h tasks pr`。需要推送远端提 PR 时，由人工在桌面端 Merge Gate 或外部终端显式执行 `24h tasks pr --confirm-push`。
- **声明式 `.24hours/workspace.json` 蓝图与 `repoConfigTrusted` 安全审核**：将团队拓扑、`verifyCommands` 与 `patrols` 沉淀在仓库 `<repo>/.24hours/workspace.json` 中（可直接复制 [`examples/`](examples/README.md) 模板）。克隆陌生仓库时默认 fail-closed（`repoConfigTrusted: false`）：仅读取安全布局元数据，任何可执行命令、提示词覆盖、放宽 `blockGitPush` 或后台巡检均保持暂停，直到人工确认信任后才生效。
- **0-Token 巡检、Advisor Watchdog、出站 Webhook 与 Morning Digest 战报**。内置 **9 套 0-Token 巡检预设**，覆盖 GitHub Issue 标签巡检、仅告警的 GitHub 新 Issue 和新 PR 雷达、基于 `agent-review` 的 PR 只读初审、CI 失败监控、Git 工作树监控、脚本探针、HTTP 探针与 TODO 检查。巡检状态无变化时消耗零模型 token。支持 5 种出站 Webhook 模板（`generic`、`slack`、`discord`、`feishu`、`telegram`）、守护式 **Advisor Watchdog** 与 **Draft Shield**，以及一键生成并推送过夜交付战报的 `24h digest`。
- **内置 SSH 远程主机管理与 Opt-in 远程 Web UI**：桌面端内置远程主机管理（支持导入 `~/.ssh/config` 主机并自动维护 SSH 端口转发隧道，或直连远端 Daemon URL），也支持显式开启安全加固的远程/移动端 Web UI（`TWENTYFOUR_ENABLE_WEB_UI=1` + 强制 `TWENTYFOUR_AUTH_TOKEN`）。

---

## 安装与快速开始

### 方式一：预编译三端安装包与一键安装脚本

通过 [`.github/workflows/release.yml`](.github/workflows/release.yml) 发布的版本提供三端安装包与 `SHA256SUMS.txt` 校验清单：

- **Linux (`x64`)**：`.AppImage`、`.deb`
- **macOS (`arm64`)**：`.dmg`、`.zip`
- **Windows (`x64`)**：`.exe`（NSIS 安装器）、`.zip`

可通过远端单行命令自动下载并校验 SHA-256（也可在本地克隆仓库后直接执行脚本）：

```bash
# Linux / macOS — 远端一键安装
curl -fsSL https://raw.githubusercontent.com/coldxiangyu163/24hours/main/scripts/install.sh | bash

# 或在本地仓库目录执行（加 --dry-run 可仅预览解析出的下载地址而不写入磁盘）
bash scripts/install.sh --version latest
# 常用参数：--format deb | AppImage | dmg | zip，--repo <owner/repo>
```

```powershell
# Windows PowerShell — 远端一键安装
irm https://raw.githubusercontent.com/coldxiangyu163/24hours/main/scripts/install.ps1 | iex

# 或在本地仓库目录执行（加 -DryRun 可仅预览解析出的下载地址）
.\scripts\install.ps1 -Version latest
# 常用参数：-Format exe | zip，-Repo <owner/repo>
```

> **macOS 未签名安装包首次解锁说明**：当前预编译 macOS 安装包尚未进行 Apple 公证签名。如首次打开 `24hours.app` 被 Gatekeeper 拦截，请执行一次以下命令移除隔离属性后重新打开（或右键点击 → **打开**）：
>
> ```bash
> xattr -cr "/Applications/24hours.app"
> ```

### 方式二：从源码构建运行

环境要求：Git、Node.js `>= 24`（[`.nvmrc`](.nvmrc) 固定为 `24.21.0`）、pnpm `>= 10.26.0`（CI 使用 `12.11.2`）。在 macOS 上，`pnpm install` 会从源码编译打过补丁的 `node-pty`，还需要 C++ 工具链（Xcode Command Line Tools：`xcode-select --install`）和 Python 3，原因见[架构说明](docs/architecture-notes.md)。本机配置至少一个编码 CLI，或先以 `shell` 适配器体验。

```bash
pnpm install
pnpm build
pnpm start
```

1. 点击**新建工作区**，填写**工作区名称**与目标 **Git 仓库路径**。
2. 确认**团队模板**与自动推荐的异构 CLI 分配（若只需单个终端体验，可选**单 Dev 终端** + **交互式 Shell**）；若仓库带有 `.24hours/workspace.json`，按需审阅并确认信任。
3. 勾选**立即启动终端**，点击**创建并启动团队**，通过顶栏 **+ 任务**创建首个任务。

开发调试运行 `pnpm dev`；在 Linux/macOS 后台启动已构建应用可运行 `pnpm app:start`（`bash scripts/24hours.sh start`）。

---

## `24h` 命令行与 Agent Skill

在本地安装 `24h`（链接至 `~/.local/bin/24h`）并同步标准 [24hours Agent Skill](skills/24hours/SKILL.md) 到检测到的 Agent 技能目录：

```bash
pnpm install:cli
pnpm install:skill
```

所有受管窗格均已自动注入 `24h` 到 `PATH` 及作用域环境变量（`TWENTYFOUR_API_URL`、`TWENTYFOUR_WORKSPACE_ID`、`TWENTYFOUR_PANE_ID`、`TWENTYFOUR_HOOK_TOKEN`）。常用命令：

```bash
# 查看团队与适配器状态
24h status
24h adapters
24h read dev --lines 80

# 精简查看任务看板（在多任务场景下大幅节省 Agent token）
24h tasks list --limit 20 --compact
24h tasks show '#1'

# SHA 绑定本地 Merge Gate（自动推荐技术型提交信息，也支持自定义覆盖）
24h tasks merge-preview '#1'
24h tasks merge '#1' --sha <headSha> --cleanup
24h tasks merge '#1' --sha <headSha> --strategy squash --message "feat(auth): preserve OAuth redirect query"

# 人工显式导出 GitHub PR（仅限外部终端执行；所有受管窗格硬禁）
24h tasks pr-preview '#1'
24h tasks pr '#1' --remote origin --base main --confirm-push

# Morning Digest 过夜交付战报与出站 Webhook
24h digest --since 12
24h digest --since 12 --send
24h webhooks list
```

完整命令与参数说明见 [skills/24hours/SKILL.md](skills/24hours/SKILL.md)。

---

## 声明式工作区蓝图（`.24hours/workspace.json`）

可直接将 [`examples/`](examples/README.md) 中的蓝图复制到任意仓库，版本化沉淀团队角色、校验命令与巡检规则：

```bash
mkdir -p /path/to/your-repo/.24hours
cp examples/dual-review-engineering/workspace.json /path/to/your-repo/.24hours/workspace.json
```

内置蓝图示例：
- [`examples/dual-review-engineering/workspace.json`](examples/dual-review-engineering/workspace.json) — 4 窗格异构双审研发小队（`Dev`、`Advisor`、`Review A`、`Review B`）+ `verifyCommands` + `git_status` 巡检
- [`examples/lightweight-solo-verify/workspace.json`](examples/lightweight-solo-verify/workspace.json) — 2 窗格轻量 `Dev` + 独立 `Review` 小队
- [`examples/editorial-content-review/workspace.json`](examples/editorial-content-review/workspace.json) — 4 窗格文档/内容编辑审校小队（`Writer`、`Managing Editor`、`Fact Checker`、`Style Editor`）

完整字段说明与 `repoConfigTrusted` 安全模型请查阅 [`examples/README.md`](examples/README.md)。

---

## 远程主机、SSH 隧道与 Opt-in 远程 Web UI

Electron 桌面端与 `24h` CLI 既可连接本机 Daemon，也可连接 24/7 运行的远端主机（仓库与编码 CLI 运行在远端 Daemon 宿主机上）。

### 内置 SSH 远程主机管理（Electron）

在**设置与环境 → 服务与远程**（或侧栏主机切换入口）中即可直接管理多台远程主机：支持直连 HTTPS/HTTP 地址 + Bearer 令牌，也支持**内置 SSH 端口转发**（自动解析导入 `~/.ssh/config` 主机并维护断线重连）。

### 独立远端 Daemon 与 Opt-in 远程 Web UI

Daemon 默认仅监听 `127.0.0.1:24042` 并仅暴露 `/api/*` 与 `/ws`（访问 `/` 返回 `404 WEB_UI_DISABLED`）。绑定到非回环网卡时务必设置强口令 `TWENTYFOUR_AUTH_TOKEN`：

```bash
# 仅启动远端 Daemon API
TWENTYFOUR_HOST=0.0.0.0 TWENTYFOUR_AUTH_TOKEN="replace-with-strong-token" pnpm start:daemon

# 显式开启加固版远程 / 移动端 Web UI（非回环绑定强制要求 TWENTYFOUR_AUTH_TOKEN）
TWENTYFOUR_HOST=0.0.0.0 TWENTYFOUR_ENABLE_WEB_UI=1 TWENTYFOUR_AUTH_TOKEN="replace-with-strong-token" pnpm start:daemon
```

验证健康检查与鉴权生效：

```bash
daemon_url="http://<host>:24042"
daemon_token="replace-with-strong-token"
curl -fsS "$daemon_url/api/health"
curl -sS -o /dev/null -w '%{http_code}\n' "$daemon_url/api/workspaces"                                        # 预期 401
curl -sS -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $daemon_token" "$daemon_url/api/workspaces" # 预期 200
```

如需在不开放远端端口的前提下手动转发，可建立 SSH 回环隧道（`ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:24043:127.0.0.1:24042 user@host`），再以 `TWENTYFOUR_REMOTE_URL="http://127.0.0.1:24043"` 启动 Electron 或使用 `24h --url "http://127.0.0.1:24043"`。部署在 Nginx、Caddy、Tailscale Serve 或 Cloudflare Tunnel 后方时，请设置 `TWENTYFOUR_TRUST_PROXY=1` 并转发 `/ws` 的 WebSocket 升级请求；Cookie / CSRF / CSP 加固细节见 [docs/architecture-notes.md](docs/architecture-notes.md#remote-hosted-web-ui-opt-in)。

---

## 软件包与常用脚本

| 软件包 | 职责 |
| --- | --- |
| [`@24hours/shared`](packages/shared) | 领域类型、API 与 WebSocket 契约、CLI/巡检/团队预设、合并提交信息工具与校验 |
| [`@24hours/daemon`](packages/daemon) | 本地优先 HTTP/WebSocket Daemon、`node:sqlite`、`node-pty`、Git Worktree、Merge Gate、PR 导出、Webhook、巡检与编排引擎 |
| [`@24hours/cli`](packages/cli) | 供受管 Agent 窗格与外部终端使用的 `24h` 控制客户端 |
| [`@24hours/renderer`](packages/renderer) | 基于 React、Tailwind CSS v4、Zustand 与 xterm.js 的 UI（11 套主题与中英双语 i18n） |
| [`@24hours/electron`](packages/electron) | 原生桌面外壳、内置 SSH 远程主机管理、系统托盘、菜单与崩溃恢复 |

| 命令 | 用途 |
| --- | --- |
| `pnpm dev`、`pnpm dev:daemon`、`pnpm dev:electron` | 分别以开发模式启动全部组件、仅 Daemon 或仅 Electron |
| `pnpm start`、`pnpm start:detach` | 在前台或后台启动已构建的 Daemon 与 Electron |
| `pnpm app:start`、`pnpm app:stop`、`pnpm app:restart`、`pnpm app:restart:ui` | 通过 `scripts/24hours.sh` 管理后台桌面进程生命周期 |
| `pnpm typecheck`、`pnpm test`、`pnpm test:win`、`pnpm build` | 标准 5 包验证门禁（`test:win` 面向 Windows 测试子集） |
| `pnpm smoke:toolchain` | 在普通 Node、Electron Node 模式与 Electron 主进程中验证真实 PTY 与 `node:sqlite` |
| `pnpm install:cli`、`pnpm install:skill` | 安装 `24h` 至 `~/.local/bin/24h` 并在本地链接 Agent Skill |
| `pnpm package:linux`、`pnpm package:mac`、`pnpm package:win` | 通过 `electron-builder` 打包三端桌面安装产物 |

---

## 致谢与灵感来源（Acknowledgments & Inspiration）

24hours 立足于繁荣的开源生态，并在终端工艺、工作区交互与多 Agent 协作体验上深受以下优秀项目启发：

- **[Ghostty](https://github.com/ghostty-org/ghostty)** — 在终端排版、配色协调与低延迟原生手感上的标杆实践。
- **Herdr**、**Orca**、**T3 Code** 与 **Orchestrator.inc** — 在多 Agent 会话驾驶舱、Worktree 体验与车队编排上的前沿探索，促使我们更清晰地聚焦零云端、纯本地优先的研发治理闭环。
- **[xterm.js](https://github.com/xtermjs/xterm.js)** 与 **[node-pty](https://github.com/microsoft/node-pty)** — 可靠的终端仿真、无头屏幕快照回放与跨平台 PTY 会话基座。
- 以及 Electron、SQLite、Vite 与各大编码 CLI 社区（`claude`、`codex`、`gemini`、`opencode`、`agy`、`omp`、`pi`）。

---

## 文档与社区

- [架构说明与已验证工具链](docs/architecture-notes.md)
- [产品走查、设计取舍与验收路径](docs/product-evolution.zh-CN.md)
- [工作台体验走查与改进清单](docs/ux-walkthrough.md)
- [声明式工作区蓝图（`examples/`）](examples/README.md)
- [24hours Agent Skill 与 `24h` 命令行参考](skills/24hours/SKILL.md)
- [工程手册（`AGENTS.md`）](AGENTS.md)
- [贡献指南](CONTRIBUTING.md)
- [安全策略](SECURITY.md)
- [变更日志](CHANGELOG.md)
- [MIT 许可证](LICENSE)
