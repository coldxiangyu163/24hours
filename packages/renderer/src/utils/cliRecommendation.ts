import type { SquadTemplate } from '@24hours/shared';
import {
  DEFAULT_ADAPTER_PREFERENCES,
  arrangeAdapters,
  type AdapterPreferences,
} from './adapterPreferences';
import type { DetectedAdapter } from './format';

export type TemplatePaneDraft = SquadTemplate['panes'][number];

export type CliRecommendationStrategy =
  | 'unscanned'
  | 'heterogeneous'
  | 'single_cli'
  | 'single_role'
  | 'shell_fallback';

export interface SquadCliRecommendation {
  readonly panes: readonly TemplatePaneDraft[];
  readonly strategy: CliRecommendationStrategy;
  readonly detectedAgentIds: readonly string[];
  readonly uniqueAssignedAgentIds: readonly string[];
}

function withResolvedAdapter(
  pane: TemplatePaneDraft,
  adapterId: string,
): TemplatePaneDraft {
  if (adapterId === 'shell') {
    return pane.model === undefined && pane.adapterId === 'shell'
      ? pane
      : { ...pane, adapterId: 'shell', model: undefined };
  }
  if (pane.adapterId === adapterId) {
    return pane;
  }
  return { ...pane, adapterId, model: undefined };
}

function selectReviewAdapter(
  candidates: readonly string[],
  devAdapterIds: ReadonlySet<string>,
  reviewAdapterIds: ReadonlySet<string>,
): string {
  // Tier 1: distinct from both Dev and earlier Review panes (ideal for single & dual review)
  const distinctAll = candidates.find(
    (id) => !devAdapterIds.has(id) && !reviewAdapterIds.has(id),
  );
  if (distinctAll) return distinctAll;

  // Tier 2: distinct from Dev (e.g. dual review when 2 local CLIs are detected)
  const distinctFromDev = candidates.find((id) => !devAdapterIds.has(id));
  if (distinctFromDev) return distinctFromDev;

  // Tier 3: distinct from earlier Review panes
  const distinctFromReview = candidates.find((id) => !reviewAdapterIds.has(id));
  if (distinctFromReview) return distinctFromReview;

  return candidates[0]!;
}

/**
 * Recommends role-to-CLI assignments for a squad template based on locally detected
 * non-shell CLIs while respecting user `adapterPreferences` (pinned, custom order, hidden):
 * - >= 2 detected non-shell CLIs: assigns heterogeneous CLIs across Dev and Review
 *   (and across Review A / Review B when >= 3 CLIs are available).
 * - 1 detected non-shell CLI: reuses it cleanly across non-shell roles.
 * - 0 detected non-shell CLIs: gracefully falls back to `shell`.
 * - Explicit `shell` template slots are always preserved.
 */
export function recommendSquadPaneAdapters(
  templatePanes: readonly TemplatePaneDraft[],
  adapters: readonly DetectedAdapter[],
  preferences: AdapterPreferences = DEFAULT_ADAPTER_PREFERENCES,
): SquadCliRecommendation {
  if (templatePanes.length === 0 || adapters.length === 0) {
    return {
      panes: templatePanes.map((pane) =>
        pane.adapterId === 'shell' && pane.model !== undefined
          ? { ...pane, model: undefined }
          : pane,
      ),
      strategy: 'unscanned',
      detectedAgentIds: [],
      uniqueAssignedAgentIds: [],
    };
  }

  const arranged = arrangeAdapters(adapters, preferences);
  const detectedAgents = arranged.active.filter((adapter) => adapter.id !== 'shell');
  const detectedAgentIds = detectedAgents.map((adapter) => adapter.id);
  const detectedAgentSet = new Set(detectedAgentIds);

  const nonShellTemplateCount = templatePanes.filter(
    (pane) => pane.adapterId !== 'shell',
  ).length;

  if (nonShellTemplateCount === 0) {
    return {
      panes: templatePanes.map((pane) => withResolvedAdapter(pane, 'shell')),
      strategy: 'unscanned',
      detectedAgentIds,
      uniqueAssignedAgentIds: [],
    };
  }

  // 0 non-shell CLIs available -> gracefully fall back to Interactive Shell
  if (detectedAgents.length === 0) {
    return {
      panes: templatePanes.map((pane) => withResolvedAdapter(pane, 'shell')),
      strategy: 'shell_fallback',
      detectedAgentIds: [],
      uniqueAssignedAgentIds: [],
    };
  }

  // Exactly 1 non-shell CLI available -> reuse across all non-shell roles
  if (detectedAgents.length === 1) {
    const onlyId = detectedAgents[0]!.id;
    const panes = templatePanes.map((pane) =>
      pane.adapterId === 'shell'
        ? withResolvedAdapter(pane, 'shell')
        : withResolvedAdapter(pane, onlyId),
    );
    return {
      panes,
      strategy: nonShellTemplateCount > 1 ? 'single_cli' : 'single_role',
      detectedAgentIds,
      uniqueAssignedAgentIds: [onlyId],
    };
  }

  // >= 2 non-shell CLIs available -> heterogeneous Dev / Review assignment
  const hasCustomRanking =
    preferences.pinnedIds.length > 0 || preferences.orderIds.length > 0;
  const assigned = new Array<TemplatePaneDraft>(templatePanes.length);
  const devAdapterIds = new Set<string>();
  const reviewAdapterIds = new Set<string>();

  // Pass 0: lock explicit shell slots
  templatePanes.forEach((pane, idx) => {
    if (pane.adapterId === 'shell') {
      assigned[idx] = withResolvedAdapter(pane, 'shell');
    }
  });

  // Pass 1: assign Dev panes
  templatePanes.forEach((pane, idx) => {
    if (assigned[idx] || pane.role !== 'dev') return;
    const chosenId =
      !hasCustomRanking && detectedAgentSet.has(pane.adapterId)
        ? pane.adapterId
        : detectedAgentIds[0]!;
    assigned[idx] = withResolvedAdapter(pane, chosenId);
    devAdapterIds.add(chosenId);
  });

  // Pass 2: assign Review panes with heterogeneity priority (Dev != Review, Review A != Review B)
  templatePanes.forEach((pane, idx) => {
    if (assigned[idx] || pane.role !== 'review') return;
    const preferredOrder =
      !hasCustomRanking && detectedAgentSet.has(pane.adapterId)
        ? [pane.adapterId, ...detectedAgentIds.filter((id) => id !== pane.adapterId)]
        : detectedAgentIds;
    const chosenId = selectReviewAdapter(
      preferredOrder,
      devAdapterIds,
      reviewAdapterIds,
    );
    assigned[idx] = withResolvedAdapter(pane, chosenId);
    reviewAdapterIds.add(chosenId);
  });

  // Pass 3: assign Advisor and Custom panes
  templatePanes.forEach((pane, idx) => {
    if (assigned[idx]) return;
    let chosenId: string;
    if (!hasCustomRanking && detectedAgentSet.has(pane.adapterId)) {
      chosenId = pane.adapterId;
    } else if (!hasCustomRanking && pane.role === 'advisor') {
      const advisorPreferred = detectedAgents.find((adapter) =>
        adapter.recommendedRoles?.includes('advisor'),
      );
      chosenId = advisorPreferred?.id ?? detectedAgentIds[0]!;
    } else {
      chosenId = detectedAgentIds[0]!;
    }
    assigned[idx] = withResolvedAdapter(pane, chosenId);
  });

  const uniqueAssignedSet = new Set<string>();
  for (const pane of assigned) {
    if (pane.adapterId !== 'shell') {
      uniqueAssignedSet.add(pane.adapterId);
    }
  }
  const uniqueAssignedAgentIds = [...uniqueAssignedSet];

  const hasHeterogeneousDevReview =
    (devAdapterIds.size > 0 &&
      reviewAdapterIds.size > 0 &&
      [...reviewAdapterIds].some((id) => !devAdapterIds.has(id))) ||
    reviewAdapterIds.size >= 2;

  const strategy: CliRecommendationStrategy = hasHeterogeneousDevReview
    ? 'heterogeneous'
    : nonShellTemplateCount > 1 && uniqueAssignedAgentIds.length === 1
      ? 'single_cli'
      : 'single_role';

  return {
    panes: assigned,
    strategy,
    detectedAgentIds,
    uniqueAssignedAgentIds,
  };
}
