import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@prismux/client-runtime/environment";
import { isScratchProject } from "@prismux/client-runtime/state/projects";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@prismux/client-runtime/state/models";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadId,
} from "@prismux/core-contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  ActivityIcon,
  ArchiveIcon,
  BellRingIcon,
  BotIcon,
  CheckCircle2Icon,
  CheckIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  MoreHorizontalIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  RadarIcon,
  RotateCcwIcon,
  SearchIcon,
  Settings2Icon,
  SlidersHorizontalIcon,
  SquareIcon,
  SwordsIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState, type DragEvent } from "react";

import { cn } from "~/lib/utils";
import { deriveProviderInstanceEntries } from "~/providerInstances";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { readEnvironmentScope } from "~/state/session";
import { primaryServerProvidersAtom } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { ProjectFavicon } from "../ProjectFavicon";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { pullRequestProjectKey } from "../pullRequest/PullRequestListFilters";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { requestOpenCreateWorkspace } from "../sidebar/prismuxSidebarQuickNav.logic";
import { isChiefWorkspaceProject } from "../sidebar/sidebarWorkspaceGrouping";
import { formatRelativeTaskTime } from "../tasks/tasksView.logic";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SidebarInset } from "../ui/sidebar";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useSplitArenaStore } from "../workspace/splitArenaStore";
import {
  PrismuxStageFrame,
  useWorkspaceTopbarPortal,
} from "../workspace/WorkspaceTopbarPortalContext";
import {
  buildWorkspaceBoardProjection,
  clearWorkspaceCardLaneOverride,
  EMPTY_WORKSPACE_BOARD_FILTERS,
  formatWorkspaceBoardModelLabel,
  isEligibleMissionControlThread,
  moveWorkspaceCardToLane,
  pinWorkspaceCard,
  readWorkspaceBoardState,
  resetWorkspaceLaneOverrides,
  resolveWorkspaceBoardLaneDisplay,
  subscribeWorkspaceBoardStateChange,
  unpinWorkspaceCard,
  useWorkspaceBoardCopy,
  WORKSPACE_BOARD_LANES,
  writeWorkspaceBoardState,
  type MissionControlAttentionReason,
  type MissionControlScopeFilter,
  type WorkspaceBoardCard,
  type WorkspaceBoardCardInput,
  type WorkspaceBoardFilters,
  type WorkspaceBoardLaneId,
  type WorkspaceBoardPersistedState,
} from "./workspaceBoard.logic";

const DRAG_MIME_TYPE = "application/x-prismux-mission-card";

function LaneStatusIcon({
  laneId,
  className,
}: {
  readonly laneId: WorkspaceBoardLaneId;
  readonly className?: string;
}) {
  switch (laneId) {
    case "running":
      return <ActivityIcon aria-hidden="true" className={className} />;
    case "needs-attention":
      return <BellRingIcon aria-hidden="true" className={className} />;
    case "ready":
      return <CheckCircle2Icon aria-hidden="true" className={className} />;
  }
}

function formatAttentionLabel(
  reason: MissionControlAttentionReason,
  copy: ReturnType<typeof useWorkspaceBoardCopy>,
): string | null {
  switch (reason) {
    case "approval":
      return copy.attentionApproval;
    case "user-input":
      return copy.attentionUserInput;
    case "subagent":
      return copy.attentionSubagent;
    case "plan":
      return copy.attentionPlan;
    case "pr":
      return copy.attentionPr;
    default:
      return null;
  }
}

/**
 * Multi-Agent Mission Control (`实时指挥台`):
 * 3-lane real-time execution view (`Running` / `Needs you` / `Ready to review`)
 * displaying ONLY active threads, worktrees, Split Arena VS duels, and active Chief Secretary sessions.
 * Zero empty idle repositories, zero fake `Todo` column.
 */
export const WorkspaceBoardPage = memo(function WorkspaceBoardPage() {
  const copy = useWorkspaceBoardCopy();
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const topbarPortal = useWorkspaceTopbarPortal();
  const projects = useProjects();
  const visibleThreads = useVisibleThreadShells();
  const { environments } = useEnvironments();
  const serverProviders = useAtomValue(primaryServerProvidersAtom);
  const arenaSessionsById = useSplitArenaStore((s) => s.sessionsById);

  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const archiveThread = useAtomCommand(threadEnvironment.archive, {
    reportFailure: false,
  });

  const [boardState, setBoardState] = useState<WorkspaceBoardPersistedState>(() =>
    readWorkspaceBoardState(),
  );
  const [filters, setFilters] = useState<WorkspaceBoardFilters>(EMPTY_WORKSPACE_BOARD_FILTERS);
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [settingsMenuOpen, setSettingsMenuOpen] = useState(false);
  const [openCardControlKey, setOpenCardControlKey] = useState<string | null>(null);
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [draggingCardKey, setDraggingCardKey] = useState<string | null>(null);
  const [dragOverLane, setDragOverLane] = useState<WorkspaceBoardLaneId | null>(null);
  const [isDragOverPinTarget, setIsDragOverPinTarget] = useState(false);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to board lane override updates
  useEffect(
    () => subscribeWorkspaceBoardStateChange(() => setBoardState(readWorkspaceBoardState())),
    [],
  );

  const updateBoardState = useCallback(
    (updater: (current: WorkspaceBoardPersistedState) => WorkspaceBoardPersistedState) => {
      setBoardState((current) => {
        const next = updater(current);
        if (next !== current) {
          writeWorkspaceBoardState(next);
        }
        return next;
      });
    },
    [],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      if (filterMenuOpen || settingsMenuOpen || openCardControlKey !== null) return;
      event.preventDefault();
      void navigateToMainApp();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [filterMenuOpen, navigateToMainApp, openCardControlKey, settingsMenuOpen]);

  const environmentLabels = useMemo(
    () => new Map(environments.map((env) => [env.environmentId, env.label] as const)),
    [environments],
  );
  const scratchRootByEnv = useMemo(
    () =>
      new Map(
        environments.map(
          (env) => [env.environmentId, env.serverConfig?.scratchWorkspaceRoot ?? null] as const,
        ),
      ),
    [environments],
  );
  const projectByKey = useMemo(() => {
    const map = new Map<string, (typeof projects)[number]>();
    for (const project of projects) {
      map.set(pullRequestProjectKey(project), project);
    }
    return map;
  }, [projects]);

  const providerInstanceById = useMemo(() => {
    const entries = deriveProviderInstanceEntries(serverProviders);
    const map = new Map<string, (typeof entries)[number]>();
    for (const entry of entries) {
      map.set(entry.instanceId, entry);
    }
    return map;
  }, [serverProviders]);

  const cardInputs = useMemo<readonly WorkspaceBoardCardInput[]>(() => {
    const subagentCountByParentKey = new Map<string, number>();
    const threadByFullKey = new Map<string, EnvironmentThreadShell>();

    for (const thread of visibleThreads) {
      if (thread.deletedAt !== null) continue;
      threadByFullKey.set(`${thread.environmentId}:${thread.id}`, thread);
      if (thread.lineage.parentThreadId !== null && thread.archivedAt === null) {
        const parentKey = `${thread.environmentId}:${thread.lineage.parentThreadId}`;
        subagentCountByParentKey.set(parentKey, (subagentCountByParentKey.get(parentKey) ?? 0) + 1);
      }
    }

    // 1. Merge active Split Arena duels into unified VS PK cards so both competitors don't clutter separately.
    const arenaClaimedThreadKeys = new Set<string>();
    const rows: WorkspaceBoardCardInput[] = [];

    for (const arena of Object.values(arenaSessionsById)) {
      const leftKey = `${arena.left.threadRef.environmentId}:${arena.left.threadRef.threadId}`;
      const rightKey = `${arena.right.threadRef.environmentId}:${arena.right.threadRef.threadId}`;
      const leftThread = threadByFullKey.get(leftKey) ?? null;
      const rightThread = threadByFullKey.get(rightKey) ?? null;
      if (
        (!leftThread || leftThread.archivedAt !== null) &&
        (!rightThread || rightThread.archivedAt !== null)
      ) {
        continue;
      }
      const projectKey = pullRequestProjectKey({
        environmentId: arena.environmentId,
        id: arena.projectId,
      });
      const project = projectByKey.get(projectKey);
      if (
        !project ||
        project.archivedAt !== null ||
        isScratchProject(project, scratchRootByEnv.get(arena.environmentId) ?? null)
      ) {
        continue;
      }
      arenaClaimedThreadKeys.add(leftKey);
      arenaClaimedThreadKeys.add(rightKey);

      const leftRunning = leftThread ? threadRuntimeIsActive(leftThread.runtime) : false;
      const rightRunning = rightThread ? threadRuntimeIsActive(rightThread.runtime) : false;
      const leftAttention = Boolean(
        leftThread &&
        (leftThread.hasPendingApprovals ||
          leftThread.hasPendingUserInput ||
          leftThread.pendingSubagentRequest != null ||
          leftThread.hasActionableProposedPlan),
      );
      const rightAttention = Boolean(
        rightThread &&
        (rightThread.hasPendingApprovals ||
          rightThread.hasPendingUserInput ||
          rightThread.pendingSubagentRequest != null ||
          rightThread.hasActionableProposedPlan),
      );
      const latestMs = Math.max(
        Date.parse(leftThread?.updatedAt ?? "") || 0,
        Date.parse(rightThread?.updatedAt ?? "") || 0,
        Date.parse(arena.createdAt) || 0,
      );

      rows.push({
        key: `arena:${arena.id}`,
        kind: "arena",
        arenaId: arena.id,
        environmentId: arena.environmentId,
        threadId: leftThread?.id ?? rightThread?.id ?? arena.left.threadRef.threadId,
        projectId: arena.projectId,
        isWorktree: true,
        isChiefThread: false,
        projectKey,
        projectTitle: project.title,
        environmentLabel: environmentLabels.get(arena.environmentId) ?? null,
        title:
          arena.promptPreview.trim() || `${arena.left.displayName} vs ${arena.right.displayName}`,
        latestExcerpt: `${arena.left.displayName} vs ${arena.right.displayName}`,
        branch: `${arena.left.branch} · ${arena.right.branch}`,
        modelName: `${arena.left.displayName} vs ${arena.right.displayName}`,
        subagentCount:
          (subagentCountByParentKey.get(leftKey) ?? 0) +
          (subagentCountByParentKey.get(rightKey) ?? 0),
        updatedAt: new Date(latestMs || Date.now()).toISOString(),
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        pinnedAt: leftThread?.pinnedAt ?? rightThread?.pinnedAt ?? null,
        isRunning: leftRunning || rightRunning,
        hasPendingApprovals: Boolean(
          leftThread?.hasPendingApprovals || rightThread?.hasPendingApprovals,
        ),
        hasPendingUserInput: Boolean(
          leftThread?.hasPendingUserInput || rightThread?.hasPendingUserInput,
        ),
        hasPendingSubagentRequest: Boolean(
          leftThread?.pendingSubagentRequest || rightThread?.pendingSubagentRequest,
        ),
        hasActionableProposedPlan: Boolean(
          leftThread?.hasActionableProposedPlan || rightThread?.hasActionableProposedPlan,
        ),
        hasPendingBackgroundTasks: Boolean(
          (leftThread?.pendingBackgroundTasks.length ?? 0) > 0 ||
          (rightThread?.pendingBackgroundTasks.length ?? 0) > 0,
        ),
        pullRequestsCount:
          (leftThread?.pullRequests.length ?? 0) + (rightThread?.pullRequests.length ?? 0),
        latestRunStatus: leftThread?.latestRun?.status ?? rightThread?.latestRun?.status ?? null,
        latestRunId: leftThread?.latestRun?.runId ?? rightThread?.latestRun?.runId ?? null,
        arenaLeft: {
          threadId: arena.left.threadRef.threadId,
          model: arena.left.model,
          displayName: arena.left.displayName,
          driverKind: arena.left.driverKind,
          instanceId: arena.left.instanceId,
          branch: arena.left.branch,
          isRunning: leftRunning,
          needsAttention: leftAttention,
        },
        arenaRight: {
          threadId: arena.right.threadRef.threadId,
          model: arena.right.model,
          displayName: arena.right.displayName,
          driverKind: arena.right.driverKind,
          instanceId: arena.right.instanceId,
          branch: arena.right.branch,
          isRunning: rightRunning,
          needsAttention: rightAttention,
        },
      });
    }

    // 2. Collect real active top-level threads (never empty idle projects!).
    for (const thread of visibleThreads) {
      if (thread.lineage.parentThreadId !== null) continue;
      if (thread.deletedAt !== null || thread.archivedAt !== null) continue;
      const fullKey = `${thread.environmentId}:${thread.id}`;
      if (arenaClaimedThreadKeys.has(fullKey)) continue;

      const projectKey = pullRequestProjectKey({
        environmentId: thread.environmentId,
        id: thread.projectId,
      });
      const project = projectByKey.get(projectKey);
      if (
        !project ||
        project.archivedAt !== null ||
        isScratchProject(project, scratchRootByEnv.get(thread.environmentId) ?? null)
      ) {
        continue;
      }

      const isChiefThread = isChiefWorkspaceProject(project);
      const isRunning = threadRuntimeIsActive(thread.runtime);
      const hasPendingSubagentRequest = thread.pendingSubagentRequest != null;
      const hasPendingBackgroundTasks = thread.pendingBackgroundTasks.length > 0;
      const isWorktree = Boolean(thread.worktreePath);

      if (
        !isEligibleMissionControlThread({
          archivedAt: thread.archivedAt,
          deletedAt: thread.deletedAt,
          visibleItemCount: thread.visibleItemCount,
          itemCount: thread.itemCount,
          isRunning,
          hasPendingApprovals: thread.hasPendingApprovals,
          hasPendingUserInput: thread.hasPendingUserInput,
          hasPendingSubagentRequest,
          hasActionableProposedPlan: thread.hasActionableProposedPlan,
          hasPendingBackgroundTasks,
          pullRequestsCount: thread.pullRequests.length,
          latestRunStatus: thread.latestRun?.status ?? null,
          isWorktree,
        })
      ) {
        continue;
      }

      const rawExcerpt =
        thread.source.latestVisibleMessage?.text?.replace(/\s+/g, " ").trim() ?? "";
      rows.push({
        key: fullKey,
        kind: "thread",
        environmentId: thread.environmentId,
        threadId: thread.id,
        workspaceId: thread.workspaceId ?? null,
        projectId: thread.projectId,
        worktreePath: thread.worktreePath,
        isWorktree,
        isChiefThread,
        projectKey,
        projectTitle: isChiefThread ? copy.chiefBadge : project.title,
        environmentLabel: environmentLabels.get(thread.environmentId) ?? null,
        title: thread.title.trim() || project.title,
        latestExcerpt: rawExcerpt ? rawExcerpt.slice(0, 140) : null,
        branch: thread.branch,
        providerInstanceId: thread.providerInstanceId,
        modelName: thread.modelSelection.model,
        subagentCount: subagentCountByParentKey.get(fullKey) ?? 0,
        updatedAt: thread.updatedAt,
        archivedAt: thread.archivedAt,
        settledOverride: thread.settledOverride,
        settledAt: thread.settledAt,
        pinnedAt: thread.pinnedAt,
        isRunning,
        hasPendingApprovals: thread.hasPendingApprovals,
        hasPendingUserInput: thread.hasPendingUserInput,
        hasPendingSubagentRequest,
        hasActionableProposedPlan: thread.hasActionableProposedPlan,
        hasPendingBackgroundTasks,
        pullRequestsCount: thread.pullRequests.length,
        latestRunStatus: thread.latestRun?.status ?? null,
        latestRunId: thread.latestRun?.runId ?? null,
      });
    }

    return rows;
  }, [
    arenaSessionsById,
    copy.chiefBadge,
    environmentLabels,
    projectByKey,
    scratchRootByEnv,
    visibleThreads,
  ]);

  const projection = useMemo(
    () => buildWorkspaceBoardProjection(cardInputs, boardState, filters),
    [boardState, cardInputs, filters],
  );

  const filterProjectOptions = useMemo(() => {
    const seen = new Map<string, (typeof projects)[number]>();
    for (const item of cardInputs) {
      if (!seen.has(item.projectKey)) {
        const proj = projectByKey.get(item.projectKey);
        if (proj) seen.set(item.projectKey, proj);
      }
    }
    return [...seen.entries()].map(([key, project]) => ({
      key,
      title: isChiefWorkspaceProject(project) ? copy.chiefBadge : project.title,
      project,
    }));
  }, [cardInputs, copy.chiefBadge, projectByKey]);

  const activeFilterCount =
    (filters.projectKey ? 1 : 0) +
    (filters.scope !== "all" ? 1 : 0) +
    (filters.hideChief ? 1 : 0) +
    (filters.pinnedOnly ? 1 : 0) +
    (filters.activeOnly ? 1 : 0);

  const cardByKey = useMemo(() => {
    const map = new Map<string, WorkspaceBoardCardInput>();
    for (const item of cardInputs) {
      map.set(item.key, item);
    }
    return map;
  }, [cardInputs]);

  const handleOpenCard = (card: WorkspaceBoardCard) => {
    const ref = scopeThreadRef(card.environmentId as EnvironmentId, card.threadId as ThreadId);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
    });
  };

  const handleInterruptCard = async (card: WorkspaceBoardCard) => {
    if (busyActionKey === card.key) return;
    const envId = card.environmentId as EnvironmentId;
    if (!readEnvironmentScope(envId, AuthOrchestrationOperateScope)) return;
    setBusyActionKey(card.key);
    try {
      const targetThreadIds: ThreadId[] =
        card.kind === "arena"
          ? ([
              ...(card.arenaLeft?.isRunning ? [card.arenaLeft.threadId as ThreadId] : []),
              ...(card.arenaRight?.isRunning ? [card.arenaRight.threadId as ThreadId] : []),
            ] as ThreadId[])
          : [card.threadId as ThreadId];
      await Promise.all(
        targetThreadIds.map((threadId) =>
          interruptTurn({
            environmentId: envId,
            input: { threadId },
          }),
        ),
      );
      toastManager.add({
        type: "info",
        title: copy.isZh ? `已发送中断指令：${card.title}` : `Interrupt sent: ${card.title}`,
      });
    } finally {
      setBusyActionKey(null);
    }
  };

  const handleArchiveCard = async (card: WorkspaceBoardCard) => {
    if (busyActionKey === card.key || card.isChiefThread || card.kind === "arena") return;
    const envId = card.environmentId as EnvironmentId;
    if (!readEnvironmentScope(envId, AuthOrchestrationOperateScope)) return;
    setBusyActionKey(card.key);
    try {
      const result = await archiveThread({
        environmentId: envId,
        input: { threadId: card.threadId as ThreadId },
      });
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: copy.isZh ? `已归档收尾：${card.title}` : `Archived: ${card.title}`,
        });
      }
    } finally {
      setBusyActionKey(null);
    }
  };

  const extractDraggedKey = (event: DragEvent): string | null => {
    const fromMime = event.dataTransfer.getData(DRAG_MIME_TYPE);
    if (fromMime) return fromMime;
    const fromPlain = event.dataTransfer.getData("text/plain");
    if (fromPlain) return fromPlain;
    return draggingCardKey;
  };

  const handleCardDragStart = (event: DragEvent<HTMLDivElement>, cardKey: string) => {
    setDraggingCardKey(cardKey);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(DRAG_MIME_TYPE, cardKey);
    event.dataTransfer.setData("text/plain", cardKey);
  };

  const handleCardDragEnd = () => {
    setDraggingCardKey(null);
    setDragOverLane(null);
    setIsDragOverPinTarget(false);
  };

  const handlePinZoneDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (!isDragOverPinTarget) setIsDragOverPinTarget(true);
    if (dragOverLane !== null) setDragOverLane(null);
  };

  const handlePinZoneDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const key = extractDraggedKey(event);
    handleCardDragEnd();
    if (!key) return;
    updateBoardState((current) => pinWorkspaceCard(current, key));
  };

  const handleLaneDragOver = (event: DragEvent<HTMLElement>, laneId: WorkspaceBoardLaneId) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (dragOverLane !== laneId) setDragOverLane(laneId);
    if (isDragOverPinTarget) setIsDragOverPinTarget(false);
  };

  const handleLaneDrop = (event: DragEvent<HTMLElement>, laneId: WorkspaceBoardLaneId) => {
    event.preventDefault();
    const key = extractDraggedKey(event);
    handleCardDragEnd();
    if (!key) return;
    const targetCard = cardByKey.get(key);
    updateBoardState((current) =>
      moveWorkspaceCardToLane(current, key, laneId, targetCard?.latestRunId ?? null),
    );
  };

  const handleSetCardLane = useCallback(
    (card: WorkspaceBoardCardInput, targetLane: WorkspaceBoardLaneId) => {
      updateBoardState((current) =>
        moveWorkspaceCardToLane(current, card.key, targetLane, card.latestRunId ?? null),
      );
    },
    [updateBoardState],
  );

  const handleSetCardPinned = useCallback(
    (card: WorkspaceBoardCardInput, nextPinned: boolean) => {
      updateBoardState((current) =>
        nextPinned ? pinWorkspaceCard(current, card.key) : unpinWorkspaceCard(current, card.key),
      );
    },
    [updateBoardState],
  );

  const scopeOptions: readonly {
    readonly id: MissionControlScopeFilter;
    readonly label: string;
  }[] = [
    { id: "all", label: copy.filterScopeAll },
    { id: "worktree-arena", label: copy.filterScopeWorktreeArena },
    { id: "chief", label: copy.filterScopeChief },
  ];

  return (
    <SidebarInset className="h-dvh min-w-0 flex-1 overflow-hidden">
      <PrismuxStageFrame
        glassZone="workPanels"
        rightPanelOpen={topbarPortal.standaloneRightPanelOpen}
      >
        <div
          data-testid="workspace-board-page"
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        >
          {/* Compact Mission Control Top Header Bar */}
          <header className="flex flex-none flex-wrap items-center justify-between gap-2.5 border-b border-border/65 px-4 py-2.5">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
              <div className="flex shrink-0 items-center gap-2">
                <span className="inline-flex size-6 items-center justify-center rounded-md bg-primary/14 text-primary">
                  <RadarIcon className="size-3.5" aria-hidden="true" />
                </span>
                <div className="flex items-baseline gap-2">
                  <h1 className="text-sm font-semibold tracking-tight text-foreground">
                    {copy.title}
                  </h1>
                  <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted px-1.5 text-[11px] font-medium text-muted-foreground tabular-nums">
                    {projection.isFiltering
                      ? `${projection.matchCount}/${projection.totalCount}`
                      : projection.totalCount}
                  </span>
                </div>
              </div>

              {/* Live 3-lane pulse counter pills */}
              <div className="hidden items-center gap-1.5 md:flex">
                {WORKSPACE_BOARD_LANES.map((lane) => {
                  const display = resolveWorkspaceBoardLaneDisplay(lane, copy.isZh);
                  const count = projection.laneTotals[lane.id];
                  return (
                    <span
                      key={lane.id}
                      className="inline-flex items-center gap-1.5 rounded-full border border-border/65 bg-card px-2 py-0.5 text-[11px] text-muted-foreground tabular-nums"
                    >
                      <span
                        className={cn(
                          "size-1.5 rounded-full",
                          lane.swatchClass,
                          lane.id === "running" && count > 0 && "animate-pulse",
                        )}
                      />
                      <span>{display.primary}</span>
                      <span className="font-semibold text-foreground">{count}</span>
                    </span>
                  );
                })}
              </div>

              {/* Inline search input */}
              <div className="relative min-w-44 flex-1 sm:max-w-xs">
                <SearchIcon
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  size="sm"
                  value={filters.query}
                  onChange={(event) =>
                    setFilters((prev) => ({ ...prev, query: event.target.value }))
                  }
                  placeholder={copy.searchPlaceholder}
                  aria-label={copy.searchPlaceholder}
                  data-testid="workspace-board-search"
                  className="pl-8"
                />
                {filters.query.length > 0 ? (
                  <button
                    type="button"
                    aria-label={copy.clearSearchLabel}
                    onClick={() => setFilters((prev) => ({ ...prev, query: "" }))}
                    className="absolute top-1/2 right-2 inline-flex size-4 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-foreground"
                  >
                    <XIcon className="size-3" />
                  </button>
                ) : null}
              </div>
            </div>

            {/* Right controls: Filter, Settings, Close */}
            <div className="flex shrink-0 items-center gap-1.5">
              <Popover open={filterMenuOpen} onOpenChange={setFilterMenuOpen}>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <PopoverTrigger
                        render={
                          <Button
                            type="button"
                            variant={activeFilterCount > 0 ? "secondary" : "ghost-muted"}
                            size="icon-sm"
                            data-testid="workspace-board-filter-trigger"
                            aria-label={copy.filterTooltip}
                          />
                        }
                      >
                        <SlidersHorizontalIcon className="size-3.5" />
                      </PopoverTrigger>
                    }
                  />
                  <TooltipPopup side="bottom" sideOffset={6}>
                    {copy.filterTooltip}
                  </TooltipPopup>
                </Tooltip>
                <PopoverPopup align="end" sideOffset={6} className="w-80 p-3">
                  <div className="space-y-3">
                    <div className="flex items-center justify-between border-b border-border/60 pb-2">
                      <span className="text-xs font-semibold text-foreground">
                        {copy.filterTitle}
                      </span>
                      {activeFilterCount > 0 ? (
                        <button
                          type="button"
                          onClick={() => setFilters(EMPTY_WORKSPACE_BOARD_FILTERS)}
                          className="cursor-pointer text-[11px] font-medium text-primary hover:underline"
                        >
                          {copy.filterReset}
                        </button>
                      ) : null}
                    </div>

                    {/* Scope chips */}
                    <div className="grid grid-cols-3 gap-1.5">
                      {scopeOptions.map((opt) => {
                        const active = filters.scope === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setFilters((prev) => ({ ...prev, scope: opt.id }))}
                            className={cn(
                              "cursor-pointer truncate rounded-lg border px-2 py-1.5 text-center text-[11px] font-medium transition-colors",
                              active
                                ? "border-primary/60 bg-primary/15 text-primary"
                                : "border-border/65 bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
                            )}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>

                    {/* Project chips */}
                    {filterProjectOptions.length > 0 ? (
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            onClick={() => setFilters((prev) => ({ ...prev, projectKey: null }))}
                            className={cn(
                              "cursor-pointer rounded-md border px-2 py-1 text-[11px] font-medium transition-colors",
                              filters.projectKey === null
                                ? "border-primary/60 bg-primary/15 text-primary"
                                : "border-border/65 bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
                            )}
                          >
                            {copy.filterAllProjects}
                          </button>
                          {filterProjectOptions.map((opt) => {
                            const active = filters.projectKey === opt.key;
                            return (
                              <button
                                key={opt.key}
                                type="button"
                                onClick={() =>
                                  setFilters((prev) => ({
                                    ...prev,
                                    projectKey: active ? null : opt.key,
                                  }))
                                }
                                className={cn(
                                  "inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors",
                                  active
                                    ? "border-primary/60 bg-primary/15 text-primary"
                                    : "border-border/65 bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
                                )}
                              >
                                <ProjectFavicon project={opt.project} className="size-3 shrink-0" />
                                <span className="truncate">{opt.title}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}

                    <div className="space-y-2 border-t border-border/60 pt-2.5">
                      <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-foreground">
                        <span>{copy.filterActiveOnly}</span>
                        <Switch
                          size="sm"
                          checked={filters.activeOnly}
                          onCheckedChange={(checked) =>
                            setFilters((prev) => ({ ...prev, activeOnly: Boolean(checked) }))
                          }
                        />
                      </label>
                      <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-foreground">
                        <span>{copy.filterHideChief}</span>
                        <Switch
                          size="sm"
                          checked={filters.hideChief}
                          onCheckedChange={(checked) =>
                            setFilters((prev) => ({ ...prev, hideChief: Boolean(checked) }))
                          }
                        />
                      </label>
                      <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-foreground">
                        <span>{copy.filterPinnedOnly}</span>
                        <Switch
                          size="sm"
                          checked={filters.pinnedOnly}
                          onCheckedChange={(checked) =>
                            setFilters((prev) => ({ ...prev, pinnedOnly: Boolean(checked) }))
                          }
                        />
                      </label>
                    </div>
                  </div>
                </PopoverPopup>
              </Popover>

              <Popover open={settingsMenuOpen} onOpenChange={setSettingsMenuOpen}>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <PopoverTrigger
                        render={
                          <Button
                            type="button"
                            variant="ghost-muted"
                            size="icon-sm"
                            data-testid="workspace-board-settings-trigger"
                            aria-label={copy.settingsTooltip}
                          />
                        }
                      >
                        <Settings2Icon className="size-3.5" />
                      </PopoverTrigger>
                    }
                  />
                  <TooltipPopup side="bottom" sideOffset={6}>
                    {copy.settingsTooltip}
                  </TooltipPopup>
                </Tooltip>
                <PopoverPopup align="end" sideOffset={6} className="w-64 p-3">
                  <div className="space-y-3">
                    <div className="text-xs font-semibold text-foreground">
                      {copy.settingsTitle}
                    </div>
                    <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-foreground">
                      <span>{copy.settingCompactCards}</span>
                      <Switch
                        size="sm"
                        checked={boardState.compactMode}
                        onCheckedChange={(checked) =>
                          updateBoardState((current) => ({
                            ...current,
                            compactMode: Boolean(checked),
                          }))
                        }
                      />
                    </label>
                    <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-foreground">
                      <span>{copy.settingShowBranch}</span>
                      <Switch
                        size="sm"
                        checked={boardState.showBranchBadge}
                        onCheckedChange={(checked) =>
                          updateBoardState((current) => ({
                            ...current,
                            showBranchBadge: Boolean(checked),
                          }))
                        }
                      />
                    </label>
                    {Object.keys(boardState.laneOverrides).length > 0 ? (
                      <div className="border-t border-border/60 pt-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => {
                            updateBoardState(resetWorkspaceLaneOverrides);
                            setSettingsMenuOpen(false);
                          }}
                        >
                          <RotateCcwIcon className="size-3" />
                          <span>{copy.settingResetOverrides}</span>
                        </Button>
                      </div>
                    ) : null}
                  </div>
                </PopoverPopup>
              </Popover>

              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost-muted"
                      size="icon-sm"
                      data-testid="workspace-board-close-button"
                      aria-label={copy.closeLabel}
                      onClick={() => void navigateToMainApp()}
                    />
                  }
                >
                  <XIcon className="size-4" />
                </TooltipTrigger>
                <TooltipPopup side="bottom" sideOffset={6}>
                  {copy.closeTooltip}
                </TooltipPopup>
              </Tooltip>
            </div>
          </header>

          {/* Main Mission Control Body */}
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3 scrollbar-gutter-both">
            {/* Top Pinned Watch Drop Zone */}
            {projection.totalCount > 0 ? (
              <div
                data-testid="workspace-board-pinned-zone"
                onDragOver={handlePinZoneDragOver}
                onDragLeave={() => setIsDragOverPinTarget(false)}
                onDrop={handlePinZoneDrop}
                className={cn(
                  "flex flex-none flex-wrap items-center gap-2 rounded-xl border px-3 py-2 transition-colors",
                  isDragOverPinTarget
                    ? "border-primary/70 bg-primary/12"
                    : "border-border/70 bg-card",
                )}
              >
                <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <PinIcon className="size-3 text-primary" aria-hidden="true" />
                  <span>{copy.pinnedTitle}</span>
                </span>
                {projection.pinnedCards.length === 0 ? (
                  <span className="text-xs text-muted-foreground/80">
                    {isDragOverPinTarget ? copy.pinnedDropActiveHint : copy.pinnedDropHint}
                  </span>
                ) : (
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                    {projection.pinnedCards.map((card) => (
                      <div
                        key={card.key}
                        className="inline-flex max-w-64 items-center gap-1.5 rounded-lg border border-border/70 bg-muted/40 px-2 py-1 text-xs"
                      >
                        <button
                          type="button"
                          onClick={() => handleOpenCard(card)}
                          className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 text-left font-medium text-foreground hover:text-primary"
                        >
                          <span
                            className={cn(
                              "size-1.5 shrink-0 rounded-full",
                              card.lane === "running"
                                ? "animate-pulse bg-primary"
                                : card.lane === "needs-attention"
                                  ? "bg-amber-500"
                                  : "bg-emerald-500",
                            )}
                          />
                          <span className="truncate">{card.title}</span>
                        </button>
                        <button
                          type="button"
                          aria-label={copy.unpinAction}
                          onClick={() => handleSetCardPinned(card, false)}
                          className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-foreground"
                        >
                          <XIcon className="size-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : null}

            {/* Clean Empty State when 0 active sessions exist */}
            {projection.totalCount === 0 ? (
              <div
                data-testid="mission-control-empty-state"
                className="flex flex-1 flex-col items-center justify-center rounded-2xl border border-dashed border-border/75 bg-card px-6 py-12 text-center"
              >
                <span className="inline-flex size-12 items-center justify-center rounded-2xl bg-primary/12 text-primary">
                  <RadarIcon className="size-6" aria-hidden="true" />
                </span>
                <h2 className="mt-4 text-base font-semibold text-foreground">
                  {copy.boardEmptyTitle}
                </h2>
                <p className="mt-1.5 max-w-lg text-xs leading-relaxed text-muted-foreground">
                  {copy.boardEmptyDescription}
                </p>
                <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    onClick={() => void navigateToMainApp()}
                  >
                    <span>{copy.backToWorkspaceAction}</span>
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => requestOpenCreateWorkspace({})}
                  >
                    <PlusIcon className="size-3.5" />
                    <span>{copy.createWorkspaceAction}</span>
                  </Button>
                </div>
              </div>
            ) : (
              /* 3-Column Real-Time Mission Control Grid */
              <div
                data-testid="mission-control-lanes"
                className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-3"
              >
                {WORKSPACE_BOARD_LANES.map((lane) => {
                  const display = resolveWorkspaceBoardLaneDisplay(lane, copy.isZh);
                  const cards = projection.lanes[lane.id];
                  const isDragOver = dragOverLane === lane.id;
                  const laneEmptyCopy =
                    lane.id === "running"
                      ? copy.laneEmptyRunning
                      : lane.id === "needs-attention"
                        ? copy.laneEmptyNeedsAttention
                        : copy.laneEmptyReady;

                  return (
                    <section
                      key={lane.id}
                      data-testid={`workspace-board-lane-${lane.id}`}
                      aria-label={display.accessibleLabel}
                      onDragOver={(event) => handleLaneDragOver(event, lane.id)}
                      onDragLeave={() => {
                        if (dragOverLane === lane.id) setDragOverLane(null);
                      }}
                      onDrop={(event) => handleLaneDrop(event, lane.id)}
                      className={cn(
                        "group/lane flex min-h-0 flex-col rounded-xl border border-t-2 transition-colors",
                        lane.borderTopClass,
                        lane.laneTintClass,
                        isDragOver
                          ? "border-primary/70 bg-primary/[0.06]"
                          : "border-border/70 bg-card",
                      )}
                    >
                      {/* Lane Header */}
                      <div className="flex flex-none items-center justify-between gap-2 px-3 py-2.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <LaneStatusIcon
                            laneId={lane.id}
                            className={cn(
                              "size-3.5 shrink-0",
                              lane.iconToneClass,
                              lane.id === "running" && cards.length > 0 && "animate-pulse",
                            )}
                          />
                          <h2 className="truncate text-[13px] font-semibold text-foreground">
                            {display.primary}
                          </h2>
                          {display.secondary ? (
                            <span className="truncate text-[11px] font-normal text-muted-foreground/55">
                              {display.secondary}
                            </span>
                          ) : null}
                          <span className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-muted px-1.5 text-[10.5px] font-medium text-muted-foreground tabular-nums">
                            {cards.length}
                          </span>
                        </div>
                      </div>

                      {/* Lane Cards List */}
                      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3 scrollbar-gutter-both">
                        {cards.length > 0 ? (
                          <div className="space-y-2">
                            {cards.map((card) => {
                              const project = projectByKey.get(card.projectKey);
                              const providerInstance = card.providerInstanceId
                                ? providerInstanceById.get(card.providerInstanceId)
                                : undefined;
                              const formattedModel = formatWorkspaceBoardModelLabel(card.modelName);
                              const attentionLabel = formatAttentionLabel(
                                card.attentionReason,
                                copy,
                              );
                              const isBusy = busyActionKey === card.key;
                              const isPopoverOpen = openCardControlKey === card.key;

                              return (
                                <div
                                  key={card.key}
                                  draggable
                                  data-testid={`mission-control-card-${card.threadId}`}
                                  onDragStart={(event) => handleCardDragStart(event, card.key)}
                                  onDragEnd={handleCardDragEnd}
                                  className={cn(
                                    "group/card relative flex flex-col gap-2 rounded-xl border border-border/70 bg-popover px-3 py-2.5 transition-[border-color,box-shadow,transform] duration-150 hover:border-primary/45 hover:shadow-xs",
                                    draggingCardKey === card.key && "opacity-55",
                                  )}
                                >
                                  {/* Row 1: Project/Kind Header + Quick Actions */}
                                  <div className="flex items-start justify-between gap-2">
                                    <button
                                      type="button"
                                      onClick={() => handleOpenCard(card)}
                                      className="min-w-0 flex-1 cursor-pointer text-left"
                                    >
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        {card.kind === "arena" ? (
                                          <span className="inline-flex items-center gap-1 rounded bg-primary/14 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                                            <SwordsIcon className="size-2.5" aria-hidden="true" />
                                            <span>{copy.arenaBadge}</span>
                                          </span>
                                        ) : card.isChiefThread ? (
                                          <span className="inline-flex items-center gap-1 rounded bg-info/15 px-1.5 py-0.5 text-[10px] font-semibold text-info">
                                            <BotIcon className="size-2.5" aria-hidden="true" />
                                            <span>{copy.chiefBadge}</span>
                                          </span>
                                        ) : project ? (
                                          <span className="inline-flex max-w-36 items-center gap-1 text-[11px] font-medium text-muted-foreground">
                                            <ProjectFavicon
                                              project={project}
                                              className="size-3 shrink-0"
                                            />
                                            <span className="truncate">{card.projectTitle}</span>
                                          </span>
                                        ) : null}

                                        {card.isWorktree && card.kind !== "arena" ? (
                                          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                                            {copy.worktreeBadge}
                                          </span>
                                        ) : null}

                                        {attentionLabel ? (
                                          <span className="inline-flex items-center gap-1 rounded bg-amber-500/16 px-1.5 py-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-400">
                                            {card.attentionReason === "pr" ? (
                                              <GitPullRequestIcon
                                                className="size-2.5"
                                                aria-hidden="true"
                                              />
                                            ) : null}
                                            <span>{attentionLabel}</span>
                                          </span>
                                        ) : null}

                                        {card.latestRunStatus === "failed" &&
                                        card.lane === "ready" ? (
                                          <span className="rounded bg-destructive/14 px-1.5 py-0.5 text-[10px] font-semibold text-destructive">
                                            {copy.statusFailed}
                                          </span>
                                        ) : null}
                                      </div>

                                      <div className="mt-1 line-clamp-2 text-[12.5px] leading-snug font-semibold text-foreground group-hover/card:text-primary">
                                        {card.title}
                                      </div>
                                    </button>

                                    <div className="flex shrink-0 items-center gap-0.5">
                                      {card.isPinned ? (
                                        <PinIcon
                                          className="size-3 text-primary"
                                          aria-hidden="true"
                                        />
                                      ) : null}
                                      <Popover
                                        open={isPopoverOpen}
                                        onOpenChange={(open) =>
                                          setOpenCardControlKey(open ? card.key : null)
                                        }
                                      >
                                        <PopoverTrigger
                                          render={
                                            <button
                                              type="button"
                                              aria-label={copy.manageCardTooltip}
                                              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-75 hover:bg-accent hover:text-foreground hover:opacity-100"
                                            />
                                          }
                                        >
                                          <MoreHorizontalIcon className="size-3.5" />
                                        </PopoverTrigger>
                                        <PopoverPopup
                                          align="end"
                                          sideOffset={4}
                                          className="w-56 p-2.5"
                                        >
                                          <div className="space-y-2.5">
                                            <div className="flex items-center justify-between gap-2">
                                              <span className="text-[11px] font-semibold text-foreground">
                                                {copy.manageCardTitle}
                                              </span>
                                              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                                {card.isManualLane
                                                  ? copy.manualStatusBadge
                                                  : copy.autoStatusBadge}
                                              </span>
                                            </div>

                                            <div className="space-y-1">
                                              <div className="text-[10.5px] font-medium text-muted-foreground">
                                                {copy.statusSectionLabel}
                                              </div>
                                              <div className="grid grid-cols-1 gap-1">
                                                {WORKSPACE_BOARD_LANES.map((targetLane) => {
                                                  const active = card.lane === targetLane.id;
                                                  const targetDisplay =
                                                    resolveWorkspaceBoardLaneDisplay(
                                                      targetLane,
                                                      copy.isZh,
                                                    );
                                                  return (
                                                    <button
                                                      key={targetLane.id}
                                                      type="button"
                                                      onClick={() => {
                                                        handleSetCardLane(card, targetLane.id);
                                                        setOpenCardControlKey(null);
                                                      }}
                                                      className={cn(
                                                        "flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-left text-[11px] font-medium transition-colors",
                                                        active
                                                          ? "border-primary/60 bg-primary/14 text-primary"
                                                          : "border-border/60 bg-card text-foreground/85 hover:bg-accent",
                                                      )}
                                                    >
                                                      <LaneStatusIcon
                                                        laneId={targetLane.id}
                                                        className={cn(
                                                          "size-3 shrink-0",
                                                          active
                                                            ? "text-primary"
                                                            : targetLane.iconToneClass,
                                                        )}
                                                      />
                                                      <span className="min-w-0 flex-1 truncate">
                                                        {targetDisplay.primary}
                                                      </span>
                                                      {active ? (
                                                        <CheckIcon className="size-3 shrink-0 text-primary" />
                                                      ) : null}
                                                    </button>
                                                  );
                                                })}
                                              </div>
                                            </div>

                                            {card.isManualLane ? (
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  updateBoardState((current) =>
                                                    clearWorkspaceCardLaneOverride(
                                                      current,
                                                      card.key,
                                                    ),
                                                  );
                                                  setOpenCardControlKey(null);
                                                }}
                                                className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                                              >
                                                <RotateCcwIcon className="size-3" />
                                                <span>{copy.restoreAutoSyncAction}</span>
                                              </button>
                                            ) : null}

                                            <div className="border-t border-border/55 pt-1.5">
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  handleSetCardPinned(card, !card.isPinned);
                                                  setOpenCardControlKey(null);
                                                }}
                                                className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-[11px] text-foreground hover:bg-accent"
                                              >
                                                {card.isPinned ? (
                                                  <PinOffIcon className="size-3.5" />
                                                ) : (
                                                  <PinIcon className="size-3.5" />
                                                )}
                                                <span>
                                                  {card.isPinned
                                                    ? copy.unpinAction
                                                    : copy.pinAction}
                                                </span>
                                              </button>
                                            </div>
                                          </div>
                                        </PopoverPopup>
                                      </Popover>
                                    </div>
                                  </div>

                                  {/* Row 2: Split Arena VS matchup OR latest thread excerpt */}
                                  {!boardState.compactMode ? (
                                    card.kind === "arena" && card.arenaLeft && card.arenaRight ? (
                                      <div className="grid grid-cols-2 gap-1.5 text-[10.5px]">
                                        {[card.arenaLeft, card.arenaRight].map((side, idx) => (
                                          <div
                                            key={`${side.threadId}-${idx}`}
                                            className="flex min-w-0 items-center gap-1.5 rounded-lg border border-border/60 bg-muted/35 px-2 py-1"
                                          >
                                            <span
                                              className={cn(
                                                "size-1.5 shrink-0 rounded-full",
                                                side.needsAttention
                                                  ? "bg-amber-500"
                                                  : side.isRunning
                                                    ? "animate-pulse bg-primary"
                                                    : "bg-emerald-500",
                                              )}
                                            />
                                            <span className="truncate font-medium text-foreground">
                                              {side.displayName}
                                            </span>
                                          </div>
                                        ))}
                                      </div>
                                    ) : card.latestExcerpt ? (
                                      <p className="line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
                                        {card.latestExcerpt}
                                      </p>
                                    ) : null
                                  ) : null}

                                  {/* Row 3: Model icon + Branch + Subagent badge + Direct 1-click actions */}
                                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/45 pt-1.5 text-[10.5px] text-muted-foreground">
                                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                      {card.kind !== "arena" && formattedModel ? (
                                        <span className="inline-flex max-w-36 items-center gap-1 truncate">
                                          {providerInstance ? (
                                            <ProviderInstanceIcon
                                              driverKind={providerInstance.driverKind}
                                              displayName={providerInstance.displayName}
                                              instanceId={providerInstance.instanceId}
                                              accentColor={providerInstance.accentColor}
                                              acpRegistryAgentId={
                                                providerInstance.acpRegistryAgentId
                                              }
                                              acpRegistryIconUrl={
                                                providerInstance.acpRegistryIconUrl
                                              }
                                              acpCommandPath={providerInstance.acpCommandPath}
                                              model={card.modelName}
                                              size="compact"
                                              className="shrink-0"
                                            />
                                          ) : null}
                                          <span className="truncate">{formattedModel}</span>
                                        </span>
                                      ) : null}

                                      {boardState.showBranchBadge &&
                                      card.branch &&
                                      card.kind !== "arena" ? (
                                        <span className="inline-flex max-w-32 items-center gap-0.5 truncate rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[10px]">
                                          <GitBranchIcon
                                            className="size-2.5 shrink-0 opacity-75"
                                            aria-hidden="true"
                                          />
                                          <span className="truncate">{card.branch}</span>
                                        </span>
                                      ) : null}

                                      {(card.subagentCount ?? 0) > 0 ? (
                                        <span className="inline-flex items-center gap-0.5 rounded bg-muted/60 px-1.5 py-0.5 text-[10px] tabular-nums">
                                          <UsersIcon
                                            className="size-2.5 shrink-0"
                                            aria-hidden="true"
                                          />
                                          <span>
                                            {copy.subagentCountLabel(card.subagentCount ?? 0)}
                                          </span>
                                        </span>
                                      ) : null}
                                    </div>

                                    <div className="flex shrink-0 items-center gap-1.5">
                                      {card.isRunning ? (
                                        <button
                                          type="button"
                                          disabled={isBusy}
                                          data-testid={`mission-control-interrupt-${card.threadId}`}
                                          onClick={(event) => {
                                            event.stopPropagation();
                                            void handleInterruptCard(card);
                                          }}
                                          className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive hover:bg-destructive/18 disabled:opacity-50"
                                        >
                                          <SquareIcon className="size-2.5 fill-current" />
                                          <span>
                                            {isBusy ? copy.interruptingLabel : copy.interruptAction}
                                          </span>
                                        </button>
                                      ) : card.lane === "ready" &&
                                        !card.isChiefThread &&
                                        card.kind !== "arena" ? (
                                        <button
                                          type="button"
                                          disabled={isBusy}
                                          data-testid={`mission-control-archive-${card.threadId}`}
                                          onClick={(event) => {
                                            event.stopPropagation();
                                            void handleArchiveCard(card);
                                          }}
                                          className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border/70 bg-muted/45 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground hover:border-primary/40 hover:text-foreground disabled:opacity-50"
                                        >
                                          <ArchiveIcon className="size-2.5" />
                                          <span>
                                            {isBusy ? copy.archivingLabel : copy.archiveAction}
                                          </span>
                                        </button>
                                      ) : null}

                                      <span className="tabular-nums">
                                        {formatRelativeTaskTime(card.updatedAt, copy.isZh)}
                                      </span>
                                    </div>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        ) : (
                          <div className="flex h-28 flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border/65 px-3 text-center text-[11px] text-muted-foreground">
                            <LaneStatusIcon
                              laneId={lane.id}
                              className={cn("size-4 opacity-55", lane.iconToneClass)}
                            />
                            <span>
                              {projection.isFiltering ? copy.laneNoMatches : laneEmptyCopy}
                            </span>
                          </div>
                        )}
                      </div>
                    </section>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </PrismuxStageFrame>
    </SidebarInset>
  );
});
