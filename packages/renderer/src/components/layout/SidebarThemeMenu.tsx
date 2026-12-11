import { Fragment } from 'react';
import { Palette } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { THEME_GROUPS, ThemePreview } from '../common/ThemePreview';
import { listRowClass } from '../ui/list-row';
import { Menu, MenuGroup, MenuRadioItem, MenuSeparator } from '../ui/menu';
import { Tooltip } from '../ui/tooltip';

// 侧栏底部的主题菜单：定位、键盘与焦点由 Menu 负责，这里只给触发键的侧栏行外观和按明暗分组的选项。
// 触发键是侧栏的导航行（28 高、触屏 44），菜单打开时是选中底。收起的窄侧栏里占满一行；
// 展开的侧栏里跟在「设置」后面，只放图标，按内容宽。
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
            data-density="compact"
            data-selected={props['aria-expanded'] || undefined}
            aria-label={triggerLabel}
            className={listRowClass(
              { density: 'compact', selected: props['aria-expanded'] },
              collapsed ? 'justify-center' : 'w-auto shrink-0 justify-center pointer-coarse:min-w-11',
            )}
          >
            <Palette className="size-[15px]" strokeWidth={1.6} aria-hidden="true" />
          </button>
        </Tooltip>
      )}
    >
      {THEME_GROUPS.map(({ appearance, labelKey, presets }, index) => (
        <Fragment key={appearance}>
          {index > 0 && <MenuSeparator />}
          <MenuGroup label={t(labelKey)}>
            {presets.map((preset) => (
              <MenuRadioItem
                key={preset.id}
                checked={themePreset === preset.id}
                icon={<ThemePreview preset={preset} compact />}
                onSelect={() => setThemePreset(preset.id)}
              >
                {t(`theme.preset.${preset.id}`)}
              </MenuRadioItem>
            ))}
          </MenuGroup>
        </Fragment>
      ))}
    </Menu>
  );
}
