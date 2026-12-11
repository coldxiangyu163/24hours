import { useLayoutEffect, useMemo, useRef, type KeyboardEvent, type MouseEvent } from 'react';
import { useI18n } from '../../i18n';
import { createHtmlPreviewDocument, createMarkdownPreview } from '../../utils/workspaceFilePreview';
import { EmptyState } from '../ui/empty-state';

function scrollToFragment(scroller: HTMLDivElement, fragment: string): void {
  const behavior = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  if (!fragment) {
    scroller.scrollTo({ top: 0, behavior });
    return;
  }
  const target = Array.from(scroller.querySelectorAll<HTMLElement>('[data-preview-anchor]'))
    .find((element) => element.getAttribute('data-preview-anchor') === fragment);
  if (!target) return;
  for (let ancestor = target.parentElement; ancestor && ancestor !== scroller; ancestor = ancestor.parentElement) {
    if (ancestor instanceof HTMLDetailsElement) ancestor.open = true;
  }
  const top = scroller.scrollTop + target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  scroller.scrollTo({ top, behavior });
}

export function WorkspaceMarkdownPreview({ content, path, pendingFragment, onOpenPath, onFragmentConsumed }: {
  content: string;
  path: string;
  pendingFragment?: string;
  onOpenPath: (path: string, fragment?: string) => void;
  onFragmentConsumed: (path: string, fragment: string) => void;
}) {
  const { t } = useI18n();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const documentRef = useRef<HTMLElement>(null);
  const errorMessage = t('panes.files.previewError');

  useLayoutEffect(() => {
    const article = documentRef.current;
    if (!article) return;
    try {
      // Insert the sanitized DOM directly; do not reparse it as live HTML.
      article.removeAttribute('role');
      article.replaceChildren(createMarkdownPreview(content, path));
    } catch {
      article.setAttribute('role', 'alert');
      article.textContent = errorMessage;
    }
  }, [content, path, errorMessage]);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (pendingFragment === undefined || !scroller) return;
    scrollToFragment(scroller, pendingFragment);
    onFragmentConsumed(path, pendingFragment);
  }, [path, pendingFragment, onFragmentConsumed]);

  const followLink = (event: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>) => {
    if (!(event.target instanceof Element)) return;
    const link = event.target.closest('a[data-preview-path], a[data-preview-fragment]');
    if (!link || !event.currentTarget.contains(link)) return;
    event.preventDefault();
    const targetPath = link.getAttribute('data-preview-path');
    const fragment = link.getAttribute('data-preview-fragment');
    if (targetPath !== null) onOpenPath(targetPath, fragment ?? undefined);
    else if (fragment !== null) scrollToFragment(event.currentTarget, fragment);
  };

  return (
    <div
      ref={scrollerRef}
      data-testid="workspace-file-markdown-preview"
      role="region"
      aria-label={t('panes.files.markdownPreview')}
      tabIndex={0}
      className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain bg-[var(--bg-app)] px-4 py-4 focus-ring-inset"
      onClick={followLink}
      onAuxClick={(event) => {
        if (event.button === 1) followLink(event);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') followLink(event);
      }}
    >
      <article ref={documentRef} className="workspace-markdown-document" />
    </div>
  );
}

export function WorkspaceHtmlPreview({ content }: { content: string }) {
  const { t } = useI18n();
  const srcDoc = useMemo(() => {
    try {
      return createHtmlPreviewDocument(content);
    } catch {
      return null;
    }
  }, [content]);
  if (srcDoc === null) {
    return <EmptyState kind="error" role="alert" title={t('panes.files.previewError')} className="flex-1" />;
  }
  return (
    <iframe
      data-testid="workspace-file-html-preview"
      title={t('panes.files.htmlPreview')}
      sandbox=""
      srcDoc={srcDoc}
      referrerPolicy="no-referrer"
      className="min-h-0 min-w-0 w-full flex-1 border-0 bg-white"
    />
  );
}
