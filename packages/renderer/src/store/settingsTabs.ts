import type { SettingsTabId } from './types';

/** 属于当前工作区的设置页签：没有打开的工作区时不显示，切换或关闭工作区时回到“通用”。 */
export const WORKSPACE_SETTINGS_TABS: readonly SettingsTabId[] = ['squad', 'policy', 'patrols'];

export function isWorkspaceSettingsTab(tab: SettingsTabId | null | undefined): boolean {
  return tab != null && WORKSPACE_SETTINGS_TABS.includes(tab);
}
