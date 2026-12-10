export const COMMON_EN = {
  // format.ts — Pane roles
  'fmt.role.dev': 'Dev',
  'fmt.role.review': 'Review',
  'fmt.role.advisor': 'Advisor',
  'fmt.role.custom': 'Custom',

  // format.ts — Pane statuses
  'fmt.paneStatus.working': 'Working',
  'fmt.paneStatus.idle': 'Idle',
  'fmt.paneStatus.waiting_input': 'Waiting Input',
  'fmt.paneStatus.blocked': 'Blocked',
  'fmt.paneStatus.done': 'Done',
  'fmt.paneStatus.exited': 'Exited',

  // format.ts — Task priorities
  'fmt.priority.urgent': 'Urgent',
  'fmt.priority.high': 'High',
  'fmt.priority.medium': 'Medium',
  'fmt.priority.low': 'Low',

  // format.ts — Task statuses
  'fmt.taskStatus.inbox': 'Inbox',
  'fmt.taskStatus.active': 'In Progress',
  'fmt.taskStatus.review': 'Review',
  'fmt.taskStatus.ready': 'Ready to Merge',
  'fmt.taskStatus.done': 'Done',

  // format.ts — Handoff kinds
  'fmt.handoffKind.assign': 'Assign',
  'fmt.handoffKind.review_request': 'Review Req',
  'fmt.handoffKind.review_feedback': 'Feedback',
  'fmt.handoffKind.review_approved': 'Approved',
  'fmt.handoffKind.advisor_report': 'Advisor Report',
  'fmt.handoffKind.advisor_escalation': 'Escalation',
  'fmt.handoffKind.advisor_guidance': 'Advisor Note',
  'fmt.handoffKind.human_note': 'Human Note',
  'fmt.handoffKind.patrol_wake': 'Patrol Wake',

  // format.ts — Handoff delivery statuses
  'fmt.handoffDelivery.queued': 'Queued',
  'fmt.handoffDelivery.waiting_draft_shield': 'Draft Shield',
  'fmt.handoffDelivery.waiting_idle': 'Waiting Idle',
  'fmt.handoffDelivery.delivered': 'Delivered',
  'fmt.handoffDelivery.failed': 'Failed',
  'fmt.handoffDelivery.cancelled': 'Cancelled',

  // format.ts — Permission scopes
  'fmt.permissionScope.readOnly': 'Read-only',
  'fmt.permissionScope.workspaceWrite': 'Workspace write',
  'fmt.permissionScope.fullAccess': 'Full access',

  // format.ts — CLI capability badges
  'fmt.adapterBadge.hooks': 'Status hooks',
  'fmt.adapterBadge.resume': 'Session resume',
  'fmt.adapterBadge.osc': 'Live status',
  'fmt.adapterBadge.readOnly': 'Read-only mode',
  'fmt.adapterBadge.pty': 'Interactive terminal',

  // format.ts — Patrol kinds
  'fmt.patrolKind.command': 'Command Check',
  'fmt.patrolKind.http_poll': 'Endpoint Check',
  'fmt.patrolKind.git_status': 'Git Status Monitor',
  'fmt.patrolKind.issue_poll': 'Issue Check',

  // format.ts — Patrol outcomes
  'fmt.patrolOutcome.quiet': 'quiet · no AI used',
  'fmt.patrolOutcome.triggered': 'triggered',
  'fmt.patrolOutcome.error': 'error',
  'fmt.patrolOutcome.skipped': 'skipped',
  'fmt.patrolOutcome.never': 'never run',

  // format.ts — Relative time
  'fmt.time.justNow': 'just now',
  'fmt.time.secondsAgo': '{n}s ago',
  'fmt.time.minutesAgo': '{n}m ago',
  'fmt.time.hoursAgo': '{n}h ago',
  'fmt.time.daysAgo': '{n}d ago',

  // CopyButton defaults
  'copyBtn.copy': 'Copy',
  'copyBtn.copied': 'Copied',
  'copyBtn.failed': 'Copy failed',
  'copyBtn.failedHint': 'Clipboard unavailable. Select and copy the full text manually.',

  // ModelCombobox
  'modelPicker.default': 'Default model',
  'modelPicker.search': 'Search models or enter an ID',
  'modelPicker.clear': 'Clear model override',
  'modelPicker.refresh': 'Refresh models',
  'modelPicker.clearFor': 'Clear model for {name}',
  'modelPicker.refreshFor': 'Refresh models for {name}',
  'modelPicker.custom': 'Use custom model ID',
  'modelPicker.shell': 'No model for Shell',
  'modelPicker.loading': 'Loading models…',
  'modelPicker.cli': 'Models from the local CLI',
  'modelPicker.fallback': 'Built-in model list',
  'modelPicker.fallbackUnsupported': 'Automatic model lookup is unavailable for this CLI. Showing built-in models.',
  'modelPicker.fallbackNotFound': 'No models found. Showing built-in models.',
  'modelPicker.fallbackFailed': 'Could not load models. Showing built-in models. Refresh to try again.',
  'modelPicker.empty': 'No models listed. Enter a custom model ID.',
  'modelPicker.noMatches': 'No matching models.',
  'modelPicker.invalid': 'Custom IDs use printable characters without whitespace or a leading hyphen.',
  'modelPicker.error': 'Could not load models from the service. Refresh to try again.',

  // CliAdapterPicker
  'cliPicker.groupDetected': 'Detected',
  'cliPicker.groupMissing': 'Not installed',
  'cliPicker.notInstalled': 'Not installed',
  'cliPicker.ready': 'Ready',
  'cliPicker.pinned': 'Pinned',
  'cliPicker.unlisted': 'Custom CLI',

  // Desktop notifications (appStore.ts)
  'notif.paneWaitingInputTitle': '{name} waiting for input',
  'notif.paneWaitingInputFallbackBody': 'Interactive pane requires your input.',
  'notif.paneBlockedTitle': '{name} is blocked',
  'notif.paneBlockedFallbackBody': 'Pane is blocked and needs your attention.',
  'notif.readyToMergeTitle': 'Ready to Merge: {task}',
  'notif.readyToMergeFallbackBody': 'Verified & reviewed — ready for local merge.',

  // Toasts — Service & Local CLIs (appStore.ts)
  'toast.daemon.targetUpdated': 'Service target updated',
  'toast.adapters.scanComplete': 'CLI scan complete',
  'toast.adapters.scanCompleteDesc': '{count} of {total} local CLIs detected.',
  'toast.adapters.scanFailed': 'Failed to scan CLIs',

  // Toasts — Workspaces & Repo Trust (appStore.ts)
  'toast.workspace.loadFailed': 'Failed to load workspace',
  'toast.workspace.trustAppliedTitle': 'Repo config trusted & applied',
  'toast.workspace.trustAppliedDesc':
    '.24hours/workspace.json commands and patrols are now enabled.',
  'toast.workspace.trustUntrustedTitle': 'Repo config remains untrusted',
  'toast.workspace.trustUntrustedDesc': 'Repo-defined executable commands stay paused.',
  'toast.workspace.trustFailed': 'Failed to update repo trust',
  'toast.workspace.createdTitle': 'Workspace "{name}" created',
  'toast.workspace.panesConfiguredSingle': '{count} pane configured.',
  'toast.workspace.panesConfiguredPlural': '{count} panes configured.',
  'toast.workspace.savedTitle': 'Workspace settings saved',
  'toast.workspace.renamedTitle': 'Workspace renamed to "{name}"',
  'toast.workspace.renameFailed': 'Failed to rename workspace',
  'toast.workspace.updateFailed': 'Failed to update workspace',
  'toast.workspace.deletedTitle': 'Workspace deleted',
  'toast.workspace.deleteFailed': 'Failed to delete workspace',

  // Toasts — Panes (appStore.ts)
  'toast.pane.addedTitle': 'Pane "{name}" added',
  'toast.pane.addFailed': 'Failed to add pane',
  'toast.pane.savedTitle': 'Pane configuration saved',
  'toast.pane.updateFailed': 'Failed to update pane',
  'toast.pane.removedTitle': 'Pane removed',
  'toast.pane.removeFailed': 'Failed to remove pane',
  'toast.pane.interruptSent': 'Sent Ctrl+C interrupt',
  'toast.pane.actionFailed.start': 'Pane start failed',
  'toast.pane.actionFailed.stop': 'Pane stop failed',
  'toast.pane.actionFailed.restart': 'Pane restart failed',
  'toast.pane.actionFailed.interrupt': 'Pane interrupt failed',
  'toast.pane.sendFailed': 'Failed to send message',

  // Toasts — Handoff Delivery (appStore.ts)
  'toast.handoff.escalatedManual': 'Escalated to Advisor',
  'toast.handoff.escalatedCapReached': 'Review cap reached — Escalated to Advisor',
  'toast.handoff.deliveredTask': 'Handoff delivered',
  'toast.handoff.deliveredPane': 'Delivered to pane',
  'toast.handoff.escalatedDraftShield': '{title} (deferred by Draft Shield)',
  'toast.handoff.deferredDraftShield': 'Deferred by Human-Typing Shield',
  'toast.handoff.draftShieldDesc': 'Queued until human typing pauses in the target pane.',
  'toast.handoff.escalatedWaitingIdle': '{title} (queued until idle)',
  'toast.handoff.waitingIdle': 'Queued until pane is idle',
  'toast.handoff.escalatedQueued': '{title} (queued)',
  'toast.handoff.queuedTask': 'Handoff queued',
  'toast.handoff.queuedPane': 'Message queued',
  'toast.handoff.queuedDesc':
    'Queued until target pane starts or becomes ready to receive input.',
  'toast.handoff.failedTask': 'Handoff delivery failed',
  'toast.handoff.failedPane': 'Message delivery failed',
  'toast.handoff.failedDesc': 'Failed to deliver message (pane may be stopped)',
  'toast.handoff.cancelledTask': 'Handoff cancelled',
  'toast.handoff.cancelledPane': 'Message delivery cancelled',

  // Toasts — Tasks & Reviews (appStore.ts)
  'toast.task.createdTitle': 'Task created',
  'toast.task.createFailed': 'Failed to create task',
  'toast.task.updateFailed': 'Failed to update task',
  'toast.task.deletedTitle': 'Task deleted',
  'toast.task.deleteFailed': 'Failed to delete task',
  'toast.task.transferredTitle': 'Task transferred to {workspace}',
  'toast.task.transferNotDispatched': 'Task saved in the destination inbox. Advisor handoff was unavailable.',
  'toast.task.handoffFailed': 'Handoff failed',
  'toast.review.humanNeeded': 'Human review needed (no Advisor pane)',
  'toast.review.escalated': 'Review escalated to Advisor',
  'toast.review.recorded': 'Review recorded: {decision}',
  'toast.review.decision.approved': 'approved',
  'toast.review.decision.changes_requested': 'changes requested',
  'toast.review.decision.escalated': 'escalated',
  'toast.review.paneMayBeStopped': 'pane may be stopped',
  'toast.review.notifyFailed': 'Verdict saved, but pane notification failed: {reason}',
  'toast.review.notifyQueued': 'Verdict saved (follow-up handoff queued: {status})',
  'toast.review.deliveryStatus.queued': 'queued',
  'toast.review.deliveryStatus.waiting_draft_shield': 'waiting draft shield',
  'toast.review.deliveryStatus.waiting_idle': 'waiting idle',
  'toast.review.recordFailed': 'Failed to record review',

  // Toasts — Patrols & Alerts (appStore.ts)
  'toast.patrol.createdTitle': 'Patrol "{name}" created',
  'toast.patrol.createFailed': 'Failed to create patrol',
  'toast.patrol.updateFailed': 'Failed to update patrol',
  'toast.patrol.deletedTitle': 'Patrol deleted',
  'toast.patrol.deleteFailed': 'Failed to delete patrol',
  'toast.patrol.runQuiet': 'Patrol quiet (no AI quota used)',
  'toast.patrol.runTriggered': 'Patrol triggered',
  'toast.patrol.runSkipped': 'Patrol skipped',
  'toast.patrol.runError': 'Patrol error',
  'toast.patrol.runOutcome': 'Patrol {outcome}',
  'toast.patrol.runFailed': 'Patrol run failed',
  'toast.alert.ackFailed': 'Failed to acknowledge alert',
  'toast.dismissAria': 'Dismiss notification',
} as const;
