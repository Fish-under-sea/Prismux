import { useMessages } from "gt-react";
import { configuredHostedAppUrl } from "../hostedPairing";
import { useComposerSelection } from "./chat/useComposerSelection";
import { useThreadLifecycle } from "./chat/useThreadLifecycle";
import { useRightPanelActions } from "./chat/useRightPanelActions";
import { useStableCallback } from "../hooks/useStableCallback";
import { resolveWorktreeRepositorySelection } from "@prismux/client-runtime/state/thread-repositories";
import { resolveThreadReferenceCopyTarget } from "@prismux/client-runtime/thread-reference";
import { useState } from "react";
import { copyThreadReference } from "../lib/copyThreadReference";
import { useRightPanelStore } from "../rightPanelStore";
import { threadPullRequestPanelTarget } from "./pullRequest/pullRequestDetail.logic";
import { useWorktreeRepositoryChoices } from "../hooks/useWorktreeRepositoryChoices";
import { useRememberedWorktreeRepositories } from "../worktreeRepositoryChoiceStore";
import { useOpenPanelPullRequestUrl } from "../hooks/useOpenPanelPullRequestUrl";
import type { DraftThreadEnvMode } from "../composerDraftStore";
import { resolveEffectiveEnvMode, resolveLocalCheckoutBranchMismatch } from "./BranchToolbar.logic";
import { resolveSendEnvMode } from "./ChatView.logic";
import type { ThreadStructure } from "@prismux/client-runtime/state/shell";
import type { ChatViewProps } from "./ChatView.types";
import type { ChatRoute } from "./ChatView.route";
import type { ChatDraft } from "./ChatView.draft";
import type { ChatSession } from "./ChatView.thread";
import type { ChatProject } from "./ChatView.project";
import type { ChatActivity } from "./ChatView.activity";
import type { ChatTimeline } from "./ChatView.timeline";
import type { ChatPlans } from "./ChatView.plans";
import type { ChatPanels } from "./ChatView.actions";

const EMPTY_TURN_ITEMS: ThreadStructure["turnItems"] = [];

export type ChatWorkspace = ReturnType<typeof useChatWorkspace>;

/** 处理工作区选择、分支和当前会话的生命周期。 */
export function useChatWorkspace({
  props,
  chatRoute,
  chatDraft,
  chatSession,
  chatProject,
  chatActivity,
  chatTimeline,
  chatPlans,
  chatPanels,
}: {
  readonly props: ChatViewProps;
  readonly chatRoute: ChatRoute;
  readonly chatDraft: ChatDraft;
  readonly chatSession: ChatSession;
  readonly chatProject: ChatProject;
  readonly chatActivity: ChatActivity;
  readonly chatTimeline: ChatTimeline;
  readonly chatPlans: ChatPlans;
  readonly chatPanels: ChatPanels;
}) {
  const messages = useMessages();
  const { environmentId, threadId, onDiffPanelOpen } = props;
  const {
    embedded,
    inSplitWorkspace,
    currentPaneId,
    isPaneFocused,
    focusOwnPaneStable,
    canOperateThread,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftThread,
    routeThreadDetailRef,
    serverProjection,
    composerRef,
    composerDraftTarget,
    settings,
    clientSettingsHydrated,
  } = chatRoute;
  const {
    setOptimisticUserMessages,
    pendingServerThreadEnvModeEntry,
    setPendingServerThreadEnvModeEntry,
    pendingServerThreadBranchEntry,
    setPendingServerThreadBranchEntry,
    pendingServerThreadStartFromOriginByThreadId,
    setPendingServerThreadStartFromOriginByThreadId,
    sendInFlightRef,
    multipleModelSelections,
  } = chatDraft;
  const {
    nowMinute,
    isServerThread,
    activeThread,
    supportsProviderSwitchingViaHandoff,
    activeRuntime,
    runtimeMode,
    isLocalDraftThread,
    activeThreadId,
    activeMessageCount,
    activeThreadRef,
    activeThreadKey,
    browserAvailable,
    activeThreadShell,
  } = chatSession;
  const {
    diffOpen,
    activeRightPanelSurface,
    activePreviewState,
    previewPanelOpen,
    rightPanelOpen,
    canMaximizeRightPanel,
    rightPanelMaximized,
    activeProject,
    activeProjectSettings,
    serverConfig,
    gitCwd,
    providerStatuses,
    lockedProvider,
    supportsPullRequests,
    envLocked,
    phase,
  } = chatProject;
  const {
    setThreadError,
    activePendingApproval,
    activePendingUserInput,
    clearUsageLimitsFor,
    beginLocalDispatch,
    resetLocalDispatch,
    isWorking,
    pendingBackgroundTasks,
    isPreparingWorktree,
  } = chatActivity;
  const { gitStatusQuery, activeProjectCwd, isGitRepo, diffAvailable } = chatTimeline;
  const { scheduleComposerFocusStable } = chatPlans;
  const {
    canOperatePreview,
    threadPanelPresentation,
    visiblePullRequests,
    linkedItemsSurfaceAvailable,
    deviceState,
    deviceStateLoaded,
    linkedThreadPullRequest,
    closeRightPanelSurface,
    persistThreadSettingsForNextTurn,
    scrollToEnd,
  } = chatPanels;

  // Promotion drops draftId while a send may still be dispatching, so key by thread.
  const [localDispatchThreadId, setLocalDispatchThreadId] = useState(threadId);
  if (localDispatchThreadId !== threadId) {
    setLocalDispatchThreadId(threadId);
    resetLocalDispatch();
  }

  const activeWorktreePath = activeThread?.worktreePath ?? null;
  const derivedEnvMode: DraftThreadEnvMode = resolveEffectiveEnvMode({
    activeWorktreePath,
    hasServerThread: isServerThread,
    draftThreadEnvMode: isLocalDraftThread ? draftThread?.envMode : undefined,
    preparingWorktree: isPreparingWorktree,
  });
  const canOverrideServerThreadEnvMode = Boolean(
    isServerThread &&
    activeThread &&
    activeMessageCount === 0 &&
    activeThread.worktreePath === null &&
    !envLocked,
  );
  if (
    !canOverrideServerThreadEnvMode &&
    (pendingServerThreadEnvModeEntry !== null || pendingServerThreadBranchEntry !== null)
  ) {
    setPendingServerThreadEnvModeEntry(null);
    setPendingServerThreadBranchEntry(null);
  }
  const pendingServerThreadEnvMode =
    pendingServerThreadEnvModeEntry !== null &&
    pendingServerThreadEnvModeEntry.threadId === activeThread?.id
      ? pendingServerThreadEnvModeEntry.mode
      : null;
  const pendingServerThreadBranchEntryForThread =
    pendingServerThreadBranchEntry?.threadId === activeThread?.id
      ? pendingServerThreadBranchEntry
      : null;
  const setPendingServerThreadBranch = (branch: string | null) => {
    if (activeThread) setPendingServerThreadBranchEntry({ threadId: activeThread.id, branch });
  };
  const envMode: DraftThreadEnvMode = canOverrideServerThreadEnvMode
    ? (pendingServerThreadEnvMode ?? draftThread?.envMode ?? derivedEnvMode)
    : derivedEnvMode;
  const activeThreadBranch =
    canOverrideServerThreadEnvMode && pendingServerThreadBranchEntryForThread !== null
      ? pendingServerThreadBranchEntryForThread.branch
      : (activeThread?.branch ?? null);
  const startFromOrigin = isLocalDraftThread
    ? (draftThread?.startFromOrigin ?? false)
    : canOverrideServerThreadEnvMode
      ? (pendingServerThreadStartFromOriginByThreadId[activeThread?.id ?? ""] ??
        activeProjectSettings.settings.newWorktreesStartFromOrigin)
      : false;
  const worktreeRepositoryChoices = useWorktreeRepositoryChoices(activeProject);
  const rememberedWorktreeRepositories = useRememberedWorktreeRepositories(activeProject ?? null);
  const sendEnvMode = resolveSendEnvMode({
    requestedEnvMode: envMode,
    isGitRepo,
    tracksGitRepositories: worktreeRepositoryChoices.tracksGitRepositories,
  });
  // Only a new thread's draft holds a choice; anything else leaves it to the server's default.
  const worktreeRepositories = resolveWorktreeRepositorySelection({
    choices: worktreeRepositoryChoices.choices,
    chosen: isLocalDraftThread
      ? (draftThread?.worktreeRepositories ?? rememberedWorktreeRepositories)
      : undefined,
  }).strategyRepositories;
  const localCheckoutBranchMismatch = isServerThread
    ? resolveLocalCheckoutBranchMismatch({
        effectiveEnvMode: envMode,
        activeWorktreePath,
        activeThreadBranch,
        currentGitBranch: gitStatusQuery.data?.refName ?? null,
      })
    : null;
  const openPanelPullRequestUrl = useOpenPanelPullRequestUrl(activeThreadRef);
  const activeThreadReferenceCopyTarget =
    activeThreadRef === null || !isServerThread
      ? null
      : resolveThreadReferenceCopyTarget(
          {
            threadRef: activeThreadRef,
            title: activeThread?.title ?? "",
            openPanelPullRequestUrl,
            pullRequests: activeThread?.pullRequests,
            linkedPullRequestUrl: linkedThreadPullRequest?.url ?? null,
            hostedAppUrl: configuredHostedAppUrl(),
          },
          messages,
        );
  const copyActiveThreadReference = () => {
    if (activeThreadReferenceCopyTarget === null) return;
    void copyThreadReference(activeThreadReferenceCopyTarget);
  };
  const pullRequestPanelTarget = activeThread
    ? threadPullRequestPanelTarget({
        projectId: activeThread.projectId,
        pullRequests: visiblePullRequests,
        linkedPullRequest: linkedThreadPullRequest,
        branchPullRequest: activeThreadShell?.branchPullRequest ?? activeThread.branchPullRequest,
      })
    : null;
  const {
    activateRightPanelSurfaceStable,
    addDeviceSurfaceStable,
    addWallpaperSurfaceStable,
    openExtensionsSidebarStable,
    addDiffSurfaceStable,
    addFilesSurfaceStable,
    addPullRequestSurfaceStable,
    addPullRequestsSurfaceStable,
    closePreviewPanelStable,
    copyRightPanelFilePathStable,
    createBrowserSurface,
    createBrowserSurfaceStable,
    duplicateBrowserSurfaceStable,
    moveRightPanelSurfaceStable,
    onOpenToolDiffStable,
    onOpenTurnDiffStable,
    openChangesFromThreadPanelStable,
    openFileSurfaceStable,
    toggleRightPanelMaximizedStable,
    toggleRightPanelStable,
    toggleThreadPanelStable,
    toggleWallpaperSurfaceStable,
    shortcuts: rightPanelShortcuts,
  } = useRightPanelActions({
    activeThreadRef,
    activeProject,
    activeRightPanelSurface,
    activePreviewState,
    deviceState,
    deviceStateLoaded,
    pullRequestPanelTarget,
    threadPanelPresentation,
    isServerThread,
    embedded: embedded || (inSplitWorkspace && !isPaneFocused),
    paneId: currentPaneId,
    inSplit: inSplitWorkspace,
    onBeforeRightPanelAction: inSplitWorkspace ? focusOwnPaneStable : undefined,
    diffAvailable,
    browserAvailable,
    canOperatePreview,
    diffOpen,
    previewPanelOpen,
    rightPanelOpen,
    canMaximizeRightPanel,
    rightPanelMaximized,
    supportsPullRequests,
    pullRequestsSurfaceAvailable: linkedItemsSurfaceAvailable,
    gitCwd,
    activeProjectCwd,
    onDiffPanelOpen,
    closeRightPanelSurface,
  });
  const addSessionAssetsSurfaceStable = useStableCallback(() => {
    if (!activeThreadRef) return;
    if (inSplitWorkspace) focusOwnPaneStable();
    useRightPanelStore.getState().openSessionAssets(activeThreadRef);
  });
  const {
    activeBranchMismatchKey,
    attentionNow,
    workNow,
    childInputNow,
    goalNow,
    handleSwitchCheckoutToThread,
    handleSwitchCheckoutToThreadStable,
    isRestoringThreadBranch,
    onOpenRelatedThreadStable,
    sendStandaloneCommand,
    setBranchMismatchDismissTick,
    showBranchMismatchBanner,
    threadStatusLine,
    shortcuts: threadLifecycleShortcuts,
  } = useThreadLifecycle({
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    canOperateThread,
    clientSettingsHydrated,
    activeThread,
    activeThreadId,
    activeThreadRef,
    threadDetailRef: routeThreadDetailRef,
    activeThreadKey,
    activeThreadShell,
    activeProjectCwd,
    serverConfig,
    runtimeMode,
    isWorking,
    // A waiting run is checkpoint drain; Stop there reaches its background work.
    runIsLive: (isWorking && activeRuntime?.status !== "waiting") || phase === "connecting",
    pendingBackgroundTasks,
    turnItems: serverProjection?.turnItems ?? EMPTY_TURN_ITEMS,
    activePendingApproval,
    activePendingUserInput,
    localCheckoutBranchMismatch,
    gitStatusQuery,
    nowMinute,
    composerRef,
    composerDraftTarget,
    sendInFlightRef,
    setOptimisticUserMessages,
    setThreadError,
    clearUsageLimitsFor,
    beginLocalDispatch,
    resetLocalDispatch,
    scrollToEnd,
    persistThreadSettingsForNextTurn,
  });

  const {
    getModelDisabledReason,
    handleRuntimeModeChangeStable,
    onEnvModeChangeStable,
    onProviderModelSelectStable,
    onStartFromOriginChange,
    openProviderSetupStable,
  } = useComposerSelection({
    environmentId,
    composerDraftTarget,
    draftThread,
    activeThread,
    activeRuntime,
    activeProjectSettings,
    settings,
    providerStatuses,
    lockedProvider,
    supportsProviderSwitchingViaHandoff,
    multipleModelSelections,
    runtimeMode,
    isLocalDraftThread,
    canOverrideServerThreadEnvMode,
    setPendingServerThreadEnvModeEntry,
    setPendingServerThreadStartFromOriginByThreadId,
    scheduleComposerFocus: scheduleComposerFocusStable,
  });

  return {
    canOverrideServerThreadEnvMode,
    setPendingServerThreadBranch,
    envMode,
    activeThreadBranch,
    startFromOrigin,
    worktreeRepositoryChoices,
    sendEnvMode,
    worktreeRepositories,
    localCheckoutBranchMismatch,
    copyActiveThreadReference,
    activateRightPanelSurfaceStable,
    addDeviceSurfaceStable,
    addWallpaperSurfaceStable,
    openExtensionsSidebarStable,
    addDiffSurfaceStable,
    addFilesSurfaceStable,
    addPullRequestSurfaceStable,
    addPullRequestsSurfaceStable,
    closePreviewPanelStable,
    copyRightPanelFilePathStable,
    createBrowserSurface,
    createBrowserSurfaceStable,
    duplicateBrowserSurfaceStable,
    moveRightPanelSurfaceStable,
    onOpenToolDiffStable,
    onOpenTurnDiffStable,
    openChangesFromThreadPanelStable,
    openFileSurfaceStable,
    toggleRightPanelMaximizedStable,
    toggleRightPanelStable,
    toggleThreadPanelStable,
    toggleWallpaperSurfaceStable,
    rightPanelShortcuts,
    addSessionAssetsSurfaceStable,
    activeBranchMismatchKey,
    attentionNow,
    workNow,
    childInputNow,
    goalNow,
    handleSwitchCheckoutToThread,
    handleSwitchCheckoutToThreadStable,
    isRestoringThreadBranch,
    onOpenRelatedThreadStable,
    sendStandaloneCommand,
    setBranchMismatchDismissTick,
    showBranchMismatchBanner,
    threadStatusLine,
    threadLifecycleShortcuts,
    getModelDisabledReason,
    handleRuntimeModeChangeStable,
    onEnvModeChangeStable,
    onProviderModelSelectStable,
    onStartFromOriginChange,
    openProviderSetupStable,
  };
}
