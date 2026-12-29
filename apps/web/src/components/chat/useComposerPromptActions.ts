import { formatComposerModelMention } from "@prismux/client-runtime/composer-model-mentions";
import { serializeComposerFileLink } from "@prismux/core-shared/composerTrigger";
import { USAGE_LIMITS_COMMAND } from "@prismux/core-shared/usageLimits";
import { useGT } from "gt-react";
import {
  type ComposerTrigger,
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
  isPathSuggestionCurrent,
  extendReplacementRangeForTrailingSpace,
  replaceTextRange,
} from "../../composer-logic";
import { readComposerDraftPrompt, resolveLiveComposerDraftTarget } from "../../composerDraftStore";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "../../threadRoutes";
import {
  reconcileAttachmentContextReferences,
  useRetainedContextPayloads,
} from "./composerContextUndo";
import { useDictationShortcut } from "../../speech/useDictationShortcut";
import { useEnvironmentSpeechInput } from "../../speech/useEnvironmentSpeechInput";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { threadContextRecord } from "@prismux/core-shared/composerContextReferences";
import type { ComposerCitationCommentRequest } from "../ComposerPromptEditorTiptap";
import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "~/lib/composerContextReferences";
import {
  reviewCommentContextId,
  reviewCommentContextReference,
  terminalContextReference,
  threadContextReference,
  environmentContextRecord,
  environmentContextReference,
} from "~/lib/composerContextRecords";
import { readThreadShell } from "~/state/entities";
import type { ComposerCommandItem } from "./ComposerCommandMenu";
import { buildPullRequestReferenceContext } from "../pullRequest/pullRequestDetail.logic";
import { isComposerSubmissionBlocked } from "./composerSubmission";
import { toastManager } from "../ui/toast";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useSubmitAfterPreparingImages } from "./preparingComposerImages";
import type { ChatComposerProps } from "./ChatComposer.types";
import type { ComposerDraftSession } from "./useComposerDraftSession";
import type { ComposerEditorState } from "./useComposerEditorState";

export type ComposerPromptActions = ReturnType<typeof useComposerPromptActions>;

/** 处理提示词替换、语音输入和命令选择，保持插入位置与编辑器快照一致。 */
export function useComposerPromptActions({
  props,
  composerDraftSession,
  composerEditorState,
}: {
  readonly props: ChatComposerProps;
  readonly composerDraftSession: ComposerDraftSession;
  readonly composerEditorState: ComposerEditorState;
}) {
  const gt = useGT();
  const {
    composerDraftTarget,
    environmentId,
    canOperateThread,
    routeKind,
    routeThreadRef,
    activeThread,
    projectSelectionRequired,
    environmentUnavailable,
    activeProjectId,
    projectName,
    keybindings,
    terminalOpen,
    gitCwd,
    promptRef,
    onChangeActivePendingUserInputCustomAnswer,
  } = props;
  const {
    composerDraftTargetKey,
    onTypingGuardDraftChange,
    pendingUserInputs,
    activePendingProgress,
    activePendingIsResponding,
    isLiteralPendingAnswer,
    questionAttachmentTarget,
    attachmentDraftTarget,
    attachmentTargetKey,
    composerImages,
    composerFiles,
    composerTerminalContexts,
    composerPreviewAnnotations,
    composerReviewComments,
    composerThreadContexts,
    composerEnvironmentContexts,
    attachmentBlockReason,
    setComposerDraftPrompt,
    addComposerDraftImages,
    addComposerDraftFiles,
    removeComposerDraftFile,
    setComposerDraftTerminalContexts,
    removeComposerDraftPreviewAnnotation,
    removeComposerDraftReviewComment,
    navigate,
    noProviderAvailable,
    sendDisabledReason,
    refreshWorkspaceSnapshotOnTyping,
  } = composerDraftSession;
  const {
    composerCursor,
    setComposerCursor,
    setComposerTrigger,
    followComposerCaret,
    resolveComposerTrigger,
    composerHighlightedItemId,
    setComposerHighlightedItemId,
    promptHistoryPositionRef,
    setComposerHighlightedSearchKey,
    isComposerModelPickerOpen,
    composerEditorRef,
    composerFormRef,
    composerSelectLockRef,
    composerMenuItemsRef,
    backgroundThread,
    hiddenThread,
    setSlashSkillsExpanded,
    compactSlashCommandAvailable,
    composerMenuItems,
    composerMenuSearchKey,
    isComposerApprovalState,
    activePendingUserInput,
    setPrompt,
    addComposerDraftReviewComment,
    addComposerDraftPreviewAnnotation,
    addComposerDraftThreadContexts,
    setComposerDraftThreadContexts,
    addComposerDraftEnvironmentContexts,
    setComposerDraftEnvironmentContexts,
  } = composerEditorState;

  const retainedContextPayloads = useRetainedContextPayloads(composerDraftTargetKey);

  const onPromptChange = (
    nextPrompt: string,
    nextCursor: number,
    expandedCursor: number,
    cursorAdjacentToMention: boolean,
    contextIds: string[],
    textChanged: boolean,
  ) => {
    refreshWorkspaceSnapshotOnTyping();
    const trigger = cursorAdjacentToMention
      ? null
      : detectComposerTrigger(nextPrompt, expandedCursor);
    const updateTrigger = textChanged ? setComposerTrigger : followComposerCaret;
    if (activePendingProgress?.activeQuestion && pendingUserInputs.length > 0) {
      if (activePendingProgress.activeQuestion.allowCustomAnswer === false) return;
      setComposerCursor(nextCursor);
      updateTrigger(trigger);
      onChangeActivePendingUserInputCustomAnswer(
        activePendingProgress.activeQuestion.id,
        nextPrompt,
        nextCursor,
        expandedCursor,
        cursorAdjacentToMention,
      );
      return;
    }
    onTypingGuardDraftChange();
    promptRef.current = nextPrompt;
    setPrompt(nextPrompt);
    if (promptHistoryPositionRef.current?.position.recalled !== nextPrompt) {
      promptHistoryPositionRef.current = null;
    }
    const referenced = new Set(contextIds);
    const retained = retainedContextPayloads;

    const liveTerminalIds = new Set<string>(
      composerTerminalContexts.map((context) => terminalContextReference(context).contextId),
    );
    const restoredTerminals = [...referenced].flatMap((contextId) => {
      if (liveTerminalIds.has(contextId)) return [];
      const context = retained.terminals.get(contextId);
      return context ? [context] : [];
    });
    const nextTerminals = [
      ...composerTerminalContexts.filter((context) =>
        referenced.has(terminalContextReference(context).contextId),
      ),
      ...restoredTerminals,
    ];
    for (const context of composerTerminalContexts) {
      const contextId = terminalContextReference(context).contextId;
      if (!referenced.has(contextId)) retained.terminals.set(contextId, context);
    }
    if (nextTerminals.length !== composerTerminalContexts.length || restoredTerminals.length > 0) {
      setComposerDraftTerminalContexts(composerDraftTarget, nextTerminals);
    }

    const liveThreadIds = new Set<string>(composerThreadContexts.map((record) => record.contextId));
    const restoredThreads = [...referenced].flatMap((contextId) => {
      if (liveThreadIds.has(contextId)) return [];
      const record = retained.threads.get(contextId);
      return record ? [record] : [];
    });
    const nextThreads = [
      ...composerThreadContexts.filter((record) => referenced.has(record.contextId)),
      ...restoredThreads,
    ];
    for (const record of composerThreadContexts) {
      if (!referenced.has(record.contextId)) retained.threads.set(record.contextId, record);
    }
    if (nextThreads.length !== composerThreadContexts.length || restoredThreads.length > 0) {
      setComposerDraftThreadContexts(composerDraftTarget, nextThreads);
    }

    const liveEnvironmentIds = new Set<string>(
      composerEnvironmentContexts.map((record) => record.contextId),
    );
    const restoredEnvironments = [...referenced].flatMap((contextId) => {
      if (liveEnvironmentIds.has(contextId)) return [];
      const record = retained.environments.get(contextId);
      return record ? [record] : [];
    });
    const nextEnvironments = [
      ...composerEnvironmentContexts.filter((record) => referenced.has(record.contextId)),
      ...restoredEnvironments,
    ];
    for (const record of composerEnvironmentContexts) {
      if (!referenced.has(record.contextId)) retained.environments.set(record.contextId, record);
    }
    if (
      nextEnvironments.length !== composerEnvironmentContexts.length ||
      restoredEnvironments.length > 0
    ) {
      setComposerDraftEnvironmentContexts(composerDraftTarget, nextEnvironments);
    }

    for (const comment of composerReviewComments) {
      const contextId = reviewCommentContextId(comment.id);
      if (!referenced.has(contextId)) {
        retained.reviewComments.set(contextId, comment);
        removeComposerDraftReviewComment(composerDraftTarget, comment.id);
      }
    }
    const liveReviewIds = new Set<string>(
      composerReviewComments.map((comment) => reviewCommentContextId(comment.id)),
    );
    for (const contextId of referenced) {
      if (liveReviewIds.has(contextId)) continue;
      const comment = retained.reviewComments.get(contextId);
      if (comment) {
        addComposerDraftReviewComment(composerDraftTarget, comment, { appendReference: false });
      }
    }

    const attachmentChanges = reconcileAttachmentContextReferences({
      referencedContextIds: referenced,
      files: composerFiles,
      images: composerImages,
      previewAnnotations: composerPreviewAnnotations,
      retained: retainedContextPayloads,
    });
    for (const annotationId of attachmentChanges.annotationIdsToRemove) {
      removeComposerDraftPreviewAnnotation(composerDraftTarget, annotationId);
    }
    for (const restored of attachmentChanges.annotationsToRestore) {
      if (restored.image) addComposerDraftImages(attachmentDraftTarget, [restored.image]);
      addComposerDraftPreviewAnnotation(composerDraftTarget, restored.annotation, {
        appendReference: false,
      });
    }
    for (const fileId of attachmentChanges.filesToRemove) {
      removeComposerDraftFile(attachmentDraftTarget, fileId);
    }
    if (attachmentChanges.filesToRestore.length > 0) {
      addComposerDraftFiles(attachmentDraftTarget, attachmentChanges.filesToRestore);
    }
    setComposerCursor(nextCursor);
    updateTrigger(trigger);
  };
  const onPromptChangeStable = useStableCallback(onPromptChange);

  const applyPromptReplacement = (
    rangeStart: number,
    rangeEnd: number,
    replacement: string,
    options?: {
      expectedText?: string;
      expandedCursorAfterReplace?: number;
      focusEditorAfterReplace?: boolean;
      citationComment?: {
        start: number;
        sourceAnchor: AssistantCitationSourceAnchor;
        insertedSpaces: ComposerCitationCommentRequest["insertedSpaces"];
      };
    },
  ): boolean => {
    if (
      activePendingUserInput &&
      activePendingProgress?.activeQuestion?.allowCustomAnswer === false
    ) {
      return false;
    }
    const currentText = promptRef.current;
    const safeStart = Math.max(0, Math.min(currentText.length, rangeStart));
    const safeEnd = Math.max(safeStart, Math.min(currentText.length, rangeEnd));
    if (
      options?.expectedText !== undefined &&
      currentText.slice(safeStart, safeEnd) !== options.expectedText
    ) {
      return false;
    }
    const next = replaceTextRange(promptRef.current, rangeStart, rangeEnd, replacement);
    const nextCursor = collapseExpandedComposerCursor(
      next.text,
      options?.expandedCursorAfterReplace ?? next.cursor,
      isLiteralPendingAnswer,
    );
    const nextExpandedCursor = expandCollapsedComposerCursor(
      next.text,
      nextCursor,
      isLiteralPendingAnswer,
    );
    if (options?.citationComment) {
      composerEditorRef.current?.requestCitationComment({
        previousValue: currentText,
        value: next.text,
        citationStart: options.citationComment.start,
        sourceAnchor: options.citationComment.sourceAnchor,
        insertedSpaces: options.citationComment.insertedSpaces,
      });
    }
    promptRef.current = next.text;
    const activePendingQuestion = activePendingProgress?.activeQuestion;
    if (activePendingQuestion && activePendingUserInput) {
      onChangeActivePendingUserInputCustomAnswer(
        activePendingQuestion.id,
        next.text,
        nextCursor,
        nextExpandedCursor,
        isLiteralPendingAnswer,
      );
    } else {
      setPrompt(next.text);
      onTypingGuardDraftChange();
    }
    setComposerCursor(nextCursor);
    setComposerTrigger(
      isLiteralPendingAnswer ? null : detectComposerTrigger(next.text, nextExpandedCursor),
    );
    if (options?.focusEditorAfterReplace !== false) {
      window.requestAnimationFrame(() => {
        if (promptRef.current !== next.text) return;
        composerEditorRef.current?.focusAt(nextCursor);
      });
    }
    return true;
  };
  const applyPromptReplacementStable = useStableCallback(applyPromptReplacement);

  const readComposerSnapshot = (): {
    value: string;
    cursor: number;
    expandedCursor: number;
    contextIds: string[];
  } => {
    const editorSnapshot = composerEditorRef.current?.readSnapshot();
    if (editorSnapshot) {
      return editorSnapshot;
    }
    return {
      value: promptRef.current,
      cursor: composerCursor,
      expandedCursor: expandCollapsedComposerCursor(
        promptRef.current,
        composerCursor,
        isLiteralPendingAnswer,
      ),
      contextIds: isLiteralPendingAnswer ? [] : collectInlineContextIds(promptRef.current),
    };
  };
  const readComposerSnapshotStable = useStableCallback(readComposerSnapshot);

  const dictationDisabled =
    !canOperateThread ||
    environmentUnavailable !== null ||
    projectSelectionRequired ||
    isComposerApprovalState ||
    activePendingIsResponding ||
    activePendingProgress?.activeQuestion?.allowCustomAnswer === false;
  const speechInput = useEnvironmentSpeechInput({
    environmentId,
    projectId: activeProjectId,
    projectName,
    ownerKey: questionAttachmentTarget ?? composerDraftTargetKey,
    disabled: dictationDisabled,
    label: activeThread?.title ?? null,
    presented: !hiddenThread,
    // A question's answer lives only in this composer, so only the thread draft outlives it.
    persistentDraft: questionAttachmentTarget
      ? undefined
      : {
          readStoredText: () => readComposerDraftPrompt(composerDraftTarget),
          commitStoredText: (text) => {
            const live = resolveLiveComposerDraftTarget(composerDraftTarget);
            if (live !== null) setComposerDraftPrompt(live, text);
          },
          // The route, not the draft target: a queued-message edit has a draft id but no route.
          open: () =>
            void (routeKind === "draft" && typeof composerDraftTarget === "string"
              ? navigate({
                  to: "/draft/$draftId",
                  params: buildDraftThreadRouteParams(composerDraftTarget),
                })
              : navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(routeThreadRef),
                })),
        },
    readDraft: () => {
      const snapshot = readComposerSnapshot();
      return {
        text: snapshot.value,
        selection: composerEditorRef.current?.readSelectionRange() ?? {
          start: snapshot.expandedCursor,
          end: snapshot.expandedCursor,
        },
      };
    },
    commitDraft: (text, selection) => {
      const snapshot = readComposerSnapshot();
      const applied = applyPromptReplacement(0, snapshot.value.length, text, {
        expectedText: snapshot.value,
        focusEditorAfterReplace: false,
      });
      if (!applied) return;
      const cursor = collapseExpandedComposerCursor(text, selection.start, isLiteralPendingAnswer);
      setComposerCursor(cursor);
      window.requestAnimationFrame(() => composerEditorRef.current?.focusAt(cursor));
    },
  });
  const { blocksSubmission: voiceInputActive, submitAfterDictation } = speechInput;
  const submissionTarget: Parameters<typeof isComposerSubmissionBlocked>[0]["submissionTarget"] =
    activePendingProgress ? "pending-user-input" : "provider-turn";
  const submissionBlocked = isComposerSubmissionBlocked({
    submissionTarget,
    noProviderAvailable,
    sendDisabledReason,
    attachmentBlockReason,
    environmentUnavailable: environmentUnavailable !== null,
  });
  const submitAfterPreparingImages = useSubmitAfterPreparingImages(
    attachmentTargetKey,
    submissionBlocked,
  );
  // The pending Submit button follows the answer's own blockers, matching submitComposer.
  const primaryActionSendDisabledReason =
    (activePendingProgress ? attachmentBlockReason : sendDisabledReason) ??
    (speechInput.preparing ? gt("Preparing voice input") : null);
  const primaryActionEnvironmentUnavailable =
    environmentUnavailable !== null ||
    (!activePendingProgress && (noProviderAvailable || projectSelectionRequired));
  const dictationShortcutLabel = useDictationShortcut({
    keybindings,
    speech: speechInput,
    disabled: dictationDisabled,
    terminalOpen,
    modelPickerOpen: isComposerModelPickerOpen,
    ...(backgroundThread ? { targetRef: composerFormRef } : {}),
  });

  const resolveActiveComposerTrigger = (): {
    snapshot: { value: string; cursor: number; expandedCursor: number };
    trigger: ComposerTrigger | null;
  } => {
    const snapshot = readComposerSnapshot();
    return {
      snapshot,
      trigger: isLiteralPendingAnswer
        ? null
        : resolveComposerTrigger(detectComposerTrigger(snapshot.value, snapshot.expandedCursor)),
    };
  };

  const { onUsageLimitsCommand } = props;
  const onSelectComposerItem = (item: ComposerCommandItem) => {
    if (composerSelectLockRef.current) return;
    composerSelectLockRef.current = true;
    window.requestAnimationFrame(() => {
      composerSelectLockRef.current = false;
    });
    const { snapshot, trigger } = resolveActiveComposerTrigger();
    if (!trigger) return;
    if (item.type === "skill-group-toggle") {
      setSlashSkillsExpanded((expanded) => !expanded);
      setComposerHighlightedItemId(item.id);
      setComposerHighlightedSearchKey(composerMenuSearchKey);
      return;
    }
    if (item.type === "path") {
      if (!isPathSuggestionCurrent(item.searchTarget, trigger, environmentId, gitCwd)) return;
      const replacement = `${serializeComposerFileLink(item.path)} `;
      const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
        snapshot.value,
        trigger.rangeEnd,
        replacement,
      );
      const applied = applyPromptReplacement(trigger.rangeStart, replacementRangeEnd, replacement, {
        expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
      });
      if (applied) {
        setComposerHighlightedItemId(null);
      }
      return;
    }
    if (item.type === "slash-command") {
      if (item.command === "compact") {
        if (!compactSlashCommandAvailable) {
          const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
            expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
          });
          if (applied) setComposerHighlightedItemId(null);
          toastManager.add({
            type: "warning",
            title: gt("Nothing to compact yet"),
            description: gt("Send a message first before compacting context with /compact."),
          });
          return;
        }
        const replacement = "/compact ";
        const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
          snapshot.value,
          trigger.rangeEnd,
          replacement,
        );
        const applied = applyPromptReplacement(
          trigger.rangeStart,
          replacementRangeEnd,
          replacement,
          { expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd) },
        );
        if (applied) setComposerHighlightedItemId(null);
        return;
      }
      if (item.command === "plan") {
        const replacement = "/plan ";
        const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
          snapshot.value,
          trigger.rangeEnd,
          replacement,
        );
        const applied = applyPromptReplacement(
          trigger.rangeStart,
          replacementRangeEnd,
          replacement,
          { expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd) },
        );
        if (applied) setComposerHighlightedItemId(null);
        return;
      }
      if (item.command === "clear") {
        const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
          expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
        });
        if (applied) {
          setComposerHighlightedItemId(null);
          props.onFreshSession?.();
        }
        return;
      }
      if (item.command === "side" || item.command === "btw") {
        if (props.sideChatDisabledReason) return;
        const replacement = `/${item.command} `;
        const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
          snapshot.value,
          trigger.rangeEnd,
          replacement,
        );
        const applied = applyPromptReplacement(
          trigger.rangeStart,
          replacementRangeEnd,
          replacement,
          { expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd) },
        );
        if (applied) setComposerHighlightedItemId(null);
        return;
      }
      if (item.command === "browser") {
        const replacement =
          item.browserDispatchMode === "ego-skill"
            ? `$${item.egoBrowserSkillName ?? "ego-browser"} `
            : item.browserDispatchMode === "ego-command"
              ? `/${item.egoBrowserSkillName ?? "ego-browser"} `
              : "/browser ";
        const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
          snapshot.value,
          trigger.rangeEnd,
          replacement,
        );
        const applied = applyPromptReplacement(
          trigger.rangeStart,
          replacementRangeEnd,
          replacement,
          { expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd) },
        );
        if (applied) setComposerHighlightedItemId(null);
        return;
      }
      return;
    }
    if (item.type === "provider-slash-command") {
      if (item.command.name === USAGE_LIMITS_COMMAND.name && onUsageLimitsCommand) {
        const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
          expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
          focusEditorAfterReplace: false,
        });
        if (applied) {
          setComposerHighlightedItemId(null);
          onUsageLimitsCommand();
        }
        return;
      }
      const replacement = `/${item.command.name} `;
      const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
        snapshot.value,
        trigger.rangeEnd,
        replacement,
      );
      const applied = applyPromptReplacement(trigger.rangeStart, replacementRangeEnd, replacement, {
        expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
      });
      if (applied) {
        setComposerHighlightedItemId(null);
      }
      return;
    }
    if (item.type === "skill") {
      const replacement = `$${item.skill.name} `;
      const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
        snapshot.value,
        trigger.rangeEnd,
        replacement,
      );
      const applied = applyPromptReplacement(trigger.rangeStart, replacementRangeEnd, replacement, {
        expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
      });
      if (applied) {
        setComposerHighlightedItemId(null);
      }
      return;
    }
    if (item.type === "pull-request") {
      if (
        trigger.kind !== "pull-request" ||
        !composerMenuItemsRef.current.some((candidate) => candidate.id === item.id)
      ) {
        return;
      }
      const comment = buildPullRequestReferenceContext(item.pullRequest);
      const replacement = `${formatInlineContextReference(
        reviewCommentContextReference(comment),
      )} `;
      const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
        snapshot.value,
        trigger.rangeEnd,
        replacement,
      );
      const applied = applyPromptReplacement(trigger.rangeStart, replacementRangeEnd, replacement, {
        expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
      });
      if (applied) {
        addComposerDraftReviewComment(composerDraftTarget, comment, {
          appendReference: false,
        });
        setComposerHighlightedItemId(null);
      }
      return;
    }
    if (item.type === "thread") {
      if (trigger.kind !== "path") return;
      const shell = readThreadShell(item.thread);
      if (!shell) return;
      const record = threadContextRecord(item.thread, shell.title);
      const replacement = `${formatInlineContextReference(threadContextReference(record))} `;
      const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
        snapshot.value,
        trigger.rangeEnd,
        replacement,
      );
      const applied = applyPromptReplacement(trigger.rangeStart, replacementRangeEnd, replacement, {
        expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
      });
      if (applied) {
        addComposerDraftThreadContexts(attachmentDraftTarget, [record], {
          appendReference: false,
        });
        setComposerHighlightedItemId(null);
      }
      return;
    }
    if (item.type === "model") {
      if (trigger.kind !== "path") return;
      const replacement = `${formatComposerModelMention(item.instanceId, item.model)} `;
      const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
        snapshot.value,
        trigger.rangeEnd,
        replacement,
      );
      const applied = applyPromptReplacement(trigger.rangeStart, replacementRangeEnd, replacement, {
        expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
      });
      if (applied) {
        setComposerHighlightedItemId(null);
      }
      return;
    }
    if (item.type === "environment") {
      if (trigger.kind !== "path") return;
      const record = environmentContextRecord(item.environmentId, item.label);
      const replacement = `${formatInlineContextReference(environmentContextReference(record))} `;
      const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
        snapshot.value,
        trigger.rangeEnd,
        replacement,
      );
      const applied = applyPromptReplacement(trigger.rangeStart, replacementRangeEnd, replacement, {
        expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd),
      });
      if (applied) {
        addComposerDraftEnvironmentContexts(composerDraftTarget, [record], {
          appendReference: false,
        });
        setComposerHighlightedItemId(null);
      }
      return;
    }
  };
  const onSelectComposerItemStable = useStableCallback(onSelectComposerItem);

  const onComposerMenuItemHighlighted = (itemId: string | null) => {
    setComposerHighlightedItemId(itemId);
    setComposerHighlightedSearchKey(composerMenuSearchKey);
  };
  const onComposerMenuItemHighlightedStable = useStableCallback(onComposerMenuItemHighlighted);

  const nudgeComposerMenuHighlight = (key: "ArrowDown" | "ArrowUp") => {
    if (composerMenuItems.length === 0) return;
    const highlightedIndex = composerMenuItems.findIndex(
      (item) => item.id === composerHighlightedItemId,
    );
    const normalizedIndex = highlightedIndex >= 0 ? highlightedIndex : key === "ArrowDown" ? -1 : 0;
    const offset = key === "ArrowDown" ? 1 : -1;
    const nextIndex =
      (normalizedIndex + offset + composerMenuItems.length) % composerMenuItems.length;
    const nextItem = composerMenuItems[nextIndex];
    setComposerHighlightedItemId(nextItem?.id ?? null);
  };

  return {
    onPromptChangeStable,
    applyPromptReplacement,
    applyPromptReplacementStable,
    readComposerSnapshot,
    readComposerSnapshotStable,
    dictationDisabled,
    speechInput,
    voiceInputActive,
    submitAfterDictation,
    submissionTarget,
    submissionBlocked,
    submitAfterPreparingImages,
    primaryActionSendDisabledReason,
    primaryActionEnvironmentUnavailable,
    dictationShortcutLabel,
    resolveActiveComposerTrigger,
    onSelectComposerItem,
    onSelectComposerItemStable,
    onComposerMenuItemHighlightedStable,
    nudgeComposerMenuHighlight,
  };
}
