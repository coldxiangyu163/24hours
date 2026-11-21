import {
  Columns2,
  Columns3,
  LayoutGrid,
  Minimize2,
  PanelRight,
  Play,
  Plus,
  Square,
} from 'lucide-react';
import { DEFAULT_DRAFT_WAIT_MS } from '@24hours/shared';
import { useAppStore, type PaneLayoutMode } from '../../store/appStore';
import { PaneCard } from './PaneCard';
import { QuickHandoffBar } from './QuickHandoffBar';

interface PanesViewProps {
  nowMs: number;
}

const LAYOUT_OPTIONS: Array<{
  id: PaneLayoutMode;
  label: string;
  icon: typeof PanelRight;
}> = [
  { id: 'autopilot', label: '3-Pane Autopilot', icon: PanelRight },
  { id: 'split3', label: '3-Col Split', icon: Columns3 },
  { id: 'split2', label: '2-Pane Split', icon: Columns2 },
  { id: 'grid', label: 'Grid', icon: LayoutGrid },
];

export function PanesView({ nowMs }: PanesViewProps) {
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const panes = useAppStore((s) => s.panes);
  const paneLayout = useAppStore((s) => s.paneLayout);
  const setPaneLayout = useAppStore((s) => s.setPaneLayout);
  const focusedPaneId = useAppStore((s) => s.focusedPaneId);
  const maximizedPaneId = useAppStore((s) => s.maximizedPaneId);
  const focusPane = useAppStore((s) => s.focusPane);
  const toggleMaximizePane = useAppStore((s) => s.toggleMaximizePane);
  const paneAction = useAppStore((s) => s.paneAction);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const setQuickSendTargetPaneId = useAppStore((s) => s.setQuickSendTargetPaneId);

  if (!activeWorkspace) return null;

  const orderedConfigs = activeWorkspace.panes
    .slice()
    .sort((a, b) => a.order - b.order);

  const draftWaitMs = activeWorkspace.draftWaitMs ?? DEFAULT_DRAFT_WAIT_MS;
  const runtimeMap = new Map(panes.map((p) => [p.paneId, p]));

  const visibleConfigs = maximizedPaneId
    ? orderedConfigs.filter((c) => c.id === maximizedPaneId)
    : orderedConfigs;

  const handleStartAll = async () => {
    await Promise.all(
      orderedConfigs.map((c) => {
        const rt = runtimeMap.get(c.id);
        if (!rt || rt.status === 'exited') {
          return paneAction(c.id, 'start');
        }
        return Promise.resolve();
      }),
    );
  };

  const handleStopAll = async () => {
    await Promise.all(
      orderedConfigs.map((c) => {
        const rt = runtimeMap.get(c.id);
        if (rt && rt.status !== 'exited') {
          return paneAction(c.id, 'stop');
        }
        return Promise.resolve();
      }),
    );
  };

  const renderGrid = () => {
    if (visibleConfigs.length === 0) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-[var(--border-strong)] p-8 text-center">
          <p className="text-sm font-medium text-[var(--text-primary)]">
            No panes in this workspace
          </p>
          <p className="text-xs text-[var(--text-muted)]">
            Add interactive Dev, Review, or Advisor panes in Runtimes & Config.
          </p>
          <button
            type="button"
            onClick={() => setActiveView('settings')}
            className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Configure Squad</span>
          </button>
        </div>
      );
    }

    if (maximizedPaneId || visibleConfigs.length === 1) {
      const cfg = visibleConfigs[0];
      return (
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-2">
          <PaneCard
            config={cfg}
            runtime={runtimeMap.get(cfg.id)}
            draftWaitMs={draftWaitMs}
            nowMs={nowMs}
            isFocused={focusedPaneId === cfg.id}
            isMaximized={Boolean(maximizedPaneId)}
            onFocus={() => focusPane(cfg.id, false)}
            onQuickSend={() => setQuickSendTargetPaneId(cfg.id)}
          />
        </div>
      );
    }

    // 3-Pane Autopilot (2+1 split: Dev left 56%, Review + Advisor stacked right 44%)
    if (paneLayout === 'autopilot' && visibleConfigs.length === 3) {
      const [primary, ...secondary] = visibleConfigs;
      return (
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-2 lg:grid-cols-12">
          <div className="flex min-h-0 flex-col lg:col-span-7">
            <PaneCard
              config={primary}
              runtime={runtimeMap.get(primary.id)}
              draftWaitMs={draftWaitMs}
              nowMs={nowMs}
              isFocused={focusedPaneId === primary.id}
              isMaximized={false}
              onFocus={() => focusPane(primary.id, false)}
              onQuickSend={() => setQuickSendTargetPaneId(primary.id)}
            />
          </div>
          <div className="grid min-h-0 grid-rows-2 gap-2 lg:col-span-5">
            {secondary.map((cfg) => (
              <PaneCard
                key={cfg.id}
                config={cfg}
                runtime={runtimeMap.get(cfg.id)}
                draftWaitMs={draftWaitMs}
                nowMs={nowMs}
                isFocused={focusedPaneId === cfg.id}
                isMaximized={false}
                onFocus={() => focusPane(cfg.id, false)}
                onQuickSend={() => setQuickSendTargetPaneId(cfg.id)}
              />
            ))}
          </div>
        </div>
      );
    }

    const gridColsClass =
      paneLayout === 'split3'
        ? 'grid-cols-1 lg:grid-cols-3'
        : paneLayout === 'split2'
          ? 'grid-cols-1 md:grid-cols-2'
          : visibleConfigs.length === 2
            ? 'grid-cols-1 md:grid-cols-2'
            : 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3';

    return (
      <div className={`grid min-h-0 flex-1 gap-2 ${gridColsClass}`}>
        {visibleConfigs.map((cfg) => (
          <PaneCard
            key={cfg.id}
            config={cfg}
            runtime={runtimeMap.get(cfg.id)}
            draftWaitMs={draftWaitMs}
            nowMs={nowMs}
            isFocused={focusedPaneId === cfg.id}
            isMaximized={false}
            onFocus={() => focusPane(cfg.id, false)}
            onQuickSend={() => setQuickSendTargetPaneId(cfg.id)}
          />
        ))}
      </div>
    );
  };

  return (
    <div data-testid="panes-view" className="flex min-h-0 flex-1 flex-col">
      {/* Sub-toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-1.5">
        <div className="flex items-center gap-1">
          {LAYOUT_OPTIONS.map((opt) => {
            const Icon = opt.icon;
            const active = !maximizedPaneId && paneLayout === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                data-testid={`layout-${opt.id}`}
                onClick={() => setPaneLayout(opt.id)}
                className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium transition ${
                  active
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs ring-1 ring-[var(--border-strong)]'
                    : 'text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">{opt.label}</span>
              </button>
            );
          })}

          {maximizedPaneId && (
            <button
              type="button"
              onClick={() => toggleMaximizePane(maximizedPaneId)}
              className="ml-1 inline-flex items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/12 px-2 py-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
            >
              <Minimize2 className="h-3 w-3" />
              <span>Exit Focus</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="start-all-panes"
            onClick={() => void handleStartAll()}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-emerald-600 hover:border-emerald-500/40 dark:text-emerald-400"
          >
            <Play className="h-3 w-3" />
            <span>Start All</span>
          </button>
          <button
            type="button"
            data-testid="stop-all-panes"
            onClick={() => void handleStopAll()}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-rose-500/40 hover:text-rose-500"
          >
            <Square className="h-3 w-3" />
            <span>Stop All</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveView('settings')}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <Plus className="h-3 w-3" />
            <span className="hidden sm:inline">Manage Squad</span>
          </button>
        </div>
      </div>

      {/* Live Terminal Panes Area */}
      <div className="flex min-h-0 flex-1 flex-col p-2">{renderGrid()}</div>

      {/* Quick Handoff & Live Activity Bar */}
      <QuickHandoffBar />
    </div>
  );
}
