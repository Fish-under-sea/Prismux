import { useComposerTypingGuard } from "./useComposerTypingGuard";
import {
  resolveCompatibleRuntimeMode,
  resolveRuntimeModeOptions,
  runtimeModeDenial,
} from "./runtimeModeConfig";
import { usePrimaryEnvironmentId } from "../../state/environments";
import {
  questionAttachmentDraftId,
  trackOpenQuestionAttachmentDraft,
  useQuestionAttachmentPreparation,
} from "../../questionAttachments";
import {
  type ModelSelection,
  type ServerProvider,
  clampManagedRuntimeMode,
  type ProviderInstanceId,
} from "@prismux/core-contracts";
import { createModelSelection, normalizeModelSlug } from "@prismux/core-shared/model";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useGT, useMessages } from "gt-react";
import { getAntigravitySendBlockReason } from "../ChatView.logic";
import { threadHasStarted } from "../../lib/chatThreadActions";
import {
  composerFileNeedsReattach,
  composerTargetKey,
  useComposerDraftStore,
  useComposerThreadDraft,
  useComposerDraftCollaborators,
} from "../../composerDraftStore";
import {
  attachmentsToReleaseOnUploadCapabilityLoss,
  composerOtherFilesForPresentation,
  fileAttachmentCapabilityBlockReason,
  fileAttachmentStagingLimit,
  isPreviewableComposerVideo,
} from "./composerAttachmentFiles";
import {
  releaseAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "../../lib/attachmentUploadQueue";
import { attachmentUploadBlockReason } from "../../lib/attachmentUploadState";
import { toKindScopedComposerContextId } from "@prismux/core-shared/composerContextReferences";
import { composerContextRecordsFromDraft } from "../composerContextPresentation";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import { collectInlineContextIds } from "~/lib/composerContextReferences";
import { getComposerPromptInjectionState } from "./composerProviderState";
import { useApplyThreadModelPick } from "./useApplyThreadModelPick";
import { useNavigate } from "@tanstack/react-router";
import { useManagedPolicy } from "../../state/managedPolicy";
import { hasProviderSetup } from "./ProviderStatusBanner";
import { type AppModelOption, getAppModelOptionsForInstance } from "../../modelSelection";
import { usePendingUserInputDraft } from "./usePendingThreadRequests";
import {
  resolveProviderSkillsForCwd,
  resolveProviderSlashCommandsForCwd,
} from "@prismux/client-runtime/providerSkills";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useProviderWorkspaceSnapshotRefresh } from "./useProviderWorkspaceSnapshotRefresh";
import { useComposerProviderModel } from "./useComposerProviderModel";
import { useComposerImageGroups } from "./useComposerImageGroups";
import {
  cancelHeldComposerSend,
  useComposerSendHeld,
  usePreparingComposerImages,
} from "./preparingComposerImages";
import type { ChatComposerProps } from "./ChatComposer.types";

const NO_PROVIDER_SKILLS: ServerProvider["skills"] = [];

const NO_PROVIDER_SLASH_COMMANDS: ServerProvider["slashCommands"] = [];

export type ComposerDraftSession = ReturnType<typeof useComposerDraftSession>;

/** 管理草稿目标、待答问题、附件状态和模型能力。 */
export function useComposerDraftSession(props: ChatComposerProps) {
  const gt = useGT();
  const m = useMessages();
  const {
    composerDraftTarget,
    environmentId,
    canOperateThread,
    attachmentUploadsCapabilityKnown,
    supportsAttachmentUploads,
    supportsQuestionAttachments,
    maxFileAttachmentBytes,
    routeThreadRef,
    multipleModelSelections,
    onMultipleModelSelectionsChange: setMultipleModelSelections,
    activeThreadId,
    activeThread,
    sendDisabledReason: externalSendDisabledReason,
    activePendingApproval: incomingPendingApproval,
    pendingApprovals,
    onHeldRequestIdsChange,
    pendingUserInputs: incomingPendingUserInputs,
    activePendingIsResponding: incomingPendingIsResponding,
    runtimeMode,
    lockedProvider,
    providerStatuses,
    providerCatalogKnown,
    activeProjectDefaultModelSelection,
    activeThreadModelSelection,
    activeProjectId,
    settings,
    gitCwd,
    editingQueuedAttachments,
  } = props;

  const {
    activePendingProgress: incomingPendingProgress,
    activePendingResolvedAnswers,
    activePendingDraftAnswers,
    activePendingQuestionIndex,
  } = usePendingUserInputDraft({
    environmentId,
    activeThreadId,
    activePendingUserInput: incomingPendingUserInputs[0] ?? null,
    supportsQuestionAttachments,
  });
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const composerDraftTargetKey = composerTargetKey(composerDraftTarget);
  const {
    heldRequestIds,
    onDraftChange: onTypingGuardDraftChange,
    onFocus: onTypingGuardFocus,
    onBlur: onTypingGuardBlur,
    onSend: onTypingGuardSend,
  } = useComposerTypingGuard(composerDraftTargetKey, [
    ...pendingApprovals.map((request) => request.requestId),
    ...incomingPendingUserInputs.map((request) => request.requestId),
  ]);
  // A layout effect so the timeline never paints a held approval as answerable.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- publishes held requests to the timeline without lifting per-keystroke typing state
  useLayoutEffect(() => {
    onHeldRequestIdsChange(heldRequestIds);
  }, [heldRequestIds, onHeldRequestIdsChange]);
  const activePendingApproval =
    incomingPendingApproval && !heldRequestIds.has(incomingPendingApproval.requestId)
      ? incomingPendingApproval
      : null;
  const holdingUserInput = incomingPendingUserInputs[0]
    ? heldRequestIds.has(incomingPendingUserInputs[0].requestId)
    : false;
  const pendingUserInputs = holdingUserInput ? [] : incomingPendingUserInputs;
  const activePendingProgress = holdingUserInput ? null : incomingPendingProgress;
  const activePendingIsResponding = !holdingUserInput && incomingPendingIsResponding;
  const isLiteralPendingAnswer = activePendingProgress?.activeQuestion?.initialAnswer !== undefined;
  const isEditingQueuedMessage = editingQueuedAttachments !== null;
  const applyThreadModelPick = useApplyThreadModelPick();
  const composerDraft = useComposerThreadDraft(composerDraftTarget);
  const questionAttachmentTarget =
    pendingUserInputs[0] && activePendingProgress?.activeQuestion
      ? questionAttachmentDraftId(
          environmentId,
          activeThreadId!,
          pendingUserInputs[0].requestId,
          activePendingProgress.activeQuestion.id,
        )
      : null;
  const attachmentDraftTarget = questionAttachmentTarget ?? composerDraftTarget;
  const attachmentDraft = useComposerThreadDraft(attachmentDraftTarget);
  const questionTakesSnapShots =
    supportsQuestionAttachments &&
    activePendingProgress?.activeQuestion?.allowCustomAnswer !== false &&
    !activePendingIsResponding;
  const questionRequest = pendingUserInputs[0];
  // Publish eligibility before async captures can observe a question the UI has already closed.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- registers the open question's attachment draft in the module tracker before async captures read it
  useLayoutEffect(() => {
    if (!questionAttachmentTarget || !questionRequest || !questionTakesSnapShots) return;
    return trackOpenQuestionAttachmentDraft(routeThreadRef, {
      draftId: questionAttachmentTarget,
      requestKeys: questionRequest.questions.map((question) =>
        questionAttachmentDraftId(
          environmentId,
          activeThreadId!,
          questionRequest.requestId,
          question.id,
        ),
      ),
    });
  }, [
    activeThreadId,
    environmentId,
    questionAttachmentTarget,
    questionRequest,
    questionTakesSnapShots,
    routeThreadRef,
  ]);
  const attachmentTargetKey = composerTargetKey(attachmentDraftTarget);
  const composerDraftTargetKeyRef = useRef(composerDraftTargetKey);
  const attachmentTargetKeyRef = useRef(attachmentTargetKey);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 在同一次提交里发布草稿和附件归属，供未完成的异步导入核对。
  useLayoutEffect(() => {
    composerDraftTargetKeyRef.current = composerDraftTargetKey;
    attachmentTargetKeyRef.current = attachmentTargetKey;
  }, [composerDraftTargetKey, attachmentTargetKey]);
  const composerMountedRef = useRef(true);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- tracks unmount so an awaited folder conversion cannot write into ChatView's reused promptRef
  useLayoutEffect(() => {
    composerMountedRef.current = true;
    return () => {
      composerMountedRef.current = false;
    };
  }, []);
  const questionPreparations = useQuestionAttachmentPreparation((state) => state.counts);
  const prompt = composerDraft.prompt;
  const composerImages = attachmentDraft.images;
  const composerFiles = attachmentDraft.files;
  const inlineFileIdSet = (() => {
    if (questionAttachmentTarget) return new Set<string>();
    const contextIds = new Set(collectInlineContextIds(prompt));
    return new Set(
      composerFiles
        .filter((file) => contextIds.has(toKindScopedComposerContextId("file", file.id)))
        .map((file) => file.id),
    );
  })();
  const composerVideos = composerFiles.filter((file) =>
    isPreviewableComposerVideo(file, environmentId),
  );
  const composerOtherFiles = composerOtherFilesForPresentation(
    composerFiles,
    environmentId,
    inlineFileIdSet,
  );
  const composerTerminalContexts = composerDraft.terminalContexts;
  const composerPreviewAnnotations = composerDraft.previewAnnotations;
  const composerReviewComments = composerDraft.reviewComments;
  const composerThreadContexts = attachmentDraft.threadContexts;
  const composerEnvironmentContexts = composerDraft.environmentContexts;
  const {
    pendingSnapShotAnimations,
    pendingSnapShotIds,
    uncommittedSnapShotIds,
    standaloneComposerImages,
  } = useComposerImageGroups(attachmentDraftTarget, composerImages, composerPreviewAnnotations);
  const allPreparingComposerImages = usePreparingComposerImages(attachmentTargetKey);
  const preparingComposerImages = allPreparingComposerImages.filter((image) => !image.hidden);
  // A message send waits for these itself; an answer waits in the composer below.
  const messageHasPreparingImages =
    questionAttachmentTarget === null && allPreparingComposerImages.length > 0;
  const composerSendHeld = useComposerSendHeld(composerDraftTargetKey);
  const cancelHeldSend = () => cancelHeldComposerSend(composerDraftTargetKey);
  const handleMultipleModelSelectionsChangeStable = useStableCallback(
    (next: React.SetStateAction<ReadonlyArray<ModelSelection> | null>) => {
      cancelHeldSend();
      setMultipleModelSelections(next);
    },
  );
  const nonPersistedComposerImageIds = attachmentDraft.nonPersistedImageIds;
  const uploadsByImageId = useAttachmentUploadStore((state) => state.uploadsByImageId);
  const openPrLink = useOpenPrLink(routeThreadRef);
  const [previewFileId, setPreviewFileId] = useState<string | null>(null);
  const previewFile = composerFiles.find((file) => file.id === previewFileId);
  const composerContextRecords = composerContextRecordsFromDraft({
    terminalContexts: composerTerminalContexts,
    reviewComments: composerReviewComments,
    previewAnnotations: composerPreviewAnnotations,
    threadContexts: composerThreadContexts,
    environmentContexts: composerEnvironmentContexts,
    images: composerImages,
    files: composerFiles,
    uploadsByImageId,
  });
  const needsReattachFileCount = composerFiles.filter(composerFileNeedsReattach).length;
  const fileStagingLimit = fileAttachmentStagingLimit({
    attachmentUploadsCapabilityKnown,
    supportsAttachmentUploads,
    maxFileAttachmentBytes,
  });
  const fileCapabilityBlockReason = fileAttachmentCapabilityBlockReason(
    {
      files: composerFiles,
      attachmentUploadsCapabilityKnown,
      supportsAttachmentUploads,
      maxFileAttachmentBytes,
    },
    m,
  );
  const attachmentBlockReason =
    (questionAttachmentTarget &&
    !supportsQuestionAttachments &&
    (composerImages.length > 0 || composerFiles.length > 0)
      ? gt("Update this server to send files with question answers")
      : null) ??
    fileCapabilityBlockReason ??
    (supportsAttachmentUploads
      ? needsReattachFileCount > 0
        ? needsReattachFileCount === 1
          ? gt("Attach the interrupted file again or remove it")
          : gt("Attach the interrupted files again or remove them")
        : // A plain send waits for its uploads. Answers and approval redirects need them first.
          questionAttachmentTarget ||
            pendingApprovals.some((approval) => !heldRequestIds.has(approval.requestId))
          ? attachmentUploadBlockReason(
              {
                imageIds: [...composerImages, ...composerFiles].map((attachment) => attachment.id),
                uploadsByImageId,
                environmentId,
              },
              m,
            )
          : null
      : null);
  const composerCollaborators = useComposerDraftCollaborators(composerDraftTarget);
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const addComposerDraftImages = useComposerDraftStore((store) => store.addImages);
  const removeComposerDraftImage = useComposerDraftStore((store) => store.removeImage);
  const addComposerDraftFiles = useComposerDraftStore((store) => store.addFiles);
  const removeComposerDraftFile = useComposerDraftStore((store) => store.removeFile);
  const insertComposerDraftTerminalContext = useComposerDraftStore(
    (store) => store.insertTerminalContext,
  );
  const setComposerDraftTerminalContexts = useComposerDraftStore(
    (store) => store.setTerminalContexts,
  );
  const removeComposerDraftPreviewAnnotation = useComposerDraftStore(
    (store) => store.removePreviewAnnotation,
  );
  const removeComposerDraftReviewComment = useComposerDraftStore(
    (store) => store.removeReviewComment,
  );
  const clearComposerDraftPersistedAttachments = useComposerDraftStore(
    (store) => store.clearPersistedAttachments,
  );
  const syncComposerDraftPersistedAttachments = useComposerDraftStore(
    (store) => store.syncPersistedAttachments,
  );
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  const setComposerDraftReplyTo = useComposerDraftStore((store) => store.setReplyTo);
  const navigate = useNavigate();

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- starts or releases server attachment uploads as upload capability, limits and draft attachments change
  useEffect(() => {
    if (!attachmentUploadsCapabilityKnown) {
      return;
    }
    if (!supportsAttachmentUploads) {
      // Reconnect or version skew can hide upload support; retain hydrated uploads.
      for (const attachment of attachmentsToReleaseOnUploadCapabilityLoss([
        ...composerImages,
        ...composerFiles,
      ])) {
        releaseAttachmentUpload(attachment.id);
      }
      return;
    }
    if (!canOperateThread) return;
    const invalidFiles =
      maxFileAttachmentBytes === null
        ? composerFiles
        : composerFiles.filter((file) => file.sizeBytes > maxFileAttachmentBytes);
    for (const attachment of attachmentsToReleaseOnUploadCapabilityLoss(invalidFiles)) {
      releaseAttachmentUpload(attachment.id);
    }
    const uploadableFiles =
      maxFileAttachmentBytes === null
        ? []
        : composerFiles.filter((file) => file.sizeBytes <= maxFileAttachmentBytes);
    const uploadableAttachments = [...composerImages, ...uploadableFiles];
    for (const attachment of uploadableAttachments) {
      if (attachment.type === "file" && composerFileNeedsReattach(attachment)) {
        continue;
      }
      startAttachmentUpload({
        environmentId,
        image: attachment,
        draftTarget: attachmentDraftTarget,
      });
    }
  }, [
    attachmentUploadsCapabilityKnown,
    attachmentDraftTarget,
    canOperateThread,
    composerFiles,
    composerImages,
    environmentId,
    maxFileAttachmentBytes,
    supportsAttachmentUploads,
  ]);

  const {
    providerInstanceEntries,
    selectedProviderEntry,
    lockedContinuationGroupKey,
    unavailableProviderInstanceId,
    selectedInstanceId,
    selectedProvider,
    selectedProviderModels,
    composerModelOptions,
    selectedModel,
    composerProviderState,
  } = useComposerProviderModel({
    providerStatuses,
    settings,
    activeProjectId,
    threadRef: composerDraftTarget,
    threadModelSelection: activeThreadModelSelection,
    projectModelSelection: activeProjectDefaultModelSelection,
    promptInjectionState: getComposerPromptInjectionState(prompt),
    threadStarted: threadHasStarted(activeThread),
    candidateInstanceIds: [
      activeThread?.runtime?.providerInstanceId,
      activeThreadModelSelection?.instanceId,
      activeProjectDefaultModelSelection?.instanceId,
    ],
    lockedProvider,
    lockedInstanceId:
      activeThread?.runtime?.providerInstanceId ?? activeThreadModelSelection?.instanceId,
  });
  const noProviderAvailable =
    selectedProviderEntry === undefined && multipleModelSelections === null;
  const providerCatalogPending = noProviderAvailable && !providerCatalogKnown;
  const showProviderUnavailable = noProviderAvailable && !providerCatalogPending;
  const providerSetupInstanceId = noProviderAvailable
    ? (unavailableProviderInstanceId ??
      (lockedProvider === null
        ? providerInstanceEntries.find((entry) => hasProviderSetup(entry.snapshot))?.instanceId
        : undefined))
    : undefined;
  // Called before the derivation below: a hook between it and its uses stops React Compiler
  // from caching the mode options, and the footer then re-renders on every keystroke.
  const managedPolicy = useManagedPolicy(environmentId);
  const { modes: compatibleRuntimeModes, mode: compatibleRuntimeMode } =
    resolveCompatibleRuntimeMode(
      runtimeMode,
      selectedProviderEntry?.snapshot.supportedRuntimeModes,
    );
  // Modes above an administrator's ceiling stay listed, disabled with the reason.
  const compatibleRuntimeModeOptions = resolveRuntimeModeOptions(
    compatibleRuntimeModes,
    managedPolicy,
    m,
  );
  // A thread or draft already above the ceiling would be refused; offer the broadest mode left.
  const runtimeModeCeilingDenial = runtimeModeDenial(managedPolicy, compatibleRuntimeMode, m);
  const runtimeModeCeilingFallback =
    runtimeModeCeilingDenial === undefined
      ? undefined
      : clampManagedRuntimeMode(managedPolicy, compatibleRuntimeMode, compatibleRuntimeModes);

  const providerSendBlockReason = getAntigravitySendBlockReason(
    selectedProviderEntry?.snapshot,
    selectedModel,
    m,
  );
  const sendDisabledReason =
    externalSendDisabledReason ??
    (multipleModelSelections?.length === 0 ? gt("Select at least one model.") : null) ??
    (activePendingProgress
      ? attachmentBlockReason
      : (attachmentBlockReason ??
        runtimeModeCeilingDenial ??
        (multipleModelSelections === null ? providerSendBlockReason : null)));
  const isSendDisabled = sendDisabledReason !== null;
  const selectedProviderStatus = selectedProviderEntry?.snapshot ?? null;
  const selectedProviderSkills = selectedProviderStatus
    ? resolveProviderSkillsForCwd(selectedProviderStatus, gitCwd)
    : NO_PROVIDER_SKILLS;
  const selectedProviderSlashCommands = selectedProviderStatus
    ? resolveProviderSlashCommandsForCwd(selectedProviderStatus, gitCwd)
    : NO_PROVIDER_SLASH_COMMANDS;
  const { refresh: refreshWorkspaceSnapshotOnTyping, scanning: workspaceSkillsScanning } =
    useProviderWorkspaceSnapshotRefresh({
      environmentId,
      gitCwd,
      instanceId: selectedProviderEntry?.instanceId,
    });

  const selectedPromptEffort = composerProviderState.promptEffort;
  const selectedModelOptionsForDispatch = composerProviderState.modelOptionsForDispatch;
  const selectedModelSelection: ModelSelection = createModelSelection(
    selectedInstanceId,
    selectedModel,
    selectedModelOptionsForDispatch,
  );
  const selectedModelForPicker = selectedModel;
  const modelOptionsByInstance = new Map<ProviderInstanceId, ReadonlyArray<AppModelOption>>();
  for (const entry of providerInstanceEntries) {
    modelOptionsByInstance.set(
      entry.instanceId,
      getAppModelOptionsForInstance(
        settings,
        entry,
        entry.instanceId === selectedInstanceId ? selectedModelForPicker : null,
      ),
    );
  }

  const selectedModelForPickerWithCustomFallback = (() => {
    const currentOptions = modelOptionsByInstance.get(selectedInstanceId) ?? [];
    return currentOptions.some((option) => option.slug === selectedModelForPicker)
      ? selectedModelForPicker
      : (normalizeModelSlug(selectedModelForPicker, selectedProvider) ?? selectedModelForPicker);
  })();

  return {
    activePendingResolvedAnswers,
    activePendingDraftAnswers,
    activePendingQuestionIndex,
    primaryEnvironmentId,
    composerDraftTargetKey,
    heldRequestIds,
    onTypingGuardDraftChange,
    onTypingGuardFocus,
    onTypingGuardBlur,
    onTypingGuardSend,
    activePendingApproval,
    pendingUserInputs,
    activePendingProgress,
    activePendingIsResponding,
    isLiteralPendingAnswer,
    isEditingQueuedMessage,
    applyThreadModelPick,
    composerDraft,
    composerDraftTargetKeyRef,
    questionAttachmentTarget,
    attachmentDraftTarget,
    attachmentTargetKey,
    attachmentTargetKeyRef,
    composerMountedRef,
    questionPreparations,
    prompt,
    composerImages,
    composerFiles,
    composerVideos,
    composerOtherFiles,
    composerTerminalContexts,
    composerPreviewAnnotations,
    composerReviewComments,
    composerThreadContexts,
    composerEnvironmentContexts,
    pendingSnapShotAnimations,
    pendingSnapShotIds,
    uncommittedSnapShotIds,
    standaloneComposerImages,
    preparingComposerImages,
    messageHasPreparingImages,
    composerSendHeld,
    cancelHeldSend,
    handleMultipleModelSelectionsChangeStable,
    nonPersistedComposerImageIds,
    uploadsByImageId,
    openPrLink,
    setPreviewFileId,
    previewFile,
    composerContextRecords,
    fileStagingLimit,
    attachmentBlockReason,
    composerCollaborators,
    setComposerDraftPrompt,
    addComposerDraftImages,
    removeComposerDraftImage,
    addComposerDraftFiles,
    removeComposerDraftFile,
    insertComposerDraftTerminalContext,
    setComposerDraftTerminalContexts,
    removeComposerDraftPreviewAnnotation,
    removeComposerDraftReviewComment,
    clearComposerDraftPersistedAttachments,
    syncComposerDraftPersistedAttachments,
    getComposerDraft,
    setComposerDraftReplyTo,
    navigate,
    providerInstanceEntries,
    selectedProviderEntry,
    lockedContinuationGroupKey,
    selectedInstanceId,
    selectedProvider,
    selectedProviderModels,
    composerModelOptions,
    selectedModel,
    composerProviderState,
    noProviderAvailable,
    providerCatalogPending,
    showProviderUnavailable,
    providerSetupInstanceId,
    compatibleRuntimeMode,
    compatibleRuntimeModeOptions,
    runtimeModeCeilingDenial,
    runtimeModeCeilingFallback,
    providerSendBlockReason,
    sendDisabledReason,
    isSendDisabled,
    selectedProviderStatus,
    selectedProviderSkills,
    selectedProviderSlashCommands,
    refreshWorkspaceSnapshotOnTyping,
    workspaceSkillsScanning,
    selectedPromptEffort,
    selectedModelSelection,
    modelOptionsByInstance,
    selectedModelForPickerWithCustomFallback,
  };
}
