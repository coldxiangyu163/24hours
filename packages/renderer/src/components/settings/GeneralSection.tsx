import { useEffect, useRef, useState } from 'react';
import { Check, ChevronRight, Keyboard, Minus, Moon, Plus, Sun } from 'lucide-react';
import { APP_VERSION } from '@24hours/shared';
import { useI18n } from '../../i18n';
import {
  DEFAULT_TERMINAL_FONT_WEIGHT,
  DEFAULT_TERMINAL_LINE_HEIGHT,
  DEFAULT_TERMINAL_MIN_CONTRAST,
  DEFAULT_TERMINAL_RENDERER,
  MAX_TERMINAL_FONT_SIZE,
  MAX_TERMINAL_LINE_HEIGHT,
  MIN_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_LINE_HEIGHT,
  TERMINAL_LINE_HEIGHT_STEP,
  useAppStore,
  type TerminalMinimumContrastRatio,
  type TerminalRendererMode,
} from '../../store/appStore';
import type { TerminalFontWeightPreference } from '../../utils/platform';
import { DEFAULT_UI_FONT_SIZE, UI_FONT_SIZES } from '../../utils/uiFontSize';
import {
  DEFAULT_TERMINAL_FONT_NAME,
  DEFAULT_UI_FONT_NAME,
  RECOMMENDED_TERMINAL_FONTS,
  RECOMMENDED_UI_FONTS,
  TERMINAL_FONT_PRESETS,
  UI_FONT_PRESETS,
  type FontPreset,
} from '../../utils/fonts';
import { FontPicker } from '../common/FontPicker';
import { Switch } from '../common/Switch';
import { THEME_GROUPS, ThemePreview } from '../common/ThemePreview';
import { SoftwareUpdateSection } from './SoftwareUpdateSection';
import {
  getSegmentClass,
  segmentedTrackClass,
  settingsButtonClass,
  settingsCardClass,
  settingsHeadingClass,
  settingsHintClass,
  settingsLabelClass,
  settingsPageClass,
  settingsRowBoxClass,
  stepperGroupClass,
  stepperValueClass,
} from './settingsStyles';

interface TypographyRowProps {
  kind: 'ui' | 'terminal';
  label: string;
  hint: string;
  fontValue: string;
  defaultFontValue: string;
  presets: readonly FontPreset[];
  recommendedFonts: readonly string[];
  systemFonts: readonly string[];
  loadingSystemFonts: boolean;
  hasSystemFontsBridge: boolean;
  fontTestId: string;
  fontResetAriaLabel: string;
  onFontChange: (fontName: string) => void;
  onResetFont: () => void;
  size: TypographySize;
}

/**
 * 字号控件：界面字号是离散档位（分段），终端字号是步进器。
 * 终端字号默认跟随界面，`custom` 表示单独设置过，此时显示“跟随界面”。
 */
type TypographySize =
  | {
      control: 'levels';
      label: string;
      value: number;
      levels: readonly number[];
      defaultValue: number;
      testId: string;
      resetAriaLabel: string;
      onSelect: (size: number) => void;
      onReset: () => void;
    }
  | {
      control: 'stepper';
      label: string;
      value: number;
      min: number;
      max: number;
      custom: boolean;
      testId: string;
      decreaseLabel: string;
      increaseLabel: string;
      resetLabel: string;
      resetAriaLabel: string;
      onAdjust: (delta: number) => void;
      onReset: () => void;
    };

const fontSizeButtonClass =
  'focus-ring-inset inline-flex h-full w-8 shrink-0 cursor-pointer items-center justify-center text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40';

const typographyResetButtonClass =
  'focus-ring inline-flex h-8 shrink-0 cursor-pointer items-center whitespace-nowrap rounded-md px-2 text-xs font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] pointer-coarse:min-h-11';

function TypographyRow({
  kind,
  label,
  hint,
  fontValue,
  defaultFontValue,
  presets,
  recommendedFonts,
  systemFonts,
  loadingSystemFonts,
  hasSystemFontsBridge,
  fontTestId,
  fontResetAriaLabel,
  onFontChange,
  onResetFont,
  size,
}: TypographyRowProps) {
  const { t } = useI18n();
  const fontTriggerRef = useRef<HTMLButtonElement>(null);
  const decreaseRef = useRef<HTMLButtonElement>(null);
  const increaseRef = useRef<HTMLButtonElement>(null);
  const levelsRef = useRef<HTMLDivElement>(null);
  const isDefaultFont = fontValue.toLowerCase() === defaultFontValue.toLowerCase();
  const isDefaultSize = size.control === 'levels' ? size.value === size.defaultValue : !size.custom;
  const hasResets = !isDefaultFont || !isDefaultSize;

  const resetSize = () => {
    size.onReset();
    // 重置后焦点留在字号控件上，不落到消失的重置按钮
    if (size.control === 'levels') {
      levelsRef.current
        ?.querySelector<HTMLButtonElement>(`[data-ui-font-size="${size.defaultValue}"]`)
        ?.focus({ preventScroll: true });
    } else {
      (size.value <= size.min ? increaseRef : decreaseRef).current?.focus();
    }
  };

  return (
    <div
      data-testid={`${fontTestId}-row`}
      className={`flex flex-col gap-2.5 ${settingsRowBoxClass} @[40rem]:flex-row @[40rem]:items-center @[40rem]:justify-between @[40rem]:gap-6`}
    >
      <div className="min-w-0 flex-1">
        <div className={settingsLabelClass}>{label}</div>
        <p className={settingsHintClass}>{hint}</p>
      </div>

      <div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-1.5 @[40rem]:shrink-0 @[40rem]:flex-nowrap">
        {hasResets && (
          <div
            data-testid={`${fontTestId}-resets`}
            className="order-2 flex w-full shrink-0 items-center justify-end gap-0.5 @[40rem]:order-1 @[40rem]:w-auto"
          >
            {!isDefaultFont && (
              <button
                type="button"
                data-testid={`${fontTestId}-reset`}
                onClick={() => {
                  onResetFont();
                  fontTriggerRef.current?.focus({ preventScroll: true });
                }}
                aria-label={fontResetAriaLabel}
                className={typographyResetButtonClass}
              >
                {t('settings.general.resetFont')}
              </button>
            )}
            {!isDefaultSize && (
              <button
                type="button"
                data-testid={`${size.testId}-reset`}
                onClick={resetSize}
                aria-label={size.resetAriaLabel}
                className={typographyResetButtonClass}
              >
                {size.control === 'levels' ? t('settings.general.resetFontSize') : size.resetLabel}
              </button>
            )}
          </div>
        )}

        <div
          data-testid={`${fontTestId}-controls`}
          className="order-1 flex w-full min-w-0 flex-wrap items-center justify-end gap-2 sm:w-auto sm:shrink-0 sm:flex-nowrap @[40rem]:order-2"
        >
          <FontPicker
            kind={kind}
            label={label}
            value={fontValue}
            presets={presets}
            recommendedFonts={recommendedFonts}
            systemFonts={systemFonts}
            loadingSystemFonts={loadingSystemFonts}
            hasSystemFontsBridge={hasSystemFontsBridge}
            testId={fontTestId}
            triggerRef={fontTriggerRef}
            onChange={onFontChange}
          />

          {size.control === 'levels' ? (
            <div
              ref={levelsRef}
              role="group"
              aria-label={size.label}
              data-testid={`${size.testId}-levels`}
              className={segmentedTrackClass}
            >
              {size.levels.map((level) => (
                <button
                  key={level}
                  type="button"
                  data-testid={`${size.testId}-${level}`}
                  data-ui-font-size={level}
                  aria-pressed={size.value === level}
                  aria-label={`${level}px`}
                  onClick={() => size.onSelect(level)}
                  className={`${getSegmentClass(size.value === level)} min-w-9 justify-center px-2`}
                >
                  {level}
                </button>
              ))}
            </div>
          ) : (
            <div
              role="group"
              aria-label={size.label}
              className={stepperGroupClass}
            >
              <button
                type="button"
                data-testid={`${size.testId}-decrease`}
                ref={decreaseRef}
                disabled={size.value <= size.min}
                onClick={() => size.onAdjust(-1)}
                aria-label={size.decreaseLabel}
                className={fontSizeButtonClass}
              >
                <Minus className="size-3.5" aria-hidden="true" />
              </button>
              <output
                data-testid={`${size.testId}-value`}
                aria-label={size.label}
                className={stepperValueClass}
              >
                {size.value}px
              </output>
              <button
                type="button"
                data-testid={`${size.testId}-increase`}
                ref={increaseRef}
                disabled={size.value >= size.max}
                onClick={() => size.onAdjust(1)}
                aria-label={size.increaseLabel}
                className={fontSizeButtonClass}
              >
                <Plus className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          )}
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
  const setUiFontSize = useAppStore((s) => s.setUiFontSize);
  const resetUiFontSize = useAppStore((s) => s.resetUiFontSize);
  const terminalFontSize = useAppStore((s) => s.terminalFontSize);
  const terminalFontSizeFollowsUi = useAppStore((s) => s.terminalFontSizeFollowsUi);
  const adjustTerminalFontSize = useAppStore((s) => s.adjustTerminalFontSize);
  const resetTerminalFontSize = useAppStore((s) => s.resetTerminalFontSize);
  const terminalLineHeight = useAppStore(
    (s) => s.terminalLineHeight ?? DEFAULT_TERMINAL_LINE_HEIGHT,
  );
  const adjustTerminalLineHeight = useAppStore((s) => s.adjustTerminalLineHeight);
  const resetTerminalLineHeight = useAppStore((s) => s.resetTerminalLineHeight);
  const terminalFontWeight = useAppStore(
    (s) => s.terminalFontWeight ?? DEFAULT_TERMINAL_FONT_WEIGHT,
  );
  const setTerminalFontWeight = useAppStore((s) => s.setTerminalFontWeight);
  const resetTerminalFontWeight = useAppStore((s) => s.resetTerminalFontWeight);
  const terminalMinContrast = useAppStore(
    (s) => s.terminalMinContrast ?? DEFAULT_TERMINAL_MIN_CONTRAST,
  );
  const setTerminalMinContrast = useAppStore((s) => s.setTerminalMinContrast);
  const resetTerminalMinContrast = useAppStore((s) => s.resetTerminalMinContrast);
  const terminalRenderer = useAppStore((s) => s.terminalRenderer ?? DEFAULT_TERMINAL_RENDERER);
  const setTerminalRenderer = useAppStore((s) => s.setTerminalRenderer);
  const setShortcutsModalOpen = useAppStore((s) => s.setShortcutsModalOpen);
  const pushToast = useAppStore((s) => s.pushToast);

  const lineHeightDecreaseRef = useRef<HTMLButtonElement>(null);
  const lineHeightIncreaseRef = useRef<HTMLButtonElement>(null);
  const fontWeightAutoRef = useRef<HTMLButtonElement>(null);
  const minContrastOffRef = useRef<HTMLButtonElement>(null);

  const hasDesktopPrefsBridge = Boolean(
    typeof window !== 'undefined' && window.twentyFourHours?.getDesktopPreferences,
  );
  const hasSystemFontsBridge = Boolean(
    typeof window !== 'undefined' && window.twentyFourHours?.listSystemFonts,
  );
  const hasDesktopUpdateBridge = Boolean(
    typeof window !== 'undefined' && window.twentyFourHours?.getUpdateState,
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

  // 内容最宽 760，在设置内容区里居中；分组之间空 36（照 AffectUI 设置页）
  return (
    <section id="settings-general" data-testid="general-section" className={`${settingsPageClass} space-y-9 pb-8`}>
      <div>
        <h3 className="text-xl font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
          {t('settings.tab.general')}
        </h3>
        <p className="mt-1 text-13 text-[var(--text-secondary)]">{t('settings.general.subtitle')}</p>
      </div>

      {hasDesktopUpdateBridge && <SoftwareUpdateSection />}

      {/* Card 1: Appearance & Language */}
      <div className="space-y-3">
        <h4 className={settingsHeadingClass}>
          {t('settings.general.appearanceLanguage')}
        </h4>
        <div className={settingsCardClass}>
          {/* Language */}
          <div className={`flex flex-wrap items-center justify-between gap-4 ${settingsRowBoxClass} sm:flex-nowrap`}>
            <div className="min-w-0">
              <div className={settingsLabelClass}>
                {t('settings.general.language')}
              </div>
              <p className={settingsHintClass}>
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

          {/* Theme：深色、浅色上下两组，各自三列；选中用中性的描边加对勾，蓝色只留给键盘焦点 */}
          <div className="@container py-3.5 pl-4 pr-3">
            <div className={settingsLabelClass}>
              {t('settings.general.theme')}
            </div>
            <p className={settingsHintClass}>
              {t('settings.general.themeHint')}
            </p>
            <div role="group" aria-label={t('settings.general.theme')} className="mt-4 space-y-4">
              {THEME_GROUPS.map(({ appearance, labelKey, presets }) => (
                <fieldset key={appearance} className="min-w-0">
                  <legend className="mb-2 flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
                    {appearance === 'dark' ? <Moon className="size-3.5" aria-hidden="true" /> : <Sun className="size-3.5" aria-hidden="true" />}
                    {t(labelKey)}
                  </legend>
                  <div className="grid grid-cols-2 gap-2 @md:grid-cols-3">
                    {presets.map((preset) => {
                      const active = preset.id === themePreset;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          data-testid={`theme-switch-${preset.id}`}
                          aria-pressed={active}
                          onClick={() => setThemePreset(preset.id)}
                          className={`focus-ring flex min-w-0 cursor-pointer flex-col gap-1.5 rounded-lg p-1 text-left transition ${
                            active
                              ? 'bg-[var(--bg-elevated)] ring-1 ring-[var(--text-primary)]'
                              : 'ring-[0.5px] ring-[var(--border-default)] hover:bg-[var(--bg-elevated)]'
                          }`}
                        >
                          <ThemePreview preset={preset} />
                          <span className="grid w-full grid-cols-[1fr_0.875rem] items-center gap-1 px-1.5 pb-1 text-13 font-medium text-[var(--text-primary)]">
                            <span className="min-w-0 truncate">{t(`theme.preset.${preset.id}`)}</span>
                            {active && <Check aria-hidden="true" className="size-3.5 text-[var(--text-primary)]" strokeWidth={2.5} />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </fieldset>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Card 2: Typography */}
      <div data-testid="typography-section" className="space-y-3">
        <h4 className={settingsHeadingClass}>
          {t('settings.general.typography')}
        </h4>
        <div
          data-testid="typography-card"
          className={`@container ${settingsCardClass}`}
        >
          <TypographyRow
            kind="ui"
            label={t('settings.general.uiFont')}
            hint={t('settings.general.uiFontHint', {
              font: DEFAULT_UI_FONT_NAME,
              size: DEFAULT_UI_FONT_SIZE,
            })}
            fontValue={uiFontFamily}
            defaultFontValue={DEFAULT_UI_FONT_NAME}
            presets={UI_FONT_PRESETS}
            recommendedFonts={RECOMMENDED_UI_FONTS}
            systemFonts={systemFonts}
            loadingSystemFonts={systemFontsLoading}
            hasSystemFontsBridge={hasSystemFontsBridge}
            fontTestId="ui-font"
            fontResetAriaLabel={t('settings.general.resetUiFont')}
            onFontChange={setUiFontFamily}
            onResetFont={resetUiFontFamily}
            size={{
              control: 'levels',
              label: t('settings.general.uiFontSize'),
              value: uiFontSize,
              levels: UI_FONT_SIZES,
              defaultValue: DEFAULT_UI_FONT_SIZE,
              testId: 'ui-font-size',
              resetAriaLabel: t('settings.general.resetUiFontSize'),
              onSelect: setUiFontSize,
              onReset: resetUiFontSize,
            }}
          />

          <TypographyRow
            kind="terminal"
            label={t('settings.general.terminalFont')}
            hint={
              terminalFontSizeFollowsUi
                ? t('settings.general.terminalFontHint', { font: DEFAULT_TERMINAL_FONT_NAME })
                : t('settings.general.terminalFontHintCustom', { font: DEFAULT_TERMINAL_FONT_NAME })
            }
            fontValue={terminalFontFamily}
            defaultFontValue={DEFAULT_TERMINAL_FONT_NAME}
            presets={TERMINAL_FONT_PRESETS}
            recommendedFonts={RECOMMENDED_TERMINAL_FONTS}
            systemFonts={systemFonts}
            loadingSystemFonts={systemFontsLoading}
            hasSystemFontsBridge={hasSystemFontsBridge}
            fontTestId="terminal-font"
            fontResetAriaLabel={t('settings.general.resetTerminalFont')}
            onFontChange={setTerminalFontFamily}
            onResetFont={resetTerminalFontFamily}
            size={{
              control: 'stepper',
              label: t('settings.general.terminalFontSize'),
              value: terminalFontSize,
              min: MIN_TERMINAL_FONT_SIZE,
              max: MAX_TERMINAL_FONT_SIZE,
              custom: !terminalFontSizeFollowsUi,
              testId: 'font-size',
              decreaseLabel: t('settings.general.decreaseFontSize'),
              increaseLabel: t('settings.general.increaseFontSize'),
              resetLabel: t('settings.general.followUiFontSize'),
              resetAriaLabel: t('settings.general.resetTerminalFontSize'),
              onAdjust: adjustTerminalFontSize,
              onReset: resetTerminalFontSize,
            }}
          />

          {/* Terminal Line Height */}
          <div
            data-testid="terminal-line-height-row"
            className={`flex flex-col gap-2.5 ${settingsRowBoxClass} @[40rem]:flex-row @[40rem]:items-center @[40rem]:justify-between @[40rem]:gap-6`}
          >
            <div className="min-w-0 flex-1">
              <div className={settingsLabelClass}>
                {t('settings.general.terminalLineHeight')}
              </div>
              <p className={settingsHintClass}>
                {t('settings.general.terminalLineHeightHint', {
                  value: DEFAULT_TERMINAL_LINE_HEIGHT.toFixed(2),
                  min: MIN_TERMINAL_LINE_HEIGHT.toFixed(2),
                  max: MAX_TERMINAL_LINE_HEIGHT.toFixed(2),
                })}
              </p>
            </div>
            <div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-1.5 @[40rem]:shrink-0 @[40rem]:flex-nowrap">
              {terminalLineHeight !== DEFAULT_TERMINAL_LINE_HEIGHT && (
                <div
                  data-testid="terminal-line-height-resets"
                  className="order-2 flex w-full shrink-0 items-center justify-end @[40rem]:order-1 @[40rem]:w-auto"
                >
                  <button
                    type="button"
                    data-testid="terminal-line-height-reset"
                    onClick={() => {
                      (terminalLineHeight <= MIN_TERMINAL_LINE_HEIGHT
                        ? lineHeightIncreaseRef
                        : lineHeightDecreaseRef
                      ).current?.focus();
                      resetTerminalLineHeight();
                    }}
                    aria-label={t('settings.general.resetTerminalLineHeight')}
                    className={typographyResetButtonClass}
                  >
                    {t('settings.general.resetLineHeight')}
                  </button>
                </div>
              )}
              <div
                role="group"
                aria-label={t('settings.general.terminalLineHeight')}
                className={`order-1 ${stepperGroupClass} @[40rem]:order-2`}
              >
                <button
                  type="button"
                  data-testid="terminal-line-height-decrease"
                  ref={lineHeightDecreaseRef}
                  disabled={terminalLineHeight <= MIN_TERMINAL_LINE_HEIGHT}
                  onClick={() => adjustTerminalLineHeight(-TERMINAL_LINE_HEIGHT_STEP)}
                  aria-label={t('settings.general.decreaseTerminalLineHeight')}
                  className={fontSizeButtonClass}
                >
                  <Minus className="size-3.5" aria-hidden="true" />
                </button>
                <output
                  data-testid="terminal-line-height-value"
                  aria-label={t('settings.general.terminalLineHeight')}
                  className={stepperValueClass}
                >
                  {terminalLineHeight.toFixed(2)}
                </output>
                <button
                  type="button"
                  data-testid="terminal-line-height-increase"
                  ref={lineHeightIncreaseRef}
                  disabled={terminalLineHeight >= MAX_TERMINAL_LINE_HEIGHT}
                  onClick={() => adjustTerminalLineHeight(TERMINAL_LINE_HEIGHT_STEP)}
                  aria-label={t('settings.general.increaseTerminalLineHeight')}
                  className={fontSizeButtonClass}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>

          {/* Terminal Font Weight */}
          <div
            data-testid="terminal-font-weight-row"
            className={`flex flex-col gap-2.5 ${settingsRowBoxClass} @[40rem]:flex-row @[40rem]:items-center @[40rem]:justify-between @[40rem]:gap-6`}
          >
            <div className="min-w-0 flex-1">
              <div className={settingsLabelClass}>
                {t('settings.general.terminalFontWeight')}
              </div>
              <p className={settingsHintClass}>
                {t('settings.general.terminalFontWeightHint')}
              </p>
            </div>
            <div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-1.5 @[40rem]:shrink-0 @[40rem]:flex-nowrap">
              {terminalFontWeight !== DEFAULT_TERMINAL_FONT_WEIGHT && (
                <div
                  data-testid="terminal-font-weight-resets"
                  className="order-2 flex w-full shrink-0 items-center justify-end @[40rem]:order-1 @[40rem]:w-auto"
                >
                  <button
                    type="button"
                    data-testid="terminal-font-weight-reset"
                    onClick={() => {
                      fontWeightAutoRef.current?.focus({ preventScroll: true });
                      resetTerminalFontWeight();
                    }}
                    aria-label={t('settings.general.resetTerminalFontWeight')}
                    className={typographyResetButtonClass}
                  >
                    {t('settings.general.resetLineHeight')}
                  </button>
                </div>
              )}
              <div
                className={`order-1 @[40rem]:order-2 ${segmentedTrackClass}`}
                role="group"
                aria-label={t('settings.general.terminalFontWeight')}
              >
                {(
                  [
                    { value: 'auto', label: t('settings.general.terminalFontWeightAuto') },
                    { value: 400, label: '400' },
                    { value: 500, label: '500' },
                    { value: 600, label: '600' },
                  ] as readonly { value: TerminalFontWeightPreference; label: string }[]
                ).map((option) => (
                  <button
                    key={String(option.value)}
                    type="button"
                    ref={option.value === 'auto' ? fontWeightAutoRef : undefined}
                    data-testid={`terminal-font-weight-${option.value}`}
                    aria-pressed={terminalFontWeight === option.value}
                    onClick={() => setTerminalFontWeight(option.value)}
                    className={getSegmentClass(terminalFontWeight === option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Terminal Minimum Contrast Ratio */}
          <div
            data-testid="terminal-min-contrast-row"
            className={`flex flex-col gap-2.5 ${settingsRowBoxClass} @[40rem]:flex-row @[40rem]:items-center @[40rem]:justify-between @[40rem]:gap-6`}
          >
            <div className="min-w-0 flex-1">
              <div className={settingsLabelClass}>
                {t('settings.general.terminalMinContrast')}
              </div>
              <p className={settingsHintClass}>
                {t('settings.general.terminalMinContrastHint')}
              </p>
            </div>
            <div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-1.5 @[40rem]:shrink-0 @[40rem]:flex-nowrap">
              {terminalMinContrast !== DEFAULT_TERMINAL_MIN_CONTRAST && (
                <div
                  data-testid="terminal-min-contrast-resets"
                  className="order-2 flex w-full shrink-0 items-center justify-end @[40rem]:order-1 @[40rem]:w-auto"
                >
                  <button
                    type="button"
                    data-testid="terminal-min-contrast-reset"
                    onClick={() => {
                      minContrastOffRef.current?.focus({ preventScroll: true });
                      resetTerminalMinContrast();
                    }}
                    aria-label={t('settings.general.resetTerminalMinContrast')}
                    className={typographyResetButtonClass}
                  >
                    {t('settings.general.resetLineHeight')}
                  </button>
                </div>
              )}
              <div
                className={`order-1 @[40rem]:order-2 ${segmentedTrackClass}`}
                role="group"
                aria-label={t('settings.general.terminalMinContrast')}
              >
                {(
                  [
                    { value: 1, label: t('settings.general.terminalMinContrastOff') },
                    { value: 4.5, label: '4.5' },
                    { value: 7, label: '7' },
                  ] as readonly { value: TerminalMinimumContrastRatio; label: string }[]
                ).map((option) => (
                  <button
                    key={String(option.value)}
                    type="button"
                    ref={option.value === 1 ? minContrastOffRef : undefined}
                    data-testid={`terminal-min-contrast-${option.value}`}
                    aria-pressed={terminalMinContrast === option.value}
                    onClick={() => setTerminalMinContrast(option.value)}
                    className={getSegmentClass(terminalMinContrast === option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Card 3: Desktop & Shortcuts */}
      <div className="space-y-3">
        <h4 className={settingsHeadingClass}>
          {t('settings.general.desktopShortcuts')}
        </h4>
        <div className={settingsCardClass}>
          {hasDesktopPrefsBridge && trayPrefLoading && (
            <p role="status" className={`flex items-center ${settingsRowBoxClass} text-13 text-[var(--text-muted)]`}>{t('settings.general.loadingPreferences')}</p>
          )}
          {hasDesktopPrefsBridge && !trayPrefLoading && prefReadFailed && (
            <div className={`flex flex-wrap items-center justify-between gap-3 ${settingsRowBoxClass}`}>
              <p role="alert" className="text-13 text-[var(--text-secondary)]">{t('settings.general.preferencesUnavailable')}</p>
              <button type="button" className={settingsButtonClass} disabled={trayPrefLoading} onClick={() => setPrefReadAttempt((attempt) => attempt + 1)}>{t('settings.retry')}</button>
            </div>
          )}
          {desktopPrefsReady && (
            <>
              <div className={`flex items-center justify-between gap-6 ${settingsRowBoxClass}`}>
                <div className="min-w-0">
                  <label
                    htmlFor="tray-close-toggle-input"
                    className={`cursor-pointer ${settingsLabelClass}`}
                  >
                    {t('settings.general.minimizeToTray')}
                  </label>
                  <p className={settingsHintClass}>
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

              <div className={`flex items-center justify-between gap-6 ${settingsRowBoxClass}`}>
                <div className="min-w-0">
                  <label
                    htmlFor="launch-at-login-toggle-input"
                    className={`cursor-pointer ${settingsLabelClass}`}
                  >
                    {t('settings.general.launchAtLogin')}
                  </label>
                  <p className={settingsHintClass}>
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

          <div className={`flex flex-wrap items-center justify-between gap-6 ${settingsRowBoxClass} sm:flex-nowrap`}>
            <div className="min-w-0">
              <div className="flex items-baseline gap-2">
                <span className={settingsLabelClass}>
                  {t('settings.general.shortcutsAndVersion')}
                </span>
                {/* 版本号是名称旁的补充信息：与说明同号同色，数字等宽，不再套边框 */}
                {!hasDesktopUpdateBridge && (
                  <span className="text-xs tabular-nums text-[var(--text-muted)]">
                    {t('settings.general.version', { version: APP_VERSION })}
                  </span>
                )}
              </div>
              <p className={settingsHintClass}>
                {t('settings.general.shortcutsHint')}
              </p>
            </div>

            <button
              type="button"
              data-testid="open-shortcuts-button"
              onClick={() => setShortcutsModalOpen(true)}
              className={settingsButtonClass}
            >
              <Keyboard className="h-3.5 w-3.5 text-[var(--text-muted)]" aria-hidden="true" />
              <span>{t('settings.general.keyboardShortcuts')}</span>
            </button>
          </div>
        </div>
      </div>

      {/* L3: Advanced Performance & Compatibility (default collapsed) */}
      <div className={`overflow-hidden ${settingsCardClass}`}>
        <button
          type="button"
          data-testid="general-advanced-toggle"
          aria-expanded={advancedOpen}
          aria-controls="general-advanced-panel"
          onClick={() => setAdvancedOpen((prev) => !prev)}
          className="focus-ring-inset flex min-h-[3.25rem] w-full cursor-pointer items-center justify-between gap-3 py-2.5 pl-4 pr-3 text-left transition hover:bg-[var(--bg-elevated)]/45"
        >
          <div className="flex min-w-0 items-center gap-2">
            <ChevronRight
              className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform ${
                advancedOpen ? 'rotate-90' : ''
              }`}
              aria-hidden="true"
            />
            <span className={`truncate ${settingsLabelClass}`}>
              {t('settings.general.advancedPerf')}
            </span>
          </div>
          {!advancedOpen && (
            <span
              data-testid="general-advanced-summary"
              className={`truncate ${settingsHintClass}`}
            >
              {advancedSummary}
            </span>
          )}
        </button>

        {advancedOpen && (
          <div
            id="general-advanced-panel"
            data-testid="general-advanced-panel"
            className="[&>*+*]:shadow-[inset_0_0.5px_0_var(--border-default)]"
          >
            {/* Terminal Renderer */}
            <div className={`flex flex-wrap items-center justify-between gap-6 ${settingsRowBoxClass} sm:flex-nowrap`}>
              <div className="min-w-0">
                <div className={settingsLabelClass}>
                  {t('settings.general.terminalRenderer')}
                </div>
                <p className={settingsHintClass}>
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
                className={`flex items-center justify-between gap-6 ${settingsRowBoxClass} transition-opacity ${
                  minimizeToTrayOnClose ? '' : 'opacity-55'
                }`}
              >
                <div className="min-w-0">
                  <label
                    htmlFor="tray-suspend-toggle-input"
                    className={`${settingsLabelClass} ${
                      minimizeToTrayOnClose ? 'cursor-pointer' : 'cursor-not-allowed'
                    }`}
                  >
                    {t('settings.general.suspendInTray')}
                  </label>
                  <p className={settingsHintClass}>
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
