import { createSafeStorageAdapter, getBrowserLocalStorage } from "../lib/storageFacade";

export const DEFAULT_RIGHT_PANEL_ACTIVITY_ORDER = [
  "session-assets",
  "pull-requests",
  "diff",
  "files",
  "terminal",
  "preview",
  "mobile-simulator",
  "side-chat",
] as const;

export type RightPanelActivityItemId = (typeof DEFAULT_RIGHT_PANEL_ACTIVITY_ORDER)[number];

export const RIGHT_PANEL_ACTIVITY_ORDER_STORAGE_KEY = "prismux.rightPanel.activityOrder.v5";
const LEGACY_RIGHT_PANEL_ACTIVITY_ORDER_STORAGE_KEYS = [
  "prismux.rightPanel.activityOrder.v4",
  "prismux.rightPanel.activityOrder.v3",
  "prismux.rightPanel.activityOrder.v2",
  "prismux.rightPanel.activityOrder.v1",
] as const;

const LEGACY_DEFAULT_ACTIVITY_ORDERS: ReadonlyArray<readonly string[]> = [
  ["pull-requests", "diff", "files", "terminal", "preview", "mobile-simulator", "side-chat"],
  [
    "pull-request",
    "diff",
    "files",
    "terminal",
    "side-chat",
    "preview",
    "mobile-simulator",
    "pull-requests",
    "wallpaper",
  ],
  ["diff", "files", "terminal", "preview", "mobile-simulator", "wallpaper"],
  ["mobile-simulator", "preview", "wallpaper", "diff", "terminal", "device", "files"],
  ["mobile-simulator", "preview", "wallpaper", "diff", "terminal", "devices", "files"],
  ["mobile-simulator", "preview", "wallpaper", "diff", "terminal", "files"],
];

function isLegacyDefaultActivityOrder(items: readonly string[]): boolean {
  return LEGACY_DEFAULT_ACTIVITY_ORDERS.some(
    (legacy) =>
      legacy.length === items.length && legacy.every((value, index) => items[index] === value),
  );
}

export interface ActivityOrderStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function getDefaultActivityStorage(): ActivityOrderStorageLike | null {
  const storage = getBrowserLocalStorage();
  if (!storage) return null;
  const safe = createSafeStorageAdapter(storage);
  return {
    getItem: (key) => {
      const value = safe.getItem(key);
      return typeof value === "string" ? value : null;
    },
    setItem: (key, value) => {
      safe.setItem(key, value);
    },
  };
}

export function normalizeRightPanelActivityOrder(raw: unknown): RightPanelActivityItemId[] {
  const validSet = new Set<string>(DEFAULT_RIGHT_PANEL_ACTIVITY_ORDER);
  if (Array.isArray(raw)) {
    const rawStrings = raw.filter((item): item is string => typeof item === "string");
    if (isLegacyDefaultActivityOrder(rawStrings)) {
      return [...DEFAULT_RIGHT_PANEL_ACTIVITY_ORDER];
    }
  }
  const next: RightPanelActivityItemId[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (
        typeof item === "string" &&
        item !== "pull-request" &&
        item !== "wallpaper" &&
        item !== "device" &&
        item !== "devices" &&
        validSet.has(item) &&
        !next.includes(item as RightPanelActivityItemId)
      ) {
        next.push(item as RightPanelActivityItemId);
      }
    }
  }
  if (isLegacyDefaultActivityOrder(next)) {
    return [...DEFAULT_RIGHT_PANEL_ACTIVITY_ORDER];
  }
  if (!next.includes("session-assets")) {
    const pullRequestsIndex = next.indexOf("pull-requests");
    if (pullRequestsIndex >= 0) {
      next.splice(pullRequestsIndex, 0, "session-assets");
    } else {
      next.unshift("session-assets");
    }
  }
  for (const fallback of DEFAULT_RIGHT_PANEL_ACTIVITY_ORDER) {
    if (!next.includes(fallback)) {
      next.push(fallback);
    }
  }
  return next;
}

export function loadRightPanelActivityOrder(
  storage: ActivityOrderStorageLike | null = getDefaultActivityStorage(),
): RightPanelActivityItemId[] {
  if (!storage) return [...DEFAULT_RIGHT_PANEL_ACTIVITY_ORDER];
  try {
    const raw = storage.getItem(RIGHT_PANEL_ACTIVITY_ORDER_STORAGE_KEY);
    if (raw) {
      return normalizeRightPanelActivityOrder(JSON.parse(raw));
    }
    for (const legacyKey of LEGACY_RIGHT_PANEL_ACTIVITY_ORDER_STORAGE_KEYS) {
      const legacyRaw = storage.getItem(legacyKey);
      if (legacyRaw) {
        const migrated = normalizeRightPanelActivityOrder(JSON.parse(legacyRaw));
        saveRightPanelActivityOrder(migrated, storage);
        return migrated;
      }
    }
    return [...DEFAULT_RIGHT_PANEL_ACTIVITY_ORDER];
  } catch {
    return [...DEFAULT_RIGHT_PANEL_ACTIVITY_ORDER];
  }
}

export function saveRightPanelActivityOrder(
  order: readonly RightPanelActivityItemId[],
  storage: ActivityOrderStorageLike | null = getDefaultActivityStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(
      RIGHT_PANEL_ACTIVITY_ORDER_STORAGE_KEY,
      JSON.stringify(normalizeRightPanelActivityOrder(order)),
    );
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function reorderRightPanelActivityItems(
  order: readonly RightPanelActivityItemId[],
  fromId: RightPanelActivityItemId,
  toId: RightPanelActivityItemId,
): RightPanelActivityItemId[] {
  const normalized = normalizeRightPanelActivityOrder(order);
  const fromIndex = normalized.indexOf(fromId);
  const toIndex = normalized.indexOf(toId);
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) {
    return normalized;
  }
  const next = [...normalized];
  const [moved] = next.splice(fromIndex, 1);
  if (!moved) return normalized;
  next.splice(toIndex, 0, moved);
  return next;
}

export function partitionActivityBarOverflow<T>(
  items: readonly T[],
  availableWidth: number,
  itemSlotWidth = 30,
  overflowTriggerWidth = 28,
): { readonly visible: readonly T[]; readonly overflow: readonly T[] } {
  if (items.length === 0) return { visible: [], overflow: [] };
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) {
    return { visible: items, overflow: [] };
  }
  const fullWidth = items.length * itemSlotWidth;
  if (fullWidth <= availableWidth) {
    return { visible: items, overflow: [] };
  }
  const budgetForItems = Math.max(0, availableWidth - overflowTriggerWidth);
  const visibleCount = Math.max(0, Math.floor(budgetForItems / itemSlotWidth));
  return {
    visible: items.slice(0, visibleCount),
    overflow: items.slice(visibleCount),
  };
}

export interface ActivityBarLayoutItem {
  readonly id: RightPanelActivityItemId;
  readonly label: string;
  readonly active?: boolean;
}

export interface RightPanelActivityBarLayout<T extends ActivityBarLayoutItem> {
  readonly visible: readonly T[];
  readonly overflow: readonly T[];
  readonly compactIds: ReadonlySet<RightPanelActivityItemId>;
}

const ACTIVITY_BAR_LABELED_CHROME_PX = 26;
const ACTIVITY_BAR_ASCII_CHAR_PX = 7;
const ACTIVITY_BAR_WIDE_CHAR_PX = 11.5;
const ACTIVITY_BAR_COMPACT_WIDTH_PX = 26;
const ACTIVITY_BAR_MORE_WIDTH_PX = 26;
const ACTIVITY_BAR_GAP_PX = 2;

function estimateActivityLabelWidth(label: string): number {
  let width = 0;
  for (const ch of label) {
    width += /[^\u0000-\u00ff]/.test(ch) ? ACTIVITY_BAR_WIDE_CHAR_PX : ACTIVITY_BAR_ASCII_CHAR_PX;
  }
  return Math.min(88, ACTIVITY_BAR_LABELED_CHROME_PX + Math.ceil(width));
}

export function resolveRightPanelActivityBarLayout<T extends ActivityBarLayoutItem>(
  items: readonly T[],
  availableWidth: number,
  stripPadding = 12,
): RightPanelActivityBarLayout<T> {
  const compactIds = new Set<RightPanelActivityItemId>();
  if (items.length === 0) {
    return { visible: [], overflow: [], compactIds };
  }
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) {
    return { visible: [...items], overflow: [], compactIds };
  }

  const labeledWidth = (item: T): number => estimateActivityLabelWidth(item.label);
  const itemWidth = (item: T, compact: boolean): number =>
    (compact ? ACTIVITY_BAR_COMPACT_WIDTH_PX : labeledWidth(item)) + ACTIVITY_BAR_GAP_PX;

  let totalWidth = items.reduce((sum, item) => sum + itemWidth(item, false), 0);
  if (stripPadding + totalWidth <= availableWidth) {
    return { visible: [...items], overflow: [], compactIds };
  }

  const activeItem = items.find((item) => item.active);
  for (const item of items) {
    if (item.id !== activeItem?.id) {
      compactIds.add(item.id);
      totalWidth += itemWidth(item, true) - itemWidth(item, false);
    }
  }
  if (compactIds.size > 0 && stripPadding + totalWidth <= availableWidth) {
    return { visible: [...items], overflow: [], compactIds };
  }

  const visibleIds = new Set<RightPanelActivityItemId>();
  let used = stripPadding + ACTIVITY_BAR_MORE_WIDTH_PX;
  if (activeItem) {
    visibleIds.add(activeItem.id);
    used += itemWidth(activeItem, false);
  }
  for (const item of items) {
    if (item.id === activeItem?.id) continue;
    const width = itemWidth(item, compactIds.has(item.id));
    if (used + width > availableWidth) {
      break;
    }
    used += width;
    visibleIds.add(item.id);
  }
  if (visibleIds.size === 0 && items[0]) {
    visibleIds.add(items[0].id);
  }

  return {
    visible: items.filter((item) => visibleIds.has(item.id)),
    overflow: items.filter((item) => !visibleIds.has(item.id)),
    compactIds,
  };
}

export function moveStripActivityItems(
  fullOrder: readonly RightPanelActivityItemId[],
  stripIds: ReadonlySet<RightPanelActivityItemId>,
  fromId: RightPanelActivityItemId,
  toId: RightPanelActivityItemId,
): RightPanelActivityItemId[] | null {
  const normalized = normalizeRightPanelActivityOrder(fullOrder);
  const strip = normalized.filter((id) => stripIds.has(id));
  const fromIndex = strip.indexOf(fromId);
  const toIndex = strip.indexOf(toId);
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) {
    return null;
  }
  const nextStrip = [...strip];
  const [moved] = nextStrip.splice(fromIndex, 1);
  if (!moved) return null;
  nextStrip.splice(toIndex, 0, moved);
  return [...nextStrip, ...normalized.filter((id) => !stripIds.has(id))];
}
