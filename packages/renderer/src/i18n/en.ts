import { SETTINGS_EN } from './settings.en';
import { SHELL_EN } from './shell.en';

export const EN_MESSAGES = {
  ...SHELL_EN,
  ...SETTINGS_EN,
} as const;

export type TranslationKey = keyof typeof EN_MESSAGES;
