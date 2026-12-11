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
    <span
      data-testid="theme-preview-dots"
      className={`inline-flex shrink-0 items-center ${compact ? 'gap-[2px]' : 'gap-[4px]'}`}
    >
      {ANSI_COLORS.map((color) => (
        <span
          key={color}
          className={`shrink-0 rounded-full ${compact ? 'size-[3px]' : 'size-[6px]'}`}
          style={{ backgroundColor: xtermTheme[color] }}
        />
      ))}
    </span>
  );

  if (compact) {
    return (
      <span data-theme={id} aria-hidden="true" className="inline-flex h-[18px] w-[44px] shrink-0 items-center gap-[4px] overflow-hidden rounded-sm border border-[var(--border-default)] bg-[var(--bg-terminal)]">
        <span className="h-full w-[6px] shrink-0 bg-[var(--accent)]" />
        {dots}
      </span>
    );
  }

  return (
    // 圆角 8：放在设置页内边距 4、圆角 12 的卡片里，内外圆角同心
    <span data-theme={id} aria-hidden="true" className="flex h-[56px] w-full overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]">
      <span className="flex w-1/5 max-w-[40px] shrink-0 flex-col gap-[4px] border-r border-[var(--border-subtle)] bg-[var(--bg-rail)] px-[6px] py-[8px]">
        <span className="mb-[2px] size-[6px] rounded-[2px] bg-[var(--accent)]" />
        <span className="h-[2px] w-full rounded-full bg-[var(--text-muted)]" />
        <span className="h-[2px] w-2/3 rounded-full bg-[var(--border-strong)]" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex h-[12px] items-end border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-[6px]">
          <span className="h-[2px] w-[16px] bg-[var(--accent-fg)]" />
        </span>
        <span className="m-[4px] flex flex-1 flex-col justify-center gap-[4px] rounded-[2px] bg-[var(--bg-terminal)] px-[6px]">
          <span className="font-mono-code flex items-center gap-[4px] text-[0.625rem] leading-none" style={{ color: xtermTheme.foreground }}>
            <span style={{ color: xtermTheme.green }}>$</span>
            24h
            <span className="h-[8px] w-[4px]" style={{ backgroundColor: xtermTheme.cursor }} />
          </span>
          {dots}
        </span>
      </span>
    </span>
  );
}
