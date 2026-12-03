export const PATROLS_EN = {
  // Header
  'patrols.header.title': '24h Patrols & Triggers',
  'patrols.header.subtitle':
    'Quiet by default · 0 tokens when nothing changes — automatic output-change detection.',
  'patrols.header.newPatrol': 'New Patrol',
  'patrols.header.inboxFindings': '{count} inbox finding(s)',
  'patrols.header.inboxFindingsTitle': 'Review patrol-generated findings in Kanban Inbox',

  // 4-Stat ROI Ribbon
  'patrols.stats.quietRate': '0-Token Quiet Rate',
  'patrols.stats.ticksQuiet': '{quiet}/{total} ticks quiet',
  'patrols.stats.agentWakes': 'Agent Wakes',
  'patrols.stats.triggered': 'triggered',
  'patrols.stats.activePatrols': 'Active Patrols',
  'patrols.stats.enabled': 'enabled',
  'patrols.stats.health': 'Health / Errors',
  'patrols.stats.failingCount': '{count} failing',
  'patrols.stats.errorTickSingle': '{count} err tick',
  'patrols.stats.errorTickPlural': '{count} err ticks',
  'patrols.stats.allNominal': 'All nominal',
  'patrols.stats.notConfigured': 'Not configured',

  // Compact outcome labels (cards & run ledger pills)
  'patrols.outcome.quiet': 'quiet · 0 tok',
  'patrols.outcome.triggered': 'triggered',
  'patrols.outcome.error': 'error',
  'patrols.outcome.skipped': 'skipped · dedup',
  'patrols.outcome.never': 'never run',
  'patrols.outcome.unknown': 'unknown',

  // Filters
  'patrols.filter.all': 'All',
  'patrols.filter.triggered': 'Triggered',
  'patrols.filter.quiet': 'Quiet',
  'patrols.filter.error': 'Errors',
  'patrols.filter.deletedPatrol': 'Deleted ({id})',

  // Configured Patrols section
  'patrols.configured.heading': 'Configured Patrols',
  'patrols.configured.emptyTitle': 'No 24h patrols configured',
  'patrols.configured.emptyDesc':
    'Add an issue poller, health check command, or Git working tree watchdog. Patrols stay quiet until output actually changes.',
  'patrols.configured.emptyCta': 'Add Your First Patrol',

  // Patrol Card
  'patrols.card.disableAria': 'Disable {name}',
  'patrols.card.enableAria': 'Enable {name}',
  'patrols.card.disableTitle': 'Disable patrol',
  'patrols.card.enableTitle': 'Enable patrol',
  'patrols.card.copyProbeTitle': 'Copy probe command or URL',
  'patrols.card.copyProbeAria': 'Copy probe for {name}',
  'patrols.card.everyInterval': 'Every {interval}',
  'patrols.card.dedupWindow': 'Dedup {window}',
  'patrols.card.lastRunTooltip': '{outcome} · Last run {time}',
  'patrols.card.noRunsTooltip': 'No runs recorded yet',
  'patrols.card.editAria': 'Edit {name}',
  'patrols.card.editTitle': 'Edit patrol',
  'patrols.card.deleteAria': 'Delete {name}',
  'patrols.card.deleteTitle': 'Delete patrol',
  'patrols.card.jumpTargetPaneTitle': 'Jump to target pane: {name}',
  'patrols.card.run': 'Run',
  'patrols.card.running': 'Running…',

  // Recent Patrol Runs ledger
  'patrols.runs.heading': 'Recent Patrol Runs',
  'patrols.runs.filterByOutcomeAria': 'Filter runs by outcome',
  'patrols.runs.filterByPatrolAria': 'Filter runs by patrol',
  'patrols.runs.allPatrols': 'All patrols',
  'patrols.runs.emptyNoRuns':
    'No patrol ticks recorded yet. Click "Run" on any patrol to verify quiet vs triggered detection.',
  'patrols.runs.emptyFiltered': 'No patrol runs match the selected filters.',
  'patrols.runs.resetFilters': 'Reset filters',
  'patrols.runs.colTime': 'Time',
  'patrols.runs.colPatrol': 'Patrol',
  'patrols.runs.colOutcome': 'Outcome',
  'patrols.runs.colDuration': 'Duration',
  'patrols.runs.colOutput': 'Output / Summary',
  'patrols.runs.colInspect': 'Inspect',
  'patrols.runs.exitCodeBadge': '· exit {code}',
  'patrols.runs.errorBadge': '· error',
  'patrols.runs.dedupBadge': '= dedup',
  'patrols.runs.dedupTooltip':
    'Output matched immediately prior check — deduplicated so 0 LLM tokens were spent.',
  'patrols.runs.noOutputDiff': 'No output diff',
  'patrols.runs.inspectAria': 'Inspect output for {name}',
  'patrols.runs.inspectOutputTitle': 'Inspect run output',
  'patrols.runs.inspectDetailsTitle': 'Inspect run details (no output diff)',
  'patrols.runs.openTask': 'Task #{seq}',
  'patrols.runs.openTaskFallback': 'Open task',
  'patrols.runs.openTaskTitle': 'Open triggered task: {title}',
  'patrols.runs.taskDeleted': 'Task deleted',
  'patrols.runs.taskDeletedTitle': 'Triggered task ({id}) was deleted',

  // Output Inspector Modal
  'patrols.inspector.dialogAria': 'Patrol Run Output',
  'patrols.inspector.finishedAt': 'Finished {time}',
  'patrols.inspector.closeAria': 'Close patrol output modal',
  'patrols.inspector.exitCode': 'Exit {code}',
  'patrols.inspector.noHashTooltip': 'No SHA-256 hash recorded',
  'patrols.inspector.dedupMatchTooltip':
    'Matched immediately prior run hash — 0 LLM tokens spent',
  'patrols.inspector.copyHash': 'Copy hash',
  'patrols.inspector.copyHashTitle': 'Copy full SHA-256 hash',
  'patrols.inspector.errorAndOutput': 'Error & Output',
  'patrols.inspector.patrolOutput': 'Patrol Output',
  'patrols.inspector.copiedOutputToast': 'Copied patrol output',
  'patrols.inspector.jumpPane': 'Open {name}',
  'patrols.inspector.runAgain': 'Run Patrol Again',
  'patrols.inspector.errorLabel': 'Error',
  'patrols.inspector.noOutputRecorded': 'No output diff recorded for this run.',

  // Delete Patrol ConfirmDialog
  'patrols.deleteDialog.title': 'Delete Patrol',
  'patrols.deleteDialog.description':
    'Are you sure you want to delete the patrol "{name}"? Scheduled checks for this patrol will stop immediately.',
  'patrols.deleteDialog.confirm': 'Delete Patrol',

  // PatrolModal
  'patrols.modal.newTitle': 'New 24h Patrol',
  'patrols.modal.editTitle': 'Edit Patrol',
  'patrols.modal.closeAria': 'Close patrol modal',
  'patrols.modal.starterPresets': 'Starter Presets',
  'patrols.modal.preset.gitWatch.label': 'Git Working Tree Watch',
  'patrols.modal.preset.gitWatch.prompt':
    'Repository working tree changed:\n{{output}}\nCheck Dev & Review panes via `24h status` and stay quiet if everything is progressing cleanly.',
  'patrols.modal.preset.scriptProbe.label': 'Cross-Platform Script Probe',
  'patrols.modal.preset.scriptProbe.prompt':
    'Script probe detected new output:\n{{output}}\nInspect logs and determine if intervention is required.',
  'patrols.modal.preset.httpEndpoint.label': 'Service HTTP Endpoint Probe',
  'patrols.modal.preset.httpEndpoint.prompt':
    'Service HTTP endpoint response changed:\n{{output}}\nVerify whether the service state requires attention.',
  'patrols.modal.preset.todoCheck.label': 'Issue / Todo Check',
  'patrols.modal.preset.todoCheck.prompt':
    'Open checklist or TODO items changed:\n{{output}}\nTriage, deduplicate against existing board tasks, and prioritize if actionable.',
  'patrols.modal.nameLabel': 'Patrol Name',
  'patrols.modal.namePlaceholder': 'e.g. Prod Health Probe',
  'patrols.modal.kindLabel': 'Trigger Kind',
  'patrols.modal.urlLabel': 'Endpoint URL',
  'patrols.modal.urlHint':
    'Use a stable endpoint body (avoid endpoints returning changing timestamps or uptime counters, which trigger on every interval).',
  'patrols.modal.gitStatusNoteBefore': 'Built-in Git probe: runs ',
  'patrols.modal.gitStatusNoteAfter':
    ' in the workspace repository automatically. Custom shell commands are not executed for this trigger kind.',
  'patrols.modal.commandRequiredLabel': 'Shell Command (required)',
  'patrols.modal.commandOptionalLabel': 'Shell Command (optional override)',
  'patrols.modal.commandPlaceholder': 'e.g. node -e "..."',
  'patrols.modal.cadenceLabel': 'Check Cadence',
  'patrols.modal.cadencePresetsAria': 'Quick cadence presets',
  'patrols.modal.intervalLabel': 'Interval (sec)',
  'patrols.modal.dedupLabel': 'Dedup Window (sec)',
  'patrols.modal.dedupHint':
    'Skip re-triggering identical output inside this cooldown window (0 disables).',
  'patrols.modal.dedupOff': 'off',
  'patrols.modal.advancedToggle': 'Advanced options',
  'patrols.modal.advancedSummaryDedup': 'Dedup window: {window}',
  'patrols.modal.targetPaneLabel': 'Target Pane',
  'patrols.modal.targetPaneNone': 'None',
  'patrols.modal.enabledLabel': 'Enabled',
  'patrols.modal.enabledDesc': 'Run automatically on the configured schedule',
  'patrols.modal.wakeLabel': 'Wake pane on trigger',
  'patrols.modal.wakeDesc': 'Deliver wake prompt to the target pane only when output changes',
  'patrols.modal.createTaskLabel': 'Create task on trigger',
  'patrols.modal.createTaskDesc':
    'Open a deduplicated Inbox task when new output is detected',
  'patrols.modal.promptLabel': 'Natural-Language Wake Prompt (optional)',
  'patrols.modal.promptPlaceholder':
    'Concise 1-2 line prompt sent only when new changes are detected...',
  'patrols.modal.validation.nameRequired': 'Please enter a patrol name.',
  'patrols.modal.validation.commandRequired':
    'Please enter a shell command for this probe.',
  'patrols.modal.validation.urlRequired': 'Please enter an endpoint URL to poll.',
  'patrols.modal.validation.urlInvalid':
    'Endpoint URL must start with http:// or https://.',
  'patrols.modal.cancel': 'Cancel',
  'patrols.modal.saving': 'Saving…',
  'patrols.modal.savePatrol': 'Save Patrol',
  'patrols.modal.createPatrol': 'Create Patrol',
} as const;
