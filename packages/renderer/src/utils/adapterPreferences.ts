import type { DetectedAdapter } from './format';

export const ADAPTER_PREFS_STORAGE_KEY = '24hours:adapterPrefs:v1' as const;

export interface AdapterPreferences {
  readonly pinnedIds: readonly string[];
  readonly orderIds: readonly string[];
  readonly hiddenIds: readonly string[];
}

export const DEFAULT_ADAPTER_PREFERENCES: AdapterPreferences = {
  pinnedIds: [],
  orderIds: [],
  hiddenIds: [],
};

function sanitizeIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function normalizeAdapterPreferences(raw: unknown): AdapterPreferences {
  if (!raw || typeof raw !== 'object') {
    return { pinnedIds: [], orderIds: [], hiddenIds: [] };
  }
  const obj = raw as Record<string, unknown>;
  const hiddenIds = sanitizeIdList(obj.hiddenIds);
  const hiddenSet = new Set(hiddenIds);
  const pinnedIds = sanitizeIdList(obj.pinnedIds).filter((id) => !hiddenSet.has(id));
  const orderIds = sanitizeIdList(obj.orderIds);
  return { pinnedIds, orderIds, hiddenIds };
}

function getSafeLocalStorage(): Storage | undefined {
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

export function loadAdapterPreferences(
  storage?: Pick<Storage, 'getItem'>,
): AdapterPreferences {
  const target = storage ?? getSafeLocalStorage();
  if (!target) return { pinnedIds: [], orderIds: [], hiddenIds: [] };
  try {
    const raw = target.getItem(ADAPTER_PREFS_STORAGE_KEY);
    if (!raw) return { pinnedIds: [], orderIds: [], hiddenIds: [] };
    return normalizeAdapterPreferences(JSON.parse(raw));
  } catch {
    return { pinnedIds: [], orderIds: [], hiddenIds: [] };
  }
}

export function saveAdapterPreferences(
  prefs: AdapterPreferences,
  storage?: Pick<Storage, 'setItem' | 'removeItem'>,
): void {
  const target = storage ?? getSafeLocalStorage();
  if (!target) return;
  try {
    if (!hasCustomAdapterPreferences(prefs)) {
      target.removeItem(ADAPTER_PREFS_STORAGE_KEY);
      return;
    }
    target.setItem(ADAPTER_PREFS_STORAGE_KEY, JSON.stringify(normalizeAdapterPreferences(prefs)));
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

export function hasCustomAdapterPreferences(prefs: AdapterPreferences): boolean {
  return prefs.pinnedIds.length > 0 || prefs.orderIds.length > 0 || prefs.hiddenIds.length > 0;
}

export function togglePinAdapterPreference(
  prefs: AdapterPreferences,
  adapterId: string,
): AdapterPreferences {
  const id = adapterId.trim();
  if (!id) return prefs;
  const isPinned = prefs.pinnedIds.includes(id);
  if (isPinned) {
    return normalizeAdapterPreferences({
      ...prefs,
      pinnedIds: prefs.pinnedIds.filter((item) => item !== id),
    });
  }
  return normalizeAdapterPreferences({
    ...prefs,
    pinnedIds: [...prefs.pinnedIds, id],
    hiddenIds: prefs.hiddenIds.filter((item) => item !== id),
  });
}

export function setAdapterHiddenPreference(
  prefs: AdapterPreferences,
  adapterId: string,
  hidden: boolean,
): AdapterPreferences {
  const id = adapterId.trim();
  if (!id) return prefs;
  if (hidden) {
    if (prefs.hiddenIds.includes(id)) return prefs;
    return normalizeAdapterPreferences({
      ...prefs,
      pinnedIds: prefs.pinnedIds.filter((item) => item !== id),
      hiddenIds: [...prefs.hiddenIds, id],
    });
  }
  if (!prefs.hiddenIds.includes(id)) return prefs;
  return normalizeAdapterPreferences({
    ...prefs,
    hiddenIds: prefs.hiddenIds.filter((item) => item !== id),
  });
}

export function moveAdapterOrderPreference(
  prefs: AdapterPreferences,
  adapterId: string,
  direction: 'up' | 'down',
  visibleGroupIds: readonly string[],
): AdapterPreferences {
  const id = adapterId.trim();
  if (!id) return prefs;
  const pinnedSet = new Set(prefs.pinnedIds);
  const isPinned = pinnedSet.has(id);

  if (isPinned) {
    const visiblePinned = visibleGroupIds.filter((item) => pinnedSet.has(item));
    const idx = visiblePinned.indexOf(id);
    const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (idx < 0 || swapIdx < 0 || swapIdx >= visiblePinned.length) return prefs;
    const neighborId = visiblePinned[swapIdx]!;
    const nextPinned = [...prefs.pinnedIds];
    const fromFull = nextPinned.indexOf(id);
    const toFull = nextPinned.indexOf(neighborId);
    if (fromFull < 0 || toFull < 0) return prefs;
    nextPinned[fromFull] = neighborId;
    nextPinned[toFull] = id;
    return normalizeAdapterPreferences({
      ...prefs,
      pinnedIds: nextPinned,
    });
  }

  const visibleUnpinned = visibleGroupIds.filter((item) => !pinnedSet.has(item));
  const idx = visibleUnpinned.indexOf(id);
  const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (idx < 0 || swapIdx < 0 || swapIdx >= visibleUnpinned.length) return prefs;

  const swappedVisible = [...visibleUnpinned];
  [swappedVisible[idx], swappedVisible[swapIdx]] = [swappedVisible[swapIdx]!, swappedVisible[idx]!];

  const remaining = prefs.orderIds.filter((item) => !swappedVisible.includes(item));
  return normalizeAdapterPreferences({
    ...prefs,
    orderIds: [...swappedVisible, ...remaining],
  });
}

export interface ArrangedAdapters {
  readonly active: readonly DetectedAdapter[];
  readonly undetected: readonly DetectedAdapter[];
  readonly hidden: readonly DetectedAdapter[];
  readonly pickerOrder: readonly DetectedAdapter[];
  readonly pinnedSet: ReadonlySet<string>;
  readonly hiddenSet: ReadonlySet<string>;
}

export function arrangeAdapters(
  adapters: readonly DetectedAdapter[],
  prefs: AdapterPreferences = DEFAULT_ADAPTER_PREFERENCES,
): ArrangedAdapters {
  const pinnedSet = new Set(prefs.pinnedIds);
  const hiddenSet = new Set(prefs.hiddenIds);
  const pinnedRank = new Map<string, number>();
  prefs.pinnedIds.forEach((id, idx) => pinnedRank.set(id, idx));
  const orderRank = new Map<string, number>();
  prefs.orderIds.forEach((id, idx) => orderRank.set(id, idx));
  const defaultRank = new Map<string, number>();
  adapters.forEach((adapter, idx) => defaultRank.set(adapter.id, idx));

  const compareWithinGroup = (a: DetectedAdapter, b: DetectedAdapter): number => {
    const aPinned = pinnedRank.get(a.id);
    const bPinned = pinnedRank.get(b.id);
    if (aPinned !== undefined && bPinned !== undefined) return aPinned - bPinned;
    if (aPinned !== undefined) return -1;
    if (bPinned !== undefined) return 1;

    const aOrder = orderRank.get(a.id);
    const bOrder = orderRank.get(b.id);
    if (aOrder !== undefined && bOrder !== undefined) return aOrder - bOrder;
    if (aOrder !== undefined) return -1;
    if (bOrder !== undefined) return 1;

    return (defaultRank.get(a.id) ?? 0) - (defaultRank.get(b.id) ?? 0);
  };

  const active: DetectedAdapter[] = [];
  const undetected: DetectedAdapter[] = [];
  const hidden: DetectedAdapter[] = [];

  for (const adapter of adapters) {
    if (hiddenSet.has(adapter.id)) {
      hidden.push(adapter);
    } else if (adapter.detected) {
      active.push(adapter);
    } else {
      undetected.push(adapter);
    }
  }

  active.sort(compareWithinGroup);
  undetected.sort(compareWithinGroup);
  hidden.sort((a, b) => {
    if (a.detected !== b.detected) return a.detected ? -1 : 1;
    return compareWithinGroup(a, b);
  });

  return {
    active,
    undetected,
    hidden,
    pickerOrder: [...active, ...undetected, ...hidden],
    pinnedSet,
    hiddenSet,
  };
}
