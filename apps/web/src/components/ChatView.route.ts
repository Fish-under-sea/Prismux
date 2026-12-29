import {
  presentThreadShellFromProjection,
  deriveCommittedServerUserMessageIds,
} from "./ChatView.logic";
import { useQueuedRunEdit } from "./chat/useQueuedRunEdit";
import { useStableCallback } from "../hooks/useStableCallback";
import { useWorkspaceSplitPane } from "./workspace/WorkspaceTopbarPortalContext";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  type ScopedThreadRef,
} from "@prismux/core-contracts";
import { deriveReportedModelSelection } from "@prismux/client-runtime/state/thread-execution";
import { shouldShowLoadEarlierControl } from "@prismux/client-runtime/state/threads";
import { scopedThreadKey, scopeThreadRef } from "@prismux/client-runtime/environment";
import { useLayoutEffect, useRef } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useClientSettingsHydrated, useEnvironmentSettings } from "../hooks/useSettings";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useComposerDraftStore, type DraftId } from "../composerDraftStore";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "../state/threads";
import {
  useEnvironmentProviders,
  useEnvironments,
  usePrimaryEnvironment,
} from "../state/environments";
import {
  resolveThreadDetailRef,
  useQuietThreadProjection,
  useThreadUpdatedAt,
  useThreadLastVisitedAt,
  useQuietThreadVisibleTurnItems,
  useThreadError,
  useThreadStatus,
  useThreadHistory,
  useQuietThreadShell,
} from "../state/entities";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import { previewEnvironment } from "../state/preview";
import type { MessagesTimelineHistoryControls } from "./chat/MessagesTimeline";
import { resolveThreadSyncPhase } from "../threadSync";
import { latestProviderTurnTokenUsage } from "@prismux/client-runtime/state/context-window";
import { useComposerHandleContext } from "../composerHandleContext";
import { assetEnvironment } from "../state/assets";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { useDelayedStatus } from "../hooks/useDelayedStatus";
import type { ChatViewProps } from "./ChatView.types";

export type ChatRoute = ReturnType<typeof useChatRoute>;

/** 解析路由、分屏归属、会话投影与历史记录订阅。 */
export function useChatRoute(props: ChatViewProps) {
  const {
    environmentId,
    threadId,
    routeKind,
    embedded: parentPanel,
    splitPane: splitPaneProp,
  } = props;

  const embedded = parentPanel !== undefined;
  const splitPaneContext = useWorkspaceSplitPane();
  const inSplitWorkspace = !embedded && (splitPaneProp !== undefined || splitPaneContext.inSplit);
  const currentPaneId = embedded
    ? null
    : (splitPaneProp?.paneId ?? splitPaneContext.paneId ?? null);
  const isPaneFocused = embedded
    ? false
    : (splitPaneProp?.isFocused ?? splitPaneContext.isFocused ?? true);
  const focusOwnPaneStable = useStableCallback(() => {
    if (splitPaneProp) {
      splitPaneProp.onFocusPane();
    } else if (currentPaneId) {
      splitPaneContext.onFocusPane?.(currentPaneId);
    }
  });
  // Single-pane views own ChatRightPanel + topbar controls directly; split panes delegate to the
  // unified workspace-level split right sidebar dock while keeping per-pane overview & telemetry.
  const ownsRightPanel = !embedded && !inSplitWorkspace;
  const ownsGlobalSideEffects = !embedded && (!inSplitWorkspace || isPaneFocused);
  const panelHostShell = useQuietThreadShell(parentPanel?.hostRef ?? null);
  const canOperateThread = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const draftId = routeKind === "draft" ? props.draftId : null;
  const handleNewThread = useNewThreadHandler();
  const routeThreadRef = scopeThreadRef(environmentId, threadId);
  const routeThreadKey = scopedThreadKey(routeThreadRef);
  const currentRouteThreadKeyRef = useRef<string | null>(routeThreadKey);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- publishes the committed route thread key to a ref that async handlers check before applying results
  useLayoutEffect(() => {
    currentRouteThreadKeyRef.current = routeThreadKey;
    return () => {
      currentRouteThreadKeyRef.current = null;
    };
  }, [routeThreadKey]);
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const setThreadRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const setThreadInteractionMode = useOrchestrationCommand(threadEnvironment.setInteractionMode, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const createAttachmentAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const interruptThreadTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const loadEarlierThreadHistory = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    label: "load earlier thread history",
    reportFailure: false,
  });
  const openFloatingPreviewUrl = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const primaryEnvironment = usePrimaryEnvironment();
  const environmentById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  const baseComposerDraftTarget: ScopedThreadRef | DraftId =
    routeKind === "server" ? routeThreadRef : props.draftId;
  const draftThread = useComposerDraftStore((store) =>
    routeKind === "server"
      ? store.getDraftSessionByRef(routeThreadRef)
      : draftId
        ? store.getDraftSession(draftId)
        : null,
  );
  const serverThreadShell = useQuietThreadShell(routeThreadRef);
  const routeThreadDetailRef = resolveThreadDetailRef(routeThreadRef, {
    shellExists: serverThreadShell !== null,
    waitForShell: draftThread !== null,
  });
  const serverThreadProjection = useQuietThreadProjection(routeThreadDetailRef);
  const serverProjection = serverThreadProjection?.projection ?? null;
  // Only the shell-less fallback needs these; with a shell, the shell carries them.
  const fallbackDetailRef = serverThreadShell === null ? routeThreadDetailRef : null;
  const fallbackUpdatedAt = useThreadUpdatedAt(fallbackDetailRef);
  const fallbackLastVisitedAt = useThreadLastVisitedAt(fallbackDetailRef);
  const serverThread =
    serverThreadShell !== null || serverProjection === null || fallbackUpdatedAt === null
      ? serverThreadShell
      : presentThreadShellFromProjection(environmentId, threadId, serverProjection, {
          updatedAt: fallbackUpdatedAt,
          lastVisitedAt: fallbackLastVisitedAt,
        });
  const promptRef = useRef("");
  const localComposerRef = useRef<ChatComposerHandle | null>(null);
  const composerRef = useComposerHandleContext() ?? localComposerRef;
  const queuedRunEdit = useQueuedRunEdit({
    environmentId,
    routeThreadRef,
    threadDraftTarget: baseComposerDraftTarget,
    activeThreadId: serverThread !== null || draftThread !== null ? threadId : null,
    serverProjection,
    promptRef,
    composerRef,
  });
  const composerDraftTarget = queuedRunEdit.draftTarget;
  const reportedModelSelection = serverProjection
    ? deriveReportedModelSelection(serverProjection)
    : null;
  const threadStatus = useThreadStatus(routeThreadDetailRef);
  const threadSyncError = useThreadError(routeThreadDetailRef);
  const threadSyncPhase = resolveThreadSyncPhase({
    detailExists: serverProjection !== null,
    shellExists: serverThread !== null,
    status: threadStatus,
    hasError: threadSyncError !== null,
  });
  const threadDetailLoading = threadSyncPhase === "loading";
  // Held back briefly, so a quick sync does not flash a status line at the end of the timeline.
  const delayedThreadSyncPhase = useDelayedStatus(routeThreadKey, threadSyncPhase);
  const activeProviderThread = serverProjection?.providerThreads.find(
    (thread) => thread.id === serverProjection.thread.activeProviderThreadId,
  );
  const activeThreadLiveTokenUsage = latestProviderTurnTokenUsage(
    serverProjection?.providerTurns ?? [],
    serverProjection,
    activeProviderThread,
  );
  const serverVisibleTurnItems = useQuietThreadVisibleTurnItems(routeThreadDetailRef);
  const serverThreadHistory = useThreadHistory(routeThreadDetailRef);
  const threadHistoryControls = (() => {
    if (routeThreadDetailRef === null || !shouldShowLoadEarlierControl(serverThreadHistory)) {
      return undefined;
    }
    return {
      hasMoreHistory: serverThreadHistory.hasMoreHistory,
      loading: serverThreadHistory.loading,
      error: serverThreadHistory.error,
      onLoadEarlier: (throughEntryId) => {
        void loadEarlierThreadHistory({
          environmentId: routeThreadDetailRef.environmentId,
          input: {
            threadId: routeThreadDetailRef.threadId,
            ...(throughEntryId === undefined ? {} : { throughEntryId }),
          },
        });
      },
    };
  })() as MessagesTimelineHistoryControls | undefined;
  const committedServerMessageIds = deriveCommittedServerUserMessageIds(serverVisibleTurnItems);
  // Queued messages have no turn item until starting, so cancellation must retire their optimistic rows
  // separately.
  const serverAcknowledgedUserMessageIds = (() => {
    const ids = new Set(committedServerMessageIds);
    for (const message of serverProjection?.messages ?? []) {
      if (message.role === "user") ids.add(message.id);
    }
    return ids;
  })();
  const settings = useEnvironmentSettings(environmentId);
  const clientSettingsHydrated = useClientSettingsHydrated();
  const timestampFormat = settings.timestampFormat;
  const navigate = useNavigate();

  return {
    embedded,
    inSplitWorkspace,
    currentPaneId,
    isPaneFocused,
    focusOwnPaneStable,
    ownsRightPanel,
    ownsGlobalSideEffects,
    panelHostShell,
    canOperateThread,
    canOperateTerminal,
    draftId,
    handleNewThread,
    routeThreadRef,
    routeThreadKey,
    currentRouteThreadKeyRef,
    updateThreadMetadata,
    canWriteSourceControl,
    setThreadRuntimeMode,
    setThreadInteractionMode,
    startThreadTurn,
    createAttachmentAssetUrl,
    interruptThreadTurn,
    openFloatingPreviewUrl,
    environments,
    providersByEnvironment,
    primaryEnvironment,
    environmentById,
    draftThread,
    serverThreadShell,
    routeThreadDetailRef,
    serverProjection,
    serverThread,
    promptRef,
    composerRef,
    queuedRunEdit,
    composerDraftTarget,
    reportedModelSelection,
    threadStatus,
    threadSyncPhase,
    threadDetailLoading,
    delayedThreadSyncPhase,
    activeProviderThread,
    activeThreadLiveTokenUsage,
    serverVisibleTurnItems,
    serverThreadHistory,
    threadHistoryControls,
    committedServerMessageIds,
    serverAcknowledgedUserMessageIds,
    settings,
    clientSettingsHydrated,
    timestampFormat,
    navigate,
  };
}
