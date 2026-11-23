import { useState, useEffect, type FormEvent } from 'react';
import { Info, Plus, Radar, Sparkles, X } from 'lucide-react';
import {
  DEFAULT_PATROL_DEDUP_SECONDS,
  type PatrolConfig,
  type PatrolKind,
} from '@24hours/shared';
import { useAppStore } from '../../store/appStore';

interface PatrolModalProps {
  open: boolean;
  editingPatrol?: PatrolConfig | null;
  onClose: () => void;
}

const STARTER_PRESETS: Array<{
  id: string;
  label: string;
  name: string;
  kind: PatrolKind;
  intervalSeconds: number;
  command?: string;
  url?: string;
  createTaskOnTrigger: boolean;
  wakePaneOnTrigger: boolean;
  promptTemplate: string;
}> = [
  {
    id: 'git-status-watch',
    label: 'Git Working Tree Watch',
    name: 'Git Working Tree Watch',
    kind: 'git_status',
    intervalSeconds: 600,
    createTaskOnTrigger: false,
    wakePaneOnTrigger: true,
    promptTemplate:
      'Repository working tree changed:\n{{output}}\nCheck Dev & Review panes via `24h status` and stay quiet if everything is progressing cleanly.',
  },
  {
    id: 'script-probe',
    label: 'Cross-Platform Script Probe',
    name: 'Cross-Platform Script Probe',
    kind: 'command',
    intervalSeconds: 300,
    command:
      'node -e "const fs=require(\'fs\'); if(fs.existsSync(\'alerts.log\')) console.log(fs.readFileSync(\'alerts.log\',\'utf8\').trim())"',
    createTaskOnTrigger: true,
    wakePaneOnTrigger: true,
    promptTemplate:
      'Script probe detected new output:\n{{output}}\nInspect logs and determine if intervention is required.',
  },
  {
    id: 'http-endpoint',
    label: 'Service HTTP Endpoint Probe',
    name: 'Service HTTP Endpoint Probe',
    kind: 'http_poll',
    intervalSeconds: 180,
    url: 'http://127.0.0.1:3000/health',
    createTaskOnTrigger: false,
    wakePaneOnTrigger: true,
    promptTemplate:
      'Service HTTP endpoint response changed:\n{{output}}\nVerify whether the service state requires attention.',
  },
  {
    id: 'todo-check',
    label: 'Issue / Todo Check',
    name: 'Issue / Todo Check',
    kind: 'command',
    intervalSeconds: 600,
    command:
      'node -e "const fs=require(\'fs\'); const f=[\'TODO.md\',\'ISSUES.md\'].find(p=>fs.existsSync(p)); if(f) console.log(fs.readFileSync(f,\'utf8\').split(/\\r?\\n/).filter(l=>/^\\s*-\\s*\\[ \\]/.test(l)).slice(0,20).join(\'\\n\'))"',
    createTaskOnTrigger: true,
    wakePaneOnTrigger: true,
    promptTemplate:
      'Open checklist or TODO items changed:\n{{output}}\nTriage, deduplicate against existing board tasks, and prioritize if actionable.',
  },
];

export function PatrolModal({ open, editingPatrol, onClose }: PatrolModalProps) {
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const createPatrol = useAppStore((s) => s.createPatrol);
  const updatePatrol = useAppStore((s) => s.updatePatrol);

  const panes = activeWorkspace?.panes ?? [];
  const defaultTarget = panes.find((p) => p.role === 'advisor')?.id ?? panes[0]?.id ?? '';

  const [name, setName] = useState('');
  const [kind, setKind] = useState<PatrolKind>('command');
  const [intervalSeconds, setIntervalSeconds] = useState(300);
  const [dedupWindowSeconds, setDedupWindowSeconds] = useState<number>(
    DEFAULT_PATROL_DEDUP_SECONDS,
  );
  const [command, setCommand] = useState('');
  const [url, setUrl] = useState('');
  const [targetPaneId, setTargetPaneId] = useState(defaultTarget);
  const [createTaskOnTrigger, setCreateTaskOnTrigger] = useState(true);
  const [wakePaneOnTrigger, setWakePaneOnTrigger] = useState(true);
  const [promptTemplate, setPromptTemplate] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (editingPatrol) {
      setName(editingPatrol.name);
      setKind(editingPatrol.kind);
      setIntervalSeconds(editingPatrol.intervalSeconds);
      setDedupWindowSeconds(editingPatrol.dedupWindowSeconds);
      setCommand(editingPatrol.command ?? '');
      setUrl(editingPatrol.url ?? '');
      setTargetPaneId(editingPatrol.targetPaneId ?? '');
      setCreateTaskOnTrigger(editingPatrol.createTaskOnTrigger);
      setWakePaneOnTrigger(editingPatrol.wakePaneOnTrigger);
      setPromptTemplate(editingPatrol.promptTemplate ?? '');
      setEnabled(editingPatrol.enabled);
    } else {
      setName('');
      setKind('command');
      setIntervalSeconds(300);
      setDedupWindowSeconds(DEFAULT_PATROL_DEDUP_SECONDS);
      setCommand('');
      setUrl('');
      setTargetPaneId(defaultTarget);
      setCreateTaskOnTrigger(true);
      setWakePaneOnTrigger(true);
      setPromptTemplate('');
      setEnabled(true);
    }
  }, [open, editingPatrol, defaultTarget]);

  if (!open || !activeWorkspace) return null;

  const applyPreset = (presetId: string) => {
    const preset = STARTER_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setName(preset.name);
    setKind(preset.kind);
    setIntervalSeconds(preset.intervalSeconds);
    setCommand(preset.command ?? '');
    setUrl(preset.url ?? '');
    setCreateTaskOnTrigger(preset.createTaskOnTrigger);
    setWakePaneOnTrigger(preset.wakePaneOnTrigger);
    setPromptTemplate(preset.promptTemplate);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    if (kind === 'command' && !command.trim()) return;
    if (kind === 'http_poll' && !url.trim()) return;

    setSubmitting(true);
    try {
      const safeInterval = Math.max(5, Number(intervalSeconds) || 60);
      const safeCommand =
        kind === 'git_status' || kind === 'http_poll' ? null : command.trim() || null;
      const safeUrl =
        kind === 'http_poll' ? url.trim() || null : kind === 'issue_poll' ? undefined : null;

      if (editingPatrol) {
        await updatePatrol(editingPatrol.id, {
          name: name.trim(),
          enabled,
          intervalSeconds: safeInterval,
          dedupWindowSeconds: Math.max(0, Number(dedupWindowSeconds) || 0),
          command: safeCommand,
          url: safeUrl,
          targetPaneId: targetPaneId || null,
          createTaskOnTrigger,
          wakePaneOnTrigger,
          promptTemplate: promptTemplate.trim() || null,
        });
      } else {
        await createPatrol({
          name: name.trim(),
          enabled,
          kind,
          intervalSeconds: safeInterval,
          dedupWindowSeconds: Math.max(0, Number(dedupWindowSeconds) || 0),
          command: safeCommand ?? undefined,
          url: safeUrl ?? undefined,
          targetPaneId: targetPaneId || undefined,
          createTaskOnTrigger,
          wakePaneOnTrigger,
          promptTemplate: promptTemplate.trim() || undefined,
        });
      }
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      data-testid="patrol-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Radar className="h-4 w-4 text-emerald-500" />
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              {editingPatrol ? 'Edit Patrol' : 'New 24h Patrol'}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-5">
          {!editingPatrol && (
            <div>
              <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                <Sparkles className="h-3 w-3 text-cyan-500" />
                <span>Starter Presets</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {STARTER_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    data-testid={`patrol-preset-${preset.id}`}
                    onClick={() => applyPreset(preset.id)}
                    className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:border-emerald-500/50"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                Patrol Name
              </label>
              <input
                type="text"
                required
                data-testid="patrol-name-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Prod Health Probe"
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-3 py-1.5 text-xs text-[var(--text-primary)] focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                Trigger Kind
              </label>
              <select
                data-testid="patrol-kind-select"
                disabled={Boolean(editingPatrol)}
                value={kind}
                onChange={(e) => setKind(e.target.value as PatrolKind)}
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] disabled:opacity-60"
              >
                <option value="command">Command Probe (command)</option>
                <option value="http_poll">HTTP Endpoint Poll (http_poll)</option>
                <option value="git_status">Advisor Git Watchdog (git_status)</option>
                <option value="issue_poll">Issue Poller (issue_poll)</option>
              </select>
            </div>
          </div>

          {kind === 'http_poll' ? (
            <div className="space-y-1.5">
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                Endpoint URL
              </label>
              <input
                type="url"
                required
                data-testid="patrol-url-input"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="http://127.0.0.1:3000/health"
                className="font-mono-code w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-3 py-1.5 text-xs text-[var(--text-primary)]"
              />
              <p className="text-[11px] leading-snug text-[var(--text-muted)]">
                Use a stable endpoint body (avoid endpoints returning changing timestamps or uptime
                counters, which trigger on every interval).
              </p>
            </div>
          ) : kind === 'git_status' ? (
            <div
              data-testid="patrol-git-status-note"
              className="flex items-start gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 px-3 py-2 text-[11px] text-[var(--text-secondary)]"
            >
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
              <span>
                Built-in Git probe: runs{' '}
                <code className="font-mono-code text-[var(--text-primary)]">
                  git status --porcelain
                </code>{' '}
                in the workspace repository automatically. Custom shell commands are not executed
                for this trigger kind.
              </span>
            </div>
          ) : (
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                Shell Command {kind === 'command' ? '(required)' : '(optional override)'}
              </label>
              <input
                type="text"
                required={kind === 'command'}
                data-testid="patrol-command-input"
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                placeholder="e.g. node -e &quot;...&quot;"
                className="font-mono-code w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-3 py-1.5 text-xs text-[var(--text-primary)]"
              />
            </div>
          )}

          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                Interval (sec)
              </label>
              <input
                type="number"
                min={5}
                data-testid="patrol-interval-input"
                value={intervalSeconds}
                onChange={(e) => setIntervalSeconds(Number(e.target.value))}
                className="font-mono-code w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                Dedup Window (sec)
              </label>
              <input
                type="number"
                min={0}
                value={dedupWindowSeconds}
                onChange={(e) => setDedupWindowSeconds(Number(e.target.value))}
                className="font-mono-code w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                Target Pane
              </label>
              <select
                value={targetPaneId}
                onChange={(e) => setTargetPaneId(e.target.value)}
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
              >
                <option value="">None</option>
                {panes.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.role})
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex flex-wrap gap-4 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 text-xs text-[var(--text-primary)]">
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                className="h-3.5 w-3.5 accent-emerald-500"
              />
              <span>Enabled</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={wakePaneOnTrigger}
                onChange={(e) => setWakePaneOnTrigger(e.target.checked)}
                className="h-3.5 w-3.5 accent-emerald-500"
              />
              <span>Wake target pane on change</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={createTaskOnTrigger}
                onChange={(e) => setCreateTaskOnTrigger(e.target.checked)}
                className="h-3.5 w-3.5 accent-emerald-500"
              />
              <span>Create Inbox task on change</span>
            </label>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              Natural-Language Wake Prompt (optional)
            </label>
            <textarea
              rows={3}
              value={promptTemplate}
              onChange={(e) => setPromptTemplate(e.target.value)}
              placeholder="Concise 1-2 line prompt sent only when output hash changes..."
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-xs text-[var(--text-primary)]"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              data-testid="patrol-submit-button"
              disabled={submitting}
              className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>
                {submitting
                  ? 'Saving...'
                  : editingPatrol
                    ? 'Save Patrol'
                    : 'Create Patrol'}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
