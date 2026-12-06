import { useEffect, useRef, useState } from 'react';
import { Check, ChevronRight, Keyboard, Minus, Moon, Plus, Sun } from 'lucide-react';
import { APP_VERSION } from '@24hours/shared';
import { useI18n } from '../../i18n';
import {
  DEFAULT_TERMINAL_FONT_SIZE,
  DEFAULT_TERMINAL_RENDERER,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  useAppStore,
  type TerminalRendererMode,
} from '../../store/appStore';
import { DEFAULT_UI_FONT_SIZE, MAX_UI_FONT_SIZE, MIN_UI_FONT_SIZE } from '../../utils/uiFontSize';
import {
  DEFAULT_TERMINAL_FONT_NAME,
  DEFAULT_UI_FONT_NAME,
  RECOMMENDED_TERMINAL_FONTS,
  RECOMMENDED_UI_FONTS,
  TERMINAL_FONT_PRESETS,
  UI_FONT_PRESETS,
} from '../../utils/fonts';
import { FontPicker } from '../common/FontPicker';
import { Switch } from '../common/Switch';
import { THEME_GROUPS, ThemePreview } from '../common/ThemePreview';

interface FontSizeSettingProps {
  label: string;
  hint: string;
  value: number;
  min: number;
  max: number;
  defaultSize: number;
  testId: string;
  decreaseLabel: string;
  increaseLabel: string;
  resetLabel?: string;
  adjust: (delta: number) => void;
  reset: () => void;
}

const fontSizeButtonClass =
  'inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-40';

function FontSizeSetting({
  label, hint, value, min, max, defaultSize, testId, decreaseLabel, increaseLabel, resetLabel, adjust, reset,
}: FontSizeSettingProps) {
  const { t } = useI18n();
  const decreaseRef = useRef<HTMLButtonElement>(null);
  const increaseRef = useRef<HTMLButtonElement>(null);
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3.5">
      <div className="min-w-0 flex-1 basis-48">
        <div className="text-xs font-medium text-[var(--text-primary)]">{label}</div>
        <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">{hint}</p>
      </div>
      <div className="flex max-w-full flex-wrap items-center gap-2" role="group" aria-label={label}>
        {value !== defaultSize && (
          <button
            type="button"
            data-testid={`${testId}-reset`}
            onClick={() => {
              (value === min ? increaseRef : decreaseRef).current?.focus();
              reset();
            }}
            aria-label={resetLabel}
            className="cursor-pointer rounded-md px-2 py-1 text-[0.6875rem] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
          >
            {t('settings.general.resetFontSize')}
          </button>
        )}
        <div className="inline-flex items-center overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)]">
          <button
            type="button"
            data-testid={`${testId}-decrease`}
            ref={decreaseRef}
            disabled={value <= min}
            onClick={() => adjust(-1)}
            aria-label={decreaseLabel}
            className={fontSizeButtonClass}
          >
            <Minus className="size-3.5" aria-hidden="true" />
          </button>
          <output
            data-testid={`${testId}-value`}
            aria-label={label}
            className="font-mono-code tabular-nums flex h-7 min-w-[3.25rem] items-center justify-center border-x border-[var(--border-subtle)] px-2 text-xs font-medium text-[var(--text-primary)]"
          >
            {value}px
          </output>
          <button
            type="button"
            data-testid={`${testId}-increase`}
            ref={increaseRef}
            disabled={value >= max}
            onClick={() => adjust(1)}
            aria-label={increaseLabel}
            className={fontSizeButtonClass}
          >
            <Plus className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}

export function GeneralSection() {
  const { locale, setLocale, t } = useI18n();
  const themePreset = useAppStore((s) => s.themePreset);
  const setThemePreset = useAppStore((s) => s.setThemePreset);
  const uiFontFamily = useAppStore((s) => s.uiFontFamily ?? DEFAULT_UI_FONT_NAME);
  const setUiFontFamily = useAppStore((s) => s.setUiFontFamily);
  const resetUiFontFamily = useAppStore((s) => s.resetUiFontFamily);
  const terminalFontFamily = useAppStore(
    (s) => s.terminalFontFamily ?? DEFAULT_TERMINAL_FONT_NAME,
  );
  const setTerminalFontFamily = useAppStore((s) => s.setTerminalFontFamily);
  const resetTerminalFontFamily = useAppStore((s) => s.resetTerminalFontFamily);
  const uiFontSize = useAppStore((s) => s.uiFontSize);
  const adjustUiFontSize = useAppStore((s) => s.adjustUiFontSize);
  const resetUiFontSize = useAppStore((s) => s.resetUiFontSize);
  const terminalFontSize = useAppStore((s) => s.terminalFontSize);
  const adjustTerminalFontSize = useAppStore((s) => s.adjustTerminalFontSize);
  const resetTerminalFontSize = useAppStore((s) => s.resetTerminalFontSize);
  const terminalRenderer = useAppStore((s) => s.terminalRenderer ?? DEFAULT_TERMINAL_RENDERER);
  const setTerminalRenderer = useAppStore((s) => s.setTerminalRenderer);
  const setShortcutsModalOpen = useAppStore((s) => s.setShortcutsModalOpen);
  const pushToast = useAppStore((s) => s.pushToast);

  const hasDesktopPrefsBridge = Boolean(
    typeof window !== 'undefined' && window.twentyFourHours?.getDesktopPreferences,
  );
  const hasSystemFontsBridge = Boolean(
    typeof window !== 'undefined' && window.twentyFourHours?.listSystemFonts,
  );
  const [systemFonts, setSystemFonts] = useState<string[]>([]);
  const [systemFontsLoading, setSystemFontsLoading] = useState<boolean>(hasSystemFontsBridge);
  const [minimizeToTrayOnClose, setMinimizeToTrayOnClose] = useState<boolean>(true);
  const [suspendWindowInTray, setSuspendWindowInTray] = useState<boolean>(true);
  const [launchAtLogin, setLaunchAtLogin] = useState<boolean>(false);
  const [trayPrefLoading, setTrayPrefLoading] = useState<boolean>(hasDesktopPrefsBridge);
  const [trayPrefSaving, setTrayPrefSaving] = useState<boolean>(false);
  const [prefReadFailed, setPrefReadFailed] = useState(false);
  const [prefReadAttempt, setPrefReadAttempt] = useState(0);
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(false);

  useEffect(() => {
    const listFonts = window.twentyFourHours?.listSystemFonts;
    if (!listFonts) {
      setSystemFonts([]);
      setSystemFontsLoading(false);
      return;
    }
    let active = true;
    setSystemFontsLoading(true);
    void listFonts()
      .then((fonts) => {
        if (!active) return;
        setSystemFonts(Array.isArray(fonts) ? fonts : []);
      })
      .catch(() => {
        if (active) setSystemFonts([]);
      })
      .finally(() => {
        if (active) setSystemFontsLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const getPrefs = window.twentyFourHours?.getDesktopPreferences;
    if (!getPrefs) return;
    let active = true;
    setTrayPrefLoading(true);
    void getPrefs()
      .then((prefs) => {
        if (!active) return;
        setPrefReadFailed(false);
        if (typeof prefs?.minimizeToTrayOnClose === 'boolean') {
          setMinimizeToTrayOnClose(prefs.minimizeToTrayOnClose);
        }
        if (typeof prefs?.suspendWindowInTray === 'boolean') {
          setSuspendWindowInTray(prefs.suspendWindowInTray);
        }
        if (typeof prefs?.launchAtLogin === 'boolean') {
          setLaunchAtLogin(prefs.launchAtLogin);
        }
      })
      .catch(() => {
        if (active) setPrefReadFailed(true);
      })
      .finally(() => {
        if (active) setTrayPrefLoading(false);
      });
    return () => {
      active = false;
    };
  }, [prefReadAttempt]);

  const handleToggleTrayClose = async (next: boolean) => {
    const setPrefs = window.twentyFourHours?.setDesktopPreferences;
    if (!setPrefs) return;
    const prev = minimizeToTrayOnClose;
    setMinimizeToTrayOnClose(next);
    setTrayPrefSaving(true);
    try {
      const updated = await setPrefs({ minimizeToTrayOnClose: next });
      if (updated?.minimizeToTrayOnClose !== next) {
        setMinimizeToTrayOnClose(updated?.minimizeToTrayOnClose ?? prev);
        pushToast({ title: t('settings.general.trayErrorToast'), tone: 'error' });
        return;
      }
      if (typeof updated?.suspendWindowInTray === 'boolean') {
        setSuspendWindowInTray(updated.suspendWindowInTray);
      }
      pushToast({
        title: next
          ? t('settings.general.trayEnabledToast')
          : t('settings.general.trayDisabledToast'),
        tone: 'info',
      });
    } catch (err) {
      setMinimizeToTrayOnClose(prev);
      pushToast({
        title: t('settings.general.trayErrorToast'),
        description: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setTrayPrefSaving(false);
    }
  };

  const handleToggleTraySuspend = async (next: boolean) => {
    const setPrefs = window.twentyFourHours?.setDesktopPreferences;
    if (!setPrefs) return;
    const prev = suspendWindowInTray;
    setSuspendWindowInTray(next);
    setTrayPrefSaving(true);
    try {
      const updated = await setPrefs({ suspendWindowInTray: next });
      if (updated?.suspendWindowInTray !== next) {
        setSuspendWindowInTray(updated?.suspendWindowInTray ?? prev);
        pushToast({ title: t('settings.general.suspendErrorToast'), tone: 'error' });
        return;
      }
      pushToast({
        title: next
          ? t('settings.general.suspendEnabledToast')
          : t('settings.general.suspendDisabledToast'),
        tone: 'info',
      });
    } catch (err) {
      setSuspendWindowInTray(prev);
      pushToast({
        title: t('settings.general.suspendErrorToast'),
        description: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setTrayPrefSaving(false);
    }
  };

  const handleToggleLaunchAtLogin = async (next: boolean) => {
    const setPrefs = window.twentyFourHours?.setDesktopPreferences;
    if (!setPrefs) return;
    const prev = launchAtLogin;
    setLaunchAtLogin(next);
    setTrayPrefSaving(true);
    try {
      const updated = await setPrefs({ launchAtLogin: next });
      const actual =
        typeof updated?.launchAtLogin === 'boolean' ? updated.launchAtLogin : undefined;
      if (actual !== next) {
        setLaunchAtLogin(actual ?? prev);
        pushToast({
          title: t('settings.general.launchAtLoginErrorToast'),
          tone: 'error',
        });
        return;
      }
      setLaunchAtLogin(actual);
      pushToast({
        title: actual
          ? t('settings.general.launchAtLoginEnabledToast')
          : t('settings.general.launchAtLoginDisabledToast'),
        tone: 'info',
      });
    } catch (err) {
      setLaunchAtLogin(prev);
      pushToast({
        title: t('settings.general.launchAtLoginErrorToast'),
        description: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setTrayPrefSaving(false);
    }
  };

  const segmentedTrackClass =
    'inline-flex shrink-0 items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5 dark:bg-[var(--bg-app)]';

  const getSegmentClass = (active: boolean) =>
    `inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-3 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 ${
      active
        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-subtle)] dark:bg-[var(--bg-elevated)] dark:ring-[var(--border-default)]'
        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
    }`;

  const rendererLabel =
    terminalRenderer === 'auto'
      ? t('settings.general.terminalRendererAuto')
      : terminalRenderer === 'webgl'
        ? t('settings.general.terminalRendererWebgl')
        : t('settings.general.terminalRendererDom');
  const traySleepSummary = !minimizeToTrayOnClose
    ? t('settings.general.summaryTraySuspendPaused')
    : suspendWindowInTray
      ? t('settings.general.summaryTraySuspendOn')
      : t('settings.general.summaryTraySuspendOff');
  const desktopPrefsReady = hasDesktopPrefsBridge && !trayPrefLoading && !prefReadFailed;
  const advancedSummary = desktopPrefsReady
    ? `${t('settings.general.summaryRenderer', { mode: rendererLabel })} · ${traySleepSummary}`
    : t('settings.general.summaryRenderer', { mode: rendererLabel });

  return (
    <section id="settings-general" data-testid="general-section" className="space-y-5">
      <div>
        <h3 className="text-base font-semibold leading-6 tracking-[-0.02em] text-[var(--text-primary)]">
          {t('settings.tab.general')}
        </h3>
        <p className="mt-1 text-xs text-[var(--text-muted)]">{t('settings.general.subtitle')}</p>
      </div>

      {/* Card 1: Appearance & Language */}
      <div className="space-y-2">
        <h4 className="px-0.5 text-xs font-medium text-[var(--text-secondary)]">
          {t('settings.general.appearanceLanguage')}
        </h4>
        <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {/* Language */}
          <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5 sm:flex-nowrap">
            <div className="min-w-0">
              <div className="text-xs font-medium text-[var(--text-primary)]">
                {t('settings.general.language')}
              </div>
              <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                {t('settings.general.languageHint')}
              </p>
            </div>
            <div className={segmentedTrackClass} role="group" aria-label={t('settings.general.language')}>
              <button
                type="button"
                data-testid="locale-switch-zh"
                aria-pressed={locale === 'zh-CN'}
                onClick={() => setLocale('zh-CN')}
                className={getSegmentClass(locale === 'zh-CN')}
              >
                中文
              </button>
              <button
                type="button"
                data-testid="locale-switch-en"
                aria-pressed={locale === 'en'}
                onClick={() => setLocale('en')}
                className={getSegmentClass(locale === 'en')}
              >
                English
              </button>
            </div>
          </div>

          {/* Theme */}
          <div className="@container px-4 py-3.5">
            <div className="text-xs font-medium text-[var(--text-primary)]">
              {t('settings.general.theme')}
            </div>
            <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
              {t('settings.general.themeHint')}
            </p>
            <div role="group" aria-label={t('settings.general.theme')} className="mt-3 grid gap-4 @2xl:grid-cols-4">
              {THEME_GROUPS.map(({ appearance, labelKey, presets }) => (
                <fieldset key={appearance} className={appearance === 'dark' ? 'min-w-0 @2xl:col-span-3' : 'min-w-0'}>
                  <legend className="mb-1.5 flex items-center gap-1.5 text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                    {appearance === 'dark' ? <Moon className="size-3" aria-hidden="true" /> : <Sun className="size-3" aria-hidden="true" />}
                    {t(labelKey)}
                  </legend>
                  <div className={`grid grid-cols-2 gap-2 @md:grid-cols-3 ${appearance === 'light' ? '@2xl:grid-cols-1' : ''}`}>
                    {presets.map((preset) => {
                      const active = preset.id === themePreset;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          data-testid={`theme-switch-${preset.id}`}
                          aria-pressed={active}
                          onClick={() => setThemePreset(preset.id)}
                          className={`flex min-w-0 cursor-pointer flex-col gap-1.5 rounded-lg border p-1 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-fg)] ${
                            active
                              ? 'border-[var(--accent-fg)] bg-[var(--accent-soft)]'
                              : 'border-[var(--border-default)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]'
                          }`}
                        >
                          <ThemePreview preset={preset} />
                          <span className="grid w-full grid-cols-[1fr_0.875rem] items-center gap-1 px-1.5 pb-1 text-xs leading-4 font-medium text-[var(--text-primary)]">
                            <span className="min-w-0">{t(`theme.preset.${preset.id}`)}</span>
                            {active && <Check aria-hidden="true" className="size-3.5 text-[var(--accent-fg)]" strokeWidth={2.5} />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </fieldset>
              ))}
            </div>
          </div>

          <FontPicker
            kind="ui"
            label={t('settings.general.uiFont')}
            hint={t('settings.general.uiFontHint')}
            value={uiFontFamily}
            defaultValue={DEFAULT_UI_FONT_NAME}
            presets={UI_FONT_PRESETS}
            recommendedFonts={RECOMMENDED_UI_FONTS}
            systemFonts={systemFonts}
            loadingSystemFonts={systemFontsLoading}
            hasSystemFontsBridge={hasSystemFontsBridge}
            testId="ui-font"
            resetLabel={t('settings.general.resetUiFont')}
            onChange={setUiFontFamily}
            onReset={resetUiFontFamily}
          />

          <FontPicker
            kind="terminal"
            label={t('settings.general.terminalFont')}
            hint={t('settings.general.terminalFontHint')}
            value={terminalFontFamily}
            defaultValue={DEFAULT_TERMINAL_FONT_NAME}
            presets={TERMINAL_FONT_PRESETS}
            recommendedFonts={RECOMMENDED_TERMINAL_FONTS}
            systemFonts={systemFonts}
            loadingSystemFonts={systemFontsLoading}
            hasSystemFontsBridge={hasSystemFontsBridge}
            testId="terminal-font"
            resetLabel={t('settings.general.resetTerminalFont')}
            onChange={setTerminalFontFamily}
            onReset={resetTerminalFontFamily}
          />

          <FontSizeSetting
            label={t('settings.general.uiFontSize')}
            hint={t('settings.general.uiFontSizeHint')}
            value={uiFontSize}
            min={MIN_UI_FONT_SIZE}
            max={MAX_UI_FONT_SIZE}
            defaultSize={DEFAULT_UI_FONT_SIZE}
            testId="ui-font-size"
            decreaseLabel={t('settings.general.decreaseUiFontSize')}
            increaseLabel={t('settings.general.increaseUiFontSize')}
            resetLabel={t('settings.general.resetUiFontSize')}
            adjust={adjustUiFontSize}
            reset={resetUiFontSize}
          />

          <FontSizeSetting
            label={t('settings.general.terminalFontSize')}
            hint={t('settings.general.terminalFontSizeHint')}
            value={terminalFontSize}
            min={MIN_TERMINAL_FONT_SIZE}
            max={MAX_TERMINAL_FONT_SIZE}
            defaultSize={DEFAULT_TERMINAL_FONT_SIZE}
            testId="font-size"
            decreaseLabel={t('settings.general.decreaseFontSize')}
            increaseLabel={t('settings.general.increaseFontSize')}
            adjust={adjustTerminalFontSize}
            reset={resetTerminalFontSize}
          />
        </div>
      </div>

      {/* Card 2: Desktop & Shortcuts */}
      <div className="space-y-2">
        <h4 className="px-0.5 text-xs font-medium text-[var(--text-secondary)]">
          {t('settings.general.desktopShortcuts')}
        </h4>
        <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {hasDesktopPrefsBridge && trayPrefLoading && (
            <p role="status" className="px-4 py-3.5 text-xs text-[var(--text-muted)]">{t('settings.general.loadingPreferences')}</p>
          )}
          {hasDesktopPrefsBridge && !trayPrefLoading && prefReadFailed && (
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
              <p role="alert" className="text-xs text-[var(--text-secondary)]">{t('settings.general.preferencesUnavailable')}</p>
              <button type="button" className="focus-ring rounded-md border border-[var(--border-default)] px-3 py-1.5 text-xs font-medium" disabled={trayPrefLoading} onClick={() => setPrefReadAttempt((attempt) => attempt + 1)}>{t('settings.retry')}</button>
            </div>
          )}
          {desktopPrefsReady && (
            <>
              <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                <div className="min-w-0">
                  <label
                    htmlFor="tray-close-toggle-input"
                    className="cursor-pointer text-xs font-medium text-[var(--text-primary)]"
                  >
                    {t('settings.general.minimizeToTray')}
                  </label>
                  <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                    {t('settings.general.minimizeToTrayHint')}
                  </p>
                </div>

                <Switch
                  id="tray-close-toggle-input"
                  data-testid="tray-close-toggle"
                  disabled={trayPrefLoading || trayPrefSaving}
                  checked={minimizeToTrayOnClose}
                  onChange={(next) => void handleToggleTrayClose(next)}
                  aria-label={t('settings.general.minimizeToTray')}
                />
              </div>

              <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                <div className="min-w-0">
                  <label
                    htmlFor="launch-at-login-toggle-input"
                    className="cursor-pointer text-xs font-medium text-[var(--text-primary)]"
                  >
                    {t('settings.general.launchAtLogin')}
                  </label>
                  <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                    {t('settings.general.launchAtLoginHint')}
                  </p>
                </div>

                <Switch
                  id="launch-at-login-toggle-input"
                  data-testid="launch-at-login-toggle"
                  disabled={trayPrefLoading || trayPrefSaving}
                  checked={launchAtLogin}
                  onChange={(next) => void handleToggleLaunchAtLogin(next)}
                  aria-label={t('settings.general.launchAtLogin')}
                />
              </div>
            </>
          )}

          <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5 sm:flex-nowrap">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-xs font-medium text-[var(--text-primary)]">
                  {t('settings.general.shortcutsAndVersion')}
                </span>
                <span className="font-mono-code tabular-nums rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-secondary)]">
                  {t('settings.general.version', { version: APP_VERSION })}
                </span>
              </div>
              <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                {t('settings.general.shortcutsHint')}
              </p>
            </div>

            <button
              type="button"
              data-testid="open-shortcuts-button"
              onClick={() => setShortcutsModalOpen(true)}
              className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
            >
              <Keyboard className="h-3.5 w-3.5 text-[var(--text-muted)]" aria-hidden="true" />
              <span>{t('settings.general.keyboardShortcuts')}</span>
            </button>
          </div>
        </div>
      </div>

      {/* L3: Advanced Performance & Compatibility (default collapsed) */}
      <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <button
          type="button"
          data-testid="general-advanced-toggle"
          aria-expanded={advancedOpen}
          aria-controls="general-advanced-panel"
          onClick={() => setAdvancedOpen((prev) => !prev)}
          className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-[var(--bg-elevated)]/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
        >
          <div className="flex min-w-0 items-center gap-2">
            <ChevronRight
              className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform ${
                advancedOpen ? 'rotate-90' : ''
              }`}
              aria-hidden="true"
            />
            <span className="truncate text-xs font-medium text-[var(--text-secondary)]">
              {t('settings.general.advancedPerf')}
            </span>
          </div>
          {!advancedOpen && (
            <span
              data-testid="general-advanced-summary"
              className="truncate text-[0.6875rem] text-[var(--text-muted)]"
            >
              {advancedSummary}
            </span>
          )}
        </button>

        {advancedOpen && (
          <div
            id="general-advanced-panel"
            data-testid="general-advanced-panel"
            className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]"
          >
            {/* Terminal Renderer */}
            <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5 sm:flex-nowrap">
              <div className="min-w-0">
                <div className="text-xs font-medium text-[var(--text-primary)]">
                  {t('settings.general.terminalRenderer')}
                </div>
                <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                  {t('settings.general.terminalRendererHint')}
                </p>
              </div>
              <div
                className={segmentedTrackClass}
                role="group"
                aria-label={t('settings.general.terminalRenderer')}
              >
                {(
                  [
                    { value: 'auto', labelKey: 'settings.general.terminalRendererAuto' },
                    { value: 'webgl', labelKey: 'settings.general.terminalRendererWebgl' },
                    { value: 'dom', labelKey: 'settings.general.terminalRendererDom' },
                  ] as const satisfies readonly {
                    value: TerminalRendererMode;
                    labelKey:
                      | 'settings.general.terminalRendererAuto'
                      | 'settings.general.terminalRendererWebgl'
                      | 'settings.general.terminalRendererDom';
                  }[]
                ).map(({ value, labelKey }) => (
                  <button
                    key={value}
                    type="button"
                    data-testid={`terminal-renderer-${value}`}
                    aria-pressed={terminalRenderer === value}
                    onClick={() => setTerminalRenderer(value)}
                    className={getSegmentClass(terminalRenderer === value)}
                  >
                    {t(labelKey)}
                  </button>
                ))}
              </div>
            </div>

            {desktopPrefsReady && (
              <div
                className={`flex items-center justify-between gap-4 px-4 py-3.5 transition-opacity ${
                  minimizeToTrayOnClose ? '' : 'opacity-55'
                }`}
              >
                <div className="min-w-0">
                  <label
                    htmlFor="tray-suspend-toggle-input"
                    className={`text-xs font-medium text-[var(--text-primary)] ${
                      minimizeToTrayOnClose ? 'cursor-pointer' : 'cursor-not-allowed'
                    }`}
                  >
                    {t('settings.general.suspendInTray')}
                  </label>
                  <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                    {t('settings.general.suspendInTrayHint')}
                  </p>
                </div>

                <Switch
                  id="tray-suspend-toggle-input"
                  data-testid="tray-suspend-toggle"
                  disabled={trayPrefLoading || trayPrefSaving || !minimizeToTrayOnClose}
                  checked={suspendWindowInTray}
                  onChange={(next) => void handleToggleTraySuspend(next)}
                  aria-label={t('settings.general.suspendInTray')}
                />
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
