import { useEffect, useId, useRef, useState } from 'react';
import { FileCode2, ShieldAlert, X } from 'lucide-react';
import type { RepoConfigReview, WorkspaceConfig } from '@24hours/shared';
import { apiClient, ApiClientError } from '../../api/client';
import { useI18n } from '../../i18n';
import { formatPausedRepoConfigFields } from '../../utils/repoConfig';
import { CopyButton } from '../common/CopyButton';
import { useAppStore } from '../../store/appStore';
import { syncState } from '../../store/syncRuntime';
import { ModalShell } from '../common/ModalShell';

type Problem = 'loadError' | 'sourceError' | 'changed' | 'saveError';

export function RepoConfigDialog({ workspace, onClose }: {
  workspace: WorkspaceConfig;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const { id } = workspace;
  const title = useId();
  const keep = useRef<HTMLButtonElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const session = useRef<AbortController | null>(null);
  const [review, setReview] = useState<RepoConfigReview>();
  const [problem, setProblem] = useState<Problem>();
  const [attempt, reload] = useState(0);
  const [reading, setReading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [target] = useState(syncState.workspaceTargetSeq);
  const current = () => target === syncState.workspaceTargetSeq &&
    useAppStore.getState().activeWorkspaceId === id && useAppStore.getState().activeWorkspace?.id === id;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    session.current = controller;
    setProblem(undefined);
    setReview(undefined);
    keep.current?.focus({ preventScroll: true });
    apiClient.reviewRepoConfig(id, signal).then(data => {
      if (!signal.aborted && target === syncState.workspaceTargetSeq) setReview(data);
    }, () => { if (!signal.aborted) setProblem('loadError'); });
    return () => controller.abort();
  }, [id, target, attempt]);

  useEffect(() => { if (problem) retry.current?.focus(); }, [problem]);

  const toggleSource = async () => {
    const signal = session.current?.signal;
    if (!review || !signal || !current() || reading || applying) return;
    if (review.source !== undefined) {
      setReview({ ...review, source: undefined });
      return;
    }
    setReading(true);
    try {
      const result = await apiClient.reviewRepoConfig(id, signal, review.repoConfigRevision);
      if (!signal.aborted && current()) setReview(result);
    } catch (err) {
      if (!signal.aborted) setProblem(err instanceof ApiClientError && err.status === 409 ? 'changed' : 'sourceError');
    } finally {
      if (!signal.aborted) setReading(false);
    }
  };

  const apply = async () => {
    if (!review || problem || !current() || reading || applying) return;
    const state = useAppStore.getState();
    const signal = session.current?.signal;
    setApplying(true);
    try {
      await state.trustRepoConfig(id, true, review.repoConfigRevision);
      if (!signal?.aborted && current()) onClose();
    } catch (err) {
      if (signal?.aborted || !current()) return;
      const stale = err instanceof ApiClientError && err.code === 'REPO_CONFIG_CHANGED';
      setReview(undefined);
      setProblem(stale ? 'changed' : 'saveError');
      // Do not repeat a write whose response may have been lost.
      if (!stale) void state.refreshActiveWorkspace();
    } finally {
      if (!signal?.aborted) setApplying(false);
    }
  };

  const configPath = review?.summary?.sourcePath || workspace.untrustedRepoConfigSummary?.sourcePath;
  const fields = review?.summary ? formatPausedRepoConfigFields(review.summary, locale) : [];
  if (review?.autoStartPanes) fields.push(t('repoReview.autoStart'));
  const button = 'focus-ring min-h-8 max-w-full rounded-md px-2.5 py-1.5 text-xs font-medium leading-snug disabled:cursor-wait pointer-coarse:min-h-[44px]';
  return (
    <ModalShell open testId="repo-review" onClose={onClose} closeDisabled={applying} stopKeyPropagation
      ariaLabelledBy={title} initialFocusRef={keep}
      backdropClassName="z-[90] flex items-center justify-center bg-black/50 p-2 backdrop-blur-xs"
      panelClassName="flex max-h-full w-full max-w-xl flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xl">
      <div data-testid="repo-review-header" className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-1.5">
        <ShieldAlert aria-hidden className="size-4 shrink-0 text-amber-700 dark:text-amber-300" />
        <h2 id={title} className="min-w-0 flex-1 text-sm font-semibold leading-snug">{t('repoReview.title')}</h2>
        <button type="button" disabled={applying} onClick={onClose} aria-label={t('common.close')}
          className="focus-ring inline-flex size-8 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] pointer-coarse:size-[44px]">
          <X aria-hidden className="size-4" />
        </button>
      </div>
      <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain px-4 py-3 text-xs leading-relaxed [overflow-wrap:anywhere]">
        <div>
          <p className="font-medium">{workspace.name}</p>
          <div className="flex min-w-0 items-center gap-1 text-[0.6875rem] text-[var(--text-secondary)]">
            <code className="min-w-0" title={configPath}>.24hours/workspace.json</code>
            {configPath && <CopyButton text={configPath} label={t('panes.files.copyPath')} iconOnly size="xs" />}
          </div>
        </div>
        {problem ? (
          <div role="alert" data-testid="repo-review-error" className="space-y-2">
            <p>{t(`repoReview.${problem}`)}</p>
            <button type="button" ref={retry} data-testid="repo-review-reload" onClick={() => reload(n => n + 1)}
              className={button + ' border border-[var(--border-default)] hover:bg-[var(--bg-hover)]'}>{t('repoReview.reload')}</button>
          </div>
        ) : !review ? <p role="status">{t('common.loading')}</p> : <>
          {fields.length > 0 && <p className="text-[var(--text-secondary)]">{t('repoReview.hint')}</p>}
          {fields.length > 0 ? (
            <ul aria-label={t('repoReview.includes')} className="divide-y divide-[var(--border-subtle)] rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3">
              {fields.map(field => <li key={field} className="py-1.5">{field}</li>)}
            </ul>
          ) : <p>{t(review.hasRepoConfig ? 'repoReview.empty' : 'repoReview.missing')}</p>}
          {review.hasRepoConfig && <div>
            <button type="button" aria-disabled={reading || applying} aria-expanded={review.source !== undefined}
              data-testid="repo-review-source" onClick={() => void toggleSource()}
              className="focus-ring inline-flex min-h-7 items-center gap-1.5 rounded-sm font-medium text-[var(--accent-fg)] hover:underline pointer-coarse:min-h-[44px]">
              <FileCode2 aria-hidden className="size-3.5" />
              {t(reading ? 'common.loading' : review.source !== undefined ? 'repoReview.hideSource' : 'repoReview.source')}
            </button>
            <p className="text-[0.6875rem] text-[var(--text-muted)]">{t('repoReview.private')}</p>
            {review.source !== undefined &&
              <pre data-testid="repo-review-content" className="font-mono-code mt-2 whitespace-pre-wrap rounded-md bg-[var(--bg-app)] p-3 text-[0.6875rem] text-[var(--text-secondary)]">{review.source}</pre>}
          </div>}
        </>}
      </div>
      <div data-testid="repo-review-actions" className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-[var(--border-subtle)] px-3 py-2">
        <button type="button" disabled={applying} ref={keep} data-testid="repo-review-cancel" onClick={onClose}
          className={button + ' border border-[var(--border-default)] hover:bg-[var(--bg-hover)]'}>{t('repoReview.keepPaused')}</button>
        {review && !problem && <button type="button" disabled={applying || reading} onClick={() => void apply()}
          data-testid="repo-review-apply" className={button + ' bg-[var(--accent)] text-white hover:brightness-110 disabled:bg-[var(--bg-elevated)] disabled:text-[var(--text-secondary)]'}>
          {t(applying ? 'banners.applying' : fields.length ? 'repoReview.apply' : 'repoReview.clear')}
        </button>}
      </div>
    </ModalShell>
  );
}
