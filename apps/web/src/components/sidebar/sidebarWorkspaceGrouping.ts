import { scopeThreadRef, scopedThreadKey } from "@prismux/client-runtime/environment";
import type {
  EnvironmentThreadShell,
  EnvironmentWorkspace,
} from "@prismux/client-runtime/state/models";
import {
  primaryWorkspaceId,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ThreadId,
  type WorkspaceId,
  type WorkspaceKind,
} from "@prismux/core-contracts";
import { formatModelSlugName } from "@prismux/core-shared/model";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";
import { formatChiefWorkspaceCapsuleTitle } from "../../prismux/chiefMention";
import { parseWslUncPath } from "../../wslPaths";
import { getTriggerDisplayModelName, type ModelEsque } from "../chat/providerIconUtils";
import { resolveSidebarRowStatus, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { DEFAULT_PRIMARY_WORKSPACE_TITLES } from "./orcaProjects/orcaProjectsCopy";

/**
 * Shared HTML5 DnD MIME & CustomEvent bridge between the Orca Compact Sidebar
 * (`SidebarThreadRow`) and the recursive Split Anything workspace (`WorkspaceSplitContainer`).
 * Keep strictly aligned with `#646` Section 4.B.
 */
export const PRISMUX_SPLIT_ITEM_MIME = "application/x-prismux-split-item" as const;
export const PRISMUX_SPLIT_DRAG_EVENT = "prismux:split-drag" as const;
export const PRISMUX_SIDEBAR_PROJECT_DRAG_MIME = "application/x-prismux-sidebar-project" as const;
export const PRISMUX_SIDEBAR_HOST_DRAG_MIME = "application/x-prismux-sidebar-host" as const;
export const PRISMUX_SIDEBAR_WORKSPACE_DRAG_MIME =
  "application/x-prismux-sidebar-workspace" as const;

export type SidebarDropPlacement = "before" | "after";

export function computeSidebarDropPlacement(
  clientY: number,
  rectTop: number,
  rectHeight: number,
): SidebarDropPlacement {
  if (!Number.isFinite(rectHeight) || rectHeight <= 0) return "before";
  return clientY >= rectTop + rectHeight / 2 ? "after" : "before";
}

export function canReorderSidebarProject(input: {
  readonly pinned: boolean;
  readonly pinnedCount: number;
}): boolean {
  // Single pinned project stays locked in place; 2+ pinned projects can reorder strictly
  // within the pinned zone. Unpinned projects always remain draggable (preserving their
  // leading grip slot, alignment gap, and drag feedback), while drops onto pinned projects
  // remain blocked by `canDropSidebarProject`.
  return input.pinned ? input.pinnedCount > 1 : true;
}

export function canDropSidebarProject(
  dragged: {
    readonly projectKey: string;
    readonly environmentId: string;
    readonly hostKey?: string | undefined;
    readonly pinned?: boolean | undefined;
  },
  target: {
    readonly projectKey: string;
    readonly environmentId: string;
    readonly hostKey?: string | undefined;
    readonly pinned?: boolean | undefined;
  },
  hostGrouped: boolean,
): boolean {
  if (!dragged.projectKey || !target.projectKey) return false;
  if (Boolean(dragged.pinned) !== Boolean(target.pinned)) return false;
  if (dragged.projectKey === target.projectKey) return false;
  const draggedHost = dragged.hostKey ?? dragged.environmentId;
  const targetHost = target.hostKey ?? target.environmentId;
  if (hostGrouped && draggedHost !== targetHost) return false;
  return true;
}

export function canDropSidebarHost(draggedHostId: string, targetHostId: string): boolean {
  return Boolean(draggedHostId && targetHostId && draggedHostId !== targetHostId);
}

export function canReorderSidebarWorkspace(workspaceCount: number): boolean {
  return workspaceCount > 1;
}

export function canDropSidebarWorkspace(
  dragged: {
    readonly projectKey: string;
    readonly workspaceKey: string;
  },
  target: {
    readonly projectKey: string;
    readonly workspaceKey: string;
  },
): boolean {
  if (!dragged.projectKey || !target.projectKey) return false;
  if (!dragged.workspaceKey || !target.workspaceKey) return false;
  if (dragged.projectKey !== target.projectKey) return false;
  return dragged.workspaceKey !== target.workspaceKey;
}

/**
 * Computes workspace drop placement, eliminating dead no-op half-card zones on
 * immediately adjacent neighbors (especially tall multi-thread cards): dragging
 * onto the immediate previous card snaps to `"before"`, onto the immediate next
 * card snaps to `"after"`, and non-adjacent targets use the standard midpoint split.
 */
export function computeSidebarWorkspaceDropPlacement(input: {
  readonly clientY: number;
  readonly rectTop: number;
  readonly rectHeight: number;
  readonly visibleWorkspaceKeys: readonly string[];
  readonly draggedWorkspaceKey: string;
  readonly targetWorkspaceKey: string;
}): SidebarDropPlacement {
  const draggedIdx = input.visibleWorkspaceKeys.indexOf(input.draggedWorkspaceKey);
  const targetIdx = input.visibleWorkspaceKeys.indexOf(input.targetWorkspaceKey);
  if (draggedIdx >= 0 && targetIdx >= 0) {
    if (targetIdx === draggedIdx - 1) return "before";
    if (targetIdx === draggedIdx + 1) return "after";
  }
  return computeSidebarDropPlacement(input.clientY, input.rectTop, input.rectHeight);
}

export function computeAdjacentMoveTarget(
  ids: readonly string[],
  itemId: string,
  direction: "up" | "down",
): { readonly targetId: string; readonly placement: SidebarDropPlacement } | null {
  const index = ids.indexOf(itemId);
  if (index < 0) return null;
  if (direction === "up") {
    const prevId = ids[index - 1];
    return prevId !== undefined ? { targetId: prevId, placement: "before" } : null;
  }
  const nextId = ids[index + 1];
  return nextId !== undefined ? { targetId: nextId, placement: "after" } : null;
}

export interface SidebarThreadSplitDragPayload {
  readonly kind: "sidebar-thread";
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly providerId?: string | null;
  readonly instanceId?: ProviderInstanceId | null;
}

export interface PrismuxSplitDragEventDetail {
  readonly active: boolean;
  readonly payload: SidebarThreadSplitDragPayload | null;
}

export function dispatchSidebarSplitDragEvent(
  active: boolean,
  payload: SidebarThreadSplitDragPayload | null,
): void {
  if (typeof window === "undefined" || typeof CustomEvent === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<PrismuxSplitDragEventDetail>(PRISMUX_SPLIT_DRAG_EVENT, {
      detail: { active, payload },
    }),
  );
}

/**
 * Normalizes any model slug or catalog entry into a clean Title-Case short name
 * (`6.2 Astra`, `6 Astra`, `Fable 5.2`, `Opus 5.5`, `4 Neon`, `Grok 4.7`) —
 * never leaking raw lowercase hyphenated slugs or routing gateway prefixes.
 */
export function resolveSidebarModelShortName(input: {
  readonly modelSlug: string;
  readonly selectedModel?: ModelEsque | null | undefined;
  readonly driverKind?: ProviderDriverKind | null | undefined;
}): string {
  const rawSlug = input.modelSlug.trim();
  const candidate = input.selectedModel
    ? getTriggerDisplayModelName(input.selectedModel, input.driverKind).trim()
    : formatModelSlugName(rawSlug).trim();

  if (!candidate) {
    return formatModelSlugName(rawSlug) || rawSlug;
  }

  // Guard against catalog entries whose display name is still a raw lowercase slug or prefixed wire id.
  if (
    /^(?:[a-z0-9._-]+\/)+[a-z0-9._-]+$/i.test(candidate) ||
    /^(?:gpt|claude|gemini|grok|opus|sonnet|haiku|fable|deepseek|qwen|glm)[-_]/i.test(candidate) ||
    /^[a-z0-9]+(?:[-_][a-z0-9.]+)+$/.test(candidate)
  ) {
    const normalized = formatModelSlugName(candidate).trim();
    if (normalized) return normalized;
  }

  return candidate;
}

import {
  isChiefWorkspacePath,
  isChiefWorkspaceProject,
} from "@prismux/core-shared/chiefWorkspacePath";

export { isChiefWorkspacePath, isChiefWorkspaceProject };

/**
 * Single source of truth for Chief Secretary protected threads whose lifecycle
 * (settle, pin, snooze, archive, delete, rename, title regeneration, worktree/branch switching)
 * must remain locked across keyboard shortcuts, menus, command palette, and underlying mutations.
 */
export function isChiefProtectedThread(input: {
  readonly threadId?: string | null | undefined;
  readonly project?: Parameters<typeof isChiefWorkspaceProject>[0];
  readonly projectCwd?: string | null | undefined;
  readonly worktreePath?: string | null | undefined;
}): boolean {
  if (typeof input.threadId === "string" && input.threadId.startsWith("chief-main-")) {
    return true;
  }
  if (input.project && isChiefWorkspaceProject(input.project)) {
    return true;
  }
  if (typeof input.projectCwd === "string" && isChiefWorkspacePath(input.projectCwd)) {
    return true;
  }
  if (typeof input.worktreePath === "string" && isChiefWorkspacePath(input.worktreePath)) {
    return true;
  }
  return false;
}

export const PRIMARY_WORKTREE_SENTINEL = "__primary__" as const;

export function isChiefWorkspaceGroup(
  group:
    | {
        readonly workspaceRoot?: string | null | undefined;
        readonly memberProjects?: ReadonlyArray<{
          readonly id?: string | null | undefined;
          readonly workspaceRoot?: string | null | undefined;
          readonly cwd?: string | null | undefined;
        }>;
      }
    | null
    | undefined,
): boolean {
  if (!group) return false;
  if (isChiefWorkspacePath(group.workspaceRoot)) {
    return true;
  }
  return Boolean(group.memberProjects?.some((member) => isChiefWorkspaceProject(member)));
}

export { formatChiefWorkspaceCapsuleTitle };

export type SidebarWorkspaceStatus = "working" | "attention" | "failed" | "ready" | "idle";

export interface SidebarWorkspaceGroup<
  TThread extends EnvironmentThreadShell = EnvironmentThreadShell,
> {
  readonly workspaceKey: string;
  readonly workspaceId: WorkspaceId | null;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly kind: WorkspaceKind;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly title: string;
  readonly hasCustomTitle: boolean;
  readonly isPrimary: boolean;
  readonly isSelected: boolean;
  readonly status: SidebarWorkspaceStatus;
  readonly threads: readonly TThread[];
  readonly latestActivityMs: number;
}

const GENERIC_DEFAULT_BRANCHES = new Set(["main", "master", "develop", "dev", "head"]);
const OPAQUE_WORKTREE_BASENAME_PATTERN = /^(?:prismux|t3)[-_][0-9a-f]{6,}$/i;

export function isDefaultLikeWorkspaceBranch(branch: string | null | undefined): boolean {
  const trimmed = branch?.trim();
  if (!trimmed) return true;
  const leaf = extractBranchLeaf(trimmed).toLowerCase();
  return trimmed.toLowerCase() === leaf && GENERIC_DEFAULT_BRANCHES.has(leaf);
}

function normalizeWorkspacePathForMatch(rawPath: string | null | undefined): string | null {
  if (!rawPath) return null;
  const cleaned = rawPath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!cleaned) return null;
  return cleaned.toLowerCase();
}

function extractPathBasename(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.at(-1)?.trim() ?? "";
}

function extractBranchLeaf(branch: string): string {
  const cleaned = branch.trim().replace(/^refs\/heads\//i, "");
  if (!cleaned) return "";
  const parts = cleaned.split("/").filter(Boolean);
  return parts.at(-1)?.trim() ?? cleaned;
}

export function resolveWorkspaceGroupKey(
  thread: Pick<EnvironmentThreadShell, "worktreePath" | "branch" | "workspaceId">,
): string {
  if (thread.workspaceId) {
    return String(thread.workspaceId);
  }
  const worktreeKey = thread.worktreePath?.trim();
  if (!worktreeKey) {
    // Primary workspace is unique per project regardless of branch switches.
    return PRIMARY_WORKTREE_SENTINEL;
  }
  return worktreeKey;
}

export function resolveWorkspaceHasCustomTitle(input: {
  readonly isPrimary: boolean;
  readonly hasCustomTitle?: boolean | undefined;
  readonly explicitTitle?: string | null | undefined;
  readonly projectDisplayName: string;
}): boolean {
  const explicit = input.explicitTitle?.trim();
  if (!explicit) return false;
  if (input.hasCustomTitle === true) return true;
  if (input.hasCustomTitle === false) return false;
  if (!input.isPrimary) return true;
  const lower = explicit.toLowerCase();
  if (DEFAULT_PRIMARY_WORKSPACE_TITLES.has(lower)) return false;
  const projectLower = input.projectDisplayName.trim().toLowerCase();
  if (projectLower.length > 0 && lower === projectLower) return false;
  return true;
}

export function resolveWorkspaceDisplayLabel(
  workspace: Pick<SidebarWorkspaceGroup, "isPrimary" | "title" | "branch"> & {
    readonly hasCustomTitle?: boolean | undefined;
  },
): string {
  if (workspace.isPrimary && workspace.hasCustomTitle !== true) {
    return workspace.branch?.trim() || workspace.title;
  }
  return workspace.title;
}

export function deriveWorkspaceCardTitle(input: {
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly projectDisplayName: string;
  readonly threads: ReadonlyArray<Pick<EnvironmentThreadShell, "title">>;
  readonly explicitTitle?: string | null | undefined;
  readonly hasCustomTitle?: boolean | undefined;
  readonly isPrimary?: boolean | undefined;
}): string {
  const explicit = input.explicitTitle?.trim();
  const projectName = input.projectDisplayName.trim();
  if (explicit) {
    if (input.isPrimary && input.hasCustomTitle !== true) {
      if (DEFAULT_PRIMARY_WORKSPACE_TITLES.has(explicit.toLowerCase())) {
        return projectName || explicit;
      }
      return explicit;
    }
    return explicit;
  }

  if (input.isPrimary) {
    if (projectName) return projectName;
  }

  const trimmedWorktree = input.worktreePath?.trim() || null;
  const trimmedBranch = input.branch?.trim() || null;
  const branchLeaf = trimmedBranch ? extractBranchLeaf(trimmedBranch) : "";
  const hasFeatureBranch =
    branchLeaf.length > 0 && !GENERIC_DEFAULT_BRANCHES.has(branchLeaf.toLowerCase());

  if (trimmedWorktree !== null) {
    const basename = extractPathBasename(trimmedWorktree);
    if (basename.length > 0 && !OPAQUE_WORKTREE_BASENAME_PATTERN.test(basename)) {
      return basename;
    }
    if (input.threads.length === 1) {
      const onlyTitle = input.threads[0]?.title.trim();
      if (onlyTitle) return onlyTitle;
    }
    if (hasFeatureBranch) {
      return branchLeaf;
    }
  } else if (hasFeatureBranch && !input.isPrimary) {
    return branchLeaf;
  }

  if (projectName) return projectName;

  const firstTitle = input.threads[0]?.title.trim();
  return firstTitle || m(msg("Workspace"));
}

function resolveThreadActivityMs(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "updatedAt" | "createdAt">,
): number {
  const iso = thread.latestRun?.completedAt ?? thread.updatedAt ?? thread.createdAt;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function resolveWorkspaceTimestampMs(
  workspace: Pick<EnvironmentWorkspace, "updatedAt" | "createdAt">,
): number {
  const parsed = Date.parse(workspace.updatedAt || workspace.createdAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseOptionalTimestampMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function resolveWorkspaceOrderLookupKeys(bucket: {
  readonly workspaceKey: string;
  readonly isPrimary: boolean;
  readonly worktreePath: string | null;
}): readonly string[] {
  const keys = [bucket.workspaceKey];
  if (bucket.isPrimary && bucket.workspaceKey !== PRIMARY_WORKTREE_SENTINEL) {
    keys.push(PRIMARY_WORKTREE_SENTINEL);
  }
  if (bucket.worktreePath) {
    keys.push(bucket.worktreePath);
    const normalized = normalizeWorkspacePathForMatch(bucket.worktreePath);
    if (normalized) {
      keys.push(normalized);
    }
  }
  return keys;
}

export function resolveWorkspaceStatus(
  threads: readonly EnvironmentThreadShell[],
  localLastVisitedAtById: Readonly<Record<string, string | undefined>> = {},
): SidebarWorkspaceStatus {
  let sawAttention = false;
  let sawFailed = false;
  let sawReady = false;

  for (const thread of threads) {
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const lastVisitedAt = resolveThreadLastVisitedAt(
      thread.lastVisitedAt,
      localLastVisitedAtById[threadKey],
    );
    const rowStatus = resolveSidebarRowStatus({ ...thread, lastVisitedAt });
    if (rowStatus === "working" || rowStatus === "preparing") {
      return "working";
    }
    if (rowStatus === "approval" || rowStatus === "input" || rowStatus === "request") {
      sawAttention = true;
    } else if (rowStatus === "failed" || rowStatus === "limited") {
      sawFailed = true;
    } else if (rowStatus === "ready" && thread.latestRun !== null) {
      sawReady = true;
    }
  }

  if (sawAttention) return "attention";
  if (sawFailed) return "failed";
  if (sawReady) return "ready";
  return "idle";
}

/**
 * Partitions a project's threads into first-class workspaces: primary checkout threads
 * always coalesce into the unique primary workspace, sorted first ahead of worktrees/logicals.
 */
export function groupProjectThreadsByWorkspace<
  TThread extends EnvironmentThreadShell = EnvironmentThreadShell,
>(
  threads: readonly TThread[],
  options: {
    readonly projectDisplayName: string;
    readonly activeThreadKey: string | null;
    readonly activeWorkspaceKey?: string | null | undefined;
    readonly localLastVisitedAtById?: Readonly<Record<string, string | undefined>> | undefined;
    readonly persistedWorkspaces?: readonly EnvironmentWorkspace[] | undefined;
    readonly preferredWorkspaceOrder?: readonly string[] | undefined;
    readonly environmentId?: EnvironmentId | undefined;
    readonly projectId?: ProjectId | undefined;
  },
): SidebarWorkspaceGroup<TThread>[] {
  const activePersisted = (options.persistedWorkspaces ?? []).filter(
    (workspace) => workspace.archivedAt === null,
  );
  if (threads.length === 0 && activePersisted.length === 0) return [];

  interface WorkspaceBucket {
    workspaceKey: string;
    workspaceId: WorkspaceId | null;
    environmentId: EnvironmentId | null;
    projectId: ProjectId | null;
    kind: WorkspaceKind;
    worktreePath: string | null;
    branch: string | null;
    explicitTitle: string | null;
    hasCustomTitle: boolean | undefined;
    threads: TThread[];
    createdAtMs: number;
    latestActivityMs: number;
    latestBranchActivityMs: number;
    firstOrder: number;
  }

  const buckets = new Map<string, WorkspaceBucket>();
  const bucketByWorkspaceId = new Map<string, WorkspaceBucket>();
  const bucketByWorktreePath = new Map<string, WorkspaceBucket>();
  let primaryBucket: WorkspaceBucket | null = null;
  let orderCursor = 0;

  const registerBucket = (bucket: WorkspaceBucket) => {
    buckets.set(bucket.workspaceKey, bucket);
    if (bucket.workspaceId) {
      bucketByWorkspaceId.set(String(bucket.workspaceId), bucket);
    }
    const normalizedPath = normalizeWorkspacePathForMatch(bucket.worktreePath);
    if (normalizedPath && !bucketByWorktreePath.has(normalizedPath)) {
      bucketByWorktreePath.set(normalizedPath, bucket);
    }
    if (bucket.kind === "primary" && primaryBucket === null) {
      primaryBucket = bucket;
    }
  };

  for (const workspace of activePersisted) {
    const isPrimary = workspace.kind === "primary";
    // Collapse any accidental duplicate primary records into the single canonical primary bucket.
    if (isPrimary && primaryBucket !== null) {
      bucketByWorkspaceId.set(String(workspace.id), primaryBucket);
      continue;
    }
    const scopedKey = `${workspace.environmentId}:${workspace.id}`;
    const workspaceTimestampMs = resolveWorkspaceTimestampMs(workspace);
    const persistedBranch = workspace.branch?.trim() || null;
    const bucket: WorkspaceBucket = {
      workspaceKey: scopedKey,
      workspaceId: workspace.id,
      environmentId: workspace.environmentId,
      projectId: workspace.projectId,
      kind: workspace.kind,
      worktreePath: workspace.worktreePath?.trim() || null,
      branch: persistedBranch,
      explicitTitle: workspace.title.trim() || null,
      hasCustomTitle: workspace.hasCustomTitle,
      threads: [],
      createdAtMs: parseOptionalTimestampMs(workspace.createdAt),
      latestActivityMs: workspaceTimestampMs,
      latestBranchActivityMs: persistedBranch ? workspaceTimestampMs : -1,
      firstOrder: orderCursor++,
    };
    registerBucket(bucket);
  }

  const ensurePrimaryBucket = (fallbackThread?: TThread): WorkspaceBucket => {
    if (primaryBucket) return primaryBucket;
    const envId = options.environmentId ?? fallbackThread?.environmentId ?? null;
    const projId = options.projectId ?? fallbackThread?.projectId ?? null;
    const primaryId = projId ? primaryWorkspaceId(projId) : null;
    const workspaceKey = envId && primaryId ? `${envId}:${primaryId}` : PRIMARY_WORKTREE_SENTINEL;
    const bucket: WorkspaceBucket = {
      workspaceKey,
      workspaceId: primaryId,
      environmentId: envId,
      projectId: projId,
      kind: "primary",
      worktreePath: null,
      branch: fallbackThread?.branch?.trim() || null,
      explicitTitle: null,
      hasCustomTitle: false,
      threads: [],
      createdAtMs: parseOptionalTimestampMs(fallbackThread?.createdAt),
      latestActivityMs: 0,
      latestBranchActivityMs: -1,
      firstOrder: orderCursor++,
    };
    registerBucket(bucket);
    return bucket;
  };

  for (const thread of threads) {
    const worktreePath = thread.worktreePath?.trim() || null;
    const normalizedPath = normalizeWorkspacePathForMatch(worktreePath);
    const branch = thread.branch?.trim() || null;
    const activityMs = resolveThreadActivityMs(thread);

    let bucket: WorkspaceBucket | undefined;
    if (thread.workspaceId) {
      bucket = bucketByWorkspaceId.get(String(thread.workspaceId));
    }
    if (!bucket && normalizedPath) {
      bucket = bucketByWorktreePath.get(normalizedPath);
    }
    if (!bucket && worktreePath === null) {
      bucket = ensurePrimaryBucket(thread);
    }
    if (!bucket) {
      const syntheticKey =
        thread.workspaceId && thread.environmentId
          ? `${thread.environmentId}:${thread.workspaceId}`
          : resolveWorkspaceGroupKey(thread);
      bucket = buckets.get(syntheticKey);
      if (!bucket) {
        bucket = {
          workspaceKey: syntheticKey,
          workspaceId: thread.workspaceId ?? null,
          environmentId: thread.environmentId,
          projectId: thread.projectId,
          kind: worktreePath ? "worktree" : "primary",
          worktreePath,
          branch,
          explicitTitle: null,
          hasCustomTitle: false,
          threads: [],
          createdAtMs: parseOptionalTimestampMs(thread.createdAt),
          latestActivityMs: activityMs,
          latestBranchActivityMs: -1,
          firstOrder: orderCursor++,
        };
        registerBucket(bucket);
      }
    }

    bucket.threads.push(thread);
    const threadCreatedMs = parseOptionalTimestampMs(thread.createdAt);
    if (threadCreatedMs > 0 && (bucket.createdAtMs === 0 || threadCreatedMs < bucket.createdAtMs)) {
      bucket.createdAtMs = threadCreatedMs;
    }
    if (activityMs > bucket.latestActivityMs) {
      bucket.latestActivityMs = activityMs;
    }
    if (branch && activityMs >= bucket.latestBranchActivityMs) {
      // Keep the most recent branch visible on the workspace card subtitle (especially for primary).
      if (bucket.kind === "primary" || !bucket.branch) {
        bucket.branch = branch;
        bucket.latestBranchActivityMs = activityMs;
      }
    }
  }

  const localVisited = options.localLastVisitedAtById ?? {};
  const entries = [...buckets.values()].map((bucket) => {
    const isPrimary = bucket.kind === "primary";
    const isSelectedByThread =
      options.activeThreadKey !== null &&
      bucket.threads.some(
        (thread) =>
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) ===
          options.activeThreadKey,
      );
    const isSelectedByWorkspace =
      options.activeWorkspaceKey !== null &&
      options.activeWorkspaceKey !== undefined &&
      bucket.workspaceKey === options.activeWorkspaceKey;
    const hasCustomTitle = resolveWorkspaceHasCustomTitle({
      isPrimary,
      hasCustomTitle: bucket.hasCustomTitle,
      explicitTitle: bucket.explicitTitle,
      projectDisplayName: options.projectDisplayName,
    });
    return {
      workspaceKey: bucket.workspaceKey,
      workspaceId: bucket.workspaceId,
      environmentId: bucket.environmentId,
      projectId: bucket.projectId,
      kind: bucket.kind,
      worktreePath: bucket.worktreePath,
      branch: bucket.branch,
      title: deriveWorkspaceCardTitle({
        worktreePath: bucket.worktreePath,
        branch: bucket.branch,
        projectDisplayName: options.projectDisplayName,
        threads: bucket.threads,
        explicitTitle: bucket.explicitTitle,
        hasCustomTitle,
        isPrimary,
      }),
      hasCustomTitle,
      isPrimary,
      isSelected: isSelectedByThread || isSelectedByWorkspace,
      status: resolveWorkspaceStatus(bucket.threads, localVisited),
      threads: bucket.threads,
      createdAtMs: bucket.createdAtMs,
      latestActivityMs: bucket.latestActivityMs,
      firstOrder: bucket.firstOrder,
    };
  });

  const preferredWorkspaceIndex = new Map<string, number>();
  if (options.preferredWorkspaceOrder) {
    for (const [index, rawKey] of options.preferredWorkspaceOrder.entries()) {
      const trimmed = rawKey.trim();
      if (!trimmed) continue;
      if (!preferredWorkspaceIndex.has(trimmed)) {
        preferredWorkspaceIndex.set(trimmed, index);
      }
      const normalizedPath = normalizeWorkspacePathForMatch(trimmed);
      if (normalizedPath && !preferredWorkspaceIndex.has(normalizedPath)) {
        preferredWorkspaceIndex.set(normalizedPath, index);
      }
    }
  }
  const hasManualWorkspaceOrder = preferredWorkspaceIndex.size > 0;
  const resolvePreferredIndex = (entry: (typeof entries)[number]): number | undefined => {
    for (const candidateKey of resolveWorkspaceOrderLookupKeys(entry)) {
      const matched = preferredWorkspaceIndex.get(candidateKey);
      if (matched !== undefined) return matched;
    }
    return undefined;
  };

  entries.sort((left, right) => {
    if (hasManualWorkspaceOrder) {
      const leftPref = resolvePreferredIndex(left);
      const rightPref = resolvePreferredIndex(right);
      if (leftPref !== undefined || rightPref !== undefined) {
        if (leftPref === undefined) return 1;
        if (rightPref === undefined) return -1;
        if (leftPref !== rightPref) return leftPref - rightPref;
      }
      // Once the user has manually positioned branches in this project, never
      // auto-bump branches by latestActivityMs — keep newly created unseen
      // branches in a stable creation-time order after manually ordered ones.
      if (left.createdAtMs > 0 && right.createdAtMs > 0 && left.createdAtMs !== right.createdAtMs) {
        return left.createdAtMs - right.createdAtMs;
      }
      if (left.firstOrder !== right.firstOrder) {
        return left.firstOrder - right.firstOrder;
      }
      return left.workspaceKey.localeCompare(right.workspaceKey);
    }
    if (left.isPrimary !== right.isPrimary) return left.isPrimary ? -1 : 1;
    if (left.latestActivityMs !== right.latestActivityMs) {
      return right.latestActivityMs - left.latestActivityMs;
    }
    return left.firstOrder - right.firstOrder;
  });

  return entries.map(({ firstOrder: _ignored, createdAtMs: _createdAtMs, ...group }) => group);
}

/**
 * Option A Smart Adaptive Flattening: when a project only has its unique primary
 * workspace (no extra Git worktrees or logical workspaces), flatten away the redundant
 * outer workspace wrapper and attach threads directly beneath the project header.
 */
export function shouldFlattenProjectWorkspaces(
  workspaces: readonly Pick<SidebarWorkspaceGroup, "isPrimary">[],
): boolean {
  return workspaces.length === 1 && workspaces[0]?.isPrimary === true;
}

export const VIRTUAL_WSL_HOST_KEY_PREFIX = "wsl-unc:" as const;
const WSL_HOST_DISTRO_PATTERN = /\bWSL\s*\(([^)]+)\)/i;

export function extractWslDistroFromHostLabel(label: string): string | null {
  const match = WSL_HOST_DISTRO_PATTERN.exec(label);
  const distro = match?.[1]?.trim();
  return distro && distro.length > 0 ? distro : null;
}

export function isWslHostDescriptor(
  host: Pick<SidebarHostDescriptor, "environmentId" | "label" | "hostname" | "isWsl">,
): boolean {
  if (host.isWsl === true) return true;
  if (/^wsl:/i.test(String(host.environmentId))) return true;
  if (/\bwsl\b/i.test(host.label)) return true;
  if (host.hostname?.trim().toLowerCase() === "wsl") return true;
  return false;
}

export function resolveVirtualWslHostKey(distro: string): string {
  return `${VIRTUAL_WSL_HOST_KEY_PREFIX}${distro.trim().toLowerCase()}`;
}

export interface SidebarHostDescriptor {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly hostname?: string | null | undefined;
  readonly machine: EnvironmentMachineKind;
  readonly isPrimary: boolean;
  readonly isConnected: boolean;
  readonly isWsl?: boolean | undefined;
}

export interface SidebarHostFolderEntry<
  TFolder extends {
    readonly group: {
      readonly environmentId: EnvironmentId;
      readonly projectKey: string;
      readonly displayName: string;
    };
    readonly threads: readonly EnvironmentThreadShell[];
  },
> {
  readonly folder: TFolder;
  readonly workspaces: readonly SidebarWorkspaceGroup[];
  readonly flattened: boolean;
  readonly primaryWorkspace: SidebarWorkspaceGroup | null;
}

export interface SidebarHostGroup<
  TFolder extends {
    readonly group: {
      readonly environmentId: EnvironmentId;
      readonly projectKey: string;
      readonly displayName: string;
    };
    readonly threads: readonly EnvironmentThreadShell[];
  },
> {
  readonly hostKey: string;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly hostname: string | null;
  readonly machine: EnvironmentMachineKind;
  readonly isPrimary: boolean;
  readonly isConnected: boolean;
  readonly isWsl: boolean;
  readonly workspaceCount: number;
  readonly folders: readonly SidebarHostFolderEntry<TFolder>[];
}

function normalizeDimmedHostname(
  label: string,
  hostname: string | null | undefined,
): string | null {
  const trimmed = hostname?.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === label.trim().toLowerCase()) return null;
  return trimmed;
}

interface ResolvedHostTarget {
  readonly hostKey: string;
  readonly environmentId: EnvironmentId;
  readonly syntheticWslDistro: string | null;
}

function resolveMemberHostTarget(
  environmentId: EnvironmentId,
  workspaceRoot: string | null | undefined,
  hosts: readonly SidebarHostDescriptor[],
): ResolvedHostTarget {
  const wslUnc = workspaceRoot ? parseWslUncPath(workspaceRoot) : null;
  if (wslUnc) {
    const targetDistroLower = wslUnc.distro.toLowerCase();
    const liveWslHost = hosts.find((host) => {
      if (!isWslHostDescriptor(host)) return false;
      const envIdStr = String(host.environmentId);
      if (envIdStr.toLowerCase() === `wsl:${targetDistroLower}`) return true;
      const labelDistro = extractWslDistroFromHostLabel(host.label);
      return labelDistro?.toLowerCase() === targetDistroLower;
    });
    if (liveWslHost) {
      return {
        hostKey: String(liveWslHost.environmentId),
        environmentId: liveWslHost.environmentId,
        syntheticWslDistro: null,
      };
    }
    return {
      hostKey: resolveVirtualWslHostKey(wslUnc.distro),
      environmentId,
      syntheticWslDistro: wslUnc.distro,
    };
  }

  return {
    hostKey: String(environmentId),
    environmentId,
    syntheticWslDistro: null,
  };
}

/**
 * Groups sidebar project folders by execution host (`hostKey`), splitting cross-host
 * repository groups (e.g. Windows + WSL checkouts of the same repo) and routing Windows
 * WSL UNC paths (`\\wsl.localhost\<distro>\...`) into independent WSL host capsules.
 */
export function groupProjectFoldersByHost<
  TFolder extends {
    readonly group: {
      readonly environmentId: EnvironmentId;
      readonly id?: ProjectId | undefined;
      readonly projectKey: string;
      readonly displayName: string;
      readonly workspaceRoot?: string | null | undefined;
      readonly memberProjects?:
        | readonly {
            readonly id: ProjectId;
            readonly environmentId: EnvironmentId;
            readonly workspaceRoot: string;
          }[]
        | undefined;
      readonly memberProjectRefs?:
        | readonly {
            readonly environmentId: EnvironmentId;
            readonly projectId: ProjectId;
          }[]
        | undefined;
      readonly groupedProjectCount?: number | undefined;
    };
    readonly collapsed?: boolean | undefined;
    readonly threads: readonly EnvironmentThreadShell[];
    readonly hiddenThreads?: readonly EnvironmentThreadShell[];
  },
>(input: {
  readonly folders: readonly TFolder[];
  readonly hosts: readonly SidebarHostDescriptor[];
  readonly preferredHostOrder?: readonly string[] | undefined;
  readonly preferredWorkspaceOrderByProjectKey?:
    | Readonly<Record<string, readonly string[]>>
    | undefined;
  readonly activeThreadKey: string | null;
  readonly activeWorkspaceKey?: string | null | undefined;
  readonly workspacesByProjectKey?:
    | ReadonlyMap<string, readonly EnvironmentWorkspace[]>
    | undefined;
  readonly localLastVisitedAtById?: Readonly<Record<string, string | undefined>> | undefined;
}): SidebarHostGroup<TFolder>[] {
  if (input.folders.length === 0) return [];

  const hostById = new Map<EnvironmentId, SidebarHostDescriptor>(
    input.hosts.map((host) => [host.environmentId, host] as const),
  );
  const hostOrder = new Map<EnvironmentId, number>(
    input.hosts.map((host, index) => [host.environmentId, index] as const),
  );
  const preferredHostIndex = new Map<string, number>();
  if (input.preferredHostOrder) {
    for (const [index, hostId] of input.preferredHostOrder.entries()) {
      if (hostId && !preferredHostIndex.has(hostId)) {
        preferredHostIndex.set(hostId, index);
      }
    }
  }

  const byHost = new Map<
    string,
    {
      environmentId: EnvironmentId;
      syntheticWslDistro: string | null;
      folders: SidebarHostFolderEntry<TFolder>[];
      workspaceCount: number;
    }
  >();

  const appendFolderSlice = (
    target: ResolvedHostTarget,
    sliceFolder: TFolder,
    persistedWorkspaces: readonly EnvironmentWorkspace[] | undefined,
  ) => {
    const envId = sliceFolder.group.environmentId;
    const preferredWorkspaceOrder =
      input.preferredWorkspaceOrderByProjectKey?.[sliceFolder.group.projectKey];
    const allWorkspaces = groupProjectThreadsByWorkspace(sliceFolder.threads, {
      projectDisplayName: sliceFolder.group.displayName,
      activeThreadKey: input.activeThreadKey,
      activeWorkspaceKey: input.activeWorkspaceKey,
      localLastVisitedAtById: input.localLastVisitedAtById,
      persistedWorkspaces,
      preferredWorkspaceOrder,
      environmentId: envId,
      projectId: sliceFolder.group.id,
    });
    // When a project folder is collapsed, fold away ALL workspace cards completely
    // (even if the active route thread or active draft workspace belongs to this project)
    // so opening a session never prevents collapsing its project.
    const visibleWorkspaces = sliceFolder.collapsed === true ? [] : allWorkspaces;

    // When a folder is collapsed, count workspaces across its hidden threads & persisted records so the host pill stays accurate.
    const countSourceThreads =
      sliceFolder.hiddenThreads && sliceFolder.hiddenThreads.length > 0
        ? [...sliceFolder.threads, ...sliceFolder.hiddenThreads]
        : sliceFolder.threads;
    const countSourceWorkspaces =
      countSourceThreads.length === sliceFolder.threads.length
        ? allWorkspaces
        : groupProjectThreadsByWorkspace(countSourceThreads, {
            projectDisplayName: sliceFolder.group.displayName,
            activeThreadKey: input.activeThreadKey,
            activeWorkspaceKey: input.activeWorkspaceKey,
            localLastVisitedAtById: input.localLastVisitedAtById,
            persistedWorkspaces,
            preferredWorkspaceOrder,
            environmentId: envId,
            projectId: sliceFolder.group.id,
          });
    const folderWorkspaceCount = countSourceWorkspaces.length;
    const flattened = shouldFlattenProjectWorkspaces(countSourceWorkspaces);
    const primaryWorkspace = flattened ? (countSourceWorkspaces[0] ?? null) : null;

    const existing = byHost.get(target.hostKey);
    const folderEntry: SidebarHostFolderEntry<TFolder> = {
      folder: sliceFolder,
      workspaces: visibleWorkspaces,
      flattened,
      primaryWorkspace,
    };
    if (existing) {
      existing.folders.push(folderEntry);
      existing.workspaceCount += folderWorkspaceCount;
    } else {
      byHost.set(target.hostKey, {
        environmentId: target.environmentId,
        syntheticWslDistro: target.syntheticWslDistro,
        folders: [folderEntry],
        workspaceCount: folderWorkspaceCount,
      });
    }
  };

  for (const folder of input.folders) {
    const persistedWorkspaces = input.workspacesByProjectKey?.get(folder.group.projectKey);
    const members = folder.group.memberProjects;

    if (members && members.length > 1) {
      const membersByHost = new Map<
        string,
        {
          target: ResolvedHostTarget;
          members: Array<(typeof members)[number]>;
        }
      >();
      for (const member of members) {
        const memberTarget = resolveMemberHostTarget(
          member.environmentId,
          member.workspaceRoot,
          input.hosts,
        );
        const existing = membersByHost.get(memberTarget.hostKey);
        if (existing) {
          existing.members.push(member);
        } else {
          membersByHost.set(memberTarget.hostKey, {
            target: memberTarget,
            members: [member],
          });
        }
      }

      if (membersByHost.size > 1) {
        const representativeHostKey = resolveMemberHostTarget(
          folder.group.environmentId,
          folder.group.workspaceRoot,
          input.hosts,
        ).hostKey;
        for (const [sliceHostKey, slice] of membersByHost) {
          const representative =
            slice.members.find(
              (member) =>
                member.environmentId === folder.group.environmentId &&
                member.id === folder.group.id,
            ) ?? slice.members[0]!;
          const memberKeys = new Set(
            slice.members.map((member) => `${member.environmentId}:${member.id}`),
          );
          const sliceThreads = folder.threads.filter((thread) =>
            memberKeys.has(`${thread.environmentId}:${thread.projectId}`),
          );
          const sliceHiddenThreads = folder.hiddenThreads?.filter((thread) =>
            memberKeys.has(`${thread.environmentId}:${thread.projectId}`),
          );
          const slicePersistedWorkspaces = persistedWorkspaces?.filter((workspace) =>
            memberKeys.has(`${workspace.environmentId}:${workspace.projectId}`),
          );
          const sliceProjectKey =
            sliceHostKey === representativeHostKey
              ? folder.group.projectKey
              : `${folder.group.projectKey}::${sliceHostKey}`;
          const slicedFolder = {
            ...folder,
            group: {
              ...folder.group,
              id: representative.id,
              environmentId: representative.environmentId,
              workspaceRoot: representative.workspaceRoot,
              projectKey: sliceProjectKey,
              groupedProjectCount: slice.members.length,
              memberProjects: slice.members,
              memberProjectRefs: slice.members.map((member) => ({
                environmentId: member.environmentId,
                projectId: member.id,
              })),
            },
            threads: sliceThreads,
            ...(sliceHiddenThreads !== undefined ? { hiddenThreads: sliceHiddenThreads } : {}),
          } as TFolder;
          appendFolderSlice(slice.target, slicedFolder, slicePersistedWorkspaces);
        }
        continue;
      }
    }

    const target = resolveMemberHostTarget(
      folder.group.environmentId,
      folder.group.workspaceRoot,
      input.hosts,
    );
    appendFolderSlice(target, folder, persistedWorkspaces);
  }

  const groups: SidebarHostGroup<TFolder>[] = [...byHost.entries()].map(([hostKey, entry]) => {
    const descriptor = hostById.get(entry.environmentId);
    if (entry.syntheticWslDistro) {
      const label = `WSL (${entry.syntheticWslDistro})`;
      return {
        hostKey,
        environmentId: entry.environmentId,
        label,
        hostname: "WSL",
        machine: "linux",
        isPrimary: false,
        isConnected: descriptor?.isConnected ?? true,
        isWsl: true,
        workspaceCount: entry.workspaceCount,
        folders: entry.folders,
      };
    }
    const label = descriptor?.label ?? String(entry.environmentId);
    const isWsl = descriptor
      ? isWslHostDescriptor(descriptor)
      : /^wsl:/i.test(String(entry.environmentId));
    return {
      hostKey,
      environmentId: entry.environmentId,
      label,
      hostname: normalizeDimmedHostname(label, descriptor?.hostname),
      machine: descriptor?.machine ?? (isWsl ? "linux" : "server"),
      isPrimary: descriptor?.isPrimary ?? false,
      isConnected: descriptor?.isConnected ?? true,
      isWsl,
      workspaceCount: entry.workspaceCount,
      folders: entry.folders,
    };
  });

  groups.sort((left, right) => {
    const leftPref =
      preferredHostIndex.get(left.hostKey) ?? preferredHostIndex.get(String(left.environmentId));
    const rightPref =
      preferredHostIndex.get(right.hostKey) ?? preferredHostIndex.get(String(right.environmentId));
    if (leftPref !== undefined || rightPref !== undefined) {
      if (leftPref === undefined) return 1;
      if (rightPref === undefined) return -1;
      if (leftPref !== rightPref) return leftPref - rightPref;
    }
    if (left.isPrimary !== right.isPrimary) return left.isPrimary ? -1 : 1;
    if (left.isWsl !== right.isWsl) return left.isWsl ? -1 : 1;
    const leftSynthetic = left.hostKey.startsWith(VIRTUAL_WSL_HOST_KEY_PREFIX);
    const rightSynthetic = right.hostKey.startsWith(VIRTUAL_WSL_HOST_KEY_PREFIX);
    if (leftSynthetic !== rightSynthetic) return leftSynthetic ? 1 : -1;
    const leftIdx = leftSynthetic
      ? Number.MAX_SAFE_INTEGER
      : (hostOrder.get(left.environmentId) ?? Number.MAX_SAFE_INTEGER);
    const rightIdx = rightSynthetic
      ? Number.MAX_SAFE_INTEGER
      : (hostOrder.get(right.environmentId) ?? Number.MAX_SAFE_INTEGER);
    if (leftIdx !== rightIdx) return leftIdx - rightIdx;
    return left.label.localeCompare(right.label);
  });

  return groups;
}
