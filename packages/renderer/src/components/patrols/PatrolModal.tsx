import { useState, useEffect, type ComponentType, type FormEvent } from 'react';
import {
  GitBranch,
  Globe,
  Info,
  ListChecks,
  Plus,
  Radar,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import {
  DEFAULT_PATROL_DEDUP_SECONDS,
  type PatrolConfig,
  type PatrolKind,
} from '@24hours/shared';
import { useAppStore } from '../../store/appStore';
import { formatInterval } from '../../utils/format';
import { Switch } from '../common/Switch';

interface PatrolModalProps {
  open: boolean;
  editingPatrol?: PatrolConfig | null;
  onClose: () => void;
}

const PATROL_KIND_OPTIONS: Array<{ value: PatrolKind; label: string }> = [
  { value: 'command', label: 'Shell Command' },
  { value: 'http_poll', label: 'HTTP Endpoint' },
  { value: 'git_status', label: 'Git Working Tree' },
  { value: 'issue_poll', label: 'Issue / Alert Poller' },
];

const PATROL_KIND_SHORT_LABEL: Record<PatrolKind, string> = {
  command: 'Shell Command',
  http_poll: 'HTTP Endpoint',
  git_status: 'Git Working Tree',
  issue_poll: 'Issue / Alert Poller',
};

const CADENCE_PRESETS: Array<{ label: string; seconds: number }> = [
  { label: '1m', seconds: 60 },
  { label: '5m', seconds: 300 },
  { label: '10m', seconds: 600 },
  { label: '30m', seconds: 1800 },
  { label: '1h', seconds: 3600 },
];

interface StarterPreset {
  id: string;
  label: string;
  name: string;
  kind: PatrolKind;
  intervalSeconds: number;
  icon: ComponentType<{ className?: string }>;
  command?: string;
  url?: string;
  createTaskOnTrigger: boolean;
  wakePaneOnTrigger: boolean;
  promptTemplate: string;
}

const STARTER_PRESETS: StarterPreset[] = [
  {
    id: 'git-status-watch',
    label: 'Git Working Tree Watch',
    name: 'Git Working Tree Watch',
    kind: 'git_status',
    intervalSeconds: 600,
    icon: GitBranch,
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
    icon: Terminal,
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
    icon: Globe,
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
    icon: ListChecks,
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

  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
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
    setSelectedPresetId(null);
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

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, onClose]);

  if (!open || !activeWorkspace) return null;

  const applyPreset = (presetId: string) => {
    const preset = STARTER_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setSelectedPresetId(preset.id);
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

  const intervalDisplay =
    Number.isFinite(intervalSeconds) && intervalSeconds > 0
      ? formatInterval(Math.max(1, Math.round(intervalSeconds)))
      : '—';
  const dedupDisplay =
    Number.isFinite(dedupWindowSeconds) && dedupWindowSeconds > 0
      ? formatInterval(Math.round(dedupWindowSeconds))
      : 'off';

  return (
    <div
      data-testid="patrol-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="patrol-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Radar className="h-4 w-4 text-[var(--accent-fg)]" />
            <h3
              id="patrol-modal-title"
              className="text-sm font-semibold tracking-[-0.015em] text-[var(--text-primary)]"
            >
              {editingPatrol ? 'Edit Patrol' : 'New 24h Patrol'}
            </h3>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close patrol modal"
            className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-5">
          {/* 2x2 Selectable Starter Preset Mini-Cards */}
          {!editingPatrol && (
            <div>
              <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                <Sparkles className="h-3 w-3 text-[var(--accent-fg)]" />
                <span>Starter Presets</span>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {STARTER_PRESETS.map((preset) => {
                  const Icon = preset.icon;
                  const isSelected = selectedPresetId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      data-testid={`patrol-preset-${preset.id}`}
                      aria-pressed={isSelected}
                      onClick={() => applyPreset(preset.id)}
                      className={`group flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 ${
                        isSelected
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-app)] hover:border-[var(--border-default)] hover:bg-[var(--bg-elevated)]'
                      }`}
                    >
                      <span
                        className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border transition ${
                          isSelected
                            ? 'border-[var(--accent-border)] bg-[var(--bg-surface)] text-[var(--accent-fg)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium text-[var(--text-primary)]">
                          {preset.label}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                          <span className="truncate">{PATROL_KIND_SHORT_LABEL[preset.kind]}</span>
                          <span aria-hidden="true" className="text-[var(--text-faint)]">
                            ·
                          </span>
                          <span className="font-mono-code tabular-nums shrink-0">
                            Every {formatInterval(preset.intervalSeconds)}
                          </span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Name & Kind */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="patrol-name-input"
                className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
              >
                Patrol Name
              </label>
              <input
                id="patrol-name-input"
                type="text"
                required
                data-testid="patrol-name-input"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setSelectedPresetId(null);
                }}
                placeholder="e.g. Prod Health Probe"
                className="w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-3 py-1.5 text-xs text-[var(--text-primary)] transition placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
              />
            </div>

            <div>
              <label
                htmlFor="patrol-kind-select"
                className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
              >
                Trigger Kind
              </label>
              <select
                id="patrol-kind-select"
                data-testid="patrol-kind-select"
                disabled={Boolean(editingPatrol)}
                value={kind}
                onChange={(e) => {
                  setKind(e.target.value as PatrolKind);
                  setSelectedPresetId(null);
                }}
                className="w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] transition focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {PATROL_KIND_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Kind-specific target input (hidden command field on git_status) */}
          {kind === 'http_poll' ? (
            <div className="space-y-1.5">
              <label
                htmlFor="patrol-url-input"
                className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
              >
                Endpoint URL
              </label>
              <input
                id="patrol-url-input"
                type="url"
                required
                data-testid="patrol-url-input"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="http://127.0.0.1:3000/health"
                className="font-mono-code w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-3 py-1.5 text-xs text-[var(--text-primary)] transition placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
              />
              <p className="text-[11px] leading-snug text-[var(--text-muted)]">
                Use a stable endpoint body (avoid endpoints returning changing timestamps or uptime
                counters, which trigger on every interval).
              </p>
            </div>
          ) : kind === 'git_status' ? (
            <div
              data-testid="patrol-git-status-note"
              className="flex items-start gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-2.5 text-[11px] leading-relaxed text-[var(--text-secondary)]"
            >
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent-fg)]" />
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
              <label
                htmlFor="patrol-command-input"
                className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
              >
                Shell Command {kind === 'command' ? '(required)' : '(optional override)'}
              </label>
              <input
                id="patrol-command-input"
                type="text"
                required={kind === 'command'}
                data-testid="patrol-command-input"
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                placeholder='e.g. node -e "..."'
                className="font-mono-code w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-3 py-1.5 text-xs text-[var(--text-primary)] transition placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
              />
            </div>
          )}

          {/* Cadence Quick Presets + Numeric Interval, Dedup, and Target Pane */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-[var(--text-secondary)]">
                Check Cadence
              </span>
              <div
                role="group"
                aria-label="Quick cadence presets"
                className="flex flex-wrap items-center gap-1"
              >
                {CADENCE_PRESETS.map((preset) => {
                  const active = intervalSeconds === preset.seconds;
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      data-testid={`patrol-cadence-${preset.label}`}
                      aria-pressed={active}
                      onClick={() => setIntervalSeconds(preset.seconds)}
                      className={`font-mono-code tabular-nums cursor-pointer rounded-md border px-2 py-0.5 text-[11px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 ${
                        active
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-fg)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)] hover:border-[var(--border-default)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <div className="mb-1 flex items-baseline justify-between gap-1">
                  <label
                    htmlFor="patrol-interval-input"
                    className="text-xs font-medium text-[var(--text-secondary)]"
                  >
                    Interval (sec)
                  </label>
                  <span className="font-mono-code tabular-nums text-[10.5px] text-[var(--text-muted)]">
                    {intervalDisplay}
                  </span>
                </div>
                <input
                  id="patrol-interval-input"
                  type="number"
                  min={5}
                  data-testid="patrol-interval-input"
                  value={intervalSeconds}
                  onChange={(e) => setIntervalSeconds(Number(e.target.value))}
                  className="font-mono-code tabular-nums w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] transition focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
                />
              </div>

              <div>
                <div className="mb-1 flex items-baseline justify-between gap-1">
                  <label
                    htmlFor="patrol-dedup-input"
                    className="text-xs font-medium text-[var(--text-secondary)]"
                  >
                    Dedup Window (sec)
                  </label>
                  <span className="font-mono-code tabular-nums text-[10.5px] text-[var(--text-muted)]">
                    {dedupDisplay}
                  </span>
                </div>
                <input
                  id="patrol-dedup-input"
                  type="number"
                  min={0}
                  value={dedupWindowSeconds}
                  onChange={(e) => setDedupWindowSeconds(Number(e.target.value))}
                  className="font-mono-code tabular-nums w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] transition focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
                />
              </div>

              <div>
                <label
                  htmlFor="patrol-target-pane-select"
                  className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
                >
                  Target Pane
                </label>
                <select
                  id="patrol-target-pane-select"
                  value={targetPaneId}
                  onChange={(e) => setTargetPaneId(e.target.value)}
                  className="w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-2 py-1.5 text-xs text-[var(--text-primary)] transition focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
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
          </div>

          {/* Switch Toggles: Enabled, Wake Target Pane, Create Task on Trigger */}
          <div className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3">
            <div className="flex items-center justify-between gap-3 py-2.5">
              <label
                htmlFor="patrol-enabled-switch"
                className="min-w-0 flex-1 cursor-pointer select-none"
              >
                <div className="text-xs font-medium text-[var(--text-primary)]">Enabled</div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  Run automatically on the configured schedule
                </div>
              </label>
              <Switch
                id="patrol-enabled-switch"
                size="sm"
                checked={enabled}
                onChange={setEnabled}
                aria-label="Enabled"
              />
            </div>

            <div className="flex items-center justify-between gap-3 py-2.5">
              <label
                htmlFor="patrol-wake-switch"
                className="min-w-0 flex-1 cursor-pointer select-none"
              >
                <div className="text-xs font-medium text-[var(--text-primary)]">
                  Wake Target Pane
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  Deliver wake prompt to the target pane only when output hash changes
                </div>
              </label>
              <Switch
                id="patrol-wake-switch"
                size="sm"
                checked={wakePaneOnTrigger}
                onChange={setWakePaneOnTrigger}
                aria-label="Wake Target Pane"
              />
            </div>

            <div className="flex items-center justify-between gap-3 py-2.5">
              <label
                htmlFor="patrol-create-task-switch"
                className="min-w-0 flex-1 cursor-pointer select-none"
              >
                <div className="text-xs font-medium text-[var(--text-primary)]">
                  Create Task on Trigger
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  Open a deduplicated Inbox task when new output is detected
                </div>
              </label>
              <Switch
                id="patrol-create-task-switch"
                size="sm"
                checked={createTaskOnTrigger}
                onChange={setCreateTaskOnTrigger}
                aria-label="Create Task on Trigger"
              />
            </div>
          </div>

          {/* Wake Prompt */}
          <div>
            <label
              htmlFor="patrol-prompt-textarea"
              className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
            >
              Natural-Language Wake Prompt (optional)
            </label>
            <textarea
              id="patrol-prompt-textarea"
              rows={3}
              value={promptTemplate}
              onChange={(e) => setPromptTemplate(e.target.value)}
              placeholder="Concise 1-2 line prompt sent only when output hash changes..."
              className="w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-3 py-2 text-xs text-[var(--text-primary)] transition placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
            />
          </div>

          {/* Footer Actions */}
          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              data-testid="patrol-submit-button"
              disabled={submitting}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-[var(--accent)] px-4 py-1.5 text-xs font-medium text-white transition hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>
                {submitting ? 'Saving…' : editingPatrol ? 'Save Patrol' : 'Create Patrol'}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
