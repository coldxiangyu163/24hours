import { useCallback } from 'react';
import { useAppStore } from '../store/appStore';
import { EN_MESSAGES, type TranslationKey } from './en';
import { translate } from './translate';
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
  translate,
};
export type { Locale, ResolveInitialLocaleOptions, TranslationKey, TranslationParams };

export function useI18n() {
  const locale = useAppStore((s) => s.locale);
  const setLocale = useAppStore((s) => s.setLocale);
  const t = useCallback(
    (key: TranslationKey, params?: TranslationParams) => translate(locale, key, params),
    [locale],
  );
  return { locale, setLocale, t };
}
