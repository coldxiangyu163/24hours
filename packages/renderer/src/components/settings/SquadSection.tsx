import { useState, type FormEvent } from 'react';
import { ChevronRight, Pencil, Plus, Save, Trash2, X } from 'lucide-react';
import {
  PANE_PERMISSION_SCOPES,
  PANE_ROLES,
  type PaneConfig,
  type PanePermissionScope,
  type PaneRole,
} from '@24hours/shared';
import { useAppStore } from '../../store/appStore';
import {
  formatEnvRecord,
  formatShellArgs,
  parseEnvText,
  parseShellArgs,
} from '../../utils/args';
import { PANE_STATUS_META, ROLE_META, type DetectedAdapter } from '../../utils/format';
import { Switch } from '../common/Switch';
import { formatCompactAdapterVersion } from '../common/formatVersion';
import { ConfirmDialog } from '../layout/ConfirmDialog';

interface PaneFormState {
  name: string;
  role: PaneRole;
  adapterId: string;
  command: string;
  argsText: string;
  model: string;
  cwd: string;
  tab: string;
  envText: string;
  permissionScope: PanePermissionScope;
  autoRestart: boolean;
  persistent: boolean;
  systemPrompt: string;
}

const EMPTY_FORM: PaneFormState = {
  name: '',
  role: 'custom',
  adapterId: 'shell',
  command: '',
  argsText: '',
  model: '',
  cwd: '',
  tab: '',
  envText: '',
  permissionScope: 'workspace-write',
  autoRestart: true,
  persistent: true,
  systemPrompt: '',
};

const INPUT_CLASS =
  'w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition focus:border-[var(--accent)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/20 disabled:opacity-60';

function formatAdapterSelectLabel(adapter: DetectedAdapter): string {
  const glyph = adapter.detected ? '● ' : '○ ';
  const ver = formatCompactAdapterVersion(adapter.name, adapter.version);
  if (ver) {
    return `${glyph}${adapter.name} · ${ver}`;
  }
  return `${glyph}${adapter.name} (${adapter.id})`;
}

interface PaneInlineEditorProps {
  mode: 'new' | 'edit';
  form: PaneFormState;
  setForm: (next: PaneFormState) => void;
  adapters: DetectedAdapter[];
  advancedOpen: boolean;
  setAdvancedOpen: (open: boolean) => void;
  formError: string | null;
  saving: boolean;
  onSubmit: (e: FormEvent) => void;
  onCancel: () => void;
}

function PaneInlineEditor({
  mode,
  form,
  setForm,
  adapters,
  advancedOpen,
  setAdvancedOpen,
  formError,
  saving,
  onSubmit,
  onCancel,
}: PaneInlineEditorProps) {
  const advancedConfiguredCount = [
    form.command.trim(),
    form.argsText.trim(),
    form.cwd.trim(),
    form.envText.trim(),
    form.systemPrompt.trim(),
  ].filter(Boolean).length;

  return (
    <form
      data-testid="pane-editor-form"
      onSubmit={onSubmit}
      className="space-y-4 border-l-2 border-l-[var(--accent)] bg-[var(--bg-elevated)]/45 px-4 py-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-semibold text-[var(--text-primary)]">
          {mode === 'new' ? 'New Squad Pane' : `Edit Pane · ${form.name || 'Untitled'}`}
        </h4>
        <button
          type="button"
          onClick={onCancel}
          aria-label="Close pane editor"
          className="rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {formError && (
        <div
          data-testid="pane-form-error"
          className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-300"
        >
          {formError}
        </div>
      )}

      {/* Basics */}
      <div className="space-y-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              Pane Name
            </label>
            <input
              type="text"
              required
              data-testid="pane-form-name"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="e.g. Reviewer"
              className={INPUT_CLASS}
            />
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              Role
            </label>
            <select
              disabled={mode !== 'new'}
              value={form.role}
              onChange={(e) => setForm({ ...form, role: e.target.value as PaneRole })}
              className={INPUT_CLASS}
            >
              {PANE_ROLES.map((r) => (
                <option key={r} value={r}>
                  {ROLE_META[r].label} ({ROLE_META[r].shortLabel})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              CLI Adapter
            </label>
            <select
              data-testid="pane-form-adapter"
              value={form.adapterId}
              onChange={(e) => setForm({ ...form, adapterId: e.target.value })}
              className={INPUT_CLASS}
            >
              {adapters.map((a) => (
                <option key={a.id} value={a.id}>
                  {formatAdapterSelectLabel(a)}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              Model Override
            </label>
            <input
              type="text"
              value={form.model}
              onChange={(e) => setForm({ ...form, model: e.target.value })}
              placeholder="Adapter default"
              className={`font-mono-code ${INPUT_CLASS}`}
            />
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              Permission Scope
            </label>
            <select
              value={form.permissionScope}
              onChange={(e) =>
                setForm({ ...form, permissionScope: e.target.value as PanePermissionScope })
              }
              className={INPUT_CLASS}
            >
              {PANE_PERMISSION_SCOPES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              Tab Group
            </label>
            <input
              type="text"
              maxLength={64}
              data-testid="pane-form-tab"
              value={form.tab}
              onChange={(e) => setForm({ ...form, tab: e.target.value })}
              placeholder="Default (leave blank to clear)"
              className={INPUT_CLASS}
            />
          </div>
        </div>

        {/* Unified Switch toggles */}
        <div className="grid grid-cols-1 gap-2.5 pt-1 sm:grid-cols-2">
          <div className="flex items-center justify-between gap-3 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
            <div className="min-w-0">
              <div className="text-xs font-medium text-[var(--text-primary)]">Auto-restart</div>
              <div className="text-[11px] text-[var(--text-muted)]">
                Respawn PTY after unexpected exit
              </div>
            </div>
            <Switch
              size="sm"
              checked={form.autoRestart}
              onChange={(checked) => setForm({ ...form, autoRestart: checked })}
              aria-label="Auto-restart on unexpected exit"
            />
          </div>

          <div className="flex items-center justify-between gap-3 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
            <div className="min-w-0">
              <div className="text-xs font-medium text-[var(--text-primary)]">
                Persistent session
              </div>
              <div className="text-[11px] text-[var(--text-muted)]">
                Keep CLI state warm across tasks
              </div>
            </div>
            <Switch
              size="sm"
              checked={form.persistent}
              onChange={(checked) => setForm({ ...form, persistent: checked })}
              aria-label="Persistent session"
            />
          </div>
        </div>
      </div>

      {/* Collapsible Advanced Section */}
      <div className="border-t border-[var(--border-subtle)] pt-3">
        <button
          type="button"
          data-testid="pane-form-advanced-toggle"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen(!advancedOpen)}
          className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
        >
          <ChevronRight
            className={`h-3.5 w-3.5 text-[var(--text-muted)] transition-transform duration-150 ${
              advancedOpen ? 'rotate-90' : ''
            }`}
          />
          <span>Advanced</span>
          <span className="text-[11px] font-normal text-[var(--text-muted)]">
            (Command, Args, CWD, Env, Prompt)
          </span>
          {advancedConfiguredCount > 0 && (
            <span className="font-mono-code tabular-nums rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
              {advancedConfiguredCount} set
            </span>
          )}
        </button>

        {advancedOpen && (
          <div className="mt-3 space-y-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                  Custom Command Override
                </label>
                <input
                  type="text"
                  value={form.command}
                  onChange={(e) => setForm({ ...form, command: e.target.value })}
                  placeholder="Adapter default"
                  className={`font-mono-code ${INPUT_CLASS}`}
                />
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                  Extra Args (shell-quoted)
                </label>
                <input
                  type="text"
                  data-testid="pane-form-args"
                  value={form.argsText}
                  onChange={(e) => setForm({ ...form, argsText: e.target.value })}
                  placeholder='e.g. --sandbox --prompt "focus on tests"'
                  className={`font-mono-code ${INPUT_CLASS}`}
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Working Directory Override (cwd)
              </label>
              <input
                type="text"
                data-testid="pane-form-cwd"
                value={form.cwd}
                onChange={(e) => setForm({ ...form, cwd: e.target.value })}
                placeholder="Defaults to workspace repo or isolated task worktree"
                className={`font-mono-code ${INPUT_CLASS}`}
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Pane Environment Variables (KEY=VALUE, one per line)
              </label>
              <textarea
                rows={3}
                data-testid="pane-form-env"
                value={form.envText}
                onChange={(e) => setForm({ ...form, envText: e.target.value })}
                placeholder={'NODE_ENV=development\nDEBUG=app:*'}
                className={`font-mono-code leading-relaxed ${INPUT_CLASS}`}
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Natural-Language Role Prompt
              </label>
              <textarea
                rows={3}
                data-testid="pane-form-prompt"
                value={form.systemPrompt}
                onChange={(e) => setForm({ ...form, systemPrompt: e.target.value })}
                placeholder="Concise natural-language role instructions..."
                className={`leading-relaxed ${INPUT_CLASS}`}
              />
            </div>
          </div>
        )}
      </div>

      {/* Actions */}
      <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-3">
        <button
          type="button"
          onClick={onCancel}
          className="cursor-pointer rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          Cancel
        </button>
        <button
          type="submit"
          data-testid="pane-form-submit"
          disabled={saving}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Save className="h-3.5 w-3.5" />
          <span>{saving ? 'Saving...' : mode === 'new' ? 'Create Pane' : 'Save Pane'}</span>
        </button>
      </div>
    </form>
  );
}

export function SquadSection() {
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const runtimePanes = useAppStore((s) => s.panes);
  const adapters = useAppStore((s) => s.adapters);
  const createPane = useAppStore((s) => s.createPane);
  const updatePane = useAppStore((s) => s.updatePane);
  const deletePane = useAppStore((s) => s.deletePane);

  const [editingPaneId, setEditingPaneId] = useState<string | 'new' | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [form, setForm] = useState<PaneFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [pendingDeletePane, setPendingDeletePane] = useState<PaneConfig | null>(null);
  const [deletingPane, setDeletingPane] = useState(false);

  if (!activeWorkspace) return null;

  const orderedPanes = activeWorkspace.panes.slice().sort((a, b) => a.order - b.order);

  const openNew = () => {
    setFormError(null);
    setAdvancedOpen(false);
    setEditingPaneId((prev) => (prev === 'new' ? null : 'new'));
    setForm({
      ...EMPTY_FORM,
      adapterId: adapters.find((a) => a.detected)?.id ?? 'shell',
    });
  };

  const openEdit = (pane: PaneConfig) => {
    setFormError(null);
    setAdvancedOpen(false);
    setEditingPaneId(pane.id);
    setForm({
      name: pane.name,
      role: pane.role,
      adapterId: pane.adapterId,
      command: pane.command ?? '',
      argsText: formatShellArgs(pane.args ?? []),
      model: pane.model ?? '',
      cwd: pane.cwd ?? '',
      tab: pane.tab ?? '',
      envText: formatEnvRecord(pane.env),
      permissionScope: pane.permissionScope,
      autoRestart: pane.autoRestart,
      persistent: pane.persistent,
      systemPrompt: pane.systemPrompt ?? '',
    });
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!form.name.trim()) return;

    const { env: parsedEnv, errors: envErrors } = parseEnvText(form.envText);
    if (envErrors.length > 0) {
      setFormError(envErrors[0]);
      setAdvancedOpen(true);
      return;
    }

    const parsedArgs = parseShellArgs(form.argsText);
    const trimmedTab = form.tab.trim();
    const trimmedCwd = form.cwd.trim();
    const hasEnv = Object.keys(parsedEnv).length > 0;

    setSaving(true);
    try {
      if (editingPaneId === 'new') {
        await createPane({
          name: form.name.trim(),
          role: form.role,
          adapterId: form.adapterId,
          command: form.command.trim() || undefined,
          args: parsedArgs.length > 0 ? parsedArgs : undefined,
          model: form.model.trim() || undefined,
          cwd: trimmedCwd || undefined,
          tab: trimmedTab || undefined,
          env: hasEnv ? parsedEnv : undefined,
          permissionScope: form.permissionScope,
          autoRestart: form.autoRestart,
          persistent: form.persistent,
          systemPrompt: form.systemPrompt.trim() || undefined,
          order: orderedPanes.length,
          startImmediately: true,
        });
      } else if (editingPaneId) {
        await updatePane(editingPaneId, {
          name: form.name.trim(),
          adapterId: form.adapterId,
          command: form.command.trim() || null,
          args: parsedArgs.length > 0 ? parsedArgs : null,
          model: form.model.trim() || null,
          cwd: trimmedCwd || null,
          tab: trimmedTab || null,
          env: hasEnv ? parsedEnv : null,
          permissionScope: form.permissionScope,
          autoRestart: form.autoRestart,
          persistent: form.persistent,
          systemPrompt: form.systemPrompt.trim() || null,
        });
      }
      setEditingPaneId(null);
      setAdvancedOpen(false);
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDeletePane = async () => {
    if (!pendingDeletePane) return;
    setDeletingPane(true);
    try {
      if (editingPaneId === pendingDeletePane.id) {
        setEditingPaneId(null);
      }
      await deletePane(pendingDeletePane.id);
      setPendingDeletePane(null);
    } finally {
      setDeletingPane(false);
    }
  };

  return (
    <section
      id="settings-squad"
      data-testid="squad-section"
      className="scroll-mt-14 space-y-4 lg:scroll-mt-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 sm:flex-nowrap">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
              Squad &amp; Roles
            </h3>
            <span className="font-mono-code tabular-nums rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
              {orderedPanes.length} {orderedPanes.length === 1 ? 'pane' : 'panes'}
            </span>
          </div>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            Configure heterogeneous CLI/model roles, optional tab groups, working directories, and
            pane-scoped environment variables for{' '}
            <span className="font-medium text-[var(--text-primary)]">{activeWorkspace.name}</span>.
          </p>
        </div>

        <button
          type="button"
          data-testid="add-pane-button"
          onClick={openNew}
          className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md bg-emerald-600 px-3 text-xs font-semibold text-white transition hover:bg-emerald-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>Add Pane</span>
        </button>
      </div>

      {/* Column-aligned pane table + inline creation/edit accordion */}
      <div className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-subtle)]">
        {/* Inline creation drawer at top when clicking + Add Pane */}
        {editingPaneId === 'new' && (
          <PaneInlineEditor
            mode="new"
            form={form}
            setForm={setForm}
            adapters={adapters}
            advancedOpen={advancedOpen}
            setAdvancedOpen={setAdvancedOpen}
            formError={formError}
            saving={saving}
            onSubmit={handleSave}
            onCancel={() => {
              setEditingPaneId(null);
              setAdvancedOpen(false);
            }}
          />
        )}

        {/* Table Header */}
        <div className="hidden bg-[var(--bg-elevated)]/50 px-3.5 py-2 text-[10px] font-medium uppercase tracking-wider text-[var(--text-muted)] md:grid md:grid-cols-[minmax(0,2.3fr)_minmax(130px,1.25fr)_minmax(140px,1.4fr)_minmax(86px,0.75fr)_64px] md:gap-3">
          <span>Pane &amp; Role</span>
          <span>Runtime &amp; Model</span>
          <span>Scope &amp; Group</span>
          <span>Status</span>
          <span className="sr-only">Actions</span>
        </div>

        {orderedPanes.map((pane) => {
          const roleMeta = ROLE_META[pane.role] ?? ROLE_META.custom;
          const rt = runtimePanes.find((p) => p.paneId === pane.id);
          const status = rt?.status ?? 'exited';
          const statusMeta = PANE_STATUS_META[status] ?? PANE_STATUS_META.exited;
          const shortStatusLabel = status === 'waiting_input' ? 'Waiting' : statusMeta.label;
          const isEditing = editingPaneId === pane.id;
          const envCount = pane.env ? Object.keys(pane.env).length : 0;

          const runtimeLabel = `${pane.adapterId}${pane.model ? ` · ${pane.model}` : ''}`;
          const scopeParts: string[] = [pane.permissionScope];
          if (pane.tab) scopeParts.push(`Tab: ${pane.tab}`);
          if (envCount > 0) scopeParts.push(`${envCount} env`);
          const scopeSummary = scopeParts.join(' · ');

          return (
            <div key={pane.id} data-testid={`squad-pane-${pane.id}`}>
              <div
                className={`group grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 px-3.5 py-2.5 transition md:grid-cols-[minmax(0,2.3fr)_minmax(130px,1.25fr)_minmax(140px,1.4fr)_minmax(86px,0.75fr)_64px] md:items-center md:gap-3 ${
                  isEditing
                    ? 'bg-[var(--bg-elevated)]/60'
                    : 'hover:bg-[var(--bg-elevated)]/40'
                }`}
              >
                {/* Col 1: Fixed-width monochrome role chip + Pane Name + 1-line truncated prompt */}
                <div className="col-span-2 flex min-w-0 items-start gap-2.5 md:col-span-1 md:items-center">
                  <span
                    className={`font-mono-code inline-flex w-10 shrink-0 items-center justify-center rounded border py-0.5 text-[10px] font-medium uppercase tracking-wider ${roleMeta.badgeClass}`}
                    title={roleMeta.label}
                  >
                    {roleMeta.shortLabel}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-semibold text-[var(--text-primary)]">
                      {pane.name}
                    </div>
                    {pane.systemPrompt ? (
                      <p
                        className="truncate text-[11px] text-[var(--text-muted)]"
                        title={pane.systemPrompt}
                      >
                        {pane.systemPrompt}
                      </p>
                    ) : pane.cwd ? (
                      <p
                        className="font-mono-code truncate text-[11px] text-[var(--text-faint)]"
                        title={`cwd: ${pane.cwd}`}
                      >
                        {pane.cwd}
                      </p>
                    ) : null}
                  </div>
                </div>

                {/* Col 2: Runtime & Model */}
                <div className="col-span-2 min-w-0 pl-12 md:col-span-1 md:pl-0">
                  <span
                    className="font-mono-code block truncate text-[11px] text-[var(--text-secondary)]"
                    title={
                      pane.command ? `${runtimeLabel} · cmd: ${pane.command}` : runtimeLabel
                    }
                  >
                    {runtimeLabel}
                  </span>
                </div>

                {/* Col 3: Scope & Group (quiet muted text) */}
                <div className="col-span-2 min-w-0 pl-12 md:col-span-1 md:pl-0">
                  <span
                    className="tabular-nums block truncate text-[11px] text-[var(--text-muted)]"
                    title={pane.cwd ? `${scopeSummary} · cwd: ${pane.cwd}` : scopeSummary}
                  >
                    {scopeSummary}
                  </span>
                </div>

                {/* Col 4: Live Status */}
                <div className="flex items-center pl-12 md:pl-0">
                  <span
                    className="inline-flex items-center gap-1.5 whitespace-nowrap text-[11px]"
                    title={statusMeta.label}
                  >
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusMeta.dotClass}`} />
                    <span className={statusMeta.textClass}>{shortStatusLabel}</span>
                  </span>
                </div>

                {/* Col 5: Subtle hover/focus-revealed Edit / Remove (always visible on mobile & while editing) */}
                <div
                  className={`flex items-center justify-end gap-1 transition-opacity ${
                    isEditing
                      ? 'opacity-100'
                      : 'opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100'
                  }`}
                >
                  <button
                    type="button"
                    data-testid={`edit-pane-${pane.id}`}
                    onClick={() => (isEditing ? setEditingPaneId(null) : openEdit(pane))}
                    aria-label={`Edit ${pane.name}`}
                    aria-expanded={isEditing}
                    title={isEditing ? 'Close editor' : 'Edit pane'}
                    className={`cursor-pointer rounded-md p-1.5 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 ${
                      isEditing
                        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] ring-1 ring-[var(--border-default)]'
                        : 'text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    data-testid={`delete-pane-${pane.id}`}
                    onClick={() => setPendingDeletePane(pane)}
                    aria-label={`Remove ${pane.name}`}
                    title="Remove pane"
                    className="cursor-pointer rounded-md p-1.5 text-[var(--text-muted)] transition hover:bg-rose-500/12 hover:text-rose-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/50 dark:hover:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {/* Inline Accordion Editor directly under the clicked pane row */}
              {isEditing && (
                <div className="border-t border-[var(--border-subtle)]">
                  <PaneInlineEditor
                    mode="edit"
                    form={form}
                    setForm={setForm}
                    adapters={adapters}
                    advancedOpen={advancedOpen}
                    setAdvancedOpen={setAdvancedOpen}
                    formError={formError}
                    saving={saving}
                    onSubmit={handleSave}
                    onCancel={() => {
                      setEditingPaneId(null);
                      setAdvancedOpen(false);
                    }}
                  />
                </div>
              )}
            </div>
          );
        })}

        {orderedPanes.length === 0 && editingPaneId !== 'new' && (
          <div className="px-4 py-6 text-center text-xs text-[var(--text-muted)]">
            No panes configured in this workspace yet. Click <strong>Add Pane</strong> to build your
            squad.
          </div>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(pendingDeletePane)}
        title="Remove Pane"
        description={
          pendingDeletePane
            ? `Are you sure you want to remove the "${pendingDeletePane.name}" (${pendingDeletePane.role}) pane from this squad? Its active PTY session will be stopped.`
            : ''
        }
        confirmLabel="Remove Pane"
        busy={deletingPane}
        onConfirm={handleConfirmDeletePane}
        onCancel={() => setPendingDeletePane(null)}
      />
    </section>
  );
}
