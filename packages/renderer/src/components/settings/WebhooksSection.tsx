import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AddIcon,
  BellRingIcon,
  DeleteIcon,
  EditIcon,
  ErrorIcon,
  LoadingIcon,
  LockIcon,
  RefreshIcon,
  SendIcon,
  ShieldWarningIcon,
  SuccessIcon,
} from '../ui/icons';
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
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, cardClass } from '../ui/card';
import { Checkbox } from '../ui/checkbox';
import { EmptyState } from '../ui/empty-state';
import { Field } from '../ui/field';
import { Input } from '../ui/input';
import { Select } from '../ui/listbox';
import { Notice } from '../ui/notice';
import { PageHeader } from '../ui/page-header';
import { Spinner } from '../ui/spinner';
import { Switch } from '../ui/switch';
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
  const alertKindsLabelId = useId();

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

  const templateOptions = WEBHOOK_TEMPLATES.map((tpl) => ({
    value: tpl,
    label: t(`settings.webhooks.template.${tpl}`),
  }));
  const workspaceOptions = [
    { value: '', label: t('settings.webhooks.scopeGlobal') },
    ...workspaces.map((ws) => ({ value: ws.id, label: ws.name })),
  ];

  return (
    <section
      id="settings-webhooks"
      data-testid="webhooks-section"
      className="space-y-4"
    >
      <PageHeader title={t('settings.webhooks.title')} subtitle={t('settings.webhooks.subtitle')} />

      <div className={settingsToolbarClass}>
        <div className={settingsToolbarEndClass}>
          <Button
            data-testid="webhook-refresh-button"
            onClick={handleRefresh}
            disabled={webhooksLoading}
          >
            {webhooksLoading ? <LoadingIcon className="animate-spin" aria-hidden="true" /> : <RefreshIcon aria-hidden="true" />}
            <span>{t('settings.webhooks.refreshButton')}</span>
          </Button>
          <Button variant="tinted" data-testid="webhook-add-button" onClick={openAddForm}>
            <AddIcon aria-hidden="true" />
            <span>{t('settings.webhooks.addButton')}</span>
          </Button>
        </div>
      </div>

      {loadError && webhooks.length === 0 && (
        <Notice tone="danger" data-testid="webhooks-load-error">
          {loadError}
        </Notice>
      )}

      {/* Add / Edit Form */}
      {draft && (
        <form
          data-testid="webhook-form"
          onSubmit={handleSubmit}
          className={cardClass({}, 'space-y-4')}
        >
          <h3 className="text-13 font-semibold text-[var(--text-primary)]">
            {draft.editingId
              ? t('settings.webhooks.formEditTitle')
              : t('settings.webhooks.formAddTitle')}
          </h3>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label={t('settings.webhooks.fieldName')}>
              <Input
                size="lg"
                type="text"
                data-testid="webhook-form-name"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder={t('settings.webhooks.fieldNamePlaceholder')}
                required
              />
            </Field>

            <Field label={t('settings.webhooks.fieldTemplate')}>
              <Select
                size="lg"
                data-testid="webhook-form-template"
                value={draft.template}
                options={templateOptions}
                onChange={(template) => setDraft({ ...draft, template })}
              />
            </Field>
          </div>

          <Field
            label={t('settings.webhooks.fieldUrl')}
            description={draft.editingId ? t('settings.webhooks.fieldUrlKeepHint') : undefined}
          >
            <Input
              size="lg"
              type="text"
              data-testid="webhook-form-url"
              value={draft.url}
              onChange={(e) => setDraft({ ...draft, url: e.target.value })}
              placeholder={t(`settings.webhooks.fieldUrlPlaceholder.${draft.template}`)}
              className="font-mono-code"
              required={!draft.editingId}
            />
          </Field>

          {draft.template === 'telegram' && (
            <Field label={t('settings.webhooks.fieldChatId')} description={t('settings.webhooks.fieldChatIdHint')}>
              <Input
                size="lg"
                type="text"
                data-testid="webhook-form-chat-id"
                value={draft.chatId}
                onChange={(e) => setDraft({ ...draft, chatId: e.target.value })}
                placeholder={t('settings.webhooks.fieldChatIdPlaceholder')}
                className="font-mono-code"
                required
              />
            </Field>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label={t('settings.webhooks.fieldWorkspace')}>
              <Select
                size="lg"
                data-testid="webhook-form-workspace"
                value={draft.workspaceId}
                options={workspaceOptions}
                onChange={(workspaceId) => setDraft({ ...draft, workspaceId })}
              />
            </Field>

            <div className="flex flex-col gap-2">
              <Field label={t('settings.webhooks.fieldSecret')} description={t('settings.webhooks.fieldSecretHint')}>
                <Input
                  size="lg"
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
                  className="font-mono-code"
                />
              </Field>
              {/* 复选框放在 Field 外：Field 的 id 只交给密钥输入框 */}
              {draft.editingId && draft.hasExistingSecret && (
                <Checkbox
                  data-testid="webhook-form-clear-secret"
                  checked={draft.clearSecret}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      clearSecret: e.target.checked,
                      secret: e.target.checked ? '' : draft.secret,
                    })
                  }
                >
                  {t('settings.webhooks.clearSecret')}
                </Checkbox>
              )}
            </div>
          </div>

          {/* Alert Kinds Multi-select */}
          <div className="min-w-0">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span id={alertKindsLabelId} className="text-13 font-medium text-[var(--text-primary)]">
                {t('settings.webhooks.fieldAlertKinds')}
              </span>
              <Button
                size="sm"
                data-testid="webhook-form-select-all-alerts"
                onClick={() => setDraft({ ...draft, alertKinds: [...ALERT_KINDS] })}
              >
                {t('settings.webhooks.selectAllAlerts')}
              </Button>
            </div>
            <div role="group" aria-labelledby={alertKindsLabelId} className="grid grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-3">
              {ALERT_KINDS.map((kind) => (
                <Checkbox
                  key={kind}
                  data-testid={`webhook-form-alert-kind-${kind}`}
                  checked={draft.alertKinds.includes(kind)}
                  onChange={() => toggleAlertKind(kind)}
                >
                  {t(`settings.webhooks.alertKind.${kind}`)}
                </Checkbox>
              ))}
            </div>
          </div>

          {/* Security & Enable Switches */}
          <div className="grid grid-cols-1 gap-4 border-t border-[var(--border-subtle)] pt-3 sm:grid-cols-2">
            <Field
              layout="row"
              label={t('settings.webhooks.allowPrivateHost')}
              description={t('settings.webhooks.allowPrivateHostHint')}
            >
              <Switch
                checked={draft.allowPrivateHost}
                onChange={(checked) => setDraft({ ...draft, allowPrivateHost: checked })}
                data-testid="webhook-form-allow-private-host"
              />
            </Field>

            <Field
              layout="row"
              label={t('settings.webhooks.fieldEnabled')}
              description={t('settings.webhooks.fieldEnabledHint')}
            >
              <Switch
                checked={draft.enabled}
                onChange={(checked) => setDraft({ ...draft, enabled: checked })}
                data-testid="webhook-form-enabled"
              />
            </Field>
          </div>

          {formError && (
            <Notice tone="danger" data-testid="webhook-form-error">
              {formError}
            </Notice>
          )}

          <div className="flex items-center justify-end gap-2">
            <Button
              size="lg"
              data-testid="webhook-form-cancel"
              onClick={() => {
                setDraft(null);
                setFormError(null);
              }}
            >
              {t('settings.webhooks.cancel')}
            </Button>
            <Button
              variant="tinted"
              size="lg"
              type="submit"
              data-testid="webhook-form-submit"
              disabled={saving}
            >
              {saving && <Spinner aria-hidden="true" />}
              <span>
                {saving
                  ? t('settings.webhooks.saving')
                  : draft.editingId
                    ? t('settings.webhooks.saveSubmit')
                    : t('settings.webhooks.createSubmit')}
              </span>
            </Button>
          </div>
        </form>
      )}

      {/* Webhook List */}
      {webhooks.length === 0 ? (
        <EmptyState
          data-testid="webhooks-empty-state"
          icon={<BellRingIcon />}
          title={t('settings.webhooks.emptyTitle')}
          description={t('settings.webhooks.emptyDesc')}
        />
      ) : (
        <div data-testid="webhooks-list" className="space-y-2">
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
              <Card key={target.id} density="compact" data-testid={`webhook-item-${target.id}`}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-12 font-semibold text-[var(--text-primary)]">
                        {target.name}
                      </span>
                      <Badge>{t(`settings.webhooks.template.${target.template}`)}</Badge>
                      <Badge>{scopeLabel}</Badge>
                      {target.hasSecret && (
                        <Badge tone="ok" data-testid={`webhook-signed-badge-${target.id}`}>
                          <LockIcon aria-hidden="true" />
                          {t('settings.webhooks.badgeSigned')}
                        </Badge>
                      )}
                      {target.allowPrivateHost && (
                        <Badge tone="warn">
                          <ShieldWarningIcon aria-hidden="true" />
                          {t('settings.webhooks.badgePrivateHost')}
                        </Badge>
                      )}
                      {!target.enabled && <Badge>{t('settings.webhooks.badgeDisabled')}</Badge>}
                    </div>

                    <div className="font-mono-code truncate text-12 text-[var(--text-muted)]">
                      {maskSensitiveWebhookUrl(target.url)}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-12 text-[var(--text-muted)]">
                      <span>{formatAlertKindsSummary(target.alertKinds)}</span>
                      {target.lastStatus !== undefined ? (
                        <span
                          data-testid={`webhook-last-status-${target.id}`}
                          className="inline-flex items-center gap-1"
                        >
                          {lastStatusOk ? (
                            <SuccessIcon aria-hidden="true" className="size-3 shrink-0 text-[var(--ok-fg)]" />
                          ) : (
                            <ErrorIcon aria-hidden="true" className="size-3 shrink-0 text-[var(--danger-fg)]" />
                          )}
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
                    <Button
                      size="sm"
                      data-testid={`webhook-test-${target.id}`}
                      disabled={isTesting}
                      onClick={() => handleTest(target)}
                    >
                      {isTesting ? <Spinner size={12} aria-hidden="true" /> : <SendIcon aria-hidden="true" />}
                      <span>
                        {isTesting
                          ? t('settings.webhooks.testing')
                          : t('settings.webhooks.testButton')}
                      </span>
                    </Button>
                    <Button
                      size="sm"
                      data-testid={`webhook-edit-${target.id}`}
                      onClick={() => openEditForm(target)}
                    >
                      <EditIcon aria-hidden="true" />
                      <span>{t('settings.webhooks.editButton')}</span>
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      iconOnly
                      data-testid={`webhook-delete-${target.id}`}
                      onClick={() => setDeleteTarget(target)}
                      aria-label={t('settings.webhooks.deleteButton')}
                    >
                      <DeleteIcon aria-hidden="true" />
                    </Button>
                  </div>
                </div>

                {/* 常驻的「最近一次失败」打开页面就在，不播报；测试结果是这次操作的反馈，照常播报 */}
                {target.lastError && (
                  <Notice tone="danger" live="off" data-testid={`webhook-last-error-${target.id}`} className="mt-2">
                    <span className="break-all">{target.lastError}</span>
                  </Notice>
                )}

                {testResult && (
                  <Notice
                    tone={testResult.ok ? 'ok' : 'danger'}
                    data-testid={`webhook-test-result-${target.id}`}
                    className="mt-2"
                  >
                    {testResult.ok
                      ? t('settings.webhooks.testOk', {
                          status: testResult.statusCode ?? 200,
                          ms: testResult.latencyMs,
                        })
                      : t('settings.webhooks.testFailed', {
                          error: testResult.error ?? `HTTP ${testResult.statusCode ?? 'error'}`,
                        })}
                  </Notice>
                )}
              </Card>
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
