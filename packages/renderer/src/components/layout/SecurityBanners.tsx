import { useState } from 'react';
import { ShieldAlert, ShieldCheck, TriangleAlert } from 'lucide-react';
import type { RepoConfigTrustSummary } from '@24hours/shared';
import { useAppStore } from '../../store/appStore';

export function formatPausedRepoConfigFields(summary: RepoConfigTrustSummary): string[] {
  const fields: string[] = [];
  if (summary.hasVerifyCommands) {
    fields.push(
      summary.verifyCommandCount !== undefined
        ? `verifyCommands (${summary.verifyCommandCount})`
        : 'verifyCommands',
    );
  }
  if (summary.hasCustomPaneCommands) {
    fields.push(
      summary.customPaneCommandCount !== undefined
        ? `custom pane configs (command/args/env/systemPrompt/cwd: ${summary.customPaneCommandCount})`
        : 'custom pane configs (command/args/env/systemPrompt/cwd)',
    );
  }
  if (summary.hasPatrols) {
    fields.push(
      summary.patrolCount !== undefined ? `patrols (${summary.patrolCount})` : 'patrols',
    );
  }
  return fields;
}

export function InsecureNetworkBanner() {
  const health = useAppStore((s) => s.health);

  if (!health?.insecureNonLoopback) return null;

  const host = health.host || 'a non-loopback host';
  const warnings = (health.securityWarnings ?? []).filter(
    (w) => typeof w === 'string' && w.trim().length > 0,
  );

  return (
    <div
      data-testid="insecure-network-banner"
      role="alert"
      className="shrink-0 border-b border-[var(--border-subtle)] border-l-2 border-l-rose-500 bg-[var(--bg-surface)] px-3.5 py-2 text-xs text-[var(--text-primary)]"
    >
      <div className="flex items-start gap-2.5">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="font-semibold text-[var(--text-primary)]">
            HIGH SECURITY RISK: Daemon is exposed on{' '}
            <code className="font-mono-code rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1 py-0.5 text-[11px]">
              {host}
            </code>{' '}
            without{' '}
            <code className="font-mono-code text-[11px]">TWENTYFOUR_AUTH_TOKEN</code>.
          </div>
          <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
            Anyone who can reach this network address can invoke the daemon API/WebSocket and
            execute arbitrary shell commands inside your PTY panes. Restart the daemon with{' '}
            <code className="font-mono-code">TWENTYFOUR_AUTH_TOKEN</code> configured or bind to{' '}
            <code className="font-mono-code">127.0.0.1</code>.
          </p>
          {warnings.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-[var(--text-secondary)]">
              {warnings.map((warning, idx) => (
                <li key={idx}>{warning}</li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

export function UntrustedRepoConfigBanner() {
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const trustRepoConfig = useAppStore((s) => s.trustRepoConfig);
  const [trusting, setTrusting] = useState(false);

  const summary = activeWorkspace?.untrustedRepoConfigSummary;
  if (!activeWorkspace || activeWorkspace.repoConfigTrusted !== false || !summary) {
    return null;
  }

  const pausedFields = formatPausedRepoConfigFields(summary);

  const handleTrust = async () => {
    setTrusting(true);
    try {
      await trustRepoConfig(activeWorkspace.id, true);
    } finally {
      setTrusting(false);
    }
  };

  return (
    <div
      data-testid="untrusted-repo-config-banner"
      role="status"
      className="shrink-0 border-b border-[var(--border-subtle)] border-l-2 border-l-amber-500 bg-[var(--bg-surface)] px-3.5 py-2 text-xs text-[var(--text-primary)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
          <div className="min-w-0 space-y-0.5">
            <div className="font-semibold text-[var(--text-primary)]">
              Untrusted repository config paused:{' '}
              <code className="font-mono-code rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1 py-0.5 text-[11px]">
                {summary.sourcePath || '.24hours/workspace.json'}
              </code>
            </div>
            <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
              {pausedFields.length > 0 ? (
                <>
                  Paused untrusted fields:{' '}
                  <span className="font-medium text-[var(--text-primary)]">
                    {pausedFields.join(', ')}
                  </span>
                  , plus repo <code className="font-mono-code">autoStartPanes</code>.
                </>
              ) : (
                <>
                  Untrusted custom pane configs (
                  <code className="font-mono-code">command</code>/
                  <code className="font-mono-code">args</code>/
                  <code className="font-mono-code">env</code>/
                  <code className="font-mono-code">systemPrompt</code>/
                  <code className="font-mono-code">cwd</code>), verify commands, patrols, and{' '}
                  <code className="font-mono-code">autoStartPanes</code> are paused.
                </>
              )}{' '}
              All remain paused until trusted. Inspect the file before trusting third-party
              repository settings.
            </p>
          </div>
        </div>

        <button
          type="button"
          data-testid="trust-repo-config-button"
          disabled={trusting}
          onClick={() => void handleTrust()}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-amber-500/35 bg-amber-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-amber-500 disabled:opacity-50"
        >
          <ShieldCheck className="h-3.5 w-3.5" />
          <span>{trusting ? 'Applying...' : 'Trust & Apply Repo Config'}</span>
        </button>
      </div>
    </div>
  );
}
