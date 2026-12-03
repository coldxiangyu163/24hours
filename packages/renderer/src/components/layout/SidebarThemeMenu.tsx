import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Check, ChevronsUpDown, Palette } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { getThemePreset, THEME_PRESETS, type ThemePresetId } from '../../theme/presets';
import { THEME_GROUPS, ThemePreview } from '../common/ThemePreview';

const THEME_CAPSULE_CLASS =
  'inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--text-primary)]/[0.04] px-1.5 shadow-[inset_0_0_0_1px_var(--border-subtle)] transition-colors group-hover:bg-[var(--text-primary)]/[0.06]';

export function SidebarThemeMenu({
  collapsed = false,
  showLabel = false,
}: {
  collapsed?: boolean;
  showLabel?: boolean;
}) {
  const { t } = useI18n();
  const themePreset = useAppStore((s) => s.themePreset);
  const setThemePreset = useAppStore((s) => s.setThemePreset);
  const [entryPreset, setEntryPreset] = useState<ThemePresetId | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const open = entryPreset !== null;
  const activePresetName = t(`theme.preset.${themePreset}`);
  const triggerLabel = t('theme.chooseCurrent', { name: activePresetName });
  const { xtermTheme } = getThemePreset(themePreset);
  const swatchColors = [xtermTheme.green, xtermTheme.yellow, xtermTheme.blue] as const;

  useEffect(() => {
    const container = containerRef.current;
    if (!container || entryPreset === null) return;
    container.querySelector<HTMLButtonElement>(`[data-preset="${entryPreset}"]`)?.focus();

    const dismissOutside = (event: Event) => {
      if (event.target instanceof Node && !container.contains(event.target)) setEntryPreset(null);
    };
    document.addEventListener('click', dismissOutside, true);
    document.addEventListener('focusin', dismissOutside);
    return () => {
      document.removeEventListener('click', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside);
    };
  }, [entryPreset]);

  const returnToTrigger = () => {
    setEntryPreset(null);
    triggerRef.current?.focus();
  };

  const handleMenuKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
      }
      // Resume Tab from the trigger so the drawer can wrap at its boundary.
      returnToTrigger();
      return;
    }

    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    );
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    switch (event.key) {
      case 'ArrowDown':
        next = (index + 1) % items.length;
        break;
      case 'ArrowUp':
        next = (index - 1 + items.length) % items.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = items.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    items[next]?.focus();
  };

  const triggerClasses = collapsed
    ? `group focus-ring-inset flex h-11 w-full cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--text-primary)] md:h-8 md:pointer-coarse:h-11 ${
        open
          ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--border-subtle)]'
          : 'text-[var(--text-muted)]'
      }`
    : showLabel
      ? `group focus-ring-inset flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 text-xs font-medium transition-colors hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--text-primary)] md:min-h-8 md:pointer-coarse:min-h-11 ${
          open
            ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--border-subtle)]'
            : 'text-[var(--text-secondary)]'
        }`
      : `group focus-ring-inset inline-flex min-h-11 cursor-pointer items-center justify-center rounded-md px-2 transition-colors hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--text-primary)] md:min-h-8 md:pointer-coarse:min-h-11 ${
          open
            ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--border-subtle)]'
            : 'text-[var(--text-muted)]'
        }`;

  return (
    <div ref={containerRef} className={collapsed || showLabel ? 'min-w-0 w-full' : 'shrink-0'}>
      <button
        ref={triggerRef}
        type="button"
        data-testid="theme-toggle"
        title={triggerLabel}
        aria-label={triggerLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setEntryPreset(open ? null : themePreset)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const index = event.key === 'ArrowDown' ? 0 : THEME_PRESETS.length - 1;
            setEntryPreset(THEME_PRESETS[index].id);
          }
        }}
        className={triggerClasses}
      >
        {collapsed ? (
          <Palette className="size-[15px]" strokeWidth={1.6} aria-hidden="true" />
        ) : showLabel ? (
          <>
            <span className="flex min-w-0 items-center gap-2.5">
              <Palette
                className={`size-[15px] shrink-0 transition-colors ${
                  open
                    ? 'text-[var(--accent-fg)]'
                    : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
                }`}
                strokeWidth={1.6}
                aria-hidden="true"
              />
              <span className="truncate">{activePresetName}</span>
            </span>
            <span aria-hidden="true" data-testid="theme-toggle-swatch" className={`${THEME_CAPSULE_CLASS} gap-1.5`}>
              <span className="inline-flex items-center gap-[3px]">
                {swatchColors.map((color, idx) => (
                  <span
                    key={idx}
                    className="size-[5px] shrink-0 rounded-full"
                    style={{ backgroundColor: color }}
                  />
                ))}
              </span>
              <ChevronsUpDown className="size-2.5 shrink-0 text-[var(--text-faint)]" strokeWidth={1.75} />
            </span>
          </>
        ) : (
          <span aria-hidden="true" data-testid="theme-toggle-swatch" className={`${THEME_CAPSULE_CLASS} gap-1`}>
            <Palette className="size-3 shrink-0" strokeWidth={1.6} />
            <span className="size-[5px] shrink-0 rounded-full bg-[var(--accent-fg)]" />
          </span>
        )}
      </button>
      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label={t('settings.general.theme')}
          onKeyDown={handleMenuKey}
          className="absolute bottom-14 left-2 z-[var(--z-overlay)] max-h-[calc(100dvh-4rem)] w-52 max-w-[calc(100%-1rem)] overflow-y-auto overscroll-contain rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-1 shadow-xl md:fixed md:bottom-2 md:left-[calc(var(--rail-width)+0.75rem)] md:max-h-[calc(100dvh-1rem)] md:max-w-none"
        >
          {THEME_GROUPS.map(({ appearance, labelKey, presets }) => (
            <div key={appearance} role="group" aria-label={t(labelKey)} className="last:mt-1 last:border-t last:border-[var(--border-subtle)]">
              <div aria-hidden="true" className="px-2 pt-1.5 pb-1 text-[0.6875rem] font-medium text-[var(--text-muted)]">{t(labelKey)}</div>
              {presets.map((preset) => {
                const active = themePreset === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    role="menuitemradio"
                    tabIndex={-1}
                    data-preset={preset.id}
                    aria-checked={active}
                    onClick={() => {
                      setThemePreset(preset.id);
                      returnToTrigger();
                    }}
                    className={`flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent-fg)] md:min-h-8 ${
                      active ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent-fg)]' : 'text-[var(--text-primary)]'
                    }`}
                  >
                    <ThemePreview preset={preset} compact />
                    <span className="min-w-0 flex-1 wrap-anywhere">{t(`theme.preset.${preset.id}`)}</span>
                    {active && <Check className="size-3.5 shrink-0" strokeWidth={2.5} aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
