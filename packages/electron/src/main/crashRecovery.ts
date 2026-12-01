export const RENDERER_CRASH_WINDOW_MS = 5 * 60 * 1_000;
export const RENDERER_CRASH_MAX_RECOVERIES = 3;

export const IGNORED_RENDERER_GONE_REASONS: ReadonlySet<string> = new Set([
  'clean-exit',
  'killed',
]);

export interface RendererCrashEvent {
  reason: string;
  exitCode?: number;
  isQuitting: boolean;
  nowMs?: number;
}

export type RendererCrashDecision =
  | { action: 'ignore'; reason: string }
  | { action: 'recover'; attempt: number; maxAttempts: number; windowMs: number }
  | { action: 'give_up'; attemptsInWindow: number; maxAttempts: number; windowMs: number };

/**
 * Rolling-window rate limiter for automatic main-window recovery on `render-process-gone`.
 * Allows up to 3 automatic recoveries within a 5-minute window while ignoring normal exits,
 * explicit kills, and app shutdowns so crash loops stop cleanly without affecting the daemon.
 */
export class RendererCrashRecovery {
  private readonly maxRecoveries: number;
  private readonly windowMs: number;
  private recoveryTimestamps: number[] = [];

  constructor(options?: { maxRecoveries?: number; windowMs?: number }) {
    this.maxRecoveries = Math.max(1, Math.floor(options?.maxRecoveries ?? RENDERER_CRASH_MAX_RECOVERIES));
    this.windowMs = Math.max(1, Math.floor(options?.windowMs ?? RENDERER_CRASH_WINDOW_MS));
  }

  evaluate(event: RendererCrashEvent): RendererCrashDecision {
    if (event.isQuitting) {
      return { action: 'ignore', reason: 'quitting' };
    }
    if (IGNORED_RENDERER_GONE_REASONS.has(event.reason)) {
      return { action: 'ignore', reason: event.reason };
    }

    const now = event.nowMs ?? Date.now();
    const cutoff = now - this.windowMs;
    this.recoveryTimestamps = this.recoveryTimestamps.filter((ts) => ts > cutoff);

    if (this.recoveryTimestamps.length >= this.maxRecoveries) {
      return {
        action: 'give_up',
        attemptsInWindow: this.recoveryTimestamps.length,
        maxAttempts: this.maxRecoveries,
        windowMs: this.windowMs,
      };
    }

    this.recoveryTimestamps.push(now);
    return {
      action: 'recover',
      attempt: this.recoveryTimestamps.length,
      maxAttempts: this.maxRecoveries,
      windowMs: this.windowMs,
    };
  }

  reset(): void {
    this.recoveryTimestamps = [];
  }
}
