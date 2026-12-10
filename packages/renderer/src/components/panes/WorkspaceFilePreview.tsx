import { useLayoutEffect, useMemo, useRef, type KeyboardEvent, type MouseEvent } from 'react';
import { useI18n } from '../../i18n';
import { createHtmlPreviewDocument, createMarkdownPreview } from '../../utils/workspaceFilePreview';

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

export function WorkspaceMarkdownPreview({ content, path, onOpenPath }: {
  content: string;
  path: string;
  onOpenPath: (path: string) => void;
}) {
  const { t } = useI18n();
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

  const followLink = (event: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>) => {
    if (!(event.target instanceof Element)) return;
    const link = event.target.closest('a[data-preview-path], a[data-preview-fragment]');
    if (!link || !event.currentTarget.contains(link)) return;
    event.preventDefault();
    const fragment = link.getAttribute('data-preview-fragment');
    if (fragment !== null) scrollToFragment(event.currentTarget, fragment);
    else onOpenPath(link.getAttribute('data-preview-path')!);
  };

  return (
    <div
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
    return <p role="alert" className="px-4 py-3 text-[var(--text-secondary)]">{t('panes.files.previewError')}</p>;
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
