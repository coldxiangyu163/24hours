import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Cpu,
  Globe,
  ListChecks,
  Shield,
  Users,
} from 'lucide-react';
import { useAppStore } from '../../store/appStore';
import { AdaptersSection } from './AdaptersSection';
import { SquadSection } from './SquadSection';
import { GuardrailsSection } from './GuardrailsSection';
import { DaemonConnectionSection } from './DaemonConnectionSection';

type SettingsSectionId =
  | 'settings-squad'
  | 'settings-guardrails'
  | 'settings-verify'
  | 'settings-adapters'
  | 'settings-daemon';

interface NavEntry {
  id: SettingsSectionId;
  label: string;
  shortLabel: string;
  group: 'workspace' | 'environment';
  isSubItem?: boolean;
  icon: typeof Users;
}

export function SettingsView() {
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const adapters = useAppStore((s) => s.adapters);
  const health = useAppStore((s) => s.health);
  const wsStatus = useAppStore((s) => s.wsStatus);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const clickLockUntilRef = useRef<number>(0);

  const navEntries = useMemo<NavEntry[]>(() => {
    const items: NavEntry[] = [];
    if (activeWorkspace) {
      items.push(
        {
          id: 'settings-squad',
          label: 'Squad & Roles',
          shortLabel: 'Squad',
          group: 'workspace',
          icon: Users,
        },
        {
          id: 'settings-guardrails',
          label: 'Guardrails & Policy',
          shortLabel: 'Guardrails',
          group: 'workspace',
          icon: Shield,
        },
        {
          id: 'settings-verify',
          label: 'Verify Commands',
          shortLabel: 'Verify',
          group: 'workspace',
          isSubItem: true,
          icon: ListChecks,
        },
      );
    }
    items.push(
      {
        id: 'settings-adapters',
        label: 'Local Agent CLIs',
        shortLabel: 'Local CLIs',
        group: 'environment',
        icon: Cpu,
      },
      {
        id: 'settings-daemon',
        label: 'Remote Access & Daemon',
        shortLabel: 'Remote Access',
        group: 'environment',
        icon: Globe,
      },
    );
    return items;
  }, [activeWorkspace]);

  const sectionIds = useMemo(() => navEntries.map((item) => item.id), [navEntries]);

  const [activeSectionId, setActiveSectionId] = useState<SettingsSectionId>(
    () => sectionIds[0] ?? 'settings-adapters',
  );

  useEffect(() => {
    if (!sectionIds.includes(activeSectionId)) {
      setActiveSectionId(sectionIds[0] ?? 'settings-adapters');
    }
  }, [sectionIds, activeSectionId]);

  const updateActiveFromScroll = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container || sectionIds.length === 0) return;
    if (Date.now() < clickLockUntilRef.current) return;

    const { scrollTop, clientHeight, scrollHeight } = container;
    if (scrollTop > 0 && scrollTop + clientHeight >= scrollHeight - 24) {
      const lastId = sectionIds[sectionIds.length - 1];
      if (lastId) setActiveSectionId(lastId);
      return;
    }

    const containerTop = container.getBoundingClientRect().top;
    const activationOffset = 104;
    let current: SettingsSectionId = sectionIds[0];

    for (const id of sectionIds) {
      const el = document.getElementById(id);
      if (!el) continue;
      const relativeTop = el.getBoundingClientRect().top - containerTop;
      if (relativeTop <= activationOffset) {
        current = id;
      }
    }

    setActiveSectionId(current);
  }, [sectionIds]);

  const scrollToSectionElement = useCallback(
    (el: HTMLElement, behavior: ScrollBehavior) => {
      const container = scrollContainerRef.current;
      if (!container) return;
      const offset = window.innerWidth >= 1024 ? 24 : 56;
      const top =
        el.getBoundingClientRect().top -
        container.getBoundingClientRect().top +
        container.scrollTop -
        offset;
      container.scrollTo({ top: Math.max(0, top), behavior });
    },
    [],
  );

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    let rafId: number | null = null;
    const handleScroll = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        updateActiveFromScroll();
      });
    };

    container.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('resize', handleScroll, { passive: true });

    // Respect initial URL hash if targeting a known settings section
    const hash = window.location.hash.replace(/^#/, '') as SettingsSectionId;
    if (sectionIds.includes(hash)) {
      const target = document.getElementById(hash);
      if (target) {
        setActiveSectionId(hash);
        scrollToSectionElement(target, 'auto');
      }
    } else {
      updateActiveFromScroll();
    }

    return () => {
      container.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', handleScroll);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [sectionIds, updateActiveFromScroll, scrollToSectionElement]);

  const jumpToSection = (id: SettingsSectionId) => {
    setActiveSectionId(id);
    clickLockUntilRef.current = Date.now() + 500;
    const el = document.getElementById(id);
    if (el) {
      scrollToSectionElement(el, 'smooth');
    }
  };

  const detectedCount = adapters.filter((a) => a.detected).length;
  const paneCount = activeWorkspace?.panes.length ?? 0;
  const verifyCount = activeWorkspace?.verifyCommands.length ?? 0;
  const isOnline = Boolean(health?.ok);
  const isWsLive = wsStatus === 'connected';

  const workspaceNavItems = navEntries.filter((item) => item.group === 'workspace');
  const environmentNavItems = navEntries.filter((item) => item.group === 'environment');

  const renderBadge = (id: SettingsSectionId) => {
    if (id === 'settings-squad') {
      return (
        <span className="font-mono-code tabular-nums shrink-0 rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-[var(--text-muted)]">
          {paneCount}
        </span>
      );
    }
    if (id === 'settings-verify' && verifyCount > 0) {
      return (
        <span className="font-mono-code tabular-nums shrink-0 text-[10px] text-[var(--text-faint)]">
          {verifyCount}
        </span>
      );
    }
    if (id === 'settings-adapters') {
      return (
        <span className="font-mono-code tabular-nums shrink-0 text-[10px] text-[var(--text-muted)]">
          {detectedCount}/{adapters.length}
        </span>
      );
    }
    if (id === 'settings-daemon') {
      return (
        <span
          aria-label={isOnline ? (isWsLive ? 'Daemon live' : 'Daemon reconnecting') : 'Daemon offline'}
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
            isOnline && isWsLive
              ? 'bg-emerald-500'
              : isOnline
                ? 'bg-amber-500 animate-pulse'
                : 'bg-rose-500'
          }`}
        />
      );
    }
    return null;
  };

  const renderRailButton = (item: NavEntry) => {
    const Icon = item.icon;
    const active = activeSectionId === item.id;
    return (
      <button
        key={item.id}
        type="button"
        onClick={() => jumpToSection(item.id)}
        aria-current={active ? 'location' : undefined}
        className={`group relative flex w-full items-center justify-between gap-2 rounded-md py-1.5 text-left text-xs transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 ${
          item.isSubItem ? 'pl-7 pr-2' : 'px-2.5'
        } ${
          active
            ? 'bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)]'
            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/65 hover:text-[var(--text-primary)]'
        }`}
      >
        {active && (
          <span
            aria-hidden="true"
            className="absolute bottom-1.5 left-0 top-1.5 w-[2px] rounded-r-full bg-[var(--accent)]"
          />
        )}
        <span className="flex min-w-0 items-center gap-2">
          {!item.isSubItem && (
            <Icon
              className={`h-3.5 w-3.5 shrink-0 ${
                active
                  ? 'text-[var(--text-primary)]'
                  : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
              }`}
            />
          )}
          <span className={`truncate ${item.isSubItem ? 'text-[11px]' : ''}`}>
            {item.label}
          </span>
        </span>
        {renderBadge(item.id)}
      </button>
    );
  };

  return (
    <div
      ref={scrollContainerRef}
      data-testid="settings-view"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto"
    >
      {/* Compact sticky top pills on < lg viewports */}
      <div className="sticky top-0 z-20 border-b border-[var(--border-subtle)] bg-[var(--bg-app)]/95 px-4 py-2 backdrop-blur-xs sm:px-6 lg:hidden">
        <div className="mx-auto flex max-w-4xl items-center gap-1.5 overflow-x-auto">
          {navEntries.map((item) => {
            const active = activeSectionId === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => jumpToSection(item.id)}
                aria-current={active ? 'location' : undefined}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] transition ${
                  active
                    ? 'border-[var(--border-default)] bg-[var(--bg-surface)] font-medium text-[var(--text-primary)]'
                    : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
                }`}
              >
                <span>{item.shortLabel}</span>
                {item.id === 'settings-squad' && (
                  <span className="font-mono-code tabular-nums text-[10px] text-[var(--text-muted)]">
                    {paneCount}
                  </span>
                )}
                {item.id === 'settings-adapters' && (
                  <span className="font-mono-code tabular-nums text-[10px] text-[var(--text-muted)]">
                    {detectedCount}/{adapters.length}
                  </span>
                )}
                {item.id === 'settings-daemon' && (
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      isOnline && isWsLive
                        ? 'bg-emerald-500'
                        : isOnline
                          ? 'bg-amber-500'
                          : 'bg-rose-500'
                    }`}
                  />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Main 2-column settings layout */}
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-6 sm:px-6 lg:flex-row lg:items-start lg:gap-10 lg:py-7">
        {/* Left sticky sub-nav on desktop */}
        <aside
          aria-label="Settings sections"
          className="sticky top-6 hidden w-52 shrink-0 self-start pt-1 lg:block"
        >
          <div className="mb-4 px-2.5">
            <h2 className="text-[13px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
              Runtimes &amp; Config
            </h2>
            <p className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
              {activeWorkspace ? activeWorkspace.name : 'Local daemon & CLIs'}
            </p>
          </div>

          <nav className="space-y-5">
            {workspaceNavItems.length > 0 && (
              <div className="space-y-0.5">
                <div className="px-2.5 pb-1 text-[10px] font-medium uppercase tracking-wider text-[var(--text-faint)]">
                  Workspace
                </div>
                {workspaceNavItems.map(renderRailButton)}
              </div>
            )}

            <div className="space-y-0.5">
              <div className="px-2.5 pb-1 text-[10px] font-medium uppercase tracking-wider text-[var(--text-faint)]">
                Environment
              </div>
              {environmentNavItems.map(renderRailButton)}
            </div>
          </nav>
        </aside>

        {/* Right open typographic content column — Workspace first, Environment below */}
        <div className="min-w-0 max-w-4xl flex-1 space-y-8">
          {activeWorkspace && (
            <div className="border-b border-[var(--border-subtle)] pb-8">
              <SquadSection />
            </div>
          )}

          {activeWorkspace && (
            <div className="border-b border-[var(--border-subtle)] pb-8">
              <GuardrailsSection />
            </div>
          )}

          <div className="border-b border-[var(--border-subtle)] pb-8">
            <AdaptersSection />
          </div>

          <div className="pb-6">
            <DaemonConnectionSection />
          </div>
        </div>
      </div>
    </div>
  );
}
