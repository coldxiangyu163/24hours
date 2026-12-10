// 组件规范页：只在开发服务器里打开（/design/），只组合正式组件，不写组件样式；规则见 docs/design-system.md。
// 这里是外壳：左侧固定目录，右侧照 ULegal 规范页的单栏版式；各分区在 demo-*.tsx，版式部件在 kit.tsx。
// 整页交给浏览器滚动（design/index.html 放开了 index.css 对根元素的 overflow: hidden），这里不做内部滚动容器。
import { StrictMode, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
// 字体与平台属性照 src/main.tsx 加载，字体的解析结果才和应用一致
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import '../assets/fonts/symbols-nerd-font.css';
import '../index.css';
import { buttonClass } from '../components/ui/button';
import type { Locale } from '../i18n';
import { useAppStore } from '../store/appStore';
import { applyThemeToDocument, applyUiFontSizeToDocument } from '../store/storagePrefs';
import { THEME_PRESETS, type ThemePresetId } from '../theme/presets';
import { applyRendererPlatformAttribute } from '../utils/platform';
import { DEFAULT_UI_FONT_SIZE, MAX_UI_FONT_SIZE, MIN_UI_FONT_SIZE } from '../utils/uiFontSize';
import { displaySections } from './demo-display';
import { formSections } from './demo-form';
import { foundationSections } from './demo-foundation';
import { overlaySections } from './demo-overlay';
import { PendingSection, RevisionContext } from './kit';

const GROUPS = [
  { title: '基础', sections: foundationSections },
  { title: '浮层', sections: overlaySections },
  { title: '表单', sections: formSections },
  { title: '展示', sections: displaySections },
];
const SECTIONS = GROUPS.flatMap((group) => group.sections);
const IDS = SECTIONS.map((section) => section.id);

// 目录按 id 跳转，分区又散在四个文件里：重名会跳错，启动时就报出来
const duplicated = IDS.filter((id, index) => IDS.indexOf(id) !== index);
if (duplicated.length > 0) throw new Error(`规范页分区 id 重名：${duplicated.join('、')}`);

const FONT_SIZES = [MIN_UI_FONT_SIZE, 12, 13, 14, 16, MAX_UI_FONT_SIZE].filter(
  (size, index, all) => all.indexOf(size) === index,
);
const LOCALES: Locale[] = ['zh-CN', 'en'];
const INITIAL_THEME: ThemePresetId = 'dark';

/** 字体加载完成前读到的是回退字体的度量，加载后再读一次。 */
function useFontsVersion() {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const fonts = document.fonts;
    const bump = () => setVersion((value) => value + 1);
    void fonts.ready.then(bump);
    fonts.addEventListener('loadingdone', bump);
    return () => fonts.removeEventListener('loadingdone', bump);
  }, []);
  return version;
}

const hashTarget = () => document.getElementById(decodeURIComponent(location.hash.slice(1)));

/**
 * 当前分区：顶边越过视口顶部下方 48px 那条线的最后一个分区（锚点跳转后分区停在 scroll-margin 16 处）。
 * 待建分区很矮，线放低会把下一个分区算进来。滚到底时，靠后的分区到不了那条线，这时优先取地址里的锚点。
 */
function useActiveSection() {
  const [active, setActive] = useState(IDS[0]);
  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      const line = 48;
      let current = IDS[0];
      for (const id of IDS) {
        const top = document.getElementById(id)?.getBoundingClientRect().top;
        if (top !== undefined && top <= line) current = id;
      }
      const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
      const target = hashTarget();
      if (atBottom && target && IDS.includes(target.id) && target.getBoundingClientRect().top >= 0) current = target.id;
      setActive(current);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    window.addEventListener('hashchange', schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('hashchange', schedule);
    };
  }, []);
  return active;
}

/** 内容由 React 渲染，浏览器加载时按锚点跳转那一下还找不到分区：渲染后和字体加载后各对齐一次。 */
function useInitialHashScroll() {
  useEffect(() => {
    const align = () => hashTarget()?.scrollIntoView({ behavior: 'instant', block: 'start' });
    align();
    void document.fonts.ready.then(align);
  }, []);
}

const SELECT_CLASS = buttonClass({ variant: 'secondary', size: 'sm' });

function Preview() {
  const [theme, setTheme] = useState<ThemePresetId>(INITIAL_THEME);
  const [fontSize, setFontSize] = useState(DEFAULT_UI_FONT_SIZE);
  const locale = useAppStore((state) => state.locale);
  const fontsVersion = useFontsVersion();
  const active = useActiveSection();
  useInitialHashScroll();

  // 先改文档再改状态：子组件在提交后读计算样式，读到的已经是新主题和新字号
  const changeTheme = (value: ThemePresetId) => {
    applyThemeToDocument(value);
    setTheme(value);
  };
  const changeFontSize = (value: number) => {
    applyUiFontSizeToDocument(value);
    setFontSize(value);
  };
  // 带 i18n 的组件从 store 读语言，切换走 store 的公开方法
  const changeLocale = (value: Locale) => useAppStore.getState().setLocale(value);

  return (
    <RevisionContext.Provider value={`${theme}|${fontSize}|${locale}|${fontsVersion}`}>
      <div className="flex min-h-screen bg-[var(--bg-app)] text-[0.8125rem] leading-5 text-[var(--text-primary)]">
        <nav
          aria-label="规范目录"
          className="sticky top-0 flex h-screen w-48 flex-none flex-col gap-4 overflow-y-auto border-r border-[var(--border-subtle)] bg-[var(--bg-rail)] px-3 py-6 max-md:hidden"
        >
          {GROUPS.map((group) => (
            <div key={group.title} className="flex flex-col gap-0.5">
              <p className="px-2 pb-1 text-xs font-semibold text-[var(--text-primary)]">{group.title}</p>
              {group.sections.map((section) => (
                <a
                  key={section.id}
                  href={`#${section.id}`}
                  aria-current={active === section.id ? 'location' : undefined}
                  className="focus-ring-inset flex items-baseline justify-between gap-2 rounded-md px-2 py-1 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] aria-[current=location]:font-medium aria-[current=location]:text-[var(--text-primary)]"
                >
                  {section.title}
                  {!section.Demo && <span className="flex-none text-xs font-normal text-[var(--text-faint)]">待建</span>}
                </a>
              ))}
            </div>
          ))}
        </nav>

        <div className="min-w-0 flex-1">
          <main className="mx-auto max-w-[65rem] px-6 pt-8 pb-24">
            <header className="flex flex-col gap-4 pb-6">
              <div className="flex items-start justify-between gap-4 max-sm:flex-col">
                <div className="min-w-0">
                  <h1 className="text-[1.625rem] leading-8 font-semibold text-[var(--text-primary)]">24hours 组件规范</h1>
                  <p className="mt-1 text-xs text-[var(--text-muted)]">
                    样本都是 src/components/ui/ 和 common/ 的正式组件；令牌来自 src/index.css，数值是浏览器读出的计算值；规则见
                    docs/design-system.md
                  </p>
                </div>
                <div className="flex flex-none flex-wrap items-center gap-3">
                  <label className="flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
                    主题
                    <select className={SELECT_CLASS} value={theme} onChange={(e) => changeTheme(e.target.value as ThemePresetId)}>
                      {THEME_PRESETS.map((preset) => (
                        <option key={preset.id} value={preset.id}>
                          {preset.id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
                    界面字号
                    <select className={SELECT_CLASS} value={fontSize} onChange={(e) => changeFontSize(Number(e.target.value))}>
                      {FONT_SIZES.map((size) => (
                        <option key={size} value={size}>
                          {size}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
                    语言
                    <select className={SELECT_CLASS} value={locale} onChange={(e) => changeLocale(e.target.value as Locale)}>
                      {LOCALES.map((value) => (
                        <option key={value} value={value}>
                          {value}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>
            </header>

            {SECTIONS.map(({ Demo, ...entry }) =>
              Demo ? <Demo key={entry.id} /> : <PendingSection key={entry.id} entry={entry} />,
            )}
          </main>
        </div>
      </div>
    </RevisionContext.Provider>
  );
}

applyRendererPlatformAttribute();
applyThemeToDocument(INITIAL_THEME);
applyUiFontSizeToDocument(DEFAULT_UI_FONT_SIZE);

// 入口模块在热更新时会重新执行：root 挂在容器上复用，不重复 createRoot
const container = document.getElementById('root') as (HTMLElement & { designRoot?: Root }) | null;
if (container) {
  container.designRoot ??= createRoot(container);
  container.designRoot.render(
    <StrictMode>
      <Preview />
    </StrictMode>,
  );
}
