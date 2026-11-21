import { GitMerge, Radar, Shield, Terminal } from 'lucide-react';
import { WorkspaceCreatorForm } from './NewWorkspaceModal';

export function OnboardingEmptyState() {
  return (
    <div
      data-testid="onboarding-empty-state"
      className="flex h-full flex-1 items-start justify-center overflow-y-auto px-4 py-8 sm:items-center"
    >
      <div className="w-full max-w-3xl space-y-6">
        {/* Hero */}
        <div className="text-center">
          <div className="mx-auto mb-3 inline-flex items-center gap-2 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 status-pulse-working" />
            <span>Pane-Native 24/7 Engineering Squad</span>
          </div>
          <h2 className="text-2xl font-semibold tracking-tight text-[var(--text-primary)]">
            Launch your first autonomous workspace
          </h2>
          <p className="mx-auto mt-1.5 max-w-xl text-xs leading-relaxed text-[var(--text-secondary)]">
            Persistent interactive terminals for Dev, Review, and Advisor — bounded review rounds,
            human-typing protection, quiet-by-default patrols, and SHA-bound local merges.
          </p>
        </div>

        {/* Highlights */}
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          {[
            { icon: Terminal, title: 'Live PTY Panes', desc: 'Watch & steer anytime' },
            { icon: Shield, title: 'Draft Shield', desc: 'Never clobbers typing' },
            { icon: Radar, title: '0-Token Patrols', desc: 'Quiet until diff changes' },
            { icon: GitMerge, title: 'SHA Merge Gate', desc: 'Local merge, no auto-push' },
          ].map((item) => {
            const Icon = item.icon;
            return (
              <div
                key={item.title}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5"
              >
                <Icon className="h-4 w-4 text-emerald-500" />
                <div className="mt-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  {item.title}
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">{item.desc}</div>
              </div>
            );
          })}
        </div>

        {/* Inline Creator */}
        <div className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-5 shadow-lg">
          <WorkspaceCreatorForm compact />
        </div>
      </div>
    </div>
  );
}
