import { sourceControlClients } from "@prismux/client-runtime/source-control-clients";
import { useFocusComposerOnThreadOpen } from "./chat/useFocusComposerOnThreadOpen";
import { useChatTerminalActions } from "./chat/useChatTerminalActions";
import { useProjectScriptEditing } from "./chat/useProjectScriptEditing";
import { visibleThreadPullRequests } from "@prismux/core-shared/threadPullRequests";
import {
  AuthPreviewOperateScope,
  type ThreadId,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@prismux/core-contracts";
import { useEffect, useRef, useState } from "react";
import {
  mapAtomCommandResult,
  type AtomCommandResult,
} from "@prismux/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { useRightPanelStore } from "../rightPanelStore";
import { useThreadPreviewCanvasSource } from "./preview/ThreadPreviewMiniPlayer";
import { useDeviceState, useDeviceSupportEnabled } from "~/state/device";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { useEnvironmentScope } from "~/state/session";
import type { QueuedRunsControlHandle } from "./chat/QueuedRunsControl";
import { useThreadLinkedPullRequest } from "./pullRequest/useThreadLinkedPullRequest";
import { useProactivePanels } from "../hooks/useProactivePanels";
import { useRightPanelSurfaceClose } from "../hooks/useRightPanelSurfaceClose";
import {
  resolveThreadMetadataUpdateForNextTurn,
  shouldRefocusComposerOnWindowFocus,
} from "./ChatView.logic";
import { useChatComposerLayout } from "./ChatView.layout";
import { useTimelineFollow } from "./chat/useTimelineFollow";
import type { ChatViewProps } from "./ChatView.types";
import type { ChatRoute } from "./ChatView.route";
import type { ChatDraft } from "./ChatView.draft";
import type { ChatSession } from "./ChatView.thread";
import type { ChatProject } from "./ChatView.project";
import type { ChatActivity } from "./ChatView.activity";
import type { ChatTimeline } from "./ChatView.timeline";
import type { ChatPlans } from "./ChatView.plans";

const ignoreComposerFocus = () => {};

export type ChatPanels = ReturnType<typeof useChatPanels>;

/** 合并终端、预览和代码审查面板的操作，维护时间线跟随与窗口焦点。 */
export function useChatPanels({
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
}: {
  readonly props: ChatViewProps;
  readonly chatRoute: ChatRoute;
  readonly chatDraft: ChatDraft;
  readonly chatSession: ChatSession;
  readonly chatProject: ChatProject;
  readonly chatActivity: ChatActivity;
  readonly chatTimeline: ChatTimeline;
  readonly chatPlans: ChatPlans;
  readonly threadPanelInlineOpen: boolean;
  readonly isArenaCompetitorThread: boolean;
}) {
  const { environmentId, onDiffPanelOpen } = props;
  const {
    ownsRightPanel,
    ownsGlobalSideEffects,
    routeThreadRef,
    routeThreadKey,
    updateThreadMetadata,
    setThreadRuntimeMode,
    setThreadInteractionMode,
    serverProjection,
    serverThread,
    composerRef,
    threadStatus,
    threadDetailLoading,
    settings,
    clientSettingsHydrated,
  } = chatRoute;
  const {
    isMobileViewport,
    isCoarsePointer,
    workspaceLayoutElement,
    setTerminalUiLaunchContext,
    legendListRef,
    terminalUiState,
  } = chatDraft;
  const {
    isServerThread,
    activeThread,
    activeLatestRun,
    activeActivityRun,
    activeRuntime,
    activeThreadId,
    runningTerminalIds,
    activeServerOrderedTerminalIds,
    activeTerminalLabelsById,
    activeThreadRef,
    activeThreadKey,
    activeThreadShell,
  } = chatSession;
  const {
    setTimelineAnchor,
    timelineAnchorMessageId,
    shouldUsePlanSidebarSheet,
    activeRightPanelSurface,
    activePreviewMiniPlayer,
    panelTerminalIds,
    canReuseTerminal,
    previewMiniPlayerVisible,
    canMaximizeRightPanel,
    latestRunSettled,
    activeProject,
    activeProjectScripts,
    serverConfig,
    gitCwd,
    pullRequestsCapabilityKnown,
    supportsPullRequests,
  } = chatProject;
  const { setThreadError, timelineEntries } = chatActivity;
  const { turnDiffSummaries, gitStatusQuery } = chatTimeline;
  const { focusComposerStable } = chatPlans;

  const queuedRunsControlRef = useRef<QueuedRunsControlHandle>(null);

  const {
    activatePanelTerminalStable,
    addTerminalContextToDraftStable,
    addTerminalSurfaceStable,
    closePanelTerminalStable,
    lastInvokedScriptByProjectId,
    runProjectScriptStable,
    runShellCommandStable,
    setTerminalOpenStable,
    splitPanelTerminalStable,
    splitPanelTerminalVerticalStable,
    toggleTerminalVisibilityStable,
    shortcuts: terminalShortcuts,
  } = useChatTerminalActions({
    environmentId,
    composerRef,
    terminalUiState,
    activeThread,
    activeThreadId,
    activeThreadRef,
    activeProject,
    activeRightPanelSurface,
    runningTerminalIds,
    activeServerOrderedTerminalIds,
    activeTerminalLabelsById,
    panelTerminalIds,
    canReuseTerminal,
    gitCwd,
    setTerminalUiLaunchContext,
    setThreadError,
  });
  const {
    saveProjectScript: saveProjectScriptStable,
    updateProjectScript: updateProjectScriptStable,
    deleteProjectScript: deleteProjectScriptStable,
  } = useProjectScriptEditing({
    environmentId,
    project: activeProject,
    scripts: activeProjectScripts,
    settings,
  });
  const canOperatePreview = useEnvironmentScope(
    activeThreadRef?.environmentId ?? null,
    AuthPreviewOperateScope,
  );
  const shownPreviewMiniPlayer =
    activeThreadRef &&
    activePreviewMiniPlayer &&
    previewMiniPlayerVisible &&
    (activePreviewMiniPlayer.source.kind === "device" || canOperatePreview)
      ? activePreviewMiniPlayer
      : null;
  const canvasPreview = useThreadPreviewCanvasSource(activeThreadRef, shownPreviewMiniPlayer);
  // SessionOverviewPanel always mounts as a true floating top-right overlay inside the chat pane,
  // never displacing the timeline or degrading into an anchored popover.
  const threadPanelPresentation = "inline" as const;
  const threadPanelOpen = threadPanelInlineOpen;
  const supportsThreadPullRequests = serverConfig !== null;
  const visiblePullRequests = visibleThreadPullRequests(
    (activeThreadShell ?? activeThread)?.pullRequests ?? [],
  );
  const visiblePullRequestCount = visiblePullRequests.length;
  const pullRequestsSurfaceAvailable =
    isServerThread && supportsThreadPullRequests && visiblePullRequestCount > 0;
  const linkedItemsSurfaceAvailable =
    pullRequestsSurfaceAvailable ||
    (isServerThread && (activeThreadShell?.issues?.length ?? 0) > 0);
  const deviceSupportEnabled = useDeviceSupportEnabled(activeThreadRef?.environmentId ?? null);
  const { state: deviceState, loaded: deviceStateLoaded } = useDeviceState(
    deviceSupportEnabled ? (activeThreadRef?.environmentId ?? null) : null,
  );
  // The thread's own change request, placed against the project it belongs to. Without a
  // project there is nothing to resolve it against, so the caller falls back to the browser.
  const activeProjectRepository = sourceControlClients.repositorySelector(
    activeProject?.repositoryIdentity,
  );
  const {
    linked: linkedThreadPullRequest,
    linkedKey: linkedThreadPullRequestKey,
    hasDetail: hasLinkedPullRequestDetail,
  } = useThreadLinkedPullRequest({
    serverThreadRef: isServerThread ? activeThreadRef : null,
    environmentId: activeThreadRef?.environmentId ?? null,
    persisted: isServerThread
      ? (activeThreadShell?.linkedPullRequest ?? activeThread?.linkedPullRequest ?? null)
      : (activeThread?.linkedPullRequest ?? null),
    projectId: activeProject?.id ?? null,
    projectRepository: activeProjectRepository,
    threadBranch: activeThread?.branch ?? null,
    gitStatus: gitStatusQuery.data ?? null,
  });
  const proactivePullRequestsKey = pullRequestsSurfaceAvailable
    ? JSON.stringify(
        visiblePullRequests.map((link) => [link.host, link.repository, link.number]).sort(),
      )
    : linkedThreadPullRequestKey;
  const activeRunningTurnId = activeRuntime?.activeRunId ?? null;
  useProactivePanels({
    threadRef: isServerThread && ownsGlobalSideEffects ? activeThreadRef : null,
    enabled:
      settings.proactivePanelsEnabled &&
      !shouldUsePlanSidebarSheet &&
      ownsGlobalSideEffects &&
      !isArenaCompetitorThread,
    settingsHydrated: clientSettingsHydrated,
    threadDetailLoading,
    runningTurnId: activeRunningTurnId,
    latestRun: activeLatestRun,
    latestRunSettled,
    turnDiffSummaries,
    isGitRepo: gitStatusQuery.data?.isRepo,
    linkedPullRequest: linkedThreadPullRequest,
    hasLinkedPullRequestDetail,
    pullRequestsKey: proactivePullRequestsKey,
    pullRequestsCapabilityKnown,
    supportsPullRequests,
    pullRequestsSurfaceAvailable,
    visiblePullRequestCount,
    onDiffPanelOpen,
  });
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- consumes a pending maximize request from the right panel store once the panel can maximize
  useEffect(() => {
    if (!ownsRightPanel || !canMaximizeRightPanel) return;
    if (useRightPanelStore.getState().consumeMaximizeRequest(routeThreadRef)) {
      useRightPanelStore.getState().setMaximized(routeThreadRef, true);
    }
  }, [canMaximizeRightPanel, ownsRightPanel, routeThreadRef]);
  const {
    closeSurface: closeRightPanelSurface,
    closeOtherSurfaces: closeOtherRightPanelSurfacesStable,
    closeSurfacesToRight: closeRightPanelSurfacesToRightStable,
    closeAllSurfaces: closeAllRightPanelSurfacesStable,
  } = useRightPanelSurfaceClose({
    threadRef: activeThreadRef,
    terminalLabelsById: activeTerminalLabelsById,
  });
  const closeRightPanelSurfaceStable = closeRightPanelSurface;
  const persistThreadSettingsForNextTurn = async (input: {
    threadId: ThreadId;
    createdAt: string;
    branch?: string;
    runtimeMode: RuntimeMode;
    interactionMode: ProviderInteractionMode;
  }): Promise<AtomCommandResult<void, unknown>> => {
    if (!serverThread) {
      return AsyncResult.success(undefined);
    }

    let result: AtomCommandResult<void, unknown> = AsyncResult.success(undefined);
    const metadataUpdate = resolveThreadMetadataUpdateForNextTurn({
      currentModelSelection: serverThread.modelSelection,
      currentBranch: serverThread.branch,
      ...(input.branch ? { nextBranch: input.branch } : {}),
    });
    if (metadataUpdate) {
      result = mapAtomCommandResult(
        await updateThreadMetadata({
          environmentId,
          input: {
            threadId: input.threadId,
            ...metadataUpdate,
          },
        }),
        () => undefined,
      );
      if (result._tag === "Failure") {
        return result;
      }
    }

    if (input.runtimeMode !== serverThread.runtimeMode) {
      result = mapAtomCommandResult(
        await setThreadRuntimeMode({
          environmentId,
          input: {
            threadId: input.threadId,
            runtimeMode: input.runtimeMode,
            createdAt: input.createdAt,
          },
        }),
        () => undefined,
      );
      if (result._tag === "Failure") {
        return result;
      }
    }

    if (input.interactionMode !== serverThread.interactionMode) {
      result = mapAtomCommandResult(
        await setThreadInteractionMode({
          environmentId,
          input: {
            threadId: input.threadId,
            interactionMode: input.interactionMode,
            createdAt: input.createdAt,
          },
        }),
        () => undefined,
      );
    }
    return result;
  };

  const [composerTimelineInset, setComposerTimelineInset] = useState(0);
  const {
    showScrollToBottom,
    showScrollToTurnStart,
    timelineLiveFollowEnabled,
    timelineReadingHistory,
    onComposerPageScrollKeyDownStable,
    onComposerPageScrollKeyUpStable,
    onComposerPageScrollReleaseStable,
    scrollToCurrentTurnStart,
    scrollToEnd,
    onTimelineAnchorReadyStable,
    onTimelineAnchorSizeChangedStable,
    onTimelineFooterGrowStable,
    onIsAtEndChangeStable,
    anchorNewTurn,
    attachTimelineViewport,
    attachComposerOverlay: attachFollowComposerOverlay,
  } = useTimelineFollow({
    legendListRef,
    composerTimelineInset,
    routeThreadKey,
    activeThreadKey,
    isServerThread,
    serverProjection,
    threadStatus,
    activeActivityRun,
    activeRunningTurnId,
    timelineEntries,
    timelineAnchorMessageId,
    setTimelineAnchor,
  });

  const composerLayout = useChatComposerLayout({
    activeThreadKey,
    composerMounted: chatTimeline.composerMounted,
    isDraftHeroState: chatTimeline.isDraftHeroState,
    mainCanvasStageRef: chatPlans.mainCanvasStageRef,
    setComposerTimelineInset,
    showScrollToBottom,
  });

  useFocusComposerOnThreadOpen(
    activeThreadRef,
    workspaceLayoutElement,
    ownsGlobalSideEffects,
    terminalUiState.terminalOpen,
    isCoarsePointer ? ignoreComposerFocus : focusComposerStable,
  );

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- window focus listener that refocuses the composer after the window regains focus on a fine pointer
  useEffect(() => {
    if (
      !ownsGlobalSideEffects ||
      !activeThread?.id ||
      terminalUiState.terminalOpen ||
      isMobileViewport ||
      isCoarsePointer
    ) {
      return;
    }
    let frame: number | null = null;
    const onWindowFocus = () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      // Wait an extra frame after window focus so the composer treats focus as an expansion request.
      frame = window.requestAnimationFrame(() => {
        frame = window.requestAnimationFrame(() => {
          frame = null;
          if (document.querySelector("[data-mcp-app-fullscreen]") !== null) return;
          if (
            !isInSideChatPane(document.activeElement) &&
            shouldRefocusComposerOnWindowFocus(document.activeElement, document.getSelection())
          ) {
            focusComposerStable();
          }
        });
      });
    };
    window.addEventListener("focus", onWindowFocus);
    return () => {
      window.removeEventListener("focus", onWindowFocus);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [
    activeThread?.id,
    focusComposerStable,
    isCoarsePointer,
    isMobileViewport,
    ownsGlobalSideEffects,
    terminalUiState.terminalOpen,
  ]);

  return {
    queuedRunsControlRef,
    activatePanelTerminalStable,
    addTerminalContextToDraftStable,
    addTerminalSurfaceStable,
    closePanelTerminalStable,
    lastInvokedScriptByProjectId,
    runProjectScriptStable,
    runShellCommandStable,
    setTerminalOpenStable,
    splitPanelTerminalStable,
    splitPanelTerminalVerticalStable,
    toggleTerminalVisibilityStable,
    terminalShortcuts,
    saveProjectScriptStable,
    updateProjectScriptStable,
    deleteProjectScriptStable,
    canOperatePreview,
    shownPreviewMiniPlayer,
    canvasPreview,
    threadPanelPresentation,
    threadPanelOpen,
    visiblePullRequests,
    visiblePullRequestCount,
    pullRequestsSurfaceAvailable,
    linkedItemsSurfaceAvailable,
    deviceState,
    deviceStateLoaded,
    activeProjectRepository,
    linkedThreadPullRequest,
    activeRunningTurnId,
    closeRightPanelSurface,
    closeOtherRightPanelSurfacesStable,
    closeRightPanelSurfacesToRightStable,
    closeAllRightPanelSurfacesStable,
    closeRightPanelSurfaceStable,
    persistThreadSettingsForNextTurn,
    composerTimelineInset,
    ...composerLayout,
    showScrollToBottom,
    showScrollToTurnStart,
    timelineLiveFollowEnabled,
    timelineReadingHistory,
    onComposerPageScrollKeyDownStable,
    onComposerPageScrollKeyUpStable,
    onComposerPageScrollReleaseStable,
    scrollToCurrentTurnStart,
    scrollToEnd,
    onTimelineAnchorReadyStable,
    onTimelineAnchorSizeChangedStable,
    onTimelineFooterGrowStable,
    onIsAtEndChangeStable,
    anchorNewTurn,
    attachTimelineViewport,
    attachFollowComposerOverlay,
  };
}
