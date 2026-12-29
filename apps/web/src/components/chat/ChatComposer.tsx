import { VoiceInputSetup } from "./VoiceInputSetup";
import { shouldHideComposerMascot } from "./backgroundThread";
import { runtimeModeConfig } from "./runtimeModeConfig";
import { useRightPanelStore } from "~/rightPanelStore";
import { ComposerPendingApprovalCard } from "./ComposerPendingApprovalCard";
import { scopeThreadRef } from "@prismux/client-runtime/environment";
import { lazy, Suspense, memo, useLayoutEffect, useState } from "react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { composerRequiresModifier } from "../../composer-logic";
import {
  isInsideCollapsedComposerControls,
  isInsideRestingComposerControlScope,
} from "./composerEventScope";
import { ComposerStashBadge } from "./ComposerStashBadge";
import { ComposerStashMenu } from "./ComposerStashMenu";
import { ComposerBanner } from "./ComposerBanner";
import { ComposerSurface } from "./ComposerSurface";
import { CollapsedComposerPromptPreview } from "./CollapsedComposerPromptPreview";
import { ComposerBannerStack, type ComposerBannerStackItem } from "./ComposerBannerStack";
import { ComposerSpeechButton, ComposerSpeechRecordingPill } from "./ComposerSpeechButton";
import {
  formatShortcutLabel,
  formatShortcutLabelsForCommand,
  shortcutLabelForCommand,
} from "../../keybindings";
import {
  shouldUseCompactComposerPrimaryActions,
  shouldUseCompactComposerFooter,
} from "../composerFooterLayout";
import { ComposerPromptEditorTiptap as ComposerPromptEditor } from "../ComposerPromptEditorTiptap";
import { ComposerContextActionsContext } from "../composerContextPresentation";
import { threadContextDropTargetProps } from "./threadContextDrag";
import { readThreadShell } from "~/state/entities";
import { ComposerCommandMenu, composerSuggestionOptionId } from "./ComposerCommandMenu";
import {
  ComposerAttachButton,
  ComposerAttachmentFileList,
  ComposerAttachmentMediaRow,
  ComposerFilePreviewDialog,
  ComposerQueuedAttachmentRow,
  ComposerRestingImagePreviews,
} from "./ComposerAttachmentStrip";
import { CollapsedComposerStopAction, ComposerPrimaryActions } from "./ComposerPrimaryActions";
import { ComposerFooterModeControls, ComposerFooterPrimaryActions } from "./ComposerFooterControls";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import { buildAttachmentVideoPreview, buildExpandedImagePreview } from "./ExpandedImagePreview";
import { cn } from "~/lib/utils";
import { ComposerPromptLengthValidation } from "./ComposerPromptLengthValidation";
import { observeResize } from "~/lib/observeResize";
import {
  ArrowRightIcon,
  BuildingIcon,
  Loader2Icon,
  PlayIcon,
  ReplyIcon,
  SwordsIcon,
} from "lucide-react";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { SplitArenaLaunchDialog } from "../workspace/SplitArenaLaunchDialog";
import {
  arenaThreadKey,
  findActiveArenaForThread,
  formatArenaBranchSuffix,
  useSplitArenaStore,
} from "../workspace/splitArenaStore";
import { useSplitArenaActions } from "../workspace/useSplitArenaActions";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { assistantCitationLabel } from "@prismux/core-shared/assistantCitations";
import { assistantCitationNavigation } from "../../lib/assistantCitationNavigation";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { isVideoAttachment } from "../../types";
import { composerRunsDraftLocally } from "@prismux/client-runtime/state/composer-dispatch";
import { Kbd } from "../ui/kbd";
import { usePanelAnimationSettings } from "../../panelAnimations";
import { useComposerRestingTransition } from "./useComposerRestingTransition";
import { ComposerCommandMenuLayer } from "./ComposerCommandMenuLayer";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { useComposerMascotPlugin } from "./useComposerMascotPlugin";
import { ComposerSeasonalPropStage } from "~/prismux/seasonal/ComposerSeasonalPropStage";
import { ComposerSeasonalFrameOverlay } from "~/prismux/seasonal/ComposerSeasonalFrameOverlay";
import { HELD_COMPOSER_SEND_BANNER_ID } from "./ComposerHeldSendBanner";
import { ComposerControlsBar } from "./ComposerControlsBar";
import {
  ComposerLiveTelemetryStrip,
  shouldWrapComposerTelemetryRow,
} from "./ComposerLiveTelemetryStrip";
import { ComposerWorkspaceLocationBar } from "./ComposerWorkspaceLocationBar";
import { ComposerCollaboratorsPopover } from "./ComposerCollaboratorsPopover";
import { canSteerEmptyQueuedRuns, hasComposerTopAttachmentStrip } from "./composerCommandKey";
import { promptSuggestionToAccept } from "./usePromptSuggestion";
import type { ChatComposerProps } from "./ChatComposer.types";
import { useComposerDraftSession } from "./useComposerDraftSession";
import { useComposerEditorState } from "./useComposerEditorState";
import { useComposerPromptActions } from "./useComposerPromptActions";
import { useComposerSubmission } from "./useComposerSubmission";
import { useComposerInputHandlers } from "./useComposerInputHandlers";

const ComposerMascotRoofStage = lazy(() =>
  import("./ComposerMascotRoofStage").then((m) => ({ default: m.ComposerMascotRoofStage })),
);

const GitMergeIcon = PullRequestGlyph.merged;
const ORCA_COMPOSER_PLACEHOLDER = msg("Ask anything, @ to mention files, / for commands");

export type { ChatComposerHandle, ChatComposerProps } from "./ChatComposer.types";
export const ChatComposer = memo(function ChatComposer(props: ChatComposerProps) {
  const gt = useGT();
  const m = useMessages();
  const {
    composerDraftTarget,
    environmentId,
    canOperateThread,
    supportsAttachmentUploads,
    maxFileAttachmentBytes,
    routeKind,
    routeThreadRef,
    draftId,
    multipleModelSelections,
    supportsMultipleModels,
    activeThreadId,
    activeThread,
    activeThreadRuns,
    projectSelectionRequired,
    canInterrupt,
    isSendBusy,
    isPreparingWorktree,
    canSteer,
    onRespondToApproval,
    respondingRequestIds,
    lockedProvider,
    providerStatuses,
    activeThreadModelSelection,
    reportedModelSelection,
    activeProjectId,
    resolvedTheme,
    settings,
    keybindings,
    terminalOpen,
    gitCwd,
    onComposerOverlayHeightChange,
    promptRef,
    onPageScrollKeyDown,
    onPageScrollKeyUp,
    onPageScrollRelease,
    onResume,
    onSelectActivePendingUserInputOption,
    onAdvanceActivePendingUserInput,
    onDismissActivePendingUserInput,
    onPreviousActivePendingUserInputQuestion,
    onProviderModelSelect,
    onOpenProviderSetup,
    getModelDisabledReason,
    handleRuntimeModeChange,
    focusComposer,
    onExpandImage,
    onFileOpen,
    editingQueuedAttachments,
    onRemoveEditingQueuedAttachment,
  } = props;
  const composerDraftSession = useComposerDraftSession(props);
  const {
    onTypingGuardFocus,
    onTypingGuardBlur,
    activePendingApproval,
    pendingUserInputs,
    activePendingProgress,
    activePendingIsResponding,
    isEditingQueuedMessage,
    composerDraft,
    attachmentDraftTarget,
    prompt,
    composerImages,
    composerFiles,
    composerVideos,
    composerOtherFiles,
    composerPreviewAnnotations,
    composerReviewComments,
    composerThreadContexts,
    composerEnvironmentContexts,
    uncommittedSnapShotIds,
    standaloneComposerImages,
    preparingComposerImages,
    composerSendHeld,
    cancelHeldSend,
    openPrLink,
    setPreviewFileId,
    previewFile,
    composerContextRecords,
    setComposerDraftPrompt,
    setComposerDraftReplyTo,
    navigate,
    providerInstanceEntries,
    selectedInstanceId,
    selectedProvider,
    selectedModel,
    composerProviderState,
    showProviderUnavailable,
    compatibleRuntimeMode,
    compatibleRuntimeModeOptions,
    runtimeModeCeilingDenial,
    runtimeModeCeilingFallback,
    selectedProviderSkills,
    selectedModelSelection,
    modelOptionsByInstance,
    selectedModelForPickerWithCustomFallback,
  } = composerDraftSession;
  const composerEditorState = useComposerEditorState({ props, composerDraftSession });
  const {
    composerSuggestionListId,
    isDragOverComposer,
    setIsComposerModelPickerOpen,
    isBtwComposer,
    setIsComposerFocused,
    composerSubmissionError,
    providerInputSubmissionError,
    composerMenuAnchor,
    setComposerMenuAnchor,
    observeWrappedPrompt,
    isComposerCollapsedMobile,
    composerEditorRef,
    composerFormRef,
    composerSurfaceRef,
    composerBlurFrameRef,
    backgroundThread,
    hiddenThread,
    inVisibleSplitPane,
    composerSendState,
    composerTriggerKind,
    composerMenuItems,
    isComposerMenuLoading,
    composerMenuEmptyState,
    composerMenuOpen,
    activeComposerMenuItem,
    isComposerApprovalState,
    followUpBehavior,
    composerSuggestionsVisible,
    composerSuggestionListVisible,
    activePendingUserInput,
    isChoiceOnlyPendingQuestion,
    chiefWorkspaceMode,
    handleEffectiveRuntimeModeChange,
    showComposerApprovalCard,
    activePendingApprovalExtremeRisk,
    showComposerTopDrawer,
    showCollapsedMobilePromptRow,
    showComposerAttachAction,
    composerFooterHasWideActions,
    setInlineRestingControlsHost,
    restingComposerControlsRef,
    attachRestingComposerControls,
    restingControlsHiddenBlockCount,
    restingControlsIconOnlyBlockCount,
    restingControlsVisible,
    attachExpandedComposerControls,
    expandedControlsHiddenBlockCount,
    expandedControlsIconOnlyBlockCount,
    pendingPrimaryAction,
    hasMessageToSend,
    showResumeAction,
    collapsedComposerPrimaryActionDisabled,
    showMobilePendingAnswerActions,
    removeComposerFileFromDraft,
    copyComposerSnapshotStable,
    hasBlockingComposerTopDrawer,
    composerControlsCollapsed,
    showInlineRestingControls,
  } = composerEditorState;
  const composerPromptActions = useComposerPromptActions({
    props,
    composerDraftSession,
    composerEditorState,
  });
  const {
    applyPromptReplacementStable,
    dictationDisabled,
    speechInput,
    voiceInputActive,
    primaryActionSendDisabledReason,
    primaryActionEnvironmentUnavailable,
    dictationShortcutLabel,
  } = composerPromptActions;
  const composerSubmission = useComposerSubmission({
    props,
    composerDraftSession,
    composerEditorState,
    composerPromptActions,
  });
  const {
    queueWorkflow,
    isThreadRunning,
    submitComposer,
    steerableQueuedCount,
    steerQueuedMessagesStable,
    expandMobileComposer,
    offeredPromptSuggestion,
    stashQueue,
    isStashMenuOpen,
    setIsStashMenuOpen,
    handleInterruptPrimaryActionStable,
  } = composerSubmission;
  const composerInputHandlers = useComposerInputHandlers({
    props,
    composerDraftSession,
    composerEditorState,
    composerPromptActions,
    composerSubmission,
  });
  const {
    composerMentionDragHandlers,
    onComposerMentionDragLeaveCapture,
    scheduleComposerCollapseCheck,
  } = composerInputHandlers;

  const composerContextActions = {
    environmentId,
    cwd: gitCwd ?? undefined,
    projectId: activeProjectId ?? undefined,
    expandImage: (imageId: string) => {
      const preview = buildExpandedImagePreview(
        composerImages,
        imageId,
        copyComposerSnapshotStable,
      );
      if (preview) onExpandImage(preview);
    },
    openFile: setPreviewFileId,
    openMention: (path: string) => useRightPanelStore.getState().openFile(routeThreadRef, path),
    expandVideo: (fileId: string) => {
      const file = composerFiles.find((candidate) => candidate.id === fileId);
      if (!file || !isVideoAttachment(file)) return;
      const localPreview = buildExpandedImagePreview([file], file.id);
      if (localPreview) {
        onExpandImage(localPreview);
        return;
      }
      if (file.uploadedAttachmentId === undefined || file.uploadEnvironmentId !== environmentId) {
        return;
      }
      const persistedPreview = buildAttachmentVideoPreview(environmentId, {
        type: "file",
        id: file.uploadedAttachmentId,
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
      });
      if (persistedPreview) onExpandImage(persistedPreview);
    },
    openPullRequest: (event: React.MouseEvent<HTMLElement>, url: string) => {
      openPrLink(event, url);
    },
  };
  const [isComposerFooterCompact, setIsComposerFooterCompact] = useState(false);
  const [isComposerPrimaryActionsCompact, setIsComposerPrimaryActionsCompact] = useState(false);
  const [isComposerTelemetryWrapped, setIsComposerTelemetryWrapped] = useState(false);
  const [splitArenaDialogOpen, setSplitArenaDialogOpen] = useState(false);
  const [splitArenaInitialPrompt, setSplitArenaInitialPrompt] = useState("");
  const activeArenaThreadRef = activeThreadId
    ? scopeThreadRef(environmentId, activeThreadId)
    : null;
  const arenaSessionsById = useSplitArenaStore((state) => state.sessionsById);
  const activeArenaMembership = findActiveArenaForThread(arenaSessionsById, activeArenaThreadRef);
  const { busyKey: arenaBusyKey, adoptCompetitor: adoptArenaCompetitor } = useSplitArenaActions();
  const splitArenaAvailable = Boolean(
    activeProjectId && props.splitArenaProjectCwd && props.splitArenaBaseBranch && !isBtwComposer,
  );
  const openSplitArenaDialog = (seedPrompt?: string) => {
    if (!splitArenaAvailable) return;
    setSplitArenaInitialPrompt(seedPrompt ?? promptRef.current);
    setSplitArenaDialogOpen(true);
  };

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- observes composer form resizes to switch the footer and primary actions between compact layouts
  useLayoutEffect(() => {
    const composerForm = composerFormRef.current;
    if (!composerForm) return;
    const measureCompactLayouts = () => {
      const composerFormWidth = composerForm.clientWidth;
      const options = { hasWideActions: composerFooterHasWideActions };
      setIsComposerFooterCompact(shouldUseCompactComposerFooter(composerFormWidth));
      setIsComposerPrimaryActionsCompact(
        shouldUseCompactComposerFooter(composerFormWidth, options) &&
          shouldUseCompactComposerPrimaryActions(composerFormWidth, options),
      );
      setIsComposerTelemetryWrapped(shouldWrapComposerTelemetryRow(composerFormWidth));
    };

    measureCompactLayouts();
    return observeResize(composerForm, measureCompactLayouts);
  }, [composerFooterHasWideActions]);
  // A compact footer gives the dictation capsule the whole row beside the send button.
  const dictationTakesFooter = isComposerFooterCompact && speechInput.state.phase !== "idle";
  const collapsedComposerImagePreviews =
    standaloneComposerImages.length > 0 ? (
      <ComposerRestingImagePreviews
        images={standaloneComposerImages}
        allImages={composerImages}
        resolvedTheme={resolvedTheme}
        onExpandImage={onExpandImage}
        onCopySnapshot={copyComposerSnapshotStable}
        onShowMore={expandMobileComposer}
      />
    ) : null;
  const { active: panelAnimationsActive, durationMs: panelAnimationDurationMs } =
    usePanelAnimationSettings();
  const composerMainSurfaceRef = useComposerRestingTransition(
    composerControlsCollapsed,
    restingComposerControlsRef,
    onComposerOverlayHeightChange,
    panelAnimationsActive,
    panelAnimationDurationMs,
  );
  const restingHiddenBlockCount = showInlineRestingControls
    ? restingControlsHiddenBlockCount
    : composerControlsCollapsed
      ? 0
      : expandedControlsHiddenBlockCount;
  const iconOnlyBlockCount = showInlineRestingControls
    ? restingControlsIconOnlyBlockCount
    : composerControlsCollapsed
      ? 0
      : expandedControlsIconOnlyBlockCount;
  const composerControls = (
    <ComposerControlsBar
      environmentId={environmentId}
      workspaceCwd={gitCwd}
      routeKind={routeKind}
      routeThreadRef={routeThreadRef}
      draftId={draftId}
      selectedProvider={selectedProvider}
      selectedInstanceId={selectedInstanceId}
      selectedModel={selectedModel}
      selectedProviderModels={composerDraftSession.selectedProviderModels}
      composerModelOptions={composerDraftSession.composerModelOptions}
      reportedModelSelection={reportedModelSelection}
      promptUltrathink={composerEditorState.promptUltrathink}
      onPromptEdit={composerEditorState.editPromptFromTraitsStable}
      compatibleRuntimeMode={compatibleRuntimeMode}
      defaultRuntimeMode={props.defaultRuntimeMode}
      compatibleRuntimeModeOptions={compatibleRuntimeModeOptions}
      readOnlyBtwLock={props.readOnlyBtwLock}
      btwModeCeiling={props.btwParentRuntimeModeCeiling}
      chiefWorkspaceMode={chiefWorkspaceMode}
      handleRuntimeModeChange={handleEffectiveRuntimeModeChange}
      composerControlsCollapsed={composerControlsCollapsed}
      effortDisplay={settings.effortDisplay}
      permissionsShownInStrip={
        props.permissionsShownInStrip || (!composerControlsCollapsed && !showProviderUnavailable)
      }
      composerControlsHidden={composerEditorState.composerControlsHidden}
      restingHiddenBlockCount={restingHiddenBlockCount}
      iconOnlyBlockCount={iconOnlyBlockCount}
      showProviderUnavailable={showProviderUnavailable}
      providerSetupInstanceId={composerDraftSession.providerSetupInstanceId}
      onOpenProviderSetup={onOpenProviderSetup}
      providerCatalogPending={composerDraftSession.providerCatalogPending}
      isSendBusy={isSendBusy}
      multipleModelsEnabled={!isBtwComposer && routeKind === "draft" && supportsMultipleModels}
      multipleModelSelections={multipleModelSelections}
      onMultipleModelSelectionsChange={
        composerDraftSession.handleMultipleModelSelectionsChangeStable
      }
      selectedModelSelection={selectedModelSelection}
      onProviderModelSelect={onProviderModelSelect}
      activeThreadModelSelection={activeThreadModelSelection}
      selectedModelForPickerWithCustomFallback={selectedModelForPickerWithCustomFallback}
      lockedProvider={lockedProvider}
      lockedContinuationGroupKey={composerDraftSession.lockedContinuationGroupKey}
      providerInstanceEntries={providerInstanceEntries}
      keybindings={keybindings}
      modelOptionsByInstance={modelOptionsByInstance}
      terminalOpen={terminalOpen}
      modelPickerOpen={composerEditorState.isComposerModelPickerOpen}
      onModelPickerOpenChange={setIsComposerModelPickerOpen}
      modelPickerIconClassName={composerProviderState.modelPickerIconClassName}
      getModelDisabledReason={getModelDisabledReason}
    />
  );
  // An open question owns the space above the composer. Only a machine problem,
  // which is why an answer could not go through, stays beside it.
  const replyTo = composerDraft?.replyTo ?? null;
  const draftRunsLocally = composerRunsDraftLocally({
    text: prompt,
    holdsOnlyText:
      composerImages.length + composerFiles.length === 0 &&
      composerSendState.sendableTerminalContexts.length === 0 &&
      composerPreviewAnnotations.length === 0 &&
      composerReviewComments.length === 0 &&
      composerThreadContexts.length === 0 &&
      composerEnvironmentContexts.length === 0 &&
      replyTo === null,
    sideChat: props.sideChatAvailable === true || (props.sideChatDisabledReason ?? null) !== null,
    usageLimits: props.onUsageLimitsCommand !== undefined,
    codexFeedback: selectedProvider === "codex" && multipleModelSelections === null,
    freshSession: props.onFreshSession !== undefined,
  });
  const replyBannerItems: readonly ComposerBannerStackItem[] = replyTo
    ? [
        {
          id: "reply-to",
          variant: "default",
          icon: <ReplyIcon />,
          title: replyTo.subagents
            ? gt("Replying to {titles}", {
                titles: replyTo.subagents.map((subagent) => subagent.title).join(", "),
              })
            : gt("Replying to", { $context: "banner title; the message being replied to follows" }),
          description: (
            <button
              type="button"
              className="cursor-pointer hover:text-foreground"
              onClick={() => {
                const { citation } = replyTo;
                const source = readThreadShell(
                  scopeThreadRef(citation.environmentId, citation.threadId),
                );
                void navigate(assistantCitationNavigation(citation, source));
              }}
            >
              {assistantCitationLabel(replyTo.citation)}
            </button>
          ),
          dismissLabel: gt("Cancel reply"),
          onDismiss: () => setComposerDraftReplyTo(composerDraftTarget, null),
        },
      ]
    : [];
  const bannerItems: readonly ComposerBannerStackItem[] =
    runtimeModeCeilingDenial === undefined || activePendingProgress
      ? [...props.bannerItems, ...replyBannerItems]
      : [
          ...props.bannerItems,
          ...replyBannerItems,
          {
            id: "managed-runtime-mode",
            variant: "warning",
            icon: <BuildingIcon />,
            title: runtimeModeCeilingDenial,
            ...(runtimeModeCeilingFallback === undefined
              ? {}
              : {
                  actions: (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => handleRuntimeModeChange(runtimeModeCeilingFallback)}
                    >
                      <T>
                        Switch to{" "}
                        <Var>{m(runtimeModeConfig[runtimeModeCeilingFallback].label)}</Var>
                      </T>
                    </Button>
                  ),
                }),
          },
        ];
  const shelfItems = hasBlockingComposerTopDrawer
    ? bannerItems.filter(
        (item) =>
          item.id === HELD_COMPOSER_SEND_BANNER_ID ||
          (item.group === "environment" &&
            (item.variant === "error" || item.variant === "warning")),
      )
    : bannerItems;

  // Built outside the form's JSX so typing, which rebuilds that JSX, leaves them cached.
  const composerAttachmentMediaRow =
    !isComposerCollapsedMobile &&
    (uncommittedSnapShotIds.length > 0 ||
      composerVideos.length > 0 ||
      standaloneComposerImages.length > 0 ||
      preparingComposerImages.length > 0) ? (
      <ComposerAttachmentMediaRow
        images={composerImages}
        expandedImages={standaloneComposerImages}
        preparingImages={preparingComposerImages}
        videos={composerVideos}
        pendingSnapShotAnimations={composerDraftSession.pendingSnapShotAnimations}
        pendingSnapShotIds={composerDraftSession.pendingSnapShotIds}
        uncommittedSnapShotIds={uncommittedSnapShotIds}
        nonPersistedImageIds={composerDraftSession.nonPersistedComposerImageIds}
        snapShotAnimations={settings.snapShotAnimations}
        supportsAttachmentUploads={supportsAttachmentUploads}
        maxFileAttachmentBytes={maxFileAttachmentBytes}
        environmentId={environmentId}
        attachmentDraftTarget={attachmentDraftTarget}
        canOperateThread={canOperateThread}
        onCopySnapshot={copyComposerSnapshotStable}
        onExpandImage={onExpandImage}
        onFileOpen={onFileOpen}
        onRemoveImage={composerInputHandlers.removeComposerImage}
        onRemoveFile={removeComposerFileFromDraft}
      />
    ) : null;
  const composerAttachmentFileList =
    !isComposerCollapsedMobile && composerOtherFiles.length > 0 ? (
      <ComposerAttachmentFileList
        files={composerOtherFiles}
        resolvedTheme={resolvedTheme}
        supportsAttachmentUploads={supportsAttachmentUploads}
        maxFileAttachmentBytes={maxFileAttachmentBytes}
        fileStagingLimit={composerDraftSession.fileStagingLimit}
        environmentId={environmentId}
        attachmentDraftTarget={attachmentDraftTarget}
        canOperateThread={canOperateThread}
        onPreviewFile={setPreviewFileId}
        onRemoveFile={removeComposerFileFromDraft}
      />
    ) : null;
  const composerAttachButton = showComposerAttachAction ? (
    <ComposerAttachButton
      addComposerAttachments={composerInputHandlers.addComposerAttachments}
      focusComposer={focusComposer}
    />
  ) : null;
  const requiresModifierToSend = composerRequiresModifier(settings.sendShortcut, prompt);
  const primarySendShortcutLabel = requiresModifierToSend
    ? formatShortcutLabel({
        key: "enter",
        modKey: true,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      })
    : formatShortcutLabel({
        key: "enter",
        modKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      });
  const alternateShortcutLabel = formatShortcutLabelsForCommand(
    keybindings,
    "composer.sendAlternate",
    {
      context: {
        composerFocus: true,
        draftThreadRoute: routeKind === "draft",
        turnRunning: true,
        composerRequiresModifier: requiresModifierToSend,
      },
    },
  );
  const stopShortcutLabel = formatShortcutLabelsForCommand(keybindings, "thread.stop", {
    context: {
      composerFocus: true,
      draftThreadRoute: routeKind === "draft",
      turnRunning: true,
    },
  });
  const isTurnRunningForComposer = isThreadRunning && !draftRunsLocally;
  const roofHidden =
    isBtwComposer ||
    shouldHideComposerMascot({
      hiddenThread,
      backgroundThread,
      isComposerCollapsedMobile,
      inVisibleSplitPane,
    });
  const mascotPlugin = useComposerMascotPlugin(roofHidden);
  const showMascot = mascotPlugin !== null && mascotPlugin.manifest.config?.enabled !== false;
  const latestMascotThreadRun = showMascot
    ? activeThreadRuns.reduce<(typeof activeThreadRuns)[number] | null>(
        (latest, run) => (latest === null || run.ordinal >= latest.ordinal ? run : latest),
        null,
      )
    : null;
  const canSteerEmptyQueue = canSteerEmptyQueuedRuns({
    routeKind,
    isTurnRunning: isTurnRunningForComposer,
    canSteer,
    canPromoteToSteer: queueWorkflow?.canPromoteToSteer === true,
    hasActiveRun: queueWorkflow?.activeRun != null,
    steerableQueuedCount,
    isEditingQueuedMessage,
    isSendBusy,
    isSendHeld: composerSendHeld,
    hasPendingProgress: Boolean(activePendingProgress),
    isComposerApprovalState,
    hasMessageToSend,
  });
  const stopPlaceholderSuffix = stopShortcutLabel
    ? gt(", {shortcut} to stop", { shortcut: stopShortcutLabel })
    : "";
  const runningIdlePlaceholder =
    isTurnRunningForComposer && !isEditingQueuedMessage
      ? canSteerEmptyQueue && alternateShortcutLabel
        ? gt("Press {shortcut} to steer next queued message ({count})", {
            shortcut: alternateShortcutLabel,
            count: steerableQueuedCount,
          })
        : followUpBehavior === "queue"
          ? alternateShortcutLabel && canSteer
            ? gt("Running: {primary} to queue, {alternate} to send now{stop}", {
                primary: primarySendShortcutLabel,
                alternate: alternateShortcutLabel,
                stop: stopPlaceholderSuffix,
              })
            : gt("Running: {primary} to queue without interrupting{stop}", {
                primary: primarySendShortcutLabel,
                stop: stopPlaceholderSuffix,
              })
          : alternateShortcutLabel && canSteer
            ? gt("Running: {primary} to steer, {alternate} to queue{stop}", {
                primary: primarySendShortcutLabel,
                alternate: alternateShortcutLabel,
                stop: stopPlaceholderSuffix,
              })
            : null
      : null;

  return (
    <>
      <form
        ref={composerFormRef}
        onSubmit={composerSubmission.submitComposerStable}
        onKeyDown={(event) => {
          if (
            event.key === "Escape" &&
            composerSendHeld &&
            !event.defaultPrevented &&
            !event.nativeEvent.isComposing &&
            event.nativeEvent.keyCode !== 229
          ) {
            event.preventDefault();
            cancelHeldSend();
          }
        }}
        onFocusCapture={(event) => {
          const activeElement = event.target;
          if (
            activeElement instanceof Element &&
            activeElement.closest('[data-testid="composer-editor"]')
          ) {
            onTypingGuardFocus();
          }
          if (composerControlsCollapsed && isInsideRestingComposerControlScope(activeElement)) {
            return;
          }
          if (isInsideCollapsedComposerControls(activeElement)) {
            return;
          }
          if (composerBlurFrameRef.current !== null) {
            window.cancelAnimationFrame(composerBlurFrameRef.current);
            composerBlurFrameRef.current = null;
          }
          setIsComposerFocused(true);
        }}
        onBlurCapture={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest('[data-testid="composer-editor"]')
          ) {
            onTypingGuardBlur();
          }
          scheduleComposerCollapseCheck();
        }}
        onDragEnterCapture={(event) => {
          if (isInsideRestingComposerControlScope(event.target)) return;
          composerMentionDragHandlers.onDragEnter(event);
        }}
        onDragOverCapture={(event) => {
          if (isInsideRestingComposerControlScope(event.target)) return;
          composerMentionDragHandlers.onDragOver(event);
        }}
        onDragLeaveCapture={(event) => {
          if (isInsideRestingComposerControlScope(event.target)) return;
          onComposerMentionDragLeaveCapture(event);
        }}
        onDropCapture={(event) => {
          if (isInsideRestingComposerControlScope(event.target)) return;
          composerMentionDragHandlers.onDrop(event);
        }}
        className="mx-auto w-full min-w-0 max-w-[var(--pmx-chat-content-max-width,var(--chat-content-max-width,960px))]"
        data-chat-composer-form="true"
        {...threadContextDropTargetProps()}
      >
        <ComposerBanner.Dock>
          <ComposerBanner.Column>
            <ComposerBannerStack items={shelfItems} />
            {showComposerTopDrawer ? (
              <ComposerBanner.Attachment className="will-change-[transform,opacity] transition-[opacity,transform] duration-180 ease-drawer starting:translate-y-1.5 starting:opacity-0 motion-reduce:transition-none motion-reduce:starting:translate-y-0">
                <ComposerBanner.Root
                  data-chat-composer-top-drawer="true"
                  variant={
                    showComposerApprovalCard
                      ? activePendingApprovalExtremeRisk
                        ? "error"
                        : "warning"
                      : "info"
                  }
                >
                  {showComposerApprovalCard && activePendingApproval && onRespondToApproval ? (
                    <ComposerPendingApprovalCard
                      approval={activePendingApproval}
                      pendingCount={composerEditorState.visiblePendingApprovalCount}
                      isResponding={
                        activePendingIsResponding ||
                        respondingRequestIds.includes(activePendingApproval.requestId)
                      }
                      canOperateThread={canOperateThread}
                      isChiefWorkspace={composerEditorState.isChiefWorkspace}
                      onRespondToApproval={onRespondToApproval}
                    />
                  ) : null}
                  {pendingUserInputs.length > 0 ? (
                    <ComposerPendingUserInputPanel
                      pendingUserInputs={pendingUserInputs}
                      cwd={gitCwd ?? undefined}
                      threadRef={routeThreadRef}
                      disabled={
                        !canOperateThread ||
                        primaryActionEnvironmentUnavailable ||
                        primaryActionSendDisabledReason !== null
                      }
                      respondingRequestIds={
                        activePendingIsResponding && activePendingUserInput
                          ? [...respondingRequestIds, activePendingUserInput.requestId]
                          : respondingRequestIds
                      }
                      answers={composerDraftSession.activePendingDraftAnswers}
                      questionIndex={composerDraftSession.activePendingQuestionIndex}
                      canAdvance={pendingPrimaryAction?.canAdvance ?? false}
                      canSubmit={voiceInputActive || (pendingPrimaryAction?.isComplete ?? false)}
                      onToggleOption={onSelectActivePendingUserInputOption}
                      onAdvance={onAdvanceActivePendingUserInput}
                      onPreviousQuestion={onPreviousActivePendingUserInputQuestion}
                      onSubmitAnswer={() => {
                        submitComposer(undefined, "auto", "foreground");
                      }}
                      onDismiss={onDismissActivePendingUserInput}
                    />
                  ) : null}
                </ComposerBanner.Root>
              </ComposerBanner.Attachment>
            ) : null}
          </ComposerBanner.Column>
          <ComposerStashBadge
            count={stashQueue.length}
            menuOpen={isStashMenuOpen}
            pulseKey={composerSubmission.stashPulseKey}
            onToggleMenu={composerSubmission.toggleStashMenuStable}
          />
        </ComposerBanner.Dock>
        <div className="relative">
          {showMascot ? (
            <RenderErrorBoundary fallback={null} resetKeys={[mascotPlugin.version]}>
              <Suspense fallback={null}>
                <ComposerMascotRoofStage
                  plugin={mascotPlugin}
                  selectedModel={selectedModelForPickerWithCustomFallback || selectedModel || null}
                  providerStatus={composerDraftSession.selectedProviderStatus}
                  driverKind={selectedProvider ?? null}
                  instanceId={selectedInstanceId ?? null}
                  isWorking={isTurnRunningForComposer || isSendBusy}
                  isWaiting={
                    showComposerApprovalCard ||
                    pendingUserInputs.length > 0 ||
                    latestMascotThreadRun?.status === "waiting"
                  }
                  hasTopDrawerOverlap={
                    showComposerTopDrawer ||
                    shelfItems.length > 0 ||
                    Boolean(props.hasPinnedQueueAbove)
                  }
                  latestRunId={latestMascotThreadRun?.id ?? null}
                  latestRunStatus={latestMascotThreadRun?.status ?? null}
                  promptLength={prompt.length}
                  promptActive={prompt.trim().length > 0}
                  onOpenExtensionsSidebar={props.onOpenExtensionsSidebar}
                  hidden={roofHidden}
                />
              </Suspense>
            </RenderErrorBoundary>
          ) : null}
          <ComposerSeasonalPropStage
            hasTopDrawerOverlap={
              showComposerTopDrawer || shelfItems.length > 0 || Boolean(props.hasPinnedQueueAbove)
            }
            hidden={roofHidden}
          />
          <ComposerSurface.Main
            ref={composerMainSurfaceRef}
            data-inline-resting-controls="true"
            data-pmx-composer-layout={isBtwComposer ? "btw" : "agy"}
            data-pmx-btw-composer={isBtwComposer ? "1" : undefined}
            data-pmx-composer-active={isTurnRunningForComposer || isSendBusy ? "1" : "0"}
            className={cn(
              isBtwComposer ? "rounded-2xl p-1" : "rounded-3xl p-1",
              composerProviderState.composerFrameClassName,
            )}
          >
            {/* 上方存在排队消息 / 抽屉 / 货架等叠层时，隐藏 Pet 与季节吉祥物以兼容排版，但保留季节/节气上下文堆条 */}
            <ComposerSeasonalFrameOverlay
              layer="roof"
              hideRoofBuildup={isBtwComposer || isComposerCollapsedMobile}
              compactOverlap={
                showComposerTopDrawer || shelfItems.length > 0 || Boolean(props.hasPinnedQueueAbove)
              }
            />
            {!isComposerCollapsedMobile && !isBtwComposer ? (
              <div
                data-pmx-composer-top-tray="1"
                className="relative z-[1] flex min-w-0 flex-wrap items-center justify-between gap-1 px-2 pb-1.5 pt-0.5 text-xs"
              >
                <ComposerWorkspaceLocationBar variant="top-tray" target={composerDraftTarget} />
                <div className="ms-auto flex shrink-0 items-center gap-1">
                  {activeArenaMembership !== null ? (
                    (() => {
                      const { arena, competitor } = activeArenaMembership;
                      const adoptKey = `adopt:${arenaThreadKey(competitor.threadRef)}`;
                      const isAdoptingThis = arenaBusyKey === adoptKey;
                      const branchSuffix = formatArenaBranchSuffix(competitor.branch);
                      return (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                data-composer-arena-adopt-button="true"
                                data-composer-arena-branch={branchSuffix}
                                disabled={arenaBusyKey !== null}
                                aria-label={gt("Adopt this branch")}
                                onClick={() => void adoptArenaCompetitor(arena, competitor)}
                                className="motion-press inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-diff-addition/45 bg-diff-addition/14 px-2 text-2xs font-medium text-foreground transition-colors outline-none hover:bg-diff-addition/24 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-diff-addition/40 active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                {isAdoptingThis ? (
                                  <Loader2Icon
                                    className="size-3 shrink-0 animate-spin text-diff-addition"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <GitMergeIcon
                                    className="size-3 shrink-0 text-diff-addition"
                                    aria-hidden="true"
                                  />
                                )}
                                <span className="whitespace-nowrap">
                                  {isAdoptingThis ? gt("Merging...") : gt("Adopt this branch")}
                                </span>
                              </button>
                            }
                          />
                          <TooltipPopup side="top">
                            {gt("Adopt {branch} into {base} and clean up other arena branches", {
                              branch: branchSuffix,
                              base: arena.baseBranch,
                            })}
                          </TooltipPopup>
                        </Tooltip>
                      );
                    })()
                  ) : splitArenaAvailable ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            data-composer-split-arena-button="true"
                            aria-label={gt("Split Arena (multi-model comparison)")}
                            onClick={() => openSplitArenaDialog(promptRef.current)}
                            className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-transparent text-foreground/78 transition-colors outline-none hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-foreground/25 dark:text-foreground/76 dark:hover:bg-white/10 dark:hover:text-foreground"
                          >
                            <SwordsIcon
                              className="size-3.5 shrink-0 opacity-75"
                              aria-hidden="true"
                            />
                          </button>
                        }
                      />
                      <TooltipPopup side="top">
                        {gt("Compare 2–4 models side by side in isolated Git worktrees")}
                      </TooltipPopup>
                    </Tooltip>
                  ) : null}
                  <ComposerCollaboratorsPopover
                    draftTarget={composerDraftTarget}
                    providerInstanceEntries={providerInstanceEntries}
                    modelOptionsByInstance={modelOptionsByInstance}
                    disabled={!canOperateThread}
                  />
                </div>
              </div>
            ) : null}
            <div
              ref={composerSurfaceRef}
              data-pmx-composer-inner-card="1"
              data-chat-composer-surface="true"
              data-chat-composer-mobile-collapsed={isComposerCollapsedMobile ? "true" : "false"}
              className={cn(
                "relative overflow-hidden rounded-2xl transition-[background-color] duration-200",
                "in-data-[thread-context-over]:bg-accent/45 in-data-[thread-context-over]:ring-1 in-data-[thread-context-over]:ring-inset in-data-[thread-context-over]:ring-primary/70",
                isDragOverComposer ? "bg-accent/45 ring-1 ring-inset ring-primary/70" : null,
                projectSelectionRequired ? "opacity-75" : null,
                composerProviderState.composerSurfaceClassName,
              )}
            >
              <ComposerSeasonalFrameOverlay layer="frame" />
              <div className="relative z-[1]">
                {showCollapsedMobilePromptRow ? (
                  <div className="flex items-center justify-between gap-2 px-3 py-2">
                    <button
                      type="button"
                      data-chat-composer-transition-prompt="true"
                      className={cn(
                        "min-w-0 flex-1 truncate bg-transparent p-0 text-left text-sm focus:outline-none",
                        prompt.trim() ? "text-foreground" : "text-placeholder",
                      )}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={composerSubmission.expandMobileComposerStable}
                      aria-label={gt("Expand composer")}
                    >
                      {prompt.trim() ? (
                        <CollapsedComposerPromptPreview
                          prompt={prompt}
                          skills={selectedProviderSkills}
                          contextRecords={composerContextRecords}
                          theme={resolvedTheme}
                        />
                      ) : showProviderUnavailable ? (
                        gt("Enable a provider in Settings")
                      ) : (
                        gt("Ask anything...")
                      )}
                    </button>
                    {collapsedComposerImagePreviews}
                    <CollapsedComposerStopAction
                      key={`${environmentId}:${activeThreadId ?? "new"}`}
                      canOperateThread={canOperateThread}
                      canInterrupt={canInterrupt}
                      runId={activeThread?.runtime?.activeRunId ?? null}
                      hasSendableContent={hasMessageToSend}
                      isEditingQueuedMessage={isEditingQueuedMessage}
                      stopShortcutLabel={stopShortcutLabel}
                      onInterrupt={handleInterruptPrimaryActionStable}
                    >
                      <button
                        type="button"
                        data-chat-composer-transition-actions="true"
                        className="flex size-8 shrink-0 items-center justify-center rounded-full bg-message-action text-message-action-foreground hover:brightness-110 disabled:opacity-64"
                        style={
                          !collapsedComposerPrimaryActionDisabled
                            ? {
                                backgroundColor: "var(--pmx-accent, var(--message-action))",
                                color: "var(--pmx-accent-ink, var(--message-action-foreground))",
                              }
                            : undefined
                        }
                        disabled={collapsedComposerPrimaryActionDisabled}
                        aria-label={composerEditorState.collapsedComposerPrimaryActionLabel}
                        aria-busy={composerSendHeld || isSendBusy || undefined}
                        onPointerDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (showResumeAction) onResume();
                          else if (props.resumeCompactionTokens !== null && !props.keepFullHistory)
                            expandMobileComposer();
                          else submitComposer();
                        }}
                      >
                        {composerSendHeld || isSendBusy ? (
                          <Spinner size="sm" aria-hidden="true" />
                        ) : showResumeAction ? (
                          <PlayIcon className="size-4 fill-current" aria-hidden="true" />
                        ) : (
                          <ArrowRightIcon
                            className="size-4"
                            aria-hidden="true"
                            data-composer-send-icon="arrow-right"
                          />
                        )}
                      </button>
                    </CollapsedComposerStopAction>
                  </div>
                ) : null}

                <div
                  ref={(node) => {
                    setComposerMenuAnchor(node);
                    const stopObserving = observeWrappedPrompt(node);
                    return () => {
                      setComposerMenuAnchor(null);
                      stopObserving?.();
                    };
                  }}
                  data-chat-composer-body="true"
                  className={cn(
                    "relative px-3.5 pb-1.5",
                    "pt-2.5 sm:pt-3",
                    isComposerCollapsedMobile && "hidden",
                  )}
                >
                  {isStashMenuOpen && !composerMenuOpen && (
                    <ComposerCommandMenuLayer anchor={composerMenuAnchor} canOverflowTop>
                      <ComposerStashMenu
                        composerFormRef={composerFormRef}
                        entries={stashQueue}
                        stashShortcutLabel={shortcutLabelForCommand(keybindings, "composer.stash", {
                          context: {
                            terminalFocus: false,
                            terminalOpen,
                            modelPickerOpen: false,
                          },
                        })}
                        onRestore={composerSubmission.restoreStashEntryStable}
                        onDelete={composerSubmission.deleteStashEntryStable}
                        onClose={() => setIsStashMenuOpen(false)}
                      />
                    </ComposerCommandMenuLayer>
                  )}

                  <div role="status" aria-atomic="true" className="sr-only">
                    {composerSuggestionsVisible && composerMenuItems.length === 0
                      ? isComposerMenuLoading
                        ? composerTriggerKind === "pull-request"
                          ? gt("Finding pull request...")
                          : composerTriggerKind === "skill" ||
                              composerTriggerKind === "slash-command"
                            ? gt("Searching workspace skills...")
                            : gt("Searching workspace files...")
                        : composerMenuEmptyState
                      : ""}
                  </div>
                  {composerSuggestionsVisible && (
                    <ComposerCommandMenuLayer anchor={composerMenuAnchor}>
                      <ComposerCommandMenu
                        listId={composerSuggestionListId}
                        items={composerMenuItems}
                        resolvedTheme={resolvedTheme}
                        isLoading={isComposerMenuLoading}
                        triggerKind={composerTriggerKind}
                        emptyStateText={composerMenuEmptyState}
                        activeItemId={activeComposerMenuItem?.id ?? null}
                        onHighlightedItemChange={
                          composerPromptActions.onComposerMenuItemHighlightedStable
                        }
                        onSelect={composerPromptActions.onSelectComposerItemStable}
                      />
                    </ComposerCommandMenuLayer>
                  )}

                  {hasComposerTopAttachmentStrip({
                    collapsedMobile: isComposerCollapsedMobile,
                    hasPendingUserInputs: pendingUserInputs.length > 0,
                    editingQueuedAttachmentCount: editingQueuedAttachments?.length ?? 0,
                    hasMediaRow: composerAttachmentMediaRow !== null,
                    hasFileList: composerAttachmentFileList !== null,
                  }) ? (
                    <div
                      data-composer-attachment-divider="true"
                      className="mb-2.5 border-b border-border/55 [&>*:last-child]:mb-2.5 [[data-pmx-glass='1']_&]:border-white/12"
                    >
                      {!isComposerCollapsedMobile &&
                        pendingUserInputs.length === 0 &&
                        editingQueuedAttachments !== null &&
                        editingQueuedAttachments.length > 0 && (
                          <ComposerQueuedAttachmentRow
                            attachments={editingQueuedAttachments}
                            onRemove={onRemoveEditingQueuedAttachment}
                          />
                        )}
                      {composerAttachmentMediaRow}
                      {composerAttachmentFileList}
                    </div>
                  ) : null}

                  <div
                    className={cn(
                      "relative transition-opacity duration-150",
                      composerSendHeld && "opacity-65",
                    )}
                  >
                    {previewFile ? (
                      <ComposerFilePreviewDialog
                        file={previewFile}
                        onRemove={removeComposerFileFromDraft}
                        onPreviewFileIdChange={setPreviewFileId}
                      />
                    ) : null}
                    <ComposerContextActionsContext value={composerContextActions}>
                      <ComposerPromptEditor
                        draftKey={composerDraftSession.composerDraftTargetKey}
                        // Switching threads lands focus here, so the label names the thread.
                        ariaLabel={
                          activeThread
                            ? gt("Message {title}", { title: activeThread.title })
                            : gt("Message", { $context: "noun, label of the message input" })
                        }
                        suggestionListId={composerSuggestionListId}
                        activeSuggestionId={
                          composerSuggestionListVisible && activeComposerMenuItem
                            ? composerSuggestionOptionId(
                                composerSuggestionListId,
                                activeComposerMenuItem.id,
                              )
                            : undefined
                        }
                        editorRef={composerEditorRef}
                        richTextEnabled={settings.composerRichTextEnabled}
                        literalText={composerDraftSession.isLiteralPendingAnswer}
                        isPathQueryActive={composerInputHandlers.isPathQueryActiveStable}
                        value={activePendingProgress ? activePendingProgress.customAnswer : prompt}
                        cursor={composerEditorState.composerCursor}
                        contextRecords={composerContextRecords}
                        buildContextClipboardFragment={
                          composerEditorState.buildContextClipboardFragmentStable
                        }
                        importContextFragment={composerEditorState.importContextFragmentStable}
                        skills={selectedProviderSkills}
                        className={cn(showMobilePendingAnswerActions && "max-sm:pb-12")}
                        onChange={composerPromptActions.onPromptChangeStable}
                        onCommandKeyDown={composerInputHandlers.onComposerCommandKeyStable}
                        onPageScrollKeyDown={onPageScrollKeyDown}
                        onPageScrollKeyUp={onPageScrollKeyUp}
                        onPageScrollRelease={onPageScrollRelease}
                        onCitationSubmitAndSend={composerSubmission.submitCitationAndSendStable}
                        onCitationDraftSave={composerSubmission.saveCitationDraftToPromptStable}
                        onPaste={composerInputHandlers.onComposerPasteStable}
                        placeholder={(() => {
                          if (isComposerApprovalState) {
                            return activePendingApproval?.supportsFeedback
                              ? gt("Send feedback to decline this request")
                              : gt("Send a message to decline and redirect the agent");
                          }
                          if (activePendingProgress) {
                            if (isChoiceOnlyPendingQuestion) return gt("Choose an option above");
                            if (activePendingProgress.activeQuestion?.options.length === 0) {
                              return gt("Type your answer");
                            }
                            return gt(
                              "Type your own answer, or leave this blank to use the selected option",
                            );
                          }
                          if (projectSelectionRequired) {
                            return gt("Choose a project above to start a thread");
                          }
                          if (showProviderUnavailable) {
                            return gt("Enable a provider in Settings to send a message");
                          }
                          return (
                            runningIdlePlaceholder ??
                            offeredPromptSuggestion ??
                            (isBtwComposer
                              ? gt("Ask a side question, @ mention files, / commands")
                              : m(ORCA_COMPOSER_PLACEHOLDER))
                          );
                        })()}
                        placeholderSuffix={
                          offeredPromptSuggestion !== null ? (
                            // The placeholder ignores pointer events so clicks reach the editor; only this hint opts back in.
                            <button
                              type="button"
                              tabIndex={-1}
                              aria-label={gt("Use suggested prompt")}
                              className="pointer-events-auto ml-2 inline-flex cursor-pointer rounded align-[1px] [&:hover_kbd]:text-foreground"
                              onPointerDown={(event) => event.preventDefault()}
                              onClick={() => {
                                const accepted = promptSuggestionToAccept(
                                  offeredPromptSuggestion,
                                  promptRef.current,
                                );
                                if (accepted !== null) applyPromptReplacementStable(0, 0, accepted);
                              }}
                            >
                              <Kbd variant="outline">⇥ Tab</Kbd>
                            </button>
                          ) : undefined
                        }
                        disabled={
                          projectSelectionRequired ||
                          isChoiceOnlyPendingQuestion ||
                          activePendingIsResponding ||
                          speechInput.freezesEditor
                        }
                      />
                    </ComposerContextActionsContext>
                    {showMobilePendingAnswerActions ? (
                      <div
                        data-chat-composer-mobile-pending-actions="true"
                        className="absolute bottom-0 right-0 flex items-center justify-end gap-1"
                      >
                        <ComposerPrimaryActions
                          compact
                          canOperateThread={canOperateThread}
                          pendingAction={pendingPrimaryAction}
                          isRunning={false}
                          canInterrupt={false}
                          isSendBusy={isSendBusy}
                          sendDisabledReason={primaryActionSendDisabledReason}
                          isEnvironmentUnavailable={primaryActionEnvironmentUnavailable}
                          isPreparingWorktree={false}
                          hasSendableContent={false}
                          preserveComposerFocusOnPointerDown
                          onPreviousPendingQuestion={onPreviousActivePendingUserInputQuestion}
                          onInterrupt={handleInterruptPrimaryActionStable}
                        />
                      </div>
                    ) : null}
                  </div>
                </div>

                <ComposerPromptLengthValidation
                  message={providerInputSubmissionError ?? composerSubmissionError}
                />

                {speechInput.preview ? (
                  // column-reverse pins the scroll to the bottom; the single inner div keeps the text in normal order.
                  <div
                    aria-label={gt("Live transcription")}
                    className="mx-3 mb-3 flex max-h-32 flex-col-reverse overflow-y-auto rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-sm leading-relaxed break-words whitespace-pre-wrap sm:mx-4"
                  >
                    <div>
                      <span>{speechInput.preview.committed}</span>
                      <span className="text-muted-foreground">{speechInput.preview.tentative}</span>
                    </div>
                  </div>
                ) : null}

                {isComposerCollapsedMobile && speechInput.state.phase === "idle" ? null : (
                  <div
                    data-chat-composer-footer="true"
                    data-composer-telemetry-wrapped={isComposerTelemetryWrapped ? "true" : "false"}
                    className={cn(
                      "flex min-w-0 flex-col gap-1 overflow-visible px-2.5 pb-2 pt-0.5",
                      pendingUserInputs.length > 0 && "pt-2",
                      showMobilePendingAnswerActions &&
                        speechInput.state.phase === "idle" &&
                        "hidden sm:flex",
                    )}
                  >
                    <div className="flex min-w-0 w-full flex-nowrap items-center justify-between gap-2">
                      {!dictationTakesFooter ? (
                        <div
                          data-chat-composer-actions="left"
                          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-clip"
                        >
                          {composerAttachButton}
                          <div
                            ref={attachExpandedComposerControls}
                            data-chat-composer-controls="footer"
                            data-chat-composer-footer-controls="true"
                            className="relative flex min-w-0 flex-1 items-center gap-0.5 overflow-x-clip [&_button]:max-w-full [&_button]:min-w-0"
                          >
                            {composerControls}
                          </div>
                        </div>
                      ) : null}
                      <div
                        data-chat-composer-actions="right"
                        data-chat-composer-transition-actions="true"
                        data-chat-composer-primary-actions-compact={
                          isComposerPrimaryActionsCompact ? "true" : "false"
                        }
                        className={cn(
                          "flex min-w-0 shrink-0 flex-nowrap items-center justify-end gap-1.5",
                          dictationTakesFooter && "flex-1",
                        )}
                      >
                        {!dictationTakesFooter && !isComposerTelemetryWrapped && !hiddenThread ? (
                          <ComposerLiveTelemetryStrip
                            placement="inline"
                            threadId={activeThreadId ?? routeThreadRef.threadId}
                            contextWindow={props.contextWindow ?? null}
                            providerStatuses={providerStatuses}
                            selectedModelId={reportedModelSelection?.model ?? selectedModel ?? null}
                            selectedProvider={selectedProvider ?? null}
                            className="ms-0"
                          />
                        ) : null}
                        {!dictationTakesFooter &&
                        !showProviderUnavailable &&
                        compatibleRuntimeModeOptions.length > 0 ? (
                          <ComposerFooterModeControls
                            runtimeMode={compatibleRuntimeMode}
                            runtimeModeOptions={compatibleRuntimeModeOptions}
                            size="sm"
                            hidden={dictationTakesFooter || composerControlsCollapsed}
                            accessDisplay="icon"
                            emphasized={compatibleRuntimeMode !== props.defaultRuntimeMode}
                            readOnlyBtwLock={props.readOnlyBtwLock === true}
                            btwModeCeiling={props.btwParentRuntimeModeCeiling}
                            chiefWorkspaceMode={chiefWorkspaceMode}
                            onRuntimeModeChange={handleEffectiveRuntimeModeChange}
                          />
                        ) : null}
                        <div
                          data-pmx-composer-primary-cluster="true"
                          className="inline-flex shrink-0 items-center gap-1.5"
                        >
                          <ComposerFooterPrimaryActions
                            // Stop state belongs to one thread; the composer stays mounted across threads.
                            key={`${environmentId}:${activeThreadId ?? "new"}`}
                            compact={isComposerPrimaryActionsCompact}
                            canOperateThread={canOperateThread}
                            pendingAction={pendingPrimaryAction}
                            hidePendingActionButtons={pendingUserInputs.length > 0}
                            isRunning={isTurnRunningForComposer}
                            canInterrupt={canInterrupt}
                            runId={activeThread?.runtime?.activeRunId ?? null}
                            followUpBehavior={followUpBehavior}
                            canSteer={canSteer}
                            sendShortcutLabel={primarySendShortcutLabel}
                            alternateShortcutLabel={alternateShortcutLabel}
                            stopShortcutLabel={stopShortcutLabel}
                            escStopArmed={composerSubmission.escStopArmed}
                            queuedCount={canSteerEmptyQueue ? steerableQueuedCount : 0}
                            voiceInputActive={voiceInputActive}
                            isSendBusy={isSendBusy}
                            isSendHeld={composerSendHeld}
                            sendDisabledReason={primaryActionSendDisabledReason}
                            isEnvironmentUnavailable={primaryActionEnvironmentUnavailable}
                            isPreparingWorktree={isPreparingWorktree}
                            hasSendableContent={hasMessageToSend || voiceInputActive}
                            canResume={showResumeAction}
                            preserveComposerFocusOnPointerDown={
                              composerEditorState.isMobileViewport
                            }
                            isEditingQueuedMessage={isEditingQueuedMessage}
                            onSubmitMessage={composerSubmission.handleSubmitMessageStable}
                            onAlternateSubmitMessage={
                              composerSubmission.handleAlternateSubmitMessageStable
                            }
                            onSteerQueuedMessages={
                              canSteerEmptyQueue ? steerQueuedMessagesStable : undefined
                            }
                            onResume={onResume}
                            onPreviousPendingQuestion={onPreviousActivePendingUserInputQuestion}
                            onInterrupt={handleInterruptPrimaryActionStable}
                            compactBeforeSendTokens={props.resumeCompactionTokens}
                            hideCompactToggle={dictationTakesFooter}
                            keepFullHistory={props.keepFullHistory}
                            onToggleKeepFullHistory={props.onToggleKeepFullHistory}
                          >
                            {speechInput.available ? (
                              <>
                                <ComposerSpeechRecordingPill
                                  state={speechInput.state}
                                  progress={null}
                                  finishShortcutLabel={dictationShortcutLabel}
                                  cancelShortcutLabel="Esc"
                                  level={speechInput.level}
                                  recordingStartedAt={speechInput.recordingStartedAt}
                                  disabled={dictationDisabled}
                                  onStart={() => void speechInput.start()}
                                  onStop={() => void speechInput.stop()}
                                  onCancel={() => speechInput.cancel()}
                                  onSkipPostProcessing={() => speechInput.skipPostProcessing()}
                                />
                                <ComposerSpeechButton
                                  state={speechInput.state}
                                  shortcutLabel={dictationShortcutLabel}
                                  disabled={dictationDisabled}
                                  onStart={() => void speechInput.start()}
                                />
                              </>
                            ) : null}
                            <VoiceInputSetup
                              environmentId={speechInput.transcriptionEnvironmentId}
                              open={speechInput.setup.open}
                              step={speechInput.setup.step}
                              status={speechInput.status}
                              model={speechInput.setup.model}
                              language={speechInput.setup.language}
                              downloading={speechInput.setup.downloading}
                              error={speechInput.setup.error}
                              onOpenChange={speechInput.setup.setOpen}
                              onRetryCatalog={speechInput.setup.retryCatalog}
                              onDownload={() => void speechInput.setup.download()}
                              onCancelDownload={() => void speechInput.setup.cancelDownload()}
                              onStartRecording={() => void speechInput.setup.startRecording()}
                            />
                          </ComposerFooterPrimaryActions>
                        </div>
                      </div>
                    </div>
                    {!dictationTakesFooter && isComposerTelemetryWrapped && !hiddenThread ? (
                      <div
                        data-composer-telemetry-wrap-row="true"
                        className="flex min-w-0 w-full items-center justify-end overflow-x-clip border-t border-border/25 pt-1"
                      >
                        <ComposerLiveTelemetryStrip
                          placement="inline"
                          threadId={activeThreadId ?? routeThreadRef.threadId}
                          contextWindow={props.contextWindow ?? null}
                          providerStatuses={providerStatuses}
                          selectedModelId={reportedModelSelection?.model ?? selectedModel ?? null}
                          selectedProvider={selectedProvider ?? null}
                          className="ms-0"
                        />
                      </div>
                    ) : null}
                  </div>
                )}
                {showInlineRestingControls ? (
                  <div className="h-8">
                    <div
                      ref={setInlineRestingControlsHost}
                      className="absolute bottom-2 inset-x-4 min-w-0"
                    >
                      <div
                        ref={attachRestingComposerControls}
                        data-chat-composer-resting-controls="true"
                        aria-hidden={restingControlsVisible ? undefined : true}
                        inert={restingControlsVisible ? undefined : true}
                        className={cn(
                          "relative flex w-max min-w-0 max-w-full items-center gap-1 text-muted-foreground/70 [&_button]:text-xs!",
                          !restingControlsVisible && "invisible",
                        )}
                      >
                        {composerControls}
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          </ComposerSurface.Main>
        </div>
      </form>
      {splitArenaAvailable &&
      activeProjectId &&
      props.splitArenaProjectCwd &&
      props.splitArenaBaseBranch ? (
        <SplitArenaLaunchDialog
          open={splitArenaDialogOpen}
          onOpenChange={setSplitArenaDialogOpen}
          environmentId={environmentId}
          projectId={activeProjectId}
          projectCwd={props.splitArenaProjectCwd}
          baseBranch={props.splitArenaBaseBranch}
          runtimeMode={compatibleRuntimeMode}
          initialPrompt={splitArenaInitialPrompt}
          currentModelSelection={selectedModelSelection}
          providerInstanceEntries={providerInstanceEntries}
          modelOptionsByInstance={modelOptionsByInstance}
          onLaunched={() => {
            setComposerDraftPrompt(composerDraftTarget, "");
            promptRef.current = "";
          }}
        />
      ) : null}
    </>
  );
});
