import { DELIVERY_ZH_CN } from './delivery.zh-CN';
import { BOARD_ZH_CN } from './board.zh-CN';
import { COMMON_ZH_CN } from './common.zh-CN';
import type { TranslationKey } from './en';
import { PANES_ZH_CN } from './panes.zh-CN';
import { PATROLS_ZH_CN } from './patrols.zh-CN';
import { SETTINGS_ZH_CN } from './settings.zh-CN';
import { SHELL_ZH_CN } from './shell.zh-CN';
import { TEAM_DRAFT_ZH_CN } from './teamDraft.zh-CN';

export const ZH_CN_MESSAGES: Record<TranslationKey, string> = {
  ...SHELL_ZH_CN,
  ...TEAM_DRAFT_ZH_CN,
  ...SETTINGS_ZH_CN,
  ...PANES_ZH_CN,
  ...BOARD_ZH_CN,
  ...DELIVERY_ZH_CN,
  ...PATROLS_ZH_CN,
  ...COMMON_ZH_CN,
};
