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
export const TURN_START_SHOW_THRESHOLD_PX = 120;
export const TURN_START_HIDE_THRESHOLD_PX = 36;

export interface CurrentTurnStartTarget {
  readonly index: number;
  readonly distanceAboveViewportPx: number;
}

function isUserTurnStartRow(row: unknown): boolean {
  if (typeof row !== "object" || row === null) return false;
  const candidate = row as {
    readonly kind?: unknown;
    readonly message?: { readonly role?: unknown };
  };
  return candidate.kind === "message" && candidate.message?.role === "user";
}

/** Resolves the active turn's start row above the viewport top, or null if already near it. */
export function resolveCurrentTurnStartScrollTarget(
  state: TimelineListMeasurementState | undefined,
  options?: {
    readonly anchorOffset?: number;
    readonly minDistancePx?: number;
  },
): CurrentTurnStartTarget | null {
  if (!state || !state.data || state.data.length === 0) return null;
  const scroll = state.scroll;
  if (typeof scroll !== "number" || !Number.isFinite(scroll) || scroll <= 0) return null;
  const anchorOffset = options?.anchorOffset ?? CHAT_TIMELINE_ANCHOR_OFFSET;
  const minDistancePx = options?.minDistancePx ?? TURN_START_SHOW_THRESHOLD_PX;
  const viewportTop = scroll + anchorOffset;

  const turnStartIndices: number[] = [];
  for (let index = 0; index < state.data.length; index += 1) {
    if (isUserTurnStartRow(state.data[index])) {
      turnStartIndices.push(index);
    }
  }
  const candidates = turnStartIndices.length > 0 ? turnStartIndices : [0];

  let activeIndex: number | null = null;
  let activeTop: number | null = null;
  for (const index of candidates) {
    const top = state.positionAtIndex(index);
    if (typeof top !== "number" || !Number.isFinite(top)) continue;
    if (top <= viewportTop + 4) {
      activeIndex = index;
      activeTop = top;
    } else {
      break;
    }
  }

  if (activeIndex === null || activeTop === null) return null;
  const distanceAboveViewportPx = viewportTop - activeTop;
  if (distanceAboveViewportPx < minDistancePx) return null;
  return { index: activeIndex, distanceAboveViewportPx };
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
