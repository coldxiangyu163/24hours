import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  ArrowDown,
  ArrowUp,
  Bell,
  Check,
  ChevronRight,
  MoreHorizontal,
  PanelLeft,
  PanelLeftOpen,
  Pencil,
  Plus,
  Radar,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import {
  APP_NAME,
  APP_VERSION,
  getEffectiveShortcutLabel,
  type PaneRuntimeState,
  type PaneStatus,
  type Task,
  type WorkspaceConfig,
  type WorkspaceRuntimeSummary,
  type WorkspaceTaskSummary,
} from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore, getGlobalUnackedAlertCount } from '../../store/appStore';
import { formatCompactDuration, getPaneStatusLabel, PANE_STATUS_META } from '../../utils/format';
import { detectRendererPlatform } from '../../utils/platform';
import { isImeComposingEvent } from '../../utils/shortcuts';
import {
  getWindowControlsOverlay,
  hasWindowsLeftOverlay,
  isWindowsElectronDesktop,
  resolveWindowTitleBarLayout,
} from '../../utils/windowChrome';
import { BrandIcon } from '../common/BrandIcon';
import { CountBadge } from '../ui/badge';
import type { StatusTone } from '../ui/tone';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Menu, MenuItem, MenuSeparator } from '../ui/menu';
import { SectionLabel } from '../ui/page-header';
import { Tooltip } from '../ui/tooltip';
import { ConfirmDialog } from './ConfirmDialog';
import { SidebarMachineSwitcher } from './SidebarMachineSwitcher';
import { SidebarThemeMenu } from './SidebarThemeMenu';
import {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH,
  getMaxSidebarWidth,
  loadPreferredSidebarWidth,
  MIN_SIDEBAR_WIDTH,
  readSidebarViewportWidth,
  saveSidebarWidth,
  SIDEBAR_KEYBOARD_LARGE_STEP_PX,
  SIDEBAR_KEYBOARD_STEP_PX,
} from './sidebarWidth';

export {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH,
  getMaxSidebarWidth,
  loadPreferredSidebarWidth,
  loadSidebarWidth,
  MAX_SIDEBAR_VIEWPORT_RATIO,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  normalizePreferredSidebarWidth,
  saveSidebarWidth,
  SIDEBAR_KEYBOARD_LARGE_STEP_PX,
  SIDEBAR_KEYBOARD_STEP_PX,
  SIDEBAR_WIDTH_STORAGE_KEY,
} from './sidebarWidth';

interface SidebarRailProps {
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  sidebarWidth?: number;
  maxSidebarWidth?: number;
  onSidebarWidthChange?: (nextWidth: number, commit: boolean) => void;
}

interface WorkspaceAgent {
  paneId: string;
  name: string;
  status: PaneStatus;
  statusSince?: number;
  activeTaskId?: string;
  statusDetail?: string;
}

type WorkspaceAggregateStatus = 'blocked' | 'waiting_input' | 'working';

type WorkspaceStatus = WorkspaceAggregateStatus | 'ready';

// 形状区分状态（菱形、空心圈、实心点、方块），颜色取状态令牌的圆点色
const WORKSPACE_STATUS_CLASSES: Record<WorkspaceStatus, string> = {
  blocked: 'rotate-45 rounded-[1px] bg-[var(--danger-dot)]',
  waiting_input: 'rounded-full border-2 border-[var(--warn-dot)] before:absolute before:inset-0 before:rounded-full before:bg-[var(--warn-bg)] before:animate-pulse',
  working: 'rounded-full bg-[var(--ok-dot)] status-pulse-working',
  ready: 'rounded-[2px] bg-[var(--ok-dot)]',
};

function WorkspaceStatusIndicator({ status, label, avatar = false }: {
  status: WorkspaceStatus;
  label: string;
  avatar?: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      title={label}
      data-workspace-status={status}
      className={`workspace-status-indicator shrink-0 ${WORKSPACE_STATUS_CLASSES[status]} ${
        avatar
          ? 'absolute -right-1 -top-1 size-[8px] outline-1 outline-[var(--bg-rail)]'
          : 'relative size-[7px]'
      }`}
    />
  );
}

/**
 * Concentric status beacon slot aligned to the 15px sidebar icon column.
 */
function DaemonStatusBeacon({ isOnline, isWsLive }: { isOnline: boolean; isWsLive: boolean }) {
  const haloClass = isOnline && isWsLive
    ? 'bg-[var(--ok-bg)]'
    : isOnline
      ? 'animate-pulse bg-[var(--warn-bg)]'
      : 'bg-[var(--danger-bg)]';
  const dotClass = isOnline && isWsLive
    ? 'bg-[var(--ok-dot)]'
    : isOnline
      ? 'bg-[var(--warn-dot)]'
      : 'bg-[var(--danger-dot)]';

  return (
    <span aria-hidden="true" className="relative flex size-[15px] shrink-0 items-center justify-center">
      <span className={`size-[13px] rounded-full ${haloClass}`} />
      <span data-testid="daemon-status-dot" className={`absolute size-[6px] rounded-full ${dotClass}`} />
    </span>
  );
}

// 侧栏 Agent 行的状态文字只给需要注意的状态着色，其余用中性的弱化文字
const AGENT_STATUS_TONE: Partial<Record<PaneStatus, StatusTone>> = {
  blocked: 'danger',
  waiting_input: 'warn',
  working: 'ok',
};
// 要人处理的（阻塞、等待输入）加粗
const AGENT_STATUS_TEXT: Partial<Record<StatusTone, string>> = {
  danger: 'font-semibold text-[var(--danger-fg)]',
  warn: 'font-semibold text-[var(--warn-fg)]',
  ok: 'font-medium text-[var(--ok-fg)]',
};

const EXPANDED_WORKSPACES_KEY = '24hours:sidebarExpandedWorkspaces';

export const WORKSPACE_DRAG_MIME = 'application/x-24hours-workspace-id';

type WorkspaceDropEdge = 'before' | 'after';

function hasWorkspaceDragMime(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer?.types) return false;
  return Array.from(dataTransfer.types).includes(WORKSPACE_DRAG_MIME);
}

function resolveWorkspaceDropEdge(clientY: number, groupElement: HTMLElement): WorkspaceDropEdge {
  const headerRow =
    groupElement.querySelector<HTMLElement>('[data-testid^="workspace-row-"]') ?? groupElement;
  const rect = headerRow.getBoundingClientRect();
  return clientY < rect.top + rect.height / 2 ? 'before' : 'after';
}

// 侧栏文字照 AffectUI App Shell：导航项 13/20，30 高的行里上下居中；状态、计数这类补充信息 12 号界面字体加等宽数字，
// 中文状态不用等宽字体（等宽字体没有汉字，会回退成更小的苹方）。
const SIDEBAR_FOOTER_ITEM_BASE =
  'group focus-ring-inset relative w-full cursor-pointer items-center rounded-md text-13 transition-colors';
const SIDEBAR_FOOTER_EXPANDED_CLASS =
  `${SIDEBAR_FOOTER_ITEM_BASE} flex min-h-[44px] justify-between gap-2 px-2 md:min-h-[30px] md:pointer-coarse:min-h-[44px]`;
const SIDEBAR_FOOTER_COLLAPSED_CLASS =
  `${SIDEBAR_FOOTER_ITEM_BASE} flex h-[44px] justify-center px-0 md:h-[30px] md:pointer-coarse:h-[44px]`;
const SIDEBAR_FOOTER_ACTIVE_SURFACE =
  'bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)]';
const SIDEBAR_FOOTER_INACTIVE_SURFACE =
  'text-[var(--text-primary)]/85 hover:bg-[var(--bg-elevated)]/65 hover:text-[var(--text-primary)]';

const WORKSPACE_AVATAR_TONES = [
  'bg-emerald-500/12 text-emerald-700 dark:bg-emerald-400/14 dark:text-emerald-300',
  'bg-sky-500/12 text-sky-700 dark:bg-sky-400/14 dark:text-sky-300',
  'bg-amber-500/12 text-amber-800 dark:bg-amber-300/14 dark:text-amber-200',
  'bg-violet-500/12 text-violet-700 dark:bg-violet-400/14 dark:text-violet-300',
  'bg-zinc-500/12 text-zinc-700 dark:bg-zinc-400/14 dark:text-zinc-300',
] as const;

const WORKSPACE_MONOGRAM_BASE_CLASS =
  'flex size-[18px] shrink-0 items-center justify-center rounded-[5px] text-11 font-semibold';

function getWorkspaceAvatarTone(workspaceId: string): string {
  let hash = 0;
  for (let i = 0; i < workspaceId.length; i += 1) {
    hash = (hash * 31 + workspaceId.charCodeAt(i)) >>> 0;
  }
  return WORKSPACE_AVATAR_TONES[hash % WORKSPACE_AVATAR_TONES.length]!;
}

function getWorkspaceInitial(name: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed.charAt(0).toUpperCase() : 'W';
}

export function buildWorkspaceAgentGroups({
  workspaces,
  displayedWorkspaceId,
  activePanes,
  workspaceSummaries,
  paneStatusSince,
}: {
  workspaces: readonly WorkspaceConfig[];
  displayedWorkspaceId: string | null;
  activePanes: readonly PaneRuntimeState[];
  workspaceSummaries: Readonly<Record<string, WorkspaceRuntimeSummary>>;
  paneStatusSince: Readonly<Record<string, number>>;
}) {
  return workspaces.map((workspace) => {
    const runtimeList = workspace.id === displayedWorkspaceId
      ? activePanes
      : (workspaceSummaries[workspace.id]?.panes ?? []);
    const runtimeById = new Map(runtimeList.map((pane) => [pane.paneId, pane]));
    const agents: WorkspaceAgent[] = [...workspace.panes]
      .sort((a, b) => a.order - b.order)
      .map((pane) => {
        const runtime = runtimeById.get(pane.id);
        runtimeById.delete(pane.id);
        return {
          paneId: pane.id,
          name: runtime?.name ?? pane.name,
          status: runtime?.status ?? 'exited',
          statusSince: paneStatusSince[pane.id],
          activeTaskId: runtime?.activeTaskId,
          statusDetail: runtime?.statusDetail?.trim() || undefined,
        };
      });

    for (const pane of runtimeById.values()) {
      agents.push({
        paneId: pane.paneId,
        name: pane.name,
        status: pane.status,
        statusSince: paneStatusSince[pane.paneId],
        activeTaskId: pane.activeTaskId,
        statusDetail: pane.statusDetail?.trim() || undefined,
      });
    }

    return { workspace, agents };
  });
}

export interface WorkspacePrimaryTask {
  id: string;
  seqLabel: string;
  title: string;
  boundCount: number;
}

const ACTIVE_TASK_PANE_STATUS_RANK: Readonly<Partial<Record<PaneStatus, number>>> = {
  blocked: 3,
  waiting_input: 2,
  working: 1,
};

export function isActiveTaskPaneStatus(status: PaneStatus): boolean {
  return (ACTIVE_TASK_PANE_STATUS_RANK[status] ?? 0) > 0;
}

function formatTaskSeqLabel(
  task: Pick<WorkspaceTaskSummary, 'id' | 'seq'> | undefined,
  taskId: string,
): string {
  if (task?.seq !== undefined) {
    return `#${task.seq}`;
  }
  const raw = (task?.id ?? taskId).replace(/^task[-_]/i, '');
  return `#${(raw || taskId).slice(0, 6)}`;
}

export function resolveWorkspacePrimaryTask({
  agents,
  taskById,
  focusedPaneId,
}: {
  agents: readonly WorkspaceAgent[];
  taskById?: ReadonlyMap<string, Pick<Task, 'id' | 'seq' | 'title'>>;
  focusedPaneId?: string | null;
}): WorkspacePrimaryTask | null {
  const candidates = new Map<
    string,
    {
      id: string;
      count: number;
      maxUrgency: number;
      hasFocused: boolean;
      firstIndex: number;
    }
  >();

  agents.forEach((agent, index) => {
    const urgency = ACTIVE_TASK_PANE_STATUS_RANK[agent.status] ?? 0;
    if (urgency === 0 || !agent.activeTaskId) return;
    const existing = candidates.get(agent.activeTaskId);
    const isFocused = Boolean(focusedPaneId && agent.paneId === focusedPaneId);
    if (existing) {
      existing.count += 1;
      if (urgency > existing.maxUrgency) existing.maxUrgency = urgency;
      if (isFocused) existing.hasFocused = true;
    } else {
      candidates.set(agent.activeTaskId, {
        id: agent.activeTaskId,
        count: 1,
        maxUrgency: urgency,
        hasFocused: isFocused,
        firstIndex: index,
      });
    }
  });

  let winner:
    | {
        id: string;
        count: number;
        maxUrgency: number;
        hasFocused: boolean;
        firstIndex: number;
      }
    | undefined;

  for (const candidate of candidates.values()) {
    if (
      !winner ||
      candidate.count > winner.count ||
      (candidate.count === winner.count && candidate.maxUrgency > winner.maxUrgency) ||
      (candidate.count === winner.count &&
        candidate.maxUrgency === winner.maxUrgency &&
        candidate.hasFocused &&
        !winner.hasFocused) ||
      (candidate.count === winner.count &&
        candidate.maxUrgency === winner.maxUrgency &&
        candidate.hasFocused === winner.hasFocused &&
        candidate.firstIndex < winner.firstIndex)
    ) {
      winner = candidate;
    }
  }

  if (!winner) return null;
  const boundTask = taskById?.get(winner.id);
  return {
    id: winner.id,
    seqLabel: formatTaskSeqLabel(boundTask, winner.id),
    title: boundTask?.title?.trim() ?? '',
    boundCount: winner.count,
  };
}

export function getWorkspaceAggregateStatus(
  agents: readonly Pick<WorkspaceAgent, 'status'>[],
): WorkspaceAggregateStatus | null {
  let status: WorkspaceAggregateStatus | null = null;
  for (const agent of agents) {
    if (agent.status === 'blocked') return 'blocked';
    if (agent.status === 'waiting_input' || (agent.status === 'working' && status === null)) {
      status = agent.status;
    }
  }
  return status;
}

export function isWorkspaceExpanded(
  workspaceId: string,
  selectedWorkspaceId: string | null,
  overrides: Readonly<Record<string, boolean>>,
): boolean {
  const override = overrides[workspaceId];
  return typeof override === 'boolean' ? override : workspaceId === selectedWorkspaceId;
}

function loadWorkspaceExpansion(): Record<string, boolean> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(EXPANDED_WORKSPACES_KEY) ?? '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).filter(([, entry]) => typeof entry === 'boolean'));
    }
  } catch {
    // Keep selection-based defaults when storage is unavailable or invalid.
  }
  return {};
}

function isVisibleFocusable(el: HTMLElement, boundary: HTMLElement | null): boolean {
  const isNarrowViewport =
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia) &&
    !window.matchMedia('(min-width: 48rem)').matches;

  let node: HTMLElement | null = el;
  while (node) {
    if (
      node.hasAttribute('hidden') ||
      node.hasAttribute('inert') ||
      node.getAttribute('aria-hidden') === 'true'
    ) {
      return false;
    }
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') {
        return false;
      }
    }
    // In test environments without parsed Tailwind media queries, desktop-only `hidden md:*` buttons are not rendered via CSS.
    if (isNarrowViewport && node.classList.contains('hidden')) {
      const hasDesktopReveal = Array.from(node.classList).some((cls) =>
        /^(md|lg|xl|2xl):(inline-flex|inline-block|inline|flex|block|grid)$/.test(cls),
      );
      const hasMobileReveal = Array.from(node.classList).some((cls) =>
        /^sm:(inline-flex|inline-block|inline|flex|block|grid)$/.test(cls),
      );
      if (hasDesktopReveal && !hasMobileReveal) {
        return false;
      }
    }
    if (node === boundary) break;
    node = node.parentElement;
  }
  return true;
}

function collectDrawerFocusables(drawer: HTMLElement | null): HTMLElement[] {
  return drawer
    ? Array.from(
        drawer.querySelectorAll<HTMLElement>(
          'button:enabled:not([tabindex="-1"]), input:enabled:not([tabindex="-1"])',
        ),
      ).filter((el) => isVisibleFocusable(el, drawer))
    : [];
}

export function SidebarRail({
  mobileOpen = false,
  onCloseMobile,
  sidebarWidth: controlledSidebarWidth,
  maxSidebarWidth: controlledMaxSidebarWidth,
  onSidebarWidthChange,
}: SidebarRailProps) {
  const { locale, t } = useI18n();
  const activeView = useAppStore((s) => s.activeView);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const settingsTab = useAppStore((s) => s.settingsTab);
  const openPatrols = useAppStore((s) => s.openPatrols);
  // 巡检是设置里的页签：打开它时侧栏点亮“巡检”，不点亮“设置”
  const patrolsOpen = activeView === 'settings' && settingsTab === 'patrols';
  const settingsNavActive = activeView === 'settings' && !patrolsOpen;
  const requestSettingsNavigation = useAppStore((s) => s.requestSettingsNavigation);
  const pendingSettingsNavigation = useAppStore((s) => s.pendingSettingsNavigation);
  const openSettingsTab = useAppStore((s) => s.openSettingsTab);
  const railCollapsed = useAppStore((s) => s.railCollapsed);
  const setSidebarResizing = useAppStore((s) => s.setSidebarResizing);
  const windowFullScreen = useAppStore((s) => s.windowFullScreen);
  const toggleRailCollapsed = useAppStore((s) => s.toggleRailCollapsed);

  const workspaces = useAppStore((s) => s.workspaces);
  const workspaceSummaries = useAppStore((s) => s.workspaceSummaries);
  const paneStatusSince = useAppStore((s) => s.paneStatusSince);
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId);
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const navigateToWorkspace = useAppStore((s) => s.navigateToWorkspace);
  const renameWorkspace = useAppStore((s) => s.renameWorkspace);
  const deleteWorkspace = useAppStore((s) => s.deleteWorkspace);
  const reorderWorkspaces = useAppStore((s) => s.reorderWorkspaces);
  const moveWorkspaceOrder = useAppStore((s) => s.moveWorkspaceOrder);
  const jumpToWorkspacePane = useAppStore((s) => s.jumpToWorkspacePane);
  const focusedPaneId = useAppStore((s) => s.focusedPaneId);
  const setSelectedTaskId = useAppStore((s) => s.setSelectedTaskId);
  const setNewWorkspaceModalOpen = useAppStore((s) => s.setNewWorkspaceModalOpen);

  const panes = useAppStore((s) => s.panes);
  const tasks = useAppStore((s) => s.tasks);
  const patrols = useAppStore((s) => s.patrols);
  const recentPatrolRuns = useAppStore((s) => s.recentPatrolRuns);
  const alerts = useAppStore((s) => s.alerts);
  const alertsPopoverOpen = useAppStore((s) => s.alertsPopoverOpen);
  const setAlertsPopoverOpen = useAppStore((s) => s.setAlertsPopoverOpen);

  const health = useAppStore((s) => s.health);
  const wsStatus = useAppStore((s) => s.wsStatus);
  const daemonUrl = useAppStore((s) => s.daemonUrl);

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [expandedWorkspaces, setExpandedWorkspaces] = useState(loadWorkspaceExpansion);
  const [renamingWorkspaceId, setRenamingWorkspaceId] = useState<string | null>(null);
  const [renameWorkspaceDraft, setRenameWorkspaceDraft] = useState('');
  const [savingWorkspaceRename, setSavingWorkspaceRename] = useState(false);
  const [pendingDeleteWorkspace, setPendingDeleteWorkspace] = useState<WorkspaceConfig | null>(null);
  const [deletingWorkspace, setDeletingWorkspace] = useState(false);
  const [draggingWorkspaceId, setDraggingWorkspaceId] = useState<string | null>(null);
  const [workspaceDropTarget, setWorkspaceDropTarget] = useState<{
    workspaceId: string;
    edge: WorkspaceDropEdge;
  } | null>(null);
  const isWidthControlled = controlledSidebarWidth !== undefined && onSidebarWidthChange !== undefined;
  const [uncontrolledViewportWidth, setUncontrolledViewportWidth] = useState<number>(readSidebarViewportWidth);
  const [uncontrolledSidebarWidth, setUncontrolledSidebarWidth] = useState<number>(loadPreferredSidebarWidth);
  const [isSidebarResizing, setIsSidebarResizing] = useState(false);
  const resizeDragCleanupRef = useRef<(() => void) | null>(null);
  const lastSavedExpansion = useRef(expandedWorkspaces);
  const pendingExpandWorkspaceRef = useRef<string | null>(null);
  const draggingWorkspaceIdRef = useRef<string | null>(null);
  const suppressClickAfterDragRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const pendingFocusWorkspaceOptionRef = useRef<string | null>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const drawerCloseRef = useRef<HTMLButtonElement>(null);
  const workspaceRenameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!mobileOpen || window.matchMedia?.('(min-width: 48rem)').matches) return;
    const drawer = drawerRef.current;
    const opener = document.activeElement;
    drawerCloseRef.current?.focus();
    return () => {
      if (useAppStore.getState().alertsPopoverOpen) return;
      const focused = document.activeElement;
      if (opener instanceof HTMLElement && (focused === document.body || drawer?.contains(focused))) {
        opener.focus();
      }
    };
  }, [mobileOpen]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      setNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const effectiveWorkspaces = useMemo(
    () => (workspaces.length > 0 ? workspaces : activeWorkspace ? [activeWorkspace] : []),
    [workspaces, activeWorkspace],
  );

  const displayedWorkspaceId = activeWorkspace?.id ?? null;
  const selectedWorkspaceId = displayedWorkspaceId ?? activeWorkspaceId;
  const workspaceGroups = useMemo(
    () => buildWorkspaceAgentGroups({
      workspaces: effectiveWorkspaces,
      displayedWorkspaceId,
      activePanes: panes,
      workspaceSummaries,
      paneStatusSince,
    }),
    [effectiveWorkspaces, displayedWorkspaceId, panes, workspaceSummaries, paneStatusSince],
  );
  const taskById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);

  const clearSuppressClickTimer = () => {
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
  };

  const clearWorkspaceDragState = (suppressImmediateClick = false) => {
    clearSuppressClickTimer();
    draggingWorkspaceIdRef.current = null;
    setDraggingWorkspaceId(null);
    setWorkspaceDropTarget(null);
    if (suppressImmediateClick) {
      suppressClickAfterDragRef.current = true;
      suppressClickTimerRef.current = window.setTimeout(() => {
        suppressClickTimerRef.current = null;
        suppressClickAfterDragRef.current = false;
      }, 0);
    } else {
      suppressClickAfterDragRef.current = false;
    }
  };

  useEffect(() => {
    return () => {
      clearSuppressClickTimer();
    };
  }, []);

  useEffect(() => {
    const currentDragId = draggingWorkspaceIdRef.current;
    if (!currentDragId) return;
    const stillValid =
      effectiveWorkspaces.length > 1 &&
      renamingWorkspaceId !== currentDragId &&
      effectiveWorkspaces.some((ws) => ws.id === currentDragId);
    if (!stillValid) {
      clearWorkspaceDragState(false);
    }
  }, [effectiveWorkspaces, renamingWorkspaceId]);

  useLayoutEffect(() => {
    const targetId = pendingFocusWorkspaceOptionRef.current;
    if (!targetId) return;
    pendingFocusWorkspaceOptionRef.current = null;
    const btn = drawerRef.current?.querySelector<HTMLButtonElement>(
      `[data-testid="workspace-option-${targetId}"]`,
    );
    if (btn && document.activeElement !== btn) {
      btn.focus();
    }
  }, [effectiveWorkspaces]);

  const moveWorkspaceAndKeepFocus = (workspaceId: string, direction: 'up' | 'down') => {
    pendingFocusWorkspaceOptionRef.current = workspaceId;
    moveWorkspaceOrder(workspaceId, direction);
  };

  const handleWorkspaceOptionKeyDown = (
    e: KeyboardEvent<HTMLButtonElement>,
    workspaceId: string,
    index: number,
    allowExpandCollapse: boolean,
  ) => {
    if (isImeComposingEvent(e.nativeEvent)) return;
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        const direction = e.key === 'ArrowUp' ? 'up' : 'down';
        const canMove =
          direction === 'up' ? index > 0 : index < workspaceGroups.length - 1;
        if (canMove) {
          moveWorkspaceAndKeepFocus(workspaceId, direction);
        }
        return;
      }
    }
    if (!allowExpandCollapse || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      setWorkspaceExpanded(workspaceId, true);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setWorkspaceExpanded(workspaceId, false);
    }
  };

  const toggleWorkspaceExpanded = (workspaceId: string) => {
    setExpandedWorkspaces((previous) => ({
      ...previous,
      [workspaceId]: !isWorkspaceExpanded(workspaceId, selectedWorkspaceId, previous),
    }));
  };

  const setWorkspaceExpanded = (workspaceId: string, expanded: boolean) => {
    setExpandedWorkspaces((previous) => {
      const current = isWorkspaceExpanded(workspaceId, selectedWorkspaceId, previous);
      if (current === expanded && previous[workspaceId] === expanded) return previous;
      return {
        ...previous,
        [workspaceId]: expanded,
      };
    });
  };

  const ensureWorkspaceExpanded = (workspaceId: string) => {
    setExpandedWorkspaces((previous) => {
      if (previous[workspaceId] !== false) return previous;
      const next = { ...previous };
      delete next[workspaceId];
      return next;
    });
  };

  useEffect(() => {
    const pendingId = pendingExpandWorkspaceRef.current;
    if (!pendingId) return;
    if (displayedWorkspaceId === pendingId) {
      pendingExpandWorkspaceRef.current = null;
      ensureWorkspaceExpanded(pendingId);
      return;
    }
    if (!pendingSettingsNavigation && activeWorkspaceId !== pendingId) {
      pendingExpandWorkspaceRef.current = null;
    }
  }, [displayedWorkspaceId, activeWorkspaceId, pendingSettingsNavigation]);

  useEffect(() => {
    if (lastSavedExpansion.current === expandedWorkspaces) return;
    lastSavedExpansion.current = expandedWorkspaces;
    try {
      window.localStorage.setItem(EXPANDED_WORKSPACES_KEY, JSON.stringify(expandedWorkspaces));
    } catch {
      // The drawer can still honor the override for this session.
    }
  }, [expandedWorkspaces]);

  const unackedAlertCount = getGlobalUnackedAlertCount(
    alerts,
    selectedWorkspaceId,
    workspaceSummaries,
  );
  const activeReadyCount = tasks.filter((item) => !item.archived && item.status === 'ready').length;
  const enabledPatrolCount = (patrols ?? []).filter((p) => p.enabled).length;
  const hasPatrolInboxTask = (tasks ?? []).some(
    (item) => !item.archived && item.source === 'patrol' && item.status === 'inbox',
  );
  const showPatrolsNav =
    Boolean(activeWorkspace) &&
    ((patrols?.length ?? 0) > 0 ||
      (recentPatrolRuns?.length ?? 0) > 0 ||
      hasPatrolInboxTask ||
      patrolsOpen);

  const isOnline = Boolean(health?.ok);
  const isWsLive = wsStatus === 'connected';
  const showDaemonStatus = !isOnline || !isWsLive;
  const daemonTooltip = t('shell.daemonTooltip', {
    url: daemonUrl,
    httpStatus: isOnline ? t('shell.online') : t('shell.offline'),
    wsStatus:
      wsStatus === 'connected'
        ? t('settings.daemon.wsConnected')
        : wsStatus === 'connecting' || wsStatus === 'reconnecting'
          ? t('settings.daemon.wsReconnecting')
          : t('settings.daemon.wsDisconnected'),
  });

  const daemonStatusLabel = isOnline
    ? isWsLive
      ? t('shell.daemonLive')
      : t('shell.wsReconnecting')
    : t('shell.daemonOffline');

  const shortcutOverrides = useAppStore((s) => s.shortcutOverrides);
  const platform = detectRendererPlatform();
  const settingsShortcut = getEffectiveShortcutLabel('settings', platform, shortcutOverrides);
  const settingsTooltip = settingsShortcut ? `${t('nav.settings')} (${settingsShortcut})` : t('nav.settings');
  const brandTooltip = `${APP_NAME} v${APP_VERSION}`;

  // Track Windows RTL windowControlsOverlay left-side placement live when geometry changes
  const isWindowsDesktop = isWindowsElectronDesktop(
    typeof window !== 'undefined' ? window.twentyFourHours : undefined,
  );
  const [windowsLeftOverlay, setWindowsLeftOverlay] = useState<boolean>(() =>
    isWindowsDesktop ? hasWindowsLeftOverlay() : false,
  );
  useEffect(() => {
    if (!isWindowsDesktop) {
      setWindowsLeftOverlay(false);
      return;
    }
    const overlay = getWindowControlsOverlay();
    const syncOverlaySide = () => setWindowsLeftOverlay(hasWindowsLeftOverlay(overlay));
    syncOverlaySide();
    overlay?.addEventListener?.('geometrychange', syncOverlaySide);
    return () => {
      overlay?.removeEventListener?.('geometrychange', syncOverlaySide);
    };
  }, [isWindowsDesktop, windowFullScreen]);

  // Always show expanded labels when opened inside the mobile slide-over drawer
  const effectiveCollapsed = railCollapsed && !mobileOpen;
  const canResizeSidebar = !effectiveCollapsed && !mobileOpen;

  useEffect(() => {
    if (isWidthControlled || typeof window === 'undefined') return;
    const onResize = () => setUncontrolledViewportWidth(readSidebarViewportWidth());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [isWidthControlled]);

  useEffect(() => {
    if (!canResizeSidebar) {
      resizeDragCleanupRef.current?.();
    }
  }, [canResizeSidebar]);

  useEffect(() => {
    return () => {
      resizeDragCleanupRef.current?.();
    };
  }, []);

  const effectiveMaxSidebarWidth = isWidthControlled
    ? (controlledMaxSidebarWidth ?? getMaxSidebarWidth())
    : getMaxSidebarWidth(uncontrolledViewportWidth);
  const effectiveSidebarWidth = isWidthControlled
    ? controlledSidebarWidth
    : clampSidebarWidth(uncontrolledSidebarWidth, uncontrolledViewportWidth);

  const applySidebarWidth = (nextWidth: number, commit: boolean) => {
    if (onSidebarWidthChange) {
      onSidebarWidthChange(nextWidth, commit);
      return;
    }
    const currentViewport = readSidebarViewportWidth();
    const resolved = commit
      ? saveSidebarWidth(nextWidth, currentViewport)
      : clampSidebarWidth(nextWidth, currentViewport);
    setUncontrolledSidebarWidth(resolved);
  };

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!canResizeSidebar || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    resizeDragCleanupRef.current?.();

    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // ignore synthetic events without active pointerId
    }

    const startX = event.clientX;
    const startWidth = effectiveSidebarWidth;
    let latestWidth = startWidth;
    let didMove = false;
    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    setIsSidebarResizing(true);
    setSidebarResizing(true);

    const onPointerMove = (moveEvent: PointerEvent) => {
      if (!didMove && moveEvent.clientX === startX) return;
      didMove = true;
      latestWidth = clampSidebarWidth(
        startWidth + (moveEvent.clientX - startX),
        readSidebarViewportWidth(),
      );
      applySidebarWidth(latestWidth, false);
    };

    const cleanup = () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      resizeDragCleanupRef.current = null;
      setIsSidebarResizing(false);
      setSidebarResizing(false);
    };

    const finish = () => {
      cleanup();
      if (didMove) {
        applySidebarWidth(latestWidth, true);
      }
    };

    resizeDragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  };

  const handleResizeDoubleClick = () => {
    if (!canResizeSidebar) return;
    applySidebarWidth(DEFAULT_SIDEBAR_WIDTH, true);
  };

  const handleResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      !canResizeSidebar ||
      isImeComposingEvent(event.nativeEvent) ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    ) {
      return;
    }

    const step = event.shiftKey ? SIDEBAR_KEYBOARD_LARGE_STEP_PX : SIDEBAR_KEYBOARD_STEP_PX;
    let targetWidth: number | null = null;
    switch (event.key) {
      case 'ArrowLeft':
        targetWidth = effectiveSidebarWidth - step;
        break;
      case 'ArrowRight':
        targetWidth = effectiveSidebarWidth + step;
        break;
      case 'Home':
        targetWidth = MIN_SIDEBAR_WIDTH;
        break;
      case 'End':
        targetWidth = effectiveMaxSidebarWidth;
        break;
      case '0':
        targetWidth = DEFAULT_SIDEBAR_WIDTH;
        break;
      default:
        return;
    }

    event.preventDefault();
    event.stopPropagation();
    applySidebarWidth(targetWidth, true);
  };

  const titleBarLayout = resolveWindowTitleBarLayout({
    bridge: typeof window !== 'undefined' ? window.twentyFourHours : undefined,
    isFullScreen: windowFullScreen,
    railCollapsed,
    mobileOpen,
    windowsLeftOverlay,
  });
  const collapsedHeaderSpacer =
    titleBarLayout.sidebarCollapsedSpacer || titleBarLayout.sidebarWindowsCollapsedSpacer;
  const relocatedExpandedBrand = titleBarLayout.sidebarWindowsRtlExpandedSpacer;

  const closeDrawer = () => {
    onCloseMobile?.();
  };

  const navigateHome = () => {
    setActiveView('panes');
    closeDrawer();
  };

  // 手机抽屉里 Tab 到首尾时绕回：抽屉是模态的，焦点不离开它。
  // 抽屉里的菜单自己处理 Tab（关掉菜单、焦点回到触发键），已经处理过的按键不再处理。
  const handleDrawerTab = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Tab' || event.defaultPrevented || window.matchMedia?.('(min-width: 48rem)')?.matches) return;
    const focusables = collectDrawerFocusables(drawerRef.current);
    if (focusables.length === 0) return;
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    if (document.activeElement === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  };

  useEffect(() => {
    if (renamingWorkspaceId) {
      workspaceRenameInputRef.current?.focus();
      workspaceRenameInputRef.current?.select();
    }
  }, [renamingWorkspaceId]);

  useEffect(() => {
    if (effectiveCollapsed) {
      setRenamingWorkspaceId(null);
    }
  }, [effectiveCollapsed]);

  const startWorkspaceRename = (ws: WorkspaceConfig) => {
    setRenamingWorkspaceId(ws.id);
    setRenameWorkspaceDraft(ws.name);
  };

  const cancelWorkspaceRename = () => {
    setRenamingWorkspaceId(null);
    setRenameWorkspaceDraft('');
  };

  const commitWorkspaceRename = async (ws: WorkspaceConfig) => {
    const trimmed = renameWorkspaceDraft.trim();
    if (!trimmed || trimmed === ws.name) {
      cancelWorkspaceRename();
      return;
    }
    setSavingWorkspaceRename(true);
    try {
      await renameWorkspace(ws.id, trimmed);
      cancelWorkspaceRename();
    } finally {
      setSavingWorkspaceRename(false);
    }
  };

  const handleOpenWorkspacePolicy = async (workspaceId: string) => {
    closeDrawer();
    if (workspaceId === activeWorkspaceId && activeWorkspace?.id === workspaceId) {
      openSettingsTab('policy');
      return;
    }
    await navigateToWorkspace(workspaceId, () => {
      openSettingsTab('policy');
    });
  };

  const handleOpenWorkspaceTask = async (workspaceId: string, taskId: string) => {
    closeDrawer();
    if (workspaceId === activeWorkspaceId && activeWorkspace?.id === workspaceId) {
      requestSettingsNavigation(() => {
        setSelectedTaskId(taskId);
        setActiveView('board');
      });
      return;
    }
    await navigateToWorkspace(workspaceId, () => {
      setSelectedTaskId(taskId);
      setActiveView('board');
    });
  };

  const handleConfirmDeleteWorkspace = async () => {
    if (!pendingDeleteWorkspace) return;
    setDeletingWorkspace(true);
    try {
      if (renamingWorkspaceId === pendingDeleteWorkspace.id) {
        cancelWorkspaceRename();
      }
      await deleteWorkspace(pendingDeleteWorkspace.id);
      setPendingDeleteWorkspace(null);
    } finally {
      setDeletingWorkspace(false);
    }
  };

  const pendingDeleteRunningCount = pendingDeleteWorkspace
    ? pendingDeleteWorkspace.id === displayedWorkspaceId
      ? panes.filter((pane) => pane.status !== 'exited').length
      : (workspaceSummaries[pendingDeleteWorkspace.id]?.runningPaneCount ?? 0)
    : 0;
  const pendingDeleteDescription = pendingDeleteWorkspace
    ? `${
        pendingDeleteRunningCount > 0
          ? t('settings.workspaces.deleteDialogRunningWarning', {
              count: pendingDeleteRunningCount,
            })
          : ''
      }${t('settings.workspaces.deleteDialogDesc', { name: pendingDeleteWorkspace.name })}`
    : '';
  const moveUpShortcutLabel = platform === 'darwin' ? '⌥↑' : 'Alt+↑';
  const moveDownShortcutLabel = platform === 'darwin' ? '⌥↓' : 'Alt+↓';

  return (
    <>
      {mobileOpen && (
        <div
          data-testid="mobile-nav-backdrop"
          className="fixed inset-0 z-[var(--z-drawer-bottom)] bg-[var(--scrim)] backdrop-blur-[1px] md:hidden"
          onClick={closeDrawer}
        />
      )}

      <aside
        ref={drawerRef}
        role={mobileOpen ? 'dialog' : undefined}
        aria-modal={mobileOpen || undefined}
        aria-label={mobileOpen ? t('shell.primaryNav') : undefined}
        data-testid="sidebar-rail"
        onKeyDown={mobileOpen ? handleDrawerTab : undefined}
        className={`${
          mobileOpen
            ? 'fixed inset-y-0 left-0 z-[var(--z-drawer-bottom)] flex w-64 max-w-[85vw] shadow-[var(--shadow-pop)]'
            : 'hidden'
        } shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-rail)] md:relative md:z-auto md:flex md:w-[var(--rail-width)] md:shadow-none ${
          isSidebarResizing ? 'select-none' : ''
        }`}
      >
        <div
          data-testid="sidebar-header"
          data-mac-traffic-light-inset={
            titleBarLayout.sidebarExpandedInset
              ? 'expanded'
              : titleBarLayout.sidebarCollapsedSpacer
                ? 'collapsed-spacer'
                : 'none'
          }
          data-win-titlebar-overlay-inset={
            titleBarLayout.sidebarWindowsCollapsedSpacer
              ? 'collapsed-spacer'
              : titleBarLayout.sidebarWindowsRtlExpandedSpacer
                ? 'expanded-rtl'
                : titleBarLayout.sidebarWindowsExpandedInset
                  ? 'left'
                  : 'none'
          }
          className={`flex shrink-0 items-center border-b border-[var(--border-subtle)] max-md:min-h-[44px] md:h-10 ${
            !mobileOpen ? 'shell-titlebar-header ' : ''
          }${
            titleBarLayout.hasTrafficLightInset && !mobileOpen ? 'mac-titlebar-header ' : ''
          }${
            titleBarLayout.enableWindowDrag
              ? 'mac-titlebar-drag '
              : titleBarLayout.enableSidebarWindowDrag
                ? 'win-titlebar-drag '
                : ''
          }${
            titleBarLayout.hasWindowsOverlayInset ? 'win-titlebar-header ' : ''
          }${
            titleBarLayout.sidebarWindowsExpandedInset ? 'win-sidebar-overlay-inset ' : ''
          }${
            titleBarLayout.sidebarExpandedInset
              ? 'justify-between gap-1.5 pl-[78px] pr-2.5'
              : relocatedExpandedBrand
                ? 'justify-end pr-2.5'
                : collapsedHeaderSpacer
                  ? 'relative z-[1] justify-center px-1 md:-mr-px md:bg-[var(--bg-rail)]'
                  : effectiveCollapsed
                    ? 'justify-center px-1'
                    : 'justify-between gap-1.5 pl-4 pr-2.5'
          }`}
        >
          {!collapsedHeaderSpacer && !relocatedExpandedBrand && (
            <Tooltip content={brandTooltip}>
              <button
                type="button"
                data-testid="sidebar-brand-button"
                onClick={navigateHome}
                aria-label={effectiveCollapsed ? APP_NAME : undefined}
                className="mac-titlebar-no-drag flex min-w-0 items-center gap-2 overflow-hidden rounded-md text-left"
              >
                <BrandIcon size={18} />
                {!effectiveCollapsed && (
                  <span className="truncate text-14 font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
                    {APP_NAME}
                  </span>
                )}
              </button>
            </Tooltip>
          )}

          {/* Desktop collapse toggle */}
          {!effectiveCollapsed && (
            <Tooltip content={t('shell.collapseSidebar')}>
              <Button
                variant="secondary"
                size="sm"
                iconOnly
                data-testid="sidebar-collapse-button"
                onClick={toggleRailCollapsed}
                className="mac-titlebar-no-drag hidden md:inline-flex"
                aria-label={t('shell.collapseSidebar')}
              >
                <PanelLeft aria-hidden="true" />
              </Button>
            </Tooltip>
          )}

          {/* Mobile drawer close button */}
          {mobileOpen && (
            <Button
              ref={drawerCloseRef}
              variant="secondary"
              size="md"
              iconOnly
              data-testid="mobile-nav-close"
              onClick={closeDrawer}
              aria-label={t('shell.closeNavMenu')}
              className="mac-titlebar-no-drag sidebar-drawer-close md:hidden"
            >
              <X aria-hidden="true" />
            </Button>
          )}
        </div>

        <section
          aria-label={t('shell.workspaces')}
          data-testid="sidebar-workspaces"
          className={`sidebar-workspace-tree flex min-h-0 flex-1 flex-col ${
            effectiveCollapsed ? 'p-1.5' : 'px-2 py-2'
          }`}
        >
          {relocatedExpandedBrand && (
            <div className="mb-2.5 px-2">
              <Tooltip content={brandTooltip}>
                <button
                  type="button"
                  data-testid="sidebar-brand-button"
                  onClick={navigateHome}
                  className="-mx-1.5 inline-flex min-w-0 max-w-[calc(100%+0.75rem)] items-center gap-2 overflow-hidden rounded-md px-1.5 py-1 text-left transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <BrandIcon size={18} />
                  <span className="truncate text-14 font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
                    {APP_NAME}
                  </span>
                </button>
              </Tooltip>
            </div>
          )}
          {collapsedHeaderSpacer && (
            <Tooltip content={brandTooltip}>
              <button
                type="button"
                data-testid="sidebar-brand-button"
                onClick={navigateHome}
                aria-label={APP_NAME}
                className="mb-1.5 flex w-full shrink-0 items-center justify-center rounded-md py-1 transition-colors hover:bg-[var(--bg-elevated)]"
              >
                <BrandIcon size={20} />
              </button>
            </Tooltip>
          )}
          {!effectiveCollapsed && (
            <div className="mb-1 flex shrink-0 items-center justify-between pl-2 pr-0.5">
              <SectionLabel as="span" className="text-[var(--text-faint)]">
                {t('shell.workspaces')}
              </SectionLabel>
              {effectiveWorkspaces.length > 0 && (
                <div className="flex items-center gap-1">
                  <Tooltip content={t('shell.newWorkspaceShort')}>
                    <Button
                      variant="secondary"
                      size="sm"
                      iconOnly
                      data-testid="new-workspace-button"
                      onClick={() => {
                        closeDrawer();
                        setNewWorkspaceModalOpen(true);
                      }}
                      aria-label={t('shell.newWorkspaceShort')}
                    >
                      <Plus aria-hidden="true" />
                    </Button>
                  </Tooltip>
                  <Tooltip content={t('shell.manageWorkspacesShort')}>
                    <Button
                      variant="secondary"
                      size="sm"
                      iconOnly
                      data-testid="manage-workspaces-button"
                      onClick={() => {
                        closeDrawer();
                        openSettingsTab('workspaces');
                      }}
                      aria-label={t('shell.manageWorkspacesShort')}
                    >
                      <SlidersHorizontal aria-hidden="true" />
                    </Button>
                  </Tooltip>
                </div>
              )}
            </div>
          )}

          <div
            onDragLeave={(e) => {
              const related = e.relatedTarget as Node | null;
              if (related && e.currentTarget.contains(related)) return;
              setWorkspaceDropTarget(null);
            }}
            className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain"
          >
            {workspaceGroups.map(({ workspace: ws, agents }, idx) => {
              const isSelected = ws.id === displayedWorkspaceId;
              const isExpanded = isWorkspaceExpanded(ws.id, selectedWorkspaceId, expandedWorkspaces);
              const isRenaming = !effectiveCollapsed && renamingWorkspaceId === ws.id;
              const canDragWorkspace = workspaceGroups.length > 1 && !isRenaming;
              const isDraggingRow = draggingWorkspaceId === ws.id;
              const dropEdge =
                workspaceDropTarget?.workspaceId === ws.id ? workspaceDropTarget.edge : null;
              const summary = workspaceSummaries[ws.id];
              const readyCount = isSelected ? activeReadyCount : (summary?.readyTaskCount ?? 0);
              const runningPanes = !isSelected && summary && !summary.panes
                ? summary.runningPaneCount
                : agents.filter((agent) => agent.status !== 'exited').length;
              const aggregateStatus = getWorkspaceAggregateStatus(agents);
              const aggregate = aggregateStatus && {
                status: aggregateStatus,
                label: t('shell.workspaceAgentStatus', { status: getPaneStatusLabel(aggregateStatus, locale) }),
              };
              const runningLabel = t('shell.workspaceRunningRatio', { running: runningPanes, total: agents.length });
              const readyLabel = t('shell.readyToMergeCount', { count: readyCount });
              const shortcutHint = idx < 9 ? ` (Alt+${idx + 1})` : '';
              const workspaceLabel = `${ws.name}${shortcutHint} · ${runningLabel} · ${readyLabel}${
                aggregate ? ` · ${aggregate.label}` : ''
              }`;
              const tooltip = `${workspaceLabel}\n${ws.defaultBranch}${
                ws.worktreeEnabled ? ` · ${t('topbar.worktreeTag')}` : ''
              } · ${ws.repoPath}`;
              const agentsId = `workspace-agents-${ws.id}`;
              const workspaceParams = { workspace: ws.name };
              const toggleLabel = t(
                isExpanded ? 'shell.collapseWorkspaceAgents' : 'shell.expandWorkspaceAgents',
                workspaceParams,
              );
              const hasFocusedChildInView =
                isSelected &&
                isExpanded &&
                activeView === 'panes' &&
                agents.some((agent) => agent.paneId === focusedPaneId);
              const expandedRowSurfaceClass = isSelected
                ? hasFocusedChildInView
                  ? 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]/55'
                  : 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/55 hover:text-[var(--text-primary)]';
              const handleSelectWorkspace = () => {
                if (draggingWorkspaceIdRef.current || suppressClickAfterDragRef.current) {
                  return;
                }
                if (isSelected && ws.id === useAppStore.getState().activeWorkspaceId) {
                  if (activeView !== 'panes') {
                    closeDrawer();
                    requestSettingsNavigation(() => {
                      setActiveView('panes');
                      if (!effectiveCollapsed) {
                        ensureWorkspaceExpanded(ws.id);
                      }
                    });
                  } else if (!effectiveCollapsed) {
                    toggleWorkspaceExpanded(ws.id);
                  } else {
                    closeDrawer();
                  }
                  return;
                }
                closeDrawer();
                if (!effectiveCollapsed) {
                  pendingExpandWorkspaceRef.current = ws.id;
                }
                void navigateToWorkspace(ws.id, () => setActiveView('panes'));
              };

              return (
                <div
                  key={ws.id}
                  data-testid={`workspace-group-${ws.id}`}
                  className="relative"
                  onDragOver={(e: ReactDragEvent<HTMLDivElement>) => {
                    const activeDragId = draggingWorkspaceIdRef.current;
                    const hasCustomMime = hasWorkspaceDragMime(e.dataTransfer);
                    if (!activeDragId && !hasCustomMime) return;
                    e.preventDefault();
                    if (e.dataTransfer) {
                      e.dataTransfer.dropEffect = 'move';
                    }
                    if (activeDragId === ws.id) {
                      setWorkspaceDropTarget((prev) => (prev ? null : prev));
                      return;
                    }
                    const nextEdge = resolveWorkspaceDropEdge(e.clientY, e.currentTarget);
                    setWorkspaceDropTarget((prev) =>
                      prev?.workspaceId === ws.id && prev.edge === nextEdge
                        ? prev
                        : { workspaceId: ws.id, edge: nextEdge },
                    );
                  }}
                  onDragLeave={(e: ReactDragEvent<HTMLDivElement>) => {
                    const related = e.relatedTarget as Node | null;
                    if (related && e.currentTarget.contains(related)) return;
                    setWorkspaceDropTarget((prev) =>
                      prev?.workspaceId === ws.id ? null : prev,
                    );
                  }}
                  onDrop={(e: ReactDragEvent<HTMLDivElement>) => {
                    const activeDragId = draggingWorkspaceIdRef.current;
                    const hasCustomMime = hasWorkspaceDragMime(e.dataTransfer);
                    if (!activeDragId && !hasCustomMime) return;
                    e.preventDefault();
                    let mimeId = '';
                    try {
                      mimeId = e.dataTransfer?.getData(WORKSPACE_DRAG_MIME) ?? '';
                    } catch {
                      mimeId = '';
                    }
                    const fromId = mimeId || activeDragId;
                    const edge = resolveWorkspaceDropEdge(e.clientY, e.currentTarget);
                    clearWorkspaceDragState(true);
                    if (fromId && fromId !== ws.id) {
                      reorderWorkspaces(fromId, ws.id, edge);
                    }
                  }}
                >
                  {dropEdge && (
                    <span
                      aria-hidden="true"
                      data-testid={`workspace-drop-indicator-${ws.id}`}
                      data-drop-edge={dropEdge}
                      className={`pointer-events-none absolute ${
                        effectiveCollapsed ? 'inset-x-1' : 'inset-x-1.5'
                      } z-10 h-0.5 rounded-full bg-[var(--accent-fg)] forced-colors:bg-[Highlight] ${
                        dropEdge === 'before' ? 'top-0' : 'bottom-0'
                      }`}
                    />
                  )}
                  <div
                    data-testid={`workspace-row-${ws.id}`}
                    draggable={canDragWorkspace}
                    data-dragging={isDraggingRow ? 'true' : undefined}
                    onDragStart={(e: ReactDragEvent<HTMLDivElement>) => {
                      if (!canDragWorkspace) {
                        e.preventDefault();
                        return;
                      }
                      clearSuppressClickTimer();
                      draggingWorkspaceIdRef.current = ws.id;
                      suppressClickAfterDragRef.current = true;
                      setDraggingWorkspaceId(ws.id);
                      setWorkspaceDropTarget(null);
                      if (e.dataTransfer) {
                        e.dataTransfer.effectAllowed = 'move';
                        try {
                          e.dataTransfer.setData(WORKSPACE_DRAG_MIME, ws.id);
                        } catch {
                          // ignore restricted dataTransfer in synthetic environments
                        }
                      }
                    }}
                    onDragEnd={() => {
                      clearWorkspaceDragState(true);
                    }}
                    className={`${
                      !effectiveCollapsed && !isRenaming
                        ? `sidebar-workspace-row group/ws mac-titlebar-no-drag win-titlebar-no-drag relative flex min-h-[44px] items-center rounded-md px-2 transition-[background-color,color,opacity] duration-150 md:min-h-[30px] pointer-coarse:pr-1 md:pointer-coarse:min-h-[44px] ${expandedRowSurfaceClass}`
                        : 'mac-titlebar-no-drag win-titlebar-no-drag relative flex items-stretch gap-0.5 transition-opacity duration-150'
                    }${isDraggingRow ? ' opacity-50' : ''}`}
                  >
                    {isRenaming ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void commitWorkspaceRename(ws);
                        }}
                        className="flex min-w-0 flex-1 items-center gap-1 rounded-md bg-[var(--bg-elevated)] px-1.5 py-1"
                      >
                        <Input
                          ref={workspaceRenameInputRef}
                          type="text"
                          data-testid={`sidebar-workspace-rename-input-${ws.id}`}
                          aria-label={t('settings.workspaces.renameInputAria', { name: ws.name })}
                          value={renameWorkspaceDraft}
                          disabled={savingWorkspaceRename}
                          onChange={(e) => setRenameWorkspaceDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.preventDefault();
                              cancelWorkspaceRename();
                            }
                          }}
                          className="flex-1"
                        />
                        <Tooltip content={t('settings.workspaces.saveRename')}>
                          <Button
                            type="submit"
                            size="sm"
                            iconOnly
                            data-testid={`sidebar-workspace-rename-save-${ws.id}`}
                            disabled={savingWorkspaceRename || !renameWorkspaceDraft.trim()}
                            aria-label={t('settings.workspaces.saveRename')}
                          >
                            <Check aria-hidden="true" />
                          </Button>
                        </Tooltip>
                        <Tooltip content={t('settings.workspaces.cancelRename')}>
                          <Button
                            size="sm"
                            iconOnly
                            data-testid={`sidebar-workspace-rename-cancel-${ws.id}`}
                            disabled={savingWorkspaceRename}
                            onClick={cancelWorkspaceRename}
                            aria-label={t('settings.workspaces.cancelRename')}
                          >
                            <X aria-hidden="true" />
                          </Button>
                        </Tooltip>
                      </form>
                    ) : effectiveCollapsed ? (
                      <Tooltip content={<span className="whitespace-pre-line">{tooltip}</span>}>
                      <button
                        type="button"
                        data-testid={`workspace-option-${ws.id}`}
                        aria-current={isSelected || undefined}
                        aria-label={workspaceLabel}
                        onClick={handleSelectWorkspace}
                        onKeyDown={(e) => handleWorkspaceOptionKeyDown(e, ws.id, idx, false)}
                        className={`relative flex h-11 w-full cursor-pointer items-center justify-center rounded-md text-left transition-colors md:h-8 md:pointer-coarse:h-11 ${
                          isSelected
                            ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/55 hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <span
                          data-workspace-monogram=""
                          className={`relative ${WORKSPACE_MONOGRAM_BASE_CLASS} ${getWorkspaceAvatarTone(ws.id)}`}
                        >
                          {getWorkspaceInitial(ws.name)}
                          {(aggregate || readyCount > 0) && (
                            <WorkspaceStatusIndicator
                              status={aggregate?.status ?? 'ready'}
                              label={aggregate?.label ?? readyLabel}
                              avatar
                            />
                          )}
                        </span>
                      </button>
                      </Tooltip>
                    ) : (
                      <>
                        <button
                          type="button"
                          data-testid={`workspace-option-${ws.id}`}
                          aria-current={isSelected || undefined}
                          aria-expanded={isExpanded}
                          aria-controls={agentsId}
                          aria-label={workspaceLabel}
                          title={`${tooltip}\n${toggleLabel}`}
                          onClick={handleSelectWorkspace}
                          onKeyDown={(e) => handleWorkspaceOptionKeyDown(e, ws.id, idx, true)}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-1 text-left after:absolute after:inset-0 after:rounded-md after:content-[''] pointer-coarse:gap-1.5"
                        >
                          <span
                            aria-hidden="true"
                            data-workspace-monogram=""
                            className={`${WORKSPACE_MONOGRAM_BASE_CLASS} ${getWorkspaceAvatarTone(ws.id)}`}
                          >
                            {getWorkspaceInitial(ws.name)}
                          </span>
                          <span
                            className={`min-w-0 flex-1 truncate text-13 ${
                              isSelected ? 'font-semibold text-[var(--text-primary)]' : 'font-medium'
                            }`}
                          >
                            {ws.name}
                          </span>
                        </button>

                        <span
                          data-workspace-meta=""
                          // 悬停、键盘聚焦或菜单打开时让位给「更多」键
                          className="pointer-events-none ml-1.5 flex min-w-5 shrink-0 items-center justify-end gap-1.5 transition-opacity duration-150 ease-[var(--ease)] pointer-coarse:ml-0.5 pointer-coarse:min-w-0 pointer-coarse:gap-1 pointer-fine:group-hover/ws:opacity-0 pointer-fine:group-has-[.workspace-menu-trigger:focus-visible]/ws:opacity-0 pointer-fine:group-has-[.workspace-menu-trigger[aria-expanded=true]]/ws:opacity-0"
                        >
                          {aggregate && <WorkspaceStatusIndicator {...aggregate} />}
                          {agents.length > 0 && (
                            <span
                              title={runningLabel}
                              className={`text-12 tabular-nums ${
                                runningPanes > 0
                                  ? 'text-[var(--text-secondary)]'
                                  : 'text-[var(--text-muted)]'
                              }`}
                            >
                              {runningPanes}/{agents.length}
                            </span>
                          )}
                          {readyCount > 0 && (
                            <CountBadge
                              tone="ok"
                              count={readyCount}
                              data-testid={`workspace-ready-${ws.id}`}
                              title={readyLabel}
                            />
                          )}
                          <span
                            aria-hidden="true"
                            data-workspace-chevron=""
                            className="inline-flex size-4 shrink-0 items-center justify-center"
                          >
                            <ChevronRight
                              aria-hidden="true"
                              strokeWidth={1.75}
                              className={`size-3 transition-[rotate,transform,color] duration-[180ms] ease-[var(--ease)] ${
                                isExpanded
                                  ? 'rotate-90 text-[var(--text-muted)]'
                                  : 'rotate-0 text-[var(--text-faint)]'
                              }`}
                            />
                          </span>
                        </span>

                        <Menu
                          testId={`sidebar-workspace-menu-${ws.id}`}
                          aria-label={t('shell.workspaceActionsAria', workspaceParams)}
                          trigger={(props) => (
                            <Tooltip content={t('shell.workspaceActionsTitle')}>
                              <button
                                {...props}
                                type="button"
                                data-testid={`sidebar-workspace-menu-trigger-${ws.id}`}
                                aria-label={t('shell.workspaceActionsAria', workspaceParams)}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  props.onClick(e);
                                }}
                                onKeyDown={(e) => {
                                  // ↑↓ 由菜单接管，不再交给行上的工作区键盘操作
                                  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') e.stopPropagation();
                                  props.onKeyDown(e);
                                }}
                                className={`workspace-menu-trigger absolute right-1 top-1/2 z-[1] flex size-6 -translate-y-1/2 shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-[var(--text-muted)] transition-[opacity,background-color,color] duration-150 ease-[var(--ease)] hover:bg-[var(--bg-hover)]/65 hover:text-[var(--text-primary)] pointer-coarse:static pointer-coarse:-mr-1 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] pointer-coarse:translate-y-0 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 ${
                                  props['aria-expanded']
                                    ? 'pointer-events-auto bg-[var(--bg-hover)]/75 text-[var(--text-primary)] opacity-100'
                                    : 'pointer-events-none opacity-0 group-hover/ws:pointer-events-auto group-hover/ws:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100'
                                }`}
                              >
                                <MoreHorizontal aria-hidden="true" className="size-3.5" strokeWidth={1.6} />
                              </button>
                            </Tooltip>
                          )}
                        >
                          <MenuItem icon={<Pencil />} onSelect={() => startWorkspaceRename(ws)}>
                            {t('settings.workspaces.renameTitle')}
                          </MenuItem>
                          <MenuItem icon={<ShieldCheck />} onSelect={() => void handleOpenWorkspacePolicy(ws.id)}>
                            {t('shell.workspaceOpenPolicy')}
                          </MenuItem>
                          {effectiveWorkspaces.length > 1 && (
                            <>
                              <MenuSeparator />
                              <MenuItem
                                icon={<ArrowUp />}
                                disabled={idx === 0}
                                onSelect={() => moveWorkspaceAndKeepFocus(ws.id, 'up')}
                              >
                                {t('shell.workspaceMoveUp')}
                                {/* MenuItem 没有快捷键位，提示跟在文字后面 */}
                                <span aria-hidden="true" className="ml-2 font-mono-code text-11 text-[var(--text-faint)]">
                                  {moveUpShortcutLabel}
                                </span>
                              </MenuItem>
                              <MenuItem
                                icon={<ArrowDown />}
                                disabled={idx === workspaceGroups.length - 1}
                                onSelect={() => moveWorkspaceAndKeepFocus(ws.id, 'down')}
                              >
                                {t('shell.workspaceMoveDown')}
                                <span aria-hidden="true" className="ml-2 font-mono-code text-11 text-[var(--text-faint)]">
                                  {moveDownShortcutLabel}
                                </span>
                              </MenuItem>
                            </>
                          )}
                          <MenuSeparator />
                          <MenuItem
                            icon={<Trash2 />}
                            tone="danger"
                            onSelect={() => {
                              closeDrawer();
                              setPendingDeleteWorkspace(ws);
                            }}
                          >
                            {t('settings.workspaces.removeTitle')}
                          </MenuItem>
                        </Menu>
                      </>
                    )}
                  </div>

                  {!effectiveCollapsed && (() => {
                    const workspaceTaskById: ReadonlyMap<string, WorkspaceTaskSummary> | undefined =
                      isSelected
                        ? taskById
                        : summary?.tasks
                          ? new Map(summary.tasks.map((task) => [task.id, task]))
                          : undefined;
                    const primaryTask = resolveWorkspacePrimaryTask({
                      agents,
                      taskById: workspaceTaskById,
                      focusedPaneId: isSelected ? focusedPaneId : null,
                    });
                    const primaryTaskTitle = primaryTask
                      ? primaryTask.title || t('shell.activeTaskFallback')
                      : '';
                    const primaryTaskTooltip = primaryTask
                      ? t('shell.openActiveTaskTitle', {
                          seq: primaryTask.seqLabel,
                          title: primaryTaskTitle,
                        })
                      : '';

                    return (
                    <div
                      id={agentsId}
                      role="group"
                      aria-label={t('shell.workspaceAgents', workspaceParams)}
                      aria-hidden={!isExpanded || undefined}
                      inert={!isExpanded}
                      data-expanded={isExpanded ? 'true' : 'false'}
                      className={`grid transition-[grid-template-rows] duration-[180ms] ease-[var(--ease)] ${
                        isExpanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
                      }`}
                    >
                      <div className="min-h-0 overflow-hidden">
                        <div
                          data-workspace-spine=""
                          className={`ml-[calc(0.5rem+8.5px)] mt-1 mb-2 space-y-0.5 border-l pl-2.5 transition-[opacity,translate,transform,border-color] duration-[180ms] ease-[var(--ease)] ${
                            isSelected ? 'border-[var(--border-default)]' : 'border-[var(--border-subtle)]'
                          } ${
                            isExpanded
                              ? 'translate-y-0 opacity-100'
                              : '-translate-y-1 opacity-0'
                          }`}
                        >
                          {primaryTask && (
                            <div className="mb-1 border-b border-[var(--border-subtle)]/70 pb-1">
                              <button
                                type="button"
                                data-testid={`workspace-active-task-${ws.id}`}
                                onClick={() => {
                                  void handleOpenWorkspaceTask(ws.id, primaryTask.id);
                                }}
                                title={primaryTaskTooltip}
                                aria-label={primaryTaskTooltip}
                                className="group/task focus-ring-inset flex min-h-[44px] w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-left transition-colors hover:bg-[var(--bg-elevated)]/60 md:min-h-[26px] md:pointer-coarse:min-h-[44px]"
                              >
                                <span
                                  data-testid={`workspace-active-task-seq-${ws.id}`}
                                  className="shrink-0 text-12 font-medium tabular-nums text-[var(--text-faint)] transition-colors group-hover/task:text-[var(--text-secondary)]"
                                >
                                  {primaryTask.seqLabel}
                                </span>
                                <span
                                  data-testid={`workspace-active-task-title-${ws.id}`}
                                  className="min-w-0 flex-1 truncate text-13 text-[var(--text-secondary)] transition-colors group-hover/task:text-[var(--text-primary)]"
                                >
                                  {primaryTaskTitle}
                                </span>
                              </button>
                            </div>
                          )}

                          {agents.length > 0 ? agents.map((agent) => {
                        const statusMeta = PANE_STATUS_META[agent.status];
                        const statusLabel = getPaneStatusLabel(agent.status, locale);
                        const isActivePane = isActiveTaskPaneStatus(agent.status);
                        const duration = isActivePane
                          ? formatCompactDuration(agent.statusSince, nowMs)
                          : null;
                        const boundTask = agent.activeTaskId
                          ? workspaceTaskById?.get(agent.activeTaskId)
                          : undefined;
                        const tooltipTaskSeqLabel = agent.activeTaskId
                          ? formatTaskSeqLabel(boundTask, agent.activeTaskId)
                          : null;
                        const inlineTaskSeqLabel =
                          isActivePane &&
                          agent.activeTaskId &&
                          agent.activeTaskId !== primaryTask?.id
                            ? tooltipTaskSeqLabel
                            : null;
                        const trimmedStatusDetail = agent.statusDetail?.trim() ?? '';
                        const exclusiveStatusDetail =
                          isActivePane &&
                          trimmedStatusDetail.length > 0 &&
                          trimmedStatusDetail !== (primaryTask?.title ?? '')
                            ? trimmedStatusDetail
                            : '';
                        const isFocused = activeView === 'panes' && isSelected && focusedPaneId === agent.paneId;
                        const statusSummary = duration ? `${statusLabel} · ${duration}` : statusLabel;
                        const label = t('shell.jumpToAgentTitle', {
                          name: agent.name,
                          workspace: ws.name,
                          status: statusSummary,
                        });
                        const tooltipLines = [label];
                        if (tooltipTaskSeqLabel) {
                          tooltipLines.push(
                            boundTask?.title ? `${tooltipTaskSeqLabel} ${boundTask.title}` : tooltipTaskSeqLabel,
                          );
                        }
                        if (trimmedStatusDetail) {
                          tooltipLines.push(trimmedStatusDetail);
                        }
                        const tooltip = tooltipLines.join('\n');
                        const statusTone = AGENT_STATUS_TONE[agent.status];
                        const statusClass = statusTone
                          ? AGENT_STATUS_TEXT[statusTone]
                          : agent.status === 'idle'
                            ? 'text-[var(--text-faint)]'
                            : agent.status === 'exited'
                              ? 'text-[var(--text-faint)] opacity-75'
                              : statusMeta.textClass;

                        return (
                          <button
                            key={agent.paneId}
                            type="button"
                            data-testid={`live-agent-${agent.paneId}`}
                            aria-current={isFocused || undefined}
                            aria-label={label}
                            title={tooltip}
                            onClick={() => {
                              closeDrawer();
                              void jumpToWorkspacePane(ws.id, agent.paneId);
                            }}
                            className={`flex min-h-11 w-full cursor-pointer flex-col justify-center gap-0.5 rounded-md px-2 py-1 text-left transition-colors md:min-h-[28px] md:pointer-coarse:min-h-11 ${
                              isFocused
                                ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                                : 'hover:bg-[var(--bg-elevated)]/55'
                            }`}
                          >
                            <span className="flex w-full min-w-0 items-center justify-between gap-1.5">
                              <span className="flex min-w-0 items-center gap-1.5">
                                <span aria-hidden="true" className={`size-[0.4375rem] shrink-0 rounded-full ${statusMeta.dotClass}`} />
                                <span className={`truncate text-13 ${
                                  agent.status === 'exited'
                                    ? isFocused
                                      ? 'font-medium text-[var(--text-primary)]'
                                      : 'text-[var(--text-secondary)]'
                                    : 'font-medium text-[var(--text-primary)]'
                                }`}>
                                  {agent.name}
                                </span>
                                {inlineTaskSeqLabel && (
                                  <span
                                    data-testid={`live-agent-task-${agent.paneId}`}
                                    className="shrink-0 text-12 font-medium tabular-nums text-[var(--text-muted)]"
                                  >
                                    {inlineTaskSeqLabel}
                                  </span>
                                )}
                              </span>
                              <span className="flex shrink-0 items-center gap-1 text-12 tabular-nums">
                                <span
                                  data-testid={`live-agent-status-${agent.paneId}`}
                                  data-tone={statusTone ?? 'neutral'}
                                  className={statusClass}
                                >
                                  {statusLabel}
                                </span>
                                {duration && (
                                  <span
                                    data-testid={`live-agent-duration-${agent.paneId}`}
                                    className="text-[var(--text-faint)]"
                                  >
                                    {duration}
                                  </span>
                                )}
                              </span>
                            </span>
                            {exclusiveStatusDetail && (
                              <span
                                data-testid={`live-agent-detail-${agent.paneId}`}
                                className="w-full truncate pl-[0.8125rem] text-12 text-[var(--text-muted)]"
                              >
                                {exclusiveStatusDetail}
                              </span>
                            )}
                          </button>
                        );
                        }) : (
                          <p className="px-2 py-1.5 text-12 text-[var(--text-muted)]">
                            {t('shell.noLiveAgents')}
                          </p>
                        )}
                        </div>
                      </div>
                    </div>
                    );
                  })()}
                </div>
              );
            })}

            {effectiveCollapsed && effectiveWorkspaces.length > 0 && (
              <Tooltip content={t('shell.newWorkspaceShort')}>
                <button
                  type="button"
                  data-testid="new-workspace-button"
                  onClick={() => {
                    closeDrawer();
                    setNewWorkspaceModalOpen(true);
                  }}
                  aria-label={t('shell.newWorkspaceShort')}
                  className="mt-0.5 flex h-11 w-full cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--text-primary)] md:h-8 md:pointer-coarse:h-11"
                >
                  <Plus aria-hidden="true" className="size-[15px]" strokeWidth={1.6} />
                </button>
              </Tooltip>
            )}
          </div>
        </section>

        <div
          data-testid="sidebar-footer"
          className={`sidebar-footer-dock shrink-0 border-t border-[var(--border-subtle)] ${
            effectiveCollapsed ? 'p-1.5' : 'px-2 py-1.5'
          }`}
        >
          <div className="space-y-0.5">
            {/* Desktop expand toggle when rail is collapsed */}
            {effectiveCollapsed && (
              <Tooltip content={t('shell.expandSidebar')}>
                <button
                  type="button"
                  onClick={toggleRailCollapsed}
                  className="focus-ring-inset hidden h-[44px] w-full cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-elevated)]/65 hover:text-[var(--text-primary)] md:flex md:h-[30px] md:pointer-coarse:h-[44px]"
                  aria-label={t('shell.expandSidebar')}
                >
                  <PanelLeftOpen aria-hidden="true" className="size-[15px]" strokeWidth={1.6} />
                </button>
              </Tooltip>
            )}

            {/* 24h Patrols (shown on demand for the active workspace) */}
            {showPatrolsNav && (
            <Tooltip content={t('nav.patrols')}>
            <button
              type="button"
              data-testid="nav-patrols"
              aria-current={patrolsOpen ? 'page' : undefined}
              aria-label={effectiveCollapsed ? t('nav.patrols') : undefined}
              onClick={() => {
                openPatrols();
                closeDrawer();
              }}
              className={`${
                effectiveCollapsed ? SIDEBAR_FOOTER_COLLAPSED_CLASS : SIDEBAR_FOOTER_EXPANDED_CLASS
              } ${
                patrolsOpen
                  ? SIDEBAR_FOOTER_ACTIVE_SURFACE
                  : SIDEBAR_FOOTER_INACTIVE_SURFACE
              }`}
            >
              <div className="flex min-w-0 items-center gap-2">
                <Radar
                  className={`size-[15px] shrink-0 ${
                    patrolsOpen
                      ? 'text-[var(--text-primary)]'
                      : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
                  }`}
                  strokeWidth={1.6}
                />
                {!effectiveCollapsed && <span className="truncate">{t('nav.patrols')}</span>}
              </div>
              {!effectiveCollapsed && enabledPatrolCount > 0 && (
                <span
                  data-testid="patrols-count"
                  title={t('shell.activePatrolsCount', { count: enabledPatrolCount })}
                  className="shrink-0 text-12 font-medium tabular-nums text-[var(--text-muted)]"
                >
                  {enabledPatrolCount}
                </span>
              )}
            </button>
            </Tooltip>
            )}

            {/* Alerts trigger */}
            <Tooltip content={t('shell.alertsAndEscalations')}>
            <button
              type="button"
              data-testid="alerts-button"
              aria-label={effectiveCollapsed ? t('shell.alerts') : undefined}
              aria-haspopup="dialog"
              aria-expanded={alertsPopoverOpen}
              aria-controls={alertsPopoverOpen ? 'alerts-popover-dialog' : undefined}
              onClick={() => {
                setAlertsPopoverOpen(!alertsPopoverOpen);
                closeDrawer();
              }}
              className={`${
                effectiveCollapsed ? SIDEBAR_FOOTER_COLLAPSED_CLASS : SIDEBAR_FOOTER_EXPANDED_CLASS
              } ${
                alertsPopoverOpen
                  ? SIDEBAR_FOOTER_ACTIVE_SURFACE
                  : unackedAlertCount > 0
                    ? 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]/65'
                    : SIDEBAR_FOOTER_INACTIVE_SURFACE
              }`}
            >
              <div className="flex min-w-0 items-center gap-2">
                {/* 有未读时铃铛取 warn 色；浮层打开是选中态，按 D7 用主文字色，和设置、巡检一致 */}
                <Bell
                  aria-hidden="true"
                  className={`size-[15px] shrink-0 ${
                    unackedAlertCount > 0
                      ? 'text-[var(--warn-fg)]'
                      : alertsPopoverOpen
                        ? 'text-[var(--text-primary)]'
                        : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
                  }`}
                  strokeWidth={1.6}
                />
                {!effectiveCollapsed && <span className="truncate">{t('shell.alerts')}</span>}
              </div>
              {unackedAlertCount > 0 && (
                <CountBadge
                  tone="warn"
                  count={unackedAlertCount}
                  data-testid="alerts-count"
                  className={effectiveCollapsed ? 'absolute right-0.5 top-0.5' : undefined}
                />
              )}
            </button>
            </Tooltip>

            {/* Current Machine Switcher + Settings (+ frameless Palette sibling on expanded footer) */}
            {effectiveCollapsed ? (
              <>
                <SidebarMachineSwitcher collapsed onCloseDrawer={closeDrawer} />
                <Tooltip content={settingsTooltip}>
                <button
                  type="button"
                  data-testid="nav-settings"
                  aria-current={settingsNavActive ? 'page' : undefined}
                  aria-label={t('nav.settings')}
                  onClick={() => {
                    setActiveView('settings');
                    closeDrawer();
                  }}
                  className={`${SIDEBAR_FOOTER_COLLAPSED_CLASS} ${
                    settingsNavActive
                      ? SIDEBAR_FOOTER_ACTIVE_SURFACE
                      : SIDEBAR_FOOTER_INACTIVE_SURFACE
                  }`}
                >
                  <Settings
                    className={`size-[15px] shrink-0 ${
                      settingsNavActive
                        ? 'text-[var(--text-primary)]'
                        : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
                    }`}
                    strokeWidth={1.6}
                  />
                </button>
                </Tooltip>
                <SidebarThemeMenu collapsed />
                {showDaemonStatus && (
                  <Tooltip content={<span className="whitespace-pre-line">{daemonTooltip}</span>}>
                    <button
                      type="button"
                      data-testid="daemon-status"
                      aria-label={daemonStatusLabel}
                      onClick={() => {
                        openSettingsTab('daemon');
                        closeDrawer();
                      }}
                      className="focus-ring-inset flex h-[44px] w-full cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-elevated)]/65 md:h-[30px] md:pointer-coarse:h-[44px]"
                    >
                      <DaemonStatusBeacon isOnline={isOnline} isWsLive={isWsLive} />
                    </button>
                  </Tooltip>
                )}
              </>
            ) : (
              <>
                <SidebarMachineSwitcher onCloseDrawer={closeDrawer} />
                <div data-testid="sidebar-settings-row" className="flex min-w-0 items-center gap-0">
                  <Tooltip content={settingsTooltip}>
                  <button
                    type="button"
                    data-testid="nav-settings"
                    aria-current={settingsNavActive ? 'page' : undefined}
                    onClick={() => {
                      setActiveView('settings');
                      closeDrawer();
                    }}
                    className={`group focus-ring-inset relative flex min-h-[44px] min-w-0 flex-1 cursor-pointer items-center justify-between rounded-md py-1 pl-2 pr-0.5 text-13 transition-colors md:min-h-[30px] md:pointer-coarse:min-h-[44px] ${
                      settingsNavActive
                        ? SIDEBAR_FOOTER_ACTIVE_SURFACE
                        : SIDEBAR_FOOTER_INACTIVE_SURFACE
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Settings
                        className={`size-[15px] shrink-0 ${
                          settingsNavActive
                            ? 'text-[var(--text-primary)]'
                            : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
                        }`}
                        strokeWidth={1.6}
                      />
                      <span className="text-left leading-4 wrap-anywhere">{t('nav.settings')}</span>
                    </div>
                    {settingsShortcut && (
                      <span
                        aria-hidden="true"
                        data-testid="nav-settings-shortcut"
                        className="font-mono-code tabular-nums shrink-0 text-11 font-normal tracking-[-0.02em] text-[var(--text-faint)]/75 transition-[opacity,max-width,margin] pointer-fine:max-w-0 pointer-fine:overflow-hidden pointer-fine:opacity-0 pointer-fine:group-hover:ml-0.5 pointer-fine:group-hover:max-w-20 pointer-fine:group-hover:opacity-100 pointer-fine:group-focus-visible:ml-0.5 pointer-fine:group-focus-visible:max-w-20 pointer-fine:group-focus-visible:opacity-100 pointer-coarse:hidden"
                      >
                        {settingsShortcut}
                      </span>
                    )}
                  </button>
                  </Tooltip>

                  <SidebarThemeMenu key="sidebar-theme-menu" />
                </div>

                {showDaemonStatus && (
                  <Tooltip content={<span className="whitespace-pre-line">{daemonTooltip}</span>}>
                    <button
                      type="button"
                      data-testid="daemon-status"
                      onClick={() => {
                        openSettingsTab('daemon');
                        closeDrawer();
                      }}
                      className="focus-ring-inset mt-0.5 flex min-h-[44px] w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-12 font-medium transition-colors hover:bg-[var(--bg-elevated)]/65 md:min-h-[30px] md:pointer-coarse:min-h-[44px]"
                    >
                      <DaemonStatusBeacon isOnline={isOnline} isWsLive={isWsLive} />
                      <span
                        className={`truncate ${
                          isOnline && isWsLive
                            ? 'text-[var(--text-muted)]'
                            : isOnline
                              ? 'text-[var(--warn-fg)]'
                              : 'text-[var(--danger-fg)]'
                        }`}
                      >
                        {daemonStatusLabel}
                      </span>
                    </button>
                  </Tooltip>
                )}
              </>
            )}
          </div>
        </div>

        {canResizeSidebar && (
          <div
            role="separator"
            tabIndex={0}
            data-testid="sidebar-resize-handle"
            data-resizing={isSidebarResizing ? 'true' : 'false'}
            aria-orientation="vertical"
            aria-label={t('shell.resizeSidebarAria')}
            aria-valuemin={MIN_SIDEBAR_WIDTH}
            aria-valuemax={effectiveMaxSidebarWidth}
            aria-valuenow={effectiveSidebarWidth}
            aria-valuetext={t('shell.resizeSidebarValueText', { width: effectiveSidebarWidth })}
            title={t('shell.resizeSidebarTitle')}
            onPointerDown={handleResizePointerDown}
            onDoubleClick={handleResizeDoubleClick}
            onKeyDown={handleResizeKeyDown}
            className="mac-titlebar-no-drag win-titlebar-no-drag group/sidebar-resize focus-ring-inset absolute inset-y-0 -right-[3px] z-[var(--z-nav)] hidden w-[7px] cursor-col-resize select-none touch-none items-center justify-center md:flex"
          >
            <span
              aria-hidden="true"
              className={`h-full w-0.5 transition-colors duration-150 ease-[var(--ease)] ${
                isSidebarResizing
                  ? 'bg-[var(--accent)]'
                  : 'bg-transparent group-hover/sidebar-resize:bg-[var(--accent-fg)]/45 group-focus-visible/sidebar-resize:bg-[var(--accent)]'
              }`}
            />
          </div>
        )}
      </aside>

      <ConfirmDialog
        open={Boolean(pendingDeleteWorkspace)}
        title={t('settings.workspaces.deleteDialogTitle')}
        description={pendingDeleteDescription}
        confirmLabel={t('settings.workspaces.deleteConfirm')}
        cancelLabel={t('common.cancel')}
        destructive
        busy={deletingWorkspace}
        onConfirm={handleConfirmDeleteWorkspace}
        onCancel={() => {
          if (!deletingWorkspace) setPendingDeleteWorkspace(null);
        }}
      />
    </>
  );
}
