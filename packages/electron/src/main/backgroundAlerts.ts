import { NodeWebSocket } from '@24hours/daemon';
import {
  API_ROUTES,
  parseWsServerEvent,
  type Alert,
} from '@24hours/shared';
import type { NotificationTarget } from '../shared/ipc.js';

export const BACKGROUND_NOTIFY_ALERT_KINDS: ReadonlySet<Alert['kind']> = new Set([
  'merge_ready',
  'review_escalated',
  'pane_exited',
  'pane_stalled',
  'human_input_needed',
]);

const DEDUP_WINDOW_MS = 10_000;
const MAX_RECONNECT_DELAY_MS = 15_000;

export interface BackgroundWebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
  terminate?: () => void;
}

export interface BackgroundWebSocketOptions {
  headers?: Record<string, string>;
}

export type BackgroundWebSocketFactory = (
  url: string,
  options?: BackgroundWebSocketOptions,
) => BackgroundWebSocketLike;

export interface BackgroundAlertWatcherOptions {
  onNotify: (title: string, body: string, target: NotificationTarget) => void;
  createWebSocket?: BackgroundWebSocketFactory;
  reconnectBaseMs?: number;
}

function buildDaemonWsUrl(daemonUrl: string): string {
  const normalized = daemonUrl.replace(/\/+$/, '');
  const wsBase = normalized.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://');
  return `${wsBase}${API_ROUTES.WS}`;
}

function defaultCreateWebSocket(
  url: string,
  options?: BackgroundWebSocketOptions,
): BackgroundWebSocketLike {
  const ws = new NodeWebSocket(
    url,
    options?.headers ? { headers: options.headers } : undefined,
  );
  // Keep a baseline error listener attached so terminating/closing during CONNECTING
  // never emits an unhandled Node EventEmitter 'error' event that crashes the process.
  ws.on('error', () => {
    // Handled via onerror/onclose lifecycle
  });
  return ws as unknown as BackgroundWebSocketLike;
}

/**
 * Ultra-lightweight main-process alert subscriber active ONLY while the Electron
 * renderer window is suspended (destroyed) in low-memory tray mode.
 *
 * Subscribes solely to wildcard workspace metadata events (`workspaceId: '*'`)
 * with zero PTY output subscriptions, keeping native OS notifications alive while
 * reclaiming ~250+ MB of Chromium Renderer + GPU memory.
 */
export class BackgroundAlertWatcher {
  private readonly onNotify: BackgroundAlertWatcherOptions['onNotify'];
  private readonly createWebSocket: BackgroundWebSocketFactory;
  private readonly reconnectBaseMs: number;

  private active = false;
  private daemonUrl = '';
  private authToken: string | undefined;
  private ws: BackgroundWebSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private recentNotifKeys = new Map<string, number>();

  constructor(options: BackgroundAlertWatcherOptions) {
    this.onNotify = options.onNotify;
    this.createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 1000;
  }

  isRunning(): boolean {
    return this.active;
  }

  start(daemonUrl: string, authToken?: string): void {
    const cleanUrl = daemonUrl.replace(/\/+$/, '');
    if (!cleanUrl) return;
    if (this.active && this.daemonUrl === cleanUrl && this.authToken === authToken) {
      return;
    }

    this.stop();
    this.active = true;
    this.daemonUrl = cleanUrl;
    this.authToken = authToken;
    this.reconnectAttempt = 0;
    this.openSocket();
  }

  stop(): void {
    this.active = false;
    this.clearReconnectTimer();
    this.closeSocket();
    this.recentNotifKeys.clear();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private closeSocket(): void {
    if (!this.ws) return;
    const sock = this.ws;
    this.ws = null;
    sock.onopen = null;
    sock.onmessage = null;
    sock.onclose = null;
    // Keep a silent error sink attached before closing/terminating: Node `ws` emits `'error'`
    // when aborted while still CONNECTING (`readyState === 0`), which would otherwise crash.
    sock.onerror = () => {
      // ignore teardown errors
    };
    try {
      if (sock.readyState === 0 && typeof sock.terminate === 'function') {
        sock.terminate();
      } else {
        sock.close();
      }
    } catch {
      // ignore close errors
    }
  }

  private openSocket(): void {
    if (!this.active || !this.daemonUrl) return;

    let sock: BackgroundWebSocketLike;
    try {
      const trimmedToken = this.authToken?.trim();
      const wsOptions: BackgroundWebSocketOptions | undefined = trimmedToken
        ? { headers: { Authorization: `Bearer ${trimmedToken}` } }
        : undefined;
      sock = this.createWebSocket(buildDaemonWsUrl(this.daemonUrl), wsOptions);
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.ws = sock;

    sock.onopen = () => {
      if (!this.active || this.ws !== sock) return;
      this.reconnectAttempt = 0;
      try {
        sock.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId: '*' }));
      } catch {
        // ignore send errors
      }
    };

    sock.onmessage = (ev) => {
      if (!this.active) return;
      const raw = typeof ev.data === 'string' ? ev.data : String(ev.data ?? '');
      if (!raw) return;

      const parsed = parseWsServerEvent(raw);
      if (!parsed.ok) return;

      const event = parsed.data;
      if (event.type !== 'alert:created') return;
      const alert = event.alert;
      if (!BACKGROUND_NOTIFY_ALERT_KINDS.has(alert.kind)) return;

      const now = Date.now();
      const dedupKey = `alert:${alert.id || `${alert.workspaceId}:${alert.kind}:${alert.paneId ?? alert.taskId ?? ''}`}`;
      const prevTs = this.recentNotifKeys.get(dedupKey);
      if (prevTs !== undefined && now - prevTs < DEDUP_WINDOW_MS) {
        return;
      }
      this.recentNotifKeys.set(dedupKey, now);
      if (this.recentNotifKeys.size > 50) {
        for (const [k, ts] of this.recentNotifKeys) {
          if (now - ts >= DEDUP_WINDOW_MS) {
            this.recentNotifKeys.delete(k);
          }
        }
      }

      const target: NotificationTarget = {
        workspaceId: alert.workspaceId,
        ...(alert.taskId ? { taskId: alert.taskId } : {}),
        ...(alert.paneId ? { paneId: alert.paneId } : {}),
        view: alert.taskId ? 'board' : alert.paneId ? 'panes' : undefined,
      };
      this.onNotify(alert.title, alert.message, target);
    };

    sock.onerror = () => {
      // onclose triggers reconnect while active
    };

    sock.onclose = () => {
      if (this.ws === sock) {
        this.ws = null;
      }
      if (this.active) {
        this.scheduleReconnect();
      }
    };
  }

  private scheduleReconnect(): void {
    if (!this.active) return;
    this.clearReconnectTimer();
    const delayMs = Math.min(
      MAX_RECONNECT_DELAY_MS,
      this.reconnectBaseMs * Math.pow(1.6, this.reconnectAttempt),
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delayMs);
  }
}
