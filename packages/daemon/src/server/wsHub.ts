import type { IncomingMessage, Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  API_ROUTES,
  WS_TICKET_SUBPROTOCOL_PREFIX,
  parseWsClientMessage,
  type Alert,
  type BoardUpdateReason,
  type HandoffEvent,
  type PaneRuntimeState,
  type PatrolConfig,
  type PatrolRun,
  type PatrolStats24h,
  type PatrolUpdateAction,
  type Task,
  type TerminalDisplayFacts,
  type WorkspaceConfig,
  type WorkspaceUpdateAction,
  type WsPtyDataEvent,
  type WsServerEvent,
} from '@24hours/shared';
import { PaneResizeArbitrator } from '../paneResizeArbitrator.js';
import { isTerminalProtocolResponse, type PtyManager } from '../ptyManager.js';
import type { DaemonStore } from '../store.js';
import type { PaneSnapshot } from '../terminalMirror.js';
import { resolveEffectiveDisplayFacts } from '../terminalQueryResponder.js';
import {
  WebAuthSessionManager,
  extractWsTicketSubprotocol,
  isCookieWsOriginSafe,
  parseSessionCookie,
  resolveEffectiveRequestHost,
  resolveEffectiveRequestProtocol,
} from '../webUi.js';
import type { WebhookNotifier } from '../webhookNotifier.js';
import {
  extractBearerToken,
  isOriginAllowed,
  parseRequestUrl,
  safeTokenEquals,
} from './webUiAuth.js';

const PTY_SNAPSHOT_TIMEOUT_MS = 1_500;
const MAX_PENDING_PTY_CHARS = 1024 * 1024;
const MAX_PENDING_PTY_CHUNKS = 4_096;
const WS_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const WS_BACKPRESSURE_CLOSE_BYTES = 16 * 1024 * 1024;
const WS_PTY_BATCH_WINDOW_MS = 4;
const WS_PTY_BATCH_MAX_CHARS = 32 * 1024;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;

interface PendingPtyReplay {
  events: WsPtyDataEvent[];
  chars: number;
  timer: NodeJS.Timeout;
  fallback(): void;
}

interface WsClientState {
  id: string;
  ws: WebSocket;
  authSessionId?: string;
  workspaceSubs: Set<string>;
  paneSubs: Map<string, PendingPtyReplay | null>; // null marks a live subscription
}

interface PendingPtyDataBatch {
  workspaceId: string;
  paneId: string;
  chunks: string[];
  chars: number;
  firstSeq: number;
  lastSeq: number;
  lastTs: string;
  timer?: NodeJS.Timeout;
}

export interface PtyDataCallbackEvent {
  workspaceId: string;
  paneId: string;
  data: string;
  seq: number;
  ts: string;
}

export interface PtyStatusCallbackEvent {
  workspaceId: string;
  paneId: string;
  state: PaneRuntimeState;
  ts: string;
}

export interface DaemonWsHubOptions {
  store: DaemonStore;
  webAuth: WebAuthSessionManager;
  webhookNotifier: WebhookNotifier;
  host: string;
  authToken: string | undefined;
  authEnabled: boolean;
  trustProxy: boolean;
  extraAllowedOrigins: readonly string[];
}

export interface DaemonWsHub {
  readonly wss: WebSocketServer;
  readonly resizeArbitrator: PaneResizeArbitrator;
  attach(server: Server, ptyManager: PtyManager): void;
  resolvePaneDisplayFacts(paneId: string): TerminalDisplayFacts;
  handlePtyData(ev: PtyDataCallbackEvent): void;
  handlePtyStatus(ev: PtyStatusCallbackEvent): void;
  broadcastWorkspace(workspaceId: string, event: WsServerEvent): void;
  broadcastWorkspaceUpdated(
    workspaceId: string,
    action: WorkspaceUpdateAction,
    workspace?: WorkspaceConfig,
  ): void;
  broadcastBoardUpdated(workspaceId: string, reason: BoardUpdateReason, task?: Task): void;
  broadcastAlert(workspaceId: string, alert: Alert): void;
  broadcastAlertUpdated(workspaceId: string, alert: Alert): void;
  broadcastHandoff(workspaceId: string, handoff: HandoffEvent): void;
  broadcastPatrolRun(workspaceId: string, run: PatrolRun): void;
  broadcastPatrolUpdated(
    workspaceId: string,
    patrolId: string,
    action: PatrolUpdateAction,
    patrol?: PatrolConfig,
    patrolStats24h?: PatrolStats24h,
  ): void;
  disconnectSessionWsClients(sessionId: string, reason: string): void;
  clearPaneSubscriptions(paneId: string): void;
  clearWorkspaceSubscriptions(workspaceId: string): void;
  stopTimersAndBatches(): void;
  terminateAllClients(): void;
}

function sendRawWs(ws: WebSocket, payload: string): void {
  if (ws.readyState !== ws.OPEN) return;
  if (ws.bufferedAmount > WS_BACKPRESSURE_CLOSE_BYTES) {
    try {
      ws.close(1008, 'Slow consumer backpressure limit exceeded');
    } catch {
      // ignore close errors
    }
    return;
  }
  try {
    ws.send(payload);
  } catch {
    // ignore closed/errored socket write races
  }
}

function sendWs(ws: WebSocket, event: WsServerEvent): void {
  if (ws.readyState === ws.OPEN) {
    sendRawWs(ws, JSON.stringify(event));
  }
}

function discardPtySubscription(client: WsClientState, paneId: string): void {
  const pending = client.paneSubs.get(paneId);
  if (pending) {
    clearTimeout(pending.timer);
    pending.events.length = 0;
  }
  client.paneSubs.delete(paneId);
}

export function createDaemonWsHub(options: DaemonWsHubOptions): DaemonWsHub {
  const {
    store,
    webAuth,
    webhookNotifier,
    host,
    authToken,
    authEnabled,
    trustProxy,
    extraAllowedOrigins,
  } = options;

  let ptyManager: PtyManager | undefined;
  const clients = new Set<WsClientState>();
  const workspaceSubscribers = new Map<string, Set<WsClientState>>();
  const paneSubscribers = new Map<string, Set<WsClientState>>();
  const pendingPtyBatches = new Map<string, PendingPtyDataBatch>();
  const resizeArbitrator = new PaneResizeArbitrator();
  const clientDisplayFacts = new Map<string, TerminalDisplayFacts>();
  let lastKnownDisplayFacts: TerminalDisplayFacts | undefined;
  let nextWsClientSeq = 0;

  const addWorkspaceSubscriber = (client: WsClientState, workspaceId: string): void => {
    client.workspaceSubs.add(workspaceId);
    let set = workspaceSubscribers.get(workspaceId);
    if (!set) {
      set = new Set();
      workspaceSubscribers.set(workspaceId, set);
    }
    set.add(client);
  };

  const removeWorkspaceSubscriber = (client: WsClientState, workspaceId: string): void => {
    client.workspaceSubs.delete(workspaceId);
    const set = workspaceSubscribers.get(workspaceId);
    if (set) {
      set.delete(client);
      if (set.size === 0) workspaceSubscribers.delete(workspaceId);
    }
  };

  const addPaneSubscriber = (
    client: WsClientState,
    paneId: string,
    sub: PendingPtyReplay | null,
  ): void => {
    client.paneSubs.set(paneId, sub);
    let set = paneSubscribers.get(paneId);
    if (!set) {
      set = new Set();
      paneSubscribers.set(paneId, set);
    }
    set.add(client);
  };

  const removePaneSubscriber = (client: WsClientState, paneId: string): void => {
    discardPtySubscription(client, paneId);
    const set = paneSubscribers.get(paneId);
    if (set) {
      set.delete(client);
      if (set.size === 0) paneSubscribers.delete(paneId);
    }
  };

  const cleanupWsClient = (client: WsClientState): void => {
    if (!clients.has(client)) return;
    for (const paneId of [...client.paneSubs.keys()]) {
      removePaneSubscriber(client, paneId);
    }
    for (const wsId of [...client.workspaceSubs]) {
      removeWorkspaceSubscriber(client, wsId);
    }
    clients.delete(client);
    clientDisplayFacts.delete(client.id);
    for (const { paneId, size } of resizeArbitrator.removeClient(client.id)) {
      ptyManager?.resize(paneId, size.cols, size.rows);
    }
  };

  const disconnectSessionWsClients = (sessionId: string, reason: string): void => {
    for (const client of [...clients]) {
      if (client.authSessionId !== sessionId) continue;
      cleanupWsClient(client);
      try {
        client.ws.close(4001, reason);
      } catch {
        try {
          client.ws.terminate();
        } catch {
          // ignore
        }
      }
    }
  };

  const flushPaneDataBatch = (paneId: string): void => {
    const batch = pendingPtyBatches.get(paneId);
    if (!batch) return;
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = undefined;
    }
    pendingPtyBatches.delete(paneId);

    const subs = paneSubscribers.get(paneId);
    if (!subs || subs.size === 0 || batch.chunks.length === 0) return;

    const data = batch.chunks.length === 1 ? batch.chunks[0]! : batch.chunks.join('');
    const wsEvent: WsPtyDataEvent = {
      type: 'pty:data',
      workspaceId: batch.workspaceId,
      paneId: batch.paneId,
      data,
      seq: batch.lastSeq,
      ...(batch.firstSeq < batch.lastSeq ? { firstSeq: batch.firstSeq } : {}),
      ts: batch.lastTs,
    };
    const payload = JSON.stringify(wsEvent);
    for (const client of subs) {
      if (client.paneSubs.get(paneId) === null) {
        sendRawWs(client.ws, payload);
      }
    }
  };

  const clearPaneSubscriptions = (paneId: string): void => {
    const batch = pendingPtyBatches.get(paneId);
    if (batch?.timer) clearTimeout(batch.timer);
    pendingPtyBatches.delete(paneId);
    const subs = paneSubscribers.get(paneId);
    if (!subs) return;
    for (const client of [...subs]) {
      removePaneSubscriber(client, paneId);
    }
  };

  const clearWorkspaceSubscriptions = (workspaceId: string): void => {
    const subs = workspaceSubscribers.get(workspaceId);
    if (!subs) return;
    for (const client of [...subs]) {
      removeWorkspaceSubscriber(client, workspaceId);
    }
  };

  const resolvePaneDisplayFacts = (paneId: string): TerminalDisplayFacts => {
    const ownerId = resizeArbitrator.getActiveOwner(paneId);
    if (ownerId) {
      const ownerFacts = clientDisplayFacts.get(ownerId);
      if (ownerFacts) {
        return resolveEffectiveDisplayFacts(ownerFacts, lastKnownDisplayFacts);
      }
    }
    for (const activeClientId of resizeArbitrator.getActiveClients(paneId)) {
      const activeFacts = clientDisplayFacts.get(activeClientId);
      if (activeFacts) {
        return resolveEffectiveDisplayFacts(activeFacts, lastKnownDisplayFacts);
      }
    }
    return resolveEffectiveDisplayFacts(lastKnownDisplayFacts);
  };

  const hasWorkspaceSubscribers = (workspaceId: string): boolean => {
    const direct = workspaceSubscribers.get(workspaceId);
    if (direct && direct.size > 0) return true;
    const wildcard = workspaceSubscribers.get('*');
    return Boolean(wildcard && wildcard.size > 0);
  };

  const broadcastWorkspace = (workspaceId: string, event: WsServerEvent): void => {
    const direct = workspaceSubscribers.get(workspaceId);
    const wildcard = workspaceSubscribers.get('*');
    if ((!direct || direct.size === 0) && (!wildcard || wildcard.size === 0)) return;
    const payload = JSON.stringify(event);
    if (direct) {
      for (const client of direct) {
        sendRawWs(client.ws, payload);
      }
    }
    if (wildcard) {
      for (const client of wildcard) {
        if (!direct || !direct.has(client)) {
          sendRawWs(client.ws, payload);
        }
      }
    }
  };

  const broadcastWorkspaceUpdated = (
    workspaceId: string,
    action: WorkspaceUpdateAction,
    workspace?: WorkspaceConfig,
  ): void => {
    broadcastWorkspace(workspaceId, {
      type: 'workspace:updated',
      workspaceId,
      action,
      ...(workspace !== undefined ? { workspace } : {}),
      ts: new Date().toISOString(),
    });
  };

  const broadcastBoardUpdated = (
    workspaceId: string,
    reason: BoardUpdateReason,
    task?: Task,
  ): void => {
    broadcastWorkspace(workspaceId, {
      type: 'board:updated',
      workspaceId,
      reason,
      taskId: task?.id,
      task,
      ts: new Date().toISOString(),
    });
  };

  const broadcastAlert = (workspaceId: string, alert: Alert): void => {
    broadcastWorkspace(workspaceId, {
      type: 'alert:created',
      workspaceId,
      alert,
      ts: new Date().toISOString(),
    });
    webhookNotifier.notifyAlert(workspaceId, alert);
  };

  const broadcastAlertUpdated = (workspaceId: string, alert: Alert): void => {
    broadcastWorkspace(workspaceId, {
      type: 'alert:updated',
      workspaceId,
      alert,
      ts: new Date().toISOString(),
    });
  };

  const broadcastHandoff = (workspaceId: string, handoff: HandoffEvent): void => {
    if (!hasWorkspaceSubscribers(workspaceId)) return;
    broadcastWorkspace(workspaceId, {
      type: 'handoff:created',
      workspaceId,
      handoff,
      total: store.countHandoffs(workspaceId),
      ...(handoff.kind === 'patrol_wake' && handoff.deliveryStatus === 'delivered' && !handoff.writePending
        ? { patrolStats24h: store.getPatrolStats24h(workspaceId) } : {}),
      ts: new Date().toISOString(),
    });
  };

  const broadcastPatrolRun = (workspaceId: string, run: PatrolRun): void => {
    if (!hasWorkspaceSubscribers(workspaceId)) return;
    const patrolStats24h = store.getPatrolStats24h(workspaceId);
    broadcastWorkspace(workspaceId, {
      type: 'patrol:run',
      workspaceId,
      run,
      patrolStats24h,
      ts: patrolStats24h.generatedAt,
    });
  };

  const broadcastPatrolUpdated = (
    workspaceId: string,
    patrolId: string,
    action: PatrolUpdateAction,
    patrol?: PatrolConfig,
    patrolStats24h?: PatrolStats24h,
  ): void => {
    broadcastWorkspace(workspaceId, {
      type: 'patrol:updated',
      workspaceId,
      patrolId,
      action,
      ...(patrol !== undefined ? { patrol } : {}),
      ...(patrolStats24h !== undefined ? { patrolStats24h } : {}),
      ts: new Date().toISOString(),
    });
  };

  const handlePtyData = (ev: PtyDataCallbackEvent): void => {
    const subs = paneSubscribers.get(ev.paneId);
    if (!subs || subs.size === 0) return;

    let hasLiveSubscriber = false;
    let singleEvent: WsPtyDataEvent | undefined;
    let promotedDuringEvent: Set<WsClientState> | undefined;
    for (const client of subs) {
      const subscription = client.paneSubs.get(ev.paneId);
      if (subscription === undefined) continue;
      if (subscription === null) {
        hasLiveSubscriber = true;
        continue;
      }

      singleEvent ??= {
        type: 'pty:data',
        workspaceId: ev.workspaceId,
        paneId: ev.paneId,
        data: ev.data,
        seq: ev.seq,
        ts: ev.ts,
      };
      const chars = subscription.chars + ev.data.length;
      if (chars > MAX_PENDING_PTY_CHARS || subscription.events.length >= MAX_PENDING_PTY_CHUNKS) {
        // Raw scrollback already includes `ev.data`; exclude this client from re-receiving `ev` below.
        promotedDuringEvent ??= new Set();
        promotedDuringEvent.add(client);
        subscription.fallback();
        continue;
      }
      subscription.chars = chars;
      subscription.events.push(singleEvent);
    }

    if (!hasLiveSubscriber) return;

    // If any replay client was promoted via fallback during this chunk, flush any prior batch
    // and emit `ev` directly ONLY to pre-existing live clients so the newly promoted client
    // never receives `ev.data` twice while still receiving subsequent chunks cleanly.
    if (promotedDuringEvent) {
      flushPaneDataBatch(ev.paneId);
      const payload = JSON.stringify(
        singleEvent ?? {
          type: 'pty:data',
          workspaceId: ev.workspaceId,
          paneId: ev.paneId,
          data: ev.data,
          seq: ev.seq,
          ts: ev.ts,
        },
      );
      for (const client of subs) {
        if (client.paneSubs.get(ev.paneId) === null && !promotedDuringEvent.has(client)) {
          sendRawWs(client.ws, payload);
        }
      }
      return;
    }

    let batch = pendingPtyBatches.get(ev.paneId);
    if (!batch) {
      batch = {
        workspaceId: ev.workspaceId,
        paneId: ev.paneId,
        chunks: [ev.data],
        chars: ev.data.length,
        firstSeq: ev.seq,
        lastSeq: ev.seq,
        lastTs: ev.ts,
      };
      pendingPtyBatches.set(ev.paneId, batch);
    } else {
      batch.chunks.push(ev.data);
      batch.chars += ev.data.length;
      batch.lastSeq = ev.seq;
      batch.lastTs = ev.ts;
    }

    if (batch.chars >= WS_PTY_BATCH_MAX_CHARS) {
      flushPaneDataBatch(ev.paneId);
    } else if (!batch.timer) {
      batch.timer = setTimeout(() => flushPaneDataBatch(ev.paneId), WS_PTY_BATCH_WINDOW_MS);
      batch.timer.unref();
    }
  };

  const handlePtyStatus = (ev: PtyStatusCallbackEvent): void => {
    flushPaneDataBatch(ev.paneId);
    const paneSubs = paneSubscribers.get(ev.paneId);
    const wsSubs = workspaceSubscribers.get(ev.workspaceId);
    const wildcardSubs = workspaceSubscribers.get('*');
    if (
      (paneSubs && paneSubs.size > 0) ||
      (wsSubs && wsSubs.size > 0) ||
      (wildcardSubs && wildcardSubs.size > 0)
    ) {
      const payload = JSON.stringify({
        type: 'pty:status',
        workspaceId: ev.workspaceId,
        paneId: ev.paneId,
        state: ev.state,
        ts: ev.ts,
      } satisfies WsServerEvent);
      const sent = new Set<WsClientState>();
      for (const group of [paneSubs, wsSubs, wildcardSubs]) {
        if (!group) continue;
        for (const client of group) {
          if (!sent.has(client)) {
            sent.add(client);
            sendRawWs(client.ws, payload);
          }
        }
      }
    }
    if (ev.state.status !== 'waiting_input' && ev.state.status !== 'blocked') {
      const ackedAlerts = store.acknowledgePanePermissionAlerts(ev.workspaceId, ev.paneId);
      for (const alert of ackedAlerts) {
        broadcastAlertUpdated(ev.workspaceId, alert);
      }
    }
  };

  const startPtyReplay = (
    activePtyManager: PtyManager,
    client: WsClientState,
    paneId: string,
    workspaceId: string,
  ): void => {
    flushPaneDataBatch(paneId);
    const finish = (snapshot: PaneSnapshot | null): void => {
      if (client.paneSubs.get(paneId) !== pending) return;
      clearTimeout(pending.timer);

      if (client.ws.readyState === client.ws.OPEN) {
        // Raw scrollback is updated before onData, including the chunk that can trigger fallback.
        const replay: WsPtyDataEvent = {
          type: 'pty:data',
          workspaceId,
          paneId,
          data: snapshot?.data ?? activePtyManager.getPaneRawScrollback(paneId),
          seq: 0,
          ts: new Date().toISOString(),
        };
        if (snapshot) {
          replay.snapshotSeq = snapshot.seq;
          replay.cols = snapshot.cols;
          replay.rows = snapshot.rows;
        }
        sendWs(client.ws, replay);

        if (snapshot) {
          for (const event of pending.events) {
            if (event.seq > snapshot.seq) sendWs(client.ws, event);
          }
        }
      }

      pending.events.length = 0;
      // Flush any live batch accumulated while this client was replaying BEFORE promoting it
      // to live (`null`), so it cannot receive already-replayed chunks a second time.
      flushPaneDataBatch(paneId);
      addPaneSubscriber(client, paneId, null);
    };
    const fallback = () => finish(null);
    const timer = setTimeout(fallback, PTY_SNAPSHOT_TIMEOUT_MS);
    timer.unref();
    const pending: PendingPtyReplay = {
      events: [],
      chars: 0,
      timer,
      fallback,
    };
    addPaneSubscriber(client, paneId, pending);

    try {
      void activePtyManager.getPaneSnapshot(paneId).then(finish, fallback);
    } catch {
      fallback();
    }
  };

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: WS_MAX_PAYLOAD_BYTES,
    handleProtocols: (protocols) => {
      for (const proto of protocols) {
        if (proto.startsWith(WS_TICKET_SUBPROTOCOL_PREFIX)) {
          return proto;
        }
      }
      return false;
    },
  });

  const wsAliveMap = new WeakMap<WebSocket, boolean>();
  const wsAuthSessionByReq = new WeakMap<IncomingMessage, string>();
  const wsHeartbeatTimer = setInterval(() => {
    for (const client of [...clients]) {
      if (client.authSessionId && !webAuth.validateSession(client.authSessionId)) {
        cleanupWsClient(client);
        try {
          client.ws.close(4001, 'Session expired');
        } catch {
          try {
            client.ws.terminate();
          } catch {
            // ignore
          }
        }
        continue;
      }
      if (wsAliveMap.get(client.ws) === false) {
        cleanupWsClient(client);
        try {
          client.ws.terminate();
        } catch {
          // ignore
        }
        continue;
      }
      wsAliveMap.set(client.ws, false);
      try {
        if (client.ws.readyState === client.ws.OPEN) {
          client.ws.ping();
        }
      } catch {
        cleanupWsClient(client);
      }
    }
  }, WS_HEARTBEAT_INTERVAL_MS);
  wsHeartbeatTimer.unref();

  const attach = (server: Server, activePtyManager: PtyManager): void => {
    ptyManager = activePtyManager;

    server.on('upgrade', (req, socket, head) => {
      const reqHost = typeof req.headers.host === 'string' ? req.headers.host : undefined;
      const url = parseRequestUrl(req.url, reqHost, host);
      if (url.pathname !== API_ROUTES.WS) {
        socket.destroy();
        return;
      }

      // Strict Origin check BEFORE wss.handleUpgrade — blocks CSWSH RCE & DNS rebinding
      const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      const effectiveProtocol = resolveEffectiveRequestProtocol(req, trustProxy);
      const effectiveHost = resolveEffectiveRequestHost(req, trustProxy);
      if (
        !isOriginAllowed(originHeader, reqHost, extraAllowedOrigins, host, {
          trustProxy,
          authEnabled,
          effectiveProtocol,
          effectiveHost,
        })
      ) {
        socket.write(
          'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nOrigin not allowed',
        );
        socket.destroy();
        return;
      }

      if (authToken) {
        // NEVER accept URL query `?token=`: accept Authorization Bearer, same-origin HttpOnly
        // session Cookie, or single-use Sec-WebSocket-Protocol WS ticket only.
        const providedBearer = extractBearerToken(req);
        let wsAuthenticated = safeTokenEquals(providedBearer, authToken);
        let wsAuthSessionId: string | undefined;

        if (!wsAuthenticated && isCookieWsOriginSafe(req, trustProxy)) {
          const cookieSessionId = parseSessionCookie(req.headers.cookie);
          if (cookieSessionId && webAuth.validateSession(cookieSessionId)) {
            wsAuthenticated = true;
            wsAuthSessionId = cookieSessionId;
          }
        }

        if (!wsAuthenticated) {
          const extractedTicket = extractWsTicketSubprotocol(req.headers['sec-websocket-protocol']);
          if (extractedTicket) {
            const consumed = webAuth.consumeWsTicket(extractedTicket.ticket);
            if (consumed.valid) {
              wsAuthenticated = true;
              wsAuthSessionId = consumed.sessionId;
            }
          }
        }

        if (!wsAuthenticated) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }

        if (wsAuthSessionId) {
          wsAuthSessionByReq.set(req, wsAuthSessionId);
        }
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    });

    wss.on('connection', (ws, req) => {
      const authSessionId = wsAuthSessionByReq.get(req);
      const clientState: WsClientState = {
        id: `ws_${++nextWsClientSeq}`,
        ws,
        ...(authSessionId ? { authSessionId } : {}),
        workspaceSubs: new Set(),
        paneSubs: new Map(),
      };
      clients.add(clientState);
      wsAliveMap.set(ws, true);

      ws.on('pong', () => {
        wsAliveMap.set(ws, true);
      });

      ws.on('error', () => {
        cleanupWsClient(clientState);
      });

      ws.on('close', () => {
        cleanupWsClient(clientState);
      });

      ws.on('message', (raw) => {
        wsAliveMap.set(ws, true);
        if (clientState.authSessionId && !webAuth.validateSession(clientState.authSessionId)) {
          cleanupWsClient(clientState);
          try {
            clientState.ws.close(4001, 'Session expired');
          } catch {
            try {
              clientState.ws.terminate();
            } catch {
              // ignore
            }
          }
          return;
        }
        try {
          const parsed = parseWsClientMessage(raw.toString());
          if (!parsed.ok) {
            sendWs(ws, {
              type: 'error',
              code: 'INVALID_WS_MESSAGE',
              message: parsed.errors.join('; '),
            });
            return;
          }

          const msg = parsed.data;
          switch (msg.type) {
            case 'ping':
              sendWs(ws, { type: 'pong', ts: msg.ts });
              break;

            case 'client:display': {
              const prev = clientDisplayFacts.get(clientState.id) ?? lastKnownDisplayFacts;
              const nextFacts: TerminalDisplayFacts = {
                fg: msg.fg,
                bg: msg.bg,
                cursor: msg.cursor,
                ...(msg.cellWidth !== undefined
                  ? { cellWidth: msg.cellWidth }
                  : prev?.cellWidth !== undefined
                    ? { cellWidth: prev.cellWidth }
                    : {}),
                ...(msg.cellHeight !== undefined
                  ? { cellHeight: msg.cellHeight }
                  : prev?.cellHeight !== undefined
                    ? { cellHeight: prev.cellHeight }
                    : {}),
              };
              clientDisplayFacts.set(clientState.id, nextFacts);
              lastKnownDisplayFacts = nextFacts;
              break;
            }

            case 'workspace:subscribe': {
              addWorkspaceSubscriber(clientState, msg.workspaceId);
              if (msg.workspaceId !== '*') {
                const states = activePtyManager.listWorkspacePaneStates(msg.workspaceId);
                const ts = new Date().toISOString();
                for (const state of states) {
                  sendWs(ws, {
                    type: 'pty:status',
                    workspaceId: msg.workspaceId,
                    paneId: state.paneId,
                    state,
                    ts,
                  });
                }
              }
              break;
            }

            case 'pty:subscribe': {
              removePaneSubscriber(clientState, msg.paneId);
              const pane = store.getPane(msg.paneId);
              if (!pane) {
                addPaneSubscriber(clientState, msg.paneId, null);
                break;
              }
              const nextSize = resizeArbitrator.handleSubscribe(
                msg.paneId,
                clientState.id,
                msg.active !== false,
              );
              if (nextSize) {
                activePtyManager.resize(msg.paneId, nextSize.cols, nextSize.rows);
              }

              const state = activePtyManager.getPaneState(pane);
              if (msg.includeBuffer === false) {
                flushPaneDataBatch(pane.id);
                addPaneSubscriber(clientState, pane.id, null);
              } else {
                startPtyReplay(activePtyManager, clientState, pane.id, pane.workspaceId);
              }
              sendWs(ws, {
                type: 'pty:status',
                workspaceId: pane.workspaceId,
                paneId: pane.id,
                state,
                ts: new Date().toISOString(),
              });
              break;
            }

            case 'pty:unsubscribe': {
              removePaneSubscriber(clientState, msg.paneId);
              const nextSize = resizeArbitrator.handleUnsubscribe(msg.paneId, clientState.id);
              if (nextSize) {
                activePtyManager.resize(msg.paneId, nextSize.cols, nextSize.rows);
              }
              break;
            }

            case 'pty:visibility': {
              const pane = store.getPane(msg.paneId);
              if (!pane) break;
              const nextSize = resizeArbitrator.handleVisibility(
                msg.paneId,
                clientState.id,
                msg.active,
                msg.cols,
                msg.rows,
                msg.claim === true,
              );
              if (nextSize) {
                activePtyManager.resize(msg.paneId, nextSize.cols, nextSize.rows);
              } else if (msg.active) {
                const state = activePtyManager.getPaneState(pane);
                if (
                  (msg.cols !== undefined && state.cols !== msg.cols) ||
                  (msg.rows !== undefined && state.rows !== msg.rows)
                ) {
                  sendWs(ws, {
                    type: 'pty:status',
                    workspaceId: pane.workspaceId,
                    paneId: pane.id,
                    state,
                    ts: new Date().toISOString(),
                  });
                }
              }
              break;
            }

            case 'pty:input': {
              const fromHuman = msg.fromHuman !== false;
              if (fromHuman && msg.data.length > 0 && !isTerminalProtocolResponse(msg.data)) {
                const nextSize = resizeArbitrator.handleInput(msg.paneId, clientState.id, true);
                if (nextSize) {
                  activePtyManager.resize(msg.paneId, nextSize.cols, nextSize.rows);
                }
              }
              activePtyManager.writeInput(msg.paneId, msg.data, fromHuman, msg.binary);
              break;
            }

            case 'pty:resize': {
              const pane = store.getPane(msg.paneId);
              if (!pane) break;
              const nextSize = resizeArbitrator.handleResize(
                msg.paneId,
                clientState.id,
                msg.cols,
                msg.rows,
                msg.active !== false,
                msg.claim === true,
                msg.prefit === true,
              );
              if (nextSize) {
                activePtyManager.resize(msg.paneId, nextSize.cols, nextSize.rows);
              } else {
                const state = activePtyManager.getPaneState(pane);
                if (state.cols !== msg.cols || state.rows !== msg.rows) {
                  sendWs(ws, {
                    type: 'pty:status',
                    workspaceId: pane.workspaceId,
                    paneId: pane.id,
                    state,
                    ts: new Date().toISOString(),
                  });
                }
              }
              break;
            }
          }
        } catch (err) {
          sendWs(ws, {
            type: 'error',
            code: 'INTERNAL_ERROR',
            message: err instanceof Error ? err.message : 'Failed to handle WebSocket message.',
          });
        }
      });
    });
  };

  const stopTimersAndBatches = (): void => {
    clearInterval(wsHeartbeatTimer);
    for (const batch of pendingPtyBatches.values()) {
      if (batch.timer) clearTimeout(batch.timer);
    }
    pendingPtyBatches.clear();
  };

  const terminateAllClients = (): void => {
    for (const client of [...clients]) {
      for (const paneId of [...client.paneSubs.keys()]) {
        removePaneSubscriber(client, paneId);
      }
      try {
        client.ws.terminate();
      } catch {
        // ignore
      }
    }
    clients.clear();
    workspaceSubscribers.clear();
    paneSubscribers.clear();
  };

  return {
    wss,
    resizeArbitrator,
    attach,
    resolvePaneDisplayFacts,
    handlePtyData,
    handlePtyStatus,
    broadcastWorkspace,
    broadcastWorkspaceUpdated,
    broadcastBoardUpdated,
    broadcastAlert,
    broadcastAlertUpdated,
    broadcastHandoff,
    broadcastPatrolRun,
    broadcastPatrolUpdated,
    disconnectSessionWsClients,
    clearPaneSubscriptions,
    clearWorkspaceSubscriptions,
    stopTimersAndBatches,
    terminateAllClients,
  };
}
