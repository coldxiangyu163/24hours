import { useCallback } from 'react';
import { useAppStore } from '../store/appStore';
import { EN_MESSAGES, type TranslationKey } from './en';
import {
  LOCALE_STORAGE_KEY,
  STORAGE_KEY,
  normalizeLocale,
  resolveInitialLocale,
  type Locale,
  type ResolveInitialLocaleOptions,
  type TranslationParams,
} from './types';
import { ZH_CN_MESSAGES } from './zh-CN';

export {
  EN_MESSAGES,
  ZH_CN_MESSAGES,
  LOCALE_STORAGE_KEY,
  STORAGE_KEY,
  normalizeLocale,
  resolveInitialLocale,
};
export type { Locale, ResolveInitialLocaleOptions, TranslationKey, TranslationParams };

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

export function useI18n() {
  const locale = useAppStore((s) => s.locale);
  const setLocale = useAppStore((s) => s.setLocale);
  const t = useCallback(
    (key: TranslationKey, params?: TranslationParams) => translate(locale, key, params),
    [locale],
  );
  return { locale, setLocale, t };
}
