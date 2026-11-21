import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  API_ROUTES,
  APP_VERSION,
  CLI_ADAPTER_LIST,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  SQUAD_TEMPLATES,
  parseWsClientMessage,
  type DaemonHealth,
  type GetAdaptersResponse,
  type WsServerEvent,
} from '@24hours/shared';
import { openDaemonDatabase, type DaemonDatabase } from './db.js';

export interface DaemonServerOptions {
  host?: string;
  port?: number;
  dbPath?: string;
}

export interface DaemonServerHandle {
  server: Server;
  wss: WebSocketServer;
  database: DaemonDatabase;
  host: string;
  port: number;
  url: string;
  stop(): Promise<void>;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  });
  res.end(JSON.stringify(body));
}

function sendWs(ws: WebSocket, event: WsServerEvent): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(event));
  }
}

export async function startDaemonServer(
  options: DaemonServerOptions = {},
): Promise<DaemonServerHandle> {
  const host = options.host ?? process.env.TWENTYFOUR_HOST ?? DEFAULT_DAEMON_HOST;
  const requestedPort =
    options.port ?? Number(process.env.TWENTYFOUR_PORT ?? DEFAULT_DAEMON_PORT);
  const dbPath = options.dbPath ?? ':memory:';

  const startedAt = new Date().toISOString();
  const database = openDaemonDatabase(dbPath);

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      });
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://${host}`);

    if (req.method === 'GET' && url.pathname === API_ROUTES.HEALTH) {
      const health: DaemonHealth = {
        ok: true,
        version: APP_VERSION,
        pid: process.pid,
        uptimeSeconds: Math.floor(process.uptime()),
        platform: process.platform,
        nodeVersion: process.version,
        sqliteDriver: 'node:sqlite',
        ptyReady: true,
        workspaceCount: 0,
        activePaneCount: 0,
        startedAt,
      };
      sendJson(res, 200, health);
      return;
    }

    if (req.method === 'GET' && url.pathname === API_ROUTES.ADAPTERS) {
      const payload: GetAdaptersResponse = {
        adapters: [...CLI_ADAPTER_LIST],
        templates: [...SQUAD_TEMPLATES],
      };
      sendJson(res, 200, payload);
      return;
    }

    sendJson(res, 404, {
      error: {
        code: 'NOT_FOUND',
        message: `Route ${req.method ?? 'GET'} ${url.pathname} not implemented in scaffold skeleton.`,
      },
    });
  });

  const wss = new WebSocketServer({ server, path: API_ROUTES.WS });

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const parsed = parseWsClientMessage(raw.toString());
      if (!parsed.ok) {
        sendWs(ws, {
          type: 'error',
          code: 'INVALID_WS_MESSAGE',
          message: parsed.errors.join('; '),
        });
        return;
      }

      if (parsed.data.type === 'ping') {
        sendWs(ws, { type: 'pong', ts: parsed.data.ts });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort =
    typeof address === 'object' && address !== null ? address.port : requestedPort;

  return {
    server,
    wss,
    database,
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    async stop() {
      await new Promise<void>((resolve) => {
        wss.close(() => {
          server.close(() => {
            database.close();
            resolve();
          });
        });
      });
    },
  };
}
