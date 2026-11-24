import { WorkspaceCreatorForm } from './NewWorkspaceModal';

export function OnboardingEmptyState() {
  return (
    <div
      data-testid="onboarding-empty-state"
      className="h-full min-h-0 flex-1 overflow-y-auto px-6 py-6"
    >
      <div className="mx-auto my-auto flex min-h-full max-w-2xl flex-col justify-center">
        <div className="space-y-4">
          {/* Compact Hero */}
          <div className="flex flex-col items-center text-center">
            <img src="/favicon.svg" alt="" className="h-8 w-8 rounded-lg" />
            <h2 className="mt-2.5 text-[20px] font-semibold leading-tight tracking-[-0.025em] text-[var(--text-primary)]">
              Launch your first autonomous workspace
            </h2>
            <p className="mt-1 max-w-lg text-[13px] leading-relaxed text-[var(--text-secondary)]">
              Connect a local Git repository to spin up persistent Dev, Review, and Advisor panes.
            </p>
            <p className="mt-1.5 text-[11.5px] text-[var(--text-muted)]">
              Live PTY panes · Draft shield · 0-token patrols · SHA-bound local merge
            </p>
          </div>

          {/* Inline Creator */}
          <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 shadow-lg">
            <WorkspaceCreatorForm compact />
          </div>
        </div>
      </div>
    </div>
  );
}
