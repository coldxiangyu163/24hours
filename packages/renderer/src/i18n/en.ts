import { DELIVERY_EN } from './delivery.en';
import { BOARD_EN } from './board.en';
import { COMMON_EN } from './common.en';
import { PANES_EN } from './panes.en';
import { PATROLS_EN } from './patrols.en';
import { SETTINGS_EN } from './settings.en';
import { SHELL_EN } from './shell.en';
import { TEAM_DRAFT_EN } from './teamDraft.en';

export const EN_MESSAGES = {
  ...SHELL_EN,
  ...TEAM_DRAFT_EN,
  ...SETTINGS_EN,
  ...PANES_EN,
  ...BOARD_EN,
  ...DELIVERY_EN,
  ...PATROLS_EN,
  ...COMMON_EN,
} as const;

export type TranslationKey = keyof typeof EN_MESSAGES;
