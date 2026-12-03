import { useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, WrapText } from 'lucide-react';
import type { DiffLine } from '@24hours/shared';
import { useI18n } from '../../i18n';

export interface UnifiedDiffLine {
  kind: DiffLine['kind'];
  content: string;
  oldLineNumber?: number | null;
  newLineNumber?: number | null;
  oldLine?: number | null;
  newLine?: number | null;
}

export interface UnifiedDiffHunk {
  header: string;
  lines: readonly UnifiedDiffLine[];
}

export interface UnifiedDiffViewerProps {
  hunks: readonly UnifiedDiffHunk[];
  fileKey?: string;
  wrapLines?: boolean;
  defaultWrapLines?: boolean;
  onWrapLinesChange?: (wrapLines: boolean) => void;
  expanded?: boolean;
  defaultExpanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  showToolbar?: boolean;
  collapsible?: boolean;
  truncated?: boolean;
  truncatedMessage?: string;
  truncatedBannerTestId?: string;
  testId?: string;
}

function getLinePrefix(kind: DiffLine['kind']): string {
  switch (kind) {
    case 'add':
      return '+';
    case 'del':
      return '-';
    case 'meta':
      return '\\';
    default:
      return ' ';
  }
}

function getGutterClass(kind: DiffLine['kind']): string {
  switch (kind) {
    case 'add':
      return 'bg-emerald-500/[0.11] text-emerald-700/85 shadow-[inset_2px_0_0_rgb(16_185_129/0.55)] dark:text-emerald-300/85';
    case 'del':
      return 'bg-rose-500/[0.11] text-rose-700/85 shadow-[inset_2px_0_0_rgb(244_63_94/0.55)] dark:text-rose-300/85';
    default:
      return 'bg-[var(--bg-rail)]/55 text-[var(--text-faint)]';
  }
}

function getPrefixCellClass(kind: DiffLine['kind']): string {
  switch (kind) {
    case 'add':
      return 'bg-emerald-500/[0.09] text-emerald-700 dark:text-emerald-400';
    case 'del':
      return 'bg-rose-500/[0.09] text-rose-700 dark:text-rose-400';
    case 'meta':
      return 'bg-[var(--bg-elevated)]/50 text-[var(--text-muted)]';
    default:
      return 'text-[var(--text-faint)]';
  }
}

function getCodeCellClass(kind: DiffLine['kind']): string {
  switch (kind) {
    case 'add':
      return 'bg-emerald-500/[0.09] text-[var(--text-primary)]';
    case 'del':
      return 'bg-rose-500/[0.09] text-[var(--text-primary)]';
    case 'meta':
      return 'bg-[var(--bg-elevated)]/50 italic text-[var(--text-muted)]';
    default:
      return 'text-[var(--text-secondary)]';
  }
}

/**
 * Shared zero-dependency unified diff viewer with responsive dual-column old/new
 * line-number gutters (`@[22rem]` wide container), line-wrap toggle, and optional
 * expand/collapse chrome. Keeps full vertical height (never caps with `max-h-72`).
 */
export function UnifiedDiffViewer({
  hunks,
  fileKey = 'diff',
  wrapLines,
  defaultWrapLines = false,
  onWrapLinesChange,
  expanded,
  defaultExpanded = true,
  onExpandedChange,
  showToolbar = false,
  collapsible = false,
  truncated = false,
  truncatedMessage,
  truncatedBannerTestId,
  testId = 'unified-diff-viewer',
}: UnifiedDiffViewerProps) {
  const { t } = useI18n();
  const [internalWrapLines, setInternalWrapLines] = useState(defaultWrapLines);
  const [internalExpanded, setInternalExpanded] = useState(defaultExpanded);

  const isWrapControlled = wrapLines !== undefined;
  const effectiveWrapLines = isWrapControlled ? wrapLines : internalWrapLines;
  const isExpandedControlled = expanded !== undefined;
  const effectiveExpanded = isExpandedControlled ? expanded : internalExpanded;

  const toggleWrapLines = () => {
    const next = !effectiveWrapLines;
    if (!isWrapControlled) {
      setInternalWrapLines(next);
    }
    onWrapLinesChange?.(next);
  };

  const toggleExpanded = () => {
    const next = !effectiveExpanded;
    if (!isExpandedControlled) {
      setInternalExpanded(next);
    }
    onExpandedChange?.(next);
  };

  return (
    <div data-testid={testId} className="@container min-w-0 bg-[var(--bg-surface)]">
      {(showToolbar || collapsible) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-2.5 py-1">
          {collapsible ? (
            <button
              type="button"
              data-testid={`${testId}-expand-toggle`}
              aria-expanded={effectiveExpanded}
              onClick={toggleExpanded}
              className="focus-ring inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {effectiveExpanded ? (
                <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />
              )}
              <span>
                {effectiveExpanded ? t('panes.diff.collapse') : t('panes.diff.expand')}
              </span>
            </button>
          ) : (
            <span />
          )}

          {showToolbar && (
            <button
              type="button"
              data-testid={`${testId}-wrap-toggle`}
              aria-pressed={effectiveWrapLines}
              onClick={toggleWrapLines}
              className={`focus-ring inline-flex cursor-pointer items-center gap-1 rounded border px-2 py-0.5 text-[0.6875rem] font-medium transition ${
                effectiveWrapLines
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-fg)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-default)] hover:text-[var(--text-primary)]'
              }`}
            >
              <WrapText className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{t('panes.diff.wrap')}</span>
            </button>
          )}
        </div>
      )}

      {truncated && truncatedMessage && (
        <div
          data-testid={truncatedBannerTestId}
          className="flex items-center gap-1.5 border-b border-amber-500/20 bg-amber-500/[0.08] px-3 py-1.5 text-[0.6875rem] text-amber-800 dark:text-amber-200"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden="true" />
          <span>{truncatedMessage}</span>
        </div>
      )}

      {effectiveExpanded && (
        <div className="overflow-x-auto font-mono-code">
          <div className={effectiveWrapLines ? 'min-w-0 w-full' : 'min-w-full w-max'}>
            {hunks.map((hunk, hunkIdx) => (
              <div key={`${fileKey}-hunk-${hunkIdx}`}>
                <div
                  data-diff-hunk-header=""
                  className={`min-w-0 select-none border-y border-[var(--border-subtle)] bg-[var(--accent-soft)]/45 px-3 py-1 text-[0.6875rem] font-medium text-[var(--text-secondary)] ${
                    effectiveWrapLines ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : 'whitespace-pre'
                  }`}
                >
                  {hunk.header}
                </div>
                <table
                  className={`w-full border-collapse text-xs leading-5 ${
                    effectiveWrapLines ? 'table-fixed' : ''
                  }`}
                >
                  {effectiveWrapLines && (
                    <colgroup>
                      <col className="hidden w-11 @[22rem]:table-column" />
                      <col className="w-11" />
                      <col className="w-5" />
                      <col className="w-auto" />
                    </colgroup>
                  )}
                  <tbody>
                    <DiffHunkRows
                      lines={hunk.lines}
                      wrapLines={effectiveWrapLines}
                      oldLineLabel={t('panes.diff.oldLineLabel')}
                      newLineLabel={t('panes.diff.newLineLabel')}
                    />
                  </tbody>
                </table>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function DiffHunkRows({
  lines,
  wrapLines,
  oldLineLabel,
  newLineLabel,
}: {
  lines: readonly UnifiedDiffLine[];
  wrapLines: boolean;
  oldLineLabel: string;
  newLineLabel: string;
}) {
  return (
    <>
      {lines.map((line, lineIdx) => {
        const oldNum = line.oldLineNumber ?? line.oldLine ?? null;
        const newNum = line.newLineNumber ?? line.newLine ?? null;
        const prefix = getLinePrefix(line.kind);
        const gutterClass = getGutterClass(line.kind);
        const prefixClass = getPrefixCellClass(line.kind);
        const codeClass = getCodeCellClass(line.kind);

        return (
          <tr key={lineIdx} data-diff-kind={line.kind}>
            <td
              data-diff-gutter="old"
              aria-label={oldNum !== null ? `${oldLineLabel} ${oldNum}` : undefined}
              className={`tabular-nums hidden w-11 min-w-[2.75rem] select-none border-r border-[var(--border-subtle)]/60 px-2 text-right align-top text-[0.6875rem] @[22rem]:table-cell ${gutterClass}`}
            >
              {oldNum ?? ''}
            </td>
            <td
              data-diff-gutter="new"
              aria-label={
                newNum !== null
                  ? `${newLineLabel} ${newNum}`
                  : oldNum !== null
                    ? `${oldLineLabel} ${oldNum}`
                    : undefined
              }
              className={`tabular-nums w-11 min-w-[2.75rem] select-none border-r border-[var(--border-subtle)]/60 px-2 text-right align-top text-[0.6875rem] ${gutterClass}`}
            >
              <span className="hidden @[22rem]:inline">{newNum ?? ''}</span>
              <span className="@[22rem]:hidden">{newNum ?? oldNum ?? ''}</span>
            </td>
            <td
              className={`w-5 min-w-[1.25rem] select-none text-center align-top font-medium ${prefixClass}`}
            >
              {prefix}
            </td>
            <td
              className={`min-w-0 pl-2 pr-4 align-top text-xs leading-5 ${
                wrapLines ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : 'whitespace-pre'
              } ${codeClass}`}
            >
              {line.content}
            </td>
          </tr>
        );
      })}
    </>
  );
}
