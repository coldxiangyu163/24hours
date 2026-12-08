import {
  CliUsageError,
  getBoolOption,
  getStringListOption,
  getStringOption,
} from '../args.js';
import { formatCliBinInstallResult, formatSkillInstallResult } from '../format.js';
import {
  installCliBin,
  installSkill,
  readSkillMarkdown,
  resolveSkillDir,
  resolveSkillFilePath,
} from '../install.js';
import type { OfflineCommandContext } from './context.js';

export function handleSkillCommand(ctx: OfflineCommandContext): number {
  const { globals, options, rest, env, printOutput } = ctx;
  const sub = rest[0] ?? 'show';
  if (sub === 'show') {
    const content = readSkillMarkdown();
    printOutput(globals.json, { path: resolveSkillFilePath(), content }, content.trimEnd());
    return 0;
  }
  if (sub === 'path') {
    const skillPath = resolveSkillFilePath();
    const skillDir = resolveSkillDir();
    printOutput(globals.json, { path: skillPath, dir: skillDir }, skillPath);
    return 0;
  }
  if (sub === 'install') {
    const result = installSkill({
      targets: getStringListOption(options, 'target'),
      copy: options.copy !== undefined ? getBoolOption(options, 'copy') : undefined,
      force: getBoolOption(options, 'force'),
      dryRun: getBoolOption(options, 'dry-run'),
      homeDir: env.HOME || undefined,
      env,
    });
    printOutput(globals.json, result, formatSkillInstallResult(result));
    return 0;
  }
  throw new CliUsageError(
    `Unknown skill subcommand "${sub}". Use: 24h skill [show | path | install [--target <dir>] [--copy] [--force] [--dry-run]]`,
  );
}

export function handleInstallBinCommand(ctx: OfflineCommandContext): number {
  const { globals, options, env, printOutput } = ctx;
  const result = installCliBin({
    dir: getStringOption(options, 'dir'),
    force: getBoolOption(options, 'force'),
    dryRun: getBoolOption(options, 'dry-run'),
    homeDir: env.HOME || undefined,
    pathEnv: env.PATH,
    env,
  });
  printOutput(globals.json, result, formatCliBinInstallResult(result));
  return 0;
}
