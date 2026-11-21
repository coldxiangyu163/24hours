import { Settings } from 'lucide-react';
import { useAppStore } from '../../store/appStore';
import { AdaptersSection } from './AdaptersSection';
import { SquadSection } from './SquadSection';
import { GuardrailsSection } from './GuardrailsSection';
import { DaemonConnectionSection } from './DaemonConnectionSection';

export function SettingsView() {
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);

  return (
    <div data-testid="settings-view" className="flex min-h-0 flex-1 flex-col overflow-y-auto p-5">
      <div className="mx-auto w-full max-w-6xl space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-[var(--text-primary)]">
              <Settings className="h-4 w-4 text-emerald-500" />
              <span>Runtimes & Workspace Settings</span>
            </h2>
            <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
              Manage local CLI adapters, squad roles, safety guardrails, and remote daemon access.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <a
              href="#settings-adapters"
              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              Local CLIs
            </a>
            {activeWorkspace && (
              <>
                <a
                  href="#settings-squad"
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  Squad & Roles
                </a>
                <a
                  href="#settings-guardrails"
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  Guardrails
                </a>
              </>
            )}
            <a
              href="#settings-daemon"
              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              Remote Access
            </a>
          </div>
        </div>

        <AdaptersSection />
        {activeWorkspace && <SquadSection />}
        {activeWorkspace && <GuardrailsSection />}
        <DaemonConnectionSection />
      </div>
    </div>
  );
}
