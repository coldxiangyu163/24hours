export type Locale = 'en' | 'zh-CN';

export type TranslationParams = Record<string, string | number>;

export const LOCALE_STORAGE_KEY = '24hours:locale';
export const STORAGE_KEY = LOCALE_STORAGE_KEY;

export interface ResolveInitialLocaleOptions {
  stored?: string | null;
  navigatorLanguage?: string | null;
}

export function normalizeLocale(raw?: string | null): Locale | null {
  if (!raw || typeof raw !== 'string') return null;
  const normalized = raw.trim().replace(/_/g, '-').toLowerCase();
  if (!normalized) return null;
  if (normalized === 'zh' || normalized.startsWith('zh-')) {
    return 'zh-CN';
  }
  if (normalized === 'en' || normalized.startsWith('en-')) {
    return 'en';
  }
  return null;
}

function readStoredLocale(): string | null {
  try {
    const storage =
      typeof window !== 'undefined' && window.localStorage
        ? window.localStorage
        : typeof globalThis !== 'undefined' &&
            'localStorage' in globalThis &&
            globalThis.localStorage &&
            typeof globalThis.localStorage.getItem === 'function'
          ? globalThis.localStorage
          : null;
    return storage ? storage.getItem(LOCALE_STORAGE_KEY) : null;
  } catch {
    return null;
  }
}

function readNavigatorLanguage(): string | null {
  try {
    if (typeof navigator === 'undefined') return null;
    return navigator.language || navigator.languages?.[0] || null;
  } catch {
    return null;
  }
}

export function resolveInitialLocale(options?: ResolveInitialLocaleOptions): Locale {
  const hasStoredOverride =
    options !== undefined && Object.prototype.hasOwnProperty.call(options, 'stored');
  const rawStored = hasStoredOverride ? options.stored : readStoredLocale();
  const storedLocale = normalizeLocale(rawStored);
  if (storedLocale) return storedLocale;

  const hasNavOverride =
    options !== undefined && Object.prototype.hasOwnProperty.call(options, 'navigatorLanguage');
  const rawNav = hasNavOverride ? options.navigatorLanguage : readNavigatorLanguage();
  const navLocale = normalizeLocale(rawNav);
  if (navLocale) return navLocale;

  return 'en';
}
