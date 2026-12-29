import { AuthOrchestrationOperateScope, type OrchestrationV2Run } from "@prismux/core-contracts";
import { scopedThreadKey, scopeThreadRef } from "@prismux/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useGT } from "gt-react";
import {
  type ComposerSubmissionIntent,
  composerSubmissionIntentForKey,
} from "../../composer-logic";
import { resolveLiveComposerDraftTarget, useComposerDraftStore } from "../../composerDraftStore";
import { useDictationSubmissionShortcut } from "../../speech/useDictationSubmissionShortcut";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import type { ThreadQueueWorkflowState } from "@prismux/client-runtime/state/thread-workflows";
import { submitComposerDraft } from "./composerSubmission";
import { pendingDraftWork } from "./pendingDraftWork";
import { toastManager } from "../ui/toast";
import type { ComposerDispatchMode } from "@prismux/client-runtime/state/composer-dispatch";
import { useStableCallback } from "../../hooks/useStableCallback";
import { readEnvironmentScope } from "../../state/session";
import { useComposerStash } from "./useComposerStash";
import { countPreparingComposerImages } from "./preparingComposerImages";
import {
  classifyWindowEscapeStopTarget,
  composerCommandKeyHandler,
  createEscapeStopSequence,
  DOUBLE_ESCAPE_STOP_WINDOW_MS,
  filterSteerableQueuedRuns,
  resolveSafeComposerDispatchMode,
  shouldAutoResumeOnEmptyEnter,
} from "./composerCommandKey";
import { usePromptSuggestion } from "./usePromptSuggestion";
import { useFreshSessionArmed } from "./freshSessionArms";
import type { ChatComposerProps } from "./ChatComposer.types";
import type { ComposerDraftSession } from "./useComposerDraftSession";
import type { ComposerEditorState } from "./useComposerEditorState";
import type { ComposerPromptActions } from "./useComposerPromptActions";

const EMPTY_QUEUE_WORKFLOW_ATOM = Atom.make<ThreadQueueWorkflowState | null>(null).pipe(
  Atom.withLabel("chat-composer-queue-workflow:empty"),
);

const ACTIVE_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

export type ComposerSubmission = ReturnType<typeof useComposerSubmission>;

/** 统一发送、插话、草稿暂存和中断快捷键。 */
export function useComposerSubmission({
  props,
  composerDraftSession,
  composerEditorState,
  composerPromptActions,
}: {
  readonly props: ChatComposerProps;
  readonly composerDraftSession: ComposerDraftSession;
  readonly composerEditorState: ComposerEditorState;
  readonly composerPromptActions: ComposerPromptActions;
}) {
  const gt = useGT();
  const {
    composerDraftTarget,
    environmentId,
    canOperateThread,
    routeKind,
    routeThreadRef,
    activeThreadId,
    activeThread,
    activeThreadRuns,
    promptHistoryEntries,
    projectSelectionRequired,
    phase,
    canInterrupt,
    isSendBusy,
    canSteer,
    environmentUnavailable,
    compactDisabled,
    settings,
    keybindings,
    getShortcutContext,
    promptRef,
    composerRef,
    composerImagesRef,
    composerFilesRef,
    composerTerminalContextsRef,
    onCompactContext,
    onSend,
    captureDetachedSend,
    onResume,
    onInterrupt,
  } = props;
  const {
    activePendingResolvedAnswers,
    onTypingGuardSend,
    activePendingApproval,
    pendingUserInputs,
    activePendingProgress,
    isLiteralPendingAnswer,
    isEditingQueuedMessage,
    composerDraft,
    composerDraftTargetKeyRef,
    questionAttachmentTarget,
    attachmentTargetKey,
    attachmentTargetKeyRef,
    composerMountedRef,
    prompt,
    composerPreviewAnnotations,
    composerReviewComments,
    composerThreadContexts,
    composerEnvironmentContexts,
    messageHasPreparingImages,
    composerSendHeld,
    cancelHeldSend,
    composerContextRecords,
    setComposerDraftPrompt,
    noProviderAvailable,
    showProviderUnavailable,
  } = composerDraftSession;
  const {
    setComposerCursor,
    setComposerTrigger,
    dismissComposerTrigger,
    setComposerHighlightedItemId,
    promptHistoryPositionRef,
    isSoftwareKeyboardOpen,
    setIsComposerFocused,
    setComposerSubmissionError,
    isComposerCollapsedMobile,
    composerEditorRef,
    composerFormRef,
    providerInputRejectedRef,
    composerMenuItemsRef,
    activeComposerMenuItemRef,
    composerBlurFrameRef,
    mobileComposerExpandFrameRef,
    mobileComposerExpandReleaseFrameRef,
    mobileComposerExpandInFlightRef,
    pendingThreadImportsRef,
    isRevertingCheckpointRef,
    hiddenThread,
    composerMenuOpen,
    isComposerApprovalState,
    followUpBehavior,
    hasMessageToSend,
    showResumeAction,
    setPrompt,
    setComposerDraftThreadContexts,
    setComposerDraftEnvironmentContexts,
    importContextRecords,
  } = composerEditorState;
  const {
    applyPromptReplacement,
    readComposerSnapshot,
    speechInput,
    voiceInputActive,
    submitAfterDictation,
    submissionTarget,
    submissionBlocked,
    submitAfterPreparingImages,
    resolveActiveComposerTrigger,
    onSelectComposerItem,
    nudgeComposerMenuHighlight,
  } = composerPromptActions;

  const blurMobileComposerAfterSend = () => {
    if (!isSoftwareKeyboardOpen) return;
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
      composerBlurFrameRef.current = null;
    }
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement) {
      activeElement.blur();
    }
    setIsComposerFocused(false);
  };

  const shouldBlurMobileComposerOnSubmit = () => {
    if (!isSoftwareKeyboardOpen) return false;
    if (isSendBusy || submissionBlocked || environmentUnavailable !== null || phase === "running") {
      return false;
    }
    if (activePendingProgress) {
      return activePendingProgress.isLastQuestion && Boolean(activePendingResolvedAnswers);
    }
    return hasMessageToSend;
  };

  const submitComposerRef = useRef<
    (
      dispatchMode?: ComposerDispatchMode,
      submissionIntent?: ComposerSubmissionIntent,
      options?: { readonly afterDictation?: boolean },
    ) => void
  >(() => {});
  const activeServerThreadRef =
    routeKind === "server" && activeThreadId !== null
      ? scopeThreadRef(environmentId, activeThreadId)
      : null;
  // Narrow queue workflow subscription: zero re-renders on streaming text, tool calls, or turn items.
  const queueWorkflow = useAtomValue(
    activeServerThreadRef !== null
      ? environmentThreadDetails.queueWorkflowAtom(activeServerThreadRef)
      : EMPTY_QUEUE_WORKFLOW_ATOM,
  );
  const hasLiveServerRun =
    queueWorkflow?.activeRun != null ||
    activeThreadRuns.some((run) => ACTIVE_RUN_STATUSES.has(run.status));
  const isThreadRunning = phase === "running" || phase === "connecting" || hasLiveServerRun;
  const submitComposer = (
    event?: { preventDefault: () => void },
    dispatchMode?: ComposerDispatchMode,
    submissionIntent?: ComposerSubmissionIntent,
    options?: { readonly afterDictation?: boolean },
  ): boolean => {
    if (voiceInputActive && !options?.afterDictation) {
      event?.preventDefault();
      const queuedOwnerKey = attachmentTargetKey;
      const capturedDraftTarget = composerDraftTarget;
      const resolvedDispatchMode =
        dispatchMode ??
        resolveSafeComposerDispatchMode({
          running: isThreadRunning,
          alternateModifier: false,
          activeTurnDefault: followUpBehavior,
          canSteer,
        });
      const capturedDetachedSend =
        questionAttachmentTarget === null ? (captureDetachedSend?.() ?? null) : null;
      const capturedSendContext =
        capturedDetachedSend !== null ? (composerRef.current?.getSendContext() ?? null) : null;
      const capturedSubmissionTarget = submissionTarget;
      submitAfterDictation((transcribedText) => {
        const stillLive =
          composerMountedRef.current && attachmentTargetKeyRef.current === queuedOwnerKey;
        if (stillLive) {
          submitComposerRef.current(dispatchMode, submissionIntent, { afterDictation: true });
          return;
        }
        if (
          !capturedDetachedSend ||
          !capturedSendContext ||
          pendingDraftWork.has(queuedOwnerKey) ||
          countPreparingComposerImages(queuedOwnerKey) > 0
        ) {
          return;
        }
        const liveTarget = resolveLiveComposerDraftTarget(capturedDraftTarget);
        const latestDraft =
          liveTarget !== null
            ? useComposerDraftStore.getState().getComposerDraft(liveTarget)
            : null;
        submitComposerDraft({
          prompt: transcribedText,
          submissionTarget: capturedSubmissionTarget,
          event: undefined,
          onSend: (sendEvent) => {
            capturedDetachedSend(sendEvent, resolvedDispatchMode, submissionIntent, undefined, {
              prompt: transcribedText,
              sendContext: {
                ...capturedSendContext,
                ...(latestDraft
                  ? {
                      images: latestDraft.images,
                      files: latestDraft.files,
                      terminalContexts: latestDraft.terminalContexts,
                      previewAnnotations: latestDraft.previewAnnotations,
                      reviewComments: latestDraft.reviewComments,
                      threadContexts: latestDraft.threadContexts,
                      environmentContexts: latestDraft.environmentContexts,
                    }
                  : {}),
                prompt: transcribedText,
              },
            });
            return true;
          },
        });
      });
      return false;
    }
    if (submissionBlocked || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
      event?.preventDefault();
      return false;
    }
    if (composerSendHeld) {
      event?.preventDefault();
      return false;
    }
    // Sending now would leave a still-compressing image out of the answer, so wait for it.
    if (
      activeThreadId &&
      questionAttachmentTarget &&
      submitAfterPreparingImages(() => submitComposerRef.current(dispatchMode, submissionIntent))
    ) {
      event?.preventDefault();
      return false;
    }
    if (pendingDraftWork.has(attachmentTargetKey)) {
      event?.preventDefault();
      toastManager.add({
        type: "info",
        title: gt("Still bringing attached context into this message."),
        description: gt("Send again once its chip resolves."),
      });
      return false;
    }
    if (
      shouldAutoResumeOnEmptyEnter({
        showResumeAction,
        isQueueHeld: queueWorkflow?.isHeld === true,
        hasActivePendingProgress: Boolean(activePendingProgress),
        hasMessageToSend,
        trimmedPromptLength: promptRef.current.trim().length,
      })
    ) {
      event?.preventDefault();
      if (isSendBusy || environmentUnavailable !== null) return false;
      onResume();
      return true;
    }
    const submission = submitComposerDraft({
      prompt: promptRef.current,
      submissionTarget,
      event,
      onSend: (sendEvent) => {
        providerInputRejectedRef.current = false;
        onSend(
          sendEvent,
          dispatchMode ??
            resolveSafeComposerDispatchMode({
              running: isThreadRunning,
              alternateModifier: false,
              activeTurnDefault: followUpBehavior,
              canSteer,
            }),
          submissionIntent,
        );
        return !providerInputRejectedRef.current;
      },
    });
    setComposerSubmissionError(submission.validationMessage);
    if (!submission.didDispatch) return false;
    onTypingGuardSend();
    if (shouldBlurMobileComposerOnSubmit()) {
      blurMobileComposerAfterSend();
    }
    return true;
  };
  const submitComposerStable = useStableCallback(submitComposer);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 语音转写和图片压缩异步完成后，需要用最新提交回调重新检查草稿归属。
  useLayoutEffect(() => {
    submitComposerRef.current = (mode, intent, options) =>
      submitComposerStable(undefined, mode, intent, options);
  }, [submitComposerStable]);
  useDictationSubmissionShortcut({
    enabled: voiceInputActive && !speechInput.preparing,
    formRef: composerFormRef,
    onKeyDown: (event) => {
      const intent = composerSubmissionIntentForKey({
        event,
        keybindings,
        context: getShortcutContext(event.target),
        isSoftwareKeyboardOpen,
        isDraftThread: routeKind === "draft",
        isRunning: isThreadRunning,
        sendShortcut: settings.sendShortcut,
        prompt: promptRef.current,
      });
      if (!intent) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      submitComposer(
        undefined,
        resolveSafeComposerDispatchMode({
          running: isThreadRunning,
          alternateModifier: intent === "alternate",
          canSteer,
          activeTurnDefault: followUpBehavior,
        }),
        intent,
      );
    },
  });
  const handleSubmitMessage = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    const running = isThreadRunning;
    const alternateModifier = event.metaKey || event.ctrlKey || event.altKey;
    submitComposer(
      event,
      resolveSafeComposerDispatchMode({
        running,
        alternateModifier,
        activeTurnDefault: followUpBehavior,
        canSteer,
      }),
      running && alternateModifier ? "alternate" : undefined,
    );
  };
  const handleSubmitMessageStable = useStableCallback(handleSubmitMessage);
  const handleAlternateSubmitMessage = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    const running = isThreadRunning;
    submitComposer(
      event,
      resolveSafeComposerDispatchMode({
        running,
        alternateModifier: true,
        activeTurnDefault: followUpBehavior,
        canSteer,
      }),
      running ? "alternate" : undefined,
    );
  };
  const handleAlternateSubmitMessageStable = useStableCallback(handleAlternateSubmitMessage);
  const promoteQueuedRun = useAtomCommand(threadEnvironment.promoteQueuedRun);
  const queuedRuns = queueWorkflow?.queuedRuns;
  const steerableQueuedRuns = filterSteerableQueuedRuns(
    queuedRuns ?? [],
    queueWorkflow?.promoteSkipsCompaction,
  );
  const steerableQueuedCount = steerableQueuedRuns.length;
  const steerQueueInFlightRef = useRef(false);
  const steerQueuedMessages = () => {
    const nextSteerable = steerableQueuedRuns[0];
    if (
      routeKind !== "server" ||
      activeThreadId === null ||
      !canSteer ||
      !queueWorkflow?.canPromoteToSteer ||
      queueWorkflow.activeRun === null ||
      isEditingQueuedMessage ||
      isSendBusy ||
      composerSendHeld ||
      Boolean(activePendingProgress) ||
      isComposerApprovalState ||
      nextSteerable === undefined ||
      steerQueueInFlightRef.current
    ) {
      return false;
    }
    const targetRunId = queueWorkflow.activeRun.id;
    steerQueueInFlightRef.current = true;
    void Promise.resolve()
      .then(async () => {
        await promoteQueuedRun({
          environmentId,
          input: {
            threadId: activeThreadId,
            queuedRunId: nextSteerable.run.id,
            targetRunId,
          },
        });
      })
      .finally(() => {
        steerQueueInFlightRef.current = false;
      });
    return true;
  };
  const steerQueuedMessagesStable = useStableCallback(steerQueuedMessages);
  const [escStopArmed, setEscStopArmed] = useState(false);
  const [escStopSequence] = useState(() =>
    createEscapeStopSequence({
      windowMs: DOUBLE_ESCAPE_STOP_WINDOW_MS,
      onArmedChange: setEscStopArmed,
    }),
  );
  const escStopRunKey = `${environmentId}:${activeThreadId ?? "draft"}:${activeThread?.runtime?.activeRunId ?? "none"}`;
  const resetEscapeStopStable = useStableCallback(() => {
    if (escStopSequence.isArmed()) {
      escStopSequence.reset();
    }
  });
  const triggerEscapeStopPress = () => {
    if (!canInterrupt || !canOperateThread || hiddenThread) {
      if (escStopSequence.isArmed()) escStopSequence.reset();
      return false;
    }
    const outcome = escStopSequence.press({ runKey: escStopRunKey });
    if (outcome === "stop") {
      void onInterrupt();
    }
    return true;
  };
  const triggerEscapeStopPressStable = useStableCallback(triggerEscapeStopPress);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- resets armed double-Escape stop window when the active run or interrupt eligibility changes
  useEffect(() => {
    if ((!canInterrupt || escStopRunKey.length > 0) && escStopSequence.isArmed()) {
      escStopSequence.reset();
    }
  }, [canInterrupt, escStopRunKey, escStopSequence]);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- clears the double-Escape expiry timer on composer unmount
  useEffect(() => () => escStopSequence.dispose(), [escStopSequence]);
  const submitCitationAndSend = () => {
    return submitComposer(
      undefined,
      resolveSafeComposerDispatchMode({
        running: isThreadRunning,
        alternateModifier: false,
        activeTurnDefault: followUpBehavior,
        canSteer,
      }),
    );
  };
  const submitCitationAndSendStable = useStableCallback(submitCitationAndSend);
  // A question took the editor while a citation comment was
  // unsaved. Keep the comment in the prompt that comes back afterward.
  const saveCitationDraftToPrompt = (replacedValue: string, savedValue: string) => {
    if (replacedValue !== prompt) return;
    if (promptRef.current === replacedValue) promptRef.current = savedValue;
    setPrompt(savedValue);
  };
  const saveCitationDraftToPromptStable = useStableCallback(saveCitationDraftToPrompt);
  const compactThreadContext = () => {
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      compactDisabled ||
      noProviderAvailable ||
      activePendingApproval !== null ||
      pendingUserInputs.length > 0 ||
      phase === "running" ||
      isSendBusy ||
      !activeThreadId
    ) {
      return;
    }
    onCompactContext();
  };
  const compactThreadContextStable = useStableCallback(compactThreadContext);
  const expandMobileComposer = () => {
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
      composerBlurFrameRef.current = null;
    }
    if (mobileComposerExpandFrameRef.current !== null) {
      window.cancelAnimationFrame(mobileComposerExpandFrameRef.current);
    }
    if (mobileComposerExpandReleaseFrameRef.current !== null) {
      window.cancelAnimationFrame(mobileComposerExpandReleaseFrameRef.current);
    }
    mobileComposerExpandInFlightRef.current = true;
    setIsComposerFocused(true);
    mobileComposerExpandFrameRef.current = window.requestAnimationFrame(() => {
      mobileComposerExpandFrameRef.current = null;
      composerEditorRef.current?.focusAtEnd();
      mobileComposerExpandReleaseFrameRef.current = window.requestAnimationFrame(() => {
        mobileComposerExpandReleaseFrameRef.current = null;
        mobileComposerExpandInFlightRef.current = false;
      });
    });
  };
  const expandMobileComposerStable = useStableCallback(expandMobileComposer);

  // Escape dismisses the suggestion so Tab moves focus again.
  const { suggestion: promptSuggestion, dismiss: dismissPromptSuggestion } = usePromptSuggestion(
    environmentId,
    activeThread,
    activeThreadRuns,
  );
  // After /clear the next message starts a fresh session that cannot see what the suggestion refers to.
  const freshSessionArmed = useFreshSessionArmed(scopedThreadKey(routeThreadRef));
  // Offered only where the default placeholder would show, so it never hides a pending question.
  const offeredPromptSuggestion =
    phase !== "running" &&
    !isSendBusy &&
    !freshSessionArmed &&
    !speechInput.freezesEditor &&
    composerContextRecords.size === 0 &&
    !isComposerApprovalState &&
    !activePendingProgress &&
    !projectSelectionRequired &&
    !showProviderUnavailable
      ? promptSuggestion
      : null;

  const onComposerCommandKey = (key: string, event: KeyboardEvent, isTaskItem?: boolean) => {
    if (key === "Escape" && composerSendHeld && !event.isComposing && event.keyCode !== 229) {
      resetEscapeStopStable();
      cancelHeldSend();
      return true;
    }
    if (key !== "Escape" && escStopSequence.isArmed()) {
      resetEscapeStopStable();
    }
    return composerCommandKeyHandler({
      keybindings,
      getShortcutContext,
      sendShortcut: settings.sendShortcut,
      routeKind,
      phase,
      hasActiveRun: hasLiveServerRun,
      canSteer,
      followUpBehavior,
      isSoftwareKeyboardOpen,
      isLiteralPendingAnswer,
      pendingUserInputs,
      promptHistoryEntries,
      promptHistoryPositionRef,
      composerDraftTarget,
      promptRef,
      composerImagesRef,
      composerFilesRef,
      composerTerminalContextsRef,
      composerPreviewAnnotations,
      composerReviewComments,
      hasReplyTo: (composerDraft?.replyTo ?? null) !== null,
      hasThreadContexts: composerThreadContexts.length > 0,
      hasEnvironmentContexts: composerEnvironmentContexts.length > 0,
      hasPreparingImages: messageHasPreparingImages,
      composerEditorRef,
      composerMenuItemsRef,
      activeComposerMenuItemRef,
      setComposerDraftPrompt,
      setComposerDraftThreadContexts,
      setComposerDraftEnvironmentContexts,
      setComposerCursor,
      setComposerTrigger,
      setComposerHighlightedItemId,
      dismissComposerTrigger,
      nudgeComposerMenuHighlight,
      onSelectComposerItem,
      resolveActiveComposerTrigger,
      readComposerSnapshot,
      applyPromptReplacement,
      submitComposer,
      onSteerQueuedMessages: steerQueuedMessagesStable,
      onEscapeWhenIdle: () => triggerEscapeStopPressStable(),
      onResetEscapeStop: resetEscapeStopStable,
      promptSuggestion: offeredPromptSuggestion,
      dismissPromptSuggestion,
    })(key, event, isTaskItem);
  };

  const {
    stashQueue,
    isStashMenuOpen,
    setIsStashMenuOpen,
    stashPulseKey,
    restoreStashEntryStable,
    deleteStashEntryStable,
    toggleStashMenuStable,
  } = useComposerStash({
    environmentId,
    composerDraftTarget,
    promptRef,
    readAttachmentDraft: () => ({
      images: composerImagesRef.current,
      files: composerFilesRef.current,
    }),
    readTerminalContexts: () => composerTerminalContextsRef.current,
    routeThreadRef,
    projectSelectionRequired,
    pendingUserInputs,
    activePendingProgress,
    prompt,
    composerMenuOpen,
    isComposerCollapsedMobile,
    composerPreviewAnnotations,
    composerReviewComments,
    composerThreadContexts,
    attachmentTargetKey,
    isComposerDraftTargetOpen: (key) => composerDraftTargetKeyRef.current === key,
    composerEditorRef,
    isRevertingCheckpoint: () => isRevertingCheckpointRef.current,
    pendingThreadImportsRef,
    setComposerCursor,
    setComposerTrigger,
    importContextRecords,
    expandMobileComposer: expandMobileComposerStable,
  });
  const handleInterruptPrimaryAction = () => {
    resetEscapeStopStable();
    void onInterrupt();
  };
  const handleInterruptPrimaryActionStable = useStableCallback(handleInterruptPrimaryAction);
  const onWindowEscapeKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape") {
      if (escStopSequence.isArmed()) resetEscapeStopStable();
      return;
    }
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey
    ) {
      if (escStopSequence.isArmed()) resetEscapeStopStable();
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    const hasOpenOverlay =
      document.querySelector(
        '[role="dialog"], [role="alertdialog"], [data-slot="dialog-popup"], [data-slot="menu-popup"], [data-slot="popover-popup"], [data-slot="select-popup"]',
      ) !== null;
    const disposition = classifyWindowEscapeStopTarget({
      target,
      composerForm: composerFormRef.current,
      hasOpenOverlay,
      isBlockedByComposerState:
        composerSendHeld ||
        composerMenuOpen ||
        isStashMenuOpen ||
        getShortcutContext(event.target).terminalFocus,
    });
    if (disposition === "ignore") {
      return;
    }
    if (disposition === "reset") {
      if (escStopSequence.isArmed()) resetEscapeStopStable();
      return;
    }
    event.preventDefault();
    triggerEscapeStopPressStable();
  });
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- DSH-aligned double-Escape force-interrupt listener when focus is outside modals and terminals
  useEffect(() => {
    if (!canInterrupt || !canOperateThread || hiddenThread) return;
    window.addEventListener("keydown", onWindowEscapeKeyDown);
    return () => window.removeEventListener("keydown", onWindowEscapeKeyDown);
  }, [canInterrupt, canOperateThread, hiddenThread]);

  return {
    queueWorkflow,
    isThreadRunning,
    submitComposer,
    submitComposerStable,
    handleSubmitMessageStable,
    handleAlternateSubmitMessageStable,
    steerableQueuedCount,
    steerQueuedMessagesStable,
    escStopArmed,
    submitCitationAndSendStable,
    saveCitationDraftToPromptStable,
    compactThreadContextStable,
    expandMobileComposer,
    expandMobileComposerStable,
    offeredPromptSuggestion,
    onComposerCommandKey,
    stashQueue,
    isStashMenuOpen,
    setIsStashMenuOpen,
    stashPulseKey,
    restoreStashEntryStable,
    deleteStashEntryStable,
    toggleStashMenuStable,
    handleInterruptPrimaryActionStable,
  };
}
