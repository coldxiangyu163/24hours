import { useEffect } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import {
  API_ROUTES,
  APP_NAME,
  APP_VERSION,
  DEFAULT_SQUAD_TEMPLATE,
  KANBAN_COLUMN_META,
  KANBAN_COLUMNS,
  type DaemonHealth,
} from '@24hours/shared';
import { useAppStore } from './store/appStore';

// Re-export xterm constructors check to ensure toolchain bundling stays verified on skeleton builds.
export const XTERM_PLUGINS_READY = Boolean(Terminal && FitAddon && WebLinksAddon);

export function App() {
  const daemonUrl = useAppStore((s) => s.daemonUrl);
  const health = useAppStore((s) => s.health);
  const setHealth = useAppStore((s) => s.setHealth);

  useEffect(() => {
    let cancelled = false;
    fetch(`${daemonUrl}${API_ROUTES.HEALTH}`)
      .then((res) => (res.ok ? (res.json() as Promise<DaemonHealth>) : null))
      .then((data) => {
        if (!cancelled) setHealth(data);
      })
      .catch(() => {
        if (!cancelled) setHealth(null);
      });
    return () => {
      cancelled = true;
    };
  }, [daemonUrl, setHealth]);

  return (
    <div className="flex h-full flex-col bg-zinc-950 text-zinc-100">
      <header className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
        <div className="flex items-center gap-3">
          <span className="text-base font-semibold tracking-tight">{APP_NAME}</span>
          <span className="rounded bg-zinc-800 px-2 py-0.5 text-xs text-zinc-400">
            v{APP_VERSION}
          </span>
        </div>
        <div className="flex items-center gap-2 text-xs text-zinc-400">
          <span
            className={`inline-block h-2 w-2 rounded-full ${
              health?.ok ? 'bg-emerald-400' : 'bg-amber-400'
            }`}
          />
          <span>{health?.ok ? `Daemon online (${daemonUrl})` : `Daemon offline (${daemonUrl})`}</span>
        </div>
      </header>

      <main className="flex flex-1 flex-col gap-6 p-6">
        <section>
          <h2 className="mb-3 text-xs font-medium uppercase tracking-wider text-zinc-400">
            Default 3-Pane Squad
          </h2>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            {DEFAULT_SQUAD_TEMPLATE.panes.map((pane) => (
              <div
                key={pane.name}
                className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-4"
              >
                <div className="flex items-center justify-between">
                  <span className="font-medium text-zinc-100">{pane.name}</span>
                  <span className="rounded bg-zinc-800 px-2 py-0.5 text-xs text-zinc-300">
                    {pane.role} · {pane.adapterId}
                  </span>
                </div>
                <p className="mt-2 text-xs text-zinc-400">{pane.permissionScope}</p>
              </div>
            ))}
          </div>
        </section>

        <section className="flex-1">
          <h2 className="mb-3 text-xs font-medium uppercase tracking-wider text-zinc-400">
            5-State Kanban
          </h2>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-5">
            {KANBAN_COLUMNS.map((col) => (
              <div
                key={col}
                className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-3"
              >
                <div className="text-sm font-medium text-zinc-200">
                  {KANBAN_COLUMN_META[col].label}
                </div>
                <p className="mt-1 text-xs text-zinc-500">
                  {KANBAN_COLUMN_META[col].description}
                </p>
              </div>
            ))}
          </div>
        </section>
      </main>
    </div>
  );
}
