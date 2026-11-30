import { THEME_PRESETS } from '../../theme/presets';

export const THEME_GROUPS = ([
  ['dark', 'settings.general.themeDark'],
  ['light', 'settings.general.themeLight'],
] as const).map(([appearance, labelKey]) => ({
  appearance,
  labelKey,
  presets: THEME_PRESETS.filter((preset) => preset.appearance === appearance),
}));

const ANSI_COLORS = ['red', 'yellow', 'green', 'cyan', 'blue', 'magenta'] as const;

interface ThemePreviewProps {
  preset: (typeof THEME_PRESETS)[number];
  compact?: boolean;
}

export function ThemePreview({ preset, compact = false }: ThemePreviewProps) {
  const { id, xtermTheme } = preset;
  const dots = (
    <span className={`inline-flex items-center ${compact ? 'gap-0.5' : 'gap-1'}`}>
      {ANSI_COLORS.map((color) => (
        <span
          key={color}
          className={`shrink-0 rounded-full ${compact ? 'size-[3px]' : 'size-1.5'}`}
          style={{ backgroundColor: xtermTheme[color] }}
        />
      ))}
    </span>
  );

  if (compact) {
    return (
      <span data-theme={id} aria-hidden="true" className="inline-flex h-4.5 w-11 shrink-0 items-center gap-1 overflow-hidden rounded-sm border border-[var(--border-default)] bg-[var(--bg-terminal)]">
        <span className="h-full w-1.5 shrink-0 bg-[var(--accent)]" />
        {dots}
      </span>
    );
  }

  return (
    <span data-theme={id} aria-hidden="true" className="flex h-14 w-full overflow-hidden rounded-sm border border-[var(--border-subtle)] bg-[var(--bg-app)]">
      <span className="flex w-1/5 max-w-10 shrink-0 flex-col gap-1 border-r border-[var(--border-subtle)] bg-[var(--bg-rail)] px-1.5 py-2">
        <span className="mb-0.5 size-1.5 rounded-xs bg-[var(--accent)]" />
        <span className="h-0.5 w-full rounded-full bg-[var(--text-muted)]" />
        <span className="h-0.5 w-2/3 rounded-full bg-[var(--border-strong)]" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex h-3 items-end border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5">
          <span className="h-0.5 w-4 bg-[var(--accent-fg)]" />
        </span>
        <span className="m-1 flex flex-1 flex-col justify-center gap-1 rounded-xs bg-[var(--bg-terminal)] px-1.5">
          <span className="font-mono-code flex items-center gap-1 text-[0.625rem] leading-none" style={{ color: xtermTheme.foreground }}>
            <span style={{ color: xtermTheme.green }}>$</span>
            24h
            <span className="h-2 w-1" style={{ backgroundColor: xtermTheme.cursor }} />
          </span>
          {dots}
        </span>
      </span>
    </span>
  );
}
