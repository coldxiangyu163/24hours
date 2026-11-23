import { useEffect, useMemo, useRef, useState } from 'react';
import {
  FolderGit2,
  Kanban,
  Moon,
  Play,
  Plus,
  Radar,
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

interface PaletteItem {
  id: string;
  category: string;
  title: string;
  subtitle?: string;
  keywords?: string;
  shortcut?: string;
  icon: typeof Terminal;
  accentClass?: string;
  run: () => void;
}

function scoreMatch(query: string, item: PaletteItem): number {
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
  const jumpToPane = useAppStore((s) => s.jumpToPane);
  const paneAction = useAppStore((s) => s.paneAction);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const setNewWorkspaceModalOpen = useAppStore((s) => s.setNewWorkspaceModalOpen);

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
        subtitle: 'Switch to persistent interactive PTY terminals',
        keywords: 'terminal shell view',
        shortcut: `${modKey}1`,
        icon: Terminal,
        run: () => setActiveView('panes'),
      },
      {
        id: 'view-board',
        category: 'Views',
        title: 'Kanban Board',
        subtitle: 'Switch to 5-column task workflow & merge gate',
        keywords: 'tasks board columns kanban',
        shortcut: `${modKey}2`,
        icon: Kanban,
        run: () => setActiveView('board'),
      },
      {
        id: 'view-patrols',
        category: 'Views',
        title: '24h Patrols',
        subtitle: 'Switch to quiet-by-default background loops',
        keywords: 'triggers cron monitors',
        shortcut: `${modKey}3`,
        icon: Radar,
        run: () => setActiveView('patrols'),
      },
      {
        id: 'view-settings',
        category: 'Views',
        title: 'Runtimes & Config',
        subtitle: 'Manage CLI adapters, squad roles, and guardrails',
        keywords: 'settings preferences config',
        shortcut: `${modKey}4`,
        icon: Settings,
        run: () => setActiveView('settings'),
      },
    ];

    // Create actions
    if (activeWorkspace) {
      result.push(
        {
          id: 'action-new-task',
          category: 'Create',
          title: 'New Task',
          subtitle: `Create a task in ${activeWorkspace.name}`,
          keywords: 'add ticket issue card',
          icon: Plus,
          accentClass: 'text-emerald-500',
          run: () => onNewTask(),
        },
        {
          id: 'action-new-patrol',
          category: 'Create',
          title: 'New Patrol',
          subtitle: `Create a 24h patrol trigger in ${activeWorkspace.name}`,
          keywords: 'add watchdog monitor trigger',
          icon: Plus,
          accentClass: 'text-emerald-500',
          run: () => onNewPatrol(),
        },
      );
    }

    result.push({
      id: 'action-new-workspace',
      category: 'Workspaces',
      title: 'New Workspace...',
      subtitle: 'Configure a new Git repository workspace',
      keywords: 'create repo project',
      icon: Plus,
      accentClass: 'text-emerald-500',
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
        const tabSuffix = pane.tab?.trim() ? ` · Tab: ${pane.tab.trim()}` : '';

        result.push({
          id: `jump-pane-${pane.id}`,
          category: 'Jump to Pane',
          title: `Jump to Pane: ${pane.name}`,
          subtitle: `${roleMeta.label} · ${pane.adapterId} · ${statusMeta.label}${tabSuffix}`,
          keywords: `${pane.role} ${pane.name} ${pane.adapterId} ${pane.tab ?? ''} focus terminal`,
          icon: Terminal,
          run: () => jumpToPane(pane.id),
        });
      }

      for (const pane of orderedPanes) {
        const rt = panes.find((p) => p.paneId === pane.id);
        const isRunning = (rt?.status ?? 'exited') !== 'exited';

        if (!isRunning) {
          result.push({
            id: `start-pane-${pane.id}`,
            category: 'Pane Controls',
            title: `Start Pane: ${pane.name}`,
            subtitle: `Launch ${pane.adapterId} (${pane.role})`,
            keywords: `${pane.role} ${pane.name} launch boot`,
            icon: Play,
            accentClass: 'text-emerald-500',
            run: () => void paneAction(pane.id, 'start'),
          });
        } else {
          result.push({
            id: `stop-pane-${pane.id}`,
            category: 'Pane Controls',
            title: `Stop Pane: ${pane.name}`,
            subtitle: `Stop running ${pane.adapterId} (${pane.role})`,
            keywords: `${pane.role} ${pane.name} halt kill`,
            icon: Square,
            accentClass: 'text-rose-500',
            run: () => void paneAction(pane.id, 'stop'),
          });
        }

        result.push({
          id: `restart-pane-${pane.id}`,
          category: 'Pane Controls',
          title: `Restart Pane: ${pane.name}`,
          subtitle: `Restart ${pane.adapterId} (${pane.role})`,
          keywords: `${pane.role} ${pane.name} reboot reload`,
          icon: RotateCw,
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
        title: `Switch Workspace: ${ws.name}${isCurrent ? ' (Current)' : ''}`,
        subtitle: ws.repoPath,
        keywords: `repo project ${ws.defaultBranch}`,
        icon: FolderGit2,
        accentClass: isCurrent ? 'text-emerald-500' : undefined,
        run: () => void selectWorkspace(ws.id),
      });
    }

    // Preferences
    result.push({
      id: 'action-toggle-theme',
      category: 'Appearance',
      title: `Toggle Theme (${theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'})`,
      subtitle: `Currently using ${theme} mode`,
      keywords: 'dark light mode theme appearance',
      icon: theme === 'dark' ? Sun : Moon,
      accentClass: theme === 'dark' ? 'text-amber-400' : 'text-indigo-500',
      run: () => toggleTheme(),
    });

    return result;
  }, [
    activeWorkspace,
    workspaces,
    panes,
    theme,
    modKey,
    setActiveView,
    selectWorkspace,
    jumpToPane,
    paneAction,
    toggleTheme,
    setNewWorkspaceModalOpen,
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
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/55 px-3 pt-[12vh] backdrop-blur-xs sm:px-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[72vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl">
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
            className="min-w-0 flex-1 bg-transparent text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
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
          <kbd className="font-mono-code hidden rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] sm:inline-block">
            ESC
          </kbd>
        </div>

        {/* Results */}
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
                    <div className="px-2.5 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)] first:pt-1">
                      {item.category}
                    </div>
                  )}
                  <button
                    type="button"
                    data-palette-index={idx}
                    data-testid={`command-item-${item.id}`}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => executeItem(item)}
                    className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition ${
                      isSelected
                        ? 'bg-emerald-500/12 text-[var(--text-primary)] ring-1 ring-emerald-500/35'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <Icon
                        className={`h-4 w-4 shrink-0 ${
                          item.accentClass ??
                          (isSelected ? 'text-emerald-500' : 'text-[var(--text-muted)]')
                        }`}
                      />
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-[var(--text-primary)]">
                          {item.title}
                        </div>
                        {item.subtitle && (
                          <div className="truncate text-[11px] text-[var(--text-muted)]">
                            {item.subtitle}
                          </div>
                        )}
                      </div>
                    </div>
                    {item.shortcut && (
                      <kbd className="font-mono-code shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                        {item.shortcut}
                      </kbd>
                    )}
                  </button>
                </div>
              );
            })
          )}
        </div>

        {/* Footer hints */}
        <div className="flex items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3.5 py-1.5 text-[10px] text-[var(--text-muted)]">
          <div className="flex items-center gap-3">
            <span>↑↓ Navigate</span>
            <span>↵ Select</span>
            <span>Esc Close</span>
          </div>
          <span>{filtered.length} commands</span>
        </div>
      </div>
    </div>
  );
}
