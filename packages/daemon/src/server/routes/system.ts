import { createReadStream } from 'node:fs';
import {
  InstallConflictError,
  InstallSourceUnavailableError,
  executeCliAndSkillsInstall,
  inspectCliAndSkillsStatus,
  type InspectCliAndSkillsOptions,
} from '@24hours/cli/install';
import {
  API_ROUTES,
  APP_VERSION,
  INSTALL_CONFLICT_ERROR_CODE,
  INSTALL_SOURCE_UNAVAILABLE_ERROR_CODE,
  SQUAD_TEMPLATES,
  validateInstallCliAndSkillsRequest,
  validateResolveCommandsRequest,
  validateUpdateCollaborationPreferencesRequest,
  type AuthLogoutResponse,
  type AuthSessionResponse,
  type CollaborationPreferencesResponse,
  type DaemonHealth,
  type GetAdaptersResponse,
  type HookEventPayload,
  type InstallCliAndSkillsResponse,
  type ResolveCommandsResponse,
  type TaskAttachmentSource,
  type UploadAttachmentResponse,
} from '@24hours/shared';
import {
  buildAttachmentContentDisposition,
  resolveAllowedAttachmentFile,
  saveUploadedAttachment,
} from '../../attachments.js';
import {
  buildSessionClearCookieHeader,
  buildSessionSetCookieHeader,
  isCookieWriteCsrfSafe,
  isLoginRequestOriginSafe,
  isRequestSecure,
  parseSessionCookie,
  resolveClientIp,
} from '../../webUi.js';
import type { ApiRequestContext, DaemonRouteContext } from '../context.js';
import {
  authenticateHttpRequest,
  decodeHeaderSegment,
  extractBearerToken,
  readBinaryBody,
  readJsonBody,
  safeTokenEquals,
  sendError,
  sendJson,
  type HttpAuthState,
} from '../webUiAuth.js';

export async function handleSystemPreAuthRoutes(
  ctx: DaemonRouteContext,
  reqCtx: ApiRequestContext,
): Promise<boolean> {
  const { req, res, method, pathname, corsHeaders, noStoreHeaders } = reqCtx;

  // 1. Health (unauthenticated liveness probe)
  if (method === 'GET' && pathname === API_ROUTES.HEALTH) {
    const health: DaemonHealth = {
      ok: true,
      version: APP_VERSION,
      pid: process.pid,
      uptimeSeconds: Math.floor(process.uptime()),
      platform: process.platform,
      nodeVersion: process.version,
      sqliteDriver: 'node:sqlite',
      ptyReady: true,
      workspaceCount: ctx.store.countWorkspaces(),
      activePaneCount: ctx.ptyManager.getActivePaneCount(),
      startedAt: ctx.startedAt,
      host: ctx.host,
      authEnabled: ctx.authEnabled,
      insecureNonLoopback: ctx.insecureNonLoopback,
      securityWarnings: [...ctx.securityWarnings],
      capabilities: { patrolDryRun: true },
    };
    sendJson(res, 200, health, noStoreHeaders);
    return true;
  }

  // 2. Scoped CLI hook event (authenticates via per-pane hookToken OR daemon authToken)
  if (method === 'POST' && pathname === API_ROUTES.HOOK_EVENT) {
    const rawBody = await readJsonBody(req);
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      sendError(
        res,
        400,
        'VALIDATION_ERROR',
        'Request body must be a JSON object.',
        undefined,
        corsHeaders,
      );
      return true;
    }
    const body = rawBody as Partial<HookEventPayload>;
    if (
      typeof body.workspaceId !== 'string' ||
      typeof body.paneId !== 'string' ||
      typeof body.event !== 'string'
    ) {
      sendError(
        res,
        400,
        'VALIDATION_ERROR',
        'workspaceId, paneId, and event are required strings.',
        undefined,
        corsHeaders,
      );
      return true;
    }

    const headerHookToken =
      typeof req.headers['x-hook-token'] === 'string'
        ? req.headers['x-hook-token'].trim()
        : undefined;
    const providedToken = body.hookToken ?? headerHookToken ?? extractBearerToken(req);

    const paneExists = ctx.store.getPaneInWorkspace(body.workspaceId, body.paneId);
    if (!paneExists) {
      sendError(res, 404, 'PANE_NOT_FOUND', `Pane ${body.paneId} not found.`, undefined, corsHeaders);
      return true;
    }

    const validPaneHook = ctx.ptyManager.verifyHookToken(body.workspaceId, body.paneId, providedToken);
    const validDaemonAuth = ctx.authToken ? safeTokenEquals(providedToken, ctx.authToken) : false;

    if (!validPaneHook && !validDaemonAuth) {
      sendError(res, 401, 'UNAUTHORIZED', 'Invalid or missing hook token.', undefined, corsHeaders);
      return true;
    }

    const result = ctx.ptyManager.handleHookEvent(body as HookEventPayload);
    sendJson(res, 200, result, corsHeaders);
    return true;
  }

  // 2.5 Auth session, login & logout endpoints (zero token echo, Cache-Control: no-store)
  if (method === 'GET' && pathname === API_ROUTES.AUTH_SESSION) {
    const authState = authenticateHttpRequest(req, ctx.authToken, ctx.webAuth);
    const payload: AuthSessionResponse = {
      authRequired: ctx.authEnabled,
      authenticated: authState.authenticated,
      ...(authState.sessionId ? { draftScope: ctx.webAuth.draftScope(authState.sessionId) } : {}),
      webUiEnabled: ctx.enableWebUi,
    };
    sendJson(res, 200, payload, noStoreHeaders);
    return true;
  }

  if (method === 'POST' && pathname === API_ROUTES.AUTH_LOGIN) {
    if (!isLoginRequestOriginSafe(req, ctx.trustProxy)) {
      sendError(
        res,
        403,
        'ORIGIN_FORBIDDEN',
        'Cross-origin login requests are not allowed.',
        undefined,
        noStoreHeaders,
      );
      return true;
    }
    if (!ctx.authToken) {
      const payload: AuthSessionResponse = {
        authRequired: false,
        authenticated: true,
        webUiEnabled: ctx.enableWebUi,
      };
      sendJson(res, 200, payload, noStoreHeaders);
      return true;
    }

    const clientIp = resolveClientIp(req, ctx.trustProxy);
    const rateLimit = ctx.webAuth.checkLoginRateLimit(clientIp);
    if (!rateLimit.allowed) {
      sendError(
        res,
        429,
        'RATE_LIMITED',
        'Too many failed login attempts. Please wait before trying again.',
        { retryAfterSeconds: rateLimit.retryAfterSeconds },
        {
          ...noStoreHeaders,
          'Retry-After': String(rateLimit.retryAfterSeconds ?? 60),
        },
      );
      return true;
    }

    const rawBody = await readJsonBody(req);
    const submittedToken =
      rawBody &&
      typeof rawBody === 'object' &&
      !Array.isArray(rawBody) &&
      typeof (rawBody as { token?: unknown }).token === 'string'
        ? (rawBody as { token: string }).token.trim()
        : '';
    if (!safeTokenEquals(submittedToken, ctx.authToken)) {
      ctx.webAuth.recordLoginFailure(clientIp);
      sendError(
        res,
        401,
        'INVALID_CREDENTIALS',
        'Invalid authentication token.',
        undefined,
        noStoreHeaders,
      );
      return true;
    }

    ctx.webAuth.clearLoginFailures(clientIp);
    const sessionId = ctx.webAuth.createSession();
    const setCookie = buildSessionSetCookieHeader(sessionId, {
      maxAgeSeconds: ctx.webAuth.sessionMaxAgeSeconds,
      secure: isRequestSecure(req, ctx.trustProxy),
    });
    const payload: AuthSessionResponse = {
      authRequired: true,
      authenticated: true,
      webUiEnabled: ctx.enableWebUi,
    };
    sendJson(res, 200, payload, {
      ...noStoreHeaders,
      'Set-Cookie': setCookie,
    });
    return true;
  }

  if (method === 'POST' && pathname === API_ROUTES.AUTH_LOGOUT) {
    const authState = authenticateHttpRequest(req, ctx.authToken, ctx.webAuth);
    const cookieSessionId = parseSessionCookie(req.headers.cookie);
    if (
      cookieSessionId &&
      authState.method !== 'bearer' &&
      !isCookieWriteCsrfSafe(req, ctx.trustProxy)
    ) {
      sendError(
        res,
        403,
        'CSRF_FORBIDDEN',
        'Cross-origin or missing same-origin CSRF header on logout request.',
        undefined,
        noStoreHeaders,
      );
      return true;
    }
    if (cookieSessionId) {
      ctx.webAuth.revokeSession(cookieSessionId);
      ctx.wsHub.disconnectSessionWsClients(cookieSessionId, 'Session revoked');
    }
    const clearCookie = buildSessionClearCookieHeader({
      secure: isRequestSecure(req, ctx.trustProxy),
    });
    const payload: AuthLogoutResponse = { ok: true };
    sendJson(res, 200, payload, {
      ...noStoreHeaders,
      'Set-Cookie': clearCookie,
    });
    return true;
  }

  return false;
}

export async function handleSystemPostAuthRoutes(
  ctx: DaemonRouteContext,
  reqCtx: ApiRequestContext,
  authState: HttpAuthState,
): Promise<boolean> {
  const { req, res, url, method, pathname, parts, corsHeaders, noStoreHeaders } = reqCtx;

  if (pathname === API_ROUTES.COLLABORATION_PREFERENCES) {
    if (method === 'GET') {
      const payload: CollaborationPreferencesResponse = {
        preferences: ctx.store.getCollaborationPreferences(),
      };
      sendJson(res, 200, payload, noStoreHeaders);
      return true;
    }
    if (method === 'PATCH') {
      const raw = await readJsonBody(req);
      const validated = validateUpdateCollaborationPreferencesRequest(raw);
      if (!validated.ok) {
        sendError(
          res,
          400,
          'VALIDATION_ERROR',
          validated.errors.join('; '),
          validated.errors,
          corsHeaders,
        );
        return true;
      }
      const payload: CollaborationPreferencesResponse = {
        preferences: ctx.store.updateCollaborationPreferences(validated.data),
      };
      sendJson(res, 200, payload, corsHeaders);
      return true;
    }
  }

  // 3.5 One-time short-lived WebSocket handshake ticket (authenticated via Bearer or Cookie+CSRF)
  if (method === 'POST' && pathname === API_ROUTES.AUTH_WS_TICKET) {
    const ticketPayload = ctx.webAuth.issueWsTicket(authState.sessionId);
    sendJson(res, 200, ticketPayload, noStoreHeaders);
    return true;
  }

  // 3.6 Resolve executable paths with the same scanner/PATH lookup used by PTY launch
  if (method === 'POST' && pathname === API_ROUTES.COMMAND_RESOLVE) {
    const raw = await readJsonBody(req);
    const validated = validateResolveCommandsRequest(raw);
    if (!validated.ok) {
      sendError(
        res,
        400,
        'VALIDATION_ERROR',
        validated.errors.join('; '),
        validated.errors,
        corsHeaders,
      );
      return true;
    }
    const payload: ResolveCommandsResponse = {
      results: validated.data.commands.map((command) => ({
        command,
        resolvedPath: ctx.scanner.resolveCommand(command) ?? null,
      })),
    };
    sendJson(res, 200, payload, corsHeaders);
    return true;
  }

  // 4. Adapters catalog & rescan
  if (
    (method === 'GET' && pathname === API_ROUTES.ADAPTERS) ||
    (method === 'POST' && pathname === `${API_ROUTES.ADAPTERS}/rescan`)
  ) {
    const refresh =
      method === 'POST' ||
      url.searchParams.get('refresh') === '1' ||
      url.searchParams.get('refresh') === 'true';
    const adapters = await ctx.scanner.scan({ refresh });
    const payload: GetAdaptersResponse = {
      adapters,
      templates: [...SQUAD_TEMPLATES],
    };
    sendJson(res, 200, payload, corsHeaders);
    return true;
  }

  if (
    method === 'GET' &&
    parts.length === 4 &&
    parts[0] === 'api' &&
    parts[1] === 'adapters' &&
    parts[3] === 'models'
  ) {
    const refresh = url.searchParams.get('refresh');
    const result = await ctx.scanner.listModels(parts[2]!, {
      refresh: refresh === '1' || refresh === 'true',
    });
    sendJson(res, 200, result, corsHeaders);
    return true;
  }

  // 4b. Global CLI & Agent Skill installation status (read-only) and explicit install
  if (method === 'GET' && pathname === API_ROUTES.CLI_INSTALL_STATUS) {
    const cliShim = ctx.ptyManager.getCliShim();
    const overrides = ctx.installOptions ?? {};
    const platform = overrides.platform ?? process.platform;
    const effectiveShimPath =
      overrides.shimPath ??
      (overrides.dataDir
        ? undefined
        : platform === 'win32'
          ? cliShim.windowsShimPath
          : cliShim.posixShimPath);
    const status = inspectCliAndSkillsStatus({
      dataDir: ctx.dataDir,
      entryPath: cliShim.cliEntryPath,
      ...(effectiveShimPath ? { shimPath: effectiveShimPath } : {}),
      ...overrides,
    });
    sendJson(res, 200, status, corsHeaders);
    return true;
  }

  if (method === 'POST' && pathname === API_ROUTES.CLI_INSTALL) {
    const raw = await readJsonBody(req);
    const validated = validateInstallCliAndSkillsRequest(raw);
    if (!validated.ok) {
      sendError(
        res,
        400,
        'VALIDATION_ERROR',
        validated.errors.join('; '),
        validated.errors,
        corsHeaders,
      );
      return true;
    }

    const cliShim = ctx.ptyManager.getCliShim();
    const overrides = ctx.installOptions ?? {};
    const platform = overrides.platform ?? process.platform;
    const effectiveShimPath =
      overrides.shimPath ??
      (overrides.dataDir
        ? undefined
        : platform === 'win32'
          ? cliShim.windowsShimPath
          : cliShim.posixShimPath);
    const installOpts: InspectCliAndSkillsOptions = {
      dataDir: ctx.dataDir,
      entryPath: cliShim.cliEntryPath,
      ...(effectiveShimPath ? { shimPath: effectiveShimPath } : {}),
      ...overrides,
    };

    try {
      const result = executeCliAndSkillsInstall(validated.data, installOpts);
      const payload: InstallCliAndSkillsResponse = {
        ok: true,
        ...(result.cli ? { cli: result.cli } : {}),
        ...(result.skill ? { skill: result.skill } : {}),
        status: result.status,
      };
      sendJson(res, 200, payload, corsHeaders);
      return true;
    } catch (err) {
      if (err instanceof InstallConflictError) {
        sendError(
          res,
          409,
          INSTALL_CONFLICT_ERROR_CODE,
          err.message,
          {
            conflicts: err.conflicts,
            status: inspectCliAndSkillsStatus(installOpts),
          },
          corsHeaders,
        );
        return true;
      }
      if (err instanceof InstallSourceUnavailableError) {
        sendError(
          res,
          400,
          INSTALL_SOURCE_UNAVAILABLE_ERROR_CODE,
          err.message,
          undefined,
          corsHeaders,
        );
        return true;
      }
      throw err;
    }
  }

  return false;
}

export async function handleAttachmentRoutes(
  ctx: DaemonRouteContext,
  reqCtx: ApiRequestContext,
): Promise<boolean> {
  const { req, res, url, method, pathname, corsHeaders } = reqCtx;

  // 4c. Authenticated attachment upload & strictly scoped content streaming
  if (method === 'POST' && pathname === API_ROUTES.ATTACHMENTS_UPLOAD) {
    const body = await readBinaryBody(req, ctx.maxAttachmentUploadBytes);
    const name = decodeHeaderSegment(req.headers['x-attachment-name']);
    const explicitMime = decodeHeaderSegment(req.headers['x-attachment-mime']);
    const contentTypeHeader =
      typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined;
    const rawSource = decodeHeaderSegment(req.headers['x-attachment-source']);
    const source: TaskAttachmentSource = rawSource === 'clipboard' ? 'clipboard' : 'local';

    const attachment = saveUploadedAttachment(ctx.dataDir, body, {
      name,
      mimeType: explicitMime || contentTypeHeader,
      source,
      maxBytes: ctx.maxAttachmentUploadBytes,
    });
    const payload: UploadAttachmentResponse = { attachment };
    sendJson(res, 201, payload, corsHeaders);
    return true;
  }

  if ((method === 'GET' || method === 'HEAD') && pathname === API_ROUTES.ATTACHMENTS_CONTENT) {
    const resolved = resolveAllowedAttachmentFile(ctx.dataDir, url.searchParams.get('path'));
    const headers: Record<string, string> = {
      'Content-Type': resolved.mimeType,
      'Content-Length': String(resolved.sizeBytes),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=300',
      ...corsHeaders,
    };
    if (!resolved.safeInline) {
      headers['Content-Disposition'] = buildAttachmentContentDisposition(resolved.fileName);
    }

    res.writeHead(200, headers);
    if (method === 'HEAD') {
      res.end();
      return true;
    }

    await new Promise<void>((resolveStream, rejectStream) => {
      const stream = createReadStream(resolved.realPath);
      stream.on('error', (err) => {
        if (!res.headersSent) {
          rejectStream(err);
        } else {
          res.destroy(err);
          resolveStream();
        }
      });
      res.on('close', () => {
        stream.destroy();
        resolveStream();
      });
      res.on('finish', () => resolveStream());
      stream.pipe(res);
    });
    return true;
  }

  return false;
}
