import { useGT, useMessages } from "gt-react";
import { queuedRunEditBlockedReason } from "@prismux/client-runtime/queued-run-edit";
import { useTimelineRewind } from "./chat/useTimelineRewind";
import { useComposerSend } from "./chat/useComposerSend";
import { useComposerResume } from "./chat/useComposerResume";
import { useStableCallback } from "../hooks/useStableCallback";
import type { PreviewAnnotationPayload } from "@prismux/core-contracts";
import { getUserQueuedThreadRuns } from "@prismux/client-runtime/state/thread-workflows";
import { HandoffRow } from "./chat/V2LifecycleRow";
import { scopeThreadRef } from "@prismux/client-runtime/environment";
import { useEffect, useRef } from "react";
import { GuestPendingMessages } from "./chat/GuestShareControls";
import { formatShortcutLabelsForCommand } from "../keybindings";
import { stackedThreadToast, toastManager } from "./ui/toast";
import {
  isSameSidebarThreadRef,
  useSidebarPendingFileDropStore,
} from "../sidebarPendingFileDropStore";
import { type ComposerImageAttachment, useComposerDraftStore } from "../composerDraftStore";
import {
  resolveProviderSkillsForCwd,
  resolveProviderSlashCommandsForCwd,
} from "@prismux/client-runtime/providerSkills";
import { readThreadVisibleTurnItems } from "../state/entities";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import { openExpandedImagePreview } from "./chat/ExpandedImageDialog";
import { isBtwSideThread } from "./chat/btwMode";
import type { ExpandedImagePreview } from "./chat/ExpandedImagePreview";
import {
  dismissProviderStatusBannerForSession,
  pushNonBlockingProviderWarningToast,
} from "./chat/ProviderStatusBanner";
import { QueuedRunsControl } from "./chat/QueuedRunsControl";
import {
  buildPrismuxFreshCompactionPrompt,
  resolveCompactExecutionStrategy,
} from "./chat/compaction.logic";
import { ThreadNow } from "./chat/ThreadNow";
import type { ChatViewProps } from "./ChatView.types";
import type { ChatRoute } from "./ChatView.route";
import type { ChatDraft } from "./ChatView.draft";
import type { ChatSession } from "./ChatView.thread";
import type { ChatProject } from "./ChatView.project";
import type { ChatActivity } from "./ChatView.activity";
import type { ChatTimeline } from "./ChatView.timeline";
import type { ChatPlans } from "./ChatView.plans";
import type { ChatPanels } from "./ChatView.actions";
import type { ChatWorkspace } from "./ChatView.workspace";
import type { ChatControls } from "./ChatView.controls";
import type { ChatSideThread } from "./ChatView.sideChat";

export type ChatSubmission = ReturnType<typeof useChatSubmission>;

/** 衔接发送、恢复、回滚、压缩、排队和本地重发。 */
export function useChatSubmission({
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
  readonly chatWorkspace: ChatWorkspace;
  readonly chatControls: ChatControls;
  readonly chatSideThread: ChatSideThread;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, threadId } = props;
  const {
    draftId,
    routeThreadRef,
    routeThreadKey,
    currentRouteThreadKeyRef,
    setThreadInteractionMode,
    draftThread,
    routeThreadDetailRef,
    serverProjection,
    promptRef,
    composerRef,
    queuedRunEdit,
    composerDraftTarget,
    threadDetailLoading,
    delayedThreadSyncPhase,
    clientSettingsHydrated,
    timestampFormat,
    navigate,
  } = chatRoute;
  const {
    setDraftThreadContext,
    composerImagesRef,
    composerFilesRef,
    composerTerminalContextsRef,
    optimisticBlobPreviews,
    optimisticUserMessages,
    setOptimisticUserMessages,
    workLocallyResendDraftId,
    setWorkLocallyResendDraftId,
    setFeedbackSubmissionsByThreadKey,
    feedbackUploading,
    isRevertingCheckpoint,
    sendInFlightRef,
    feedbackUploadsInFlightRef,
  } = chatDraft;
  const {
    isServerThread,
    activeThread,
    hasHeldQueuedRuns,
    resumableRunId,
    canResume,
    runtimeMode,
    isLocalDraftThread,
    activeThreadId,
    activeMessageCount,
    activeThreadKey,
  } = chatSession;
  const {
    panelAnimationsActive,
    panelAnimationDurationMs,
    activeProject,
    activeProjectDefaultModelSelection,
    handleNewThreadInActiveProject,
    activeEnvironmentUnavailable,
    activeEnvironmentUnavailableLabel,
    activeProjectIsScratch,
    logicalProjectEnvironments,
    linkCheckoutPullRequest,
    gitCwd,
    providerStatuses,
    providerInstanceEntries,
    selectedProviderEntry,
    selectedProvider,
    activeProviderStatus,
    supportsConversationRollback,
    phase,
  } = chatProject;
  const {
    setThreadError,
    pendingApprovals,
    pendingUserInputs,
    activePendingUserInput,
    respondingRequestIds,
    onRespondToApprovalStable,
    onAdvanceActivePendingUserInput,
    usageLimitsKey,
    usageLimitsOffered,
    openUsageLimits,
    clearUsageLimitsFor,
    beginLocalDispatch,
    resetLocalDispatch,
    isSendBusy,
    sendQueuesBehindSetup,
    setSetupQueueSendThreadKey,
    openFileAttachmentStable,
    timelineMessages,
    worktreeSetup,
    beginWorktreeSetup,
    cancelWorktreeSetup,
  } = chatActivity;
  const {
    setDockedDraftHeroThreadKey,
    isDraftHeroState,
    captureDraftHeroComposerRect,
    keybindings,
    manualCompactionProviderAvailable,
    providerStatusDismissalKey,
    nonBlockingProviderStatus,
    isGitRepo,
  } = chatTimeline;
  const { needsLoadBalancing, loadBalancing, refreshBeforeSend, readPendingEnvironmentChange } =
    chatPlans;
  const {
    queuedRunsControlRef,
    persistThreadSettingsForNextTurn,
    timelineLiveFollowEnabled,
    scrollToEnd,
    anchorNewTurn,
  } = chatPanels;
  const {
    activeThreadBranch,
    startFromOrigin,
    sendEnvMode,
    worktreeRepositories,
    localCheckoutBranchMismatch,
    attentionNow,
    workNow,
    childInputNow,
    goalNow,
    onOpenRelatedThreadStable,
    sendStandaloneCommand,
    threadStatusLine,
    openProviderSetupStable,
  } = chatWorkspace;
  const {
    pendingHandoff,
    freshContextCapable,
    compactDisabled,
    resumeCompactionTokens,
    keepFullHistory,
    setKeepFullHistory,
    freshSessionCommandAvailable,
  } = chatControls;
  const { sideChat, sideChatDisabledReason, sendSideChatStable } = chatSideThread;

  const { onConfirmRevertStable, onForkFromRunStable, onRevertTimelineTurnStable } =
    useTimelineRewind({
      environmentId,
      routeThreadRef,
      routeThreadKey,
      currentRouteThreadKeyRef,
      serverProjection,
      activeThread,
      timelineMessages,
      phase,
      isSendBusy,
      isRevertingCheckpoint,
      supportsConversationRollback,
      activeEnvironmentUnavailable,
      activeEnvironmentUnavailableLabel,
      promptRef,
      composerRef,
      composerDraftTarget,
      setThreadError,
    });
  const onActivatePlanMode = () => {
    if (activeThread && isBtwSideThread(activeThread)) return;
    if (composerDraftTarget) {
      useComposerDraftStore.getState().setInteractionMode(composerDraftTarget, "plan");
    }
    if (isServerThread && activeThreadId !== null && activeThread?.interactionMode !== "plan") {
      void setThreadInteractionMode({
        environmentId,
        input: {
          threadId: activeThreadId,
          interactionMode: "plan",
        },
      });
    }
    toastManager.add(
      stackedThreadToast({
        type: "info",
        title: gt("Plan mode activated"),
        description: gt(
          "Your next message starts a read-only investigation. Review the plan before implementation begins.",
        ),
      }),
    );
  };
  const onActivatePlanModeStable = useStableCallback(onActivatePlanMode);
  const onCompactContext = (instructions?: string) => {
    if (compactDisabled) return;
    const trimmedInstructions = instructions?.trim() ?? "";
    const strategy = resolveCompactExecutionStrategy({
      driverKind: selectedProvider,
      nativeCompactionAvailable: manualCompactionProviderAvailable,
      freshContextAvailable: freshContextCapable,
    });
    if (strategy === "native-bare") {
      if (trimmedInstructions.length > 0) {
        toastManager.add({
          type: "info",
          title: gt("Running standard native context compaction"),
          description: gt(
            "This driver's native compaction API does not accept custom focus instructions; running standard /compact instead.",
          ),
        });
      }
      void sendStandaloneCommand("/compact", gt("Failed to compact context."));
      return;
    }
    if (strategy === "native-with-instructions") {
      const commandText =
        trimmedInstructions.length > 0 ? `/compact ${trimmedInstructions}` : "/compact";
      void sendStandaloneCommand(commandText, gt("Failed to compact context."));
      return;
    }
    if (strategy === "prismux-fresh-context") {
      const liveVisibleItems = routeThreadDetailRef
        ? readThreadVisibleTurnItems(routeThreadDetailRef).map((entry) => entry.item)
        : [];
      const digestPrompt = buildPrismuxFreshCompactionPrompt({
        items: liveVisibleItems,
        instructions: trimmedInstructions || undefined,
      });
      void sendStandaloneCommand(digestPrompt, gt("Failed to compact context."), {
        freshContext: true,
      });
    }
  };
  const onComposerCompactContextStable = useStableCallback(onCompactContext);

  // Route non-blocking provider warnings into the 6s bottom-right notification center.
  const pushedProviderWarningKeyRef = useRef<string | null>(null);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- forwards non-blocking provider warnings to the unified bottom-right toast center
  useEffect(() => {
    if (!nonBlockingProviderStatus || !providerStatusDismissalKey) {
      pushedProviderWarningKeyRef.current = null;
      return;
    }
    if (pushedProviderWarningKeyRef.current === providerStatusDismissalKey) return;
    pushedProviderWarningKeyRef.current = providerStatusDismissalKey;
    pushNonBlockingProviderWarningToast({
      dismissalKey: providerStatusDismissalKey,
      status: nonBlockingProviderStatus,
      onOpenProviderSetup: openProviderSetupStable,
      onDismiss: () => dismissProviderStatusBannerForSession(providerStatusDismissalKey),
      resolve: messages,
    });
  }, [messages, nonBlockingProviderStatus, openProviderSetupStable, providerStatusDismissalKey]);
  const { onResume, isResuming } = useComposerResume({
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    activeThread,
    resumableRunId,
    hasHeldQueuedRuns,
    canResume,
    isSendBusy,
    isRevertingCheckpoint,
    threadDetailLoading,
    activeEnvironmentUnavailable,
    runtimeMode,
    localCheckoutBranchMismatch,
    composerRef,
    persistThreadSettingsForNextTurn,
    clearUsageLimitsFor,
    scrollToEnd,
    setThreadError,
  });
  const { onSend, captureDetachedSend } = useComposerSend({
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    draftThread,
    activeThread,
    activeThreadKey,
    activeThreadBranch,
    activeProject,
    activeProjectIsScratch,
    activeProjectDefaultModelSelection,
    activeMessageCount,
    isServerThread,
    isLocalDraftThread,
    isGitRepo,
    phase,
    runtimeMode,
    sendEnvMode,
    worktreeRepositories,
    startFromOrigin,
    localCheckoutBranchMismatch,
    logicalProjectEnvironments,
    providerInstanceEntries,
    composerRef,
    composerDraftTarget,
    promptRef,
    composerImagesRef,
    composerFilesRef,
    composerTerminalContextsRef,
    feedbackUploadsInFlightRef,
    queuedRunEdit,
    isRevertingCheckpoint,
    threadDetailLoading,
    activeEnvironmentUnavailable,
    isSendBusy,
    sendQueuesBehindSetup,
    isDraftHeroState,
    panelAnimationsActive,
    panelAnimationDurationMs,
    keepFullHistory,
    freshSessionAvailable: freshSessionCommandAvailable,
    resumeCompactionTokens,
    usageLimitsKey,
    usageLimitsOffered,
    openUsageLimits,
    clearUsageLimitsFor,
    needsLoadBalancing,
    loadBalancing,
    refreshBeforeSend,
    readPendingEnvironmentChange,
    pendingApprovals,
    respondingRequestIds,
    activePendingUserInput,
    onAdvanceActivePendingUserInput,
    onRespondToApproval: onRespondToApprovalStable,
    beginLocalDispatch,
    resetLocalDispatch,
    beginWorktreeSetup,
    captureDraftHeroComposerRect,
    setDockedDraftHeroThreadKey,
    setSetupQueueSendThreadKey,
    setOptimisticUserMessages,
    optimisticBlobPreviews: {
      track: (message) => optimisticBlobPreviews.track(threadId, message),
      release: (message) => optimisticBlobPreviews.release(threadId, message),
    },
    setFeedbackSubmissionsByThreadKey,
    setThreadError,
    setKeepFullHistory,
    anchorNewTurn,
    onSideChat: sideChat.available ? sendSideChatStable : undefined,
    sideChatDisabledReason,
    compactDisabled,
    onCompactContext: onComposerCompactContextStable,
    onActivatePlanMode: onActivatePlanModeStable,
    selectedProviderDisplayName: selectedProviderEntry?.displayName,
    selectedProviderSlashCommands: activeProviderStatus
      ? resolveProviderSlashCommandsForCwd(activeProviderStatus, gitCwd)
      : [],
    selectedProviderSkills: activeProviderStatus
      ? resolveProviderSkillsForCwd(activeProviderStatus, gitCwd)
      : [],
    handleNewThreadInActiveProject,
    persistThreadSettingsForNextTurn,
    linkCheckoutPullRequest,
  });

  const onWorktreeSetupWorkLocally = () => {
    if (!worktreeSetup || worktreeSetup.phase !== "running" || !draftId) {
      return;
    }
    void cancelWorktreeSetup().then((cancelled) => {
      if (cancelled) setWorkLocallyResendDraftId(draftId);
    });
  };
  const onWorktreeSetupWorkLocallyStable = useStableCallback(onWorktreeSetupWorkLocally);
  const onComposerSendStable = useStableCallback(onSend);
  const sendPreviewAnnotation = (
    annotation: PreviewAnnotationPayload,
    image: ComposerImageAttachment | null,
  ) => {
    void onSend(undefined, "auto", "foreground", { annotation, image });
  };
  const sendPreviewAnnotationStable = useStableCallback(sendPreviewAnnotation);
  const onComposerResumeStable = useStableCallback(onResume);
  // Read from the projection the footer renders, so the scroll below sees the new message.
  const pendingGuestMessageIds =
    serverProjection?.thread.guestShare?.messages.flatMap((message) =>
      message.status === "pending" ? [message.id] : [],
    ) ?? [];
  const pendingGuestMessageCount = pendingGuestMessageIds.length;
  const pendingGuestMessageKey = pendingGuestMessageIds.join(",");
  const previousPendingGuestMessagesRef = useRef({
    threadKey: routeThreadKey,
    key: pendingGuestMessageKey,
  });
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- scrolls the timeline list to the end when a new pending guest message joins its footer
  useEffect(() => {
    const previous = previousPendingGuestMessagesRef.current;
    previousPendingGuestMessagesRef.current = {
      threadKey: routeThreadKey,
      key: pendingGuestMessageKey,
    };
    // Opening another thread is not a new message; its own scroll position wins.
    if (previous.threadKey !== routeThreadKey) return;
    // Pending guest messages sit in the list footer, which the list does not follow on its own.
    // The follow flag reflects the owner's position before the footer grew; a live measure may not.
    // Any new id counts, even when another one was resolved in the same update.
    const previousIds = new Set(previous.key.split(","));
    const hasNewMessage = pendingGuestMessageKey
      .split(",")
      .some((id) => id !== "" && !previousIds.has(id));
    if (hasNewMessage && timelineLiveFollowEnabled) scrollToEnd(true);
  }, [routeThreadKey, pendingGuestMessageKey, timelineLiveFollowEnabled, scrollToEnd]);
  const onExpandTimelineImage = (preview: ExpandedImagePreview) => {
    openExpandedImagePreview(routeThreadKey, preview);
  };
  const onExpandTimelineImageStable = useStableCallback(onExpandTimelineImage);
  const queuedRunsControl =
    isServerThread && activeThread ? (
      <>
        <QueuedRunsControl
          ref={queuedRunsControlRef}
          steerShortcutLabel={formatShortcutLabelsForCommand(
            keybindings,
            "thread.steerQueuedMessage",
            {
              context: { terminalFocus: false },
            },
          )}
          editShortcutLabel={formatShortcutLabelsForCommand(
            keybindings,
            "thread.editQueuedMessage",
            {
              context: { composerFocus: true },
            },
          )}
          environmentId={activeThread.environmentId}
          threadId={activeThread.id}
          optimisticMessages={optimisticUserMessages}
          editingRunId={queuedRunEdit.editingRunId}
          editBlockedReason={queuedRunEditBlockedReason(
            { openQuestionCount: pendingUserInputs.length },
            messages,
          )}
          onEditQueuedRun={queuedRunEdit.beginEdit}
          onCancelEdit={queuedRunEdit.cancelEdit}
          timestampFormat={timestampFormat}
          onOpenThread={onOpenRelatedThreadStable}
          onImageExpand={onExpandTimelineImageStable}
        />
      </>
    ) : null;
  const resendAfterWorkLocally = () => {
    setWorkLocallyResendDraftId(null);
    void onComposerSendStable();
  };
  const resendAfterWorkLocallyStable = useStableCallback(resendAfterWorkLocally);
  const workLocallyResendReady =
    workLocallyResendDraftId !== null &&
    workLocallyResendDraftId === draftId &&
    isLocalDraftThread &&
    !isSendBusy &&
    !isRevertingCheckpoint &&
    !threadDetailLoading &&
    clientSettingsHydrated &&
    !needsLoadBalancing &&
    !activeEnvironmentUnavailable &&
    !activePendingUserInput &&
    !feedbackUploading;
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- switches the draft to local mode, then resends the waiting message once sending is idle
  useEffect(() => {
    if (
      !workLocallyResendReady ||
      sendInFlightRef.current ||
      feedbackUploadsInFlightRef.current.has(routeThreadKey)
    ) {
      return;
    }
    if (sendEnvMode !== "local") {
      setDraftThreadContext(composerDraftTarget, { envMode: "local", startFromOrigin: false });
      return;
    }
    resendAfterWorkLocallyStable();
  }, [
    composerDraftTarget,
    feedbackUploadsInFlightRef,
    resendAfterWorkLocallyStable,
    sendInFlightRef,
    routeThreadKey,
    sendEnvMode,
    setDraftThreadContext,
    workLocallyResendReady,
  ]);

  const shownThreadSyncPhase = activeEnvironmentUnavailable ? null : delayedThreadSyncPhase;
  const hasThreadNow =
    attentionNow !== null || workNow !== null || goalNow !== null || shownThreadSyncPhase !== null;
  const queuedRunCount = serverProjection ? getUserQueuedThreadRuns(serverProjection).length : 0;
  // The queue control is mounted for every server thread but joins the footer only while it shows
  // something, by its own rule: an optimistic message stops counting once the server has it.
  const hasQueuedTurns =
    queuedRunCount > 0 ||
    optimisticUserMessages.some(
      (message) =>
        message.inputIntent === "queued_turn" &&
        !serverProjection?.messages.some((committed) => committed.id === message.id),
    );
  const scrollToEndSummary =
    [
      childInputNow?.waitingLabel ?? null,
      queuedRunCount === 0
        ? null
        : gt("{count, plural, one {{count} queued} other {{count} queued}}", {
            count: queuedRunCount,
          }),
    ]
      .filter((part) => part !== null)
      .join(" · ") || null;
  // The end of the timeline holds the thread's present turn status & guest messages awaiting you;
  // queued user messages stay pinned directly above the composer so scrolling never hides them.
  const timelineFooter =
    pendingHandoff === null &&
    !hasThreadNow &&
    threadStatusLine === null &&
    pendingGuestMessageCount === 0 ? null : (
      <>
        {pendingHandoff === null ? null : (
          <div className="chat-content-lane">
            <HandoffRow
              environmentId={environmentId}
              endpoints={pendingHandoff}
              providers={providerStatuses}
              pending
            />
          </div>
        )}
        <ThreadNow
          key={routeThreadKey}
          attention={attentionNow}
          work={workNow}
          syncPhase={shownThreadSyncPhase}
          goal={goalNow}
        />
        {threadStatusLine}
        {pendingGuestMessageCount > 0 && isServerThread && activeThread ? (
          <GuestPendingMessages
            threadRef={scopeThreadRef(activeThread.environmentId, activeThread.id)}
            onImageExpand={onExpandTimelineImageStable}
            onFileOpen={openFileAttachmentStable}
          />
        ) : null}
      </>
    );

  const pendingSidebarFileDrops = useSidebarPendingFileDropStore((state) => state.pending);
  const consumePendingFileDrop = useSidebarPendingFileDropStore(
    (state) => state.consumePendingFileDrop,
  );
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- hands pending sidebar file drops to the composer's imperative API once it mounts
  useEffect(() => {
    if (pendingSidebarFileDrops.length === 0) return;
    if (
      typeof composerDraftTarget === "string" ||
      !pendingSidebarFileDrops.some((drop) =>
        isSameSidebarThreadRef(composerDraftTarget, drop.threadRef),
      )
    ) {
      return;
    }
    if (!activeThread) return;
    if (!composerRef.current) {
      const raf = window.requestAnimationFrame(() => {
        if (!composerRef.current || typeof composerDraftTarget === "string") return;
        const files = consumePendingFileDrop(composerDraftTarget);
        if (files !== null) composerRef.current?.addDroppedFiles(files);
      });
      return () => window.cancelAnimationFrame(raf);
    }
    const files = consumePendingFileDrop(composerDraftTarget);
    if (files !== null) composerRef.current.addDroppedFiles(files);
  }, [
    activeThread,
    composerDraftTarget,
    composerRef,
    consumePendingFileDrop,
    pendingSidebarFileDrops,
  ]);

  const addDroppedFilesToComposer = useStableCallback(
    (files: Parameters<ChatComposerHandle["addDroppedFiles"]>[0]) =>
      composerRef.current?.addDroppedFiles(files),
  );
  const addDroppedFoldersToComposer = useStableCallback(
    (folders: Parameters<ChatComposerHandle["addDroppedFolders"]>[0]) =>
      composerRef.current?.addDroppedFolders(folders),
  );
  const openChiefSettingsStable = useStableCallback(() => {
    void navigate({ to: "/settings/memory" as never });
  });

  return {
    onConfirmRevertStable,
    onForkFromRunStable,
    onRevertTimelineTurnStable,
    onComposerCompactContextStable,
    isResuming,
    captureDetachedSend,
    onWorktreeSetupWorkLocallyStable,
    onComposerSendStable,
    sendPreviewAnnotationStable,
    onComposerResumeStable,
    onExpandTimelineImageStable,
    queuedRunsControl,
    hasQueuedTurns,
    scrollToEndSummary,
    timelineFooter,
    addDroppedFilesToComposer,
    addDroppedFoldersToComposer,
    openChiefSettingsStable,
  };
}
