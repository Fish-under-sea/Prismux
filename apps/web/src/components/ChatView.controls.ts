import { useGT, useMessages } from "gt-react";
import { usePasteToFocusComposer } from "./chat/usePasteToFocusComposer";
import { closeThreadFind, openThreadFind, useThreadFindOpen } from "./chat/threadFindStore";
import { useUsageLimitRecoveryBannerItem } from "./chat/UsageLimitRecoveryBanner";
import { useStableCallback } from "../hooks/useStableCallback";
import { feedbackBannerItem } from "./chat/ComposerFeedback";
import { freshSessionBannerItem } from "./chat/ComposerFreshSession";
import { heldComposerSendBannerItem } from "./chat/ComposerHeldSendBanner";
import { armFreshSession, disarmFreshSession, useFreshSessionArmed } from "./chat/freshSessionArms";
import { cancelHeldComposerSend, useComposerSendHeld } from "./chat/preparingComposerImages";
import { useChatShortcuts } from "./chat/useChatShortcuts";
import { isChiefProtectedThread } from "./sidebar/sidebarWorkspaceGrouping";
import {
  ProviderInstanceId,
  type ServerProvider,
  type ScopedThreadRef,
  resolveIdleCompaction,
} from "@prismux/core-contracts";
import { deriveProviderExtensionStatuses } from "@prismux/client-runtime/state/thread-execution";
import { resolvePendingHandoff } from "@prismux/client-runtime/handoff";
import { scopedThreadKey } from "@prismux/client-runtime/environment";
import { projectScriptCwd } from "@prismux/core-shared/projectScripts";
import { useEffect, useState } from "react";
import { squashAtomCommandFailure } from "@prismux/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { isElectron } from "../env";
import { composerRequiresModifier } from "../composer-logic";
import { isEditableFocused } from "../lib/editableFocus";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { projectScriptIdFromCommand } from "~/projectScripts";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { isPreviewFocused } from "../lib/previewFocus";
import { getTerminalFocusOwner } from "../lib/terminalFocus";
import { composerTargetKey } from "../composerDraftStore";
import { resolveProviderSkillsForCwd } from "@prismux/client-runtime/providerSkills";
import { openBranchRestoreConfirm } from "./chat/ChatOverlayHosts";
import {
  buildBlockingProviderComposerBannerItem,
  dismissProviderStatusBannerForSession,
} from "./chat/ProviderStatusBanner";
import type { ComposerBannerStackItem } from "./chat/ComposerBannerStack";
import { modelFallbackBannerItem } from "./chat/ComposerUsageLimits";
import { shouldOfferResumeCompaction } from "@prismux/client-runtime/state/context-window";
import { dismissBranchMismatchForSession, hasCompactableConversation } from "./ChatView.logic";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { branchMismatchBannerItem, extensionStatusBannerItem } from "./chat/ThreadActivityBanners";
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

const EMPTY_PROVIDER_SKILLS: ServerProvider["skills"] = [];

export type ChatControls = ReturnType<typeof useChatControls>;

/** 汇集提示条、快捷键和会话查找操作。 */
export function useChatControls({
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
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, routeKind } = props;
  const {
    embedded,
    inSplitWorkspace,
    isPaneFocused,
    ownsGlobalSideEffects,
    canOperateThread,
    canOperateTerminal,
    routeThreadKey,
    updateThreadMetadata,
    canWriteSourceControl,
    draftThread,
    serverProjection,
    serverThread,
    promptRef,
    composerRef,
    queuedRunEdit,
    composerDraftTarget,
    threadDetailLoading,
    activeThreadLiveTokenUsage,
    serverVisibleTurnItems,
    serverThreadHistory,
    settings,
    timestampFormat,
  } = chatRoute;
  const {
    composerModelSelectionExplicit,
    composerSelectedModelSelection,
    composerHasNonPromptContent,
    branchToolbarRef,
    setFeedbackSubmissionsByThreadKey,
    feedbackSubmissions,
    feedbackUploading,
    isRevertingCheckpoint,
    workspaceLayoutElement,
    terminalUiLaunchContext,
    setTerminalUiLaunchContext,
    multipleModelSelections,
    terminalUiState,
  } = chatDraft;
  const {
    nowMinute,
    draftDefaultModelSelection,
    draftFallback,
    isServerThread,
    activeThread,
    serverRuntime,
    hasHeldQueuedRuns,
    activeThreadId,
    activeMessageCount,
    activeThreadRef,
    activeThreadKey,
    activeThreadShell,
    limitRecoveryRun,
  } = chatSession;
  const {
    activeRightPanelSurface,
    previewPanelOpen,
    rightPanelOpen,
    activeProject,
    activeProjectScripts,
    projectCloneBannerItem,
    activeEnvironmentUnavailable,
    logicalProjectEnvironments,
    serverConfig,
    gitCwd,
    providerStatuses,
    composerModelSelectionApplies,
    canChangeEnvironment,
    systemComposerBannerItems,
    providerInstanceEntries,
    selectedProvider,
    activeProviderInstanceId,
    activeProviderStatus,
    phase,
  } = chatProject;
  const {
    pendingApprovals,
    pendingUserInputs,
    activePendingApproval,
    usageLimitsBanner,
    isWorking,
    activeContextWindow,
    isPreparingWorktree,
  } = chatActivity;
  const {
    gitStatusAtom,
    keybindings,
    backgroundThread,
    scriptKeybindings,
    manualCompactionProviderAvailable,
    resumeCompactionPermanentlyDismissed,
    nativeResumeCompactionDismissed,
    dismissedFallbackWindow,
    setDismissedFallbackWindow,
    providerStatusDismissalKey,
    blockingProviderStatus,
    activeProjectCwd,
    activeThreadWorktreePath,
  } = chatTimeline;
  const {
    readPendingEnvironmentChange,
    onEnvironmentChangeStable,
    focusComposerStable,
    canInterruptRunningThread,
    onInterruptStable,
  } = chatPlans;
  const {
    composerOverlayElement,
    queuedRunsControlRef,
    runProjectScriptStable,
    terminalShortcuts,
    closeRightPanelSurface,
  } = chatPanels;
  const {
    localCheckoutBranchMismatch,
    copyActiveThreadReference,
    toggleRightPanelMaximizedStable,
    toggleRightPanelStable,
    rightPanelShortcuts,
    activeBranchMismatchKey,
    handleSwitchCheckoutToThread,
    isRestoringThreadBranch,
    setBranchMismatchDismissTick,
    showBranchMismatchBanner,
    threadLifecycleShortcuts,
    onProviderModelSelectStable,
    openProviderSetupStable,
  } = chatWorkspace;

  const activeThreadHasCompactableConversation = hasCompactableConversation({
    visibleTurnItems: serverVisibleTurnItems,
    hasMoreHistory: serverThreadHistory.hasMoreHistory,
    latestUserMessageAt: serverThread?.latestUserMessageAt ?? null,
  });
  const pendingHandoffSelection =
    (composerModelSelectionApplies ? composerSelectedModelSelection : null) ??
    activeThread?.modelSelection;
  const pendingHandoffSelectionUsable = providerInstanceEntries.some(
    (entry) =>
      entry.instanceId === pendingHandoffSelection?.instanceId &&
      entry.enabled &&
      entry.isAvailable,
  );
  const pendingHandoff = resolvePendingHandoff(
    serverProjection,
    pendingHandoffSelectionUsable ? pendingHandoffSelection : null,
    providerStatuses,
  );
  const freshContextCapable = serverConfig?.environment.capabilities.freshContext === true;
  const compactThreadUnavailable =
    !canOperateThread ||
    !activeThread ||
    !activeThreadHasCompactableConversation ||
    !activeProject ||
    !isServerThread ||
    (!manualCompactionProviderAvailable && !freshContextCapable) ||
    isWorking ||
    isRevertingCheckpoint ||
    threadDetailLoading ||
    isPreparingWorktree ||
    activeEnvironmentUnavailable ||
    feedbackUploading ||
    pendingApprovals.length > 0 ||
    pendingUserInputs.length > 0;
  const compactDisabled = compactThreadUnavailable;
  const freshSessionAvailable = activeMessageCount > 0 && freshContextCapable;
  const freshSessionArmed = useFreshSessionArmed(routeThreadKey);
  const freshSessionPending = freshSessionAvailable && freshSessionArmed;
  // The context window is the current conversation's, so neither a handoff destination nor
  // the fresh session armed by /clear inherits it.
  const resumeCompactionTokens =
    activeContextWindow &&
    pendingHandoff === null &&
    !freshSessionPending &&
    resolveIdleCompaction(
      settings,
      activeProviderInstanceId ?? ProviderInstanceId.make("claudeAgent"),
    ) !== "off" &&
    !resumeCompactionPermanentlyDismissed &&
    !nativeResumeCompactionDismissed &&
    !compactDisabled &&
    manualCompactionProviderAvailable &&
    !hasHeldQueuedRuns &&
    multipleModelSelections === null &&
    shouldOfferResumeCompaction({
      provider: selectedProvider,
      usedTokens: activeContextWindow.usedTokens,
      updatedAt: activeContextWindow.updatedAt,
      promptCacheTtlMs: activeThreadLiveTokenUsage?.promptCacheTtlMs,
      now: `${nowMinute}:00.000Z`,
    })
      ? activeContextWindow.usedTokens
      : null;
  const [fullHistoryThreadKeys, setFullHistoryThreadKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const keepFullHistory = fullHistoryThreadKeys.has(routeThreadKey);
  const setKeepFullHistory = (threadKey: string, keep: boolean) => {
    setFullHistoryThreadKeys((current) => {
      if (current.has(threadKey) === keep) return current;
      const next = new Set(current);
      if (keep) next.add(threadKey);
      else next.delete(threadKey);
      return next;
    });
  };
  // While a question or approval owns the composer, its text answers that, not the agent.
  const freshSessionCommandAvailable =
    freshSessionAvailable && activePendingApproval === null && pendingUserInputs.length === 0;
  const composerDraftTargetKey = composerTargetKey(composerDraftTarget);
  const composerSendHeld = useComposerSendHeld(composerDraftTargetKey);
  const cancelHeldSendStable = useStableCallback(() => {
    cancelHeldComposerSend(composerDraftTargetKey);
    focusComposerStable();
  });
  const toggleKeepFullHistory = () => {
    cancelHeldComposerSend(composerDraftTargetKey);
    setKeepFullHistory(routeThreadKey, !keepFullHistory);
  };
  const toggleKeepFullHistoryStable = useStableCallback(toggleKeepFullHistory);
  const armFreshSessionStable = useStableCallback(() => armFreshSession(routeThreadKey));
  const handleRestoreThreadBranch = () => {
    if (!canWriteSourceControl) return;
    // 分支提示显示后仍可能有新写入。只在最新快照明确干净时直接切换分支。
    const current = gitStatusAtom && appAtomRegistry.get(gitStatusAtom);
    if (
      !current ||
      current.waiting ||
      !AsyncResult.isSuccess(current) ||
      current.value.hasWorkingTreeChanges
    ) {
      if (activeThreadKey !== null) openBranchRestoreConfirm(activeThreadKey);
      return;
    }
    void handleSwitchCheckoutToThread();
  };
  const handleRestoreThreadBranchStable = useStableCallback(handleRestoreThreadBranch);
  const feedbackBannerItems = feedbackSubmissions.flatMap((submission) => {
    const item = feedbackBannerItem(
      submission,
      () => {
        setFeedbackSubmissionsByThreadKey((current) => ({
          ...current,
          [routeThreadKey]: (current[routeThreadKey] ?? []).filter(
            (entry) => entry.id !== submission.id,
          ),
        }));
      },
      messages,
    );
    return item ? [item] : [];
  });
  const limitRecoveryBanner = useUsageLimitRecoveryBannerItem(
    limitRecoveryRun !== null && activeThreadShell !== null
      ? {
          runId: limitRecoveryRun.runId,
          errorCode: serverRuntime?.lastErrorCode ?? null,
          resetAt: serverRuntime?.usageLimitResetAt ?? null,
          stoppedAt: limitRecoveryRun.completedAt ?? activeThreadShell.updatedAt,
          settled: activeThreadShell.settledOverride === "settled",
          requestPending: pendingApprovals.length > 0 || pendingUserInputs.length > 0,
          recovery: activeThreadShell.limitRecovery ?? null,
          timestampFormat,
          onChange: async (limitRecovery) => {
            const result = await updateThreadMetadata({
              environmentId,
              input: { threadId: activeThreadShell.id, limitRecovery },
            });
            if (result._tag === "Failure") throw squashAtomCommandFailure(result);
          },
        }
      : null,
    messages,
  );
  const composerBannerItems = (() => {
    const fallbackSelection = draftFallback?.selection;
    const defaultSelection =
      draftDefaultModelSelection ??
      resolveProjectDefaultProviderModelSelection(
        providerStatuses,
        settings,
        draftThread?.projectId ?? null,
      );
    const fallback =
      !isServerThread &&
      multipleModelSelections === null &&
      !composerModelSelectionExplicit &&
      draftFallback?.fallback &&
      (!composerSelectedModelSelection ||
        (composerSelectedModelSelection.instanceId === fallbackSelection?.instanceId &&
          composerSelectedModelSelection.model === fallbackSelection?.model))
        ? draftFallback.fallback
        : null;
    const fallbackWindow = fallback
      ? `${fallback.provider.instanceId}:${fallback.resetsAt ?? ""}`
      : null;
    const fallbackItems: ComposerBannerStackItem[] =
      fallback &&
      fallbackSelection &&
      defaultSelection &&
      fallbackWindow !== dismissedFallbackWindow
        ? [
            modelFallbackBannerItem(
              {
                fallbackModelName:
                  providerStatuses
                    .find((provider) => provider.instanceId === fallbackSelection.instanceId)
                    ?.models.find((model) => model.slug === fallbackSelection.model)?.name ??
                  fallbackSelection.model,
                defaultProviderName: fallback.provider.displayName ?? fallback.provider.driver,
                defaultModelName:
                  fallback.provider.models.find((model) => model.slug === defaultSelection.model)
                    ?.name ?? defaultSelection.model,
                resetsAt: fallback.resetsAt,
                timestampFormat,
                onUseDefault: () =>
                  onProviderModelSelectStable(defaultSelection.instanceId, defaultSelection.model),
                onDismiss: () => setDismissedFallbackWindow(fallbackWindow),
              },
              messages,
            ),
          ]
        : [];
    const limitRecoveryItems = limitRecoveryBanner === null ? [] : [limitRecoveryBanner];
    const extensionStatusBanner = extensionStatusBannerItem(
      deriveProviderExtensionStatuses(serverProjection),
    );
    const extensionStatusItems = extensionStatusBanner === null ? [] : [extensionStatusBanner];
    const usageLimitsItems = usageLimitsBanner === null ? [] : [usageLimitsBanner];
    const projectCloneItems = projectCloneBannerItem === null ? [] : [projectCloneBannerItem];
    // An approval's feedback goes to that approval; the armed session waits for the next message.
    const freshSessionItems =
      freshSessionPending && activePendingApproval === null
        ? [freshSessionBannerItem(() => disarmFreshSession(routeThreadKey), messages)]
        : [];
    const heldSendItems = composerSendHeld
      ? [
          heldComposerSendBannerItem(
            { draftTarget: composerDraftTarget, onCancel: cancelHeldSendStable },
            messages,
          ),
        ]
      : [];
    const blockingProviderItems: ComposerBannerStackItem[] =
      blockingProviderStatus !== null && activeThread?.environmentId
        ? [
            buildBlockingProviderComposerBannerItem({
              environmentId: activeThread.environmentId,
              status: blockingProviderStatus,
              onOpenProviderSetup: (instanceId) => openProviderSetupStable(instanceId),
              onDismiss: () => dismissProviderStatusBannerForSession(providerStatusDismissalKey),
              resolve: messages,
            }),
          ]
        : [];
    if (!localCheckoutBranchMismatch || !showBranchMismatchBanner || !activeBranchMismatchKey) {
      return [
        ...blockingProviderItems,
        ...feedbackBannerItems,
        ...fallbackItems,
        ...limitRecoveryItems,
        ...extensionStatusItems,
        ...usageLimitsItems,
        ...projectCloneItems,
        ...freshSessionItems,
        ...heldSendItems,
        ...systemComposerBannerItems,
      ];
    }
    return [
      ...blockingProviderItems,
      ...feedbackBannerItems,
      ...fallbackItems,
      ...limitRecoveryItems,
      ...extensionStatusItems,
      ...usageLimitsItems,
      ...projectCloneItems,
      ...freshSessionItems,
      ...heldSendItems,
      ...systemComposerBannerItems,
      branchMismatchBannerItem(
        {
          mismatchKey: activeBranchMismatchKey,
          mismatch: localCheckoutBranchMismatch,
          restoreDisabled: !canWriteSourceControl || isRestoringThreadBranch,
          restoring: isRestoringThreadBranch,
          onRestore: handleRestoreThreadBranchStable,
          onDismiss: () => {
            dismissBranchMismatchForSession(activeBranchMismatchKey);
            setBranchMismatchDismissTick((tick) => tick + 1);
          },
        },
        messages,
      ),
    ];
  })() as ComposerBannerStackItem[];

  if (
    terminalUiLaunchContext !== null &&
    (terminalUiLaunchContext.threadId !== activeThreadId ||
      !terminalUiState.terminalOpen ||
      (activeProjectCwd !== null &&
        projectScriptCwd({
          project: { cwd: activeProjectCwd },
          worktreePath: activeThreadWorktreePath,
        }) === terminalUiLaunchContext.cwd &&
        (activeThreadWorktreePath ?? null) === terminalUiLaunchContext.worktreePath))
  ) {
    setTerminalUiLaunchContext(null);
  }

  const getShortcutContext = (eventTarget: EventTarget | null = document.activeElement) => ({
    terminalFocus: getTerminalFocusOwner() !== null,
    terminalOpen: Boolean(terminalUiState.terminalOpen),
    previewFocus: isPreviewFocused(),
    previewOpen: previewPanelOpen,
    rightPanelOpen,
    editableFocus: isEditableFocused(eventTarget),
    modelPickerOpen: composerRef.current?.isModelPickerOpen() ?? false,
    composerFocus:
      document.activeElement?.getAttribute("data-testid") === "composer-editor" &&
      (workspaceLayoutElement
        ? workspaceLayoutElement.contains(document.activeElement)
        : isInSideChatPane(document.activeElement) === embedded),
    draftThreadRoute: routeKind === "draft",
    turnRunning: phase === "running" || phase === "connecting",
    // A queued-message edit or a question's answer owns the composer even when its text is empty.
    composerEmpty:
      !queuedRunEdit.isEditing &&
      pendingUserInputs.length === 0 &&
      !composerHasNonPromptContent &&
      promptRef.current.trim().length === 0,
    composerRequiresModifier: composerRequiresModifier(settings.sendShortcut, promptRef.current),
    isWeb: !isElectron,
    isDesktop: isElectron,
  });
  const getShortcutContextStable = useStableCallback(getShortcutContext);
  const timelineSkills = activeProviderStatus
    ? resolveProviderSkillsForCwd(activeProviderStatus, gitCwd)
    : EMPTY_PROVIDER_SKILLS;
  const threadFindEnabled = isServerThread && serverConfig?.threadFind === true;
  const isThreadFindActive = useThreadFindOpen(activeThreadRef, threadFindEnabled);
  const openThreadFindStable = useStableCallback((threadRef: ScopedThreadRef) => {
    if (threadFindEnabled && scopedThreadKey(threadRef) === activeThreadKey) {
      openThreadFind(activeThreadKey);
    }
  });

  const isChiefProtectedActiveThread = isChiefProtectedThread({
    threadId: activeThreadId,
    project: activeProject,
    worktreePath: activeThreadShell?.worktreePath,
  });
  const notifyChiefComposerShortcutBlocked = (title: string) => {
    toastManager.add(
      stackedThreadToast({
        type: "info",
        title,
        description: gt(
          "Chief Secretary is a permanent system workspace and cannot switch host, workspace, branch, or worktree.",
        ),
      }),
    );
  };

  useChatShortcuts({
    enabled: activeThreadId !== null && !backgroundThread && ownsGlobalSideEffects,
    embedded: embedded || (inSplitWorkspace && !isPaneFocused),
    composerElement: composerOverlayElement,
    keybindings,
    scriptKeybindings,
    getShortcutContext,
    threadFindActive: isThreadFindActive,
    composerRef,
    branchToolbarRef,
    closeThreadFind: () => {
      closeThreadFind();
      focusComposerStable();
    },
    commands: {
      ...terminalShortcuts,
      ...rightPanelShortcuts,
      ...threadLifecycleShortcuts,
      ...(isChiefProtectedActiveThread
        ? {
            "composer.workspace": ({ event }) => {
              if (!event.repeat) {
                notifyChiefComposerShortcutBlocked(
                  gt("Cannot switch workspace in Chief Secretary session"),
                );
              }
            },
            "composer.branch": ({ event }) => {
              if (!event.repeat) {
                notifyChiefComposerShortcutBlocked(
                  gt("Cannot switch branch in Chief Secretary session"),
                );
              }
            },
            "composer.previousWorktree": ({ event }) => {
              if (!event.repeat) {
                notifyChiefComposerShortcutBlocked(
                  gt("Cannot switch worktree in Chief Secretary session"),
                );
              }
            },
            "composer.host": ({ event }) => {
              if (!event.repeat) {
                notifyChiefComposerShortcutBlocked(
                  gt("Cannot switch host in Chief Secretary session"),
                );
              }
            },
          }
        : {}),
      "thread.copyReference": ({ event }) => {
        if (!event.repeat) copyActiveThreadReference();
      },
      "chat.find": () => {
        if (!isServerThread || serverConfig?.threadFind !== true || activeThreadKey === null)
          return false;
        openThreadFind(activeThreadKey);
      },
      "composer.cycleHost": ({ event }) => {
        if (isChiefProtectedActiveThread) {
          if (!event.repeat) {
            notifyChiefComposerShortcutBlocked(gt("Cannot switch host in Chief Secretary session"));
          }
          return;
        }
        if (!canChangeEnvironment) return false;
        if (event.repeat) return;
        const currentId = readPendingEnvironmentChange()?.environmentId ?? environmentId;
        const index = logicalProjectEnvironments.findIndex(
          (env) => env.environmentId === currentId,
        );
        const next = logicalProjectEnvironments[(index + 1) % logicalProjectEnvironments.length];
        if (next) onEnvironmentChangeStable(next.environmentId);
      },
      "thread.steerQueuedMessage": ({ event }) =>
        routeKind !== "draft" && queuedRunsControlRef.current?.steerNext(event.repeat) === true,
      "thread.editQueuedMessage": ({ event }) =>
        routeKind !== "draft" &&
        composerRef.current?.isCaretAtStart() === true &&
        queuedRunsControlRef.current?.editLatest(event.repeat) === true,
      "thread.stop": ({ event }) => {
        if (!canInterruptRunningThread) return false;
        if (!event.repeat) void onInterruptStable();
      },
    },
    fallback: (command) => {
      const scriptId = projectScriptIdFromCommand(command);
      if (!scriptId || !activeProject || !canOperateTerminal) return undefined;
      const script = activeProjectScripts.find((entry) => entry.id === scriptId);
      return script ? () => void runProjectScriptStable(script) : undefined;
    },
  });

  const closeActiveRightPanelSurfaceStable = useStableCallback(() => {
    if (activeRightPanelSurface) closeRightPanelSurface(activeRightPanelSurface);
  });

  // A focused desktop browser page forwards these chords as menu actions.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to desktop bridge menu actions that toggle or close the right panel
  useEffect(() => {
    if (!ownsGlobalSideEffects || backgroundThread) return;
    return window.desktopBridge?.onMenuAction((action) => {
      if (action === "rightPanel.toggle") toggleRightPanelStable();
      else if (action === "rightPanel.toggleMaximized") toggleRightPanelMaximizedStable();
      else if (action === "rightPanel.close") closeActiveRightPanelSurfaceStable();
    });
  }, [
    backgroundThread,
    closeActiveRightPanelSurfaceStable,
    ownsGlobalSideEffects,
    toggleRightPanelMaximizedStable,
    toggleRightPanelStable,
  ]);

  usePasteToFocusComposer(ownsGlobalSideEffects ? activeThreadId : null, composerRef);

  return {
    pendingHandoff,
    freshContextCapable,
    compactThreadUnavailable,
    compactDisabled,
    resumeCompactionTokens,
    keepFullHistory,
    setKeepFullHistory,
    freshSessionCommandAvailable,
    toggleKeepFullHistoryStable,
    armFreshSessionStable,
    composerBannerItems,
    getShortcutContextStable,
    timelineSkills,
    threadFindEnabled,
    isThreadFindActive,
    openThreadFindStable,
  };
}
