import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  Columns2,
  FileDiff,
  FolderGit2,
  FileText,
  FilePenLine,
  FolderOpen,
  GitCommitHorizontal,
  Inbox,
  LayoutDashboard,
  Kanban,
  Keyboard,
  Languages,
  Maximize2,
  Moon,
  PanelLeft,
  Play,
  Plus,
  Radar,
  RefreshCw,
  RotateCw,
  Search,
  Settings,
  SlidersHorizontal,
  Square,
  Sun,
  Terminal,
  Type,
  X,
} from 'lucide-react';
import {
  getEffectiveShortcutLabel,
  type CustomizableShortcutId,
  type PaneRole,
  type PaneStatus,
  type Task,
  type TaskHistoryEntry,
  type TaskStatus,
} from '@24hours/shared';
import { translate, useI18n, type Locale, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { syncState } from '../../store/syncRuntime';
import { detailDraftKey, draftKey, listWorkspaceDrafts, removeDetailDraft, taskDraftKeys, useWindowDraftKeys } from '../../store/windowDrafts';
import { THEME_PRESETS, type ThemePresetId } from '../../theme/presets';
import { pendingRequirements } from '../../utils/taskFeedback';
import { getTaskStatusLabel, PANE_STATUS_META } from '../../utils/format';
import { detectRendererPlatform } from '../../utils/platform';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { DEFAULT_UI_FONT_SIZE } from '../../utils/uiFontSize';
import { CliBrandIcon } from '../common/CliBrandIcon';
import { ModalShell } from '../common/ModalShell';

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onNewTask: () => void;
  onOpenDigest?: () => void;
  onOpenInbox?: () => void;
  onNewPatrol: () => void;
}

export interface PaletteItem {
  id: string;
  category: string;
  title: string;
  subtitle?: string;
  keywords?: string;
  aliases?: readonly string[];
  shortcut?: string;
  icon: typeof Terminal;
  cliBrandId?: string;
  statusDotClass?: string;
  taskSeq?: number;
  /** When true, hidden from the unfiltered default list and surfaced when searching. */
  searchOnly?: boolean;
  draft?: boolean;
  run: () => void;
}

const TASK_STATUS_DOT: Record<TaskStatus, string> = {
  inbox: 'bg-[var(--text-muted)]',
  active: 'bg-sky-500',
  review: 'bg-amber-500',
  ready: 'bg-emerald-500',
  done: 'bg-emerald-500/50',
};

const TASK_STATUS_ORDER: Record<TaskStatus, number> = {
  ready: 0,
  review: 1,
  active: 2,
  inbox: 3,
  done: 4,
};

const PANE_STATUS_KEYS: Record<PaneStatus, TranslationKey> = {
  working: 'shell.paneStatus.working',
  idle: 'shell.paneStatus.idle',
  waiting_input: 'shell.paneStatus.waiting_input',
  blocked: 'shell.paneStatus.blocked',
  done: 'shell.paneStatus.done',
  exited: 'shell.paneStatus.exited',
};

const PANE_ROLE_KEYS: Record<PaneRole, TranslationKey> = {
  dev: 'shell.role.dev',
  review: 'shell.role.review',
  advisor: 'shell.role.advisor',
  custom: 'shell.role.custom',
};

const PRESET_SEARCH_ALIASES: Partial<Record<ThemePresetId, readonly string[]>> = {
  'everforest-dark': ['Ghostty', '常青森林深色', '常绿森林深色'],
  'tokyo-night': ['东京之夜', '东京夜色'],
  'catppuccin-mocha': ['摩卡', '猫布奇诺', '卡布奇诺'],
  nord: ['北欧', '极光'],
  'gruvbox-dark': ['复古深色', '复古暖色', '格鲁夫'],
  graphite: ['暖炭灰', '石墨灰', '炭灰', '莫兰迪', 'charcoal', 'warm gray'],
  moss: ['墨苔绿', '苔藓绿', '深苔', '莫兰迪', 'lichen', 'forest'],
  obsidian: ['黑曜石', '纯黑', '深黑', 'pitch black', 'oled'],
  'everforest-light': ['常青森林浅色', '常绿森林浅色'],
};

export function buildSystemPaletteItems(params: {
  activeWorkspaceName?: string;
  theme: 'dark' | 'light';
  locale?: Locale;
  onRefreshWorkspace: () => void;
  onToggleTheme: () => void;
  onSetThemePreset?: (id: ThemePresetId) => void;
  onSwitchLanguage?: () => void;
  onOpenShortcutsAbout: () => void;
}): PaletteItem[] {
  const locale: Locale = params.locale ?? 'en';
  const t = (key: TranslationKey, vars?: Record<string, string | number>) =>
    translate(locale, key, vars);
  const systemCategory = t('palette.category.system');
  const result: PaletteItem[] = [];

  if (params.activeWorkspaceName) {
    result.push({
      id: 'action-refresh-workspace',
      category: systemCategory,
      title: t('palette.refreshWorkspace'),
      subtitle: t('palette.refreshWorkspaceSubtitle', { name: params.activeWorkspaceName }),
      keywords: 'reload sync refresh snapshot daemon 刷新 同步 工作区',
      icon: RefreshCw,
      run: params.onRefreshWorkspace,
    });
  }

  result.push(
    {
      id: 'action-toggle-theme',
      category: systemCategory,
      title:
        params.theme === 'dark'
          ? t('palette.switchToLightMode')
          : t('palette.switchToDarkMode'),
      subtitle: t('palette.currentlyTheme', {
        theme:
          params.theme === 'dark' ? t('palette.themeDark') : t('palette.themeLight'),
      }),
      keywords: 'toggle theme dark light mode appearance 主题 深色 浅色 外观',
      icon: params.theme === 'dark' ? Sun : Moon,
      run: params.onToggleTheme,
    },
    {
      id: 'action-switch-language',
      category: systemCategory,
      title: t('palette.switchLanguage'),
      subtitle: locale === 'zh-CN' ? t('palette.switchToEn') : t('palette.switchToZhCN'),
      keywords: 'language lang chinese english 中文 英文 语言',
      icon: Languages,
      run: params.onSwitchLanguage ?? (() => {}),
    },
    {
      id: 'action-shortcuts-about',
      category: systemCategory,
      title: t('palette.shortcutsAbout'),
      subtitle: t('palette.shortcutsAboutSubtitle'),
      keywords: 'help shortcuts keybindings hotkeys about version 快捷键 帮助 关于 版本',
      icon: Keyboard,
      run: params.onOpenShortcutsAbout,
    },
  );

  const { onSetThemePreset } = params;
  if (onSetThemePreset) {
    const category = t('settings.general.theme');
    const otherLocale = locale === 'en' ? 'zh-CN' : 'en';
    for (const { id, appearance } of THEME_PRESETS) {
      const nameKey = `theme.preset.${id}` as const;
      result.push({
        id: `action-theme-${id}`,
        category,
        title: t(nameKey),
        aliases: [id, translate(otherLocale, nameKey), ...(PRESET_SEARCH_ALIASES[id] ?? [])],
        keywords: 'theme preset appearance 主题 预设 外观 配色',
        icon: appearance === 'dark' ? Moon : Sun,
        run: () => onSetThemePreset(id),
      });
    }
  }
  return result;
}

function extractWordInitials(text: string): string {
  const initials: string[] = [];
  let prevWasWord = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const isAlphaNum = /[a-zA-Z0-9]/.test(ch);
    if (!isAlphaNum) {
      prevWasWord = false;
      continue;
    }
    const isCamelBoundary = prevWasWord && /[A-Z]/.test(ch) && i > 0 && /[a-z]/.test(text[i - 1]!);
    if (!prevWasWord || isCamelBoundary) {
      initials.push(ch.toLowerCase());
    }
    prevWasWord = true;
  }
  return initials.join('');
}

function isWordBoundary(text: string, idx: number): boolean {
  if (idx <= 0) return true;
  const prev = text[idx - 1]!;
  return /[\s\-_/.:#()[\]]/.test(prev);
}

/**
 * Matches a short ASCII acronym or word-initial prefix strictly against a candidate
 * label (title or alias), never loosely across the sprawling keywords haystack.
 */
function matchWordInitials(query: string, rawCandidate: string): number {
  if (!/^[a-z0-9]{2,12}$/.test(query)) return 0;
  const initials = extractWordInitials(rawCandidate);
  if (initials.length < query.length) return 0;
  if (initials === query) return 280;
  if (initials.startsWith(query)) return 260;
  const idx = initials.indexOf(query);
  if (idx !== -1) return Math.max(200, 240 - idx * 5);
  return 0;
}

export function scoreMatch(query: string, item: PaletteItem): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  if (item.taskSeq !== undefined && (q === `#${item.taskSeq}` || q === String(item.taskSeq))) return 1100;

  const title = item.title.toLowerCase();
  const aliases = item.aliases ?? [];
  if (title === q || aliases.some((alias) => alias.toLowerCase() === q)) return 1000;
  if (title.startsWith(q) || aliases.some((alias) => alias.toLowerCase().startsWith(q))) return 800;

  const titleIdx = title.indexOf(q);
  if (titleIdx !== -1) {
    return (isWordBoundary(title, titleIdx) ? 700 : 600) - Math.min(titleIdx, 100);
  }

  for (const alias of aliases) {
    const aliasIdx = alias.toLowerCase().indexOf(q);
    if (aliasIdx !== -1) {
      return (isWordBoundary(alias, aliasIdx) ? 580 : 520) - Math.min(aliasIdx, 80);
    }
  }

  const haystack = `${item.title} ${item.subtitle ?? ''} ${item.category} ${item.keywords ?? ''} ${aliases.join(' ')}`.toLowerCase();
  const hayIdx = haystack.indexOf(q);
  if (hayIdx !== -1) {
    return (isWordBoundary(haystack, hayIdx) ? 420 : 380) - Math.min(hayIdx, 180);
  }

  // Multi-token AND substring matching (e.g. "#48 palette" or "toggle files")
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    let totalPos = 0;
    let allMatched = true;
    for (const token of tokens) {
      const pos = haystack.indexOf(token);
      if (pos === -1) {
        allMatched = false;
        break;
      }
      totalPos += pos;
    }
    if (allMatched) {
      return Math.max(220, 350 - Math.min(totalPos, 120));
    }
  }

  // Tight word-initial / acronym matching strictly on title and aliases (never raw haystack)
  let bestInitialScore = matchWordInitials(q, item.title);
  for (const alias of aliases) {
    const candidateScore = matchWordInitials(q, alias);
    if (candidateScore > bestInitialScore) bestInitialScore = candidateScore;
  }
  return bestInitialScore;
}

function renderHighlightedTitle(title: string, rawQuery: string): ReactNode {
  const q = rawQuery.trim();
  if (!q) return title;
  const idx = title.toLowerCase().indexOf(q.toLowerCase());
  if (idx === -1) return title;

  return (
    <>
      {title.slice(0, idx)}
      <mark className="rounded-xs bg-[var(--accent-soft)] px-0.5 font-semibold text-[var(--text-primary)] underline decoration-[var(--accent-fg)] underline-offset-2">
        {title.slice(idx, idx + q.length)}
      </mark>
      {title.slice(idx + q.length)}
    </>
  );
}

export function CommandPalette(props: CommandPaletteProps) {
  if (!props.open) return null;
  return <CommandPaletteBody {...props} />;
}

function CommandPaletteBody({
  open,
  onClose,
  onNewTask,
  onOpenDigest,
  onOpenInbox,
  onNewPatrol,
}: CommandPaletteProps) {
  const { locale, setLocale, t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const composerScope = useAppStore(s => draftKey(s));
  const draftKeys = useWindowDraftKeys();
  const draftCount = useMemo(() => taskDraftKeys(draftKeys, composerScope).length, [draftKeys, composerScope]);
  const hasDraft = draftCount > 0;
  const workspaces = useAppStore((s) => s.workspaces);
  const workspaceSummaries = useAppStore((s) => s.workspaceSummaries);
  const panes = useAppStore((s) => s.panes);
  const tasks = useAppStore((s) => s.tasks);
  const unseenCompletedPaneIds = useAppStore((s) => s.unseenCompletedPaneIds);
  const theme = useAppStore((s) => s.theme);
  const focusedPaneId = useAppStore((s) => s.focusedPaneId);
  const maximizedPaneId = useAppStore((s) => s.maximizedPaneId);
  const splitComparePaneId = useAppStore((s) => s.splitComparePaneId);

  const setActiveView = useAppStore((s) => s.setActiveView);
  const handleNotificationTarget = useAppStore((s) => s.handleNotificationTarget);
  const openSettingsTab = useAppStore((s) => s.openSettingsTab);
  const navigateToWorkspace = useAppStore((s) => s.navigateToWorkspace);
  const refreshActiveWorkspace = useAppStore((s) => s.refreshActiveWorkspace);
  const jumpToPane = useAppStore((s) => s.jumpToPane);
  const jumpToWorkspacePane = useAppStore((s) => s.jumpToWorkspacePane);
  const jumpToNextAttentionItem = useAppStore((s) => s.jumpToNextAttentionItem);
  const paneAction = useAppStore((s) => s.paneAction);
  const pendingPaneActions = useAppStore((s) => s.pendingPaneActions);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const setThemePreset = useAppStore((s) => s.setThemePreset);
  const toggleRailCollapsed = useAppStore((s) => s.toggleRailCollapsed);
  const openCompanionDrawer = useAppStore((s) => s.openCompanionDrawer);
  const toggleCompanionDrawer = useAppStore((s) => s.toggleCompanionDrawer);
  const setSplitComparePaneId = useAppStore((s) => s.setSplitComparePaneId);
  const toggleMaximizePane = useAppStore((s) => s.toggleMaximizePane);
  const adjustTerminalFontSize = useAppStore((s) => s.adjustTerminalFontSize);
  const resetTerminalFontSize = useAppStore((s) => s.resetTerminalFontSize);
  const adjustUiFontSize = useAppStore((s) => s.adjustUiFontSize);
  const resetUiFontSize = useAppStore((s) => s.resetUiFontSize);
  const setNewWorkspaceModalOpen = useAppStore((s) => s.setNewWorkspaceModalOpen);
  const setShortcutsModalOpen = useAppStore((s) => s.setShortcutsModalOpen);
  const shortcutOverrides = useAppStore((s) => s.shortcutOverrides);

  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const imeComposingRef = useRef(false);
  const listboxId = useId();

  const platform = detectRendererPlatform();
  const isMac = platform === 'darwin';
  const modKey = isMac ? '⌘' : 'Ctrl+';

  const taskItem = useCallback((workspaceId: string, task: Task | TaskHistoryEntry, searchOnly: boolean): PaletteItem => {
    const aliases = [task.title];
    if (task.seq !== undefined) aliases.push(`#${task.seq}`, String(task.seq));
    if (task.branchName) aliases.push(task.branchName);
    const requirements = 'priority' in task ? pendingRequirements(task) : [];
    const subtitle = [getTaskStatusLabel(task.status, locale)];
    if (requirements.length) subtitle.push(t('board.feedback.pendingCount', { count: requirements.length }));
    if (task.branchName) subtitle.push(task.branchName);
    if (task.archived) subtitle.push(t('palette.taskArchivedTag'));
    const details = 'priority' in task ? `${task.priority} ${task.labels.join(' ')}` : '';
    return {
      id: `task-${task.id}`,
      taskSeq: task.seq,
      category: t('palette.category.tasks'),
      title: task.seq === undefined ? task.title : `#${task.seq} ${task.title}`,
      subtitle: subtitle.join(' · '),
      aliases,
      keywords: `task ${task.status} ${details} ${task.branchName ?? ''} 任务 看板 ${requirements.map(entry => entry.text).join(' ')}`,
      icon: Kanban,
      statusDotClass: TASK_STATUS_DOT[task.status] ?? TASK_STATUS_DOT.inbox,
      searchOnly,
      run: () => void handleNotificationTarget({ workspaceId, taskId: task.id, view: 'board' }),
    };
  }, [locale, t, handleNotificationTarget]);

  const items = useMemo<PaletteItem[]>(() => {
    const viewsCategory = t('palette.category.views');
    const createCategory = t('palette.category.create');
    const layoutCategory = t('palette.category.layout');
    const jumpCategory = t('palette.category.jumpToPane');
    const paneControlsCategory = t('palette.category.paneControls');
    const switchWorkspaceCategory = t('palette.category.switchWorkspace');
    const shortcutFor = (id: CustomizableShortcutId) =>
      getEffectiveShortcutLabel(id, platform, shortcutOverrides);
    const unseenCompletedSet = new Set(unseenCompletedPaneIds);

    const result: PaletteItem[] = [
      ...(activeWorkspace
        ? [
            {
              id: 'action-jump-next-attention',
              category: viewsCategory,
              title: t('palette.jumpNextAttention'),
              subtitle: t('palette.jumpNextAttentionSubtitle'),
              keywords:
                'jump next attention urgent blocked waiting input requirement feedback delivery ready merge escalated unseen done 跳转 介入 阻塞 待输入 要求 反馈 交接 待合并 升级 未读 完成',
              shortcut: shortcutFor('jump_next_attention'),
              icon: AlertTriangle,
              run: () => {
                jumpToNextAttentionItem();
              },
            } satisfies PaletteItem,
            // Workspace-scoped Views
            {
              id: 'view-panes',
              category: viewsCategory,
              title: t('nav.panes'),
              subtitle: t('palette.viewPanesSubtitle'),
              keywords: 'live panes terminal shell view 实时终端 终端 视图',
              shortcut: shortcutFor('live_panes'),
              icon: Terminal,
              run: () => setActiveView('panes'),
            } satisfies PaletteItem,
            {
              id: 'view-board',
              category: viewsCategory,
              title: t('palette.viewBoardTitle'),
              subtitle: t('palette.viewBoardSubtitle'),
              keywords: 'tasks board columns kanban 任务 看板 合并',
              shortcut: shortcutFor('kanban_board'),
              icon: Kanban,
              run: () => setActiveView('board'),
            } satisfies PaletteItem,
            {
              id: 'view-delivery', category: viewsCategory, title: t('nav.delivery'),
              subtitle: t('order.home.subtitle'),
              keywords: 'delivery orders status capacity plans acceptance 交付 验收 计划 资源 委托',
              icon: LayoutDashboard, run: () => setActiveView('delivery'),
            } satisfies PaletteItem,
            ...(onOpenDigest ? [{
              id: 'view-digest',
              category: viewsCategory,
              title: t('patrols.header.morningDigest'),
              subtitle: t('patrols.header.morningDigestTitle'),
              keywords: 'morning digest daily report progress attention handoff 早报 日报 战报 接手 进度 待办 交接',
              icon: FileText,
              run: onOpenDigest,
            } satisfies PaletteItem] : []),
            {
              id: 'view-patrols',
              category: viewsCategory,
              title: t('nav.patrols'),
              subtitle: t('palette.viewPatrolsSubtitle'),
              keywords: 'patrols triggers cron monitors 巡检 触发器 监控',
              shortcut: shortcutFor('patrols_view'),
              icon: Radar,
              run: () => setActiveView('patrols'),
            } satisfies PaletteItem,
          ]
        : []),
      ...(onOpenInbox && workspaces.length ? [{
        id: 'view-inbox',
        category: viewsCategory,
        title: t('inbox.title'),
        subtitle: t('inbox.subtitle'),
        keywords: 'all workspace attention inbox todo blocked pending delivery feedback 全部 跨工作区 待办 收件箱 阻塞 交接 反馈',
        icon: Inbox,
        run: onOpenInbox,
      } satisfies PaletteItem] : []),
      {
        id: 'view-settings',
        category: viewsCategory,
        title: t('nav.settings'),
        subtitle: t('palette.viewSettingsSubtitle'),
        keywords: 'settings preferences config runtimes 设置 环境 配置',
        shortcut: shortcutFor('settings'),
        icon: Settings,
        run: () => setActiveView('settings'),
      },
    ];

    const createTask: PaletteItem | null = activeWorkspace && {
      id: 'action-new-task',
      category: hasDraft ? t('palette.category.drafts') : createCategory,
      title: draftCount > 1 ? t('board.draft.list', { count: draftCount }) : t(hasDraft ? 'board.draft.resume' : 'palette.newTask'),
      subtitle: activeWorkspace.name,
      keywords: 'new task add ticket issue card 新建 任务' + (hasDraft ? ' draft resume 草稿 继续' : ''),
      aliases: hasDraft ? [activeWorkspace.name, t('board.draft.short')] : undefined,
      shortcut: shortcutFor('new_task'),
      icon: hasDraft ? FilePenLine : Plus,
      draft: hasDraft,
      run: onNewTask,
    };
    if (createTask && hasDraft) result.push(createTask);
    const draftTaskIds = new Set<string>();
    const drafts = listWorkspaceDrafts(useAppStore.getState(), workspaces, draftKeys);
    const target = syncState.workspaceTargetSeq;
    let visibleDrafts = 0;
    for (const { workspaceId, name, key, taskId, count } of drafts) {
      // The current workspace's composer already has its own shortcut below.
      if (key === composerScope) continue;
      const current = workspaceId === activeWorkspace?.id;
      const summary = workspaceSummaries[workspaceId];
      const activeTask = taskId && current ? tasks.find(task => task.id === taskId) : undefined;
      const regular = activeTask ? taskItem(workspaceId, activeTask, false) : undefined;
      const card = taskId ? activeTask ?? summary?.tasks?.find(task => task.id === taskId) ??
        summary?.taskHistory?.find(task => task.id === taskId) : undefined;
      if (card && 'status' in card && (card.status === 'done' || ('archived' in card && card.archived))) continue;
      if (taskId && current) draftTaskIds.add(taskId);
      const label = card ? (card.seq ? '#' + card.seq + ' ' : '') + card.title :
        taskId ? t('palette.savedTaskDraft', { id: taskId.slice(-6) }) :
        count && count > 1 ? t('board.draft.list', { count }) : t('board.draft.resume');
      result.push({
        id: taskId ? 'task-' + taskId : 'draft-new-' + workspaceId,
        title: label,
        category: t('palette.category.drafts'),
        subtitle: name,
        taskSeq: regular?.taskSeq,
        aliases: [name, t('board.draft.short'), ...(regular?.aliases ?? [])],
        keywords: 'draft resume continue 草稿 继续 ' + (taskId ? 'evidence feedback review 证据 反馈 评审 ' : 'new task 新建 任务 ') +
          (regular?.keywords ?? ''),
        icon: FilePenLine,
        draft: true,
        searchOnly: visibleDrafts++ >= 4,
        run: () => {
          const start = useAppStore.getState();
          if (target !== syncState.workspaceTargetSeq || start.selectedTaskId) return;
          void navigateToWorkspace(workspaceId, () => {
            const state = useAppStore.getState();
            if (target !== syncState.workspaceTargetSeq || state.selectedTaskId ||
                state.activeWorkspace?.id !== workspaceId || state.activeWorkspaceId !== workspaceId) return;
            if (!taskId) {
              if (draftKey(state) === key) onNewTask();
              return;
            }
            const task = state.tasks.find(task => task.id === taskId);
            if (!task || task.archived || task.status === 'done' || task.mergedSha) {
              removeDetailDraft(state, workspaceId, taskId);
              state.pushToast({ title: t('palette.draftUnavailable'), tone: 'info' });
              return;
            }
            if (detailDraftKey(state, task) === key) void handleNotificationTarget({ workspaceId, taskId, view: 'board' });
          });
        },
      });
    }

    if (createTask && !hasDraft) result.push(createTask);
    if (activeWorkspace) {
      result.push(
        {
          id: 'action-new-patrol',
          category: createCategory,
          title: t('palette.newPatrol'),
          subtitle: activeWorkspace.name,
          keywords: 'new patrol add watchdog monitor trigger 新建 巡检 监控',
          shortcut: shortcutFor('new_patrol'),
          icon: Plus,
          run: () => onNewPatrol(),
        },
      );
    }

    result.push({
      id: 'action-new-workspace',
      category: createCategory,
      title: t('shell.newWorkspace'),
      subtitle: t('palette.newWorkspaceSubtitle'),
      keywords: 'create repo project workspace 新建 工作区 仓库',
      shortcut: shortcutFor('new_workspace'),
      icon: Plus,
      run: () => setNewWorkspaceModalOpen(true),
    });

    // Workspace & Layout power controls (Stage 1-3)
    if (activeWorkspace) {
      result.push({
        id: 'layout-toggle-changes',
        category: layoutCategory,
        title: t('palette.toggleChangesDrawer'),
        subtitle: t('palette.toggleChangesDrawerSubtitle'),
        keywords: 'diff changes git merge gate companion drawer 变更 差异 伴读 合并',
        shortcut: shortcutFor('toggle_changes_drawer'),
        icon: FileDiff,
        run: () => toggleCompanionDrawer('changes'),
      });
      result.push({
        id: 'layout-toggle-files',
        category: layoutCategory,
        title: t('palette.toggleFilesDrawer'),
        subtitle: t('palette.toggleFilesDrawerSubtitle'),
        keywords: 'file files explorer folder tree browse preview 文件 浏览 目录 预览 文件树 文件管理器',
        shortcut: shortcutFor('toggle_files_drawer'),
        icon: FolderOpen,
        run: () => toggleCompanionDrawer('files'),
      });
      result.push({
        id: 'layout-open-commits',
        category: layoutCategory,
        title: t('palette.openCommitsDrawer'),
        subtitle: t('palette.openCommitsDrawerSubtitle'),
        keywords: 'git commit commits history log diff sha 提交 提交记录 历史 日志 变更记录',
        shortcut: shortcutFor('open_commits_drawer'),
        icon: GitCommitHorizontal,
        run: () => openCompanionDrawer('commits'),
      });
      result.push({
        id: 'layout-toggle-zoom',
        category: layoutCategory,
        title: t('palette.togglePaneZoom'),
        subtitle: t('palette.togglePaneZoomSubtitle'),
        keywords: 'zoom maximize focus compare split 放大 独享 聚焦 对照',
        shortcut: shortcutFor('toggle_pane_zoom'),
        icon: Maximize2,
        run: () => {
          if (splitComparePaneId) {
            setSplitComparePaneId(null);
          } else if (maximizedPaneId) {
            toggleMaximizePane(maximizedPaneId);
          } else if (focusedPaneId) {
            toggleMaximizePane(focusedPaneId);
          }
        },
      });
      if (splitComparePaneId) {
        result.push({
          id: 'layout-exit-compare',
          category: layoutCategory,
          title: t('palette.exitSplitCompare'),
          subtitle: t('palette.exitSplitCompareSubtitle'),
          keywords: 'exit split compare side by side 退出 并排 对照',
          icon: Columns2,
          run: () => setSplitComparePaneId(null),
        });
      }
    }

    result.push(
      {
        id: 'layout-toggle-sidebar',
        category: layoutCategory,
        title: t('palette.toggleSidebar'),
        subtitle: t('palette.toggleSidebarSubtitle'),
        keywords: 'sidebar rail collapse expand workspaces agents 侧边栏 收起 展开',
        shortcut: shortcutFor('toggle_sidebar'),
        icon: PanelLeft,
        run: () => toggleRailCollapsed(),
      },
      {
        id: 'layout-font-increase',
        category: layoutCategory,
        title: t('palette.fontIncrease'),
        keywords: 'font size zoom terminal larger 字号 放大 终端',
        shortcut: `${modKey}=`,
        icon: Type,
        run: () => adjustTerminalFontSize(1),
      },
      {
        id: 'layout-font-decrease',
        category: layoutCategory,
        title: t('palette.fontDecrease'),
        keywords: 'font size zoom terminal smaller 字号 缩小 终端',
        shortcut: `${modKey}-`,
        icon: Type,
        run: () => adjustTerminalFontSize(-1),
      },
      {
        id: 'layout-font-reset',
        category: layoutCategory,
        title: t('palette.fontReset'),
        keywords: 'font size reset default terminal 字号 重置 默认',
        shortcut: `${modKey}0`,
        icon: Type,
        run: () => resetTerminalFontSize(),
      },
      {
        id: 'layout-ui-font-increase',
        category: layoutCategory,
        title: t('palette.uiFontIncrease'),
        keywords: 'increase interface font size larger app text zoom ui 放大界面字号 增大 字体',
        shortcut: shortcutFor('ui_font_increase'),
        icon: Type,
        run: () => adjustUiFontSize(1),
      },
      {
        id: 'layout-ui-font-decrease',
        category: layoutCategory,
        title: t('palette.uiFontDecrease'),
        keywords: 'decrease interface font size smaller app text zoom ui 缩小界面字号 减小 字体',
        shortcut: shortcutFor('ui_font_decrease'),
        icon: Type,
        run: () => adjustUiFontSize(-1),
      },
      {
        id: 'layout-ui-font-reset',
        category: layoutCategory,
        title: t('palette.uiFontReset', { size: DEFAULT_UI_FONT_SIZE }),
        keywords: 'reset interface font size default app text ui 重置界面字号 恢复 默认 字体',
        shortcut: shortcutFor('ui_font_reset'),
        icon: Type,
        run: () => resetUiFontSize(),
      },
    );

    // Jump to Pane & Pane Controls
    if (activeWorkspace) {
      const orderedPanes = activeWorkspace.panes
        .slice()
        .sort((a, b) => a.order - b.order);

      for (const pane of orderedPanes) {
        const rt = panes.find((p) => p.paneId === pane.id);
        const status = rt?.status ?? 'exited';
        const hasUnseenDone = unseenCompletedSet.has(pane.id);
        const statusMeta = PANE_STATUS_META[status] ?? PANE_STATUS_META.exited;
        const statusLabel = t(PANE_STATUS_KEYS[status] ?? 'shell.paneStatus.exited');
        const roleLabel = t(PANE_ROLE_KEYS[pane.role] ?? 'shell.role.custom');
        const tabSuffix = pane.tab?.trim() ? ` · ${pane.tab.trim()}` : '';
        const unseenSuffix = hasUnseenDone ? ` · ${t('panes.card.unseenDoneBadge')}` : '';

        result.push({
          id: `jump-pane-${pane.id}`,
          category: jumpCategory,
          title: pane.name,
          subtitle: `${roleLabel} · ${pane.adapterId} · ${statusLabel}${unseenSuffix}${tabSuffix}`,
          keywords: `jump pane ${pane.role} ${pane.name} ${pane.adapterId} ${pane.tab ?? ''} ${hasUnseenDone ? 'unseen done completed 未读 完成' : ''} focus terminal 跳转 终端`,
          icon: Terminal,
          cliBrandId: pane.adapterId,
          statusDotClass: hasUnseenDone ? 'bg-emerald-500 ring-2 ring-emerald-500/35' : statusMeta.dotClass,
          run: () => jumpToPane(pane.id),
        });
      }

      // Tasks in current workspace (search by #seq / title / branchName)
      const sortedTasks = tasks
        .filter((task) => task.workspaceId === activeWorkspace.id)
        .sort((a, b) => {
          if (a.archived !== b.archived) return a.archived ? 1 : -1;
          const rankDiff = (TASK_STATUS_ORDER[a.status] ?? 9) - (TASK_STATUS_ORDER[b.status] ?? 9);
          if (rankDiff !== 0) return rankDiff;
          return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
        });

      let visibleOpenTasks = 0;
      for (const task of sortedTasks) {
        if (draftTaskIds.has(task.id)) continue;
        const isOpenTask = !task.archived && task.status !== 'done';
        const showInDefault = isOpenTask && visibleOpenTasks < 10;
        if (showInDefault) visibleOpenTasks += 1;

        result.push(taskItem(activeWorkspace.id, task, !showInDefault));
      }

      for (const pane of orderedPanes) {
        if (pendingPaneActions[pane.id]) continue;
        const rt = panes.find((p) => p.paneId === pane.id);
        const status = rt?.status ?? 'exited';
        const statusMeta = PANE_STATUS_META[status] ?? PANE_STATUS_META.exited;
        const roleLabel = t(PANE_ROLE_KEYS[pane.role] ?? 'shell.role.custom');
        const isRunning = status !== 'exited';

        if (!isRunning) {
          result.push({
            id: `start-pane-${pane.id}`,
            category: paneControlsCategory,
            title: t('palette.startPane', { name: pane.name }),
            subtitle: `${pane.adapterId} (${roleLabel})`,
            keywords: `start pane ${pane.role} ${pane.name} launch boot 启动 终端`,
            icon: Play,
            statusDotClass: statusMeta.dotClass,
            run: () => void paneAction(pane.id, 'start'),
          });
        } else {
          result.push({
            id: `stop-pane-${pane.id}`,
            category: paneControlsCategory,
            title: t('palette.stopPane', { name: pane.name }),
            subtitle: `${pane.adapterId} (${roleLabel})`,
            keywords: `stop pane ${pane.role} ${pane.name} halt kill 停止 终端`,
            icon: Square,
            statusDotClass: statusMeta.dotClass,
            run: () => void paneAction(pane.id, 'stop'),
          });
        }

        result.push({
          id: `restart-pane-${pane.id}`,
          category: paneControlsCategory,
          title: t('palette.restartPane', { name: pane.name }),
          subtitle: `${pane.adapterId} (${roleLabel})`,
          keywords: `restart pane ${pane.role} ${pane.name} reboot reload 重启 终端`,
          icon: RotateCw,
          statusDotClass: statusMeta.dotClass,
          run: () => void paneAction(pane.id, 'restart'),
        });
      }
    }

    // Cross-workspace agents in Jump to Pane
    for (const ws of workspaces) {
      if (ws.id === activeWorkspace?.id) continue;
      const summaryPanes = workspaceSummaries[ws.id]?.panes ?? [];
      const rtById = new Map(summaryPanes.map((p) => [p.paneId, p]));
      for (const pane of ws.panes.slice().sort((a, b) => a.order - b.order)) {
        const rt = rtById.get(pane.id);
        const status = rt?.status ?? 'exited';
        const statusMeta = PANE_STATUS_META[status] ?? PANE_STATUS_META.exited;
        const statusLabel = t(PANE_STATUS_KEYS[status] ?? 'shell.paneStatus.exited');
        const roleLabel = t(PANE_ROLE_KEYS[pane.role] ?? 'shell.role.custom');

        result.push({
          id: `jump-pane-${ws.id}-${pane.id}`,
          category: jumpCategory,
          title: pane.name,
          subtitle: t('palette.crossWorkspaceAgent', {
            workspace: ws.name,
            role: roleLabel,
            status: statusLabel,
          }),
          keywords: `jump pane agent ${ws.name} ${pane.role} ${pane.name} ${pane.adapterId} 跳转 跨工作区 终端`,
          icon: Terminal,
          cliBrandId: pane.adapterId,
          statusDotClass: statusMeta.dotClass,
          run: () => void jumpToWorkspacePane(ws.id, pane.id),
        });
      }
    }

    // Switch Workspace
    workspaces.forEach((ws, idx) => {
      const isCurrent = ws.id === activeWorkspace?.id;
      result.push({
        id: `workspace-${ws.id}`,
        category: switchWorkspaceCategory,
        title: ws.name,
        subtitle: isCurrent ? t('palette.currentWorkspace', { path: ws.repoPath }) : ws.repoPath,
        keywords: `switch workspace repo project ${ws.defaultBranch} 切换 工作区 仓库`,
        shortcut: idx < 9 ? `Alt+${idx + 1}` : undefined,
        icon: FolderGit2,
        statusDotClass: isCurrent ? 'bg-[var(--accent)]' : undefined,
        run: () => void navigateToWorkspace(ws.id, () => setActiveView('panes')),
      });
    });

    result.push({
      id: 'action-manage-workspaces',
      category: switchWorkspaceCategory,
      title: t('palette.manageWorkspaces'),
      subtitle: t('palette.manageWorkspacesSubtitle'),
      keywords: 'manage workspaces repos projects rename delete 管理 工作区 仓库 项目',
      icon: SlidersHorizontal,
      run: () => {
        openSettingsTab('workspaces');
      },
    });

    // System & Appearance
    result.push(
      ...buildSystemPaletteItems({
        activeWorkspaceName: activeWorkspace?.name,
        theme,
        locale,
        onRefreshWorkspace: () => void refreshActiveWorkspace(),
        onToggleTheme: () => toggleTheme(),
        onSetThemePreset: setThemePreset,
        onSwitchLanguage: () => setLocale(locale === 'zh-CN' ? 'en' : 'zh-CN'),
        onOpenShortcutsAbout: () => setShortcutsModalOpen(true),
      }),
    );

    return result;
  }, [
    activeWorkspace,
    hasDraft,
    composerScope,
    draftCount,
    draftKeys,
    workspaces,
    workspaceSummaries,
    panes,
    tasks,
    unseenCompletedPaneIds,
    theme,
    locale,
    platform,
    modKey,
    shortcutOverrides,
    focusedPaneId,
    maximizedPaneId,
    splitComparePaneId,
    t,
    setLocale,
    setActiveView,
    taskItem,
    openSettingsTab,
    navigateToWorkspace,
    refreshActiveWorkspace,
    jumpToPane,
    jumpToWorkspacePane,
    jumpToNextAttentionItem,
    paneAction,
    pendingPaneActions,
    toggleTheme,
    setThemePreset,
    toggleRailCollapsed,
    openCompanionDrawer,
    toggleCompanionDrawer,
    setSplitComparePaneId,
    toggleMaximizePane,
    adjustTerminalFontSize,
    resetTerminalFontSize,
    adjustUiFontSize,
    resetUiFontSize,
    setNewWorkspaceModalOpen,
    setShortcutsModalOpen,
    onNewTask,
    onOpenDigest,
    onOpenInbox,
    onNewPatrol,
  ]);

  const history = activeWorkspace && workspaceSummaries[activeWorkspace.id]?.taskHistory;
  const filtered = useMemo(() => {
    if (!query.trim()) return items.filter((item) => !item.searchOnly).slice(0, 120);
    const matches: { item: PaletteItem; score: number }[] = [];
    const consider = (item: PaletteItem) => {
      const score = scoreMatch(query, item);
      if (score > 0) matches.push({ item, score });
    };
    for (const item of items) consider(item);
    // Score summaries synchronously so Enter never races a history request. Loaded rows win.
    if (activeWorkspace && history?.length) {
      const loaded = new Set(items.map(item => item.id));
      for (const task of history) {
        if (!loaded.has('task-' + task.id) && task.title) consider(taskItem(activeWorkspace.id, task, true));
      }
    }
    return matches.sort((a, b) => b.score - a.score).slice(0, 120).map(entry => entry.item);
  }, [items, query, activeWorkspace, history, taskItem]);

  const activeIndex =
    filtered.length > 0 ? Math.min(Math.max(selectedIndex, 0), filtered.length - 1) : -1;
  const activeOptionId = activeIndex >= 0 ? `${listboxId}-option-${activeIndex}` : undefined;

  useEffect(() => {
    if (!open) return;
    imeComposingRef.current = false;
    setQuery('');
    setSelectedIndex(0);
  }, [open]);

  const changeQuery = (value: string) => {
    setSelectedIndex(0);
    setQuery(value);
  };

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `[data-palette-index="${activeIndex}"]`,
    );
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIndex]);

  if (!open) return null;

  const executeItem = (item: PaletteItem | undefined) => {
    if (!item) return;
    onClose();
    item.run();
  };

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      initialFocusRef={inputRef}
      testId="command-palette"
      ariaLabel={t('palette.title')}
      backdropClassName="z-50 flex items-start justify-center bg-black/50 px-3 pt-[10vh] backdrop-blur-xs sm:px-4"
      panelClassName="flex max-h-[76vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl"
    >
      {/* Search Input */}
      <div className="flex shrink-0 items-center gap-2.5 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
        <Search className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          data-testid="command-palette-input"
          aria-label={t('palette.title')}
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          value={query}
          onChange={(e) => changeQuery(e.target.value)}
          onCompositionStart={() => {
            imeComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            imeComposingRef.current = false;
          }}
          onKeyDown={(e) => {
            if (imeComposingRef.current || isImeComposingEvent(e.nativeEvent)) return;
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              if (filtered.length > 0) {
                setSelectedIndex((idx) => (Math.min(Math.max(idx, 0), filtered.length - 1) + 1) % filtered.length);
              }
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              if (filtered.length > 0) {
                setSelectedIndex(
                  (idx) =>
                    (Math.min(Math.max(idx, 0), filtered.length - 1) - 1 + filtered.length) %
                    filtered.length,
                );
              }
            } else if (e.key === 'Enter') {
              e.preventDefault();
              if (activeIndex >= 0) {
                executeItem(filtered[activeIndex]);
              }
            }
          }}
          placeholder={t('palette.placeholder')}
          className="min-w-0 flex-1 bg-transparent text-[0.8125rem] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus-visible:outline-none"
        />
        {query && (
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              changeQuery('');
              inputRef.current?.focus();
            }}
            className="focus-ring rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            aria-label={t('palette.clearSearch')}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
        <kbd className="font-mono-code hidden rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] leading-none text-[var(--text-muted)] sm:inline-block">
          Esc
        </kbd>
      </div>

        <div
          ref={listRef}
          id={listboxId}
          role="listbox"
          aria-label={t('palette.title')}
          className="min-h-0 flex-1 overflow-y-auto p-1.5"
        >
          {filtered.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-[var(--text-muted)]">
              {t('palette.noMatches', { query })}
            </div>
          ) : (
            filtered.map((item, idx) => {
              const Icon = item.icon;
              const isSelected = idx === activeIndex;
              const prevCategory = idx > 0 ? filtered[idx - 1].category : null;
              const showCategory = item.category !== prevCategory;

              return (
                <div key={item.id} role="presentation">
                  {showCategory && (
                    <div
                      role="presentation"
                      className={`px-2.5 pb-1 text-[0.625rem] font-medium uppercase tracking-wider text-[var(--text-muted)] ${
                        idx === 0 ? 'pt-1' : 'pt-2.5'
                      }`}
                    >
                      {item.category}
                    </div>
                  )}
                  <button
                    type="button"
                    id={`${listboxId}-option-${idx}`}
                    role="option"
                    aria-selected={isSelected}
                    tabIndex={-1}
                    data-palette-index={idx}
                    data-testid={`command-item-${item.id}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => executeItem(item)}
                    className={`focus-ring-inset relative flex min-h-9 w-full items-center justify-between gap-2 rounded-md px-2.5 py-1 text-left transition pointer-coarse:min-h-11 ${
                      isSelected
                        ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/70'
                    }`}
                  >
                    {isSelected && (
                      <span
                        aria-hidden="true"
                        className="absolute bottom-1.5 left-0 top-1.5 w-0.5 rounded-r-full bg-[var(--accent-fg)]"
                      />
                    )}
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      {item.cliBrandId ? (
                        <CliBrandIcon id={item.cliBrandId} size="sm" />
                      ) : (
                        <Icon
                          className={`h-3.5 w-3.5 shrink-0 ${
                            isSelected ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
                          }`}
                        />
                      )}
                      {item.statusDotClass && (
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${item.statusDotClass}`}
                        />
                      )}
                      <div className={`flex min-w-0 overflow-hidden ${item.draft ? 'flex-col gap-0.5' : 'items-baseline'}`}>
                        <span className={`max-w-full shrink-0 text-[0.78125rem] font-medium text-[var(--text-primary)] [overflow-wrap:anywhere] ${item.draft ? 'line-clamp-2' : ''}`}>
                          {renderHighlightedTitle(item.title, query)}
                        </span>
                        {item.subtitle && (
                          <span className={`min-w-0 max-w-full truncate text-[0.6875rem] ${item.draft ? 'text-[var(--text-secondary)]' : 'ml-2 text-[var(--text-faint)]'}`}>
                            {item.subtitle}
                          </span>
                        )}
                      </div>
                    </div>
                    {item.shortcut && (
                      <kbd className={`font-mono-code shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[0.625rem] leading-none text-[var(--text-muted)] ${item.draft ? 'hidden sm:inline' : ''}`}>
                        {item.shortcut}
                      </kbd>
                    )}
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-[var(--border-subtle)] bg-[var(--bg-rail)] px-3.5 py-1.5 text-[0.625rem] text-[var(--text-muted)]">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="inline-flex items-center gap-1">
              <kbd className="font-mono-code inline-flex items-center justify-center rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.5 text-[0.625rem] leading-none text-[var(--text-secondary)]">
                ↑
              </kbd>
              <kbd className="font-mono-code inline-flex items-center justify-center rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.5 text-[0.625rem] leading-none text-[var(--text-secondary)]">
                ↓
              </kbd>
              <span>{t('palette.footerNavigate')}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="font-mono-code inline-flex items-center justify-center rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.5 text-[0.625rem] leading-none text-[var(--text-secondary)]">
                ↵
              </kbd>
              <span>{t('palette.footerSelect')}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="font-mono-code inline-flex items-center justify-center rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.5 text-[0.625rem] leading-none text-[var(--text-secondary)]">
                Esc
              </kbd>
              <span>{t('common.close')}</span>
            </span>
          </div>
          <span
            role="status"
            aria-live="polite"
            aria-atomic="true"
            data-testid="command-palette-status"
            className="font-mono-code tabular-nums"
          >
            {t('palette.commandCount', { count: filtered.length })}
            {filtered.length === 0 && query.trim() && (
              <span className="sr-only"> {t('palette.noMatches', { query })}</span>
            )}
          </span>
        </div>
    </ModalShell>
  );
}
