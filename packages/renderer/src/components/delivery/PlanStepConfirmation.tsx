import { useEffect, useRef, useState } from 'react';
import { GitBranch, RefreshCw } from 'lucide-react';
import {
  isRecord, matchesStepPreview, validOrderPath, type DeliveryPlan, type PlanStepPreview,
} from '@24hours/shared';
import { apiClient, ApiClientError } from '../../api/client';
import { useI18n } from '../../i18n';
import { CopyButton } from '../common/CopyButton';
import { StepDetails } from './StepDetails';
import { amber, outline, primary, small } from './styles';

export function PlanStepConfirmation({ workspaceId, plan, onCancel, onConfirm }: {
  workspaceId: string;
  plan: DeliveryPlan;
  onCancel: () => void;
  onConfirm: (preview: PlanStepPreview) => void;
}) {
  const { t } = useI18n();
  const [preview, setPreview] = useState<PlanStepPreview>();
  const [failure, setFailure] = useState<{ missing?: string }>();
  const [attempt, setAttempt] = useState(0);
  const panel = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const container = panel.current;
    if (!container) return;
    let frame = 0;
    function keepFocusVisible() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const field = document.activeElement;
        if (field instanceof HTMLElement && container?.contains(field) && field !== title.current) {
          field.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        }
      });
    }
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(keepFocusVisible);
    observer?.observe(container);
    window.addEventListener('resize', keepFocusVisible);
    return () => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', keepFocusVisible);
    };
  }, []);
  const { externalId, nextStepId, expectedBaseSha, controlVersion } = plan;
  useEffect(() => {
    title.current?.focus({ preventScroll: true });
    title.current?.scrollIntoView?.({ block: 'nearest' });
    const controller = new AbortController();
    setFailure(undefined);
    setPreview(undefined);
    void apiClient.getNextPlanStep(workspaceId, externalId, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      if (!matchesStepPreview(value, workspaceId, plan.externalId, plan)) throw new Error('STEP_CHANGED');
      setPreview(value);
    }).catch(error => {
      if (controller.signal.aborted) return;
      const missing = error instanceof ApiClientError && error.code === 'ORDER_TEST_MISSING' &&
        isRecord(error.details) && validOrderPath(error.details.path) ? error.details.path : undefined;
      setFailure({ missing });
    });
    return () => controller.abort();
  }, [workspaceId, externalId, nextStepId, expectedBaseSha, controlVersion, attempt]);
  return <div ref={panel} data-testid="plan-step-confirmation" className="@container space-y-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-app)]/50 p-2.5"
    onKeyDown={e => {
      if (e.key !== 'Escape' || e.nativeEvent.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }}>
    <p className="flex items-start gap-1.5 font-medium text-[var(--text-primary)] outline-none" tabIndex={-1} ref={title}>
      <GitBranch aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span>{t('order.home.confirmNext', { step: nextStepId!, sha: expectedBaseSha.slice(0, 8) })}</span>
    </p>
    {preview ? <>
      <div role="region" aria-label={t('order.intake.preview')} className="space-y-2.5 leading-relaxed">
        <p className="whitespace-pre-wrap text-[0.8125rem] font-medium text-[var(--text-primary)]">{preview.document.goal}</p>
        <div className="flex items-start gap-1">
          <details className={'min-w-0 flex-1 ' + small}>
            <summary className="focus-ring min-h-6 cursor-pointer rounded-sm py-0.5" data-testid="plan-step-input">
              {t('order.checkout')} · {preview.targetBranch}
            </summary>
            <code>{preview.document.baseSha}</code>
          </details>
          <CopyButton text={preview.document.baseSha} label={t('plan.step.copy')} size="xs" iconOnly data-testid="plan-copy-input" />
        </div>
        <StepDetails step={preview.document} result={preview} />
        {!!preview.rules?.length && <div><h4 className={small}>{t('order.intake.rules')}</h4>
          {preview.rules.map(rule => <p key={rule.id}>{rule.text}</p>)}</div>}
      </div>
      <p className={small}>{t('plan.step.scope', { files: preview.document.allowedPaths.length,
        checks: preview.document.acceptance.length, reviewers: preview.document.reviewerPaneIds.length })}</p>
      {preview.waiting && <p className={amber}>{t('order.intake.waiting')}</p>}
    </> : failure ? <p className={amber} role="alert">
      {failure.missing ? <><code>{failure.missing}</code> · {t('order.criterion.missing')}</> : t('plan.step.unavailable')}
    </p> : <p role="status">{t('common.loading')}</p>}
    <div className="flex flex-wrap gap-1.5">
      <button type="button" className={primary} disabled={!preview} onClick={() => preview && onConfirm(preview)}
        data-testid="plan-advance-confirm">{t(preview?.waiting ? 'plan.step.queue' : 'order.send')}</button>
      {failure && <button type="button" className={outline} data-testid="plan-preview-retry" onClick={() => setAttempt(n => n + 1)}>
        <RefreshCw aria-hidden className="size-3" />{t('common.refresh')}
      </button>}
      <button type="button" className={outline} onClick={onCancel}>{t('common.cancel')}</button>
    </div>
  </div>;
}
