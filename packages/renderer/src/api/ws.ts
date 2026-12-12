import {
  API_ROUTES,
  WS_TICKET_SUBPROTOCOL_PREFIX,
  isValidPtySize,
  parseWsServerEvent,
  type AuthWsTicketResponse,
  type TerminalDisplayFacts,
  type WsClientMessage,
  type WsServerEvent,
} from '@24hours/shared';

export type WsConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface PtySize {
  readonly cols: number;
  readonly rows: number;
}

type PtyDataListener = (data: string, seq: number, isReplay: boolean, replaySize?: Partial<PtySize>) => void;
type ServerEventListener = (event: WsServerEvent) => void;
type ConnectionStatusListener = (status: WsConnectionStatus) => void;
type PtyStreamingPausedListener = (paused: boolean) => void;
type AuthFailureListener = (event: { code: number; reason?: string }) => void;

const MAX_PANE_CACHE_BYTES = 256 * 1024;

type PaneCache = {
  buffer: BoundedChunkBuffer;
  lastSeq?: number;
  replaySize?: Partial<PtySize>;
};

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

export function buildWsUrl(daemonUrl: string): string {
  const normalized = daemonUrl.replace(/\/+$/, '');
  const wsBase = normalized.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://');
  return `${wsBase}${API_ROUTES.WS}`;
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
  private connectSeq = 0;

  private subscribedWorkspaceId: string | null = null;
  private ptyListeners = new Map<string, Set<PtyDataListener>>();
  private desiredSizeByPane = new Map<
    string,
    PtySize & { sentGeneration: number | null; claimPending?: boolean }
  >();
  private paneVisibility = new Map<string, boolean>();
  private displayFacts: TerminalDisplayFacts | null = null;
  private resyncInFlight = new Set<string>();
  private resizeGeneration = 0;
  private paneCache = new Map<string, PaneCache>();
  private ptyStreamingPaused = false;
  private eventListeners = new Set<ServerEventListener>();
  private statusListeners = new Set<ConnectionStatusListener>();
  private ptyStreamingPausedListeners = new Set<PtyStreamingPausedListener>();
  private authFailureListeners = new Set<AuthFailureListener>();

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
    return this.paneCache.get(paneId)?.buffer.length ?? 0;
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
      this.resizeGeneration++;
      this.resyncInFlight.clear();
      for (const paneId of this.ptyListeners.keys()) {
        this.clearPaneCache(paneId);
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.send({ type: 'pty:unsubscribe', paneId });
        }
      }
      for (const listener of this.ptyStreamingPausedListeners) {
        listener(true);
      }
      return;
    }

    for (const paneId of this.ptyListeners.keys()) {
      this.subscribePty(paneId);
    }
    for (const listener of this.ptyStreamingPausedListeners) {
      listener(false);
    }
  }

  onPtyStreamingPaused(listener: PtyStreamingPausedListener): () => void {
    this.ptyStreamingPausedListeners.add(listener);
    return () => {
      this.ptyStreamingPausedListeners.delete(listener);
    };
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

  onAuthFailure(listener: AuthFailureListener): () => void {
    this.authFailureListeners.add(listener);
    return () => {
      this.authFailureListeners.delete(listener);
    };
  }

  private notifyAuthFailure(code: number, reason?: string): void {
    for (const listener of this.authFailureListeners) {
      try {
        listener({ code, ...(reason ? { reason } : {}) });
      } catch {
        // ignore listener errors
      }
    }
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
    this.connectSeq += 1;
    this.clearTimers();
    this.closeSocketOnly();
    this.openSocket(false);
  }

  disconnect(): void {
    this.manuallyClosed = true;
    this.connectSeq += 1;
    this.clearTimers();
    this.closeSocketOnly();
    this.paneCache.clear();
    this.resyncInFlight.clear();
    for (const paneId of this.desiredSizeByPane.keys()) {
      if (!this.ptyListeners.has(paneId)) this.desiredSizeByPane.delete(paneId);
    }
    for (const paneId of this.paneVisibility.keys()) {
      if (!this.ptyListeners.has(paneId)) this.paneVisibility.delete(paneId);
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
      const cache = this.paneCache.get(paneId);
      const existing = cache?.buffer.toString();
      if (existing) {
        const seq = cache?.lastSeq ?? 0;
        if (cache?.replaySize) listener(existing, seq, true, cache.replaySize);
        else listener(existing, seq, true);
      }
    }

    return () => {
      const current = this.ptyListeners.get(paneId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.ptyListeners.delete(paneId);
        this.clearDesiredResize(paneId);
        this.clearPaneCache(paneId);
        this.paneVisibility.delete(paneId);
        this.resyncInFlight.delete(paneId);
        if (!this.ptyStreamingPaused && this.ws?.readyState === WebSocket.OPEN) {
          this.send({ type: 'pty:unsubscribe', paneId });
        }
      }
    };
  }

  clearPaneCache(paneId: string): void {
    this.paneCache.delete(paneId);
  }

  clearDesiredResize(paneId: string): void {
    this.desiredSizeByPane.delete(paneId);
  }

  setPaneVisibility(
    paneId: string,
    active: boolean,
    options?: { send?: boolean; size?: PtySize; claim?: boolean },
  ): boolean {
    this.paneVisibility.set(paneId, active);
    const size = options?.size;
    const validSize = size && isValidPtySize(size.cols, size.rows) ? size : undefined;
    const claim = options?.claim === true;
    let trackedSize: (PtySize & { sentGeneration: number | null; claimPending?: boolean }) | undefined;
    if (active && validSize) {
      trackedSize = {
        cols: validSize.cols,
        rows: validSize.rows,
        sentGeneration: null,
        ...(claim ? { claimPending: true } : {}),
      };
      this.desiredSizeByPane.set(paneId, trackedSize);
    }
    if (options?.send === false || this.ptyStreamingPaused || !this.ptyListeners.has(paneId)) {
      return false;
    }
    const sent = this.send({
      type: 'pty:visibility',
      paneId,
      active,
      ...(validSize ? { cols: validSize.cols, rows: validSize.rows } : {}),
      ...(claim ? { claim: true } : {}),
    });
    if (sent && trackedSize) {
      trackedSize.sentGeneration = this.resizeGeneration;
      trackedSize.claimPending = false;
    }
    return sent;
  }

  resyncPane(paneId: string): boolean {
    if (!this.ptyListeners.has(paneId) || this.ptyStreamingPaused) return false;
    const sent = this.subscribePty(paneId);
    if (sent) {
      this.resyncInFlight.add(paneId);
    }
    return sent;
  }

  sendInput(paneId: string, data: string, fromHuman = true, binary = false): void {
    this.send({ type: 'pty:input', paneId, data, fromHuman, ...(binary ? { binary } : {}) });
  }

  /**
   * Synchronizes terminal theme colors and device-pixel cell dimensions to the daemon
   * for server-side OSC 10/11/12 & CSI 14t/16t responses. Deduplicated on value equality;
   * never triggers `pty:resize`.
   */
  syncDisplayFacts(facts: TerminalDisplayFacts): boolean {
    const prev = this.displayFacts;
    const merged: TerminalDisplayFacts = {
      fg: facts.fg,
      bg: facts.bg,
      cursor: facts.cursor,
      ...(facts.cellWidth !== undefined
        ? { cellWidth: facts.cellWidth }
        : prev?.cellWidth !== undefined
          ? { cellWidth: prev.cellWidth }
          : {}),
      ...(facts.cellHeight !== undefined
        ? { cellHeight: facts.cellHeight }
        : prev?.cellHeight !== undefined
          ? { cellHeight: prev.cellHeight }
          : {}),
    };
    if (
      prev &&
      prev.fg === merged.fg &&
      prev.bg === merged.bg &&
      prev.cursor === merged.cursor &&
      prev.cellWidth === merged.cellWidth &&
      prev.cellHeight === merged.cellHeight
    ) {
      return false;
    }
    this.displayFacts = merged;
    return this.send({
      type: 'client:display',
      ...merged,
    });
  }

  /**
   * Sends a settled offscreen pre-fit resize (`active: false, prefit: true`) for a hidden
   * tab slot or warm background workspace pane. Never marks the pane active and never claims
   * multi-client ownership.
   */
  sendPrefitResize(paneId: string, cols: number, rows: number): boolean {
    if (!isValidPtySize(cols, rows)) return false;
    if (this.ptyStreamingPaused) return false;
    if (this.paneVisibility.get(paneId) !== false) return false;
    return this.send({
      type: 'pty:resize',
      paneId,
      cols,
      rows,
      active: false,
      prefit: true,
    });
  }

  sendResize(
    paneId: string,
    cols: number,
    rows: number,
    options?: { claim?: boolean },
  ): boolean {
    if (!isValidPtySize(cols, rows)) return false;
    if (this.paneVisibility.get(paneId) === false) return false;
    const claim = options?.claim === true;
    const size: PtySize & { sentGeneration: number | null; claimPending?: boolean } = {
      cols,
      rows,
      sentGeneration: null,
      ...(claim ? { claimPending: true } : {}),
    };
    this.desiredSizeByPane.set(paneId, size);
    if (
      this.ptyStreamingPaused ||
      !this.send({
        type: 'pty:resize',
        paneId,
        cols,
        rows,
        ...(claim ? { claim: true } : {}),
      })
    ) {
      return false;
    }
    size.sentGeneration = this.resizeGeneration;
    size.claimPending = false;
    return true;
  }

  private subscribePty(paneId: string): boolean {
    // A fresh server replay replaces the local output cache.
    // Reuse a size already sent on this socket since its last streaming pause,
    // and never push a resize while this pane is hidden.
    this.clearPaneCache(paneId);
    if (this.ptyStreamingPaused) return false;

    const isActive = this.paneVisibility.get(paneId) !== false;
    if (isActive) {
      const size = this.desiredSizeByPane.get(paneId);
      if (size && (size.sentGeneration !== this.resizeGeneration || size.claimPending)) {
        const { cols, rows, claimPending } = size;
        if (
          !this.send({
            type: 'pty:resize',
            paneId,
            cols,
            rows,
            ...(claimPending ? { claim: true } : {}),
          })
        ) {
          return false;
        }
        size.sentGeneration = this.resizeGeneration;
        size.claimPending = false;
      }
    }
    return this.send({
      type: 'pty:subscribe',
      paneId,
      includeBuffer: true,
      ...(isActive ? {} : { active: false }),
    });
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

    const seq = this.connectSeq;
    const trimmedToken = this.authToken.trim();
    const wsUrl = buildWsUrl(this.daemonUrl);

    if (!trimmedToken) {
      // Same-origin hosted Web UI (authenticated via HttpOnly session Cookie) or unauthenticated loopback
      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        this.scheduleReconnect();
        return;
      }
      this.attachSocket(ws);
      return;
    }

    // Cross-origin / desktop Bearer token path: exchange Bearer for a one-time short-lived
    // WS ticket and pass it via Sec-WebSocket-Protocol (NEVER via ?token= URL query).
    void this.openAuthenticatedSocket(seq, this.daemonUrl, wsUrl, trimmedToken);
  }

  private async openAuthenticatedSocket(
    seq: number,
    daemonUrl: string,
    wsUrl: string,
    bearerToken: string,
  ): Promise<void> {
    try {
      const res = await fetch(`${daemonUrl}${API_ROUTES.AUTH_WS_TICKET}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bearerToken}`,
        },
        body: '{}',
      });
      if (this.manuallyClosed || seq !== this.connectSeq) return;
      if (res.status === 401) {
        this.manuallyClosed = true;
        this.clearTimers();
        this.setStatus('disconnected');
        this.notifyAuthFailure(4001, 'Unauthorized WebSocket ticket request');
        return;
      }
      if (!res.ok) {
        this.scheduleReconnect();
        return;
      }
      const data = (await res.json().catch(() => null)) as Partial<AuthWsTicketResponse> | null;
      const ticket = typeof data?.ticket === 'string' ? data.ticket.trim() : '';
      if (!ticket || this.manuallyClosed || seq !== this.connectSeq) {
        if (!this.manuallyClosed && seq === this.connectSeq) {
          this.scheduleReconnect();
        }
        return;
      }
      const ws = new WebSocket(wsUrl, [`${WS_TICKET_SUBPROTOCOL_PREFIX}${ticket}`]);
      this.attachSocket(ws);
    } catch {
      if (!this.manuallyClosed && seq === this.connectSeq) {
        this.scheduleReconnect();
      }
    }
  }

  private attachSocket(ws: WebSocket): void {
    this.ws = ws;

    ws.onopen = () => {
      this.reconnectAttempt = 0;
      this.resizeGeneration++;
      this.resyncInFlight.clear();

      // Subscribe wildcard for cross-workspace Live Agents status radar
      this.send({ type: 'workspace:subscribe', workspaceId: '*' });
      if (this.subscribedWorkspaceId && this.subscribedWorkspaceId !== '*') {
        this.send({ type: 'workspace:subscribe', workspaceId: this.subscribedWorkspaceId });
      }
      if (this.displayFacts) {
        this.send({ type: 'client:display', ...this.displayFacts });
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
      this.setStatus('connected');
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

        const { paneId, data, seq, firstSeq } = event;
        const isReplay = seq === 0;
        if (!isReplay && this.resyncInFlight.has(paneId)) return;
        let cache = this.paneCache.get(paneId);
        if (!isReplay && cache?.lastSeq !== undefined) {
          if (seq <= cache.lastSeq) return;
          const startSeq = firstSeq ?? seq;
          if (startSeq !== cache.lastSeq + 1) {
            this.resyncPane(paneId);
            return;
          }
        }
        if (isReplay) {
          this.resyncInFlight.delete(paneId);
        }
        if (!cache) {
          cache = { buffer: new BoundedChunkBuffer() };
          this.paneCache.set(paneId, cache);
        }

        if (isReplay) {
          const { snapshotSeq, cols, rows } = event;
          const replaySize = cols !== undefined || rows !== undefined ? { cols, rows } : undefined;
          cache.lastSeq = snapshotSeq;
          cache.buffer.reset(data);
          cache.replaySize = cache.buffer.length === data.length ? replaySize : undefined;
          for (const listener of listeners) {
            if (replaySize) listener(data, seq, true, replaySize);
            else listener(data, seq, true);
          }
        } else {
          cache.lastSeq = seq;
          cache.buffer.push(data);
          // The joined cache can now contain output from multiple terminal sizes.
          if (data.length > 0) cache.replaySize = undefined;
          for (const listener of listeners) {
            listener(data, seq, false);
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

    ws.onclose = (ev) => {
      if (this.ws === ws) {
        this.ws = null;
      }
      if (this.pingTimer !== null) {
        window.clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      const closeCode = typeof ev?.code === 'number' ? ev.code : 0;
      const closeReason = typeof ev?.reason === 'string' && ev.reason ? ev.reason : undefined;
      if (closeCode === 4001) {
        this.manuallyClosed = true;
        this.clearTimers();
        this.setStatus('disconnected');
        this.notifyAuthFailure(closeCode, closeReason);
        return;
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
