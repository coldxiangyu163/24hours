# 把一个研发目标交给 24hours

[English](README.md) · [单项委托](order.json) · [多步计划](plan.json) · [本地演练](demo.mjs)

工作室负责确定优先级。24hours 在一个工作区内负责接单、执行、验收和回传。一个业务编号只交给一个执行方。工作室收到回执后，应查询这张卡的进展，避免另开任务重复实现。

## 先体验一次完整交付

在装好开发依赖的 24hours 源码目录运行以下命令。

```sh
pnpm build
node examples/studio/demo.mjs
```

演练使用临时 Git 仓库、随机本机端口、内存数据库和两个真实伪终端。两个 Node 脚本分别模拟开发和独立评审。首版留下一项失败，退修后错误标题数从 2 降到 1，再降到 0。脚本确认最终提交合入临时仓库，检查审计记录，再清理现场。加 `--json` 可查看完整输入、指标、回执和审计。

示例没有调用真实模型，没有安装全局工具或启动定时任务。临时仓库与运行命令的仓库相互独立。

## 从界面开始

1. 打开侧栏的「交付概览」。可用标题旁的主页按钮把它设为当前主机、当前项目的起始页。在命令面板搜索「交付」也能到达。
2. 选择「新建委托」。确认目标仓库和分支，填写可观察的结果、允许修改的文件、通过条件和必需检查。已有文件可以搜索，尚未创建的文件直接填仓库相对路径。多位开发成员并存时选定其中一人。
3. 如果已经有工作室文件，选择「导入委托」，粘贴或打开 JSON。可先复制当前工作区的模板。补齐目标、唯一业务编号和文件范围，确认选定的成员和命令。
4. 预检会核对输入版本、团队、项目规则和检查配置。确认才会创建任务并尝试派发。另一项任务仍在执行、评审或等待合并时，委托会等待，可在前置工作完成后核对原单并开始。
5. 从「待决事项」处理停止的终端、投递结果未知、退修和要求缺少证据等问题。从「已验收待合并」打开候选版本，核对风险与差异，经原有合并门禁独立确认本地合并。

概览最多核对 40 项未结束委托和 8 个近期计划。点搜索图标进入「委托与计划」，按编号、目标或 `#任务号` 查委托，也可以用完整的步骤编号找到所属计划。列表按接单时间从新到旧分页，包含已归档记录。前置工作仍占用目标时，排队委托不计入执行中。可以派发时，它会进入「待决事项」。暂停中的计划须先恢复，恢复不会自动派发。

![交付概览，使用隔离工作区中的演示数据](../../docs/assets/delivery/home-zh.png)

[查看窄屏下的委托表单](../../docs/assets/delivery/write-order-mobile.png)

## 最小命令行接入

先配置可信 Git 仓库、工作树、可写开发成员、独立评审成员和至少一个必需检查。复制一份 [order.json](order.json)，填入真实目标分支的完整提交号、成员编号、检查编号和精确文件路径。认证信息放在现有 CLI 环境，不能填进文档。

```sh
24h resources -w "$WORKSPACE_ID" --json
24h orders import --file order.json -w "$WORKSPACE_ID" --json
24h orders show studio.checklist.001 -w "$WORKSPACE_ID"
24h orders show studio.checklist.001 -w "$WORKSPACE_ID" --json > receipt.json
node examples/studio/check-receipt.mjs order.json "$WORKSPACE_ID" < receipt.json
```

把示例中的业务编号替换成文件里的 `externalId`。接单和复核使用同一守护进程、同一工作区。同一编号重复导入相同内容会返回旧单，变更内容会报冲突。任务被删除后，在工作区仍存在的前提下，原编号不会重新建卡。

离线工具退出码 0 表示所给记录的验收证据齐全，2 表示尚未通过，1 表示输入无效或记录冲突。若有上一份原始回执，可把它作为第三个参数传入，拒绝较旧或互相矛盾的记录。离线工具不能判断两份文件之外是否又有新提交，执行操作前应重新查询。

## 怎样读回执

| 事实 | 核对内容 |
| --- | --- |
| 交给了谁 | `workspaceId`、`externalId`、`taskId`、`owner` 和 `attemptId`。退修会换轮次，原轮次进入 `history`。 |
| 是否送达 | `delivery` 记录终端状态，`waitingFor` 指出需要处理的成员。写入结束后仍须等待 `receivedAt`。 |
| 是否交付 | `execution`、`candidateSha`、`currentHeadSha` 和 `artifacts`。候选提交与工作树当前版本不符时，旧批准不能放行。 |
| 是否符合目标 | `acceptance`、`verification`、`measurements`、`reviewers`、`synthesis`、`requirements` 和 `appliedRules`。所有必需证据都要覆盖同一候选版本。 |
| 是否仍有风险 | `risks` 是提交人声明的未覆盖事项。查看 `blockers` 和 `next`，只对当前轮次使用允许的 `actions`。 |
| 是否已经合入 | `accepted` 与 `merged` 分别记录。压缩合并和普通合并可以产生不同提交。核对 `mergeReceipt.headSha`、`targetBefore` 和 `mergedSha`，不要凭分支名称推断。 |

### 失败时的处理顺序

- 先用 `orders show` 查原编号。响应丢失不代表没有执行。未知结果需要核实原终端、工作树和活动记录，不宜直接重发。
- 指定开发成员用 `24h orders ack` 签收，提交到任务工作树后用 `24h orders submit` 报告完整 HEAD、说明和未覆盖风险。指定评审使用 `24h orders review` 报告独立证据。具体参数见 [角色说明](../../skills/24hours/SKILL.md#external-work-orders)。
- 双审要求所有配置的评审席位。多席位顾问汇总模式还需要明确指定 `advisorPaneId`，独立评审全部通过后才会请求汇总。自适应工作区仍受原有版本决策约束。
- 仅当某位评审的原请求明确未送达、回执给出 `canRedeliver` 时，才可通过 `orders retry-review` 按原交接编号单独补发。
- 退修用 `orders retry`，必要时明确改派。候选分支已变化时，先看差异，再用 `--sha` 传入核对过的当前提交。只换提交号但文件内容不变会暂停验收。
- 出现 `humanActions` 后自动协调应停止。负责人可以按当前提交归档并保留工作树，或说明理由后单独授权一次追加尝试。角色终端不能自行授权。追加尝试不会免除任何检查。

## 从单项到多步

[计划示例](plan.json) 每步都有独立的业务编号、负责人、文件范围、评审和验收条件。`dependsOn` 填前置步骤编号，起始步骤填空数组。共享文件的步骤要写清依赖，避免覆盖彼此的工作。

```sh
24h plans check --file plan.json -w "$WORKSPACE_ID" --json
24h plans import --file plan.json -w "$WORKSPACE_ID" --json
24h plans show studio.titles -w "$WORKSPACE_ID" --json
```

预检不会建卡或运行检查。默认手动推进。确认本地合并后，读取 `nextStepId` 和 `expectedBaseSha`，用 `24h plans advance <计划编号> <步骤编号> --sha <输入提交>` 继续。只有在导入时显式设置 `autoAdvanceOnMerge: true`，匹配的本地合并事件才会触发下一步。暂停期间错过的合并不会在恢复或重启时自动重放。计划推进无需另设轮询任务。

## 能力与边界

- 可选[修前测量](README.md#measured-regression)要求工作区检查输出唯一的 `24H_METRIC <指标名> <数值>` 行。只有输入版本不达标才会派发。候选版本需要检查本身成功且数值达标。冻结的测试文件不能位于授权范围内。Git 范围核对涵盖中间提交，但不能限制外部进程实际可以读写的位置。只连接可信仓库和检查程序。
- [团队建议](README.md#read-local-team-capacity)使用本地负载、声明的技能、上报额度窗口和最近 50 份委托的退修记录。没有读取计费账户，也不会自动改用其他服务商。未上报的额度保持未知，已过期或耗尽的资料在更新前不会获推荐。
- 「项目记忆」可保存决策、失败原因或明确可复用的规则。只有文件范围匹配且仍有效的规则会进入后续委托。关联文件变化后先复核，业务条件由人判断。使用 `24h memory` 和 `24h memory archived` 只读查询。
- 「委托审计」或 `24h delivery --since 168 --json` 分开统计投递、签收、交付、协调操作、人工授权和本地合并。统计包含所选周期内的已记录事件，明细返回最近 80 条。`partialWindow` 表明未覆盖整个周期。这些记录不能证明进程持续在线，也不能推断模型实际执行次数或已经连续七天无需人接手。
