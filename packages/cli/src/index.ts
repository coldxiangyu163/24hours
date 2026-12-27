#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { APP_VERSION } from '@24hours/shared';
import { CliUsageError, parseCliArgs } from './args.js';
import {
  DaemonApiError,
  DaemonClient,
  resolveAuthToken,
  resolveDaemonUrl,
  resolveHookToken,
  resolvePaneId,
  type FetchLike,
} from './client.js';
import { readSkillMarkdown, resolveSkillFilePath } from './install.js';
import type { CliCommandContext, OfflineCommandContext } from './commands/context.js';
import { buildHelpText } from './commands/help.js';
import { handleInstallBinCommand, handleSkillCommand } from './commands/installSkill.js';
import {
  handleEscalateCommand,
  handleHandoffCommand,
  handlePanesCommand,
  handleReadCommand,
  handleReceiptCommand,
  handleSendCommand,
  handleStatusCommand,
} from './commands/panes.js';
import { handleAlertsCommand, handlePatrolsCommand } from './commands/patrolsAlerts.js';
import { handleResourcesCommand } from './commands/resources.js';
import { handlePlansCommand } from './commands/plans.js';
import { handleDeliveryCommand, handleOrdersCommand } from './commands/orders.js';
import { handleTasksCommand } from './commands/tasks.js';
import { handleUpdateCommand } from './commands/update.js';
import { handleDigestCommand, handleWebhooksCommand } from './commands/webhooksDigest.js';
import {
  handleAdaptersCommand,
  handleHealthCommand,
  handleHookCommand,
  handleMemoryCommand,
  handleWorkspacesCommand,
} from './commands/workspaces.js';

export { parseCliArgs, CliUsageError } from './args.js';
export { toCompactTask, type CompactTaskSummary } from './format.js';
export {
  DaemonApiError,
  DaemonClient,
  matchWorkspaceByCwd,
  resolveAuthToken,
  resolveDaemonUrl,
  resolveHookToken,
  resolvePaneId,
  resolvePaneTarget,
  resolveWorkspaceRef,
} from './client.js';
export {
  AGENT_SKILL_ROOT_CATALOG,
  DEFAULT_AGENT_SKILL_ROOTS,
  InstallConflictError,
  InstallSourceUnavailableError,
  buildWindowsAddToPathCommand,
  collectInstallConflicts,
  ensureCliShim,
  executeCliAndSkillsInstall,
  inspectCliAndSkillsStatus,
  inspectCliBinStatus,
  inspectSkillTargetsStatus,
  installCliBin,
  installSkill,
  isManagedCliShimContent,
  isPackagedOrEphemeralPath,
  readSkillMarkdown,
  resolveSkillDir,
  resolveSkillFilePath,
  syncDurableCliRuntime,
} from './install.js';
export { buildHelpText } from './commands/help.js';

export interface CliRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  fetchImpl?: FetchLike;
}

export function getDaemonUrl(env: NodeJS.ProcessEnv = process.env): string {
  return resolveDaemonUrl(undefined, env);
}

export async function runCli(
  argv: string[],
  runtime: CliRuntimeOptions = {},
): Promise<number> {
  const env = runtime.env ?? process.env;
  const cwd = runtime.cwd ?? process.cwd();
  const writeOut = runtime.stdout ?? ((s: string) => process.stdout.write(`${s}\n`));
  const writeErr = runtime.stderr ?? ((s: string) => process.stderr.write(`${s}\n`));

  const printOutput = (jsonMode: boolean, data: unknown, formatted: string): void => {
    if (jsonMode) {
      writeOut(JSON.stringify(data, null, 2));
    } else {
      writeOut(formatted);
    }
  };

  try {
    const parsed = parseCliArgs(argv);
    const { globals, positionals, options } = parsed;
    const baseUrl = resolveDaemonUrl(globals, env);
    const authToken = resolveAuthToken(globals, env);
    const [command, ...rest] = positionals;

    if (globals.version) {
      writeOut(APP_VERSION);
      return 0;
    }

    if (globals.skill) {
      const content = readSkillMarkdown();
      if (globals.json) {
        writeOut(JSON.stringify({ path: resolveSkillFilePath(), content }, null, 2));
      } else {
        writeOut(content.trimEnd());
      }
      return 0;
    }

    if (!command || command === 'help' || globals.help) {
      writeOut(buildHelpText(baseUrl));
      return 0;
    }

    if (options['dry-run'] && command !== 'update' && command !== 'install-bin' &&
        !(command === 'skill' && rest[0] === 'install') &&
        !(command === 'patrols' && rest[0] === 'run')) {
      throw new CliUsageError('--dry-run is only supported by update, install-bin, skill install and patrols run.');
    }

    const offlineCtx: OfflineCommandContext = {
      env,
      cwd,
      baseUrl,
      globals,
      options,
      rest,
      writeOut,
      writeErr,
      printOutput,
    };

    // --- Offline commands: skill, install-bin & update (no daemon required) ---
    if (command === 'skill') {
      return handleSkillCommand(offlineCtx);
    }

    if (command === 'install-bin') {
      return handleInstallBinCommand(offlineCtx);
    }

    if (command === 'update') {
      return await handleUpdateCommand(offlineCtx, runtime.fetchImpl);
    }

    const client = new DaemonClient({
      baseUrl,
      authToken,
      paneId: resolvePaneId(env),
      hookToken: resolveHookToken(env),
      actorSource: env.TWENTYFOUR_ACTOR_SOURCE,
      patrolId: env.TWENTYFOUR_PATROL_ID,
      fetchImpl: runtime.fetchImpl,
    });

    const ctx: CliCommandContext = {
      ...offlineCtx,
      client,
    };

    switch (command) {
      case 'hook':
        return await handleHookCommand(ctx);
      case 'health':
        return await handleHealthCommand(ctx);
      case 'adapters':
        return await handleAdaptersCommand(ctx);
      case 'workspaces':
      case 'workspace':
        return await handleWorkspacesCommand(ctx);
      case 'status':
        return await handleStatusCommand(ctx);
      case 'panes':
        return await handlePanesCommand(ctx);
      case 'receipt':
        return await handleReceiptCommand(ctx);
      case 'read':
        return await handleReadCommand(ctx);
      case 'send':
        return await handleSendCommand(ctx);
      case 'handoff':
        return await handleHandoffCommand(ctx);
      case 'escalate':
        return await handleEscalateCommand(ctx);
      case 'memory':
        return await handleMemoryCommand(ctx);
      case 'resources':
        return await handleResourcesCommand(ctx);
      case 'plans':
        return await handlePlansCommand(ctx);
      case 'delivery':
        return await handleDeliveryCommand(ctx);
      case 'orders':
        return await handleOrdersCommand(ctx);
      case 'tasks':
      case 'task':
        return await handleTasksCommand(ctx);
      case 'patrols':
        return await handlePatrolsCommand(ctx);
      case 'alerts':
        return await handleAlertsCommand(ctx);
      case 'webhooks':
      case 'webhook':
        return await handleWebhooksCommand(ctx);
      case 'digest':
        return await handleDigestCommand(ctx);
      default:
        throw new CliUsageError(`Unknown command: "${command}". Run "24h help" for usage.`);
    }
  } catch (err) {
    if (err instanceof CliUsageError) {
      writeErr(`[24h] ${err.message}`);
      return 2;
    }
    if (err instanceof DaemonApiError) {
      writeErr(`[24h] ${err.message}`);
      return 1;
    }
    writeErr(`[24h] ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

const BROKEN_PIPE_ERROR_CODES = new Set([
  'EPIPE',
  'EOF',
  'ECONNRESET',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
]);

function isBrokenPipeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as NodeJS.ErrnoException).code;
  return typeof code === 'string' && BROKEN_PIPE_ERROR_CODES.has(code);
}

export interface TrackedStreamWriter {
  writeLine: (line: string) => void;
  flush: () => Promise<void>;
  hasBrokenPipe: () => boolean;
  getUnexpectedError: () => Error | undefined;
}

/**
 * Tracks all writes to a process output stream (`stdout` / `stderr`) so non-TTY pipe
 * outputs larger than the 64KB kernel pipe buffer flush completely before process exit,
 * while gracefully absorbing downstream `EPIPE` closures without crashing.
 */
export function createTrackedStreamWriter(
  stream: Pick<
    NodeJS.WriteStream,
    | 'write'
    | 'on'
    | 'once'
    | 'off'
    | 'destroyed'
    | 'writableEnded'
    | 'writableLength'
    | 'writableNeedDrain'
  >,
): TrackedStreamWriter {
  let brokenPipe = false;
  let unexpectedError: Error | undefined;
  const pendingWrites: Promise<void>[] = [];

  const onError = (err: unknown): void => {
    if (isBrokenPipeError(err)) {
      brokenPipe = true;
      return;
    }
    unexpectedError ??= err instanceof Error ? err : new Error(String(err));
  };
  stream.on('error', onError);

  const writeLine = (line: string): void => {
    if (brokenPipe || stream.destroyed || stream.writableEnded) return;
    const done = new Promise<void>((resolveWrite) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        stream.off('close', finish);
        resolveWrite();
      };
      stream.once('close', finish);
      try {
        stream.write(`${line}\n`, (err) => {
          if (err) {
            if (isBrokenPipeError(err)) {
              brokenPipe = true;
            } else {
              unexpectedError ??= err;
            }
          }
          finish();
        });
      } catch (err) {
        if (isBrokenPipeError(err)) {
          brokenPipe = true;
        } else {
          unexpectedError ??= err instanceof Error ? err : new Error(String(err));
        }
        finish();
      }
    });
    pendingWrites.push(done);
  };

  const flush = async (): Promise<void> => {
    if (pendingWrites.length > 0) {
      await Promise.all(pendingWrites.splice(0, pendingWrites.length));
    }
    if (
      !brokenPipe &&
      !stream.destroyed &&
      !stream.writableEnded &&
      (stream.writableLength > 0 || stream.writableNeedDrain)
    ) {
      await new Promise<void>((resolveDrain) => {
        const finish = (): void => {
          stream.off('drain', finish);
          stream.off('close', finish);
          stream.off('error', onDrainErr);
          resolveDrain();
        };
        const onDrainErr = (err: unknown): void => {
          onError(err);
          finish();
        };
        stream.once('drain', finish);
        stream.once('close', finish);
        stream.once('error', onDrainErr);
      });
    }
  };

  return {
    writeLine,
    flush,
    hasBrokenPipe: () => brokenPipe,
    getUnexpectedError: () => unexpectedError,
  };
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  }
}

if (isExecutedDirectly()) {
  const stdoutWriter = createTrackedStreamWriter(process.stdout);
  const stderrWriter = createTrackedStreamWriter(process.stderr);

  runCli(process.argv.slice(2), {
    stdout: stdoutWriter.writeLine,
    stderr: stderrWriter.writeLine,
  })
    .then(async (code) => {
      await Promise.all([stdoutWriter.flush(), stderrWriter.flush()]);
      const exitCode =
        code === 0 && (stdoutWriter.getUnexpectedError() || stderrWriter.getUnexpectedError())
          ? 1
          : code;
      process.exit(exitCode);
    })
    .catch(async (err) => {
      stderrWriter.writeLine(
        `[24h] fatal error: ${err instanceof Error ? err.message : String(err)}`,
      );
      await Promise.all([stdoutWriter.flush(), stderrWriter.flush()]);
      process.exit(1);
    });
}
