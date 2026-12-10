import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  BellRing,
  CheckCircle2,
  Loader2,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import {
  ALERT_KINDS,
  WEBHOOK_TEMPLATES,
  maskSensitiveWebhookUrl,
  validateWebhookUrl,
  type AlertKind,
  type CreateWebhookRequest,
  type TestWebhookResponse,
  type UpdateWebhookRequest,
  type WebhookTarget,
  type WebhookTemplate,
} from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { Switch } from '../common/Switch';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { useSettingsDraftGuard } from './useSettingsDraftGuard';
import { settingsToolbarClass, settingsToolbarEndClass } from './settingsStyles';

interface WebhookFormDraft {
  editingId: string | null;
  hasExistingSecret: boolean;
  originalMaskedUrl: string;
  name: string;
  url: string;
  template: WebhookTemplate;
  chatId: string;
  workspaceId: string;
  alertKinds: AlertKind[];
  secret: string;
  clearSecret: boolean;
  allowPrivateHost: boolean;
  enabled: boolean;
}

const INPUT_CLASS =
  'w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition focus:border-[var(--accent-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-fg)]/20';

function createEmptyDraft(): WebhookFormDraft {
  return {
    editingId: null,
    hasExistingSecret: false,
    originalMaskedUrl: '',
    name: '',
    url: '',
    template: 'generic',
    chatId: '',
    workspaceId: '',
    alertKinds: [...ALERT_KINDS],
    secret: '',
    clearSecret: false,
    allowPrivateHost: false,
    enabled: true,
  };
}

function createDraftFromTarget(target: WebhookTarget): WebhookFormDraft {
  const maskedUrl = maskSensitiveWebhookUrl(target.url);
  return {
    editingId: target.id,
    hasExistingSecret: target.hasSecret,
    originalMaskedUrl: maskedUrl,
    name: target.name,
    url: maskedUrl,
    template: target.template,
    chatId: target.chatId ?? '',
    workspaceId: target.workspaceId ?? '',
    alertKinds: target.alertKinds.length > 0 ? [...target.alertKinds] : [...ALERT_KINDS],
    secret: '',
    clearSecret: false,
    allowPrivateHost: target.allowPrivateHost,
    enabled: target.enabled,
  };
}

export function WebhooksSection() {
  const { t } = useI18n();
  const webhooks = useAppStore((s) => s.webhooks);
  const webhooksLoading = useAppStore((s) => s.webhooksLoading);
  const workspaces = useAppStore((s) => s.workspaces);
  const daemonUrl = useAppStore((s) => s.daemonUrl);
  const authToken = useAppStore((s) => s.authToken);
  const activeMachineId = useAppStore((s) => s.activeMachineId);
  const fetchWebhooks = useAppStore((s) => s.fetchWebhooks);
  const createWebhook = useAppStore((s) => s.createWebhook);
  const updateWebhook = useAppStore((s) => s.updateWebhook);
  const deleteWebhook = useAppStore((s) => s.deleteWebhook);
  const testWebhook = useAppStore((s) => s.testWebhook);

  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<WebhookFormDraft | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TestWebhookResponse>>({});
  const [deleteTarget, setDeleteTarget] = useState<WebhookTarget | null>(null);
  const targetConnectionKey = `${daemonUrl}|${authToken}|${activeMachineId}`;
  const prevConnectionKeyRef = useRef(targetConnectionKey);

  useSettingsDraftGuard(draft !== null, () => {
    setDraft(null);
    setFormError(null);
  });

  useEffect(() => {
    if (prevConnectionKeyRef.current !== targetConnectionKey) {
      prevConnectionKeyRef.current = targetConnectionKey;
      setDraft(null);
      setFormError(null);
      setTestResults({});
      setDeleteTarget(null);
    }
    let active = true;
    fetchWebhooks()
      .then(() => {
        if (active) setLoadError(null);
      })
      .catch(() => {
        if (active) setLoadError(t('settings.webhooks.loadError'));
      });
    return () => {
      active = false;
    };
  }, [fetchWebhooks, targetConnectionKey, t]);

  const workspaceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const ws of workspaces) {
      map.set(ws.id, ws.name);
    }
    return map;
  }, [workspaces]);

  const handleRefresh = async () => {
    try {
      await fetchWebhooks();
      setLoadError(null);
    } catch {
      setLoadError(t('settings.webhooks.loadError'));
    }
  };

  const openAddForm = () => {
    setFormError(null);
    setDraft(createEmptyDraft());
  };

  const openEditForm = (target: WebhookTarget) => {
    setFormError(null);
    setDraft(createDraftFromTarget(target));
  };

  const toggleAlertKind = (kind: AlertKind) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const exists = prev.alertKinds.includes(kind);
      const nextKinds = exists
        ? prev.alertKinds.filter((k) => k !== kind)
        : [...prev.alertKinds, kind];
      return { ...prev, alertKinds: nextKinds };
    });
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft) return;

    const trimmedName = draft.name.trim();
    const trimmedUrl = draft.url.trim();
    const trimmedChatId = draft.chatId.trim();

    if (!trimmedName) {
      setFormError(t('settings.requiredField'));
      return;
    }

    const keepExistingUrlInEdit = Boolean(
      draft.editingId && (trimmedUrl === '' || trimmedUrl === draft.originalMaskedUrl),
    );
    if (!keepExistingUrlInEdit) {
      const urlCheck = validateWebhookUrl(trimmedUrl, {
        allowPrivateHost: draft.allowPrivateHost,
      });
      if (!urlCheck.ok) {
        setFormError(urlCheck.errors[0] ?? t('settings.saveError'));
        return;
      }
    }

    if (draft.template === 'telegram' && !trimmedChatId) {
      setFormError(t('settings.webhooks.fieldChatIdHint'));
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      if (draft.editingId) {
        const payload: UpdateWebhookRequest = {
          name: trimmedName,
          ...(!keepExistingUrlInEdit ? { url: trimmedUrl } : {}),
          template: draft.template,
          enabled: draft.enabled,
          alertKinds: draft.alertKinds,
          workspaceId: draft.workspaceId ? draft.workspaceId : null,
          chatId: draft.template === 'telegram' ? trimmedChatId : null,
          allowPrivateHost: draft.allowPrivateHost,
        };
        if (draft.clearSecret) {
          payload.secret = null;
        } else if (draft.secret.trim().length > 0) {
          payload.secret = draft.secret.trim();
        }
        await updateWebhook(draft.editingId, payload);
      } else {
        const payload: CreateWebhookRequest = {
          name: trimmedName,
          url: trimmedUrl,
          template: draft.template,
          enabled: draft.enabled,
          alertKinds: draft.alertKinds,
          ...(draft.workspaceId ? { workspaceId: draft.workspaceId } : {}),
          ...(draft.template === 'telegram' ? { chatId: trimmedChatId } : {}),
          allowPrivateHost: draft.allowPrivateHost,
          ...(draft.secret.trim().length > 0 ? { secret: draft.secret.trim() } : {}),
        };
        await createWebhook(payload);
      }
      setDraft(null);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t('settings.saveError'));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (target: WebhookTarget, enabled: boolean) => {
    setTogglingId(target.id);
    try {
      await updateWebhook(target.id, { enabled });
    } catch {
      // handled cleanly without breaking UI state
    } finally {
      setTogglingId(null);
    }
  };

  const handleTest = async (target: WebhookTarget) => {
    setTestingId(target.id);
    try {
      const result = await testWebhook(target.id);
      setTestResults((prev) => ({ ...prev, [target.id]: result }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [target.id]: {
          ok: false,
          latencyMs: 0,
          error: err instanceof Error ? err.message : t('settings.saveError'),
        },
      }));
    } finally {
      setTestingId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const id = deleteTarget.id;
    setDeleteTarget(null);
    try {
      await deleteWebhook(id);
      if (draft?.editingId === id) {
        setDraft(null);
      }
    } catch {
      // keep existing list if delete failed
    }
  };

  const formatAlertKindsSummary = (kinds: readonly AlertKind[]) => {
    if (kinds.length === 0 || kinds.length >= ALERT_KINDS.length) {
      return t('settings.webhooks.allAlerts');
    }
    if (kinds.length <= 2) {
      return kinds.map((k) => t(`settings.webhooks.alertKind.${k}`)).join(' · ');
    }
    return t('settings.webhooks.selectedAlertsCount', { count: kinds.length });
  };

  return (
    <section
      id="settings-webhooks"
      data-testid="webhooks-section"
      className="space-y-4"
    >
      {/* Header */}
      <div className="min-w-0">
        <h2 className="text-sm font-semibold text-[var(--text-primary)]">
          {t('settings.webhooks.title')}
        </h2>
        <p className="mt-0.5 text-xs text-[var(--text-muted)]">
          {t('settings.webhooks.subtitle')}
        </p>
      </div>

      <div className={settingsToolbarClass}>
        <div className={settingsToolbarEndClass}>
          <button
            type="button"
            data-testid="webhook-refresh-button"
            onClick={handleRefresh}
            disabled={webhooksLoading}
            className="focus-ring inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${webhooksLoading ? 'animate-spin' : ''}`} />
            <span>{t('settings.webhooks.refreshButton')}</span>
          </button>
          <button
            type="button"
            data-testid="webhook-add-button"
            onClick={openAddForm}
            className="focus-ring inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white transition hover:opacity-90"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t('settings.webhooks.addButton')}</span>
          </button>
        </div>
      </div>

      {loadError && webhooks.length === 0 && (
        <div
          data-testid="webhooks-load-error"
          className="flex items-center gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span>{loadError}</span>
        </div>
      )}

      {/* Add / Edit Form */}
      {draft && (
        <form
          data-testid="webhook-form"
          onSubmit={handleSubmit}
          className="space-y-4 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-[var(--text-primary)]">
              {draft.editingId
                ? t('settings.webhooks.formEditTitle')
                : t('settings.webhooks.formAddTitle')}
            </h3>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                {t('settings.webhooks.fieldName')}
              </label>
              <input
                type="text"
                data-testid="webhook-form-name"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder={t('settings.webhooks.fieldNamePlaceholder')}
                className={INPUT_CLASS}
                required
              />
            </div>

            <div>
              <label className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                {t('settings.webhooks.fieldTemplate')}
              </label>
              <select
                data-testid="webhook-form-template"
                value={draft.template}
                onChange={(e) =>
                  setDraft({ ...draft, template: e.target.value as WebhookTemplate })
                }
                className={INPUT_CLASS}
              >
                {WEBHOOK_TEMPLATES.map((tpl) => (
                  <option key={tpl} value={tpl}>
                    {t(`settings.webhooks.template.${tpl}`)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
              {t('settings.webhooks.fieldUrl')}
            </label>
            <input
              type="text"
              data-testid="webhook-form-url"
              value={draft.url}
              onChange={(e) => setDraft({ ...draft, url: e.target.value })}
              placeholder={t(`settings.webhooks.fieldUrlPlaceholder.${draft.template}`)}
              className={`font-mono-code ${INPUT_CLASS}`}
              required={!draft.editingId}
            />
            {draft.editingId && (
              <p className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">
                {t('settings.webhooks.fieldUrlKeepHint')}
              </p>
            )}
          </div>

          {draft.template === 'telegram' && (
            <div>
              <label className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                {t('settings.webhooks.fieldChatId')}
              </label>
              <input
                type="text"
                data-testid="webhook-form-chat-id"
                value={draft.chatId}
                onChange={(e) => setDraft({ ...draft, chatId: e.target.value })}
                placeholder={t('settings.webhooks.fieldChatIdPlaceholder')}
                className={`font-mono-code ${INPUT_CLASS}`}
                required
              />
              <p className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">
                {t('settings.webhooks.fieldChatIdHint')}
              </p>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                {t('settings.webhooks.fieldWorkspace')}
              </label>
              <select
                data-testid="webhook-form-workspace"
                value={draft.workspaceId}
                onChange={(e) => setDraft({ ...draft, workspaceId: e.target.value })}
                className={INPUT_CLASS}
              >
                <option value="">{t('settings.webhooks.scopeGlobal')}</option>
                {workspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                {t('settings.webhooks.fieldSecret')}
              </label>
              <input
                type="password"
                autoComplete="new-password"
                data-testid="webhook-form-secret"
                disabled={draft.clearSecret}
                value={draft.secret}
                onChange={(e) => setDraft({ ...draft, secret: e.target.value })}
                placeholder={
                  draft.editingId && draft.hasExistingSecret
                    ? t('settings.webhooks.fieldSecretPlaceholderKeep')
                    : t('settings.webhooks.fieldSecretPlaceholderNew')
                }
                className={`font-mono-code ${INPUT_CLASS} disabled:opacity-50`}
              />
              <p className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">
                {t('settings.webhooks.fieldSecretHint')}
              </p>
              {draft.editingId && draft.hasExistingSecret && (
                <label className="mt-1.5 inline-flex cursor-pointer items-center gap-1.5 text-[0.6875rem] text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    data-testid="webhook-form-clear-secret"
                    checked={draft.clearSecret}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        clearSecret: e.target.checked,
                        secret: e.target.checked ? '' : draft.secret,
                      })
                    }
                    className="h-3.5 w-3.5 rounded border-[var(--border-default)]"
                  />
                  <span>{t('settings.webhooks.clearSecret')}</span>
                </label>
              )}
            </div>
          </div>

          {/* Alert Kinds Multi-select */}
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                {t('settings.webhooks.fieldAlertKinds')}
              </span>
              <button
                type="button"
                data-testid="webhook-form-select-all-alerts"
                onClick={() => setDraft({ ...draft, alertKinds: [...ALERT_KINDS] })}
                className="cursor-pointer text-[0.6875rem] font-medium text-[var(--accent-fg)] hover:underline"
              >
                {t('settings.webhooks.selectAllAlerts')}
              </button>
            </div>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
              {ALERT_KINDS.map((kind) => {
                const checked = draft.alertKinds.includes(kind);
                return (
                  <label
                    key={kind}
                    className="flex cursor-pointer items-center gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-2.5 py-1.5 text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)]"
                  >
                    <input
                      type="checkbox"
                      data-testid={`webhook-form-alert-kind-${kind}`}
                      checked={checked}
                      onChange={() => toggleAlertKind(kind)}
                      className="h-3.5 w-3.5 shrink-0 rounded border-[var(--border-default)]"
                    />
                    <span className="truncate">{t(`settings.webhooks.alertKind.${kind}`)}</span>
                  </label>
                );
              })}
            </div>
          </div>

          {/* Security & Enable Switches */}
          <div className="grid grid-cols-1 gap-3 border-t border-[var(--border-subtle)] pt-3 sm:grid-cols-2">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-medium text-[var(--text-primary)]">
                  {t('settings.webhooks.allowPrivateHost')}
                </div>
                <p className="mt-0.5 text-[0.6875rem] leading-relaxed text-[var(--text-muted)]">
                  {t('settings.webhooks.allowPrivateHostHint')}
                </p>
              </div>
              <Switch
                checked={draft.allowPrivateHost}
                onChange={(checked) => setDraft({ ...draft, allowPrivateHost: checked })}
                data-testid="webhook-form-allow-private-host"
                aria-label={t('settings.webhooks.allowPrivateHost')}
                size="sm"
              />
            </div>

            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-medium text-[var(--text-primary)]">
                  {t('settings.webhooks.fieldEnabled')}
                </div>
                <p className="mt-0.5 text-[0.6875rem] leading-relaxed text-[var(--text-muted)]">
                  {t('settings.webhooks.fieldEnabledHint')}
                </p>
              </div>
              <Switch
                checked={draft.enabled}
                onChange={(checked) => setDraft({ ...draft, enabled: checked })}
                data-testid="webhook-form-enabled"
                aria-label={t('settings.webhooks.fieldEnabled')}
                size="sm"
              />
            </div>
          </div>

          {formError && (
            <div
              data-testid="webhook-form-error"
              className="flex items-center gap-2 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400"
            >
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{formError}</span>
            </div>
          )}

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              data-testid="webhook-form-cancel"
              onClick={() => {
                setDraft(null);
                setFormError(null);
              }}
              className="focus-ring cursor-pointer rounded-md border border-[var(--border-default)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            >
              {t('settings.webhooks.cancel')}
            </button>
            <button
              type="submit"
              data-testid="webhook-form-submit"
              disabled={saving}
              className="focus-ring inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white transition hover:opacity-90 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>
                {saving
                  ? t('settings.webhooks.saving')
                  : draft.editingId
                    ? t('settings.webhooks.saveSubmit')
                    : t('settings.webhooks.createSubmit')}
              </span>
            </button>
          </div>
        </form>
      )}

      {/* Webhook List */}
      {webhooks.length === 0 ? (
        <div
          data-testid="webhooks-empty-state"
          className="rounded-xl border border-dashed border-[var(--border-default)] bg-[var(--bg-surface)]/50 px-5 py-8 text-center"
        >
          <BellRing className="mx-auto h-6 w-6 text-[var(--text-faint)]" aria-hidden="true" />
          <div className="mt-2 text-xs font-medium text-[var(--text-primary)]">
            {t('settings.webhooks.emptyTitle')}
          </div>
          <p className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">
            {t('settings.webhooks.emptyDesc')}
          </p>
        </div>
      ) : (
        <div data-testid="webhooks-list" className="space-y-2.5">
          {webhooks.map((target) => {
            const testResult = testResults[target.id];
            const scopeLabel = target.workspaceId
              ? workspaceNameById.get(target.workspaceId) ?? target.workspaceId
              : t('settings.webhooks.scopeGlobal');
            const isTesting = testingId === target.id;
            const isToggling = togglingId === target.id;
            const lastStatusOk =
              target.lastStatus !== undefined && target.lastStatus >= 200 && target.lastStatus < 300;

            return (
              <div
                key={target.id}
                data-testid={`webhook-item-${target.id}`}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-semibold text-[var(--text-primary)]">
                        {target.name}
                      </span>
                      <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-secondary)]">
                        {t(`settings.webhooks.template.${target.template}`)}
                      </span>
                      <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] text-[var(--text-muted)]">
                        {scopeLabel}
                      </span>
                      {target.hasSecret && (
                        <span
                          data-testid={`webhook-signed-badge-${target.id}`}
                          className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[0.625rem] font-medium text-emerald-600 dark:text-emerald-400"
                        >
                          <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                          {t('settings.webhooks.badgeSigned')}
                        </span>
                      )}
                      {target.allowPrivateHost && (
                        <span className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[0.625rem] font-medium text-amber-600 dark:text-amber-400">
                          <ShieldAlert className="h-2.5 w-2.5" aria-hidden="true" />
                          {t('settings.webhooks.badgePrivateHost')}
                        </span>
                      )}
                      {!target.enabled && (
                        <span className="rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[0.625rem] text-[var(--text-faint)]">
                          {t('settings.webhooks.badgeDisabled')}
                        </span>
                      )}
                    </div>

                    <div className="font-mono-code truncate text-[0.6875rem] text-[var(--text-muted)]">
                      {maskSensitiveWebhookUrl(target.url)}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.6875rem] text-[var(--text-muted)]">
                      <span>{formatAlertKindsSummary(target.alertKinds)}</span>
                      {target.lastStatus !== undefined ? (
                        <span
                          data-testid={`webhook-last-status-${target.id}`}
                          className={
                            lastStatusOk
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-rose-600 dark:text-rose-400'
                          }
                        >
                          {t(
                            lastStatusOk
                              ? 'settings.webhooks.lastStatusOk'
                              : 'settings.webhooks.lastStatusErr',
                            { status: target.lastStatus },
                          )}
                        </span>
                      ) : !target.lastError ? (
                        <span>{t('settings.webhooks.neverDelivered')}</span>
                      ) : null}
                      {target.lastDeliveredAt && (
                        <span>
                          {t('settings.webhooks.lastDeliveredAt', {
                            time: target.lastDeliveredAt.slice(0, 19).replace('T', ' '),
                          })}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <Switch
                      checked={target.enabled}
                      disabled={isToggling}
                      onChange={(checked) => handleToggleEnabled(target, checked)}
                      data-testid={`webhook-toggle-${target.id}`}
                      aria-label={t('settings.webhooks.toggleAria', { name: target.name })}
                      size="sm"
                    />
                    <button
                      type="button"
                      data-testid={`webhook-test-${target.id}`}
                      disabled={isTesting}
                      onClick={() => handleTest(target)}
                      className="focus-ring inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--border-default)] px-2 py-1 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-50"
                    >
                      {isTesting ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Send className="h-3 w-3" />
                      )}
                      <span>
                        {isTesting
                          ? t('settings.webhooks.testing')
                          : t('settings.webhooks.testButton')}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-testid={`webhook-edit-${target.id}`}
                      onClick={() => openEditForm(target)}
                      aria-label={t('settings.webhooks.editButton')}
                      className="focus-ring inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--border-default)] px-2 py-1 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                    >
                      <Pencil className="h-3 w-3" />
                      <span>{t('settings.webhooks.editButton')}</span>
                    </button>
                    <button
                      type="button"
                      data-testid={`webhook-delete-${target.id}`}
                      onClick={() => setDeleteTarget(target)}
                      aria-label={t('settings.webhooks.deleteButton')}
                      className="focus-ring inline-flex cursor-pointer items-center rounded-md border border-[var(--border-default)] p-1 text-[var(--text-muted)] transition hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {target.lastError && (
                  <div
                    data-testid={`webhook-last-error-${target.id}`}
                    className="mt-2 flex items-center gap-1.5 rounded-md border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 text-[0.6875rem] text-rose-600 dark:text-rose-400"
                  >
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0 break-all">{target.lastError}</span>
                  </div>
                )}

                {testResult && (
                  <div
                    data-testid={`webhook-test-result-${target.id}`}
                    className={`mt-2 flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[0.6875rem] ${
                      testResult.ok
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                        : 'border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-400'
                    }`}
                  >
                    {testResult.ok ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span>
                      {testResult.ok
                        ? t('settings.webhooks.testOk', {
                            status: testResult.statusCode ?? 200,
                            ms: testResult.latencyMs,
                          })
                        : t('settings.webhooks.testFailed', {
                            error: testResult.error ?? `HTTP ${testResult.statusCode ?? 'error'}`,
                          })}
                    </span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        title={t('settings.webhooks.deleteDialogTitle')}
        description={t('settings.webhooks.deleteDialogDesc', {
          name: deleteTarget?.name ?? '',
        })}
        confirmLabel={t('settings.webhooks.deleteButton')}
        cancelLabel={t('settings.webhooks.cancel')}
        destructive
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </section>
  );
}
