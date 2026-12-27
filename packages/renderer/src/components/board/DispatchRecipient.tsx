import { isPaneBlockedForAutomatedDelivery, type PaneConfig, type PaneRuntimeState, type WorkspaceConfig } from '@24hours/shared';
import { translate, useI18n, type Locale } from '../../i18n';
import { canReceiveTaskPrompt, dispatchNotice } from '../../utils/deliveries';
import { getPaneStatusLabel } from '../../utils/format';

export type DispatchRole = 'advisor' | 'dev' | 'none';
export type Recipient = Pick<PaneConfig, 'id' | 'workspaceId' | 'role' | 'adapterId'>;

export function matchesRecipient(pane: PaneConfig, selected: Recipient) {
  return pane.workspaceId === selected.workspaceId && pane.id === selected.id &&
    pane.role === selected.role && pane.adapterId === selected.adapterId;
}

/** Shared by single creation and batch retries. An explicit recipient never
 * follows a replacement pane, even when its name and role are identical. */
export function taskDispatchPlan(
  workspace: WorkspaceConfig | null | undefined,
  preferred: DispatchRole | null,
  recipient: Recipient | null,
  runtimes: readonly PaneRuntimeState[],
  locale: Locale,
) {
  const panes = workspace?.panes.filter(canReceiveTaskPrompt) ?? [];
  const manual = !panes.some(p => p.role === 'advisor' || p.role === 'dev') &&
    workspace?.panes.some(p => p.role === 'advisor' || p.role === 'dev');
  const firstAdvisor = panes.find(p => p.role === 'advisor');
  const firstDev = panes.find(p => p.role === 'dev');
  const defaultDispatchTarget = firstAdvisor ? 'advisor' : firstDev ? 'dev' : 'none';
  const explicit = preferred !== 'none' && recipient && recipient.workspaceId === workspace?.id ? recipient : null;
  const current = explicit && panes.find(p => matchesRecipient(p, explicit));
  const missing = Boolean(explicit && !current);
  const advisorPane = current?.role === 'advisor' ? current : firstAdvisor;
  const devPane = current?.role === 'dev' ? current : firstDev;
  let effectiveDispatchTarget: DispatchRole = preferred ?? defaultDispatchTarget;
  if (!explicit && effectiveDispatchTarget !== 'none' &&
      !(effectiveDispatchTarget === 'dev' ? devPane : advisorPane)) {
    effectiveDispatchTarget = defaultDispatchTarget;
  }
  const routes = {
    advisor: {
      pane: advisorPane,
      label: advisorPane && translate(locale, 'board.newTaskModal.dispatchAdvisor', { name: advisorPane.name }),
      hint: translate(locale, 'board.newTaskModal.advisorStartsInbox'),
    },
    dev: {
      pane: devPane,
      label: devPane && translate(locale, 'board.newTaskModal.dispatchDev', { name: devPane.name }),
      hint: translate(locale, 'board.newTaskModal.dispatchedStartsActive'),
    },
    none: {
      pane: undefined,
      label: translate(locale, 'board.newTaskModal.dispatchNone'),
      hint: translate(locale, 'board.newTaskModal.queueOnlyHint'),
    },
  };
  const activeRoute = routes[effectiveDispatchTarget];
  const notice = missing
    ? { blocked: true, hint: translate(locale, 'board.delivery.chooseAgain') }
    : manual ? { blocked: false, hint: translate(locale, 'board.delivery.manualShell') }
    : dispatchNotice(activeRoute.pane, runtimes, locale);
  return { candidates: panes.filter(p => p.role === effectiveDispatchTarget), advisorPane, devPane, defaultDispatchTarget, effectiveDispatchTarget, routes, activeRoute, missing, notice };
}

export function DispatchRecipient({ candidates, selected, runtimes, onSelect, disabled, testId, emptyChoice }: {
  candidates: readonly PaneConfig[];
  selected?: PaneConfig;
  runtimes: readonly PaneRuntimeState[];
  onSelect: (pane: PaneConfig) => void;
  disabled?: boolean;
  testId: string;
  emptyChoice?: { label: string; onChoose: () => void; hintId: string };
}) {
  const { locale, t } = useI18n();
  if (!candidates.length || (candidates.length === 1 && selected && !emptyChoice)) return null;
  return (
    <label className="flex min-w-0 max-w-full items-center gap-2 text-xs text-[var(--text-secondary)]">
      <span className="shrink-0">{t('board.delivery.recipient')}</span>
      <select data-testid={testId} value={selected?.id ?? ''} disabled={disabled} aria-describedby={emptyChoice?.hintId}
        onChange={event => {
          if (event.target.value === '') { emptyChoice?.onChoose(); return; }
          const chosen = candidates.find(p => p.id === event.target.value);
          if (chosen) onSelect(chosen);
        }}
        className="focus-ring min-h-8 min-w-0 flex-1 truncate rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[var(--text-primary)] disabled:opacity-65 pointer-coarse:min-h-[44px]">
        {emptyChoice ? <option value="">{emptyChoice.label}</option> :
          !selected && <option value="" disabled>{t('board.delivery.choose')}</option>}
        {candidates.map(pane => {
          const state = runtimes.find(rt => rt.paneId === pane.id);
          const duplicate = candidates.some(p => p.id !== pane.id && p.name === pane.name);
          return (
            <option key={pane.id} value={pane.id} disabled={Boolean(emptyChoice && state && isPaneBlockedForAutomatedDelivery(state.status))}>
              {pane.name}{duplicate ? ' · ' + pane.id.slice(-6) : ''} · {pane.adapterId}
              {state ? ' · ' + getPaneStatusLabel(state.status, locale) : ''}
            </option>
          );
        })}
      </select>
    </label>
  );
}
