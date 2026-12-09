import { useLocale } from "gt-react";

import { getActiveLocale } from "../../i18n/messages";
import type { SidebarStorageLike } from "../sidebar/prismuxSidebarQuickNav.logic";

/**
 * Multi-Agent Mission Control (`实时指挥台`) 3-lane real-time execution model:
 * - `running`: Agents actively running turns or background tasks.
 * - `needs-attention`: Blocked awaiting human action (approval, input, plan, subagent request, or open PR).
 * - `ready`: Recently completed / review-ready work awaiting inspection or 1-click archive.
 *
 * Zero empty idle primary workspaces and zero fake `Todo` column.
 */
export const WORKSPACE_BOARD_LANE_ORDER = ["running", "needs-attention", "ready"] as const;

export type WorkspaceBoardLaneId = (typeof WORKSPACE_BOARD_LANE_ORDER)[number];

export const WORKSPACE_BOARD_STORAGE_KEY = "prismux.workspaceBoard.state.v2" as const;
const LEGACY_WORKSPACE_BOARD_STORAGE_KEY = "prismux.workspaceBoard.state.v1" as const;

export type MissionControlCardKind = "thread" | "arena";
export type MissionControlAttentionReason =
  | "approval"
  | "user-input"
  | "plan"
  | "subagent"
  | "pr"
  | null;
export type MissionControlScopeFilter = "all" | "worktree-arena";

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

export const WORKSPACE_BOARD_LANES: readonly WorkspaceBoardLaneMeta[] = [
  {
    id: "running",
    label: "Running",
    zhLabel: "运行中",
    borderTopClass: "border-t-primary/80",
    laneTintClass: "bg-gradient-to-b from-primary/[0.06] via-transparent to-transparent",
    iconToneClass: "text-primary",
    swatchClass: "bg-primary",
  },
  {
    id: "needs-attention",
    label: "Needs you",
    zhLabel: "待我拍板",
    borderTopClass: "border-t-amber-500/85",
    laneTintClass: "bg-gradient-to-b from-amber-500/[0.08] via-transparent to-transparent",
    iconToneClass: "text-amber-500",
    swatchClass: "bg-amber-500",
  },
  {
    id: "ready",
    label: "Ready to review",
    zhLabel: "最近产出",
    borderTopClass: "border-t-emerald-500/80",
    laneTintClass: "bg-gradient-to-b from-emerald-500/[0.07] via-transparent to-transparent",
    iconToneClass: "text-emerald-500",
    swatchClass: "bg-emerald-500",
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

export interface MissionControlArenaSideSummary {
  readonly threadId: string;
  readonly model: string;
  readonly displayName: string;
  readonly driverKind: string;
  readonly instanceId: string;
  readonly branch: string;
  readonly isRunning: boolean;
  readonly needsAttention: boolean;
}

export interface WorkspaceBoardCardInput {
  readonly key: string;
  readonly kind?: MissionControlCardKind | undefined;
  readonly environmentId: string;
  readonly threadId: string;
  readonly workspaceId?: string | null | undefined;
  readonly projectId?: string | null | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly isWorktree?: boolean | undefined;
  readonly isChiefThread?: boolean | undefined;
  readonly projectKey: string;
  readonly projectTitle: string;
  readonly environmentLabel: string | null;
  readonly title: string;
  readonly latestExcerpt?: string | null | undefined;
  readonly branch: string | null;
  readonly providerInstanceId?: string | null | undefined;
  readonly modelName: string | null;
  readonly subagentCount?: number | undefined;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
  readonly settledOverride: "settled" | "active" | null;
  readonly settledAt: string | null;
  readonly pinnedAt: string | null;
  readonly isRunning: boolean;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly hasPendingSubagentRequest?: boolean | undefined;
  readonly hasActionableProposedPlan: boolean;
  readonly hasPendingBackgroundTasks: boolean;
  readonly pullRequestsCount: number;
  readonly latestRunStatus?: string | null | undefined;
  readonly latestRunId?: string | null | undefined;
  readonly arenaId?: string | undefined;
  readonly arenaLeft?: MissionControlArenaSideSummary | undefined;
  readonly arenaRight?: MissionControlArenaSideSummary | undefined;
}

export interface WorkspaceBoardCard extends WorkspaceBoardCardInput {
  readonly kind: MissionControlCardKind;
  readonly lane: WorkspaceBoardLaneId;
  readonly inferredLane: WorkspaceBoardLaneId;
  readonly attentionReason: MissionControlAttentionReason;
  readonly isManualLane: boolean;
  readonly isPinned: boolean;
}

export interface WorkspaceBoardFilters {
  readonly query: string;
  readonly projectKey: string | null;
  readonly scope: MissionControlScopeFilter;
  readonly pinnedOnly: boolean;
  readonly activeOnly: boolean;
}

export const EMPTY_WORKSPACE_BOARD_FILTERS: WorkspaceBoardFilters = {
  query: "",
  projectKey: null,
  scope: "all",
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
  readonly subtitle: string;
  readonly searchPlaceholder: string;
  readonly clearSearchLabel: string;
  readonly filterTooltip: string;
  readonly filterTitle: string;
  readonly filterAllProjects: string;
  readonly filterScopeAll: string;
  readonly filterScopeWorktreeArena: string;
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
  readonly laneEmptyRunning: string;
  readonly laneEmptyNeedsAttention: string;
  readonly laneEmptyReady: string;
  readonly laneNoMatches: string;
  readonly boardEmptyTitle: string;
  readonly boardEmptyDescription: string;
  readonly backToWorkspaceAction: string;
  readonly createWorkspaceAction: string;
  readonly worktreeBadge: string;
  readonly arenaBadge: string;
  readonly subagentCountLabel: (count: number) => string;
  readonly attentionApproval: string;
  readonly attentionUserInput: string;
  readonly attentionPlan: string;
  readonly attentionSubagent: string;
  readonly attentionPr: string;
  readonly statusRunning: string;
  readonly statusFailed: string;
  readonly statusReady: string;
  readonly interruptAction: string;
  readonly interruptingLabel: string;
  readonly settleAction: string;
  readonly settlingLabel: string;
  readonly openThreadAction: string;
  readonly manageCardTooltip: string;
  readonly manageCardTitle: string;
  readonly manualStatusBadge: string;
  readonly autoStatusBadge: string;
  readonly statusSectionLabel: string;
  readonly restoreAutoSyncAction: string;
}

const ZH_COPY: WorkspaceBoardCopy = {
  isZh: true,
  title: "实时指挥台",
  subtitle: "跨项目多 Agent 并发总览 · 仅展示真实活跃会话与竞技对决",
  searchPlaceholder: "搜索任务、项目、模型或分支",
  clearSearchLabel: "清空搜索",
  filterTooltip: "筛选任务",
  filterTitle: "指挥台筛选",
  filterAllProjects: "全部项目",
  filterScopeAll: "全部任务",
  filterScopeWorktreeArena: "Worktree & 竞技场",
  filterPinnedOnly: "仅显示已固定",
  filterActiveOnly: "仅看运行中与待拍板",
  filterReset: "重置筛选",
  settingsTooltip: "视图设置",
  settingsTitle: "指挥台视图设置",
  settingCompactCards: "紧凑卡片模式",
  settingShowBranch: "显示分支与 Worktree 标签",
  settingResetOverrides: "重置手动分栏覆盖",
  closeLabel: "关闭实时指挥台",
  closeTooltip: "关闭 · Esc",
  pinnedTitle: "已固定关注",
  pinnedDropHint: "将重要任务拖放到此处置顶盯盘，不影响其运行状态。",
  pinnedDropActiveHint: "松开即可固定该任务到顶部盯盘区",
  unpinAction: "取消固定",
  pinAction: "固定到顶部盯盘",
  laneEmptyRunning: "当前没有运行中的 Agent",
  laneEmptyNeedsAttention: "太棒了，暂无卡住等待拍板的审批或提问",
  laneEmptyReady: "暂无待审或最近产出的会话",
  laneNoMatches: "当前筛选条件下无匹配任务",
  boardEmptyTitle: "指挥台一片宁静，暂无活跃 Agent",
  boardEmptyDescription:
    "无会话的空闲仓库已自动隐藏。当你在一个或多个项目里发起对话、派发子代理或启动 Split Arena 同题竞技时，所有实时进度与待审批项会自动汇聚于此。",
  backToWorkspaceAction: "返回主工作区",
  createWorkspaceAction: "新建隔离工作区",
  worktreeBadge: "Worktree",
  arenaBadge: "VS 同题竞技",
  subagentCountLabel: (count) => `${count} 子代理`,
  attentionApproval: "待权限审批",
  attentionUserInput: "等待你的回复",
  attentionPlan: "方案待确认",
  attentionSubagent: "子代理请求介入",
  attentionPr: "PR 待审查",
  statusRunning: "运行中",
  statusFailed: "上次异常",
  statusReady: "可审阅",
  interruptAction: "中断",
  interruptingLabel: "中断中…",
  settleAction: "收尾",
  settlingLabel: "收尾中…",
  openThreadAction: "打开会话",
  manageCardTooltip: "管理状态或固定",
  manageCardTitle: "任务卡片控制",
  manualStatusBadge: "手动分栏",
  autoStatusBadge: "实时同步",
  statusSectionLabel: "手动调整泳道",
  restoreAutoSyncAction: "恢复跟随真实运行态同步",
};

const EN_COPY: WorkspaceBoardCopy = {
  isZh: false,
  title: "Mission Control",
  subtitle: "Live multi-agent overview across active threads, worktrees & Split Arena duels",
  searchPlaceholder: "Search tasks, projects, models, or branches",
  clearSearchLabel: "Clear search",
  filterTooltip: "Filter tasks",
  filterTitle: "Filters",
  filterAllProjects: "All projects",
  filterScopeAll: "All tasks",
  filterScopeWorktreeArena: "Worktrees & Arena",
  filterPinnedOnly: "Pinned only",
  filterActiveOnly: "Running & Needs you only",
  filterReset: "Reset filters",
  settingsTooltip: "View settings",
  settingsTitle: "Mission Control settings",
  settingCompactCards: "Compact cards",
  settingShowBranch: "Show branch & worktree badge",
  settingResetOverrides: "Reset manual lane overrides",
  closeLabel: "Close Mission Control",
  closeTooltip: "Close · Esc",
  pinnedTitle: "Pinned watch",
  pinnedDropHint: "Drop cards here to keep an eye on them without changing status.",
  pinnedDropActiveHint: "Release to pin this task to the watch bar",
  unpinAction: "Unpin",
  pinAction: "Pin to watch bar",
  laneEmptyRunning: "No agents currently running",
  laneEmptyNeedsAttention: "All clear — nothing waiting on you",
  laneEmptyReady: "No recently completed work to review",
  laneNoMatches: "No matching tasks",
  boardEmptyTitle: "All quiet — no active agents right now",
  boardEmptyDescription:
    "Idle repositories with zero sessions stay out of your way. Start a chat, delegate sub-agents, or launch a Split Arena duel and live status will appear here automatically.",
  backToWorkspaceAction: "Back to workspace",
  createWorkspaceAction: "New isolated workspace",
  worktreeBadge: "Worktree",
  arenaBadge: "VS Arena",
  subagentCountLabel: (count) => (count === 1 ? "1 subagent" : `${count} subagents`),
  attentionApproval: "Approval needed",
  attentionUserInput: "Waiting for input",
  attentionPlan: "Plan to review",
  attentionSubagent: "Subagent needs you",
  attentionPr: "PR in review",
  statusRunning: "Running",
  statusFailed: "Last run failed",
  statusReady: "Ready",
  interruptAction: "Stop",
  interruptingLabel: "Stopping…",
  settleAction: "Settle",
  settlingLabel: "Settling…",
  openThreadAction: "Open thread",
  manageCardTooltip: "Manage lane or pin",
  manageCardTitle: "Task controls",
  manualStatusBadge: "Manual",
  autoStatusBadge: "Live sync",
  statusSectionLabel: "Move lane manually",
  restoreAutoSyncAction: "Restore live status sync",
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
  return value === "running" || value === "needs-attention" || value === "ready";
}

function migrateLegacyLaneId(value: unknown): WorkspaceBoardLaneId | null {
  if (isWorkspaceBoardLaneId(value)) return value;
  if (value === "in-progress") return "running";
  if (value === "in-review") return "needs-attention";
  if (value === "done" || value === "todo") return "ready";
  return null;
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

export function resolveAttentionReason(
  input: Pick<
    WorkspaceBoardCardInput,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "hasPendingSubagentRequest"
    | "hasActionableProposedPlan"
    | "pullRequestsCount"
  >,
): MissionControlAttentionReason {
  if (input.hasPendingApprovals) return "approval";
  if (input.hasPendingUserInput) return "user-input";
  if (input.hasPendingSubagentRequest) return "subagent";
  if (input.hasActionableProposedPlan) return "plan";
  if (input.pullRequestsCount > 0) return "pr";
  return null;
}

/**
 * Counts only genuinely open pull requests linked to a thread.
 * Closed, merged, or unsynced historical PR links MUST NOT trigger "PR 待审查".
 */
export function countOpenPullRequests(
  pullRequests: ReadonlyArray<{ readonly snapshot: { readonly state: string } | null }> | undefined,
): number {
  if (!pullRequests || pullRequests.length === 0) return 0;
  let openCount = 0;
  for (const pr of pullRequests) {
    if (pr.snapshot !== null && pr.snapshot.state === "open") {
      openCount += 1;
    }
  }
  return openCount;
}

/**
 * Determines whether a thread has enough real activity to earn a card on Mission Control.
 * Empty/unstarted threads, Chief Secretary threads, 0-session idle repositories, and
 * already-settled quiet threads are NEVER shown.
 */
export function isEligibleMissionControlThread(input: {
  readonly archivedAt: string | null;
  readonly deletedAt: string | null;
  readonly isChiefThread?: boolean | undefined;
  readonly settledOverride?: "settled" | "active" | null | undefined;
  readonly settledAt?: string | null | undefined;
  readonly visibleItemCount: number;
  readonly itemCount: number;
  readonly isRunning: boolean;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly hasPendingSubagentRequest: boolean;
  readonly hasActionableProposedPlan: boolean;
  readonly hasPendingBackgroundTasks: boolean;
  readonly pullRequestsCount: number;
  readonly latestRunStatus: string | null;
  readonly isWorktree: boolean;
}): boolean {
  if (input.archivedAt !== null || input.deletedAt !== null) return false;
  if (input.isChiefThread) return false;
  const hasLiveWorkOrBlocker =
    input.isRunning ||
    input.hasPendingApprovals ||
    input.hasPendingUserInput ||
    input.hasPendingSubagentRequest ||
    input.hasActionableProposedPlan ||
    input.hasPendingBackgroundTasks ||
    input.pullRequestsCount > 0;
  if (hasLiveWorkOrBlocker) {
    return true;
  }
  // Already settled threads leave Mission Control cleanly unless re-activated.
  if (
    input.settledOverride === "settled" ||
    (input.settledOverride !== "active" && input.settledAt != null)
  ) {
    return false;
  }
  if (input.latestRunStatus !== null) {
    return true;
  }
  if (input.visibleItemCount > 0 || input.itemCount > 0) {
    return true;
  }
  return input.isWorktree;
}

export function inferWorkspaceBoardLane(
  input: Pick<
    WorkspaceBoardCardInput,
    | "isRunning"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "hasPendingSubagentRequest"
    | "hasActionableProposedPlan"
    | "hasPendingBackgroundTasks"
    | "pullRequestsCount"
  >,
): WorkspaceBoardLaneId {
  // Human blockers always take top priority so approvals/questions are never hidden in `running`.
  if (
    input.hasPendingApprovals ||
    input.hasPendingUserInput ||
    input.hasPendingSubagentRequest ||
    input.hasActionableProposedPlan
  ) {
    return "needs-attention";
  }
  if (input.isRunning || input.hasPendingBackgroundTasks) {
    return "running";
  }
  if (input.pullRequestsCount > 0) {
    return "needs-attention";
  }
  return "ready";
}

export function resolveCardLane(
  input: WorkspaceBoardCardInput,
  state: WorkspaceBoardPersistedState,
): WorkspaceBoardLaneId {
  const override = state.laneOverrides[input.key];
  if (override && isWorkspaceBoardLaneId(override)) {
    const recordedRunId = state.laneOverrideRunIds?.[input.key];
    // Never hide live running work or fresh human blockers behind a stale manual override.
    if (
      (input.isRunning ||
        input.hasPendingApprovals ||
        input.hasPendingUserInput ||
        input.hasPendingSubagentRequest) &&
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
  if (card.isChiefThread) return false;
  if (filters.projectKey && card.projectKey !== filters.projectKey) return false;
  if (filters.scope === "worktree-arena" && card.kind !== "arena" && !card.isWorktree) {
    return false;
  }
  if (filters.pinnedOnly && !card.isPinned) return false;
  if (filters.activeOnly && card.lane === "ready") return false;
  const needle = filters.query.trim().toLowerCase();
  if (!needle) return true;
  const haystacks = [
    card.title,
    card.projectTitle,
    card.branch ?? "",
    card.modelName ?? "",
    card.latestExcerpt ?? "",
    card.environmentLabel ?? "",
    card.arenaLeft?.displayName ?? "",
    card.arenaRight?.displayName ?? "",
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
    filters.scope !== "all" ||
    filters.pinnedOnly ||
    filters.activeOnly;

  const laneBuckets: Record<WorkspaceBoardLaneId, WorkspaceBoardCard[]> = {
    running: [],
    "needs-attention": [],
    ready: [],
  };
  const laneTotals: Record<WorkspaceBoardLaneId, number> = {
    running: 0,
    "needs-attention": 0,
    ready: 0,
  };
  const pinnedCards: WorkspaceBoardCard[] = [];
  let matchCount = 0;

  for (const input of inputs) {
    const inferredLane = inferWorkspaceBoardLane(input);
    const lane = resolveCardLane(input, state);
    const isManualLane =
      Boolean(state.laneOverrides[input.key]) && lane === state.laneOverrides[input.key];
    const isPinned = resolveCardPinned(input, state);
    const attentionReason = resolveAttentionReason(input);
    const card: WorkspaceBoardCard = {
      ...input,
      kind: input.kind ?? "thread",
      lane,
      inferredLane,
      attentionReason,
      isManualLane,
      isPinned,
    };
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
      if (left.kind === "arena" && right.kind !== "arena") return -1;
      if (right.kind === "arena" && left.kind !== "arena") return 1;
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
    const raw =
      storage.getItem(WORKSPACE_BOARD_STORAGE_KEY) ??
      storage.getItem(LEGACY_WORKSPACE_BOARD_STORAGE_KEY);
    if (!raw) return DEFAULT_WORKSPACE_BOARD_STATE;
    const parsed = JSON.parse(raw) as Partial<WorkspaceBoardPersistedState> | null;
    if (!parsed || typeof parsed !== "object") return DEFAULT_WORKSPACE_BOARD_STATE;
    const overrides: Record<string, WorkspaceBoardLaneId> = {};
    if (parsed.laneOverrides && typeof parsed.laneOverrides === "object") {
      for (const [key, value] of Object.entries(parsed.laneOverrides)) {
        const migrated = migrateLegacyLaneId(value);
        if (migrated) {
          overrides[key] = migrated;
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
