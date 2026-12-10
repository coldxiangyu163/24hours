import { useEffect, useEffectEvent, useId, useRef, useState, type FormEvent, type RefObject } from 'react';
import { shallow } from 'zustand/shallow';
import { ChevronRight, FolderGit2, Pencil, Plus, RotateCw, Save, Trash2, X, Zap } from 'lucide-react';
import {
  PANE_PERMISSION_SCOPES,
  PANE_ROLES,
  getAdapterPreset,
  resolveDefaultRoleSystemPrompt,
  type PaneConfig,
  type PanePermissionScope,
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
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { EmptyState } from '../ui/empty-state';
import { Field } from '../ui/field';
import { Input, Textarea } from '../ui/input';
import { Select, type SelectOption } from '../ui/listbox';
import { Notice } from '../ui/notice';
import { PageHeader } from '../ui/page-header';
import { Switch } from '../ui/switch';
import { Tooltip } from '../ui/tooltip';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { useSettingsDraftGuard } from './useSettingsDraftGuard';
import { settingsToolbarClass, settingsToolbarEndClass } from './settingsStyles';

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
  systemPrompt: '',
};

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

  const roleOptions: SelectOption<PaneRole>[] = PANE_ROLES.map((r) => ({
    value: r,
    label: `${getRoleLabel(r, locale)} (${ROLE_META[r].shortLabel})`,
  }));
  const scopeOptions: SelectOption<PanePermissionScope>[] = PANE_PERMISSION_SCOPES.map((s) => ({
    value: s,
    label: getPermissionScopeLabel(s, locale),
  }));

  return (
    <form
      data-testid="pane-editor-form"
      onSubmit={onSubmit}
      aria-busy={saving}
      className="border-l-2 border-l-[var(--border-strong)] bg-[var(--bg-elevated)]/45 px-4 py-4"
    >
      <fieldset disabled={saving} className="min-w-0 space-y-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-13 font-semibold [overflow-wrap:anywhere] text-[var(--text-primary)]">
          {mode === 'new'
            ? t('settings.squad.editorNewTitle')
            : t('settings.squad.editorEditTitle', {
                name: form.name || t('settings.squad.untitled'),
              })}
        </h2>
        <Button size="sm" iconOnly onClick={onCancel} aria-label={t('settings.squad.closePaneEditor')}>
          <X aria-hidden="true" />
        </Button>
      </div>

      {formError && (
        <Notice tone="danger" data-testid="pane-form-error" className="[overflow-wrap:anywhere]">
          {formError}
        </Notice>
      )}

      {/* Basics */}
      <div className="space-y-3">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-3">
          <Field id="pane-edit-name" label={t('settings.squad.fieldName')}>
            <Input
              size="lg"
              autoFocus
              type="text"
              required
              data-testid="pane-form-name"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder={t('settings.squad.fieldNamePlaceholder')}
            />
          </Field>

          <Field label={t('settings.squad.fieldRole')}>
            <Select
              size="lg"
              disabled={mode !== 'new'}
              value={form.role}
              options={roleOptions}
              onChange={(nextRole) => {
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
            />
          </Field>

          {/* CliAdapterPicker、ModelCombobox 不读 Field 的上下文，id 显式传给两边 */}
          <Field id="pane-edit-adapter" label={t('settings.squad.fieldAdapter')}>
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
          </Field>
        </div>

        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-3">
          <Field id={modelFieldId} label={modelLabel}>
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
          </Field>

          <Field label={t('settings.squad.fieldPermissionScope')}>
            <Select
              size="lg"
              data-testid="pane-form-permission-scope"
              value={form.permissionScope}
              options={scopeOptions}
              onChange={(nextScope) => {
                setForm({
                  ...form,
                  permissionScope: nextScope,
                  ...(nextScope === 'read-only' ? { autoApprove: false } : {}),
                });
              }}
            />
          </Field>

          <Field label={t('settings.squad.fieldTabGroup')}>
            <Input
              size="lg"
              type="text"
              maxLength={64}
              data-testid="pane-form-tab"
              value={form.tab}
              onChange={(e) => setForm({ ...form, tab: e.target.value })}
              placeholder={t('settings.squad.fieldTabPlaceholder')}
            />
          </Field>
        </div>

        {/* Unified Switch toggles */}
        <div className="grid grid-cols-1 gap-2.5 pt-1 @[26rem]:grid-cols-2">
          <Card density="compact">
            <Field
              layout="row"
              label={t('settings.squad.autoRestart')}
              description={t('settings.squad.autoRestartHint')}
            >
              <Switch
                size="sm"
                checked={form.autoRestart}
                onChange={(checked) => setForm({ ...form, autoRestart: checked })}
              />
            </Field>
          </Card>

          <Card density="compact">
            <Field
              layout="row"
              label={t('settings.squad.persistent')}
              description={t('settings.squad.persistentHint')}
            >
              <Switch
                size="sm"
                checked={form.persistent}
                onChange={(checked) => setForm({ ...form, persistent: checked })}
              />
            </Field>
          </Card>

          {/* 免审批是有风险的开关：打开时卡片顶部画 warn 状态条，图标跟着换成 warn 色 */}
          <Card density="compact" tone={autoApproveChecked ? 'warn' : undefined} className="@[26rem]:col-span-2">
            <Field
              layout="row"
              label={
                <span className="inline-flex items-center gap-1.5">
                  <Zap
                    className={`size-3.5 shrink-0 ${
                      autoApproveChecked ? 'text-[var(--warn-fg)]' : 'text-[var(--text-muted)]'
                    }`}
                    aria-hidden="true"
                  />
                  <span>{t('settings.squad.autoApprove')}</span>
                </span>
              }
              description={
                <span data-testid="pane-form-auto-approve-hint" className="[overflow-wrap:anywhere]">
                  {autoApproveHint}
                </span>
              }
            >
              <Switch
                size="sm"
                data-testid="pane-form-auto-approve"
                checked={autoApproveChecked}
                disabled={autoApproveDisabled}
                onChange={(checked) => {
                  if (!autoApproveDisabled) {
                    setForm({ ...form, autoApprove: checked });
                  }
                }}
              />
            </Field>
          </Card>
        </div>
      </div>

      {/* Collapsible Advanced Section */}
      <div className="border-t border-[var(--border-subtle)] pt-3">
        <button
          type="button"
          data-testid="pane-form-advanced-toggle"
          aria-expanded={advancedOpen}
          aria-controls="pane-editor-advanced"
          onClick={() => setAdvancedOpen(!advancedOpen)}
          className="focus-ring inline-flex cursor-pointer flex-wrap items-center gap-x-1.5 gap-y-1 rounded-md text-left text-12 font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
        >
          <ChevronRight
            aria-hidden="true"
            className={`size-3.5 text-[var(--text-muted)] transition-transform duration-150 ${
              advancedOpen ? 'rotate-90' : ''
            }`}
          />
          <span>{t('settings.squad.advanced')}</span>
          <span className="font-normal text-[var(--text-muted)]">{t('settings.squad.advancedHint')}</span>
          {advancedConfiguredCount > 0 && (
            <Badge>{t('settings.squad.advancedSetCount', { count: advancedConfiguredCount })}</Badge>
          )}
        </button>

        {advancedOpen && (
          <div id="pane-editor-advanced" className="mt-3 space-y-3">
            <div className="grid grid-cols-1 gap-3 @[26rem]:grid-cols-2">
              <Field label={t('settings.squad.fieldCommand')}>
                <Input
                  size="lg"
                  type="text"
                  value={form.command}
                  onChange={(e) => setForm({ ...form, command: e.target.value })}
                  placeholder={t('settings.squad.adapterDefault')}
                  className="font-mono-code"
                />
              </Field>

              <Field label={t('settings.squad.fieldArgs')}>
                <Input
                  size="lg"
                  type="text"
                  data-testid="pane-form-args"
                  value={form.argsText}
                  onChange={(e) => setForm({ ...form, argsText: e.target.value })}
                  placeholder={t('settings.squad.fieldArgsPlaceholder')}
                  className="font-mono-code"
                />
              </Field>
            </div>

            <Field label={t('settings.squad.fieldCwd')}>
              <Input
                size="lg"
                type="text"
                data-testid="pane-form-cwd"
                value={form.cwd}
                onChange={(e) => setForm({ ...form, cwd: e.target.value })}
                placeholder={t('settings.squad.fieldCwdPlaceholder')}
                className="font-mono-code"
              />
            </Field>

            <Field
              label={t('settings.squad.fieldEnv')}
              error={
                envError ? (
                  <span data-testid="pane-form-env-error" className="[overflow-wrap:anywhere]">
                    {envError}
                  </span>
                ) : undefined
              }
            >
              <Textarea
                ref={envInputRef}
                size="lg"
                rows={3}
                data-testid="pane-form-env"
                value={form.envText}
                onChange={(e) => onEnvTextChange(e.target.value)}
                placeholder={'NODE_ENV=development\nDEBUG=app:*'}
                className="font-mono-code"
              />
            </Field>

            <Field
              label={t('settings.squad.fieldPrompt')}
              description={<span data-testid="pane-form-prompt-hint">{t('settings.squad.fieldPromptHint')}</span>}
            >
              <Textarea
                size="lg"
                rows={3}
                data-testid="pane-form-prompt"
                value={form.systemPrompt}
                onChange={(e) => setForm({ ...form, systemPrompt: e.target.value })}
                placeholder={t('settings.squad.fieldPromptPlaceholder')}
              />
            </Field>
          </div>
        )}
      </div>

      {/* Actions */}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-3">
        <Button size="lg" onClick={onCancel}>
          {t('settings.squad.cancel')}
        </Button>
        <Button variant="tinted" size="lg" type="submit" data-testid="pane-form-submit" disabled={saving}>
          <Save aria-hidden="true" />
          <span>
            {saving
              ? t('settings.squad.saving')
              : mode === 'new'
                ? t('settings.squad.createPane')
                : t('settings.squad.savePane')}
          </span>
        </Button>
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
          systemPrompt: form.systemPrompt.trim() || undefined,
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
          systemPrompt: form.systemPrompt.trim() || null,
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
      <PageHeader
        title={
          <span className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="shrink-0">{t('settings.tab.squad')}</span>
            {/* 窄屏收起侧栏后，在标题旁标出当前工作区 */}
            <Badge
              data-testid="squad-workspace-scope-badge"
              title={activeWorkspace.name}
              className="min-w-0 max-w-full lg:@[46rem]/settings:hidden"
            >
              <FolderGit2 aria-hidden="true" />
              <span className="truncate">{activeWorkspace.name}</span>
            </Badge>
            <Badge className="tabular-nums">
              {orderedPanes.length === 1
                ? t('settings.squad.paneCountSingle', { count: orderedPanes.length })
                : t('settings.squad.paneCountPlural', { count: orderedPanes.length })}
            </Badge>
          </span>
        }
        subtitle={
          <span className="[overflow-wrap:anywhere]">{t('settings.squad.subtitle', { name: activeWorkspace.name })}</span>
        }
      />

      <div className={settingsToolbarClass}>
        <div className={settingsToolbarEndClass}>
          <Button
            variant="tinted"
            size="lg"
            data-testid="add-pane-button"
            ref={addButtonRef}
            disabled={saving}
            onClick={openNew}
          >
            <Plus aria-hidden="true" />
            <span>{t('settings.squad.addPane')}</span>
          </Button>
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
        <div className="hidden bg-[var(--bg-elevated)]/50 px-4 py-2 text-12 font-medium text-[var(--text-muted)] @[45rem]:grid @[45rem]:grid-cols-[minmax(0,1.85fr)_minmax(11.5625rem,1.45fr)_minmax(9.0625rem,1.2fr)_4.75rem_4rem] @[45rem]:gap-3">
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
          const scopeParts: string[] = [getPermissionScopeLabel(pane.permissionScope, locale)];
          if (pane.tab) scopeParts.push(t('settings.squad.tabTag', { tab: pane.tab }));
          if (envCount > 0) scopeParts.push(t('settings.squad.envTag', { count: envCount }));
          const scopeSummary = scopeParts.join(' · ');
          const justSavedIdle = justSavedPaneId === pane.id && (status === 'idle' || status === 'done');

          return (
            <div key={pane.id} data-testid={`squad-pane-${pane.id}`}>
              <div
                className={`group grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 px-4 py-2.5 transition-colors @[45rem]:grid-cols-[minmax(0,1.85fr)_minmax(11.5625rem,1.45fr)_minmax(9.0625rem,1.2fr)_4.75rem_4rem] @[45rem]:items-center @[45rem]:gap-3 ${
                  isEditing
                    ? 'bg-[var(--bg-elevated)]/60'
                    : 'hover:bg-[var(--bg-elevated)]/40'
                }`}
              >
                {/* Col 1: Fixed-width monochrome role chip + Pane Name + 1-line truncated prompt */}
                <div className="col-span-2 flex min-w-0 items-start gap-2.5 @[45rem]:col-span-1 @[45rem]:items-center">
                  <Badge title={getRoleLabel(pane.role, locale)} className="w-10 justify-center font-mono-code">
                    {roleMeta.shortLabel}
                  </Badge>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="truncate text-12 font-semibold text-[var(--text-primary)]">
                        {pane.name}
                      </span>
                      {pane.autoApprove && pane.permissionScope !== 'read-only' && (
                        <Badge
                          tone="warn"
                          data-testid={`squad-pane-auto-approve-${pane.id}`}
                          title={t('settings.squad.autoApproveBadgeTitle')}
                        >
                          <Zap aria-hidden="true" />
                          <span>{t('settings.squad.autoApproveBadge')}</span>
                        </Badge>
                      )}
                      {needsRestart && (
                        <Badge
                          tone="warn"
                          data-testid={`squad-pane-needs-restart-${pane.id}`}
                          title={t('settings.squad.needsRestartBadgeTitle')}
                        >
                          <RotateCw aria-hidden="true" />
                          <span>{t('settings.squad.needsRestartBadge')}</span>
                        </Badge>
                      )}
                    </div>
                    {customPrompt ? (
                      <p className="truncate text-12 text-[var(--text-muted)]" title={customPrompt}>
                        {customPrompt}
                      </p>
                    ) : inheritedDefaultPrompt ? (
                      <p
                        data-testid={`squad-pane-inherited-prompt-${pane.id}`}
                        className="truncate text-12 italic text-[var(--text-faint)]"
                        title={inheritedDefaultPrompt}
                      >
                        {t('settings.squad.inheritedDefaultPrompt')}
                      </p>
                    ) : pane.cwd ? (
                      <p className="font-mono-code truncate text-12 text-[var(--text-faint)]" title={pane.cwd}>
                        {pane.cwd}
                      </p>
                    ) : null}
                  </div>
                </div>

                {/* Col 2: Runtime & Model */}
                <div className="col-span-2 min-w-0 pl-12 @[45rem]:col-span-1 @[45rem]:pl-0">
                  <span
                    data-testid={`squad-pane-runtime-${pane.id}`}
                    className="font-mono-code inline-flex max-w-full items-center gap-1.5 text-12 text-[var(--text-secondary)]"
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
                    className="tabular-nums block truncate text-12 text-[var(--text-muted)]"
                    title={pane.cwd ? `${scopeSummary} · ${pane.cwd}` : scopeSummary}
                  >
                    {scopeSummary}
                  </span>
                </div>

                {/* Col 4: Live Status（颜色取 PANE_STATUS_META，它还没有 tone，暂用它的类名） */}
                <div className="flex min-w-0 items-center pl-12 @[45rem]:pl-0">
                  <span
                    className="inline-flex min-w-0 items-center gap-1.5 text-12 [overflow-wrap:anywhere]"
                    title={shortStatusLabel}
                  >
                    <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${statusMeta.dotClass}`} />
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
                  <Tooltip content={isEditing ? t('settings.squad.closeEditor') : t('settings.squad.editPane')}>
                    <Button
                      size="sm"
                      iconOnly
                      data-testid={`edit-pane-${pane.id}`}
                      disabled={saving}
                      onClick={(e) => isEditing ? requestSettingsNavigation(closeEditor) : openEdit(pane, e.currentTarget)}
                      aria-label={t('settings.squad.editPaneAria', { name: pane.name })}
                      aria-expanded={isEditing}
                    >
                      <Pencil aria-hidden="true" />
                    </Button>
                  </Tooltip>
                  <Tooltip content={t('settings.squad.removePane')}>
                    <Button
                      variant="danger"
                      size="sm"
                      iconOnly
                      data-testid={`delete-pane-${pane.id}`}
                      disabled={saving}
                      onClick={() => { setDeleteError(null); setPendingDeletePane(pane); }}
                      aria-label={t('settings.squad.removePaneAria', { name: pane.name })}
                    >
                      <Trash2 aria-hidden="true" />
                    </Button>
                  </Tooltip>
                </div>
              </div>

              {/* Inline pending-restart notice (restrained, non-disruptive, narrow-safe) */}
              {needsRestart && !isEditing && (
                <Notice
                  tone="warn"
                  data-testid={`squad-pane-restart-bar-${pane.id}`}
                  className="mx-4 mb-2.5 [overflow-wrap:anywhere]"
                  action={
                    <Button
                      variant={justSavedIdle ? 'tinted' : 'secondary'}
                      size="sm"
                      data-testid={`squad-pane-restart-${pane.id}`}
                      disabled={Boolean(pendingPaneAction)}
                      onClick={() => {
                        if (justSavedPaneId === pane.id) setJustSavedPaneId(null);
                        void paneAction(pane.id, 'restart');
                      }}
                    >
                      <RotateCw
                        className={pendingPaneAction === 'restart' ? 'animate-spin' : undefined}
                        aria-hidden="true"
                      />
                      <span>
                        {pendingPaneAction === 'restart'
                          ? t('settings.squad.restarting')
                          : justSavedIdle
                            ? t('settings.squad.restartNow')
                            : t('settings.squad.restartToApply')}
                      </span>
                    </Button>
                  }
                >
                  {status === 'working'
                    ? t('settings.squad.needsRestartWorkingNotice')
                    : justSavedIdle
                      ? t('settings.squad.needsRestartSavedIdleNotice')
                      : t('settings.squad.needsRestartNotice')}
                </Notice>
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
          <EmptyState title={t('settings.squad.emptyTitle')} description={t('settings.squad.emptyHint')} />
        )}
      </div>

      <ConfirmDialog
        destructive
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
