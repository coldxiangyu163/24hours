import {
  API_ROUTES,
  parseWsServerEvent,
  type WsClientMessage,
  type WsServerEvent,
} from '@24hours/shared';

export type WsConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

type PtyDataListener = (data: string, seq: number, isReplay: boolean) => void;
type ServerEventListener = (event: WsServerEvent) => void;
type ConnectionStatusListener = (status: WsConnectionStatus) => void;

const MAX_PANE_CACHE_BYTES = 256 * 1024;

function buildWsUrl(daemonUrl: string, authToken: string): string {
  const normalized = daemonUrl.replace(/\/+$/, '');
  const wsBase = normalized.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://');
  const tokenParam = authToken.trim()
    ? `?token=${encodeURIComponent(authToken.trim())}`
    : '';
  return `${wsBase}${API_ROUTES.WS}${tokenParam}`;
}

export class DaemonWsClient {
  private ws: WebSocket | null = null;
  private daemonUrl = '';
  private authToken = '';
  private status: WsConnectionStatus = 'disconnected';
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private manuallyClosed = false;

  private subscribedWorkspaceId: string | null = null;
  private ptyListeners = new Map<string, Set<PtyDataListener>>();
  private paneCache = new Map<string, string>();
  private lastSeqByPane = new Map<string, number>();
  private eventListeners = new Set<ServerEventListener>();
  private statusListeners = new Set<ConnectionStatusListener>();

  getStatus(): WsConnectionStatus {
    return this.status;
  }

  onStatus(listener: ConnectionStatusListener): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  onEvent(listener: ServerEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  connect(daemonUrl: string, authToken = ''): void {
    const cleanUrl = daemonUrl.replace(/\/+$/, '');
    if (
      this.ws &&
      this.daemonUrl === cleanUrl &&
      this.authToken === authToken &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    this.daemonUrl = cleanUrl;
    this.authToken = authToken;
    this.manuallyClosed = false;
    this.reconnectAttempt = 0;
    this.clearTimers();
    this.closeSocketOnly();
    this.openSocket(false);
  }

  disconnect(): void {
    this.manuallyClosed = true;
    this.clearTimers();
    this.closeSocketOnly();
    this.setStatus('disconnected');
  }

  subscribeWorkspace(workspaceId: string | null): void {
    this.subscribedWorkspaceId = workspaceId;
    if (workspaceId && this.ws?.readyState === WebSocket.OPEN) {
      this.send({ type: 'workspace:subscribe', workspaceId });
    }
  }

  subscribePane(paneId: string, listener: PtyDataListener): () => void {
    let set = this.ptyListeners.get(paneId);
    const isFirst = !set || set.size === 0;
    if (!set) {
      set = new Set();
      this.ptyListeners.set(paneId, set);
    }
    set.add(listener);

    // If we already have cached output from earlier in this session and socket is open,
    // reset cache on fresh server replay when we send includeBuffer: true so there is no duplication.
    if (isFirst) {
      this.paneCache.delete(paneId);
      this.lastSeqByPane.delete(paneId);
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.send({ type: 'pty:subscribe', paneId, includeBuffer: true });
      }
    } else {
      const existing = this.paneCache.get(paneId);
      if (existing) {
        listener(existing, this.lastSeqByPane.get(paneId) ?? 0, true);
      }
    }

    return () => {
      const current = this.ptyListeners.get(paneId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.ptyListeners.delete(paneId);
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.send({ type: 'pty:unsubscribe', paneId });
        }
      }
    };
  }

  clearPaneCache(paneId: string): void {
    this.paneCache.delete(paneId);
    this.lastSeqByPane.delete(paneId);
  }

  sendInput(paneId: string, data: string, fromHuman = true): void {
    this.send({ type: 'pty:input', paneId, data, fromHuman });
  }

  sendResize(paneId: string, cols: number, rows: number): void {
    if (cols < 2 || rows < 2) return;
    this.send({ type: 'pty:resize', paneId, cols, rows });
  }

  private send(msg: WsClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private setStatus(status: WsConnectionStatus): void {
    if (this.status === status) return;
    this.status = status;
    for (const listener of this.statusListeners) {
      listener(status);
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private closeSocketOnly(): void {
    if (!this.ws) return;
    const sock = this.ws;
    this.ws = null;
    sock.onopen = null;
    sock.onmessage = null;
    sock.onerror = null;
    sock.onclose = null;
    try {
      sock.close();
    } catch {
      // ignore close errors
    }
  }

  private openSocket(isReconnect: boolean): void {
    if (!this.daemonUrl) return;
    this.setStatus(isReconnect ? 'reconnecting' : 'connecting');

    let ws: WebSocket;
    try {
      ws = new WebSocket(buildWsUrl(this.daemonUrl, this.authToken));
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.ws = ws;

    ws.onopen = () => {
      this.reconnectAttempt = 0;
      this.setStatus('connected');

      if (this.subscribedWorkspaceId) {
        this.send({ type: 'workspace:subscribe', workspaceId: this.subscribedWorkspaceId });
      }
      // Re-subscribe all active terminals
      for (const paneId of this.ptyListeners.keys()) {
        this.send({ type: 'pty:subscribe', paneId, includeBuffer: true });
      }

      if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
      this.pingTimer = window.setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.send({ type: 'ping', ts: Date.now() });
        }
      }, 25_000);
    };

    ws.onmessage = (ev) => {
      const raw = typeof ev.data === 'string' ? ev.data : '';
      if (!raw) return;
      const parsed = parseWsServerEvent(raw);
      if (!parsed.ok) return;

      const event = parsed.data;
      if (event.type === 'pty:data') {
        const isReplay = event.seq === 0;
        if (isReplay) {
          this.lastSeqByPane.delete(event.paneId);
          const trimmed =
            event.data.length > MAX_PANE_CACHE_BYTES
              ? event.data.slice(event.data.length - MAX_PANE_CACHE_BYTES)
              : event.data;
          this.paneCache.set(event.paneId, trimmed);
        } else {
          const lastSeq = this.lastSeqByPane.get(event.paneId);
          if (lastSeq !== undefined && event.seq <= lastSeq) {
            return;
          }
          this.lastSeqByPane.set(event.paneId, event.seq);

          const prev = this.paneCache.get(event.paneId) ?? '';
          const combined = prev + event.data;
          const trimmed =
            combined.length > MAX_PANE_CACHE_BYTES
              ? combined.slice(combined.length - MAX_PANE_CACHE_BYTES)
              : combined;
          this.paneCache.set(event.paneId, trimmed);
        }

        const listeners = this.ptyListeners.get(event.paneId);
        if (listeners) {
          for (const listener of listeners) {
            listener(event.data, event.seq, isReplay);
          }
        }
        return;
      }

      for (const listener of this.eventListeners) {
        listener(event);
      }
    };

    ws.onerror = () => {
      // onclose will trigger reconnect
    };

    ws.onclose = () => {
      if (this.ws === ws) {
        this.ws = null;
      }
      if (this.pingTimer !== null) {
        window.clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (!this.manuallyClosed) {
        this.scheduleReconnect();
      }
    };
  }

  private scheduleReconnect(): void {
    if (this.manuallyClosed) return;
    this.setStatus('reconnecting');
    const delayMs = Math.min(10_000, 600 * Math.pow(1.6, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket(true);
    }, delayMs);
  }
}

export const wsClient = new DaemonWsClient();
