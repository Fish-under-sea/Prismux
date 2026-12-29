import { m } from "../i18n/messages";
import { thrownErrorMessage } from "@prismux/client-runtime/errors";
import { useGT } from "gt-react";
import { useComposerFocus } from "./chat/useComposerFocus";
import { resolveCurrentUserDisplayName } from "../prismux/AgyWelcomeHero";
import { useChatContentWidth } from "../prismux/chatWidthController";
import { isTriagePrompt } from "@prismux/core-shared/triagePrompt";
import {
  buildPlanExecutionPrompt,
  collectProposedPlanIds,
  resolveProposedPlanForSidebar,
  shouldAutoOpenPlanSidebar,
} from "./chat/planReview.logic";
import { proposedPlanTitle } from "@prismux/core-shared/proposedPlanText";
import { useStableCallback } from "../hooks/useStableCallback";
import { AuthOrchestrationOperateScope } from "@prismux/core-contracts";
import { scopedThreadKey } from "@prismux/client-runtime/environment";
import { useEffect, useRef, useState } from "react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@prismux/client-runtime/state/runtime";
import { deriveCanInterruptRunningThread } from "../session-logic";
import { DEFAULT_INTERACTION_MODE } from "../types";
import { subscribeSnapShotComposerFocus } from "../lib/desktopSnapShot";
import { useRightPanelStore } from "../rightPanelStore";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { newMessageId } from "~/lib/utils";
import { useComposerDraftStore } from "../composerDraftStore";
import { codexArtifactTemplatePromptToAppend } from "./ChatView.logic";
import { readEnvironmentScope } from "../state/session";
import { useDraftEnvironmentRouting } from "./chat/useDraftEnvironmentRouting";
import type { CodexArtifactTemplate } from "@prismux/core-shared/codexArtifactTemplates";
import type { ChatViewProps } from "./ChatView.types";
import type { ChatRoute } from "./ChatView.route";
import type { ChatDraft } from "./ChatView.draft";
import type { ChatSession } from "./ChatView.thread";
import type { ChatProject } from "./ChatView.project";
import type { ChatActivity } from "./ChatView.activity";

export type ChatPlans = ReturnType<typeof useChatPlans>;

/** 负责新会话引导、输入框聚焦和计划审阅、执行。 */
export function useChatPlans({
  props,
  chatRoute,
  chatDraft,
  chatSession,
  chatProject,
  chatActivity,
}: {
  readonly props: ChatViewProps;
  readonly chatRoute: ChatRoute;
  readonly chatDraft: ChatDraft;
  readonly chatSession: ChatSession;
  readonly chatProject: ChatProject;
  readonly chatActivity: ChatActivity;
}) {
  const gt = useGT();
  const { environmentId } = props;
  const {
    embedded,
    inSplitWorkspace,
    ownsGlobalSideEffects,
    canOperateThread,
    draftId,
    setThreadInteractionMode,
    startThreadTurn,
    interruptThreadTurn,
    providersByEnvironment,
    environmentById,
    draftThread,
    serverProjection,
    composerRef,
    composerDraftTarget,
    reportedModelSelection,
    settings,
  } = chatRoute;
  const {
    composerHasAttachments,
    referencedThreadContexts,
    setComposerDraftPrompt,
    sendInFlightRef,
  } = chatDraft;
  const {
    isServerThread,
    activeThread,
    activeRuntime,
    runtimeMode,
    activeThreadId,
    activeThreadRef,
    activeThreadKey,
  } = chatSession;
  const {
    renderedRightPanelSurface,
    projectGroupingSettings,
    activeProjectKey,
    activeProjectIsScratch,
    logicalProjectEnvironments,
    serverConfig,
    envLocked,
    loadBalancingSettings,
    automaticEnvironment,
    selectedProvider,
    activeProviderInstanceId,
  } = chatProject;
  const { setThreadError, isWorking } = chatActivity;

  const {
    needsLoadBalancing,
    loadBalancing,
    refreshBeforeSend,
    onAutoEnvironmentStable,
    autoEnvironmentLabel,
    isEnvironmentChanging,
    readPendingEnvironmentChange,
    onEnvironmentChangeStable,
  } = useDraftEnvironmentRouting({
    draftId,
    draftThread,
    envLocked,
    automaticEnvironment,
    logicalProjectEnvironments,
    environmentById,
    providersByEnvironment,
    loadBalancingSettings,
    referencedThreadContexts,
    activeProviderInstanceId,
    selectedProvider,
    composerHasAttachments,
    activeProjectKey,
    activeProjectIsScratch,
    projectGroupingSettings,
    sendInFlightRef,
  });

  const { focusComposer: focusComposerStable, scheduleComposerFocus: scheduleComposerFocusStable } =
    useComposerFocus(composerRef);
  const canInterruptRunningThread =
    canOperateThread && deriveCanInterruptRunningThread(activeThread !== undefined, activeRuntime);
  const onInterrupt = async () => {
    if (
      !activeThread ||
      !readEnvironmentScope(activeThread.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const result = await interruptThreadTurn({
      environmentId,
      input: { threadId: activeThread.id },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setThreadError(
        activeThread.id,
        thrownErrorMessage(error, m) ?? gt("Failed to interrupt the current turn."),
      );
    }
  };
  const onInterruptStable = useStableCallback(onInterrupt);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- window listener for the desktop snapshot event that focuses the composer
  useEffect(
    () => (ownsGlobalSideEffects ? subscribeSnapShotComposerFocus(focusComposerStable) : undefined),
    [focusComposerStable, ownsGlobalSideEffects],
  );
  const insertArtifactTemplate = (template: CodexArtifactTemplate) => {
    const composer = composerRef.current;
    if (!composer) return;

    const currentDraft = composer.getSendContext().prompt;
    const prompt = codexArtifactTemplatePromptToAppend(currentDraft, template);
    if (prompt !== null && !composer.insertTextAtEnd(prompt, { ensureLeadingBoundary: true })) {
      toastManager.add({
        type: "error",
        title: gt("Unable to add to chat"),
        description: gt("The composer is busy; try again once it is ready."),
      });
      return;
    }
    scheduleComposerFocusStable();
  };
  const insertArtifactTemplateStable = useStableCallback(insertArtifactTemplate);
  const mainCanvasStageRef = useRef<HTMLDivElement | null>(null);
  const chatWidthController = useChatContentWidth(settings.chatWidth);
  const currentUserName = resolveCurrentUserDisplayName({
    osUsername: serverConfig?.osUsername,
    keybindingsConfigPath: serverConfig?.keybindingsConfigPath,
    scratchWorkspaceRoot: serverConfig?.scratchWorkspaceRoot,
    newProjectsRoot: serverConfig?.newProjectsRoot,
    cwd: serverConfig?.cwd,
    hostname: serverConfig?.hostname,
  });
  const isTriageDraftPrompt = useComposerDraftStore((store) =>
    draftId ? isTriagePrompt(store.getComposerDraft(draftId)?.prompt ?? "") : false,
  );
  const handleSelectWelcomeSuggestionStable = useStableCallback((prompt: string) => {
    const trimmed = prompt.trim();
    if (!trimmed) return;
    const composer = composerRef.current;
    if (composer) {
      composer.insertTextAtEnd(trimmed, { ensureLeadingBoundary: true });
    } else if (composerDraftTarget) {
      setComposerDraftPrompt(composerDraftTarget, trimmed);
    }
    scheduleComposerFocusStable();
  });
  const sendAppMessage = async (text: string) => {
    if (!isServerThread || activeThreadId === null) {
      throw new Error(gt("Messages from apps need a started thread."));
    }
    const result = await startThreadTurn({
      environmentId,
      input: {
        threadId: activeThreadId,
        message: { messageId: newMessageId(), role: "user", text, attachments: [] },
        runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        dispatchMode: "queue",
      },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      throw error instanceof Error ? error : new Error(gt("Could not send the app's message."));
    }
  };
  const sendAppMessageStable = useStableCallback(sendAppMessage);
  const [executingPlanId, setExecutingPlanId] = useState<
    import("@prismux/core-contracts").PlanId | null
  >(null);
  const activePlanSurfaceId =
    renderedRightPanelSurface?.kind === "plan" ? renderedRightPanelSurface.planId : undefined;
  const resolvedSidebarPlan = resolveProposedPlanForSidebar({
    plans: serverProjection?.plans,
    turnItems: serverProjection?.turnItems,
    runs: serverProjection?.runs,
    preferredPlanId: activePlanSurfaceId,
  });
  const latestThreadProposedPlan = resolveProposedPlanForSidebar({
    plans: serverProjection?.plans,
    turnItems: serverProjection?.turnItems,
    runs: serverProjection?.runs,
  });
  const planBaselineByThreadKeyRef = useRef<Map<string, Set<string>>>(new Map());
  // Auto-open the right sidebar to the Plan review surface as soon as a newly produced plan is ready.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- tracks per-thread hydration baseline and triggers one-shot right-sidebar reveal when a newly generated plan finishes
  useEffect(() => {
    if (embedded || !isServerThread || !activeThreadRef || !activeThreadKey || !serverProjection) {
      return;
    }
    let baseline = planBaselineByThreadKeyRef.current.get(activeThreadKey);
    if (baseline === undefined) {
      baseline = collectProposedPlanIds(serverProjection.plans, serverProjection.turnItems);
      planBaselineByThreadKeyRef.current.set(activeThreadKey, baseline);
      return;
    }
    const panelState = useRightPanelStore.getState().byThreadKey[scopedThreadKey(activeThreadRef)];
    const autoOpenedPlanIds = panelState?.autoOpenedPlanIds ?? [];
    const dismissedPlanIds = panelState?.dismissedPlanIds ?? [];
    if (
      !shouldAutoOpenPlanSidebar({
        plan: latestThreadProposedPlan,
        baselinePlanIds: baseline,
        autoOpenedPlanIds,
        dismissedPlanIds,
        isWorking,
      }) ||
      latestThreadProposedPlan === null
    ) {
      return;
    }
    const didOpen = useRightPanelStore.getState().openPlan(
      activeThreadRef,
      {
        planId: latestThreadProposedPlan.id,
        title: latestThreadProposedPlan.title ?? undefined,
      },
      true,
    );
    if (didOpen && inSplitWorkspace) {
      useRightPanelStore.getState().setSplitGlobalWallpaperOpen(false);
      useRightPanelStore.getState().setSplitDockOpen(true);
    }
  }, [
    activeThreadKey,
    activeThreadRef,
    embedded,
    inSplitWorkspace,
    isServerThread,
    isWorking,
    latestThreadProposedPlan,
    serverProjection,
  ]);
  const openProposedPlanInSidebarStable = useStableCallback(
    (plan: {
      readonly id?: import("@prismux/core-contracts").PlanId | undefined;
      readonly planMarkdown: string;
    }) => {
      if (!activeThreadRef) return;
      useRightPanelStore.getState().openPlan(
        activeThreadRef,
        {
          ...(plan.id !== undefined ? { planId: plan.id } : {}),
          title: proposedPlanTitle(plan.planMarkdown) ?? undefined,
          artifactKind: "plan",
        },
        false,
      );
      if (inSplitWorkspace) {
        useRightPanelStore.getState().setSplitGlobalWallpaperOpen(false);
        useRightPanelStore.getState().setSplitDockOpen(true);
      }
    },
  );
  const openWalkthroughInSidebarStable = useStableCallback(
    (input: { readonly title?: string | undefined; readonly markdown: string }) => {
      if (!activeThreadRef) return;
      useRightPanelStore.getState().openPlan(
        activeThreadRef,
        {
          title: input.title ?? gt("Walkthrough"),
          artifactKind: "walkthrough",
          walkthroughMarkdown: input.markdown,
        },
        false,
      );
      if (inSplitWorkspace) {
        useRightPanelStore.getState().setSplitGlobalWallpaperOpen(false);
        useRightPanelStore.getState().setSplitDockOpen(true);
      }
    },
  );
  const executeProposedPlanStable = useStableCallback(
    async (plan: {
      readonly id: import("@prismux/core-contracts").PlanId;
      readonly status: "draft" | "active" | "completed" | "superseded" | "stale";
      readonly planMarkdown: string;
    }) => {
      if (
        !isServerThread ||
        activeThreadId === null ||
        !canOperateThread ||
        isWorking ||
        executingPlanId !== null
      ) {
        return;
      }
      setExecutingPlanId(plan.id);
      try {
        if (activeThread?.interactionMode === "plan") {
          await setThreadInteractionMode({
            environmentId,
            input: {
              threadId: activeThreadId,
              interactionMode: DEFAULT_INTERACTION_MODE,
            },
          });
        }
        if (composerDraftTarget) {
          useComposerDraftStore
            .getState()
            .setInteractionMode(composerDraftTarget, DEFAULT_INTERACTION_MODE);
        }
        const result = await startThreadTurn({
          environmentId,
          input: {
            threadId: activeThreadId,
            message: {
              messageId: newMessageId(),
              role: "user",
              text: buildPlanExecutionPrompt(plan.planMarkdown),
              attachments: [],
            },
            ...(reportedModelSelection ? { modelSelection: reportedModelSelection } : {}),
            runtimeMode,
            interactionMode: DEFAULT_INTERACTION_MODE,
            ...(plan.status === "active"
              ? { sourceProposedPlan: { threadId: activeThreadId, planId: plan.id } }
              : {}),
          },
        });
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt("Failed to execute plan"),
              description:
                error instanceof Error ? error.message : gt("Could not start plan execution."),
            }),
          );
        }
      } catch (error) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to execute plan"),
            description:
              error instanceof Error ? error.message : gt("Could not start plan execution."),
          }),
        );
      }
      setExecutingPlanId((current) => (current === plan.id ? null : current));
    },
  );
  // Global Ctrl+Enter / Cmd+Enter shortcut to execute the latest unimplemented Implementation Plan
  // (mirrors AGY Desktop's "Proceed Ctrl+↵" CTA while never stealing Enter when typing text in composer).
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to window keydown for plan shortcut
  useEffect(() => {
    if (
      embedded ||
      !isServerThread ||
      !canOperateThread ||
      isWorking ||
      executingPlanId !== null ||
      latestThreadProposedPlan === null ||
      latestThreadProposedPlan.implemented ||
      latestThreadProposedPlan.streaming
    ) {
      return;
    }
    const handlePlanProceedShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
      if (event.key !== "Enter" || (!event.ctrlKey && !event.metaKey)) return;
      const activeEl = document.activeElement;
      if (activeEl instanceof HTMLElement) {
        const isEditable =
          activeEl.tagName === "TEXTAREA" ||
          activeEl.tagName === "INPUT" ||
          activeEl.isContentEditable;
        if (isEditable) {
          const textContent =
            activeEl instanceof HTMLTextAreaElement || activeEl instanceof HTMLInputElement
              ? activeEl.value
              : (activeEl.textContent ?? "");
          if (textContent.trim().length > 0) return;
        }
      }
      event.preventDefault();
      void executeProposedPlanStable({
        id: latestThreadProposedPlan.id,
        status: latestThreadProposedPlan.status,
        planMarkdown: latestThreadProposedPlan.planMarkdown,
      });
    };
    window.addEventListener("keydown", handlePlanProceedShortcut);
    return () => window.removeEventListener("keydown", handlePlanProceedShortcut);
  }, [
    canOperateThread,
    embedded,
    executeProposedPlanStable,
    executingPlanId,
    isServerThread,
    isWorking,
    latestThreadProposedPlan,
  ]);

  return {
    needsLoadBalancing,
    loadBalancing,
    refreshBeforeSend,
    onAutoEnvironmentStable,
    autoEnvironmentLabel,
    isEnvironmentChanging,
    readPendingEnvironmentChange,
    onEnvironmentChangeStable,
    focusComposerStable,
    scheduleComposerFocusStable,
    canInterruptRunningThread,
    onInterruptStable,
    insertArtifactTemplateStable,
    mainCanvasStageRef,
    chatWidthController,
    currentUserName,
    isTriageDraftPrompt,
    handleSelectWelcomeSuggestionStable,
    sendAppMessageStable,
    executingPlanId,
    resolvedSidebarPlan,
    openProposedPlanInSidebarStable,
    openWalkthroughInSidebarStable,
    executeProposedPlanStable,
  };
}
