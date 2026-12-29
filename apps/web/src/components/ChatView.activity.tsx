import { m } from "../i18n/messages";
import { thrownErrorMessage } from "@prismux/client-runtime/errors";
import { useGT, useMessages } from "gt-react";
import {
  deriveThreadPendingBackgroundTasks,
  deriveTimelineWorking,
  resolveFileAttachmentUrl,
  isCompactCommandMessage,
  makeThreadErrorSetter,
} from "./ChatView.logic";
import { useAttachmentPreviewHandoff } from "./chat/useAttachmentPreviewHandoff";
import { useStableCallback } from "../hooks/useStableCallback";
import { usePendingThreadRequests } from "./chat/usePendingThreadRequests";
import type { UsageLimitSourceSnapshots, ChatFileAttachment } from "@prismux/core-contracts";
import { useUsageLimitsPanel } from "./chat/useUsageLimitsPanel";
import { useWorktreeSetup } from "./chat/useWorktreeSetup";
import { threadCanSteer } from "@prismux/client-runtime/state/thread-workflows";
import { codexFeedbackMessage, isCompleteTurnItemRow } from "@prismux/client-runtime/state/threads";
import { parseScopedThreadKey } from "@prismux/client-runtime/environment";
import { useState } from "react";
import { shallow } from "zustand/vanilla/shallow";
import { useActiveThreadRef } from "../hooks/useActiveThreadRef";
import { deriveActiveWorkStartedAt, isLatestRunSettled } from "../session-logic";
import { useRightPanelStore } from "../rightPanelStore";
import { toastManager } from "./ui/toast";
import { diagnoseModelError } from "../prismux/errorDiagnostics";
import { useIncrementalTimelineEntries } from "../hooks/useIncrementalTimelineEntries";
import { useSessionCallTelemetry } from "./chat/useSessionCallTelemetry";
import { deriveLatestContextWindowSnapshot } from "@prismux/client-runtime/state/context-window";
import { readPreparedConnection } from "../state/session";
import { useLocalDispatchState } from "./chat/useLocalDispatchState";
import type { ChatViewProps } from "./ChatView.types";
import type { ChatRoute } from "./ChatView.route";
import type { ChatDraft } from "./ChatView.draft";
import type { ChatSession } from "./ChatView.thread";
import type { ChatProject } from "./ChatView.project";

export const EMPTY_USAGE_LIMIT_SOURCES: UsageLimitSourceSnapshots = [];

function useThreadErrorSetter({
  routeThreadRef,
  routeThreadKey,
  draftId,
  serverThread,
  setLocalServerErrorsByThreadKey,
  setLocalDraftErrorsByDraftId,
}: Omit<Parameters<typeof makeThreadErrorSetter>[0], "serverThreadRef"> & {
  serverThread: Parameters<typeof useActiveThreadRef>[0];
}) {
  const serverThreadRef = useActiveThreadRef(serverThread);
  return makeThreadErrorSetter({
    routeThreadRef,
    routeThreadKey,
    draftId,
    serverThreadRef,
    setLocalServerErrorsByThreadKey,
    setLocalDraftErrorsByDraftId,
  });
}

export type ChatActivity = ReturnType<typeof useChatActivity>;

/** 汇合待处理请求、用量、运行阶段和时间线数据。 */
export function useChatActivity({
  props,
  chatRoute,
  chatDraft,
  chatSession,
  chatProject,
}: {
  readonly props: ChatViewProps;
  readonly chatRoute: ChatRoute;
  readonly chatDraft: ChatDraft;
  readonly chatSession: ChatSession;
  readonly chatProject: ChatProject;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, threadId } = props;
  const {
    inSplitWorkspace,
    focusOwnPaneStable,
    draftId,
    routeThreadRef,
    routeThreadKey,
    createAttachmentAssetUrl,
    serverProjection,
    serverThread,
    promptRef,
    composerRef,
    composerDraftTarget,
    reportedModelSelection,
    activeProviderThread,
    activeThreadLiveTokenUsage,
    serverVisibleTurnItems,
  } = chatRoute;
  const {
    setComposerDraftPrompt,
    optimisticBlobPreviews,
    setHeldOptimisticUserMessages,
    optimisticState,
    optimisticUserMessages,
    feedbackSubmissions,
    setLocalDraftErrorsByDraftId,
    setLocalServerErrorsByThreadKey,
  } = chatDraft;
  const {
    isServerThread,
    activeThread,
    runlessWorkStartedAt,
    activeLatestRun,
    activeActivityRun,
    activeRuntime,
    threadError,
    activeThreadId,
    activeThreadRef,
    activeThreadKey,
  } = chatSession;
  const {
    serverConfig,
    providerStatuses,
    supportsQuestionAttachments,
    selectedProvider,
    activeProviderInstanceId,
    activeProviderStatus,
    activeUsageModel,
    phase,
  } = chatProject;

  // 异步错误需要保留发起时的路由归属，不能把旧请求的结果写到新会话。
  const setThreadError = useThreadErrorSetter({
    routeThreadRef,
    routeThreadKey,
    draftId,
    serverThread,
    setLocalServerErrorsByThreadKey,
    setLocalDraftErrorsByDraftId,
  });
  const {
    pendingApprovals,
    pendingUserInputs,
    activePendingApproval,
    activePendingUserInput,
    activePendingIsResponding,
    respondingRequestIds,
    onRespondToApproval: onRespondToApprovalStable,
    onDismissUserInput: onDismissUserInputStable,
    onSelectActivePendingUserInputOption: onSelectActivePendingUserInputOptionStable,
    onChangeActivePendingUserInputCustomAnswer,
    onAdvanceActivePendingUserInput,
    onAdvanceActivePendingUserInputStable,
    onPreviousActivePendingUserInputQuestion: onPreviousActivePendingUserInputQuestionStable,
  } = usePendingThreadRequests({
    environmentId,
    activeThreadId,
    serverProjection,
    supportsQuestionAttachments,
    composerDraftTarget,
    setComposerDraftPrompt,
    promptRef,
    composerRef,
    setThreadError,
  });
  const [heldApprovalRequestIds, setHeldApprovalRequestIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const onHeldRequestIdsChange = useStableCallback((requestIds: ReadonlySet<string>) => {
    setHeldApprovalRequestIds((current) => (shallow(current, requestIds) ? current : requestIds));
  });
  // Answering an approval or question on any client resumes quota spending, so include it in the key.
  const usageLimitsKey =
    activeProviderInstanceId === null || (isServerThread && activeThread === undefined)
      ? null
      : [
          routeThreadKey,
          activeProviderInstanceId,
          activeThread?.latestRun?.runId ?? "",
          activePendingApproval?.requestId ?? activePendingUserInput?.requestId ?? "",
        ].join(":");
  const {
    banner: usageLimitsBanner,
    offered: usageLimitsOffered,
    open: openUsageLimits,
    clearFor: clearUsageLimitsFor,
  } = useUsageLimitsPanel({
    environmentId,
    threadKey: routeThreadKey,
    panelKey: usageLimitsKey,
    providerInstanceId: activeProviderInstanceId,
    model: activeUsageModel,
    providerDriver: activeProviderStatus?.driver ?? null,
    providers: providerStatuses,
    sources: serverConfig?.usageLimitSources ?? EMPTY_USAGE_LIMIT_SOURCES,
  });
  const {
    beginLocalDispatch,
    resetLocalDispatch,
    localDispatchStartedAt,
    isPreparingWorktree: isLocallyPreparingWorktree,
    isSendBusy,
    backgroundSubmissionPending,
  } = useLocalDispatchState({
    environmentId,
    activeThread,
    activeLatestRun,
    latestUserMessageId:
      serverProjection?.messages.findLast((message) => message.role === "user")?.id ?? null,
    phase,
    activePendingApproval: activePendingApproval?.requestId ?? null,
    activePendingUserInput: activePendingUserInput?.requestId ?? null,
    threadError,
  });
  const optimisticCompactionMessage = optimisticUserMessages.at(-1);
  const latestServerUserItem = serverVisibleTurnItems.findLast(
    (row) => row.item.type === "user_message",
  )?.item;
  const compactRequestIsActive =
    (isSendBusy &&
      optimisticCompactionMessage !== undefined &&
      isCompactCommandMessage(optimisticCompactionMessage)) ||
    (latestServerUserItem?.type === "user_message" &&
      latestServerUserItem.text.trim().toLowerCase() === "/compact" &&
      latestServerUserItem.attachments.length === 0 &&
      latestServerUserItem.runId === activeActivityRun?.runId &&
      !isLatestRunSettled(activeActivityRun, activeRuntime));
  const compactionSettled = serverVisibleTurnItems.some(
    ({ item }) =>
      item.type === "compaction" &&
      item.runId === activeActivityRun?.runId &&
      (item.status === "completed" ||
        item.status === "failed" ||
        item.status === "interrupted" ||
        item.status === "cancelled"),
  );
  const compactionRunning = serverVisibleTurnItems.some(
    ({ item }) =>
      item.type === "compaction" &&
      item.runId !== null &&
      item.runId === activeRuntime?.activeRunId &&
      item.status === "running",
  );
  const compactCommandIsActive = compactRequestIsActive && !compactionSettled;
  const isCompacting =
    (isSendBusy || phase === "connecting" || phase === "running") &&
    (compactionRunning || compactCommandIsActive);
  const canSteer = threadCanSteer(serverProjection, {
    compactCommandIsActive,
    compactionRunning,
    activeRunId: activeRuntime?.activeRunId,
  });
  const isWorking = deriveTimelineWorking({
    phase,
    isSendBusy,
    isCompacting,
    runlessWorkStartedAt,
  });
  const activeContextWindow = deriveLatestContextWindowSnapshot(
    serverVisibleTurnItems ?? [],
    activeThreadLiveTokenUsage,
    activeProviderThread,
  );
  const pendingBackgroundTasks = deriveThreadPendingBackgroundTasks(serverProjection);
  const activeWorkStartedAt =
    deriveActiveWorkStartedAt(activeActivityRun, activeRuntime, localDispatchStartedAt) ??
    runlessWorkStartedAt;
  useSessionCallTelemetry({
    threadId: activeThreadId ?? threadId,
    provider: selectedProvider ?? null,
    model: reportedModelSelection?.model ?? activeThread?.modelSelection?.model ?? null,
    serverProjection,
    activeContextWindow,
    providerStatuses,
    isWorking,
    activeWorkStartedAt,
  });
  const activeRunPreparing = activeActivityRun?.status === "preparing";
  const sendQueuesBehindSetup =
    isServerThread && (activeRunPreparing || activeActivityRun?.status === "starting");
  const [setupQueueSendThreadKey, setSetupQueueSendThreadKey] = useState<string | null>(null);
  const downloadFileAttachment = async (attachment: ChatFileAttachment) => {
    const connection = readPreparedConnection(environmentId);
    if (!connection) {
      const diagnosed = diagnoseModelError("The environment is not connected.");
      toastManager.add({
        type: "error",
        title: diagnosed.titleZh,
        description: diagnosed.diagnosisZh,
      });
      return;
    }

    try {
      const url = await resolveFileAttachmentUrl({
        attachment,
        environmentId,
        httpBaseUrl: connection.httpBaseUrl,
        createAssetUrl: createAttachmentAssetUrl,
      });
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = attachment.name;
      anchor.click();
    } catch (error) {
      const rawError = thrownErrorMessage(error, m) ?? gt("The attachment is unavailable.");
      const diagnosed = diagnoseModelError(rawError);
      toastManager.add({
        type: "error",
        title: gt("Could not download {name}: {reason}", {
          name: attachment.name,
          reason: diagnosed.titleZh,
        }),
        description: diagnosed.diagnosisZh,
        data: {
          expandableLabels: {
            expand: gt("Show original error"),
            collapse: gt("Hide original error"),
          },
          expandableContent: (
            <pre className="whitespace-pre-wrap break-words font-mono text-2xs leading-relaxed">
              {diagnosed.formattedRawError}
            </pre>
          ),
        },
      });
    }
  };
  const downloadFileAttachmentStable = useStableCallback(downloadFileAttachment);
  const openFileAttachment = (attachment: ChatFileAttachment) => {
    if (activeThreadRef) {
      if (inSplitWorkspace) focusOwnPaneStable();
      useRightPanelStore.getState().openAttachment(activeThreadRef, attachment);
      return;
    }
  };
  const openFileAttachmentStable = useStableCallback(openFileAttachment);
  const { timelineAttachmentUrlById } = useAttachmentPreviewHandoff({
    environmentId,
    threadId,
    serverVisibleTurnItems,
    handoff: optimisticState.handoff,
    blobPreviews: optimisticBlobPreviews,
    setOptimisticUserMessages: setHeldOptimisticUserMessages,
  });
  const anchoredTimelineMessages = feedbackSubmissions.flatMap((submission) =>
    submission.status === "interrupted"
      ? []
      : [
          { ...codexFeedbackMessage(submission, "user", messages), runId: null },
          { ...codexFeedbackMessage(submission, "assistant", messages), runId: null },
        ],
  );
  const timelineEntriesInput = {
    optimisticMessages: optimisticUserMessages,
    anchoredMessages: anchoredTimelineMessages,
    attachmentUrlById: timelineAttachmentUrlById,
    ...(serverProjection === null
      ? {}
      : {
          attempts: serverProjection.attempts,
          nodes: serverProjection.nodes,
          plans: serverProjection.plans,
        }),
  };
  // The structure has no assistant or reasoning text, so those rows stay out of
  // ChatView's own entries (anchoring, rewind, prompt history); ThreadTimeline
  // renders every row from the live turn items.
  const serverTimelineRows = serverVisibleTurnItems.filter(isCompleteTurnItemRow);
  const hasStreamedTimelineRows =
    isServerThread && serverTimelineRows.length !== serverVisibleTurnItems.length;
  const serverTimelineEntries = useIncrementalTimelineEntries(activeThreadKey, {
    ...timelineEntriesInput,
    visibleTurnItems: serverTimelineRows,
  });
  const draftTimelineEntries = optimisticUserMessages.map(
    (message) =>
      ({
        id: message.id,
        kind: "message",
        createdAt: message.createdAt,
        message,
      }) as const,
  );
  const timelineEntries = isServerThread ? serverTimelineEntries : draftTimelineEntries;
  const timelineMessages = timelineEntries.flatMap((entry) =>
    entry.kind === "message" ? [entry.message] : [],
  );
  const timelineEmpty = timelineEntries.length === 0 && !hasStreamedTimelineRows;
  const displayedTimelineKey = activeThreadKey ?? routeThreadKey;
  const displayedThreadRef = parseScopedThreadKey(displayedTimelineKey);
  const {
    worktreeSetup,
    isPreparingWorktree,
    blocksSend: worktreeSetupBlocksSend,
    retryableRunIds: retryableWorkspacePreparationRunIds,
    begin: beginWorktreeSetup,
    cancel: cancelWorktreeSetup,
    retryPreparation: onRetryWorkspacePreparationStable,
    openSetupTerminal: onOpenWorktreeSetupTerminal,
  } = useWorktreeSetup({
    routeThreadRef,
    ownerKey: draftId ?? routeThreadKey,
    activeThread,
    threadRef: activeThreadRef,
    serverProjection,
    activityRun: activeActivityRun,
    localPreparing: isLocallyPreparingWorktree,
    sendQueuesBehindSetup,
    // Include optimistic sends to retire the row before the server echo.
    followUpSent: timelineMessages.filter((message) => message.role === "user").length > 1,
  });
  const onCancelWorktreeSetupStable = useStableCallback(() => void cancelWorktreeSetup());

  return {
    setThreadError,
    pendingApprovals,
    pendingUserInputs,
    activePendingApproval,
    activePendingUserInput,
    activePendingIsResponding,
    respondingRequestIds,
    onRespondToApprovalStable,
    onDismissUserInputStable,
    onSelectActivePendingUserInputOptionStable,
    onChangeActivePendingUserInputCustomAnswer,
    onAdvanceActivePendingUserInput,
    onAdvanceActivePendingUserInputStable,
    onPreviousActivePendingUserInputQuestionStable,
    heldApprovalRequestIds,
    onHeldRequestIdsChange,
    usageLimitsKey,
    usageLimitsBanner,
    usageLimitsOffered,
    openUsageLimits,
    clearUsageLimitsFor,
    beginLocalDispatch,
    resetLocalDispatch,
    isSendBusy,
    backgroundSubmissionPending,
    isCompacting,
    canSteer,
    isWorking,
    activeContextWindow,
    pendingBackgroundTasks,
    activeWorkStartedAt,
    sendQueuesBehindSetup,
    setupQueueSendThreadKey,
    setSetupQueueSendThreadKey,
    downloadFileAttachmentStable,
    openFileAttachmentStable,
    timelineEntriesInput,
    draftTimelineEntries,
    timelineEntries,
    timelineMessages,
    timelineEmpty,
    displayedTimelineKey,
    displayedThreadRef,
    worktreeSetup,
    isPreparingWorktree,
    worktreeSetupBlocksSend,
    retryableWorkspacePreparationRunIds,
    beginWorktreeSetup,
    cancelWorktreeSetup,
    onRetryWorkspacePreparationStable,
    onOpenWorktreeSetupTerminal,
    onCancelWorktreeSetupStable,
  };
}
