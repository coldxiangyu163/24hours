import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckIcon,
  DocsIcon,
  DownloadIcon,
  LoadingIcon,
  RefreshIcon,
  WarningIcon,
} from '../ui/icons';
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
import { Badge, StatusDot } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, dividedClass } from '../ui/card';
import { Notice } from '../ui/notice';
import { SectionLabel } from '../ui/page-header';
import { Spinner } from '../ui/spinner';
import type { StatusTone } from '../ui/tone';
import { settingsHeadingClass, settingsHintClass } from './settingsStyles';

function formatCompactPath(filePath: string): string {
  return filePath
    .replace(/^\/home\/[^/]+(?=\/)/, '~')
    .replace(/^\/Users\/[^/]+(?=\/)/, '~');
}

interface PendingConflictState {
  request: InstallCliAndSkillsRequest;
  conflicts: InstallConflictDetail[];
}

/** 安装状态的语气：已安装 ok，过期与冲突 warn，不可用 danger，未安装没有状态色。 */
function getStatusTone(state: CliBinInstallState | AgentSkillInstallState): StatusTone | 'neutral' {
  switch (state) {
    case 'installed':
      return 'ok';
    case 'outdated':
    case 'conflict':
      return 'warn';
    case 'unavailable':
      return 'danger';
    default:
      return 'neutral';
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
            <h2 className={settingsHeadingClass}>{t('settings.cliInstall.title')}</h2>
            {status?.packaged && (
              <Badge data-testid="cli-install-packaged-badge">{t('settings.cliInstall.packagedBadge')}</Badge>
            )}
          </div>
          <p className={`mt-0.5 ${settingsHintClass}`}>
            {t('settings.cliInstall.subtitle', { url: daemonUrl })}
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            size="lg"
            data-testid="cli-install-refresh-btn"
            ref={refreshRef}
            disabled={loading || isBusy}
            onClick={() => void fetchStatus()}
          >
            {loading ? <LoadingIcon className="animate-spin" aria-hidden="true" /> : <RefreshIcon aria-hidden="true" />}
            <span>
              {loading ? t('settings.cliInstall.refreshing') : t('settings.cliInstall.refresh')}
            </span>
          </Button>

          {/* 全部同步后按钮停在禁用态，图标换成对勾 */}
          <Button
            variant="tinted"
            size="lg"
            data-testid="cli-install-all-btn"
            disabled={loading || isBusy || !canInstallAll}
            onClick={() => {
              if (installAllTarget) {
                void runInstall({ target: installAllTarget }, 'all');
              }
            }}
          >
            {allSynced ? <CheckIcon aria-hidden="true" /> : <DownloadIcon aria-hidden="true" />}
            <span>
              {busyKey === 'all'
                ? t('settings.cliInstall.installing')
                : allSynced
                  ? t('settings.cliInstall.allSynced')
                  : t('settings.cliInstall.installAll')}
            </span>
          </Button>
        </div>
      </div>

      {/* Main card surface */}
      <Card padding="none" divided>
        {/* Initial loading or error */}
        {!status && loading && (
          <div
            data-testid="cli-install-loading"
            className="flex items-center gap-2 px-4 py-5 text-12 text-[var(--text-muted)]"
          >
            <Spinner label={t('settings.cliInstall.loading')} />
            <span aria-hidden="true">{t('settings.cliInstall.loading')}</span>
          </div>
        )}

        {!status && !loading && loadError !== null && (
          <div className="px-4 py-4">
            <Notice
              tone="danger"
              data-testid="cli-install-error"
              title={t('settings.cliInstall.loadError')}
              action={
                <Button size="sm" data-testid="cli-install-retry-btn" onClick={() => void fetchStatus()}>
                  {t('settings.cliInstall.retry')}
                </Button>
              }
            >
              {loadError && <p className="[overflow-wrap:anywhere]">{loadError}</p>}
            </Notice>
          </div>
        )}

        {status && !loading && loadError !== null && (
          <div className="px-4 py-3">
            <Notice
              tone="danger"
              data-testid="cli-install-refresh-error"
              title={t('settings.cliInstall.loadError')}
              action={
                <Button size="sm" data-testid="cli-install-retry-btn" onClick={() => void fetchStatus()}>
                  {t('settings.cliInstall.retry')}
                </Button>
              }
            >
              {loadError && <p className="[overflow-wrap:anywhere]">{loadError}</p>}
            </Notice>
          </div>
        )}

        {installError && (
          <div className="px-4 py-3">
            <Notice tone="danger">{installError}</Notice>
          </div>
        )}

        {/* Explicit conflict overwrite confirmation banner */}
        {pendingConflict && (
          <div className="px-4 py-3">
            <Notice
              tone="warn"
              data-testid="cli-install-conflict-confirm"
              role="alertdialog"
              aria-label={t('settings.cliInstall.conflictTitle')}
              title={t('settings.cliInstall.conflictTitle')}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !isBusy) {
                  event.stopPropagation();
                  setPendingConflict(null);
                }
              }}
            >
              <div className="space-y-2">
                <p className="text-[var(--text-secondary)]">{t('settings.cliInstall.conflictDesc')}</p>

                <ul className="space-y-1">
                  {pendingConflict.conflicts.map((conflict, idx) => (
                    <li
                      key={`${conflict.kind}-${conflict.target}-${idx}`}
                      className="rounded-md border border-[var(--warn-border)] bg-[var(--bg-surface)]/80 px-3 py-1.5"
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
                  <Button
                    data-testid="cli-install-conflict-cancel"
                    ref={conflictCancelRef}
                    disabled={isBusy}
                    onClick={() => setPendingConflict(null)}
                  >
                    {t('settings.cliInstall.conflictCancel')}
                  </Button>
                  <Button
                    variant="danger"
                    data-testid="cli-install-conflict-confirm-btn"
                    disabled={isBusy}
                    onClick={handleConfirmOverwrite}
                  >
                    {busyKey === 'confirm-overwrite'
                      ? t('settings.cliInstall.installing')
                      : t('settings.cliInstall.conflictConfirm')}
                  </Button>
                </div>
              </div>
            </Notice>
          </div>
        )}

        {status && (
          <>
            {/* Row 1: Global 24h CLI */}
            <div data-testid="cli-install-bin-row" className="px-4 py-3">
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
                      <span className="text-13 font-medium text-[var(--text-primary)]">
                        {t('settings.cliInstall.globalCliTitle')}
                      </span>
                      <Badge
                        tone={cliTone}
                        data-testid="cli-install-bin-status"
                        data-status={status.cli.status}
                      >
                        <StatusDot tone={cliTone} />
                        <span>{t(`settings.cliInstall.status.${status.cli.status}`)}</span>
                      </Badge>
                      {status.cli.onPath && (
                        <Badge data-testid="cli-install-on-path-badge">{t('settings.cliInstall.onPath')}</Badge>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-12 text-[var(--text-muted)]">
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
                        className="flex items-start gap-1 text-12 text-[var(--text-secondary)]"
                      >
                        <WarningIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0 text-[var(--warn-fg)]" />
                        <span>
                          {t(
                            status.platform === 'win32'
                              ? 'settings.cliInstall.notOnPathPowerShell'
                              : 'settings.cliInstall.notOnPath',
                            {
                              dir: formatCompactPath(status.cli.dir),
                            },
                          )}
                        </span>
                      </p>
                    )}

                    {status.cli.conflictReason && (
                      <p className="text-12 text-[var(--text-muted)]">
                        {status.cli.conflictReason}
                      </p>
                    )}
                  </div>
                </div>

                <Button
                  data-testid="cli-install-bin-btn"
                  disabled={
                    loading ||
                    isBusy ||
                    status.cli.status === 'installed' ||
                    status.cli.status === 'unavailable'
                  }
                  onClick={() => void runInstall({ target: 'cli' }, 'cli')}
                >
                  {busyKey === 'cli'
                    ? t('settings.cliInstall.installing')
                    : getActionLabel(status.cli.status)}
                </Button>
              </div>
            </div>

            {/* Row 2: Detected Agent Skills */}
            <div data-testid="cli-install-skills-section" className="px-4 py-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <DocsIcon aria-hidden="true" className="size-4 shrink-0 text-[var(--text-muted)]" />
                  <span className="text-13 font-medium text-[var(--text-primary)]">
                    {t('settings.cliInstall.skillsTitle')}
                  </span>
                  <Badge>
                    {t('settings.cliInstall.skillsCount', {
                      installed: installedSkillCount,
                      total: totalSkillCount,
                    })}
                  </Badge>
                  <Badge data-testid="cli-install-default-skill-mode">
                    {t(`settings.cliInstall.mode.${status.defaultSkillMode}`)}
                  </Badge>
                </div>

                <Button
                  data-testid="cli-install-skills-btn"
                  disabled={loading || isBusy || !skillsNeedAction}
                  onClick={() => void runInstall({ target: 'skill' }, 'skill-all')}
                >
                  {busyKey === 'skill-all'
                    ? t('settings.cliInstall.installing')
                    : !skillsNeedAction && installedSkillCount > 0
                      ? t('settings.cliInstall.action.synced')
                      : installedSkillCount > 0 && skillsNeedAction
                        ? t('settings.cliInstall.updateSkills')
                        : t('settings.cliInstall.installSkills')}
                </Button>
              </div>

              {/* 卡里的子列表不再套框：行贴着本行的左右边，只用分隔线隔开 */}
              <div className={dividedClass}>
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
                      className="flex flex-wrap items-center justify-between gap-2 py-2"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <CliBrandIcon
                          id={skillBrandId}
                          size="sm"
                          framed
                          status={skillIconStatus}
                        />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-12 font-medium text-[var(--text-primary)]">
                              {skill.agent}
                            </span>
                            <Badge tone={tone}>{t(`settings.cliInstall.status.${skill.status}`)}</Badge>
                            {skill.installedMode && (
                              <Badge>{t(`settings.cliInstall.mode.${skill.installedMode}`)}</Badge>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 text-12 text-[var(--text-muted)]">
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

                      <Button
                        size="sm"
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
                      >
                        {busyKey === rowKey
                          ? t('settings.cliInstall.installing')
                          : getActionLabel(skill.status)}
                      </Button>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Row 3: Copyable terminal commands */}
            <div data-testid="cli-install-commands" className="bg-[var(--bg-elevated)]/30 px-4 py-3 space-y-2">
              <SectionLabel as="p">{t('settings.cliInstall.commandsTitle')}</SectionLabel>

              <div className="space-y-1.5">
                <div className="space-y-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-start gap-2 pt-0.5">
                      <span className="w-9 shrink-0 text-11 font-medium text-[var(--text-muted)]">
                        {t('settings.cliInstall.cmdCliLabel')}
                      </span>
                      <code
                        data-testid="cli-install-cmd-cli"
                        className={`font-mono-code select-text text-12 text-[var(--text-primary)] ${
                          failedCopyRows.cli ? 'break-all whitespace-pre-wrap' : 'truncate'
                        }`}
                      >
                        {status.commands.installCli}
                      </code>
                    </div>
                    <CopyButton
                      text={status.commands.installCli}
                      size="sm"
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
                      className="text-12 text-[var(--danger-fg)]"
                    >
                      {t('copyBtn.failedHint')}
                    </p>
                  )}
                </div>

                <div className="space-y-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-start gap-2 pt-0.5">
                      <span className="w-9 shrink-0 text-11 font-medium text-[var(--text-muted)]">
                        {t('settings.cliInstall.cmdSkillLabel')}
                      </span>
                      <code
                        data-testid="cli-install-cmd-skill"
                        className={`font-mono-code select-text text-12 text-[var(--text-primary)] ${
                          failedCopyRows.skill ? 'break-all whitespace-pre-wrap' : 'truncate'
                        }`}
                      >
                        {status.commands.installSkill}
                      </code>
                    </div>
                    <CopyButton
                      text={status.commands.installSkill}
                      size="sm"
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
                      className="text-12 text-[var(--danger-fg)]"
                    >
                      {t('copyBtn.failedHint')}
                    </p>
                  )}
                </div>

                {status.commands.addToPath && (
                  <div className="space-y-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-1 items-start gap-2 pt-0.5">
                        <span
                          data-testid="cli-install-cmd-path-label"
                          className="shrink-0 text-11 font-medium text-[var(--text-muted)]"
                        >
                          {status.platform === 'win32'
                            ? t('settings.cliInstall.cmdPathPowerShellLabel')
                            : t('settings.cliInstall.cmdPathLabel')}
                        </span>
                        <code
                          data-testid="cli-install-cmd-path"
                          className={`font-mono-code select-text text-12 text-[var(--text-primary)] ${
                            failedCopyRows.path ? 'break-all whitespace-pre-wrap' : 'truncate'
                          }`}
                        >
                          {status.commands.addToPath}
                        </code>
                      </div>
                      <CopyButton
                        text={status.commands.addToPath}
                        size="sm"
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
                        className="text-12 text-[var(--danger-fg)]"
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
      </Card>
    </div>
  );
}
