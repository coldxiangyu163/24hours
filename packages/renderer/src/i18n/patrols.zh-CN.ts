import type { PATROLS_EN } from './patrols.en';

export const PATROLS_ZH_CN: Record<keyof typeof PATROLS_EN, string> = {
  // Header
  'patrols.header.title': '24h 巡检与触发器',
  'patrols.header.subtitle':
    '默认静默 · 无变化时零 Token 消耗 — 基于 SHA-256 输出哈希去重。',
  'patrols.header.newPatrol': '新建巡检',
  'patrols.header.inboxFindings': '{count} 条待分拣发现',
  'patrols.header.inboxFindingsTitle': '前往任务看板待分配列处理巡检发现',

  // 4-Stat ROI Ribbon
  'patrols.stats.quietRate': '零 Token 静默率',
  'patrols.stats.ticksQuiet': '{quiet}/{total} 次静默',
  'patrols.stats.agentWakes': 'Agent 唤醒',
  'patrols.stats.triggered': '次触发',
  'patrols.stats.activePatrols': '启用巡检',
  'patrols.stats.enabled': '已启用',
  'patrols.stats.health': '运行健康',
  'patrols.stats.failingCount': '{count} 项异常',
  'patrols.stats.errorTickSingle': '{count} 次出错',
  'patrols.stats.errorTickPlural': '{count} 次出错',
  'patrols.stats.allNominal': '全部正常',
  'patrols.stats.notConfigured': '未配置',

  // Compact outcome labels (cards & run ledger pills)
  'patrols.outcome.quiet': '静默 · 0 tok',
  'patrols.outcome.triggered': '已触发',
  'patrols.outcome.error': '出错',
  'patrols.outcome.skipped': '跳过 · 去重',
  'patrols.outcome.never': '尚未运行',
  'patrols.outcome.unknown': '未知',

  // Filters
  'patrols.filter.all': '全部',
  'patrols.filter.triggered': '已触发',
  'patrols.filter.quiet': '静默',
  'patrols.filter.error': '异常',
  'patrols.filter.deletedPatrol': '已删除（{id}）',

  // Configured Patrols section
  'patrols.configured.heading': '已配置巡检',
  'patrols.configured.emptyTitle': '尚未配置 24h 巡检',
  'patrols.configured.emptyDesc':
    '添加 Issue 轮询、健康检查命令或 Git 工作区监控。巡检在输出真正变化前保持静默。',
  'patrols.configured.emptyCta': '创建第一个巡检',

  // Patrol Card
  'patrols.card.disableAria': '禁用 {name}',
  'patrols.card.enableAria': '启用 {name}',
  'patrols.card.disableTitle': '禁用巡检',
  'patrols.card.enableTitle': '启用巡检',
  'patrols.card.copyProbeTitle': '复制探测命令或 URL',
  'patrols.card.copyProbeAria': '复制 {name} 的探测命令',
  'patrols.card.everyInterval': '每 {interval}',
  'patrols.card.dedupWindow': '去重 {window}',
  'patrols.card.lastRunTooltip': '{outcome} · 上次运行：{time}',
  'patrols.card.noRunsTooltip': '尚无运行记录',
  'patrols.card.editAria': '编辑 {name}',
  'patrols.card.editTitle': '编辑巡检',
  'patrols.card.deleteAria': '删除 {name}',
  'patrols.card.deleteTitle': '删除巡检',
  'patrols.card.run': '运行',
  'patrols.card.running': '运行中…',

  // Recent Patrol Runs ledger
  'patrols.runs.heading': '近期巡检记录',
  'patrols.runs.filterByOutcomeAria': '按结果筛选运行记录',
  'patrols.runs.filterByPatrolAria': '按巡检项筛选运行记录',
  'patrols.runs.allPatrols': '全部巡检',
  'patrols.runs.emptyNoRuns':
    '尚无巡检运行记录。点击任意巡检的“运行”按钮，即可验证静默与触发的 SHA-256 去重机制。',
  'patrols.runs.emptyFiltered': '没有符合当前筛选条件的巡检记录。',
  'patrols.runs.resetFilters': '重置筛选',
  'patrols.runs.colTime': '时间',
  'patrols.runs.colPatrol': '巡检项',
  'patrols.runs.colOutcome': '结果',
  'patrols.runs.colSha256': 'SHA-256',
  'patrols.runs.colDuration': '耗时',
  'patrols.runs.colOutput': '输出摘要',
  'patrols.runs.colInspect': '查看详情',
  'patrols.runs.exitCodeBadge': '· 退出 {code}',
  'patrols.runs.errorBadge': '· 出错',
  'patrols.runs.hashDedupTooltip':
    'SHA-256 {hash} — 与上一次运行哈希一致，已去重，零 Token 消耗。',
  'patrols.runs.hashTooltip': 'SHA-256 {hash}',
  'patrols.runs.dedupBadge': '= 去重',
  'patrols.runs.noOutputDiff': '无输出变化',
  'patrols.runs.inspectAria': '查看 {name} 的运行输出',
  'patrols.runs.inspectOutputTitle': '查看运行输出',
  'patrols.runs.inspectDetailsTitle': '查看运行详情（无输出变化）',

  // Output Inspector Modal
  'patrols.inspector.dialogAria': '巡检运行输出',
  'patrols.inspector.finishedAt': '完成于 {time}',
  'patrols.inspector.closeAria': '关闭巡检输出详情',
  'patrols.inspector.exitCode': '退出码 {code}',
  'patrols.inspector.noHashTooltip': '未记录 SHA-256 哈希',
  'patrols.inspector.dedupMatchTooltip': '与上一次运行哈希一致 — 零 Token 消耗',
  'patrols.inspector.copyHash': '复制哈希',
  'patrols.inspector.copyHashTitle': '复制完整 SHA-256 哈希',
  'patrols.inspector.errorAndOutput': '错误与输出',
  'patrols.inspector.patrolOutput': '巡检输出',
  'patrols.inspector.copiedOutputToast': '已复制巡检输出',
  'patrols.inspector.runAgain': '重新运行',
  'patrols.inspector.errorLabel': '错误',
  'patrols.inspector.noOutputRecorded': '本次运行未记录到输出变化。',

  // Delete Patrol ConfirmDialog
  'patrols.deleteDialog.title': '删除巡检',
  'patrols.deleteDialog.description':
    '确定要删除巡检“{name}”吗？该巡检的定时检查将立即停止。',
  'patrols.deleteDialog.confirm': '删除巡检',

  // PatrolModal
  'patrols.modal.newTitle': '新建 24h 巡检',
  'patrols.modal.editTitle': '编辑巡检',
  'patrols.modal.closeAria': '关闭巡检弹窗',
  'patrols.modal.starterPresets': '快速预设',
  'patrols.modal.preset.gitWatch.label': 'Git 工作区监控',
  'patrols.modal.preset.gitWatch.prompt':
    '仓库工作区发生变更：\n{{output}}\n请通过 `24h status` 检查 Dev 与 Review 窗格；若一切推进正常则保持静默。',
  'patrols.modal.preset.scriptProbe.label': '跨平台脚本探测',
  'patrols.modal.preset.scriptProbe.prompt':
    '脚本探测到新输出：\n{{output}}\n请检查日志并判断是否需要介入处理。',
  'patrols.modal.preset.httpEndpoint.label': '服务 HTTP 端点探测',
  'patrols.modal.preset.httpEndpoint.prompt':
    '服务 HTTP 端点响应发生变化：\n{{output}}\n请核查服务状态是否需要关注。',
  'patrols.modal.preset.todoCheck.label': 'Issue / TODO 检查',
  'patrols.modal.preset.todoCheck.prompt':
    '待办清单或 TODO 项发生变更：\n{{output}}\n请分类梳理、与看板现有任务去重，并对可执行项排定优先级。',
  'patrols.modal.nameLabel': '巡检名称',
  'patrols.modal.namePlaceholder': '例如：生产健康探测',
  'patrols.modal.kindLabel': '巡检类型',
  'patrols.modal.urlLabel': '端点 URL',
  'patrols.modal.urlHint':
    '请使用响应体稳定的端点（避免返回实时时间戳或运行计数，否则每次轮询都会触发唤醒）。',
  'patrols.modal.gitStatusNoteBefore': '内置 Git 探测：自动在工作区仓库执行 ',
  'patrols.modal.gitStatusNoteAfter': '。该触发类型不执行自定义 Shell 命令。',
  'patrols.modal.commandRequiredLabel': 'Shell 命令（必填）',
  'patrols.modal.commandOptionalLabel': 'Shell 命令（可选覆盖）',
  'patrols.modal.commandPlaceholder': '例如：node -e "..."',
  'patrols.modal.cadenceLabel': '轮询频率',
  'patrols.modal.cadencePresetsAria': '快捷轮询频率预设',
  'patrols.modal.intervalLabel': '间隔（秒）',
  'patrols.modal.dedupLabel': '去重窗口（秒）',
  'patrols.modal.dedupOff': '关闭',
  'patrols.modal.targetPaneLabel': '目标窗格',
  'patrols.modal.targetPaneNone': '无',
  'patrols.modal.enabledLabel': '启用巡检',
  'patrols.modal.enabledDesc': '按配置周期自动后台运行',
  'patrols.modal.wakeLabel': '触发时唤醒窗格',
  'patrols.modal.wakeDesc': '仅在输出哈希变化时向目标窗格投递唤醒提示',
  'patrols.modal.createTaskLabel': '触发时创建任务',
  'patrols.modal.createTaskDesc': '检测到新输出时在待分配列自动创建去重任务',
  'patrols.modal.promptLabel': '唤醒提示词（可选）',
  'patrols.modal.promptPlaceholder': '1–2 行简短提示词，仅在输出哈希变化时发送…',
  'patrols.modal.validation.nameRequired': '请输入巡检名称。',
  'patrols.modal.validation.commandRequired': '请输入要执行的探测命令。',
  'patrols.modal.validation.urlRequired': '请输入要轮询的端点 URL。',
  'patrols.modal.validation.urlInvalid': '端点 URL 需以 http:// 或 https:// 开头。',
  'patrols.modal.cancel': '取消',
  'patrols.modal.saving': '保存中…',
  'patrols.modal.savePatrol': '保存巡检',
  'patrols.modal.createPatrol': '创建巡检',
};
