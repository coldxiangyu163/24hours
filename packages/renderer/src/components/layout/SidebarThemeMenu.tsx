import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Check, Palette } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { THEME_PRESETS, type ThemePresetId } from '../../theme/presets';
import { THEME_GROUPS, ThemePreview } from '../common/ThemePreview';

export function SidebarThemeMenu({ collapsed = false }: { collapsed?: boolean }) {
  const { t } = useI18n();
  const themePreset = useAppStore((s) => s.themePreset);
  const setThemePreset = useAppStore((s) => s.setThemePreset);
  const [entryPreset, setEntryPreset] = useState<ThemePresetId | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const open = entryPreset !== null;
  const triggerLabel = t('theme.chooseCurrent', { name: t(`theme.preset.${themePreset}`) });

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
    ? `focus-ring-inset flex h-[44px] w-full cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-elevated)]/65 hover:text-[var(--text-primary)] md:h-[30px] md:pointer-coarse:h-[44px] ${
        open ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
      }`
    : `focus-ring-inset flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-elevated)]/65 hover:text-[var(--text-primary)] md:min-h-[30px] md:min-w-[26px] md:pointer-coarse:min-h-[44px] md:pointer-coarse:min-w-[44px] ${
        open ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
      }`;

  return (
    <div ref={containerRef} className={collapsed ? 'relative w-full' : 'relative shrink-0'}>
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
        <Palette className="size-[15px]" strokeWidth={1.6} aria-hidden="true" />
      </button>
      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label={t('settings.general.theme')}
          onKeyDown={handleMenuKey}
          className="absolute bottom-full right-0 mb-1.5 z-[var(--z-overlay)] max-h-[calc(100dvh-6rem)] w-52 max-w-[calc(min(16rem,85vw)-1rem)] overflow-y-auto overscroll-contain rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-1 shadow-xl md:fixed md:bottom-2 md:left-[calc(var(--rail-width)+0.75rem)] md:right-auto md:mb-0 md:max-h-[calc(100dvh-1rem)] md:max-w-none"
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
