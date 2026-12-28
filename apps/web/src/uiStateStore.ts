import { normalizeProjectPathForComparison } from "@prismux/client-runtime/state/projects";
import { type EnvironmentId, PullRequestMergeMethod } from "@prismux/core-contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import {
  registerEnvironmentDataCleaner,
  scopedKeyBelongsToEnvironment,
} from "./connection/environmentCleanup";
import {
  createDebouncedStateStorage,
  createSafeStorageAdapter,
  getBrowserLocalStorage,
  pruneRecordByLru,
  subscribeStorageKey,
} from "./lib/storageFacade";

export const PERSISTED_STATE_KEY = "prismux:ui-state:v1";
export const UI_STATE_MAX_THREAD_ENTRIES = 200;
const THREAD_CHANGED_FILES_EXPANSION_VERSION = 2;
const LEGACY_PERSISTED_STATE_KEYS = [
  "prismux:renderer-state:v8",
  "prismux:renderer-state:v7",
  "prismux:renderer-state:v6",
  "prismux:renderer-state:v5",
  "prismux:renderer-state:v4",
  "prismux:renderer-state:v3",
] as const;

export interface PersistedUiState {
  projectExpandedById?: Record<string, boolean>;
  projectOrder?: string[];
  hostOrder?: string[];
  workspaceOrderByProjectKey?: Record<string, string[]>;
  threadLastVisitedAtById?: Record<string, string>;
  collapsedProjectCwds?: string[];
  expandedProjectCwds?: string[];
  projectOrderCwds?: string[];
  defaultAdvertisedEndpointKey?: string | null;
  sidebarProjectScopeKey?: string | null;
  sidebarProjectScopeKeys?: string[];
  threadChangedFilesExpansionVersion?: number;
  threadChangedFilesExpandedById?: Record<string, Record<string, boolean>>;
  threadMinimapBookmarksById?: Record<string, string[]>;
  pullRequestMergeMethod?: string;
}

export interface UiProjectState {
  projectExpandedById: Record<string, boolean>;
  projectOrder: string[];
  hostOrder: string[];
  workspaceOrderByProjectKey: Record<string, string[]>;
  sidebarProjectScopeKeys: string[];
}

export interface UiThreadState {
  threadLastVisitedAtById: Record<string, string>;
  threadChangedFilesExpandedById: Record<string, Record<string, boolean>>;
  threadMinimapBookmarksById: Record<string, string[]>;
}

export interface UiEndpointState {
  defaultAdvertisedEndpointKey: string | null;
}

export interface UiPullRequestState {
  pullRequestMergeMethod: PullRequestMergeMethod;
}

export interface UiState
  extends UiProjectState, UiThreadState, UiEndpointState, UiPullRequestState {}

const initialState: UiState = {
  projectExpandedById: {},
  projectOrder: [],
  hostOrder: [],
  workspaceOrderByProjectKey: {},
  sidebarProjectScopeKeys: [],
  threadLastVisitedAtById: {},
  threadChangedFilesExpandedById: {},
  threadMinimapBookmarksById: {},
  defaultAdvertisedEndpointKey: null,
  pullRequestMergeMethod: "merge",
};

const LEGACY_PROJECT_CWD_PREFERENCE_PREFIX = "legacy-project-cwd:";
const LEGACY_PROJECT_EXPANSION_DEFAULT_KEY = "legacy-project-expansion-default";
let legacyKeysCleanedUp = false;

export function legacyProjectCwdPreferenceKey(cwd: string): string {
  return `${LEGACY_PROJECT_CWD_PREFERENCE_PREFIX}${normalizeProjectPathForComparison(cwd)}`;
}

function sanitizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return [
    ...new Set(
      value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0),
    ),
  ];
}

function sanitizeStringArrayRecord(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const next: Record<string, string[]> = {};
  for (const [key, list] of Object.entries(value)) {
    if (!key) continue;
    const sanitized = sanitizeStringArray(list);
    if (sanitized.length > 0) {
      next[key] = sanitized;
    }
  }
  return next;
}

function sanitizeBooleanRecord(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== "object") {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, boolean] => entry[0].length > 0 && typeof entry[1] === "boolean",
    ),
  );
}

function sanitizeOptionalKey(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

const isPullRequestMergeMethod = Schema.is(PullRequestMergeMethod);

function sanitizeTimestampRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object") {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] =>
        entry[0].length > 0 &&
        typeof entry[1] === "string" &&
        entry[1].length > 0 &&
        Number.isFinite(Date.parse(entry[1])),
    ),
  );
}

export function parsePersistedState(parsed: PersistedUiState): UiState {
  const projectExpandedById =
    parsed.projectExpandedById === undefined
      ? (() => {
          const migrated: Record<string, boolean> = {};
          const collapsedProjectCwds = sanitizeStringArray(parsed.collapsedProjectCwds);
          const expandedProjectCwds = sanitizeStringArray(parsed.expandedProjectCwds);
          for (const cwd of collapsedProjectCwds) {
            migrated[legacyProjectCwdPreferenceKey(cwd)] = false;
          }
          for (const cwd of expandedProjectCwds) {
            migrated[legacyProjectCwdPreferenceKey(cwd)] = true;
          }
          if (!Array.isArray(parsed.collapsedProjectCwds) && expandedProjectCwds.length > 0) {
            migrated[LEGACY_PROJECT_EXPANSION_DEFAULT_KEY] = false;
          }
          return migrated;
        })()
      : sanitizeBooleanRecord(parsed.projectExpandedById);
  const projectOrder =
    parsed.projectOrder === undefined
      ? sanitizeStringArray(parsed.projectOrderCwds).map(legacyProjectCwdPreferenceKey)
      : sanitizeStringArray(parsed.projectOrder);
  const hostOrder = sanitizeStringArray(parsed.hostOrder);
  const workspaceOrderByProjectKey = sanitizeStringArrayRecord(parsed.workspaceOrderByProjectKey);

  return {
    projectExpandedById,
    projectOrder,
    hostOrder,
    workspaceOrderByProjectKey,
    threadLastVisitedAtById: sanitizeTimestampRecord(parsed.threadLastVisitedAtById),
    threadChangedFilesExpandedById:
      parsed.threadChangedFilesExpansionVersion === THREAD_CHANGED_FILES_EXPANSION_VERSION
        ? sanitizePersistedThreadChangedFilesExpanded(parsed.threadChangedFilesExpandedById)
        : {},
    threadMinimapBookmarksById: sanitizePersistedThreadMinimapBookmarks(
      parsed.threadMinimapBookmarksById,
    ),
    defaultAdvertisedEndpointKey: sanitizeOptionalKey(parsed.defaultAdvertisedEndpointKey),
    sidebarProjectScopeKeys: sanitizeStringArray(
      parsed.sidebarProjectScopeKeys ?? [parsed.sidebarProjectScopeKey],
    ),
    pullRequestMergeMethod: isPullRequestMergeMethod(parsed.pullRequestMergeMethod)
      ? parsed.pullRequestMergeMethod
      : initialState.pullRequestMergeMethod,
  };
}

function readPersistedState(): UiState {
  const storage = getBrowserLocalStorage();
  if (!storage) {
    return initialState;
  }
  const safeStorage = createSafeStorageAdapter(storage);
  try {
    const raw = safeStorage.getItem(PERSISTED_STATE_KEY);
    if (typeof raw !== "string") {
      for (const legacyKey of LEGACY_PERSISTED_STATE_KEYS) {
        const legacyRaw = safeStorage.getItem(legacyKey);
        if (typeof legacyRaw !== "string") {
          continue;
        }
        return parsePersistedState(JSON.parse(legacyRaw) as PersistedUiState);
      }
      return initialState;
    }
    return parsePersistedState(JSON.parse(raw) as PersistedUiState);
  } catch {
    return initialState;
  }
}

function sanitizePersistedThreadChangedFilesExpanded(
  value: PersistedUiState["threadChangedFilesExpandedById"],
): Record<string, Record<string, boolean>> {
  if (!value || typeof value !== "object") {
    return {};
  }

  const nextState: Record<string, Record<string, boolean>> = {};
  for (const [threadId, turns] of Object.entries(value)) {
    if (!threadId || !turns || typeof turns !== "object") {
      continue;
    }

    const nextTurns: Record<string, boolean> = {};
    for (const [turnId, expanded] of Object.entries(turns)) {
      if (turnId && typeof expanded === "boolean") {
        nextTurns[turnId] = expanded;
      }
    }

    if (Object.keys(nextTurns).length > 0) {
      nextState[threadId] = nextTurns;
    }
  }

  return nextState;
}

function sanitizePersistedThreadMinimapBookmarks(
  value: PersistedUiState["threadMinimapBookmarksById"],
): Record<string, string[]> {
  if (!value || typeof value !== "object") {
    return {};
  }

  const nextState: Record<string, string[]> = {};
  for (const [threadId, itemIds] of Object.entries(value)) {
    if (!threadId) {
      continue;
    }
    const sanitized = sanitizeStringArray(itemIds);
    if (sanitized.length > 0) {
      nextState[threadId] = sanitized;
    }
  }

  return nextState;
}

function serializeUiState(state: UiState): string {
  const prunedVisited = pruneRecordByLru(
    state.threadLastVisitedAtById,
    UI_STATE_MAX_THREAD_ENTRIES,
    {
      getTimestamp: (iso) => {
        const parsed = Date.parse(iso);
        return Number.isFinite(parsed) ? parsed : 0;
      },
    },
  );
  const prunedChangedFiles = pruneRecordByLru(
    state.threadChangedFilesExpandedById,
    UI_STATE_MAX_THREAD_ENTRIES,
  );
  const prunedBookmarks = pruneRecordByLru(
    state.threadMinimapBookmarksById,
    UI_STATE_MAX_THREAD_ENTRIES,
  );
  return JSON.stringify({
    projectExpandedById: state.projectExpandedById,
    projectOrder: state.projectOrder,
    hostOrder: state.hostOrder,
    workspaceOrderByProjectKey: state.workspaceOrderByProjectKey,
    threadLastVisitedAtById: prunedVisited,
    defaultAdvertisedEndpointKey: state.defaultAdvertisedEndpointKey,
    sidebarProjectScopeKeys: state.sidebarProjectScopeKeys,
    sidebarProjectScopeKey:
      state.sidebarProjectScopeKeys.length === 1
        ? (state.sidebarProjectScopeKeys[0] ?? null)
        : null,
    threadChangedFilesExpansionVersion: THREAD_CHANGED_FILES_EXPANSION_VERSION,
    threadChangedFilesExpandedById: prunedChangedFiles,
    threadMinimapBookmarksById: prunedBookmarks,
    pullRequestMergeMethod: state.pullRequestMergeMethod,
  } satisfies PersistedUiState);
}

function cleanupLegacyUiStateKeys(storage: Storage): void {
  if (legacyKeysCleanedUp) {
    return;
  }
  legacyKeysCleanedUp = true;
  const safe = createSafeStorageAdapter(storage);
  for (const legacyKey of LEGACY_PERSISTED_STATE_KEYS) {
    safe.removeItem(legacyKey);
  }
}

export function persistState(state: UiState): void {
  const storage = getBrowserLocalStorage();
  if (!storage) {
    return;
  }
  const safeStorage = createSafeStorageAdapter(storage);
  safeStorage.setItem(PERSISTED_STATE_KEY, serializeUiState(state));
  cleanupLegacyUiStateKeys(storage);
}

const uiStateDebouncedStorage = createDebouncedStateStorage({
  baseStorage: {
    getItem: (name) => getBrowserLocalStorage()?.getItem(name) ?? null,
    setItem: (name, value) => {
      const storage = getBrowserLocalStorage();
      if (!storage) return;
      storage.setItem(name, value);
      cleanupLegacyUiStateKeys(storage);
    },
    removeItem: (name) => {
      getBrowserLocalStorage()?.removeItem(name);
    },
  },
  debounceMs: 500,
});

export function markThreadVisited(state: UiState, threadId: string, visitedAt: string): UiState {
  const visitedAtMs = Date.parse(visitedAt);
  if (!Number.isFinite(visitedAtMs)) {
    return state;
  }
  const previousVisitedAt = state.threadLastVisitedAtById[threadId];
  const previousVisitedAtMs = previousVisitedAt ? Date.parse(previousVisitedAt) : NaN;
  if (
    Number.isFinite(previousVisitedAtMs) &&
    Number.isFinite(visitedAtMs) &&
    previousVisitedAtMs >= visitedAtMs
  ) {
    return state;
  }
  return {
    ...state,
    threadLastVisitedAtById: {
      ...state.threadLastVisitedAtById,
      [threadId]: visitedAt,
    },
  };
}

export function markThreadUnread(
  state: UiState,
  threadId: string,
  latestTurnCompletedAt: string | null | undefined,
): UiState {
  if (!latestTurnCompletedAt) {
    return state;
  }
  const latestTurnCompletedAtMs = Date.parse(latestTurnCompletedAt);
  if (Number.isNaN(latestTurnCompletedAtMs)) {
    return state;
  }
  const unreadVisitedAt = new Date(latestTurnCompletedAtMs - 1).toISOString();
  if (state.threadLastVisitedAtById[threadId] === unreadVisitedAt) {
    return state;
  }
  return {
    ...state,
    threadLastVisitedAtById: {
      ...state.threadLastVisitedAtById,
      [threadId]: unreadVisitedAt,
    },
  };
}

function setThreadChangedFilesExpanded(
  state: UiState,
  threadId: string,
  turnId: string,
  expanded: boolean,
): UiState {
  const currentThreadState = state.threadChangedFilesExpandedById[threadId] ?? {};
  if (currentThreadState[turnId] === expanded) {
    return state;
  }

  return {
    ...state,
    threadChangedFilesExpandedById: {
      ...state.threadChangedFilesExpandedById,
      [threadId]: {
        ...currentThreadState,
        [turnId]: expanded,
      },
    },
  };
}

export function toggleThreadMinimapBookmark(
  state: UiState,
  threadId: string,
  itemId: string,
): UiState {
  if (!threadId || !itemId) {
    return state;
  }
  const current = state.threadMinimapBookmarksById[threadId] ?? [];
  const exists = current.includes(itemId);
  if (exists) {
    const remaining = current.filter((id) => id !== itemId);
    if (remaining.length === 0) {
      const nextById = { ...state.threadMinimapBookmarksById };
      delete nextById[threadId];
      return {
        ...state,
        threadMinimapBookmarksById: nextById,
      };
    }
    return {
      ...state,
      threadMinimapBookmarksById: {
        ...state.threadMinimapBookmarksById,
        [threadId]: remaining,
      },
    };
  }
  return {
    ...state,
    threadMinimapBookmarksById: {
      ...state.threadMinimapBookmarksById,
      [threadId]: [...current, itemId],
    },
  };
}

function setDefaultAdvertisedEndpointKey(state: UiState, key: string | null): UiState {
  const nextKey = key && key.length > 0 ? key : null;
  if (state.defaultAdvertisedEndpointKey === nextKey) {
    return state;
  }
  return {
    ...state,
    defaultAdvertisedEndpointKey: nextKey,
  };
}

function setSidebarProjectScopeKeys(state: UiState, projectKeys: readonly string[]): UiState {
  const nextKeys = sanitizeStringArray(projectKeys);
  if (
    nextKeys.length === state.sidebarProjectScopeKeys.length &&
    nextKeys.every((key, index) => key === state.sidebarProjectScopeKeys[index])
  ) {
    return state;
  }
  return {
    ...state,
    sidebarProjectScopeKeys: nextKeys,
  };
}

function setPullRequestMergeMethod(state: UiState, method: PullRequestMergeMethod): UiState {
  return state.pullRequestMergeMethod === method
    ? state
    : { ...state, pullRequestMergeMethod: method };
}

export function resolveProjectExpanded(
  projectExpandedById: Readonly<Record<string, boolean>>,
  preferenceKeys: readonly string[],
): boolean {
  for (const key of preferenceKeys) {
    const expanded = projectExpandedById[key];
    if (expanded !== undefined) {
      return expanded;
    }
  }
  return projectExpandedById[LEGACY_PROJECT_EXPANSION_DEFAULT_KEY] ?? true;
}

export function setProjectExpanded(
  state: UiState,
  projectIds: string | readonly string[],
  expanded: boolean,
): UiState {
  const ids = typeof projectIds === "string" ? [projectIds] : projectIds;
  const nextEntries = ids.filter((projectId) => state.projectExpandedById[projectId] !== expanded);
  if (nextEntries.length === 0) {
    return state;
  }
  const projectExpandedById = { ...state.projectExpandedById };
  for (const projectId of nextEntries) {
    projectExpandedById[projectId] = expanded;
  }
  return {
    ...state,
    projectExpandedById,
  };
}

export type SidebarOrderPlacement = "before" | "after";

export function reorderProjects(
  state: UiState,
  currentProjectOrder: readonly string[],
  draggedProjectIds: readonly string[],
  targetProjectIds: readonly string[],
  placement?: SidebarOrderPlacement,
): UiState {
  if (draggedProjectIds.length === 0) {
    return state;
  }
  const draggedSet = new Set(draggedProjectIds);
  const targetSet = new Set(targetProjectIds);
  if (draggedProjectIds.every((id) => targetSet.has(id))) {
    return state;
  }

  const originalTargetIndex = currentProjectOrder.findIndex((id) => targetSet.has(id));
  if (originalTargetIndex < 0) {
    return state;
  }

  const projectOrder = [...currentProjectOrder];

  const removed: string[] = [];
  let draggedBeforeTarget = 0;
  for (let i = projectOrder.length - 1; i >= 0; i--) {
    if (draggedSet.has(projectOrder[i]!)) {
      removed.unshift(projectOrder.splice(i, 1)[0]!);
      if (i < originalTargetIndex) {
        draggedBeforeTarget++;
      }
    }
  }
  if (removed.length === 0) {
    return state;
  }

  let insertIndex: number;
  if (placement === "before") {
    const targetStart = projectOrder.findIndex((id) => targetSet.has(id));
    insertIndex = targetStart >= 0 ? targetStart : 0;
  } else if (placement === "after") {
    let targetEnd = -1;
    for (let i = projectOrder.length - 1; i >= 0; i--) {
      if (targetSet.has(projectOrder[i]!)) {
        targetEnd = i;
        break;
      }
    }
    insertIndex = targetEnd >= 0 ? targetEnd + 1 : projectOrder.length;
  } else {
    insertIndex = originalTargetIndex - Math.max(0, draggedBeforeTarget - 1);
  }
  projectOrder.splice(insertIndex, 0, ...removed);
  return {
    ...state,
    projectOrder,
  };
}

export function reorderHosts(
  state: UiState,
  currentHostOrder: readonly string[],
  draggedHostId: string,
  targetHostId: string,
  placement: SidebarOrderPlacement = "before",
): UiState {
  if (!draggedHostId || !targetHostId || draggedHostId === targetHostId) {
    return state;
  }
  const hostOrder = [...new Set(currentHostOrder.filter((id) => id.length > 0))];
  const draggedIndex = hostOrder.indexOf(draggedHostId);
  const originalTargetIndex = hostOrder.indexOf(targetHostId);
  if (draggedIndex < 0 || originalTargetIndex < 0) {
    return state;
  }

  const [moved] = hostOrder.splice(draggedIndex, 1);
  if (!moved) {
    return state;
  }
  const nextTargetIndex = hostOrder.indexOf(targetHostId);
  const insertIndex =
    placement === "after"
      ? nextTargetIndex >= 0
        ? nextTargetIndex + 1
        : hostOrder.length
      : nextTargetIndex >= 0
        ? nextTargetIndex
        : 0;
  hostOrder.splice(insertIndex, 0, moved);
  return {
    ...state,
    hostOrder,
  };
}

export function resetHostOrder(state: UiState): UiState {
  if (state.hostOrder.length === 0) {
    return state;
  }
  return {
    ...state,
    hostOrder: [],
  };
}

export function reorderWorkspaces(
  state: UiState,
  projectKey: string,
  currentWorkspaceOrder: readonly string[],
  draggedWorkspaceKey: string,
  targetWorkspaceKey: string,
  placement: SidebarOrderPlacement = "before",
  knownWorkspaceKeys?: readonly string[],
): UiState {
  if (
    !projectKey ||
    !draggedWorkspaceKey ||
    !targetWorkspaceKey ||
    draggedWorkspaceKey === targetWorkspaceKey
  ) {
    return state;
  }

  const existing = state.workspaceOrderByProjectKey[projectKey] ?? [];
  const visible = sanitizeStringArray(currentWorkspaceOrder);
  const knownSet = knownWorkspaceKeys ? new Set(sanitizeStringArray(knownWorkspaceKeys)) : null;

  const base: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (key: string) => {
    if (!key || seen.has(key)) return;
    seen.add(key);
    base.push(key);
  };

  if (existing.length > 0) {
    const visibleSet = new Set(visible);
    for (const key of existing) {
      // Retain temporarily hidden/filtered keys in their original slots; prune only keys
      // confirmed absent from knownWorkspaceKeys when supplied.
      if (visibleSet.has(key) || knownSet === null || knownSet.has(key)) {
        pushUnique(key);
      }
    }
    for (const key of visible) {
      pushUnique(key);
    }
  } else {
    for (const key of visible) {
      pushUnique(key);
    }
  }

  const draggedIndex = base.indexOf(draggedWorkspaceKey);
  const originalTargetIndex = base.indexOf(targetWorkspaceKey);
  if (draggedIndex < 0 || originalTargetIndex < 0) {
    return state;
  }

  const [moved] = base.splice(draggedIndex, 1);
  if (!moved) {
    return state;
  }
  const nextTargetIndex = base.indexOf(targetWorkspaceKey);
  const insertIndex =
    placement === "after"
      ? nextTargetIndex >= 0
        ? nextTargetIndex + 1
        : base.length
      : nextTargetIndex >= 0
        ? nextTargetIndex
        : 0;
  base.splice(insertIndex, 0, moved);

  if (existing.length === base.length && existing.every((entry, index) => entry === base[index])) {
    return state;
  }

  return {
    ...state,
    workspaceOrderByProjectKey: {
      ...state.workspaceOrderByProjectKey,
      [projectKey]: base,
    },
  };
}

export function resetWorkspaceOrder(state: UiState, projectKey: string): UiState {
  if (!projectKey || !(projectKey in state.workspaceOrderByProjectKey)) {
    return state;
  }
  const next = { ...state.workspaceOrderByProjectKey };
  delete next[projectKey];
  return {
    ...state,
    workspaceOrderByProjectKey: next,
  };
}

function clearEnvironmentFromUiState(state: UiState, environmentId: EnvironmentId): UiState {
  const filterByEnv = <T>(record: Record<string, T>): Record<string, T> => {
    let changed = false;
    const next: Record<string, T> = {};
    for (const [key, value] of Object.entries(record)) {
      if (scopedKeyBelongsToEnvironment(key, environmentId)) {
        changed = true;
        continue;
      }
      next[key] = value;
    }
    return changed ? next : record;
  };

  const projectExpandedById = filterByEnv(state.projectExpandedById);
  const projectOrder = state.projectOrder.filter(
    (key) => !scopedKeyBelongsToEnvironment(key, environmentId),
  );
  const hostOrder = state.hostOrder.filter((hostId) => hostId !== environmentId);
  let workspaceOrderChanged = false;
  const nextWorkspaceOrderByProjectKey: Record<string, string[]> = {};
  for (const [projectKey, order] of Object.entries(state.workspaceOrderByProjectKey)) {
    if (scopedKeyBelongsToEnvironment(projectKey, environmentId)) {
      workspaceOrderChanged = true;
      continue;
    }
    const filteredOrder = order.filter(
      (workspaceKey) => !scopedKeyBelongsToEnvironment(workspaceKey, environmentId),
    );
    if (filteredOrder.length !== order.length) {
      workspaceOrderChanged = true;
      if (filteredOrder.length > 0) {
        nextWorkspaceOrderByProjectKey[projectKey] = filteredOrder;
      }
      continue;
    }
    nextWorkspaceOrderByProjectKey[projectKey] = order;
  }
  const workspaceOrderByProjectKey = workspaceOrderChanged
    ? nextWorkspaceOrderByProjectKey
    : state.workspaceOrderByProjectKey;
  const sidebarProjectScopeKeys = state.sidebarProjectScopeKeys.filter(
    (key) => !scopedKeyBelongsToEnvironment(key, environmentId),
  );
  const threadLastVisitedAtById = filterByEnv(state.threadLastVisitedAtById);
  const threadChangedFilesExpandedById = filterByEnv(state.threadChangedFilesExpandedById);
  const threadMinimapBookmarksById = filterByEnv(state.threadMinimapBookmarksById);

  if (
    projectExpandedById === state.projectExpandedById &&
    projectOrder.length === state.projectOrder.length &&
    hostOrder.length === state.hostOrder.length &&
    workspaceOrderByProjectKey === state.workspaceOrderByProjectKey &&
    sidebarProjectScopeKeys.length === state.sidebarProjectScopeKeys.length &&
    threadLastVisitedAtById === state.threadLastVisitedAtById &&
    threadChangedFilesExpandedById === state.threadChangedFilesExpandedById &&
    threadMinimapBookmarksById === state.threadMinimapBookmarksById
  ) {
    return state;
  }

  return {
    ...state,
    projectExpandedById,
    projectOrder,
    hostOrder,
    workspaceOrderByProjectKey,
    sidebarProjectScopeKeys,
    threadLastVisitedAtById,
    threadChangedFilesExpandedById,
    threadMinimapBookmarksById,
  };
}

interface UiStateStore extends UiState {
  markThreadVisited: (threadId: string, visitedAt: string) => void;
  markThreadUnread: (threadId: string, latestTurnCompletedAt: string | null | undefined) => void;
  setThreadChangedFilesExpanded: (threadId: string, turnId: string, expanded: boolean) => void;
  toggleThreadMinimapBookmark: (threadId: string, itemId: string) => void;
  setDefaultAdvertisedEndpointKey: (key: string | null) => void;
  setSidebarProjectScopeKeys: (projectKeys: readonly string[]) => void;
  setPullRequestMergeMethod: (method: PullRequestMergeMethod) => void;
  setProjectExpanded: (projectIds: string | readonly string[], expanded: boolean) => void;
  reorderProjects: (
    currentProjectOrder: readonly string[],
    draggedProjectIds: readonly string[],
    targetProjectIds: readonly string[],
    placement?: SidebarOrderPlacement,
  ) => void;
  reorderHosts: (
    currentHostOrder: readonly string[],
    draggedHostId: string,
    targetHostId: string,
    placement?: SidebarOrderPlacement,
  ) => void;
  resetHostOrder: () => void;
  reorderWorkspaces: (
    projectKey: string,
    currentWorkspaceOrder: readonly string[],
    draggedWorkspaceKey: string,
    targetWorkspaceKey: string,
    placement?: SidebarOrderPlacement,
    knownWorkspaceKeys?: readonly string[],
  ) => void;
  resetWorkspaceOrder: (projectKey: string) => void;
  clearEnvironment: (environmentId: EnvironmentId) => void;
}

let applyingExternalStorageSync = false;

export const useUiStateStore = create<UiStateStore>((set) => ({
  ...readPersistedState(),
  markThreadVisited: (threadId, visitedAt) =>
    set((state) => markThreadVisited(state, threadId, visitedAt)),
  markThreadUnread: (threadId, latestTurnCompletedAt) =>
    set((state) => markThreadUnread(state, threadId, latestTurnCompletedAt)),
  setThreadChangedFilesExpanded: (threadId, turnId, expanded) =>
    set((state) => setThreadChangedFilesExpanded(state, threadId, turnId, expanded)),
  toggleThreadMinimapBookmark: (threadId, itemId) =>
    set((state) => toggleThreadMinimapBookmark(state, threadId, itemId)),
  setDefaultAdvertisedEndpointKey: (key) =>
    set((state) => setDefaultAdvertisedEndpointKey(state, key)),
  setSidebarProjectScopeKeys: (projectKeys) =>
    set((state) => setSidebarProjectScopeKeys(state, projectKeys)),
  setPullRequestMergeMethod: (method) => set((state) => setPullRequestMergeMethod(state, method)),
  setProjectExpanded: (projectIds, expanded) =>
    set((state) => setProjectExpanded(state, projectIds, expanded)),
  reorderProjects: (currentProjectOrder, draggedProjectIds, targetProjectIds, placement) =>
    set((state) =>
      reorderProjects(state, currentProjectOrder, draggedProjectIds, targetProjectIds, placement),
    ),
  reorderHosts: (currentHostOrder, draggedHostId, targetHostId, placement) =>
    set((state) => reorderHosts(state, currentHostOrder, draggedHostId, targetHostId, placement)),
  resetHostOrder: () => set((state) => resetHostOrder(state)),
  reorderWorkspaces: (
    projectKey,
    currentWorkspaceOrder,
    draggedWorkspaceKey,
    targetWorkspaceKey,
    placement,
    knownWorkspaceKeys,
  ) =>
    set((state) =>
      reorderWorkspaces(
        state,
        projectKey,
        currentWorkspaceOrder,
        draggedWorkspaceKey,
        targetWorkspaceKey,
        placement,
        knownWorkspaceKeys,
      ),
    ),
  resetWorkspaceOrder: (projectKey) => set((state) => resetWorkspaceOrder(state, projectKey)),
  clearEnvironment: (environmentId) => {
    set((state) => clearEnvironmentFromUiState(state, environmentId));
    uiStateDebouncedStorage.flush();
  },
}));

useUiStateStore.subscribe((state) => {
  if (applyingExternalStorageSync) {
    return;
  }
  uiStateDebouncedStorage.setItem(PERSISTED_STATE_KEY, serializeUiState(state));
});

subscribeStorageKey(PERSISTED_STATE_KEY, () => {
  applyingExternalStorageSync = true;
  try {
    useUiStateStore.setState(readPersistedState());
  } finally {
    applyingExternalStorageSync = false;
  }
});

export function clearUiStateEnvironment(environmentId: EnvironmentId): void {
  useUiStateStore.getState().clearEnvironment(environmentId);
}

registerEnvironmentDataCleaner("uiStateStore", clearUiStateEnvironment);
