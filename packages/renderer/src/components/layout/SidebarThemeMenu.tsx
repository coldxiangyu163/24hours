import { Fragment } from 'react';
import { Palette } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { THEME_GROUPS, ThemePreview } from '../common/ThemePreview';
import { Menu, MenuLabel, MenuRadioItem, MenuSeparator } from '../ui/menu';
import { Tooltip } from '../ui/tooltip';

// 侧栏底部的主题菜单：定位、键盘与焦点由 Menu 负责，这里只给触发键的侧栏导航外观和按明暗分组的选项。
export function SidebarThemeMenu({ collapsed = false }: { collapsed?: boolean }) {
  const { t } = useI18n();
  const themePreset = useAppStore((s) => s.themePreset);
  const setThemePreset = useAppStore((s) => s.setThemePreset);
  const triggerLabel = t('theme.chooseCurrent', { name: t(`theme.preset.${themePreset}`) });

  return (
    <Menu
      aria-label={t('settings.general.theme')}
      // 收起的窄侧栏里向右展开；展开的侧栏里触发键在行尾，菜单右边对齐它
      align={collapsed ? 'start' : 'end'}
      testId="sidebar-theme-menu"
      trigger={(props) => (
        <Tooltip content={triggerLabel}>
          <button
            {...props}
            type="button"
            data-testid="theme-toggle"
            aria-label={triggerLabel}
            className={`focus-ring-inset flex cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-elevated)]/65 hover:text-[var(--text-primary)] ${
              collapsed
                ? 'h-[44px] w-full md:h-[30px] md:pointer-coarse:h-[44px]'
                : 'min-h-[44px] min-w-[44px] shrink-0 md:min-h-[30px] md:min-w-[26px] md:pointer-coarse:min-h-[44px] md:pointer-coarse:min-w-[44px]'
            } ${props['aria-expanded'] ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]' : 'text-[var(--text-muted)]'}`}
          >
            <Palette className="size-[15px]" strokeWidth={1.6} aria-hidden="true" />
          </button>
        </Tooltip>
      )}
    >
      {THEME_GROUPS.map(({ appearance, labelKey, presets }, index) => (
        <Fragment key={appearance}>
          {index > 0 && <MenuSeparator />}
          <MenuLabel>{t(labelKey)}</MenuLabel>
          {presets.map((preset) => (
            <MenuRadioItem
              key={preset.id}
              checked={themePreset === preset.id}
              onSelect={() => setThemePreset(preset.id)}
            >
              {/* MenuRadioItem 没有图标位，预览放在文字前，居中对齐文字 */}
              <span className="mr-2 inline-flex align-middle">
                <ThemePreview preset={preset} compact />
              </span>
              {t(`theme.preset.${preset.id}`)}
            </MenuRadioItem>
          ))}
        </Fragment>
      ))}
    </Menu>
  );
}
