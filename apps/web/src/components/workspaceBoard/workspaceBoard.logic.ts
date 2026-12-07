import { useLocale } from "gt-react";

import { getActiveLocale } from "../../i18n/messages";
import type { SidebarStorageLike } from "../sidebar/prismuxSidebarQuickNav.logic";

export const WORKSPACE_BOARD_LANE_ORDER = ["todo", "in-progress", "in-review", "done"] as const;

export type WorkspaceBoardLaneId = (typeof WORKSPACE_BOARD_LANE_ORDER)[number];

export const WORKSPACE_BOARD_STORAGE_KEY = "prismux.workspaceBoard.state.v1" as const;

export interface WorkspaceBoardLaneMeta {
  readonly id: WorkspaceBoardLaneId;
  readonly label: string;
  readonly zhLabel: string;
  readonly borderTopClass: string;
  readonly laneTintClass: string;
  readonly iconToneClass: string;
  readonly swatchClass: string;
}

export interface WorkspaceBoardLaneDisplay {
  readonly primary: string;
  readonly secondary: string | null;
  readonly accessibleLabel: string;
}

/**
 * 1:1 Orca Workspace Board lane definitions & color accents
 * (aligned with `stablyai/orca` `workspace-status.ts`:
 * neutral -> `#d4a300` conductor-progress -> `#16a34a` conductor-review -> `#c7a594` conductor-done).
 */
export const WORKSPACE_BOARD_LANES: readonly WorkspaceBoardLaneMeta[] = [
  {
    id: "todo",
    label: "Todo",
    zhLabel: "待办",
    borderTopClass: "border-t-primary/75",
    laneTintClass: "bg-gradient-to-b from-primary/[0.06] via-transparent to-transparent",
    iconToneClass: "text-primary",
    swatchClass: "bg-primary",
  },
  {
    id: "in-progress",
    label: "In progress",
    zhLabel: "进行中",
    borderTopClass: "border-t-[#d4a300]/85",
    laneTintClass: "bg-gradient-to-b from-[#d4a300]/[0.08] via-transparent to-transparent",
    iconToneClass: "text-[#d4a300]",
    swatchClass: "bg-[#d4a300]",
  },
  {
    id: "in-review",
    label: "In review",
    zhLabel: "评审中",
    borderTopClass: "border-t-[#16a34a]/85",
    laneTintClass: "bg-gradient-to-b from-[#16a34a]/[0.08] via-transparent to-transparent",
    iconToneClass: "text-[#16a34a]",
    swatchClass: "bg-[#16a34a]",
  },
  {
    id: "done",
    label: "Done",
    zhLabel: "已完成",
    borderTopClass: "border-t-[#c7a594]/85",
    laneTintClass: "bg-gradient-to-b from-[#c7a594]/[0.08] via-transparent to-transparent",
    iconToneClass: "text-[#c7a594]",
    swatchClass: "bg-[#c7a594]",
  },
] as const;

export function resolveWorkspaceBoardLaneDisplay(
  lane: Pick<WorkspaceBoardLaneMeta, "label" | "zhLabel">,
  isZh: boolean,
): WorkspaceBoardLaneDisplay {
  if (isZh) {
    return {
      primary: lane.zhLabel,
      secondary: lane.label,
      accessibleLabel: `${lane.zhLabel} ${lane.label}`,
    };
  }
  return {
    primary: lane.label,
    secondary: null,
    accessibleLabel: lane.label,
  };
}

export interface WorkspaceBoardPersistedState {
  readonly laneOverrides: Readonly<Record<string, WorkspaceBoardLaneId>>;
  readonly laneOverrideRunIds?: Readonly<Record<string, string | null>> | undefined;
  readonly pinnedKeys: readonly string[];
  readonly unpinnedKeys: readonly string[];
  readonly compactMode: boolean;
  readonly showBranchBadge: boolean;
}

export const DEFAULT_WORKSPACE_BOARD_STATE: WorkspaceBoardPersistedState = {
  laneOverrides: {},
  pinnedKeys: [],
  unpinnedKeys: [],
  compactMode: false,
  showBranchBadge: true,
};

export interface WorkspaceBoardCardInput {
  readonly key: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly workspaceId?: string | null | undefined;
  readonly projectId?: string | null | undefined;
  readonly workspaceKind?: "primary" | "worktree" | "logical" | "task_folder" | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly isPrimaryWorkspace?: boolean | undefined;
  readonly sessionCount?: number | undefined;
  readonly latestThreadId?: string | null | undefined;
  readonly latestThreadTitle?: string | null | undefined;
  readonly projectKey: string;
  readonly projectTitle: string;
  readonly environmentLabel: string | null;
  readonly title: string;
  readonly branch: string | null;
  readonly modelName: string | null;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
  readonly settledOverride: "settled" | "active" | null;
  readonly settledAt: string | null;
  readonly pinnedAt: string | null;
  readonly isRunning: boolean;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly hasActionableProposedPlan: boolean;
  readonly hasPendingBackgroundTasks: boolean;
  readonly pullRequestsCount: number;
  readonly latestRunStatus?: string | null | undefined;
  readonly latestRunId?: string | null | undefined;
  readonly isProtectedChief?: boolean | undefined;
}

export interface WorkspaceBoardCard extends WorkspaceBoardCardInput {
  readonly lane: WorkspaceBoardLaneId;
  readonly inferredLane: WorkspaceBoardLaneId;
  readonly isManualLane: boolean;
  readonly isPinned: boolean;
}

export interface WorkspaceBoardFilters {
  readonly query: string;
  readonly projectKey: string | null;
  readonly pinnedOnly: boolean;
  readonly activeOnly: boolean;
}

export const EMPTY_WORKSPACE_BOARD_FILTERS: WorkspaceBoardFilters = {
  query: "",
  projectKey: null,
  pinnedOnly: false,
  activeOnly: false,
};

export interface WorkspaceBoardProjection {
  readonly totalCount: number;
  readonly matchCount: number;
  readonly isFiltering: boolean;
  readonly pinnedCards: readonly WorkspaceBoardCard[];
  readonly lanes: Readonly<Record<WorkspaceBoardLaneId, readonly WorkspaceBoardCard[]>>;
  readonly laneTotals: Readonly<Record<WorkspaceBoardLaneId, number>>;
}

export interface WorkspaceBoardCopy {
  readonly isZh: boolean;
  readonly title: string;
  readonly searchPlaceholder: string;
  readonly clearSearchLabel: string;
  readonly filterTooltip: string;
  readonly filterTitle: string;
  readonly filterAllProjects: string;
  readonly filterPinnedOnly: string;
  readonly filterActiveOnly: string;
  readonly filterReset: string;
  readonly settingsTooltip: string;
  readonly settingsTitle: string;
  readonly settingCompactCards: string;
  readonly settingShowBranch: string;
  readonly settingResetOverrides: string;
  readonly closeLabel: string;
  readonly closeTooltip: string;
  readonly pinnedTitle: string;
  readonly pinnedDropHint: string;
  readonly pinnedDropActiveHint: string;
  readonly unpinAction: string;
  readonly pinAction: string;
  readonly createWorkspaceTooltip: (laneLabel: string) => string;
  readonly laneEmpty: string;
  readonly laneNoMatches: string;
  readonly statusRunning: string;
  readonly statusNeedsAttention: string;
  readonly statusReviewReady: string;
  readonly statusDone: string;
  readonly moveCardMenuLabel: string;
  readonly manageCardTooltip: string;
  readonly manageCardTitle: string;
  readonly manualStatusBadge: string;
  readonly autoStatusBadge: string;
  readonly statusSectionLabel: string;
  readonly restoreAutoSyncAction: string;
  readonly newSessionAction: string;
  readonly sessionCountLabel: (count: number) => string;
  readonly primaryWorkspaceBadge: string;
  readonly logicalWorkspaceBadge: string;
  readonly deleteCardAction: string;
  readonly deleteCardConfirmPrompt: string;
  readonly deleteCardConfirmAction: string;
  readonly cancelAction: string;
  readonly deletingLabel: string;
  readonly primaryProtectedDeleteHint: string;
  readonly chiefProtectedDeleteHint: string;
}

const ZH_COPY: WorkspaceBoardCopy = {
  isZh: true,
  title: "工作区板",
  searchPlaceholder: "搜索工作区",
  clearSearchLabel: "清空搜索",
  filterTooltip: "筛选工作区",
  filterTitle: "筛选条件",
  filterAllProjects: "全部项目",
  filterPinnedOnly: "仅显示已固定",
  filterActiveOnly: "仅显示运行中 / 待介入",
  filterReset: "重置筛选",
  settingsTooltip: "视图设置",
  settingsTitle: "看板视图设置",
  settingCompactCards: "紧凑卡片模式",
  settingShowBranch: "显示分支标签",
  settingResetOverrides: "重置手动分组排序",
  closeLabel: "关闭工作区板",
  closeTooltip: "关闭 · Esc",
  pinnedTitle: "已固定",
  pinnedDropHint: "拖放到此处即可固定，无需更改状态。",
  pinnedDropActiveHint: "松开即可固定该工作区（保持原状态不变）",
  unpinAction: "取消固定",
  pinAction: "固定工作区",
  createWorkspaceTooltip: (laneLabel) => `在 ${laneLabel} 新建工作区`,
  laneEmpty: "空",
  laneNoMatches: "无匹配项",
  statusRunning: "运行中",
  statusNeedsAttention: "待介入",
  statusReviewReady: "待审查",
  statusDone: "已完成",
  moveCardMenuLabel: "移动到列",
  manageCardTooltip: "手动设置状态或删除",
  manageCardTitle: "工作区状态管理",
  manualStatusBadge: "手动指定",
  autoStatusBadge: "自动同步",
  statusSectionLabel: "主动更改状态",
  restoreAutoSyncAction: "恢复跟随真实状态自动同步",
  newSessionAction: "在此工作区新建会话",
  sessionCountLabel: (count) => (count === 0 ? "暂无会话" : `${count} 个会话`),
  primaryWorkspaceBadge: "主工作区",
  logicalWorkspaceBadge: "逻辑",
  deleteCardAction: "删除工作区",
  deleteCardConfirmPrompt: "确认永久删除该工作区及其内部会话记录？",
  deleteCardConfirmAction: "确认删除",
  cancelAction: "取消",
  deletingLabel: "正在删除…",
  primaryProtectedDeleteHint: "主工作区随项目保留，不可单独删除",
  chiefProtectedDeleteHint: "主秘书工作区受保护，不可删除",
};

const EN_COPY: WorkspaceBoardCopy = {
  isZh: false,
  title: "Workspace board",
  searchPlaceholder: "Search workspaces",
  clearSearchLabel: "Clear search",
  filterTooltip: "Filter workspaces",
  filterTitle: "Filters",
  filterAllProjects: "All projects",
  filterPinnedOnly: "Pinned only",
  filterActiveOnly: "Running / needs attention",
  filterReset: "Reset filters",
  settingsTooltip: "Board settings",
  settingsTitle: "Board view settings",
  settingCompactCards: "Compact cards",
  settingShowBranch: "Show branch badge",
  settingResetOverrides: "Reset manual lane overrides",
  closeLabel: "Close workspace board",
  closeTooltip: "Close · Esc",
  pinnedTitle: "Pinned",
  pinnedDropHint: "Drop here to pin without changing status.",
  pinnedDropActiveHint: "Release to pin workspace without changing its status",
  unpinAction: "Unpin",
  pinAction: "Pin workspace",
  createWorkspaceTooltip: (laneLabel) => `Create workspace in ${laneLabel}`,
  laneEmpty: "Empty",
  laneNoMatches: "No matches",
  statusRunning: "Running",
  statusNeedsAttention: "Needs you",
  statusReviewReady: "In review",
  statusDone: "Completed",
  moveCardMenuLabel: "Move to lane",
  manageCardTooltip: "Manage status or delete",
  manageCardTitle: "Workspace controls",
  manualStatusBadge: "Manual",
  autoStatusBadge: "Auto-synced",
  statusSectionLabel: "Change status",
  restoreAutoSyncAction: "Restore automatic status sync",
  newSessionAction: "New session in workspace",
  sessionCountLabel: (count) =>
    count === 0 ? "No sessions" : count === 1 ? "1 session" : `${count} sessions`,
  primaryWorkspaceBadge: "primary",
  logicalWorkspaceBadge: "logical",
  deleteCardAction: "Delete workspace",
  deleteCardConfirmPrompt: "Permanently delete this workspace and its sessions?",
  deleteCardConfirmAction: "Delete",
  cancelAction: "Cancel",
  deletingLabel: "Deleting…",
  primaryProtectedDeleteHint: "Primary workspace belongs to the project and cannot be deleted",
  chiefProtectedDeleteHint: "Chief secretary workspace is protected",
};

export function getWorkspaceBoardCopy(locale: string | null | undefined): WorkspaceBoardCopy {
  const normalized = (locale ?? getActiveLocale() ?? "en").toLowerCase();
  return normalized.startsWith("zh") ? ZH_COPY : EN_COPY;
}

export function useWorkspaceBoardCopy(): WorkspaceBoardCopy {
  const locale = useLocale();
  return getWorkspaceBoardCopy(locale);
}

export function isWorkspaceBoardLaneId(value: unknown): value is WorkspaceBoardLaneId {
  return value === "todo" || value === "in-progress" || value === "in-review" || value === "done";
}

export function formatWorkspaceBoardModelLabel(modelName: string | null | undefined): string {
  if (!modelName) return "";
  const trimmed = modelName.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        const parts = parsed
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .map((item) => item.trim().replace(/^group\//i, ""));
        if (parts.length > 0) return parts.join(" · ");
      }
    } catch {
      // Fall through to raw trimmed label.
    }
  }
  return trimmed;
}

export function inferWorkspaceBoardLane(
  input: Pick<
    WorkspaceBoardCardInput,
    | "archivedAt"
    | "settledOverride"
    | "settledAt"
    | "isRunning"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "hasActionableProposedPlan"
    | "hasPendingBackgroundTasks"
    | "pullRequestsCount"
    | "latestRunStatus"
  >,
): WorkspaceBoardLaneId {
  if (input.isRunning || input.hasPendingBackgroundTasks) {
    return "in-progress";
  }
  if (
    input.hasPendingApprovals ||
    input.hasPendingUserInput ||
    input.hasActionableProposedPlan ||
    input.pullRequestsCount > 0
  ) {
    return "in-review";
  }
  if (
    input.archivedAt !== null ||
    input.settledOverride === "settled" ||
    input.settledAt !== null ||
    (input.latestRunStatus === "completed" && input.settledOverride !== "active")
  ) {
    return "done";
  }
  return "todo";
}

export function resolveCardLane(
  input: WorkspaceBoardCardInput,
  state: WorkspaceBoardPersistedState,
): WorkspaceBoardLaneId {
  const override = state.laneOverrides[input.key];
  if (override && isWorkspaceBoardLaneId(override)) {
    const recordedRunId = state.laneOverrideRunIds?.[input.key];
    // If a brand-new live run starts after a manual override, auto-sync takes over so running work is never hidden.
    if (
      input.isRunning &&
      recordedRunId !== undefined &&
      input.latestRunId !== undefined &&
      input.latestRunId !== recordedRunId
    ) {
      return inferWorkspaceBoardLane(input);
    }
    return override;
  }
  return inferWorkspaceBoardLane(input);
}

export function resolveCardPinned(
  input: Pick<WorkspaceBoardCardInput, "key" | "pinnedAt">,
  state: WorkspaceBoardPersistedState,
): boolean {
  if (state.pinnedKeys.includes(input.key)) return true;
  if (state.unpinnedKeys.includes(input.key)) return false;
  return input.pinnedAt !== null;
}

export function moveWorkspaceCardToLane(
  state: WorkspaceBoardPersistedState,
  cardKey: string,
  laneId: WorkspaceBoardLaneId,
  latestRunId?: string | null,
): WorkspaceBoardPersistedState {
  const prevRunId = state.laneOverrideRunIds?.[cardKey];
  if (
    state.laneOverrides[cardKey] === laneId &&
    (latestRunId === undefined || prevRunId === latestRunId)
  ) {
    return state;
  }
  const nextRunIds =
    latestRunId !== undefined
      ? {
          ...(state.laneOverrideRunIds ?? {}),
          [cardKey]: latestRunId,
        }
      : state.laneOverrideRunIds;
  return {
    ...state,
    laneOverrides: {
      ...state.laneOverrides,
      [cardKey]: laneId,
    },
    ...(nextRunIds && Object.keys(nextRunIds).length > 0 ? { laneOverrideRunIds: nextRunIds } : {}),
  };
}

export function clearWorkspaceCardLaneOverride(
  state: WorkspaceBoardPersistedState,
  cardKey: string,
): WorkspaceBoardPersistedState {
  if (!(cardKey in state.laneOverrides)) return state;
  const nextOverrides = { ...state.laneOverrides };
  delete nextOverrides[cardKey];
  const nextRunIds = state.laneOverrideRunIds ? { ...state.laneOverrideRunIds } : undefined;
  if (nextRunIds) {
    delete nextRunIds[cardKey];
  }
  return {
    ...state,
    laneOverrides: nextOverrides,
    ...(nextRunIds && Object.keys(nextRunIds).length > 0
      ? { laneOverrideRunIds: nextRunIds }
      : { laneOverrideRunIds: undefined }),
  };
}

export function removeWorkspaceCardState(
  state: WorkspaceBoardPersistedState,
  cardKey: string,
): WorkspaceBoardPersistedState {
  const cleared = clearWorkspaceCardLaneOverride(state, cardKey);
  const nextPinned = cleared.pinnedKeys.filter((key) => key !== cardKey);
  const nextUnpinned = cleared.unpinnedKeys.filter((key) => key !== cardKey);
  if (
    cleared === state &&
    nextPinned.length === state.pinnedKeys.length &&
    nextUnpinned.length === state.unpinnedKeys.length
  ) {
    return state;
  }
  return {
    ...cleared,
    pinnedKeys: nextPinned,
    unpinnedKeys: nextUnpinned,
  };
}

export function pinWorkspaceCard(
  state: WorkspaceBoardPersistedState,
  cardKey: string,
): WorkspaceBoardPersistedState {
  const nextUnpinned = state.unpinnedKeys.filter((key) => key !== cardKey);
  if (state.pinnedKeys.includes(cardKey) && nextUnpinned.length === state.unpinnedKeys.length) {
    return state;
  }
  return {
    ...state,
    pinnedKeys: [cardKey, ...state.pinnedKeys.filter((key) => key !== cardKey)],
    unpinnedKeys: nextUnpinned,
  };
}

export function unpinWorkspaceCard(
  state: WorkspaceBoardPersistedState,
  cardKey: string,
): WorkspaceBoardPersistedState {
  const nextPinned = state.pinnedKeys.filter((key) => key !== cardKey);
  const nextUnpinned = state.unpinnedKeys.includes(cardKey)
    ? state.unpinnedKeys
    : [...state.unpinnedKeys, cardKey];
  return {
    ...state,
    pinnedKeys: nextPinned,
    unpinnedKeys: nextUnpinned,
  };
}

export function togglePinWorkspaceCard(
  state: WorkspaceBoardPersistedState,
  cardKey: string,
  currentlyPinned: boolean,
): WorkspaceBoardPersistedState {
  return currentlyPinned ? unpinWorkspaceCard(state, cardKey) : pinWorkspaceCard(state, cardKey);
}

export function resetWorkspaceLaneOverrides(
  state: WorkspaceBoardPersistedState,
): WorkspaceBoardPersistedState {
  if (Object.keys(state.laneOverrides).length === 0 && !state.laneOverrideRunIds) return state;
  const { laneOverrideRunIds: _dropped, ...rest } = state;
  return {
    ...rest,
    laneOverrides: {},
  };
}

function cardMatchesFilters(card: WorkspaceBoardCard, filters: WorkspaceBoardFilters): boolean {
  if (filters.projectKey && card.projectKey !== filters.projectKey) return false;
  if (filters.pinnedOnly && !card.isPinned) return false;
  if (
    filters.activeOnly &&
    !card.isRunning &&
    !card.hasPendingApprovals &&
    !card.hasPendingUserInput
  ) {
    return false;
  }
  const needle = filters.query.trim().toLowerCase();
  if (!needle) return true;
  const haystacks = [
    card.title,
    card.projectTitle,
    card.branch ?? "",
    card.modelName ?? "",
    card.environmentLabel ?? "",
  ];
  return haystacks.some((part) => part.toLowerCase().includes(needle));
}

export function buildWorkspaceBoardProjection(
  inputs: readonly WorkspaceBoardCardInput[],
  state: WorkspaceBoardPersistedState,
  filters: WorkspaceBoardFilters,
): WorkspaceBoardProjection {
  const isFiltering =
    filters.query.trim().length > 0 ||
    filters.projectKey !== null ||
    filters.pinnedOnly ||
    filters.activeOnly;

  const laneBuckets: Record<WorkspaceBoardLaneId, WorkspaceBoardCard[]> = {
    todo: [],
    "in-progress": [],
    "in-review": [],
    done: [],
  };
  const laneTotals: Record<WorkspaceBoardLaneId, number> = {
    todo: 0,
    "in-progress": 0,
    "in-review": 0,
    done: 0,
  };
  const pinnedCards: WorkspaceBoardCard[] = [];
  let matchCount = 0;

  for (const input of inputs) {
    const inferredLane = inferWorkspaceBoardLane(input);
    const lane = resolveCardLane(input, state);
    const isManualLane =
      Boolean(state.laneOverrides[input.key]) && lane === state.laneOverrides[input.key];
    const isPinned = resolveCardPinned(input, state);
    const card: WorkspaceBoardCard = { ...input, lane, inferredLane, isManualLane, isPinned };
    laneTotals[lane] += 1;

    if (!cardMatchesFilters(card, filters)) continue;
    matchCount += 1;
    laneBuckets[lane].push(card);
    if (card.isPinned) {
      pinnedCards.push(card);
    }
  }

  const sortCards = (cards: WorkspaceBoardCard[]) => {
    cards.sort((left, right) => {
      if (left.isPinned !== right.isPinned) return left.isPinned ? -1 : 1;
      const rightMs = Date.parse(right.updatedAt);
      const leftMs = Date.parse(left.updatedAt);
      return (Number.isFinite(rightMs) ? rightMs : 0) - (Number.isFinite(leftMs) ? leftMs : 0);
    });
  };

  for (const laneId of WORKSPACE_BOARD_LANE_ORDER) {
    sortCards(laneBuckets[laneId]);
  }
  sortCards(pinnedCards);

  return {
    totalCount: inputs.length,
    matchCount,
    isFiltering,
    pinnedCards,
    lanes: laneBuckets,
    laneTotals,
  };
}

function getDefaultStorage(): SidebarStorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readWorkspaceBoardState(
  storage: SidebarStorageLike | null = getDefaultStorage(),
): WorkspaceBoardPersistedState {
  if (!storage) return DEFAULT_WORKSPACE_BOARD_STATE;
  try {
    const raw = storage.getItem(WORKSPACE_BOARD_STORAGE_KEY);
    if (!raw) return DEFAULT_WORKSPACE_BOARD_STATE;
    const parsed = JSON.parse(raw) as Partial<WorkspaceBoardPersistedState> | null;
    if (!parsed || typeof parsed !== "object") return DEFAULT_WORKSPACE_BOARD_STATE;
    const overrides: Record<string, WorkspaceBoardLaneId> = {};
    if (parsed.laneOverrides && typeof parsed.laneOverrides === "object") {
      for (const [key, value] of Object.entries(parsed.laneOverrides)) {
        if (isWorkspaceBoardLaneId(value)) {
          overrides[key] = value;
        }
      }
    }
    const runIds: Record<string, string | null> = {};
    if (parsed.laneOverrideRunIds && typeof parsed.laneOverrideRunIds === "object") {
      for (const [key, value] of Object.entries(parsed.laneOverrideRunIds)) {
        if (key in overrides && (typeof value === "string" || value === null)) {
          runIds[key] = value;
        }
      }
    }
    const pinnedKeys = Array.isArray(parsed.pinnedKeys)
      ? parsed.pinnedKeys.filter((item): item is string => typeof item === "string")
      : [];
    const unpinnedKeys = Array.isArray(parsed.unpinnedKeys)
      ? parsed.unpinnedKeys.filter((item): item is string => typeof item === "string")
      : [];
    return {
      laneOverrides: overrides,
      ...(Object.keys(runIds).length > 0 ? { laneOverrideRunIds: runIds } : {}),
      pinnedKeys,
      unpinnedKeys,
      compactMode: parsed.compactMode === true,
      showBranchBadge: parsed.showBranchBadge !== false,
    };
  } catch {
    return DEFAULT_WORKSPACE_BOARD_STATE;
  }
}

const workspaceBoardStateListeners = new Set<() => void>();

export function subscribeWorkspaceBoardStateChange(listener: () => void): () => void {
  workspaceBoardStateListeners.add(listener);
  return () => {
    workspaceBoardStateListeners.delete(listener);
  };
}

export function writeWorkspaceBoardState(
  state: WorkspaceBoardPersistedState,
  storage: SidebarStorageLike | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(WORKSPACE_BOARD_STORAGE_KEY, JSON.stringify(state));
    for (const listener of workspaceBoardStateListeners) {
      listener();
    }
  } catch {
    // Ignore storage quota / private mode errors.
  }
}
