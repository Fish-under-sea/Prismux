import type { MessageId, RunId } from "@prismux/core-contracts";

export interface TimelineRunObservation {
  readonly threadKey: string | null;
  readonly hydrated: boolean;
  readonly runId: RunId | null;
}

export function observeTimelineRun(
  previous: TimelineRunObservation | null,
  input: TimelineRunObservation & {
    readonly queued: boolean;
    readonly messageId: MessageId | null;
  },
): { observation: TimelineRunObservation; anchorMessageId: MessageId | null } {
  const observation = {
    threadKey: input.threadKey,
    hydrated: input.hydrated,
    runId: input.queued ? null : input.runId,
  };
  if (previous?.threadKey !== input.threadKey || !previous.hydrated) {
    return { observation, anchorMessageId: null };
  }
  if (
    !input.hydrated ||
    input.runId === null ||
    input.queued ||
    previous.runId === input.runId ||
    input.messageId === null
  ) {
    return { observation: previous, anchorMessageId: null };
  }
  return { observation, anchorMessageId: input.messageId };
}
import type { RunAttemptId } from "@prismux/core-contracts";

// Match the titlebar fade inset so draft promotion preserves the first row's position.
export const CHAT_TIMELINE_ANCHOR_OFFSET = 24;
// 本轮开头刚滚出锚点上方即允许立即响应上滑，避免必须先远离 120px 才出现。
export const TURN_START_SHOW_THRESHOLD_PX = 16;
export const TURN_START_HIDE_THRESHOLD_PX = 8;

export interface CurrentTurnStartTarget {
  readonly index: number;
  readonly distanceAboveViewportPx: number;
}

export type TimelineScrollMoveDirection = "up" | "down" | "none";

/**
 * 追踪原生 scroll 事件中的真实用户滚动方向：
 * - 过滤程序化滚动；
 * - 过滤内容收缩导致的浏览器 scrollTop 钳位；
 * - 过滤 LegendList 测量上方更高行时 maintainVisibleContentPosition 引起的 scrollTop 补偿增长。
 */
export function createTimelineScrollDirectionTracker(initial: {
  readonly top: number;
  readonly height: number;
}) {
  let upBaselineTop = initial.top;
  let downBaselineTop = initial.top;
  let lastHeight = initial.height;
  return (next: {
    readonly top: number;
    readonly height: number;
    readonly programmatic?: boolean;
  }): TimelineScrollMoveDirection => {
    const heightDelta = next.height - lastHeight;
    lastHeight = next.height;
    if (next.programmatic) {
      upBaselineTop = next.top;
      downBaselineTop = next.top;
      return "none";
    }
    if (heightDelta < 0) {
      const shrink = -heightDelta;
      if (next.top < upBaselineTop - shrink - 1) {
        upBaselineTop = next.top;
        downBaselineTop = next.top;
        return "up";
      }
      upBaselineTop = next.top;
      downBaselineTop = next.top;
      return "none";
    }
    if (heightDelta > 0) {
      if (next.top < upBaselineTop - 1) {
        upBaselineTop = next.top;
        downBaselineTop = next.top;
        return "up";
      }
      if (next.top > downBaselineTop + heightDelta + 2) {
        upBaselineTop = next.top;
        downBaselineTop = next.top;
        return "down";
      }
      upBaselineTop = next.top;
      downBaselineTop = next.top;
      return "none";
    }
    if (next.top < upBaselineTop - 1) {
      upBaselineTop = next.top;
      downBaselineTop = next.top;
      return "up";
    }
    if (next.top > downBaselineTop + 2) {
      upBaselineTop = next.top;
      downBaselineTop = next.top;
      return "down";
    }
    // 累加同方向的亚像素慢速滚动，不丢失位移基线。
    if (next.top > upBaselineTop) upBaselineTop = next.top;
    if (next.top < downBaselineTop) downBaselineTop = next.top;
    return "none";
  };
}

export interface TimelineLiveScrollState extends TimelineListMeasurementState {
  readonly startBuffered?: number | null | undefined;
  readonly elementAtIndex?: (index: number) => HTMLElement | undefined;
}

/**
 * 读取与 LegendList `positionAtIndex` 同坐标系的实时滚动位移（扣除 ListHeader 高度，
 * 且不等待 LegendList 下一帧刷新 `state.scroll`）。
 */
export function readLiveTimelineScrollOffset(
  state: TimelineLiveScrollState | undefined,
  scrollNode: HTMLElement | null | undefined,
): number | undefined {
  if (!state) return undefined;
  const firstBufferedIndex = state.startBuffered;
  const firstBufferedRow =
    firstBufferedIndex == null ? undefined : state.elementAtIndex?.(firstBufferedIndex);
  const firstBufferedTop =
    firstBufferedIndex == null ? undefined : state.positionAtIndex(firstBufferedIndex);
  if (
    firstBufferedRow &&
    scrollNode &&
    typeof firstBufferedTop === "number" &&
    Number.isFinite(firstBufferedTop)
  ) {
    const liveScroll =
      firstBufferedTop +
      scrollNode.getBoundingClientRect().top -
      firstBufferedRow.getBoundingClientRect().top;
    if (Number.isFinite(liveScroll)) return liveScroll;
  }
  if (scrollNode && Number.isFinite(scrollNode.scrollTop)) {
    return scrollNode.scrollTop;
  }
  return state.scroll;
}

function isUserTurnStartRow(row: unknown): boolean {
  if (typeof row !== "object" || row === null) return false;
  const candidate = row as {
    readonly kind?: unknown;
    readonly message?: { readonly role?: unknown };
  };
  return candidate.kind === "message" && candidate.message?.role === "user";
}

// 同一份不可变行数据会被滚轮、原生滚动和点击反复查询。只缓存行号，坐标随测量实时读取。
const turnStartIndices = new WeakMap<readonly unknown[], readonly number[]>();

function getTurnStartIndices(rows: readonly unknown[]) {
  const cached = turnStartIndices.get(rows);
  if (cached) return cached;
  const indices: number[] = [];
  for (let index = 0; index < rows.length; index++) {
    if (isUserTurnStartRow(rows[index])) indices.push(index);
  }
  if (indices.length === 0) indices.push(0);
  turnStartIndices.set(rows, indices);
  return indices;
}

/** Resolves the active turn's start row above the viewport top, or null if already near it. */
export function resolveCurrentTurnStartScrollTarget(
  state: TimelineListMeasurementState | undefined,
  options?: {
    readonly anchorOffset?: number;
    readonly minDistancePx?: number;
    readonly scroll?: number;
    readonly scrollTop?: number;
  },
): CurrentTurnStartTarget | null {
  if (!state || !state.data || state.data.length === 0) return null;
  const scroll = options?.scroll ?? state.scroll;
  const scrollTop = options?.scrollTop ?? state.scroll;
  if (
    typeof scroll !== "number" ||
    !Number.isFinite(scroll) ||
    typeof scrollTop !== "number" ||
    !Number.isFinite(scrollTop) ||
    scrollTop <= 0
  ) {
    return null;
  }
  const anchorOffset = options?.anchorOffset ?? CHAT_TIMELINE_ANCHOR_OFFSET;
  const minDistancePx = options?.minDistancePx ?? TURN_START_SHOW_THRESHOLD_PX;
  const viewportTop = scroll + anchorOffset;

  const candidates = getTurnStartIndices(state.data);
  let low = 0;
  let high = candidates.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const top = state.positionAtIndex(candidates[middle]!);
    // 重新布局期间坐标可能暂缺，退回逐行寻找已知位置。
    if (top === undefined || !Number.isFinite(top)) break;
    if (top <= viewportTop + 4) low = middle + 1;
    else high = middle;
  }
  for (let cursor = high - 1; cursor >= 0; cursor--) {
    const index = candidates[cursor]!;
    const top = state.positionAtIndex(index);
    if (top === undefined || !Number.isFinite(top) || top > viewportTop + 4) continue;
    const distanceAboveViewportPx = Math.min(scrollTop, viewportTop - top);
    return distanceAboveViewportPx < minDistancePx ? null : { index, distanceAboveViewportPx };
  }
  return null;
}

export type TimelineScrollMode = "following-end" | "anchoring-new-turn" | "free-scrolling";

interface TimelineListMeasurementState {
  readonly data: readonly unknown[];
  readonly scroll: number;
  readonly scrollLength: number;
  readonly positionAtIndex: (index: number) => number | undefined;
  readonly sizeAtIndex: (index: number) => number | undefined;
}

function getRowBottom(state: TimelineListMeasurementState, index: number): number | null {
  const top = state.positionAtIndex(index);
  const height = state.sizeAtIndex(index);
  if (
    typeof top !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(top) ||
    !Number.isFinite(height)
  ) {
    return null;
  }

  return top + Math.max(1, height);
}

/**
 * The list's own content length includes the composer inset spacer, so this
 * measures from the last row instead. Unknown row positions or an unmeasured
 * viewport counts as fitting.
 */
export function timelineContentOverflowsViewport(
  state: TimelineListMeasurementState | undefined,
  input: { readonly composerInset: number; readonly anchorOffset: number },
): boolean {
  if (!state || !state.data || state.data.length === 0) {
    return false;
  }
  const scrollLength = state.scrollLength;
  if (typeof scrollLength !== "number" || !Number.isFinite(scrollLength) || scrollLength <= 0) {
    return false;
  }
  const lastIndex = state.data.length - 1;
  // Overflow can use an unmeasured tail's lower bound.
  const lastTop = state.positionAtIndex(lastIndex);
  const lastBottom =
    getRowBottom(state, lastIndex) ??
    (typeof lastTop === "number" && Number.isFinite(lastTop) ? lastTop + 1 : null);
  if (lastBottom === null) {
    return false;
  }
  const visibleScrollLength = Math.max(0, scrollLength - input.composerInset - input.anchorOffset);
  return lastBottom > visibleScrollLength;
}

export function resolveDisclosureRevealScrollDelta({
  rowTop,
  rowBottom,
  viewportTop,
  viewportBottom,
  composerOverlayHeight,
  anchorOffset,
}: {
  readonly rowTop: number;
  readonly rowBottom: number;
  readonly viewportTop: number;
  readonly viewportBottom: number;
  readonly composerOverlayHeight: number;
  readonly anchorOffset: number;
}): number {
  const hiddenBelow = rowBottom - (viewportBottom - composerOverlayHeight);
  if (!(hiddenBelow > 0)) return 0;
  const roomAbove = rowTop - (viewportTop + anchorOffset);
  return Math.max(0, Math.min(hiddenBelow, roomAbove));
}

export interface RememberedTimelinePosition {
  readonly rowId: string;
  readonly offsetWithinRow: number;
  readonly scrollOffset: number;
  readonly atEnd: boolean;
  readonly disclosures?: {
    readonly runs: ReadonlySet<RunId>;
    readonly workGroups: ReadonlySet<string>;
    readonly attempts: ReadonlySet<RunAttemptId>;
    readonly workGroupState: {
      scrollPositions: Map<string, { readonly entryId: string; readonly offset: number }>;
      expandedEntries: Set<string>;
    };
  };
}

const rememberedTimelinePositions = new Map<string, RememberedTimelinePosition>();

export function readTimelinePosition(threadKey: string) {
  return rememberedTimelinePositions.get(threadKey);
}

export function rememberTimelinePosition(
  threadKey: string,
  position: RememberedTimelinePosition,
  liveFollowEnabled: boolean,
) {
  rememberedTimelinePositions.delete(threadKey);
  rememberedTimelinePositions.set(threadKey, {
    ...position,
    atEnd: liveFollowEnabled || position.atEnd,
  });
  if (rememberedTimelinePositions.size > 100) {
    const oldest = rememberedTimelinePositions.keys().next().value;
    if (oldest !== undefined) rememberedTimelinePositions.delete(oldest);
  }
}
