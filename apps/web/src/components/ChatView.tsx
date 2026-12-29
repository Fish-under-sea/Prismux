import { useGT, useMessages } from "gt-react";
import { ChildThreadApprovals } from "./chat/ChildThreadApprovals";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import {
  ScrollToEndButton,
  ScrollToTurnStartButton,
  WorkspaceFileDropOverlay,
} from "./chat/TimelineOverlays";
import {
  announcedRun,
  isDetailBehindShell,
} from "@prismux/client-runtime/state/thread-activity-announcement";
import { PrismuxTopbarControls } from "../prismux/PrismuxWallpaperBridge";
import { AgyWelcomeGreeting, AgyWelcomeSuggestions } from "../prismux/AgyWelcomeHero";
import { ChatWidthDragHandles } from "../prismux/ChatWidthDragHandles";
import { AgentSessionContinuationDialog } from "./chat/AgentSessionContinuationDialog";
import { MessageSquareIcon, TerminalIcon } from "lucide-react";
import { Button } from "./ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { ThreadFind, ThreadFindCanvas } from "./chat/ThreadFindProvider";
import { THREAD_FIND_BAR_RESERVED_HEIGHT } from "./chat/ThreadFindBar";
import { createPortal } from "react-dom";
import { RightPanelSurfaceContent } from "./chat/RightPanelSurfaceContent";
import { RightPanelAgentSessionPane } from "./workspace/RightPanelAgentSessionPane";
import { PrismuxStageFrame } from "./workspace/WorkspaceTopbarPortalContext";
import { isChiefWorkspaceProject } from "./sidebar/sidebarWorkspaceGrouping";
import { ChiefWorkspaceBanner } from "../prismux/ChiefWorkspaceBanner";
import type { ServerProvider, ScopedThreadRef } from "@prismux/core-contracts";
import { scopeThreadRef } from "@prismux/client-runtime/environment";
import { type CSSProperties, lazy, type MouseEvent as ReactMouseEvent, Suspense } from "react";
import { WorkspaceMutationIdContext } from "./chat/ChatMarkdownMedia";
import { isElectron } from "../env";
import { FileMetadataThreadProvider } from "../hooks/FileMetadataThreadProvider";
import { selectPaneOverviewOpen, useRightPanelStore } from "../rightPanelStore";
import { ThreadPreviewMiniPlayer } from "./preview/ThreadPreviewMiniPlayer";
import { usePreviewSession } from "./preview/usePreviewSession";
import { previewMiniPlayerSourceKey } from "../previewMiniPlayerStore";
import { LinkPullRequestDialogHost } from "./pullRequest/LinkPullRequestDialog";
import { BranchToolbar } from "./BranchToolbar";
import { makeWorkspaceFileDropHandlers } from "./chat/workspaceFileDrop";
import { isEditableFocused } from "../lib/editableFocus";
import { shortcutLabelForCommand } from "../keybindings";
import { cn } from "~/lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "~/workspaceTitlebar";
import { consumePendingSideAskCitations, deliverCitationToSideThread } from "~/lib/sideChatPane";
import { shouldShowInstanceBadge } from "../providerInstances";
import { ChatComposer } from "./chat/ChatComposer";
import { DraftHeroHeadline } from "./chat/DraftHeroHeadline";
import { ExpandedImageDialogHost } from "./chat/ExpandedImageDialog";
import { FloatingResourceWindowHost } from "./prismux/FloatingResourceWindowHost";
import { openUrlInPreview } from "../browser/openFileInPreview";
import {
  BranchRestoreConfirmHost,
  DeviceSetupDialogHost,
  PullRequestThreadDialogHost,
  RevertConfirmHost,
} from "./chat/ChatOverlayHosts";
import { createSelectionToolbarShortcutConfig } from "./chat/AssistantSelectionToolbar";
import { ThreadTimeline } from "./chat/ThreadTimeline";
import { NativeChildWorkDialog } from "./chat/NativeChildWorkDialog";
import { ProviderSubagentBar } from "./chat/ProviderSubagentBar";
import { ChatHeader } from "./chat/ChatHeader";
import { CompactTopbarOverflowMenu } from "./chat/CompactTopbarOverflowMenu";
import {
  PanelLayoutControls,
  type PanelLayoutControlsProps,
  RightPanelMaximizeControl,
  ThreadPanelHeaderControl,
  WorkspaceTitlebarControls,
} from "./chat/PanelLayoutControls";
import { NoActiveThreadState } from "./NoActiveThreadState";
import { isPaneOrThreadInActiveArena, useSplitArenaStore } from "./workspace/splitArenaStore";
import { ComposerBannerStack, type ComposerBannerStackItem } from "./chat/ComposerBannerStack";
import { AgyTodoChecklist } from "./chat/AgyTodoChecklist";
import { ComposerSurface } from "./chat/ComposerSurface";
import { ComposerLiveTelemetryStrip } from "./chat/ComposerLiveTelemetryStrip";
import {
  MOBILE_COMPOSER_VIEW_TRANSITION_NAME,
  MOBILE_DRAFT_HEADLINE_VIEW_TRANSITION_NAME,
} from "./chat/draftHeroTransition";
import { ThreadVisitWatermark } from "./chat/ThreadVisitWatermark";
import { ChatTerminalDrawers } from "./chat/ChatTerminalDrawers";
import { ChatRightPanel } from "./chat/ChatRightPanel";
import type { ThreadStructure } from "@prismux/client-runtime/state/shell";
import type { ChatViewProps } from "./ChatView.types";
import { useChatRoute } from "./ChatView.route";
import { useChatDraft } from "./ChatView.draft";
import { useChatSession } from "./ChatView.thread";
import { useChatProject } from "./ChatView.project";
import { EMPTY_USAGE_LIMIT_SOURCES, useChatActivity } from "./ChatView.activity";
import { useChatTimeline } from "./ChatView.timeline";
import { useChatPlans } from "./ChatView.plans";
import { useChatPanels } from "./ChatView.actions";
import { useChatWorkspace } from "./ChatView.workspace";
import { useChatControls } from "./ChatView.controls";
import { useChatSideThread } from "./ChatView.sideChat";
import { useChatSubmission } from "./ChatView.dispatch";
import { useChatContinuation } from "./ChatView.terminal";

const SessionOverviewPanel = lazy(() =>
  import("./overview/SessionOverviewPanel").then((module) => ({
    default: module.SessionOverviewPanel,
  })),
);

const EMPTY_RUNS: ThreadStructure["runs"] = [];

const EMPTY_COMPOSER_BANNER_ITEMS: ReadonlyArray<ComposerBannerStackItem> = [];

function preventMiddleClickPasteOutsideEditable(event: ReactMouseEvent) {
  if (event.button !== 1 || isEditableFocused(event.target)) return;
  event.preventDefault();
}

function PreviewSessionSync(props: { readonly threadRef: ScopedThreadRef }) {
  usePreviewSession(props.threadRef);
  return null;
}

export default function ChatView(props: ChatViewProps) {
  const gt = useGT();
  const messages = useMessages();
  const {
    environmentId,
    threadId,
    routeKind,
    reserveTitleBarControlInset = true,
    forceExpandedMobileComposer = false,
    embedded: parentPanel,
  } = props;
  const chatRoute = useChatRoute(props);
  const {
    embedded,
    inSplitWorkspace,
    currentPaneId,
    focusOwnPaneStable,
    ownsRightPanel,
    ownsGlobalSideEffects,
    canOperateThread,
    canOperateTerminal,
    draftId,
    routeThreadRef,
    routeThreadKey,
    openFloatingPreviewUrl,
    draftThread,
    routeThreadDetailRef,
    serverProjection,
    promptRef,
    composerRef,
    queuedRunEdit,
    composerDraftTarget,
    reportedModelSelection,
    threadSyncPhase,
    threadDetailLoading,
    threadHistoryControls,
    settings,
    navigate,
  } = chatRoute;
  const chatDraft = useChatDraft({ props, chatRoute });
  const {
    resolvedTheme,
    composerHasNonPromptContent,
    composerImagesRef,
    composerFilesRef,
    composerTerminalContextsRef,
    branchToolbarRef,
    isWorkspaceFileDragActive,
    setIsWorkspaceFileDragActive,
    feedbackUploading,
    isRevertingCheckpoint,
    isCompactTopbarOverflow,
    setWorkspaceLayoutElement,
    legendListRef,
    conversationArea,
    multipleModelSelections,
    setMultipleModelSelectionsStable,
    terminalUiState,
  } = chatDraft;
  const chatSession = useChatSession({ props, chatRoute, chatDraft });
  const {
    isServerThread,
    activeThread,
    runlessWorkStartedAt,
    isProviderSubagent,
    supportsProviderSwitchingViaHandoff,
    activeLatestRun,
    activeActivityRun,
    activeRuntime,
    parentThreadLink,
    isLocalDraftThread,
    canCheckoutPullRequestIntoThread,
    activeThreadId,
    activeThreadRef,
    activeThreadKey,
    activeEnvironmentServerBrowser,
    browserAvailable,
    activeThreadShell,
  } = chatSession;
  const chatProject = useChatProject({ props, chatRoute, chatDraft, chatSession });
  const {
    shouldUsePlanSidebarSheet,
    activeRightPanelSurface,
    activePreviewState,
    rightPanelOpen,
    panelAnimationsActive,
    panelAnimationDurationMs,
    rightPanelPresent,
    rightPanelControlsInPanel,
    rightPanelControlsAtRoot,
    renderedRightPanelSurface,
    rightPanelMaximized,
    inlineRightPanelOwnsTitleBar,
    activeProjectRef,
    activeProject,
    activeProjectScripts,
    projectCloneBannerItem,
    projectCloneSendBlockReason,
    activeDraftLogicalProjectKey,
    handleOpenDraftProjectSettingsStable,
    pendingFileSurfaceIds,
    handleFilePendingChangeStable,
    logicalProjectEnvironments,
    canAutoBalanceEnvironments,
    openPullRequestDialogStable,
    serverConfig,
    gitCwd,
    providerStatuses,
    lockedProvider,
    pullRequestsCapabilityKnown,
    supportsPullRequests,
    envLocked,
    canChangeEnvironment,
    loadBalancingSettings,
    providerInstanceEntries,
    selectedProviderEntry,
    selectedProvider,
    activeProviderInstanceId,
    activeProviderStatus,
    activeUsageModel,
  } = chatProject;
  const chatActivity = useChatActivity({ props, chatRoute, chatDraft, chatSession, chatProject });
  const {
    setThreadError,
    pendingApprovals,
    activePendingApproval,
    activePendingUserInput,
    respondingRequestIds,
    onRespondToApprovalStable,
    usageLimitsKey,
    usageLimitsOffered,
    openUsageLimits,
    isSendBusy,
    isWorking,
    activeContextWindow,
    activeWorkStartedAt,
    sendQueuesBehindSetup,
    setupQueueSendThreadKey,
    openFileAttachmentStable,
    draftTimelineEntries,
    displayedTimelineKey,
    displayedThreadRef,
    isPreparingWorktree,
    worktreeSetupBlocksSend,
    onOpenWorktreeSetupTerminal,
  } = chatActivity;
  const chatTimeline = useChatTimeline({
    props,
    chatRoute,
    chatDraft,
    chatSession,
    chatProject,
    chatActivity,
  });
  const {
    isDraftHeroState,
    draftHeroTransitionGroupRef,
    draftHeroComposerAnchorRef,
    workspaceMutationId,
    workspaceRevision,
    keybindings,
    hiddenThread,
    availableEditors,
    activeProjectCwd,
    activeWorkspaceRoot,
    activeTerminalLaunchContext,
    isGitRepo,
    arenaBranch,
    diffAvailable,
    showProviderSubagentBar,
    composerMounted,
    showComposerContextStrip,
    splitTerminalShortcutLabel,
    splitTerminalVerticalShortcutLabel,
    newTerminalShortcutLabel,
    closeTerminalShortcutLabel,
  } = chatTimeline;
  const chatPlans = useChatPlans({
    props,
    chatRoute,
    chatDraft,
    chatSession,
    chatProject,
    chatActivity,
  });
  const {
    onAutoEnvironmentStable,
    autoEnvironmentLabel,
    isEnvironmentChanging,
    onEnvironmentChangeStable,
    focusComposerStable,
    scheduleComposerFocusStable,
    mainCanvasStageRef,
    chatWidthController,
    isTriageDraftPrompt,
    executingPlanId,
    resolvedSidebarPlan,
    executeProposedPlanStable,
  } = chatPlans;

  const isArenaCompetitorThread = useSplitArenaStore((state) =>
    isPaneOrThreadInActiveArena(state.sessionsById, currentPaneId, activeThreadRef),
  );
  const threadPanelInlineOpen = useRightPanelStore((state) =>
    selectPaneOverviewOpen(
      state.paneOverviewOpenByPaneId,
      state.threadPanelVisibilityByThreadKey,
      currentPaneId,
      activeThreadRef,
      inSplitWorkspace,
      !isArenaCompetitorThread,
    ),
  );
  const chatPanels = useChatPanels({
    props,
    chatRoute,
    chatDraft,
    chatSession,
    chatProject,
    chatActivity,
    chatTimeline,
    chatPlans,
    threadPanelInlineOpen,
    isArenaCompetitorThread,
  });
  const {
    activatePanelTerminalStable,
    addTerminalContextToDraftStable,
    addTerminalSurfaceStable,
    closePanelTerminalStable,
    lastInvokedScriptByProjectId,
    runShellCommandStable,
    splitPanelTerminalStable,
    splitPanelTerminalVerticalStable,
    toggleTerminalVisibilityStable,
    canOperatePreview,
    shownPreviewMiniPlayer,
    threadPanelPresentation,
    threadPanelOpen,
    visiblePullRequests,
    visiblePullRequestCount,
    pullRequestsSurfaceAvailable,
    activeProjectRepository,
    linkedThreadPullRequest,
    closeRightPanelSurfaceStable,
    composerOverlayElement,
    setComposerOverlayElement,
    composerReservedHeight,
    floatingOverviewComposerHeight,
    scrollToEndClearance,
    showScrollToBottom,
    showScrollToTurnStart,
    timelineReadingHistory,
    scrollToCurrentTurnStart,
    scrollToEnd,
    attachFollowComposerOverlay,
  } = chatPanels;
  const chatWorkspace = useChatWorkspace({
    props,
    chatRoute,
    chatDraft,
    chatSession,
    chatProject,
    chatActivity,
    chatTimeline,
    chatPlans,
    chatPanels,
  });
  const {
    canOverrideServerThreadEnvMode,
    setPendingServerThreadBranch,
    envMode,
    activeThreadBranch,
    startFromOrigin,
    worktreeRepositoryChoices,
    localCheckoutBranchMismatch,
    addFilesSurfaceStable,
    addPullRequestsSurfaceStable,
    copyRightPanelFilePathStable,
    createBrowserSurface,
    onOpenToolDiffStable,
    onOpenTurnDiffStable,
    openChangesFromThreadPanelStable,
    openFileSurfaceStable,
    toggleRightPanelMaximizedStable,
    toggleRightPanelStable,
    toggleThreadPanelStable,
    toggleWallpaperSurfaceStable,
    onOpenRelatedThreadStable,
    onEnvModeChangeStable,
    onStartFromOriginChange,
  } = chatWorkspace;
  const chatControls = useChatControls({
    props,
    chatRoute,
    chatDraft,
    chatSession,
    chatProject,
    chatActivity,
    chatTimeline,
    chatPlans,
    chatPanels,
    chatWorkspace,
  });
  const {
    freshSessionCommandAvailable,
    armFreshSessionStable,
    composerBannerItems,
    getShortcutContextStable,
    timelineSkills,
    threadFindEnabled,
    isThreadFindActive,
    openThreadFindStable,
  } = chatControls;
  const chatSideThread = useChatSideThread({
    chatRoute,
    chatSession,
    chatProject,
    chatActivity,
    chatPanels,
  });
  const {
    sideChat,
    runsOutsideHostCheckout,
    sideChatDisabledReason,
    canStartSideChat,
    askTerminalContextInBtwStable,
    openSideChatStable,
    quickAskSideChatStable,
    sendSideChatStable,
  } = chatSideThread;
  const chatSubmission = useChatSubmission({
    props,
    chatRoute,
    chatDraft,
    chatSession,
    chatProject,
    chatActivity,
    chatTimeline,
    chatPlans,
    chatPanels,
    chatWorkspace,
    chatControls,
    chatSideThread,
  });
  const {
    onForkFromRunStable,
    isResuming,
    onWorktreeSetupWorkLocallyStable,
    onExpandTimelineImageStable,
    queuedRunsControl,
    hasQueuedTurns,
    addDroppedFilesToComposer,
    addDroppedFoldersToComposer,
    openChiefSettingsStable,
  } = chatSubmission;
  const chatContinuation = useChatContinuation({
    props,
    chatRoute,
    chatDraft,
    chatSession,
    chatProject,
    chatActivity,
    chatTimeline,
    chatPlans,
    chatPanels,
    chatWorkspace,
    chatSideThread,
  });
  const {
    setDismissedCliHintByThreadKey,
    activeInstanceConfig,
    continueInTerminalPlan,
    agentAux,
    isTerminalHosted,
    showCliPreferenceBanner,
    handleContinueInTerminalStable,
    handleReturnToChatViewStable,
    setContinuationDialogOpen,
    continuationSource,
    sideChatParentPanel,
    existingBtwSideThreads,
    topbarPortal,
    topbarManaged,
  } = chatContinuation;

  const modelPickerLockedProvider = supportsProviderSwitchingViaHandoff ? null : lockedProvider;

  if (!activeThread) {
    return embedded ? null : <NoActiveThreadState />;
  }

  const rightPanelContent = activeThreadRef ? (
    renderedRightPanelSurface?.kind === "agent-session" ? (
      <RightPanelAgentSessionPane
        hostThreadRef={activeThreadRef}
        surface={renderedRightPanelSurface}
        activeProjectRef={activeProjectRef}
        sideChatParentPanel={sideChatParentPanel}
        onUpdateSurface={(patch) => {
          useRightPanelStore
            .getState()
            .updateAgentSession(activeThreadRef, renderedRightPanelSurface.id, patch);
        }}
        onClose={() => closeRightPanelSurfaceStable(renderedRightPanelSurface)}
      />
    ) : (
      <RightPanelSurfaceContent
        surface={renderedRightPanelSurface}
        activeSurfaceId={activeRightPanelSurface?.id ?? null}
        threadRef={activeThreadRef}
        environmentId={activeThread.environmentId}
        visible={rightPanelOpen}
        composerDraftTarget={composerDraftTarget}
        keybindings={keybindings}
        configuredPreviewUrls={chatProject.configuredPreviewUrls}
        workspaceMutationId={workspaceMutationId}
        workspaceRevision={workspaceRevision.revision}
        getShortcutContext={getShortcutContextStable}
        onSendAnnotation={chatSubmission.sendPreviewAnnotationStable}
        onCloseSurface={chatPanels.closeRightPanelSurface}
        sideChatParentPanel={sideChatParentPanel}
        terminal={{
          launchContext: activeTerminalLaunchContext ?? null,
          keybindings,
          onAddTerminalContext: addTerminalContextToDraftStable,
          onSplitTerminal: splitPanelTerminalStable,
          onSplitTerminalVertical: splitPanelTerminalVerticalStable,
          onNewTerminal: addTerminalSurfaceStable,
          onActiveTerminalChange: activatePanelTerminalStable,
          onCloseTerminal: closePanelTerminalStable,
          splitShortcutLabel: splitTerminalShortcutLabel ?? undefined,
          splitVerticalShortcutLabel: splitTerminalVerticalShortcutLabel ?? undefined,
          newShortcutLabel: newTerminalShortcutLabel ?? undefined,
          closeShortcutLabel: closeTerminalShortcutLabel ?? undefined,
        }}
        pullRequest={{
          capabilityKnown: pullRequestsCapabilityKnown,
          supported: supportsPullRequests,
          isServerThread,
          projectId: activeThread.projectId,
          pullRequests: visiblePullRequests,
          linkedPullRequest: linkedThreadPullRequest,
          branchPullRequest: activeThreadShell?.branchPullRequest ?? activeThread.branchPullRequest,
          onBack:
            pullRequestsSurfaceAvailable && visiblePullRequestCount > 1
              ? addPullRequestsSurfaceStable
              : undefined,
          onOpenLinkedItems: addPullRequestsSurfaceStable,
        }}
        sideChat={{
          canStart: canStartSideChat,
          disabledReason: sideChatDisabledReason,
          onStart: canStartSideChat ? openSideChatStable : undefined,
          onQuickAsk: canStartSideChat ? quickAskSideChatStable : undefined,
          isServerThread,
          existingSideThreads: existingBtwSideThreads,
          onOpenExistingSideThread: (sideThreadId) => {
            const pendingCitations = consumePendingSideAskCitations(activeThreadRef);
            useRightPanelStore.getState().openThread(activeThreadRef, sideThreadId);
            if (pendingCitations.length > 0) {
              const sideThreadRef = scopeThreadRef(activeThreadRef.environmentId, sideThreadId);
              for (const pendingCitation of pendingCitations) {
                deliverCitationToSideThread(sideThreadRef, pendingCitation);
              }
            }
          },
        }}
        issuesSupported={serverConfig?.environment.capabilities.issues === true}
        files={{
          projectId: activeProject?.id,
          projectName: activeProject?.title ?? null,
          workspaceRoot: activeWorkspaceRoot,
          availableEditors,
          pendingSurfaceIds: pendingFileSurfaceIds,
          onOpenFile: openFileSurfaceStable,
          onPendingChange: handleFilePendingChangeStable,
        }}
        agentAux={{
          model: agentAux.model,
          isLoading: agentAux.isLoading,
          onRefresh: agentAux.refresh,
          onOpenChildThread: (childThreadId) => {
            useRightPanelStore.getState().openThread(activeThreadRef, childThreadId);
          },
        }}
        sessionAssets={{
          isServerThread,
          projection: serverProjection,
          workspaceRoot: activeWorkspaceRoot,
          onOpenFile: openFileSurfaceStable,
          onOpenAttachment: (attachment) => {
            useRightPanelStore.getState().openAttachment(activeThreadRef, attachment);
          },
          onCopyPath: copyRightPanelFilePathStable,
        }}
        planReview={{
          plan: resolvedSidebarPlan,
          cwd: gitCwd ?? undefined,
          workspaceRoot: activeWorkspaceRoot,
          isWorking,
          isExecuting: resolvedSidebarPlan !== null && executingPlanId === resolvedSidebarPlan.id,
          canOperate: canOperateThread,
          onExecutePlan: executeProposedPlanStable,
        }}
      />
    )
  ) : null;
  const panelToggleControlProps = {
    terminalAvailable: activeProject !== null,
    terminalOpen: terminalUiState.terminalOpen,
    terminalShortcutLabel: shortcutLabelForCommand(keybindings, "terminal.toggle"),
    threadPanelOpen,
    threadPanelPresentation,
    threadPanelShortcutLabel: shortcutLabelForCommand(keybindings, "threadPanel.toggle"),
    rightPanelAvailable: activeProject !== null,
    rightPanelOpen,
    rightPanelShortcutLabel: shortcutLabelForCommand(keybindings, "rightPanel.toggle"),
    onToggleTerminal: toggleTerminalVisibilityStable,
    onToggleThreadPanel: toggleThreadPanelStable,
    onToggleRightPanel: toggleRightPanelStable,
  } satisfies PanelLayoutControlsProps;
  const panelToggleControls = (
    <PanelLayoutControls
      {...panelToggleControlProps}
      showThreadPanelControl={!inlineRightPanelOwnsTitleBar}
    />
  );
  const threadPanelHeaderControl = <ThreadPanelHeaderControl {...panelToggleControlProps} />;
  const showFloatingOverview = !embedded && threadPanelOpen && !rightPanelMaximized;
  const panelLayoutControls = (
    <WorkspaceTitlebarControls
      showMaximizeControl={!shouldUsePlanSidebarSheet}
      rightPanelOpen={rightPanelOpen}
      animationsActive={panelAnimationsActive}
      maximized={rightPanelMaximized}
      onToggleMaximized={toggleRightPanelMaximizedStable}
    >
      {panelToggleControls}
    </WorkspaceTitlebarControls>
  );
  const workspaceFileDropHandlers = makeWorkspaceFileDropHandlers({
    setDragActive: setIsWorkspaceFileDragActive,
    addFiles: addDroppedFilesToComposer,
    addFolders: addDroppedFoldersToComposer,
  });

  const continuationHeaderControls =
    continueInTerminalPlan && isTerminalHosted ? (
      <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="xs"
                variant="secondary"
                data-action="return-to-chat-view"
                onClick={handleReturnToChatViewStable}
                className="h-6.5"
              >
                <MessageSquareIcon className="size-3.5" />
                <span className="hidden lg:inline">{gt("Return to chat")}</span>
              </Button>
            }
          />
          <TooltipPopup side="bottom">{gt("Switch back to structured Chat view")}</TooltipPopup>
        </Tooltip>
      </div>
    ) : null;

  const unifiedSingleTopbarControls =
    topbarManaged && topbarPortal.slotElement
      ? createPortal(
          <>
            {!isCompactTopbarOverflow ? continuationHeaderControls : null}
            <PrismuxTopbarControls
              overviewOpen={threadPanelOpen}
              overviewPresentation={threadPanelPresentation}
              overviewShortcutLabel={panelToggleControlProps.threadPanelShortcutLabel}
              onToggleOverview={toggleThreadPanelStable}
              wallpaperOpen={rightPanelOpen && activeRightPanelSurface?.kind === "wallpaper"}
              wallpaperAvailable={activeThreadRef !== null}
              inlineRightPanelOwnsTitleBar={inlineRightPanelOwnsTitleBar}
              onToggleWallpaper={toggleWallpaperSurfaceStable}
              onOpenChiefSettings={openChiefSettingsStable}
              hideSecondaryToggles={isCompactTopbarOverflow}
            />
            <PanelLayoutControls
              {...panelToggleControlProps}
              showThreadPanelControl={false}
              showTerminalControl={!isCompactTopbarOverflow}
            />
            {isCompactTopbarOverflow ? (
              <CompactTopbarOverflowMenu
                wallpaperOpen={rightPanelOpen && activeRightPanelSurface?.kind === "wallpaper"}
                wallpaperAvailable={activeThreadRef !== null}
                onToggleWallpaper={toggleWallpaperSurfaceStable}
                overviewOpen={threadPanelOpen}
                overviewShortcutLabel={panelToggleControlProps.threadPanelShortcutLabel}
                onToggleOverview={toggleThreadPanelStable}
                terminalOpen={panelToggleControlProps.terminalOpen}
                terminalAvailable={panelToggleControlProps.terminalAvailable}
                terminalShortcutLabel={panelToggleControlProps.terminalShortcutLabel}
                onToggleTerminal={toggleTerminalVisibilityStable}
                showReturnToChat={Boolean(continueInTerminalPlan && isTerminalHosted)}
                onReturnToChat={handleReturnToChatViewStable}
              />
            ) : null}
            {rightPanelOpen && !shouldUsePlanSidebarSheet ? (
              <RightPanelMaximizeControl
                maximized={rightPanelMaximized}
                onToggle={toggleRightPanelMaximizedStable}
              />
            ) : null}
          </>,
          topbarPortal.slotElement,
        )
      : null;

  const chatStageInnerContent = (
    <>
      <ThreadFindCanvas
        findOptions={{
          skills: timelineSkills,
          progressive: serverConfig?.threadFindProgressive === true,
          thread: activeThreadRef,
          enabled: threadFindEnabled,
        }}
        store={chatProject.chatCanvasStore}
        threadRef={activeThreadRef}
        preview={chatPanels.canvasPreview}
        detailsCardTopInset={isThreadFindActive ? THREAD_FIND_BAR_RESERVED_HEIGHT : 0}
        composerOverlayElement={isDraftHeroState ? null : composerOverlayElement}
        data-chat-workspace-drop-target="true"
        data-draft-overview={
          isDraftHeroState && isTriageDraftPrompt && showFloatingOverview ? "true" : undefined
        }
        onDragEnter={workspaceFileDropHandlers.onDragEnter}
        onDragOver={workspaceFileDropHandlers.onDragOver}
        onDragLeave={workspaceFileDropHandlers.onDragLeave}
        onDrop={workspaceFileDropHandlers.onDrop}
      >
        <ThreadFind onClose={focusComposerStable} />
        {isWorkspaceFileDragActive ? <WorkspaceFileDropOverlay /> : null}
        {isChiefWorkspaceProject(activeProject) || activeThread.id.startsWith("chief-main-") ? (
          <div className="w-full px-3 pt-2.5 sm:px-5">
            <ChiefWorkspaceBanner
              environmentId={activeThread.environmentId}
              onNavigateToThread={(nextRef) => {
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: {
                    environmentId: nextRef.environmentId,
                    threadId: nextRef.threadId,
                  },
                });
              }}
              onRotatedToThread={(nextRef) => {
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: {
                    environmentId: nextRef.environmentId,
                    threadId: nextRef.threadId,
                  },
                });
              }}
            />
          </div>
        ) : null}
        {showCliPreferenceBanner && continueInTerminalPlan ? (
          <div className="w-full px-3 pt-2 sm:px-5">
            <div
              data-cli-launch-banner
              className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-2.5 rounded-xl border border-border bg-popover/88 px-3.5 py-2.5 text-xs text-popover-foreground shadow-md backdrop-blur-md dark:bg-popover/86 dark:shadow-lg [[data-pmx-glass='1']_&]:bg-popover/84 [[data-pmx-glass='1']_&]:shadow-lg dark:[[data-pmx-glass='1']_&]:bg-popover/72"
            >
              <div className="flex min-w-0 items-center gap-2 font-medium text-inherit">
                <TerminalIcon className="size-3.5 shrink-0 text-primary" />
                <span className="truncate">
                  {gt("{provider} is set to CLI mode for new sessions.", {
                    provider: continueInTerminalPlan.label,
                  })}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  data-cli-launch-primary
                  onClick={() => void handleContinueInTerminalStable()}
                >
                  <TerminalIcon className="size-3" />
                  {gt("Launch in terminal")}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-cli-launch-secondary
                  onClick={() => {
                    if (!activeThreadKey) return;
                    setDismissedCliHintByThreadKey((prev) => ({
                      ...prev,
                      [activeThreadKey]: true,
                    }));
                  }}
                >
                  {gt("Stay in Chat")}
                </Button>
              </div>
            </div>
          </div>
        ) : null}
        <div {...conversationArea} className="relative flex min-h-0 flex-1 flex-col bg-background">
          <WorkspaceMutationIdContext value={workspaceMutationId}>
            <ThreadTimeline
              pendingApprovals={pendingApprovals}
              heldApprovalRequestIds={chatActivity.heldApprovalRequestIds}
              respondingRequestIds={respondingRequestIds}
              onRespondToApproval={onRespondToApprovalStable}
              canOperateThread={canOperateThread}
              threadDetailRef={routeThreadDetailRef}
              entriesInput={chatActivity.timelineEntriesInput}
              draftEntries={isServerThread ? null : draftTimelineEntries}
              activeThreadKey={activeThreadKey}
              syncing={threadSyncPhase !== null}
              detailLoading={threadDetailLoading}
              citationRequest={chatDraft.citationRequest}
              citationHistory={chatDraft.citationHistory}
              onCiteAssistantText={chatDraft.citeAssistantTextStable}
              onSideAskAssistantText={chatSideThread.sideAskAssistantTextStable}
              canSideAskAssistantText={chatSideThread.canSideAskFromSelection}
              selectionShortcuts={createSelectionToolbarShortcutConfig(keybindings)}
              onReplyToResponse={chatDraft.replyToResponseStable}
              {...(activeProject && !runsOutsideHostCheckout
                ? { onRunShellCommand: parentPanel?.runShellCommand ?? runShellCommandStable }
                : {})}
              isWorking={isWorking}
              runlessWorkActive={runlessWorkStartedAt !== null}
              isCompacting={chatActivity.isCompacting}
              awaitingUser={
                activePendingApproval !== null
                  ? "approval"
                  : activePendingUserInput !== null ||
                      // A secret request has no runtime request; the shell carries it.
                      activeThreadShell?.hasPendingUserInput === true
                    ? "input"
                    : null
              }
              awaitingRequestId={
                activePendingApproval?.requestId ?? activePendingUserInput?.requestId ?? null
              }
              activeTurnStartedAt={activeWorkStartedAt}
              providerStartingLabel={
                activeActivityRun?.providerStartingLabelMsg
                  ? messages(activeActivityRun.providerStartingLabelMsg)
                  : null
              }
              worktreeSetup={chatActivity.worktreeSetup}
              onCancelWorktreeSetup={chatActivity.onCancelWorktreeSetupStable}
              retryableWorkspacePreparationRunIds={chatActivity.retryableWorkspacePreparationRunIds}
              onRetryWorkspacePreparation={chatActivity.onRetryWorkspacePreparationStable}
              {...(draftId ? { onWorktreeSetupWorkLocally: onWorktreeSetupWorkLocallyStable } : {})}
              {...(onOpenWorktreeSetupTerminal ? { onOpenWorktreeSetupTerminal } : {})}
              isPreparingWorktree={isPreparingWorktree}
              footer={chatSubmission.timelineFooter}
              listRef={legendListRef}
              runs={serverProjection?.runs ?? []}
              providerTurns={serverProjection?.providerTurns ?? []}
              attempts={serverProjection?.attempts ?? []}
              providerThreads={serverProjection?.providerThreads ?? []}
              latestRun={activeActivityRun}
              announcedRun={announcedRun(activeActivityRun, serverProjection?.runs ?? [])}
              detailBehindShell={isDetailBehindShell(
                activeLatestRun,
                activeThreadShell?.latestRun ?? null,
              )}
              runningRunId={chatPanels.activeRunningTurnId}
              turnDiffSummaries={chatTimeline.turnDiffSummaries}
              activeThreadEnvironmentId={
                displayedThreadRef?.environmentId ?? activeThread.environmentId
              }
              routeThreadKey={displayedTimelineKey}
              displayThreadKey={displayedTimelineKey}
              announceTurnStatus={!isProviderSubagent}
              onOpenToolDiff={parentPanel?.openToolDiff ?? onOpenToolDiffStable}
              // Side chat runs keep no checkpoints to diff, and a fork would promote the side chat.
              {...(embedded
                ? {}
                : { onOpenTurnDiff: onOpenTurnDiffStable, onForkFromRun: onForkFromRunStable })}
              onOpenThread={onOpenRelatedThreadStable}
              parentThreadLink={parentThreadLink}
              workflowOpening={chatSession.workflowOpening}
              supportsConversationRollback={chatProject.supportsConversationRollback}
              threadStartCheckpointAvailable={chatTimeline.threadStartCheckpointAvailable}
              availableRevertTurnCounts={chatTimeline.availableRevertTurnCounts}
              onRevertToTurnCount={chatSubmission.onRevertTimelineTurnStable}
              onUseArtifactTemplate={chatPlans.insertArtifactTemplateStable}
              onSendAppMessage={chatPlans.sendAppMessageStable}
              onExecuteProposedPlan={executeProposedPlanStable}
              onOpenProposedPlanInSidebar={chatPlans.openProposedPlanInSidebarStable}
              onOpenWalkthroughInSidebar={chatPlans.openWalkthroughInSidebarStable}
              executingPlanId={executingPlanId}
              isRevertingCheckpoint={isRevertingCheckpoint}
              onImageExpand={onExpandTimelineImageStable}
              onFileOpen={openFileAttachmentStable}
              onFileDownload={chatActivity.downloadFileAttachmentStable}
              markdownCwd={gitCwd ?? undefined}
              resolvedTheme={resolvedTheme}
              timestampFormat={chatRoute.timestampFormat}
              workspaceRoot={activeWorkspaceRoot}
              skills={timelineSkills}
              anchorMessageId={chatProject.timelineAnchorMessageId}
              onAnchorReady={chatPanels.onTimelineAnchorReadyStable}
              onAnchorSizeChanged={chatPanels.onTimelineAnchorSizeChangedStable}
              contentInsetEndAdjustment={chatPanels.composerTimelineInset}
              liveFollowEnabled={chatPanels.timelineLiveFollowEnabled}
              onIsAtEndChange={chatPanels.onIsAtEndChangeStable}
              onViewportAttach={chatPanels.attachTimelineViewport}
              onFooterGrow={chatPanels.onTimelineFooterGrowStable}
              hideEmptyPlaceholder={isDraftHeroState || threadDetailLoading}
              emptyPlaceholderInset={composerReservedHeight}
              topFadeEnabled={true}
              {...(threadHistoryControls === undefined
                ? {}
                : { historyControls: threadHistoryControls })}
            />
          </WorkspaceMutationIdContext>

          {showScrollToTurnStart && !isThreadFindActive && (
            <ScrollToTurnStartButton
              top={8}
              onScrollToTurnStart={() => scrollToCurrentTurnStart(true)}
            />
          )}

          {showScrollToBottom && !isThreadFindActive && (
            <ScrollToEndButton
              bottom={scrollToEndClearance + 4}
              summary={chatSubmission.scrollToEndSummary}
              onScrollToEnd={() => scrollToEnd(true)}
            />
          )}
        </div>

        <div
          {...workspaceAreaProps("composer", 2, showProviderSubagentBar ? "Subagent" : undefined)}
          ref={(overlay: HTMLDivElement | null) => {
            setComposerOverlayElement(overlay);
            attachFollowComposerOverlay(overlay);
          }}
          inert={isRevertingCheckpoint}
          data-chat-composer-overlay="true"
          className={
            isDraftHeroState
              ? "pointer-events-none absolute inset-0 z-20 flex flex-col justify-between"
              : "pointer-events-none absolute inset-x-0 bottom-0 z-20 pt-1.5 sm:pt-2"
          }
        >
          {isDraftHeroState ? (
            <div
              className="chat-draft-heading pointer-events-none flex min-h-0 flex-1 flex-col items-center justify-center ps-6 pt-8 pb-4"
              style={{
                viewTransitionName: forceExpandedMobileComposer
                  ? MOBILE_DRAFT_HEADLINE_VIEW_TRANSITION_NAME
                  : undefined,
              }}
            >
              {isTriageDraftPrompt ? (
                <DraftHeroHeadline
                  draftId={draftId}
                  activeProjectRef={activeProjectRef}
                  activeProjectTitle={activeProject?.title ?? null}
                />
              ) : (
                <AgyWelcomeGreeting
                  key={activeThreadKey ?? draftId ?? "welcome"}
                  userName={chatPlans.currentUserName}
                  provider={selectedProvider}
                  providerInstanceId={activeProviderInstanceId}
                  providerDisplayName={
                    activeInstanceConfig?.displayName ?? activeProviderStatus?.displayName ?? null
                  }
                />
              )}
            </div>
          ) : null}
          <div ref={draftHeroTransitionGroupRef} className="chat-composer-lane w-full shrink-0">
            <div
              data-chat-composer-stack="true"
              className="group/composer-stack pointer-events-auto relative z-10 mx-auto w-full max-w-(--pmx-chat-content-max-width,var(--chat-content-max-width))"
            >
              {isDraftHeroState && !isTriageDraftPrompt && !embedded ? (
                <AgyWelcomeSuggestions
                  onSelectPrompt={chatPlans.handleSelectWelcomeSuggestionStable}
                />
              ) : null}
              <div
                ref={draftHeroComposerAnchorRef}
                className="relative z-10"
                style={
                  forceExpandedMobileComposer
                    ? { viewTransitionName: MOBILE_COMPOSER_VIEW_TRANSITION_NAME }
                    : undefined
                }
              >
                <ChildThreadApprovals threadRef={activeThreadRef} />
                {!isDraftHeroState && !embedded ? (
                  <AgyTodoChecklist
                    variant="dock"
                    readingHistory={timelineReadingHistory}
                    plans={serverProjection?.plans}
                    turnItems={serverProjection?.turnItems}
                    runs={serverProjection?.runs}
                    latestRunId={activeLatestRun?.runId ?? activeRuntime?.activeRunId ?? null}
                    turnStartedAtMs={
                      activeWorkStartedAt && Number.isFinite(Date.parse(activeWorkStartedAt))
                        ? Date.parse(activeWorkStartedAt)
                        : null
                    }
                    isTurnWorking={isWorking}
                    threadKey={activeThreadKey ?? threadId}
                    className="mb-2"
                  />
                ) : null}
                {hasQueuedTurns ? (
                  <div
                    data-chat-pinned-queue="true"
                    className="pointer-events-auto relative z-20 mb-2"
                  >
                    {queuedRunsControl}
                  </div>
                ) : null}
                <div className="relative">
                  <ComposerSurface.Shell
                    contextRow={!composerMounted && (showComposerContextStrip || !embedded)}
                  >
                    <ComposerSurface.Host
                      inert={queuedRunEdit.isSaving}
                      aria-busy={queuedRunEdit.isSaving}
                    >
                      <div className="relative z-10">
                        {showProviderSubagentBar ? (
                          <ProviderSubagentBar
                            provider={selectedProviderEntry ?? null}
                            showInstanceBadge={
                              selectedProviderEntry !== undefined &&
                              shouldShowInstanceBadge(
                                selectedProviderEntry,
                                providerInstanceEntries,
                              )
                            }
                            modelLabel={chatTimeline.providerSubagentModelLabel}
                            effortLabel={chatTimeline.providerSubagentEffortLabel}
                            status={chatSession.providerSubagentStatus}
                            onOpenParent={parentThreadLink?.open ?? null}
                            actions={
                              selectedProviderEntry?.driverKind === "antigravity" ? (
                                <NativeChildWorkDialog
                                  environmentId={environmentId}
                                  threadId={threadId}
                                />
                              ) : null
                            }
                          />
                        ) : null}
                        {!composerMounted ? null : (
                          <ChatComposer
                            onOpenExtensionsSidebar={chatWorkspace.openExtensionsSidebarStable}
                            canOperateThread={canOperateThread}
                            reportedModelSelection={reportedModelSelection}
                            multipleModelSelections={multipleModelSelections}
                            supportsMultipleModels={
                              serverConfig?.environment.capabilities.requiredWorktreeBootstrap ===
                              true
                            }
                            onMultipleModelSelectionsChange={setMultipleModelSelectionsStable}
                            composerRef={composerRef}
                            composerDraftTarget={composerDraftTarget}
                            environmentId={environmentId}
                            attachmentUploadsCapabilityKnown={
                              chatProject.attachmentUploadsCapabilityKnown
                            }
                            supportsAttachmentUploads={chatProject.supportsAttachmentUploads}
                            supportsQuestionAttachments={chatProject.supportsQuestionAttachments}
                            maxFileAttachmentBytes={chatProject.maxFileAttachmentBytes}
                            routeKind={routeKind}
                            routeThreadRef={routeThreadRef}
                            draftId={draftId}
                            activeThreadId={activeThreadId}
                            activeThread={activeThread}
                            activeThreadRuns={serverProjection?.runs ?? EMPTY_RUNS}
                            promptHistoryEntries={chatActivity.timelineEntries}
                            forceExpandedOnMobile={forceExpandedMobileComposer && isDraftHeroState}
                            projectSelectionRequired={isLocalDraftThread && activeProject === null}
                            phase={chatProject.phase}
                            canSteer={chatActivity.canSteer}
                            canInterrupt={chatPlans.canInterruptRunningThread}
                            isSendBusy={
                              (isSendBusy && !sendQueuesBehindSetup) ||
                              (setupQueueSendThreadKey !== null &&
                                setupQueueSendThreadKey === activeThreadKey) ||
                              queuedRunEdit.isSaving ||
                              isResuming
                            }
                            canResume={chatSession.canResume}
                            isRevertingCheckpoint={isRevertingCheckpoint}
                            sendDisabledReason={
                              !canOperateThread
                                ? gt("This connection cannot change threads.")
                                : isEnvironmentChanging
                                  ? gt("Preparing machine")
                                  : isRevertingCheckpoint
                                    ? gt("Rewinding conversation")
                                    : feedbackUploading
                                      ? gt("Sending feedback")
                                      : threadDetailLoading
                                        ? gt("Messages loading")
                                        : worktreeSetupBlocksSend
                                          ? gt("Preparing worktree")
                                          : projectCloneSendBlockReason
                            }
                            isPreparingWorktree={isPreparingWorktree && !sendQueuesBehindSetup}
                            bannerItems={
                              composerBannerItems.length === 0
                                ? EMPTY_COMPOSER_BANNER_ITEMS
                                : isDraftHeroState
                                  ? projectCloneBannerItem !== null
                                    ? [projectCloneBannerItem]
                                    : EMPTY_COMPOSER_BANNER_ITEMS
                                  : composerBannerItems
                            }
                            resumeCompactionTokens={chatControls.resumeCompactionTokens}
                            keepFullHistory={chatControls.keepFullHistory}
                            onToggleKeepFullHistory={chatControls.toggleKeepFullHistoryStable}
                            sideChatAvailable={sideChat.available}
                            sideChatOffered={chatSideThread.sideChatsOffered}
                            sideChatDisabledReason={sideChatDisabledReason}
                            splitArenaProjectCwd={arenaBranch ? activeProjectCwd : null}
                            splitArenaBaseBranch={arenaBranch ?? null}
                            onFreshSession={
                              freshSessionCommandAvailable ? armFreshSessionStable : undefined
                            }
                            onUsageLimitsCommand={
                              usageLimitsOffered &&
                              usageLimitsKey !== null &&
                              !composerHasNonPromptContent
                                ? openUsageLimits
                                : undefined
                            }
                            environmentUnavailable={chatProject.activeEnvironmentUnavailableState}
                            activePendingApproval={activePendingApproval}
                            pendingApprovals={pendingApprovals}
                            onHeldRequestIdsChange={chatActivity.onHeldRequestIdsChange}
                            onRespondToApproval={onRespondToApprovalStable}
                            pendingUserInputs={chatActivity.pendingUserInputs}
                            activePendingIsResponding={chatActivity.activePendingIsResponding}
                            respondingRequestIds={respondingRequestIds}
                            runtimeMode={chatSession.runtimeMode}
                            defaultRuntimeMode={chatSession.defaultRuntimeMode}
                            btwMode={chatSession.isBtwThread}
                            btwParentRuntimeModeCeiling={chatSession.btwParentRuntimeModeCeiling}
                            isChiefWorkspace={
                              isChiefWorkspaceProject(activeProject) ||
                              activeThread.id.startsWith("chief-main-")
                            }
                            lockedProvider={modelPickerLockedProvider}
                            providerStatuses={providerStatuses as ServerProvider[]}
                            providerCatalogKnown={serverConfig !== null}
                            activeProjectDefaultModelSelection={
                              chatProject.activeProjectDefaultModelSelection
                            }
                            activeThreadModelSelection={activeThread?.modelSelection}
                            activeProjectId={activeProject?.id ?? null}
                            projectName={activeProject?.title}
                            compactThreadUnavailable={chatControls.compactThreadUnavailable}
                            compactDisabled={chatControls.compactDisabled}
                            resolvedTheme={resolvedTheme}
                            settings={settings}
                            keybindings={keybindings}
                            getShortcutContext={getShortcutContextStable}
                            terminalOpen={Boolean(terminalUiState.terminalOpen)}
                            gitCwd={gitCwd}
                            pullRequestProjectId={
                              supportsPullRequests ? (activeProject?.id ?? null) : null
                            }
                            pullRequestRepository={
                              supportsPullRequests ? activeProjectRepository : null
                            }
                            threadPullRequests={(activeThreadShell ?? activeThread)?.pullRequests}
                            onComposerOverlayHeightChange={
                              chatPanels.publishComposerOverlayHeightStable
                            }
                            permissionsShownInStrip={false}
                            promptRef={promptRef}
                            composerImagesRef={composerImagesRef}
                            composerFilesRef={composerFilesRef}
                            composerTerminalContextsRef={composerTerminalContextsRef}
                            onPageScrollKeyDown={chatPanels.onComposerPageScrollKeyDownStable}
                            onPageScrollKeyUp={chatPanels.onComposerPageScrollKeyUpStable}
                            onPageScrollRelease={chatPanels.onComposerPageScrollReleaseStable}
                            onCompactContext={chatSubmission.onComposerCompactContextStable}
                            onSend={chatSubmission.onComposerSendStable}
                            captureDetachedSend={chatSubmission.captureDetachedSend}
                            onResume={chatSubmission.onComposerResumeStable}
                            onInterrupt={chatPlans.onInterruptStable}
                            onSelectActivePendingUserInputOption={
                              chatActivity.onSelectActivePendingUserInputOptionStable
                            }
                            onAdvanceActivePendingUserInput={
                              chatActivity.onAdvanceActivePendingUserInputStable
                            }
                            onDismissActivePendingUserInput={chatActivity.onDismissUserInputStable}
                            onPreviousActivePendingUserInputQuestion={
                              chatActivity.onPreviousActivePendingUserInputQuestionStable
                            }
                            onChangeActivePendingUserInputCustomAnswer={
                              chatActivity.onChangeActivePendingUserInputCustomAnswer
                            }
                            onProviderModelSelect={chatWorkspace.onProviderModelSelectStable}
                            onOpenProviderSetup={chatWorkspace.openProviderSetupStable}
                            getModelDisabledReason={chatWorkspace.getModelDisabledReason}
                            handleRuntimeModeChange={chatWorkspace.handleRuntimeModeChangeStable}
                            focusComposer={focusComposerStable}
                            scheduleComposerFocus={scheduleComposerFocusStable}
                            setThreadError={setThreadError}
                            onExpandImage={onExpandTimelineImageStable}
                            onFileOpen={openFileAttachmentStable}
                            editingQueuedAttachments={queuedRunEdit.editingAttachments}
                            onRemoveEditingQueuedAttachment={queuedRunEdit.removeEditingAttachment}
                            hasPinnedQueueAbove={hasQueuedTurns}
                            contextWindow={activeContextWindow}
                          />
                        )}
                      </div>
                    </ComposerSurface.Host>
                    {!composerMounted ? (
                      <div className="min-h-0">
                        <div
                          data-terminal-open={terminalUiState.terminalOpen ? "true" : undefined}
                          className="relative z-0"
                        >
                          {showComposerContextStrip && (
                            <div className="pointer-events-auto">
                              <BranchToolbar
                                forceNewWorktree={multipleModelSelections !== null}
                                ref={branchToolbarRef}
                                environmentId={activeThread.environmentId}
                                threadId={activeThread.id}
                                projectId={activeThread.projectId}
                                worktreePath={activeThread.worktreePath}
                                isServerThread={isServerThread}
                                showGitControls={
                                  isGitRepo || worktreeRepositoryChoices.tracksGitRepositories
                                }
                                showBranchControls={isGitRepo}
                                {...(routeKind === "draft" && draftId ? { draftId } : {})}
                                onEnvModeChange={onEnvModeChangeStable}
                                startFromOrigin={startFromOrigin}
                                onStartFromOriginChange={onStartFromOriginChange}
                                envMode={envMode}
                                {...(canOverrideServerThreadEnvMode
                                  ? {
                                      activeThreadBranchOverride: activeThreadBranch,
                                      onActiveThreadBranchOverrideChange:
                                        setPendingServerThreadBranch,
                                    }
                                  : {})}
                                envLocked={envLocked}
                                onComposerFocusRequest={scheduleComposerFocusStable}
                                {...(canCheckoutPullRequestIntoThread
                                  ? { onCheckoutPullRequestRequest: openPullRequestDialogStable }
                                  : {})}
                                {...(canChangeEnvironment
                                  ? { onEnvironmentChange: onEnvironmentChangeStable }
                                  : {})}
                                autoEnvironmentLabel={autoEnvironmentLabel}
                                onAutoEnvironment={
                                  draftId &&
                                  !envLocked &&
                                  canAutoBalanceEnvironments &&
                                  loadBalancingSettings.loadBalancingEnabled
                                    ? onAutoEnvironmentStable
                                    : undefined
                                }
                                availableEnvironments={logicalProjectEnvironments}
                                trailing={
                                  !hiddenThread ? (
                                    <ComposerLiveTelemetryStrip
                                      threadId={activeThreadId ?? threadId}
                                      contextWindow={activeContextWindow}
                                      providerStatuses={providerStatuses}
                                      selectedModelId={
                                        reportedModelSelection?.model ??
                                        activeThread?.modelSelection?.model ??
                                        null
                                      }
                                      selectedProvider={selectedProvider ?? null}
                                    />
                                  ) : undefined
                                }
                              />
                            </div>
                          )}
                          {!showComposerContextStrip && !embedded && !hiddenThread ? (
                            <div className="pointer-events-auto">
                              <ComposerSurface.ContextStrip className="justify-end text-xs">
                                <ComposerLiveTelemetryStrip
                                  threadId={activeThreadId ?? threadId}
                                  contextWindow={activeContextWindow}
                                  providerStatuses={providerStatuses}
                                  selectedModelId={
                                    reportedModelSelection?.model ??
                                    activeThread?.modelSelection?.model ??
                                    null
                                  }
                                  selectedProvider={selectedProvider ?? null}
                                />
                              </ComposerSurface.ContextStrip>
                            </div>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                  </ComposerSurface.Shell>
                  {isDraftHeroState &&
                  composerBannerItems.some((item) => item !== projectCloneBannerItem) ? (
                    // Out of flow, like the headline, so a notice never moves the centered composer.
                    // Short windows pin the composer to the bottom, where an out-of-flow notice
                    // would fall off-screen, so there it takes space and lifts the composer.
                    <div className="absolute inset-x-0 top-full flex flex-col gap-1 pt-4 [@media(max-height:34rem)]:static">
                      <ComposerBannerStack
                        items={
                          projectCloneBannerItem === null
                            ? composerBannerItems
                            : composerBannerItems.filter((item) => item !== projectCloneBannerItem)
                        }
                        detached
                      />
                    </div>
                  ) : null}
                </div>
                <div
                  aria-hidden
                  className="h-[calc(env(safe-area-inset-bottom)+1rem)] sm:h-[calc(env(safe-area-inset-bottom)+1.25rem)]"
                />
              </div>
            </div>
          </div>
        </div>

        {canOperatePreview &&
        activeThreadRef &&
        activeEnvironmentServerBrowser &&
        ownsRightPanel ? (
          <PreviewSessionSync threadRef={activeThreadRef} />
        ) : null}
        {activeThreadRef && shownPreviewMiniPlayer && ownsRightPanel ? (
          <ThreadPreviewMiniPlayer
            key={`${activeThreadKey}:${previewMiniPlayerSourceKey(shownPreviewMiniPlayer.source)}`}
            threadRef={activeThreadRef}
            miniPlayer={shownPreviewMiniPlayer}
          />
        ) : null}

        {embedded ? null : (
          <>
            <BranchRestoreConfirmHost
              threadKey={activeThreadKey}
              threadBranch={localCheckoutBranchMismatch?.threadBranch ?? ""}
              canWriteSourceControl={chatRoute.canWriteSourceControl}
              onConfirm={chatWorkspace.handleSwitchCheckoutToThreadStable}
            />

            {showFloatingOverview ? (
              <Suspense fallback={null}>
                <SessionOverviewPanel
                  key={`${activeThread.environmentId}:${activeThread.id}`}
                  floating
                  paneId={currentPaneId}
                  onBeforePanelAction={inSplitWorkspace ? focusOwnPaneStable : undefined}
                  onCollapse={
                    inSplitWorkspace && currentPaneId
                      ? () => {
                          useRightPanelStore.getState().setPaneOverviewOpen(currentPaneId, false);
                        }
                      : undefined
                  }
                  topInsetPx={isThreadFindActive ? THREAD_FIND_BAR_RESERVED_HEIGHT : 0}
                  bottomClearancePx={floatingOverviewComposerHeight}
                  containerHeightPx={chatPanels.floatingOverviewCanvasHeight}
                  forceNewWorktree={multipleModelSelections !== null}
                  environmentId={activeThread.environmentId}
                  threadId={activeThread.id}
                  projectId={activeThread.projectId}
                  worktreePath={activeThread.worktreePath}
                  isServerThread={isServerThread}
                  {...(draftId ? { draftId } : {})}
                  composerDraftTarget={composerDraftTarget}
                  activeProjectName={activeProject?.title}
                  activeProjectScripts={activeProject ? activeProjectScripts : undefined}
                  preferredScriptId={
                    activeProject ? (lastInvokedScriptByProjectId[activeProject.id] ?? null) : null
                  }
                  keybindings={keybindings}
                  availableEditors={availableEditors}
                  showOpenInPicker={chatTimeline.showOpenInPicker}
                  openInShortcutEnabled={
                    !(
                      rightPanelOpen &&
                      renderedRightPanelSurface?.kind === "file" &&
                      renderedRightPanelSurface.attachment === undefined
                    )
                  }
                  gitCwd={chatTimeline.gitStatusCwd}
                  workspaceMutationId={workspaceRevision.revision}
                  isGitRepo={isGitRepo}
                  envLocked={envLocked}
                  availableEnvironments={logicalProjectEnvironments}
                  autoEnvironmentLabel={autoEnvironmentLabel}
                  onAutoEnvironment={
                    draftId &&
                    !envLocked &&
                    canAutoBalanceEnvironments &&
                    loadBalancingSettings.loadBalancingEnabled
                      ? onAutoEnvironmentStable
                      : undefined
                  }
                  {...(canChangeEnvironment
                    ? { onEnvironmentChange: onEnvironmentChangeStable }
                    : {})}
                  onEnvModeChange={onEnvModeChangeStable}
                  envMode={envMode}
                  {...(canOverrideServerThreadEnvMode
                    ? {
                        activeThreadBranchOverride: activeThreadBranch,
                        onActiveThreadBranchOverrideChange: setPendingServerThreadBranch,
                      }
                    : {})}
                  startFromOrigin={startFromOrigin}
                  onStartFromOriginChange={onStartFromOriginChange}
                  {...(canCheckoutPullRequestIntoThread
                    ? { onCheckoutPullRequestRequest: openPullRequestDialogStable }
                    : {})}
                  onComposerFocusRequest={scheduleComposerFocusStable}
                  {...(isServerThread
                    ? {
                        onOpenChanges: openChangesFromThreadPanelStable,
                        onOpenDiffReview: openChangesFromThreadPanelStable,
                      }
                    : {})}
                  {...(activeProject
                    ? {
                        onOpenFiles: addFilesSurfaceStable,
                        onOpenFile: openFileSurfaceStable,
                      }
                    : {})}
                  {...(continuationSource || continueInTerminalPlan
                    ? {
                        onContinueInTerminal: continuationSource
                          ? () => setContinuationDialogOpen(true)
                          : handleContinueInTerminalStable,
                      }
                    : {})}
                  {...(continueInTerminalPlan
                    ? { continueInTerminalLabel: continueInTerminalPlan.command }
                    : {})}
                  agentAuxEntry={agentAux.overviewEntry}
                  onOpenAgentAux={agentAux.openAuxPanel}
                  {...(sideChat.available ? { onOpenSideChat: sendSideChatStable } : {})}
                  readModelSelection={chatSideThread.readCurrentModelSelectionStable}
                  sideChatAvailable={sideChat.available}
                  sideChatDisabledReason={sideChatDisabledReason}
                  onRunProjectScript={chatPanels.runProjectScriptStable}
                  onAddProjectScript={chatPanels.saveProjectScriptStable}
                  onUpdateProjectScript={chatPanels.updateProjectScriptStable}
                  onDeleteProjectScript={chatPanels.deleteProjectScriptStable}
                  usage={{
                    providerInstanceId: activeProviderInstanceId,
                    model: activeUsageModel,
                    providers: providerStatuses,
                    sources: serverConfig?.usageLimitSources ?? EMPTY_USAGE_LIMIT_SOURCES,
                    contextWindow: activeContextWindow,
                  }}
                />
              </Suspense>
            ) : null}

            <PullRequestThreadDialogHost
              threadKey={activeThreadKey}
              environmentId={activeThread.environmentId}
              threadId={activeThread.id}
              cwd={activeProject?.workspaceRoot ?? null}
              onPrepared={chatProject.handlePreparedPullRequestThreadStable}
            />
          </>
        )}
      </ThreadFindCanvas>
      <ChatWidthDragHandles
        stageRef={mainCanvasStageRef}
        widthPx={chatWidthController.widthPx}
        settingMode={settings.chatWidth}
        overviewOpen={showFloatingOverview}
        onCommitWidthPx={chatWidthController.commitWidthPx}
        disabled={embedded || rightPanelMaximized}
      />
    </>
  );

  const stageWidthStyle = embedded
    ? undefined
    : ({
        "--pmx-chat-content-max-width": chatWidthController.maxWidthCss,
        "--chat-content-max-width": chatWidthController.maxWidthCss,
        ...(floatingOverviewComposerHeight > 0
          ? { "--pmx-composer-height": `${floatingOverviewComposerHeight}px` }
          : {}),
      } as CSSProperties);

  const content = (
    <div
      ref={setWorkspaceLayoutElement}
      data-chat-view-thread-id={activeThread.id}
      data-chat-view-pane-id={currentPaneId ?? undefined}
      className={cn(
        "relative flex min-h-0 min-w-0 flex-1 overflow-hidden",
        embedded
          ? "bg-transparent"
          : "bg-sidebar [[data-pmx-glass='1']_&]:bg-transparent [[data-pmx-wallpaper='1']_&]:bg-transparent [[data-pmx-wallpaper-visible='1']_&]:bg-transparent",
      )}
    >
      {unifiedSingleTopbarControls}
      {embedded ? null : (
        <>
          {ownsRightPanel ? (
            <DeviceSetupDialogHost
              threadKey={activeThreadKey}
              threadRef={activeThreadRef}
              state={chatPanels.deviceState}
            />
          ) : null}
          <AgentSessionContinuationDialog
            open={chatContinuation.continuationDialogOpen}
            onOpenChange={setContinuationDialogOpen}
            source={continuationSource}
            sourceInstanceId={activeProviderInstanceId}
            cwd={chatContinuation.activeContinueCwd}
            candidates={chatContinuation.continuationCandidates}
            onLaunchInTerminal={chatContinuation.handleLaunchContinuationInTerminalStable}
          />
        </>
      )}
      {!topbarPortal.managed && rightPanelControlsAtRoot && ownsRightPanel
        ? panelLayoutControls
        : null}
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-col overflow-x-hidden",
          rightPanelMaximized ? "w-0 flex-none" : "flex-1",
        )}
        data-chat-column-maximized-away={rightPanelMaximized ? "true" : "false"}
        data-chat-column
        inert={rightPanelMaximized}
        onMouseUp={preventMiddleClickPasteOutsideEditable}
      >
        {/* Only render standalone fallback header when ChatView is mounted outside WorkspaceSplitContainer (e.g. isolated tests). */}
        {embedded || topbarPortal.managed ? null : (
          <header
            data-chat-header
            data-pmx-glass-zone="shellFrame"
            className={cn(
              "relative bg-background [[data-panel-animations=true]_&]:motion-safe:transition-[padding-left] [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-out",
              isElectron
                ? cn(
                    "drag-region flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center px-3 sm:px-5",
                    reserveTitleBarControlInset &&
                      !inlineRightPanelOwnsTitleBar &&
                      "wco:pr-(--workspace-native-controls-inset)",
                  )
                : "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center pl-(--workspace-gutter-start) pr-(--workspace-gutter-end)",
              COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
            )}
          >
            {isElectron && rightPanelControlsAtRoot ? (
              <span
                aria-hidden
                className="pointer-events-none fixed top-[var(--workspace-controls-top)] right-[var(--workspace-controls-right)] h-[var(--workspace-topbar-height)] w-28 [-webkit-app-region:no-drag]"
              />
            ) : null}
            {!rightPanelControlsAtRoot && !rightPanelControlsInPanel ? panelLayoutControls : null}
            {inlineRightPanelOwnsTitleBar ? threadPanelHeaderControl : null}
            <ChatHeader
              activeThreadEnvironmentId={activeThread.environmentId}
              activeThreadId={activeThread.id}
              isServerThread={isServerThread}
              activeThreadTitle={activeThread.title}
              activeThreadLinkOrigin={activeThreadShell?.linkOrigin?.label ?? null}
              activeWorkspaceId={activeThread.workspaceId ?? draftThread?.workspaceId ?? null}
              activeProject={activeProject ?? null}
              parentThreadLink={chatSession.headerParentThreadLink}
              onOpenThread={onOpenRelatedThreadStable}
              rightPanelOpen={inlineRightPanelOwnsTitleBar}
              onNewThreadInProject={chatProject.handleNewThreadInActiveProjectStable}
              {...(activeDraftLogicalProjectKey
                ? { onOpenProjectSettings: handleOpenDraftProjectSettingsStable }
                : {})}
              {...(threadFindEnabled ? { onFindInThread: openThreadFindStable } : {})}
            />
            {continuationHeaderControls}
            <PrismuxTopbarControls
              overviewOpen={threadPanelOpen}
              overviewPresentation={threadPanelPresentation}
              overviewShortcutLabel={panelToggleControlProps.threadPanelShortcutLabel}
              onToggleOverview={toggleThreadPanelStable}
              wallpaperOpen={rightPanelOpen && activeRightPanelSurface?.kind === "wallpaper"}
              wallpaperAvailable={activeThreadRef !== null}
              inlineRightPanelOwnsTitleBar={inlineRightPanelOwnsTitleBar}
              onToggleWallpaper={toggleWallpaperSurfaceStable}
              onOpenChiefSettings={openChiefSettingsStable}
            />
          </header>
        )}

        {!embedded && !rightPanelMaximized ? (
          <PrismuxStageFrame
            rightPanelOpen={inlineRightPanelOwnsTitleBar}
            innerRef={mainCanvasStageRef}
            innerStyle={stageWidthStyle}
            innerClassName="flex-col"
          >
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-row">
              {chatStageInnerContent}
            </div>
            <ChatTerminalDrawers
              activeThreadKey={activeThreadKey}
              activeTerminalOpen={Boolean(terminalUiState.terminalOpen)}
              composerHeight={composerReservedHeight}
              launchContext={activeTerminalLaunchContext ?? null}
              splitShortcutLabel={splitTerminalShortcutLabel ?? undefined}
              splitVerticalShortcutLabel={splitTerminalVerticalShortcutLabel ?? undefined}
              newShortcutLabel={newTerminalShortcutLabel ?? undefined}
              closeShortcutLabel={closeTerminalShortcutLabel ?? undefined}
              keybindings={keybindings}
              onAddTerminalContext={addTerminalContextToDraftStable}
              onAskBtwTerminalContext={canStartSideChat ? askTerminalContextInBtwStable : undefined}
            />
          </PrismuxStageFrame>
        ) : (
          <div
            ref={mainCanvasStageRef}
            style={stageWidthStyle}
            className="relative flex min-h-0 min-w-0 flex-1 flex-col"
          >
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-row">
              {chatStageInnerContent}
            </div>
            {embedded ? null : (
              <ChatTerminalDrawers
                activeThreadKey={activeThreadKey}
                activeTerminalOpen={Boolean(terminalUiState.terminalOpen)}
                composerHeight={composerReservedHeight}
                launchContext={activeTerminalLaunchContext ?? null}
                splitShortcutLabel={splitTerminalShortcutLabel ?? undefined}
                splitVerticalShortcutLabel={splitTerminalVerticalShortcutLabel ?? undefined}
                newShortcutLabel={newTerminalShortcutLabel ?? undefined}
                closeShortcutLabel={closeTerminalShortcutLabel ?? undefined}
                keybindings={keybindings}
                onAddTerminalContext={addTerminalContextToDraftStable}
                onAskBtwTerminalContext={
                  canStartSideChat ? askTerminalContextInBtwStable : undefined
                }
              />
            )}
          </div>
        )}
      </div>

      {rightPanelPresent && activeThreadRef && ownsRightPanel ? (
        <ChatRightPanel
          sheet={shouldUsePlanSidebarSheet}
          workspaceLayoutElement={chatDraft.workspaceLayoutElement}
          widthStorageKey={`prismux:preview-panel-width:${activeThreadKey}`}
          sheetAnimationDurationMs={panelAnimationsActive ? panelAnimationDurationMs : 0}
          onCloseSheet={chatWorkspace.closePreviewPanelStable}
          open={rightPanelOpen}
          keybindings={keybindings}
          getShortcutContext={getShortcutContextStable}
          maximized={rightPanelMaximized}
          layoutControls={
            rightPanelOpen ? (
              <div className="mr-px flex items-center gap-1">
                <RightPanelMaximizeControl
                  maximized={rightPanelMaximized}
                  onToggle={toggleRightPanelMaximizedStable}
                />
                {panelToggleControls}
              </div>
            ) : null
          }
          surfaces={chatProject.renderedRightPanelSurfaces}
          environmentId={activeThreadRef.environmentId}
          activeSurfaceId={renderedRightPanelSurface?.id ?? null}
          pendingSurfaceIds={pendingFileSurfaceIds}
          previewSessions={activePreviewState.sessions}
          desktopByTabId={activePreviewState.desktopByTabId}
          previewRuntimeTabId={chatProject.resolvePreviewRuntimeTabId}
          terminalLabelsById={chatSession.activeTerminalLabelsById}
          onActivate={chatWorkspace.activateRightPanelSurfaceStable}
          onCloseSurface={closeRightPanelSurfaceStable}
          onOpenInMainView={chatSideThread.openSurfaceInMainView}
          onRenameDevice={(surfaceId, title) => {
            if (activeThreadRef)
              useRightPanelStore.getState().renameDevice(activeThreadRef, surfaceId, title);
          }}
          onCloseOtherSurfaces={chatPanels.closeOtherRightPanelSurfacesStable}
          onCloseSurfacesToRight={chatPanels.closeRightPanelSurfacesToRightStable}
          onCloseAllSurfaces={chatPanels.closeAllRightPanelSurfacesStable}
          onMoveSurface={chatWorkspace.moveRightPanelSurfaceStable}
          onCopyFilePath={copyRightPanelFilePathStable}
          onAddBrowser={() => createBrowserSurface()}
          onAddBrowserInProfile={chatWorkspace.createBrowserSurfaceStable}
          onDuplicateBrowser={chatWorkspace.duplicateBrowserSurfaceStable}
          onAddTerminal={addTerminalSurfaceStable}
          onAddDiff={chatWorkspace.addDiffSurfaceStable}
          onAddFiles={addFilesSurfaceStable}
          onAddSessionAssets={chatWorkspace.addSessionAssetsSurfaceStable}
          onAddPullRequest={chatWorkspace.addPullRequestSurfaceStable}
          onAddPullRequests={addPullRequestsSurfaceStable}
          onAddDevice={chatWorkspace.addDeviceSurfaceStable}
          onAddWallpaper={chatWorkspace.addWallpaperSurfaceStable}
          onAddSideChat={chatSideThread.openSideChatSurfaceStable}
          browserAvailable={canOperatePreview && browserAvailable}
          terminalAvailable={activeProject !== null && canOperateTerminal}
          diffAvailable={isServerThread && diffAvailable}
          filesAvailable={activeProject !== null}
          sessionAssetsAvailable={activeThreadRef !== null}
          pullRequestAvailable={activeThreadRef !== null}
          pullRequestsAvailable={activeThreadRef !== null}
          deviceAvailable={activeThreadRef !== null}
          wallpaperAvailable={activeThreadRef !== null}
          sideChatAvailable={activeThreadRef !== null}
          sideChatDisabledReason={sideChatDisabledReason}
        >
          {rightPanelContent}
        </ChatRightPanel>
      ) : null}

      <RevertConfirmHost
        threadKey={routeThreadKey}
        environmentId={environmentId}
        taskFolderPath={chatTimeline.activeThreadWorktreePath}
        projection={serverProjection}
        worktreePath={activeThread?.worktreePath ?? null}
        onConfirm={chatSubmission.onConfirmRevertStable}
      />
      {ownsRightPanel ? <LinkPullRequestDialogHost /> : null}
      <ThreadVisitWatermark threadRef={routeThreadRef} />
      <ExpandedImageDialogHost threadKey={routeThreadKey} />
      {ownsGlobalSideEffects ? (
        <FloatingResourceWindowHost
          environmentId={activeThread.environmentId}
          threadRef={activeThreadRef}
          cwd={activeWorkspaceRoot}
          projectName={activeProject?.title ?? null}
          projectId={activeProject?.id}
          composerDraftTarget={composerDraftTarget}
          keybindings={keybindings}
          availableEditors={availableEditors}
          workspaceMutationId={workspaceMutationId}
          onDockUrl={(floatingWin) => {
            if (!activeThreadRef || !floatingWin.url) return;
            void openUrlInPreview({
              threadRef: activeThreadRef,
              url: floatingWin.url,
              openPreview: openFloatingPreviewUrl,
            });
          }}
        />
      ) : null}
    </div>
  );
  return (
    <FileMetadataThreadProvider
      threadRef={activeThreadRef}
      cwd={activeWorkspaceRoot}
      checkpoints={serverProjection?.checkpoints}
      checkpointScopes={serverProjection?.checkpointScopes}
    >
      {content}
    </FileMetadataThreadProvider>
  );
}
