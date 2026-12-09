import { create } from "zustand";

export interface BottomRightQueueItem {
  readonly id: string;
  readonly priority: number;
  readonly createdAt: number;
  readonly heightPx: number;
}

export interface BottomRightQueueLayoutSlot {
  readonly id: string;
  readonly index: number;
  readonly total: number;
  readonly expanded: boolean;
  readonly visible: boolean;
  readonly bottomOffsetPx: number;
  readonly scale: number;
  readonly opacity: number;
  readonly zIndex: number;
}

export const BOTTOM_RIGHT_QUEUE_BASE_OFFSET_PX = 12;
export const BOTTOM_RIGHT_QUEUE_PEEK_STEP_PX = 14;
export const BOTTOM_RIGHT_QUEUE_EXPANDED_GAP_PX = 10;
export const BOTTOM_RIGHT_QUEUE_MAX_PEEK_LAYERS = 3;
export const BOTTOM_RIGHT_QUEUE_DEFAULT_CARD_HEIGHT_PX = 128;

interface BottomRightToastQueueState {
  readonly items: readonly BottomRightQueueItem[];
  readonly expanded: boolean;
  readonly hovered: boolean;
  readonly pinnedExpanded: boolean;
  readonly register: (item: BottomRightQueueItem) => void;
  readonly unregister: (id: string) => void;
  readonly setHovered: (hovered: boolean) => void;
  readonly setExpanded: (expanded: boolean) => void;
  readonly toggleExpanded: () => void;
}

/** Computes stacked (peek) or flat-expanded layout geometry for bottom-right floating cards. */
export function computeBottomRightQueueLayout(
  items: readonly BottomRightQueueItem[],
  expanded: boolean,
): ReadonlyMap<string, BottomRightQueueLayoutSlot> {
  const ordered = items.toSorted((a, b) => {
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    if (b.priority !== a.priority) return b.priority - a.priority;
    return a.id.localeCompare(b.id);
  });

  const total = ordered.length;
  const isExpanded = expanded && total > 1;
  const result = new Map<string, BottomRightQueueLayoutSlot>();

  let cumulativeOffset = BOTTOM_RIGHT_QUEUE_BASE_OFFSET_PX;

  for (let index = 0; index < total; index += 1) {
    const item = ordered[index]!;
    const cardHeight =
      Number.isFinite(item.heightPx) && item.heightPx > 0
        ? item.heightPx
        : BOTTOM_RIGHT_QUEUE_DEFAULT_CARD_HEIGHT_PX;

    if (isExpanded) {
      result.set(item.id, {
        id: item.id,
        index,
        total,
        expanded: true,
        visible: true,
        bottomOffsetPx: cumulativeOffset,
        scale: 1,
        opacity: 1,
        zIndex: 66 - index,
      });
      cumulativeOffset += cardHeight + BOTTOM_RIGHT_QUEUE_EXPANDED_GAP_PX;
      continue;
    }

    const visible = index < BOTTOM_RIGHT_QUEUE_MAX_PEEK_LAYERS;
    const clampedLayer = Math.min(index, BOTTOM_RIGHT_QUEUE_MAX_PEEK_LAYERS - 1);
    result.set(item.id, {
      id: item.id,
      index,
      total,
      expanded: false,
      visible,
      bottomOffsetPx:
        BOTTOM_RIGHT_QUEUE_BASE_OFFSET_PX + clampedLayer * BOTTOM_RIGHT_QUEUE_PEEK_STEP_PX,
      scale: Number((1 - clampedLayer * 0.04).toFixed(3)),
      opacity: visible ? Number((1 - clampedLayer * 0.1).toFixed(2)) : 0,
      zIndex: 66 - index,
    });
  }

  return result;
}

let hoverCollapseTimer: ReturnType<typeof setTimeout> | undefined;
const HOVER_COLLAPSE_DEBOUNCE_MS = 160;

export const useBottomRightToastQueueStore = create<BottomRightToastQueueState>((set) => ({
  items: [],
  expanded: false,
  hovered: false,
  pinnedExpanded: false,
  register: (item) =>
    set((state) => {
      const existingIndex = state.items.findIndex((candidate) => candidate.id === item.id);
      if (existingIndex >= 0) {
        const existing = state.items[existingIndex]!;
        if (
          existing.heightPx === item.heightPx &&
          existing.priority === item.priority &&
          existing.createdAt === item.createdAt
        ) {
          return state;
        }
        const nextItems = [...state.items];
        nextItems[existingIndex] = item;
        return { items: nextItems };
      }
      const nextItems = [...state.items, item];
      const canExpand = nextItems.length > 1;
      return {
        items: nextItems,
        expanded: canExpand && (state.hovered || state.pinnedExpanded),
      };
    }),
  unregister: (id) =>
    set((state) => {
      if (!state.items.some((candidate) => candidate.id === id)) return state;
      const nextItems = state.items.filter((candidate) => candidate.id !== id);
      const canExpand = nextItems.length > 1;
      if (!canExpand && hoverCollapseTimer !== undefined) {
        clearTimeout(hoverCollapseTimer);
        hoverCollapseTimer = undefined;
      }
      return {
        items: nextItems,
        hovered: canExpand ? state.hovered : false,
        pinnedExpanded: canExpand ? state.pinnedExpanded : false,
        expanded: canExpand ? state.hovered || state.pinnedExpanded : false,
      };
    }),
  setHovered: (nextHovered) => {
    if (hoverCollapseTimer !== undefined) {
      clearTimeout(hoverCollapseTimer);
      hoverCollapseTimer = undefined;
    }
    if (nextHovered) {
      set((state) => ({
        hovered: true,
        expanded: state.items.length > 1,
      }));
      return;
    }
    hoverCollapseTimer = setTimeout(() => {
      hoverCollapseTimer = undefined;
      set((state) => ({
        hovered: false,
        expanded: state.items.length > 1 && state.pinnedExpanded,
      }));
    }, HOVER_COLLAPSE_DEBOUNCE_MS);
  },
  setExpanded: (expanded) =>
    set((state) => {
      const canExpand = state.items.length > 1;
      return {
        pinnedExpanded: canExpand ? expanded : false,
        hovered: expanded ? state.hovered : false,
        expanded: canExpand ? expanded : false,
      };
    }),
  toggleExpanded: () =>
    set((state) => {
      const canExpand = state.items.length > 1;
      if (!canExpand) {
        return { pinnedExpanded: false, hovered: false, expanded: false };
      }
      const next = !state.expanded;
      return {
        pinnedExpanded: next,
        hovered: next ? state.hovered : false,
        expanded: next,
      };
    }),
}));
