import type {
  CliAdapterPreset,
  KnownAdapterId,
  SquadTemplate,
} from './types/domain.js';

/**
 * Default CLI adapter presets covering the 7 major coding-agent CLIs plus native shells.
 * All flags are empirically aligned against local CLI binaries (`--help` & smoke probes).
 * Users can override command, args, model, and env per pane in workspace settings.
 */
export const DEFAULT_CLI_ADAPTERS: Readonly<Record<KnownAdapterId, CliAdapterPreset>> = {
  claude: {
    id: 'claude',
    name: 'Claude Code',
    description: 'Anthropic Claude Code interactive terminal agent with session-scoped --settings hooks.',
    command: 'claude',
    defaultArgs: [],
    modelFlag: '--model',
    resumeArgs: ['--continue'],
    resumePlacement: 'args',
    sessionIsolationMode: 'explicit_uuid',
    sessionIdFlag: '--session-id',
    resumeByIdFlag: '--resume',
    systemPromptFlag: '--append-system-prompt',
    systemPromptMode: 'flag',
    readOnlyArgs: ['--permission-mode', 'plan'],
    // Empirically verified on claude 2.1.x: `--settings <file-or-json>` accepts inline JSON or a
    // file path with `{ hooks: { SessionStart, UserPromptSubmit, PreToolUse, PermissionRequest,
    // PostToolUse, Stop } }` strictly scoped to this session without touching ~/.claude/settings.json.
    settingsFlag: '--settings',
    supportsHooks: true,
    supportsScopedSettingsHooks: true,
    scopedHooksFormat: 'claude',
    supportsOscStatus: false,
    promptSubmitDelayMs: 60,
    recommendedRoles: ['dev', 'review', 'advisor'],
  },
  codex: {
    id: 'codex',
    name: 'Codex CLI',
    description: 'OpenAI Codex interactive CLI with sandbox modes and TOML config overrides.',
    command: 'codex',
    defaultArgs: [],
    modelFlag: '-m',
    // Empirically verified on codex-cli 0.169.0: `codex resume --last [OPTIONS]` accepts
    // `-s read-only`, `-m <model>`, and `-c developer_instructions=...` after `resume --last`.
    // Placing `resume --last` first (subcommand placement) prevents positional args in `pane.args`
    // from swallowing `resume` as a prompt.
    resumeArgs: ['resume', '--last'],
    resumePlacement: 'subcommand',
    sessionIsolationMode: 'captured_id',
    // Codex has no `--append-system-prompt` flag; inject via `-c developer_instructions=<toml-string>`.
    systemPromptMode: 'codex_config',
    systemPromptConfigKey: 'developer_instructions',
    readOnlyArgs: ['-s', 'read-only'],
    supportsHooks: true,
    supportsScopedSettingsHooks: false,
    supportsOscStatus: false,
    promptSubmitDelayMs: 60,
    recommendedRoles: ['dev', 'review', 'advisor'],
  },
  opencode: {
    id: 'opencode',
    name: 'OpenCode',
    description: 'OpenCode multi-provider interactive TUI coding agent.',
    command: 'opencode',
    defaultArgs: [],
    modelFlag: '-m',
    resumeArgs: ['-c'],
    resumePlacement: 'args',
    sessionIsolationMode: 'captured_id',
    resumeByIdFlag: '-s',
    // Empirically verified on opencode 1.19.5 (`opencode agent list`): built-in `plan` primary
    // agent denies file edits (`edit * -> deny`, allowing only plan markdown files).
    // No CLI system-prompt flag exists (`--prompt` is an initial user prompt).
    readOnlyArgs: ['--agent', 'plan'],
    supportsHooks: false,
    supportsScopedSettingsHooks: false,
    supportsOscStatus: false,
    promptSubmitDelayMs: 80,
    recommendedRoles: ['dev', 'review'],
  },
  agy: {
    id: 'agy',
    name: 'Antigravity CLI (agy)',
    description: 'Antigravity interactive agent CLI with plan+sandbox read-only mode and OSC status.',
    command: 'agy',
    defaultArgs: [],
    modelFlag: '--model',
    // `-c` is short alias for `--continue` on agy 1.5.x.
    resumeArgs: ['--continue'],
    resumePlacement: 'args',
    sessionIsolationMode: 'log_capture',
    logFileFlag: '--log-file',
    resumeByIdFlag: '--conversation',
    // Empirically verified on agy 1.5.14: `--sandbox` alone restricts terminal commands but does
    // not prevent file edits; pairing with `--mode plan` enforces read-only planning mode.
    readOnlyArgs: ['--mode', 'plan', '--sandbox'],
    // Empirically verified on agy 1.5.14: `--settings` accepts ONLY settings.json keys (e.g.
    // `agentMode`, `model`, `verbosity`) and FAILS with `unknown setting "hooks"` if passed a
    // `hooks` object. Antigravity hooks live in `hooks.json`, NOT `--settings`.
    settingsFlag: '--settings',
    supportsHooks: true,
    supportsScopedSettingsHooks: false,
    supportsOscStatus: true,
    promptSubmitDelayMs: 60,
    recommendedRoles: ['dev', 'advisor', 'review'],
  },
  omp: {
    id: 'omp',
    name: 'Oh My Pi (omp)',
    description: 'Oh My Pi interactive agent CLI — great for independent cross-model code review.',
    command: 'omp',
    defaultArgs: [],
    modelFlag: '--model',
    // Empirically verified on omp 19.1.1: `--continue` continues the previous session.
    // Do NOT use `--restore`, which requires a mandatory session path (`--restore=<value>`).
    resumeArgs: ['--continue'],
    resumePlacement: 'args',
    sessionIsolationMode: 'session_dir',
    sessionDirFlag: '--session-dir',
    systemPromptFlag: '--append-system-prompt',
    systemPromptMode: 'flag',
    // Empirically verified on omp 19.1.1: `omp` has no `ls` built-in tool, and `find` fails with
    // `Built-in tool unavailable in this session: find` unless a native judge model is configured.
    // `read,grep,glob` is strictly read-only and starts cleanly in all environments.
    readOnlyArgs: ['--tools', 'read,grep,glob'],
    supportsHooks: false,
    supportsScopedSettingsHooks: false,
    supportsOscStatus: false,
    promptSubmitDelayMs: 60,
    recommendedRoles: ['review', 'dev'],
  },
  pi: {
    id: 'pi',
    name: 'Pi Agent',
    description: 'Lightweight Pi interactive CLI agent with explicit read-only tool allowlists.',
    command: 'pi',
    defaultArgs: [],
    modelFlag: '--model',
    resumeArgs: ['--continue'],
    resumePlacement: 'args',
    sessionIsolationMode: 'session_dir',
    sessionDirFlag: '--session-dir',
    systemPromptFlag: '--append-system-prompt',
    systemPromptMode: 'flag',
    // Empirically verified on pi 1.1.0 (matches `pi --help` read-only example).
    readOnlyArgs: ['--tools', 'read,grep,find,ls'],
    supportsHooks: false,
    supportsScopedSettingsHooks: false,
    supportsOscStatus: false,
    promptSubmitDelayMs: 60,
    recommendedRoles: ['dev', 'review'],
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini CLI',
    description: 'Google Gemini CLI interactive agent with plan approval mode and session resume.',
    command: 'gemini',
    defaultArgs: [],
    modelFlag: '-m',
    // Empirically verified on gemini 0.63.0: `--resume latest` resumes most recent session, and
    // `--approval-mode plan` enforces read-only mode. No CLI append-system-prompt flag exists
    // (`GEMINI_SYSTEM_MD` replaces the entire built-in prompt rather than appending, so omitted).
    resumeArgs: ['--resume', 'latest'],
    resumePlacement: 'args',
    sessionIsolationMode: 'explicit_uuid',
    sessionIdFlag: '--session-id',
    resumeByIdFlag: '--resume',
    readOnlyArgs: ['--approval-mode', 'plan'],
    supportsHooks: true,
    supportsScopedSettingsHooks: false,
    supportsOscStatus: false,
    promptSubmitDelayMs: 60,
    recommendedRoles: ['dev', 'advisor', 'review'],
  },
  shell: {
    id: 'shell',
    name: 'Interactive Shell',
    description: 'Cross-platform interactive shell (bash/zsh on POSIX, PowerShell/cmd on Windows).',
    command: 'auto',
    defaultArgs: [],
    supportsHooks: false,
    supportsScopedSettingsHooks: false,
    supportsOscStatus: true,
    promptSubmitDelayMs: 20,
    recommendedRoles: ['custom', 'dev', 'review', 'advisor'],
  },
} as const;

export const CLI_ADAPTER_LIST: readonly CliAdapterPreset[] = Object.values(DEFAULT_CLI_ADAPTERS);

export function getAdapterPreset(id: string): CliAdapterPreset | undefined {
  return (DEFAULT_CLI_ADAPTERS as Record<string, CliAdapterPreset | undefined>)[id];
}

/**
 * Default 3-pane Squad template: `dev`, `review`, `advisor`.
 * Light-code natural-language guidance — no mandatory plan ceremony, persistent sessions,
 * bounded 2-round review loop with automatic Advisor escalation, and human-gated merge.
 */
export const DEFAULT_SQUAD_TEMPLATE: SquadTemplate = {
  id: 'squad-3pane',
  name: '3-Pane Autonomous Squad (Dev + Review + Advisor)',
  description:
    'Persistent interactive Dev, independent Review, and quiet-by-default Advisor panes collaborating inside an isolated worktree.',
  panes: [
    {
      name: 'Dev',
      role: 'dev',
      adapterId: 'claude',
      permissionScope: 'workspace-write',
      autoRestart: true,
      persistent: true,
      order: 0,
      systemPrompt:
        'You are the Dev pane for this workspace. Follow the repository AGENTS.md and existing conventions directly. Work inside the isolated worktree, verify your changes, and hand off to the Review pane when ready. Never run git push or touch the main checkout.',
    },
    {
      name: 'Review',
      role: 'review',
      adapterId: 'codex',
      permissionScope: 'read-only',
      autoRestart: true,
      persistent: true,
      order: 1,
      systemPrompt:
        'You are the independent Review pane. Focus on real production bugs, regressions, security/data-loss risks, and missing tests — avoid bikeshedding. Send concise actionable findings back to Dev or approve when ready. After 2 review rounds, escalate to Advisor instead of looping.',
    },
    {
      name: 'Advisor',
      role: 'advisor',
      adapterId: 'claude',
      permissionScope: 'read-only',
      autoRestart: true,
      persistent: true,
      order: 2,
      systemPrompt:
        'You are the Advisor pane supervising Dev and Review. Stay quiet when nothing needs attention; do not invent busywork. Break review deadlocks, triage patrol alerts, deduplicate redundant issues, and surface crisp summaries when human approval or merge is needed.',
    },
  ],
};

export const SQUAD_DUAL_REVIEW_TEMPLATE: SquadTemplate = {
  id: 'squad-4pane-dual-review',
  name: '4-Pane Dual Heterogeneous Review',
  description:
    '4-pane autonomous squad with Dev + Advisor on the Main tab and two heterogeneous read-only Review panes (omp + agy) on the Review tab.',
  defaultReviewMode: 'advisor_synthesizes',
  panes: [
    {
      name: 'Dev',
      role: 'dev',
      adapterId: 'claude',
      tab: 'Main',
      permissionScope: 'workspace-write',
      autoRestart: true,
      persistent: true,
      order: 0,
      systemPrompt:
        'You are the Dev pane for this workspace. Follow the repository AGENTS.md and existing conventions directly. Work inside the isolated worktree, verify your changes, and hand off to the Review panes when ready. Never run git push or touch the main checkout.',
    },
    {
      name: 'Advisor',
      role: 'advisor',
      adapterId: 'claude',
      tab: 'Main',
      permissionScope: 'read-only',
      autoRestart: true,
      persistent: true,
      order: 1,
      systemPrompt:
        'You are the Advisor pane supervising Dev, Review A, and Review B. Stay quiet when nothing needs attention; synthesize multi-reviewer feedback, deduplicate overlapping findings, break review deadlocks, and surface crisp conclusions when merge approval is ready.',
    },
    {
      name: 'Review A',
      role: 'review',
      adapterId: 'omp',
      tab: 'Review',
      permissionScope: 'read-only',
      autoRestart: true,
      persistent: true,
      order: 2,
      systemPrompt:
        'You are independent Review pane A. Focus on real production bugs, regressions, edge cases, and missing tests — avoid bikeshedding. Record concise actionable verdicts tied to the exact HEAD SHA.',
    },
    {
      name: 'Review B',
      role: 'review',
      adapterId: 'agy',
      tab: 'Review',
      permissionScope: 'read-only',
      autoRestart: true,
      persistent: true,
      order: 3,
      systemPrompt:
        'You are independent Review pane B providing a heterogeneous second opinion. Focus on security, data-loss risks, concurrency/state invariants, and architectural regressions — avoid bikeshedding. Record concise actionable verdicts tied to the exact HEAD SHA.',
    },
  ],
};

export const SQUAD_TEMPLATES: readonly SquadTemplate[] = [
  DEFAULT_SQUAD_TEMPLATE,
  {
    id: 'squad-2pane',
    name: '2-Pane Pair (Dev + Review)',
    description: 'Lightweight Dev + independent Review pair without a dedicated Advisor pane.',
    panes: DEFAULT_SQUAD_TEMPLATE.panes.slice(0, 2),
  },
  {
    id: 'squad-solo',
    name: 'Solo Dev Pane',
    description: 'Single persistent Dev pane with Kanban board and worktree merge gate.',
    panes: DEFAULT_SQUAD_TEMPLATE.panes.slice(0, 1),
  },
  SQUAD_DUAL_REVIEW_TEMPLATE,
];

export function getSquadTemplate(id: string): SquadTemplate | undefined {
  return SQUAD_TEMPLATES.find((t) => t.id === id);
}

/**
 * Resolve the default interactive shell cleanly across Linux, macOS, and Windows.
 * Pure helper (no Node-only imports) so it can be reused in both daemon and renderer.
 */
export function resolvePlatformShell(
  platform: string = typeof process !== 'undefined' ? process.platform : 'linux',
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {},
): { command: string; args: string[] } {
  if (platform === 'win32') {
    const comspec = env.COMSPEC || 'powershell.exe';
    const isCmd = comspec.toLowerCase().endsWith('cmd.exe');
    return isCmd
      ? { command: comspec, args: [] }
      : { command: 'powershell.exe', args: ['-NoLogo'] };
  }

  if (platform === 'darwin') {
    const shell = env.SHELL || '/bin/zsh';
    return { command: shell, args: ['-l'] };
  }

  const shell = env.SHELL || '/bin/bash';
  return { command: shell, args: [] };
}

/**
 * Resolve the cross-platform application data directory path without Node `os`/`path` imports.
 */
export function resolveDefaultDataDir(
  platform: string = typeof process !== 'undefined' ? process.platform : 'linux',
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {},
  homeDir = '~',
): string {
  if (env.TWENTYFOUR_DATA_DIR && env.TWENTYFOUR_DATA_DIR.trim().length > 0) {
    return env.TWENTYFOUR_DATA_DIR.trim();
  }

  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || env.APPDATA || `${homeDir}\\AppData\\Local`;
    return `${base.replace(/[\\/]+$/, '')}\\24hours`;
  }

  if (platform === 'darwin') {
    const base = homeDir.replace(/\/+$/, '');
    return `${base}/Library/Application Support/24hours`;
  }

  const xdgData = env.XDG_DATA_HOME || `${homeDir.replace(/\/+$/, '')}/.local/share`;
  return `${xdgData.replace(/\/+$/, '')}/24hours`;
}
