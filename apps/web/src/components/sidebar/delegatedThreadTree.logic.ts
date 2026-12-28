import { scopeThreadRef, scopedThreadKey } from "@prismux/client-runtime/environment";
import type {
  EnvironmentId,
  OrchestrationV2CreationSource,
  ScopedThreadRef,
  ThreadId,
} from "@prismux/core-contracts";
import {
  DEFAULT_WORK_STEPS_COLLAPSE_TIMING,
  type WorkStepsCollapseTiming,
  type WorkStepsDisplay,
} from "@prismux/core-contracts/settings";

import type { SidebarThreadSummary } from "../../types";
import { resolveSidebarRowStatus, resolveThreadLastVisitedAt } from "../Sidebar.logic";

export type DelegatedChildThreadLike = Pick<
  SidebarThreadSummary,
  | "environmentId"
  | "id"
  | "createdAt"
  | "archivedAt"
  | "deletedAt"
  | "lineage"
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "interactionMode"
  | "latestRun"
  | "runtime"
  | "blockedOnThreadWait"
  | "lastVisitedAt"
  | "pendingBackgroundTasks"
> & {
  readonly latestUserMessageAt?: string | null | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | null | undefined;
  readonly source?:
    | {
        readonly creationSource?: OrchestrationV2CreationSource | null | undefined;
      }
    | null
    | undefined;
};

export type DelegatedTreeCollapseTiming = WorkStepsCollapseTiming | "never";

export interface DelegatedTreeExpansionEntry {
  /** Last reconciled auto-expand signal (`true` = should auto-expand, `false` = should auto-collapse). */
  readonly wasRunning: boolean;
  /** User manual override (`null` = follow automatic expand/collapse timing). */
  readonly manualExpanded: boolean | null;
}

/**
 * Maps chat work-steps settings to the sidebar delegated-tree collapse policy so
 * level-2 subagent trees auto-collapse in lockstep with work steps.
 */
export function resolveDelegatedTreeCollapseTiming(input: {
  readonly workStepsDisplay?: WorkStepsDisplay | undefined;
  readonly workStepsCollapseTiming?: WorkStepsCollapseTiming | undefined;
}): DelegatedTreeCollapseTiming {
  if (input.workStepsDisplay === "expanded") return "never";
  return input.workStepsCollapseTiming ?? DEFAULT_WORK_STEPS_COLLAPSE_TIMING;
}

/**
 * Resolves a thread's creation source from either top-level `creationSource` or `thread.source.creationSource`.
 */
export function resolveThreadCreationSource(
  thread: Pick<DelegatedChildThreadLike, "creationSource" | "source">,
): OrchestrationV2CreationSource | null {
  return thread.creationSource ?? thread.source?.creationSource ?? null;
}

/**
 * Strictly matches Prismux MCP-delegated child threads (`relationshipToParent === "subagent"`
 * and `creationSource !== "provider"`), excluding native provider-internal subagents,
 * side chats (`sideChat === true`), archived threads, deleted threads, and orphan threads.
 */
export function isPrismuxDelegatedChildThread(
  thread: Pick<
    DelegatedChildThreadLike,
    "archivedAt" | "deletedAt" | "lineage" | "creationSource" | "source"
  >,
): boolean {
  if (thread.archivedAt !== null) return false;
  if (thread.deletedAt != null) return false;
  if (thread.lineage.sideChat === true) return false;
  if (thread.lineage.relationshipToParent !== "subagent") return false;
  if (thread.lineage.parentThreadId === null) return false;
  if (resolveThreadCreationSource(thread) === "provider") return false;
  return true;
}

/**
 * Returns whether a thread (parent or delegated child) is genuinely actively running right now
 * (preparing, working, waiting on child while runtime is running, or paused mid-turn on
 * approval/user input). NEVER returns `true` for completed (including unseen green-check ✓),
 * failed, limited, or idle threads.
 */
export function isThreadActivelyRunning(
  thread: DelegatedChildThreadLike,
  localLastVisitedAt?: string | undefined,
): boolean {
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const status = resolveSidebarRowStatus({ ...thread, lastVisitedAt });
  if (
    status === "preparing" ||
    status === "working" ||
    status === "approval" ||
    status === "input"
  ) {
    return true;
  }
  if (status === "waiting" && thread.runtime?.status === "running") {
    return true;
  }
  return false;
}

/**
 * Returns whether a delegated child thread is currently running/active (driving both the
 * SVG branch RGB energy conduction and active-child indicators).
 */
export function isDelegatedChildThreadActive(
  thread: DelegatedChildThreadLike,
  localLastVisitedAt?: string | undefined,
): boolean {
  return isThreadActivelyRunning(thread, localLastVisitedAt);
}

function parseOptionalTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function latestTimestampMs(candidates: ReadonlyArray<string | null | undefined>): number | null {
  let latest: number | null = null;
  for (const candidate of candidates) {
    const ms = parseOptionalTimestampMs(candidate);
    if (ms !== null && (latest === null || ms > latest)) {
      latest = ms;
    }
  }
  return latest;
}

/**
 * Returns whether any delegated child belongs to the parent's latest/current turn
 * (i.e. no newer user message or run started in the parent after all delegated children ended).
 */
export function hasDelegatedChildInLatestParentTurn(
  parent: DelegatedChildThreadLike | undefined,
  children: readonly DelegatedChildThreadLike[],
): boolean {
  if (children.length === 0) return false;
  if (parent === undefined) return true;
  const parentTurnBoundaryMs = latestTimestampMs([
    parent.latestUserMessageAt,
    parent.latestRun?.requestedAt,
    parent.latestRun?.startedAt,
  ]);
  if (parentTurnBoundaryMs === null) return true;
  const latestChildMs = latestTimestampMs(
    children.flatMap((child) => [
      child.createdAt,
      child.latestRun?.requestedAt,
      child.latestRun?.startedAt,
      child.latestRun?.completedAt,
    ]),
  );
  if (latestChildMs === null) return true;
  return latestChildMs >= parentTurnBoundaryMs;
}

/**
 * Auto-expands while any delegated child or the parent's delegated turn is actively running,
 * then collapses in lockstep with `workStepsCollapseTiming` (`after-turn` / `next-message` / `never`).
 */
export function shouldDelegatedTreeAutoExpand(input: {
  readonly parent: DelegatedChildThreadLike | undefined;
  readonly children: readonly DelegatedChildThreadLike[];
  readonly collapseTiming?: DelegatedTreeCollapseTiming | undefined;
  readonly localLastVisitedAtById?: Readonly<Record<string, string | undefined>> | undefined;
}): boolean {
  const {
    parent,
    children,
    collapseTiming = DEFAULT_WORK_STEPS_COLLAPSE_TIMING,
    localLastVisitedAtById,
  } = input;
  if (children.length === 0) return false;
  if (collapseTiming === "never") return true;

  const anyChildActive = children.some((child) => {
    const childKey = scopedThreadKey(scopeThreadRef(child.environmentId, child.id));
    return isDelegatedChildThreadActive(child, localLastVisitedAtById?.[childKey]);
  });
  if (anyChildActive) return true;

  const inLatestTurn = hasDelegatedChildInLatestParentTurn(parent, children);
  const parentActive =
    parent !== undefined &&
    isThreadActivelyRunning(
      parent,
      localLastVisitedAtById?.[scopedThreadKey(scopeThreadRef(parent.environmentId, parent.id))],
    );
  if (parentActive && inLatestTurn) return true;

  if (collapseTiming === "next-message") {
    return inLatestTurn;
  }
  return false;
}

function compareChildThreadsChronologically(
  left: Pick<DelegatedChildThreadLike, "createdAt" | "id">,
  right: Pick<DelegatedChildThreadLike, "createdAt" | "id">,
): number {
  const leftMs = Date.parse(left.createdAt);
  const rightMs = Date.parse(right.createdAt);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
    return leftMs - rightMs;
  }
  return left.id.localeCompare(right.id);
}

/**
 * Groups Prismux MCP-delegated level-2 child threads by their parent's scoped thread key
 * (`scopedThreadKey(scopeThreadRef(child.environmentId, child.lineage.parentThreadId))`).
 * Children under each parent are ordered chronologically (oldest first) for a stable tree.
 */
export function groupDelegatedChildThreadsByParent<T extends DelegatedChildThreadLike>(
  threads: readonly T[],
): Map<string, readonly T[]> {
  const mutable = new Map<string, T[]>();
  for (const thread of threads) {
    if (!isPrismuxDelegatedChildThread(thread)) continue;
    const parentThreadId = thread.lineage.parentThreadId;
    if (parentThreadId === null) continue;
    const parentKey = scopedThreadKey(scopeThreadRef(thread.environmentId, parentThreadId));
    const bucket = mutable.get(parentKey);
    if (bucket) {
      bucket.push(thread);
    } else {
      mutable.set(parentKey, [thread]);
    }
  }
  const grouped = new Map<string, readonly T[]>();
  for (const [parentKey, bucket] of mutable) {
    if (bucket.length > 1) {
      bucket.sort(compareChildThreadsChronologically);
    }
    grouped.set(parentKey, bucket);
  }
  return grouped;
}

/** Auto-expands while any child runs, auto-collapses when all finish, honoring manual overrides until state transitions. */
export function resolveDelegatedTreeExpanded(input: {
  readonly hasRunningChild: boolean;
  readonly entry: DelegatedTreeExpansionEntry | undefined;
}): boolean {
  const { hasRunningChild, entry } = input;
  if (entry && entry.wasRunning === hasRunningChild && entry.manualExpanded !== null) {
    return entry.manualExpanded;
  }
  return hasRunningChild;
}

/**
 * Reconciles persisted per-parent expansion entries against the latest running status per parent.
 * Clears manual overrides whenever a parent transitions between running and all-completed so
 * running transitions auto-expand and completion transitions auto-collapse without resurrecting
 * stale overrides from earlier cycles. Returns `previous` unchanged when nothing changed.
 */
export function reconcileDelegatedTreeExpansionMap(
  previous: ReadonlyMap<string, DelegatedTreeExpansionEntry>,
  runningByParent: ReadonlyMap<string, boolean>,
): ReadonlyMap<string, DelegatedTreeExpansionEntry> {
  let changed = false;

  for (const parentKey of previous.keys()) {
    if (!runningByParent.has(parentKey)) {
      changed = true;
      break;
    }
  }
  if (!changed) {
    for (const [parentKey, hasRunning] of runningByParent) {
      const current = previous.get(parentKey);
      if (current === undefined || current.wasRunning !== hasRunning) {
        changed = true;
        break;
      }
    }
  }
  if (!changed) return previous;

  const next = new Map<string, DelegatedTreeExpansionEntry>();
  for (const [parentKey, hasRunning] of runningByParent) {
    const current = previous.get(parentKey);
    if (current && current.wasRunning === hasRunning) {
      next.set(parentKey, current);
    } else {
      next.set(parentKey, {
        wasRunning: hasRunning,
        manualExpanded: null,
      });
    }
  }
  return next;
}

/**
 * Toggles manual expand/collapse for a parent thread while recording the current running state
 * so a subsequent running <-> idle state transition can still trigger automatic behavior.
 */
export function toggleDelegatedTreeExpansion(
  previous: ReadonlyMap<string, DelegatedTreeExpansionEntry>,
  parentKey: string,
  hasRunningChild: boolean,
): Map<string, DelegatedTreeExpansionEntry> {
  const currentExpanded = resolveDelegatedTreeExpanded({
    hasRunningChild,
    entry: previous.get(parentKey),
  });
  const next = new Map(previous);
  next.set(parentKey, {
    wasRunning: hasRunningChild,
    manualExpanded: !currentExpanded,
  });
  return next;
}

/**
 * Collects all attached delegated child thread refs under `parentKey` for cascade archive / delete /
 * settle / unsettle operations. Guards against cycles and returns an empty array for leaf threads.
 */
export function collectDelegatedChildThreadRefs(
  parentKey: string,
  childThreadsByParent: ReadonlyMap<
    string,
    ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ThreadId }>
  >,
): readonly ScopedThreadRef[] {
  const visited = new Set<string>([parentKey]);
  const queue: string[] = [parentKey];
  const collected: ScopedThreadRef[] = [];

  for (let index = 0; index < queue.length; index += 1) {
    const currentParentKey = queue[index]!;
    const children = childThreadsByParent.get(currentParentKey);
    if (!children || children.length === 0) continue;
    for (const child of children) {
      const ref = scopeThreadRef(child.environmentId, child.id);
      const childKey = scopedThreadKey(ref);
      if (visited.has(childKey)) continue;
      visited.add(childKey);
      collected.push(ref);
      queue.push(childKey);
    }
  }

  return collected;
}

export const SIDEBAR_RGB_BORDER_PERIOD_SEC = 3.2;
export const SIDEBAR_LOGO_BREATHE_PERIOD_SEC = 2.2;
export const DELEGATED_TREE_FLOW_PERIOD_SEC = 2.2;
export const DELEGATED_CHILD_PHASE_STAGGER_SEC = 0.16;
export const DELEGATED_TREE_ROW_HEIGHT_PX = 28;
export const DELEGATED_TREE_RAIL_WIDTH_PX = 20;

/**
 * Computes a negative CSS `animation-delay` (in seconds) that aligns an element's animation
 * to the global wall/monotonic clock epoch `t = 0`, optionally trailing by `staggerOffsetSec`.
 *
 * When latched once per activation cycle, elements mounted or activated at arbitrary times
 * stay phase-locked with one another without ever resetting on subsequent React re-renders.
 */
export function computeSyncedAnimationDelaySec(
  nowMs: number,
  periodSec: number,
  staggerOffsetSec = 0,
): string {
  if (!Number.isFinite(nowMs) || !Number.isFinite(periodSec) || periodSec <= 0) {
    return "0s";
  }
  const safeOffset = Number.isFinite(staggerOffsetSec) ? staggerOffsetSec : 0;
  const elapsedSec = nowMs / 1000 - safeOffset;
  const phase = ((elapsedSec % periodSec) + periodSec) % periodSec;
  const rounded = Math.round(phase * 1000) / 1000;
  return rounded === 0 ? "0s" : `-${rounded}s`;
}

export interface DelegatedTreeConnectorRowMeta {
  readonly index: number;
  readonly kind: "middle" | "last";
  readonly isChildActive: boolean;
  readonly conductTrunkBelow: boolean;
}

export interface DelegatedTreeConnectorGeometry {
  readonly totalHeight: number;
  readonly lastActiveIndex: number;
  readonly staticTrunkPath: string | null;
  readonly staticBranchPaths: readonly string[];
  readonly activeCombinedPath: string | null;
  readonly rows: readonly DelegatedTreeConnectorRowMeta[];
}

/**
 * Builds unified continuous SVG path geometry for an entire delegated subthread tree so that
 * active RGB conduction flows along a single seamless trunk + non-overlapping rounded L-bends
 * (eliminating per-row gradient seams and double-drawn overlap hotspots).
 */
export function buildDelegatedTreeConnectorGeometry(
  activeFlags: readonly boolean[],
  rowHeight = DELEGATED_TREE_ROW_HEIGHT_PX,
): DelegatedTreeConnectorGeometry {
  const count = activeFlags.length;
  const totalHeight = count * rowHeight;
  const halfRow = rowHeight / 2;
  const bendRadius = 6;
  const trunkX = 8;
  const endX = DELEGATED_TREE_RAIL_WIDTH_PX;

  let lastActiveIndex = -1;
  for (let index = count - 1; index >= 0; index -= 1) {
    if (activeFlags[index]) {
      lastActiveIndex = index;
      break;
    }
  }

  const rows: DelegatedTreeConnectorRowMeta[] = [];
  const staticBranchPaths: string[] = [];
  const activeSegments: string[] = [];

  // Static continuous vertical trunk from parent row edge to the final child's bend entry.
  const staticTrunkPath =
    count > 1
      ? `M ${trunkX} 0 L ${trunkX} ${(count - 1) * rowHeight + halfRow - bendRadius}`
      : null;

  // Active continuous vertical trunk from parent edge down to the last active child's bend entry.
  if (lastActiveIndex > 0) {
    activeSegments.push(
      `M ${trunkX} 0 L ${trunkX} ${lastActiveIndex * rowHeight + halfRow - bendRadius}`,
    );
  }

  for (let index = 0; index < count; index += 1) {
    const isLast = index === count - 1;
    const isChildActive = activeFlags[index] ?? false;
    const conductTrunkBelow = !isLast && index < lastActiveIndex;
    rows.push({
      index,
      kind: isLast ? "last" : "middle",
      isChildActive,
      conductTrunkBelow,
    });

    const yMid = index * rowHeight + halfRow;
    const bendStartY = yMid - bendRadius;
    // When no trunk spans above the first row, draw straight down from y=0 into the bend.
    const staticBranchPath =
      index === 0 && count === 1
        ? `M ${trunkX} 0 L ${trunkX} ${bendStartY} Q ${trunkX} ${yMid} ${trunkX + bendRadius} ${yMid} L ${endX} ${yMid}`
        : `M ${trunkX} ${bendStartY} Q ${trunkX} ${yMid} ${trunkX + bendRadius} ${yMid} L ${endX} ${yMid}`;
    staticBranchPaths.push(staticBranchPath);

    if (isChildActive) {
      if (index === 0 && lastActiveIndex === 0) {
        activeSegments.push(
          `M ${trunkX} 0 L ${trunkX} ${bendStartY} Q ${trunkX} ${yMid} ${trunkX + bendRadius} ${yMid} L ${endX} ${yMid}`,
        );
      } else {
        activeSegments.push(
          `M ${trunkX} ${bendStartY} Q ${trunkX} ${yMid} ${trunkX + bendRadius} ${yMid} L ${endX} ${yMid}`,
        );
      }
    }
  }

  return {
    totalHeight,
    lastActiveIndex,
    staticTrunkPath,
    staticBranchPaths,
    activeCombinedPath: activeSegments.length > 0 ? activeSegments.join(" ") : null,
    rows,
  };
}

/**
 * Encodes the unified active trunk+branch paths as an inline SVG data-URI mask with both a soft
 * halo track and crisp core conductor path so CSS mask-image clips a single GPU-composited ribbon.
 */
export function buildDelegatedTreeMaskDataUri(
  activeCombinedPath: string,
  totalHeight: number,
  width = DELEGATED_TREE_RAIL_WIDTH_PX,
): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${totalHeight}" viewBox="0 0 ${width} ${totalHeight}" fill="none">` +
    `<path d="${activeCombinedPath}" stroke="rgba(255,255,255,0.28)" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<path d="${activeCombinedPath}" stroke="#ffffff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>` +
    `</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

/**
 * Preserves per-parent child array references across renders whenever every child element in a
 * parent bucket is referentially identical, preventing unnecessary `SidebarThreadRow` and
 * `DelegatedSubthreadTree` memo invalidations while unrelated threads stream.
 */
export function stabilizeDelegatedChildrenByParent<T>(
  previous: ReadonlyMap<string, readonly T[]>,
  next: ReadonlyMap<string, readonly T[]>,
): ReadonlyMap<string, readonly T[]> {
  if (previous.size === 0 && next.size === 0) return previous;
  let allSame = previous.size === next.size;
  const stabilized = new Map<string, readonly T[]>();
  for (const [parentKey, nextChildren] of next) {
    const prevChildren = previous.get(parentKey);
    if (
      prevChildren !== undefined &&
      prevChildren.length === nextChildren.length &&
      prevChildren.every((item, idx) => item === nextChildren[idx])
    ) {
      stabilized.set(parentKey, prevChildren);
    } else {
      stabilized.set(parentKey, nextChildren);
      allSame = false;
    }
  }
  return allSame ? previous : stabilized;
}
