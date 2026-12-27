# 24hours

[English](README.md) | 简体中文

**把任务交给常驻的开发和评审终端，回来时直接处理需要你决定的事。** 24hours 在本机或自有主机上运行。每项任务都能追溯到接收人、工作树、反馈和评审过的提交。

[MIT 许可证](LICENSE) · [CI](.github/workflows/ci.yml) · [发布流水线](.github/workflows/release.yml) · [变更日志](CHANGELOG.md) · [安全策略](SECURITY.md) · [参与贡献](CONTRIBUTING.md)

桌面平台覆盖 Linux x64、macOS arm64 和 Windows x64，另可按需开启自托管 Web 界面。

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

假设你让一个开发成员修复断线后丢失草稿的问题，随后又补了一条要求，恢复内容时也要恢复光标位置。离开一段时间后，你可以从「全部待处理」打开这条要求，核对实现和评审对应的提交，再决定是否本地合并。

| 你想知道什么 | 在哪里看 |
| --- | --- |
| 团队交付了什么？ | 从侧栏或命令面板打开「交付概览」。近期合并、已验收待合并、待决事项和团队资源分开显示。标题旁的主页按钮可以把它设为此项目在当前设备上的起始页。 |
| 哪个项目需要我？ | 多个工作区共用一个侧栏入口「全部待处理」。也可在命令面板搜索「待办」。可以按委托或步骤编号查找。从计划、任务或终端返回时，保留筛选和阅读位置。 |
| 刚才写到哪里了？ | 在命令面板搜「草稿」，按项目和已保存的任务标题找回当前窗口的草稿。长任务写到一半，可以点「另建任务」先记一条急事。 |
| 消息发给谁、送到了吗？ | 创建时可选具体成员。终端上的队列数字可打开「投递队列」。尚未开始写入的单条消息可以撤回，其他消息和工作树会保留。 |
| 看到的是哪份代码？ | 在伴读栏选择任务工作树。文件、搜索、变更和提交历史使用同一目录。选择「跟随」可以回到终端所在目录。 |
| 这次提交满足追加要求了吗？ | 打开任务「概览」查看原话、结论和证据。要求和建议分开记录。候选提交变了，先前的要求需要重新核对。 |
| 计划卡在哪一步？ | 展开「交付证据」，查看还在等谁、哪些要求需要补证据、谁批准了当前提交。已合并计划会同时显示交付版本与核对时的主仓状态。 |
| 最终合入了什么？ | 在已完成任务的「变更与合并」里，核对候选提交、合并前目标提交和合并结果。选择「复制交付摘要」可以带走分支、提交号和合入时的核对结果。 |
| 这段时间发生了什么？ | 从看板、巡检页或命令面板打开「自治战报」，查看所选时段的合并、评审和巡检活动。 |

## 核心能力

- **常驻团队。** 在同一工作区组合 Dev、Review、Advisor。支持 `claude`、`codex`、`gemini`、`opencode`、`agy`、`omp`、`pi` 和交互式 `shell`。内置四种团队模板，可在不同角色之间混用 CLI 和模型。
- **本地评审与合并。** 支持单审、双审共识、顾问汇总与自适应评审。核对提交 SHA、校验结果及反馈证据后，使用 `merge`、`squash` 或 `ff-only` 在本地合并。受管终端默认启用 `git push` 保护。导出 GitHub PR 需要单独的人工作业和推送确认。
- **连续工作。** 后台服务持有终端会话，刷新界面后可以继续工作。输入保护会推迟自动交接。支持 11 套主题、中英双语和独立的界面、终端字号。
- **仓库配置。** [工作区蓝图](examples/README.md)可以复用团队、校验和巡检设置。对陌生仓库，可以先创建工作区，保留可执行设置的暂停状态，再通过「查看配置」核对文件。
- **后台巡检。** 9 种内置预设覆盖 GitHub Issue 和 PR、CI、Git 工作树、命令、HTTP 与 TODO。未发生变化时无需调用模型。可按需启用顾问自动唤醒和 Webhook 通知。
- **远程访问。** 桌面端支持 SSH 隧道和直连自有主机。Web 界面默认关闭。工作台本身无需云账号，所选择的编码客户端或外部集成可能需要自己的账号和网络连接。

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

源码构建和测试支持路径中的中文、空格和 `#`。遇到 URL 分隔符时，Vite 使用临时目录链接并在进程退出时移除。此时系统临时目录的路径应不含 `#` 和 `?`。构建后可用 `node packages/cli/bin/24h.mjs --help` 检查本地命令，无需全局安装。

1. 首次打开时，核对仓库和终端所在的主机。在网页或 SSH 会话中输入该主机上的 Git 仓库路径。检查识别出的分支。若检查失败，可「重新检查」，已填内容会保留。
2. 核对团队模板与终端列表。未检测到编码 CLI 时，可以「只用一个终端」手动工作，安装 CLI 后再「重新检测」。Shell 不会自动接收看板生成的任务文字。
3. 创建工作区后，点击顶栏「+ 任务」，写下目标和验收条件。选择接收人，或「仅保存到待分配」。同一角色有多名成员时，在「更多选项」中指定接收人。
4. 回来时打开「全部待处理」。如果投递结果不明，先检查终端记录，再选择「标为已核对」。这只会移除该主机上的这条提醒。可从任务「动态记录」打开回执并撤销核对。

**中途离开时**，建卡可选「稍后继续」。编辑反馈、证据或评审文字时，选择「保留草稿并离开」。这些草稿只在当前窗口或标签页的会话内保存。存储不可用时，刷新前请先保留文字。退出网页登录会清除当前标签页里的应用草稿。

**评审时**，核对提交并明确选择结论。要求修改时可决定是否通知开发成员。没有负责人且有多名开发成员时，默认仅记录结论。若连接中断，先「核对回执」，避免重复记录评审或发送消息。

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

# 只读检查待办、指定终端的队列和单条回执。将 hof_... 换成实际交接 ID。
24h workspaces attention
24h workspaces attention --json  # 包含跨工作区待处理的委托和计划编号
24h panes queue dev
24h receipt hof_... --json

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

同一角色有多个终端时，使用具体的终端 ID 查询队列。`writing` 表示仍在写入文字或回车，`delivered` 表示终端写入完成，任务进度和评审结论另行记录。`unconfirmed` 需要先检查终端，避免重复发送。`deliveryCheckedAt` 记录人工核对时间。

完整命令与参数说明见 [skills/24hours/SKILL.md](skills/24hours/SKILL.md)。

---

## 研发委托与独立验收

在「交付概览」选择「新建委托」，填写目标、允许修改的文件、通过条件和工作区检查，确认开发与独立评审成员。「导入委托」接受工作室的单项委托或多步计划。回执会列出输入版本、实测结果、未覆盖风险和实际本地合并状态。

选择「新建计划」可以把清单拆成步骤，逐步设置文件范围、检查、负责人和依赖。确认只会创建首个任务。自动推进默认关闭。每步可以填写多条通过条件。需要量化修复效果时，指定基准测试文件、指标和目标值，先复现，再验证。

完成后从计划打开「交付证据」。压缩合并时，已评审的候选提交和最终进入主仓的提交号通常不同。下一步沿用实际合并结果。如果目标分支又有提交、主仓有未提交的文件或当前检出了其他分支，界面会标明差异。

[查看计划编辑器](docs/assets/delivery/plan-editor.png) · [交付证据示例](docs/assets/delivery/plan-evidence-zh.png) · [手机版](docs/assets/delivery/plan-evidence-phone.png)

[中文接入与恢复指南](examples/studio/README.zh-CN.md) · [委托模板](examples/studio/order.json) · [计划模板](examples/studio/plan.json) · [查看界面](docs/assets/delivery/home-zh.png)

从源码构建后，运行 `node examples/studio/demo.mjs` 可以在临时 Git 仓库中演练一次退修、独立评审与本地合并。两个脚本通过真实终端交接，无需模型账号或用户项目。

先把 `ORDER_ID` 和 `WORKSPACE_ID` 设为委托的业务编号和工作区编号，再查询回执与近七天的记录。

```sh
24h orders show "$ORDER_ID" --json -w "$WORKSPACE_ID"
# 多步计划另设 PLAN_ID，按计划编号读取所有已建卡步骤的回执
24h plans evidence "$PLAN_ID" --json -w "$WORKSPACE_ID"
24h delivery --since 168 --json -w "$WORKSPACE_ID"
24h delivery --since 168 --issues --json -w "$WORKSPACE_ID"
```

七天查询仅汇总已记录的事件。结合 `partialWindow`、未覆盖风险和未知结果核对实际情况，不据此判定已连续七天无人值守。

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
