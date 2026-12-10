import { useEffect, useRef, useState } from 'react';
import { Check, ChevronRight, Keyboard, Moon, Sun } from 'lucide-react';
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
import { Button } from '../ui/button';
import { Field } from '../ui/field';
import { PageHeader } from '../ui/page-header';
import { SegmentedControl, type SegmentedOption } from '../ui/segmented-control';
import { Stepper } from '../ui/stepper';
import { Switch } from '../ui/switch';
import { THEME_GROUPS, ThemePreview } from '../common/ThemePreview';
import { SoftwareUpdateSection } from './SoftwareUpdateSection';
import {
  settingsCardClass,
  settingsHeadingClass,
  settingsHintClass,
  settingsLabelClass,
  settingsPageClass,
  settingsRowBoxClass,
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

// 排版卡片里的行有字体、字号、重置几个控件，窄容器里要换行；Field 的 row 版式不换行，所以这几行用设置页自己的版式
const typographyRowClass = `flex flex-col gap-2.5 ${settingsRowBoxClass} @[40rem]:flex-row @[40rem]:items-center @[40rem]:justify-between @[40rem]:gap-6`;
const typographyControlsClass =
  'flex min-w-0 max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-1.5 @[40rem]:shrink-0 @[40rem]:flex-nowrap';
const typographyResetsClass = 'order-2 flex w-full shrink-0 items-center justify-end gap-2 @[40rem]:order-1 @[40rem]:w-auto';

/** 重置后焦点留在控件上，不落到消失的重置按钮：分段选项按值找，步进器按加减键找。 */
function focusWithin(container: HTMLElement | null, selector: string) {
  container?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
}

const FONT_WEIGHT_OPTIONS: readonly { value: TerminalFontWeightPreference; label?: string }[] = [
  { value: 'auto' },
  { value: 400, label: '400' },
  { value: 500, label: '500' },
  { value: 600, label: '600' },
];
const MIN_CONTRAST_OPTIONS: readonly { value: TerminalMinimumContrastRatio; label?: string }[] = [
  { value: 1 },
  { value: 4.5, label: '4.5' },
  { value: 7, label: '7' },
];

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
  const controlsRef = useRef<HTMLDivElement>(null);
  const isDefaultFont = fontValue.toLowerCase() === defaultFontValue.toLowerCase();
  const isDefaultSize = size.control === 'levels' ? size.value === size.defaultValue : !size.custom;
  const hasResets = !isDefaultFont || !isDefaultSize;

  const resetSize = () => {
    size.onReset();
    // 重置后焦点留在字号控件上，不落到消失的重置按钮
    focusWithin(
      controlsRef.current,
      size.control === 'levels'
        ? `[role="radio"][data-value="${size.defaultValue}"]`
        : `[data-step="${size.value <= size.min ? 'increment' : 'decrement'}"]`,
    );
  };

  return (
    <div data-testid={`${fontTestId}-row`} className={typographyRowClass}>
      <div className="min-w-0 flex-1">
        <div className={settingsLabelClass}>{label}</div>
        <p className={settingsHintClass}>{hint}</p>
      </div>

      <div className={typographyControlsClass}>
        {hasResets && (
          <div data-testid={`${fontTestId}-resets`} className={typographyResetsClass}>
            {!isDefaultFont && (
              <Button
                size="lg"
                data-testid={`${fontTestId}-reset`}
                onClick={() => {
                  onResetFont();
                  fontTriggerRef.current?.focus({ preventScroll: true });
                }}
                aria-label={fontResetAriaLabel}
              >
                {t('settings.general.resetFont')}
              </Button>
            )}
            {!isDefaultSize && (
              <Button size="lg" data-testid={`${size.testId}-reset`} onClick={resetSize} aria-label={size.resetAriaLabel}>
                {size.control === 'levels' ? t('settings.general.resetFontSize') : size.resetLabel}
              </Button>
            )}
          </div>
        )}

        <div
          ref={controlsRef}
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
            <SegmentedControl
              size="lg"
              aria-label={size.label}
              data-testid={`${size.testId}-levels`}
              value={String(size.value)}
              options={size.levels.map((level) => ({ value: String(level), label: level }))}
              onChange={(level) => size.onSelect(Number(level))}
            />
          ) : (
            <Stepper
              aria-label={size.label}
              data-testid={size.testId}
              value={size.value}
              min={size.min}
              max={size.max}
              format={(value) => `${value}px`}
              decrementLabel={size.decreaseLabel}
              incrementLabel={size.increaseLabel}
              onChange={(next) => size.onAdjust(next - size.value)}
            />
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

  const lineHeightControlsRef = useRef<HTMLDivElement>(null);
  const fontWeightControlsRef = useRef<HTMLDivElement>(null);
  const minContrastControlsRef = useRef<HTMLDivElement>(null);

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

  const localeOptions: readonly SegmentedOption<'zh-CN' | 'en'>[] = [
    { value: 'zh-CN', label: '中文' },
    { value: 'en', label: 'English' },
  ];
  const rendererOptions: readonly SegmentedOption<TerminalRendererMode>[] = [
    { value: 'auto', label: t('settings.general.terminalRendererAuto') },
    { value: 'webgl', label: t('settings.general.terminalRendererWebgl') },
    { value: 'dom', label: t('settings.general.terminalRendererDom') },
  ];

  // 内容最宽 760，在设置内容区里居中；分组之间空 36（照 AffectUI 设置页）
  return (
    <section id="settings-general" data-testid="general-section" className={`${settingsPageClass} space-y-9 pb-8`}>
      <PageHeader title={t('settings.tab.general')} subtitle={t('settings.general.subtitle')} />

      {hasDesktopUpdateBridge && <SoftwareUpdateSection />}

      {/* Card 1: Appearance & Language */}
      <div className="space-y-3">
        <h2 className={settingsHeadingClass}>
          {t('settings.general.appearanceLanguage')}
        </h2>
        <div className={settingsCardClass}>
          <Field
            layout="row"
            label={t('settings.general.language')}
            description={t('settings.general.languageHint')}
            className={settingsRowBoxClass}
          >
            <SegmentedControl
              size="lg"
              data-testid="locale-switch"
              value={locale}
              options={localeOptions}
              onChange={setLocale}
            />
          </Field>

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
                  <legend className="mb-2 flex items-center gap-1.5 text-12 text-[var(--text-muted)]">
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
                          className={`focus-ring flex min-w-0 cursor-pointer flex-col gap-1.5 rounded-lg p-1 text-left transition-[background-color,box-shadow] duration-150 ease-[var(--ease)] ${
                            active
                              ? 'bg-[var(--bg-selected)] ring-1 ring-[var(--text-primary)]'
                              : 'ring-[0.5px] ring-[var(--border-default)] hover:bg-[var(--bg-hover)]'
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
        <h2 className={settingsHeadingClass}>
          {t('settings.general.typography')}
        </h2>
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
          <div data-testid="terminal-line-height-row" className={typographyRowClass}>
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
            <div ref={lineHeightControlsRef} className={typographyControlsClass}>
              {terminalLineHeight !== DEFAULT_TERMINAL_LINE_HEIGHT && (
                <div data-testid="terminal-line-height-resets" className={typographyResetsClass}>
                  <Button
                    size="lg"
                    data-testid="terminal-line-height-reset"
                    onClick={() => {
                      focusWithin(
                        lineHeightControlsRef.current,
                        `[data-step="${terminalLineHeight <= MIN_TERMINAL_LINE_HEIGHT ? 'increment' : 'decrement'}"]`,
                      );
                      resetTerminalLineHeight();
                    }}
                    aria-label={t('settings.general.resetTerminalLineHeight')}
                  >
                    {t('settings.general.resetLineHeight')}
                  </Button>
                </div>
              )}
              <Stepper
                aria-label={t('settings.general.terminalLineHeight')}
                data-testid="terminal-line-height"
                className="order-1 @[40rem]:order-2"
                value={terminalLineHeight}
                min={MIN_TERMINAL_LINE_HEIGHT}
                max={MAX_TERMINAL_LINE_HEIGHT}
                step={TERMINAL_LINE_HEIGHT_STEP}
                format={(value) => value.toFixed(2)}
                decrementLabel={t('settings.general.decreaseTerminalLineHeight')}
                incrementLabel={t('settings.general.increaseTerminalLineHeight')}
                onChange={(next) => adjustTerminalLineHeight(next > terminalLineHeight ? TERMINAL_LINE_HEIGHT_STEP : -TERMINAL_LINE_HEIGHT_STEP)}
              />
            </div>
          </div>

          {/* Terminal Font Weight */}
          <div data-testid="terminal-font-weight-row" className={typographyRowClass}>
            <div className="min-w-0 flex-1">
              <div className={settingsLabelClass}>
                {t('settings.general.terminalFontWeight')}
              </div>
              <p className={settingsHintClass}>
                {t('settings.general.terminalFontWeightHint')}
              </p>
            </div>
            <div ref={fontWeightControlsRef} className={typographyControlsClass}>
              {terminalFontWeight !== DEFAULT_TERMINAL_FONT_WEIGHT && (
                <div data-testid="terminal-font-weight-resets" className={typographyResetsClass}>
                  <Button
                    size="lg"
                    data-testid="terminal-font-weight-reset"
                    onClick={() => {
                      focusWithin(fontWeightControlsRef.current, '[role="radio"][data-value="auto"]');
                      resetTerminalFontWeight();
                    }}
                    aria-label={t('settings.general.resetTerminalFontWeight')}
                  >
                    {t('settings.general.resetLineHeight')}
                  </Button>
                </div>
              )}
              <SegmentedControl
                size="lg"
                aria-label={t('settings.general.terminalFontWeight')}
                data-testid="terminal-font-weight"
                className="order-1 @[40rem]:order-2"
                value={String(terminalFontWeight)}
                options={FONT_WEIGHT_OPTIONS.map(({ value, label }) => ({
                  value: String(value),
                  label: label ?? t('settings.general.terminalFontWeightAuto'),
                }))}
                onChange={(value) => setTerminalFontWeight(value === 'auto' ? 'auto' : (Number(value) as TerminalFontWeightPreference))}
              />
            </div>
          </div>

          {/* Terminal Minimum Contrast Ratio */}
          <div data-testid="terminal-min-contrast-row" className={typographyRowClass}>
            <div className="min-w-0 flex-1">
              <div className={settingsLabelClass}>
                {t('settings.general.terminalMinContrast')}
              </div>
              <p className={settingsHintClass}>
                {t('settings.general.terminalMinContrastHint')}
              </p>
            </div>
            <div ref={minContrastControlsRef} className={typographyControlsClass}>
              {terminalMinContrast !== DEFAULT_TERMINAL_MIN_CONTRAST && (
                <div data-testid="terminal-min-contrast-resets" className={typographyResetsClass}>
                  <Button
                    size="lg"
                    data-testid="terminal-min-contrast-reset"
                    onClick={() => {
                      focusWithin(minContrastControlsRef.current, '[role="radio"][data-value="1"]');
                      resetTerminalMinContrast();
                    }}
                    aria-label={t('settings.general.resetTerminalMinContrast')}
                  >
                    {t('settings.general.resetLineHeight')}
                  </Button>
                </div>
              )}
              <SegmentedControl
                size="lg"
                aria-label={t('settings.general.terminalMinContrast')}
                data-testid="terminal-min-contrast"
                className="order-1 @[40rem]:order-2"
                value={String(terminalMinContrast)}
                options={MIN_CONTRAST_OPTIONS.map(({ value, label }) => ({
                  value: String(value),
                  label: label ?? t('settings.general.terminalMinContrastOff'),
                }))}
                onChange={(value) => setTerminalMinContrast(Number(value) as TerminalMinimumContrastRatio)}
              />
            </div>
          </div>
        </div>
      </div>

      {/* Card 3: Desktop & Shortcuts */}
      <div className="space-y-3">
        <h2 className={settingsHeadingClass}>
          {t('settings.general.desktopShortcuts')}
        </h2>
        <div className={settingsCardClass}>
          {hasDesktopPrefsBridge && trayPrefLoading && (
            <p role="status" className={`flex items-center ${settingsRowBoxClass} text-13 text-[var(--text-muted)]`}>{t('settings.general.loadingPreferences')}</p>
          )}
          {hasDesktopPrefsBridge && !trayPrefLoading && prefReadFailed && (
            <div className={`flex flex-wrap items-center justify-between gap-3 ${settingsRowBoxClass}`}>
              <p role="alert" className="text-13 text-[var(--text-secondary)]">{t('settings.general.preferencesUnavailable')}</p>
              <Button size="lg" disabled={trayPrefLoading} onClick={() => setPrefReadAttempt((attempt) => attempt + 1)}>{t('settings.retry')}</Button>
            </div>
          )}
          {desktopPrefsReady && (
            <>
              <Field
                layout="row"
                label={t('settings.general.minimizeToTray')}
                description={t('settings.general.minimizeToTrayHint')}
                className={settingsRowBoxClass}
              >
                <Switch
                  data-testid="tray-close-toggle"
                  disabled={trayPrefLoading || trayPrefSaving}
                  checked={minimizeToTrayOnClose}
                  onChange={(next) => void handleToggleTrayClose(next)}
                />
              </Field>

              <Field
                layout="row"
                label={t('settings.general.launchAtLogin')}
                description={t('settings.general.launchAtLoginHint')}
                className={settingsRowBoxClass}
              >
                <Switch
                  data-testid="launch-at-login-toggle"
                  disabled={trayPrefLoading || trayPrefSaving}
                  checked={launchAtLogin}
                  onChange={(next) => void handleToggleLaunchAtLogin(next)}
                />
              </Field>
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
                  <span className="text-12 tabular-nums text-[var(--text-muted)]">
                    {t('settings.general.version', { version: APP_VERSION })}
                  </span>
                )}
              </div>
              <p className={settingsHintClass}>
                {t('settings.general.shortcutsHint')}
              </p>
            </div>

            <Button size="lg" data-testid="open-shortcuts-button" onClick={() => setShortcutsModalOpen(true)}>
              <Keyboard aria-hidden="true" />
              <span>{t('settings.general.keyboardShortcuts')}</span>
            </Button>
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
          className="focus-ring-inset flex min-h-[3.25rem] w-full cursor-pointer items-center justify-between gap-3 py-2.5 pl-4 pr-3 text-left transition-colors duration-150 ease-[var(--ease)] hover:bg-[var(--bg-hover)]"
        >
          <div className="flex min-w-0 items-center gap-2">
            <ChevronRight
              className={`size-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ease-[var(--ease)] ${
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
            <Field
              layout="row"
              label={t('settings.general.terminalRenderer')}
              description={t('settings.general.terminalRendererHint')}
              className={settingsRowBoxClass}
            >
              <SegmentedControl
                size="lg"
                data-testid="terminal-renderer"
                value={terminalRenderer}
                options={rendererOptions}
                onChange={setTerminalRenderer}
              />
            </Field>

            {desktopPrefsReady && (
              <Field
                layout="row"
                label={t('settings.general.suspendInTray')}
                description={t('settings.general.suspendInTrayHint')}
                // 关闭「最小化到托盘」时这一行不起作用，整行调淡
                className={`${settingsRowBoxClass} transition-opacity duration-150 ease-[var(--ease)] ${minimizeToTrayOnClose ? '' : 'opacity-55'}`}
              >
                <Switch
                  data-testid="tray-suspend-toggle"
                  disabled={trayPrefLoading || trayPrefSaving || !minimizeToTrayOnClose}
                  checked={suspendWindowInTray}
                  onChange={(next) => void handleToggleTraySuspend(next)}
                />
              </Field>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
