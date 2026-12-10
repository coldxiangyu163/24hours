import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  Download,
  RefreshCw,
} from 'lucide-react';
import {
  INSTALL_CONFLICT_ERROR_CODE,
  type AgentSkillInstallState,
  type CliBinInstallState,
  type CliInstallStatusResponse,
  type InstallCliAndSkillsRequest,
  type InstallConflictDetail,
  type InstallTarget,
} from '@24hours/shared';
import { ApiClientError, apiClient } from '../../api/client';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { CliBrandIcon, resolveSkillBrandId } from '../common/CliBrandIcon';
import { CopyButton, CopyablePath } from '../common/CopyButton';

function formatCompactPath(filePath: string): string {
  return filePath
    .replace(/^\/home\/[^/]+(?=\/)/, '~')
    .replace(/^\/Users\/[^/]+(?=\/)/, '~');
}

interface PendingConflictState {
  request: InstallCliAndSkillsRequest;
  conflicts: InstallConflictDetail[];
}

function getStatusTone(state: CliBinInstallState | AgentSkillInstallState): {
  dot: string;
  badge: string;
} {
  switch (state) {
    case 'installed':
      return {
        dot: 'bg-emerald-500',
        badge:
          'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
      };
    case 'outdated':
      return {
        dot: 'bg-amber-500',
        badge: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
      };
    case 'conflict':
      return {
        dot: 'bg-amber-500',
        badge: 'border-amber-500/35 bg-amber-500/12 text-amber-800 dark:text-amber-200',
      };
    case 'unavailable':
      return {
        dot: 'bg-rose-500',
        badge: 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300',
      };
    default:
      return {
        dot: 'bg-zinc-500/40',
        badge:
          'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]',
      };
  }
}

function parseConflictDetails(
  err: ApiClientError,
): { conflicts: InstallConflictDetail[]; status?: CliInstallStatusResponse } | null {
  if (err.code !== INSTALL_CONFLICT_ERROR_CODE && err.status !== 409) {
    return null;
  }
  const details = err.details as
    | { conflicts?: unknown; status?: CliInstallStatusResponse }
    | undefined;
  if (details && Array.isArray(details.conflicts) && details.conflicts.length > 0) {
    const conflicts = details.conflicts.filter(
      (item): item is InstallConflictDetail =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as InstallConflictDetail).target === 'string' &&
        (item as InstallConflictDetail).target.trim().length > 0 &&
        typeof (item as InstallConflictDetail).reason === 'string',
    );
    if (conflicts.length === details.conflicts.length) {
      return { conflicts, status: details.status };
    }
  }
  return {
    conflicts: [],
    status: details?.status,
  };
}

export function CliInstallCard() {
  const { t } = useI18n();
  const pushToast = useAppStore((s) => s.pushToast);
  const daemonUrl = useAppStore((s) => s.daemonUrl);

  const [status, setStatus] = useState<CliInstallStatusResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [pendingConflict, setPendingConflict] = useState<PendingConflictState | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [failedCopyRows, setFailedCopyRows] = useState<Record<string, boolean>>({});
  const [copyResetSeq, setCopyResetSeq] = useState(0);
  const conflictCancelRef = useRef<HTMLButtonElement>(null);
  const refreshRef = useRef<HTMLButtonElement>(null);
  const hadConflict = useRef(false);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);

  const fetchStatus = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setLoadError(null);
    setInstallError(null);
    setPendingConflict(null);
    try {
      const next = await apiClient.getCliInstallStatus();
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setStatus(next);
      setFailedCopyRows({});
      setCopyResetSeq((seq) => seq + 1);
    } catch (err) {
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setLoadError(err instanceof Error ? err.message : '');
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void fetchStatus();
    return () => {
      mountedRef.current = false;
    };
  }, [fetchStatus]);

  const runInstall = useCallback(
    async (request: InstallCliAndSkillsRequest, actionKey: string) => {
      setBusyKey(actionKey);
      setInstallError(null);
      try {
        const res = await apiClient.installCliAndSkills(request);
        if (!mountedRef.current) return;
        setStatus(res.status);
        setFailedCopyRows({});
        setCopyResetSeq((seq) => seq + 1);
        setPendingConflict(null);
        pushToast({
          title: t('settings.cliInstall.toastSuccess'),
          tone: 'success',
        });
      } catch (err) {
        if (!mountedRef.current) return;
        if (err instanceof ApiClientError) {
          const parsed = parseConflictDetails(err);
          if (parsed) {
            if (parsed.status) {
              setStatus(parsed.status);
            }
            if (parsed.conflicts.length === 0) {
              setPendingConflict(null);
              setInstallError(t('settings.cliInstall.unknownConflict'));
              return;
            }
            const { force: _ignoredForce, forcePaths: _ignoredPaths, ...baseRequest } = request;
            setPendingConflict({
              request: baseRequest,
              conflicts: parsed.conflicts,
            });
            return;
          }
        }
        pushToast({
          title: t('settings.cliInstall.toastError'),
          description: err instanceof Error ? err.message : String(err),
          tone: 'error',
        });
      } finally {
        if (mountedRef.current) {
          setBusyKey(null);
        }
      }
    },
    [pushToast, t],
  );

  const handleConfirmOverwrite = useCallback(() => {
    if (!pendingConflict) return;
    const confirmedPaths = [...new Set(pendingConflict.conflicts.map((conflict) => conflict.target))];
    void runInstall({ ...pendingConflict.request, forcePaths: confirmedPaths }, 'confirm-overwrite');
  }, [pendingConflict, runInstall]);

  const isBusy = busyKey !== null;
  useEffect(() => {
    if (pendingConflict && !isBusy) conflictCancelRef.current?.focus();
    if (!pendingConflict && hadConflict.current) refreshRef.current?.focus();
    hadConflict.current = Boolean(pendingConflict);
  }, [pendingConflict, isBusy]);
  const installedSkillCount =
    status?.skills.filter((s) => s.status === 'installed').length ?? 0;
  const totalSkillCount = status?.skills.length ?? 0;
  const allSynced = Boolean(
    status &&
      status.cli.status === 'installed' &&
      status.skillSourceAvailable &&
      status.skills.length > 0 &&
      status.skills.every((s) => s.status === 'installed'),
  );
  const cliActionable = Boolean(
    status && status.cli.status !== 'installed' && status.cli.status !== 'unavailable',
  );
  const skillsNeedAction = Boolean(
    status && status.skillSourceAvailable && status.skills.some((s) => s.status !== 'installed'),
  );
  const installAllTarget: InstallTarget | null =
    cliActionable && skillsNeedAction
      ? 'both'
      : cliActionable
        ? 'cli'
        : skillsNeedAction
          ? 'skill'
          : null;
  const canInstallAll = installAllTarget !== null;

  const cliTone = status ? getStatusTone(status.cli.status) : getStatusTone('not-installed');

  const getActionLabel = (state: CliBinInstallState | AgentSkillInstallState): string => {
    if (state === 'installed') return t('settings.cliInstall.action.synced');
    if (state === 'conflict') return t('settings.cliInstall.action.overwrite');
    if (state === 'outdated') return t('settings.cliInstall.action.update');
    return t('settings.cliInstall.action.install');
  };

  return (
    <div data-testid="cli-install-card" className="space-y-3">
      {/* Section heading + top-level actions */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_14rem]">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-sm font-semibold leading-5 tracking-[-0.01em] text-[var(--text-primary)]">
              {t('settings.cliInstall.title')}
            </h4>
            {status?.packaged && (
              <span
                data-testid="cli-install-packaged-badge"
                className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-secondary)]"
              >
                {t('settings.cliInstall.packagedBadge')}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-[var(--text-muted)]">
            {t('settings.cliInstall.subtitle', { url: daemonUrl })}
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="cli-install-refresh-btn"
            ref={refreshRef}
            disabled={loading || isBusy}
            onClick={() => void fetchStatus()}
            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw
              aria-hidden="true"
              className={`h-3.5 w-3.5 text-[var(--text-muted)] ${loading ? 'animate-spin' : ''}`}
            />
            <span>
              {loading ? t('settings.cliInstall.refreshing') : t('settings.cliInstall.refresh')}
            </span>
          </button>

          <button
            type="button"
            data-testid="cli-install-all-btn"
            disabled={loading || isBusy || !canInstallAll}
            onClick={() => {
              if (installAllTarget) {
                void runInstall({ target: installAllTarget }, 'all');
              }
            }}
            className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-fg)]/50 ${
              allSynced
                ? 'cursor-default border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                : loading || isBusy || !canInstallAll
                  ? 'cursor-not-allowed border-[var(--border-default)] bg-[var(--bg-elevated)] text-[var(--text-muted)]'
                  : 'cursor-pointer border-transparent bg-[var(--accent)] text-white shadow-2xs hover:brightness-110'
            }`}
          >
            {allSynced ? (
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>
              {busyKey === 'all'
                ? t('settings.cliInstall.installing')
                : allSynced
                  ? t('settings.cliInstall.allSynced')
                  : t('settings.cliInstall.installAll')}
            </span>
          </button>
        </div>
      </div>

      {/* Main card surface */}
      <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        {/* Initial loading or error */}
        {!status && loading && (
          <div
            data-testid="cli-install-loading"
            className="px-4 py-5 text-xs text-[var(--text-muted)]"
          >
            {t('settings.cliInstall.loading')}
          </div>
        )}

        {!status && !loading && loadError !== null && (
          <div
            data-testid="cli-install-error"
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 px-4 py-4"
          >
            <div className="min-w-0">
              <div className="text-xs font-medium text-[var(--text-primary)]">
                {t('settings.cliInstall.loadError')}
              </div>
              {loadError && (
                <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">{loadError}</p>
              )}
            </div>
            <button
              type="button"
              data-testid="cli-install-retry-btn"
              onClick={() => void fetchStatus()}
              className="inline-flex h-7 cursor-pointer items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)]"
            >
              {t('settings.cliInstall.retry')}
            </button>
          </div>
        )}

        {status && !loading && loadError !== null && (
          <div
            data-testid="cli-install-refresh-error"
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 bg-rose-500/10 px-4 py-2.5"
          >
            <div className="flex min-w-0 items-start gap-2">
              <AlertTriangle
                aria-hidden="true"
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400"
              />
              <div className="min-w-0">
                <div className="text-xs font-medium text-[var(--text-primary)]">
                  {t('settings.cliInstall.loadError')}
                </div>
                {loadError && (
                  <p className="text-[0.6875rem] text-[var(--text-muted)]">{loadError}</p>
                )}
              </div>
            </div>
            <button
              type="button"
              data-testid="cli-install-retry-btn"
              onClick={() => void fetchStatus()}
              className="inline-flex h-7 shrink-0 cursor-pointer items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)]"
            >
              {t('settings.cliInstall.retry')}
            </button>
          </div>
        )}

        {installError && <p role="alert" className="px-4 py-3 text-xs text-rose-600 dark:text-rose-400">{installError}</p>}

        {/* Explicit conflict overwrite confirmation banner */}
        {pendingConflict && (
          <div
            data-testid="cli-install-conflict-confirm"
            role="alertdialog"
            aria-label={t('settings.cliInstall.conflictTitle')}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !isBusy) {
                event.stopPropagation();
                setPendingConflict(null);
              }
            }}
            className="bg-amber-500/10 px-4 py-3.5"
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle
                aria-hidden="true"
                className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
              />
              <div className="min-w-0 flex-1 space-y-2">
                <div>
                  <div className="text-xs font-semibold text-[var(--text-primary)]">
                    {t('settings.cliInstall.conflictTitle')}
                  </div>
                  <p className="mt-0.5 text-[0.6875rem] text-[var(--text-secondary)]">
                    {t('settings.cliInstall.conflictDesc')}
                  </p>
                </div>

                <ul className="space-y-1">
                  {pendingConflict.conflicts.map((conflict, idx) => (
                    <li
                      key={`${conflict.kind}-${conflict.target}-${idx}`}
                      className="rounded-md border border-amber-500/25 bg-[var(--bg-surface)]/80 px-2.5 py-1.5 text-[0.6875rem]"
                    >
                      {conflict.target && (
                        <div className="font-mono-code break-all font-medium text-[var(--text-primary)]">
                          {formatCompactPath(conflict.target)}
                        </div>
                      )}
                      <div className="text-[var(--text-muted)]">{conflict.reason}</div>
                    </li>
                  ))}
                </ul>

                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    data-testid="cli-install-conflict-confirm-btn"
                    disabled={isBusy}
                    onClick={handleConfirmOverwrite}
                    className="inline-flex h-7 cursor-pointer items-center rounded-md bg-amber-600 px-2.5 text-xs font-medium text-white transition hover:bg-amber-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/50 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {busyKey === 'confirm-overwrite'
                      ? t('settings.cliInstall.installing')
                      : t('settings.cliInstall.conflictConfirm')}
                  </button>
                  <button
                    type="button"
                    data-testid="cli-install-conflict-cancel"
                    ref={conflictCancelRef}
                    disabled={isBusy}
                    onClick={() => setPendingConflict(null)}
                    className="inline-flex h-7 cursor-pointer items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {t('settings.cliInstall.conflictCancel')}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {status && (
          <>
            {/* Row 1: Global 24h CLI */}
            <div data-testid="cli-install-bin-row" className="px-4 py-3.5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <CliBrandIcon
                    id="24hours"
                    size="md"
                    framed
                    status={
                      status.cli.status === 'installed'
                        ? 'detected'
                        : status.cli.status === 'outdated' || status.cli.status === 'conflict'
                          ? 'warning'
                          : 'missing'
                    }
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-medium text-[var(--text-primary)]">
                        {t('settings.cliInstall.globalCliTitle')}
                      </span>
                      <span
                        data-testid="cli-install-bin-status"
                        data-status={status.cli.status}
                        className={`inline-flex items-center gap-1.5 rounded-md border px-1.5 py-0.5 text-[0.625rem] font-medium ${cliTone.badge}`}
                      >
                        <span
                          aria-hidden="true"
                          className={`h-1.5 w-1.5 rounded-full ${cliTone.dot}`}
                        />
                        <span>{t(`settings.cliInstall.status.${status.cli.status}`)}</span>
                      </span>
                      {status.cli.onPath && (
                        <span
                          data-testid="cli-install-on-path-badge"
                          className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-secondary)]"
                        >
                          {t('settings.cliInstall.onPath')}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                      <CopyablePath
                        fullPath={status.cli.target}
                        displayPath={formatCompactPath(status.cli.target)}
                        copyTitle={t('settings.adapters.clickToCopy', { path: status.cli.target })}
                        copiedLabel={t('copyBtn.copied')}
                        testIdPrefix="cli-install-bin-path"
                        textClassName="text-[var(--text-secondary)]"
                        resetSignal={copyResetSeq}
                      />
                      {status.cli.shimPath && status.cli.shimPath !== status.cli.target && (
                        <span
                          title={status.cli.shimPath}
                          className="font-mono-code select-text whitespace-pre-wrap break-all"
                        >
                          {t('settings.cliInstall.viaShim', {
                            path: formatCompactPath(status.cli.shimPath),
                          })}
                        </span>
                      )}
                    </div>

                    {!status.cli.onPath && (
                      <p
                        data-testid="cli-install-not-on-path-hint"
                        className="text-[0.6875rem] text-amber-700 dark:text-amber-300"
                      >
                        {t(
                          status.platform === 'win32'
                            ? 'settings.cliInstall.notOnPathPowerShell'
                            : 'settings.cliInstall.notOnPath',
                          {
                            dir: formatCompactPath(status.cli.dir),
                          },
                        )}
                      </p>
                    )}

                    {status.cli.conflictReason && (
                      <p className="text-[0.6875rem] text-[var(--text-muted)]">
                        {status.cli.conflictReason}
                      </p>
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  data-testid="cli-install-bin-btn"
                  disabled={
                    loading ||
                    isBusy ||
                    status.cli.status === 'installed' ||
                    status.cli.status === 'unavailable'
                  }
                  onClick={() => void runInstall({ target: 'cli' }, 'cli')}
                  className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busyKey === 'cli'
                    ? t('settings.cliInstall.installing')
                    : getActionLabel(status.cli.status)}
                </button>
              </div>
            </div>

            {/* Row 2: Detected Agent Skills */}
            <div data-testid="cli-install-skills-section" className="px-4 py-3.5 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <BookOpen
                    aria-hidden="true"
                    className="h-4 w-4 shrink-0 text-[var(--text-muted)]"
                  />
                  <span className="text-xs font-medium text-[var(--text-primary)]">
                    {t('settings.cliInstall.skillsTitle')}
                  </span>
                  <span className="font-mono-code tabular-nums rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-secondary)]">
                    {t('settings.cliInstall.skillsCount', {
                      installed: installedSkillCount,
                      total: totalSkillCount,
                    })}
                  </span>
                  <span
                    data-testid="cli-install-default-skill-mode"
                    className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-muted)]"
                  >
                    {t(`settings.cliInstall.mode.${status.defaultSkillMode}`)}
                  </span>
                </div>

                <button
                  type="button"
                  data-testid="cli-install-skills-btn"
                  disabled={loading || isBusy || !skillsNeedAction}
                  onClick={() => void runInstall({ target: 'skill' }, 'skill-all')}
                  className="inline-flex h-7 shrink-0 cursor-pointer items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busyKey === 'skill-all'
                    ? t('settings.cliInstall.installing')
                    : !skillsNeedAction && installedSkillCount > 0
                      ? t('settings.cliInstall.action.synced')
                      : installedSkillCount > 0 && skillsNeedAction
                        ? t('settings.cliInstall.updateSkills')
                        : t('settings.cliInstall.installSkills')}
                </button>
              </div>

              <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/30">
                {status.skills.map((skill, idx) => {
                  const tone = getStatusTone(skill.status);
                  const rowKey = `skill-${idx}`;
                  const skillBrandId = resolveSkillBrandId(skill.agent, skill.root);
                  const skillIconStatus =
                    skill.status === 'installed'
                      ? 'detected'
                      : skill.status === 'outdated' || skill.status === 'conflict'
                        ? 'warning'
                        : 'missing';
                  return (
                    <div
                      key={skill.target}
                      data-testid={`cli-install-skill-row-${idx}`}
                      data-status={skill.status}
                      className="flex flex-wrap items-center justify-between gap-2.5 px-3 py-2"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        <CliBrandIcon
                          id={skillBrandId}
                          size="sm"
                          framed
                          status={skillIconStatus}
                        />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-medium text-[var(--text-primary)]">
                              {skill.agent}
                            </span>
                            <span
                              className={`rounded border px-1.5 py-0.5 text-[0.625rem] font-medium ${tone.badge}`}
                            >
                              {t(`settings.cliInstall.status.${skill.status}`)}
                            </span>
                            {skill.installedMode && (
                              <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-muted)]">
                                {t(`settings.cliInstall.mode.${skill.installedMode}`)}
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 text-[0.6875rem] text-[var(--text-muted)]">
                            <span
                              title={skill.target}
                              className="font-mono-code select-text whitespace-pre-wrap break-all"
                            >
                              {formatCompactPath(skill.target)}
                            </span>
                            {!skill.detected && (
                              <span>{t('settings.cliInstall.defaultTargetHint')}</span>
                            )}
                          </div>
                        </div>
                      </div>

                      <button
                        type="button"
                        data-testid={`cli-install-skill-row-btn-${idx}`}
                        disabled={
                          loading ||
                          isBusy ||
                          !status.skillSourceAvailable ||
                          skill.status === 'installed'
                        }
                        onClick={() =>
                          void runInstall(
                            { target: 'skill', skillTargets: [skill.root] },
                            rowKey,
                          )
                        }
                        className="inline-flex h-6 shrink-0 cursor-pointer items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[0.6875rem] font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {busyKey === rowKey
                          ? t('settings.cliInstall.installing')
                          : getActionLabel(skill.status)}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Row 3: Copyable terminal commands */}
            <div data-testid="cli-install-commands" className="bg-[var(--bg-elevated)]/30 px-4 py-3 space-y-2">
              <div className="text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                {t('settings.cliInstall.commandsTitle')}
              </div>

              <div className="space-y-1.5">
                <div className="space-y-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-start gap-2 pt-0.5">
                      <span className="w-9 shrink-0 text-[0.625rem] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                        {t('settings.cliInstall.cmdCliLabel')}
                      </span>
                      <code
                        data-testid="cli-install-cmd-cli"
                        className={`font-mono-code select-text text-[0.6875rem] text-[var(--text-primary)] ${
                          failedCopyRows.cli ? 'break-all whitespace-pre-wrap' : 'truncate'
                        }`}
                      >
                        {status.commands.installCli}
                      </code>
                    </div>
                    <CopyButton
                      text={status.commands.installCli}
                      size="xs"
                      variant="secondary"
                      data-testid="cli-install-copy-cli-cmd"
                      resetSignal={copyResetSeq}
                      onCopied={() =>
                        setFailedCopyRows((prev) => (prev.cli ? { ...prev, cli: false } : prev))
                      }
                      onCopyFailed={() =>
                        setFailedCopyRows((prev) => ({ ...prev, cli: true }))
                      }
                    />
                  </div>
                  {failedCopyRows.cli && (
                    <p
                      role="alert"
                      data-testid="cli-install-copy-error-cli"
                      className="text-[0.6875rem] leading-snug text-rose-700 dark:text-rose-300"
                    >
                      {t('copyBtn.failedHint')}
                    </p>
                  )}
                </div>

                <div className="space-y-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-start gap-2 pt-0.5">
                      <span className="w-9 shrink-0 text-[0.625rem] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                        {t('settings.cliInstall.cmdSkillLabel')}
                      </span>
                      <code
                        data-testid="cli-install-cmd-skill"
                        className={`font-mono-code select-text text-[0.6875rem] text-[var(--text-primary)] ${
                          failedCopyRows.skill ? 'break-all whitespace-pre-wrap' : 'truncate'
                        }`}
                      >
                        {status.commands.installSkill}
                      </code>
                    </div>
                    <CopyButton
                      text={status.commands.installSkill}
                      size="xs"
                      variant="secondary"
                      data-testid="cli-install-copy-skill-cmd"
                      resetSignal={copyResetSeq}
                      onCopied={() =>
                        setFailedCopyRows((prev) => (prev.skill ? { ...prev, skill: false } : prev))
                      }
                      onCopyFailed={() =>
                        setFailedCopyRows((prev) => ({ ...prev, skill: true }))
                      }
                    />
                  </div>
                  {failedCopyRows.skill && (
                    <p
                      role="alert"
                      data-testid="cli-install-copy-error-skill"
                      className="text-[0.6875rem] leading-snug text-rose-700 dark:text-rose-300"
                    >
                      {t('copyBtn.failedHint')}
                    </p>
                  )}
                </div>

                {status.commands.addToPath && (
                  <div className="space-y-1 rounded-lg border border-amber-500/25 bg-[var(--bg-surface)] px-2.5 py-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-1 items-start gap-2 pt-0.5">
                        <span
                          data-testid="cli-install-cmd-path-label"
                          className="shrink-0 text-[0.625rem] font-medium uppercase tracking-wider text-amber-700 dark:text-amber-300"
                        >
                          {status.platform === 'win32'
                            ? t('settings.cliInstall.cmdPathPowerShellLabel')
                            : t('settings.cliInstall.cmdPathLabel')}
                        </span>
                        <code
                          data-testid="cli-install-cmd-path"
                          className={`font-mono-code select-text text-[0.6875rem] text-[var(--text-primary)] ${
                            failedCopyRows.path ? 'break-all whitespace-pre-wrap' : 'truncate'
                          }`}
                        >
                          {status.commands.addToPath}
                        </code>
                      </div>
                      <CopyButton
                        text={status.commands.addToPath}
                        size="xs"
                        variant="secondary"
                        data-testid="cli-install-copy-path-cmd"
                        resetSignal={copyResetSeq}
                        onCopied={() =>
                          setFailedCopyRows((prev) => (prev.path ? { ...prev, path: false } : prev))
                        }
                        onCopyFailed={() =>
                          setFailedCopyRows((prev) => ({ ...prev, path: true }))
                        }
                      />
                    </div>
                    {failedCopyRows.path && (
                      <p
                        role="alert"
                        data-testid="cli-install-copy-error-path"
                        className="text-[0.6875rem] leading-snug text-rose-700 dark:text-rose-300"
                      >
                        {t('copyBtn.failedHint')}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
