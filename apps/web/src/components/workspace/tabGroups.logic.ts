export type WorkspaceTabGroupColor =
  | "blue"
  | "pink"
  | "purple"
  | "emerald"
  | "amber"
  | "cyan"
  | "red"
  | "slate";

export const WORKSPACE_TAB_GROUP_COLORS: ReadonlyArray<WorkspaceTabGroupColor> = [
  "blue",
  "pink",
  "purple",
  "emerald",
  "amber",
  "cyan",
  "red",
  "slate",
] as const;

export const DEFAULT_TAB_GROUP_COLOR: WorkspaceTabGroupColor = "blue";

export type TabGroupSurfaceMode = "light" | "dark" | "glass-light" | "glass-dark";

export interface TabGroupColorTokens {
  readonly pillBg: string;
  readonly pillFg: string;
  readonly pillHoverBg: string;
  readonly lineColor: string;
  readonly ringBorder: string;
  readonly memberBg: string;
  readonly memberHoverBg: string;
  readonly swatchBg: string;
}

export interface WorkspaceTabGroupColorMeta {
  readonly id: WorkspaceTabGroupColor;
  readonly colorName: string;
  readonly light: TabGroupColorTokens;
  readonly dark: TabGroupColorTokens;
  readonly glassLight: TabGroupColorTokens;
  readonly glassDark: TabGroupColorTokens;
}

const DARK_PILL_FG = "#090D16";
const LIGHT_PILL_FG = "#FFFFFF";

export const TAB_GROUP_COLOR_PALETTES: Readonly<
  Record<WorkspaceTabGroupColor, WorkspaceTabGroupColorMeta>
> = {
  blue: {
    id: "blue",
    colorName: "蓝色",
    light: {
      pillBg: "#1A5FD1",
      pillFg: LIGHT_PILL_FG,
      pillHoverBg: "#154FB0",
      lineColor: "#2563EB",
      ringBorder: "#1D4ED8",
      memberBg: "rgba(37, 99, 235, 0.08)",
      memberHoverBg: "rgba(37, 99, 235, 0.14)",
      swatchBg: "#2563EB",
    },
    dark: {
      pillBg: "#8AB4F8",
      pillFg: DARK_PILL_FG,
      pillHoverBg: "#A5C5FA",
      lineColor: "#8AB4F8",
      ringBorder: "#93C5FD",
      memberBg: "rgba(138, 180, 248, 0.11)",
      memberHoverBg: "rgba(138, 180, 248, 0.18)",
      swatchBg: "#8AB4F8",
    },
    glassLight: {
      pillBg: "#1756BE",
      pillFg: LIGHT_PILL_FG,
      pillHoverBg: "#13479E",
      lineColor: "#1D4ED8",
      ringBorder: "#1E40AF",
      memberBg: "rgba(37, 99, 235, 0.13)",
      memberHoverBg: "rgba(37, 99, 235, 0.21)",
      swatchBg: "#1D4ED8",
    },
    glassDark: {
      pillBg: "#93C5FD",
      pillFg: DARK_PILL_FG,
      pillHoverBg: "#ADD4FE",
      lineColor: "#93C5FD",
      ringBorder: "#BFDBFE",
      memberBg: "rgba(147, 197, 253, 0.16)",
      memberHoverBg: "rgba(147, 197, 253, 0.24)",
      swatchBg: "#93C5FD",
    },
  },
  pink: {
    id: "pink",
    colorName: "粉色",
    light: {
      pillBg: "#BE185D",
      pillFg: LIGHT_PILL_FG,
      pillHoverBg: "#9D174D",
      lineColor: "#DB2777",
      ringBorder: "#BE185D",
      memberBg: "rgba(219, 39, 119, 0.08)",
      memberHoverBg: "rgba(219, 39, 119, 0.14)",
      swatchBg: "#DB2777",
    },
    dark: {
      pillBg: "#F48FB1",
      pillFg: DARK_PILL_FG,
      pillHoverBg: "#F7A9C3",
      lineColor: "#F48FB1",
      ringBorder: "#F9A8D4",
      memberBg: "rgba(244, 143, 177, 0.11)",
      memberHoverBg: "rgba(244, 143, 177, 0.18)",
      swatchBg: "#F48FB1",
    },
    glassLight: {
      pillBg: "#AA1553",
      pillFg: LIGHT_PILL_FG,
      pillHoverBg: "#8D1144",
      lineColor: "#BE185D",
      ringBorder: "#9D174D",
      memberBg: "rgba(219, 39, 119, 0.13)",
      memberHoverBg: "rgba(219, 39, 119, 0.21)",
      swatchBg: "#BE185D",
    },
    glassDark: {
      pillBg: "#F9A8D4",
      pillFg: DARK_PILL_FG,
      pillHoverBg: "#FBC0DF",
      lineColor: "#F9A8D4",
      ringBorder: "#FBCFE8",
      memberBg: "rgba(249, 168, 212, 0.16)",
      memberHoverBg: "rgba(249, 168, 212, 0.24)",
      swatchBg: "#F9A8D4",
    },
  },
  purple: {
    id: "purple",
    colorName: "紫色",
    light: {
      pillBg: "#7E22CE",
      pillFg: LIGHT_PILL_FG,
      pillHoverBg: "#6B21A8",
      lineColor: "#9333EA",
      ringBorder: "#7E22CE",
      memberBg: "rgba(147, 51, 234, 0.08)",
      memberHoverBg: "rgba(147, 51, 234, 0.14)",
      swatchBg: "#9333EA",
    },
    dark: {
      pillBg: "#C58AF9",
      pillFg: DARK_PILL_FG,
      pillHoverBg: "#D3A5FB",
      lineColor: "#C58AF9",
      ringBorder: "#D8B4FE",
      memberBg: "rgba(197, 138, 249, 0.11)",
      memberHoverBg: "rgba(197, 138, 249, 0.18)",
      swatchBg: "#C58AF9",
    },
    glassLight: {
      pillBg: "#6F1DB8",
      pillFg: LIGHT_PILL_FG,
      pillHoverBg: "#5B1899",
      lineColor: "#7E22CE",
      ringBorder: "#6B21A8",
      memberBg: "rgba(147, 51, 234, 0.13)",
      memberHoverBg: "rgba(147, 51, 234, 0.21)",
      swatchBg: "#7E22CE",
    },
    glassDark: {
      pillBg: "#D8B4FE",
      pillFg: DARK_PILL_FG,
      pillHoverBg: "#E3CAFF",
      lineColor: "#D8B4FE",
      ringBorder: "#E9D5FF",
      memberBg: "rgba(216, 180, 254, 0.16)",
      memberHoverBg: "rgba(216, 180, 254, 0.24)",
      swatchBg: "#D8B4FE",
    },
  },
  emerald: {
    id: "emerald",
    colorName: "翠绿",
    light: {
      pillBg: "#047857",
      pillFg: LIGHT_PILL_FG,
      pillHoverBg: "#065F46",
      lineColor: "#059669",
      ringBorder: "#047857",
      memberBg: "rgba(5, 150, 105, 0.08)",
      memberHoverBg: "rgba(5, 150, 105, 0.14)",
      swatchBg: "#059669",
    },
    dark: {
      pillBg: "#6DD58C",
      pillFg: DARK_PILL_FG,
      pillHoverBg: "#8BE0A4",
      lineColor: "#6DD58C",
      ringBorder: "#86EFAC",
      memberBg: "rgba(109, 213, 140, 0.11)",
      memberHoverBg: "rgba(109, 213, 140, 0.18)",
      swatchBg: "#6DD58C",
    },
    glassLight: {
      pillBg: "#04694C",
      pillFg: LIGHT_PILL_FG,
      pillHoverBg: "#05533C",
      lineColor: "#047857",
      ringBorder: "#065F46",
      memberBg: "rgba(5, 150, 105, 0.13)",
      memberHoverBg: "rgba(5, 150, 105, 0.21)",
      swatchBg: "#047857",
    },
    glassDark: {
      pillBg: "#86EFAC",
      pillFg: DARK_PILL_FG,
      pillHoverBg: "#A4F4C0",
      lineColor: "#86EFAC",
      ringBorder: "#BBF7D0",
      memberBg: "rgba(134, 239, 172, 0.16)",
      memberHoverBg: "rgba(134, 239, 172, 0.24)",
      swatchBg: "#86EFAC",
    },
  },
  amber: {
    id: "amber",
    colorName: "琥珀",
    light: {
      pillBg: "#A14807",
      pillFg: LIGHT_PILL_FG,
      pillHoverBg: "#853B05",
      lineColor: "#D97706",
      ringBorder: "#B45309",
      memberBg: "rgba(217, 119, 6, 0.09)",
      memberHoverBg: "rgba(217, 119, 6, 0.15)",
      swatchBg: "#D97706",
    },
    dark: {
      pillBg: "#FCD34D",
      pillFg: DARK_PILL_FG,
      pillHoverBg: "#FDE077",
      lineColor: "#FCD34D",
      ringBorder: "#FDE68A",
      memberBg: "rgba(252, 211, 77, 0.11)",
      memberHoverBg: "rgba(252, 211, 77, 0.18)",
      swatchBg: "#FCD34D",
    },
    glassLight: {
      pillBg: "#92400E",
      pillFg: LIGHT_PILL_FG,
      pillHoverBg: "#78350F",
      lineColor: "#B45309",
      ringBorder: "#92400E",
      memberBg: "rgba(217, 119, 6, 0.14)",
      memberHoverBg: "rgba(217, 119, 6, 0.22)",
      swatchBg: "#B45309",
    },
    glassDark: {
      pillBg: "#FDE047",
      pillFg: DARK_PILL_FG,
      pillHoverBg: "#FEEA75",
      lineColor: "#FDE047",
      ringBorder: "#FEF08A",
      memberBg: "rgba(253, 224, 71, 0.16)",
      memberHoverBg: "rgba(253, 224, 71, 0.24)",
      swatchBg: "#FDE047",
    },
  },
  cyan: {
    id: "cyan",
    colorName: "青色",
    light: {
      pillBg: "#0E7490",
      pillFg: LIGHT_PILL_FG,
      pillHoverBg: "#155E75",
      lineColor: "#0891B2",
      ringBorder: "#0E7490",
      memberBg: "rgba(8, 145, 178, 0.08)",
      memberHoverBg: "rgba(8, 145, 178, 0.14)",
      swatchBg: "#0891B2",
    },
    dark: {
      pillBg: "#67E8F9",
      pillFg: DARK_PILL_FG,
      pillHoverBg: "#8EEFFA",
      lineColor: "#67E8F9",
      ringBorder: "#A5F3FC",
      memberBg: "rgba(103, 232, 249, 0.11)",
      memberHoverBg: "rgba(103, 232, 249, 0.18)",
      swatchBg: "#67E8F9",
    },
    glassLight: {
      pillBg: "#0B6680",
      pillFg: LIGHT_PILL_FG,
      pillHoverBg: "#115166",
      lineColor: "#0E7490",
      ringBorder: "#155E75",
      memberBg: "rgba(8, 145, 178, 0.13)",
      memberHoverBg: "rgba(8, 145, 178, 0.21)",
      swatchBg: "#0E7490",
    },
    glassDark: {
      pillBg: "#A5F3FC",
      pillFg: DARK_PILL_FG,
      pillHoverBg: "#BFF7FD",
      lineColor: "#A5F3FC",
      ringBorder: "#CFFAFE",
      memberBg: "rgba(165, 243, 252, 0.16)",
      memberHoverBg: "rgba(165, 243, 252, 0.24)",
      swatchBg: "#A5F3FC",
    },
  },
  red: {
    id: "red",
    colorName: "红色",
    light: {
      pillBg: "#C81E1E",
      pillFg: LIGHT_PILL_FG,
      pillHoverBg: "#A61B1B",
      lineColor: "#DC2626",
      ringBorder: "#C81E1E",
      memberBg: "rgba(220, 38, 38, 0.08)",
      memberHoverBg: "rgba(220, 38, 38, 0.14)",
      swatchBg: "#DC2626",
    },
    dark: {
      pillBg: "#F28B82",
      pillFg: DARK_PILL_FG,
      pillHoverBg: "#F5A49D",
      lineColor: "#F28B82",
      ringBorder: "#FCA5A5",
      memberBg: "rgba(242, 139, 130, 0.11)",
      memberHoverBg: "rgba(242, 139, 130, 0.18)",
      swatchBg: "#F28B82",
    },
    glassLight: {
      pillBg: "#B31919",
      pillFg: LIGHT_PILL_FG,
      pillHoverBg: "#921414",
      lineColor: "#C81E1E",
      ringBorder: "#991B1B",
      memberBg: "rgba(220, 38, 38, 0.13)",
      memberHoverBg: "rgba(220, 38, 38, 0.21)",
      swatchBg: "#C81E1E",
    },
    glassDark: {
      pillBg: "#FCA5A5",
      pillFg: DARK_PILL_FG,
      pillHoverBg: "#FDBDBD",
      lineColor: "#FCA5A5",
      ringBorder: "#FECACA",
      memberBg: "rgba(252, 165, 165, 0.16)",
      memberHoverBg: "rgba(252, 165, 165, 0.24)",
      swatchBg: "#FCA5A5",
    },
  },
  slate: {
    id: "slate",
    colorName: "岩灰",
    light: {
      pillBg: "#475569",
      pillFg: LIGHT_PILL_FG,
      pillHoverBg: "#334155",
      lineColor: "#64748B",
      ringBorder: "#475569",
      memberBg: "rgba(100, 116, 139, 0.09)",
      memberHoverBg: "rgba(100, 116, 139, 0.16)",
      swatchBg: "#64748B",
    },
    dark: {
      pillBg: "#CBD5E1",
      pillFg: DARK_PILL_FG,
      pillHoverBg: "#DCE3EC",
      lineColor: "#CBD5E1",
      ringBorder: "#E2E8F0",
      memberBg: "rgba(203, 213, 225, 0.12)",
      memberHoverBg: "rgba(203, 213, 225, 0.20)",
      swatchBg: "#CBD5E1",
    },
    glassLight: {
      pillBg: "#3B4758",
      pillFg: LIGHT_PILL_FG,
      pillHoverBg: "#2B3543",
      lineColor: "#475569",
      ringBorder: "#334155",
      memberBg: "rgba(71, 85, 105, 0.14)",
      memberHoverBg: "rgba(71, 85, 105, 0.22)",
      swatchBg: "#475569",
    },
    glassDark: {
      pillBg: "#E2E8F0",
      pillFg: DARK_PILL_FG,
      pillHoverBg: "#EEF2F7",
      lineColor: "#E2E8F0",
      ringBorder: "#F1F5F9",
      memberBg: "rgba(226, 232, 240, 0.16)",
      memberHoverBg: "rgba(226, 232, 240, 0.24)",
      swatchBg: "#E2E8F0",
    },
  },
} as const;

export function isWorkspaceTabGroupColor(value: unknown): value is WorkspaceTabGroupColor {
  return typeof value === "string" && Object.hasOwn(TAB_GROUP_COLOR_PALETTES, value);
}

export function getTabGroupColorMeta(color: WorkspaceTabGroupColor): WorkspaceTabGroupColorMeta {
  return TAB_GROUP_COLOR_PALETTES[color] ?? TAB_GROUP_COLOR_PALETTES[DEFAULT_TAB_GROUP_COLOR];
}

export function getTabGroupColorTokens(
  color: WorkspaceTabGroupColor,
  mode: TabGroupSurfaceMode,
): TabGroupColorTokens {
  const meta = getTabGroupColorMeta(color);
  switch (mode) {
    case "light":
      return meta.light;
    case "dark":
      return meta.dark;
    case "glass-light":
      return meta.glassLight;
    case "glass-dark":
      return meta.glassDark;
  }
}

export function pickNextTabGroupColor(
  existingGroups:
    | Readonly<Record<string, Pick<TabGroupLike, "color">>>
    | ReadonlyArray<Pick<TabGroupLike, "color">>,
): WorkspaceTabGroupColor {
  const list = Array.isArray(existingGroups) ? existingGroups : Object.values(existingGroups);
  const used = new Set<WorkspaceTabGroupColor>(list.map((group) => group.color));
  for (const color of WORKSPACE_TAB_GROUP_COLORS) {
    if (!used.has(color)) return color;
  }
  return WORKSPACE_TAB_GROUP_COLORS[list.length % WORKSPACE_TAB_GROUP_COLORS.length]!;
}

function parseHexChannel(hex: string, start: number): number {
  return Number.parseInt(hex.slice(start, start + 2), 16) / 255;
}

function linearizeChannel(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
}

export function computeHexRelativeLuminance(hex: string): number {
  const normalized = hex.startsWith("#") ? hex.slice(1) : hex;
  if (normalized.length !== 6) return 0;
  const r = linearizeChannel(parseHexChannel(normalized, 0));
  const g = linearizeChannel(parseHexChannel(normalized, 2));
  const b = linearizeChannel(parseHexChannel(normalized, 4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function computeHexContrastRatio(fgHex: string, bgHex: string): number {
  const l1 = computeHexRelativeLuminance(fgHex);
  const l2 = computeHexRelativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export interface TabGroupLike {
  readonly id: string;
  readonly title: string;
  readonly color: WorkspaceTabGroupColor;
  readonly collapsed: boolean;
  readonly createdAt: number;
}

export interface TabGroupTabLike {
  readonly id: string;
  readonly groupId?: string | null | undefined;
}

export interface TabGroupPaneLike {
  readonly id: string;
  readonly tabIds: ReadonlyArray<string>;
  readonly activeTabId: string | null;
}

export type PaneTabRenderItem<
  TTab extends TabGroupTabLike = TabGroupTabLike,
  TGroup extends TabGroupLike = TabGroupLike,
> =
  | {
      readonly kind: "group-expanded";
      readonly group: TGroup;
      readonly tabs: ReadonlyArray<TTab>;
      readonly startIndex: number;
    }
  | {
      readonly kind: "group-collapsed";
      readonly group: TGroup;
      readonly tabs: ReadonlyArray<TTab>;
      readonly hasActiveTab: boolean;
      readonly activeTabId: string | null;
      readonly startIndex: number;
    }
  | {
      readonly kind: "tab";
      readonly tab: TTab;
      readonly index: number;
    };

/**
 * Ensures all tabs belonging to the same valid `groupId` inside a pane are strictly contiguous
 * (anchored at the first occurrence of each group). Returns the original `pane` reference when
 * already normalized.
 */
export function normalizePaneTabGroupContiguity<
  TPane extends TabGroupPaneLike,
  TTab extends TabGroupTabLike,
  TGroup extends TabGroupLike,
>(
  pane: TPane,
  tabs: Readonly<Record<string, TTab>>,
  tabGroups: Readonly<Record<string, TGroup>>,
): TPane {
  const membersByGroup = new Map<string, string[]>();
  const validIds: string[] = [];
  for (const tabId of pane.tabIds) {
    const tab = tabs[tabId];
    if (!tab) continue;
    validIds.push(tabId);
    const gid = tab.groupId && Object.hasOwn(tabGroups, tab.groupId) ? tab.groupId : null;
    if (gid) {
      let bucket = membersByGroup.get(gid);
      if (!bucket) {
        bucket = [];
        membersByGroup.set(gid, bucket);
      }
      bucket.push(tabId);
    }
  }

  if (membersByGroup.size === 0 && validIds.length === pane.tabIds.length) {
    return pane;
  }

  const emittedGroups = new Set<string>();
  const normalizedIds: string[] = [];
  for (const tabId of validIds) {
    const tab = tabs[tabId]!;
    const gid = tab.groupId && Object.hasOwn(tabGroups, tab.groupId) ? tab.groupId : null;
    if (!gid) {
      normalizedIds.push(tabId);
      continue;
    }
    if (emittedGroups.has(gid)) {
      continue;
    }
    emittedGroups.add(gid);
    const members = membersByGroup.get(gid);
    if (members) {
      normalizedIds.push(...members);
    }
  }

  const unchanged =
    normalizedIds.length === pane.tabIds.length &&
    normalizedIds.every((id, index) => id === pane.tabIds[index]);
  if (unchanged) {
    return pane;
  }

  const nextActiveTabId =
    pane.activeTabId && normalizedIds.includes(pane.activeTabId)
      ? pane.activeTabId
      : (normalizedIds[0] ?? null);

  return {
    ...pane,
    tabIds: normalizedIds,
    activeTabId: nextActiveTabId,
  };
}

/**
 * Builds the contiguous render segments (`group-expanded`, `group-collapsed`, or ungrouped `tab`)
 * for a pane's tab strip.
 */
export function buildPaneTabRenderItems<TTab extends TabGroupTabLike, TGroup extends TabGroupLike>(
  tabs: ReadonlyArray<TTab>,
  tabGroups: Readonly<Record<string, TGroup>>,
  activeTabId: string | null = null,
): ReadonlyArray<PaneTabRenderItem<TTab, TGroup>> {
  const membersByGroup = new Map<string, TTab[]>();
  for (const tab of tabs) {
    const gid = tab.groupId && Object.hasOwn(tabGroups, tab.groupId) ? tab.groupId : null;
    if (!gid) continue;
    let bucket = membersByGroup.get(gid);
    if (!bucket) {
      bucket = [];
      membersByGroup.set(gid, bucket);
    }
    bucket.push(tab);
  }

  const emittedGroups = new Set<string>();
  const items: PaneTabRenderItem<TTab, TGroup>[] = [];
  let flatIndex = 0;

  for (const tab of tabs) {
    const gid = tab.groupId && Object.hasOwn(tabGroups, tab.groupId) ? tab.groupId : null;
    if (!gid) {
      items.push({ kind: "tab", tab, index: flatIndex });
      flatIndex += 1;
      continue;
    }
    if (emittedGroups.has(gid)) {
      continue;
    }
    emittedGroups.add(gid);
    const group = tabGroups[gid]!;
    const groupTabs = membersByGroup.get(gid) ?? [];
    if (groupTabs.length === 0) continue;

    const startIndex = flatIndex;
    flatIndex += groupTabs.length;

    if (group.collapsed) {
      const hasActiveTab =
        activeTabId !== null && groupTabs.some((member) => member.id === activeTabId);
      items.push({
        kind: "group-collapsed",
        group,
        tabs: groupTabs,
        hasActiveTab,
        activeTabId: hasActiveTab ? activeTabId : null,
        startIndex,
      });
    } else {
      items.push({
        kind: "group-expanded",
        group,
        tabs: groupTabs,
        startIndex,
      });
    }
  }

  return items;
}

export type TabDropIntent = "before" | "group" | "after";

/**
 * Classifies horizontal drop intent: 0..28% `"before"`, 28..72% `"group"` (if `allowGroup`),
 * 72..100% `"after"`; falls back to a 50% split when `allowGroup` is false.
 */
export function resolveTabDropIntent(input: {
  readonly rect: { readonly left: number; readonly width: number };
  readonly clientX: number;
  readonly allowGroup: boolean;
}): TabDropIntent {
  const { rect, clientX, allowGroup } = input;
  if (!Number.isFinite(rect.width) || rect.width <= 0) {
    return "before";
  }
  const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  if (!allowGroup) {
    return ratio < 0.5 ? "before" : "after";
  }
  if (ratio < 0.28) return "before";
  if (ratio <= 0.72) return "group";
  return "after";
}

/**
 * Computes the `reorderTab` / `reorderTabGroup` `targetIndex` for moving a contiguous item span
 * `[fromStart, fromEnd]` before or after `targetIndex`. Returns `null` for no-op drops.
 */
export function computeReorderTargetIndex(input: {
  readonly fromStart: number;
  readonly fromEnd: number;
  readonly targetIndex: number;
  readonly intent: "before" | "after";
}): number | null {
  const { fromStart, fromEnd, targetIndex, intent } = input;
  if (targetIndex >= fromStart && targetIndex <= fromEnd) {
    return null;
  }
  const desiredSlot = intent === "before" ? targetIndex : targetIndex + 1;
  if (desiredSlot >= fromStart && desiredSlot <= fromEnd + 1) {
    return null;
  }
  return desiredSlot > fromEnd + 1 ? desiredSlot - 1 : desiredSlot;
}

/**
 * Computes smooth horizontal auto-scroll delta (px/frame) when a drag pointer hovers within
 * `edgeThresholdPx` (default 36px) of an overflowing tab strip viewport's left or right edge.
 */
export function computeTabStripDragScrollDelta(
  viewportRect: { readonly left: number; readonly right: number },
  clientX: number,
  edgeThresholdPx = 36,
): number {
  const width = viewportRect.right - viewportRect.left;
  if (!Number.isFinite(width) || width <= 0 || edgeThresholdPx <= 0) {
    return 0;
  }
  const effectiveThreshold = Math.min(edgeThresholdPx, width * 0.25);
  const maxSpeedPx = 11;
  const minSpeedPx = 2;

  const distFromLeft = clientX - viewportRect.left;
  if (distFromLeft >= 0 && distFromLeft < effectiveThreshold) {
    const strength = 1 - distFromLeft / effectiveThreshold;
    return -Math.round((minSpeedPx + strength * (maxSpeedPx - minSpeedPx)) * 10) / 10;
  }
  if (distFromLeft < 0 && distFromLeft > -effectiveThreshold) {
    return -maxSpeedPx;
  }

  const distFromRight = viewportRect.right - clientX;
  if (distFromRight >= 0 && distFromRight < effectiveThreshold) {
    const strength = 1 - distFromRight / effectiveThreshold;
    return Math.round((minSpeedPx + strength * (maxSpeedPx - minSpeedPx)) * 10) / 10;
  }
  if (distFromRight < 0 && distFromRight > -effectiveThreshold) {
    return maxSpeedPx;
  }

  return 0;
}

export const TAB_STRIP_SCROLL_EDGE_EPSILON_PX = 3;

export interface TabStripScrollEdgeMetrics {
  readonly scrollLeft: number;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  readonly contentRectWidth?: number | null | undefined;
  readonly viewportRectWidth?: number | null | undefined;
}

export interface TabStripScrollEdgeState {
  readonly left: boolean;
  readonly right: boolean;
}

/**
 * Computes whether a horizontal tab strip viewport genuinely overflows left/right.
 * Combines integer `scrollWidth - clientWidth` with sub-pixel `getBoundingClientRect()` width
 * difference using a >3px threshold to prevent false-positive `>` arrows on high-DPI displays.
 */
export function computeTabStripScrollEdges(
  metrics: TabStripScrollEdgeMetrics,
  epsilonPx = TAB_STRIP_SCROLL_EDGE_EPSILON_PX,
): TabStripScrollEdgeState {
  const intMaxScroll = Math.max(0, metrics.scrollWidth - metrics.clientWidth);
  const hasRectWidths =
    typeof metrics.contentRectWidth === "number" &&
    Number.isFinite(metrics.contentRectWidth) &&
    metrics.contentRectWidth > 0 &&
    typeof metrics.viewportRectWidth === "number" &&
    Number.isFinite(metrics.viewportRectWidth) &&
    metrics.viewportRectWidth > 0;
  const rectMaxScroll = hasRectWidths
    ? Math.max(0, metrics.contentRectWidth! - metrics.viewportRectWidth!)
    : intMaxScroll;
  const effectiveMaxScroll = hasRectWidths ? Math.min(intMaxScroll, rectMaxScroll) : intMaxScroll;

  if (effectiveMaxScroll <= epsilonPx) {
    return { left: false, right: false };
  }

  return {
    left: metrics.scrollLeft > epsilonPx,
    right: effectiveMaxScroll - metrics.scrollLeft > epsilonPx,
  };
}
