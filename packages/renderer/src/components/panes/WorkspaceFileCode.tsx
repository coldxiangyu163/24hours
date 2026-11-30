import { Fragment, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useI18n } from '../../i18n';

const WRAPPED_CHUNK_SIZE = 256;
const WRAPPED_TEXT = 'whitespace-break-spaces [overflow-wrap:anywhere]';

function WrappedCode({ lines, scrollRef }: {
  lines: string[];
  scrollRef: RefObject<HTMLDivElement | null>;
}) {
  const chunks = useMemo(() => {
    const result: string[] = [];
    for (let start = 0; start < lines.length; start += WRAPPED_CHUNK_SIZE) {
      const end = Math.min(start + WRAPPED_CHUNK_SIZE, lines.length);
      const text = lines.slice(start, end).join('\n');
      result.push(lines[end - 1] === '' ? `${text}\u200b` : text);
    }
    return result;
  }, [lines]);
  const [visibleChunks, setVisibleChunks] = useState(() => new Set([0]));

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || chunks.length < 2 || typeof IntersectionObserver === 'undefined') return;

    const elements = Array.from(scroller.querySelectorAll('[data-workspace-file-chunk]'));
    const indexes = new Map(elements.map((element, index) => [element, index]));
    let active = true;
    const observer = new IntersectionObserver((entries) => {
      if (!active) return;
      setVisibleChunks((current) => {
        const next = new Set(current);
        for (const entry of entries) {
          const index = indexes.get(entry.target);
          if (index === undefined) continue;
          if (entry.isIntersecting) next.add(index);
          else next.delete(index);
        }
        return next;
      });
    }, { root: scroller, rootMargin: '25% 0px' });
    elements.forEach((element) => observer.observe(element));
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [chunks, scrollRef]);

  const columns = `${String(lines.length).length + 1}ch minmax(0, 1fr)`;
  return chunks.map((text, chunkIndex) => {
    const start = chunkIndex * WRAPPED_CHUNK_SIZE;
    return (
      <div key={start} data-workspace-file-chunk className="grid" style={{ gridTemplateColumns: columns }}>
        {/* Offscreen text keeps the same wrapping width and scroll height as numbered rows. */}
        {visibleChunks.has(chunkIndex) ? (
          lines.slice(start, start + WRAPPED_CHUNK_SIZE).map((line, offset) => {
            const lineNumber = start + offset + 1;
            return (
              <Fragment key={lineNumber}>
                <span
                  aria-hidden="true"
                  data-line-number={lineNumber}
                  className="select-none pr-[1ch] text-right text-[var(--text-muted)]"
                >
                  {lineNumber}
                </span>
                <code className={`font-mono-code ${WRAPPED_TEXT}`}>{line || '\u200b'}</code>
              </Fragment>
            );
          })
        ) : (
          <pre className={`col-start-2 font-mono-code ${WRAPPED_TEXT}`}>{text}</pre>
        )}
      </div>
    );
  });
}

export function WorkspaceFileCode({ content, lines, wrapped }: {
  content: string;
  lines: string[];
  wrapped: boolean;
}) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement>(null);
  const numbers = useMemo(() => (
    wrapped ? '' : lines.map((_, index) => index + 1).join('\n')
  ), [lines, wrapped]);

  return (
    <div
      ref={scrollRef}
      data-testid="workspace-file-code"
      data-wrap={wrapped}
      role="region"
      aria-label={t('panes.files.codeLabel')}
      tabIndex={0}
      dir="ltr"
      className={`min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain bg-[var(--bg-app)] px-2.5 py-2 font-mono-code tabular-nums text-xs leading-[1.125rem] [tab-size:4] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent-fg)] ${wrapped ? 'overflow-x-hidden' : 'overflow-x-auto'}`}
    >
      {wrapped ? (
        <WrappedCode lines={lines} scrollRef={scrollRef} />
      ) : (
        <div className="flex min-w-max gap-[1ch]">
          <pre data-testid="workspace-file-line-numbers" aria-hidden="true" className="select-none text-right font-mono-code text-[var(--text-muted)]">
            {numbers}
          </pre>
          <pre className="whitespace-pre pr-[1ch] font-mono-code">
            <code data-testid="workspace-file-code-text" className="font-mono-code">{content}</code>
          </pre>
        </div>
      )}
    </div>
  );
}
