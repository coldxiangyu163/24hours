import { useState } from 'react';
import { ChevronDownIcon, ChevronRightIcon, WrapTextIcon } from '../ui/icons';
import type { DiffLine } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Banner } from '../ui/notice';
import { ToggleButton } from '../ui/toggle-button';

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

// 增删行的配色只取 index.css 的 --diff-* 令牌（docs/design-system.md「代码、差异与终端」）
function getGutterClass(kind: DiffLine['kind']): string {
  switch (kind) {
    case 'add':
      return 'bg-[var(--diff-add-gutter-bg)] text-[var(--diff-add-gutter-fg)] shadow-[inset_2px_0_0_var(--diff-add-bar)]';
    case 'del':
      return 'bg-[var(--diff-del-gutter-bg)] text-[var(--diff-del-gutter-fg)] shadow-[inset_2px_0_0_var(--diff-del-bar)]';
    default:
      return 'bg-[var(--bg-rail)]/55 text-[var(--text-faint)]';
  }
}

function getPrefixCellClass(kind: DiffLine['kind']): string {
  switch (kind) {
    case 'add':
      return 'bg-[var(--diff-add-bg)] text-[var(--diff-add-fg)]';
    case 'del':
      return 'bg-[var(--diff-del-bg)] text-[var(--diff-del-fg)]';
    case 'meta':
      return 'bg-[var(--bg-elevated)]/50 text-[var(--text-muted)]';
    default:
      return 'text-[var(--text-faint)]';
  }
}

function getCodeCellClass(kind: DiffLine['kind']): string {
  switch (kind) {
    case 'add':
      return 'bg-[var(--diff-add-bg)] text-[var(--text-primary)]';
    case 'del':
      return 'bg-[var(--diff-del-bg)] text-[var(--text-primary)]';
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
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3 py-1">
          {collapsible ? (
            <Button
              variant="secondary"
              size="sm"
              data-testid={`${testId}-expand-toggle`}
              aria-expanded={effectiveExpanded}
              onClick={toggleExpanded}
            >
              {effectiveExpanded ? (
                <ChevronDownIcon aria-hidden="true" />
              ) : (
                <ChevronRightIcon aria-hidden="true" />
              )}
              <span>
                {effectiveExpanded ? t('panes.diff.collapse') : t('panes.diff.expand')}
              </span>
            </Button>
          ) : (
            <span />
          )}

          {showToolbar && (
            <ToggleButton
              size="sm"
              pressed={effectiveWrapLines}
              data-testid={`${testId}-wrap-toggle`}
              onClick={toggleWrapLines}
            >
              <WrapTextIcon aria-hidden="true" />
              <span>{t('panes.diff.wrap')}</span>
            </ToggleButton>
          )}
        </div>
      )}

      {truncated && truncatedMessage && (
        <Banner tone="warn" data-testid={truncatedBannerTestId}>
          {truncatedMessage}
        </Banner>
      )}

      {effectiveExpanded && (
        <div className="overflow-x-auto font-mono-code">
          <div className={effectiveWrapLines ? 'min-w-0 w-full' : 'min-w-full w-max'}>
            {hunks.map((hunk, hunkIdx) => (
              <div key={`${fileKey}-hunk-${hunkIdx}`}>
                <div
                  data-diff-hunk-header=""
                  className={`min-w-0 select-none border-y border-[var(--border-subtle)] bg-[var(--accent-soft)]/45 px-3 py-1 text-12 leading-5 font-medium text-[var(--text-secondary)] ${
                    effectiveWrapLines ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : 'whitespace-pre'
                  }`}
                >
                  {hunk.header}
                </div>
                <table
                  className={`w-full border-collapse text-12 leading-5 ${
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
              className={`tabular-nums hidden w-11 min-w-[2.75rem] select-none border-r border-[var(--border-subtle)]/60 px-2 text-right align-top text-11 leading-5 @[22rem]:table-cell ${gutterClass}`}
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
              className={`tabular-nums w-11 min-w-[2.75rem] select-none border-r border-[var(--border-subtle)]/60 px-2 text-right align-top text-11 leading-5 ${gutterClass}`}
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
              className={`min-w-0 pl-2 pr-4 align-top text-12 leading-5 ${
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
