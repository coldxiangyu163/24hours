import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function newId(prefix?: string): string {
  const raw = randomUUID().replace(/-/g, '').slice(0, 12);
  return prefix ? `${prefix}_${raw}` : raw;
}

export function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString('hex');
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function slugify(input: string, maxLen = 32): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/, '');
  return slug || 'task';
}

export interface ExecFileCaptureResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export async function execFileCapture(
  file: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    killSignal?: NodeJS.Signals;
    maxBuffer?: number;
    windowsVerbatimArguments?: boolean;
    input?: string;
  } = {},
): Promise<ExecFileCaptureResult> {
  if (options.input !== undefined) {
    const maxBuffer = options.maxBuffer ?? 8 * 1024 * 1024;
    const timeoutMs = options.timeoutMs ?? 30_000;
    const killSignal = options.killSignal ?? 'SIGTERM';

    return new Promise<ExecFileCaptureResult>((resolve) => {
      const child = spawn(file, args, {
        cwd: options.cwd,
        env: options.env,
        windowsHide: true,
        windowsVerbatimArguments: options.windowsVerbatimArguments,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;
      let bufferExceeded = false;

      const finish = (exitCode: number, fallbackErr?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8') || fallbackErr || '';
        resolve({ stdout, stderr, exitCode });
      };

      const timer = setTimeout(() => {
        try {
          child.kill(killSignal);
        } catch {
          // ignore
        }
        finish(1, `Command timed out after ${timeoutMs}ms`);
      }, Math.max(50, timeoutMs));

      child.stdout?.on('data', (chunk: Buffer) => {
        if (bufferExceeded) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > maxBuffer) {
          bufferExceeded = true;
          try {
            child.kill(killSignal);
          } catch {
            // ignore
          }
          finish(1, 'stdout maxBuffer exceeded');
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (bufferExceeded) return;
        stderrBytes += chunk.length;
        if (stderrBytes > maxBuffer) {
          bufferExceeded = true;
          try {
            child.kill(killSignal);
          } catch {
            // ignore
          }
          finish(1, 'stderr maxBuffer exceeded');
          return;
        }
        stderrChunks.push(chunk);
      });

      child.stdin?.on('error', () => {
        // Ignore EPIPE when child exits before reading full stdin
      });
      child.stdin?.end(options.input, 'utf8');

      child.on('error', (err) => {
        finish(1, err.message);
      });

      child.on('close', (code) => {
        finish(typeof code === 'number' ? code : 1);
      });
    });
  }

  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeoutMs ?? 30_000,
      killSignal: options.killSignal ?? 'SIGTERM',
      maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
      windowsHide: true,
      windowsVerbatimArguments: options.windowsVerbatimArguments,
    });
    return {
      stdout: String(stdout ?? ''),
      stderr: String(stderr ?? ''),
      exitCode: 0,
    };
  } catch (err: unknown) {
    const e = err as {
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      code?: number | string;
      message?: string;
    };
    const exitCode = typeof e.code === 'number' ? e.code : 1;
    return {
      stdout: e.stdout ? String(e.stdout) : '',
      stderr: e.stderr ? String(e.stderr) : e.message ?? String(err),
      exitCode,
    };
  }
}

export interface ShellCommandResult {
  /** True when truncation was detected and stdout contained non-whitespace text. */
  stdoutTruncated?: boolean;
  stdoutHash?: string;
  stdout: string;
  stderr: string;
  combinedTail: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
}

/**
 * Kills a child process and its entire descendant process tree cross-platform:
 * - POSIX: negative PGID (`-pid`) on a detached process group
 * - Windows: `taskkill /PID <pid> /T /F`
 */
export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
    return;
  }

  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {
      // ignore errors if process already exited
    });
    try {
      child.kill();
    } catch {
      // ignore
    }
    return;
  }

  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}

export function buildShellSpawnSpec(
  command: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): {
  shell: string;
  shellArgs: string[];
  windowsVerbatimArguments: boolean;
} {
  if (platform === 'win32') {
    return {
      shell: env.COMSPEC || 'cmd.exe',
      // With `/s /c` + `windowsVerbatimArguments: true`, cmd.exe strips only the outer quotes
      // and executes `command` verbatim without Node/libuv backslash-escaping inner quotes.
      shellArgs: ['/d', '/s', '/c', `"${command}"`],
      windowsVerbatimArguments: true,
    };
  }
  return {
    shell: '/bin/sh',
    shellArgs: ['-c', command],
    windowsVerbatimArguments: false,
  };
}

/**
 * Executes a shell command string with cross-platform process-tree timeout enforcement
 * and bounded output capture.
 */
export function runShellCommand(
  command: string,
  options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs: number;
    maxCaptureBytes?: number;
    detectStdoutTruncation?: boolean;
    signal?: AbortSignal;
  },
): Promise<ShellCommandResult> {
  const startedMs = Date.now();
  options.signal?.throwIfAborted();
  const maxCapture = options.maxCaptureBytes ?? 64 * 1024;

  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const { shell, shellArgs, windowsVerbatimArguments } = buildShellSpawnSpec(
      command,
      process.platform,
      options.env ?? process.env,
    );

    const child = spawn(shell, shellArgs, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      detached: !isWin,
      windowsHide: true,
      windowsVerbatimArguments,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stdoutTruncated = false;
    let stderr = '';
    let combined = '';
    let timedOut = false;
    let settled = false;

    const appendBounded = (prev: string, chunk: string): string => {
      const next = prev + chunk;
      return next.length > maxCapture ? next.slice(next.length - maxCapture) : next;
    };

    // Delay hashing until truncation. Keep a digest at the last non-space so
    // trailing whitespace outside the display tail cannot hide the full body.
    let hash: ReturnType<typeof createHash> | undefined;
    let trimmedHash: ReturnType<typeof createHash> | undefined;
    const appendHash = (chunk: string) => {
      const part = trimmedHash ? chunk : chunk.trimStart();
      const body = part.trimEnd();
      if (body) {
        hash!.update(body);
        trimmedHash = hash!.copy();
      }
      if (part.length > body.length) hash!.update(part.slice(body.length));
    };
    child.stdout?.setEncoding('utf8').on('data', (text: string) => {
      if (options.detectStdoutTruncation) {
        if (!stdoutTruncated && stdout.length + text.length > maxCapture) {
          stdoutTruncated = true;
          hash = createHash('sha256');
          appendHash(stdout);
        }
        if (stdoutTruncated) appendHash(text);
      }
      stdout = appendBounded(stdout, text);
      combined = appendBounded(combined, text);
    });

    child.stderr?.setEncoding('utf8').on('data', (text: string) => {
      stderr = appendBounded(stderr, text);
      combined = appendBounded(combined, text);
    });

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      resolve({
        stdout,
        ...(trimmedHash ? { stdoutTruncated: true, stdoutHash: trimmedHash.digest('hex') } : {}),
        stderr,
        combinedTail: combined.slice(-8192),
        exitCode,
        timedOut,
        durationMs: Date.now() - startedMs,
      });
    };

    const abort = () => {
      killProcessTree(child);
      // Fallback in case close event is delayed after SIGKILL
      setTimeout(() => finish(null), 500).unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      abort();
    }, Math.max(100, options.timeoutMs));
    options.signal?.addEventListener('abort', abort, { once: true });

    child.on('error', (err) => {
      stderr = appendBounded(stderr, err.message);
      combined = appendBounded(combined, err.message);
      finish(null);
    });

    child.on('close', (code) => {
      finish(code);
    });
  });
}
