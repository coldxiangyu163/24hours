import { useState, type FormEvent } from 'react';
import { FolderOpen, Layers, Pencil, Plus, Save, Trash2, Users, X } from 'lucide-react';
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
import { PANE_STATUS_META, ROLE_META } from '../../utils/format';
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

export function SquadSection() {
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const runtimePanes = useAppStore((s) => s.panes);
  const adapters = useAppStore((s) => s.adapters);
  const createPane = useAppStore((s) => s.createPane);
  const updatePane = useAppStore((s) => s.updatePane);
  const deletePane = useAppStore((s) => s.deletePane);

  const [editingPaneId, setEditingPaneId] = useState<string | 'new' | null>(null);
  const [form, setForm] = useState<PaneFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [pendingDeletePane, setPendingDeletePane] = useState<PaneConfig | null>(null);
  const [deletingPane, setDeletingPane] = useState(false);

  if (!activeWorkspace) return null;

  const orderedPanes = activeWorkspace.panes.slice().sort((a, b) => a.order - b.order);

  const openNew = () => {
    setFormError(null);
    setEditingPaneId('new');
    setForm({
      ...EMPTY_FORM,
      adapterId: adapters.find((a) => a.detected)?.id ?? 'shell',
    });
  };

  const openEdit = (pane: PaneConfig) => {
    setFormError(null);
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
      className="space-y-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
            <Users className="h-4 w-4 text-cyan-500" />
            <span>Squad & Roles Builder</span>
            <span className="font-mono-code rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]">
              {orderedPanes.length} panes
            </span>
          </h3>
          <p className="mt-0.5 text-xs text-[var(--text-muted)]">
            Configure heterogeneous CLI/model roles, optional tab groups, working directories, and
            pane-scoped environment variables for{' '}
            <strong className="text-[var(--text-primary)]">{activeWorkspace.name}</strong>.
          </p>
        </div>

        <button
          type="button"
          data-testid="add-pane-button"
          onClick={openNew}
          className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>Add Pane</span>
        </button>
      </div>

      {/* Configured Panes List */}
      <div className="space-y-2.5">
        {orderedPanes.map((pane) => {
          const roleMeta = ROLE_META[pane.role] ?? ROLE_META.custom;
          const rt = runtimePanes.find((p) => p.paneId === pane.id);
          const statusMeta = PANE_STATUS_META[rt?.status ?? 'exited'];
          const isEditing = editingPaneId === pane.id;
          const envCount = pane.env ? Object.keys(pane.env).length : 0;

          return (
            <div
              key={pane.id}
              data-testid={`squad-pane-${pane.id}`}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]/70 p-3.5"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${roleMeta.badgeClass}`}
                    >
                      {roleMeta.label}
                    </span>
                    <span className="text-xs font-semibold text-[var(--text-primary)]">
                      {pane.name}
                    </span>
                    <span className="font-mono-code rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] ring-1 ring-[var(--border-subtle)]">
                      {pane.adapterId}
                      {pane.model ? ` · ${pane.model}` : ''}
                    </span>
                    <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                      {pane.permissionScope}
                    </span>
                    {pane.tab && (
                      <span className="inline-flex items-center gap-1 rounded bg-cyan-500/12 px-1.5 py-0.5 text-[10px] font-medium text-cyan-700 dark:text-cyan-300">
                        <Layers className="h-2.5 w-2.5" />
                        <span>Tab: {pane.tab}</span>
                      </span>
                    )}
                    {envCount > 0 && (
                      <span className="font-mono-code rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                        {envCount} env
                      </span>
                    )}
                    <span className="inline-flex items-center gap-1 text-[10px]">
                      <span className={`h-1.5 w-1.5 rounded-full ${statusMeta.dotClass}`} />
                      <span className={statusMeta.textClass}>{statusMeta.label}</span>
                    </span>
                  </div>
                  {pane.cwd && (
                    <div className="font-mono-code flex items-center gap-1 truncate text-[10px] text-[var(--text-muted)]">
                      <FolderOpen className="h-3 w-3 shrink-0" />
                      <span className="truncate">{pane.cwd}</span>
                    </div>
                  )}
                  {pane.systemPrompt && (
                    <p className="line-clamp-2 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                      {pane.systemPrompt}
                    </p>
                  )}
                </div>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    data-testid={`edit-pane-${pane.id}`}
                    onClick={() => (isEditing ? setEditingPaneId(null) : openEdit(pane))}
                    className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                    title="Edit pane"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    data-testid={`delete-pane-${pane.id}`}
                    onClick={() => setPendingDeletePane(pane)}
                    className="rounded p-1.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-500"
                    title="Delete pane"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Add / Edit Pane Form */}
      {editingPaneId && (
        <form
          data-testid="pane-editor-form"
          onSubmit={handleSave}
          className="space-y-3.5 rounded-xl border border-emerald-500/35 bg-[var(--bg-elevated)]/50 p-4"
        >
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-semibold text-[var(--text-primary)]">
              {editingPaneId === 'new' ? 'Add New Pane to Squad' : `Edit Pane: ${form.name}`}
            </h4>
            <button
              type="button"
              onClick={() => setEditingPaneId(null)}
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-surface)]"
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
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Role
              </label>
              <select
                disabled={editingPaneId !== 'new'}
                value={form.role}
                onChange={(e) => setForm({ ...form, role: e.target.value as PaneRole })}
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] disabled:opacity-60"
              >
                {PANE_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_META[r].label} ({r})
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
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              >
                {adapters.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.detected ? '● ' : '○ '}
                    {a.name} ({a.id})
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Model Override (optional)
              </label>
              <input
                type="text"
                value={form.model}
                onChange={(e) => setForm({ ...form, model: e.target.value })}
                placeholder="e.g. gpt-6-astra"
                className="font-mono-code w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Custom Command Override
              </label>
              <input
                type="text"
                value={form.command}
                onChange={(e) => setForm({ ...form, command: e.target.value })}
                placeholder="Adapter default"
                className="font-mono-code w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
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
                className="font-mono-code w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Working Directory Override (cwd, optional)
              </label>
              <input
                type="text"
                data-testid="pane-form-cwd"
                value={form.cwd}
                onChange={(e) => setForm({ ...form, cwd: e.target.value })}
                placeholder="Defaults to workspace repo or isolated task worktree"
                className="font-mono-code w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Tab Group (optional)
              </label>
              <input
                type="text"
                maxLength={64}
                data-testid="pane-form-tab"
                value={form.tab}
                onChange={(e) => setForm({ ...form, tab: e.target.value })}
                placeholder="Default (leave blank to clear)"
                className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Permission Scope
              </label>
              <select
                value={form.permissionScope}
                onChange={(e) =>
                  setForm({ ...form, permissionScope: e.target.value as PanePermissionScope })
                }
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              >
                {PANE_PERMISSION_SCOPES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-wrap items-end gap-4 pb-1.5 text-xs text-[var(--text-primary)] sm:col-span-2">
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={form.autoRestart}
                  onChange={(e) => setForm({ ...form, autoRestart: e.target.checked })}
                  className="h-3.5 w-3.5 accent-emerald-500"
                />
                <span>Auto-restart on unexpected exit</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={form.persistent}
                  onChange={(e) => setForm({ ...form, persistent: e.target.checked })}
                  className="h-3.5 w-3.5 accent-emerald-500"
                />
                <span>Persistent session (never reset between tasks)</span>
              </label>
            </div>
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
              className="font-mono-code w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs leading-relaxed text-[var(--text-primary)]"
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
              placeholder="Concise natural-language role instructions (never forces rigid ceremony)..."
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs leading-relaxed text-[var(--text-primary)]"
            />
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditingPaneId(null)}
              className="rounded-md border border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              data-testid="pane-form-submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              <span>{saving ? 'Saving...' : 'Save Pane'}</span>
            </button>
          </div>
        </form>
      )}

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
