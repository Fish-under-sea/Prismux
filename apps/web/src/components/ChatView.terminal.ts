import { useGT } from "gt-react";
import { formatAgentBrandName, resolveProviderEntryDisplayName } from "../prismux/agentBrand";
import {
  buildContinueInTerminalPlan,
  buildSessionContinuationSourceFromMessages,
  type ContinueInTerminalPlan,
} from "./chat/continueInTerminal.logic";
import { supportsDualLaunchMode } from "./settings/prismuxProviderMeta";
import {
  resolveEffectiveLaunchMode,
  useProviderLaunchModePreferences,
} from "./settings/prismuxProviderMode";
import { useStableCallback } from "../hooks/useStableCallback";
import { useWorkspaceTopbarPortal } from "./workspace/WorkspaceTopbarPortalContext";
import { scopeThreadRef } from "@prismux/client-runtime/environment";
import { useEffect, useState } from "react";
import { toastManager } from "./ui/toast";
import { NO_PROVIDER_MODEL_SELECTION } from "../providerInstances";
import { useDirectChildThreadShells } from "../state/entities";
import { useAgentAuxActivation } from "../prismux/agentAux/useAgentAuxActivation";
import { normalizeBtwDisplayTitle } from "./chat/btwMode";
import { resolveProviderBrandIdForEntry } from "./workspace/workspaceQuickLaunch.logic";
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
import type { ChatSideThread } from "./ChatView.sideChat";

export type ChatContinuation = ReturnType<typeof useChatContinuation>;

/** 处理终端续接、代理交接以及工作区顶栏的会话标识。 */
export function useChatContinuation({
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
  readonly chatSideThread: ChatSideThread;
}) {
  const gt = useGT();
  const { environmentId, threadId, routeKind } = props;
  const {
    embedded,
    inSplitWorkspace,
    currentPaneId,
    ownsRightPanel,
    serverThreadShell,
    serverProjection,
    settings,
  } = chatRoute;
  const { terminalUiState } = chatDraft;
  const { isServerThread, activeThread, activeRuntime, activeThreadRef, activeThreadKey } =
    chatSession;
  const {
    activeProject,
    gitCwd,
    providerStatuses,
    providerInstanceEntries,
    activeThreadModelInstanceId,
    selectedProviderEntry,
    selectedProvider,
    activeProviderInstanceId,
    activeProviderStatus,
    activeUsageModel,
  } = chatProject;
  const { timelineMessages } = chatActivity;
  const { isDraftHeroState, showProviderSubagentBar } = chatTimeline;
  const { focusComposerStable } = chatPlans;
  const { runProjectScriptStable, setTerminalOpenStable } = chatPanels;
  const { onOpenToolDiffStable } = chatWorkspace;
  const { runSideChatShellCommandStable, canStartSideChat, openSideChatStable } = chatSideThread;

  const { state: launchModePreferences } = useProviderLaunchModePreferences();
  const [terminalHostedByThreadKey, setTerminalHostedByThreadKey] = useState<
    Record<string, boolean>
  >({});
  const [dismissedCliHintByThreadKey, setDismissedCliHintByThreadKey] = useState<
    Record<string, boolean>
  >({});
  const activeInstanceConfig = activeProviderInstanceId
    ? settings.providerInstances?.[activeProviderInstanceId]
    : undefined;
  const activeContinueCwd =
    activeThread?.worktreePath ?? gitCwd ?? activeProject?.workspaceRoot ?? null;
  const continueInTerminalPlan = buildContinueInTerminalPlan({
    driver: selectedProvider,
    instanceId: activeProviderInstanceId,
    config: activeInstanceConfig?.config,
    displayName: activeInstanceConfig?.displayName ?? activeProviderStatus?.displayName ?? null,
    cwd: activeContinueCwd,
    projection: serverProjection,
  });
  const agentAuxRelationshipShells = useDirectChildThreadShells(
    isServerThread ? activeThreadRef : null,
  );
  const agentAux = useAgentAuxActivation({
    activeThreadRef,
    isServerThread,
    embedded,
    provider: selectedProvider,
    providerEntry: selectedProviderEntry ?? null,
    model: activeUsageModel ?? activeThread?.modelSelection.model ?? null,
    providerEntries: providerInstanceEntries,
    cwd: activeContinueCwd,
    projection: serverProjection,
    threadShell: serverThreadShell,
    relationshipShells: agentAuxRelationshipShells,
    isProviderNativeSubagent:
      showProviderSubagentBar && selectedProviderEntry?.driverKind === "antigravity",
  });
  const dualModeSupported = selectedProvider
    ? supportsDualLaunchMode({
        driver: selectedProvider,
        instanceId: activeProviderInstanceId,
        config: activeInstanceConfig?.config,
      })
    : false;
  const preferredLaunchMode = resolveEffectiveLaunchMode(
    launchModePreferences,
    activeProviderInstanceId,
    dualModeSupported,
  );
  const isTerminalHosted = Boolean(
    activeThreadKey && terminalHostedByThreadKey[activeThreadKey] && terminalUiState.terminalOpen,
  );
  const showCliPreferenceBanner =
    !isServerThread &&
    isDraftHeroState &&
    preferredLaunchMode === "cli" &&
    continueInTerminalPlan !== null &&
    Boolean(activeThreadKey && !dismissedCliHintByThreadKey[activeThreadKey]) &&
    !isTerminalHosted;
  const handleContinueInTerminalStable = useStableCallback(async () => {
    if (!continueInTerminalPlan || !activeThreadKey) return;
    // Contract invariant: never interrupt, kill, or archive the existing Chat thread.
    const resolvedProviderInstanceId =
      activeProviderStatus && activeProviderInstanceId ? activeProviderInstanceId : null;
    const launched = await runProjectScriptStable(continueInTerminalPlan.script, {
      cwd: continueInTerminalPlan.cwd,
      worktreePath: activeThread?.worktreePath ?? null,
      ...(resolvedProviderInstanceId ? { providerInstanceId: resolvedProviderInstanceId } : {}),
      preferNewTerminal: true,
      rememberAsLastInvoked: false,
      shellHistory: "preserve",
    });
    if (!launched) {
      toastManager.add({
        type: "error",
        title: gt("Unable to launch {label} in terminal", {
          label: continueInTerminalPlan.label,
        }),
        description: gt(
          "Could not open a persistent PTY for {command}. Ensure a workspace folder is attached and terminal access is available.",
          { command: continueInTerminalPlan.command },
        ),
      });
      return;
    }
    setTerminalHostedByThreadKey((prev) => ({ ...prev, [activeThreadKey]: true }));
    toastManager.add({
      type: "info",
      title: gt("Continuing in terminal"),
      description: continueInTerminalPlan.supportsResume
        ? gt("Started {command} in a persistent PTY. Your Chat thread stays intact.", {
            command: continueInTerminalPlan.command,
          })
        : gt(
            "Opened {label} in a persistent PTY at the session workspace. Your Chat thread stays intact.",
            {
              label: continueInTerminalPlan.label,
            },
          ),
    });
  });
  const handleReturnToChatViewStable = useStableCallback(() => {
    if (!activeThreadKey) return;
    setTerminalHostedByThreadKey((prev) => ({ ...prev, [activeThreadKey]: false }));
    setTerminalOpenStable(false);
    focusComposerStable();
  });
  const [continuationDialogOpen, setContinuationDialogOpen] = useState(false);
  const continuationCandidates = providerStatuses.map((status) => ({
    instanceId: status.instanceId,
    driver: status.driver,
    label:
      settings.providerInstances?.[status.instanceId]?.displayName?.trim() ||
      status.displayName?.trim() ||
      status.driver,
    installed: status.installed,
    config: settings.providerInstances?.[status.instanceId]?.config,
    documentationUrl: status.setup?.documentationUrl ?? null,
  }));
  const continuationSource =
    timelineMessages.length > 0
      ? buildSessionContinuationSourceFromMessages({
          sourceDriver: selectedProvider ?? null,
          sourceAgentLabel:
            activeInstanceConfig?.displayName ?? activeProviderStatus?.displayName ?? null,
          sourceTitle: activeThread?.title ?? null,
          sourceWorkingDirectory: activeContinueCwd,
          messages: timelineMessages,
        })
      : null;
  const handleLaunchContinuationInTerminalStable = useStableCallback(
    async (plan: ContinueInTerminalPlan) => {
      if (!activeThreadKey) return;
      const validProviderInstanceId =
        plan.instanceId && providerStatuses.some((status) => status.instanceId === plan.instanceId)
          ? plan.instanceId
          : null;
      const launched = await runProjectScriptStable(plan.script, {
        cwd: plan.cwd,
        worktreePath: activeThread?.worktreePath ?? null,
        ...(validProviderInstanceId ? { providerInstanceId: validProviderInstanceId } : {}),
        preferNewTerminal: true,
        rememberAsLastInvoked: false,
        shellHistory: "preserve",
      });
      if (!launched) {
        toastManager.add({
          type: "error",
          title: gt("Unable to launch {label} in terminal", { label: plan.label }),
          description: gt("Could not open a persistent PTY for {command}.", {
            command: plan.command,
          }),
        });
        return;
      }
      setTerminalHostedByThreadKey((prev) => ({ ...prev, [activeThreadKey]: true }));
      toastManager.add({
        type: "info",
        title: gt("Handed off to {label}", { label: plan.label }),
        description: gt(
          "Copied hand-off context and opened {command} in a persistent PTY. Your original Chat thread stays unchanged.",
          { command: plan.command },
        ),
      });
    },
  );
  // Above the early return, where React Compiler can cache it for the side chat pane.
  const sideChatParentPanel = {
    hostRef: scopeThreadRef(environmentId, threadId),
    openToolDiff: onOpenToolDiffStable,
    runShellCommand: runSideChatShellCommandStable,
    ...(canStartSideChat ? { onNewSideChat: openSideChatStable } : {}),
  };
  const existingBtwSideThreads = (agentAuxRelationshipShells ?? [])
    .filter((shell) => shell.lineage.sideChat === true && shell.deletedAt == null)
    .map((shell) => ({
      threadId: shell.id,
      title: normalizeBtwDisplayTitle(shell.title, gt("Side chat")),
      running: shell.runtime?.status === "running" || shell.latestRun?.status === "running",
    }));

  const topbarPortal = useWorkspaceTopbarPortal();
  const topbarManaged = topbarPortal.managed && ownsRightPanel;
  const hasActiveThreadForTopbar = activeThread !== null;
  const { setActiveChatProvider, setPaneChatProvider, setHasActiveChatControls } = topbarPortal;
  const providerPaneId = inSplitWorkspace && !embedded ? currentPaneId : null;
  const chatRouteKey =
    routeKind === "server" ? `server:${environmentId}:${threadId}` : `draft:${props.draftId}`;
  const effectiveTabInstanceId =
    activeProviderInstanceId ??
    (isServerThread
      ? (activeRuntime?.providerInstanceId ??
        (activeThreadModelInstanceId &&
        activeThreadModelInstanceId !== NO_PROVIDER_MODEL_SELECTION.instanceId
          ? activeThreadModelInstanceId
          : null))
      : null);
  const effectiveTabProviderEntry =
    selectedProviderEntry ??
    (effectiveTabInstanceId
      ? (providerInstanceEntries.find((entry) => entry.instanceId === effectiveTabInstanceId) ??
        null)
      : null);
  const activeChatProviderId = effectiveTabProviderEntry
    ? resolveProviderBrandIdForEntry(effectiveTabProviderEntry)
    : selectedProvider && selectedProvider !== "unconfigured"
      ? selectedProvider
      : effectiveTabInstanceId;
  const activeChatDisplayName = effectiveTabProviderEntry
    ? resolveProviderEntryDisplayName(effectiveTabProviderEntry)
    : activeChatProviderId
      ? formatAgentBrandName(activeChatProviderId)
      : null;
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 仅当当前会话实际接管顶部栏时，通知工作区让出操作区。
  useEffect(() => {
    if (!topbarManaged || !hasActiveThreadForTopbar) return;
    setHasActiveChatControls(true);
    return () => setHasActiveChatControls(false);
  }, [hasActiveThreadForTopbar, topbarManaged, setHasActiveChatControls]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 窗口和分屏标签使用同一份已解析的模型快照。
  useEffect(() => {
    if (!topbarManaged && !providerPaneId) return;
    const snapshot = hasActiveThreadForTopbar
      ? {
          routeKey: chatRouteKey,
          instanceId: effectiveTabInstanceId,
          providerId: activeChatProviderId,
          model: activeUsageModel,
          displayName: activeChatDisplayName,
        }
      : null;
    if (topbarManaged) setActiveChatProvider?.(snapshot);
    if (providerPaneId) setPaneChatProvider?.(providerPaneId, snapshot);
  }, [
    activeChatDisplayName,
    activeChatProviderId,
    activeUsageModel,
    chatRouteKey,
    effectiveTabInstanceId,
    hasActiveThreadForTopbar,
    providerPaneId,
    setActiveChatProvider,
    setPaneChatProvider,
    topbarManaged,
  ]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 释放所属槽位时撤下快照，切换模型时保留上一次结果直到替换。
  useEffect(() => {
    return () => {
      if (topbarManaged) setActiveChatProvider?.(null);
      if (providerPaneId) setPaneChatProvider?.(providerPaneId, null);
    };
  }, [providerPaneId, setActiveChatProvider, setPaneChatProvider, topbarManaged]);

  return {
    setDismissedCliHintByThreadKey,
    activeInstanceConfig,
    activeContinueCwd,
    continueInTerminalPlan,
    agentAux,
    isTerminalHosted,
    showCliPreferenceBanner,
    handleContinueInTerminalStable,
    handleReturnToChatViewStable,
    continuationDialogOpen,
    setContinuationDialogOpen,
    continuationCandidates,
    continuationSource,
    handleLaunchContinuationInTerminalStable,
    sideChatParentPanel,
    existingBtwSideThreads,
    topbarPortal,
    topbarManaged,
  };
}
