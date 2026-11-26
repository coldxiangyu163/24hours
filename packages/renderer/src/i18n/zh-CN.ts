import type { TranslationKey } from './en';
import { SETTINGS_ZH_CN } from './settings.zh-CN';
import { SHELL_ZH_CN } from './shell.zh-CN';

export const ZH_CN_MESSAGES: Record<TranslationKey, string> = {
  ...SHELL_ZH_CN,
  ...SETTINGS_ZH_CN,
};
