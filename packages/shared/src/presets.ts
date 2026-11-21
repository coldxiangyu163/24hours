import type {
  CliAdapterPreset,
  KnownAdapterId,
  SquadTemplate,
} from './types/domain.js';

/**
 * Default CLI adapter presets covering the major coding-agent CLIs plus native shells.
 * Users can override command, args, model, and env per pane in workspace settings.
 */
export const DEFAULT_CLI_ADAPTERS: Readonly<Record<KnownAdapterId, CliAdapterPreset>> = {
  claude: {
    id: 'claude',
    name: 'Claude Code',
    description: 'Anthropic Claude Code interactive terminal agent with native lifecycle hooks.',
    command: 'claude',
    defaultArgs: [],
    modelFlag: '--model',
    resumeArgs: ['--continue'],
    systemPromptFlag: '--append-system-prompt',
    readOnlyArgs: ['--permission-mode', 'plan'],
    supportsHooks: true,
    supportsOscStatus: false,
    promptSubmitDelayMs: 60,
    recommendedRoles: ['dev', 'review', 'advisor'],
  },
  codex: {
    id: 'codex',
    name: 'Codex CLI',
    description: 'OpenAI Codex interactive CLI with sandbox modes and Claude-compatible hooks.',
    command: 'codex',
    defaultArgs: [],
    modelFlag: '-m',
    resumeArgs: ['resume', '--last'],
    readOnlyArgs: ['-s', 'read-only'],
    supportsHooks: true,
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
    supportsHooks: false,
    supportsOscStatus: false,
    promptSubmitDelayMs: 80,
    recommendedRoles: ['dev', 'review'],
  },
  agy: {
    id: 'agy',
    name: 'Antigravity CLI (agy)',
    description: 'Antigravity interactive agent CLI with session resume and per-session hooks.',
    command: 'agy',
    defaultArgs: [],
    modelFlag: '--model',
    resumeArgs: ['-c'],
    readOnlyArgs: ['--sandbox'],
    supportsHooks: true,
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
    resumeArgs: ['--restore'],
    supportsHooks: false,
    supportsOscStatus: false,
    promptSubmitDelayMs: 60,
    recommendedRoles: ['review', 'dev'],
  },
  pi: {
    id: 'pi',
    name: 'Pi Agent',
    description: 'Lightweight Pi interactive CLI agent and wrapper host.',
    command: 'pi',
    defaultArgs: [],
    modelFlag: '--model',
    supportsHooks: false,
    supportsOscStatus: false,
    promptSubmitDelayMs: 60,
    recommendedRoles: ['dev', 'review'],
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini CLI',
    description: 'Google Gemini CLI interactive agent with hooks and multi-model support.',
    command: 'gemini',
    defaultArgs: [],
    modelFlag: '-m',
    supportsHooks: true,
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
