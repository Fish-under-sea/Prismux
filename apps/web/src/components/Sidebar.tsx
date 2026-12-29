import { T, useMessages, useGT } from "gt-react";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { DndContext } from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import type { EnvironmentThreadShell } from "@prismux/client-runtime/state/models";
import { scopeThreadRef, scopedThreadKey } from "@prismux/client-runtime/environment";
import {
  ArchiveIcon,
  ChevronDownIcon,
  Loader2Icon,
  MessageSquareIcon,
  PlusIcon,
} from "lucide-react";
import { useRef, type ReactNode } from "react";
import { isElectron } from "../env";
import { contextMenuSourceOf } from "../contextMenuSource";
import { SidebarFolderDrop } from "./sidebar/SidebarFolderDrop";
import { prefetchThreadSnapshot } from "../state/threads";
import { useClientSettings } from "../hooks/useSettings";
import { useEnvironmentMachines } from "../state/environments";
import { cn } from "~/lib/utils";
import {
  hasUnseenCompletion,
  sidebarFolderExpansionKeys,
  resolveSidebarRowStatus,
  resolveSidebarDropVerb,
  resolveThreadLastVisitedAt,
  type SidebarSection,
} from "./Sidebar.logic";
import { ProjectFavicon } from "./ProjectFavicon";
import type { SidebarRouteReveal } from "./sidebar/routeReveal";
import { SidebarContent, SidebarGroup } from "./ui/sidebar";
import { PrismuxSidebarQuickNav } from "./sidebar/PrismuxSidebarQuickNav";
import {
  getMainAppReturnHref,
  shouldDismissSidebarPanelOnEmptyClick,
  SIDEBAR_PANEL_DISMISS_EXCLUSION_SELECTOR,
} from "./sidebar/mainAppLocation";
import { OrcaActivityView } from "./sidebar/orcaProjects/OrcaActivityView";
import {
  OrcaBrowseFolderFallbackDialog,
  OrcaCloneProjectDialog,
  OrcaCreateProjectDialog,
} from "./sidebar/orcaProjects/OrcaAddProjectMenu";
import { OrcaCreateWorkspaceDialog } from "./sidebar/orcaProjects/OrcaCreateWorkspaceDialog";
import {
  OrcaDeleteWorkspaceDialog,
  OrcaRenameWorkspaceDialog,
} from "./sidebar/orcaProjects/OrcaWorkspaceActionDialogs";
import { OrcaProjectsHeader } from "./sidebar/orcaProjects/OrcaProjectsHeader";
import { SidebarEmptyProjectWorkspaceCard } from "./sidebar/SidebarEmptyProjectWorkspaceCard";
import {
  SidebarChromeFooter,
  SidebarChromeHeader,
  SidebarMacosDeferredRailToggle,
  SidebarRailMonogramButton,
} from "./sidebar/SidebarChrome";
import {
  resolveSidebarRailThreadTooltip,
  SIDEBAR_COLLAPSE_TEXT_FADE_MS,
  SIDEBAR_EXPANDED_TOOLTIP_DELAY_MS,
  SIDEBAR_RAIL_TOOLTIP_CLOSE_DELAY_MS,
  SIDEBAR_RAIL_TOOLTIP_DELAY_MS,
  SIDEBAR_RAIL_TOOLTIP_TIMEOUT_MS,
} from "./sidebar/sidebarIconRailMotion";
import { resolveAgentRuntimeLamp } from "./sidebar/sidebarMicroIndicators";
import { TooltipProvider } from "./ui/tooltip";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { resolveDelegatedTreeExpanded } from "./sidebar/delegatedThreadTree.logic";
import { SidebarDraftBlock } from "./sidebar/SidebarDraftBlock";
import {
  SidebarProjectFolderHeader,
  sidebarFolderRowId,
} from "./sidebar/SidebarProjectFolderHeader";
import { SidebarChiefWorkspaceCapsule } from "./sidebar/SidebarChiefWorkspaceCapsule";
import { SidebarHostGroupCapsule } from "./sidebar/SidebarHostGroupCapsule";
import { SidebarWorkspaceCard } from "./sidebar/SidebarWorkspaceCard";
import {
  canReorderSidebarProject,
  canReorderSidebarWorkspace,
  isChiefWorkspaceGroup,
  isChiefWorkspacePath,
} from "./sidebar/sidebarWorkspaceGrouping";
import { useRightPanelStore } from "../rightPanelStore";
import {
  SidebarDragBoundary,
  SidebarSectionHeader,
  SidebarSectionPlaceholder,
} from "./sidebar/SidebarListMarkers";
import { useSidebarSources, EMPTY_PROVIDER_ENTRIES } from "./sidebar/useSidebarSources";
import {
  useSidebarThreadRows,
  threadShellKey,
  SETTLED_TAIL_PAGE_COUNT,
} from "./sidebar/useSidebarThreadRows";
import { useSidebarThreadCommands } from "./sidebar/useSidebarThreadCommands";
import { useSidebarThreadDrag, SIDEBAR_AUTO_SCROLL } from "./sidebar/useSidebarThreadDrag";
import { useSidebarProjectOrder } from "./sidebar/useSidebarProjectOrder";
import {
  useSidebarWorkspaces,
  FALLBACK_WORKSPACE_AGENT_OPTIONS,
} from "./sidebar/useSidebarWorkspaces";
import { useSidebarProjectMenu } from "./sidebar/useSidebarProjectMenu";
import { useSidebarThreadMenu } from "./sidebar/useSidebarThreadMenu";
import { useSidebarActivity } from "./sidebar/useSidebarActivity";

export default function Sidebar({ routeReveal }: { routeReveal: SidebarRouteReveal }) {
  const gt = useGT();
  const sources = useSidebarSources();
  const rows = useSidebarThreadRows(routeReveal, sources);
  const commands = useSidebarThreadCommands(sources, rows);
  const drag = useSidebarThreadDrag(sources, rows, commands);
  const order = useSidebarProjectOrder(sources, rows);
  const workspaces = useSidebarWorkspaces(sources, rows, order);
  const projectMenu = useSidebarProjectMenu(sources, commands, order, workspaces);
  const menus = useSidebarThreadMenu(sources, rows, commands, projectMenu);
  const activity = useSidebarActivity(sources, rows, commands, drag, order, workspaces);

  const {
    router,
    isMobile,
    setOpenMobile,
    railCompact,
    sidebarContentRef,
    orcaPrefs,
    isTextHidden,
    projectGroups,
    setOpen,
    setProjectExpanded,
    projectByKey,
    projectDisplayNameByKey,
    localLastVisitedAtById,
    projects,
    useOrcaCompactTree,
    serverConfigs,
    environmentLabelById,
    providerEntriesByEnvironment,
    orcaCopy,
  } = sources;
  const {
    routeThreadRef,
    pinnedThreads,
    activeThreads,
    workingThreads,
    routeRowThreadKey,
    visibleDraftSessionCount,
    settledCount,
    scopedProjectGroups,
    setProjectScopeKeys,
    delegatedChildrenByParent,
    delegatedChildRunningByParent,
    delegatedAutoExpandByParent,
    reconciledDelegatedExpansion,
    routeThreadKey,
    draggableThreadKeys,
    optimisticDrop,
    revealActiveRow,
    handleToggleDelegatedTree,
    jumpLabelByKey,
    draftIds,
    routeDraftComposer,
    draftTerminalLabels,
    routeDraftIdForRows,
    projectFolders,
    threadByKey,
    toggleProjectFolder,
    workingShelfExpanded,
    toggleWorkingShelf,
    settledShelfExpanded,
    toggleSettledShelf,
    renderedSettledThreads,
    hiddenSettledCount,
    olderSettledShelf,
    showMoreSettled,
  } = rows;
  const {
    navigateToThread,
    renamingThreadKey,
    readOpensPullRequestsInRightPanel,
    showJumpHints,
    handleThreadClick,
    startThreadRename,
    setRenamingTitle,
    commitThreadRename,
    cancelThreadRename,
    renamingTitle,
    attemptSettle,
    attemptUnsettle,
    attemptUnpin,
    handleThreadFileDrop,
    draftJumpLabelById,
    navigateToDraft,
  } = commands;
  const {
    attachTreeRef,
    hasProjectFolders,
    dndSensors,
    isContextDrag,
    dndCollisionDetection,
    dndModifiers,
    handleThreadDragStart,
    handleThreadDragOver,
    handleThreadDragEnd,
    sortableIds,
    sidebarSortingStrategy,
    sidebarListItems,
    actionSweep,
    dragState,
    dragTargetSection,
    startActionSweep,
  } = drag;
  const {
    orcaEnvironments,
    orcaHostGroups,
    sidebarOrderDrag,
    sidebarOrderDropTarget,
    handleHostDragStart,
    handleHostDragOver,
    handleHostDragLeave,
    handleHostDrop,
    clearSidebarOrderDrag,
    handleHostGroupContextMenu,
    workspacesByProjectKey,
    handleProjectDragStart,
    handleProjectDragOver,
    handleProjectDragLeave,
    handleProjectDrop,
    handleWorkspaceDragStart,
    handleWorkspaceDragOver,
    handleWorkspaceDragLeave,
    handleWorkspaceDrop,
  } = order;
  const {
    effectiveAddProjectEnvId,
    setSelectedAddProjectEnvId,
    handleBrowseFolder,
    handleOpenCloneDialog,
    handleOpenCreateProjectDialog,
    handleOpenCreateWorkspaceForGroup,
    createWorkspaceOpen,
    handleCreateWorkspaceDialogOpenChange,
    createWorkspaceProjectOptions,
    defaultCreateWorkspaceProjectKey,
    agentOptionsByEnvironment,
    defaultAgentByEnvironment,
    resolveWorkspaceAgentCatalog,
    handleOpenProviderSettings,
    handleSubmitCreateWorkspace,
    renamingWorkspace,
    setRenamingWorkspace,
    handleRenameWorkspaceSubmit,
    deletingWorkspace,
    setDeletingWorkspace,
    handleDeleteWorkspaceConfirm,
    cloneDialogEnvId,
    setCloneDialogEnvId,
    cloneDialogEnv,
    handlePickParentFolder,
    handleSubmitCloneProject,
    createProjectDialogEnvId,
    setCreateProjectDialogEnvId,
    createProjectDialogEnv,
    handleSubmitCreateProject,
    browseFolderDialogEnvId,
    setBrowseFolderDialogEnvId,
    browseFolderDialogEnv,
    addLocalFolderPathAsProject,
  } = workspaces;
  const {
    canPinProject,
    handlePinProjectGroup,
    handleUnpinProjectGroup,
    startThreadInProjectFolder,
    handleResetPrimaryWorkspaceBranch,
    resettingBranchWorkspaceKey,
    handleProjectFolderContextMenu,
    handleWorkspaceCardContextMenu,
    startThreadInWorkspace,
  } = projectMenu;
  const {
    handleThreadContextMenu,
    attemptArchive,
    attemptDelete,
    handleDraftContextMenu,
    archivableSettledThreads,
    archivingSettledBatch,
    handleArchiveAllSettled,
  } = menus;
  const {
    projectsSectionOpen,
    handleToggleProjectsOpen,
    canToggleAllProjects,
    allProjectsCollapsed,
    handleToggleCollapseAllProjects,
    activityViewActive,
    handleToggleActivityView,
    orcaActivityBadge,
    handleUpdateOrcaPrefs,
    handleMarkAllActivityRead,
    handleClearCompletedActivities,
    orcaActivityItems,
    activitySearchQuery,
    setActivitySearchQuery,
    activitySearchInputRef,
    handleMarkItemRead,
    handleResetOrcaActivityFilters,
    collapsedHostKeys,
    toggleHostGroupCollapsed,
  } = activity;

  const messages = useMessages();
  const reduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const railPadding = railCompact ? "calc(var(--spacing) * 1.5)" : undefined;
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const folderRowsMultiline = useClientSettings((settings) => settings.boringSidebarMultilineRows);
  const environmentMachineById = useEnvironmentMachines();

  const sidebarEmptyPointerDownRef = useRef<{ x: number; y: number } | null>(null);

  const handleSidebarContentPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      sidebarEmptyPointerDownRef.current = null;
      return;
    }
    sidebarEmptyPointerDownRef.current = { x: event.clientX, y: event.clientY };
  };

  const handleSidebarContentClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const origin = sidebarEmptyPointerDownRef.current;
    sidebarEmptyPointerDownRef.current = null;
    const pointerDistancePx = origin
      ? Math.hypot(event.clientX - origin.x, event.clientY - origin.y)
      : 0;
    const targetEl = event.target instanceof Element ? event.target : null;
    const hitExcludedElement =
      targetEl === null || targetEl.closest(SIDEBAR_PANEL_DISMISS_EXCLUSION_SELECTOR) !== null;
    const hasTextSelection =
      typeof window !== "undefined" && (window.getSelection()?.toString().trim().length ?? 0) > 0;

    if (
      !shouldDismissSidebarPanelOnEmptyClick({
        pathname: router.state.location.pathname,
        button: event.button,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        defaultPrevented: event.defaultPrevented,
        hasTextSelection,
        pointerDistancePx,
        hitExcludedElement,
      })
    ) {
      return;
    }

    if (isMobile) {
      setOpenMobile(false);
    }
    void router.navigate({ href: getMainAppReturnHref("/") });
  };

  return (
    <TooltipProvider
      delay={railCompact ? SIDEBAR_RAIL_TOOLTIP_DELAY_MS : SIDEBAR_EXPANDED_TOOLTIP_DELAY_MS}
      closeDelay={SIDEBAR_RAIL_TOOLTIP_CLOSE_DELAY_MS}
      timeout={SIDEBAR_RAIL_TOOLTIP_TIMEOUT_MS}
    >
      <SidebarFolderDrop>
        <SidebarChromeHeader isElectron={isElectron} />
        <SidebarMacosDeferredRailToggle isElectron={isElectron} />
        <SidebarContent
          ref={sidebarContentRef}
          className="min-h-full"
          onPointerDown={handleSidebarContentPointerDown}
          onClick={handleSidebarContentClick}
          fixedHeader={
            <SidebarGroup className="z-1" style={{ paddingInline: railPadding }}>
              <PrismuxSidebarQuickNav
                routeThreadRef={routeThreadRef}
                showSearch={orcaPrefs.showSearch}
              />
              <OrcaProjectsHeader
                projectsOpen={projectsSectionOpen}
                onToggleProjectsOpen={handleToggleProjectsOpen}
                canToggleAllProjects={canToggleAllProjects}
                allProjectsCollapsed={allProjectsCollapsed}
                onToggleCollapseAllProjects={handleToggleCollapseAllProjects}
                activityViewActive={activityViewActive}
                onToggleActivityView={handleToggleActivityView}
                activityBadge={orcaActivityBadge}
                prefs={orcaPrefs}
                onUpdatePrefs={handleUpdateOrcaPrefs}
                onMarkAllRead={handleMarkAllActivityRead}
                onClearCompleted={handleClearCompletedActivities}
                environments={orcaEnvironments}
                selectedAddProjectEnvId={effectiveAddProjectEnvId}
                onSelectAddProjectEnvId={setSelectedAddProjectEnvId}
                onBrowseFolder={handleBrowseFolder}
                onOpenCloneDialog={handleOpenCloneDialog}
                onOpenCreateProjectDialog={handleOpenCreateProjectDialog}
              />
            </SidebarGroup>
          }
        >
          <SidebarGroup
            className={cn(
              "flex-1",
              railCompact && "items-center",
              !railCompact && isTextHidden && "pointer-events-none",
            )}
            style={{
              paddingInline: railPadding,
              transition:
                railCompact || reduceMotion
                  ? undefined
                  : `opacity ${SIDEBAR_COLLAPSE_TEXT_FADE_MS}ms var(--ease-out)`,
              opacity: !railCompact && isTextHidden ? 0 : undefined,
            }}
            role="presentation"
          >
            {railCompact ? (
              <ul
                ref={attachTreeRef}
                role="presentation"
                data-testid="prismux-sidebar-rail-threads"
                className="flex w-full flex-col items-center gap-1"
              >
                {(() => {
                  const railCandidates = [...pinnedThreads, ...activeThreads, ...workingThreads];
                  const activeAttentionKeys = new Set(
                    orcaActivityItems
                      .filter(
                        (item) =>
                          item.bucket === "attention" || item.bucket === "working" || item.isUnread,
                      )
                      .map((item) => item.key),
                  );
                  const railThreads = activityViewActive
                    ? railCandidates.filter((thread) =>
                        activeAttentionKeys.has(threadShellKey(thread)),
                      )
                    : railCandidates;
                  if (railThreads.length === 0 && !activityViewActive) {
                    const railProjects = projectGroups.filter(
                      (group) =>
                        !group.archived && !group.isScratch && !isChiefWorkspaceGroup(group),
                    );
                    return railProjects.map((group) => (
                      <li key={`rail-project:${group.projectKey}`} className="list-none">
                        <SidebarRailMonogramButton
                          icon={<ProjectFavicon project={group} className="size-4 shrink-0" />}
                          primaryLabel={group.displayName}
                          ariaLabel={group.displayName}
                          dataProjectKey={group.projectKey}
                          onClick={() => {
                            setOpen(true);
                            setProjectExpanded(sidebarFolderExpansionKeys(group), true);
                          }}
                        />
                      </li>
                    ));
                  }
                  return railThreads.map((thread) => {
                    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
                    const threadKey = scopedThreadKey(threadRef);
                    const isRouteActive = routeRowThreadKey === threadKey;
                    const project =
                      projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null;
                    const projectDisplayName =
                      projectDisplayNameByKey.get(`${thread.environmentId}:${thread.projectId}`) ??
                      project?.title ??
                      null;
                    const effectiveThread = {
                      ...thread,
                      lastVisitedAt: resolveThreadLastVisitedAt(
                        thread.lastVisitedAt,
                        localLastVisitedAtById[threadKey],
                      ),
                    };
                    const rowStatus = resolveSidebarRowStatus(effectiveThread);
                    const agentLamp = resolveAgentRuntimeLamp(rowStatus);
                    const isUnread = rowStatus === "ready" && hasUnseenCompletion(effectiveThread);
                    const statusText = messages(agentLamp.labelMessage);
                    const tooltipContent = resolveSidebarRailThreadTooltip({
                      threadTitle: thread.title,
                      projectDisplayName,
                      lampState: agentLamp.state,
                      statusText,
                      fallbackTitle: gt("New thread"),
                    });
                    const dotClassName =
                      agentLamp.state !== "idle"
                        ? agentLamp.dotClassName
                        : isUnread
                          ? "bg-primary"
                          : null;
                    return (
                      <li
                        key={threadKey}
                        className="list-none"
                        onMouseEnter={() =>
                          prefetchThreadSnapshot(threadRef.environmentId, threadRef.threadId)
                        }
                      >
                        <SidebarRailMonogramButton
                          icon={
                            project ? (
                              <ProjectFavicon project={project} className="size-4 shrink-0" />
                            ) : (
                              <MessageSquareIcon aria-hidden className="size-3.5 shrink-0" />
                            )
                          }
                          primaryLabel={tooltipContent.primary}
                          secondaryLabel={tooltipContent.secondary}
                          ariaLabel={tooltipContent.ariaLabel}
                          active={isRouteActive}
                          dotClassName={dotClassName}
                          dataRow={threadKey}
                          onClick={() => navigateToThread(threadRef)}
                        />
                      </li>
                    );
                  });
                })()}
              </ul>
            ) : activityViewActive ? (
              projectsSectionOpen ? (
                <OrcaActivityView
                  items={orcaActivityItems}
                  prefs={orcaPrefs}
                  query={activitySearchQuery}
                  onQueryChange={setActivitySearchQuery}
                  searchInputRef={activitySearchInputRef}
                  activeThreadKey={routeRowThreadKey}
                  onSelectThread={(threadRef) => {
                    void navigateToThread(threadRef);
                  }}
                  onMarkItemRead={handleMarkItemRead}
                  onResetFilters={handleResetOrcaActivityFilters}
                />
              ) : null
            ) : (
              <>
                {projectsSectionOpen &&
                !hasProjectFolders &&
                visibleDraftSessionCount === 0 &&
                pinnedThreads.length + activeThreads.length + workingThreads.length === 0 &&
                (settledCount === 0 || scopedProjectGroups.length > 0) ? (
                  <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground/60">
                    {projects.length === 0 ? (
                      <>
                        <span>
                          <T>No projects yet</T>
                        </span>
                        <button
                          type="button"
                          onClick={() => handleBrowseFolder(effectiveAddProjectEnvId)}
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                        >
                          <PlusIcon className="-mx-0.5 size-3" />
                          <T>Add project</T>
                        </button>
                      </>
                    ) : scopedProjectGroups.length > 0 ? (
                      <>
                        <span>
                          {settledCount > 0
                            ? scopedProjectGroups.length > 1
                              ? gt("No active threads in these projects")
                              : gt("No active threads in {project}", {
                                  project: scopedProjectGroups[0]!.displayName,
                                })
                            : scopedProjectGroups.length > 1
                              ? gt("No threads in these projects yet")
                              : gt("No threads in {project} yet", {
                                  project: scopedProjectGroups[0]!.displayName,
                                })}
                        </span>
                        <button
                          type="button"
                          onClick={() => setProjectScopeKeys([])}
                          className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                        >
                          <T>Show all projects</T>
                        </button>
                      </>
                    ) : (
                      <T>No threads yet</T>
                    )}
                  </div>
                ) : null}
                {projectsSectionOpen ? (
                  <TooltipProvider
                    key="sidebar-thread-tooltips-150"
                    delay={150}
                    closeDelay={0}
                    timeout={400}
                  >
                    <DndContext
                      sensors={dndSensors}
                      autoScroll={isContextDrag ? false : SIDEBAR_AUTO_SCROLL}
                      collisionDetection={dndCollisionDetection}
                      modifiers={dndModifiers}
                      onDragStart={handleThreadDragStart}
                      onDragOver={handleThreadDragOver}
                      onDragEnd={handleThreadDragEnd}
                    >
                      <SortableContext items={sortableIds} strategy={sidebarSortingStrategy}>
                        <ul
                          ref={attachTreeRef}
                          data-orca-compact={orcaPrefs.compactMode ? "true" : undefined}
                          data-orca-tree={useOrcaCompactTree ? "true" : "false"}
                          // 保留子控件的可访问性，同时让 VoiceOver 跳过列表交互层。
                          role="presentation"
                          className={cn(
                            "relative flex flex-col gap-px",
                            sidebarListItems.length > 0 && "flex-1",
                            !useOrcaCompactTree &&
                              orcaPrefs.compactMode &&
                              "[&_[data-sidebar-row]]:min-h-7 [&_[data-sidebar-row]]:py-0.5",
                            actionSweep !== null && "**:pointer-events-none",
                            // 拖拽预览须固定滚动范围，否则目标变化会压缩 scrollTop，让静止指针下的落点跳动。
                            dragState !== null &&
                              "after:pointer-events-none after:absolute after:inset-x-0 after:-bottom-30 after:h-px after:content-['']",
                          )}
                        >
                          {(() => {
                            const renderThreadRow = (
                              thread: EnvironmentThreadShell,
                              section: SidebarSection,
                              // 当前会话所属的项目树节点。
                              folderRow?: string,
                              inWorkspaceCard = false,
                              flattenedInProject = false,
                            ) => {
                              const threadKey = scopedThreadKey(
                                scopeThreadRef(thread.environmentId, thread.id),
                              );
                              const isCard =
                                section === "active" ||
                                section === "pinned" ||
                                section === "working";
                              const rowVariant = useOrcaCompactTree
                                ? "orca-compact"
                                : folderRow
                                  ? folderRowsMultiline
                                    ? "folder-multiline"
                                    : "folder"
                                  : isCard
                                    ? "card"
                                    : "slim";
                              const delegatedChildren = delegatedChildrenByParent.get(threadKey);
                              const delegatedTreeHasRunning =
                                delegatedChildRunningByParent.get(threadKey) ?? false;
                              const delegatedTreeAutoExpand =
                                delegatedAutoExpandByParent.get(threadKey) ?? false;
                              const delegatedTreeExpanded =
                                delegatedChildren !== undefined && delegatedChildren.length > 0
                                  ? resolveDelegatedTreeExpanded({
                                      hasRunningChild: delegatedTreeAutoExpand,
                                      entry: reconciledDelegatedExpansion.get(threadKey),
                                    })
                                  : false;
                              const isChildRouteActive =
                                delegatedTreeExpanded &&
                                delegatedChildren !== undefined &&
                                routeThreadKey !== null &&
                                delegatedChildren.some(
                                  (child) => threadShellKey(child) === routeThreadKey,
                                );
                              return (
                                <SortableThreadRow
                                  key={threadKey}
                                  sortableId={threadKey}
                                  contextDrag={isContextDrag}
                                  sortableDisabled={
                                    rowVariant === "orca-compact" ||
                                    renamingThreadKey === threadKey ||
                                    !draggableThreadKeys.has(threadKey) ||
                                    optimisticDrop !== null
                                  }
                                  thread={thread}
                                  variant={rowVariant}
                                  inWorkspaceCard={inWorkspaceCard}
                                  flattenedInProject={flattenedInProject}
                                  compactMode={orcaPrefs.compactMode}
                                  navigationParent={
                                    folderRow ??
                                    (section === "working" || section === "settled"
                                      ? `shelf:${section}`
                                      : undefined)
                                  }
                                  variantAction={section === "settled" ? "unsettle" : "settle"}
                                  settlementSupported={serverConfigs.has(thread.environmentId)}
                                  pinningSupported={serverConfigs.has(thread.environmentId)}
                                  isPinned={thread.pinnedAt != null}
                                  dropVerb={
                                    dragState?.activeKey === threadKey
                                      ? resolveSidebarDropVerb(
                                          dragState.activeSection,
                                          dragTargetSection,
                                        )
                                      : null
                                  }
                                  dragOverPinned={
                                    dragState?.activeKey === threadKey &&
                                    dragTargetSection === "pinned"
                                  }
                                  sweepAction={
                                    actionSweep?.keys.has(threadKey) ? actionSweep.action : null
                                  }
                                  isActive={routeRowThreadKey === threadKey && !isChildRouteActive}
                                  revealRef={
                                    routeRowThreadKey === threadKey ? revealActiveRow : undefined
                                  }
                                  isRouteThread={routeThreadKey === threadKey}
                                  delegatedChildren={delegatedChildren}
                                  delegatedTreeExpanded={delegatedTreeExpanded}
                                  delegatedTreeHasRunning={delegatedTreeHasRunning}
                                  activeDelegatedChildKey={
                                    isChildRouteActive ? routeThreadKey : null
                                  }
                                  localLastVisitedAtById={localLastVisitedAtById}
                                  onToggleDelegatedTree={handleToggleDelegatedTree}
                                  readOpensPullRequestsInRightPanel={
                                    readOpensPullRequestsInRightPanel
                                  }
                                  jumpLabel={
                                    showJumpHints ? (jumpLabelByKey.get(threadKey) ?? null) : null
                                  }
                                  environmentLabel={
                                    environmentLabelById.get(thread.environmentId) ?? null
                                  }
                                  environmentMachine={
                                    environmentMachineById.get(thread.environmentId) ?? "server"
                                  }
                                  project={
                                    projectByKey.get(
                                      `${thread.environmentId}:${thread.projectId}`,
                                    ) ?? null
                                  }
                                  projectDisplayName={
                                    projectDisplayNameByKey.get(
                                      `${thread.environmentId}:${thread.projectId}`,
                                    ) ?? null
                                  }
                                  providerEntryByInstanceId={
                                    providerEntriesByEnvironment.get(thread.environmentId) ??
                                    EMPTY_PROVIDER_ENTRIES
                                  }
                                  timestampFormat={timestampFormat}
                                  onThreadClick={handleThreadClick}
                                  onThreadActivate={navigateToThread}
                                  onStartRename={startThreadRename}
                                  onRenameTitleChange={setRenamingTitle}
                                  onCommitRename={commitThreadRename}
                                  onCancelRename={cancelThreadRename}
                                  isRenaming={renamingThreadKey === threadKey}
                                  renamingTitle={
                                    renamingThreadKey === threadKey ? renamingTitle : ""
                                  }
                                  onContextMenu={handleThreadContextMenu}
                                  onSettle={attemptSettle}
                                  onArchive={attemptArchive}
                                  onDelete={attemptDelete}
                                  onActionSweepStart={startActionSweep}
                                  onUnsettle={attemptUnsettle}
                                  onUnpin={attemptUnpin}
                                  onFileDropThreads={handleThreadFileDrop}
                                />
                              );
                            };
                            const from = isContextDrag ? null : (dragState?.activeSection ?? null);
                            const items: ReactNode[] = [
                              <SidebarDraftBlock
                                key="draft-sessions"
                                draftIds={draftIds}
                                routeDraftComposer={routeDraftComposer}
                                terminalLabels={draftTerminalLabels}
                                jumpLabelByDraftId={draftJumpLabelById}
                                projectByKey={projectByKey}
                                projectDisplayNameByKey={projectDisplayNameByKey}
                                routeDraftId={routeDraftIdForRows}
                                onNavigateToDraft={navigateToDraft}
                                onDraftContextMenu={handleDraftContextMenu}
                              />,
                            ];
                            for (const item of sidebarListItems) {
                              if (item.kind === "thread") {
                                // 文件夹视图在各自节点绘制活动会话。
                                if (projectFolders !== null && item.section === "active") continue;
                                items.push(
                                  renderThreadRow(threadByKey.get(item.key)!, item.section),
                                );
                                continue;
                              }
                              if (projectFolders !== null && item.marker === "active-placeholder") {
                                const primaryEnvId =
                                  orcaEnvironments.find((env) => env.isPrimary)?.environmentId ??
                                  orcaEnvironments[0]?.environmentId ??
                                  null;
                                items.push(
                                  <SidebarChiefWorkspaceCapsule
                                    key="chief-workspace-capsule"
                                    activeThreadId={routeThreadRef?.threadId ?? null}
                                    activeEnvironmentId={routeThreadRef?.environmentId ?? null}
                                    primaryEnvironmentId={primaryEnvId}
                                    onNavigateToThread={navigateToThread}
                                    qqGroupsActive={router.state.location.pathname === "/qq-groups"}
                                    onOpenQqGroups={() => {
                                      void router.navigate({ to: "/qq-groups" });
                                    }}
                                  />,
                                );
                                if (useOrcaCompactTree && orcaHostGroups !== null) {
                                  const canReorderHosts = orcaHostGroups.length > 1;
                                  for (const hostGroup of orcaHostGroups) {
                                    const isHostCollapsed = collapsedHostKeys.has(
                                      hostGroup.hostKey,
                                    );
                                    const pinnedProjectsInHost = hostGroup.folders.filter(
                                      ({ folder }) => folder.group.pinned,
                                    ).length;
                                    items.push(
                                      <SidebarHostGroupCapsule
                                        key={`host-group:${hostGroup.hostKey}`}
                                        hostKey={hostGroup.hostKey}
                                        environmentId={hostGroup.environmentId}
                                        label={hostGroup.label}
                                        hostname={hostGroup.hostname}
                                        machine={hostGroup.machine}
                                        isWsl={hostGroup.isWsl}
                                        workspaceCount={hostGroup.workspaceCount}
                                        collapsed={isHostCollapsed}
                                        onToggle={() => toggleHostGroupCollapsed(hostGroup.hostKey)}
                                        canReorder={canReorderHosts}
                                        isDragging={
                                          sidebarOrderDrag?.kind === "host" &&
                                          sidebarOrderDrag.hostKey === hostGroup.hostKey
                                        }
                                        dropIndicator={
                                          sidebarOrderDropTarget?.kind === "host" &&
                                          sidebarOrderDropTarget.hostKey === hostGroup.hostKey
                                            ? sidebarOrderDropTarget.placement
                                            : null
                                        }
                                        onDragStartHost={handleHostDragStart}
                                        onDragOverHost={handleHostDragOver}
                                        onDragLeaveHost={handleHostDragLeave}
                                        onDropHost={handleHostDrop}
                                        onDragEndHost={clearSidebarOrderDrag}
                                        onContextMenuHost={
                                          canReorderHosts ? handleHostGroupContextMenu : undefined
                                        }
                                      />,
                                    );
                                    if (isHostCollapsed) continue;
                                    for (const {
                                      folder,
                                      workspaces,
                                      flattened,
                                      primaryWorkspace,
                                    } of hostGroup.folders) {
                                      const persistedForProject =
                                        workspacesByProjectKey.get(folder.group.projectKey) ?? [];
                                      const hasPrimaryWorkspace =
                                        workspaces.some((ws) => ws.isPrimary) ||
                                        persistedForProject.some(
                                          (ws) => ws.kind === "primary" && ws.archivedAt === null,
                                        );
                                      const flattenedPrimary = flattened ? primaryWorkspace : null;
                                      const flattenedPrimaryThread =
                                        flattenedPrimary?.threads[0] ?? null;
                                      items.push(
                                        <SidebarProjectFolderHeader
                                          key={`project-folder:${folder.group.projectKey}`}
                                          group={folder.group}
                                          collapsed={folder.collapsed}
                                          hiddenThreads={folder.hiddenThreads}
                                          inlineBranch={flattenedPrimary?.branch ?? null}
                                          compactMode={orcaPrefs.compactMode}
                                          onToggle={toggleProjectFolder}
                                          onPin={
                                            canPinProject(folder.group)
                                              ? handlePinProjectGroup
                                              : undefined
                                          }
                                          onUnpin={
                                            canPinProject(folder.group)
                                              ? handleUnpinProjectGroup
                                              : undefined
                                          }
                                          onCreateWorkspace={handleOpenCreateWorkspaceForGroup}
                                          onNewThread={startThreadInProjectFolder}
                                          showQuickNewThreadAction={
                                            !hasPrimaryWorkspace || flattened
                                          }
                                          onOpenWorkspaceFiles={
                                            flattenedPrimaryThread
                                              ? () => {
                                                  const targetRef = scopeThreadRef(
                                                    flattenedPrimaryThread.environmentId,
                                                    flattenedPrimaryThread.id,
                                                  );
                                                  useRightPanelStore
                                                    .getState()
                                                    .open(targetRef, "files");
                                                  void navigateToThread(targetRef);
                                                }
                                              : undefined
                                          }
                                          onResetDefaultBranch={
                                            flattenedPrimary &&
                                            flattenedPrimary.workspaceId !== null &&
                                            !isChiefWorkspacePath(folder.group.workspaceRoot)
                                              ? () =>
                                                  handleResetPrimaryWorkspaceBranch(
                                                    folder.group,
                                                    flattenedPrimary,
                                                  )
                                              : undefined
                                          }
                                          isResettingBranch={
                                            flattenedPrimary !== null &&
                                            resettingBranchWorkspaceKey ===
                                              flattenedPrimary.workspaceKey
                                          }
                                          onContextMenu={handleProjectFolderContextMenu}
                                          canReorder={canReorderSidebarProject({
                                            pinned: folder.group.pinned,
                                            pinnedCount: pinnedProjectsInHost,
                                          })}
                                          isDragging={
                                            sidebarOrderDrag?.kind === "project" &&
                                            sidebarOrderDrag.projectKey === folder.group.projectKey
                                          }
                                          dropIndicator={
                                            sidebarOrderDropTarget?.kind === "project" &&
                                            sidebarOrderDropTarget.projectKey ===
                                              folder.group.projectKey
                                              ? sidebarOrderDropTarget.placement
                                              : null
                                          }
                                          onDragStartProject={handleProjectDragStart}
                                          onDragOverProject={handleProjectDragOver}
                                          onDragLeaveProject={handleProjectDragLeave}
                                          onDropProject={handleProjectDrop}
                                          onDragEndProject={clearSidebarOrderDrag}
                                        />,
                                      );
                                      if (!folder.collapsed && workspaces.length === 0) {
                                        items.push(
                                          <SidebarEmptyProjectWorkspaceCard
                                            key={`empty-project:${folder.group.projectKey}`}
                                            group={folder.group}
                                            compactMode={orcaPrefs.compactMode}
                                            onStartSession={startThreadInProjectFolder}
                                          />,
                                        );
                                      }
                                      if (flattened && workspaces[0]) {
                                        const flatWorkspace = workspaces[0];
                                        items.push(
                                          <li
                                            key={`workspace-flat:${folder.group.projectKey}:${flatWorkspace.workspaceKey}`}
                                            data-testid="sidebar-flattened-workspace"
                                            data-workspace-key={flatWorkspace.workspaceKey}
                                            data-workspace-primary="true"
                                            className="list-none py-0.5"
                                            onContextMenu={(event) => {
                                              const target = event.target as HTMLElement | null;
                                              if (target?.closest("[data-sidebar-row]")) return;
                                              event.preventDefault();
                                              event.stopPropagation();
                                              handleWorkspaceCardContextMenu(
                                                folder.group,
                                                flatWorkspace,
                                                { x: event.clientX, y: event.clientY },
                                                contextMenuSourceOf(event),
                                              );
                                            }}
                                          >
                                            {flatWorkspace.threads.length > 0 ? (
                                              <ul
                                                role="presentation"
                                                className="ml-[15px] flex flex-col gap-px border-l border-sidebar-border/45 pl-2 [[data-pmx-glass='1']_&]:border-white/12"
                                              >
                                                {flatWorkspace.threads.map((thread) =>
                                                  renderThreadRow(
                                                    thread,
                                                    "active",
                                                    sidebarFolderRowId(folder.group.projectKey),
                                                    true,
                                                    true,
                                                  ),
                                                )}
                                              </ul>
                                            ) : (
                                              <button
                                                type="button"
                                                data-testid="sidebar-workspace-empty-new-session"
                                                onClick={(event) => {
                                                  event.stopPropagation();
                                                  startThreadInWorkspace(
                                                    folder.group,
                                                    flatWorkspace,
                                                    true,
                                                  );
                                                }}
                                                className="mt-0.5 ml-[15px] flex h-6 w-[calc(100%-0.9375rem)] cursor-pointer items-center gap-1.5 rounded-md border-l border-sidebar-border/45 pl-2.5 pr-2 text-left text-2xs text-sidebar-muted-foreground/80 outline-none transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring [[data-pmx-glass='1']_&]:border-white/12"
                                              >
                                                <PlusIcon aria-hidden className="size-3 shrink-0" />
                                                <span className="truncate">
                                                  {orcaCopy.emptyWorkspaceNewSessionHint}
                                                </span>
                                              </button>
                                            )}
                                          </li>,
                                        );
                                        continue;
                                      }
                                      const canReorderWorkspacesInFolder =
                                        canReorderSidebarWorkspace(workspaces.length);
                                      for (const workspace of workspaces) {
                                        const primaryThread = workspace.threads[0];
                                        items.push(
                                          <SidebarWorkspaceCard
                                            key={`workspace:${folder.group.projectKey}:${workspace.workspaceKey}`}
                                            workspace={workspace}
                                            isEmpty={workspace.threads.length === 0}
                                            compactMode={orcaPrefs.compactMode}
                                            canReorder={canReorderWorkspacesInFolder}
                                            isDragging={
                                              sidebarOrderDrag?.kind === "workspace" &&
                                              sidebarOrderDrag.projectKey ===
                                                folder.group.projectKey &&
                                              sidebarOrderDrag.workspaceKey ===
                                                workspace.workspaceKey
                                            }
                                            dropIndicator={
                                              sidebarOrderDropTarget?.kind === "workspace" &&
                                              sidebarOrderDropTarget.projectKey ===
                                                folder.group.projectKey &&
                                              sidebarOrderDropTarget.workspaceKey ===
                                                workspace.workspaceKey
                                                ? sidebarOrderDropTarget.placement
                                                : null
                                            }
                                            onDragStartWorkspace={(event) =>
                                              handleWorkspaceDragStart(
                                                folder.group.projectKey,
                                                workspace,
                                                event,
                                              )
                                            }
                                            onDragOverWorkspace={(event) =>
                                              handleWorkspaceDragOver(
                                                folder.group.projectKey,
                                                workspace,
                                                event,
                                              )
                                            }
                                            onDragLeaveWorkspace={(event) =>
                                              handleWorkspaceDragLeave(
                                                folder.group.projectKey,
                                                workspace,
                                                event,
                                              )
                                            }
                                            onDropWorkspace={(event) =>
                                              handleWorkspaceDrop(
                                                folder.group.projectKey,
                                                workspace,
                                                event,
                                              )
                                            }
                                            onDragEndWorkspace={clearSidebarOrderDrag}
                                            onActivateWorkspace={() => {
                                              if (primaryThread) {
                                                void navigateToThread(
                                                  scopeThreadRef(
                                                    primaryThread.environmentId,
                                                    primaryThread.id,
                                                  ),
                                                );
                                              } else {
                                                startThreadInWorkspace(folder.group, workspace);
                                              }
                                            }}
                                            onNewSession={() =>
                                              startThreadInWorkspace(folder.group, workspace, true)
                                            }
                                            onResetDefaultBranch={
                                              workspace.isPrimary &&
                                              workspace.workspaceId !== null &&
                                              !isChiefWorkspacePath(folder.group.workspaceRoot)
                                                ? () =>
                                                    handleResetPrimaryWorkspaceBranch(
                                                      folder.group,
                                                      workspace,
                                                    )
                                                : undefined
                                            }
                                            isResettingBranch={
                                              resettingBranchWorkspaceKey === workspace.workspaceKey
                                            }
                                            onOpenWorkspaceFiles={
                                              primaryThread
                                                ? () => {
                                                    const targetRef = scopeThreadRef(
                                                      primaryThread.environmentId,
                                                      primaryThread.id,
                                                    );
                                                    useRightPanelStore
                                                      .getState()
                                                      .open(targetRef, "files");
                                                    void navigateToThread(targetRef);
                                                  }
                                                : undefined
                                            }
                                            onContextMenu={(position, source) =>
                                              handleWorkspaceCardContextMenu(
                                                folder.group,
                                                workspace,
                                                position,
                                                source,
                                              )
                                            }
                                          >
                                            {workspace.threads.map((thread) =>
                                              renderThreadRow(
                                                thread,
                                                "active",
                                                sidebarFolderRowId(folder.group.projectKey),
                                                true,
                                              ),
                                            )}
                                          </SidebarWorkspaceCard>,
                                        );
                                      }
                                    }
                                  }
                                  continue;
                                }
                                const pinnedFlatProjects = projectFolders.filter(
                                  (folder) => folder.group.pinned,
                                ).length;
                                for (const folder of projectFolders) {
                                  const persistedForProject =
                                    workspacesByProjectKey.get(folder.group.projectKey) ?? [];
                                  const hasPrimaryWorkspace = persistedForProject.some(
                                    (ws) => ws.kind === "primary" && ws.archivedAt === null,
                                  );
                                  items.push(
                                    <SidebarProjectFolderHeader
                                      key={`project-folder:${folder.group.projectKey}`}
                                      group={folder.group}
                                      collapsed={folder.collapsed}
                                      hiddenThreads={folder.hiddenThreads}
                                      onToggle={toggleProjectFolder}
                                      onPin={
                                        canPinProject(folder.group)
                                          ? handlePinProjectGroup
                                          : undefined
                                      }
                                      onUnpin={
                                        canPinProject(folder.group)
                                          ? handleUnpinProjectGroup
                                          : undefined
                                      }
                                      onCreateWorkspace={handleOpenCreateWorkspaceForGroup}
                                      onNewThread={startThreadInProjectFolder}
                                      showQuickNewThreadAction={!hasPrimaryWorkspace}
                                      onContextMenu={handleProjectFolderContextMenu}
                                      canReorder={canReorderSidebarProject({
                                        pinned: folder.group.pinned,
                                        pinnedCount: pinnedFlatProjects,
                                      })}
                                      isDragging={
                                        sidebarOrderDrag?.kind === "project" &&
                                        sidebarOrderDrag.projectKey === folder.group.projectKey
                                      }
                                      dropIndicator={
                                        sidebarOrderDropTarget?.kind === "project" &&
                                        sidebarOrderDropTarget.projectKey ===
                                          folder.group.projectKey
                                          ? sidebarOrderDropTarget.placement
                                          : null
                                      }
                                      onDragStartProject={handleProjectDragStart}
                                      onDragOverProject={handleProjectDragOver}
                                      onDragLeaveProject={handleProjectDragLeave}
                                      onDropProject={handleProjectDrop}
                                      onDragEndProject={clearSidebarOrderDrag}
                                    />,
                                  );
                                  if (
                                    !folder.collapsed &&
                                    folder.threads.length === 0 &&
                                    persistedForProject.length === 0
                                  ) {
                                    items.push(
                                      <SidebarEmptyProjectWorkspaceCard
                                        key={`empty-project:${folder.group.projectKey}`}
                                        group={folder.group}
                                        onStartSession={startThreadInProjectFolder}
                                      />,
                                    );
                                  }
                                  for (const thread of folder.threads) {
                                    items.push(
                                      renderThreadRow(
                                        thread,
                                        "active",
                                        sidebarFolderRowId(folder.group.projectKey),
                                      ),
                                    );
                                  }
                                }
                                continue;
                              }
                              switch (item.marker) {
                                case "pinned-header":
                                  items.push(
                                    <SidebarDragBoundary
                                      key="pinned-header"
                                      marker="pinned-header"
                                      label={gt("Pinned", { $context: "sidebar section" })}
                                      visible={from !== null}
                                      isDropTarget={dragTargetSection === "pinned"}
                                    />,
                                  );
                                  break;
                                case "pinned-divider":
                                  items.push(
                                    <SidebarDragBoundary
                                      key="pinned-divider"
                                      marker="pinned-divider"
                                      label={gt("Active", { $context: "sidebar section" })}
                                      visible={from !== null}
                                      isDropTarget={dragTargetSection === "active"}
                                    />,
                                  );
                                  break;
                                case "active-placeholder":
                                  items.push(
                                    <SidebarSectionPlaceholder
                                      key="active-placeholder"
                                      marker="active-placeholder"
                                      label={gt("Active", { $context: "sidebar section" })}
                                      showHint={
                                        from !== null &&
                                        (activeThreads.length === 0 ||
                                          (from === "active" &&
                                            activeThreads.length === 1 &&
                                            dragTargetSection !== null &&
                                            dragTargetSection !== "active"))
                                      }
                                      isDropTarget={dragTargetSection === "active"}
                                    />,
                                  );
                                  break;
                                case "working-header":
                                  items.push(
                                    <SidebarSectionHeader
                                      key="working-shelf-header"
                                      marker="working-header"
                                      className="mt-auto"
                                      label={gt("Working", { $context: "sidebar section" })}
                                      count={workingThreads.length}
                                      toggle={{
                                        expanded: workingShelfExpanded,
                                        onToggle: toggleWorkingShelf,
                                      }}
                                    />,
                                  );
                                  break;
                                case "settled-header":
                                  items.push(
                                    <SidebarSectionHeader
                                      key="settled-shelf-header"
                                      marker="settled-header"
                                      className={cn(workingThreads.length === 0 && "mt-auto")}
                                      label={gt("Settled", { $context: "sidebar section" })}
                                      count={settledCount}
                                      dragging={from !== null}
                                      isDropTarget={dragTargetSection === "settled"}
                                      toggle={{
                                        expanded: settledShelfExpanded,
                                        onToggle: toggleSettledShelf,
                                      }}
                                      trailingAction={
                                        archivableSettledThreads.length > 0 ||
                                        archivingSettledBatch ? (
                                          <button
                                            type="button"
                                            data-testid="sidebar-settled-archive-all"
                                            data-sidebar-action-for="shelf:settled"
                                            disabled={archivingSettledBatch}
                                            aria-busy={archivingSettledBatch || undefined}
                                            onClick={(event) => {
                                              event.stopPropagation();
                                              void handleArchiveAllSettled();
                                            }}
                                            className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 disabled:cursor-default disabled:opacity-60"
                                          >
                                            {archivingSettledBatch ? (
                                              <Loader2Icon
                                                aria-hidden
                                                className="size-3 animate-spin"
                                              />
                                            ) : (
                                              <ArchiveIcon aria-hidden className="size-3" />
                                            )}
                                            <span>{gt("Archive all")}</span>
                                          </button>
                                        ) : undefined
                                      }
                                    />,
                                  );
                                  break;
                                case "settled-placeholder":
                                  items.push(
                                    <SidebarSectionPlaceholder
                                      key="settled-placeholder"
                                      marker="settled-placeholder"
                                      label={gt("Settled", { $context: "sidebar section" })}
                                      showHint={
                                        from !== null &&
                                        (renderedSettledThreads.length === 0 ||
                                          (from === "settled" &&
                                            renderedSettledThreads.length === 1 &&
                                            dragTargetSection !== null &&
                                            dragTargetSection !== "settled"))
                                      }
                                      isDropTarget={dragTargetSection === "settled"}
                                    />,
                                  );
                                  break;
                              }
                            }
                            return items;
                          })()}
                          {settledShelfExpanded && hiddenSettledCount > 0 ? (
                            <li className="list-none">
                              <button
                                type="button"
                                data-sidebar-row="settled:more"
                                data-sidebar-parent="shelf:settled"
                                aria-disabled={olderSettledShelf.loading}
                                onClick={() => {
                                  if (olderSettledShelf.loading) return;
                                  olderSettledShelf.retry();
                                  showMoreSettled();
                                }}
                                className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground aria-disabled:cursor-default"
                              >
                                <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
                                {olderSettledShelf.loading
                                  ? gt("Loading")
                                  : olderSettledShelf.failed
                                    ? gt("Could not load older threads. Retry")
                                    : gt(
                                        "{count, plural, one {Show {count} more} other {Show {count} more}}",
                                        {
                                          count: Math.min(
                                            hiddenSettledCount,
                                            SETTLED_TAIL_PAGE_COUNT,
                                          ),
                                        },
                                      )}
                              </button>
                            </li>
                          ) : null}
                        </ul>
                      </SortableContext>
                    </DndContext>
                  </TooltipProvider>
                ) : null}
              </>
            )}
          </SidebarGroup>
        </SidebarContent>
        <SidebarChromeFooter />

        <OrcaCreateWorkspaceDialog
          open={createWorkspaceOpen}
          onOpenChange={handleCreateWorkspaceDialogOpenChange}
          projects={createWorkspaceProjectOptions}
          defaultProjectKey={defaultCreateWorkspaceProjectKey}
          environments={orcaEnvironments}
          defaultEnvironmentId={effectiveAddProjectEnvId}
          agentOptionsByEnvironment={agentOptionsByEnvironment}
          defaultAgentByEnvironment={defaultAgentByEnvironment}
          resolveAgentCatalog={resolveWorkspaceAgentCatalog}
          fallbackAgentOptions={FALLBACK_WORKSPACE_AGENT_OPTIONS}
          onOpenProviderSettings={handleOpenProviderSettings}
          onBrowseFolder={handleBrowseFolder}
          onOpenCloneDialog={handleOpenCloneDialog}
          onOpenCreateProjectDialog={handleOpenCreateProjectDialog}
          onSubmit={handleSubmitCreateWorkspace}
        />

        <OrcaRenameWorkspaceDialog
          open={renamingWorkspace !== null}
          initialTitle={renamingWorkspace?.title ?? ""}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setRenamingWorkspace(null);
          }}
          onSubmit={handleRenameWorkspaceSubmit}
        />

        <OrcaDeleteWorkspaceDialog
          open={deletingWorkspace !== null}
          workspaceTitle={deletingWorkspace?.title ?? ""}
          isWorktree={deletingWorkspace?.isWorktree ?? false}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setDeletingWorkspace(null);
          }}
          onConfirm={handleDeleteWorkspaceConfirm}
        />

        <OrcaCloneProjectDialog
          open={cloneDialogEnvId !== null}
          onOpenChange={(open) => {
            if (!open) setCloneDialogEnvId(null);
          }}
          environment={cloneDialogEnv}
          canPickLocalFolder={isElectron && cloneDialogEnv?.isPrimary === true}
          onPickParentFolder={handlePickParentFolder}
          onSubmitClone={handleSubmitCloneProject}
        />

        <OrcaCreateProjectDialog
          open={createProjectDialogEnvId !== null}
          onOpenChange={(open) => {
            if (!open) setCreateProjectDialogEnvId(null);
          }}
          environment={createProjectDialogEnv}
          canPickLocalFolder={isElectron && createProjectDialogEnv?.isPrimary === true}
          onPickParentFolder={handlePickParentFolder}
          onSubmitCreate={handleSubmitCreateProject}
        />

        <OrcaBrowseFolderFallbackDialog
          open={browseFolderDialogEnvId !== null}
          onOpenChange={(open) => {
            if (!open) setBrowseFolderDialogEnvId(null);
          }}
          environment={browseFolderDialogEnv}
          onSubmitFolderPath={addLocalFolderPathAsProject}
        />
      </SidebarFolderDrop>
    </TooltipProvider>
  );
}
