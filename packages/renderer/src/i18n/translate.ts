import { EN_MESSAGES, type TranslationKey } from './en';
import type { Locale, TranslationParams } from './types';
import { ZH_CN_MESSAGES } from './zh-CN';

const MESSAGES: Record<Locale, Record<TranslationKey, string>> = {
  en: EN_MESSAGES,
  'zh-CN': ZH_CN_MESSAGES,
};

export function translate(
  locale: Locale,
  key: TranslationKey,
  params?: TranslationParams,
): string {
  const dictionary = MESSAGES[locale] ?? EN_MESSAGES;
  const template = dictionary[key] ?? EN_MESSAGES[key] ?? String(key);
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) && params[name] !== undefined
      ? String(params[name])
      : `{${name}}`,
  );
}
