import { useEffect, useEffectEvent, useId, useRef, useState, type FormEvent, type RefObject } from 'react';
import { shallow } from 'zustand/shallow';
import { ChevronRight, FolderGit2, Pencil, Plus, RotateCw, Save, Sparkles, Trash2, X, Zap } from 'lucide-react';
import {
  PANE_PERMISSION_SCOPES,
  PANE_ROLES,
  adapterSupportsReadOnlyMode,
  getAdapterPreset,
  resolveDefaultRoleSystemPrompt,
  resolvePanePromptMode,
  type PaneConfig,
  type PanePermissionScope,
  type PanePromptMode,
  type PaneRole,
  type PaneStatus,
  type WorkspaceConfig,
} from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import {
  DEFAULT_ADAPTER_PREFERENCES,
  arrangeAdapters,
} from '../../utils/adapterPreferences';
import {
  formatEnvRecord,
  formatShellArgs,
  parseEnvText,
  parseShellArgs,
  type EnvParseIssue,
} from '../../utils/args';
import {
  getPermissionScopeLabel,
  getRoleLabel,
  PANE_STATUS_META,
  ROLE_META,
  type DetectedAdapter,
} from '../../utils/format';
import { CliAdapterPicker } from '../common/CliAdapterPicker';
import { CliBrandIcon } from '../common/CliBrandIcon';
import { ModelCombobox } from '../common/ModelCombobox';
import { Switch } from '../common/Switch';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { useSettingsDraftGuard } from './useSettingsDraftGuard';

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
  autoApprove: boolean;
  autoRestart: boolean;
  persistent: boolean;
  promptMode: PanePromptMode;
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
  autoApprove: false,
  autoRestart: true,
  persistent: true,
  promptMode: 'inherit',
  systemPrompt: '',
};

const INPUT_CLASS =
  'w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition focus:border-[var(--accent-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-fg)]/20 disabled:opacity-60';

/**
 * When a workspace already uses explicit tab groups, suggests the matching group tab
 * for a newly added pane of the same role (e.g., adding Review2 joins an existing Review tab).
 * Keeps tab empty for single-pane focus workspaces.
 */
export function suggestSmartTabForRole(
  role: PaneRole,
  existingPanes: readonly PaneConfig[],
): string {
  const hasExplicitTabs = existingPanes.some((p) => Boolean(p.tab?.trim()));
  if (!hasExplicitTabs) return '';
  const sameRoleTab = existingPanes.find((p) => p.role === role && p.tab?.trim())?.tab?.trim();
  if (sameRoleTab) return sameRoleTab;
  if (role === 'dev' || role === 'advisor') {
    const mainTab = existingPanes.find(
      (p) => (p.role === 'dev' || p.role === 'advisor') && p.tab?.trim(),
    )?.tab?.trim();
    if (mainTab) return mainTab;
  }
  return '';
}

interface PaneInlineEditorProps {
  mode: 'new' | 'edit';
  existingPanes: readonly PaneConfig[];
  form: PaneFormState;
  setForm: (next: PaneFormState) => void;
  adapters: readonly DetectedAdapter[];
  pinnedAdapterIds: readonly string[];
  advancedOpen: boolean;
  setAdvancedOpen: (open: boolean) => void;
  formError: string | null;
  envError: string | null;
  envInputRef: RefObject<HTMLTextAreaElement | null>;
  onEnvTextChange: (nextEnvText: string) => void;
  saving: boolean;
  onSubmit: (e: FormEvent) => void;
  onCancel: () => void;
}

function PaneInlineEditor({
  mode,
  existingPanes,
  form,
  setForm,
  adapters,
  pinnedAdapterIds,
  advancedOpen,
  setAdvancedOpen,
  formError,
  envError,
  envInputRef,
  onEnvTextChange,
  saving,
  onSubmit,
  onCancel,
}: PaneInlineEditorProps) {
  const { locale, t } = useI18n();
  const modelFieldId = useId();
  const modelLabel = t('settings.squad.fieldModel');
  const selectedAdapter = adapters.find((a) => a.id === form.adapterId);
  const autoApproveArgs =
    selectedAdapter?.autoApproveArgs !== undefined
      ? selectedAdapter.autoApproveArgs
      : getAdapterPreset(form.adapterId)?.autoApproveArgs;
  const adapterSupportsAutoApprove = Boolean(autoApproveArgs && autoApproveArgs.length > 0);
  const isReadOnlyScope = form.permissionScope === 'read-only';
  const autoApproveDisabled = isReadOnlyScope || !adapterSupportsAutoApprove;
  const autoApproveChecked = !autoApproveDisabled && form.autoApprove;
  const autoApproveHint = isReadOnlyScope
    ? t('settings.squad.autoApproveDisabledReadOnly')
    : !adapterSupportsAutoApprove
      ? t('settings.squad.autoApproveDisabledUnsupported', {
          adapter: selectedAdapter?.name ?? form.adapterId,
        })
      : t('settings.squad.autoApproveHint', { flags: autoApproveArgs!.join(' ') });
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
      aria-busy={saving}
      className="border-l-2 border-l-[var(--accent)] bg-[var(--bg-elevated)]/45 px-4 py-4"
    >
      <fieldset disabled={saving} className="min-w-0 space-y-4">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-semibold [overflow-wrap:anywhere] text-[var(--text-primary)]">
          {mode === 'new'
            ? t('settings.squad.editorNewTitle')
            : t('settings.squad.editorEditTitle', {
                name: form.name || t('settings.squad.untitled'),
              })}
        </h4>
        <button
          type="button"
          onClick={onCancel}
          aria-label={t('settings.squad.closePaneEditor')}
          className="shrink-0 cursor-pointer rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {formError && (
        <div
          data-testid="pane-form-error"
          role="alert"
          className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs [overflow-wrap:anywhere] text-rose-600 dark:text-rose-300"
        >
          {formError}
        </div>
      )}

      {/* Basics */}
      <div className="space-y-3">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-3">
          <div>
            <label htmlFor="pane-edit-name" className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
              {t('settings.squad.fieldName')}
            </label>
            <input
              id="pane-edit-name"
              autoFocus
              type="text"
              required
              data-testid="pane-form-name"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder={t('settings.squad.fieldNamePlaceholder')}
              className={INPUT_CLASS}
            />
          </div>

          <div>
            <label htmlFor="pane-edit-role" className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
              {t('settings.squad.fieldRole')}
            </label>
            <select
              id="pane-edit-role"
              disabled={mode !== 'new'}
              value={form.role}
              onChange={(e) => {
                const nextRole = e.target.value as PaneRole;
                const prevSuggested = suggestSmartTabForRole(form.role, existingPanes);
                const nextSuggested = suggestSmartTabForRole(nextRole, existingPanes);
                const shouldSyncTab =
                  mode === 'new' && (form.tab === '' || form.tab === prevSuggested);
                setForm({
                  ...form,
                  role: nextRole,
                  ...(shouldSyncTab ? { tab: nextSuggested } : {}),
                });
              }}
              className={INPUT_CLASS}
            >
              {PANE_ROLES.map((r) => (
                <option key={r} value={r}>
                  {getRoleLabel(r, locale)} ({ROLE_META[r].shortLabel})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="pane-edit-adapter" className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
              {t('settings.squad.fieldAdapter')}
            </label>
            <CliAdapterPicker
              id="pane-edit-adapter"
              testId="pane-form-adapter"
              label={t('settings.squad.fieldAdapter')}
              value={form.adapterId}
              adapters={adapters}
              pinnedIds={pinnedAdapterIds}
              onChange={(adapterId) => {
                if (adapterId === form.adapterId) return;
                const nextAdapter = adapters.find((a) => a.id === adapterId);
                const nextArgs =
                  nextAdapter?.autoApproveArgs !== undefined
                    ? nextAdapter.autoApproveArgs
                    : getAdapterPreset(adapterId)?.autoApproveArgs;
                const nextSupportsAutoApprove = Boolean(nextArgs && nextArgs.length > 0);
                setForm({
                  ...form,
                  adapterId,
                  model: '',
                  ...(nextSupportsAutoApprove ? {} : { autoApprove: false }),
                });
              }}
            />
          </div>
        </div>

        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-3">
          <div>
            <label
              htmlFor={modelFieldId}
              className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]"
            >
              {modelLabel}
            </label>
            <ModelCombobox
              id={modelFieldId}
              name="model"
              testId="pane-form-model"
              label={modelLabel}
              contextLabel={form.name}
              adapterId={form.adapterId}
              value={form.model}
              onChange={(model) => setForm({ ...form, model })}
              placeholder={t('settings.squad.adapterDefault')}
            />
          </div>

          <div>
            <label htmlFor="pane-edit-scope" className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
              {t('settings.squad.fieldPermissionScope')}
            </label>
            <select
              id="pane-edit-scope"
              data-testid="pane-form-permission-scope"
              value={form.permissionScope}
              onChange={(e) => {
                const nextScope = e.target.value as PanePermissionScope;
                setForm({
                  ...form,
                  permissionScope: nextScope,
                  ...(nextScope === 'read-only' ? { autoApprove: false } : {}),
                });
              }}
              className={INPUT_CLASS}
            >
              {PANE_PERMISSION_SCOPES.map((s) => (
                <option key={s} value={s}>
                  {getPermissionScopeLabel(s, locale)}
                </option>
              ))}
            </select>
            {isReadOnlyScope && !adapterSupportsReadOnlyMode(form.adapterId) && (
              <p role="status" data-testid="pane-readonly-warning" className="mt-1 text-xs leading-relaxed text-amber-800 dark:text-amber-300">
                {t('panes.card.readOnlyUnavailable')}
              </p>
            )}
          </div>

          <div>
            <label htmlFor="pane-edit-tab" className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
              {t('settings.squad.fieldTabGroup')}
            </label>
            <input
              id="pane-edit-tab"
              type="text"
              maxLength={64}
              data-testid="pane-form-tab"
              value={form.tab}
              onChange={(e) => setForm({ ...form, tab: e.target.value })}
              placeholder={t('settings.squad.fieldTabPlaceholder')}
              className={INPUT_CLASS}
            />
          </div>
        </div>

        {/* Unified Switch toggles */}
        <div className="grid grid-cols-1 gap-2.5 pt-1 @[26rem]:grid-cols-2">
          <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
            <div className="min-w-0">
              <div className="text-xs font-medium text-[var(--text-primary)]">
                {t('settings.squad.autoRestart')}
              </div>
              <div className="text-[0.6875rem] text-[var(--text-muted)]">
                {t('settings.squad.autoRestartHint')}
              </div>
            </div>
            <Switch
              size="sm"
              checked={form.autoRestart}
              onChange={(checked) => setForm({ ...form, autoRestart: checked })}
              aria-label={t('settings.squad.autoRestart')}
            />
          </div>

          <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
            <div className="min-w-0">
              <div className="text-xs font-medium text-[var(--text-primary)]">
                {t('settings.squad.persistent')}
              </div>
              <div className="text-[0.6875rem] text-[var(--text-muted)]">
                {t('settings.squad.persistentHint')}
              </div>
            </div>
            <Switch
              size="sm"
              checked={form.persistent}
              onChange={(checked) => setForm({ ...form, persistent: checked })}
              aria-label={t('settings.squad.persistent')}
            />
          </div>

          <div
            className={`flex items-center justify-between gap-3 rounded-lg border px-3 py-2 @[26rem]:col-span-2 ${
              autoApproveChecked
                ? 'border-amber-500/40 bg-amber-500/8'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]'
            }`}
          >
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-primary)]">
                <Zap
                  className={`h-3.5 w-3.5 shrink-0 ${
                    autoApproveChecked ? 'text-amber-600 dark:text-amber-400' : 'text-[var(--text-muted)]'
                  }`}
                  aria-hidden="true"
                />
                <span>{t('settings.squad.autoApprove')}</span>
              </div>
              <div
                data-testid="pane-form-auto-approve-hint"
                className="text-[0.6875rem] text-[var(--text-muted)] [overflow-wrap:anywhere]"
              >
                {autoApproveHint}
              </div>
            </div>
            <Switch
              size="sm"
              data-testid="pane-form-auto-approve"
              checked={autoApproveChecked}
              disabled={autoApproveDisabled}
              title={autoApproveHint}
              onChange={(checked) => {
                if (!autoApproveDisabled) {
                  setForm({ ...form, autoApprove: checked });
                }
              }}
              aria-label={t('settings.squad.autoApprove')}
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
          aria-controls={advancedOpen ? 'pane-editor-advanced' : undefined}
          onClick={() => setAdvancedOpen(!advancedOpen)}
          className="inline-flex cursor-pointer flex-wrap items-center gap-x-1.5 gap-y-1 text-left text-xs font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
        >
          <ChevronRight
            className={`h-3.5 w-3.5 text-[var(--text-muted)] transition-transform duration-150 ${
              advancedOpen ? 'rotate-90' : ''
            }`}
          />
          <span>{t('settings.squad.advanced')}</span>
          <span className="text-[0.6875rem] font-normal text-[var(--text-muted)]">
            {t('settings.squad.advancedHint')}
          </span>
          {advancedConfiguredCount > 0 && (
            <span className="font-mono-code tabular-nums rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[0.625rem] text-[var(--text-secondary)]">
              {t('settings.squad.advancedSetCount', { count: advancedConfiguredCount })}
            </span>
          )}
        </button>

        {advancedOpen && (
          <div id="pane-editor-advanced" className="mt-3 space-y-3">
            <div className="grid grid-cols-1 gap-3 @[26rem]:grid-cols-2">
              <div>
                <label htmlFor="pane-edit-command" className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                  {t('settings.squad.fieldCommand')}
                </label>
                <input
                  id="pane-edit-command"
                  type="text"
                  value={form.command}
                  onChange={(e) => setForm({ ...form, command: e.target.value })}
                  placeholder={t('settings.squad.adapterDefault')}
                  className={`font-mono-code ${INPUT_CLASS}`}
                />
              </div>

              <div>
                <label htmlFor="pane-edit-args" className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                  {t('settings.squad.fieldArgs')}
                </label>
                <input
                  id="pane-edit-args"
                  type="text"
                  data-testid="pane-form-args"
                  value={form.argsText}
                  onChange={(e) => setForm({ ...form, argsText: e.target.value })}
                  placeholder={t('settings.squad.fieldArgsPlaceholder')}
                  className={`font-mono-code ${INPUT_CLASS}`}
                />
              </div>
            </div>

            <div>
              <label htmlFor="pane-edit-cwd" className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                {t('settings.squad.fieldCwd')}
              </label>
              <input
                id="pane-edit-cwd"
                type="text"
                data-testid="pane-form-cwd"
                value={form.cwd}
                onChange={(e) => setForm({ ...form, cwd: e.target.value })}
                placeholder={t('settings.squad.fieldCwdPlaceholder')}
                className={`font-mono-code ${INPUT_CLASS}`}
              />
            </div>

            <div>
              <label htmlFor="pane-edit-env" className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                {t('settings.squad.fieldEnv')}
              </label>
              <textarea
                ref={envInputRef}
                id="pane-edit-env"
                rows={3}
                data-testid="pane-form-env"
                value={form.envText}
                aria-invalid={Boolean(envError) || undefined}
                aria-describedby={envError ? 'pane-edit-env-error' : undefined}
                onChange={(e) => onEnvTextChange(e.target.value)}
                placeholder={'NODE_ENV=development\nDEBUG=app:*'}
                className={`font-mono-code leading-relaxed ${INPUT_CLASS} ${
                  envError ? 'border-rose-500/70 focus:border-rose-500 focus-visible:ring-rose-500/25' : ''
                }`}
              />
              {envError && (
                <p
                  id="pane-edit-env-error"
                  data-testid="pane-form-env-error"
                  className="mt-1 text-[0.6875rem] [overflow-wrap:anywhere] text-rose-600 dark:text-rose-300"
                >
                  {envError}
                </p>
              )}
            </div>

            <div className="space-y-2">
              <div>
                <label htmlFor="pane-edit-prompt-mode" className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                  {t('settings.prompts.roleMode')}
                </label>
                <select
                  id="pane-edit-prompt-mode"
                  data-testid="pane-form-prompt-mode"
                  value={form.promptMode}
                  onChange={(e) => {
                    const promptMode = e.target.value as PanePromptMode;
                    setForm({
                      ...form,
                      promptMode,
                      ...(promptMode === 'inherit' ? { systemPrompt: '' } : {}),
                    });
                  }}
                  className={INPUT_CLASS}
                >
                  <option value="inherit">{t('settings.prompts.mode.inherit')}</option>
                  <option value="append">{t('settings.prompts.mode.append')}</option>
                  <option value="replace">{t('settings.prompts.mode.replace')}</option>
                </select>
              </div>
              <div>
                <label htmlFor="pane-edit-prompt" className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                  {t('settings.squad.fieldPrompt')}
                </label>
                <textarea
                  id="pane-edit-prompt"
                  rows={3}
                  data-testid="pane-form-prompt"
                  value={form.systemPrompt}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      promptMode:
                        form.promptMode === 'inherit' && e.target.value.trim().length > 0
                          ? 'replace'
                          : form.promptMode,
                      systemPrompt: e.target.value,
                    })
                  }
                  placeholder={
                    form.promptMode === 'append'
                      ? t('settings.prompts.roleSupplementPlaceholder')
                      : form.promptMode === 'replace'
                        ? t('settings.prompts.roleCustomPlaceholder')
                        : t('settings.squad.fieldPromptPlaceholder')
                  }
                  className={`leading-relaxed ${INPUT_CLASS}`}
                />
                <p
                  data-testid="pane-form-prompt-hint"
                  className="mt-1 text-[0.6875rem] text-[var(--text-muted)]"
                >
                  {form.promptMode === 'append'
                    ? t('settings.prompts.modeHint.append')
                    : form.promptMode === 'replace'
                      ? t('settings.prompts.modeHint.replace')
                      : t('settings.squad.fieldPromptHint')}
                </p>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Actions */}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-3">
        <button
          type="button"
          onClick={onCancel}
          className="cursor-pointer rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          {t('settings.squad.cancel')}
        </button>
        <button
          type="submit"
          data-testid="pane-form-submit"
          disabled={saving}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-[var(--accent)] px-3.5 py-1.5 text-xs font-semibold text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Save className="h-3.5 w-3.5" />
          <span>
            {saving
              ? t('settings.squad.saving')
              : mode === 'new'
                ? t('settings.squad.createPane')
                : t('settings.squad.savePane')}
          </span>
        </button>
      </div>
      </fieldset>
    </form>
  );
}

export function SquadSection() {
  const workspace = useAppStore((s) => s.activeWorkspace);
  return workspace ? <WorkspaceSquad key={workspace.id} activeWorkspace={workspace} /> : null;
}

function WorkspaceSquad({ activeWorkspace }: { activeWorkspace: WorkspaceConfig }) {
  const { locale, t } = useI18n();
  const runtimePanes = useAppStore((s) => s.panes);
  const adapters = useAppStore((s) => s.adapters);
  const adapterPreferences = useAppStore(
    (s) => s.adapterPreferences ?? DEFAULT_ADAPTER_PREFERENCES,
  );
  const orderedAdapters = arrangeAdapters(adapters, adapterPreferences).pickerOrder;
  const createPane = useAppStore((s) => s.createPane);
  const updatePane = useAppStore((s) => s.updatePane);
  const deletePane = useAppStore((s) => s.deletePane);
  const paneAction = useAppStore((s) => s.paneAction);
  const pendingPaneActions = useAppStore((s) => s.pendingPaneActions);
  const pendingSquadNewPane = useAppStore((s) => s.pendingSquadNewPane);
  const consumePendingSquadNewPane = useAppStore((s) => s.consumePendingSquadNewPane);
  const requestSettingsNavigation = useAppStore((s) => s.requestSettingsNavigation);
  const openTeamDraftModal = useAppStore((s) => s.openTeamDraftModal);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);

  const [editingPaneId, setEditingPaneId] = useState<string | 'new' | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [form, setForm] = useState<PaneFormState>(EMPTY_FORM);
  const [initialForm, setInitialForm] = useState<PaneFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [envIssue, setEnvIssue] = useState<EnvParseIssue | null>(null);
  const [envFocusSeq, setEnvFocusSeq] = useState(0);
  const [saving, setSaving] = useState(false);
  const [justSavedPaneId, setJustSavedPaneId] = useState<string | null>(null);
  const envInputRef = useRef<HTMLTextAreaElement>(null);
  const pendingEnvSelectionRef = useRef<{ startOffset: number; endOffset: number } | null>(null);

  const [pendingDeletePane, setPendingDeletePane] = useState<PaneConfig | null>(null);
  const [deletingPane, setDeletingPane] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const envErrorMessage = envIssue
    ? envIssue.kind === 'missing_equals'
      ? t('settings.squad.envError.missingEquals', { line: envIssue.line })
      : envIssue.kind === 'empty_name'
        ? t('settings.squad.envError.emptyName', { line: envIssue.line })
        : t('settings.squad.envError.invalidName', {
            line: envIssue.line,
            name: envIssue.key ?? '',
          })
    : null;
  const displayedFormError = envErrorMessage ?? formError;

  const closeEditor = () => {
    setEditingPaneId(null);
    setAdvancedOpen(false);
    setFormError(null);
    setEnvIssue(null);
    pendingEnvSelectionRef.current = null;
  };
  useEffect(() => {
    if (!advancedOpen || !pendingEnvSelectionRef.current) return;
    const input = envInputRef.current;
    if (!input) return;
    const { startOffset, endOffset } = pendingEnvSelectionRef.current;
    pendingEnvSelectionRef.current = null;
    input.focus();
    if (typeof input.setSelectionRange === 'function') {
      input.setSelectionRange(startOffset, endOffset);
    }
    if (typeof input.scrollIntoView === 'function') {
      input.scrollIntoView({ block: 'nearest' });
    }
  }, [advancedOpen, envFocusSeq]);
  useEffect(() => {
    if (editingPaneId || !openerRef.current) return;
    const opener = openerRef.current;
    openerRef.current = null;
    (opener.isConnected ? opener : addButtonRef.current)?.focus();
  }, [editingPaneId]);
  useSettingsDraftGuard(Boolean(editingPaneId) && !saving && !shallow(form, initialForm), closeEditor);

  const orderedPanes = activeWorkspace.panes.slice().sort((a, b) => a.order - b.order);

  const statusLabels: Record<PaneStatus, string> = {
    working: t('settings.squad.status.working'),
    idle: t('settings.squad.status.idle'),
    waiting_input: t('settings.squad.status.waiting_input'),
    blocked: t('settings.squad.status.blocked'),
    done: t('settings.squad.status.done'),
    exited: t('settings.squad.status.exited'),
  };

  const startEditor = (id: string, values: PaneFormState, opener: HTMLButtonElement | null) => {
    openerRef.current = opener;
    setJustSavedPaneId(null);
    setEditingPaneId(id);
    setInitialForm(values);
    setForm(values);
    setFormError(null);
    setEnvIssue(null);
    pendingEnvSelectionRef.current = null;
    setAdvancedOpen(false);
  };

  const openNew = () => {
    if (saving) return;
    if (editingPaneId === 'new') {
      document.getElementById('pane-edit-name')?.focus();
      return;
    }
    requestSettingsNavigation(() => startEditor('new', {
      ...EMPTY_FORM,
      adapterId: orderedAdapters.find((a) => a.detected)?.id ?? 'shell',
      tab: suggestSmartTabForRole(EMPTY_FORM.role, orderedPanes),
    }, addButtonRef.current));
  };

  const openRequestedPane = useEffectEvent(openNew);
  useEffect(() => {
    if (!pendingSquadNewPane || saving) return;
    consumePendingSquadNewPane();
    openRequestedPane();
  }, [pendingSquadNewPane, saving, consumePendingSquadNewPane]);

  const openEdit = (pane: PaneConfig, opener: HTMLButtonElement) => {
    requestSettingsNavigation(() => startEditor(pane.id, {
      name: pane.name,
      role: pane.role,
      adapterId: pane.adapterId,
      command: pane.command ?? '',
      argsText: formatShellArgs(pane.args ?? []),
      model: pane.adapterId === 'shell' ? '' : pane.model ?? '',
      cwd: pane.cwd ?? '',
      tab: pane.tab ?? '',
      envText: formatEnvRecord(pane.env),
      permissionScope: pane.permissionScope,
      autoApprove: pane.permissionScope === 'read-only' ? false : Boolean(pane.autoApprove),
      autoRestart: pane.autoRestart,
      persistent: pane.persistent,
      promptMode: resolvePanePromptMode(pane.promptMode, pane.systemPrompt),
      systemPrompt: pane.systemPrompt ?? '',
    }, opener));
  };

  const handleEnvTextChange = (nextEnvText: string) => {
    setForm({ ...form, envText: nextEnvText });
    if (envIssue) setEnvIssue(null);
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setFormError(null);
    setEnvIssue(null);
    if (!form.name.trim()) {
      setFormError(t('settings.squad.nameRequired'));
      document.getElementById('pane-edit-name')?.focus();
      return;
    }

    const { env: parsedEnv, issues: envIssues } = parseEnvText(form.envText);
    if (envIssues.length > 0) {
      const firstIssue = envIssues[0]!;
      setEnvIssue(firstIssue);
      pendingEnvSelectionRef.current = {
        startOffset: firstIssue.startOffset,
        endOffset: firstIssue.endOffset,
      };
      setAdvancedOpen(true);
      setEnvFocusSeq((seq) => seq + 1);
      return;
    }

    const parsedArgs = parseShellArgs(form.argsText);
    const trimmedTab = form.tab.trim();
    const trimmedCwd = form.cwd.trim();
    const model = form.adapterId === 'shell' ? '' : form.model.trim();
    const hasEnv = Object.keys(parsedEnv).length > 0;
    const selectedAdapter = orderedAdapters.find((a) => a.id === form.adapterId);
    const autoApproveArgs =
      selectedAdapter?.autoApproveArgs !== undefined
        ? selectedAdapter.autoApproveArgs
        : getAdapterPreset(form.adapterId)?.autoApproveArgs;
    const effectiveAutoApprove =
      form.permissionScope === 'read-only' || !autoApproveArgs || autoApproveArgs.length === 0
        ? false
        : form.autoApprove;

    setSaving(true);
    try {
      if (editingPaneId === 'new') {
        await createPane({
          name: form.name.trim(),
          role: form.role,
          adapterId: form.adapterId,
          command: form.command.trim() || undefined,
          args: parsedArgs.length > 0 ? parsedArgs : undefined,
          ...(model ? { model } : {}),
          cwd: trimmedCwd || undefined,
          tab: trimmedTab || undefined,
          env: hasEnv ? parsedEnv : undefined,
          permissionScope: form.permissionScope,
          autoApprove: effectiveAutoApprove,
          autoRestart: form.autoRestart,
          persistent: form.persistent,
          promptMode: form.promptMode,
          systemPrompt:
            form.promptMode === 'inherit' ? undefined : form.systemPrompt.trim() || undefined,
          order: orderedPanes.length,
          startImmediately: true,
        });
      } else if (editingPaneId) {
        const savedPaneId = editingPaneId;
        await updatePane(savedPaneId, {
          name: form.name.trim(),
          adapterId: form.adapterId,
          command: form.command.trim() || null,
          args: parsedArgs.length > 0 ? parsedArgs : null,
          model: model || null,
          cwd: trimmedCwd || null,
          tab: trimmedTab || null,
          env: hasEnv ? parsedEnv : null,
          permissionScope: form.permissionScope,
          autoApprove: effectiveAutoApprove,
          autoRestart: form.autoRestart,
          persistent: form.persistent,
          promptMode: form.promptMode,
          systemPrompt:
            form.promptMode === 'inherit' ? null : form.systemPrompt.trim() || null,
        });
        setJustSavedPaneId(savedPaneId);
      }
      closeEditor();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : t('settings.saveError'));
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDeletePane = async () => {
    if (!pendingDeletePane || deletingPane) return;
    setDeletingPane(true);
    setDeleteError(null);
    try {
      await deletePane(pendingDeletePane.id);
      if (editingPaneId === pendingDeletePane.id) closeEditor();
      setPendingDeletePane(null);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : t('settings.deleteError'));
    } finally {
      setDeletingPane(false);
    }
  };

  return (
    <section id="settings-squad" data-testid="squad-section" className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_12rem]">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h3 className="shrink-0 text-base font-semibold leading-6 tracking-[-0.02em] text-[var(--text-primary)]">
              {t('settings.tab.squad')}
            </h3>
            <span
              data-testid="squad-workspace-scope-badge"
              title={activeWorkspace.name}
              className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 text-[0.6875rem] font-medium text-[var(--accent-fg)] lg:@[46rem]/settings:hidden"
            >
              <FolderGit2 className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{activeWorkspace.name}</span>
            </span>
            <span className="font-mono-code tabular-nums shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.6875rem] font-medium text-[var(--text-secondary)]">
              {orderedPanes.length === 1
                ? t('settings.squad.paneCountSingle', { count: orderedPanes.length })
                : t('settings.squad.paneCountPlural', { count: orderedPanes.length })}
            </span>
          </div>
          <p className="mt-1 text-xs [overflow-wrap:anywhere] text-[var(--text-muted)]">
            {t('settings.squad.subtitle', { name: activeWorkspace.name })}
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            data-testid="open-team-draft-update"
            disabled={saving}
            onClick={() => openTeamDraftModal('update')}
            className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--accent-border)] bg-[var(--bg-surface)] px-3 text-xs font-semibold text-[var(--accent-fg)] transition hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('teamDraft.entryButtonUpdate')}</span>
          </button>
          <button
            type="button"
            data-testid="add-pane-button"
            ref={addButtonRef}
            disabled={saving}
            onClick={openNew}
            className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-semibold text-white transition hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t('settings.squad.addPane')}</span>
          </button>
        </div>
      </div>

      {/* Column-aligned pane table + inline creation/edit accordion */}
      <div className="@container divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        {/* Inline creation drawer at top when clicking + Add Pane */}
        {editingPaneId === 'new' && (
          <PaneInlineEditor
            mode="new"
            existingPanes={orderedPanes}
            form={form}
            setForm={setForm}
            adapters={orderedAdapters}
            pinnedAdapterIds={adapterPreferences.pinnedIds}
            advancedOpen={advancedOpen}
            setAdvancedOpen={setAdvancedOpen}
            formError={displayedFormError}
            envError={envErrorMessage}
            envInputRef={envInputRef}
            onEnvTextChange={handleEnvTextChange}
            saving={saving}
            onSubmit={handleSave}
            onCancel={() => requestSettingsNavigation(closeEditor)}
          />
        )}

        {/* Table Header */}
        <div className="hidden bg-[var(--bg-elevated)]/50 px-4 py-2 text-[0.625rem] font-medium uppercase tracking-wider text-[var(--text-muted)] @[45rem]:grid @[45rem]:grid-cols-[minmax(0,1.85fr)_minmax(11.5625rem,1.45fr)_minmax(9.0625rem,1.2fr)_4.75rem_4rem] @[45rem]:gap-3">
          <span>{t('settings.squad.colPaneRole')}</span>
          <span>{t('settings.squad.colRuntimeModel')}</span>
          <span>{t('settings.squad.colScopeGroup')}</span>
          <span>{t('settings.squad.colStatus')}</span>
          <span className="text-right">{t('settings.squad.colActions')}</span>
        </div>

        {orderedPanes.map((pane) => {
          const roleMeta = ROLE_META[pane.role] ?? ROLE_META.custom;
          const rt = runtimePanes.find((p) => p.paneId === pane.id);
          const status: PaneStatus = rt?.status ?? 'exited';
          const statusMeta = PANE_STATUS_META[status] ?? PANE_STATUS_META.exited;
          const shortStatusLabel = statusLabels[status] ?? statusMeta.label;
          const isRunning = status !== 'exited';
          const needsRestart = isRunning && rt?.needsRestart === true;
          const pendingPaneAction = pendingPaneActions[pane.id];
          const isEditing = editingPaneId === pane.id;
          const envCount = pane.env ? Object.keys(pane.env).length : 0;
          const customPrompt = pane.systemPrompt?.trim() ?? '';
          const inheritedDefaultPrompt =
            !customPrompt && pane.adapterId !== 'shell'
              ? resolveDefaultRoleSystemPrompt({
                  role: pane.role,
                  paneId: pane.id,
                  paneName: pane.name,
                  peerPanes: orderedPanes,
                })
              : undefined;

          const explicitModel = pane.model?.trim() ?? '';
          const defaultModelLabel =
            pane.adapterId !== 'shell' && !explicitModel
              ? t('settings.squad.adapterDefaultLabel')
              : '';
          const runtimeLabel = explicitModel
            ? `${pane.adapterId} · ${explicitModel}`
            : defaultModelLabel
              ? `${pane.adapterId} · ${defaultModelLabel}`
              : pane.adapterId;
          const scopeParts: string[] = [pane.permissionScope === 'read-only' && !adapterSupportsReadOnlyMode(pane.adapterId)
            ? t('panes.card.readOnlyUnconfirmed')
            : getPermissionScopeLabel(pane.permissionScope, locale)];
          if (pane.tab) scopeParts.push(t('settings.squad.tabTag', { tab: pane.tab }));
          if (envCount > 0) scopeParts.push(t('settings.squad.envTag', { count: envCount }));
          const scopeSummary = scopeParts.join(' · ');

          return (
            <div key={pane.id} data-testid={`squad-pane-${pane.id}`}>
              <div
                className={`group grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 px-4 py-2.5 transition @[45rem]:grid-cols-[minmax(0,1.85fr)_minmax(11.5625rem,1.45fr)_minmax(9.0625rem,1.2fr)_4.75rem_4rem] @[45rem]:items-center @[45rem]:gap-3 ${
                  isEditing
                    ? 'bg-[var(--bg-elevated)]/60'
                    : 'hover:bg-[var(--bg-elevated)]/40'
                }`}
              >
                {/* Col 1: Fixed-width monochrome role chip + Pane Name + 1-line truncated prompt */}
                <div className="col-span-2 flex min-w-0 items-start gap-2.5 @[45rem]:col-span-1 @[45rem]:items-center">
                  <span
                    className={`font-mono-code inline-flex w-10 shrink-0 items-center justify-center rounded border py-0.5 text-[0.625rem] font-medium uppercase tracking-wider ${roleMeta.badgeClass}`}
                    title={getRoleLabel(pane.role, locale)}
                  >
                    {roleMeta.shortLabel}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                        {pane.name}
                      </span>
                      {pane.autoApprove && pane.permissionScope !== 'read-only' && (
                        <span
                          data-testid={`squad-pane-auto-approve-${pane.id}`}
                          title={t('settings.squad.autoApproveBadgeTitle')}
                          className="inline-flex shrink-0 items-center gap-0.5 rounded border border-amber-500/35 bg-amber-500/12 px-1.5 py-px text-[0.625rem] font-medium leading-4 text-amber-700 dark:text-amber-300"
                        >
                          <Zap className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                          <span>{t('settings.squad.autoApproveBadge')}</span>
                        </span>
                      )}
                      {needsRestart && (
                        <span
                          data-testid={`squad-pane-needs-restart-${pane.id}`}
                          title={t('settings.squad.needsRestartBadgeTitle')}
                          className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-500/35 bg-amber-500/12 px-1.5 py-px text-[0.625rem] font-medium leading-4 text-amber-700 dark:text-amber-300"
                        >
                          <RotateCw className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                          <span>{t('settings.squad.needsRestartBadge')}</span>
                        </span>
                      )}
                    </div>
                    {customPrompt ? (
                      <p
                        className="truncate text-[0.6875rem] text-[var(--text-muted)]"
                        title={customPrompt}
                      >
                        {customPrompt}
                      </p>
                    ) : inheritedDefaultPrompt ? (
                      <p
                        data-testid={`squad-pane-inherited-prompt-${pane.id}`}
                        className="truncate text-[0.6875rem] italic text-[var(--text-faint)]"
                        title={inheritedDefaultPrompt}
                      >
                        {t('settings.squad.inheritedDefaultPrompt')}
                      </p>
                    ) : pane.cwd ? (
                      <p
                        className="font-mono-code truncate text-[0.6875rem] text-[var(--text-faint)]"
                        title={pane.cwd}
                      >
                        {pane.cwd}
                      </p>
                    ) : null}
                  </div>
                </div>

                {/* Col 2: Runtime & Model */}
                <div className="col-span-2 min-w-0 pl-12 @[45rem]:col-span-1 @[45rem]:pl-0">
                  <span
                    data-testid={`squad-pane-runtime-${pane.id}`}
                    className="font-mono-code inline-flex max-w-full items-center gap-1.5 text-[0.6875rem] text-[var(--text-secondary)]"
                    title={
                      pane.command ? `${runtimeLabel} · ${pane.command}` : runtimeLabel
                    }
                  >
                    <CliBrandIcon id={pane.adapterId} size="xs" />
                    <span className="truncate">
                      {pane.adapterId}
                      {explicitModel ? (
                        ` · ${explicitModel}`
                      ) : defaultModelLabel ? (
                        <span className="font-sans text-[var(--text-faint)]">
                          {` · ${defaultModelLabel}`}
                        </span>
                      ) : null}
                    </span>
                  </span>
                </div>

                {/* Col 3: Scope & Group */}
                <div className="col-span-2 min-w-0 pl-12 @[45rem]:col-span-1 @[45rem]:pl-0">
                  <span
                    className="tabular-nums block truncate text-[0.6875rem] text-[var(--text-muted)]"
                    title={pane.cwd ? `${scopeSummary} · ${pane.cwd}` : scopeSummary}
                  >
                    {scopeSummary}
                  </span>
                </div>

                {/* Col 4: Live Status */}
                <div className="flex min-w-0 items-center pl-12 @[45rem]:pl-0">
                  <span
                    className="inline-flex min-w-0 items-center gap-1.5 text-[0.6875rem] [overflow-wrap:anywhere]"
                    title={shortStatusLabel}
                  >
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusMeta.dotClass}`} />
                    <span className={statusMeta.textClass}>{shortStatusLabel}</span>
                  </span>
                </div>

                {/* Col 5: Subtly visible Edit / Remove actions (brighter on hover/focus) */}
                <div
                  className={`flex items-center justify-end gap-1 transition-opacity ${
                    isEditing
                      ? 'opacity-100'
                      : 'opacity-100 @[45rem]:opacity-50 @[45rem]:group-hover:opacity-100 @[45rem]:group-focus-within:opacity-100'
                  }`}
                >
                  <button
                    type="button"
                    data-testid={`edit-pane-${pane.id}`}
                    disabled={saving}
                    onClick={(e) => isEditing ? requestSettingsNavigation(closeEditor) : openEdit(pane, e.currentTarget)}
                    aria-label={t('settings.squad.editPaneAria', { name: pane.name })}
                    aria-expanded={isEditing}
                    title={
                      isEditing ? t('settings.squad.closeEditor') : t('settings.squad.editPane')
                    }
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
                    disabled={saving}
                    onClick={() => { setDeleteError(null); setPendingDeletePane(pane); }}
                    aria-label={t('settings.squad.removePaneAria', { name: pane.name })}
                    title={t('settings.squad.removePane')}
                    className="cursor-pointer rounded-md p-1.5 text-[var(--text-muted)] transition hover:bg-rose-500/12 hover:text-rose-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/50 dark:hover:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {/* Inline pending-restart strip (restrained, non-disruptive, narrow-safe) */}
              {needsRestart && !isEditing && (
                <div
                  data-testid={`squad-pane-restart-bar-${pane.id}`}
                  role="status"
                  className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-500/20 bg-amber-500/[0.06] px-4 py-2 text-[0.6875rem] text-amber-800 dark:border-amber-400/20 dark:bg-amber-400/[0.07] dark:text-amber-200"
                >
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                    {status === 'working'
                      ? t('settings.squad.needsRestartWorkingNotice')
                      : justSavedPaneId === pane.id && (status === 'idle' || status === 'done')
                        ? t('settings.squad.needsRestartSavedIdleNotice')
                        : t('settings.squad.needsRestartNotice')}
                  </span>
                  <button
                    type="button"
                    data-testid={`squad-pane-restart-${pane.id}`}
                    disabled={Boolean(pendingPaneAction)}
                    onClick={() => {
                      if (justSavedPaneId === pane.id) setJustSavedPaneId(null);
                      void paneAction(pane.id, 'restart');
                    }}
                    className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-[0.6875rem] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/50 disabled:cursor-wait disabled:opacity-50 ${
                      status === 'working'
                        ? 'border border-amber-500/35 bg-[var(--bg-surface)] text-amber-800 hover:bg-amber-500/12 dark:text-amber-200'
                        : 'border border-amber-500/40 bg-amber-500/15 text-amber-900 hover:bg-amber-500/25 dark:text-amber-100'
                    }`}
                  >
                    <RotateCw
                      className={`h-3 w-3 shrink-0 ${pendingPaneAction === 'restart' ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                    <span>
                      {pendingPaneAction === 'restart'
                        ? t('settings.squad.restarting')
                        : justSavedPaneId === pane.id && (status === 'idle' || status === 'done')
                          ? t('settings.squad.restartNow')
                          : t('settings.squad.restartToApply')}
                    </span>
                  </button>
                </div>
              )}

              {/* Inline Accordion Editor directly under the clicked pane row */}
              {isEditing && (
                <div className="border-t border-[var(--border-subtle)]">
                  <PaneInlineEditor
                    mode="edit"
                    existingPanes={orderedPanes}
                    form={form}
                    setForm={setForm}
                    adapters={orderedAdapters}
                    pinnedAdapterIds={adapterPreferences.pinnedIds}
                    advancedOpen={advancedOpen}
                    setAdvancedOpen={setAdvancedOpen}
                    formError={displayedFormError}
                    envError={envErrorMessage}
                    envInputRef={envInputRef}
                    onEnvTextChange={handleEnvTextChange}
                    saving={saving}
                    onSubmit={handleSave}
                    onCancel={() => requestSettingsNavigation(closeEditor)}
                  />
                </div>
              )}
            </div>
          );
        })}

        {orderedPanes.length === 0 && editingPaneId !== 'new' && (
          <div className="px-4 py-6 text-center text-xs text-[var(--text-muted)]">
            {t('settings.squad.emptyPrefix')} <strong>{t('settings.squad.addPane')}</strong>{' '}
            {t('settings.squad.emptySuffix')}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(pendingDeletePane)}
        title={t('settings.squad.deleteDialogTitle')}
        description={
          pendingDeletePane
            ? [t('settings.squad.deleteDialogDesc', {
                name: pendingDeletePane.name,
                role: getRoleLabel(pendingDeletePane.role, locale),
              }), deleteError].filter(Boolean).join(' ')
            : ''
        }
        confirmLabel={t('settings.squad.deleteDialogTitle')}
        cancelLabel={t('settings.squad.cancel')}
        busy={deletingPane}
        onConfirm={handleConfirmDeletePane}
        onCancel={() => setPendingDeletePane(null)}
      />
    </section>
  );
}
