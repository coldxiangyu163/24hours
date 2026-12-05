import { API_ROUTES, type DaemonHealth } from '@24hours/shared';

export type DaemonHealthProbeStatus = 'ok' | 'auth_failed' | 'unreachable';

export interface DaemonHealthProbeResult {
  status: DaemonHealthProbeStatus;
  httpStatus?: number;
  errorMessage?: string;
}

/**
 * Probes a target 24hours daemon with strict per-target `authToken` isolation:
 * - Returns `'auth_failed'` on HTTP 401/403 (either directly on `/api/health` or on an
 *   authenticated `/api/workspaces` check whenever `/api/health` reports `authEnabled: true`).
 * - Returns `'ok'` only when `/api/health` responds `{ ok: true }` (and auth passes if enabled).
 * - Returns `'unreachable'` when the endpoint does not answer or is not a 24hours daemon.
 */
export async function probeDaemonHealthDetailed(
  baseUrl: string,
  authToken?: string,
  timeoutMs: number = 1500,
): Promise<DaemonHealthProbeResult> {
  const cleanUrl = baseUrl.replace(/\/+$/, '');
  const trimmedToken = authToken?.trim() || undefined;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (trimmedToken) {
    headers.Authorization = `Bearer ${trimmedToken}`;
  }

  try {
    const res = await fetch(`${cleanUrl}${API_ROUTES.HEALTH}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401 || res.status === 403) {
      return {
        status: 'auth_failed',
        httpStatus: res.status,
        errorMessage: `Authentication failed (HTTP ${res.status}).`,
      };
    }
    if (!res.ok) {
      return {
        status: 'unreachable',
        httpStatus: res.status,
        errorMessage: `Health endpoint returned HTTP ${res.status}.`,
      };
    }
    const data = (await res.json()) as Partial<DaemonHealth>;
    if (data.ok !== true) {
      return {
        status: 'unreachable',
        httpStatus: res.status,
        errorMessage: 'Target endpoint did not return a valid 24hours health payload.',
      };
    }

    // 24hours `/api/health` is an unauthenticated liveness endpoint that advertises `authEnabled`.
    // When auth is enabled, verify the per-machine token against `/api/workspaces` so missing or
    // wrong tokens are classified immediately as `auth_failed`.
    if (data.authEnabled === true) {
      if (!trimmedToken) {
        return {
          status: 'auth_failed',
          httpStatus: 401,
          errorMessage: 'Remote daemon requires a Bearer auth token.',
        };
      }
      const authRes = await fetch(`${cleanUrl}${API_ROUTES.WORKSPACES}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (authRes.status === 401 || authRes.status === 403) {
        return {
          status: 'auth_failed',
          httpStatus: authRes.status,
          errorMessage: `Authentication failed (HTTP ${authRes.status}).`,
        };
      }
      if (!authRes.ok) {
        return {
          status: 'unreachable',
          httpStatus: authRes.status,
          errorMessage: `Authenticated probe returned HTTP ${authRes.status}.`,
        };
      }
    }

    return { status: 'ok', httpStatus: res.status };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      status: 'unreachable',
      errorMessage: detail || 'Daemon health probe failed.',
    };
  }
}
