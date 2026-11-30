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

/**
 * Bounded O(1)-amortized chunk ring buffer replacing repeated `prev + chunk`
 * string concatenation on the high-frequency PTY streaming hot path.
 * Only joins chunks lazily when a secondary listener attaches to an active pane.
 */
export class BoundedChunkBuffer {
  private chunks: string[] = [];
  private headIdx = 0;
  private totalChars = 0;

  constructor(private readonly maxChars: number = MAX_PANE_CACHE_BYTES) {}

  get length(): number {
    return this.totalChars;
  }

  reset(data: string): void {
    this.chunks = [];
    this.headIdx = 0;
    this.totalChars = 0;
    if (data.length > 0) {
      this.push(data);
    }
  }

  push(data: string): void {
    if (!data) return;
    if (data.length >= this.maxChars) {
      const sliced = data.slice(data.length - this.maxChars);
      this.chunks = [sliced];
      this.headIdx = 0;
      this.totalChars = sliced.length;
      return;
    }

    this.chunks.push(data);
    this.totalChars += data.length;

    while (this.totalChars > this.maxChars && this.headIdx < this.chunks.length) {
      const overflow = this.totalChars - this.maxChars;
      const head = this.chunks[this.headIdx]!;
      if (head.length <= overflow) {
        this.chunks[this.headIdx] = '';
        this.headIdx += 1;
        this.totalChars -= head.length;
      } else {
        this.chunks[this.headIdx] = head.slice(overflow);
        this.totalChars -= overflow;
        break;
      }
    }

    if (this.headIdx > 64 && this.headIdx * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.headIdx);
      this.headIdx = 0;
    }
  }

  toString(): string {
    const activeCount = this.chunks.length - this.headIdx;
    if (activeCount <= 0) return '';
    if (activeCount === 1) return this.chunks[this.headIdx]!;
    const joined =
      this.headIdx === 0 ? this.chunks.join('') : this.chunks.slice(this.headIdx).join('');
    this.chunks = [joined];
    this.headIdx = 0;
    return joined;
  }

  clear(): void {
    this.chunks = [];
    this.headIdx = 0;
    this.totalChars = 0;
  }
}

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
  private desiredSizeByPane = new Map<string, { cols: number; rows: number }>();
  private paneCache = new Map<string, BoundedChunkBuffer>();
  private lastSeqByPane = new Map<string, number>();
  private ptyStreamingPaused = false;
  private eventListeners = new Set<ServerEventListener>();
  private statusListeners = new Set<ConnectionStatusListener>();

  getStatus(): WsConnectionStatus {
    return this.status;
  }

  isPtyStreamingPaused(): boolean {
    return this.ptyStreamingPaused;
  }

  getCachedPaneCount(): number {
    return this.paneCache.size;
  }

  getCachedPaneChars(paneId: string): number {
    return this.paneCache.get(paneId)?.length ?? 0;
  }

  /**
   * Pauses or resumes high-frequency PTY output streaming (e.g. while the desktop
   * window or browser tab is hidden) while keeping the WebSocket and workspace-level
   * alert/status subscriptions alive.
   */
  setPtyStreamingPaused(paused: boolean): void {
    if (this.ptyStreamingPaused === paused) return;
    this.ptyStreamingPaused = paused;

    if (paused) {
      for (const paneId of this.ptyListeners.keys()) {
        this.paneCache.delete(paneId);
        this.lastSeqByPane.delete(paneId);
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.send({ type: 'pty:unsubscribe', paneId });
        }
      }
      return;
    }

    for (const paneId of this.ptyListeners.keys()) {
      this.subscribePty(paneId);
    }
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
    this.paneCache.clear();
    this.lastSeqByPane.clear();
    for (const paneId of this.desiredSizeByPane.keys()) {
      if (!this.ptyListeners.has(paneId)) this.desiredSizeByPane.delete(paneId);
    }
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

    if (isFirst) {
      this.subscribePty(paneId);
    } else if (!this.ptyStreamingPaused) {
      const existing = this.paneCache.get(paneId)?.toString();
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
        this.clearDesiredResize(paneId);
        this.paneCache.delete(paneId);
        this.lastSeqByPane.delete(paneId);
        if (!this.ptyStreamingPaused && this.ws?.readyState === WebSocket.OPEN) {
          this.send({ type: 'pty:unsubscribe', paneId });
        }
      }
    };
  }

  clearPaneCache(paneId: string): void {
    this.paneCache.delete(paneId);
    this.lastSeqByPane.delete(paneId);
  }

  clearDesiredResize(paneId: string): void {
    this.desiredSizeByPane.delete(paneId);
  }

  sendInput(paneId: string, data: string, fromHuman = true): void {
    this.send({ type: 'pty:input', paneId, data, fromHuman });
  }

  sendResize(paneId: string, cols: number, rows: number): boolean {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2) return false;
    this.desiredSizeByPane.set(paneId, { cols, rows });
    return !this.ptyStreamingPaused && this.send({ type: 'pty:resize', paneId, cols, rows });
  }

  private subscribePty(paneId: string): void {
    // A fresh server replay replaces the local output cache.
    this.clearPaneCache(paneId);
    if (this.ptyStreamingPaused || !this.send({ type: 'pty:subscribe', paneId, includeBuffer: true })) return;

    const size = this.desiredSizeByPane.get(paneId);
    if (size) {
      this.send({ type: 'pty:resize', paneId, ...size });
    }
  }

  private send(msg: WsClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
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

      // Subscribe wildcard for cross-workspace Live Agents status radar
      this.send({ type: 'workspace:subscribe', workspaceId: '*' });
      if (this.subscribedWorkspaceId && this.subscribedWorkspaceId !== '*') {
        this.send({ type: 'workspace:subscribe', workspaceId: this.subscribedWorkspaceId });
      }
      // Re-subscribe all active terminals unless PTY streaming is paused while hidden
      if (!this.ptyStreamingPaused) {
        for (const paneId of this.ptyListeners.keys()) {
          this.subscribePty(paneId);
        }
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
        if (this.ptyStreamingPaused) {
          return;
        }
        const listeners = this.ptyListeners.get(event.paneId);
        if (!listeners || listeners.size === 0) {
          return;
        }

        const isReplay = event.seq === 0;
        let buf = this.paneCache.get(event.paneId);
        if (!buf) {
          buf = new BoundedChunkBuffer(MAX_PANE_CACHE_BYTES);
          this.paneCache.set(event.paneId, buf);
        }

        if (isReplay) {
          this.lastSeqByPane.delete(event.paneId);
          buf.reset(event.data);
        } else {
          const lastSeq = this.lastSeqByPane.get(event.paneId);
          if (lastSeq !== undefined && event.seq <= lastSeq) {
            return;
          }
          this.lastSeqByPane.set(event.paneId, event.seq);
          buf.push(event.data);
        }

        for (const listener of listeners) {
          listener(event.data, event.seq, isReplay);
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
