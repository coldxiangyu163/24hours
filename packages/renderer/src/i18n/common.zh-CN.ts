import type { COMMON_EN } from './common.en';

export const COMMON_ZH_CN: Record<keyof typeof COMMON_EN, string> = {
  // format.ts — Pane roles
  'fmt.role.dev': 'Dev',
  'fmt.role.review': 'Review',
  'fmt.role.advisor': 'Advisor',
  'fmt.role.custom': '自定义',

  // format.ts — Pane statuses
  'fmt.paneStatus.working': '工作中',
  'fmt.paneStatus.idle': '空闲',
  'fmt.paneStatus.waiting_input': '等待输入',
  'fmt.paneStatus.blocked': '已阻塞',
  'fmt.paneStatus.done': '已完成',
  'fmt.paneStatus.exited': '已退出',

  // format.ts — Task priorities
  'fmt.priority.urgent': '紧急',
  'fmt.priority.high': '高',
  'fmt.priority.medium': '中',
  'fmt.priority.low': '低',

  // format.ts — Task statuses
  'fmt.taskStatus.inbox': '待分配',
  'fmt.taskStatus.active': '进行中',
  'fmt.taskStatus.review': '评审中',
  'fmt.taskStatus.ready': '待合并',
  'fmt.taskStatus.done': '已完成',

  // format.ts — Handoff kinds
  'fmt.handoffKind.assign': '指派',
  'fmt.handoffKind.review_request': '请求评审',
  'fmt.handoffKind.review_feedback': '修改意见',
  'fmt.handoffKind.review_approved': '评审通过',
  'fmt.handoffKind.advisor_report': '顾问汇报',
  'fmt.handoffKind.advisor_escalation': '升级顾问',
  'fmt.handoffKind.advisor_guidance': '顾问意见',
  'fmt.handoffKind.human_note': '人工备注',
  'fmt.handoffKind.patrol_wake': '巡检唤醒',

  // format.ts — Handoff delivery statuses
  'fmt.handoffDelivery.queued': '排队中',
  'fmt.handoffDelivery.waiting_draft_shield': '输入防打断',
  'fmt.handoffDelivery.waiting_idle': '等待空闲',
  'fmt.handoffDelivery.delivered': '已投递',
  'fmt.handoffDelivery.failed': '投递失败',
  'fmt.handoffDelivery.cancelled': '已取消',

  // format.ts — Permission scopes
  'fmt.permissionScope.readOnly': '仅只读',
  'fmt.permissionScope.workspaceWrite': '可写工作区',
  'fmt.permissionScope.fullAccess': '完全访问',

  // format.ts — CLI capability badges
  'fmt.adapterBadge.hooks': '状态感知',
  'fmt.adapterBadge.resume': '断点续聊',
  'fmt.adapterBadge.osc': '实时状态',
  'fmt.adapterBadge.readOnly': '支持只读',
  'fmt.adapterBadge.pty': '标准终端',

  // format.ts — Patrol kinds
  'fmt.patrolKind.command': '命令检查',
  'fmt.patrolKind.http_poll': '接口检查',
  'fmt.patrolKind.git_status': 'Git 状态监控',
  'fmt.patrolKind.issue_poll': 'Issue 检查',

  // format.ts — Patrol outcomes
  'fmt.patrolOutcome.quiet': '静默 · 未消耗额度',
  'fmt.patrolOutcome.triggered': '已触发',
  'fmt.patrolOutcome.error': '异常',
  'fmt.patrolOutcome.skipped': '已跳过',
  'fmt.patrolOutcome.never': '尚未运行',

  // format.ts — Relative time
  'fmt.time.justNow': '刚刚',
  'fmt.time.secondsAgo': '{n}秒前',
  'fmt.time.minutesAgo': '{n}分钟前',
  'fmt.time.hoursAgo': '{n}小时前',
  'fmt.time.daysAgo': '{n}天前',

  // CopyButton defaults
  'copyBtn.copy': '复制',
  'copyBtn.copied': '已复制',
  'copyBtn.failed': '复制失败',
  'copyBtn.failedHint': '剪贴板不可用，请手动选中完整内容复制。',

  // ModelCombobox
  'modelPicker.default': '使用默认模型',
  'modelPicker.search': '搜索模型或输入 ID',
  'modelPicker.clear': '清除模型覆盖',
  'modelPicker.refresh': '刷新模型列表',
  'modelPicker.clearFor': '清除 {name} 模型',
  'modelPicker.refreshFor': '刷新 {name} 可用模型',
  'modelPicker.custom': '使用自定义模型 ID',
  'modelPicker.shell': 'Shell 无模型',
  'modelPicker.loading': '正在加载模型…',
  'modelPicker.cli': '来自本地 CLI 的模型',
  'modelPicker.fallback': '内置模型列表',
  'modelPicker.fallbackUnsupported': '此 CLI 暂不支持自动获取模型，已显示内置模型。',
  'modelPicker.fallbackNotFound': '未找到可用模型，已显示内置模型。',
  'modelPicker.fallbackFailed': '获取模型失败，已显示内置模型。可刷新重试。',
  'modelPicker.empty': '暂无可列出的模型，可输入自定义模型 ID。',
  'modelPicker.noMatches': '未找到匹配的模型。',
  'modelPicker.invalid': '自定义 ID 仅限可打印字符，不能含空白或以连字符开头。',
  'modelPicker.error': '无法从后台服务加载模型，请刷新重试。',

  // CliAdapterPicker
  'cliPicker.groupDetected': '已检测',
  'cliPicker.groupMissing': '未安装',
  'cliPicker.notInstalled': '未安装',
  'cliPicker.ready': '已就绪',
  'cliPicker.pinned': '置顶',
  'cliPicker.unlisted': '自定义 CLI',

  // Desktop notifications (appStore.ts)
  'notif.paneWaitingInputTitle': '{name} 等待输入',
  'notif.paneWaitingInputFallbackBody': '交互式终端需要你输入或确认。',
  'notif.paneBlockedTitle': '{name} 已阻塞',
  'notif.paneBlockedFallbackBody': '终端处于阻塞状态，需要你介入处理。',
  'notif.readyToMergeTitle': '待合并：{task}',
  'notif.readyToMergeFallbackBody': '校验与评审已通过 — 可执行本地合并。',

  // Toasts — Service & Local CLIs (appStore.ts)
  'toast.daemon.targetUpdated': '已切换服务地址',
  'toast.adapters.scanComplete': 'CLI 扫描完成',
  'toast.adapters.scanCompleteDesc': '已检测到 {count}/{total} 个本地 CLI。',
  'toast.adapters.scanFailed': '扫描本地 CLI 失败',

  // Toasts — Workspaces & Repo Trust (appStore.ts)
  'toast.workspace.loadFailed': '加载工作区失败',
  'toast.workspace.trustAppliedTitle': '已信任并应用仓库配置',
  'toast.workspace.trustAppliedDesc': '.24hours/workspace.json 中的命令与巡检已启用。',
  'toast.workspace.trustUntrustedTitle': '仓库配置仍处于未信任状态',
  'toast.workspace.trustUntrustedDesc': '仓库定义的可执行命令保持暂停。',
  'toast.workspace.trustFailed': '更新仓库信任状态失败',
  'toast.workspace.createdTitle': '工作区“{name}”已创建',
  'toast.workspace.panesConfiguredSingle': '已配置 {count} 个窗格。',
  'toast.workspace.panesConfiguredPlural': '已配置 {count} 个窗格。',
  'toast.workspace.savedTitle': '工作区设置已保存',
  'toast.workspace.renamedTitle': '工作区已重命名为“{name}”',
  'toast.workspace.renameFailed': '重命名工作区失败',
  'toast.workspace.updateFailed': '更新工作区失败',
  'toast.workspace.deletedTitle': '工作区已删除',
  'toast.workspace.deleteFailed': '删除工作区失败',

  // Toasts — Panes (appStore.ts)
  'toast.pane.addedTitle': '已添加窗格“{name}”',
  'toast.pane.addFailed': '添加窗格失败',
  'toast.pane.savedTitle': '窗格配置已保存',
  'toast.pane.updateFailed': '更新窗格失败',
  'toast.pane.removedTitle': '窗格已移除',
  'toast.pane.removeFailed': '移除窗格失败',
  'toast.pane.interruptSent': '已发送 Ctrl+C 中断信号',
  'toast.pane.actionFailed.start': '启动窗格失败',
  'toast.pane.actionFailed.stop': '停止窗格失败',
  'toast.pane.actionFailed.restart': '重启窗格失败',
  'toast.pane.actionFailed.interrupt': '中断窗格失败',
  'toast.pane.sendFailed': '发送消息失败',

  // Toasts — Handoff Delivery (appStore.ts)
  'toast.handoff.escalatedManual': '已升级至 Advisor',
  'toast.handoff.escalatedCapReached': '达到评审轮次上限 — 已升级至 Advisor',
  'toast.handoff.deliveredTask': '交接已投递',
  'toast.handoff.deliveredPane': '已发送至终端',
  'toast.handoff.escalatedDraftShield': '{title}（输入防打断延迟）',
  'toast.handoff.deferredDraftShield': '输入防打断保护已延迟投递',
  'toast.handoff.draftShieldDesc': '目标终端正在人工输入，已排队等待输入暂停后投递。',
  'toast.handoff.escalatedWaitingIdle': '{title}（等待空闲后投递）',
  'toast.handoff.waitingIdle': '已排队等待终端空闲',
  'toast.handoff.escalatedQueued': '{title}（已排队）',
  'toast.handoff.queuedTask': '交接已排队',
  'toast.handoff.queuedPane': '消息已排队',
  'toast.handoff.queuedDesc': '已排队，待目标终端启动并就绪后自动投递。',
  'toast.handoff.failedTask': '交接投递失败',
  'toast.handoff.failedPane': '消息发送失败',
  'toast.handoff.failedDesc': '消息投递失败（终端可能已停止）',
  'toast.handoff.cancelledTask': '交接已取消',
  'toast.handoff.cancelledPane': '消息发送已取消',

  // Toasts — Tasks & Reviews (appStore.ts)
  'toast.task.createdTitle': '任务已创建',
  'toast.task.createFailed': '创建任务失败',
  'toast.task.updateFailed': '更新任务失败',
  'toast.task.deletedTitle': '任务已删除',
  'toast.task.deleteFailed': '删除任务失败',
  'toast.task.transferredTitle': '任务已转派到 {workspace}',
  'toast.task.transferNotDispatched': '任务已保存在目标工作区的收件箱。未能交接给 Advisor。',
  'toast.task.handoffFailed': '任务交接失败',
  'toast.review.humanNeeded': '需要人工介入（未配置 Advisor 窗格）',
  'toast.review.escalated': '评审已升级至 Advisor',
  'toast.review.recorded': '已记录评审结论：{decision}',
  'toast.review.decision.approved': '通过',
  'toast.review.decision.changes_requested': '要求修改',
  'toast.review.decision.escalated': '已升级',
  'toast.review.paneMayBeStopped': '终端可能已停止',
  'toast.review.notifyFailed': '结论已保存，但通知终端失败：{reason}',
  'toast.review.notifyQueued': '结论已保存（后续交接已排队：{status}）',
  'toast.review.deliveryStatus.queued': '排队中',
  'toast.review.deliveryStatus.waiting_draft_shield': '输入防打断',
  'toast.review.deliveryStatus.waiting_idle': '等待空闲',
  'toast.review.recordFailed': '记录评审结论失败',

  // Toasts — Patrols & Alerts (appStore.ts)
  'toast.patrol.createdTitle': '巡检“{name}”已创建',
  'toast.patrol.createFailed': '创建巡检失败',
  'toast.patrol.updateFailed': '更新巡检失败',
  'toast.patrol.deletedTitle': '巡检已删除',
  'toast.patrol.deleteFailed': '删除巡检失败',
  'toast.patrol.runQuiet': '巡检静默（未消耗额度）',
  'toast.patrol.runTriggered': '巡检已触发',
  'toast.patrol.runSkipped': '巡检已跳过',
  'toast.patrol.runError': '巡检运行异常',
  'toast.patrol.runOutcome': '巡检结果：{outcome}',
  'toast.patrol.runFailed': '运行巡检失败',
  'toast.alert.ackFailed': '确认告警失败',
  'toast.dismissAria': '关闭通知',
};
