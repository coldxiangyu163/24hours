import { createElement, lazy, Suspense, useState, type ComponentType, type ReactElement } from 'react';
import { AlertCircle, LoaderCircle } from 'lucide-react';
import { useI18n } from '../../i18n';
import { ModalShell } from './ModalShell';

interface LoadingOptions {
  /** A loading dialog must participate in the normal Escape and focus stack. */
  dismissLoading?: () => void;
  /** A companion panel may not have a close button until its code arrives. */
  closePanel?: () => void;
}

function LoadStatus({ failed, retry, dismissLoading, closePanel }: LoadingOptions & {
  failed: boolean;
  retry: () => void;
}) {
  const { t } = useI18n();
  const close = dismissLoading ?? closePanel;
  const label = t(failed ? 'moduleLoad.failed' : 'common.loading');
  const button = 'focus-ring min-h-8 rounded-md px-2.5 text-xs font-medium hover:bg-[var(--bg-hover)] pointer-coarse:min-h-[44px]';
  const content = (
    <div data-testid={failed ? 'load-error' : 'load-pending'} className="m-auto flex max-w-full flex-wrap items-center justify-center gap-x-3 gap-y-2 p-3 text-xs text-[var(--text-secondary)]">
      <div role={failed ? 'alert' : 'status'} className="flex min-w-0 items-center gap-2 leading-relaxed [overflow-wrap:anywhere]">
        {failed ? <AlertCircle aria-hidden className="size-4 shrink-0 text-amber-700 dark:text-amber-300" />
          : <LoaderCircle aria-hidden className="size-4 shrink-0 motion-safe:animate-spin" />}
        {label}
      </div>
      {close && <button type="button" data-testid="load-close" className={button} onClick={() => close()}>{t('common.close')}</button>}
      {failed && <button type="button" data-testid="retry-module" className={button + ' text-[var(--accent-fg)]'} onClick={retry}>
        {t('workspaceLoad.retry')}
      </button>}
    </div>
  );
  if (!dismissLoading) return content;
  return (
    <ModalShell open onClose={dismissLoading} stopKeyPropagation ariaLabel={label}
      backdropClassName="z-[90] flex items-center justify-center bg-black/40 p-2"
      panelClassName="max-h-full w-fit max-w-md overflow-auto rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-xl">
      {content}
    </ModalShell>
  );
}

/**
 * Cache a successful module across mounts and share an in-flight import.
 * Only catch loading failures. Render errors still surface normally, and a
 * cancelled request can warm the cache without mounting or focusing a view.
 */
export function deferredView<P extends object>(load: () => Promise<ComponentType<P>>) {
  let resolved: ComponentType<P> | undefined;
  let pending: Promise<ComponentType<P> | null> | undefined;
  const preload = () => pending ??= load().then(component => {
    resolved = component;
    return component;
  }, () => {
    pending = undefined;
    return null;
  });

  type Frame = { props: P; failure: ReactElement };
  function entry() {
    if (resolved) {
      const View = resolved;
      return ({ props }: Frame) => createElement(View, props);
    }
    return lazy(async () => {
      const View = await preload();
      return { default: ({ props, failure }: Frame) => View ? createElement(View, props) : failure };
    });
  }

  function DeferredView({ dismissLoading, closePanel, ...props }: P & LoadingOptions) {
    const [View, setView] = useState(entry);
    const controls = { dismissLoading, closePanel, retry: () => setView(entry) };
    return (
      <Suspense fallback={<LoadStatus failed={false} {...controls} />}>
        <View props={props as P} failure={<LoadStatus failed {...controls} />} />
      </Suspense>
    );
  }

  DeferredView.preload = preload;
  return DeferredView;
}
