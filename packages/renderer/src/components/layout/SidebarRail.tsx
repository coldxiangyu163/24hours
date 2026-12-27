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
  Inbox,
  LayoutDashboard,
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
import { isCandidateReady } from '../../utils/taskFeedback';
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
  onOpenInbox?: () => void;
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

const WORKSPACE_STATUS_CLASSES: Record<WorkspaceStatus, string> = {
  blocked: 'rotate-45 rounded-[1px] bg-rose-600 dark:bg-rose-500',
  waiting_input: 'rounded-full border-2 border-amber-700 dark:border-amber-500 before:absolute before:inset-0 before:rounded-full before:bg-amber-500/20 motion-safe:before:animate-pulse',
  working: 'rounded-full bg-emerald-700 dark:bg-emerald-500 status-pulse-working',
  ready: 'rounded-[2px] bg-emerald-700 dark:bg-emerald-500',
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
    ? 'bg-emerald-500/[0.13] dark:bg-emerald-400/[0.12]'
    : isOnline
      ? 'animate-pulse bg-amber-500/20'
      : 'bg-rose-500/18';
  const dotClass = isOnline && isWsLive
    ? 'bg-emerald-600 shadow-[0_0_6px_rgb(16_185_129/0.35)] dark:bg-emerald-400 dark:shadow-[0_0_8px_rgb(52_211_153/0.45)]'
    : isOnline
      ? 'bg-amber-600 dark:bg-amber-400'
      : 'bg-rose-600 dark:bg-rose-400';

  return (
    <span aria-hidden="true" className="relative flex size-[15px] shrink-0 items-center justify-center">
      <span className={`size-[13px] rounded-full ${haloClass}`} />
      <span data-testid="daemon-status-dot" className={`absolute size-[6px] rounded-full ${dotClass}`} />
    </span>
  );
}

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

function computeWorkspaceMenuPosition(
  trigger: { top: number; bottom: number; left: number },
  menu: { width: number; height: number },
  viewport: { width: number; height: number },
): { top: number; left: number } {
  const margin = 8;
  const gap = 4;
  const fitsBelow = trigger.bottom + gap + menu.height <= viewport.height - margin;
  const preferredTop = fitsBelow
    ? trigger.bottom + gap
    : trigger.top - menu.height - gap;
  const top = Math.max(
    margin,
    Math.min(preferredTop, Math.max(margin, viewport.height - menu.height - margin)),
  );
  const left = Math.max(
    margin,
    Math.min(trigger.left, Math.max(margin, viewport.width - menu.width - margin)),
  );
  return { top, left };
}

const SIDEBAR_GHOST_ICON_BUTTON_CLASS =
  'size-6 shrink-0 items-center justify-center rounded-md text-[var(--text-faint)] transition hover:bg-[var(--text-primary)]/[0.06] hover:text-[var(--text-primary)]';

const SIDEBAR_FOOTER_ITEM_BASE =
  'group focus-ring-inset relative w-full cursor-pointer items-center rounded-md text-xs font-medium transition-colors';
const SIDEBAR_FOOTER_EXPANDED_CLASS =
  `${SIDEBAR_FOOTER_ITEM_BASE} flex min-h-[44px] justify-between gap-2 px-2 md:min-h-[30px] md:pointer-coarse:min-h-[44px]`;
const SIDEBAR_FOOTER_COLLAPSED_CLASS =
  `${SIDEBAR_FOOTER_ITEM_BASE} flex h-[44px] justify-center px-0 md:h-[30px] md:pointer-coarse:h-[44px]`;
const SIDEBAR_FOOTER_ACTIVE_SURFACE =
  'bg-[var(--bg-elevated)] text-[var(--text-primary)]';
const SIDEBAR_FOOTER_INACTIVE_SURFACE =
  'text-[var(--text-primary)]/85 hover:bg-[var(--bg-elevated)]/65 hover:text-[var(--text-primary)]';

const WORKSPACE_AVATAR_TONES = [
  'bg-emerald-500/12 text-emerald-800 dark:bg-emerald-400/14 dark:text-emerald-300',
  'bg-sky-500/12 text-sky-700 dark:bg-sky-400/14 dark:text-sky-300',
  'bg-amber-500/12 text-amber-800 dark:bg-amber-300/14 dark:text-amber-200',
  'bg-violet-500/12 text-violet-700 dark:bg-violet-400/14 dark:text-violet-300',
  'bg-zinc-500/12 text-zinc-700 dark:bg-zinc-400/14 dark:text-zinc-300',
] as const;

const WORKSPACE_MONOGRAM_BASE_CLASS =
  'flex size-[18px] shrink-0 items-center justify-center rounded-[5px] text-[0.625rem] font-semibold leading-none';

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

function collectDrawerFocusables(
  drawer: HTMLElement | null,
  menu: HTMLElement | null,
  trigger: HTMLButtonElement | null,
): HTMLElement[] {
  const drawerItems = drawer
    ? Array.from(
        drawer.querySelectorAll<HTMLElement>(
          'button:enabled:not([tabindex="-1"]), input:enabled:not([tabindex="-1"])',
        ),
      ).filter((el) => isVisibleFocusable(el, drawer))
    : [];
  const menuItems = menu
    ? Array.from(
        menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:enabled:not([tabindex="-1"])'),
      ).filter((el) => isVisibleFocusable(el, menu))
    : [];
  if (menuItems.length === 0) return drawerItems;
  if (trigger) {
    const triggerIndex = drawerItems.indexOf(trigger);
    if (triggerIndex !== -1) {
      return [
        ...drawerItems.slice(0, triggerIndex + 1),
        ...menuItems,
        ...drawerItems.slice(triggerIndex + 1),
      ];
    }
  }
  return [...drawerItems, ...menuItems];
}

export function SidebarRail({
  mobileOpen = false,
  onOpenInbox,
  onCloseMobile,
  sidebarWidth: controlledSidebarWidth,
  maxSidebarWidth: controlledMaxSidebarWidth,
  onSidebarWidthChange,
}: SidebarRailProps) {
  const { locale, t } = useI18n();
  const activeView = useAppStore((s) => s.activeView);
  const setActiveView = useAppStore((s) => s.setActiveView);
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
  const [workspaceMenuState, setWorkspaceMenuState] = useState<{
    workspaceId: string;
    top: number;
    left: number;
    triggerTop: number;
    triggerBottom: number;
    triggerLeft: number;
    focusSeq: number;
  } | null>(null);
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
  const drawerRef = useRef<HTMLDivElement>(null);
  const drawerCloseRef = useRef<HTMLButtonElement>(null);
  const workspaceMenuRef = useRef<HTMLDivElement>(null);
  const workspaceMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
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
  const activeReadyCount = tasks.filter(isCandidateReady).length;
  const enabledPatrolCount = (patrols ?? []).filter((p) => p.enabled).length;
  const hasPatrolInboxTask = (tasks ?? []).some(
    (item) => !item.archived && item.source === 'patrol' && item.status === 'inbox',
  );
  const showPatrolsNav =
    Boolean(activeWorkspace) &&
    ((patrols?.length ?? 0) > 0 ||
      (recentPatrolRuns?.length ?? 0) > 0 ||
      hasPatrolInboxTask ||
      activeView === 'patrols');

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

  const shortcutOverrides = useAppStore((s) => s.shortcutOverrides);
  const platform = detectRendererPlatform();
  const settingsShortcut = getEffectiveShortcutLabel('settings', platform, shortcutOverrides);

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
    if (workspaceMenuState) setWorkspaceMenuState(null);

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

  const openMenuWorkspaceId = workspaceMenuState?.workspaceId ?? null;
  const openMenuFocusSeq = workspaceMenuState?.focusSeq ?? 0;

  useEffect(() => {
    if (!openMenuWorkspaceId) return;
    const rafId = window.requestAnimationFrame(() => {
      const firstItem = workspaceMenuRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitem"]:enabled:not([tabindex="-1"])',
      );
      firstItem?.focus();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [openMenuWorkspaceId, openMenuFocusSeq]);

  useLayoutEffect(() => {
    if (!openMenuWorkspaceId) return;
    const syncMenuPosition = () => {
      const menuEl = workspaceMenuRef.current;
      if (!menuEl) return;
      const menuRect = menuEl.getBoundingClientRect();
      if (menuRect.height <= 0 && menuRect.width <= 0) return;
      const triggerEl = workspaceMenuTriggerRef.current;
      const liveTriggerRect = triggerEl?.isConnected
        ? triggerEl.getBoundingClientRect()
        : null;
      const viewport = {
        width: typeof window !== 'undefined' ? window.innerWidth : 1280,
        height: typeof window !== 'undefined' ? window.innerHeight : 720,
      };
      setWorkspaceMenuState((prev) => {
        if (!prev || prev.workspaceId !== openMenuWorkspaceId) return prev;
        const trigger =
          liveTriggerRect && (liveTriggerRect.height > 0 || liveTriggerRect.width > 0)
            ? {
                top: liveTriggerRect.top,
                bottom: liveTriggerRect.bottom,
                left: liveTriggerRect.left,
              }
            : {
                top: prev.triggerTop,
                bottom: prev.triggerBottom,
                left: prev.triggerLeft,
              };
        const nextPos = computeWorkspaceMenuPosition(
          trigger,
          { width: menuRect.width, height: menuRect.height },
          viewport,
        );
        if (
          Math.abs(nextPos.top - prev.top) <= 0.5 &&
          Math.abs(nextPos.left - prev.left) <= 0.5 &&
          Math.abs(trigger.top - prev.triggerTop) <= 0.5 &&
          Math.abs(trigger.bottom - prev.triggerBottom) <= 0.5 &&
          Math.abs(trigger.left - prev.triggerLeft) <= 0.5
        ) {
          return prev;
        }
        return {
          ...prev,
          top: nextPos.top,
          left: nextPos.left,
          triggerTop: trigger.top,
          triggerBottom: trigger.bottom,
          triggerLeft: trigger.left,
        };
      });
    };
    syncMenuPosition();
    window.addEventListener('resize', syncMenuPosition);
    return () => {
      window.removeEventListener('resize', syncMenuPosition);
    };
  }, [openMenuWorkspaceId, openMenuFocusSeq, effectiveWorkspaces.length, locale]);

  const handleDrawerOrMenuTab = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Tab' || window.matchMedia?.('(min-width: 48rem)')?.matches) return;
    const focusables = collectDrawerFocusables(
      drawerRef.current,
      workspaceMenuState ? workspaceMenuRef.current : null,
      workspaceMenuTriggerRef.current,
    );
    if (focusables.length === 0) return;
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    if (workspaceMenuState) {
      event.preventDefault();
      const currentIdx = focusables.indexOf(document.activeElement as HTMLElement);
      const nextIdx =
        currentIdx === -1
          ? event.shiftKey
            ? focusables.length - 1
            : 0
          : (currentIdx + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length;
      focusables[nextIdx]?.focus();
      return;
    }
    if (document.activeElement === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  };

  const openWorkspaceMenuForTrigger = (
    workspaceId: string,
    triggerEl: HTMLButtonElement,
    toggleIfOpen = true,
  ) => {
    const rect = triggerEl.getBoundingClientRect();
    const menuHeightEstimate = effectiveWorkspaces.length > 1 ? 196 : 124;
    const menuWidth = 192;
    const viewportH = typeof window !== 'undefined' ? window.innerHeight : 720;
    const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const { top, left } = computeWorkspaceMenuPosition(
      { top: rect.top, bottom: rect.bottom, left: rect.left },
      { width: menuWidth, height: menuHeightEstimate },
      { width: viewportW, height: viewportH },
    );
    workspaceMenuTriggerRef.current = triggerEl;
    setWorkspaceMenuState((prev) =>
      toggleIfOpen && prev?.workspaceId === workspaceId
        ? null
        : {
            workspaceId,
            top,
            left,
            triggerTop: rect.top,
            triggerBottom: rect.bottom,
            triggerLeft: rect.left,
            focusSeq: (prev?.focusSeq ?? 0) + 1,
          },
    );
  };

  const handleWorkspaceMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setWorkspaceMenuState(null);
      workspaceMenuTriggerRef.current?.focus();
      return;
    }
    if (event.key === 'Tab') {
      if (mobileOpen && !window.matchMedia?.('(min-width: 48rem)')?.matches) {
        handleDrawerOrMenuTab(event);
        return;
      }
      const items = Array.from(
        event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:enabled'),
      );
      const idx = items.indexOf(document.activeElement as HTMLButtonElement);
      if ((event.shiftKey && idx <= 0) || (!event.shiftKey && idx >= items.length - 1)) {
        setWorkspaceMenuState(null);
        workspaceMenuTriggerRef.current?.focus();
      }
      return;
    }
    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:enabled'),
    );
    if (items.length === 0) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : event.key === 'ArrowDown'
            ? (index + 1) % items.length
            : (index - 1 + items.length) % items.length;
    items[nextIndex]?.focus();
  };

  useEffect(() => {
    if (renamingWorkspaceId) {
      workspaceRenameInputRef.current?.focus();
      workspaceRenameInputRef.current?.select();
    }
  }, [renamingWorkspaceId]);

  useEffect(() => {
    if (effectiveCollapsed) {
      setWorkspaceMenuState(null);
      setRenamingWorkspaceId(null);
    }
  }, [effectiveCollapsed]);

  useEffect(() => {
    if (!workspaceMenuState) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        (workspaceMenuRef.current && target && workspaceMenuRef.current.contains(target)) ||
        (workspaceMenuTriggerRef.current && target && workspaceMenuTriggerRef.current.contains(target))
      ) {
        return;
      }
      setWorkspaceMenuState(null);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setWorkspaceMenuState(null);
        workspaceMenuTriggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [workspaceMenuState]);

  const startWorkspaceRename = (ws: WorkspaceConfig) => {
    setWorkspaceMenuState(null);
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
    setWorkspaceMenuState(null);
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
    setWorkspaceMenuState(null);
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
  const activeMenuWorkspace =
    !effectiveCollapsed && workspaceMenuState
      ? effectiveWorkspaces.find((ws) => ws.id === workspaceMenuState.workspaceId)
      : undefined;
  const activeMenuWorkspaceIndex = activeMenuWorkspace
    ? effectiveWorkspaces.findIndex((ws) => ws.id === activeMenuWorkspace.id)
    : -1;
  const canMoveActiveMenuWorkspaceUp = activeMenuWorkspaceIndex > 0;
  const canMoveActiveMenuWorkspaceDown =
    activeMenuWorkspaceIndex >= 0 && activeMenuWorkspaceIndex < effectiveWorkspaces.length - 1;
  const moveUpShortcutLabel = platform === 'darwin' ? '⌥↑' : 'Alt+↑';
  const moveDownShortcutLabel = platform === 'darwin' ? '⌥↓' : 'Alt+↓';

  return (
    <>
      {mobileOpen && (
        <div
          data-testid="mobile-nav-backdrop"
          className="fixed inset-0 z-[60] bg-black/50 backdrop-blur-[1px] md:hidden"
          onClick={closeDrawer}
        />
      )}

      <div
        ref={drawerRef}
        role={mobileOpen ? 'dialog' : 'navigation'}
        aria-modal={mobileOpen || undefined}
        aria-label={t('shell.primaryNav')}
        data-testid="sidebar-rail"
        onKeyDown={mobileOpen ? handleDrawerOrMenuTab : undefined}
        className={`${
          mobileOpen
            ? 'fixed inset-y-0 left-0 z-[70] flex w-64 max-w-[85vw] shadow-2xl'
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
            <button
              type="button"
              data-testid="sidebar-brand-button"
              onClick={navigateHome}
              className="mac-titlebar-no-drag flex min-w-0 items-center gap-2 overflow-hidden text-left"
              title={`${APP_NAME} v${APP_VERSION}`}
            >
              <BrandIcon className="size-[18px] shrink-0" />
              {!effectiveCollapsed && (
                <span className="truncate text-[0.84375rem] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                  {APP_NAME}
                </span>
              )}
            </button>
          )}

          {/* Desktop collapse toggle */}
          {!effectiveCollapsed && (
            <button
              type="button"
              data-testid="sidebar-collapse-button"
              onClick={toggleRailCollapsed}
              className={`mac-titlebar-no-drag hidden md:inline-flex ${SIDEBAR_GHOST_ICON_BUTTON_CLASS}`}
              title={t('shell.collapseSidebar')}
              aria-label={t('shell.collapseSidebar')}
            >
              <PanelLeft className="size-[15px]" strokeWidth={1.5} />
            </button>
          )}

          {/* Mobile drawer close button */}
          {mobileOpen && (
            <button
              ref={drawerCloseRef}
              type="button"
              data-testid="mobile-nav-close"
              onClick={closeDrawer}
              aria-label={t('shell.closeNavMenu')}
              className="mac-titlebar-no-drag sidebar-drawer-close flex size-[44px] shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] md:hidden"
            >
              <X className="h-4 w-4" />
            </button>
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
              <button
                type="button"
                data-testid="sidebar-brand-button"
                onClick={navigateHome}
                className="-mx-1.5 inline-flex min-w-0 max-w-[calc(100%+0.75rem)] items-center gap-2 overflow-hidden rounded-md px-1.5 py-1 text-left transition hover:bg-[var(--text-primary)]/[0.05]"
                title={`${APP_NAME} v${APP_VERSION}`}
              >
                <BrandIcon className="size-[18px] shrink-0" />
                <span className="truncate text-[0.84375rem] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                  {APP_NAME}
                </span>
              </button>
            </div>
          )}
          {collapsedHeaderSpacer && (
            <button
              type="button"
              data-testid="sidebar-brand-button"
              onClick={navigateHome}
              className="mb-1.5 flex w-full shrink-0 items-center justify-center rounded-md py-1 transition hover:bg-[var(--bg-elevated)]"
              title={`${APP_NAME} v${APP_VERSION}`}
            >
              <BrandIcon className="size-5 shrink-0" />
            </button>
          )}
          {activeWorkspace && activeWorkspace.id === activeWorkspaceId && (
            <button type="button" data-testid="nav-delivery" aria-label={t('nav.delivery')}
              aria-current={activeView === 'delivery' ? 'page' : undefined} title={t('nav.delivery')}
              onClick={() => { setActiveView('delivery'); closeDrawer(); }}
              className={`focus-ring mb-1.5 flex min-h-8 shrink-0 items-center gap-2 rounded-md text-[0.8125rem] font-medium transition-colors pointer-coarse:min-h-10 ${
                effectiveCollapsed ? 'justify-center' : 'px-2'
              } ${activeView === 'delivery' ? 'bg-[var(--accent-soft)] text-[var(--accent-fg)]' :
                'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'}`}>
              <LayoutDashboard aria-hidden className="size-4 shrink-0" strokeWidth={1.65} />
              {!effectiveCollapsed && <span className="truncate">{t('nav.delivery')}</span>}
            </button>
          )}
          {onOpenInbox && effectiveWorkspaces.length > 1 && (
            <button
              type="button"
              data-testid="workspace-inbox-trigger"
              aria-label={t('inbox.title')}
              title={t('inbox.subtitle')}
              aria-haspopup="dialog"
              onClick={onOpenInbox}
              className={`focus-ring mb-1.5 flex min-h-8 shrink-0 items-center gap-2 rounded-md text-[0.8125rem] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] pointer-coarse:min-h-10 ${effectiveCollapsed ? 'justify-center' : 'px-2'}`}
            >
              <Inbox className="size-4 shrink-0" strokeWidth={1.65} />
              {!effectiveCollapsed && <span className="truncate">{t('inbox.title')}</span>}
            </button>
          )}
          {!effectiveCollapsed && (
            <div className="mb-1 flex shrink-0 items-center justify-between pl-2 pr-0.5">
              <span className="text-[0.65625rem] font-semibold uppercase tracking-[0.06em] text-[var(--text-faint)]">
                {t('shell.workspaces')}
              </span>
              {effectiveWorkspaces.length > 0 && (
                <div className="flex items-center gap-0.5">
                  <button
                    type="button"
                    data-testid="new-workspace-button"
                    onClick={() => {
                      closeDrawer();
                      setNewWorkspaceModalOpen(true);
                    }}
                    title={t('shell.newWorkspaceShort')}
                    aria-label={t('shell.newWorkspaceShort')}
                    className={`inline-flex ${SIDEBAR_GHOST_ICON_BUTTON_CLASS}`}
                  >
                    <Plus className="size-3.5" strokeWidth={1.65} />
                  </button>
                  <button
                    type="button"
                    data-testid="manage-workspaces-button"
                    onClick={() => {
                      closeDrawer();
                      openSettingsTab('workspaces');
                    }}
                    title={t('shell.manageWorkspacesShort')}
                    aria-label={t('shell.manageWorkspacesShort')}
                    className={`inline-flex ${SIDEBAR_GHOST_ICON_BUTTON_CLASS}`}
                  >
                    <SlidersHorizontal className="size-[13px]" strokeWidth={1.6} />
                  </button>
                </div>
              )}
            </div>
          )}

          <div
            onScroll={() => {
              if (workspaceMenuState) setWorkspaceMenuState(null);
            }}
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
              const isMenuOpen = !effectiveCollapsed && workspaceMenuState?.workspaceId === ws.id;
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
                void navigateToWorkspace(ws.id, () => setActiveView(activeView === 'delivery' ? 'delivery' : 'panes'));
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
                      if (workspaceMenuState) {
                        setWorkspaceMenuState(null);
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
                        <input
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
                          className="min-w-0 flex-1 rounded border border-[var(--border-default)] bg-[var(--bg-app)] px-1.5 py-0.5 text-xs font-medium text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                        />
                        <button
                          type="submit"
                          data-testid={`sidebar-workspace-rename-save-${ws.id}`}
                          disabled={savingWorkspaceRename || !renameWorkspaceDraft.trim()}
                          aria-label={t('settings.workspaces.saveRename')}
                          title={t('settings.workspaces.saveRename')}
                          className="focus-ring inline-flex size-6 shrink-0 items-center justify-center rounded text-emerald-600 transition hover:bg-emerald-500/12 disabled:opacity-40 dark:text-emerald-400"
                        >
                          <Check className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          data-testid={`sidebar-workspace-rename-cancel-${ws.id}`}
                          disabled={savingWorkspaceRename}
                          onClick={cancelWorkspaceRename}
                          aria-label={t('settings.workspaces.cancelRename')}
                          title={t('settings.workspaces.cancelRename')}
                          className="focus-ring inline-flex size-6 shrink-0 items-center justify-center rounded text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                        >
                          <X className="size-3.5" />
                        </button>
                      </form>
                    ) : effectiveCollapsed ? (
                      <button
                        type="button"
                        data-testid={`workspace-option-${ws.id}`}
                        aria-current={isSelected || undefined}
                        aria-label={workspaceLabel}
                        title={tooltip}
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
                            className={`min-w-0 flex-1 truncate text-xs leading-tight ${
                              isSelected ? 'font-semibold text-[var(--text-primary)]' : 'font-medium'
                            }`}
                          >
                            {ws.name}
                          </span>
                        </button>

                        <span
                          data-workspace-meta=""
                          className={`pointer-events-none ml-1.5 flex min-w-5 shrink-0 items-center justify-end gap-1.5 transition-opacity duration-150 ease-out motion-reduce:transition-none pointer-coarse:ml-0.5 pointer-coarse:min-w-0 pointer-coarse:gap-1 ${
                            isMenuOpen
                              ? 'pointer-fine:opacity-0'
                              : 'pointer-fine:group-hover/ws:opacity-0 pointer-fine:group-has-[.workspace-menu-trigger:focus-visible]/ws:opacity-0'
                          }`}
                        >
                          {aggregate && <WorkspaceStatusIndicator {...aggregate} />}
                          {agents.length > 0 && (
                            <span
                              title={runningLabel}
                              className={`font-mono-code tabular-nums text-[0.625rem] ${
                                runningPanes > 0
                                  ? 'text-[var(--text-secondary)]'
                                  : 'text-[var(--text-muted)]'
                              }`}
                            >
                              {runningPanes}/{agents.length}
                            </span>
                          )}
                          {readyCount > 0 && (
                            <span
                              data-testid={`workspace-ready-${ws.id}`}
                              title={readyLabel}
                              className="font-mono-code tabular-nums inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[4px] bg-emerald-500/12 px-1 text-[0.625rem] font-semibold leading-none text-emerald-800 dark:bg-emerald-400/14 dark:text-emerald-300"
                            >
                              {readyCount}
                            </span>
                          )}
                          <span
                            aria-hidden="true"
                            data-workspace-chevron=""
                            className="inline-flex size-4 shrink-0 items-center justify-center"
                          >
                            <ChevronRight
                              aria-hidden="true"
                              strokeWidth={1.75}
                              className={`size-3 transition-[rotate,transform,color] duration-[180ms] ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none ${
                                isExpanded
                                  ? 'rotate-90 text-[var(--text-muted)]'
                                  : 'rotate-0 text-[var(--text-faint)]'
                              }`}
                            />
                          </span>
                        </span>

                        <button
                          type="button"
                          data-testid={`sidebar-workspace-menu-trigger-${ws.id}`}
                          aria-haspopup="menu"
                          aria-expanded={isMenuOpen}
                          aria-label={t('shell.workspaceActionsAria', workspaceParams)}
                          title={t('shell.workspaceActionsTitle')}
                          onClick={(e) => {
                            e.stopPropagation();
                            openWorkspaceMenuForTrigger(ws.id, e.currentTarget, true);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'ArrowDown') {
                              e.preventDefault();
                              e.stopPropagation();
                              openWorkspaceMenuForTrigger(ws.id, e.currentTarget, false);
                            }
                          }}
                          className={`workspace-menu-trigger absolute right-1 top-1/2 z-[1] flex size-6 -translate-y-1/2 shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-[var(--text-muted)] transition-[opacity,background-color,color] duration-150 ease-out motion-reduce:transition-none hover:bg-[var(--bg-hover)]/65 hover:text-[var(--text-primary)] pointer-coarse:static pointer-coarse:-mr-1 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] pointer-coarse:translate-y-0 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 ${
                            isMenuOpen
                              ? 'pointer-events-auto bg-[var(--bg-hover)]/75 text-[var(--text-primary)] opacity-100'
                              : 'pointer-events-none opacity-0 group-hover/ws:pointer-events-auto group-hover/ws:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100'
                          }`}
                        >
                          <MoreHorizontal aria-hidden="true" className="size-3.5" strokeWidth={1.6} />
                        </button>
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
                      className={`grid transition-[grid-template-rows] duration-[180ms] ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none ${
                        isExpanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
                      }`}
                    >
                      <div className="min-h-0 overflow-hidden">
                        <div
                          data-workspace-spine=""
                          className={`ml-[calc(0.5rem+8.5px)] mt-1 mb-2 space-y-0.5 border-l pl-2.5 transition-[opacity,translate,transform,border-color] duration-[180ms] ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none ${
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
                                  className="font-mono-code tabular-nums shrink-0 text-[0.625rem] font-medium leading-none text-[var(--text-faint)] transition-colors group-hover/task:text-[var(--text-secondary)]"
                                >
                                  {primaryTask.seqLabel}
                                </span>
                                <span
                                  data-testid={`workspace-active-task-title-${ws.id}`}
                                  className="min-w-0 flex-1 truncate text-[0.6875rem] font-medium leading-tight text-[var(--text-secondary)] transition-colors group-hover/task:text-[var(--text-primary)]"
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
                        const statusClass = agent.status === 'blocked'
                          ? 'font-semibold text-rose-700 dark:text-rose-300'
                          : agent.status === 'waiting_input'
                            ? 'font-semibold text-amber-800 dark:text-amber-300'
                            : agent.status === 'working'
                              ? 'font-medium text-emerald-700 dark:text-emerald-400'
                              : agent.status === 'idle'
                                ? 'text-[var(--text-faint)]'
                                : agent.status === 'exited'
                                  ? 'text-[var(--text-secondary)]'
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
                                <span className={`truncate text-xs leading-tight ${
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
                                    className="font-mono-code tabular-nums shrink-0 text-[0.625rem] font-medium leading-none text-[var(--text-muted)]"
                                  >
                                    {inlineTaskSeqLabel}
                                  </span>
                                )}
                              </span>
                              <span className="font-mono-code tabular-nums flex shrink-0 items-center gap-1 text-[0.625rem]">
                                <span
                                  data-testid={`live-agent-status-${agent.paneId}`}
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
                                className="w-full truncate pl-[0.8125rem] text-[0.625rem] leading-tight text-[var(--text-muted)]"
                              >
                                {exclusiveStatusDetail}
                              </span>
                            )}
                          </button>
                        );
                        }) : (
                          <p className="px-2 py-1.5 text-[0.6875rem] text-[var(--text-muted)]">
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
              <button
                type="button"
                data-testid="new-workspace-button"
                onClick={() => {
                  closeDrawer();
                  setNewWorkspaceModalOpen(true);
                }}
                title={t('shell.newWorkspaceShort')}
                aria-label={t('shell.newWorkspaceShort')}
                className="mt-0.5 flex h-11 w-full cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--text-primary)] md:h-8 md:pointer-coarse:h-11"
              >
                <Plus className="size-[15px]" strokeWidth={1.6} />
              </button>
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
              <button
                type="button"
                onClick={toggleRailCollapsed}
                className="focus-ring-inset hidden h-[44px] w-full cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-elevated)]/65 hover:text-[var(--text-primary)] md:flex md:h-[30px] md:pointer-coarse:h-[44px]"
                title={t('shell.expandSidebar')}
                aria-label={t('shell.expandSidebar')}
              >
                <PanelLeftOpen className="size-[15px]" strokeWidth={1.6} />
              </button>
            )}

            {/* 24h Patrols (shown on demand for the active workspace) */}
            {showPatrolsNav && (
            <button
              type="button"
              data-testid="nav-patrols"
              aria-current={activeView === 'patrols' ? 'page' : undefined}
              onClick={() => {
                setActiveView('patrols');
                closeDrawer();
              }}
              title={t('nav.patrols')}
              className={`${
                effectiveCollapsed ? SIDEBAR_FOOTER_COLLAPSED_CLASS : SIDEBAR_FOOTER_EXPANDED_CLASS
              } ${
                activeView === 'patrols'
                  ? SIDEBAR_FOOTER_ACTIVE_SURFACE
                  : SIDEBAR_FOOTER_INACTIVE_SURFACE
              }`}
            >
              <div className="flex min-w-0 items-center gap-2">
                <Radar
                  className={`size-[15px] shrink-0 ${
                    activeView === 'patrols'
                      ? 'text-[var(--accent-fg)]'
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
                  className="font-mono-code tabular-nums shrink-0 text-[0.625rem] font-medium text-[var(--text-muted)]"
                >
                  {enabledPatrolCount}
                </span>
              )}
            </button>
            )}

            {/* Alerts trigger */}
            <button
              type="button"
              data-testid="alerts-button"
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
              title={t('shell.alertsAndEscalations')}
            >
              <div className="flex min-w-0 items-center gap-2">
                <Bell
                  className={`size-[15px] shrink-0 ${
                    unackedAlertCount > 0
                      ? 'text-amber-600/85 dark:text-amber-400/85'
                      : alertsPopoverOpen
                        ? 'text-[var(--accent-fg)]'
                        : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
                  }`}
                  strokeWidth={1.6}
                />
                {!effectiveCollapsed && <span className="truncate">{t('shell.alerts')}</span>}
              </div>
              {unackedAlertCount > 0 &&
                (effectiveCollapsed ? (
                  <span
                    data-testid="alerts-count"
                    className="font-mono-code tabular-nums absolute right-0.5 top-0.5 flex h-3.5 min-w-[14px] items-center justify-center rounded-full bg-amber-500/18 px-1 text-[0.5625rem] font-semibold leading-none text-amber-800 dark:bg-amber-400/20 dark:text-amber-200"
                  >
                    {unackedAlertCount}
                  </span>
                ) : (
                  <span
                    data-testid="alerts-count"
                    className="font-mono-code tabular-nums inline-flex h-[17px] min-w-[17px] shrink-0 items-center justify-center rounded-full bg-amber-500/14 px-1.5 text-[0.625rem] font-semibold leading-none text-amber-800 dark:bg-amber-400/14 dark:text-amber-300"
                  >
                    {unackedAlertCount}
                  </span>
                ))}
            </button>

            {/* Current Machine Switcher + Settings (+ frameless Palette sibling on expanded footer) */}
            {effectiveCollapsed ? (
              <>
                <SidebarMachineSwitcher collapsed onCloseDrawer={closeDrawer} />
                <button
                  type="button"
                  data-testid="nav-settings"
                  aria-current={activeView === 'settings' ? 'page' : undefined}
                  onClick={() => {
                    setActiveView('settings');
                    closeDrawer();
                  }}
                  title={settingsShortcut ? `${t('nav.settings')} (${settingsShortcut})` : t('nav.settings')}
                  className={`${SIDEBAR_FOOTER_COLLAPSED_CLASS} ${
                    activeView === 'settings'
                      ? SIDEBAR_FOOTER_ACTIVE_SURFACE
                      : SIDEBAR_FOOTER_INACTIVE_SURFACE
                  }`}
                >
                  <Settings
                    className={`size-[15px] shrink-0 ${
                      activeView === 'settings'
                        ? 'text-[var(--accent-fg)]'
                        : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
                    }`}
                    strokeWidth={1.6}
                  />
                </button>
                <SidebarThemeMenu collapsed />
                {showDaemonStatus && (
                  <button
                    type="button"
                    data-testid="daemon-status"
                    onClick={() => {
                      openSettingsTab('daemon');
                      closeDrawer();
                    }}
                    className="focus-ring-inset flex h-[44px] w-full cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-elevated)]/65 md:h-[30px] md:pointer-coarse:h-[44px]"
                    title={daemonTooltip}
                  >
                    <DaemonStatusBeacon isOnline={isOnline} isWsLive={isWsLive} />
                  </button>
                )}
              </>
            ) : (
              <>
                <SidebarMachineSwitcher onCloseDrawer={closeDrawer} />
                <div data-testid="sidebar-settings-row" className="flex min-w-0 items-center gap-0">
                  <button
                    type="button"
                    data-testid="nav-settings"
                    aria-current={activeView === 'settings' ? 'page' : undefined}
                    onClick={() => {
                      setActiveView('settings');
                      closeDrawer();
                    }}
                    title={settingsShortcut ? `${t('nav.settings')} (${settingsShortcut})` : t('nav.settings')}
                    className={`group focus-ring-inset relative flex min-h-[44px] min-w-0 flex-1 cursor-pointer items-center justify-between rounded-md py-1 pl-2 pr-0.5 text-xs font-medium transition-colors md:min-h-[30px] md:pointer-coarse:min-h-[44px] ${
                      activeView === 'settings'
                        ? SIDEBAR_FOOTER_ACTIVE_SURFACE
                        : SIDEBAR_FOOTER_INACTIVE_SURFACE
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Settings
                        className={`size-[15px] shrink-0 ${
                          activeView === 'settings'
                            ? 'text-[var(--accent-fg)]'
                            : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
                        }`}
                        strokeWidth={1.6}
                      />
                      <span className="text-left leading-tight wrap-anywhere">{t('nav.settings')}</span>
                    </div>
                    {settingsShortcut && (
                      <span
                        aria-hidden="true"
                        data-testid="nav-settings-shortcut"
                        className="font-mono-code tabular-nums shrink-0 text-[0.59375rem] font-normal tracking-[-0.02em] text-[var(--text-secondary)] transition-opacity pointer-fine:max-w-0 pointer-fine:overflow-hidden pointer-fine:opacity-0 pointer-fine:group-hover:ml-0.5 pointer-fine:group-hover:max-w-20 pointer-fine:group-hover:opacity-100 pointer-fine:group-focus-visible:ml-0.5 pointer-fine:group-focus-visible:max-w-20 pointer-fine:group-focus-visible:opacity-100 pointer-coarse:hidden"
                      >
                        {settingsShortcut}
                      </span>
                    )}
                  </button>

                  <SidebarThemeMenu key="sidebar-theme-menu" />
                </div>

                {showDaemonStatus && (
                  <button
                    type="button"
                    data-testid="daemon-status"
                    onClick={() => {
                      openSettingsTab('daemon');
                      closeDrawer();
                    }}
                    className="focus-ring-inset mt-0.5 flex min-h-[44px] w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-[0.6875rem] font-medium transition-colors hover:bg-[var(--bg-elevated)]/65 md:min-h-[30px] md:pointer-coarse:min-h-[44px]"
                    title={daemonTooltip}
                  >
                    <DaemonStatusBeacon isOnline={isOnline} isWsLive={isWsLive} />
                    <span
                      className={`truncate ${
                        isOnline && isWsLive
                          ? 'text-[var(--text-muted)]'
                          : isOnline
                            ? 'text-amber-800 dark:text-amber-400'
                            : 'text-rose-700 dark:text-rose-400'
                      }`}
                    >
                      {isOnline
                        ? isWsLive
                          ? t('shell.daemonLive')
                          : t('shell.wsReconnecting')
                        : t('shell.daemonOffline')}
                    </span>
                  </button>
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
            className="mac-titlebar-no-drag win-titlebar-no-drag group/sidebar-resize absolute inset-y-0 -right-[3px] z-30 hidden w-[7px] cursor-col-resize select-none touch-none items-center justify-center focus-visible:outline-none md:flex"
          >
            <span
              aria-hidden="true"
              className={`h-full w-0.5 transition-colors duration-150 motion-reduce:transition-none ${
                isSidebarResizing
                  ? 'bg-[var(--accent)]'
                  : 'bg-transparent group-hover/sidebar-resize:bg-[var(--accent-fg)]/45 group-focus-visible/sidebar-resize:bg-[var(--accent)] group-focus-visible/sidebar-resize:ring-2 group-focus-visible/sidebar-resize:ring-[var(--accent)]/35'
              }`}
            />
          </div>
        )}
      </div>

      {activeMenuWorkspace && workspaceMenuState && (
        <div
          ref={workspaceMenuRef}
          role="menu"
          data-testid={`sidebar-workspace-menu-${activeMenuWorkspace.id}`}
          aria-label={t('shell.workspaceActionsAria', { workspace: activeMenuWorkspace.name })}
          onKeyDown={handleWorkspaceMenuKeyDown}
          style={{ top: workspaceMenuState.top, left: workspaceMenuState.left }}
          className="fixed z-[75] max-h-[calc(100dvh-16px)] w-48 overflow-y-auto rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-1 shadow-xl"
        >
          <button
            type="button"
            role="menuitem"
            data-testid={`sidebar-workspace-menu-rename-${activeMenuWorkspace.id}`}
            onClick={() => startWorkspaceRename(activeMenuWorkspace)}
            className="focus-ring flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
          >
            <Pencil aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-muted)]" />
            <span className="truncate">{t('settings.workspaces.renameTitle')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid={`sidebar-workspace-menu-policy-${activeMenuWorkspace.id}`}
            onClick={() => {
              void handleOpenWorkspacePolicy(activeMenuWorkspace.id);
            }}
            className="focus-ring flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
          >
            <ShieldCheck aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-muted)]" />
            <span className="truncate">{t('shell.workspaceOpenPolicy')}</span>
          </button>
          {effectiveWorkspaces.length > 1 && (
            <>
              <div className="my-1 h-px bg-[var(--border-subtle)]" />
              <button
                type="button"
                role="menuitem"
                data-testid={`sidebar-workspace-menu-move-up-${activeMenuWorkspace.id}`}
                disabled={!canMoveActiveMenuWorkspaceUp}
                onClick={() => {
                  setWorkspaceMenuState(null);
                  moveWorkspaceAndKeepFocus(activeMenuWorkspace.id, 'up');
                }}
                className="focus-ring flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
              >
                <ArrowUp aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-muted)]" />
                <span className="truncate">{t('shell.workspaceMoveUp')}</span>
                <span
                  aria-hidden="true"
                  className="font-mono-code ml-auto shrink-0 text-[0.625rem] text-[var(--text-faint)]"
                >
                  {moveUpShortcutLabel}
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid={`sidebar-workspace-menu-move-down-${activeMenuWorkspace.id}`}
                disabled={!canMoveActiveMenuWorkspaceDown}
                onClick={() => {
                  setWorkspaceMenuState(null);
                  moveWorkspaceAndKeepFocus(activeMenuWorkspace.id, 'down');
                }}
                className="focus-ring flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
              >
                <ArrowDown aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-muted)]" />
                <span className="truncate">{t('shell.workspaceMoveDown')}</span>
                <span
                  aria-hidden="true"
                  className="font-mono-code ml-auto shrink-0 text-[0.625rem] text-[var(--text-faint)]"
                >
                  {moveDownShortcutLabel}
                </span>
              </button>
            </>
          )}
          <div className="my-1 h-px bg-[var(--border-subtle)]" />
          <button
            type="button"
            role="menuitem"
            data-testid={`sidebar-workspace-menu-delete-${activeMenuWorkspace.id}`}
            onClick={() => {
              setWorkspaceMenuState(null);
              closeDrawer();
              setPendingDeleteWorkspace(activeMenuWorkspace);
            }}
            className="focus-ring flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-rose-600 transition-colors hover:bg-rose-500/10 dark:text-rose-400"
          >
            <Trash2 aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate">{t('settings.workspaces.removeTitle')}</span>
          </button>
        </div>
      )}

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
