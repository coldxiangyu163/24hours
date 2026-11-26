import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  FolderGit2,
  Kanban,
  Keyboard,
  Moon,
  Play,
  Plus,
  Radar,
  RefreshCw,
  RotateCw,
  Search,
  Settings,
  Square,
  Sun,
  Terminal,
  X,
} from 'lucide-react';
import { useAppStore } from '../../store/appStore';
import { PANE_STATUS_META, ROLE_META } from '../../utils/format';

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onNewTask: () => void;
  onNewPatrol: () => void;
}

export interface PaletteItem {
  id: string;
  category: string;
  title: string;
  subtitle?: string;
  keywords?: string;
  shortcut?: string;
  icon: typeof Terminal;
  statusDotClass?: string;
  run: () => void;
}

export function buildSystemPaletteItems(params: {
  activeWorkspaceName?: string;
  theme: 'dark' | 'light';
  onRefreshWorkspace: () => void;
  onToggleTheme: () => void;
  onOpenShortcutsAbout: () => void;
}): PaletteItem[] {
  const result: PaletteItem[] = [];
  if (params.activeWorkspaceName) {
    result.push({
      id: 'action-refresh-workspace',
      category: 'System',
      title: 'Refresh Workspace',
      subtitle: `Sync snapshot for ${params.activeWorkspaceName}`,
      keywords: 'reload sync refresh snapshot daemon',
      icon: RefreshCw,
      run: params.onRefreshWorkspace,
    });
  }

  result.push(
    {
      id: 'action-toggle-theme',
      category: 'System',
      title: params.theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode',
      subtitle: `Currently ${params.theme}`,
      keywords: 'toggle theme dark light mode appearance',
      icon: params.theme === 'dark' ? Sun : Moon,
      run: params.onToggleTheme,
    },
    {
      id: 'action-shortcuts-about',
      category: 'System',
      title: 'Keyboard Shortcuts & About',
      subtitle: 'Hotkeys, terminal bindings & version',
      keywords: 'help shortcuts keybindings hotkeys about version',
      icon: Keyboard,
      run: params.onOpenShortcutsAbout,
    },
  );
  return result;
}

export function scoreMatch(query: string, item: PaletteItem): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;

  const title = item.title.toLowerCase();
  const haystack = `${item.title} ${item.subtitle ?? ''} ${item.category} ${item.keywords ?? ''}`.toLowerCase();

  if (title === q) return 1000;
  if (title.startsWith(q)) return 800;
  const titleIdx = title.indexOf(q);
  if (titleIdx !== -1) return 600 - titleIdx;

  const hayIdx = haystack.indexOf(q);
  if (hayIdx !== -1) return 400 - hayIdx;

  // Subsequence fuzzy match
  let qi = 0;
  let gaps = 0;
  for (let i = 0; i < haystack.length && qi < q.length; i += 1) {
    if (haystack[i] === q[qi]) {
      qi += 1;
    } else if (qi > 0) {
      gaps += 1;
    }
  }
  if (qi === q.length) {
    return Math.max(10, 200 - gaps);
  }

  return 0;
}

function renderHighlightedTitle(title: string, rawQuery: string): ReactNode {
  const q = rawQuery.trim();
  if (!q) return title;
  const idx = title.toLowerCase().indexOf(q.toLowerCase());
  if (idx === -1) return title;

  return (
    <>
      {title.slice(0, idx)}
      <mark className="rounded-xs bg-[var(--accent-soft)] px-0.5 text-[var(--accent-fg)]">
        {title.slice(idx, idx + q.length)}
      </mark>
      {title.slice(idx + q.length)}
    </>
  );
}

export function CommandPalette({
  open,
  onClose,
  onNewTask,
  onNewPatrol,
}: CommandPaletteProps) {
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const workspaces = useAppStore((s) => s.workspaces);
  const panes = useAppStore((s) => s.panes);
  const theme = useAppStore((s) => s.theme);

  const setActiveView = useAppStore((s) => s.setActiveView);
  const selectWorkspace = useAppStore((s) => s.selectWorkspace);
  const refreshActiveWorkspace = useAppStore((s) => s.refreshActiveWorkspace);
  const jumpToPane = useAppStore((s) => s.jumpToPane);
  const paneAction = useAppStore((s) => s.paneAction);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const setNewWorkspaceModalOpen = useAppStore((s) => s.setNewWorkspaceModalOpen);
  const setShortcutsModalOpen = useAppStore((s) => s.setShortcutsModalOpen);

  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);
  const modKey = isMac ? '⌘' : 'Ctrl+';

  const items = useMemo<PaletteItem[]>(() => {
    const result: PaletteItem[] = [
      // Views
      {
        id: 'view-panes',
        category: 'Views',
        title: 'Live Panes',
        subtitle: 'Interactive PTY terminals',
        keywords: 'terminal shell view',
        shortcut: `${modKey}1`,
        icon: Terminal,
        run: () => setActiveView('panes'),
      },
      {
        id: 'view-board',
        category: 'Views',
        title: 'Kanban Board',
        subtitle: 'Task workflow & merge gate',
        keywords: 'tasks board columns kanban',
        shortcut: `${modKey}2`,
        icon: Kanban,
        run: () => setActiveView('board'),
      },
      {
        id: 'view-patrols',
        category: 'Views',
        title: '24h Patrols',
        subtitle: 'Quiet-by-default background loops',
        keywords: 'triggers cron monitors',
        shortcut: `${modKey}3`,
        icon: Radar,
        run: () => setActiveView('patrols'),
      },
      {
        id: 'view-settings',
        category: 'Views',
        title: 'Runtimes & Config',
        subtitle: 'CLI adapters, squad roles & guardrails',
        keywords: 'settings preferences config',
        shortcut: `${modKey}4`,
        icon: Settings,
        run: () => setActiveView('settings'),
      },
    ];

    // Create actions (New Workspace merged into Create — no orphan 1-item group)
    if (activeWorkspace) {
      result.push(
        {
          id: 'action-new-task',
          category: 'Create',
          title: 'New Task',
          subtitle: activeWorkspace.name,
          keywords: 'add ticket issue card',
          icon: Plus,
          run: () => onNewTask(),
        },
        {
          id: 'action-new-patrol',
          category: 'Create',
          title: 'New Patrol',
          subtitle: activeWorkspace.name,
          keywords: 'add watchdog monitor trigger',
          icon: Plus,
          run: () => onNewPatrol(),
        },
      );
    }

    result.push({
      id: 'action-new-workspace',
      category: 'Create',
      title: 'New Workspace...',
      subtitle: 'Configure a Git repository squad',
      keywords: 'create repo project workspace',
      icon: Plus,
      run: () => setNewWorkspaceModalOpen(true),
    });

    // Jump to Pane & Pane Controls
    if (activeWorkspace) {
      const orderedPanes = activeWorkspace.panes
        .slice()
        .sort((a, b) => a.order - b.order);

      for (const pane of orderedPanes) {
        const rt = panes.find((p) => p.paneId === pane.id);
        const status = rt?.status ?? 'exited';
        const statusMeta = PANE_STATUS_META[status] ?? PANE_STATUS_META.exited;
        const roleMeta = ROLE_META[pane.role] ?? ROLE_META.custom;
        const tabSuffix = pane.tab?.trim() ? ` · ${pane.tab.trim()}` : '';

        result.push({
          id: `jump-pane-${pane.id}`,
          category: 'Jump to Pane',
          title: pane.name,
          subtitle: `${roleMeta.label} · ${pane.adapterId} · ${statusMeta.label}${tabSuffix}`,
          keywords: `jump pane ${pane.role} ${pane.name} ${pane.adapterId} ${pane.tab ?? ''} focus terminal`,
          icon: Terminal,
          statusDotClass: statusMeta.dotClass,
          run: () => jumpToPane(pane.id),
        });
      }

      for (const pane of orderedPanes) {
        const rt = panes.find((p) => p.paneId === pane.id);
        const status = rt?.status ?? 'exited';
        const statusMeta = PANE_STATUS_META[status] ?? PANE_STATUS_META.exited;
        const isRunning = status !== 'exited';

        if (!isRunning) {
          result.push({
            id: `start-pane-${pane.id}`,
            category: 'Pane Controls',
            title: `Start ${pane.name}`,
            subtitle: `${pane.adapterId} (${pane.role})`,
            keywords: `start pane ${pane.role} ${pane.name} launch boot`,
            icon: Play,
            statusDotClass: statusMeta.dotClass,
            run: () => void paneAction(pane.id, 'start'),
          });
        } else {
          result.push({
            id: `stop-pane-${pane.id}`,
            category: 'Pane Controls',
            title: `Stop ${pane.name}`,
            subtitle: `${pane.adapterId} (${pane.role})`,
            keywords: `stop pane ${pane.role} ${pane.name} halt kill`,
            icon: Square,
            statusDotClass: statusMeta.dotClass,
            run: () => void paneAction(pane.id, 'stop'),
          });
        }

        result.push({
          id: `restart-pane-${pane.id}`,
          category: 'Pane Controls',
          title: `Restart ${pane.name}`,
          subtitle: `${pane.adapterId} (${pane.role})`,
          keywords: `restart pane ${pane.role} ${pane.name} reboot reload`,
          icon: RotateCw,
          statusDotClass: statusMeta.dotClass,
          run: () => void paneAction(pane.id, 'restart'),
        });
      }
    }

    // Switch Workspace
    for (const ws of workspaces) {
      const isCurrent = ws.id === activeWorkspace?.id;
      result.push({
        id: `workspace-${ws.id}`,
        category: 'Switch Workspace',
        title: ws.name,
        subtitle: isCurrent ? `Current · ${ws.repoPath}` : ws.repoPath,
        keywords: `switch workspace repo project ${ws.defaultBranch}`,
        icon: FolderGit2,
        statusDotClass: isCurrent ? 'bg-[var(--accent)]' : undefined,
        run: () => void selectWorkspace(ws.id),
      });
    }

    // System & Appearance
    result.push(
      ...buildSystemPaletteItems({
        activeWorkspaceName: activeWorkspace?.name,
        theme,
        onRefreshWorkspace: () => void refreshActiveWorkspace(),
        onToggleTheme: () => toggleTheme(),
        onOpenShortcutsAbout: () => setShortcutsModalOpen(true),
      }),
    );

    return result;
  }, [
    activeWorkspace,
    workspaces,
    panes,
    theme,
    modKey,
    setActiveView,
    selectWorkspace,
    refreshActiveWorkspace,
    jumpToPane,
    paneAction,
    toggleTheme,
    setNewWorkspaceModalOpen,
    setShortcutsModalOpen,
    onNewTask,
    onNewPatrol,
  ]);

  const filtered = useMemo(() => {
    if (!query.trim()) return items;
    return items
      .map((item) => ({ item, score: scoreMatch(query, item) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.item);
  }, [items, query]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelectedIndex(0);
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `[data-palette-index="${selectedIndex}"]`,
    );
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [open, selectedIndex]);

  if (!open) return null;

  const executeItem = (item: PaletteItem | undefined) => {
    if (!item) return;
    onClose();
    item.run();
  };

  return (
    <div
      data-testid="command-palette"
      role="dialog"
      aria-modal="true"
      aria-label="Command Palette"
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 px-3 pt-[10vh] backdrop-blur-xs sm:px-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[76vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl">
        {/* Search Input */}
        <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
          <Search className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
          <input
            ref={inputRef}
            type="text"
            data-testid="command-palette-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                if (filtered.length > 0) {
                  setSelectedIndex((idx) => (idx + 1) % filtered.length);
                }
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                if (filtered.length > 0) {
                  setSelectedIndex((idx) => (idx - 1 + filtered.length) % filtered.length);
                }
              } else if (e.key === 'Enter') {
                e.preventDefault();
                executeItem(filtered[selectedIndex]);
              }
            }}
            placeholder="Type a command, view, workspace, or pane..."
            className="min-w-0 flex-1 bg-transparent text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
              aria-label="Clear search"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          <kbd className="font-mono-code hidden rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] leading-none text-[var(--text-muted)] sm:inline-block">
            Esc
          </kbd>
        </div>

        {/* High-density single-line results (~14 rows above the fold) */}
        <div ref={listRef} className="flex-1 overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-[var(--text-muted)]">
              No matching commands for &ldquo;{query}&rdquo;.
            </div>
          ) : (
            filtered.map((item, idx) => {
              const Icon = item.icon;
              const isSelected = idx === selectedIndex;
              const prevCategory = idx > 0 ? filtered[idx - 1].category : null;
              const showCategory = item.category !== prevCategory;

              return (
                <div key={item.id}>
                  {showCategory && (
                    <div
                      className={`px-2.5 pb-1 text-[10px] font-medium uppercase tracking-wider text-[var(--text-muted)] ${
                        idx === 0 ? 'pt-1' : 'pt-2.5'
                      }`}
                    >
                      {item.category}
                    </div>
                  )}
                  <button
                    type="button"
                    data-palette-index={idx}
                    data-testid={`command-item-${item.id}`}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => executeItem(item)}
                    className={`relative flex h-9 w-full items-center justify-between gap-2 rounded-md px-2.5 text-left transition ${
                      isSelected
                        ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/70'
                    }`}
                  >
                    {isSelected && (
                      <span
                        aria-hidden="true"
                        className="absolute bottom-1.5 left-0 top-1.5 w-[2px] rounded-r-full bg-[var(--accent)]"
                      />
                    )}
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <Icon
                        className={`h-3.5 w-3.5 shrink-0 ${
                          isSelected ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
                        }`}
                      />
                      {item.statusDotClass && (
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${item.statusDotClass}`}
                        />
                      )}
                      <span className="shrink-0 text-[12.5px] font-medium text-[var(--text-primary)]">
                        {renderHighlightedTitle(item.title, query)}
                      </span>
                      {item.subtitle && (
                        <span className="ml-2 min-w-0 truncate text-[11px] text-[var(--text-faint)]">
                          {item.subtitle}
                        </span>
                      )}
                    </div>
                    {item.shortcut && (
                      <kbd className="font-mono-code shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] leading-none text-[var(--text-muted)]">
                        {item.shortcut}
                      </kbd>
                    )}
                  </button>
                </div>
              );
            })
          )}
        </div>

        {/* Footer hints with 10px <kbd> keycaps + tabular-nums command count */}
        <div className="flex items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-rail)] px-3.5 py-1.5 text-[10px] text-[var(--text-muted)]">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <kbd className="font-mono-code inline-flex items-center justify-center rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.5 text-[10px] leading-none text-[var(--text-secondary)]">
                ↑
              </kbd>
              <kbd className="font-mono-code inline-flex items-center justify-center rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.5 text-[10px] leading-none text-[var(--text-secondary)]">
                ↓
              </kbd>
              <span>Navigate</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="font-mono-code inline-flex items-center justify-center rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.5 text-[10px] leading-none text-[var(--text-secondary)]">
                ↵
              </kbd>
              <span>Select</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="font-mono-code inline-flex items-center justify-center rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.5 text-[10px] leading-none text-[var(--text-secondary)]">
                Esc
              </kbd>
              <span>Close</span>
            </span>
          </div>
          <span className="font-mono-code tabular-nums">{filtered.length} commands</span>
        </div>
      </div>
    </div>
  );
}
